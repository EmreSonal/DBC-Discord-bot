import { classifyAttachmentType } from './llm-memory.js';

export const INGEST_PAGE_SIZE = 100;
export const INGEST_MAX_MESSAGES = 1_000;
export const INGEST_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const INGEST_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const INGEST_TIME_BOUND_MS = 120_000;
export const INGEST_MAX_TEXT_BYTES = 512 * 1024;

export class IngestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IngestError';
  }
}

// Downloads and classifies one attachment. Text-like files are read (bounded)
// as text; images and other binaries are recorded as metadata only (image
// pixels are attached to live prompts when the active model is multimodal,
// not persisted into durable memory).
export async function downloadAttachment(
  attachment,
  { maxBytes = INGEST_MAX_ATTACHMENT_BYTES, fetchImpl = globalThis.fetch, signal } = {},
) {
  const kind = classifyAttachmentType(attachment);
  const name = String(attachment?.name ?? 'attachment').slice(0, 255);
  const contentType = String(attachment?.contentType ?? '').slice(0, 120);
  const size = Number.isFinite(attachment?.size) ? attachment.size : null;

  const base = { kind, name, contentType, size };

  if (size != null && size > maxBytes) {
    return { ...base, skipped: 'too-large' };
  }
  if (kind !== 'text') {
    // Images and binaries are metadata-only in durable memory.
    return { ...base, skipped: kind === 'binary' ? 'binary' : 'image-metadata' };
  }

  const url = [attachment?.url, attachment?.proxyURL].find(
    (value) => typeof value === 'string' && value.startsWith('https://'),
  );
  if (!url || typeof fetchImpl !== 'function') {
    return { ...base, skipped: 'no-url' };
  }
  if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  timer.unref?.();
  const cancel = () => controller.abort();
  signal?.addEventListener?.('abort', cancel, { once: true });

  let text = '';
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response?.ok) return { ...base, skipped: 'http' };
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > INGEST_MAX_TEXT_BYTES) {
      return { ...base, skipped: 'too-large' };
    }
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > INGEST_MAX_TEXT_BYTES) {
          await reader.cancel().catch(() => {});
          return { ...base, skipped: 'too-large' };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await response.text();
    }
    return { ...base, text: text.slice(0, 100_000), skipped: null };
  } catch {
    if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');
    return { ...base, skipped: 'download' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', cancel);
  }
}

function cleanName(value) {
  return String(value || 'unknown user')
    .replace(/[\r\n]+/gu, ' ')
    .slice(0, 80);
}

// Paginates channel history (newest -> oldest), classifies attachments, and
// returns per-user + general memory events. Bounded by message count, elapsed
// time, and total downloaded bytes.
export async function ingestChannelHistory(
  channel,
  {
    memory,
    maxMessages = INGEST_MAX_MESSAGES,
    maxTotalBytes = INGEST_MAX_TOTAL_BYTES,
    maxAttachmentBytes = INGEST_MAX_ATTACHMENT_BYTES,
    timeBoundMs = INGEST_TIME_BOUND_MS,
    fetchImpl = globalThis.fetch,
    signal,
    summarize,
    onProgress = () => {},
  } = {},
) {
  if (typeof channel?.messages?.fetch !== 'function') {
    throw new IngestError('This channel cannot be read for history.');
  }
  const guildId = channel.guild?.id || channel.guildId;
  if (!guildId) throw new IngestError('Could not determine the server for this channel.');

  const started = Date.now();
  const users = new Map();
  const general = [];
  let count = 0;
  let totalBytes = 0;
  let truncated = false;
  let before;

  while (count < maxMessages) {
    if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');
    if (Date.now() - started > timeBoundMs) {
      truncated = true;
      break;
    }
    const options = { limit: INGEST_PAGE_SIZE };
    if (before) options.before = before;
    const page = await channel.messages.fetch(options);
    if (!page?.size) break;
    const messages = [...page.values()].sort(
      (left, right) => left.createdTimestamp - right.createdTimestamp,
    );
    before = messages[0]?.id;

    for (const message of messages) {
      if (count >= maxMessages || Date.now() - started > timeBoundMs) {
        truncated = true;
        break;
      }
      const attachments = [];
      let textContent = String(message.content ?? '').slice(0, 4_000);
      for (const attachment of message.attachments?.values?.() ?? []) {
        const result = await downloadAttachment(attachment, {
          maxBytes: maxAttachmentBytes,
          fetchImpl,
          signal,
        });
        const size = result.size ?? 0;
        if (totalBytes + size > maxTotalBytes) {
          truncated = true;
          continue;
        }
        totalBytes += size;
        attachments.push({
          name: result.name,
          kind: result.kind,
          size: result.size,
          contentType: result.contentType,
        });
        if (result.text) {
          textContent += `\n\n[File: ${result.name}]\n${result.text}`;
        }
      }

      const event = {
        role: message.author?.bot ? 'assistant' : 'user',
        authorId: message.author?.id || '',
        author: cleanName(
          message.member?.displayName ||
            message.author?.globalName ||
            message.author?.username ||
            message.author?.id,
        ),
        content: textContent.slice(0, 4_000),
        ts: message.createdTimestamp,
        attachments,
      };
      general.push(event);
      if (!message.author?.bot && message.author?.id) {
        if (!users.has(message.author.id)) users.set(message.author.id, []);
        users.get(message.author.id).push(event);
      }
      count += 1;
      onProgress(count);
    }

    if (messages.length < INGEST_PAGE_SIZE) break;
  }

  if (memory && typeof memory.ingest === 'function') {
    await memory.ingest(guildId, { general, users, summarize });
  }

  return {
    messages: count,
    bytes: totalBytes,
    users: users.size,
    general: general.length,
    truncated,
    durationMs: Date.now() - started,
  };
}
