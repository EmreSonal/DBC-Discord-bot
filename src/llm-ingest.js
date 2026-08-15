import { downloadImageDataUrlWithBytes } from './llm-assistant.js';
import {
  ATTACHMENT_DESCRIPTION_MAX_CHARS,
  classifyAttachmentType,
  relatedUserIdsForText,
} from './llm-memory.js';

export const INGEST_PAGE_SIZE = 100;
export const INGEST_MAX_MESSAGES = 10_000;
export const INGEST_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const INGEST_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const INGEST_TIME_BOUND_MS = 120_000;
export const INGEST_MAX_TEXT_BYTES = 512 * 1024;
// Most-recent cap on images actually sent to the model for a description per
// ingest run (M2). Bounds token/time spent reading pixels.
export const INGEST_MAX_IMAGE_DESCRIPTIONS = 50;

export class IngestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IngestError';
  }
}

// Downloads and classifies one attachment. Text-like files are read (bounded)
// as text; images and other binaries are recorded as metadata only (image
// pixels are attached to live prompts when the active model is multimodal,
// not persisted into durable memory). `bytes` reports the actual byte count
// that should be charged against the aggregate ingest budget (streamed bytes
// for text, declared size for metadata-only entries).
export async function downloadAttachment(
  attachment,
  {
    maxBytes = INGEST_MAX_ATTACHMENT_BYTES,
    textMaxBytes = INGEST_MAX_TEXT_BYTES,
    fetchImpl = globalThis.fetch,
    signal,
  } = {},
) {
  const kind = classifyAttachmentType(attachment);
  const name = String(attachment?.name ?? 'attachment').slice(0, 255);
  const contentType = String(attachment?.contentType ?? '').slice(0, 120);
  const size = Number.isFinite(attachment?.size) ? attachment.size : null;

  const base = { kind, name, contentType, size };

  if (size != null && size > maxBytes) {
    return { ...base, bytes: 0, skipped: 'too-large' };
  }
  if (kind !== 'text') {
    // Images and binaries are metadata-only in durable memory; their declared
    // size still counts toward the aggregate budget.
    return {
      ...base,
      bytes: size ?? 0,
      skipped: kind === 'binary' ? 'binary' : 'image-metadata',
    };
  }

  const url = [attachment?.url, attachment?.proxyURL].find(
    (value) => typeof value === 'string' && value.startsWith('https://'),
  );
  if (!url || typeof fetchImpl !== 'function') {
    return { ...base, bytes: 0, skipped: 'no-url' };
  }
  if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  timer.unref?.();
  const cancel = () => controller.abort();
  signal?.addEventListener?.('abort', cancel, { once: true });

  let text = '';
  let bytes = 0;
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response?.ok) return { ...base, bytes: 0, skipped: 'http' };
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > textMaxBytes) {
      return { ...base, bytes: declared, skipped: 'too-large' };
    }
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > textMaxBytes) {
          await reader.cancel().catch(() => {});
          return { ...base, bytes, skipped: 'too-large' };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await response.text();
      bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > textMaxBytes) {
        return { ...base, bytes, skipped: 'too-large' };
      }
    }
    return { ...base, bytes, text: text.slice(0, 100_000), skipped: null };
  } catch {
    if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');
    return { ...base, bytes, skipped: 'download' };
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

function truncateChars(value, maxChars) {
  return [...String(value ?? '')].slice(0, maxChars).join('');
}

// Downloads and (when a `describeImage` hook is supplied) describes one image
// attachment through the SSRF-guarded, stream-bounded downloader (M2). Returns
// a durable-memory entry that always carries at least the metadata fields, plus
// a short `description` when the model produced one and `bytes` = the ACTUAL
// streamed byte count (never the declared `attachment.size`) so the aggregate
// ingest budget is charged against what was really read. A failed download or
// a provider error silently falls back to metadata-only — it never throws and
// never blocks the ingest.
async function describeImageAttachment(
  attachment,
  { maxBytes, fetchImpl, signal, lookupFn, describeImage, model },
) {
  const entry = {
    name: String(attachment?.name ?? 'attachment').slice(0, 255),
    kind: 'image',
    size: Number.isFinite(attachment?.size) ? attachment.size : null,
    contentType: String(attachment?.contentType ?? '').slice(0, 120),
  };
  if (typeof describeImage !== 'function') return entry;

  const downloaded = await downloadImageDataUrlWithBytes(attachment, {
    maxBytes,
    fetchImpl,
    signal,
    lookupFn,
  });
  if (!downloaded) return entry;

  // Charge the real streamed byte count against the aggregate budget.
  if (Number.isFinite(downloaded.bytes)) entry.bytes = downloaded.bytes;

  try {
    const produced = await describeImage(downloaded.dataUrl, { signal, model });
    if (typeof produced === 'string' && produced.trim()) {
      entry.description = truncateChars(
        produced.trim(),
        ATTACHMENT_DESCRIPTION_MAX_CHARS,
      );
    }
  } catch {
    // Provider error: retain metadata-only.
  }
  return entry;
}

// Combines the caller's cancellation signal with the ingest deadline signal
// into one AbortSignal that aborts when either source fires.
function combineSignals(primary, deadline) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  primary?.addEventListener?.('abort', onAbort, { once: true });
  deadline?.addEventListener?.('abort', onAbort, { once: true });
  if (primary?.aborted || deadline?.aborted) controller.abort();
  return controller.signal;
}

