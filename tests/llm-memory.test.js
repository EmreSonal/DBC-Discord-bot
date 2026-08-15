import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GENERAL_MEMORY_MAX_TOKENS,
  LlmMemory,
  USER_RECENT_MAX,
  classifyAttachmentType,
  estimateTokens,
  fileExtension,
  mechanicalSummary,
  relatedUserIdsForText,
  selectRecencyWindow,
} from '../src/llm-memory.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'llm-memory-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memory = new LlmMemory({ rootDir: root });
  await memory.load();
  return { memory, root };
}

test('classifies attachments by content type and extension', () => {
  assert.equal(classifyAttachmentType({ contentType: 'image/png' }), 'image');
  assert.equal(classifyAttachmentType({ name: 'photo.JPG' }), 'image');
  assert.equal(classifyAttachmentType({ name: 'notes.txt' }), 'text');
  assert.equal(classifyAttachmentType({ contentType: 'application/json' }), 'text');
  assert.equal(classifyAttachmentType({ name: 'script.py' }), 'text');
  assert.equal(classifyAttachmentType({ name: 'archive.zip' }), 'binary');
  assert.equal(classifyAttachmentType({ name: 'video.mp4' }), 'binary');
  assert.equal(classifyAttachmentType({}), 'binary');
});

test('fileExtension and estimateTokens are deterministic', () => {
  assert.equal(fileExtension('foo.tar.GZ'), 'gz');
  assert.equal(fileExtension('README'), '');
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('12345678'), 2); // 8 chars / 4
});

test('selectRecencyWindow keeps newest verbatim and returns oldest as overflow', () => {
  const events = [
    { author: 'a', content: 'first' },
    { author: 'b', content: 'second' },
    { author: 'c', content: 'third' },
    { author: 'd', content: 'fourth' },
  ];
  const { kept, overflow } = selectRecencyWindow(events, { maxItems: 2 });
  assert.deepEqual(kept, [
    { author: 'c', content: 'third' },
    { author: 'd', content: 'fourth' },
  ]);
  assert.deepEqual(overflow, [
    { author: 'a', content: 'first' },
    { author: 'b', content: 'second' },
  ]);
});

test('mechanicalSummary folds events into existing summary', () => {
  const summary = mechanicalSummary('prior', [{ author: 'a', content: 'hello' }]);
  assert.match(summary, /prior/);
  assert.match(summary, /a: hello/);
  assert.match(summary, /compressed/i);
});

test('rememberUser trims the recent window to USER_RECENT_MAX', async () => {
  const memory = await freshMemory();
  const guildId = 'guild-1';
  for (let index = 0; index < USER_RECENT_MAX + 5; index += 1) {
    await memory.rememberUser(guildId, 'user-1', {
      author: 'a',
      content: `message ${index}`,
    });
  }
  const context = await memory.userContext(guildId, 'user-1');
  assert.equal(context.recent.length, USER_RECENT_MAX);
  assert.equal(context.recent.at(-1).content, `message ${USER_RECENT_MAX + 4}`);
});

test('rememberGeneral rolls oldest into summary when over token budget', async () => {
  const memory = await freshMemory();
  const guildId = 'guild-2';
  const big = 'x'.repeat(500);
  const eventCount = Math.ceil((GENERAL_MEMORY_MAX_TOKENS * 4) / 500) + 10;
  for (let index = 0; index < eventCount; index += 1) {
    await memory.rememberGeneral(guildId, {
      author: 'u',
      content: `${big} ${index}`,
    });
  }
  const context = await memory.generalContext(guildId);
  assert.ok(context.recent.length > 0);
  // Recent window must stay under the token budget.
  const tokens = estimateTokens(
    context.recent.map((event) => event.content).join(' '),
  );
  assert.ok(tokens <= GENERAL_MEMORY_MAX_TOKENS);
  // The rolled summary should have captured compressed content.
  assert.ok(context.summary.length > 0);
});

test('rollGeneral preserves newest detail and compresses oldest', async () => {
  const memory = await freshMemory();
  const guildId = 'guild-3';
  const events = Array.from({ length: 160 }, (_, index) => ({
    author: 'u',
    content: `event number ${index} with some detail`,
  }));
  await memory.ingest(guildId, { general: events });

  const context = await memory.generalContext(guildId);
  assert.ok(context.recent.length <= 100);
  assert.ok(context.summary.length > 0);
  // Newest events remain verbatim.
  assert.match(context.recent.at(-1).content, /event number 159/);
});

test('identity history resolves current and former names to one stable user', async (t) => {
  const { memory } = await fixture(t);
  await memory.rememberIdentity('guild-alias', 'user-2', ['Amoe'], 100);
  await memory.rememberIdentity('guild-alias', 'user-2', ['New Name'], 200);

  const related = await memory.resolveRelatedUsers(
    'guild-alias',
    'amoe is being ridiculous again',
    { excludeIds: ['user-1'] },
  );
  assert.deepEqual(related.map((profile) => profile.userId), ['user-2']);
  const context = await memory.userContext('guild-alias', 'user-2');
  assert.deepEqual(
    context.identity.aliases.map((alias) => alias.name).sort(),
    ['Amoe', 'New Name'].sort(),
  );
  assert.deepEqual(
    relatedUserIdsForText(
      new Map([['user-2', context.identity]]),
      'new name posted this',
    ),
    ['user-2'],
  );
});

