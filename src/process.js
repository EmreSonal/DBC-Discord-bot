import { spawn } from 'node:child_process';
import { constants, existsSync, readdirSync } from 'node:fs';
import { access, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from './config.js';

const isFilePath = (command) => command.includes('/') || command.includes('\\');

export async function ensureToolExecutables(
  paths,
  {
    platform = process.platform,
    accessFile = access,
    chmodFile = chmod,
  } = {},
) {
  if (platform === 'win32') return;

  const tools = [
    ['yt-dlp', paths.ytDlp],
    ['FFmpeg', paths.ffmpeg],
    ['FFprobe', paths.ffprobe],
  ];

  await Promise.all(
    tools.map(async ([name, command]) => {
      if (!isFilePath(command)) return;

      try {
        await accessFile(command, constants.X_OK);
        return;
      } catch (error) {
        if (error?.code !== 'EACCES') return;
      }

      try {
        await chmodFile(command, 0o755);
        await accessFile(command, constants.X_OK);
      } catch (error) {
        throw new Error(
          `${name} is not executable at ${command}, and its permissions could not be repaired automatically.`,
          { cause: error },
        );
      }
    }),
  );
}

export async function validateCaptionFont(fontPath, { accessFile = access } = {}) {
  try {
    await accessFile(fontPath, constants.R_OK);
  } catch (error) {
    throw new Error(
      `Caption font is missing or unreadable at ${fontPath}. Install a bold TTF/OTF font and set FONT_PATH to its absolute path.`,
      { cause: error },
    );
  }
}

// YouTube refuses anonymous requests from many datacenter IPs (PebbleHost
// included) with "Sign in to confirm you're not a bot". Every yt-dlp call gets
// the PO-token plugin once it is installed, and a logged-in cookies.txt when
// YTDLP_COOKIES is set.
export function withYtDlpOptions(
  command,
  args,
  {
    ytDlpPath = paths.ytDlp,
    cookies = process.env.YTDLP_COOKIES?.trim(),
    potReady = existsSync(paths.potPlugins),
  } = {},
) {
  if (command !== ytDlpPath) return args;
  return [
    ...(potReady
      ? [
          '--plugin-dirs',
          paths.potPlugins,
          '--extractor-args',
          `youtubepot-bgutilscript:server_home=${paths.potServer}`,
        ]
      : []),
    ...(cookies ? ['--cookies', cookies] : []),
    ...args,
  ];
}

// YouTube changes break old yt-dlp builds within weeks; keep the bundled
// binary on nightly. A PATH install belongs to its package manager.
export async function updateYtDlp(ytDlpPath, { run = runProcess, log = console.warn } = {}) {
  if (!isFilePath(ytDlpPath)) return;
  try {
    await run(ytDlpPath, ['--update-to', 'nightly'], { timeoutMs: 120_000 });
  } catch (error) {
    log(`yt-dlp self-update failed; continuing with the installed build: ${error.message.split('\n', 1)[0]}`);
  }
}

export function spawnProcess(command, args = [], options = {}) {
  return spawn(command, withYtDlpOptions(command, args), {
    windowsHide: true,
    ...options,
    shell: false,
  });
}

export function stopProcess(child) {
  if (!child?.pid || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    });
  } else {
    child.kill('SIGKILL');
  }
}

export function runProcess(command, args = [], options = {}) {
  const {
    input,
    maxBuffer = 1024 * 1024,
    signal,
    timeoutMs = 30_000,
    ...spawnOptions
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, {
      ...spawnOptions,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(result);
    };

    const abort = () => {
      stopProcess(child);
      finish(new Error('Process cancelled.'));
    };

    const collect = (chunks, isStdout) => (chunk) => {
      if (isStdout) stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;

      if (stdoutBytes + stderrBytes > maxBuffer) {
        stopProcess(child);
        finish(new Error('Process output limit exceeded.'));
      } else {
        chunks.push(chunk);
      }
    };

    const timer = setTimeout(() => {
      stopProcess(child);
      finish(new Error('Process timed out.'));
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', collect(stdout, true));
    child.stderr.on('data', collect(stderr, false));
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      const result = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      };
      finish(code === 0 ? null : new Error(result.stderr.trim() || `Process exited with code ${code}.`), result);
    });

    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

export async function validateTools(paths) {
  const [ytDlp, ffmpeg, ffprobe, filters] = await Promise.all([
    runProcess(paths.ytDlp, ['--version'], { timeoutMs: 10_000 }),
    runProcess(paths.ffmpeg, ['-version'], { timeoutMs: 10_000 }),
    runProcess(paths.ffprobe, ['-version'], { timeoutMs: 10_000 }),
    runProcess(paths.ffmpeg, ['-hide_banner', '-filters'], { timeoutMs: 10_000 }),
    validateCaptionFont(paths.font),
  ]).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    // A bare "spawn yt-dlp ENOENT" hides where the bundled tools were expected.
    const bin = join(paths.root, '.tools', 'bin');
    const found = existsSync(bin) ? readdirSync(bin).join(', ') || 'nothing' : 'no such folder';
    throw new Error(`${error.message}. Expected media tools in ${bin} (found: ${found}).`);
  });

  for (const name of ['drawtext', 'palettegen', 'paletteuse']) {
    if (!filters.stdout.includes(name)) throw new Error(`FFmpeg is missing the ${name} filter.`);
  }

  return {
    ytDlp: ytDlp.stdout.trim().split(/\r?\n/, 1)[0],
    ffmpeg: ffmpeg.stdout.trim().split(/\r?\n/, 1)[0],
    ffprobe: ffprobe.stdout.trim().split(/\r?\n/, 1)[0],
  };
}
