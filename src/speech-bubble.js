import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CaptionError,
  CaptionQueue,
  MAX_MEDIA_BYTES,
  downloadMedia,
  isAllowedDiscordUrl,
  probeMedia,
  resolveCaptionSource,
  sourceFromAttachment,
} from './caption.js';
import { runProcess } from './process.js';

const STATIC_IMAGE_TYPES = new Set(['png', 'jpg', 'webp']);
const SUPPORTED_MEDIA_TYPES = new Set(['gif', 'mp4', ...STATIC_IMAGE_TYPES]);

export class SpeechBubbleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SpeechBubbleError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new SpeechBubbleError(code, message);
};

const requireActive = (signal) => {
  if (signal?.aborted) fail('cancelled', 'Speech-bubble processing was cancelled.');
};

const normalizeType = (value) => {
  const type = String(value || '').toLowerCase();
  return type === 'jpeg' ? 'jpg' : type;
};

const rounded = (value) => Math.round(value * 1000) / 1000;

export function speechBubbleGeometry(width, height) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new TypeError('Speech-bubble dimensions must be positive integers.');
  }

  // Use pixel-space endpoints so the curve begins exactly at both top corners.
  const horizontalExtent = Math.max(0, width - 1);
  const maximumDepth = Math.max(0, Math.min(height - 1, height * 0.25));
  const curveDepth = Math.max(0.5, maximumDepth / 1.3);
  return Object.freeze({
    centerX: rounded(horizontalExtent * 0.5),
    radiusX: rounded(Math.max(0.5, horizontalExtent * 0.5)),
    radiusY: rounded(curveDepth),
    tailBaseY: rounded(Math.min(maximumDepth, curveDepth * 0.7)),
    tailTipY: rounded(maximumDepth),
    tailLeftX: rounded(width * 0.57),
    tailRightX: rounded(width * 0.75),
    tailTipX: rounded(width * 0.68),
  });
}

export function buildSpeechBubbleFilter(width, height, fps) {
  const geometry = speechBubbleGeometry(width, height);
  const {
    centerX,
    radiusX,
    radiusY,
    tailBaseY,
    tailTipY,
    tailLeftX,
    tailRightX,
    tailTipX,
  } = geometry;
  const tailHeight = rounded(Math.max(1, tailTipY - tailBaseY));
  const leftSlope = rounded(tailTipX - tailLeftX);
  const rightSlope = rounded(tailTipX - tailRightX);
  const leftEdge = `${tailLeftX}+(${leftSlope})*(Y-${tailBaseY})/${tailHeight}`;
  const rightEdge = `${tailRightX}+(${rightSlope})*(Y-${tailBaseY})/${tailHeight}`;
  // A parabola keeps a finite slope at each corner. A half ellipse would have
  // a vertical tangent there, which becomes a visibly jagged wall in a GIF.
  const curve = `${radiusY}*(1-pow((X-${centerX})/${radiusX},2))`;
  const arc = `between(X,0,${width - 1})*lte(Y,${curve})`;
  const tail = `between(Y,${tailBaseY},${tailTipY})*gte(X,${leftEdge})*lte(X,${rightEdge})`;
  const alpha = `if(gt(${arc}+${tail},0),0,alpha(X,Y))`;

  return (
    `[0:v]fps=${fps},scale=${width}:${height}:flags=lanczos,format=rgba,` +
    `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alpha}',split[v0][v1];` +
    '[v1]palettegen=stats_mode=full:reserve_transparent=1:transparency_color=ffffff[p];' +
    '[v0][p]paletteuse=dither=sierra2_4a:alpha_threshold=128[out]'
  );
}

const outputDimensions = (sourceWidth, sourceHeight, maxWidth) => {
  const width = Math.min(maxWidth, sourceWidth);
  const height = Math.max(1, Math.round((sourceHeight * width) / sourceWidth));
  return { width, height };
};

