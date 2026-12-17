import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { paths } from './config.js';
import { runProcess } from './process.js';

// Bump together with the plugin: both halves of bgutil must match.
const VERSION = '2.0.2';
const REPO = 'https://github.com/Brainicism/bgutil-ytdlp-pot-provider';
const PLUGIN = 'bgutil-ytdlp-pot-provider.zip';
const STEP_OPTIONS = { timeoutMs: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 };

function npmCli() {
  const node = dirname(process.execPath);
  return [
    process.env.npm_execpath,
    join(node, 'node_modules/npm/bin/npm-cli.js'),
    join(node, '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find((path) => path?.endsWith('.js') && existsSync(path));
}

async function download(url, file, fetchFn) {
  const response = await fetchFn(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
}

// Installs the bgutil PO-token provider (script mode) so yt-dlp can mint the
// tokens YouTube asks flagged IPs for. withYtDlpOptions starts passing it to
// yt-dlp once paths.potPlugins exists, so that directory is created last.
export async function installPotProvider({
  run = runProcess,
  fetchFn = fetch,
  potServer = paths.potServer,
  potPlugins = paths.potPlugins,
  npm = npmCli(),
} = {}) {
  const versionFile = join(potPlugins, `version-${VERSION}`);
  if (existsSync(versionFile)) return false;
  if (!npm) throw new Error('npm was not found next to Node.js.');

  const root = dirname(potServer);
  const staged = `${potPlugins}.part`;
  await Promise.all([root, potPlugins, staged].map((dir) => rm(dir, { recursive: true, force: true })));
  await mkdir(root, { recursive: true });

  await download(`${REPO}/archive/refs/tags/${VERSION}.tar.gz`, join(root, 'source.tar.gz'), fetchFn);
  // Relative paths: GNU tar reads "C:\..." as a remote host.
  await run('tar', ['-xzf', 'source.tar.gz', '--strip-components=1'], { ...STEP_OPTIONS, cwd: root });
  await run(process.execPath, [npm, 'ci', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
    ...STEP_OPTIONS,
    cwd: potServer,
  });
  await run(process.execPath, ['node_modules/typescript/bin/tsc'], { ...STEP_OPTIONS, cwd: potServer });

  await mkdir(staged);
  await download(`${REPO}/releases/download/${VERSION}/${PLUGIN}`, join(staged, PLUGIN), fetchFn);
  await writeFile(join(staged, `version-${VERSION}`), '');
  await rename(staged, potPlugins);
  return true;
}
