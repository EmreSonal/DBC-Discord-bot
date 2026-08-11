import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveToolPath, toolExecutableName } from '../src/config.js';

test('uses OS-appropriate executable names', () => {
  assert.equal(toolExecutableName('yt-dlp', 'win32'), 'yt-dlp.exe');
  assert.equal(toolExecutableName('yt-dlp', 'linux'), 'yt-dlp');
  assert.equal(toolExecutableName('yt-dlp', 'darwin'), 'yt-dlp');
});

test('resolves overrides, local tools, then PATH executables', () => {
  assert.equal(
    resolveToolPath('yt-dlp', '/custom/yt-dlp', { platform: 'linux' }),
    '/custom/yt-dlp',
  );

  assert.equal(
    resolveToolPath('yt-dlp', '', {
      platform: 'win32',
      exists: () => true,
      localPath: (name) => `C:/tools/${name}`,
    }),
    'C:/tools/yt-dlp.exe',
  );

  assert.equal(
    resolveToolPath('yt-dlp', '', {
      platform: 'linux',
      exists: () => false,
      localPath: (name) => `/opt/tools/${name}`,
    }),
    'yt-dlp',
  );
});
