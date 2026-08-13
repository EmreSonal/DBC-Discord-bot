import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  MAX_URLS,
  MEDIA_MIME,
  MediaError,
  WORKING_CAP_FACTOR,
  assertPublicHttpUrl,
  canonicalizeSocialUrl,
  classifyUrl,
  downloadHttpFile,
  downloadWithYtDlp,
  normalizeExtension,
  parseUrls,
} from './media.js';
import { runProcess } from './process.js';

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv']);

export class DownloadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new DownloadError(code, message);
};

const requireActive = (signal) => {
  if (signal?.aborted) fail('cancelled', 'The download was cancelled.');
};

const commandText = (content, prefix) => {
  if (typeof content !== 'string') return null;
  if (content.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  if (content.length > prefix.length && !/\s/u.test(content[prefix.length])) return null;
  return content.slice(prefix.length).trim();
};

export const uploadLimit = (interaction) =>
  interaction?.attachmentSizeLimit ?? DEFAULT_MAX_MEDIA_BYTES;

const userMessage = (error) =>
  error instanceof MediaError || error instanceof DownloadError
    ? error.message
    : 'Could not download that media.';

export class DownloadService {
  constructor({
    ytDlpPath = 'yt-dlp',
    ffmpegPath = 'ffmpeg',
    fetchImpl = globalThis.fetch,
    runner = runProcess,
    tmpDir = tmpdir(),
    lookupFn,
    proxyConnect,
  } = {}) {
    this.ytDlpPath = ytDlpPath;
    this.ffmpegPath = ffmpegPath;
    this.ffmpegLocation = ffmpegPath === 'ffmpeg' ? undefined : ffmpegPath;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.tmpDir = tmpDir;
    this.lookupFn = lookupFn;
    this.proxyConnect = proxyConnect;
  }

  async download(value, { signal, maxBytes = DEFAULT_MAX_MEDIA_BYTES } = {}) {
    requireActive(signal);
    const canonical = canonicalizeSocialUrl(value);
    const classified = classifyUrl(canonical);
    if (classified.kind === 'invalid') fail('url', 'That is not a valid http(s) media URL.');
    await assertPublicHttpUrl(canonical, { lookupFn: this.lookupFn });

    const directory = await mkdtemp(join(this.tmpDir, 'death-by-bot-download-'));
    try {
      let filePath;
      let ext;
      if (classified.kind === 'direct') {
        ext = normalizeExtension(classified.ext);
        filePath = join(directory, `download.${ext}`);
        await downloadHttpFile(canonical, filePath, {
          fetchImpl: this.fetchImpl,
          maxBytes,
          signal,
          lookupFn: this.lookupFn,
        });
      } else {
        // Spool under a WORKING cap (larger than the upload limit) so a
        // known-over-limit source can still be downscaled (F4). The upload
        // limit is enforced below via stat() + #shrinkToFit.
        const workingCap = maxBytes * WORKING_CAP_FACTOR;
        filePath = await downloadWithYtDlp(canonical, directory, {
          ytDlpPath: this.ytDlpPath,
          ffmpegLocation: this.ffmpegLocation,
          runner: this.runner,
          signal,
          maxBytes: workingCap,
          lookupFn: this.lookupFn,
          connect: this.proxyConnect,
        });
        ext = normalizeExtension(extname(filePath).slice(1)) || 'mp4';
      }

      // stat() BEFORE readFile(): never buffer an over-limit file into memory.
      // Over-limit video is downscaled; over-limit non-video fails outright.
      const { size } = await stat(filePath);
      let buffer;
      if (size > maxBytes) {
        buffer = await this.#shrinkToFit(filePath, directory, maxBytes, ext, signal);
        ext = 'mp4';
      } else {
        buffer = await readFile(filePath);
      }
      return {
        buffer,
        name: `download.${ext}`,
        contentType: MEDIA_MIME[ext] || 'application/octet-stream',
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async downloadMany(urls, { signal, maxBytes = DEFAULT_MAX_MEDIA_BYTES } = {}) {
    const results = [];
    let downloaded = 0;
    let failed = 0;
    for (const url of urls) {
      try {
        const item = await this.download(url, { signal, maxBytes });
        downloaded += 1;
        results.push({ ok: true, url, ...item });
      } catch (error) {
        failed += 1;
        results.push({ ok: false, url, error: userMessage(error) });
      }
    }
    return { results, downloaded, failed };
  }

  async #shrinkToFit(filePath, directory, maxBytes, ext, signal) {
    if (!VIDEO_EXTENSIONS.has(ext)) {
      fail('size', 'That file exceeds the upload limit.');
    }
    const output = join(directory, 'shrunk.mp4');
    try {
      await this.runner(
        this.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          filePath,
          '-vf',
          'scale=-2:720',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '28',
          '-c:a',
          'aac',
          '-b:a',
          '96k',
          '-movflags',
          '+faststart',
          output,
        ],
        { timeoutMs: 5 * 60_000, maxBuffer: 512 * 1024, signal },
      );
    } catch {
      fail('size', 'That video exceeds the upload limit and could not be downscaled.');
    }
    if ((await stat(output)).size > maxBytes) {
      fail('size', 'That video exceeds the upload limit even after downscaling.');
    }
    return readFile(output);
  }
}

export const downloadSummary = (downloaded, failed, results, omitted = 0) => {
  const omittedText = omitted
    ? `\n…and ${omitted} more omitted (max ${MAX_URLS} per command).`
    : '';
  if (!failed) {
    return `Downloaded ${downloaded} file${downloaded === 1 ? '' : 's'}.${omittedText}`;
  }
  const reasons = results
    .filter((result) => !result.ok)
    .map((result) => `• ${result.url}: ${result.error}`);
  return `Downloaded ${downloaded}; failed ${failed}:\n${reasons.join('\n')}${omittedText}`;
};

const resultFiles = (results) =>
  results
    .filter((result) => result.ok)
    .map((result) => ({ attachment: result.buffer, name: result.name }));

export async function handleDownloadInteraction(interaction, service, { onError } = {}) {
  await interaction.deferReply();
  try {
    const { urls, omitted } = parseUrls(interaction.options.getString('urls', true));
    const { results, downloaded, failed } = await service.downloadMany(urls, {
      maxBytes: uploadLimit(interaction),
    });
    await interaction.editReply({
      content: downloadSummary(downloaded, failed, results, omitted),
      files: resultFiles(results),
    });
  } catch (error) {
    onError?.(error);
    await interaction.editReply({ content: userMessage(error), files: [] });
  }
}

export async function handleDownloadMessage(message, service, { prefix = '!download', onError } = {}) {
  const text = commandText(message?.content, prefix);
  if (text === null) return false;
  const progress = await message.reply({
    content: 'Downloading…',
    allowedMentions: { repliedUser: false },
  });
  try {
    const { urls, omitted } = parseUrls(text);
    const { results, downloaded, failed } = await service.downloadMany(urls);
    await progress.edit({
      content: downloadSummary(downloaded, failed, results, omitted),
      files: resultFiles(results),
    });
  } catch (error) {
    onError?.(error);
    await progress.edit({ content: userMessage(error), files: [] });
  }
  return true;
}
