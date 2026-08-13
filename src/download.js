import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  MEDIA_MIME,
  MediaError,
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
  } = {}) {
    this.ytDlpPath = ytDlpPath;
    this.ffmpegPath = ffmpegPath;
    this.ffmpegLocation = ffmpegPath === 'ffmpeg' ? undefined : ffmpegPath;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.tmpDir = tmpDir;
    this.lookupFn = lookupFn;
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
        filePath = await downloadWithYtDlp(canonical, directory, {
          ytDlpPath: this.ytDlpPath,
          ffmpegLocation: this.ffmpegLocation,
          runner: this.runner,
          signal,
        });
        ext = normalizeExtension(extname(filePath).slice(1)) || 'mp4';
      }

      let buffer = await readFile(filePath);
      if (buffer.length > maxBytes) {
        buffer = await this.#shrinkToFit(filePath, directory, maxBytes, ext, signal);
        ext = 'mp4';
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
    const buffer = await readFile(output);
    if (buffer.length > maxBytes) {
      fail('size', 'That video exceeds the upload limit even after downscaling.');
    }
    return buffer;
  }
}

export const downloadSummary = (downloaded, failed, results) => {
  if (!failed) {
    return `Downloaded ${downloaded} file${downloaded === 1 ? '' : 's'}.`;
  }
  const reasons = results
    .filter((result) => !result.ok)
    .map((result) => `• ${result.url}: ${result.error}`);
  return (
    `Downloaded ${downloaded}; failed ${failed}:\n${reasons.join('\n')}`
  );
};

const resultFiles = (results) =>
  results
    .filter((result) => result.ok)
    .map((result) => ({ attachment: result.buffer, name: result.name }));

export async function handleDownloadInteraction(interaction, service, { onError } = {}) {
  await interaction.deferReply();
  try {
    const urls = parseUrls(interaction.options.getString('urls', true));
    const { results, downloaded, failed } = await service.downloadMany(urls, {
      maxBytes: uploadLimit(interaction),
    });
    await interaction.editReply({
      content: downloadSummary(downloaded, failed, results),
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
    const urls = parseUrls(text);
    const { results, downloaded, failed } = await service.downloadMany(urls);
    await progress.edit({
      content: downloadSummary(downloaded, failed, results),
      files: resultFiles(results),
    });
  } catch (error) {
    onError?.(error);
    await progress.edit({ content: userMessage(error), files: [] });
  }
  return true;
}
