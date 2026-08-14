import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat as statFile, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Embed } from 'discord.js';
import {
  CaptionQueue,
  CaptionService,
  MAX_MEDIA_BYTES,
  buildCaptionFilter,
  downloadMedia,
  handleCaptionInteraction,
  handleCaptionMessage,
  isAllowedDiscordUrl,
  probeMedia,
  resolveCaptionSource,
  sourceFromAttachment,
  sourceFromEmbed,
  wrapCaption,
} from '../src/caption.js';

const discordGif = 'https://cdn.discordapp.com/attachments/1/2/test.gif';
const discordMp4 = 'https://media.discordapp.net/attachments/1/2/test.mp4';
const discordPng = 'https://cdn.discordapp.com/attachments/1/2/test.png';
const discordJpeg = 'https://cdn.discordapp.com/attachments/1/2/test.jpeg';
const discordWebp = 'https://media.discordapp.net/attachments/1/2/test.webp';

const response = (body = 'gif', { status = 200, headers = {} } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: {
    get: (name) =>
      Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ??
      null,
  },
  body: Readable.from([Buffer.from(body)]),
});

const trackedResponse = (...args) => {
  const value = response(...args);
  let cancellations = 0;
  value.body.cancel = async () => {
    cancellations += 1;
    value.body.destroy();
  };
  return { value, cancellations: () => cancellations };
};

test('allows only HTTPS Discord media hosts', () => {
  assert.equal(isAllowedDiscordUrl(discordGif), true);
  assert.equal(isAllowedDiscordUrl('https://images-ext-2.discordapp.net/external/a/test.gif'), true);
  assert.equal(isAllowedDiscordUrl('http://cdn.discordapp.com/test.gif'), false);
  assert.equal(isAllowedDiscordUrl('https://cdn.discordapp.com.evil.test/test.gif'), false);
  assert.equal(isAllowedDiscordUrl('https://media.tenor.com/test.gif'), false);
});

test('resolves direct, replied, then embedded media', async () => {
  const direct = {
    attachments: new Map([['a', { url: discordPng, contentType: 'image/png' }]]),
    reference: {},
    fetchReference: async () => ({
      attachments: new Map([['b', { url: discordMp4, contentType: 'video/mp4' }]]),
    }),
  };
  assert.deepEqual(await resolveCaptionSource(direct), { url: discordPng, type: 'png' });

  const replied = {
    attachments: new Map(),
    embeds: [{ type: 'gifv', video: { proxyURL: discordMp4 } }],
    reference: {},
    fetchReference: async () => ({
      attachments: new Map([['b', { url: discordGif, contentType: 'image/gif' }]]),
    }),
  };
  assert.deepEqual(await resolveCaptionSource(replied), { url: discordGif, type: 'gif' });
  assert.deepEqual(sourceFromEmbed(replied.embeds[0]), { url: discordMp4, type: 'mp4' });
  assert.deepEqual(
    sourceFromEmbed(
      new Embed({
        type: 'gifv',
        video: {
          url: 'https://media.discordapp.net/external/1/video',
          proxy_url: 'https://media.discordapp.net/external/1/video',
        },
      }),
    ),
    { url: 'https://media.discordapp.net/external/1/video', type: 'mp4' },
  );

  assert.deepEqual(
    await resolveCaptionSource({
      attachments: [],
      reference: {},
      fetchReference: async () => ({
        attachments: [],
        embeds: [{ type: 'gifv', video: { proxyURL: discordMp4 } }],
      }),
    }),
    { url: discordMp4, type: 'mp4' },
  );
});

test('recognizes supported static image attachments and embeds', () => {
  assert.deepEqual(
    sourceFromAttachment({ url: discordPng, contentType: 'image/png' }),
    { url: discordPng, type: 'png' },
  );
  assert.deepEqual(
    sourceFromAttachment({ url: discordJpeg, contentType: 'image/jpeg' }),
    { url: discordJpeg, type: 'jpg' },
  );
  assert.deepEqual(
    sourceFromAttachment({
      url: 'https://cdn.discordapp.com/attachments/1/2/no-extension',
      contentType: 'image/webp; charset=binary',
    }),
    {
      url: 'https://cdn.discordapp.com/attachments/1/2/no-extension',
      type: 'webp',
    },
  );
  assert.deepEqual(
    sourceFromEmbed({ image: { proxyURL: discordWebp } }),
    { url: discordWebp, type: 'webp' },
  );
  assert.equal(
    sourceFromAttachment({
      url: 'https://cdn.discordapp.com/attachments/1/2/vector.svg',
      contentType: 'image/svg+xml',
    }),
    null,
  );
});

