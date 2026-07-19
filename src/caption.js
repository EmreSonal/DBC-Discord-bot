import { open, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from './process.js';

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_DURATION = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export class CaptionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CaptionError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new CaptionError(code, message);
};

const values = (collection) => {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (typeof collection.values === 'function') return [...collection.values()];
  return Object.values(collection);
};

const mediaType = (url, contentType = '', name = '') => {
  const mime = contentType.toLowerCase().split(';', 1)[0];
  if (mime === 'image/gif') return 'gif';
  if (mime === 'video/mp4') return 'mp4';

  let path = `${name} ${url}`.toLowerCase();
  try {
    path = decodeURIComponent(path);
  } catch {}
  return path.match(/\.(gif|mp4)(?:$|[\s/?#])/i)?.[1]?.toLowerCase() || null;
};

export function isAllowedDiscordUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' &&
      (host === 'cdn.discordapp.com' ||
        host === 'media.discordapp.net' ||
        /^images-ext-\d+\.discordapp\.net$/.test(host))
    );
  } catch {
    return false;
  }
}

export function sourceFromAttachment(attachment) {
  if (!attachment) return null;

  for (const url of [attachment.url, attachment.proxyURL]) {
    const type = mediaType(url, attachment.contentType, attachment.name);
    if (url && type && isAllowedDiscordUrl(url)) return { url, type };
  }
  return null;
}

export function sourceFromEmbed(embed) {
  if (!embed) return null;
  const embedType = embed.data?.type ?? embed.type;
  const candidates = [
    ['video', embed.video?.proxyURL],
    ['video', embed.video?.url],
    ['image', embed.image?.proxyURL],
    ['image', embed.image?.url],
    ['image', embed.thumbnail?.proxyURL],
    ['image', embed.thumbnail?.url],
  ];

  for (const [kind, url] of candidates) {
    const type = mediaType(url) || (embedType === 'gifv' && kind === 'video' ? 'mp4' : null);
    if (url && type && isAllowedDiscordUrl(url)) return { url, type };
  }
  return null;
}

const firstAttachment = (message) => {
  for (const attachment of values(message?.attachments)) {
    const source = sourceFromAttachment(attachment);
    if (source) return source;
  }
  return null;
};

const firstEmbed = (message) => {
  for (const embed of values(message?.embeds)) {
    const source = sourceFromEmbed(embed);
    if (source) return source;
  }
  return null;
};

export async function resolveCaptionSource(message, options = {}) {
  const direct = firstAttachment(message);
  if (direct) return direct;

  let referenced = options.referencedMessage;
  if (referenced === undefined && message?.reference && message.fetchReference) {
    try {
      referenced = await message.fetchReference();
    } catch {
      fail('reference', 'Could not read the replied-to message.');
    }
  }

  const repliedAttachment = firstAttachment(referenced);
  if (repliedAttachment) return repliedAttachment;

  const embedded = firstEmbed(referenced);
  if (embedded) return embedded;
  fail('source', 'Attach a GIF or reply to a GIF.');
}

const codePoints = (text) => [...text];

const wrapAt = (text, width) => {
  const lines = [];
  let line = [];

  for (const word of text.split(' ')) {
    let remaining = codePoints(word);
    if (line.length && line.length + 1 + remaining.length <= width) {
      line.push(' ', ...remaining);
      continue;
    }
    if (line.length) lines.push(line.join(''));
    line = [];
    while (remaining.length > width) {
      lines.push(remaining.splice(0, width).join(''));
    }
    line = remaining;
  }
  if (line.length) lines.push(line.join(''));
  return lines;
};

export function wrapCaption(input) {
  const text = String(input ?? '').trim().replace(/\s+/gu, ' ');
  if (!text) fail('text', 'Caption text is required.');
  if (codePoints(text).length > 200) fail('text', 'Caption text must be 200 characters or fewer.');

  let low = Math.min(36, codePoints(text).length);
  let high = Math.max(low, codePoints(text).length);
  let lines = [text];
  while (low <= high) {
    const width = Math.floor((low + high) / 2);
    const candidate = wrapAt(text, width);
    if (candidate.length <= 4) {
      lines = candidate;
      high = width - 1;
    } else {
      low = width + 1;
    }
  }
  return lines;
}

