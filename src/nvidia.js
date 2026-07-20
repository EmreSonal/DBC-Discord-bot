export const NVIDIA_DEFAULT_MODEL = "moonshotai/kimi-k2.6";
export const NVIDIA_DEFAULT_FALLBACK_MODEL =
  "mistralai/mistral-small-4-119b-2603";
export const NVIDIA_DEFAULT_URL =
  "https://integrate.api.nvidia.com/v1/chat/completions";

const SAFE_ERRORS = {
  NOT_CONFIGURED: "AI is not configured.",
  INVALID_URL: "NVIDIA_API_URL must be a valid HTTPS URL.",
  CANCELLED: "The AI request was cancelled.",
  TIMEOUT: "The AI provider timed out. Try again.",
  NETWORK: "The AI provider could not be reached. Try again.",
  AUTH: "The AI provider rejected its credentials.",
  RATE_LIMIT: "The AI provider is rate limited. Try again shortly.",
  INVALID_INPUT: "The AI provider rejected invalid or unsupported input.",
  INPUT_TOO_LARGE: "The AI request is too large for the provider.",
  UNSUPPORTED_INPUT: "The AI provider does not support part of this request.",
  MODEL_UNAVAILABLE:
    "The configured AI model is unavailable to this NVIDIA account.",
  REQUEST_REJECTED: "The AI provider rejected the request.",
  PROVIDER_UNAVAILABLE: "The AI provider is temporarily unavailable.",
  PROVIDER_ERROR: "The AI provider failed to answer.",
  INVALID_RESPONSE: "The AI provider returned an invalid response.",
  INVALID_TOOL_ARGUMENTS: "The AI provider supplied invalid tool arguments.",
  TOOL_UNAVAILABLE: "The requested AI tool is unavailable.",
  TOOL_ERROR: "An AI tool failed.",
  TOOL_RESULT_INVALID: "An AI tool returned an invalid result.",
  MAX_TOOL_ROUNDS: "The AI used too many consecutive tool calls.",
  MAX_TOOL_CALLS: "The AI requested too many tools at once.",
};

export class NvidiaError extends Error {
  constructor(code, options = {}) {
    super(SAFE_ERRORS[code] ?? SAFE_ERRORS.PROVIDER_ERROR);
    this.name = "NvidiaError";
    this.code = code;
    if (options.status) this.status = options.status;
  }
}

function providerError(status) {
  if (status === 401 || status === 403) return new NvidiaError("AUTH", { status });
  if (status === 429) return new NvidiaError("RATE_LIMIT", { status });
  if (status === 404) return new NvidiaError("MODEL_UNAVAILABLE", { status });
  if (status === 400) return new NvidiaError("INVALID_INPUT", { status });
  if (status === 413) return new NvidiaError("INPUT_TOO_LARGE", { status });
  if (status === 415 || status === 422) {
    return new NvidiaError("UNSUPPORTED_INPUT", { status });
  }
  if (status === 408 || status === 504) {
    return new NvidiaError("TIMEOUT", { status });
  }
  if (status >= 500) {
    return new NvidiaError("PROVIDER_UNAVAILABLE", { status });
  }
  if (status >= 400) {
    return new NvidiaError("REQUEST_REJECTED", { status });
  }
  return new NvidiaError("PROVIDER_ERROR", { status });
}

function assistantMessage(payload) {
  const message = payload?.choices?.[0]?.message;
  if (!message || message.role !== "assistant") {
    throw new NvidiaError("INVALID_RESPONSE");
  }

  const toolCalls = message.tool_calls;
  if (toolCalls !== undefined && !Array.isArray(toolCalls)) {
    throw new NvidiaError("INVALID_RESPONSE");
  }

  if (!toolCalls?.length && typeof message.content !== "string") {
    throw new NvidiaError("INVALID_RESPONSE");
  }

  return message;
}

function parseToolCall(call) {
  const fn = call?.function;
  if (
    typeof call?.id !== "string" ||
    !call.id ||
    call.type !== "function" ||
    typeof fn?.name !== "string" ||
    !fn.name ||
    typeof fn.arguments !== "string"
  ) {
    throw new NvidiaError("INVALID_RESPONSE");
  }

  try {
    const args = JSON.parse(fn.arguments);
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error();
    }
    return { name: fn.name, arguments: args, id: call.id };
  } catch {
    throw new NvidiaError("INVALID_TOOL_ARGUMENTS");
  }
}

