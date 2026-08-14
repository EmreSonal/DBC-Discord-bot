export const OPENROUTER_DEFAULT_MODEL = 'google/gemini-3.7-flash';
export const OPENROUTER_DEFAULT_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_MAX_TOKENS = 4_096;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MODELS_CACHE_TTL_MS = 5 * 60_000;

const SAFE_ERRORS = {
  NOT_CONFIGURED: 'LLM is not configured.',
  INVALID_URL: 'OPENROUTER_BASE_URL must be a valid HTTPS URL.',
  CANCELLED: 'The LLM request was cancelled.',
  TIMEOUT: 'The LLM provider timed out. Try again.',
  NETWORK: 'The LLM provider could not be reached. Try again.',
  AUTH: 'The LLM provider rejected its credentials.',
  RATE_LIMIT: 'The LLM provider is rate limited. Try again shortly.',
  INVALID_INPUT: 'The LLM provider rejected invalid or unsupported input.',
  INPUT_TOO_LARGE: 'The LLM request is too large for the provider.',
  UNSUPPORTED_INPUT: 'The LLM provider does not support part of this request.',
  MODEL_UNAVAILABLE: 'The configured LLM model is unavailable to this account.',
  REQUEST_REJECTED: 'The LLM provider rejected the request.',
  PROVIDER_UNAVAILABLE: 'The LLM provider is temporarily unavailable.',
  PROVIDER_ERROR: 'The LLM provider failed to answer.',
  INVALID_RESPONSE: 'The LLM provider returned an invalid response.',
  INVALID_TOOL_ARGUMENTS: 'The LLM provider supplied invalid tool arguments.',
  TOOL_UNAVAILABLE: 'The requested tool is unavailable.',
  TOOL_ERROR: 'A tool failed.',
  TOOL_RESULT_INVALID: 'A tool returned an invalid result.',
  MAX_TOOL_ROUNDS: 'The LLM used too many consecutive tool calls.',
  MAX_TOOL_CALLS: 'The LLM requested too many tools at once.',
};

export class OpenRouterError extends Error {
  constructor(code, options = {}) {
    super(SAFE_ERRORS[code] ?? SAFE_ERRORS.PROVIDER_ERROR);
    this.name = 'OpenRouterError';
    this.code = code;
    if (options.status) this.status = options.status;
  }
}

function providerError(status) {
  if (status === 401 || status === 403) {
    return new OpenRouterError('AUTH', { status });
  }
  if (status === 429) return new OpenRouterError('RATE_LIMIT', { status });
  if (status === 404) return new OpenRouterError('MODEL_UNAVAILABLE', { status });
  if (status === 400) return new OpenRouterError('INVALID_INPUT', { status });
  if (status === 413) return new OpenRouterError('INPUT_TOO_LARGE', { status });
  if (status === 415 || status === 422) {
    return new OpenRouterError('UNSUPPORTED_INPUT', { status });
  }
  if (status === 408 || status === 504) {
    return new OpenRouterError('TIMEOUT', { status });
  }
  if (status >= 500) {
    return new OpenRouterError('PROVIDER_UNAVAILABLE', { status });
  }
  if (status >= 400) {
    return new OpenRouterError('REQUEST_REJECTED', { status });
  }
  return new OpenRouterError('PROVIDER_ERROR', { status });
}

function assistantMessage(payload) {
  const message = payload?.choices?.[0]?.message;
  if (!message || message.role !== 'assistant') {
    throw new OpenRouterError('INVALID_RESPONSE');
  }

  const toolCalls = message.tool_calls;
  if (toolCalls !== undefined && !Array.isArray(toolCalls)) {
    throw new OpenRouterError('INVALID_RESPONSE');
  }

  if (!toolCalls?.length && typeof message.content !== 'string') {
    throw new OpenRouterError('INVALID_RESPONSE');
  }

  return message;
}

export function parseToolCall(call) {
  const fn = call?.function;
  if (
    typeof call?.id !== 'string' ||
    !call.id ||
    call.type !== 'function' ||
    typeof fn?.name !== 'string' ||
    !fn.name ||
    typeof fn.arguments !== 'string'
  ) {
    throw new OpenRouterError('INVALID_RESPONSE');
  }

  try {
    const args = JSON.parse(fn.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error();
    }
    return { name: fn.name, arguments: args, id: call.id };
  } catch {
    throw new OpenRouterError('INVALID_TOOL_ARGUMENTS');
  }
}

export function toolContent(result) {
  if (typeof result === 'string') return result;

  try {
    const content = JSON.stringify(result);
    if (content === undefined) return 'null';
    return content;
  } catch {
    throw new OpenRouterError('TOOL_RESULT_INVALID');
  }
}

export function secureUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
}

function mapModels(data) {
  const list = data?.data;
  if (!Array.isArray(list)) {
    throw new OpenRouterError('INVALID_RESPONSE');
  }
  const chatModels = [];
  for (const model of list) {
    if (!model || typeof model.id !== 'string') continue;
    const modalities = Array.isArray(model.architecture?.input_modalities)
      ? model.architecture.input_modalities
      : [];
    const modality = String(model.architecture?.modality ?? '');
    // Keep text-output chat models (exclude embeddings and non-text outputs).
    if (!modality.endsWith('->text') || !modalities.includes('text')) continue;
    chatModels.push({
      id: model.id,
      name: model.name ?? model.id,
      contextLength: Number.isFinite(model.context_length)
        ? model.context_length
        : null,
      maxOutputTokens:
        model.top_provider?.max_completion_tokens ?? null,
      modalities,
      isMultimodal: modalities.includes('image'),
      pricingPrompt: model.pricing?.prompt ?? null,
      pricingCompletion: model.pricing?.completion ?? null,
    });
  }
  chatModels.sort((left, right) => left.id.localeCompare(right.id));
  return chatModels;
}

