import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INGEST_MAX_ATTACHMENT_BYTES,
  INGEST_MAX_MESSAGES,
  downloadAttachment,
  ingestChannelHistory,
} from '../src/llm-ingest.js';

test('downloadAttachment reads text files and skips images/binaries', async () => {
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => '11' },
    text: async () => 'hello world',
  });

  const text = await downloadAttachment(
    { name: 'notes.txt', contentType: 'text/plain', size: 11, url: 'https://cdn.discordapp.com/x.txt' },
    { fetchImpl },
  );
  assert.equal(text.kind, 'text');
  assert.equal(text.skipped, null);
  assert.equal(text.text, 'hello world');

  const image = await downloadAttachment(
    { name: 'pic.png', contentType: 'image/png', size: 100, url: 'https://cdn.discordapp.com/x.png' },
    { fetchImpl },
  );
  assert.equal(image.kind, 'image');
  assert.equal(image.skipped, 'image-metadata');

  const binary = await downloadAttachment(
    { name: 'a.zip', contentType: 'application/zip', size: 100, url: 'https://cdn.discordapp.com/x.zip' },
    { fetchImpl },
  );
  assert.equal(binary.kind, 'binary');
  assert.equal(binary.skipped, 'binary');
});

test('downloadAttachment enforces the per-file size bound', async () => {
  const fetchImpl = async () => {
    throw new Error('should not fetch');
  };
  const result = await downloadAttachment(
    {
      name: 'big.mp4',
      contentType: 'video/mp4',
      size: INGEST_MAX_ATTACHMENT_BYTES + 1,
      url: 'https://cdn.discordapp.com/big.mp4',
    },
    { fetchImpl },
  );
  assert.equal(result.skipped, 'too-large');
});

test('ingestChannelHistory paginates, classifies, and builds memory', async () => {
  const page1 = new Map();
  const page2 = new Map();
  for (let index = 0; index < 100; index += 1) {
    const authorId = index % 2 === 0 ? 'u1' : 'u2';
    page1.set(
      `m${2000 - index}`,
      makeMessage({ id: `m${2000 - index}`, authorId, name: authorId, content: `msg ${index}` }),
    );
  }
  page2.set('m0', makeMessage({ id: 'm0', authorId: 'u1', name: 'u1', content: 'final' }));

  const pages = [page1, page2];
  let pageIndex = 0;
  const channel = {
    guild: { id: 'guild-1' },
    messages: {
      fetch: async () => {
        const page = pages[pageIndex] ?? new Map();
        pageIndex += 1;
        return page;
      },
    },
  };

  const stored = { general: null, users: null };
  const memory = {
    ingest: async (guildId, { general, users }) => {
      stored.general = general;
      stored.users = users;
    },
  };

  const stats = await ingestChannelHistory(channel, { memory });
  assert.equal(stats.messages, 101);
  assert.equal(stats.users, 2);
  assert.equal(stored.general.length, 101);
  assert.equal(stored.users.size, 2);
  assert.equal(stored.users.get('u1').length, 51);
  assert.equal(stored.users.get('u2').length, 50);
});

test('ingestChannelHistory bounds the message count', async () => {
  const big = new Map(
    Array.from({ length: INGEST_MAX_MESSAGES + 50 }, (_, index) => [
      `m${index}`,
      makeMessage({ id: `m${index}`, authorId: 'u1', name: 'Alice', content: `m${index}` }),
    ]),
  );
  let calls = 0;
  const channel = {
    guild: { id: 'guild-1' },
    messages: {
      fetch: async () => {
        calls += 1;
        return calls === 1 ? big : new Map();
      },
    },
  };
  const memory = { ingest: async () => {} };
  const stats = await ingestChannelHistory(channel, { memory });
  assert.ok(stats.messages <= INGEST_MAX_MESSAGES);
  assert.equal(stats.messages, INGEST_MAX_MESSAGES);
});

test('history ingestion associates alias references with every involved user', async () => {
  const page = new Map([
    ['m2', makeMessage({ id: 'm2', authorId: 'u1', name: 'Alice', content: 'amoe is wild' })],
    ['m1', makeMessage({ id: 'm1', authorId: 'u2', name: 'Amoe', content: 'hello' })],
  ]);
  const channel = {
    guild: { id: 'guild-related' },
    messages: { fetch: async () => page },
  };
  let stored;
  await ingestChannelHistory(channel, {
    memory: {
      ingest: async (_guildId, data) => { stored = data; },
    },
  });

  assert.deepEqual(stored.general.find((event) => event.messageId === 'm2').relatedUserIds, ['u2']);
  assert.equal(stored.users.get('u2').length, 2);
  assert.ok(stored.identities.get('u2').aliases.includes('Amoe'));
});

function makeMessage({ id, authorId, name, content, attachments = [] }) {
  return {
    id,
    author: { id: authorId, username: name, bot: false },
    member: { displayName: name },
    content,
    createdTimestamp: Date.now(),
    attachments: { values: () => attachments },
  };
}
