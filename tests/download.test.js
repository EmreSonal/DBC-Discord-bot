import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  DownloadService,
  downloadSummary,
  handleDownloadInteraction,
  handleDownloadMessage,
} from '../src/download.js';
import { CAP_TOLERANCE_BYTES, WORKING_CAP_FACTOR } from '../src/media.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];
const privateLookup = async () => [{ address: '10.0.0.7' }];

const response = (body = 'data', { status = 200, headers = {} } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: {
    get: (name) =>
      Object.entries(headers).find(
        ([key]) => key.toLowerCase() === name.toLowerCase(),
      )?.[1] ?? null,
  },
  body: Readable.from([Buffer.from(body)]),
});

test('downloads a direct media URL via HTTPS GET', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new DownloadService({
    fetchImpl: async () => response('PNGDATA'),
    lookupFn: publicLookup,
    tmpDir: directory,
  });

  const result = await service.download('https://example.com/a.png');
  assert.equal(result.buffer.toString(), 'PNGDATA');
  assert.equal(result.name, 'download.png');
  assert.equal(result.contentType, 'image/png');
});

test('rejects a URL that resolves to a private address before fetching', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-ssrf-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let fetched = false;
  const service = new DownloadService({
    fetchImpl: async () => {
      fetched = true;
      return response('data');
    },
    lookupFn: privateLookup,
    tmpDir: directory,
  });

  await assert.rejects(
    service.download('https://internal.example/a.png'),
    /private address/,
  );
  assert.equal(fetched, false);
});

test('downloads a page URL via yt-dlp with highest-quality args', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-ytdlp-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const service = new DownloadService({
    ytDlpPath: 'yt-dlp',
    ffmpegPath: 'ffmpeg',
    lookupFn: publicLookup,
    tmpDir: directory,
    runner: async (cmd, args) => {
      calls.push({ cmd, args });
      const template = args[args.indexOf('--output') + 1];
      await writeFile(join(dirname(template), 'media.mp4'), 'MP4DATA');
      return { stdout: '', stderr: '' };
    },
  });

  const result = await service.download('https://www.youtube.com/watch?v=abc');
  assert.equal(result.buffer.toString(), 'MP4DATA');
  assert.equal(result.name, 'download.mp4');
  assert.equal(result.contentType, 'video/mp4');

  const { cmd, args } = calls[0];
  assert.equal(cmd, 'yt-dlp');
  assert.equal(args[args.indexOf('--format') + 1], 'bv*+ba/b');
  assert.equal(args[args.indexOf('-S') + 1], 'vcodec:h264');
  assert.ok(args.includes('--playlist-items'));
  assert.ok(args.includes('--proxy'));
  assert.ok(args.includes('--max-filesize'));
  assert.equal(args.at(-1), 'https://www.youtube.com/watch?v=abc');
});

test('X posts with hidden media retry once through the same guarded downloader', async () => {
  for (const reason of ['No video could be found in this tweet', 'NSFW tweet requires authentication']) {
    const calls = [];
    const service = new DownloadService({
      lookupFn: publicLookup,
      runner: async (_cmd, args, options) => {
        calls.push({ args, options });
        if (calls.length === 1) throw new Error(`ERROR: [twitter] 123: ${reason}`);
        const template = args[args.indexOf('--output') + 1];
        await writeFile(join(dirname(template), 'media.gif'), 'GIF89a');
      },
    });
    const result = await service.download('https://fxtwitter.com/user/status/123?s=20');
    assert.equal(result.name, 'download.gif');
    assert.deepEqual(calls.map(({ args }) => args.at(-1)), [
      'https://x.com/user/status/123?s=20',
      'https://d.fxtwitter.com/i/status/123',
    ]);
    // The proxy (including its cumulative byte budget) and cancellation signal span both attempts.
    assert.deepEqual(calls[1].args.slice(0, -1), calls[0].args.slice(0, -1));
    assert.equal(calls[1].options.signal, calls[0].options.signal);
    assert.ok(calls[1].options.timeoutMs <= calls[0].options.timeoutMs);
  }
});

