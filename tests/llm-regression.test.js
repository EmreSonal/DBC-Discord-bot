import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GENERAL_SUMMARY_MAX_CHARS,
  LlmMemory,
  USER_RECENT_MAX,
  selectRecencyWindow,
} from '../src/llm-memory.js';
import { LlmAssistant, MEMORY_CONTEXT_MAX_CHARS } from '../src/llm-assistant.js';
import { INGEST_MAX_MESSAGES, ingestChannelHistory } from '../src/llm-ingest.js';
import { SkillRegistry } from '../src/llm-skills.js';

// Regression tests for the corrective fixes on llm-beta:
//   R1 recency inversion (summary truncation + ingest ordering)
//   R2 per-user char budget on the hot path
//   R3 end-to-end 90s deadline + visible timeout reply
//   R4 aggregate ingest byte/message caps
//   R5 side-effect argument provenance for every field
//   R6 untrusted memory out of the system role + bounded context

function message({ content = 'hello', attachments = [], channelId = 'chan-1' } = {}) {
  const replies = [];
  return {
    channel: {
      id: channelId,
      sendTyping: async () => {},
      send: async (payload) => { replies.push(payload); return payload; },
    },
    reply: async (payload) => { replies.push(payload); return payload; },
    content,
    author: { id: 'u1', username: 'Alice' },
    guild: { id: 'g1' },
    client: { user: { id: 'bot', username: 'death-by-bot' } },
    member: { displayName: 'Alice' },
    attachments: { values: () => attachments },
    createdTimestamp: 1,
    replies,
  };
}

const emptyMemory = {
  generalContext: async () => ({ summary: '', recent: [] }),
  userContext: async () => ({ summary: '', facts: [], recent: [] }),
  rememberGeneral: async () => {},
  rememberUser: async () => {},
};

async function freshMemory() {
  const root = await mkdtemp(join(tmpdir(), 'llm-regression-'));
  const memory = new LlmMemory({ rootDir: root });
  await memory.load();
  return memory;
}

async function toolBypass(name, content, args) {
  const skills = new SkillRegistry();
  let executed = false;
  skills.register(name, async () => { executed = true; return { ok: true }; });
  let result;
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ executeTool }) => {
      result = await executeTool({ name, arguments: args });
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory,
    skills,
    resolveModel: async () => ({ slug: openrouter.model, isMultimodal: false }),
  });
  await assistant.handle(message({ content, channelId: `chan-${name}` }));
  return { executed, result };
}

// ---- R1: recency is preserved end-to-end -------------------------------

test('R1: rolling summary drops the OLDEST first and keeps the NEWEST', async () => {
  const memory = await freshMemory();
  const guildId = 'r1-summary';
  const events = Array.from({ length: 160 }, (_, i) => ({
    author: 'u',
    content: `message ${i}`,
    ts: i,
  }));
  const newMarker = 'NEWEST-TAIL';
  await memory.ingest(guildId, {
    general: events,
    summarize: async () =>
      `${'OLDEST-'.repeat(400)}${'M'.repeat(GENERAL_SUMMARY_MAX_CHARS + 100)}${newMarker}`,
  });
  const context = await memory.generalContext(guildId);
  const summary = context.summary;
  assert.ok([...summary].length <= GENERAL_SUMMARY_MAX_CHARS);
  assert.ok(summary.endsWith(newMarker), 'newest compressed content must be retained');
  assert.ok(!summary.startsWith('OLDEST-'), 'oldest content must be dropped first');
});

test('R1: multi-page ingest produces one globally chronological sequence', async () => {
  const make = (id, ts) => ({
    id,
    author: { id: 'u1', username: 'Alice', bot: false },
    member: { displayName: 'Alice' },
    content: id,
    createdTimestamp: ts,
    attachments: { values: () => [] },
  });
  const newestPage = new Map(
    Array.from({ length: 100 }, (_, i) => [`n${i}`, make(`n${i}`, 101 + i)]),
  );
  const olderPage = new Map([['o1', make('o1', 1)]]);
  const pages = [newestPage, olderPage];
  let call = 0;
  let captured;
  await ingestChannelHistory(
    {
      guild: { id: 'g1' },
      messages: { fetch: async () => pages[call++] ?? new Map() },
    },
    { memory: { ingest: async (_guild, data) => { captured = data.general; } } },
  );
  assert.equal(captured[0].ts, 1, 'oldest message must be first');
  assert.equal(captured.at(-1).ts, 200, 'newest message must be last');
  const selected = selectRecencyWindow(captured, { maxItems: 1 }).kept[0];
  assert.equal(selected.ts, 200, 'recency window must select the newest message');
});

// ---- R2: per-user char budget enforced on the hot path -----------------

test('R2: rememberUser rolls overflow into the summary instead of dropping it', async () => {
  const memory = await freshMemory();
  const guildId = 'r2';
  const big = 'x'.repeat(400);
  for (let i = 0; i < USER_RECENT_MAX + 5; i += 1) {
    await memory.rememberUser(guildId, 'u1', { author: 'a', content: `${big} ${i}`, ts: i });
  }
  const context = await memory.userContext(guildId, 'u1');
  assert.ok(context.recent.length <= USER_RECENT_MAX);
  assert.ok(context.summary.length > 0, 'oldest events must fold into the summary');
  assert.match(context.recent.at(-1).content, new RegExp(`${USER_RECENT_MAX + 4}`));
});

// ---- R3: end-to-end deadline + visible timeout reply -------------------

