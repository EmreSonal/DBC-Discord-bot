import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MEMORY_ROOT =
  process.env.LLM_MEMORY_ROOT ||
  fileURLToPath(new URL('../.data/llm', import.meta.url));

// Budgets for the hot prompt-ready working set. The append-only NDJSON archive
// below is not truncated when these rolling windows are summarized.
export const GENERAL_MEMORY_MAX_TOKENS = 16_000;
export const GENERAL_MEMORY_MAX_CHARS = 64_000;
export const GENERAL_RECENT_MAX_CHARS = 32_000;
export const GENERAL_RECENT_KEEP = 100;
export const GENERAL_SUMMARY_MAX_CHARS = 32_000;

export const USER_RECENT_MAX = 100;
export const USER_RECENT_MAX_CHARS = 32_000;
export const USER_SUMMARY_MAX_CHARS = 16_000;
export const USER_FACTS_MAX = 64;
export const USER_ALIAS_MAX = 32;
export const RELATED_USER_MAX = 6;

// Raw multimodal attachments are kept only in a bounded, local pending batch.
// Once the batch reaches roughly two MiB (or ages out), one multimodal request
// describes the batch and the base64 payload is wiped from disk.
export const ATTACHMENT_BATCH_THRESHOLD_BYTES = 2 * 1024 * 1024;
export const ATTACHMENT_BATCH_MAX_BYTES = 16 * 1024 * 1024;
export const ATTACHMENT_BATCH_MAX_ITEMS = 16;
export const ATTACHMENT_BATCH_MAX_AGE_MS = 15 * 60_000;
export const ATTACHMENT_BATCH_RETRY_MS = 5 * 60_000;

// Hard cap for a multimodal image description persisted as an attachment note
// (M2). Kept short so image notes never inflate memory/summary budgets.
export const ATTACHMENT_DESCRIPTION_MAX_CHARS = 200;

export const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
export const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v']);
export const AUDIO_EXTENSIONS = new Set([
  'mp3', 'wav', 'wave', 'flac', 'ogg', 'oga', 'opus', 'aac', 'm4a', 'aiff', 'aif',
]);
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

