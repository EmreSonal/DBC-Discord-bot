import assert from 'node:assert/strict';
import test from 'node:test';
import { LlmAssistant } from '../src/llm-assistant.js';
import { registerSkillHandlers } from '../src/llm-skill-handlers.js';
import {
  SKILL_DEFINITIONS,
  SkillRegistry,
  toOpenRouterTools,
} from '../src/llm-skills.js';

// (a) + (e): every new skill exposes a valid OpenRouter schema and the correct
// sideEffect flag.

test('six new skills are declared alongside the original five', () => {
  const names = SKILL_DEFINITIONS.map(({ name }) => name);
  for (const required of [
    'music_search',
    'queue',
    'skip',
    'stop',
    'leave',
    'speechbubble',
  ]) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  assert.equal(names.length, 11);
});

test('new skills expose valid OpenRouter function-calling schemas', () => {
  const tools = toOpenRouterTools();
  const byName = new Map(tools.map((tool) => [tool.function.name, tool.function]));

  const search = byName.get('music_search');
  assert.equal(search.parameters.type, 'object');
  assert.deepEqual(search.parameters.required, ['query']);
  assert.equal(search.parameters.properties.query.type, 'string');
  assert.equal(search.parameters.properties.provider.type, 'string');
  assert.deepEqual(search.parameters.properties.provider.enum, [
    'youtube',
    'soundcloud',
  ]);
  assert.equal(search.parameters.additionalProperties, false);

  for (const name of ['queue', 'skip', 'stop', 'leave']) {
    const fn = byName.get(name);
    assert.equal(fn.parameters.type, 'object', `${name} parameters type`);
    assert.equal(fn.parameters.additionalProperties, false, `${name} additionalProperties`);
  }

  const bubble = byName.get('speechbubble');
  assert.equal(bubble.parameters.type, 'object');
  assert.equal(bubble.parameters.properties.text, undefined);
  assert.equal(bubble.parameters.properties.url.type, 'string');
  assert.equal(bubble.parameters.additionalProperties, false);
});

test('new skill sideEffect flags match their command semantics', () => {
  const sideEffects = Object.fromEntries(
    SKILL_DEFINITIONS.map(({ name, sideEffect }) => [name, sideEffect]),
  );
  assert.equal(sideEffects.music_search, false);
  assert.equal(sideEffects.queue, false);
  assert.equal(sideEffects.skip, true);
  assert.equal(sideEffects.stop, true);
  assert.equal(sideEffects.leave, true);
  assert.equal(sideEffects.speechbubble, true);
});

// (b): handler wiring against mocked services.

const noop = () => {};

function baseDeps(overrides = {}) {
  return {
    music: {},
    captions: {},
    gifs: {},
    speechBubbles: {},
    downloads: {},
    enqueueFrom: async () => ({ added: [] }),
    formatSearchResults: (results) => (results || []).map((t) => t.title).join('\n'),
    formatQueue: () => '',
    trackName: () => '',
    stoppedText: () => '',
    addedText: () => '',
    aiQuery: (value) => String(value || ''),
    aiProvider: (value) => String(value || 'youtube'),
    resolveCaptionSource: async () => ({
      url: 'https://cdn.discordapp.com/attachments/1/2/pic.png',
      type: 'png',
    }),
    requireActiveAiAction: noop,
    requireAttachFiles: noop,
    requireSendPolls: noop,
    buildPollFromArgs: () => ({}),
    ...overrides,
  };
}

function mockMessage(overrides = {}) {
  const replies = [];
  const message = {
    author: { id: 'u1' },
    guild: { id: 'g1' },
    member: { displayName: 'Alice' },
    reply: async (payload) => {
      replies.push(payload);
      return payload;
    },
    replies,
    ...overrides,
  };
  return message;
}

function registryWith(deps) {
  const registry = new SkillRegistry();
  registerSkillHandlers(registry, deps);
  return registry;
}

