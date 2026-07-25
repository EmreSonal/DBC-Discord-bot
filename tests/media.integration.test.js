import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CaptionService, MAX_MEDIA_BYTES, probeMedia } from '../src/caption.js';
import { paths } from '../src/config.js';
import { runProcess, validateTools } from '../src/process.js';

test(
  'installed FFmpeg renders a bounded animated caption',
  { skip: process.env.RUN_MEDIA_TESTS !== '1' },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'death-by-bot-media-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.gif');
    const output = join(directory, 'caption.gif');

    await validateTools(paths);
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=640x120:rate=5',
      '-t',
      '1',
      '-loop',
      '0',
      source,
    ]);

    const input = await readFile(source);
    const service = new CaptionService({
      ffmpegPath: paths.ffmpeg,
      ffprobePath: paths.ffprobe,
      fontPath: paths.font,
      tmpDir: directory,
      fetchImpl: async () =>
        new Response(input, {
          headers: {
            'content-length': String(input.length),
            'content-type': 'image/gif',
          },
        }),
    });
    const result = await service.caption(
      { url: 'https://cdn.discordapp.com/attachments/1/2/source.gif', type: 'gif' },
      'THIS IS A MUCH LONGER FIRST LINE short',
    );
    await writeFile(output, result.buffer);

    assert.match(result.buffer.subarray(0, 6).toString('ascii'), /^GIF8[79]a$/);
    assert.ok(result.buffer.length <= MAX_MEDIA_BYTES);
    const media = await probeMedia(output, paths.ffprobe);
    assert.equal(media.width, 640);
    assert.ok(media.height > 120);

    const frames = await runProcess(paths.ffprobe, [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'default=nw=1:nk=1',
      output,
    ]);
    assert.ok(Number(frames.stdout.trim()) > 1);

    const frame = join(directory, 'frame.pgm');
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      output,
      '-frames:v',
      '1',
      '-pix_fmt',
      'gray',
      frame,
    ]);
    const pgm = await readFile(frame);
    const header = pgm.subarray(0, 128).toString('ascii').match(/^P5\s+(\d+)\s+(\d+)\s+255\s/);
    assert.ok(header);
    const pixels = pgm.subarray(header[0].length);
    const panelHeight = media.height - 120;
    const rows = [];

    for (let y = 0; y < panelHeight; y += 1) {
      const dark = [];
      for (let x = 0; x < media.width; x += 1) {
        if (pixels[y * media.width + x] < 128) dark.push(x);
      }
      if (dark.length) rows.push({ y, min: dark[0], max: dark.at(-1) });
    }

    const lines = [];
    for (const row of rows) {
      const line = lines.at(-1);
      if (!line || row.y > line.bottom + 2) {
        lines.push({ top: row.y, bottom: row.y, min: row.min, max: row.max });
      } else {
        line.bottom = row.y;
        line.min = Math.min(line.min, row.min);
        line.max = Math.max(line.max, row.max);
      }
    }

    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(Math.abs((line.min + line.max) / 2 - media.width / 2) <= 12);
    }
  },
);

test(
  'installed FFmpeg converts a captioned static PNG to GIF',
  { skip: process.env.RUN_MEDIA_TESTS !== '1' },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'death-by-bot-static-media-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.png');
    const output = join(directory, 'caption.gif');

    await validateTools(paths);
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:size=320x180',
      '-frames:v',
      '1',
      source,
    ]);

    const input = await readFile(source);
    const service = new CaptionService({
      ffmpegPath: paths.ffmpeg,
      ffprobePath: paths.ffprobe,
      fontPath: paths.font,
      tmpDir: directory,
      fetchImpl: async () =>
        new Response(input, {
          headers: {
            'content-length': String(input.length),
            'content-type': 'image/png',
          },
        }),
    });
    const result = await service.caption(
      { url: 'https://cdn.discordapp.com/attachments/1/2/source.png', type: 'png' },
      'STATIC IMAGE',
    );
    await writeFile(output, result.buffer);

    assert.match(result.buffer.subarray(0, 6).toString('ascii'), /^GIF8[79]a$/);
    assert.equal(result.name, 'caption.gif');
    assert.equal(result.contentType, 'image/gif');
    assert.ok(result.buffer.length <= MAX_MEDIA_BYTES);

    const frames = await runProcess(paths.ffprobe, [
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
    const video = JSON.parse(frames.stdout).streams?.[0];
    assert.equal(Number(video?.width), 320);
    assert.ok(Number(video?.height) > 180);
    assert.ok(Number(video?.nb_read_frames) >= 1);
  },
);
