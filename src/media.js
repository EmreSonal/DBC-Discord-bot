import { lookup } from 'node:dns/promises';
import { open, readdir, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createGuardProxy } from './guard-proxy.js';
import { runProcess } from './process.js';

export const MAX_URLS = 10;
export const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const DOWNSCALE_STEPS = Object.freeze([1, 0.85, 0.72, 0.61, 0.52, 0.44, 0.37, 0.31]);

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DIRECT_MEDIA_EXT =
  /\.(gif|png|jpe?g|webp|mp4|webm|mov|m4v|mkv|mp3|m4a|wav|ogg|flac|opus)(?:$|[?#])/iu;

export const MEDIA_MIME = Object.freeze({
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  opus: 'audio/opus',
});

export class MediaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new MediaError(code, message);
};

export const normalizeExtension = (value) => {
  const ext = String(value || '').toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
};

export function parseFrameRate(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d+)\/(\d+)$/u);
  if (!match) {
    const num = Number(text);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
  if (denominator <= 0 || numerator <= 0) return null;
  return numerator / denominator;
}

export function isPrivateAddress(ip) {
  if (typeof ip !== 'string' || !ip) return false;
  const family = isIP(ip);
  if (family === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    const first = lower.slice(0, 2);
    if (first === 'fe') return true;
    if (first === 'fc' || first === 'fd') return true;
    if (lower.startsWith('ff')) return true;
    return false;
  }
  return false;
}

export async function assertPublicHttpUrl(value, { lookupFn = lookup } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('url', 'The media URL is invalid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('url', 'Only http(s) media URLs are accepted.');
  }
  if (url.username || url.password) {
    fail('url', 'URLs with embedded credentials are not accepted.');
  }
  const hostname = url.hostname;
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) fail('ssrf', 'That URL points to a private address.');
    return url;
  }
  let addresses;
  try {
    addresses = await lookupFn(hostname, { all: true });
  } catch {
    fail('url', 'Could not resolve that URL host.');
  }
  if (!addresses?.length) fail('url', 'Could not resolve that URL host.');
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    fail('ssrf', 'That URL points to a private address.');
  }
  return url;
}

export function parseUrls(text, { max = MAX_URLS } = {}) {
  const tokens = String(text ?? '').split(/\s+/u).filter(Boolean);
  const urls = [];
  const seen = new Set();
  let omitted = 0;
  for (const raw of tokens) {
    const candidate = raw.trim().replace(/[),.;!?'"\]}]+$/u, '');
    if (!/^https?:\/\//iu.test(candidate)) continue;
    let url;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (urls.length >= max) {
      omitted += 1;
      continue;
    }
    urls.push(candidate);
  }
  if (!urls.length) fail('url', 'Provide at least one http(s) media URL.');
  return { urls, omitted };
}

export function classifyUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { kind: 'invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'invalid' };
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep the encoded path */
  }
  const match = path.match(DIRECT_MEDIA_EXT);
  if (match) {
    return { kind: 'direct', ext: normalizeExtension(match[1]) };
  }
  return { kind: 'page' };
}

export function canonicalizeSocialUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  const host = url.hostname.toLowerCase();
  const isTwitter = /(?:^|\.)twitter\.com$/iu.test(host);
  const isProxy = /(?:^|\.)(?:vxtwitter|fxtwitter|fixupx)\.com$/iu.test(host);
  const isX = /(?:^|\.)x\.com$/iu.test(host);
  if (!isTwitter && !isProxy && !isX) return value;
  // Rewrite only the bare domain or a known embed-proxy domain to x.com.
  // Subdomains (www.twitter.com, mobile.twitter.com, …) are left untouched so
  // the subdomain boundary is preserved (the old regex mangled www.twitter.com
  // into www.x.com).
  const canonicalHost = {
    'twitter.com': 'x.com',
    'vxtwitter.com': 'x.com',
    'fxtwitter.com': 'x.com',
    'fixupx.com': 'x.com',
  }[host];
  if (canonicalHost) url.hostname = canonicalHost;
  url.pathname = url.pathname.replace(/\/?(?:photo|video)\/\d+\/?$/iu, '');
  return url.href;
}

const bodyChunks = async function* (body) {
  if (body?.[Symbol.asyncIterator]) {
    yield* body;
    return;
  }
  const reader = body?.getReader?.();
  if (!reader) fail('download', 'The media response was empty.');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
};

const cancelBody = async (body) => {
  try {
    if (typeof body?.cancel === 'function') await body.cancel();
    else body?.destroy?.();
  } catch {
    /* best-effort cancellation */
  }
};

