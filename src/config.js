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

export function resolveFontPath(
  override,
  {
    platform = process.platform,
    exists = existsSync,
    windowsDirectory = process.env.WINDIR || 'C:\\Windows',
  } = {},
) {
  if (override) return override;

  const candidates =
    platform === 'win32'
      ? [`${windowsDirectory}\\Fonts\\arialbd.ttf`]
      : platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
            '/Library/Fonts/Arial Bold.ttf',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
            '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
            '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
            '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
          ];

  return candidates.find(exists) || candidates[0];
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
  font: resolveFontPath(process.env.FONT_PATH),
  // bgutil PO-token provider, installed at startup by pot-provider.js.
  potServer: fileURLToPath(new URL('../.tools/bgutil/server', import.meta.url)),
  potPlugins: fileURLToPath(new URL('../.tools/yt-dlp-plugins', import.meta.url)),
  root,
};