test('does not parse URLs from message text', async () => {
  await assert.rejects(
    resolveCaptionSource({ content: `!caption hello ${discordGif}`, attachments: [], embeds: [] }),
    /Attach a GIF/,
  );
  await assert.rejects(
    resolveCaptionSource({
      content: `!caption hello ${discordGif}`,
      attachments: [],
      embeds: [{ image: { proxyURL: discordGif } }],
    }),
    /Attach a GIF/,
  );
});

test('wraps at most four lines and enforces 200 code points', () => {
  const lines = wrapCaption('word '.repeat(40));
  assert.ok(lines.length <= 4);
  assert.equal(lines.join(' ').replace(/\s+/g, ' ').trim(), 'word '.repeat(40).trim());
  assert.deepEqual(wrapCaption('hello\nworld'), ['hello world']);
  assert.throws(() => wrapCaption('😀'.repeat(201)), /200 characters/);
  assert.throws(() => wrapCaption(' \n '), /required/);
});

test('cancels response bodies for rejected and oversized downloads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const denied = trackedResponse('denied', { status: 403 });
  await assert.rejects(
    downloadMedia(discordGif, join(directory, 'denied.gif'), {
      fetchImpl: async () => denied.value,
    }),
    /failed \(403\)/,
  );
  assert.equal(denied.cancellations(), 1);

  const redirect = trackedResponse('', {
    status: 302,
    headers: { location: 'https://evil.test/test.gif' },
  });
  await assert.rejects(
    downloadMedia(discordGif, join(directory, 'redirect.gif'), {
      fetchImpl: async () => redirect.value,
    }),
    /outside Discord/,
  );
  assert.equal(redirect.cancellations(), 1);

  const declared = trackedResponse('', {
    headers: { 'content-length': String(MAX_MEDIA_BYTES + 1) },
  });
  await assert.rejects(
    downloadMedia(discordGif, join(directory, 'large.gif'), {
      fetchImpl: async () => declared.value,
    }),
    /10 MiB/,
  );
  assert.equal(declared.cancellations(), 1);

  const streamed = join(directory, 'streamed.gif');
  const streaming = trackedResponse('1234');
  await assert.rejects(
    downloadMedia(discordGif, streamed, {
      fetchImpl: async () => streaming.value,
      maxBytes: 3,
    }),
    /10 MiB/,
  );
  assert.equal(streaming.cancellations(), 1);
  await assert.rejects(statFile(streamed));
});

test('probe enforces animated duration and decoded dimensions', async () => {
  const runner = async () => ({
    stdout: JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 480 }],
      format: { duration: '20' },
    }),
  });
  assert.deepEqual(await probeMedia('input.gif', 'ffprobe', runner), {
    width: 640,
    height: 480,
    duration: 20,
    fps: null,
  });

  await assert.rejects(
    probeMedia('input.gif', 'ffprobe', async () => ({
      stdout: JSON.stringify({
        streams: [{ codec_type: 'video', width: 640, height: 480 }],
        format: { duration: '20.1' },
      }),
    })),
    /20 seconds/,
  );
  await assert.rejects(
    probeMedia('input.gif', 'ffprobe', async () => ({
      stdout: JSON.stringify({
        streams: [{ codec_type: 'video', width: 5000, height: 4000 }],
        format: { duration: '1' },
      }),
    })),
    /dimensions/,
  );

  const staticRunner = async () => ({
    stdout: JSON.stringify({
      streams: [{ codec_type: 'video', width: 800, height: 600 }],
      format: {},
    }),
  });
  await assert.rejects(probeMedia('input.gif', 'ffprobe', staticRunner), /20 seconds/);
  assert.deepEqual(
    await probeMedia('input.png', 'ffprobe', staticRunner, { allowStaticImage: true }),
    { width: 800, height: 600, duration: null, fps: null },
  );
});

