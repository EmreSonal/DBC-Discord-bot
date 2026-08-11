import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DiscordAssistant,
  NO_REPLY,
  splitDiscordMessage,
} from '../src/assistant.js';
import { NvidiaClient, NvidiaError } from '../src/nvidia.js';

function mockMessage(content, options = {}) {
  const replies = [];
  const sends = [];
  let typing = 0;
  const attachments = options.attachments || [];
  const channel = {
    id: options.channelId || 'channel-1',
    sendTyping: async () => {
      typing += 1;
    },
    send: async (payload) => {
      sends.push(payload);
      return payload;
    },
  };
  return {
    content,
    channel,
    guild: { id: 'guild-1' },
    author: { id: 'user-1', username: 'Ada' },
    member: { displayName: 'Ada' },
    client: { user: { id: 'bot-1' } },
    mentions: {
      users: { has: () => Boolean(options.mentioned) },
      repliedUser: options.repliedToBot
        ? { id: 'bot-1' }
        : options.repliedUserId
          ? { id: options.repliedUserId }
          : null,
    },
    attachments: { values: () => attachments.values() },
    reference:
      options.reference || options.referenceError
        ? { messageId: 'reply-1' }
        : null,
    fetchReference: async () => {
      if (options.referenceError) throw new Error('Reference unavailable.');
      return options.reference;
    },
    reply: async (payload) => {
      if (options.replyError) throw new Error('Discord send failed.');
      replies.push(payload);
      return payload;
    },
    replies,
    sends,
    typingCalls: () => typing,
  };
}

test('explains missing configuration without calling the provider', async () => {
  const assistant = new DiscordAssistant({
    nvidia: new NvidiaClient(),
  });
  const message = mockMessage('hello', { mentioned: true });

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.match(message.replies[0].content, /NVIDIA_API_KEY/u);
});

test('honors NO_REPLY and keeps bounded text-only conversation history', async () => {
  const requests = [];
  const answers = [NO_REPLY, 'Hello back.'];
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async (request) => {
        requests.push(request);
        return answers.shift();
      },
    },
    maxHistory: 2,
  });
  const first = mockMessage('talking to another person');
  const second = mockMessage('hello bot');

  assert.equal((await assistant.handle(first)).replied, false);
  await assistant.handle(second);

  assert.equal(first.replies.length, 0);
  assert.equal(second.replies[0].content, 'Hello back.');
  assert.equal(requests[1].messages.length, 2);
  assert.doesNotMatch(
    requests[1].messages.at(-1).content,
    /talking to another person/u,
  );
});

test('does not force a reply to an unmentioned human question', async () => {
  let calls = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async () => {
        calls += 1;
        return NO_REPLY;
      },
    },
  });
  const message = mockMessage('Are you joining us tonight?');

  const result = await assistant.handle(message);

  assert.equal(result.replied, false);
  assert.equal(calls, 1);
  assert.equal(message.replies.length, 0);
  assert.equal(message.typingCalls(), 0);
});

test('does not answer or act on a task addressed to another user', async () => {
  let calls = 0;
  let actions = 0;
  let toolResult;
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async ({ executeTool }) => {
        calls += 1;
        toolResult = await executeTool({
          name: 'play_music',
          arguments: { query: 'lofi', provider: 'youtube' },
        });
        return NO_REPLY;
      },
    },
    executeAction: async () => {
      actions += 1;
      return { ok: true };
    },
  });
  const message = mockMessage('<@999> please play lofi', {
    repliedUserId: '999',
  });

  const result = await assistant.handle(message);

  assert.equal(result.replied, false);
  assert.equal(calls, 1);
  assert.equal(actions, 0);
  assert.equal(toolResult.ok, false);
  assert.equal(message.replies.length, 0);
});

