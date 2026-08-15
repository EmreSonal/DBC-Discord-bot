import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OPENROUTER_DEFAULT_MODEL,
  OpenRouterClient,
  OpenRouterError,
  parseToolCall,
  toolContent,
} from '../src/openrouter.js';

function jsonResponse(payload, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => null },
    body: { cancel: async () => {} },
    json: async () => payload,
  };
}

test('request posts to /chat/completions with Bearer auth and stream:false', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({
      choices: [{ message: { role: 'assistant', content: 'hi' } }],
    });
  };
  const client = new OpenRouterClient({
    apiKey: 'key',
    fetchImpl,
    url: 'https://openrouter.ai/api/v1',
  });
  const message = await client.request([{ role: 'user', content: 'hello' }], []);

  assert.equal(message.content, 'hi');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].options.headers.authorization, 'Bearer key');
  assert.equal(calls[0].options.headers['x-title'], 'DeathByBot-LLMBeta');

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.stream, false);
  assert.equal(body.model, OPENROUTER_DEFAULT_MODEL);
  assert.equal(body.max_tokens, 4_096);
  assert.deepEqual(body.reasoning, { effort: 'low', exclude: true });
});

test('request can pin one provider endpoint and disable expensive fallbacks', async () => {
  let body;
  const client = new OpenRouterClient({
    apiKey: 'key',
    providerOnly: 'google-vertex/global/flex',
    allowFallbacks: false,
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
      });
    },
  });

  await client.request([{ role: 'user', content: 'hello' }], []);
  assert.deepEqual(body.provider, {
    only: ['google-vertex/global/flex'],
    allow_fallbacks: false,
  });
});

test('request orders a bounded provider fallback list', async () => {
  let body;
  const client = new OpenRouterClient({
    apiKey: 'key',
    providerOnly: 'google-vertex/global, google-ai-studio, google-vertex/global',
    allowFallbacks: true,
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
      });
    },
  });

  await client.request([{ role: 'user', content: 'hello' }], []);
  assert.deepEqual(body.provider, {
    only: ['google-vertex/global', 'google-ai-studio'],
    order: ['google-vertex/global', 'google-ai-studio'],
    allow_fallbacks: true,
  });
});

test('maps OpenRouter error envelopes instead of reporting invalid responses', async () => {
  const cases = [
    [{ error: { code: 402, metadata: { error_type: 'insufficient_credits' } } }, 'INSUFFICIENT_CREDITS'],
    [{ choices: [{ finish_reason: 'error', error: { code: 502, metadata: { error_type: 'provider_unavailable' } } }] }, 'PROVIDER_UNAVAILABLE'],
    [{ choices: [{ message: { role: 'assistant', content: null } }] }, 'EMPTY_RESPONSE'],
  ];
  for (const [payload, code] of cases) {
    const client = new OpenRouterClient({
      apiKey: 'key',
      maxRetries: 0,
      fetchImpl: async () => jsonResponse(payload),
    });
    await assert.rejects(
      client.request([{ role: 'user', content: 'x' }], []),
      (error) => error instanceof OpenRouterError && error.code === code,
    );
  }
});

test('maps Gemini prohibited-content envelopes distinctly', async () => {
  const client = new OpenRouterClient({
    apiKey: 'key',
    maxRetries: 0,
    fetchImpl: async () =>
      jsonResponse({
        error: { message: 'Gemini blocked the request: PROHIBITED_CONTENT', code: 400 },
      }),
  });
  await assert.rejects(
    client.request([{ role: 'user', content: 'hello' }], []),
    (error) => error instanceof OpenRouterError && error.code === 'CONTENT_BLOCKED',
  );
});

test('retries one transient provider-unavailable response', async () => {
  let calls = 0;
  const client = new OpenRouterClient({
    apiKey: 'key',
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          error: {
            code: 502,
            metadata: { error_type: 'provider_unavailable' },
          },
        });
      }
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'recovered' } }],
      });
    },
  });
  const message = await client.request([{ role: 'user', content: 'x' }], []);
  assert.equal(message.content, 'recovered');
  assert.equal(calls, 2);
});

test('complete loops over tool calls and returns final content', async () => {
  let requestCount = 0;
  const fetchImpl = async (_url, options) => {
    requestCount += 1;
    const body = JSON.parse(options.body);
    const hasToolResult = body.messages.some((message) => message.role === 'tool');
    if (!hasToolResult) {
      return jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'web_search',
                    arguments: JSON.stringify({ query: 'node 24' }),
                  },
                },
              ],
            },
          },
        ],
      });
    }
    return jsonResponse({
      choices: [{ message: { role: 'assistant', content: 'found results' } }],
    });
  };

  const client = new OpenRouterClient({ apiKey: 'key', fetchImpl });
  const executed = [];
  const result = await client.complete({
    messages: [{ role: 'user', content: 'search' }],
    tools: [
      {
        type: 'function',
        function: { name: 'web_search', parameters: { type: 'object' } },
      },
    ],
    executeTool: async (request) => {
      executed.push(request);
      return { results: [] };
    },
  });

  assert.equal(result, 'found results');
  assert.equal(executed.length, 1);
  assert.equal(executed[0].name, 'web_search');
  assert.equal(executed[0].arguments.query, 'node 24');
});

