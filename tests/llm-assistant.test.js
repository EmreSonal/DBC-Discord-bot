import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LlmAssistant,
  buildUserContent,
  isMentioned,
  splitDiscordMessage,
} from '../src/llm-assistant.js';
import { SkillRegistry } from '../src/llm-skills.js';

function mockMessage({
  content = 'hello',
  mentionsBot = true,
  botId = 'bot-1',
  authorId = 'user-1',
  guildId = 'guild-1',
  attachments = [],
} = {}) {
  const replies = [];
  return {
    channel: {
      id: 'chan-1',
      sendTyping: async () => {},
      send: async (payload) => {
        replies.push(payload);
        return payload;
      },
    },
    reply: async (payload) => {
      replies.push(payload);
      return payload;
    },
    content,
    author: { id: authorId, username: 'Alice' },
    guild: { id: guildId },
    client: { user: { id: botId, username: 'death-by-bot' } },
    mentions: { users: { has: (id) => mentionsBot && id === botId } },
    attachments: { values: () => attachments },
    createdTimestamp: Date.now(),
    member: { displayName: 'Alice' },
    replies,
  };
}

test('isMentioned detects @-mentions anywhere in the message', () => {
  const botId = 'bot-1';
  assert.equal(
    isMentioned({ mentions: { users: { has: (id) => id === botId } } }, botId),
    true,
  );
  assert.equal(
    isMentioned({ content: `hey <@${botId}> what up` }, botId),
    true,
  );
  assert.equal(
    isMentioned({ content: `hey <@!${botId}>` }, botId),
    true,
  );
  assert.equal(isMentioned({ content: 'hello world' }, botId), false);
  assert.equal(isMentioned({ content: 'hello' }, undefined), false);
});

test('buildUserContent returns plain text without attachments', async () => {
  const message = mockMessage({ content: 'what is 2+2?' });
  const { content } = await buildUserContent(message, { supportsImages: true });
  assert.equal(typeof content, 'string');
  assert.match(content, /CURRENT_TEXT:/);
  assert.match(content, /what is 2\+2\?/);
});

test('buildUserContent records image as metadata for single-modal models', async () => {
  const message = mockMessage({
    content: 'look at this',
    attachments: [{ name: 'pic.png', contentType: 'image/png', size: 100 }],
  });
  const { content } = await buildUserContent(message, { supportsImages: false });
  assert.equal(typeof content, 'string');
  assert.match(content, /ATTACHMENTS:/);
  assert.match(content, /pic\.png, image/);
});

test('buildUserContent embeds image data URI for multimodal models', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => String(bytes.length) },
    arrayBuffer: async () => bytes.buffer,
  });
  const message = mockMessage({
    content: 'what is this?',
    attachments: [
      { name: 'pic.png', contentType: 'image/png', size: bytes.length, url: 'https://cdn.discordapp.com/a.png' },
    ],
  });
  const { content } = await buildUserContent(message, {
    supportsImages: true,
    fetchImpl,
  });
  assert.ok(Array.isArray(content));
  const imagePart = content.find((part) => part.type === 'image_url');
  assert.ok(imagePart);
  assert.match(imagePart.image_url.url, /^data:image\/png;base64,/);
});

test('splitDiscordMessage splits long text and preserves fenced blocks', () => {
  const long = 'word '.repeat(1000);
  const chunks = splitDiscordMessage(long);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 1_900));
  const fenced = '```js\n' + 'const x = 1;\n'.repeat(300) + '```';
  const codeChunks = splitDiscordMessage(fenced);
  assert.ok(codeChunks.length > 1);
  assert.ok(codeChunks.every((chunk) => chunk.length <= 1_900));
});