test('retries a strong unmentioned natural request', async () => {
  let calls = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async () => {
        calls += 1;
        return calls === 1 ? NO_REPLY : '```javascript\nconst sorted = [];\n```';
      },
    },
  });
  const message = mockMessage('Write a JavaScript sort function.');

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.equal(calls, 2);
  assert.equal(message.typingCalls(), 1);
  assert.match(message.replies[0].content, /```javascript/u);
});

test('retries a direct request without silent chatter history', async () => {
  const requests = [];
  const answers = [NO_REPLY, NO_REPLY, 'I am death-by-bot.'];
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async (request) => {
        requests.push(request);
        return answers.shift();
      },
    },
  });

  await assistant.handle(mockMessage('yo'));
  const direct = mockMessage('<@bot-1> who are you', { mentioned: true });
  const result = await assistant.handle(direct);

  assert.equal(result.replied, true);
  assert.equal(direct.replies[0].content, 'I am death-by-bot.');
  assert.equal(requests.length, 3);
  assert.equal(requests[1].messages.length, 2);
  assert.equal(requests[2].messages.length, 2);
});

test('keeps an explicitly mentioned punctuation-free question direct', async () => {
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async () => {
        throw new NvidiaError('RATE_LIMIT');
      },
    },
  });
  const message = mockMessage('<@bot-1> who are you', { mentioned: true });

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.match(message.replies[0].content, /rate limited/u);
});

test('keeps answered context when retrying a direct request', async () => {
  const requests = [];
  const answers = ['First answer.', NO_REPLY, 'Follow-up answer.'];
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async (request) => {
        requests.push(request);
        return answers.shift();
      },
    },
  });

  await assistant.handle(mockMessage('hello'));
  await assistant.handle(
    mockMessage('what did I ask before', { repliedToBot: true }),
  );

  assert.equal(requests.length, 3);
  assert.equal(
    requests[2].messages.some(({ content }) => content === 'First answer.'),
    true,
  );
});

test('keeps a reply direct when fetching its reference fails', async () => {
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async () => {
        throw new NvidiaError('RATE_LIMIT');
      },
    },
  });
  const message = mockMessage('continuing the conversation', {
    repliedToBot: true,
    referenceError: true,
  });

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.match(message.replies[0].content, /rate limited/u);
});

test('does not retain an answer Discord failed to deliver', async () => {
  const requests = [];
  const answers = ['Undelivered answer.', 'Delivered answer.'];
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async (request) => {
        requests.push(request);
        return answers.shift();
      },
    },
  });

  await assert.rejects(
    assistant.handle(
      mockMessage('hello', { mentioned: true, replyError: true }),
    ),
    /Discord send failed/u,
  );
  await assistant.handle(mockMessage('hello again'));

  assert.equal(requests[1].messages.length, 2);
  assert.equal(
    requests[1].messages.some(({ content }) => content === 'Undelivered answer.'),
    false,
  );
});

test('passes Discord-hosted current and replied images without retaining URLs', async () => {
  const requests = [];
  const nvidia = {
    enabled: true,
    complete: async (request) => {
      requests.push(request);
      return 'I can see the image.';
    },
  };
  const referenced = {
    content: 'Earlier image',
    author: { id: 'bot-1', username: 'death-by-bot' },
    attachments: {
      values: () =>
        [
          {
            name: 'reply.jpg',
            contentType: 'image/jpeg',
            url: 'https://media.discordapp.net/attachments/1/2/reply.jpg',
          },
        ].values(),
    },
  };
  const first = mockMessage('What is in these?', {
    attachments: [
      {
        name: 'image.png',
        contentType: 'image/png',
        url: 'https://cdn.discordapp.com/attachments/1/2/image.png',
      },
      {
        name: 'outside.png',
        contentType: 'image/png',
        url: 'https://example.com/outside.png',
      },
      {
        name: 'image.webp',
        contentType: 'image/webp',
        url: 'https://cdn.discordapp.com/attachments/1/2/image.webp',
      },
      {
        name: 'vector.svg',
        contentType: 'image/svg+xml',
        url: 'https://cdn.discordapp.com/attachments/1/2/vector.svg',
      },
      {
        name: 'huge.png',
        contentType: 'image/png',
        size: 11 * 1024 * 1024,
        url: 'https://cdn.discordapp.com/attachments/1/2/huge.png',
      },
    ],
    reference: referenced,
  });
  const assistant = new DiscordAssistant({ nvidia });

  await assistant.handle(first);
  await assistant.handle(mockMessage('And now?', { channelId: first.channel.id }));

  const content = requests[0].messages.at(-1).content;
  assert.equal(Array.isArray(content), true);
  assert.deepEqual(
    content.slice(1).map((item) => item.image_url.url),
    [
      'https://cdn.discordapp.com/attachments/1/2/image.png',
      'https://cdn.discordapp.com/attachments/1/2/image.webp',
      'https://media.discordapp.net/attachments/1/2/reply.jpg',
    ],
  );
  assert.equal(content[0].text.includes('REPLYING_TO_BOT: true'), true);
  assert.equal(
    requests[1].messages.some(({ content: value }) =>
      String(value).includes('cdn.discordapp.com'),
    ),
    false,
  );
});

test('gates Discord actions while allowing model-selected current web search', async () => {
  const actions = [];
  const searches = [];
  const toolResults = [];
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async ({ executeTool }) => {
        toolResults.push(
          await executeTool({
            name: 'play_music',
            arguments: { query: 'lofi', provider: 'youtube' },
          }),
        );
        toolResults.push(
          await executeTool({
            name: 'web_search',
            arguments: { query: 'Node.js current release' },
          }),
        );
        return 'Done.';
      },
    },
    executeAction: async (request) => {
      actions.push(request);
      return { ok: true, added: 1 };
    },
    webSearch: async (query) => {
      searches.push(query);
      return [{ title: 'Node.js', url: 'https://nodejs.org/', snippet: '' }];
    },
  });

  await assistant.handle(mockMessage('What is a song?'));
  await assistant.handle(
    mockMessage('Play lofi and search the web for the current Node.js release.'),
  );

  assert.equal(actions.length, 1);
  assert.equal(searches.length, 1);
  assert.equal(toolResults[0].ok, false);
  assert.equal(toolResults[1].ok, false);
  assert.deepEqual(toolResults[2], { ok: true, added: 1 });
  assert.equal(toolResults[3].ok, true);
});

test('shows safe NVIDIA errors', async () => {
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async () => {
        throw new NvidiaError('RATE_LIMIT');
      },
    },
  });
  const message = mockMessage('hello', { mentioned: true });

  await assistant.handle(message);

  assert.match(message.replies[0].content, /rate limited/u);
});

test('shows provider errors for a strong unmentioned natural request', async () => {
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async () => {
        throw new NvidiaError('RATE_LIMIT');
      },
    },
  });
  const message = mockMessage('Write a JavaScript sort function.');

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.equal(message.typingCalls(), 1);
  assert.match(message.replies[0].content, /rate limited/u);
});

test('stays silent on provider errors for ordinary chatter', async () => {
  const errors = [];
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async () => {
        throw new NvidiaError('RATE_LIMIT');
      },
    },
    onError: (error) => errors.push(error.code),
  });
  const message = mockMessage('ordinary side conversation');

  const result = await assistant.handle(message);

  assert.equal(result.replied, false);
  assert.equal(message.replies.length, 0);
  assert.deepEqual(errors, ['RATE_LIMIT']);
});

test('reports a completed action if the provider follow-up fails', async () => {
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async ({ executeTool }) => {
        await executeTool({
          name: 'play_music',
          arguments: { query: 'lofi', provider: 'youtube' },
        });
        throw new NvidiaError('RATE_LIMIT');
      },
    },
    executeAction: async () => ({
      ok: true,
      message: 'Added 1 track to the queue.',
    }),
  });
  const message = mockMessage('Play lofi.');

  await assistant.handle(message);

  assert.match(message.replies[0].content, /Added 1 track/u);
  assert.match(message.replies[0].content, /follow-up failed/u);
  assert.match(message.replies[0].content, /rate limited/u);
});

test('allows at most one side-effecting Discord action per message', async () => {
  const results = [];
  let actions = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async ({ executeTool }) => {
        for (const query of ['one', 'two']) {
          results.push(
            await executeTool({
              name: 'play_music',
              arguments: { query, provider: 'youtube' },
            }),
          );
        }
        return 'Done.';
      },
    },
    executeAction: async () => {
      actions += 1;
      return { ok: true, message: 'Queued.' };
    },
  });

  await assistant.handle(mockMessage('Play one, then play two.'));

  assert.equal(actions, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /one Discord-changing action/u);
});

test('rejects ambiguous action phrases if the model chooses a tool', async () => {
  const results = [];
  let actions = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async ({ executeTool }) => {
        for (const request of [
          {
            name: 'play_music',
            arguments: { query: 'guitar', provider: 'youtube' },
          },
          { name: 'change_prefix', arguments: { prefix: '?' } },
          {
            name: 'search_music',
            arguments: { query: 'API example', provider: 'youtube' },
          },
        ]) {
          results.push(await executeTool(request));
        }
        return 'Explained.';
      },
    },
    executeAction: async () => {
      actions += 1;
      return { ok: true };
    },
  });

  await assistant.handle(
    mockMessage('What is a play? Explain the prefix command and find a YouTube API example.'),
  );

  assert.equal(actions, 0);
  assert.ok(results.every(({ ok }) => ok === false));
});

test('rejects negated actions and arguments absent from the current message', async () => {
  const results = [];
  let actions = 0;
  let searches = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      complete: async ({ executeTool }) => {
        results.push(
          await executeTool({
            name: 'play_music',
            arguments: { query: 'lofi', provider: 'youtube' },
          }),
          await executeTool({
            name: 'stop_playback',
            arguments: {},
          }),
          await executeTool({
            name: 'change_prefix',
            arguments: { prefix: '?' },
          }),
          await executeTool({
            name: 'web_search',
            arguments: { query: 'private conversation' },
          }),
        );
        return 'Understood.';
      },
    },
    executeAction: async () => {
      actions += 1;
      return { ok: true };
    },
    webSearch: async () => {
      searches += 1;
      return [];
    },
  });

  await assistant.handle(
    mockMessage(
      'Do not play lofi, do not stop the music, do not change the prefix to ?. Search the web for Node.js.',
    ),
  );

  assert.equal(actions, 0);
  assert.equal(searches, 0);
  assert.ok(results.every(({ ok }) => ok === false));
});

test('binds provider and AI enablement choices to the current message', async () => {
  const cases = [
    [
      'Play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      false,
    ],
    [
      'Set the AI channel here.',
      {
        name: 'configure_ai_channel',
        arguments: { enabled: false },
      },
      false,
    ],
    [
      'Play lofi on SoundCloud.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      true,
    ],
    [
      "Don't use SoundCloud; play lofi.",
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      false,
    ],
    [
      "Don't use SoundCloud; play lofi.",
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
      true,
    ],
    [
      'Play lofi, but not from SoundCloud.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      false,
    ],
    [
      'Avoid SoundCloud and play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      false,
    ],
    [
      "Don't stop; use SoundCloud and play lofi.",
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      true,
    ],
    [
      "Don't use the SoundCloud provider; play lofi.",
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'soundcloud' },
      },
      false,
    ],
    [
      'Search SoundCloud for the song "No SoundCloud".',
      {
        name: 'search_music',
        arguments: { query: 'No SoundCloud', provider: 'soundcloud' },
      },
      true,
    ],
    [
      "Search SoundCloud for the song 'No SoundCloud'.",
      {
        name: 'search_music',
        arguments: { query: 'No SoundCloud', provider: 'soundcloud' },
      },
      true,
    ],
    [
      'Turn off AI chat.',
      {
        name: 'configure_ai_channel',
        arguments: { enabled: false },
      },
      true,
    ],
    [
      'Turn this attached image into a speech bubble GIF.',
      {
        name: 'speech_bubble_gif',
        arguments: {},
      },
      true,
    ],
  ];

  for (const [content, request, expected] of cases) {
    let toolResult;
    let actions = 0;
    const assistant = new DiscordAssistant({
      nvidia: {
        complete: async ({ executeTool }) => {
          toolResult = await executeTool(request);
          return 'Done.';
        },
      },
      executeAction: async () => {
        actions += 1;
        return { ok: true };
      },
    });
    await assistant.handle(mockMessage(content));
    assert.equal(toolResult.ok, expected, content);
    assert.equal(actions, Number(expected), content);
  }
});

test('rejects negated action synonyms', async () => {
  const cases = [
    [
      "Don't put on lofi.",
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      "Don't add a caption saying hello.",
      { name: 'caption_gif', arguments: { text: 'hello' } },
    ],
    [
      "Don't turn this into a speech bubble GIF.",
      { name: 'speech_bubble_gif', arguments: {} },
    ],
    [
      "Don't enable the AI channel.",
      { name: 'configure_ai_channel', arguments: { enabled: true } },
    ],
    [
      'I do not want you to play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'Do anything except play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'Explain how to play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'You should not play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'Do not actually play lofi.',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'If I asked you to play lofi, what would happen?',
      {
        name: 'play_music',
        arguments: { query: 'lofi', provider: 'youtube' },
      },
    ],
    [
      'Play lofi, then explain Rick Astley.',
      {
        name: 'play_music',
        arguments: { query: 'Rick Astley lofi', provider: 'youtube' },
      },
    ],
  ];

  for (const [content, request] of cases) {
    let toolResult;
    let actions = 0;
    const assistant = new DiscordAssistant({
      nvidia: {
        complete: async ({ executeTool }) => {
          toolResult = await executeTool(request);
          return 'Understood.';
        },
      },
      executeAction: async () => {
        actions += 1;
        return { ok: true };
      },
    });
    await assistant.handle(mockMessage(content));
    assert.equal(toolResult.ok, false, content);
    assert.equal(actions, 0, content);
  }
});

test('accepts bare natural equivalents for command actions', async () => {
  const cases = [
    ['help', 'send_help', {}],
    ['stop', 'stop_playback', {}],
    ['leave', 'leave_voice', {}],
    ['Disconnect.', 'leave_voice', {}],
    [
      'search YouTube for lofi',
      'search_music',
      { query: 'lofi', provider: 'youtube' },
    ],
    [
      'set the AI channel to <#123>',
      'configure_ai_channel',
      { channel_id: '123', enabled: true },
    ],
    [
      'Play Never Gonna Give You Up by Rick Astley.',
      'play_music',
      {
        query: 'Rick Astley Never Gonna Give You Up',
        provider: 'youtube',
      },
    ],
    [
      'Play https://youtube.com/watch?v=dQw4w9WgXcQ.',
      'play_music',
      {
        query: 'https://youtube.com/watch?v=dQw4w9WgXcQ',
        provider: 'youtube',
      },
    ],
  ];

  for (const [content, name, args] of cases) {
    let result;
    const assistant = new DiscordAssistant({
      nvidia: {
        complete: async ({ executeTool }) => {
          result = await executeTool({ name, arguments: args });
          return 'Done.';
        },
      },
      executeAction: async () => ({ ok: true }),
    });
    await assistant.handle(mockMessage(content));
    assert.equal(result.ok, true, content);
  }
});

test('splits long Discord output and preserves fenced code blocks', () => {
  const response =
    `Before\n\n\`\`\`javascript\n${'const value = 1;\n'.repeat(250)}\`\`\`\n\nAfter`;
  const chunks = splitDiscordMessage(response, 300);

  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 300));
  for (const chunk of chunks.filter((part) => part.startsWith('```'))) {
    assert.match(chunk, /^```javascript\n/u);
    assert.match(chunk, /\n```$/u);
  }
});

