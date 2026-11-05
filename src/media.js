import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { open, readdir, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createGuardProxy } from './guard-proxy.js';
import { runProcess } from './process.js';

export const MAX_URLS = 10;
export const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const DOWNSCALE_STEPS = Object.freeze([1, 0.85, 0.72, 0.61, 0.52, 0.44, 0.37, 0.31]);

// --- Download bounds -------------------------------------------------------
// Multiplier applied to the upload limit to derive the on-disk "working cap":
// an over-limit source is spooled under this larger cap and then downscaled to
// the upload limit (F4). 4x lets high-resolution sources reach #shrinkToFit
// while still bounding disk to a small multiple of the upload limit.
export const WORKING_CAP_FACTOR = 4;
// Absolute tolerance over the working cap that the in-flight disk monitor may
// observe before it terminates the subprocess. The guard proxy's byte budget
// keeps the real overshoot to a few KiB (TLS framing + response headers), so
// 2 MiB is generous slack; the monitor is a backstop for merged/sidecar files.
export const CAP_TOLERANCE_BYTES = 2 * 1024 * 1024;
export const MONITOR_INTERVAL_MS = 250;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const TWITTER_MEDIA_ERROR =
  /^ERROR: \[twitter\] \d+: (?:NSFW tweet requires authentication|NsfwLoggedOut|NsfwViewerHasNoStatedAge|No video could be found in this tweet)/imu;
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

export const stripBrackets = (host) => {
  const value = String(host);
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
};

// Parse a dotted-quad IPv4 literal to 4 bytes, or null when malformed.
export function parseIPv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

// Expand an IPv6 literal to its 16 bytes, or null when malformed. Handles `::`
// compression, hex groups, and a trailing dotted-quad IPv4 tail.
export function parseIPv6(ip) {
  let text = String(ip).toLowerCase();
  text = stripBrackets(text);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);

  const doubleColon = text.indexOf('::');
  const head = doubleColon === -1 ? text : text.slice(0, doubleColon);
  const tail = doubleColon === -1 ? '' : text.slice(doubleColon + 2);

  const parseGroups = (part) => {
    if (!part) return [];
    const groups = part.split(':');
    const last = groups[groups.length - 1];
    let ipv4Tail = null;
    if (last.includes('.')) {
      const ipv4 = parseIPv4(last);
      if (!ipv4) return null;
      ipv4Tail = [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
      groups.pop();
    }
    const result = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
      result.push(parseInt(group, 16));
    }
    if (ipv4Tail) result.push(...ipv4Tail);
    return result;
  };

  const headGroups = parseGroups(head);
  const tailGroups = parseGroups(tail);
  if (headGroups === null || tailGroups === null) return null;
  const total = headGroups.length + tailGroups.length;
  if (doubleColon === -1 ? total !== 8 : total >= 8) return null;

  const fill = doubleColon === -1 ? 0 : 8 - total;
  const groups = [...headGroups, ...new Array(fill).fill(0), ...tailGroups];
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = groups[i] >> 8;
    bytes[i * 2 + 1] = groups[i] & 0xff;
  }
  return bytes;
}

const isZeroBytes = (bytes, start, end) => {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
};

// Returns a non-empty reason string when the IPv4 bytes are private/reserved,
// otherwise null (public).
function ipv4Reason(bytes) {
  const [a, b, c] = bytes;
  if (a === 0) return '0.0.0.0/8';
  if (a === 10) return '10.0.0.0/8';
  if (a === 100 && b >= 64 && b <= 127) return '100.64.0.0/10';
  if (a === 127) return '127.0.0.0/8';
  if (a === 169 && b === 254) return '169.254.0.0/16';
  if (a === 172 && b >= 16 && b <= 31) return '172.16.0.0/12';
  if (a === 192 && b === 168) return '192.168.0.0/16';
  if (a === 192 && b === 0 && c === 0) return '192.0.0.0/24';
  if (a === 192 && b === 0 && c === 2) return '192.0.2.0/24';
  if (a === 192 && b === 88 && c === 99) return '192.88.99.0/24';
  if (a === 198 && (b === 18 || b === 19)) return '198.18.0.0/15';
  if (a === 198 && b === 51 && c === 100) return '198.51.100.0/24';
  if (a === 203 && b === 0 && c === 113) return '203.0.113.0/24';
  if (a >= 224 && a <= 239) return '224.0.0.0/4';
  if (a >= 240) return '240.0.0.0/4';
  return null;
}

