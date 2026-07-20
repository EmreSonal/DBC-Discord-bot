const ENDPOINT = 'https://html.duckduckgo.com/html/';
const MAX_QUERY_LENGTH = 300;
const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const RESULT_LIMIT = 5;

export class WebSearchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebSearchError';
    this.code = code;
  }
}

export async function searchWeb(query, options = {}) {
  const normalizedQuery = String(query ?? '').trim();
  if (!normalizedQuery) {
    throw new WebSearchError('INVALID_QUERY', 'Enter a web search query.');
  }
  if ([...normalizedQuery].length > MAX_QUERY_LENGTH) {
    throw new WebSearchError(
      'INVALID_QUERY',
      `Web search queries cannot exceed ${MAX_QUERY_LENGTH} characters.`,
    );
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new WebSearchError('REQUEST_FAILED', 'Web search is unavailable.');
  }

  const timeoutMs = boundedPositive(options.timeoutMs, DEFAULT_TIMEOUT_MS, 30_000);
  const maxBytes = boundedPositive(
    options.maxBytes,
    MAX_RESPONSE_BYTES,
    MAX_RESPONSE_BYTES,
  );
  const url = new URL(ENDPOINT);
  url.searchParams.set('q', normalizedQuery);
  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    throw new WebSearchError('CANCELLED', 'The web search was cancelled.');
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const cancel = () => controller.abort();
  externalSignal?.addEventListener?.('abort', cancel, { once: true });

  try {
    const response = await fetchImpl(url.href, {
      headers: {
        Accept: 'text/html',
        'Accept-Language': 'en-US,en;q=0.8',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          'Chrome/126.0.0.0 Safari/537.36',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response?.ok) {
      await cancelBody(response);
      throw new WebSearchError(
        'HTTP_ERROR',
        'The web search service rejected the request.',
      );
    }
    return parseResults(await readBounded(response, maxBytes));
  } catch (error) {
    if (error instanceof WebSearchError) throw error;
    if (externalSignal?.aborted) {
      throw new WebSearchError('CANCELLED', 'The web search was cancelled.');
    }
    if (timedOut || error?.name === 'AbortError') {
      throw new WebSearchError('TIMEOUT', 'The web search request timed out.');
    }
    throw new WebSearchError('REQUEST_FAILED', 'The web search request failed.');
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', cancel);
  }
}

async function readBounded(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelBody(response);
    throw tooLarge();
  }

  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let received = 0;
    let html = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        html += decoder.decode(value, { stream: true });
      }
      return html + decoder.decode();
    } finally {
      reader.releaseLock?.();
    }
  }

  const html = await response.text();
  if (new TextEncoder().encode(html).byteLength > maxBytes) throw tooLarge();
  return html;
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

function parseResults(html) {
  const anchors = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let match;
  while ((match = anchorPattern.exec(html))) {
    if (classTokens(attribute(match[1], 'class')).includes('result__a')) {
      anchors.push({
        attributes: match[1],
        body: match[2],
        end: anchorPattern.lastIndex,
        start: match.index,
      });
    }
  }

  const results = [];
  const seen = new Set();
  for (let index = 0; index < anchors.length && results.length < RESULT_LIMIT; index += 1) {
    const anchor = anchors[index];
    const url = resultUrl(attribute(anchor.attributes, 'href'));
    if (!url || seen.has(url)) continue;
    const title = plainText(anchor.body, 300);
    if (!title) continue;
    const segment = html.slice(
      anchor.end,
      anchors[index + 1]?.start ?? html.length,
    );
    seen.add(url);
    results.push({
      title,
      url,
      snippet: resultSnippet(segment),
    });
  }
  return results;
}

function resultSnippet(segment) {
  const tagPattern = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let tag;
  while ((tag = tagPattern.exec(segment))) {
    if (!classTokens(attribute(tag[2], 'class')).includes('result__snippet')) {
      continue;
    }
    const end = segment.toLowerCase().indexOf(
      `</${tag[1].toLowerCase()}>`,
      tagPattern.lastIndex,
    );
    if (end === -1) return '';
    return plainText(segment.slice(tagPattern.lastIndex, end), 1_000);
  }
  return '';
}

function resultUrl(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(decodeEntities(value), ENDPOINT);
    if (
      (url.hostname === 'duckduckgo.com' ||
        url.hostname.endsWith('.duckduckgo.com')) &&
      url.pathname.startsWith('/l/')
    ) {
      const target = url.searchParams.get('uddg');
      if (!target) return null;
      url = new URL(target);
    }
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    return null;
  }
  url.hash = '';
  return url.href.length <= 2_048 ? url.href : null;
}

function plainText(html, maxLength) {
  const text = decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)\s*>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...text].slice(0, maxLength).join('');
}

function decodeEntities(value) {
  const named = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: ' ',
    quot: '"',
  };
  return String(value).replace(
    /&(#(?:x[0-9a-f]+|\d+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, code) => {
      if (code[0] !== '#') return named[code.toLowerCase()] ?? entity;
      const numeric = code[1]?.toLowerCase() === 'x'
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10);
      return Number.isInteger(numeric) &&
        numeric > 0 &&
        numeric <= 0x10ffff &&
        !(numeric >= 0xd800 && numeric <= 0xdfff)
        ? String.fromCodePoint(numeric)
        : '\ufffd';
    },
  );
}

function attribute(attributes, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`,
    'i',
  );
  const match = pattern.exec(attributes);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
}

function classTokens(value) {
  return decodeEntities(value).toLowerCase().split(/\s+/);
}

function boundedPositive(value, fallback, maximum) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? Math.min(Math.floor(number), maximum)
    : fallback;
}

function tooLarge() {
  return new WebSearchError(
    'RESPONSE_TOO_LARGE',
    'The web search response was too large.',
  );
}