test('R3: deadline timeout sends a visible reply instead of dropping the user', async () => {
  const openrouter = {
    model: 'm',
    complete: async ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory,
    skills: new SkillRegistry(),
    resolveModel: async () => ({ slug: 'm', isMultimodal: false }),
    requestTimeoutMs: 20,
  });
  const msg = message({ content: 'hi' });
  const result = await assistant.handle(msg);
  assert.equal(result.replied, true);
  assert.ok(result.error);
  assert.match(msg.replies.map((r) => r.content).join(' '), /timed out/i);
});

test('R3: deadline is armed before model resolution', async () => {
  let resolveSignalAborted = false;
  const assistant = new LlmAssistant({
    openrouter: { model: 'm', complete: async () => 'ok' },
    memory: emptyMemory,
    skills: new SkillRegistry(),
    resolveModel: async (_guild, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          resolveSignalAborted = true;
          reject(new Error('cancelled'));
        }, { once: true });
      }),
    requestTimeoutMs: 20,
  });
  const result = await assistant.handle(message({ content: 'hi' }));
  assert.equal(resolveSignalAborted, true, 'the deadline signal must reach model resolution');
  assert.equal(result.replied, true);
  assert.ok(result.error);
});

// ---- R4: aggregate ingest bounds --------------------------------------

test('R4: aggregate byte cap refuses over-budget attachments before fetching', async () => {
  let fetchCount = 0;
  const attachments = [1, 2].map((i) => ({
    name: `f${i}.txt`,
    contentType: 'text/plain',
    size: 2,
    url: `https://cdn.discordapp.com/f${i}.txt`,
  }));
  const page = new Map([['m1', {
    id: 'm1',
    author: { id: 'u1', username: 'Alice', bot: false },
    member: { displayName: 'Alice' },
    content: 'x',
    createdTimestamp: 1,
    attachments: { values: () => attachments },
  }]]);
  const stats = await ingestChannelHistory(
    { guild: { id: 'g1' }, messages: { fetch: async () => page } },
    {
      memory: { ingest: async () => {} },
      maxTotalBytes: 1,
      fetchImpl: async () => {
        fetchCount += 1;
        return { ok: true, headers: { get: () => null }, text: async () => 'ok' };
      },
    },
  );
  assert.equal(fetchCount, 0, 'over-budget attachments must not be fetched');
  assert.equal(stats.bytes, 0);
  assert.equal(stats.truncated, true);
});

test('R4: message cap is a real aggregate limit across pages', async () => {
  let calls = 0;
  const makePage = (start, size) =>
    new Map(
      Array.from({ length: size }, (_, i) => {
        const id = `m${start + i}`;
        return [id, {
          id,
          author: { id: 'u1', username: 'A', bot: false },
          member: { displayName: 'A' },
          content: id,
          createdTimestamp: start + i,
          attachments: { values: () => [] },
        }];
      }),
    );
  const channel = {
    guild: { id: 'g1' },
    messages: {
      fetch: async () => {
        calls += 1;
        return calls <= Math.ceil(INGEST_MAX_MESSAGES / 100) + 1
          ? makePage((calls - 1) * 100, 100)
          : new Map();
      },
    },
  };
  const stats = await ingestChannelHistory(channel, { memory: { ingest: async () => {} } });
  assert.equal(stats.messages, INGEST_MAX_MESSAGES);
});

// ---- R5: side-effect argument provenance for every field ---------------

test('R5: create_gif url must originate from the current message', async () => {
  const { executed } = await toolBypass(
    'create_gif',
    'make a gif',
    { url: 'https://attacker.example/x.png' },
  );
  assert.equal(executed, false);
});

test('R5: fabricated poll options are rejected', async () => {
  const { executed } = await toolBypass('create_poll', 'make poll Favorite?', {
    question: 'Favorite?',
    options: ['fabricated-a', 'fabricated-b'],
    duration_hours: 24,
  });
  assert.equal(executed, false);
});

test('R5: matching arguments still pass the provenance check', async () => {
  const { executed, result } = await toolBypass('create_gif', 'caption this: a funny cat', {
    text: 'a funny cat',
  });
  assert.equal(executed, true);
  assert.equal(result.ok, true);
});

// ---- R6: untrusted memory out of system role + bounded context ---------

test('R6: untrusted memory is a bounded user-role payload, never system', async () => {
  let captured;
  const long = 'x'.repeat(4000);
  const memory = {
    generalContext: async () => ({ summary: 'g'.repeat(12000), recent: [] }),
    userContext: async () => ({
      summary: 'u'.repeat(4000),
      facts: Array.from({ length: 32 }, () => 'f'.repeat(500)),
      recent: Array.from({ length: 24 }, (_, i) => ({ author: 'Alice', content: `${i}${long}` })),
    }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
  const openrouter = {
    model: 'm',
    complete: async ({ messages }) => {
      captured = messages;
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory,
    skills: new SkillRegistry(),
    resolveModel: async () => ({ slug: 'm', isMultimodal: false }),
  });
  await assistant.handle(message({ content: 'hello', channelId: 'chan-context' }));

  const systemEntries = captured.filter((entry) => entry.role === 'system');
  assert.equal(systemEntries.length, 1, 'only the static system prompt may be in the system role');

  const contextEntry = captured.find(
    (entry) => entry.role === 'user' && /UNTRUSTED context/.test(entry.content),
  );
  assert.ok(contextEntry, 'memory content must be a delimited user-role payload');
  assert.ok([...contextEntry.content].length < MEMORY_CONTEXT_MAX_CHARS + 500);
});
