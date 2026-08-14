import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmMemory, mechanicalFacts } from '../src/llm-memory.js';
import {
  LlmAssistant,
  downloadImageDataUrl,
} from '../src/llm-assistant.js';
import { ingestChannelHistory } from '../src/llm-ingest.js';
import { SkillRegistry } from '../src/llm-skills.js';

// Regression tests for the six residuals from the re-audit (t_49379f64):
//   1. live fact extraction populates the "Known preferences" block
//   2. ingest deadline bounds a stalled history fetch AND memory persistence
//   3. M2 image descriptions use the ACTIVE model slug, not the default
//   4. M2 aggregate byte cap counts ACTUAL streamed bytes, not declared size
//   5. create_poll duration_hours / allow_multiselect are provenance-bound
//   6. a pre-aborted signal never starts an image fetch

const delay = (ms, value) =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function streamedFetch(bodyBytes) {
  return async () => ({
    ok: true,
    status: 200,
    // Omit Content-Length to exercise the streamed byte-accounting path.
    headers: { get: () => null },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bodyBytes };
          },
          cancel: async () => {},
          releaseLock: () => {},
        };
      },
    },
  });
}

function imageAttachment({ name = 'pic.png', size = 1 } = {}) {
  return {
    name,
    contentType: 'image/png',
    size,
    url: `https://cdn.discordapp.com/${name}`,
  };
}

function message({ content = 'hello', attachments = [] } = {}) {
  return {
    id: 'm1',
    author: { id: 'u1', username: 'Alice', bot: false },
    member: { displayName: 'Alice' },
    content,
    createdTimestamp: 1,
    attachments: { values: () => attachments },
  };
}

function channelFor(messages) {
  return {
    guild: { id: 'g1' },
    messages: { fetch: async () => new Map(messages.map((m) => [m.id, m])) },
  };
}

async function freshMemory() {
  const root = await mkdtemp(join(tmpdir(), 'llm-residuals-'));
  const memory = new LlmMemory({ rootDir: root });
  await memory.load();
  return { memory, root };
}

// ---- Residual #1: live fact extraction -------------------------------

test('R1: mechanicalFacts extracts simple preference statements', () => {
  const facts = mechanicalFacts([
    { content: 'I prefer jazz.' },
    { content: 'I like coffee' },
    { content: 'my favorite band is Radiohead' },
    { content: 'hello there' },
  ]);
  assert.deepEqual(facts, [
    'prefers jazz',
    'prefers coffee',
    'prefers Radiohead (favorite band)',
  ]);
});