export class OpenRouterClient {
  #modelsCache = null;
  #modelsCacheAt = 0;

  constructor({
    apiKey,
    model = OPENROUTER_DEFAULT_MODEL,
    url = OPENROUTER_DEFAULT_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxTokens = DEFAULT_MAX_TOKENS,
    httpReferer = '',
    appTitle = 'DeathByBot-LLMBeta',
    modelsCacheTtlMs = MODELS_CACHE_TTL_MS,
  } = {}) {
    this.apiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    this.model = typeof model === 'string' && model.trim()
      ? model.trim()
      : OPENROUTER_DEFAULT_MODEL;
    this.url = secureUrl(url);
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxTokens = maxTokens;
    this.httpReferer = typeof httpReferer === 'string' ? httpReferer.trim() : '';
    this.appTitle = typeof appTitle === 'string' ? appTitle.trim() : '';
    this.modelsCacheTtlMs = modelsCacheTtlMs;
  }

  get enabled() {
    return Boolean(this.apiKey && this.url);
  }

  get supportsImages() {
    // The default model is multimodal; callers that need per-model modality
    // should use listModels()/modelInfo() instead. This is a convenience.
    return true;
  }

  headers() {
    const headers = {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/json',
    };
    if (this.httpReferer) headers['http-referer'] = this.httpReferer;
    if (this.appTitle) headers['x-title'] = this.appTitle;
    return headers;
  }

  async request(messages, tools, signal, model = this.model) {
    if (!this.url) throw new OpenRouterError('INVALID_URL');
    if (typeof this.fetch !== 'function') {
      throw new OpenRouterError('NETWORK');
    }
    if (signal?.aborted) throw new OpenRouterError('CANCELLED');

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const cancel = () => controller.abort();
    signal?.addEventListener?.('abort', cancel, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', cancel);
    };

    let response;
    try {
      response = await this.fetch(`${this.url}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          max_tokens: this.maxTokens,
          ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
        }),
        signal: controller.signal,
      });
    } catch {
      cleanup();
      throw new OpenRouterError(
        timedOut ? 'TIMEOUT' : signal?.aborted ? 'CANCELLED' : 'NETWORK',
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
      throw new OpenRouterError(
        timedOut
          ? 'TIMEOUT'
          : signal?.aborted
            ? 'CANCELLED'
            : 'INVALID_RESPONSE',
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
    model = this.model,
  } = {}) {
    if (!this.apiKey) throw new OpenRouterError('NOT_CONFIGURED');
    if (!this.url) throw new OpenRouterError('INVALID_URL');
    if (!Array.isArray(messages) || !messages.length) {
      throw new OpenRouterError('REQUEST_REJECTED');
    }
    if (!Number.isInteger(maxToolRounds) || maxToolRounds < 0) {
      throw new OpenRouterError('REQUEST_REJECTED');
    }
    if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0) {
      throw new OpenRouterError('REQUEST_REJECTED');
    }

    const history = messages.map((message) => ({ ...message }));
    let toolRounds = 0;
    let toolCalls = 0;

    while (true) {
      if (signal?.aborted) throw new OpenRouterError('CANCELLED');
      const assistant = await this.request(history, tools, signal, model);
      const calls = assistant.tool_calls ?? [];
      if (!calls.length) return assistant.content;
      if (toolRounds >= maxToolRounds) {
        throw new OpenRouterError('MAX_TOOL_ROUNDS');
      }
      if (typeof executeTool !== 'function') {
        throw new OpenRouterError('TOOL_UNAVAILABLE');
      }
      if (toolCalls + calls.length > maxToolCalls) {
        throw new OpenRouterError('MAX_TOOL_CALLS');
      }
      toolCalls += calls.length;

      history.push({
        role: 'assistant',
        content: assistant.content ?? null,
        tool_calls: calls,
      });

      for (const call of calls) {
        if (signal?.aborted) throw new OpenRouterError('CANCELLED');
        const request = parseToolCall(call);
        let result;
        try {
          result = await executeTool(request);
        } catch {
          throw new OpenRouterError('TOOL_ERROR');
        }
        history.push({
          role: 'tool',
          tool_call_id: request.id,
          name: request.name,
          content: toolContent(result),
        });
      }
      toolRounds += 1;
    }
  }

  async listModels({ signal, force = false } = {}) {
    if (!this.url) throw new OpenRouterError('INVALID_URL');
    if (typeof this.fetch !== 'function') {
      throw new OpenRouterError('NETWORK');
    }
    const now = Date.now();
    if (
      !force &&
      this.#modelsCache &&
      now - this.#modelsCacheAt < this.modelsCacheTtlMs
    ) {
      return this.#modelsCache;
    }
    if (signal?.aborted) throw new OpenRouterError('CANCELLED');

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const cancel = () => controller.abort();
    signal?.addEventListener?.('abort', cancel, { once: true });

    let response;
    try {
      response = await this.fetch(`${this.url}/models`, {
        method: 'GET',
        headers: this.headers(),
        signal: controller.signal,
      });
    } catch {
      throw new OpenRouterError(
        timedOut ? 'TIMEOUT' : signal?.aborted ? 'CANCELLED' : 'NETWORK',
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', cancel);
    }

    if (!response?.ok) {
      try {
        await response?.body?.cancel?.();
      } catch {}
      throw providerError(response?.status);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new OpenRouterError('INVALID_RESPONSE');
    }

    const models = mapModels(payload);
    this.#modelsCache = models;
    this.#modelsCacheAt = now;
    return models;
  }

  async modelInfo(slug, { signal } = {}) {
    const models = await this.listModels({ signal });
    return models.find((model) => model.id === slug) || null;
  }
}