export async function downloadHttpFile(
  value,
  destination,
  {
    fetchImpl = globalThis.fetch,
    maxBytes = DEFAULT_MAX_MEDIA_BYTES,
    maxRedirects = 5,
    timeoutMs = 30_000,
    signal,
    lookupFn = lookup,
  } = {},
) {
  await assertPublicHttpUrl(value, { lookupFn });
  const controller = new AbortController();
  let timedOut = false;
  // Wall-clock deadline for the whole response (not an idle timeout): a
  // progressing near-limit transfer may still be aborted once `timeoutMs`
  // elapses. This is intentional — the cap bounds total download duration.
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let current = new URL(value);
  try {
    for (let redirects = 0; ; redirects += 1) {
      let response;
      try {
        response = await fetchImpl(current, { redirect: 'manual', signal: controller.signal });
      } catch {
        if (signal?.aborted) fail('cancelled', 'The download was cancelled.');
        if (timedOut) fail('timeout', 'Media download timed out.');
        fail('download', 'Could not download that media.');
      }
      let consumed = false;
      try {
        if (REDIRECTS.has(response.status)) {
          if (redirects >= maxRedirects) fail('download', 'Too many redirects.');
          const location = response.headers.get('location');
          if (!location) fail('download', 'Invalid redirect.');
          current = new URL(location, current);
          await assertPublicHttpUrl(current, { lookupFn });
          continue;
        }
        if (!response.ok) fail('download', `Media download failed (${response.status}).`);
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          fail('size', 'That media is larger than the upload limit.');
        }
        const file = await open(destination, 'wx');
        let bytes = 0;
        try {
          for await (const chunkValue of bodyChunks(response.body)) {
            const chunk = Buffer.from(chunkValue);
            bytes += chunk.length;
            if (bytes > maxBytes) fail('size', 'That media is larger than the upload limit.');
            await file.write(chunk);
          }
          consumed = true;
        } catch (error) {
          await file.close();
          await rm(destination, { force: true });
          throw error;
        }
        await file.close();
        if (!bytes) {
          await rm(destination, { force: true });
          fail('download', 'The media response was empty.');
        }
        return { bytes, url: current.href };
      } finally {
        if (!consumed) await cancelBody(response.body);
      }
    }
  } catch (error) {
    if (signal?.aborted && !(error instanceof MediaError)) {
      fail('cancelled', 'The download was cancelled.');
    }
    if (timedOut && !(error instanceof MediaError)) {
      fail('timeout', 'Media download timed out.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

export function buildYtDlpArgs(
  url,
  outputDir,
  { ffmpegLocation, maxBytes, proxyUrl } = {},
) {
  return [
    '--ignore-config',
    '--no-playlist',
    '--playlist-items',
    '1',
    '--no-warnings',
    '--no-progress',
    '--js-runtimes',
    'node',
    // Route every yt-dlp connection (redirects, extractor URLs, manifests,
    // fragments) through the guard proxy so no hop can reach a private host.
    ...(proxyUrl ? ['--proxy', proxyUrl] : []),
    '--format',
    'bv*+ba/b',
    // Highest available resolution (no `res:` cap). `vcodec:h264` is kept only
    // as a merge-container compatibility preference, never a resolution limit.
    '-S',
    'vcodec:h264',
    '--merge-output-format',
    'mp4',
    // Bound the produced file: abort if the selected format is already known to
    // exceed the upload limit (defense-in-depth on top of the post-download stat).
    ...(maxBytes ? ['--max-filesize', String(maxBytes)] : []),
    ...(ffmpegLocation ? ['--ffmpeg-location', ffmpegLocation] : []),
    '--output',
    join(outputDir, 'media.%(ext)s'),
    '--',
    url,
  ];
}

export async function downloadWithYtDlp(
  url,
  outputDir,
  {
    ytDlpPath = 'yt-dlp',
    ffmpegLocation,
    runner = runProcess,
    signal,
    timeoutMs = 5 * 60_000,
    maxBytes,
    proxyUrl,
    lookupFn,
    connect,
  } = {},
) {
  // Start our own guard proxy when the caller did not supply one. The proxy is
  // closed as soon as yt-dlp exits (its network I/O is finished by then).
  const ownProxy = proxyUrl ? null : await createGuardProxy({ lookupFn, connect });
  try {
    await runner(
      ytDlpPath,
      buildYtDlpArgs(url, outputDir, {
        ffmpegLocation,
        maxBytes,
        proxyUrl: proxyUrl || ownProxy.url,
      }),
      { timeoutMs, maxBuffer: 4 * 1024 * 1024, signal },
    );
  } catch {
    if (signal?.aborted) fail('cancelled', 'The download was cancelled.');
    fail('download', 'Could not download that media.');
  } finally {
    await ownProxy?.close();
  }
  const files = await readdir(outputDir).catch(() => []);
  const produced = files.find((name) => name.startsWith('media.'));
  if (!produced) fail('download', 'The download produced no media file.');
  return join(outputDir, produced);
}