test('filter adds a caption panel and GIF palette without embedding user text', () => {
  const filter = buildCaptionFilter(
    ['quoted: text'],
    'C:\\Temp\\caption.txt',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    640,
  );
  assert.match(filter, /pad=.*color=white/);
  assert.match(filter, /fontcolor=black/);
  assert.match(filter, /expansion=none/);
  assert.match(filter, /boxw=640:boxh=\d+:text_align=C\+M:x=0:y=0/);
  assert.doesNotMatch(filter, /text_w/);
  assert.match(filter, /palettegen=stats_mode=diff/);
  assert.match(filter, /paletteuse=dither=bayer:bayer_scale=3/);
  assert.doesNotMatch(filter, /fps=/);
  assert.doesNotMatch(filter, /quoted: text/);
});

test('queue permits one active and five waiting jobs', async () => {
  const queue = new CaptionQueue();
  let release;
  const first = queue.run(() => new Promise((resolve) => (release = resolve)));
  const waiting = Array.from({ length: 5 }, (_, index) => queue.run(async () => index));
  await assert.rejects(queue.run(async () => 6), /queue is full/);
  release('first');
  assert.deepEqual(await Promise.all([first, ...waiting]), ['first', 0, 1, 2, 3, 4]);
});

test('service downscales a large render and removes its job directory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-service-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const renders = [];
  const runner = async (command, args) => {
    if (command === 'ffprobe') {
      return {
        stdout: JSON.stringify({
          streams: [{ codec_type: 'video', width: 800, height: 600 }],
          format: { duration: '2' },
        }),
      };
    }
    const output = args.at(-1);
    renders.push(args);
    await writeFile(output, 'GIF89a');
    if (output.includes('-800')) await truncate(output, MAX_MEDIA_BYTES + 1);
    return { stdout: '', stderr: '' };
  };
  const service = new CaptionService({
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    fontPath: 'C:\\Windows\\Fonts\\arialbd.ttf',
    fetchImpl: async () => response('GIF89a'),
    runner,
    tmpDir: directory,
  });

  const result = await service.caption({ url: discordGif, type: 'gif' }, 'hello');
  assert.equal(result.buffer.toString(), 'GIF89a');
  assert.equal(renders.length, 2);
  assert.ok(renders[0].includes('-loop'));
  const firstFilter = renders[0][renders[0].indexOf('-filter_complex') + 1];
  const secondFilter = renders[1][renders[1].indexOf('-filter_complex') + 1];
  assert.doesNotMatch(firstFilter, /fps=/);
  assert.doesNotMatch(firstFilter, /\[0:v\]scale=/);
  assert.match(firstFilter, /palettegen=stats_mode=diff/);
  assert.match(firstFilter, /paletteuse=dither=bayer:bayer_scale=3/);
  assert.match(secondFilter, /\[0:v\]scale=680:-2/);
  assert.deepEqual(await readdir(directory), []);
});

test('service accepts a static PNG and returns a GIF', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-static-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let probedInput;
  let renderArgs;
  const service = new CaptionService({
    fontPath: 'font.ttf',
    fetchImpl: async () => response('PNG'),
    runner: async (command, args) => {
      if (command === 'ffprobe') {
        probedInput = args.at(-1);
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 320, height: 180 }],
            format: {},
          }),
        };
      }
      renderArgs = args;
      await writeFile(args.at(-1), 'GIF89a');
      return { stdout: '', stderr: '' };
    },
    tmpDir: directory,
  });

  const result = await service.caption({ url: discordPng, type: 'png' }, 'hello');

  assert.match(probedInput, /input\.png$/u);
  assert.equal(result.buffer.toString(), 'GIF89a');
  assert.equal(result.name, 'caption.gif');
  assert.equal(result.contentType, 'image/gif');
  assert.match(renderArgs.at(-1), /caption-320\.gif$/u);
  assert.deepEqual(await readdir(directory), []);
});