// Paginates channel history (newest -> oldest), classifies attachments, and
// returns per-user + general memory events in one globally chronological
// sequence. Bounded by message count, elapsed time, and total downloaded
// bytes — each enforced as a REAL aggregate limit across pagination, not just
// per page.
export async function ingestChannelHistory(
  channel,
  {
    memory,
    maxMessages = INGEST_MAX_MESSAGES,
    maxTotalBytes = INGEST_MAX_TOTAL_BYTES,
    maxAttachmentBytes = INGEST_MAX_ATTACHMENT_BYTES,
    maxImageDescriptions = INGEST_MAX_IMAGE_DESCRIPTIONS,
    timeBoundMs = INGEST_TIME_BOUND_MS,
    fetchImpl = globalThis.fetch,
    signal,
    summarize,
    onProgress = () => {},
    resolveModel,
    describeImage,
    lookupFn,
  } = {},
) {
  if (typeof channel?.messages?.fetch !== 'function') {
    throw new IngestError('This channel cannot be read for history.');
  }
  const guildId = channel.guild?.id || channel.guildId;
  if (!guildId) throw new IngestError('Could not determine the server for this channel.');

  const started = Date.now();
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), timeBoundMs);
  deadlineTimer.unref?.();
  const downloadSignal = combineSignals(signal, deadline.signal);

  // Image description (M2) is enabled only when the active model is
  // multimodal AND a `describeImage` hook is supplied. The model is resolved
  // lazily on the first image so a text-only or text-file ingest performs no
  // model-registry round-trip.
  let modelResolved = false;
  let supportsImages = false;
  let activeModelSlug;
  let imageDescriptions = 0;
  const canDescribeImages = async () => {
    if (!modelResolved) {
      modelResolved = true;
      if (
        typeof describeImage === 'function' &&
        typeof resolveModel === 'function'
      ) {
        try {
          const resolved = await resolveModel(guildId, downloadSignal);
          supportsImages = Boolean(resolved?.isMultimodal);
          // Forward the ACTIVE model slug so image descriptions use the
          // configured model, not the library default (residual #3).
          activeModelSlug = resolved?.slug;
        } catch {
          supportsImages = false;
        }
      }
    }
    return supportsImages;
  };

  const general = [];
  const users = new Map();
  const identities = new Map();
  const botUserIds = new Set();
  let count = 0;
  let totalBytes = 0;
  let truncated = false;
  let before;

  const timedOut = () => Date.now() - started > timeBoundMs;

  // Races an in-flight async operation (history fetch or memory persistence)
  // against the ingest deadline and the caller's cancellation signal, so a
  // stalled operation cannot outlive `timeBoundMs` (residual #2). Rejects with
  // an IngestError when either source aborts first.
  const raceWithDeadline = (work) => {
    if (deadline.signal.aborted || signal?.aborted) {
      return Promise.reject(new IngestError('History ingestion was cancelled.'));
    }
    const pending = work();
    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        cleanup();
        rejectPromise(new IngestError('History ingestion was cancelled.'));
      };
      const cleanup = () => {
        deadline.signal.removeEventListener('abort', onAbort);
        signal?.removeEventListener?.('abort', onAbort);
      };
      deadline.signal.addEventListener('abort', onAbort, { once: true });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      pending.then(
        (value) => {
          cleanup();
          resolvePromise(value);
        },
        (error) => {
          cleanup();
          rejectPromise(error);
        },
      );
    });
  };

  try {
    while (count < maxMessages) {
      if (signal?.aborted) throw new IngestError('History ingestion was cancelled.');
      if (deadline.signal.aborted || timedOut()) {
        truncated = true;
        break;
      }
      const options = { limit: INGEST_PAGE_SIZE };
      if (before) options.before = before;
      let page;
      try {
        page = await raceWithDeadline(() => channel.messages.fetch(options));
      } catch (error) {
        if (signal?.aborted || deadline.signal.aborted || timedOut()) {
          truncated = true;
          break;
        }
        throw error;
      }
      if (!page?.size) break;
      const messages = [...page.values()].sort(
        (left, right) => left.createdTimestamp - right.createdTimestamp,
      );
      before = messages[0]?.id;

      for (const message of messages) {
        if (count >= maxMessages || timedOut() || deadline.signal.aborted) {
          truncated = true;
          break;
        }
        const attachments = [];
        let textContent = String(message.content ?? '').slice(0, 4_000);
        for (const attachment of message.attachments?.values?.() ?? []) {
          if (deadline.signal.aborted || timedOut()) {
            truncated = true;
            break;
          }
          const kind = classifyAttachmentType(attachment);
          // Historical binary media is retained as metadata. It must not use
          // the content-download budget or prevent older text from ingesting.
          if (kind === 'binary') {
            attachments.push({
              name: String(attachment?.name ?? 'attachment').slice(0, 255),
              kind,
              size: Number.isFinite(attachment?.size) ? attachment.size : null,
              contentType: String(attachment?.contentType ?? '').slice(0, 120),
            });
            continue;
          }
          const remaining = maxTotalBytes - totalBytes;
          const declared = Number.isFinite(attachment?.size)
            ? attachment.size
            : null;
          // Refuse BEFORE fetching when the trusted declared size already
          // exceeds the remaining aggregate budget.
          if (declared != null && declared > remaining) {
            truncated = true;
            attachments.push({
              name: String(attachment?.name ?? 'attachment').slice(0, 255),
              kind,
              size: declared,
              contentType: String(attachment?.contentType ?? '').slice(0, 120),
            });
            continue;
          }

          if (kind === 'image') {
            // Images are recorded as durable metadata. When the active model
            // is multimodal (M2), a bounded subset is downloaded through the
            // guarded path and described into a short memory note; otherwise
            // the pixel read is skipped entirely.
            const enabled =
              imageDescriptions < maxImageDescriptions
                ? await canDescribeImages()
                : false;
            const entry = await describeImageAttachment(attachment, {
              maxBytes: Math.min(maxAttachmentBytes, remaining),
              fetchImpl,
              signal: downloadSignal,
              lookupFn,
              describeImage: enabled ? describeImage : undefined,
              model: activeModelSlug,
            });
            if (enabled) imageDescriptions += 1;
            // Charge ACTUAL streamed bytes (when downloaded) rather than the
            // declared `attachment.size`, which can under-declare (residual #4).
            totalBytes += entry.bytes ?? entry.size ?? 0;
            attachments.push(entry);
            continue;
          }

          const result = await downloadAttachment(attachment, {
            maxBytes: Math.min(maxAttachmentBytes, remaining),
            textMaxBytes: Math.min(INGEST_MAX_TEXT_BYTES, remaining),
            fetchImpl,
            signal: downloadSignal,
          });
          if (result?.skipped) {
            // A download was attempted and exceeded a bound — stop the whole
            // ingest rather than silently continuing to later attachments.
            if (result.skipped === 'too-large' || result.skipped === 'download') {
              truncated = true;
            }
            attachments.push({
              name: result.name,
              kind: result.kind,
              size: result.size,
              contentType: result.contentType,
            });
            continue;
          }
          const bytes = Number.isFinite(result?.bytes)
            ? result.bytes
            : result?.size ?? 0;
          if (totalBytes + bytes > maxTotalBytes) {
            truncated = true;
            attachments.push({
              name: result.name,
              kind: result.kind,
              size: result.size,
              contentType: result.contentType,
            });
            continue;
          }
          totalBytes += bytes;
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
          messageId: message.id || '',
          role: message.author?.bot ? 'assistant' : 'user',
          authorId: message.author?.id || '',
          author: cleanName(
            message.member?.displayName ||
              message.author?.globalName ||
              message.author?.username ||
              message.author?.id,
          ),
          aliases: [...new Set([
            message.member?.displayName,
            message.author?.globalName,
            message.author?.username,
          ].map((value) => String(value || '').trim()).filter(Boolean))]
            .map(cleanName),
          content: textContent.slice(0, 4_000),
          ts: message.createdTimestamp,
          attachments,
        };
        if (event.authorId) {
          const existing = identities.get(event.authorId) || {
            aliases: [],
            lastSeenAt: 0,
          };
          existing.aliases = [...new Set([...existing.aliases, ...event.aliases])];
          existing.lastSeenAt = Math.max(existing.lastSeenAt, event.ts || 0);
          identities.set(event.authorId, existing);
          if (message.author?.bot) botUserIds.add(event.authorId);
        }
        general.push(event);
        count += 1;
        onProgress(count);

      }

      if (messages.length < INGEST_PAGE_SIZE) break;
    }

    // Discord paginates newest-first, so the pages above were appended
    // newest-first. Sort into one globally chronological sequence so the newest
    // message ends up at the tail (recency-weighted memory keeps the tail).
    general.sort((left, right) => left.ts - right.ts);

    for (const event of general) {
      const mentionedIds = [...String(event.content || '').matchAll(/<@!?(\d+)>/gu)]
        .map((match) => match[1]);
      event.relatedUserIds = relatedUserIdsForText(identities, event.content, {
        mentionedIds,
        excludeIds: [event.authorId, ...botUserIds].filter(Boolean),
      });
      const involved = new Set([
        ...(event.role === 'user' && event.authorId ? [event.authorId] : []),
        ...event.relatedUserIds,
      ]);
      for (const userId of involved) {
        if (!users.has(userId)) users.set(userId, []);
        users.get(userId).push(event);
      }
    }

    if (memory && typeof memory.ingest === 'function') {
      // Persistence is bounded by the same deadline, so a stalled write cannot
      // exceed `timeBoundMs` either (residual #2).
      try {
        await raceWithDeadline(() =>
          memory.ingest(guildId, { general, users, identities, summarize }),
        );
      } catch (error) {
        if (signal?.aborted || deadline.signal.aborted || timedOut()) {
          truncated = true;
        } else {
          throw error;
        }
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
  }

  return {
    messages: count,
    bytes: totalBytes,
    users: users.size,
    general: general.length,
    truncated,
    imageDescriptions,
    durationMs: Date.now() - started,
  };
}