// Returns a non-empty reason string when the IPv6 bytes are non-public,
// otherwise null (public). Classifies on bytes, never on text.
function ipv6Reason(bytes) {
  // IPv4-mapped ::ffff:0:0/96 — decode the embedded IPv4 (bytes 12-15) and run
  // the IPv4 checks on it. A mapped address is the same address as its IPv4.
  if (isZeroBytes(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return ipv4Reason([bytes[12], bytes[13], bytes[14], bytes[15]]);
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 6052 SIIT) — distinct from the mapped
  // form above: the `ffff` is in bytes 8-9, bytes 10-11 are zero, and the
  // embedded IPv4 is in bytes 12-15. Decode and run the IPv4 checks.
  if (
    isZeroBytes(bytes, 0, 8) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    isZeroBytes(bytes, 10, 12)
  ) {
    return ipv4Reason([bytes[12], bytes[13], bytes[14], bytes[15]]);
  }
  // NAT64 (RFC 6052 well-known 64:ff9b::/96 + RFC 8215 local-use
  // 64:ff9b:1::/48) — transition mechanism; fail closed (never whitelist).
  // Deny the whole 64:ff9b::/48 supernet of the WKP prefix (bytes 0-5 =
  // 0064 ff9b 0000) AND the local-use 64:ff9b:1::/48 (bytes 0-5 =
  // 0064 ff9b 0001); together these cover the 64:ff9b::/47 NAT64 space.
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0x00 &&
    (bytes[5] === 0x00 || bytes[5] === 0x01)
  ) {
    return 'nat64';
  }
  // Teredo 2001:0000::/32 — transition mechanism; fail closed.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return 'teredo';
  }
  // 6to4 2002::/16 — transition mechanism; fail closed.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return '6to4';
  }
  // IPv4-compatible ::/96 — decode the embedded IPv4 (bytes 12-15). This also
  // covers the unspecified (::) and loopback (::1) forms, whose embedded value
  // 0.0.0.x falls in the 0/8 reserved range.
  if (isZeroBytes(bytes, 0, 12)) {
    return ipv4Reason([bytes[12], bytes[13], bytes[14], bytes[15]]);
  }
  // Documentation 2001:db8::/32.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return 'documentation';
  }
  // Discard-only 100::/64 (RFC 6666).
  if (bytes[0] === 0x01 && isZeroBytes(bytes, 1, 8)) {
    return 'discard';
  }
  // ULA fc00::/7.
  if ((bytes[0] & 0xfe) === 0xfc) return 'ula';
  // Link-local fe80::/10.
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local';
  // Deprecated site-local fec0::/10 — byte 0 = fe, byte 1 top bits = 11
  // (0xc0-0xff). Distinct from link-local (top bits = 10).
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return 'site-local';
  // Multicast ff00::/8.
  if (bytes[0] === 0xff) return 'multicast';
  return null;
}

// Canonical binary classification of an IP literal (or bracketed literal).
// Returns { family: 4 | 6 | null, isPublic: boolean, reason: string }.
export function classifyAddress(ip) {
  if (typeof ip !== 'string' || !ip) {
    return { family: null, isPublic: false, reason: 'not-an-ip' };
  }
  const bare = stripBrackets(ip);
  const family = isIP(bare);
  if (family === 4) {
    const bytes = parseIPv4(bare);
    if (!bytes) return { family, isPublic: false, reason: 'unparseable' };
    const reason = ipv4Reason(bytes);
    return { family, isPublic: reason === null, reason };
  }
  if (family === 6) {
    const bytes = parseIPv6(bare);
    if (!bytes) return { family, isPublic: false, reason: 'unparseable' };
    const reason = ipv6Reason(bytes);
    return { family, isPublic: reason === null, reason };
  }
  return { family: null, isPublic: false, reason: 'not-an-ip' };
}

export function isPrivateAddress(ip) {
  const { family, isPublic } = classifyAddress(ip);
  return family !== null && !isPublic;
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
  const classification = classifyAddress(hostname);
  if (classification.family !== null) {
    if (!classification.isPublic) fail('ssrf', 'That URL points to a private address.');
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
  { ffmpegLocation, maxBytes, proxyUrl, proxyToken } = {},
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
    // Per-job proxy credential (F6): the guard proxy requires this token on the
    // HTTP absolute-URI path. (The CONNECT path carries it via the proxy URL's
    // userinfo instead — yt-dlp only sends Proxy-Authorization when both a user
    // and password are present, and only on the CONNECT handshake.)
    ...(proxyToken ? ['--add-header', `X-Proxy-Token: ${proxyToken}`] : []),
    '--format',
    'bv*+ba/b',
    // Highest available resolution (no `res:` cap). `vcodec:h264` is kept only
    // as a merge-container compatibility preference, never a resolution limit.
    '-S',
    'vcodec:h264',
    '--merge-output-format',
    'mp4',
    // Bound the produced file: abort if the selected format is already known to
    // exceed the WORKING cap (metadata check). The in-flight byte budget in the
    // guard proxy + the disk monitor are the real bounds for chunked/HLS
    // sources whose size yt-dlp cannot know in advance.
    ...(maxBytes ? ['--max-filesize', String(maxBytes)] : []),
    ...(ffmpegLocation ? ['--ffmpeg-location', ffmpegLocation] : []),
    '--output',
    join(outputDir, 'media.%(ext)s'),
    '--',
    url,
  ];
}