// OpenRouter's content-part modality for an attachment. Durable memory keeps
// the older image/text/binary classification for compatibility, while this
// finer classification drives direct and batched multimodal prompts.
export function attachmentModality(attachment = {}) {
  const contentType = String(attachment?.contentType || '').toLowerCase();
  const ext = fileExtension(attachment?.name);
  if (contentType.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (contentType.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (contentType.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (contentType === 'application/pdf' || ext === 'pdf') return 'file';
  if (classifyAttachmentType(attachment) === 'text') return 'text';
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

function normalizedAlias(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('en-US');
}

function aliasInText(text, alias) {
  const source = normalizedAlias(text);
  const target = normalizedAlias(alias);
  if (target.length < 2) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`,
    'iu',
  ).test(source);
}

function normalizeAliasEntries(aliases, ts = Date.now()) {
  const merged = new Map();
  for (const item of Array.isArray(aliases) ? aliases : []) {
    const name = truncate(typeof item === 'string' ? item : item?.name, 80);
    const key = normalizedAlias(name);
    if (!key || key.length < 2) continue;
    const existing = merged.get(key);
    merged.set(key, {
      name,
      firstSeenAt: Number.isFinite(item?.firstSeenAt)
        ? item.firstSeenAt
        : existing?.firstSeenAt ?? ts,
      lastSeenAt: Number.isFinite(item?.lastSeenAt)
        ? item.lastSeenAt
        : ts,
      count: Number.isFinite(item?.count) ? item.count : existing?.count ?? 1,
    });
  }
  return [...merged.values()]
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
    .slice(0, USER_ALIAS_MAX);
}

function mergeIdentity(profile, userId, names, ts = Date.now()) {
  const existing = profile && typeof profile === 'object' ? profile : {};
  const byKey = new Map(
    normalizeAliasEntries(existing.aliases, ts).map((entry) => [
      normalizedAlias(entry.name),
      entry,
    ]),
  );
  for (const raw of Array.isArray(names) ? names : []) {
    const name = truncate(raw, 80);
    const key = normalizedAlias(name);
    if (!key || key.length < 2) continue;
    const prior = byKey.get(key);
    byKey.set(key, {
      name,
      firstSeenAt: prior?.firstSeenAt ?? ts,
      lastSeenAt: ts,
      count: (prior?.count ?? 0) + 1,
    });
  }
  return {
    userId: String(userId),
    aliases: [...byKey.values()]
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
      .slice(0, USER_ALIAS_MAX),
    lastSeenAt: Math.max(Number(existing.lastSeenAt) || 0, ts),
  };
}

export function relatedUserIdsForText(
  identities,
  text,
  { mentionedIds = [], excludeIds = [], maxUsers = RELATED_USER_MAX } = {},
) {
  const excluded = new Set(excludeIds.map(String));
  const scores = new Map();
  for (const id of mentionedIds.map(String)) {
    if (!excluded.has(id)) scores.set(id, Number.MAX_SAFE_INTEGER);
  }
  const entries = identities instanceof Map
    ? identities.entries()
    : Object.entries(identities?.users || identities || {});
  for (const [rawId, profile] of entries) {
    const userId = String(rawId);
    if (excluded.has(userId)) continue;
    let score = 0;
    for (const alias of profile?.aliases || []) {
      const name = typeof alias === 'string' ? alias : alias?.name;
      if (aliasInText(text, name)) score = Math.max(score, [...String(name)].length);
    }
    if (score) scores.set(userId, Math.max(scores.get(userId) || 0, score));
  }
  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, maxUsers)
    .map(([userId]) => userId);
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
const FACT_NO_LONGER =
  /^\s*i\s+(?:do not|don(?:'|\u2019)?t|no\s+longer)\s+(?:really\s+)?(?:prefer|like|love|enjoy)\s+(.+?)(?:\s+anymore)?\s*$/iu;

function cleanFactSubject(value) {
  return String(value ?? '').trim().replace(/[.!?\s]+$/gu, '');
}

// Deterministic, minimal fact extraction for the live per-user memory path
// (no LLM round-trip). Scans recent user messages for simple preference
// statements and returns normalized, deduplicated facts, so the "Known
// preferences" block is populated even without a summarizer.
export function mechanicalFacts(events) {
  return mechanicalFactChanges(events)
    .map((change) => change.fact)
    .filter(Boolean)
    .slice(0, USER_FACTS_MAX);
}

function factKey(fact) {
  const text = String(fact ?? '').trim();
  const favorite = /\s+\(favorite\s+(.+?)\)$/iu.exec(text);
  if (favorite) return `favorite:${favorite[1].toLowerCase()}`;
  const subject = /^(?:prefers|dislikes)\s+(.+)$/iu.exec(text)?.[1] || text;
  return `subject:${subject.toLowerCase()}`;
}

function mechanicalFactChanges(events) {
  const changes = new Map();
  const facts = [];
  for (const event of events) {
    const text = String(event?.content ?? '').trim();
    if (!text) continue;
    const preference = FACT_PREFERENCE.exec(text);
    const aversion = FACT_AVERSION.exec(text);
    const favorite = FACT_FAVORITE.exec(text);
    const noLonger = FACT_NO_LONGER.exec(text);
    let fact = null;
    let key = '';
    if (noLonger) {
      key = `subject:${cleanFactSubject(noLonger[1]).toLowerCase()}`;
    } else if (preference) {
      fact = `prefers ${cleanFactSubject(preference[2])}`;
    } else if (aversion) {
      fact = `dislikes ${cleanFactSubject(aversion[2])}`;
    } else if (favorite) {
      fact = `prefers ${cleanFactSubject(favorite[2])} (favorite ${cleanFactSubject(favorite[1])})`;
    }
    if (!key && fact) key = factKey(fact);
    if (!key) continue;
    changes.delete(key);
    changes.set(key, { key, fact });
  }
  facts.push(...changes.values());
  return facts.slice(-USER_FACTS_MAX);
}

// Applies freshly extracted fact changes to the durable list. A shared key
// replaces stale favorites/opinions, and a null fact retracts the old value.
function mergeFactChanges(existing, changes) {
  const merged = new Map();
  for (const fact of Array.isArray(existing) ? existing : []) {
    const text = truncate(String(fact ?? '').trim(), 500);
    if (text) merged.set(factKey(text), text);
  }
  for (const change of changes) {
    merged.delete(change.key);
    if (change.fact) merged.set(change.key, truncate(change.fact, 500));
  }
  return [...merged.values()].slice(-USER_FACTS_MAX);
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
  #archiveSeen = new Map();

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

  #attachmentFile(guildId) {
    return join(this.#guildDir(guildId), 'pending-attachments.json');
  }

  #identityFile(guildId) {
    return join(this.#guildDir(guildId), 'identities.json');
  }

  #channelArchiveFile(guildId) {
    return join(this.#guildDir(guildId), 'archive', 'channel.ndjson');
  }

  #userArchiveFile(guildId, userId) {
    return join(
      this.#guildDir(guildId),
      'archive',
      'users',
      `${validateId(userId, 'User')}.ndjson`,
    );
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

  #emptyUser(userId = '') {
    return {
      identity: { userId: String(userId), aliases: [], lastSeenAt: 0 },
      summary: '',
      facts: [],
      recent: [],
    };
  }

  #emptyGeneral() {
    return { summary: '', recent: [] };
  }

  #emptyAttachments() {
    return { bytes: 0, oldestTs: null, nextAttemptAt: 0, items: [] };
  }

  #emptyIdentities() {
    return { users: {} };
  }

  async #archiveIds(file) {
    if (this.#archiveSeen.has(file)) return this.#archiveSeen.get(file);
    const ids = new Set();
    try {
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/gu);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const id = JSON.parse(line)?.messageId;
          if (id) ids.add(String(id));
        } catch {
          // Preserve valid surrounding lines in an append-only archive.
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    this.#archiveSeen.set(file, ids);
    return ids;
  }

  async #appendArchive(file, event) {
    const messageId = String(event?.messageId || '');
    const ids = await this.#archiveIds(file);
    if (messageId && ids.has(messageId)) return false;
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(normalizeEvent(event))}\n`, 'utf8');
    if (messageId) ids.add(messageId);
    return true;
  }

  async archiveEvent(guildId, event) {
    const normalized = normalizeEvent(event);
    return this.#queue(guildId, async () => {
      await this.#appendArchive(this.#channelArchiveFile(guildId), normalized);
      const userIds = new Set([
        normalized.authorId,
        ...(normalized.relatedUserIds || []),
      ]);
      userIds.delete('');
      for (const userId of userIds) {
        await this.#appendArchive(
          this.#userArchiveFile(guildId, userId),
          normalized,
        );
      }
    });
  }

  async rememberIdentity(guildId, userId, names, ts = Date.now()) {
    validateId(userId, 'User');
    return this.#queue(guildId, async () => {
      const indexFile = this.#identityFile(guildId);
      const index = await this.#readJson(indexFile, this.#emptyIdentities());
      index.users ||= {};
      const profile = mergeIdentity(index.users[userId], userId, names, ts);
      index.users[userId] = profile;
      await this.#writeJson(indexFile, index);

      const userFile = this.#userFile(guildId, userId);
      const user = await this.#readJson(userFile, this.#emptyUser(userId));
      user.identity = profile;
      await this.#writeJson(userFile, user);
      return profile;
    });
  }

  async resolveRelatedUsers(guildId, text, options = {}) {
    const index = await this.#readJson(
      this.#identityFile(guildId),
      this.#emptyIdentities(),
    );
    const ids = relatedUserIdsForText(index, text, options);
    return ids.map((userId) => ({
      userId,
      ...(index.users?.[userId] || { aliases: [] }),
    }));
  }

  async rememberUser(guildId, userId, event, { summarize } = {}) {
    const normalized = normalizeEvent(event);
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser(userId));
      data.recent.push(normalized);
      // Minimal live fact extraction: preference statements in the recent
      // window become durable facts so the "Known preferences" block is
      // populated without an LLM round-trip (residual #1).
      data.facts = mergeFactChanges(
        Array.isArray(data.facts) ? data.facts : [],
        mechanicalFactChanges([normalized]),
      );
      // Enforce BOTH the count and the character budget on the hot path.
      // Overflow is folded into the summary (recency-weighted), so a user's
      // recent window can never grow past its configured working-set budget.
      if (
        data.recent.length > USER_RECENT_MAX ||
        totalEventChars(data.recent) > USER_RECENT_MAX_CHARS
      ) {
        const compressed = await this.#compressUser(data, summarize, {
          guildId,
          userId,
          scope: 'user',
        });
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
        const compressed = await this.#compressGeneral(data, summarize, {
          guildId,
          scope: 'general',
        });
        await this.#writeJson(file, compressed);
      } else {
        await this.#writeJson(file, data);
      }
    });
  }

  // Adds already-bounded attachment bytes to the local pending batch. The
  // callback sees one multimodal batch only after the byte/item/age threshold;
  // on success descriptions are merged into the original durable events and
  // the raw base64 payload is wiped. Provider failures retain the bounded batch
  // and use a cooldown so a busy channel cannot repeatedly spend credits.
  async rememberAttachmentContents(guildId, items, { describe } = {}) {
    return this.#queue(guildId, async () => {
      const file = this.#attachmentFile(guildId);
      const data = await this.#readJson(file, this.#emptyAttachments());
      normalizePendingState(data);

      let accepted = 0;
      for (const item of Array.isArray(items) ? items : []) {
        const normalized = normalizePendingAttachment(item);
        if (!normalized) continue;
        if (
          data.items.length >= ATTACHMENT_BATCH_MAX_ITEMS ||
          data.bytes + normalized.bytes > ATTACHMENT_BATCH_MAX_BYTES
        ) {
          continue;
        }
        data.items.push(normalized);
        data.bytes += normalized.bytes;
        data.oldestTs = Math.min(data.oldestTs ?? normalized.ts, normalized.ts);
        accepted += 1;
      }

      const result = await this.#flushAttachmentsInline(guildId, data, describe);
      await this.#writeJson(file, result.data);
      return {
        accepted,
        pending: result.data.items.length,
        bytes: result.data.bytes,
        flushed: result.flushed,
      };
    });
  }

  async flushAttachmentContents(guildId, { describe, force = false } = {}) {
    return this.#queue(guildId, async () => {
      const file = this.#attachmentFile(guildId);
      const data = await this.#readJson(file, this.#emptyAttachments());
      normalizePendingState(data);
      const result = await this.#flushAttachmentsInline(
        guildId,
        data,
        describe,
        force,
      );
      await this.#writeJson(file, result.data);
      return {
        pending: result.data.items.length,
        bytes: result.data.bytes,
        flushed: result.flushed,
      };
    });
  }

  async #flushAttachmentsInline(guildId, data, describe, force = false) {
    if (!data.items.length || typeof describe !== 'function') {
      return { data, flushed: false };
    }
    const now = Date.now();
    const aged = Number.isFinite(data.oldestTs) &&
      now - data.oldestTs >= ATTACHMENT_BATCH_MAX_AGE_MS;
    const ready =
      force ||
      data.bytes >= ATTACHMENT_BATCH_THRESHOLD_BYTES ||
      data.items.length >= ATTACHMENT_BATCH_MAX_ITEMS ||
      aged;
    if (!ready || (!force && data.nextAttemptAt > now)) {
      return { data, flushed: false };
    }

    let descriptions;
    try {
      descriptions = await describe({
        guildId,
        items: data.items.map((item) => ({ ...item })),
      });
    } catch {
      data.nextAttemptAt = now + ATTACHMENT_BATCH_RETRY_MS;
      return { data, flushed: false };
    }

    await this.#applyAttachmentDescriptions(guildId, data.items, descriptions);
    return { data: this.#emptyAttachments(), flushed: true };
  }

  async #applyAttachmentDescriptions(guildId, items, descriptions) {
    const normalized = normalizeDescriptions(items, descriptions);
    if (!normalized.length) return;

    const generalFile = this.#generalFile(guildId);
    const general = await this.#readJson(generalFile, this.#emptyGeneral());
    for (const entry of normalized) mergeDescriptionIntoMemory(general, entry);
    const compressedGeneral =
      estimateTokens(serializeEvents(general.recent)) > GENERAL_MEMORY_MAX_TOKENS
        ? await this.#compressGeneral(general)
        : general;
    await this.#writeJson(generalFile, compressedGeneral);

    const byUser = new Map();
    for (const entry of normalized) {
      if (!entry.authorId) continue;
      if (!byUser.has(entry.authorId)) byUser.set(entry.authorId, []);
      byUser.get(entry.authorId).push(entry);
    }
    for (const [userId, entries] of byUser) {
      const userFile = this.#userFile(guildId, userId);
      const user = await this.#readJson(userFile, this.#emptyUser(userId));
      for (const entry of entries) mergeDescriptionIntoMemory(user, entry);
      const compressedUser =
        user.recent.length > USER_RECENT_MAX ||
        totalEventChars(user.recent) > USER_RECENT_MAX_CHARS
          ? await this.#compressUser(user)
          : user;
      await this.#writeJson(userFile, compressedUser);
    }
  }

  async userContext(guildId, userId) {
    const data = await this.#readJson(
      this.#userFile(guildId, userId),
      this.#emptyUser(userId),
    );
    return {
      summary: String(data.summary || '').trim(),
      identity: data.identity || this.#emptyUser(userId).identity,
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
      await this.#writeJson(
        file,
        await this.#compressGeneral(data, summarize, {
          guildId,
          scope: 'general',
        }),
      );
    });
  }

  async rollUser(guildId, userId, { summarize } = {}) {
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser(userId));
      await this.#writeJson(
        file,
        await this.#compressUser(data, summarize, {
          guildId,
          userId,
          scope: 'user',
        }),
      );
    });
  }

  async #compressGeneral(data, summarize, context = {}) {
    const { kept, overflow } = selectRecencyWindow(data.recent, {
      maxItems: GENERAL_RECENT_KEEP,
      maxChars: GENERAL_RECENT_MAX_CHARS,
    });
    let summary = String(data.summary || '').trim();
    if (overflow.length) {
      summary = await summarizeBlock(summary, overflow, summarize, context);
    }
    return {
      summary: truncateTail(summary, GENERAL_SUMMARY_MAX_CHARS),
      recent: kept,
    };
  }

  async #compressUser(data, summarize, context = {}) {
    const { kept, overflow } = selectRecencyWindow(data.recent, {
      maxItems: USER_RECENT_MAX,
      maxChars: USER_RECENT_MAX_CHARS,
    });
    let summary = String(data.summary || '').trim();
    if (overflow.length) {
      summary = await summarizeBlock(summary, overflow, summarize, context);
    }
    return {
      identity: data.identity,
      summary: truncateTail(summary, USER_SUMMARY_MAX_CHARS),
      facts: Array.isArray(data.facts) ? data.facts : [],
      recent: kept,
    };
  }

  async setFacts(guildId, userId, facts) {
    return this.#queue(guildId, async () => {
      const file = this.#userFile(guildId, userId);
      const data = await this.#readJson(file, this.#emptyUser(userId));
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
  async ingest(
    guildId,
    { general = [], users = new Map(), identities = new Map(), summarize } = {},
  ) {
    validateId(guildId, 'Guild');
    for (const event of general) await this.archiveEvent(guildId, event);
    await this.#mergeIdentities(guildId, identities);
    await this.#replaceGeneral(guildId, general);
    for (const [userId, events] of users) {
      await this.#replaceUser(guildId, userId, events);
    }
    await this.rollGeneral(guildId, { summarize });
    for (const userId of users.keys()) {
      await this.rollUser(guildId, userId, { summarize });
    }
  }

  #mergeIdentities(guildId, identities) {
    return this.#queue(guildId, async () => {
      const file = this.#identityFile(guildId);
      const index = await this.#readJson(file, this.#emptyIdentities());
      index.users ||= {};
      const entries = identities instanceof Map
        ? identities.entries()
        : Object.entries(identities || {});
      for (const [userId, source] of entries) {
        const names = Array.isArray(source)
          ? source
          : (source?.aliases || []).map((alias) => alias?.name || alias);
        const ts = Number(source?.lastSeenAt) || Date.now();
        index.users[userId] = mergeIdentity(index.users[userId], userId, names, ts);
      }
      await this.#writeJson(file, index);
      for (const [userId, profile] of Object.entries(index.users)) {
        const userFile = this.#userFile(guildId, userId);
        const user = await this.#readJson(userFile, this.#emptyUser(userId));
        user.identity = profile;
        await this.#writeJson(userFile, user);
      }
    });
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
      const existing = await this.#readJson(file, this.#emptyUser(userId));
      const data = {
        identity: existing.identity,
        summary: '',
        facts: Array.isArray(existing.facts) ? existing.facts : [],
        recent: events.map(normalizeEvent),
      };
      await this.#writeJson(file, data);
    });
  }
}

