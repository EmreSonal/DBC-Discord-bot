import { createReadStream } from 'node:fs';
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProcess } from './process.js';

export class YouTubeCache {
  constructor({
    dir = join(tmpdir(), 'death-by-bot', 'youtube'),
    limit = 10,
    ytDlpPath = 'yt-dlp',
    ffmpegPath = 'ffmpeg',
    run = runProcess,
    cleanup = cleanupDownloadFiles,
  } = {}) {
    this.dir = dir;
    this.limit = limit;
    this.ytDlpPath = ytDlpPath;
    this.ffmpegPath = ffmpegPath;
    this.run = run;
    this.cleanup = cleanup;
    this.entries = new Map();
    this.pending = new Map();
    this.clock = 0;
    this.initPromise = null;
    this.trimPromise = Promise.resolve();
    this.closed = false;
  }

  async init() {
    if (this.closed) throw new Error('YouTube cache is closed');
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await rm(this.dir, { recursive: true, force: true });
        await mkdir(this.dir, { recursive: true });
      })();
    }
    return this.initPromise;
  }

  async acquire(track) {
    await this.init();

    const id = track?.id;
    const url = track?.url ?? track?.webpageUrl;

    if (!/^[\w-]{1,64}$/.test(id ?? '') || !url) {
      throw new Error('Invalid YouTube track');
    }

    let entry = this.entries.get(id);
    if (entry) {
      entry.pins += 1;
      entry.used = ++this.clock;
      if (!(await exists(entry.path))) {
        entry.pins -= 1;
        this.entries.delete(id);
        entry = null;
      }
    }

    if (!entry) {
      entry = await this.#getOrDownload(id, url);
      entry.pins += 1;
      entry.used = ++this.clock;
      this.entries.set(id, entry);
    }
    await this.#trim();

    let released = false;
    return {
      path: entry.path,
      stream: () => createReadStream(entry.path),
      release: () => {
        if (released) return this.trimPromise;
        released = true;
        entry.pins = Math.max(0, entry.pins - 1);
        return this.#trim();
      },
    };
  }

  snapshot() {
    return [...this.entries.entries()].map(([id, entry]) => ({
      id,
      path: entry.path,
      pins: entry.pins,
      used: entry.used,
    }));
  }

  async close() {
    this.closed = true;
    for (const item of this.pending.values()) item.controller.abort();
    await Promise.allSettled([...this.pending.values()].map((item) => item.promise));
    await this.trimPromise;
    this.entries.clear();
    await rm(this.dir, { recursive: true, force: true });
  }

  #getOrDownload(id, url) {
    const active = this.pending.get(id);
    if (active) return active.promise;

    const controller = new AbortController();
    const promise = this.#download(id, url, controller.signal).finally(() => {
      this.pending.delete(id);
    });
    this.pending.set(id, { controller, promise });
    return promise;
  }

  async #download(id, url, signal) {
    const token = `${id}.${randomUUID()}`;
    const base = join(this.dir, token);
    const template = `${base}.%(ext)s`;
    const staged = `${base}.opus`;
    const destination = join(this.dir, `${id}.opus`);

    try {
      const common = [
        '--ignore-config',
        '--no-playlist',
        '--no-progress',
        '--no-warnings',
        '--js-runtimes',
        'node',
      ];
      const output = [
        '--extract-audio',
        '--audio-format',
        'opus',
        '--audio-quality',
        '0',
        ...(this.ffmpegPath === 'ffmpeg'
          ? []
          : ['--ffmpeg-location', this.ffmpegPath]),
        '--output',
        template,
        '--',
        url,
      ];
      const processOptions = {
        timeoutMs: 10 * 60_000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      };

      try {
        await this.run(this.ytDlpPath, [...common, ...output], processOptions);
      } catch (error) {
        if (!isYouTubeForbidden(error) || signal?.aborted) throw error;

        // YouTube can return a valid metadata response and then deny the
        // selected GVS bestaudio URL partway through a full download. Retry
        // once with the mweb muxed fallback, which avoids that failing URL
        // class and is converted to Opus by the same bounded cache pipeline.
        await this.cleanup(this.dir, basename(base));
        await this.run(
          this.ytDlpPath,
          [
            ...common,
            '--extractor-args',
            'youtube:player_client=mweb',
            '--format',
            '18/best',
            ...output,
          ],
          processOptions,
        );
      }

      if ((await stat(staged)).size === 0) throw new Error('Downloaded audio is empty');
      await rm(destination, { force: true });
      await rename(staged, destination);

      return { path: destination, pins: 0, used: ++this.clock };
    } finally {
      await this.cleanup(this.dir, basename(base));
    }
  }

  #trim() {
    this.trimPromise = this.trimPromise.then(async () => {
      for (;;) {
        const unpinned = [...this.entries.entries()]
          .filter(([, entry]) => entry.pins === 0)
          .sort((a, b) => a[1].used - b[1].used);

        if (unpinned.length <= this.limit) break;
        const candidate = unpinned[0];
        this.entries.delete(candidate[0]);
        await rm(candidate[1].path, { force: true });
      }
    });
    return this.trimPromise;
  }
}

function isYouTubeForbidden(error) {
  const text = [error?.message, error?.stderr, error?.cause?.message]
    .filter(Boolean)
    .join('\n');
  return /(?:HTTP\s+Error\s+403|403\s+Forbidden|status(?:\s+code)?\s*[:=]?\s*403)/iu.test(text);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function cleanupDownloadFiles(dir, prefix) {
  const files = await readdir(dir).catch(() => []);
  await Promise.all(
    files
      .filter((name) => name.startsWith(prefix))
      .map((name) => rm(join(dir, name), { force: true })),
  );
}
