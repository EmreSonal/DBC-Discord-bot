import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LlmAssistant,
  buildUserContent,
  downloadImageDataUrl,
  isMentioned,
  splitDiscordMessage,
} from '../src/llm-assistant.js';
import { OpenRouterError } from '../src/openrouter.js';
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
    id: `message-${Date.now()}-${Math.random()}`,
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
    status: 200,
    headers: { get: () => String(bytes.length) },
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

test('buildUserContent embeds video, audio, and PDF parts for a capable model', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(bytes.length) },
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
  const message = mockMessage({
    content: 'remember these',
    attachments: [
      { name: 'clip.mp4', contentType: 'video/mp4', size: 4, url: 'https://cdn.discordapp.com/clip.mp4' },
      { name: 'voice.mp3', contentType: 'audio/mpeg', size: 4, url: 'https://cdn.discordapp.com/voice.mp3' },
      { name: 'notes.pdf', contentType: 'application/pdf', size: 4, url: 'https://cdn.discordapp.com/notes.pdf' },
    ],
  });
  const { content } = await buildUserContent(message, {
    modalities: ['text', 'video', 'audio', 'file'],
    fetchImpl,
  });
  assert.ok(Array.isArray(content));
  assert.ok(content.some((part) => part.type === 'video_url'));
  assert.ok(content.some((part) => part.type === 'input_audio'));
  assert.ok(content.some((part) => part.type === 'file'));
});

test('buildUserContent transcodes oversized video and preserves it as video input', async () => {
  const declaredSize = 31 * 1024 * 1024;
  const raw = new Uint8Array(declaredSize);
  const compact = Buffer.from([1, 2, 3, 4]);
  let preparedBytes = 0;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(raw.length) },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: raw };
          },
          cancel: async () => {},
          releaseLock: () => {},
        };
      },
    },
  });
  const message = mockMessage({
    content: 'what was said?',
    attachments: [{
      name: 'clip.mp4',
      contentType: 'video/mp4',
      size: declaredSize,
      url: 'https://cdn.discordapp.com/clip.mp4',
    }],
  });
  const { content, hasDownloadedContent } = await buildUserContent(message, {
    modalities: ['text', 'video', 'audio'],
    fetchImpl,
    prepareVideo: async (downloaded) => {
      preparedBytes = downloaded.bytes;
      return {
        mime: 'video/mp4',
        base64: compact.toString('base64'),
        bytes: compact.length,
      };
    },
  });

  assert.equal(preparedBytes, declaredSize);
  assert.equal(hasDownloadedContent, true);
  assert.ok(Array.isArray(content));
  assert.ok(content.some((part) => part.type === 'video_url'));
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

