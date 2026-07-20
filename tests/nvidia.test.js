import assert from "node:assert/strict";
import test from "node:test";

import {
  NVIDIA_DEFAULT_FALLBACK_MODEL,
  NVIDIA_DEFAULT_MODEL,
  NVIDIA_DEFAULT_URL,
  NvidiaClient,
  NvidiaError,
} from "../src/nvidia.js";

function response(message) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message }] }),
  };
}

test("uses NVIDIA defaults and returns plain assistant content", async () => {
  let request;
  const client = new NvidiaClient({
    apiKey: "secret-key",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return response({ role: "assistant", content: "Hello." });
    },
  });

  assert.equal(client.enabled, true);
  assert.equal(
    await client.complete({
      messages: [{ role: "user", content: "Hi" }],
    }),
    "Hello.",
  );
  assert.equal(request.url, NVIDIA_DEFAULT_URL);
  assert.equal(request.options.headers.authorization, "Bearer secret-key");
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, NVIDIA_DEFAULT_MODEL);
  assert.equal(body.stream, false);
});

test("passes multimodal message content arrays through unchanged", async () => {
  const content = [
    { type: "text", text: "Describe this" },
    { type: "image_url", image_url: { url: "https://cdn.example/image.png" } },
  ];
  let sent;
  const client = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async (_url, options) => {
      sent = JSON.parse(options.body);
      return response({ role: "assistant", content: "An image." });
    },
  });

  await client.complete({ messages: [{ role: "user", content }] });
  assert.deepEqual(sent.messages[0].content, content);
});

test("falls back once when NVIDIA cannot route the preferred model", async () => {
  const models = [];
  const fallbacks = [];
  const client = new NvidiaClient({
    apiKey: "key",
    onFallback: (event) => fallbacks.push(event),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      models.push(body.model);
      if (body.model === NVIDIA_DEFAULT_MODEL) {
        return {
          ok: false,
          status: 404,
          body: { cancel: async () => {} },
        };
      }
      return response({ role: "assistant", content: "Fallback answer." });
    },
  });

  assert.equal(
    await client.complete({
      messages: [{ role: "user", content: "Hi" }],
    }),
    "Fallback answer.",
  );
  assert.equal(
    await client.complete({
      messages: [{ role: "user", content: "Again" }],
    }),
    "Fallback answer.",
  );
  assert.deepEqual(models, [
    NVIDIA_DEFAULT_MODEL,
    NVIDIA_DEFAULT_FALLBACK_MODEL,
    NVIDIA_DEFAULT_FALLBACK_MODEL,
  ]);
  assert.deepEqual(fallbacks, [
    {
      from: NVIDIA_DEFAULT_MODEL,
      to: NVIDIA_DEFAULT_FALLBACK_MODEL,
    },
  ]);
});

test("executes tool calls and preserves reasoning in the next request", async () => {
  const bodies = [];
  const replies = [
    response({
      role: "assistant",
      content: null,
      reasoning_content: "I should search.",
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "search_web", arguments: '{"query":"weather"}' },
        },
      ],
    }),
    response({ role: "assistant", content: "It is sunny." }),
  ];
  const client = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return replies.shift();
    },
  });

  const calls = [];
  const answer = await client.complete({
    messages: [{ role: "user", content: "Weather?" }],
    tools: [{ type: "function", function: { name: "search_web" } }],
    executeTool: async (call) => {
      calls.push(call);
      return { forecast: "sunny" };
    },
  });

  assert.equal(answer, "It is sunny.");
  assert.deepEqual(calls, [
    { name: "search_web", arguments: { query: "weather" }, id: "call-1" },
  ]);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].messages[1].reasoning_content, "I should search.");
  assert.deepEqual(bodies[1].messages[1].tool_calls, [
    {
      id: "call-1",
      type: "function",
      function: { name: "search_web", arguments: '{"query":"weather"}' },
    },
  ]);
  assert.deepEqual(bodies[1].messages[2], {
    role: "tool",
    tool_call_id: "call-1",
    name: "search_web",
    content: '{"forecast":"sunny"}',
  });
});

test("rejects use without an API key before fetching", async () => {
  let fetched = false;
  const client = new NvidiaClient({
    fetchImpl: async () => {
      fetched = true;
    },
  });

  await assert.rejects(
    client.complete({ messages: [{ role: "user", content: "Hi" }] }),
    (error) =>
      error instanceof NvidiaError && error.code === "NOT_CONFIGURED",
  );
  assert.equal(client.enabled, false);
  assert.equal(fetched, false);
});

test("refuses to send credentials to a non-HTTPS endpoint", async () => {
  let fetched = false;
  const client = new NvidiaClient({
    apiKey: "key",
    url: "http://integrate.api.nvidia.com/v1/chat/completions",
    fetchImpl: async () => {
      fetched = true;
    },
  });

  await assert.rejects(
    client.complete({ messages: [{ role: "user", content: "Hi" }] }),
    (error) =>
      error instanceof NvidiaError && error.code === "INVALID_URL",
  );
  assert.equal(client.enabled, false);
  assert.equal(fetched, false);
});

