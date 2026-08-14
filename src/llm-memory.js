import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MEMORY_ROOT =
  process.env.LLM_MEMORY_ROOT ||
  fileURLToPath(new URL('../.data/llm', import.meta.url));

// Budgets (recency-weighted). ~6k tokens ~= 24k chars at ~4 chars/token.
export const GENERAL_MEMORY_MAX_TOKENS = 6_000;
export const GENERAL_MEMORY_MAX_CHARS = 24_000;
export const GENERAL_RECENT_MAX_CHARS = 12_000;
export const GENERAL_RECENT_KEEP = 40;
export const GENERAL_SUMMARY_MAX_CHARS = 12_000;

export const USER_RECENT_MAX = 24;
export const USER_RECENT_MAX_CHARS = 8_000;
export const USER_SUMMARY_MAX_CHARS = 4_000;
export const USER_FACTS_MAX = 32;

// Hard cap for a multimodal image description persisted as an attachment note
// (M2). Kept short so image notes never inflate memory/summary budgets.
export const ATTACHMENT_DESCRIPTION_MAX_CHARS = 200;

export const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
export const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'log', 'js', 'mjs', 'cjs', 'ts',
  'py', 'yaml', 'yml', 'toml', 'sh', 'bash', 'zsh', 'fish', 'ps1',
]);

const EXTENSION_PATTERN = /\.([a-z0-9]+)$/iu;

export function fileExtension(name) {
  const match = EXTENSION_PATTERN.exec(String(name || '').trim());
  return match ? match[1].toLowerCase() : '';
}

// Classifies an attachment into 'image' | 'text' | 'binary'. Images become
// multimodal content only when the active model supports images; text-like
// files are read as text; everything else is recorded as metadata only.
export function classifyAttachmentType(attachment = {}) {
  const contentType = String(attachment?.contentType || '').toLowerCase();
  const name = String(attachment?.name || '').toLowerCase();
  const ext = fileExtension(name);

  if (
    contentType.startsWith('image/') ||
    IMAGE_EXTENSIONS.has(ext)
  ) {
    return 'image';
  }

  if (
    contentType.startsWith('text/') ||
    contentType === 'application/json' ||
    contentType === 'application/xml' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return 'text';
  }

  return 'binary';
}

export function estimateTokens(text) {
  const length = [...String(text ?? '')].length;
  return Math.ceil(length / 4);
}

// Keeps the newest events verbatim (most detailed) and returns the oldest as
// overflow, so older material can be compressed hardest. Preserves order.
export function selectRecencyWindow(events, { maxItems, maxChars } = {}) {
  const source = Array.isArray(events) ? events : [];
  const kept = [];
  let chars = 0;
  for (let index = source.length - 1; index >= 0; index -= 1) {
    const event = source[index];
    const size = estimateEventChars(event);
    if (
      (maxItems !== undefined && kept.length >= maxItems) ||
      (maxChars !== undefined && chars + size > maxChars && kept.length > 0)
    ) {
      return { kept: kept.reverse(), overflow: source.slice(0, index + 1) };
    }
    kept.push(event);
    chars += size;
  }
  return { kept: kept.reverse(), overflow: [] };
}

export function estimateEventChars(event) {
  return estimateTokens(`${event?.author ?? ''} ${event?.content ?? ''}`) * 4;
}

export function eventToText(event) {
  const attachmentText = (event?.attachments || [])
    .map((attachment) => {
      const description = attachment?.description
        ? ` — ${attachment.description}`
        : '';
      return `[Attachment: ${attachment.name}, ${attachment.kind}${description}]`;
    })
    .join(' ');
  const suffix = attachmentText ? ` ${attachmentText}` : '';
  return `${String(event?.author ?? 'unknown')}: ${String(event?.content ?? '')}${suffix}`;
}

// Deterministic fallback summarization when no LLM summarizer is supplied.
export function mechanicalSummary(existing, events) {
  const lines = events.map((event) => eventToText(event).slice(0, 300));
  const block = lines.length ? lines.join('\n') : '';
  const base = String(existing || '').trim();
  const addition = block
    ? `Earlier messages (compressed):\n${block}`
    : '';
  return [base, addition].filter(Boolean).join('\n\n');
}