test('X fallback is limited to eligible posts and keeps extractor errors out of replies', async () => {
  const missing = 'ERROR: [twitter] 123: No video could be found in this tweet';
  for (const [url, error, attempts] of [
    ['https://x.com.example.org/user/status/123', missing, 1],
    ['https://x.com/user', missing, 1],
    ['https://x.com/user/status/123', 'ERROR: [twitter] 123: Protected tweet', 1],
    ['https://mobile.twitter.com/i/web/status/123', missing, 2],
  ]) {
    let calls = 0;
    const service = new DownloadService({
      lookupFn: publicLookup,
      runner: async () => {
        calls += 1;
        throw new Error(error);
      },
    });
    const { results } = await service.downloadMany([url]);
    assert.equal(calls, attempts, url);
    assert.equal(results[0].error, 'Could not download that media.');
  }
});

test('downscales an over-limit video with ffmpeg under the working cap (F4)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-shrink-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpegCalls = [];
  const ytDlpArgs = [];
  const service = new DownloadService({
    ytDlpPath: 'yt-dlp',
    ffmpegPath: 'ffmpeg',
    lookupFn: publicLookup,
    tmpDir: directory,
    runner: async (cmd, args) => {
      if (cmd === 'yt-dlp') {
        ytDlpArgs.push(args);
        const template = args[args.indexOf('--output') + 1];
        // A source over the upload limit (10) but under the working cap (10*4=40)
        // is downloaded by yt-dlp, then reduced by #shrinkToFit — this mirrors
        // real yt-dlp behavior (a known-over-limit source is NOT skipped).
        await writeFile(join(dirname(template), 'media.mp4'), 'x'.repeat(20));
        return { stdout: '', stderr: '' };
      }
      ffmpegCalls.push(args);
      await writeFile(args.at(-1), 'shrunk');
      return { stdout: '', stderr: '' };
    },
  });

  const result = await service.download('https://www.youtube.com/watch?v=abc', {
    maxBytes: 10,
  });
  assert.equal(result.buffer.toString(), 'shrunk');
  assert.equal(result.name, 'download.mp4');
  // The yt-dlp subprocess is given the WORKING cap (10 * WORKING_CAP_FACTOR),
  // not the upload limit, so an over-limit source reaches #shrinkToFit.
  const yargs = ytDlpArgs[0];
  assert.equal(yargs[yargs.indexOf('--max-filesize') + 1], String(10 * 4));
  const args = ffmpegCalls[0];
  assert.ok(args.includes('scale=-2:720'));
  assert.ok(args.includes('libx264'));
});

test('downloadMany reports a per-file summary with failures', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-many-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new DownloadService({
    lookupFn: publicLookup,
    tmpDir: directory,
    fetchImpl: async (url) =>
      response('ok', url.pathname.includes('fail') ? { status: 404 } : {}),
  });

  const { results, downloaded, failed } = await service.downloadMany([
    'https://a.com/ok.png',
    'https://a.com/fail.png',
    'https://a.com/also.png',
  ]);
  assert.equal(downloaded, 2);
  assert.equal(failed, 1);
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.equal(results.filter((r) => !r.ok).length, 1);
  assert.match(results.find((r) => !r.ok).error, /failed \(404\)/);
});

test('rejects an over-limit non-video download via stat before readFile', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'download-stat-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new DownloadService({
    ytDlpPath: 'yt-dlp',
    ffmpegPath: 'ffmpeg',
    lookupFn: publicLookup,
    tmpDir: directory,
    runner: async (cmd, args) => {
      const template = args[args.indexOf('--output') + 1];
      // yt-dlp emits an audio file (not in VIDEO_EXTENSIONS) larger than maxBytes.
      await writeFile(join(dirname(template), 'media.m4a'), 'x'.repeat(1024));
      return { stdout: '', stderr: '' };
    },
  });

  await assert.rejects(
    service.download('https://www.youtube.com/watch?v=abc', { maxBytes: 10 }),
    /exceeds the upload limit/,
  );
  // The over-limit source was never buffered; the temp directory is cleaned up.
  assert.deepEqual(await readdir(directory).catch(() => []), []);
});