function toolContent(result) {
  if (typeof result === "string") return result;

  try {
    const content = JSON.stringify(result);
    if (content === undefined) return "null";
    return content;
  } catch {
    throw new NvidiaError("TOOL_RESULT_INVALID");
  }
}

function secureUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

export class NvidiaClient {
  constructor({
    apiKey,
    model = NVIDIA_DEFAULT_MODEL,
    fallbackModel = NVIDIA_DEFAULT_FALLBACK_MODEL,
    url = NVIDIA_DEFAULT_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = 60_000,
    maxTokens = 4_096,
    onFallback = () => {},
  } = {}) {
    this.apiKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.model = model;
    this.fallbackModel =
      typeof fallbackModel === "string" ? fallbackModel.trim() : "";
    this.activeModel = model;
    this.url = secureUrl(url);
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxTokens = maxTokens;
    this.onFallback = onFallback;
  }

  get enabled() {
    return Boolean(this.apiKey && this.url);
  }

  async request(messages, tools, signal, model = this.activeModel) {
    if (!this.url) throw new NvidiaError("INVALID_URL");
    if (typeof this.fetch !== "function") {
      throw new NvidiaError("NETWORK");
    }
    if (signal?.aborted) throw new NvidiaError("CANCELLED");

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const cancel = () => controller.abort();
    signal?.addEventListener?.("abort", cancel, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", cancel);
    };

    let response;
    try {
      response = await this.fetch(this.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          max_tokens: this.maxTokens,
          ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
        }),
        signal: controller.signal,
      });
    } catch {
      cleanup();
      throw new NvidiaError(
        timedOut ? "TIMEOUT" : signal?.aborted ? "CANCELLED" : "NETWORK",
      );
    }

    if (!response?.ok) {
      cleanup();
      try {
        await response?.body?.cancel?.();
      } catch {}
      throw providerError(response?.status);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new NvidiaError(
        timedOut
          ? "TIMEOUT"
          : signal?.aborted
            ? "CANCELLED"
            : "INVALID_RESPONSE",
      );
    } finally {
      cleanup();
    }
    return assistantMessage(payload);
  }

  async complete({
    messages,
    tools,
    executeTool,
    maxToolRounds = 4,
    maxToolCalls = 6,
    signal,
  } = {}) {
    if (!this.apiKey) throw new NvidiaError("NOT_CONFIGURED");
    if (!this.url) throw new NvidiaError("INVALID_URL");
    if (!Array.isArray(messages) || !messages.length) {
      throw new NvidiaError("REQUEST_REJECTED");
    }
    if (!Number.isInteger(maxToolRounds) || maxToolRounds < 0) {
      throw new NvidiaError("REQUEST_REJECTED");
    }
    if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0) {
      throw new NvidiaError("REQUEST_REJECTED");
    }

    const history = messages.map((message) => ({ ...message }));
    let toolRounds = 0;
    let toolCalls = 0;
    let model = this.activeModel;

    while (true) {
      if (signal?.aborted) throw new NvidiaError("CANCELLED");
      let assistant;
      try {
        assistant = await this.request(history, tools, signal, model);
      } catch (error) {
        if (
          error instanceof NvidiaError &&
          error.code === "MODEL_UNAVAILABLE" &&
          this.fallbackModel &&
          model !== this.fallbackModel
        ) {
          const previous = model;
          model = this.fallbackModel;
          this.activeModel = model;
          this.onFallback({ from: previous, to: model });
          continue;
        }
        throw error;
      }
      const calls = assistant.tool_calls ?? [];
      if (!calls.length) return assistant.content;
      if (toolRounds >= maxToolRounds) {
        throw new NvidiaError("MAX_TOOL_ROUNDS");
      }
      if (typeof executeTool !== "function") {
        throw new NvidiaError("TOOL_UNAVAILABLE");
      }
      if (toolCalls + calls.length > maxToolCalls) {
        throw new NvidiaError("MAX_TOOL_CALLS");
      }
      toolCalls += calls.length;

      history.push({
        role: "assistant",
        content: assistant.content ?? null,
        ...(assistant.reasoning_content !== undefined
          ? { reasoning_content: assistant.reasoning_content }
          : {}),
        tool_calls: calls,
      });

      for (const call of calls) {
        if (signal?.aborted) throw new NvidiaError("CANCELLED");
        const request = parseToolCall(call);
        let result;
        try {
          result = await executeTool(request);
        } catch {
          throw new NvidiaError("TOOL_ERROR");
        }
        history.push({
          role: "tool",
          tool_call_id: request.id,
          name: request.name,
          content: toolContent(result),
        });
      }
      toolRounds += 1;
    }
  }
}
