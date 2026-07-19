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
      'testsrc=size=160x120:rate=5',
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
      '100% real %{pts}',
    );
    await writeFile(output, result.buffer);

    assert.match(result.buffer.subarray(0, 6).toString('ascii'), /^GIF8[79]a$/);
    assert.ok(result.buffer.length <= MAX_MEDIA_BYTES);
    const media = await probeMedia(output, paths.ffprobe);
    assert.equal(media.width, 160);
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
  },
);