test("reports timeouts without exposing underlying errors", async () => {
  const client = new NvidiaClient({
    apiKey: "key",
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(new Error("secret provider diagnostics")),
        );
      }),
  });

  await assert.rejects(
    client.complete({ messages: [{ role: "user", content: "Hi" }] }),
    (error) =>
      error instanceof NvidiaError &&
      error.code === "TIMEOUT" &&
      !error.message.includes("secret"),
  );
});

test("cancels an in-flight provider request", async () => {
  const controller = new AbortController();
  const client = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  const pending = client.complete({
    messages: [{ role: "user", content: "Hi" }],
    signal: controller.signal,
  });

  controller.abort();

  await assert.rejects(
    pending,
    (error) =>
      error instanceof NvidiaError && error.code === "CANCELLED",
  );
});

test("maps provider failures without reading or exposing their body", async () => {
  let bodyRead = false;
  const client = new NvidiaClient({
    apiKey: "never-show-this",
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      json: async () => {
        bodyRead = true;
        return { detail: "raw private response" };
      },
    }),
  });

  await assert.rejects(
    client.complete({ messages: [{ role: "user", content: "Hi" }] }),
    (error) =>
      error instanceof NvidiaError &&
      error.code === "RATE_LIMIT" &&
      !error.message.includes("never-show-this") &&
      !error.message.includes("raw private response"),
  );
  assert.equal(bodyRead, false);
});

test("explains common rejected-input statuses safely", async () => {
  for (const [status, code] of [
    [400, "INVALID_INPUT"],
    [413, "INPUT_TOO_LARGE"],
    [415, "UNSUPPORTED_INPUT"],
    [422, "UNSUPPORTED_INPUT"],
  ]) {
    const client = new NvidiaClient({
      apiKey: "key",
      fallbackModel: "",
      fetchImpl: async () => ({
        ok: false,
        status,
        body: { cancel: async () => {} },
      }),
    });
    await assert.rejects(
      client.complete({ messages: [{ role: "user", content: "Hi" }] }),
      (error) => error instanceof NvidiaError && error.code === code,
    );
  }
});

test("reports an unavailable model when fallback is disabled", async () => {
  const client = new NvidiaClient({
    apiKey: "key",
    fallbackModel: "",
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      body: { cancel: async () => {} },
    }),
  });

  await assert.rejects(
    client.complete({ messages: [{ role: "user", content: "Hi" }] }),
    (error) =>
      error instanceof NvidiaError && error.code === "MODEL_UNAVAILABLE",
  );
});

test("rejects malformed provider responses and tool arguments safely", async () => {
  const malformedResponse = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  await assert.rejects(
    malformedResponse.complete({
      messages: [{ role: "user", content: "Hi" }],
    }),
    (error) =>
      error instanceof NvidiaError && error.code === "INVALID_RESPONSE",
  );

  const malformedTool = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async () =>
      response({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "search_web", arguments: "not-json" },
          },
        ],
      }),
  });
  await assert.rejects(
    malformedTool.complete({
      messages: [{ role: "user", content: "Search" }],
      executeTool: async () => null,
    }),
    (error) =>
      error instanceof NvidiaError &&
      error.code === "INVALID_TOOL_ARGUMENTS" &&
      !error.message.includes("not-json"),
  );
});

test("bounds consecutive tool rounds", async () => {
  let fetched = 0;
  let executed = 0;
  const client = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async () => {
      fetched += 1;
      return response({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call-${fetched}`,
            type: "function",
            function: { name: "loop", arguments: "{}" },
          },
        ],
      });
    },
  });

  await assert.rejects(
    client.complete({
      messages: [{ role: "user", content: "Loop" }],
      maxToolRounds: 1,
      executeTool: async () => {
        executed += 1;
        return undefined;
      },
    }),
    (error) =>
      error instanceof NvidiaError && error.code === "MAX_TOOL_ROUNDS",
  );
  assert.equal(fetched, 2);
  assert.equal(executed, 1);
});

test("bounds total tool calls before executing an oversized batch", async () => {
  let executed = 0;
  const client = new NvidiaClient({
    apiKey: "key",
    fetchImpl: async () =>
      response({
        role: "assistant",
        content: null,
        tool_calls: [1, 2].map((number) => ({
          id: `call-${number}`,
          type: "function",
          function: { name: "tool", arguments: "{}" },
        })),
      }),
  });

  await assert.rejects(
    client.complete({
      messages: [{ role: "user", content: "Use tools" }],
      maxToolCalls: 1,
      executeTool: async () => {
        executed += 1;
      },
    }),
    (error) =>
      error instanceof NvidiaError && error.code === "MAX_TOOL_CALLS",
  );
  assert.equal(executed, 0);
});