test('preserves indentation when splitting fenced code', () => {
  const code = Array.from(
    { length: 20 },
    (_, index) => `  const value${index} = ${index};`,
  ).join('\n');
  const chunks = splitDiscordMessage(`\`\`\`javascript\n${code}\n\`\`\``, 120);
  const rebuilt = chunks
    .map((chunk) => chunk.match(/^```javascript\n([\s\S]*)\n```$/u)?.[1])
    .join('\n');

  assert.equal(rebuilt, code);
  assert.ok(chunks.slice(1).every((chunk) => chunk.split('\n')[1].startsWith('  ')));
});

test('serializes requests in the same channel', async () => {
  let release;
  const order = [];
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async () => {
        calls += 1;
        order.push(`start-${calls}`);
        if (calls === 1) await gate;
        order.push(`end-${calls}`);
        return 'ok';
      },
    },
  });
  const first = assistant.handle(mockMessage('one'));
  const second = assistant.handle(mockMessage('two'));

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['start-1']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('does not show typing for chatter that receives no reply', async () => {
  const assistant = new DiscordAssistant({
    nvidia: { enabled: true, complete: async () => NO_REPLY },
  });
  const message = mockMessage('ordinary side conversation');

  await assistant.handle(message);

  assert.equal(message.typingCalls(), 0);
});