const FACT_PREFERENCE =
  /^\s*i\s+(?:really\s+)?(prefer|like|love|enjoy)\s+(.+?)\s*$/iu;
const FACT_AVERSION = /^\s*i\s+(?:really\s+)?(dislike|hate)\s+(.+?)\s*$/iu;
const FACT_FAVORITE =
  /^\s*my\s+(?:favorite|favourite)\s+(.+?)\s+is\s+(.+?)\s*$/iu;

function cleanFactSubject(value) {
  return String(value ?? '').trim().replace(/[.!?\s]+$/gu, '');
}

// Deterministic, minimal fact extraction for the live per-user memory path
// (no LLM round-trip). Scans recent user messages for simple preference
// statements and returns normalized, deduplicated facts, so the "Known
// preferences" block is populated even without a summarizer.
export function mechanicalFacts(events) {
  const facts = [];
  const seen = new Set();
  for (const event of events) {
    const text = String(event?.content ?? '').trim();
    if (!text) continue;
    const preference = FACT_PREFERENCE.exec(text);
    const aversion = FACT_AVERSION.exec(text);
    const favorite = FACT_FAVORITE.exec(text);
    let fact = null;
    if (preference) {
      fact = `prefers ${cleanFactSubject(preference[2])}`;
    } else if (aversion) {
      fact = `dislikes ${cleanFactSubject(aversion[2])}`;
    } else if (favorite) {
      fact = `prefers ${cleanFactSubject(favorite[2])} (favorite ${cleanFactSubject(favorite[1])})`;
    }
    if (!fact) continue;
    const key = fact.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      facts.push(fact);
    }
  }
  return facts.slice(0, USER_FACTS_MAX);
}

// Merges freshly-extracted facts into the existing durable list, deduping
// case-insensitively and keeping the newest additions within USER_FACTS_MAX.
function mergeFacts(existing, extracted) {
  const merged = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(merged.map((fact) => String(fact).toLowerCase()));
  for (const fact of extracted) {
    const text = truncate(String(fact ?? '').trim(), 500);
    if (!text) continue;
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(text);
    }
  }
  return merged.slice(0, USER_FACTS_MAX);
}

function truncate(value, maxChars) {
  const text = String(value ?? '').trim();
  if ([...text].length <= maxChars) return text;
  return [...text].slice(0, maxChars).join('').trim();
}

// Truncates from the HEAD, keeping the tail (newest) content. Summaries are
// accumulated oldest-first (mechanicalSummary appends newer overflow to the
// end), so when a summary outgrows its budget the OLDEST text must be dropped
// and the NEWEST retained — the opposite of `truncate` above.
function truncateTail(value, maxChars) {
  const text = String(value ?? '').trim();
  if ([...text].length <= maxChars) return text;
  return [...text].slice(-maxChars).join('').trim();
}

function totalEventChars(events) {
  return (Array.isArray(events) ? events : []).reduce(
    (sum, event) => sum + estimateEventChars(event),
    0,
  );
}

function validateId(value, name) {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  return value;
}

export class LlmMemory {
  #root;
  #writes = new Map();

  constructor({ rootDir = DEFAULT_MEMORY_ROOT } = {}) {
    this.#root = rootDir;
  }

  get root() {
    return this.#root;
  }

  async load() {
    await mkdir(this.#root, { recursive: true });
    return this;
  }

  #guildDir(guildId) {
    return join(this.#root, validateId(guildId, 'Guild'));
  }

  #userFile(guildId, userId) {
    return join(
      this.#guildDir(guildId),
      'users',
      `${validateId(userId, 'User')}.json`,
    );
  }

  #generalFile(guildId) {
    return join(this.#guildDir(guildId), 'general.json');
  }

