import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureToolExecutables, runProcess } from '../src/process.js';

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