test('handle replies and assembles memory-backed context', async () => {
  const captured = { messages: null, model: null };
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ messages, model }) => {
      captured.messages = messages;
      captured.model = model;
      return 'hello there';
    },
  };
  const memory = {
    generalContext: async () => ({
      summary: 'the channel discusses music',
      recent: [{ author: 'Bob', content: 'anyone like jazz?' }],
    }),
    userContext: async () => ({
      summary: 'Alice likes jazz',
      facts: ['prefers jazz'],
      recent: [{ author: 'Alice', content: 'I like miles davis' }],
    }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
  const skills = new SkillRegistry();
  const assistant = new LlmAssistant({
    openrouter,
    memory,
    skills,
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: true }),
  });

  const message = mockMessage({ content: 'hey what should I play?' });
  const result = await assistant.handle(message);
  assert.equal(result.replied, true);
  assert.equal(result.content, 'hello there');
  assert.equal(captured.model, 'google/gemini-3.7-flash');

  // Only the static system prompt may be in the system role; untrusted memory
  // is a clearly-delimited user-role payload (R6).
  const systemMessages = captured.messages.filter((entry) => entry.role === 'system');
  assert.equal(systemMessages.length, 1);

  const contextMessage = captured.messages.find(
    (entry) => entry.role === 'user' && /UNTRUSTED context/.test(entry.content),
  );
  assert.ok(contextMessage, 'memory context should be a delimited user-role payload');
  assert.match(contextMessage.content, /channel discusses music/);
  assert.match(contextMessage.content, /Alice likes jazz/);
  assert.match(contextMessage.content, /prefers jazz/);
  assert.match(contextMessage.content, /Recent channel context/);

  const userMessage = captured.messages.find(
    (entry) => entry.role === 'user' && /hey what should I play\?/.test(entry.content),
  );
  assert.ok(userMessage, 'the current message must be its own user-role entry');
});

test('tool execution rejects negated actions', async () => {
  const executed = [];
  const skills = new SkillRegistry();
  skills.register('play_music', async (args) => {
    executed.push(args.query);
    return { ok: true, message: 'added' };
  });
  const toolResults = [];
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ executeTool }) => {
      toolResults.push(
        await executeTool({
          name: 'play_music',
          arguments: { query: 'never gonna give you up' },
        }),
      );
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory(),
    skills,
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: true }),
  });

  await assistant.handle(
    mockMessage({ content: "don't play never gonna give you up" }),
  );
  assert.equal(toolResults[0].ok, false);
  assert.match(toolResults[0].error, /asked not to/);
  assert.equal(executed.length, 0);
});

test('tool execution enforces one side effect per message', async () => {
  const executed = [];
  const skills = new SkillRegistry();
  skills.register('play_music', async (args) => {
    executed.push(args.query);
    return { ok: true, message: 'added' };
  });

  const toolResults = [];
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ executeTool }) => {
      toolResults.push(
        await executeTool({
          name: 'play_music',
          arguments: { query: 'never gonna give you up' },
        }),
      );
      toolResults.push(
        await executeTool({
          name: 'play_music',
          arguments: { query: 'never gonna give you up' },
        }),
      );
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory(),
    skills,
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: true }),
  });

  await assistant.handle(
    mockMessage({ content: 'play never gonna give you up' }),
  );
  const [first, second] = toolResults;
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.error, /side-effecting/);
  assert.equal(executed.length, 1);
});

test('tool arguments must originate from the current message', async () => {
  const skills = new SkillRegistry();
  skills.register('play_music', async () => ({ ok: true }));
  const results = [];
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ executeTool }) => {
      results.push(
        await executeTool({
          name: 'play_music',
          arguments: { query: 'some totally unrelated song' },
        }),
      );
      return 'done';
    },
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory: emptyMemory(),
    skills,
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: true }),
  });
  await assistant.handle(
    mockMessage({ content: 'tell me a joke about dogs' }),
  );
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /current user message/);
});

function emptyMemory() {
  return {
    generalContext: async () => ({ summary: '', recent: [] }),
    userContext: async () => ({ summary: '', facts: [], recent: [] }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
}