  #queue(guildId, write) {
    const previous = this.#writes.get(guildId) || Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.#writes.set(guildId, next);
    return next;
  }

  async #readJson(file, fallback) {
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
      if (!data || Array.isArray(data) || typeof data !== 'object') {
        throw new SyntaxError('Invalid memory file.');
      }
    } catch (error) {
      if (error.code === 'ENOENT') return structuredClone(fallback);
      if (!(error instanceof SyntaxError)) throw error;
      await mkdir(dirname(file), { recursive: true });
      await rename(file, `${file}.corrupt-${Date.now()}-${process.pid}`);
      return structuredClone(fallback);
    }
    return data;
  }

  async #writeJson(file, data) {
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  #emptyUser() {
    return { summary: '', facts: [], recent: [] };
  }

  #emptyGeneral() {
    return { summary: '', recent: [] };
  }

  async rememberUser(guildId, userId, event, { summarize } = {}) {
    const normalized = normalizeEvent(event);
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser());
      data.recent.push(normalized);
      // Minimal live fact extraction: preference statements in the recent
      // window become durable facts so the "Known preferences" block is
      // populated without an LLM round-trip (residual #1).
      data.facts = mergeFacts(
        Array.isArray(data.facts) ? data.facts : [],
        mechanicalFacts(data.recent),
      );
      // Enforce BOTH the count and the character budget on the hot path.
      // Overflow is folded into the summary (recency-weighted), so a user's
      // recent window can never grow past ~8k chars / ~2k tokens.
      if (
        data.recent.length > USER_RECENT_MAX ||
        totalEventChars(data.recent) > USER_RECENT_MAX_CHARS
      ) {
        const compressed = await this.#compressUser(data, summarize);
        await this.#writeJson(file, compressed);
      } else {
        await this.#writeJson(file, data);
      }
    });
  }

  async rememberGeneral(guildId, event, { summarize } = {}) {
    const normalized = normalizeEvent(event);
    return this.#queue(guildId, async () => {
      const file = this.#generalFile(guildId);
      const data = await this.#readJson(file, this.#emptyGeneral());
      data.recent.push(normalized);
      if (estimateTokens(serializeEvents(data.recent)) > GENERAL_MEMORY_MAX_TOKENS) {
        const compressed = await this.#compressGeneral(data, summarize);
        await this.#writeJson(file, compressed);
      } else {
        await this.#writeJson(file, data);
      }
    });
  }

  async userContext(guildId, userId) {
    const data = await this.#readJson(
      this.#userFile(guildId, userId),
      this.#emptyUser(),
    );
    return {
      summary: String(data.summary || '').trim(),
      facts: Array.isArray(data.facts) ? data.facts.slice(0, USER_FACTS_MAX) : [],
      recent: Array.isArray(data.recent) ? data.recent.slice(-USER_RECENT_MAX) : [],
    };
  }

  async generalContext(guildId) {
    const data = await this.#readJson(
      this.#generalFile(guildId),
      this.#emptyGeneral(),
    );
    return {
      summary: String(data.summary || '').trim(),
      recent: Array.isArray(data.recent) ? data.recent : [],
    };
  }

  // Folds the oldest events into the summary (recency-weighted compression).
  // `summarize` is an optional async function ({summary, events}) -> string;
  // when absent or throwing, a deterministic mechanical summary is used.
  async rollGeneral(guildId, { summarize } = {}) {
    return this.#queue(guildId, async () => {
      const file = this.#generalFile(guildId);
      const data = await this.#readJson(file, this.#emptyGeneral());
      await this.#writeJson(file, await this.#compressGeneral(data, summarize));
    });
  }

  async rollUser(guildId, userId, { summarize } = {}) {
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser());
      await this.#writeJson(file, await this.#compressUser(data, summarize));
    });
  }

  async #compressGeneral(data, summarize) {
    const { kept, overflow } = selectRecencyWindow(data.recent, {
      maxItems: GENERAL_RECENT_KEEP,
      maxChars: GENERAL_RECENT_MAX_CHARS,
    });
    let summary = String(data.summary || '').trim();
    if (overflow.length) {
      summary = await summarizeBlock(summary, overflow, summarize);
    }
    return {
      summary: truncateTail(summary, GENERAL_SUMMARY_MAX_CHARS),
      recent: kept,
    };
  }

  async #compressUser(data, summarize) {
    const { kept, overflow } = selectRecencyWindow(data.recent, {
      maxItems: USER_RECENT_MAX,
      maxChars: USER_RECENT_MAX_CHARS,
    });
    let summary = String(data.summary || '').trim();
    if (overflow.length) {
      summary = await summarizeBlock(summary, overflow, summarize);
    }
    return {
      summary: truncateTail(summary, USER_SUMMARY_MAX_CHARS),
      facts: Array.isArray(data.facts) ? data.facts : [],
      recent: kept,
    };
  }

  async setFacts(guildId, userId, facts) {
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser());
      data.facts = (Array.isArray(facts) ? facts : [])
        .map((fact) => truncate(String(fact ?? '').trim(), 500))
        .filter(Boolean)
        .slice(0, USER_FACTS_MAX);
      await this.#writeJson(file, data);
    });
  }

  async clearGuild(guildId) {
    return this.#queue(guildId, async () => {
      const file = this.#generalFile(guildId);
      await this.#writeJson(file, this.#emptyGeneral());
    });
  }

  // Bulk memory (re)build from ingested channel history. Replaces the recent
  // windows (resetting summaries), preserves per-user extracted facts, then
  // rolls the oldest material into summaries (recency-weighted).
  async ingest(guildId, { general = [], users = new Map(), summarize } = {}) {
    validateId(guildId, 'Guild');
    await this.#replaceGeneral(guildId, general);
    for (const [userId, events] of users) {
      await this.#replaceUser(guildId, userId, events);
    }
    await this.rollGeneral(guildId, { summarize });
    for (const userId of users.keys()) {
      await this.rollUser(guildId, userId, { summarize });
    }
  }

  #replaceGeneral(guildId, events) {
    return this.#queue(guildId, async () => {
      const file = this.#generalFile(guildId);
      const data = { summary: '', recent: events.map(normalizeEvent) };
      await this.#writeJson(file, data);
    });
  }

  #replaceUser(guildId, userId, events) {
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const existing = await this.#readJson(file, this.#emptyUser());
      const data = {
        summary: '',
        facts: Array.isArray(existing.facts) ? existing.facts : [],
        recent: events.map(normalizeEvent),
      };
      await this.#writeJson(file, data);
    });
  }
}