const bodyChunks = async function* (body) {
  if (body?.[Symbol.asyncIterator]) {
    yield* body;
    return;
  }
  const reader = body?.getReader?.();
  if (!reader) fail('download', 'The media response was empty.');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
};

export async function downloadMedia(
  value,
  destination,
  {
    fetchImpl = globalThis.fetch,
    maxBytes = MAX_MEDIA_BYTES,
    maxRedirects = 5,
    timeoutMs = 30_000,
  } = {},
) {
  if (!isAllowedDiscordUrl(value)) fail('url', 'Only Discord-hosted GIFs are supported.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let current = new URL(value);

  try {
    for (let redirects = 0; ; redirects += 1) {
      let response;
      try {
        response = await fetchImpl(current, { redirect: 'manual', signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) fail('download', 'GIF download timed out.');
        fail('download', 'Could not download that GIF.');
      }

      if (REDIRECTS.has(response.status)) {
        if (redirects >= maxRedirects) fail('download', 'Too many media redirects.');
        const location = response.headers.get('location');
        if (!location) fail('download', 'Invalid media redirect.');
        current = new URL(location, current);
        if (!isAllowedDiscordUrl(current)) fail('url', 'Media redirected outside Discord.');
        await response.body?.cancel?.();
        continue;
      }
      if (!response.ok) fail('download', `GIF download failed (${response.status}).`);

      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        fail('size', 'GIF must be 10 MiB or smaller.');
      }

      const file = await open(destination, 'wx');
      let bytes = 0;
      try {
        for await (const chunkValue of bodyChunks(response.body)) {
          const chunk = Buffer.from(chunkValue);
          bytes += chunk.length;
          if (bytes > maxBytes) fail('size', 'GIF must be 10 MiB or smaller.');
          await file.write(chunk);
        }
      } catch (error) {
        await file.close();
        await rm(destination, { force: true });
        throw error;
      }
      await file.close();
      if (!bytes) {
        await rm(destination, { force: true });
        fail('download', 'The media response was empty.');
      }
      return { bytes, url: current.href };
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function probeMedia(file, ffprobePath, runner = runProcess) {
  let result;
  try {
    result = await runner(
      ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration:stream=codec_type,width,height',
        '-of',
        'json',
        file,
      ],
      { timeoutMs: 60_000, maxBuffer: 256 * 1024 },
    );
  } catch {
    fail('probe', 'Could not read that GIF.');
  }

  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    fail('probe', 'Could not read that GIF.');
  }
  const video = data.streams?.find((stream) => stream.codec_type === 'video');
  const width = Number(video?.width);
  const height = Number(video?.height);
  const duration = Number(data.format?.duration);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail('probe', 'Could not read that GIF.');
  }
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION) {
    fail('duration', 'GIF duration must be 20 seconds or shorter.');
  }
  if (width * height > MAX_PIXELS) fail('dimensions', 'GIF dimensions are too large.');
  return { width, height, duration };
}

const filterPath = (path) =>
  path.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "\\'");

export function buildCaptionFilter(lines, captionFile, fontFile, width, fps) {
  const longest = Math.max(...lines.map((line) => codePoints(line).length));
  const fontSize = Math.max(12, Math.min(42, Math.floor(width / (longest * 0.62))));
  const lineSpacing = Math.max(2, Math.round(fontSize * 0.15));
  const panel = Math.ceil(lines.length * fontSize + (lines.length - 1) * lineSpacing + 24);
  const draw =
    `drawtext=fontfile='${filterPath(fontFile)}':textfile='${filterPath(captionFile)}'` +
    `:expansion=none:fontcolor=black:fontsize=${fontSize}:line_spacing=${lineSpacing}` +
    `:box=1:boxcolor=white:boxw=${width}:boxh=${panel}:text_align=C+M:x=0:y=0`;
  return (
    `[0:v]fps=${fps},scale=${width}:-2:flags=lanczos,` +
    `pad=iw:ih+${panel}:0:${panel}:color=white,${draw},split[v0][v1];` +
    '[v1]palettegen=stats_mode=full[p];[v0][p]paletteuse=dither=sierra2_4a[out]'
  );
}

export class CaptionQueue {
  constructor(maxPending = 5) {
    this.maxPending = maxPending;
    this.active = false;
    this.pending = [];
  }