async function summarizeBlock(existing, events, summarize, context = {}) {
  if (typeof summarize === 'function') {
    try {
      const produced = await summarize({
        summary: String(existing || '').trim(),
        events,
        ...context,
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
    messageId: String(source.messageId ?? source.id ?? '').slice(0, 80),
    role: source.role === 'assistant' ? 'assistant' : 'user',
    authorId: String(source.authorId ?? source.author ?? '').slice(0, 80),
    author: String(source.author ?? source.authorId ?? 'unknown').slice(0, 80),
    content: String(source.content ?? '').slice(0, 4_000),
    ts: Number.isFinite(source.ts) ? source.ts : Date.now(),
    attachments: Array.isArray(source.attachments)
      ? source.attachments.slice(0, 8).map(normalizeAttachment)
      : [],
    aliases: [...new Set((Array.isArray(source.aliases) ? source.aliases : [])
      .map((alias) => truncate(alias, 80))
      .filter(Boolean))].slice(0, USER_ALIAS_MAX),
    relatedUserIds: [...new Set(
      (Array.isArray(source.relatedUserIds) ? source.relatedUserIds : [])
        .map(String)
        .filter(Boolean),
    )].slice(0, RELATED_USER_MAX + 1),
  };
}

function normalizeAttachment(attachment) {
  const source = attachment || {};
  const description =
    typeof source.description === 'string'
      ? [...source.description].slice(0, ATTACHMENT_DESCRIPTION_MAX_CHARS).join('').trim()
      : '';
  return {
    index: Number.isInteger(source.index) ? source.index : null,
    name: String(source.name ?? '').slice(0, 255),
    kind: ['image', 'text', 'binary'].includes(source.kind)
      ? source.kind
      : classifyAttachmentType(source),
    size: Number.isFinite(source.size) ? source.size : null,
    contentType: String(source.contentType ?? '').slice(0, 120),
    ...(description ? { description } : {}),
  };
}

function normalizePendingState(data) {
  data.items = Array.isArray(data.items)
    ? data.items.map(normalizePendingAttachment).filter(Boolean)
    : [];
  data.bytes = data.items.reduce((sum, item) => sum + item.bytes, 0);
  data.oldestTs = data.items.length
    ? Math.min(...data.items.map((item) => item.ts))
    : null;
  data.nextAttemptAt = Number.isFinite(data.nextAttemptAt)
    ? data.nextAttemptAt
    : 0;
}

function normalizePendingAttachment(item) {
  const source = item || {};
  const base64 = typeof source.base64 === 'string' ? source.base64 : '';
  if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) return null;
  const bytes = Buffer.byteLength(base64, 'base64');
  if (!bytes || bytes > ATTACHMENT_BATCH_MAX_BYTES) return null;
  return {
    messageId: String(source.messageId ?? '').slice(0, 80),
    attachmentIndex: Number.isInteger(source.attachmentIndex)
      ? source.attachmentIndex
      : 0,
    authorId: String(source.authorId ?? '').slice(0, 80),
    author: String(source.author ?? source.authorId ?? 'unknown').slice(0, 80),
    ts: Number.isFinite(source.ts) ? source.ts : Date.now(),
    name: String(source.name ?? 'attachment').slice(0, 255),
    modality: ['image', 'video', 'audio', 'file', 'text', 'binary'].includes(
      source.modality,
    )
      ? source.modality
      : 'binary',
    contentType: String(source.contentType ?? '').slice(0, 120),
    bytes,
    base64,
  };
}

function normalizeDescriptions(items, descriptions) {
  const byKey = new Map();
  const source = Array.isArray(descriptions) ? descriptions : [];
  for (let index = 0; index < source.length; index += 1) {
    const value = source[index];
    const item = items[index];
    const description = typeof value === 'string'
      ? value
      : value?.description;
    if (!item || typeof description !== 'string' || !description.trim()) continue;
    const messageId = String(value?.messageId ?? item.messageId);
    const attachmentIndex = Number.isInteger(value?.attachmentIndex)
      ? value.attachmentIndex
      : item.attachmentIndex;
    byKey.set(`${messageId}:${attachmentIndex}`, {
      ...item,
      messageId,
      attachmentIndex,
      description: truncate(description, ATTACHMENT_DESCRIPTION_MAX_CHARS),
    });
  }
  return [...byKey.values()];
}

function mergeDescriptionIntoMemory(data, entry) {
  const event = (Array.isArray(data.recent) ? data.recent : []).find(
    (candidate) => candidate?.messageId && candidate.messageId === entry.messageId,
  );
  const attachment = event?.attachments?.find(
    (candidate) =>
      candidate?.index === entry.attachmentIndex ||
      (candidate?.index == null && candidate?.name === entry.name),
  );
  if (attachment) {
    attachment.description = entry.description;
    return;
  }

  data.recent ||= [];
  data.recent.push(normalizeEvent({
    messageId: `${entry.messageId}:attachment:${entry.attachmentIndex}`,
    role: 'user',
    authorId: entry.authorId,
    author: entry.author,
    content: `Attachment memory: ${entry.name} — ${entry.description}`,
    ts: entry.ts,
    attachments: [{
      index: entry.attachmentIndex,
      name: entry.name,
      kind: entry.modality === 'image' ? 'image' : 'binary',
      size: entry.bytes,
      contentType: entry.contentType,
      description: entry.description,
    }],
  }));
}

function serializeEvents(events) {
  return events.map((event) => eventToText(event)).join('\n');
}