async function summarizeBlock(existing, events, summarize) {
  if (typeof summarize === 'function') {
    try {
      const produced = await summarize({
        summary: String(existing || '').trim(),
        events,
      });
      if (typeof produced === 'string' && produced.trim()) {
        return produced.trim();
      }
    } catch {
      // Fall through to the deterministic summary.
    }
  }
  return mechanicalSummary(existing, events);
}

function normalizeEvent(event) {
  const source = event || {};
  return {
    role: source.role === 'assistant' ? 'assistant' : 'user',
    authorId: String(source.authorId ?? source.author ?? '').slice(0, 80),
    author: String(source.author ?? source.authorId ?? 'unknown').slice(0, 80),
    content: String(source.content ?? '').slice(0, 4_000),
    ts: Number.isFinite(source.ts) ? source.ts : Date.now(),
    attachments: Array.isArray(source.attachments)
      ? source.attachments.slice(0, 8).map(normalizeAttachment)
      : [],
  };
}

function normalizeAttachment(attachment) {
  const source = attachment || {};
  const description =
    typeof source.description === 'string'
      ? [...source.description].slice(0, ATTACHMENT_DESCRIPTION_MAX_CHARS).join('').trim()
      : '';
  return {
    name: String(source.name ?? '').slice(0, 255),
    kind: ['image', 'text', 'binary'].includes(source.kind)
      ? source.kind
      : classifyAttachmentType(source),
    size: Number.isFinite(source.size) ? source.size : null,
    contentType: String(source.contentType ?? '').slice(0, 120),
    ...(description ? { description } : {}),
  };
}

function serializeEvents(events) {
  return events.map((event) => eventToText(event)).join('\n');
}