test('complete can finalize a successful side effect without a second provider call', async () => {
  let requestCount = 0;
  const client = new OpenRouterClient({
    apiKey: 'key',
    fetchImpl: async () => {
      requestCount += 1;
      assert.equal(requestCount, 1, 'a side-effect confirmation must not call the provider again');
      return jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'play_1',
                  type: 'function',
                  function: {
                    name: 'play_music',
                    arguments: '{"query":"test song"}',
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });

  const result = await client.complete({
    messages: [{ role: 'user', content: 'play test song' }],
    tools: [{ type: 'function', function: { name: 'play_music' } }],
    executeTool: async () => ({ ok: true, message: 'Queued **Test Song**.' }),
    finalizeToolResults: (results) => results[0].result.message,
  });

  assert.equal(result, 'Queued **Test Song**.');
  assert.equal(requestCount, 1);
});

test('complete rejects too many consecutive tool rounds', async () => {
  const client = new OpenRouterClient({
    apiKey: 'key',
    fetchImpl: async () =>
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c',
                  type: 'function',
                  function: {
                    name: 'web_search',
                    arguments: JSON.stringify({ query: 'x' }),
                  },
                },
              ],
            },
          },
        ],
      }),
  });
  await assert.rejects(
    client.complete({
      messages: [{ role: 'user', content: 'x' }],
      tools: [{ type: 'function', function: { name: 'web_search' } }],
      executeTool: async () => ({ ok: true }),
      maxToolRounds: 1,
    }),
    (error) => error instanceof OpenRouterError && error.code === 'MAX_TOOL_ROUNDS',
  );
});

test('maps provider status codes to safe errors', async () => {
  const cases = [
    [401, 'AUTH'],
    [402, 'INSUFFICIENT_CREDITS'],
    [429, 'RATE_LIMIT'],
    [404, 'MODEL_UNAVAILABLE'],
    [400, 'INVALID_INPUT'],
    [413, 'INPUT_TOO_LARGE'],
    [500, 'PROVIDER_UNAVAILABLE'],
  ];
  for (const [status, code] of cases) {
    const client = new OpenRouterClient({
      apiKey: 'key',
      fetchImpl: async () => jsonResponse({}, { ok: false, status }),
    });
    await assert.rejects(
      client.request([{ role: 'user', content: 'x' }], []),
      (error) => error instanceof OpenRouterError && error.code === code,
    );
  }
});

test('parseToolCall rejects malformed calls and parses valid ones', () => {
  assert.deepEqual(
    parseToolCall({
      id: 'call_1',
      type: 'function',
      function: { name: 'play_music', arguments: '{"query":"x"}' },
    }),
    { name: 'play_music', arguments: { query: 'x' }, id: 'call_1' },
  );
  assert.throws(
    () =>
      parseToolCall({
        id: 'call_1',
        type: 'function',
        function: { name: 'play_music', arguments: 'not json' },
      }),
    (error) => error instanceof OpenRouterError && error.code === 'INVALID_TOOL_ARGUMENTS',
  );
});

test('toolContent stringifies structured results', () => {
  assert.equal(toolContent('plain'), 'plain');
  assert.equal(toolContent({ ok: true }), '{"ok":true}');
});

test('listModels maps and filters chat models with modality detection', async () => {
  const fetchImpl = async () =>
    jsonResponse({
      data: [
        {
          id: 'google/gemini-3.7-flash',
          name: 'Gemini 3.7 Flash',
          context_length: 1048576,
          top_provider: { max_completion_tokens: 65536 },
          architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'] },
          pricing: { prompt: '0.000000375', completion: '0.000001875' },
        },
        {
          id: 'deepseek/deepseek-v4-flash-0731',
          name: 'DeepSeek V4 Flash',
          context_length: 1048576,
          top_provider: { max_completion_tokens: 393216 },
          architecture: { modality: 'text->text', input_modalities: ['text'] },
          pricing: { prompt: '0.00000014', completion: '0.00000028' },
        },
        {
          id: 'some/embedding-model',
          name: 'Embedding',
          context_length: 8192,
          architecture: { modality: 'text->embedding', input_modalities: ['text'] },
        },
      ],
    });

  const client = new OpenRouterClient({ apiKey: 'key', fetchImpl });
  const models = await client.listModels();

  const ids = models.map((model) => model.id);
  assert.deepEqual(ids, [
    'deepseek/deepseek-v4-flash-0731',
    'google/gemini-3.7-flash',
  ]);
  const gemini = models.find((model) => model.id === 'google/gemini-3.7-flash');
  assert.equal(gemini.isMultimodal, true);
  const deepseek = models.find(
    (model) => model.id === 'deepseek/deepseek-v4-flash-0731',
  );
  assert.equal(deepseek.isMultimodal, false);

  assert.equal(await client.modelInfo('google/gemini-3.7-flash'), gemini);
  assert.equal(await client.modelInfo('nope/nope'), null);
});

test('enabled requires both api key and https url', () => {
  assert.equal(new OpenRouterClient({ apiKey: 'k' }).enabled, true);
  assert.equal(new OpenRouterClient({ apiKey: '' }).enabled, false);
  assert.equal(
    new OpenRouterClient({ apiKey: 'k', url: 'http://insecure.example' }).enabled,
    false,
  );
});