test('R1: a live user message populates durable facts (Known preferences)', async () => {
  const { memory, root } = await freshMemory();
  try {
    const assistant = new LlmAssistant({
      openrouter: { model: 'text/model', complete: async () => 'Noted.' },
      memory,
      skills: new SkillRegistry(),
      resolveModel: async () => ({ slug: 'text/model', isMultimodal: false }),
    });
    const msg = {
      id: 'm1',
      channel: { id: 'facts', sendTyping: async () => {}, send: async () => {} },
      reply: async () => {},
      content: 'I prefer jazz.',
      author: { id: 'u1', username: 'Alice' },
      guild: { id: 'g1' },
      client: { user: { id: 'bot', username: 'death-by-bot' } },
      member: { displayName: 'Alice' },
      attachments: { values: () => [] },
      createdTimestamp: 1,
    };
    await assistant.handle(msg);
    const context = await memory.userContext('g1', 'u1');
    assert.ok(context.facts.length > 0, 'the Known preferences block must be populated');
    assert.ok(
      context.facts.some((fact) => /jazz/i.test(fact)),
      'the extracted fact must reference the stated preference',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---- Residual #2: ingest deadline bounds fetch + persistence ----------

test('R2: a stalled history fetch settles within the ingest deadline', async () => {
  const channel = {
    guild: { id: 'g1' },
    messages: { fetch: async () => new Promise(() => {}) },
  };
  const outcome = await Promise.race([
    ingestChannelHistory(channel, {
      memory: { ingest: async () => {} },
      timeBoundMs: 20,
    }).then(() => 'resolved', () => 'rejected'),
    delay(500, 'timeout'),
  ]);
  assert.equal(outcome, 'resolved', 'a stalled fetch must not outlive timeBoundMs');
});

test('R2: a stalled memory persistence settles within the ingest deadline', async () => {
  const channel = channelFor([message()]);
  const outcome = await Promise.race([
    ingestChannelHistory(channel, {
      memory: { ingest: async () => new Promise(() => {}) },
      timeBoundMs: 20,
    }).then(() => 'resolved', () => 'rejected'),
    delay(500, 'timeout'),
  ]);
  assert.equal(outcome, 'resolved', 'a stalled write must not outlive timeBoundMs');
});

// ---- Residual #3: M2 forwards the active model slug ------------------

test('R3: image description uses the ACTIVE model slug, not the default', async () => {
  const captured = { model: undefined, calls: 0 };
  const channel = channelFor([message({ attachments: [imageAttachment()] })]);
  const stats = await ingestChannelHistory(channel, {
    memory: { ingest: async () => {} },
    fetchImpl: streamedFetch(PNG_BYTES),
    resolveModel: async () => ({ slug: 'alternate/mm', isMultimodal: true }),
    describeImage: async (_dataUrl, { model }) => {
      captured.calls += 1;
      captured.model = model;
      return 'a red car';
    },
  });
  assert.equal(stats.imageDescriptions, 1);
  assert.equal(captured.model, 'alternate/mm', 'the resolved slug must be forwarded');
});

// ---- Residual #4: M2 aggregate byte cap counts streamed bytes ---------

test('R4: aggregate image byte cap charges actual streamed bytes, not declared size', async () => {
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
            },
            cancel: async () => {},
            releaseLock: () => {},
          };
        },
      },
    };
  };
  const images = [1, 2].map((i) => imageAttachment({ name: `i${i}.png`, size: 1 }));
  const channel = channelFor([message({ attachments: images })]);
  const stats = await ingestChannelHistory(channel, {
    memory: { ingest: async () => {} },
    maxTotalBytes: 4,
    fetchImpl,
    resolveModel: async () => ({ slug: 'alternate/mm', isMultimodal: true }),
    describeImage: async () => 'description',
  });
  // Each image declares 1 byte but streams 4; the aggregate must count the
  // real streamed bytes (4), exhausting the budget after the first image.
  assert.equal(stats.bytes, 4, 'aggregate must reflect actual streamed bytes');
  assert.equal(fetches, 1, 'the second image must be refused before fetch');
});

// ---- Residual #5: poll optional args are provenance-bound -------------

test('R5: fabricated poll duration/multiselect are rejected', async () => {
  const registry = new SkillRegistry();
  let executed = false;
  registry.register('create_poll', async () => {
    executed = true;
    return { ok: true };
  });
  let toolResult;
  const openrouter = {
    model: 'default/mm',
    complete: async ({ executeTool }) => {
      toolResult = await executeTool({
        name: 'create_poll',
        arguments: {
          question: 'Favorite?',
          options: ['yes', 'no'],
          duration_hours: 768,
          allow_multiselect: true,
        },
      });
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: {
      generalContext: async () => ({ summary: '', recent: [] }),
      userContext: async () => ({ summary: '', facts: [], recent: [] }),
      rememberGeneral: async () => {},
      rememberUser: async () => {},
    },
    skills: registry,
    resolveModel: async () => ({ slug: 'default/mm', isMultimodal: false }),
  });
  await assistant.handle({
    channel: { id: 'c1', sendTyping: async () => {}, send: async () => {} },
    reply: async () => {},
    content: 'make poll Favorite? yes no',
    author: { id: 'u1', username: 'Alice' },
    guild: { id: 'g1' },
    client: { user: { id: 'bot', username: 'bot' } },
    member: { displayName: 'Alice' },
    attachments: { values: () => [] },
    createdTimestamp: 1,
  });
  assert.equal(executed, false, 'fabricated optional poll args must be rejected');
  assert.equal(toolResult.ok, false);
  assert.match(toolResult.error, /current user message/);
});

// ---- Residual #6: pre-aborted signal never fetches -------------------

test('R6: an already-aborted signal returns null without starting a fetch', async () => {
  let fetches = 0;
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const result = await downloadImageDataUrl(imageAttachment(), {
    maxBytes: 10,
    signal: alreadyAborted.signal,
    fetchImpl: async () => {
      fetches += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => '1' },
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: new Uint8Array([1]) })),
              cancel: async () => {},
              releaseLock: () => {},
            };
          },
        },
      };
    },
  });
  assert.equal(result, null);
  assert.equal(fetches, 0, 'a pre-aborted signal must never start a fetch');
});