test('bounds the per-channel queue', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const assistant = new DiscordAssistant({
    maxQueued: 1,
    nvidia: {
      enabled: true,
      complete: async () => {
        calls += 1;
        await gate;
        return 'ok';
      },
    },
  });
  const first = assistant.handle(mockMessage('hello'));
  const secondMessage = mockMessage('why', { repliedToBot: true });

  const second = await assistant.handle(secondMessage);

  assert.equal(second.busy, true);
  assert.match(secondMessage.replies[0].content, /queue is full/u);
  assert.equal(calls, 1);
  release();
  await first;
});

test('bounds active AI requests across channels', async () => {
  let release;
  const active = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const assistant = new DiscordAssistant({
    maxActive: 1,
    nvidia: {
      complete: async () => {
        calls += 1;
        await active;
        return 'Done.';
      },
    },
  });
  const first = assistant.handle(mockMessage('hello', { channelId: 'one' }));
  await new Promise((resolve) => setImmediate(resolve));
  const secondMessage = mockMessage('hello', {
    channelId: 'two',
    mentioned: true,
  });

  const second = await assistant.handle(secondMessage);

  assert.equal(second.busy, true);
  assert.match(secondMessage.replies[0].content, /busy/u);
  assert.equal(calls, 1);
  release();
  await first;
});

