import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmMemory } from '../src/llm-memory.js';
import { ingestChannelHistory } from '../src/llm-ingest.js';

// M2 regression tests: multimodal image-content ingestion during /llm-ingest.
//   (a) multimodal model -> image description lands in durable memory
//   (b) single-modal model -> metadata-only, pixel read skipped
//   (c) per-run image description cap enforced
//   (d) provider error -> graceful metadata-only fallback

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function streamedFetch(bytes) {
  return async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name) => (name === 'content-length' ? String(bytes.length) : null),
    },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          cancel: async () => {},
          releaseLock: () => {},
        };
      },
    },
  });
}

function imageAttachment({ name = 'pic.png', size = PNG_BYTES.length } = {}) {
  return {
    name,
    contentType: 'image/png',
    size,
    url: 'https://cdn.discordapp.com/pic.png',
  };
}

function makeMessage({ id, authorId = 'u1', content = 'see this', attachments = [] }) {
  return {
    id,
    author: { id: authorId, username: 'Alice', bot: false },
    member: { displayName: 'Alice' },
    content,
    createdTimestamp: Date.now(),
    attachments: { values: () => attachments },
  };
}

function makeChannel(messages) {
  const page = new Map(messages.map((message) => [message.id, message]));
  return {
    guild: { id: 'guild-1' },
    messages: { fetch: async () => page },
  };
}

async function freshMemory() {
  const root = await mkdtemp(join(tmpdir(), 'llm-ingest-img-'));
  const memory = new LlmMemory({ rootDir: root });
  await memory.load();
  return { memory, root };
}

test('M2: multimodal model stores an image description in durable memory', async () => {
  const { memory, root } = await freshMemory();
  try {
    const channel = makeChannel([
      makeMessage({ id: 'm1', attachments: [imageAttachment()] }),
    ]);
    const stats = await ingestChannelHistory(channel, {
      memory,
      fetchImpl: streamedFetch(PNG_BYTES),
      resolveModel: async () => ({ slug: 'mock-multimodal', isMultimodal: true }),
      describeImage: async () => 'a red car on a road',
    });
    assert.equal(stats.imageDescriptions, 1);

    const context = await memory.generalContext('guild-1');
    const attachment = context.recent[0].attachments[0];
    assert.equal(attachment.kind, 'image');
    assert.equal(attachment.description, 'a red car on a road');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2: single-modal model keeps metadata-only and skips the pixel read', async () => {
  let describeCalls = 0;
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('must not fetch pixels for a single-modal model');
  };
  const captured = {};
  const channel = makeChannel([
    makeMessage({ id: 'm1', attachments: [imageAttachment()] }),
  ]);
  const stats = await ingestChannelHistory(channel, {
    memory: { ingest: async (_guild, data) => { captured.general = data.general; } },
    fetchImpl,
    resolveModel: async () => ({ slug: 'text-only', isMultimodal: false }),
    describeImage: async () => {
      describeCalls += 1;
      return 'should not run';
    },
  });
  assert.equal(describeCalls, 0, 'single-modal model must never read pixels');
  assert.equal(fetchCalls, 0, 'single-modal model must never download the image');
  const attachment = captured.general[0].attachments[0];
  assert.equal(attachment.kind, 'image');
  assert.equal(attachment.description, undefined);
  assert.equal(stats.imageDescriptions, 0);
});

test('M2: per-run image description cap is enforced', async () => {
  let describeCalls = 0;
  const captured = {};
  const attachments = [1, 2, 3].map((i) => imageAttachment({ name: `pic${i}.png` }));
  const channel = makeChannel([
    makeMessage({ id: 'm1', attachments }),
  ]);
  const stats = await ingestChannelHistory(channel, {
    memory: { ingest: async (_guild, data) => { captured.general = data.general; } },
    fetchImpl: streamedFetch(PNG_BYTES),
    resolveModel: async () => ({ slug: 'mock-multimodal', isMultimodal: true }),
    describeImage: async () => {
      describeCalls += 1;
      return `image ${describeCalls}`;
    },
    maxImageDescriptions: 1,
  });
  assert.equal(describeCalls, 1, 'only one image may be summarized per run');
  assert.equal(stats.imageDescriptions, 1);
  const [entry] = captured.general;
  assert.equal(entry.attachments.length, 3);
  assert.equal(
    entry.attachments.filter((attachment) => attachment.description).length,
    1,
  );
});

test('M2: provider error on description falls back to metadata-only', async () => {
  const captured = {};
  const channel = makeChannel([
    makeMessage({ id: 'm1', attachments: [imageAttachment()] }),
  ]);
  const stats = await ingestChannelHistory(channel, {
    memory: { ingest: async (_guild, data) => { captured.general = data.general; } },
    fetchImpl: streamedFetch(PNG_BYTES),
    resolveModel: async () => ({ slug: 'mock-multimodal', isMultimodal: true }),
    describeImage: async () => {
      throw new Error('provider down');
    },
  });
  const attachment = captured.general[0].attachments[0];
  assert.equal(attachment.kind, 'image');
  assert.equal(attachment.description, undefined, 'provider error retains metadata');
  assert.equal(stats.imageDescriptions, 1, 'the image was still attempted once');
});
