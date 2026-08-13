import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { paths } from '../src/config.js';
import { DownloadService } from '../src/download.js';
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