  run(task) {
    if (this.active) {
      if (this.pending.length >= this.maxPending) {
        return Promise.reject(new CaptionError('busy', 'Caption queue is full. Try again later.'));
      }
      return new Promise((resolve, reject) => this.pending.push({ task, resolve, reject }));
    }
    return this.#start(task);
  }

  async #start(task) {
    this.active = true;
    try {
      return await task();
    } finally {
      this.active = false;
      const next = this.pending.shift();
      if (next) this.#start(next.task).then(next.resolve, next.reject);
    }
  }
}

export class CaptionService {
  constructor({
    ffmpegPath = 'ffmpeg',
    ffprobePath = 'ffprobe',
    fontPath,
    fetchImpl = globalThis.fetch,
    runner = runProcess,
    tmpDir = tmpdir(),
  } = {}) {
    if (!fontPath) fail('font', 'A caption font is required.');
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.fontPath = fontPath;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.tmpDir = tmpDir;
    this.queue = new CaptionQueue();
  }

  caption(source, text) {
    const normalized =
      typeof source === 'string' ? { url: source, type: mediaType(source) } : source;
    if (
      !normalized?.url ||
      !['gif', 'mp4'].includes(normalized.type) ||
      !isAllowedDiscordUrl(normalized.url)
    ) {
      return Promise.reject(new CaptionError('url', 'Only Discord-hosted GIFs are supported.'));
    }
    const lines = wrapCaption(text);
    return this.queue.run(() => this.#caption(normalized, lines));
  }

  async #caption(source, lines) {
    const directory = await mkdtemp(join(this.tmpDir, 'death-by-bot-caption-'));
    const input = join(directory, `input.${source.type}`);
    const captionFile = join(directory, 'caption.txt');

    try {
      await writeFile(captionFile, lines.join('\n'), 'utf8');
      await downloadMedia(source.url, input, { fetchImpl: this.fetchImpl });
      const media = await probeMedia(input, this.ffprobePath, this.runner);

      for (const [maxWidth, fps] of [
        [640, 15],
        [480, 12],
      ]) {
        const width = Math.min(maxWidth, media.width);
        const output = join(directory, `caption-${maxWidth}.gif`);
        const filter = buildCaptionFilter(lines, captionFile, this.fontPath, width, fps);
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
              output,
            ],
            { timeoutMs: 60_000, maxBuffer: 512 * 1024 },
          );
        } catch {
          fail('render', 'Could not caption that GIF.');
        }
        if ((await stat(output)).size <= MAX_MEDIA_BYTES) {
          return {
            buffer: await readFile(output),
            name: 'caption.gif',
            contentType: 'image/gif',
          };
        }
        await rm(output, { force: true });
      }
      fail('size', 'Captioned GIF is larger than 10 MiB.');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

const resultFile = (result) => ({ attachment: result.buffer, name: result.name });
const errorText = (error) =>
  error instanceof CaptionError ? error.message : 'Could not caption that GIF.';

export async function handleCaptionInteraction(
  interaction,
  service,
  { textOption = 'text', attachmentOption = 'gif', onError } = {},
) {
  await interaction.deferReply();
  try {
    const attachment = interaction.options.getAttachment(attachmentOption, true);
    const source = sourceFromAttachment(attachment);
    if (!source) fail('source', 'Attach a GIF or MP4 GIF.');
    const result = await service.caption(source, interaction.options.getString(textOption, true));
    await interaction.editReply({ files: [resultFile(result)] });
  } catch (error) {
    onError?.(error);
    await interaction.editReply({ content: errorText(error), files: [] });
  }
}

const commandText = (content, prefix) => {
  if (typeof content !== 'string') return null;
  if (content.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  if (content.length > prefix.length && !/\s/u.test(content[prefix.length])) return null;
  return content.slice(prefix.length).trim();
};

export async function handleCaptionMessage(
  message,
  service,
  { prefix = '!caption', onError } = {},
) {
  const text = commandText(message?.content, prefix);
  if (text === null) return false;
  const progress = await message.reply({
    content: 'Captioning…',
    allowedMentions: { repliedUser: false },
  });
  try {
    const source = await resolveCaptionSource(message);
    const result = await service.caption(source, text);
    await progress.edit({ content: 'Captioned.', files: [resultFile(result)] });
  } catch (error) {
    onError?.(error);
    await progress.edit({ content: errorText(error), files: [] });
  }
  return true;
}
