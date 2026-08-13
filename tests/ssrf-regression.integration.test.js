import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import { connect as netConnect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { paths } from '../src/config.js';
import { DownloadService } from '../src/download.js';
import { CAP_TOLERANCE_BYTES, WORKING_CAP_FACTOR } from '../src/media.js';
import { runProcess } from '../src/process.js';

// Regression for the yt-dlp SSRF bypass (audit F1). The initial page hostname
// is treated as public by the injected lookup (the attacker's "public page");
// the guard proxy's socket dialing is pinned to loopback so the test is
// hermetic. A public page advertising a loopback media URL must fail safely
// and never contact the loopback target — the guard proxy, not the initial
// `assertPublicHttpUrl`, is what blocks the secondary fetch.

const publicLookup = async (hostname) => {
  console.log(
    JSON.stringify({ validatedHostname: hostname, validatedAddress: '93.184.216.34' }),
  );
  return [{ address: '93.184.216.34' }];
};

const loopbackConnect = (options) => netConnect({ host: '127.0.0.1', port: options.port });

const startServer = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const closeServer = (server) => new Promise((resolve) => server.close(resolve));

const makeService = (tmpDir) =>
  new DownloadService({
    ytDlpPath: paths.ytDlp,
    ffmpegPath: paths.ffmpeg,
    lookupFn: publicLookup,
    proxyConnect: loopbackConnect,
    tmpDir,
  });

test(
  'yt-dlp SSRF: a page advertising a loopback media URL is blocked (negative regression)',
  { skip: process.env.RUN_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    const secretHits = [];
    const secret = await startServer((req, res) => {
      secretHits.push(req.url);
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end('INTERNAL-SSRF-PROOF');
    });
    t.after(() => closeServer(secret));

    const pageHits = [];
    const page = await startServer((req, res) => {
      pageHits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><html><head>` +
          `<meta property="og:video" content="http://127.0.0.1:${secret.address().port}/secret.mp4">` +
          `<meta property="og:video:type" content="video/mp4">` +
          `</head><body>public-looking page resolving to loopback media</body></html>`,
      );
    });
    t.after(() => closeServer(page));

    const service = makeService(tmpdir());
    await assert.rejects(
      service.download(`http://localtest.me:${page.address().port}/page.html`),
      /Could not download|private address/,
    );

    // The loopback media target must NEVER have been contacted, and the public
    // page was served through the guard proxy (proving the guard allowed the
    // public hop and blocked only the private one).
    assert.equal(secretHits.length, 0);
    assert.ok(pageHits.length >= 1, 'expected the page to be fetched through the proxy');
  },
);

test(
  'yt-dlp public download still works through the guard proxy (positive control)',
  { skip: process.env.RUN_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    const tmp = tmpdir();
    const source = join(tmp, `ssrf-positive-${Date.now()}.mp4`);
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=64x64:rate=10',
      '-t',
      '0.5',
      '-pix_fmt',
      'yuv420p',
      source,
    ]);
    t.after(async () => {
      try {
        const { rm } = await import('node:fs/promises');
        await rm(source, { force: true });
      } catch {}
    });
    const media = await readFile(source);

    const mediaHits = [];
    const mediaServer = await startServer((req, res) => {
      mediaHits.push(req.url);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length });
      res.end(media);
    });
    t.after(() => closeServer(mediaServer));

    const page = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><html><head>` +
          `<meta property="og:video" content="http://publicmedia.test:${mediaServer.address().port}/file.mp4">` +
          `<meta property="og:video:type" content="video/mp4">` +
          `</head><body>public page referencing a public media file</body></html>`,
      );
    });
    t.after(() => closeServer(page));

    const service = makeService(tmpdir());
    const result = await service.download(`http://localtest.me:${page.address().port}/page.html`);
    assert.ok(result.buffer.length > 0);
    assert.match(result.name, /download\./);
  },
);

const dirSize = async (dir) => {
  let names;
  try {
    names = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of names) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(path);
    else {
      try {
        total += (await stat(path)).size;
      } catch {}
    }
  }
  return total;
};

test(
  'yt-dlp SSRF: mapped and expanded IPv6 loopback targets receive ZERO connections',
  { skip: process.env.RUN_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    let connections = 0;
    const secret = createServer((socket) => {
      connections += 1;
      socket.on('data', () => {});
      socket.on('error', () => {});
    });
    await new Promise((resolve) => secret.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => secret.close(resolve)));
    const secretPort = secret.address().port;

    const service = makeService(tmpdir());
    for (const literal of ['::ffff:7f00:1', '0:0:0:0:0:0:0:1']) {
      const pageHits = [];
      const page = await startServer((req, res) => {
        pageHits.push(req.url);
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          `<!doctype html><meta property="og:video" content="https://[${literal}]:${secretPort}/secret.mp4">` +
            `<meta property="og:video:type" content="video/mp4">`,
        );
      });
      await assert.rejects(
        service.download(`http://localtest.me:${page.address().port}/page.html`),
        /Could not download|private address|larger than the upload limit/,
      );
      assert.ok(pageHits.length >= 1, `expected the page to be fetched for ${literal}`);
      await closeServer(page);
    }
    assert.equal(connections, 0, 'loopback target must receive zero connections');
  },
);