test('bounds the total time of an AI request', async () => {
  const assistant = new DiscordAssistant({
    requestTimeoutMs: 5,
    nvidia: {
      complete: async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new NvidiaError('CANCELLED')),
            { once: true },
          );
        }),
    },
  });
  const message = mockMessage('hello', { mentioned: true });

  const result = await assistant.handle(message);

  assert.equal(result.replied, true);
  assert.match(message.replies[0].content, /timed out/u);
});

test('rate limits users before calling NVIDIA again', async () => {
  let calls = 0;
  const assistant = new DiscordAssistant({
    maxRequests: 1,
    nvidia: {
      enabled: true,
      complete: async () => {
        calls += 1;
        return NO_REPLY;
      },
    },
  });
  await assistant.handle(mockMessage('ordinary side conversation'));
  const limitedMessage = mockMessage('hello again', { mentioned: true });

  const result = await assistant.handle(limitedMessage);

  assert.equal(result.rateLimited, true);
  assert.equal(calls, 1);
  assert.match(limitedMessage.replies[0].content, /too quickly/u);
});

test('cancels queued and in-flight work when a channel is cleared', async () => {
  let started;
  const active = new Promise((resolve) => {
    started = resolve;
  });
  const assistant = new DiscordAssistant({
    nvidia: {
      enabled: true,
      complete: async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new NvidiaError('CANCELLED')),
          );
          started();
        }),
    },
  });
  const message = mockMessage('hello');
  const pending = assistant.handle(message);
  await active;

  assistant.clear(message.channel.id);
  const result = await pending;

  assert.equal(result.cancelled, true);
  assert.equal(message.replies.length, 0);
});