test('aggregate disk monitor aborts multiple top-level sidecars and cleans temp', async (t) => {
  // Regression for the aggregateSize lost-update race: several concurrently
  // growing top-level files whose aggregate exceeds maxBytes + tolerance while
  // each file individually stays under the working cap. The monitor must fire
  // (aborting the runner) and the temp directory must be cleaned up.
  const tmpBase = await mkdtemp(join(tmpdir(), 'aggregate-cap-'));
  t.after(() => rm(tmpBase, { recursive: true, force: true }));

  const uploadLimit = 1024 * 1024; // 1 MiB
  const workingCap = uploadLimit * WORKING_CAP_FACTOR; // 4 MiB
  const threshold = workingCap + CAP_TOLERANCE_BYTES; // 6 MiB
  const fileBytes = 2 * 1024 * 1024; // each under the working cap
  const fileNames = ['media.f137.mp4', 'media.f140.m4a', 'media.part', 'media.info.json'];
  const aggregate = fileNames.length * fileBytes; // 8 MiB
  assert.ok(fileBytes < workingCap, 'each file must be individually under the working cap');
  assert.ok(
    aggregate > threshold,
    `aggregate ${aggregate} must exceed threshold ${threshold}`,
  );

  let aborted = false;
  const service = new DownloadService({
    ytDlpPath: 'yt-dlp',
    ffmpegPath: 'ffmpeg',
    lookupFn: publicLookup,
    tmpDir: tmpBase,
    runner: async (_cmd, args, { signal }) => {
      // Emulate yt-dlp writing several sidecars at once, then sitting idle until
      // the cap monitor aborts it.
      const template = args[args.indexOf('--output') + 1];
      const outDir = dirname(template);
      for (const name of fileNames) {
        await writeFile(join(outDir, name), Buffer.alloc(fileBytes, 0x5a));
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 800);
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            clearTimeout(timer);
            reject(new Error('aborted by cap monitor'));
          },
          { once: true },
        );
      });
      return { stdout: '', stderr: '' };
    },
  });

  await assert.rejects(
    service.download('https://www.youtube.com/watch?v=abc', { maxBytes: uploadLimit }),
    (err) => err.code === 'size',
  );
  assert.equal(aborted, true, 'the monitor must abort the runner on aggregate breach');
  assert.deepEqual(await readdir(tmpBase).catch(() => []), [], 'temp dir must be cleaned');
});

test('downloadSummary reports omitted URLs when the list is truncated', () => {
  assert.match(
    downloadSummary(2, 0, [{ ok: true }, { ok: true }], 5),
    /5 more omitted \(max 10 per command\)/,
  );
  assert.doesNotMatch(
    downloadSummary(2, 0, [{ ok: true }, { ok: true }]),
    /omitted/,
  );
});

test('slash and prefix handlers post downloaded files and summaries', async () => {
  const service = {
    downloadMany: async (urls) => ({
      results: [
        { ok: true, url: urls[0], buffer: Buffer.from('a'), name: 'download.png' },
        { ok: false, url: urls[1], error: 'Media download failed (404).' },
      ],
      downloaded: 1,
      failed: 1,
    }),
  };

  const edits = [];
  const interaction = {
    options: { getString: () => 'https://a.com/1.png https://a.com/fail.png' },
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
    attachmentSizeLimit: 8 * 1024 * 1024,
  };
  await handleDownloadInteraction(interaction, service);
  assert.equal(edits[0].files.length, 1);
  assert.equal(edits[0].files[0].name, 'download.png');
  assert.match(edits[0].content, /Downloaded 1; failed 1/);

  const messageEdits = [];
  const message = {
    content: '!download https://a.com/1.png https://a.com/fail.png',
    reply: async () => ({ edit: async (payload) => messageEdits.push(payload) }),
  };
  assert.equal(await handleDownloadMessage(message, service), true);
  assert.equal(messageEdits[0].files.length, 1);
  assert.match(messageEdits[0].content, /Downloaded 1; failed 1/);
  assert.equal(await handleDownloadMessage({ content: '!other' }, service), false);
});