test(
  'yt-dlp chunked source is terminated at the in-flight cap and cleaned up (F3)',
  { skip: process.env.RUN_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    const uploadLimit = 1024 * 1024; // 1 MiB
    const workingCap = uploadLimit * WORKING_CAP_FACTOR; // 4 MiB

    // Chunked media server: streams 16 MiB with no Content-Length.
    const mediaHits = [];
    const mediaServer = http.createServer((req, res) => {
      mediaHits.push(req.url);
      res.writeHead(200, { 'content-type': 'video/mp4' });
      const chunk = Buffer.alloc(64 * 1024, 0x5a);
      let sent = 0;
      const total = 16 * 1024 * 1024;
      const write = () => {
        if (sent >= total) {
          res.end();
          return;
        }
        const n = Math.min(chunk.length, total - sent);
        sent += n;
        if (!res.write(chunk.subarray(0, n))) res.once('drain', () => setImmediate(write));
        else setImmediate(write);
      };
      write();
    });
    await new Promise((resolve) => mediaServer.listen(0, '127.0.0.1', resolve));
    t.after(() => closeServer(mediaServer));

    const page = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><meta property="og:video" content="http://publicmedia.test:${mediaServer.address().port}/chunked.mp4">` +
          `<meta property="og:video:type" content="video/mp4">`,
      );
    });
    t.after(() => closeServer(page));

    const tmp = await mkdtemp(join(tmpdir(), 'death-by-bot-cap-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const service = makeService(tmp);

    // Sample the on-disk footprint while the download runs.
    let maxObserved = 0;
    const sampler = setInterval(async () => {
      const total = await dirSize(tmp);
      if (total > maxObserved) maxObserved = total;
    }, 25);

    await assert.rejects(
      service.download(`http://localtest.me:${page.address().port}/page.html`, {
        maxBytes: uploadLimit,
      }),
      /larger than the upload limit/,
    );
    clearInterval(sampler);

    assert.ok(
      maxObserved <= workingCap + CAP_TOLERANCE_BYTES,
      `on-disk footprint ${maxObserved} exceeded cap+tolerance ${workingCap + CAP_TOLERANCE_BYTES}`,
    );
    assert.deepEqual(await readdir(tmp).catch(() => []), []);
    assert.ok(mediaHits.length >= 1, 'chunked media should have been requested');
  },
);

test(
  'yt-dlp downscales a known-over-limit video to the upload limit (F4)',
  { skip: process.env.RUN_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    const uploadLimit = 1024 * 1024; // 1 MiB
    const source = join(tmpdir(), `downscale-src-${Date.now()}.mp4`);
    await runProcess(paths.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1920x1080:rate=30',
      '-t',
      '6',
      '-c:v',
      'libx264',
      '-b:v',
      '3000k',
      '-pix_fmt',
      'yuv420p',
      '-an',
      source,
    ]);
    t.after(async () => {
      try {
        await rm(source, { force: true });
      } catch {}
    });
    const sourceSize = (await stat(source)).size;
    // Precondition: over the upload limit but under the working cap, so yt-dlp
    // downloads it (rather than skipping it) and #shrinkToFit downscales it.
    assert.ok(sourceSize > uploadLimit, `source ${sourceSize} must exceed ${uploadLimit}`);
    assert.ok(
      sourceSize < uploadLimit * WORKING_CAP_FACTOR,
      `source ${sourceSize} must stay under the working cap ${uploadLimit * WORKING_CAP_FACTOR}`,
    );

    const media = await readFile(source);
    const mediaServer = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length });
      res.end(media);
    });
    t.after(() => closeServer(mediaServer));

    const page = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><meta property="og:video" content="http://publicmedia.test:${mediaServer.address().port}/file.mp4">` +
          `<meta property="og:video:type" content="video/mp4">`,
      );
    });
    t.after(() => closeServer(page));

    const service = makeService(tmpdir());
    const result = await service.download(`http://localtest.me:${page.address().port}/page.html`, {
      maxBytes: uploadLimit,
    });
    assert.equal(result.name, 'download.mp4');
    assert.ok(result.buffer.length > 0);
    assert.ok(
      result.buffer.length <= uploadLimit,
      `downscaled output ${result.buffer.length} exceeds upload limit ${uploadLimit}`,
    );
  },
);
