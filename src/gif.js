import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  CaptionError,
  downloadMedia,
  probeMedia,
  resolveCaptionSource,
  sourceFromAttachment,
} from './caption.js';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  DOWNSCALE_STEPS,
  MediaError,
  assertPublicHttpUrl,
  canonicalizeSocialUrl,
  classifyUrl,
  downloadHttpFile,
  downloadWithYtDlp,
  normalizeExtension,
} from './media.js';
import { runProcess } from './process.js';

const STATIC_IMAGE_TYPES = new Set(['png', 'jpg', 'webp']);

export class GifError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GifError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new GifError(code, message);
};

const requireActive = (signal) => {
  if (signal?.aborted) fail('cancelled', 'GIF conversion was cancelled.');
};

const commandText = (content, prefix) => {
  if (typeof content !== 'string') return null;
  if (content.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  if (content.length > prefix.length && !/\s/u.test(content[prefix.length])) return null;
  return content.slice(prefix.length).trim();
};

export function buildGifFilter(width, sourceWidth = width) {
  const scale = width < sourceWidth ? `scale=${width}:-2:flags=lanczos,` : '';
  return (
    `[0:v]${scale}split[v0][v1];` +
    '[v1]palettegen=stats_mode=diff[p];' +
    '[v0][p]paletteuse=dither=bayer:bayer_scale=3[out]'
  );
}

export function gifSourceFrom(attachment, url) {
  const hasAttachment = Boolean(attachment);
  const hasUrl = Boolean(url && String(url).trim());
  if (hasAttachment && hasUrl) {
    fail('source', 'Provide either an attachment or a URL, not both.');
  }
  if (hasAttachment) {
    const source = sourceFromAttachment(attachment);
    if (!source) fail('source', 'Attach a GIF, MP4, PNG, JPEG, or WebP image.');
    return source;
  }
  if (hasUrl) return { url: String(url).trim() };
  fail('source', 'Provide an image/video attachment or a media URL.');
}

export class GifService {
  constructor({
    ffmpegPath = 'ffmpeg',
    ffprobePath = 'ffprobe',
    ytDlpPath = 'yt-dlp',
    fetchImpl = globalThis.fetch,
    runner = runProcess,
    tmpDir = tmpdir(),
    lookupFn,
  } = {}) {
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.ytDlpPath = ytDlpPath;
    this.ffmpegLocation = ffmpegPath === 'ffmpeg' ? undefined : ffmpegPath;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.tmpDir = tmpDir;
    this.lookupFn = lookupFn;
  }

  // GIF conversion intentionally uses a fixed 10 MiB cap (DEFAULT_MAX_MEDIA_BYTES)
  // rather than the per-interaction `attachmentSizeLimit` honored by /download:
  // GIF output balloons with fps/resolution, so a stable ceiling keeps results
  // uploadable and bounded regardless of the server's boost tier.
  convert(source, { signal, maxBytes = DEFAULT_MAX_MEDIA_BYTES } = {}) {
    requireActive(signal);
    return this.#convert(source, signal, maxBytes);
  }

  async #convert(source, signal, maxBytes) {
    const directory = await mkdtemp(join(this.tmpDir, 'death-by-bot-gif-'));
    try {
      let inputPath;
      let sourceType;
      if (source?.type) {
        sourceType = normalizeExtension(source.type);
        inputPath = join(directory, `input.${sourceType}`);
        await downloadMedia(source.url, inputPath, {
          fetchImpl: this.fetchImpl,
          signal,
        });
      } else {
        const canonical = canonicalizeSocialUrl(source?.url);
        const classified = classifyUrl(canonical);
        if (classified.kind === 'invalid') fail('url', 'That is not a valid http(s) media URL.');
        await assertPublicHttpUrl(canonical, { lookupFn: this.lookupFn });
        if (classified.kind === 'direct') {
          sourceType = normalizeExtension(classified.ext);
          inputPath = join(directory, `input.${sourceType}`);
          await downloadHttpFile(canonical, inputPath, {
            fetchImpl: this.fetchImpl,
            maxBytes,
            signal,
            lookupFn: this.lookupFn,
          });
        } else {
          const downloaded = await downloadWithYtDlp(canonical, directory, {
            ytDlpPath: this.ytDlpPath,
            ffmpegLocation: this.ffmpegLocation,
            runner: this.runner,
            signal,
            maxBytes,
            lookupFn: this.lookupFn,
          });
          inputPath = downloaded;
          sourceType = normalizeExtension(extname(downloaded).slice(1)) || 'mp4';
          // Bound the page-source input too: reject before probing/rendering so a
          // huge source can't be buffered or fed to FFmpeg.
          if ((await stat(inputPath)).size > maxBytes) {
            fail('size', 'That media is larger than the upload limit.');
          }
        }
      }

      const media = await probeMedia(inputPath, this.ffprobePath, this.runner, {
        signal,
        allowStaticImage: STATIC_IMAGE_TYPES.has(sourceType),
      });

      for (const factor of DOWNSCALE_STEPS) {
        requireActive(signal);
        const width = factor === 1 ? media.width : Math.max(2, Math.round(media.width * factor));
        const output = join(directory, `gif-${width}.gif`);
        const filter = buildGifFilter(width, media.width);
        try {
          await this.runner(
            this.ffmpegPath,
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              '-i',
              inputPath,
              '-filter_complex',
              filter,
              '-map',
              '[out]',
              '-an',
              '-loop',
              '0',
              output,
            ],
            { timeoutMs: 60_000, maxBuffer: 512 * 1024, signal },
          );
        } catch {
          requireActive(signal);
          fail('render', 'Could not convert that media to a GIF.');
        }
        requireActive(signal);
        if ((await stat(output)).size <= maxBytes) {
          return {
            buffer: await readFile(output),
            name: 'converted.gif',
            contentType: 'image/gif',
          };
        }
        await rm(output, { force: true });
      }
      fail('size', 'Converted GIF is larger than the upload limit.');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

const resultFile = (result) => ({ attachment: result.buffer, name: result.name });
const gifErrorText = (error) =>
  error instanceof GifError || error instanceof MediaError || error instanceof CaptionError
    ? error.message
    : 'Could not convert that media to a GIF.';

export async function handleGifInteraction(interaction, service, { onError } = {}) {
  await interaction.deferReply();
  try {
    const source = gifSourceFrom(
      interaction.options.getAttachment('media', false),
      interaction.options.getString('url', false),
    );
    const result = await service.convert(source);
    await interaction.editReply({ files: [resultFile(result)] });
  } catch (error) {
    onError?.(error);
    await interaction.editReply({ content: gifErrorText(error), files: [] });
  }
}

export async function handleGifMessage(message, service, { prefix = '!gif', onError } = {}) {
  const text = commandText(message?.content, prefix);
  if (text === null) return false;
  const progress = await message.reply({
    content: 'Converting to GIF…',
    allowedMentions: { repliedUser: false },
  });
  try {
    const source = text ? { url: text } : await resolveCaptionSource(message);
    const result = await service.convert(source);
    await progress.edit({
      content: 'Converted.',
      files: [resultFile(result)],
    });
  } catch (error) {
    onError?.(error);
    await progress.edit({ content: gifErrorText(error), files: [] });
  }
  return true;
}
