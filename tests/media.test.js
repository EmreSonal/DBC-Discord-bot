import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPublicHttpUrl,
  buildYtDlpArgs,
  canonicalizeSocialUrl,
  classifyUrl,
  isPrivateAddress,
  normalizeExtension,
  parseFrameRate,
  parseUrls,
} from '../src/media.js';

test('parseUrls splits space/newline-separated URLs and caps at ten', () => {
  assert.deepEqual(
    parseUrls('https://a.com/1.png\nhttps://a.com/2.png https://a.com/3.png'),
    ['https://a.com/1.png', 'https://a.com/2.png', 'https://a.com/3.png'],
  );
  assert.deepEqual(parseUrls('https://a.com/1.png, https://a.com/2.png'), [
    'https://a.com/1.png',
    'https://a.com/2.png',
  ]);
  assert.deepEqual(parseUrls('https://a.com/1.png  https://a.com/1.png'), [
    'https://a.com/1.png',
  ]);
  assert.throws(() => parseUrls('no urls here'), /http\(s\) media URL/);
  const many = Array.from({ length: 15 }, (_, i) => `https://a.com/${i}.png`).join(' ');
  assert.equal(parseUrls(many).length, 10);
});

test('parseFrameRate parses num/den and rejects degenerate rates', () => {
  assert.equal(parseFrameRate('25/9'), 25 / 9);
  assert.equal(parseFrameRate('30000/1001'), 30000 / 1001);
  assert.equal(parseFrameRate('0/0'), null);
  assert.equal(parseFrameRate(undefined), null);
  assert.equal(parseFrameRate(''), null);
  assert.equal(parseFrameRate('30'), 30);
});

test('normalizeExtension canonicalizes jpeg', () => {
  assert.equal(normalizeExtension('JPEG'), 'jpg');
  assert.equal(normalizeExtension('png'), 'png');
  assert.equal(normalizeExtension(''), '');
});

test('isPrivateAddress rejects private, reserved, loopback, and link-local', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '169.254.1.1',
    '172.16.0.1',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '104.16.0.1']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('fe80::1'), true);
  assert.equal(isPrivateAddress('fd00::1'), true);
  assert.equal(isPrivateAddress('2606:4700::1111'), false);
});

test('assertPublicHttpUrl allows public hosts and rejects private ones', async () => {
  const url = await assertPublicHttpUrl('https://example.com/a.png', {
    lookupFn: async () => [{ address: '93.184.216.34' }],
  });
  assert.equal(url.href, 'https://example.com/a.png');

  await assert.rejects(
    assertPublicHttpUrl('https://internal.local/a.png', {
      lookupFn: async () => [{ address: '10.0.0.5' }],
    }),
    /private address/,
  );

  await assert.rejects(
    assertPublicHttpUrl('https://127.0.0.1/a.png', { lookupFn: async () => [] }),
    /private address/,
  );

  await assert.rejects(
    assertPublicHttpUrl('ftp://example.com/a.png', { lookupFn: async () => [] }),
    /http\(s\)/,
  );
});

test('classifyUrl distinguishes direct media files from pages', () => {
  assert.deepEqual(classifyUrl('https://a.com/x.png'), { kind: 'direct', ext: 'png' });
  assert.deepEqual(classifyUrl('https://a.com/x.JPEG?size=1'), { kind: 'direct', ext: 'jpg' });
  assert.deepEqual(classifyUrl('https://a.com/x.mp4'), { kind: 'direct', ext: 'mp4' });
  assert.deepEqual(classifyUrl('https://x.com/user/status/1'), { kind: 'page' });
  assert.deepEqual(classifyUrl('https://www.youtube.com/watch?v=abc'), { kind: 'page' });
  assert.deepEqual(classifyUrl('not a url'), { kind: 'invalid' });
});

test('canonicalizeSocialUrl normalizes Twitter proxies to canonical x.com', () => {
  assert.equal(
    canonicalizeSocialUrl('https://vxtwitter.com/user/status/123'),
    'https://x.com/user/status/123',
  );
  assert.equal(
    canonicalizeSocialUrl('https://fxtwitter.com/user/status/123/photo/1'),
    'https://x.com/user/status/123',
  );
  assert.equal(
    canonicalizeSocialUrl('https://twitter.com/user/status/123'),
    'https://x.com/user/status/123',
  );
  assert.equal(
    canonicalizeSocialUrl('https://x.com/user/status/123'),
    'https://x.com/user/status/123',
  );
  assert.equal(
    canonicalizeSocialUrl('https://youtube.com/watch?v=abc'),
    'https://youtube.com/watch?v=abc',
  );
});

test('buildYtDlpArgs produces highest-quality args with an array (no shell string)', () => {
  const args = buildYtDlpArgs('https://youtube.com/watch?v=abc', '/tmp/out', {
    ffmpegLocation: '/tools/ffmpeg',
  });
  assert.ok(args.includes('--ignore-config'));
  assert.ok(args.includes('--no-playlist'));
  assert.equal(args[args.indexOf('--format') + 1], 'bv*+ba/b');
  assert.equal(args[args.indexOf('-S') + 1], 'res:1080,vcodec:h264');
  assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
  assert.equal(args[args.indexOf('--ffmpeg-location') + 1], '/tools/ffmpeg');
  assert.equal(args.at(-2), '--');
  assert.equal(args.at(-1), 'https://youtube.com/watch?v=abc');
  assert.match(args[args.indexOf('--output') + 1], /media\.%\(ext\)s$/);
  assert.ok(args.every((arg) => typeof arg === 'string'));

  const noLocation = buildYtDlpArgs('https://a.com/v', '/tmp/out');
  assert.equal(noLocation.includes('--ffmpeg-location'), false);
});