const aggregateSize = async (dir) => {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  const sizes = await Promise.all(
    names.map(async (name) => {
      try {
        return (await stat(join(dir, name))).size;
      } catch {
        /* raced deletion */
        return 0;
      }
    }),
  );
  // Sum AFTER every stat resolves. The previous form (`total += await stat(...)`
  // inside the concurrent callbacks) read `total` before each await, so the
  // completions overwrote each other and only the last file was counted.
  return sizes.reduce((sum, size) => sum + size, 0);
};

function twitterMediaFallback(url, error) {
  if (!TWITTER_MEDIA_ERROR.test(error.message)) return null;
  const { hostname, pathname } = new URL(url);
  if (!/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/iu.test(hostname)) return null;
  const post = pathname.match(/^\/(?:(?:\w+|i\/web)\/status|statuses)\/(\d+)\/?$/u);
  return post ? `https://d.fxtwitter.com/i/status/${post[1]}` : null;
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
    proxyToken,
    lookupFn,
    connect,
  } = {},
) {
  // Per-job proxy credential (F6): an unguessable token that the guard proxy
  // requires, so an unrelated local process cannot use the ephemeral proxy.
  const token = proxyToken ?? randomBytes(16).toString('hex');

  // In-flight byte cap (F3): `capController` is aborted the moment the guard
  // proxy's byte budget OR the disk monitor detects a breach, which terminates
  // the yt-dlp process tree immediately.
  const capController = new AbortController();
  let capBreached = false;
  const breach = () => {
    if (capBreached) return;
    capBreached = true;
    capController.abort();
  };
  const onExternalAbort = () => capController.abort();
  signal?.addEventListener?.('abort', onExternalAbort, { once: true });
  if (signal?.aborted) onExternalAbort();

  // Start our own guard proxy when the caller did not supply one. The proxy is
  // closed as soon as yt-dlp exits (its network I/O is finished by then). It
  // requires `token` and counts server->client bytes against `maxBytes`.
  const ownProxy = proxyUrl
    ? null
    : await createGuardProxy({
        lookupFn,
        connect,
        token,
        maxBytes,
        onBudgetExceeded: breach,
      });
  const effectiveProxyUrl =
    proxyUrl || `http://${token}:${token}@127.0.0.1:${ownProxy.port}`;

  // Backstop disk monitor (F3): bounds the aggregate bytes on disk (fragments,
  // merged outputs, sidecars, partials) even if a write path bypassed the proxy.
  const monitor =
    maxBytes > 0
      ? setInterval(() => {
          aggregateSize(outputDir)
            .then((total) => {
              if (total > maxBytes + CAP_TOLERANCE_BYTES) breach();
            })
            .catch(() => {});
        }, MONITOR_INTERVAL_MS)
      : null;
  monitor?.unref?.();

  const runDownload = (target, remainingMs) =>
    runner(
      ytDlpPath,
      buildYtDlpArgs(target, outputDir, {
        ffmpegLocation,
        maxBytes,
        proxyUrl: effectiveProxyUrl,
        proxyToken: token,
      }),
      { timeoutMs: remainingMs, maxBuffer: 4 * 1024 * 1024, signal: capController.signal },
    );

  const deadline = performance.now() + timeoutMs;
  try {
    await runDownload(url, timeoutMs).catch((error) => {
      const remainingMs = Math.ceil(deadline - performance.now());
      if (capController.signal.aborted || remainingMs <= 0) throw error;
      const fallback = twitterMediaFallback(url, error);
      if (!fallback) throw error;
      return runDownload(fallback, remainingMs);
    });
  } catch {
    if (capBreached) fail('size', 'That media is larger than the upload limit.');
    if (signal?.aborted) fail('cancelled', 'The download was cancelled.');
    fail('download', 'Could not download that media.');
  } finally {
    if (monitor) clearInterval(monitor);
    signal?.removeEventListener?.('abort', onExternalAbort);
    await ownProxy?.close();
  }
  const files = await readdir(outputDir).catch(() => []);
  const produced = files.find((name) => name.startsWith('media.'));
  if (!produced) fail('download', 'The download produced no media file.');
  return join(outputDir, produced);
}
