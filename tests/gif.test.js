import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  GifService,
  buildGifFilter,
  gifSourceFrom,
  handleGifInteraction,
  handleGifMessage,
} from '../src/gif.js';

const discordGif = 'https://cdn.discordapp.com/attachments/1/2/test.gif';
const publicLookup = async () => [{ address: '93.184.216.34' }];

const response = (body = 'data', { status = 200 } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => null },
  body: Readable.from([Buffer.from(body)]),
});

test('buildGifFilter preserves resolution and drops the fps filter', () => {
  const filter = buildGifFilter(640, 640);
  assert.doesNotMatch(filter, /fps=/);
  assert.doesNotMatch(filter, /\[0:v\]scale=/);
  assert.match(filter, /palettegen=stats_mode=diff/);
  assert.match(filter, /paletteuse=dither=bayer:bayer_scale=3/);

  const downscaled = buildGifFilter(480, 640);
  assert.match(downscaled, /\[0:v\]scale=480:-2:flags=lanczos/);
});

test('gifSourceFrom requires exactly one source', () => {
  const attachment = { url: discordGif, contentType: 'image/gif' };
  assert.deepEqual(gifSourceFrom(attachment, null), { url: discordGif, type: 'gif' });
  assert.deepEqual(gifSourceFrom(null, 'https://a.com/x.mp4'), { url: 'https://a.com/x.mp4' });
  assert.throws(() => gifSourceFrom(attachment, 'https://a.com/x.mp4'), /not both/);
  assert.throws(() => gifSourceFrom(null, null), /attachment or a media URL/);
  assert.throws(() => gifSourceFrom(null, '   '), /attachment or a media URL/);
});

test('converts an attachment to a GIF with well-formed ffmpeg args', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gif-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let renderArgs;
  const service = new GifService({
    fetchImpl: async () => response('GIF89a'),
    tmpDir: directory,
    runner: async (cmd, args) => {
      if (cmd === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [
              { codec_type: 'video', width: 320, height: 180, avg_frame_rate: '10/1' },
            ],
            format: { duration: '2' },
          }),
        };
      }
      renderArgs = args;
      await writeFile(args.at(-1), 'GIF89a');
      return { stdout: '', stderr: '' };
    },
  });

  const result = await service.convert({ url: discordGif, type: 'gif' });
  assert.equal(result.buffer.toString(), 'GIF89a');
  assert.equal(result.name, 'converted.gif');
  assert.equal(result.contentType, 'image/gif');
  assert.ok(renderArgs.includes('-loop'));
  assert.ok(renderArgs.includes('[out]'));
  assert.ok(renderArgs.includes('-an'));
  const filter = renderArgs[renderArgs.indexOf('-filter_complex') + 1];
  assert.doesNotMatch(filter, /fps=/);
  assert.doesNotMatch(filter, /\[0:v\]scale=/);
  assert.match(filter, /palettegen=stats_mode=diff/);
});

test('converts a direct URL to a GIF', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gif-url-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let renderArgs;
  const service = new GifService({
    lookupFn: publicLookup,
    fetchImpl: async () => response('PNGDATA'),
    tmpDir: directory,
    runner: async (cmd, args) => {
      if (cmd === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 100, height: 100 }],
            format: {},
          }),
        };
      }
      renderArgs = args;
      await writeFile(args.at(-1), 'GIF89a');
      return { stdout: '', stderr: '' };
    },
  });

  const result = await service.convert({ url: 'https://example.com/a.png' });
  assert.equal(result.name, 'converted.gif');
  assert.match(
    renderArgs[renderArgs.indexOf('-filter_complex') + 1],
    /palettegen=stats_mode=diff/,
  );
});

test('rejects a private URL before downloading', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gif-ssrf-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let fetched = false;
  const service = new GifService({
    lookupFn: async () => [{ address: '192.168.1.1' }],
    fetchImpl: async () => {
      fetched = true;
      return response('data');
    },
    tmpDir: directory,
  });

  await assert.rejects(
    service.convert({ url: 'https://internal.example/a.png' }),
    /private address/,
  );
  assert.equal(fetched, false);
});

test('slash and prefix handlers return a GIF file', async () => {
  const service = {
    convert: async () => ({ buffer: Buffer.from('gif'), name: 'converted.gif' }),
  };
  const edits = [];
  const interaction = {
    options: {
      getAttachment: () => ({ url: discordGif, contentType: 'image/gif' }),
      getString: () => null,
    },
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  };
  await handleGifInteraction(interaction, service);
  assert.equal(edits[0].files[0].name, 'converted.gif');

  const messageEdits = [];
  const message = {
    content: '!gif https://example.com/a.png',
    attachments: [],
    reply: async () => ({ edit: async (payload) => messageEdits.push(payload) }),
  };
  assert.equal(await handleGifMessage(message, service), true);
  assert.equal(messageEdits[0].files[0].name, 'converted.gif');
  assert.equal(await handleGifMessage({ content: '!other' }, service), false);
});