test('plain attachment questions send downloaded content directly without memory or tools', async () => {
  const captured = {};
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(bytes.length) },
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
  const memory = {
    generalContext: async () => ({
      summary: 'unrelated old memory',
      recent: [{ author: 'Bob', content: 'unrelated history' }],
    }),
    userContext: async () => ({ summary: '', facts: [], recent: [] }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
  const assistant = new LlmAssistant({
    openrouter: {
      model: 'google/gemini-3.7-flash',
      complete: async ({ messages, tools }) => {
        captured.messages = messages;
        captured.tools = tools;
        return 'I can see the image.';
      },
    },
    memory,
    skills: new SkillRegistry(),
    fetchImpl,
    resolveModel: async () => ({
      slug: 'google/gemini-3.7-flash',
      isMultimodal: true,
      modalities: ['text', 'image'],
    }),
  });

  const result = await assistant.handle(
    mockMessage({
      content: 'what do you think?',
      attachments: [{
        name: 'image.png',
        contentType: 'image/png',
        size: bytes.length,
        url: 'https://cdn.discordapp.com/image.png',
      }],
    }),
  );

  assert.equal(result.content, 'I can see the image.');
  assert.deepEqual(captured.tools, []);
  assert.equal(captured.messages.length, 2);
  assert.equal(captured.messages[0].role, 'system');
  assert.ok(Array.isArray(captured.messages[1].content));
  assert.ok(captured.messages[1].content.some((part) => part.type === 'image_url'));
  assert.ok(!captured.messages.some((entry) =>
    typeof entry.content === 'string' && /UNTRUSTED context/.test(entry.content)
  ));
});

test('Gemini prohibited-content memory failure retries without untrusted history', async () => {
  const calls = [];
  const openrouter = {
    model: 'google/gemini-3.7-flash',
    complete: async ({ messages }) => {
      calls.push(messages);
      if (calls.length === 1) throw new OpenRouterError('CONTENT_BLOCKED');
      return 'hello after safe retry';
    },
  };
  const memory = {
    generalContext: async () => ({
      summary: '',
      recent: [{ author: 'Bob', content: 'provider-blocked old message' }],
    }),
    userContext: async () => ({ summary: '', facts: [], recent: [] }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
  const assistant = new LlmAssistant({
    openrouter,
    memory,
    skills: new SkillRegistry(),
    resolveModel: async () => ({ slug: 'google/gemini-3.7-flash', isMultimodal: true }),
  });

  const result = await assistant.handle(mockMessage({ content: 'harmless hello' }));
  assert.equal(result.content, 'hello after safe retry');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].some((entry) => /UNTRUSTED context/.test(entry.content)));
  assert.ok(!calls[1].some((entry) => /UNTRUSTED context/.test(entry.content)));
  assert.match(calls[1].at(-1).content, /harmless hello/);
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

test('explicit follow-ups may reuse exact terms from the same author only', async () => {
  let result;
  let executed = false;
  const skills = new SkillRegistry();
  skills.register('play_music', async () => {
    executed = true;
    return { ok: true };
  });
  const memory = {
    generalContext: async () => ({ summary: '', recent: [] }),
    userContext: async () => ({
      summary: '',
      facts: [],
      recent: [{ role: 'user', authorId: 'user-1', content: 'play Little Girls by Oingo Boingo' }],
    }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
  const assistant = new LlmAssistant({
    openrouter: {
      model: 'm',
      complete: async ({ executeTool }) => {
        result = await executeTool({
          name: 'play_music',
          arguments: { query: 'Little Girls by Oingo Boingo', provider: 'soundcloud' },
        });
        return 'done';
      },
    },
    memory,
    skills,
    resolveModel: async () => ({ slug: 'm', isMultimodal: false }),
  });
  await assistant.handle(mockMessage({ content: 'try it on soundcloud' }));
  assert.equal(result.ok, true);
  assert.equal(executed, true);
});

test('observe stores ordinary configured-channel messages without calling the LLM', async () => {
  const general = [];
  const users = [];
  const assistant = new LlmAssistant({
    openrouter: { model: 'm', complete: async () => assert.fail('must not call LLM') },
    memory: {
      rememberGeneral: async (_guild, event) => general.push(event),
      rememberUser: async (_guild, _user, event) => users.push(event),
    },
    skills: new SkillRegistry(),
  });
  await assistant.observe(mockMessage({ content: 'ordinary channel message', mentionsBot: false }));
  assert.equal(general.length, 1);
  assert.equal(users.length, 1);
  assert.equal(general[0].content, 'ordinary channel message');
});

function emptyMemory() {
  return {
    generalContext: async () => ({ summary: '', recent: [] }),
    userContext: async () => ({ summary: '', facts: [], recent: [] }),
    rememberGeneral: async () => {},
    rememberUser: async () => {},
  };
}

// ---- M1: SSRF guard + stream-bounded live attachment fetch --------------

test('M1: non-allowlisted private origin is rejected without fetching', async () => {
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    throw new Error('must not fetch a private origin');
  };
  const message = mockMessage({
    content: 'look at this',
    attachments: [
      { name: 'p.png', contentType: 'image/png', size: 10, url: 'https://127.0.0.1/secret.png' },
    ],
  });
  const { content } = await buildUserContent(message, { supportsImages: true, fetchImpl });
  assert.equal(fetchCount, 0, 'private origin must be rejected before fetch');
  assert.equal(typeof content, 'string', 'attachment falls back to metadata-only text');
  assert.match(content, /ATTACHMENTS:/);
});

test('M1: non-allowlisted host resolving to a private address is rejected without fetching', async () => {
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    throw new Error('must not fetch a DNS-resolved private origin');
  };
  const lookupFn = async () => [{ address: '10.0.0.5', family: 4 }];
  const message = mockMessage({
    content: 'look at this',
    attachments: [
      { name: 'p.png', contentType: 'image/png', size: 10, url: 'https://internal.example.com/p.png' },
    ],
  });
  const { content } = await buildUserContent(message, {
    supportsImages: true,
    fetchImpl,
    lookupFn,
  });
  assert.equal(fetchCount, 0, 'non-allowlisted host must be SSRF-guarded before fetch');
  assert.equal(typeof content, 'string');
});

test('M1: oversized body is aborted mid-stream, not fully buffered', async () => {
  const chunk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const chunks = [chunk, chunk, chunk, chunk];
  let reads = 0;
  const body = {
    getReader: () => ({
      read: async () => {
        reads += 1;
        return reads <= chunks.length
          ? { done: false, value: chunks[reads - 1] }
          : { done: true, value: undefined };
      },
      cancel: async () => {},
      releaseLock: () => {},
    }),
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body,
  });
  const result = await downloadImageDataUrl(
    { name: 'big.png', contentType: 'image/png', url: 'https://cdn.discordapp.com/big.png' },
    { maxBytes: 10, fetchImpl },
  );
  assert.equal(result, null);
  assert.equal(reads, 2, 'must abort once cumulative bytes exceed the cap, not read the rest');
});

test('M1: redirect to a non-allowlisted origin is rejected', async () => {
  let fetchCount = 0;
  const fetchImpl = async (url) => {
    fetchCount += 1;
    if (url.includes('cdn.discordapp.com')) {
      return {
        ok: true,
        status: 302,
        headers: { get: (name) => (name === 'location' ? 'https://169.254.169.254/meta.png' : null) },
        body: null,
      };
    }
    throw new Error('must not follow a redirect to a private origin');
  };
  const result = await downloadImageDataUrl(
    { name: 'r.png', contentType: 'image/png', url: 'https://cdn.discordapp.com/r.png' },
    { maxBytes: 1024, fetchImpl },
  );
  assert.equal(result, null);
  assert.equal(fetchCount, 1, 'the redirect target must never be fetched');
});