export class SpeechBubbleService {
  constructor({
    ffmpegPath = 'ffmpeg',
    ffprobePath = 'ffprobe',
    fetchImpl = globalThis.fetch,
    runner = runProcess,
    tmpDir = tmpdir(),
    queue = new CaptionQueue(),
  } = {}) {
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.tmpDir = tmpDir;
    this.queue = queue;
  }

  create(source, { signal } = {}) {
    const normalized = {
      ...source,
      type: normalizeType(source?.type),
    };
    if (
      !normalized.url ||
      !SUPPORTED_MEDIA_TYPES.has(normalized.type) ||
      !isAllowedDiscordUrl(normalized.url)
    ) {
      return Promise.reject(
        new SpeechBubbleError(
          'url',
          'Only supported Discord-hosted images and GIFs are accepted.',
        ),
      );
    }

    return this.queue.run(
      () => {
        requireActive(signal);
        return this.#create(normalized, signal);
      },
      { signal },
    );
  }

  async #create(source, signal) {
    requireActive(signal);
    const directory = await mkdtemp(join(this.tmpDir, 'death-by-bot-speech-bubble-'));
    const input = join(directory, `input.${source.type}`);

    try {
      await downloadMedia(source.url, input, {
        fetchImpl: this.fetchImpl,
        signal,
      });
      const media = await probeMedia(input, this.ffprobePath, this.runner, {
        signal,
        allowStaticImage: STATIC_IMAGE_TYPES.has(source.type),
      });

      for (const [maxWidth, fps] of [
        [640, 15],
        [480, 12],
      ]) {
        requireActive(signal);
        const { width, height } = outputDimensions(media.width, media.height, maxWidth);
        const output = join(directory, `speech-bubble-${maxWidth}.gif`);
        const filter = buildSpeechBubbleFilter(width, height, fps);
        try {
          await this.runner(
            this.ffmpegPath,
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              '-i',
              input,
              '-filter_complex',
              filter,
              '-map',
              '[out]',
              '-an',
              '-loop',
              '0',
              '-gifflags',
              '-offsetting',
              output,
            ],
            { timeoutMs: 60_000, maxBuffer: 512 * 1024, signal },
          );
        } catch {
          requireActive(signal);
          fail('render', 'Could not create a speech-bubble GIF from that media.');
        }
        requireActive(signal);
        if ((await stat(output)).size <= MAX_MEDIA_BYTES) {
          return {
            buffer: await readFile(output),
            name: 'speech-bubble.gif',
            contentType: 'image/gif',
          };
        }
        await rm(output, { force: true });
      }
      fail('size', 'Speech-bubble GIF is larger than 10 MiB.');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

const resultFile = (result) => ({ attachment: result.buffer, name: result.name });
const errorText = (error) =>
  error instanceof SpeechBubbleError || error instanceof CaptionError
    ? error.message
    : 'Could not create a speech-bubble GIF from that media.';

export async function handleSpeechBubbleInteraction(interaction, service, { onError } = {}) {
  await interaction.deferReply();
  try {
    const attachment = interaction.options.getAttachment('image', true);
    const source = sourceFromAttachment(attachment);
    if (!source) fail('source', 'Attach a GIF, MP4, PNG, JPEG, or WebP image.');
    const result = await service.create(source);
    await interaction.editReply({ files: [resultFile(result)] });
  } catch (error) {
    onError?.(error);
    await interaction.editReply({ content: errorText(error), files: [] });
  }
}

export async function handleSpeechBubbleMessage(message, service, { onError } = {}) {
  const progress = await message.reply({
    content: 'Creating speech-bubble GIF...',
    allowedMentions: { repliedUser: false },
  });
  try {
    const source = await resolveCaptionSource(message);
    const result = await service.create(source);
    await progress.edit({
      content: 'Speech-bubble GIF created.',
      files: [resultFile(result)],
    });
  } catch (error) {
    onError?.(error);
    await progress.edit({ content: errorText(error), files: [] });
  }
}