test('append-only archives deduplicate messages and copy them to related users', async (t) => {
  const { memory, root } = await fixture(t);
  const event = {
    messageId: 'message-archive-1',
    authorId: 'user-1',
    author: 'Alice',
    content: 'Amoe posted this',
    relatedUserIds: ['user-2'],
  };
  await memory.archiveEvent('guild-archive', event);
  await memory.archiveEvent('guild-archive', event);

  const channel = await readFile(
    join(root, 'guild-archive', 'archive', 'channel.ndjson'),
    'utf8',
  );
  const relatedUser = await readFile(
    join(root, 'guild-archive', 'archive', 'users', 'user-2.ndjson'),
    'utf8',
  );
  assert.equal(channel.trim().split(/\r?\n/gu).length, 1);
  assert.equal(relatedUser.trim().split(/\r?\n/gu).length, 1);
  assert.match(relatedUser, /message-archive-1/);
});

test('ingest builds per-user and general memory durably', async () => {
  const memory = await freshMemory();
  const guildId = 'guild-4';
  const users = new Map();
  users.set('alice', [
    { author: 'Alice', content: 'I like jazz' },
    { author: 'Alice', content: 'my cat is named Miso' },
  ]);
  users.set('bob', [{ author: 'Bob', content: 'hello everyone' }]);
  await memory.ingest(guildId, {
    general: [...users.get('alice'), ...users.get('bob')],
    users,
  });

  const alice = await memory.userContext(guildId, 'alice');
  assert.equal(alice.recent.length, 2);
  const general = await memory.generalContext(guildId);
  assert.equal(general.recent.length, 3);
});

test('ingest preserves existing per-user facts across rebuilds', async () => {
  const memory = await freshMemory();
  const guildId = 'guild-5';
  await memory.setFacts(guildId, 'alice', ['prefers jazz', 'lives in Berlin']);
  await memory.ingest(guildId, {
    general: [{ author: 'Alice', content: 'hi' }],
    users: new Map([['alice', [{ author: 'Alice', content: 'hi' }]]]),
  });
  const alice = await memory.userContext(guildId, 'alice');
  assert.deepEqual(alice.facts, ['prefers jazz', 'lives in Berlin']);
});

test('memory persists across store instances (durable on disk)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'llm-memory-test-'));
  try {
    const first = new LlmMemory({ rootDir: root });
    await first.rememberGeneral('guild-x', { author: 'u', content: 'durable' });
    const second = new LlmMemory({ rootDir: root });
    const context = await second.generalContext('guild-x');
    assert.match(context.recent[0].content, /durable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('new preferences replace or retract stale durable facts', async (t) => {
  const { memory } = await fixture(t);
  await memory.rememberUser('guild-facts', 'user-1', {
    author: 'Alice',
    content: 'My favorite color is blue',
  });
  await memory.rememberUser('guild-facts', 'user-1', {
    author: 'Alice',
    content: 'My favorite color is red',
  });
  await memory.rememberUser('guild-facts', 'user-1', {
    author: 'Alice',
    content: 'I like jazz',
  });
  await memory.rememberUser('guild-facts', 'user-1', {
    author: 'Alice',
    content: "I don't like jazz anymore",
  });

  const context = await memory.userContext('guild-facts', 'user-1');
  assert.deepEqual(context.facts, ['prefers red (favorite color)']);
});

test('attachment batches merge descriptions and wipe raw pending bytes', async (t) => {
  const { memory } = await fixture(t);
  const event = {
    messageId: 'message-1',
    authorId: 'user-1',
    author: 'Alice',
    content: 'look',
    attachments: [
      { index: 0, name: 'cat.png', kind: 'image', contentType: 'image/png' },
    ],
  };
  await memory.rememberGeneral('guild-attachments', event);
  await memory.rememberUser('guild-attachments', 'user-1', event);
  await memory.rememberAttachmentContents('guild-attachments', [{
    messageId: 'message-1',
    attachmentIndex: 0,
    authorId: 'user-1',
    author: 'Alice',
    name: 'cat.png',
    modality: 'image',
    contentType: 'image/png',
    base64: Buffer.from('pixels').toString('base64'),
  }]);
  const result = await memory.flushAttachmentContents('guild-attachments', {
    force: true,
    describe: async () => ['a cat sitting on a chair'],
  });

  assert.equal(result.flushed, true);
  assert.equal(result.pending, 0);
  assert.equal(result.bytes, 0);
  const general = await memory.generalContext('guild-attachments');
  const user = await memory.userContext('guild-attachments', 'user-1');
  assert.equal(general.recent[0].attachments[0].description, 'a cat sitting on a chair');
  assert.equal(user.recent[0].attachments[0].description, 'a cat sitting on a chair');
});

async function freshMemory() {
  const root = await mkdtemp(join(tmpdir(), 'llm-memory-test-'));
  const memory = new LlmMemory({ rootDir: root });
  await memory.load();
  return memory;
}
