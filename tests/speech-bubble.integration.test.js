import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { paths } from '../src/config.js';
import { runProcess } from '../src/process.js';
import {
  speechBubbleGeometry,
  SpeechBubbleService,
} from '../src/speech-bubble.js';

test(
  'real FFmpeg preserves animation and cuts a transparent speech bubble',
  { skip: process.env.RUN_MEDIA_TESTS !== '1' },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'speech-bubble-integration-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.gif');
    const output = join(directory, 'speech-bubble.gif');
    const alpha = join(directory, 'alpha.raw');

    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=8:duration=1',
      '-loop',
      '0',
      source,
    ]);

    const input = await readFile(source);
    const service = new SpeechBubbleService({
      ffmpegPath: paths.ffmpeg,
      ffprobePath: paths.ffprobe,
      tmpDir: directory,
      fetchImpl: async () =>
        new Response(input, {
          headers: {
            'content-length': String(input.length),
            'content-type': 'image/gif',
          },
        }),
    });
    const result = await service.create({
      url: 'https://cdn.discordapp.com/attachments/1/2/source.gif',
      type: 'gif',
    });
    await writeFile(output, result.buffer);

    assert.match(result.buffer.subarray(0, 6).toString('ascii'), /^GIF8[79]a$/);
    const probe = await runProcess(paths.ffprobe, [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,nb_read_frames',
      '-of',
      'json',
      output,
    ]);
    const stream = JSON.parse(probe.stdout).streams?.[0];
    const frameCount = Number(stream?.nb_read_frames);
    assert.equal(Number(stream?.width), 320);
    assert.equal(Number(stream?.height), 180);
    assert.ok(frameCount >= 8);

    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      output,
      '-vf',
      'alphaextract',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      alpha,
    ]);
    const pixels = await readFile(alpha);
    const geometry = speechBubbleGeometry(320, 180);
    const frameBytes = 320 * 180;
    const pixel = (frame, x, y) =>
      pixels[frame * frameBytes + Math.round(y) * 320 + Math.round(x)];

    assert.equal(pixels.length, frameBytes * frameCount);
    for (let frame = 0; frame < frameCount; frame += 1) {
      assert.equal(pixel(frame, 0, 0), 0);
      assert.equal(pixel(frame, 319, 0), 0);
      assert.equal(pixel(frame, 0, 1), 255);
      assert.equal(pixel(frame, 319, 1), 255);
      assert.equal(pixel(frame, geometry.centerX, 2), 0);
      assert.equal(pixel(frame, geometry.tailTipX, geometry.tailTipY - 2), 0);
      assert.equal(pixel(frame, 20, geometry.tailTipY + 4), 255);
      assert.equal(pixel(frame, geometry.centerX, 170), 255);
    }
  },
);

test(
  'real FFmpeg converts a static PNG into a transparent speech-bubble GIF',
  { skip: process.env.RUN_MEDIA_TESTS !== '1' },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'speech-bubble-static-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.png');
    const output = join(directory, 'speech-bubble.gif');

    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:size=240x240',
      '-frames:v',
      '1',
      source,
    ]);
    const input = await readFile(source);
    const service = new SpeechBubbleService({
      ffmpegPath: paths.ffmpeg,
      ffprobePath: paths.ffprobe,
      tmpDir: directory,
      fetchImpl: async () =>
        new Response(input, {
          headers: {
            'content-length': String(input.length),
            'content-type': 'image/png',
          },
        }),
    });
    const result = await service.create({
      url: 'https://cdn.discordapp.com/attachments/1/2/source.png',
      type: 'png',
    });
    await writeFile(output, result.buffer);

    assert.match(result.buffer.subarray(0, 6).toString('ascii'), /^GIF8[79]a$/);
    const probe = await runProcess(paths.ffprobe, [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,nb_read_frames',
      '-of',
      'json',
      output,
    ]);
    const stream = JSON.parse(probe.stdout).streams?.[0];
    assert.equal(Number(stream?.width), 240);
    assert.equal(Number(stream?.height), 240);
    assert.equal(Number(stream?.nb_read_frames), 1);
  },
);
