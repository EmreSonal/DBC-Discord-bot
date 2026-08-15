import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { YouTubeCache } from '../src/youtube-cache.js';

const track = (id) => ({ id, url: `https://youtube.com/watch?v=${id}` });

async function fixture(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'death-by-bot-cache-test-'));
  let downloads = 0;
  const run = options.run ?? (async (_command, args) => {
    downloads += 1;
    const template = args[args.indexOf('--output') + 1];
    await writeFile(template.replace('%(ext)s', 'opus'), 'audio');
    return { stdout: '', stderr: '' };
  });
  const cache = new YouTubeCache({ dir, limit: options.limit ?? 10, run });
  await cache.init();
  return { cache, dir, downloads: () => downloads };
}

test('clears stale files and reuses cached tracks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'death-by-bot-cache-test-'));
  await writeFile(join(dir, 'stale.opus'), 'stale');
  let downloads = 0;
  const cache = new YouTubeCache({
    dir,
    run: async (_command, args) => {
      downloads += 1;
      await writeFile(args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'), 'audio');
      return { stdout: '', stderr: '' };
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await cache.init();
  assert.deepEqual(await readdir(dir), []);
  await (await cache.acquire(track('aaaaaaaaaaa'))).release();
  await (await cache.acquire(track('aaaaaaaaaaa'))).release();
  assert.equal(downloads, 1);
});

test('passes a configured FFmpeg binary to yt-dlp', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'death-by-bot-cache-test-'));
  let received;
  const cache = new YouTubeCache({
    dir,
    ffmpegPath: 'C:\\tools\\ffmpeg.exe',
    run: async (_command, args) => {
      received = args;
      await writeFile(args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'), 'audio');
      return { stdout: '', stderr: '' };
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await (await cache.acquire(track('aaaaaaaaaaa'))).release();
  assert.equal(
    received[received.indexOf('--ffmpeg-location') + 1],
    'C:\\tools\\ffmpeg.exe',
  );
});

test('retries a full-download YouTube 403 with the mweb muxed fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'death-by-bot-cache-test-'));
  const calls = [];
  const cache = new YouTubeCache({
    dir,
    run: async (_command, args) => {
      calls.push(args);
      if (calls.length === 1) {
        const error = new Error('download failed');
        error.stderr = 'ERROR: unable to download video data: HTTP Error 403: Forbidden';
        throw error;
      }
      await writeFile(
        args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'),
        'audio',
      );
      return { stdout: '', stderr: '' };
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await (await cache.acquire(track('aaaaaaaaaaa'))).release();
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1][calls[1].indexOf('--extractor-args') + 1],
    'youtube:player_client=mweb',
  );
  assert.equal(calls[1][calls[1].indexOf('--format') + 1], '18/best');
});

test('keeps the ten most recently used unique tracks', async (t) => {
  const { cache, dir } = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (let index = 0; index < 11; index += 1) {
    const lease = await cache.acquire(track(String(index).padStart(11, '0')));
    await lease.release();
  }

  assert.equal(cache.snapshot().length, 10);
  assert(!cache.snapshot().some(({ id }) => id === '00000000000'));
  assert.equal((await readdir(dir)).filter((name) => name.endsWith('.opus')).length, 10);
});

test('refreshes recency and coalesces concurrent downloads', async (t) => {
  let unblock;
  const gate = new Promise((resolve) => {
    unblock = resolve;
  });
  let downloads = 0;
  const { cache, dir } = await fixture({
    limit: 2,
    run: async (_command, args) => {
      downloads += 1;
      if (args.at(-1).includes('ccccccccccc')) await gate;
      await writeFile(args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'), 'audio');
      return { stdout: '', stderr: '' };
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await (await cache.acquire(track('aaaaaaaaaaa'))).release();
  await (await cache.acquire(track('bbbbbbbbbbb'))).release();
  await (await cache.acquire(track('aaaaaaaaaaa'))).release();

  const first = cache.acquire(track('ccccccccccc'));
  const second = cache.acquire(track('ccccccccccc'));
  unblock();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(downloads, 3);
  assert.equal(cache.snapshot().find(({ id }) => id === 'ccccccccccc').pins, 2);
  await one.release();
  await two.release();
  assert.deepEqual(
    cache.snapshot().map(({ id }) => id).sort(),
    ['aaaaaaaaaaa', 'ccccccccccc'],
  );
});

test('defers eviction while every candidate is pinned', async (t) => {
  const { cache, dir } = await fixture({ limit: 1 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await cache.acquire(track('aaaaaaaaaaa'));
  const second = await cache.acquire(track('bbbbbbbbbbb'));
  assert.equal(cache.snapshot().length, 2);

  await second.release();
  assert.equal(cache.snapshot().length, 2);
  await first.release();
  assert.deepEqual(cache.snapshot().map(({ id }) => id), ['bbbbbbbbbbb']);
  await access(second.path);
});

test('publishes downloads only after their requester pins them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'death-by-bot-cache-test-'));
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => {
    releaseCleanup = resolve;
  });
  let cleanupStarted;
  const started = new Promise((resolve) => {
    cleanupStarted = resolve;
  });
  const cache = new YouTubeCache({
    dir,
    limit: 1,
    run: async (_command, args) => {
      await writeFile(args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'), 'audio');
      return { stdout: '', stderr: '' };
    },
    cleanup: async (_directory, prefix) => {
      if (!prefix.startsWith('aaaaaaaaaaa.')) return;
      cleanupStarted();
      await cleanupGate;
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const firstPending = cache.acquire(track('aaaaaaaaaaa'));
  await started;
  assert.deepEqual(cache.snapshot(), []);
  const second = await cache.acquire(track('bbbbbbbbbbb'));
  releaseCleanup();
  const first = await firstPending;

  await access(first.path);
  await first.release();
  await second.release();
});

test('bounds unpinned files while an old track remains in use', async (t) => {
  const { cache, dir } = await fixture({ limit: 2 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pinned = await cache.acquire(track('aaaaaaaaaaa'));
  for (const id of ['bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd']) {
    await (await cache.acquire(track(id))).release();
  }

  assert.equal(cache.snapshot().filter(({ pins }) => pins === 0).length, 2);
  assert.deepEqual(
    cache.snapshot().map(({ id }) => id).sort(),
    ['aaaaaaaaaaa', 'ccccccccccc', 'ddddddddddd'],
  );
  await pinned.release();
  assert.deepEqual(
    cache.snapshot().map(({ id }) => id).sort(),
    ['ccccccccccc', 'ddddddddddd'],
  );
});

test('removes partial downloads after failure and clears on close', async (t) => {
  const { cache, dir } = await fixture({
    run: async (_command, args) => {
      await writeFile(args[args.indexOf('--output') + 1].replace('%(ext)s', 'opus'), 'partial');
      throw new Error('download failed');
    },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await assert.rejects(cache.acquire(track('aaaaaaaaaaa')), /download failed/);
  assert.deepEqual(await readdir(dir), []);
  await cache.close();
  await assert.rejects(access(dir));
});
