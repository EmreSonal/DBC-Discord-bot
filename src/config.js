import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const localTool = (name) => fileURLToPath(new URL(`../.tools/bin/${name}.exe`, import.meta.url));

export function requireEnv(name) {
  const value = process.env[name];

  if (!value || value.startsWith('your_')) {
    throw new Error(`Missing ${name}. Add it to the .env file.`);
  }

  return value;
}

export const paths = {
  ytDlp: process.env.YTDLP_PATH || (existsSync(localTool('yt-dlp')) ? localTool('yt-dlp') : 'yt-dlp'),
  ffmpeg: process.env.FFMPEG_PATH || (existsSync(localTool('ffmpeg')) ? localTool('ffmpeg') : 'ffmpeg'),
  ffprobe:
    process.env.FFPROBE_PATH || (existsSync(localTool('ffprobe')) ? localTool('ffprobe') : 'ffprobe'),
  font: process.env.FONT_PATH || `${process.env.WINDIR || 'C:\\Windows'}\\Fonts\\arialbd.ttf`,
  root,
};
