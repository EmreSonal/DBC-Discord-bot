import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  buildSpeechBubbleFilter,
  handleSpeechBubbleInteraction,
  handleSpeechBubbleMessage,
  speechBubbleGeometry,
  SpeechBubbleService,
} from '../src/speech-bubble.js';

const discordGif = 'https://cdn.discordapp.com/attachments/1/2/test.gif';
const discordPng = 'https://cdn.discordapp.com/attachments/1/2/test.png';

const response = (body = 'image') => ({
  status: 200,
  ok: true,
  headers: { get: () => null },
  body: Readable.from([Buffer.from(body)]),
});

test('speech-bubble geometry starts at the corners with a compact downward tail', () => {
  const geometry = speechBubbleGeometry(640, 360);

  assert.equal(geometry.centerX, 319.5);
  assert.equal(geometry.radiusX, 319.5);
  assert.equal(geometry.centerX - geometry.radiusX, 0);
  assert.equal(geometry.centerX + geometry.radiusX, 639);
  assert.equal(geometry.radiusY, 69.231);
  assert.ok(geometry.tailBaseY < geometry.tailTipY);
  assert.ok(geometry.tailLeftX < geometry.tailTipX);
  assert.ok(geometry.tailTipX < geometry.tailRightX);
  assert.equal(geometry.tailTipY, 360 * 0.25);
  assert.throws(() => speechBubbleGeometry(0, 100), /positive integers/);
});

test('filter cuts alpha while reserving GIF transparency', () => {
  const filter = buildSpeechBubbleFilter(320, 180);

  assert.doesNotMatch(filter, /fps=/);
  assert.doesNotMatch(filter, /\[0:v\]scale=/);
  assert.match(filter, /format=rgba/);
  assert.ok(filter.includes('1-pow((X-'));
  assert.ok(filter.includes("a='if(gt("));
  assert.ok(filter.includes('alpha(X,Y)'));
  assert.match(filter, /palettegen=stats_mode=diff.*reserve_transparent=1/);
  assert.match(filter, /paletteuse=dither=bayer:bayer_scale=3.*alpha_threshold=128/);

  const downscaled = buildSpeechBubbleFilter(160, 90, 320, 180);
  assert.match(downscaled, /\[0:v\]scale=160:90/);
});
test('service converts a static image to a bounded GIF and cleans temporary files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'speech-bubble-service-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let renderArgs;
  const service = new SpeechBubbleService({
    fetchImpl: async () => response('PNG'),
    runner: async (command, args) => {
      if (command === 'ffprobe') {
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

  const result = await service.create({ url: discordPng, type: 'png' });

  assert.equal(result.buffer.toString(), 'GIF89a');
  assert.equal(result.name, 'speech-bubble.gif');
  assert.equal(result.contentType, 'image/gif');
  assert.match(renderArgs[renderArgs.indexOf('-filter_complex') + 1], /alpha_threshold=128/);
  assert.deepEqual(await readdir(directory), []);
});

test('service rejects unsupported sources before downloading', async () => {
  let fetched = false;
  const service = new SpeechBubbleService({
    fetchImpl: async () => {
      fetched = true;
      return response();
    },
  });

  await assert.rejects(
    service.create({ url: 'https://example.com/image.png', type: 'png' }),
    /Discord-hosted/,
  );
  await assert.rejects(
    service.create({ url: discordPng, type: 'svg' }),
    /supported/,
  );
  assert.equal(fetched, false);
});

test('slash and prefix handlers return speech-bubble GIF files', async () => {
  const calls = [];
  const service = {
    create: async (source) => {
      calls.push(source);
      return { buffer: Buffer.from('gif'), name: 'speech-bubble.gif' };
    },
  };
  const interactionEdits = [];
  const interaction = {
    options: {
      getAttachment: () => ({ url: discordPng, contentType: 'image/png' }),
    },
    deferReply: async () => {},
    editReply: async (payload) => interactionEdits.push(payload),
  };

  await handleSpeechBubbleInteraction(interaction, service);
  assert.equal(interactionEdits[0].files[0].name, 'speech-bubble.gif');
  assert.deepEqual(calls[0], { url: discordPng, type: 'png' });

  const messageEdits = [];
  const message = {
    attachments: [{ url: discordGif, contentType: 'image/gif' }],
    reply: async () => ({
      edit: async (payload) => messageEdits.push(payload),
    }),
  };
  await handleSpeechBubbleMessage(message, service);
  assert.equal(messageEdits[0].files[0].name, 'speech-bubble.gif');
  assert.deepEqual(calls[1], { url: discordGif, type: 'gif' });
});
