import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CaptionService, probeMedia } from '../src/caption.js';
import { paths } from '../src/config.js';
import { runProcess, validateTools } from '../src/process.js';

// Minimal GIF parser: extracts frame delays (centiseconds) and the NETSCAPE
// loop extension flag so the regression test can assert a well-formed GIF.
function parseGif(buffer) {
  if (buffer.length < 13) throw new Error('GIF too short');
  const header = buffer.subarray(0, 6).toString('ascii');
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  const lsdPacked = buffer[10];
  const gctSize = lsdPacked & 0x80 ? 2 ** ((lsdPacked & 0x07) + 1) : 0;
  let offset = 13 + gctSize * 3;
  const delays = [];
  let hasNetscapeLoop = false;

  while (offset < buffer.length) {
    const block = buffer[offset];
    offset += 1;
    if (block === 0x3b) break;
    if (block === 0x2c) {
      offset += 9;
      const packed = buffer[offset - 1];
      const lctSize = packed & 0x80 ? 2 ** ((packed & 0x07) + 1) : 0;
      offset += lctSize * 3 + 1; // local color table + LZW min code size
      for (;;) {
        const size = buffer[offset];
        offset += 1;
        if (size === 0) break;
        offset += size;
      }
    } else if (block === 0x21) {
      const label = buffer[offset];
      offset += 1;
      if (label === 0xf9) {
        const blockSize = buffer[offset];
        offset += 1;
        delays.push(buffer[offset + 2] + (buffer[offset + 3] << 8));
        offset += blockSize + 1;
      } else if (label === 0xff) {
        const blockSize = buffer[offset];
        offset += 1;
        if (buffer.subarray(offset, offset + blockSize).toString('ascii') === 'NETSCAPE2.0') {
          hasNetscapeLoop = true;
        }
        offset += blockSize;
        for (;;) {
          const size = buffer[offset];
          offset += 1;
          if (size === 0) break;
          offset += size;
        }
      } else {
        for (;;) {
          const size = buffer[offset];
          offset += 1;
          if (size === 0) break;
          offset += size;
        }
      }
    } else {
      throw new Error(`Unexpected GIF block 0x${block.toString(16)}`);
    }
  }

  return { header, width, height, delays, hasNetscapeLoop };
}

async function countFrames(file) {
  const result = await runProcess(paths.ffprobe, [
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'default=nw=1:nk=1',
    file,
  ]);
  return Number(result.stdout.trim());
}

test(
  'caption preserves source fps, resolution, and writes a well-formed GIF',
  { skip: process.env.RUN_MEDIA_TESTS !== '1' },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'death-by-bot-regression-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.gif');
    const output = join(directory, 'caption.gif');

    await validateTools(paths);
    // A 960px-wide, 5 fps source: wider than the old 640 cap, slower than the
    // old 15 fps floor, so both regressions are exercised.
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=960x120:rate=5',
      '-t',
      '1',
      '-loop',
      '0',
      source,
    ]);

    const sourceProbe = await probeMedia(source, paths.ffprobe);
    assert.equal(sourceProbe.width, 960);
    const sourceFrames = await countFrames(source);
    assert.equal(sourceFrames, 5);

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
      'REGRESSION',
    );
    await writeFile(output, result.buffer);

    const gif = parseGif(result.buffer);
    assert.match(gif.header, /^GIF8[79]a$/);
    assert.equal(gif.hasNetscapeLoop, true);
    assert.ok(gif.delays.length > 0);
    assert.ok(gif.delays.every((delay) => delay > 0), 'every frame delay must be non-zero');

    // Resolution preserved: width stays 960 (not capped to 640); only the
    // caption panel adds height.
    const media = await probeMedia(output, paths.ffprobe);
    assert.equal(media.width, 960);
    assert.ok(media.height > 120);

    // Timing preserved: source was 5 fps; the output is not resampled to 15.
    assert.ok(Math.abs(media.fps - 5) < 0.5, `expected ~5 fps, got ${media.fps}`);
    const outputFrames = await countFrames(output);
    assert.ok(outputFrames >= 4 && outputFrames <= 6, `expected ~5 frames, got ${outputFrames}`);
  },
);
