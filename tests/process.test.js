import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveFontPath } from '../src/config.js';
import {
  ensureToolExecutables,
  runProcess,
  updateYtDlp,
  validateCaptionFont,
  withYtDlpOptions,
} from '../src/process.js';

test('resolveFontPath selects an installed bold font for each platform', () => {
  assert.equal(
    resolveFontPath('', {
      platform: 'linux',
      exists: (path) => path.includes('liberation2'),
    }),
    '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
  );
  assert.equal(
    resolveFontPath('', {
      platform: 'win32',
      windowsDirectory: 'D:\\Windows',
      exists: () => true,
    }),
    'D:\\Windows\\Fonts\\arialbd.ttf',
  );
  assert.equal(
    resolveFontPath('/custom/Bold.ttf', { platform: 'linux', exists: () => false }),
    '/custom/Bold.ttf',
  );
});

test('validateCaptionFont rejects a missing font with setup guidance', async () => {
  await assert.rejects(
    validateCaptionFont('/missing/Bold.ttf', {
      accessFile: async () => {
        const error = new Error('Missing');
        error.code = 'ENOENT';
        throw error;
      },
    }),
    /set FONT_PATH to its absolute path/,
  );
});

test('ensureToolExecutables repairs a non-executable local Linux tool', async () => {
  let executable = false;
  const accessCalls = [];
  const chmodCalls = [];

  await ensureToolExecutables(
    {
      ytDlp: '/tools/yt-dlp',
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
    },
    {
      platform: 'linux',
      accessFile: async (path, mode) => {
        accessCalls.push([path, mode]);
        if (!executable) {
          const error = new Error('Permission denied');
          error.code = 'EACCES';
          throw error;
        }
      },
      chmodFile: async (path, mode) => {
        chmodCalls.push([path, mode]);
        executable = true;
      },
    },
  );

  assert.deepEqual(chmodCalls, [['/tools/yt-dlp', 0o755]]);
  assert.equal(accessCalls.length, 2);
});

test('ensureToolExecutables does not change tool permissions on Windows', async () => {
  let called = false;

  await ensureToolExecutables(
    {
      ytDlp: 'C:\\tools\\yt-dlp.exe',
      ffmpeg: 'C:\\tools\\ffmpeg.exe',
      ffprobe: 'C:\\tools\\ffprobe.exe',
    },
    {
      platform: 'win32',
      accessFile: async () => {
        called = true;
      },
      chmodFile: async () => {
        called = true;
      },
    },
  );

  assert.equal(called, false);
});

test('ensureToolExecutables reports an automatic permission repair failure', async () => {
  const denied = new Error('Permission denied');
  denied.code = 'EACCES';

  await assert.rejects(
    ensureToolExecutables(
      {
        ytDlp: '/tools/yt-dlp',
        ffmpeg: 'ffmpeg',
        ffprobe: 'ffprobe',
      },
      {
        platform: 'linux',
        accessFile: async () => {
          throw denied;
        },
        chmodFile: async () => {
          throw denied;
        },
      },
    ),
    /permissions could not be repaired automatically/,
  );
});

test('runProcess captures stdout', async () => {
  const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(result.stdout, 'ok');
});

test('runProcess rejects failed processes', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.stderr.write("failed");process.exit(2)']),
    /failed/,
  );
});

test('runProcess enforces output limits', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(100))'], {
      maxBuffer: 10,
    }),
    /output limit/,
  );
});

test('withYtDlpOptions adds PO-token and cookie options only to yt-dlp calls', () => {
  const opts = { ytDlpPath: '/bot/yt-dlp', cookies: 'c.txt', potReady: false };
  assert.deepEqual(withYtDlpOptions('/bot/yt-dlp', ['--', 'u'], opts), ['--cookies', 'c.txt', '--', 'u']);
  assert.deepEqual(withYtDlpOptions('/bot/ffmpeg', ['-i'], { ...opts, potReady: true }), ['-i']);
  assert.deepEqual(withYtDlpOptions('/bot/yt-dlp', ['x'], { ...opts, cookies: '' }), ['x']);
  const withPot = withYtDlpOptions('/bot/yt-dlp', ['x'], { ...opts, cookies: '', potReady: true });
  assert.equal(withPot[0], '--plugin-dirs');
  assert.match(withPot[3], /^youtubepot-bgutilscript:server_home=.*server$/);
  assert.equal(withPot.at(-1), 'x');
});

test('updateYtDlp updates a local binary and survives failures', async () => {
  const calls = [];
  const logs = [];
  await updateYtDlp('yt-dlp', { run: async (...a) => calls.push(a) });
  assert.equal(calls.length, 0);
  await updateYtDlp('/bot/yt-dlp', {
    run: async (...a) => {
      calls.push(a);
      throw new Error('offline\ndetails');
    },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(calls[0].slice(0, 2), ['/bot/yt-dlp', ['--update-to', 'nightly']]);
  assert.match(logs[0], /offline$/);
});
