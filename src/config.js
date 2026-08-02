import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const localTool = (name) =>
  fileURLToPath(new URL(`../.tools/bin/${name}`, import.meta.url));

export function toolExecutableName(name, platform = process.platform) {
  return platform === 'win32' ? `${name}.exe` : name;
}

export function resolveToolPath(
  name,
  override,
  {
    platform = process.platform,
    exists = existsSync,
    localPath = localTool,
  } = {},
) {
  if (override) return override;
  const executable = toolExecutableName(name, platform);
  const local = localPath(executable);
  return exists(local) ? local : executable;
}

export function requireEnv(name) {
  const value = process.env[name];

  if (!value || value.startsWith('your_')) {
    throw new Error(`Missing ${name}. Add it to the .env file.`);
  }

  return value;
}

export const paths = {
  ytDlp: resolveToolPath('yt-dlp', process.env.YTDLP_PATH),
  ffmpeg: resolveToolPath('ffmpeg', process.env.FFMPEG_PATH),
  ffprobe: resolveToolPath('ffprobe', process.env.FFPROBE_PATH),
  font: process.env.FONT_PATH || `${process.env.WINDIR || 'C:\\Windows'}\\Fonts\\arialbd.ttf`,
  root,
};