test('service removes temporary files after processing failure', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-failure-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let renderFilter;
  const service = new CaptionService({
    fontPath: 'font.ttf',
    fetchImpl: async () => response('GIF89a'),
    runner: async (command, args) => {
      if (command === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 100, height: 100 }],
            format: { duration: '1' },
          }),
        };
      }
      renderFilter = args[args.indexOf('-filter_complex') + 1];
      throw new Error('render failed');
    },
    tmpDir: directory,
  });
  await assert.rejects(service.caption({ url: discordGif, type: 'gif' }, 'hello'), /Could not/);
  assert.match(renderFilter, /pad=.*color=white/);
  assert.doesNotMatch(renderFilter, /\[0:v\]scale=/);
  assert.match(renderFilter, /stats_mode=diff/);
  assert.deepEqual(await readdir(directory), []);
});

test('service cancels an in-progress render and removes its files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-cancel-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  let rendering;
  const started = new Promise((resolve) => {
    rendering = resolve;
  });
  const service = new CaptionService({
    fontPath: 'font.ttf',
    fetchImpl: async () => response('GIF89a'),
    runner: async (command, _args, { signal }) => {
      if (command === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 100, height: 100 }],
            format: { duration: '1' },
          }),
        };
      }
      rendering();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')));
      });
    },
    tmpDir: directory,
  });
  const pending = service.caption(
    { url: discordGif, type: 'gif' },
    'hello',
    { signal: controller.signal },
  );
  await started;

  controller.abort();

  await assert.rejects(pending, { code: 'cancelled' });
  assert.deepEqual(await readdir(directory), []);
});

test('service promptly removes cancelled jobs from the caption queue', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caption-queued-cancel-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  let releaseFirst;
  let markStarted;
  let renders = 0;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const service = new CaptionService({
    fontPath: 'font.ttf',
    fetchImpl: async () => response('GIF89a'),
    runner: async (command, args) => {
      if (command === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 100, height: 100 }],
            format: { duration: '1' },
          }),
        };
      }
      renders += 1;
      if (renders === 1) {
        markStarted();
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      await writeFile(args.at(-1), 'GIF89a');
      return { stdout: '', stderr: '' };
    },
    tmpDir: directory,
  });
  const first = service.caption({ url: discordGif, type: 'gif' }, 'first');
  await started;
  const queued = service.caption(
    { url: discordGif, type: 'gif' },
    'cancel me',
    { signal: controller.signal },
  );

  controller.abort();
  const cancelled = queued.catch((error) => error);
  const outcome = await Promise.race([
    cancelled,
    new Promise((resolve) => setImmediate(() => resolve('still pending'))),
  ]);
  const replacement = service.caption({ url: discordGif, type: 'gif' }, 'replacement');
  releaseFirst();
  await Promise.all([first, replacement]);

  assert.notEqual(outcome, 'still pending');
  assert.equal(outcome.code, 'cancelled');
  assert.equal(renders, 2);
  assert.deepEqual(await readdir(directory), []);
});

test('slash and prefix handlers send caption results', async () => {
  const edits = [];
  const calls = [];
  const service = {
    caption: async (source, text) => {
      assert.equal(text, 'hello');
      calls.push(source);
      return { buffer: Buffer.from('gif'), name: 'caption.gif' };
    },
  };
  const interaction = {
    options: {
      getAttachment: () => ({ url: discordPng, contentType: 'image/png' }),
      getString: () => 'hello',
    },
    deferReply: async () => edits.push('defer'),
    editReply: async (payload) => edits.push(payload),
  };
  await handleCaptionInteraction(interaction, service);
  assert.equal(edits[0], 'defer');
  assert.equal(edits[1].files[0].name, 'caption.gif');
  assert.deepEqual(calls[0], { url: discordPng, type: 'png' });

  const events = [];
  const message = {
    content: '!caption hello',
    attachments: [],
    reference: {},
    reply: async () => {
      events.push('reply');
      return { edit: async (payload) => events.push(payload) };
    },
    fetchReference: async () => {
      events.push('fetch');
      return {
        attachments: [{ url: discordGif, contentType: 'image/gif' }],
      };
    },
  };
  assert.equal(await handleCaptionMessage(message, service), true);
  assert.equal(events[0], 'reply');
  assert.equal(events[1], 'fetch');
  assert.equal(events[2].files[0].name, 'caption.gif');
  assert.deepEqual(calls[1], { url: discordGif, type: 'gif' });
  assert.equal(await handleCaptionMessage({ content: '!other' }, service), false);
});