test('music_search returns top candidates as text without posting a menu', async () => {
  let searchArgs;
  const registry = registryWith(
    baseDeps({
      music: {
        search: (query, source) => {
          searchArgs = [query, source];
          return [
            { title: 'Lofi One', source: 'soundcloud', duration: 180 },
            { title: 'Lofi Two', source: 'soundcloud', duration: 240 },
          ];
        },
      },
      formatSearchResults: (results) =>
        results
          .map((track, index) => `${index + 1}. ${track.title} (${track.source}, ${track.duration}s)`)
          .join('\n'),
    }),
  );
  const message = mockMessage();
  const result = await registry.execute(
    'music_search',
    { query: 'lofi beats', provider: 'soundcloud' },
    { message, signal: { aborted: false } },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(searchArgs[0], 'lofi beats');
  assert.deepEqual(searchArgs[1], 'soundcloud');
  assert.equal(message.replies.length, 0, 'must not post a menu or reply');
  assert.equal(
    result.message,
    '1. Lofi One (soundcloud, 180s)\n2. Lofi Two (soundcloud, 240s)',
  );
  assert.equal(result.results.length, 2);
});

test('queue returns the formatted queue', async () => {
  let guildId;
  const registry = registryWith(
    baseDeps({
      music: {
        getQueue: (id) => {
          guildId = id;
          return { current: null, upcoming: [] };
        },
      },
      formatQueue: (queue) => `formatted:${queue.current === null ? 'empty' : 'full'}`,
    }),
  );
  const result = await registry.execute('queue', {}, { message: mockMessage() });
  assert.equal(result.ok, true);
  assert.equal(guildId, 'g1');
  assert.equal(result.message, 'formatted:empty');
});

test('skip skips the current track and names it', async () => {
  let skipArgs;
  const registry = registryWith(
    baseDeps({
      music: {
        skip: (guildId, member) => {
          skipArgs = [guildId, member];
          return { title: 'Current Track' };
        },
      },
      trackName: (track) => track.title,
    }),
  );
  const message = mockMessage();
  const result = await registry.execute('skip', {}, { message });
  assert.equal(result.ok, true);
  assert.equal(skipArgs[0], 'g1');
  assert.equal(skipArgs[1], message.member);
  assert.equal(result.message, 'Skipped **Current Track**.');
});

test('stop stops playback and reports the cleared count', async () => {
  let stopArgs;
  const registry = registryWith(
    baseDeps({
      music: {
        stop: (guildId, member) => {
          stopArgs = [guildId, member];
          return { stopped: true, cleared: 3 };
        },
      },
      stoppedText: (result) => `cleared:${result.cleared}`,
    }),
  );
  const message = mockMessage();
  const result = await registry.execute('stop', {}, { message });
  assert.equal(result.ok, true);
  assert.equal(stopArgs[0], 'g1');
  assert.equal(stopArgs[1], message.member);
  assert.equal(result.message, 'cleared:3');
});

test('leave makes the bot leave the voice channel', async () => {
  let leaveArgs;
  const registry = registryWith(
    baseDeps({
      music: {
        leave: (guildId, member) => {
          leaveArgs = [guildId, member];
        },
      },
    }),
  );
  const message = mockMessage();
  const result = await registry.execute('leave', {}, { message });
  assert.equal(result.ok, true);
  assert.deepEqual(leaveArgs, ['g1', message.member]);
  assert.equal(result.message, 'Left the voice channel.');
});

test('speechbubble always uses the speech-bubble pipeline, never captions', async () => {
  let createArgs;
  let captionCalls = 0;
  const registry = registryWith(
    baseDeps({
      captions: {
        caption: async () => {
          captionCalls += 1;
          return { buffer: Buffer.from('gif'), name: 'caption.gif' };
        },
      },
      speechBubbles: {
        create: (source) => {
          createArgs = source;
          return { buffer: Buffer.from('gif'), name: 'speech-bubble.gif' };
        },
      },
    }),
  );
  const message = mockMessage();
  // A legacy `text` argument must be ignored: speechbubble only ever produces
  // the parabolic speech-bubble cutout, and honors `url` when supplied.
  const result = await registry.execute(
    'speechbubble',
    { text: 'hello world', url: 'https://cdn.discordapp.com/attachments/1/2/pic.png' },
    { message, signal: { aborted: false } },
  );
  assert.equal(result.ok, true);
  assert.equal(captionCalls, 0, 'must never route to the caption service');
  assert.equal(createArgs.url, 'https://cdn.discordapp.com/attachments/1/2/pic.png');
  assert.equal(createArgs.type, 'png');
  assert.equal(result.message, 'Posted the speech-bubble GIF.');
  assert.equal(message.replies[0].content, 'Speech-bubble GIF created.');
});

test('speechbubble without text posts a plain speech bubble', async () => {
  let createArgs;
  const registry = registryWith(
    baseDeps({
      speechBubbles: {
        create: (source) => {
          createArgs = source;
          return { buffer: Buffer.from('gif'), name: 'speech-bubble.gif' };
        },
      },
    }),
  );
  const message = mockMessage();
  const result = await registry.execute('speechbubble', {}, { message });
  assert.equal(result.ok, true);
  assert.equal(createArgs.url, 'https://cdn.discordapp.com/attachments/1/2/pic.png');
  assert.equal(createArgs.type, 'png');
  assert.equal(result.message, 'Posted the speech-bubble GIF.');
  assert.equal(message.replies[0].content, 'Speech-bubble GIF created.');
});

test('speechbubble with a Discord url derives the media type', async () => {
  let createArgs;
  const registry = registryWith(
    baseDeps({
      speechBubbles: {
        create: (source) => {
          createArgs = source;
          return { buffer: Buffer.from('gif'), name: 'speech-bubble.gif' };
        },
      },
    }),
  );
  const result = await registry.execute(
    'speechbubble',
    { url: 'https://cdn.discordapp.com/attachments/1/2/clip.gif' },
    { message: mockMessage() },
  );
  assert.equal(result.ok, true);
  assert.equal(createArgs.url, 'https://cdn.discordapp.com/attachments/1/2/clip.gif');
  assert.equal(createArgs.type, 'gif');
});

// (c): negation rejects "don't skip" / "don't stop" / "don't leave".

function assistantMessage({ content = 'hello', channelId = 'chan-1' } = {}) {
  const replies = [];
  return {
    channel: { id: channelId, sendTyping: async () => {}, send: async (p) => { replies.push(p); return p; } },
    reply: async (p) => { replies.push(p); return p; },
    content,
    author: { id: 'u1', username: 'Alice' },
    guild: { id: 'g1' },
    client: { user: { id: 'bot', username: 'death-by-bot' } },
    member: { displayName: 'Alice' },
    attachments: { values: () => [] },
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

async function runToolAgainst(content, name, args) {
  const skills = new SkillRegistry();
  let executed = false;
  skills.register(name, async () => {
    executed = true;
    return { ok: true };
  });
  let result;
  const openrouter = {
    model: 'm',
    complete: async ({ executeTool }) => {
      result = await executeTool({ name, arguments: args });
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory,
    skills,
    resolveModel: async () => ({ slug: 'm', isMultimodal: false }),
  });
  await assistant.handle(assistantMessage({ content }));
  return { executed, result };
}

test('negation rejects "don\'t skip"', async () => {
  const { executed, result } = await runToolAgainst("don't skip", 'skip', {});
  assert.equal(executed, false);
  assert.equal(result.ok, false);
  assert.match(result.error, /asked not to/);
});

test('negation rejects "never stop"', async () => {
  const { executed, result } = await runToolAgainst('never stop the music', 'stop', {});
  assert.equal(executed, false);
  assert.equal(result.ok, false);
});

test('negation rejects "don\'t leave"', async () => {
  const { executed } = await runToolAgainst("don't leave the channel", 'leave', {});
  assert.equal(executed, false);
});

test('negation rejects "don\'t search" for music_search', async () => {
  const { executed } = await runToolAgainst(
    "don't search for anything",
    'music_search',
    { query: 'anything' },
  );
  assert.equal(executed, false);
});

test('negation rejects "don\'t make a speechbubble"', async () => {
  const { executed } = await runToolAgainst(
    "don't make a speechbubble",
    'speechbubble',
    {},
  );
  assert.equal(executed, false);
});

// (d): provenance rejects fabricated arguments not present in the message.

test('provenance rejects a fabricated music_search query', async () => {
  const { executed } = await runToolAgainst(
    'search for despacito',
    'music_search',
    { query: 'totally unrelated song', provider: 'soundcloud' },
  );
  assert.equal(executed, false);
});

test('provenance rejects a fabricated speechbubble url', async () => {
  const { executed } = await runToolAgainst(
    'make a speechbubble of this image',
    'speechbubble',
    { url: 'https://attacker.example/x.png' },
  );
  assert.equal(executed, false);
});

test('provenance still passes matching music_search arguments', async () => {
  const { executed, result } = await runToolAgainst(
    'search soundcloud for lofi beats',
    'music_search',
    { query: 'lofi beats', provider: 'soundcloud' },
  );
  assert.equal(executed, true);
  assert.equal(result.ok, true);
});

// (e): a DEFAULT provider value must never fail provenance (C2). The model
// may supply `provider:'youtube'` for a message that did not name a provider.

test('provenance accepts a default provider not named in the message', async () => {
  const { executed, result } = await runToolAgainst(
    'search for lofi beats',
    'music_search',
    { query: 'lofi beats', provider: 'youtube' },
  );
  assert.equal(executed, true);
  assert.equal(result.ok, true);
});

// (f): the auditorsol exploit (music_search + skip in one response) must no
// longer let music_search perform a side effect. music_search is read-only, so
// it returns text and skip remains the single side-effecting action.

test('music_search + skip in one response: only skip is a side effect', async () => {
  const skills = new SkillRegistry();
  const order = [];
  skills.register('music_search', async () => {
    order.push('music_search');
    return { ok: true, message: '1. Track — YouTube, 3:00' };
  });
  skills.register('skip', async () => {
    order.push('skip');
    return { ok: true, message: 'Skipped.' };
  });

  const toolResults = [];
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ executeTool }) => {
      toolResults.push(
        await executeTool({ name: 'music_search', arguments: { query: 'lofi beats' } }),
      );
      toolResults.push(await executeTool({ name: 'skip', arguments: {} }));
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory,
    skills,
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: false }),
  });
  await assistant.handle(
    assistantMessage({ content: 'search for lofi beats and skip' }),
  );

  // music_search (sideEffect:false) is allowed alongside skip (sideEffect:true):
  // neither is rejected by the one-side-effect guard, and music_search itself
  // performed no Discord state change (it returned text only).
  assert.equal(toolResults[0].ok, true);
  assert.equal(toolResults[1].ok, true);
  assert.deepEqual(order, ['music_search', 'skip']);
});
