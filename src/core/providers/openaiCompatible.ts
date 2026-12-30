import { parseSSE } from './sse';
import { ProviderError, errorFromException, errorFromResponse, isRedirect, redirectError, withRetryAfter, type AuthSent } from './errors';
import { limitsFromLiteLlmInfo, limitsFromModelEntry, type ModelInfo, type ServerLimits } from './limits';
import { reasoningFields } from './reasoning';
import { carriesImages, type ChatProvider, type ChatRequest, type ProviderConfig, type ProviderEvent } from './types';

export interface OpenAICompatibleOptions {
  config: ProviderConfig;
  /** Lazily resolves the API key from secure storage. Never cached by the provider. */
  getApiKey: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

export async function providerHeaders(
  { config, getApiKey }: OpenAICompatibleOptions,
  json: boolean,
  accept = 'application/json, text/event-stream',
): Promise<{ headers: Record<string, string>; secret?: string; auth: AuthSent }> {
  const headers: Record<string, string> = { Accept: accept, ...config.headers };
  if (json) headers['Content-Type'] = 'application/json';
  const auth = config.auth ?? { type: 'bearer' };
  if (auth.type === 'none') return { headers, auth: { type: 'none', keySent: false } };
  const secret = await getApiKey();
  const header = auth.type === 'header' ? auth.headerName?.trim() || 'api-key' : 'Authorization';
  if (secret) headers[header] = auth.type === 'header' ? secret : `Bearer ${secret}`;
  return { headers, secret, auth: { type: auth.type, header, keySent: !!secret } };
}

/** Aborts when the external signal aborts or when no progress happens within `ms`. */
class Watchdog {
  readonly controller = new AbortController();
  timedOut = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onAbort = () => this.controller.abort();

  constructor(
    private readonly ms: number,
    private readonly external?: AbortSignal,
  ) {
    if (external?.aborted) this.controller.abort();
    external?.addEventListener('abort', this.onAbort, { once: true });
    this.reset();
  }
  get signal() {
    return this.controller.signal;
  }
  reset() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort();
    }, this.ms);
  }
  dispose() {
    clearTimeout(this.timer);
    this.external?.removeEventListener('abort', this.onAbort);
    this.controller.abort();
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null;

/**
 * Adapter for OpenAI-compatible Chat Completions servers (Ollama, LM Studio, vLLM, LiteLLM,
 * llama.cpp, LocalAI, enterprise gateways…). Assumes nothing beyond the core request shape and
 * tolerates the common deviations; see docs/ARCHITECTURE.md §4.
 */
export class OpenAICompatibleProvider implements ChatProvider {
  readonly id: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.id = options.config.id;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private url(path: string): string {
    return this.options.config.baseUrl.trim().replace(/\/+$/, '') + path;
  }

  private get timeoutMs(): number {
    return Math.max(5, this.options.config.timeoutSeconds ?? 300) * 1000;
  }

  private async headers(json: boolean): Promise<{ headers: Record<string, string>; secret?: string; auth: AuthSent }> {
    return providerHeaders(this.options, json);
  }

  /** GET `path` and parse JSON, with the same headers, timeout, redirect policy and error mapping as every request. */
  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const url = this.url(path);
    const watchdog = new Watchdog(Math.min(this.timeoutMs, 30_000), signal);
    let secret: string | undefined;
    try {
      const h = await this.headers(false);
      secret = h.secret;
      const res = await this.fetchImpl(url, { headers: h.headers, signal: watchdog.signal, redirect: 'manual' });
      if (isRedirect(res.status)) throw redirectError(res.status, res.headers.get('location'), url);
      const text = await res.text();
      if (!res.ok) throw errorFromResponse(res.status, text, { url, secrets: [secret], auth: h.auth });
      try {
        return JSON.parse(text);
      } catch {
        throw new ProviderError('invalid_response', `The ${path} response is not valid JSON.`);
      }
    } catch (e) {
      throw errorFromException(e, { url, timedOut: watchdog.timedOut, secrets: [secret] });
    } finally {
      watchdog.dispose();
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.modelEntries(signal)).map((m) => m.id);
  }

  /**
   * The server's models with the limits it declares (see limitsFromModelEntry). When `/models` declares none, asks
   * LiteLLM's `/model/info` once; any failure there is ignored, since most servers do not have it.
   */
  async listModelInfo(signal?: AbortSignal): Promise<ModelInfo[]> {
    const models = await this.modelEntries(signal);
    if (models.some((m) => m.contextWindow || m.maxOutputTokens)) return models;
    let info: Map<string, ServerLimits>;
    try {
      info = limitsFromLiteLlmInfo(await this.getJson('/model/info', signal));
    } catch {
      return models;
    }
    return models.map((m) => ({ ...m, ...info.get(m.id) }));
  }

  private async modelEntries(signal?: AbortSignal): Promise<ModelInfo[]> {
    const json = await this.getJson('/models', signal);
    const list = isObj(json) && Array.isArray(json.data) ? json.data : isObj(json) && Array.isArray(json.models) ? json.models : Array.isArray(json) ? json : null;
    if (!list) throw new ProviderError('invalid_response', 'The /models response has no model list.');
    const byId = new Map<string, ModelInfo>();
    for (const m of list as unknown[]) {
      const id = typeof m === 'string' ? m : isObj(m) ? (m.id ?? m.name ?? m.model) : undefined;
      if (typeof id === 'string' && id.length > 0 && !byId.has(id)) byId.set(id, { id, ...limitsFromModelEntry(m) });
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async *streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const url = this.url('/chat/completions');
    const toolsSent = !!request.tools?.length;
    const imagesSent = carriesImages(request.messages);
    const watchdog = new Watchdog(this.timeoutMs, signal);
    let secret: string | undefined;
    try {
      const h = await this.headers(true);
      secret = h.secret;
      const { sessionHeader } = this.options.config;
      if (sessionHeader && request.sessionId) h.headers[sessionHeader] = request.sessionId;
      // Only fields that virtually every compatible server accepts: several reject unknown parameters, so tool_choice
      // and parallel_tool_calls are omitted on purpose. Options a server may refuse are sent when the caller asks for
      // them; the agent then learns from a refusal (see AgentRunner.refusedOption).
      const body: Json = { model: request.model, messages: request.messages, stream: true };
      if (toolsSent) body.tools = request.tools;
      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.maxTokens) body.max_tokens = request.maxTokens;
      if (request.tokenCounts) body.stream_options = { include_usage: true };
      if (request.reasoning) Object.assign(body, reasoningFields(request.reasoning));

      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify(body),
        signal: watchdog.signal,
        // Never forward credentials or code to an address the user did not configure (see redirectError).
        redirect: 'manual',
      });
      if (isRedirect(res.status)) throw redirectError(res.status, res.headers.get('location'), url);
      if (!res.ok) {
        const error = errorFromResponse(res.status, await res.text(), { url, toolsSent, imagesSent, secrets: [secret], auth: h.auth });
        throw withRetryAfter(error, res.headers.get('retry-after'));
      }
      watchdog.reset();

      const contentType = res.headers.get('content-type') ?? '';
      const ctx = { url, toolsSent, secrets: [secret] };
      if (contentType.includes('text/event-stream') && res.body) {
        let sawData = false;
        for await (const data of parseSSE(res.body)) {
          watchdog.reset();
          const payload = data.trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            yield { type: 'finish', reason: null };
            break;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue; // tolerate keep-alive or junk lines
          }
          sawData = true;
          yield* mapChunk(chunk, ctx);
        }
        if (!sawData) throw new ProviderError('invalid_response', 'The server returned an empty stream.');
        return;
      }

      // Non-streaming fallback: the server ignored stream:true (or mislabelled an SSE body).
      const text = await res.text();
      if (text.trimStart().startsWith('data:')) {
        for (const line of text.split(/\r?\n/)) {
          const payload = line.startsWith('data:') ? line.slice(5).trim() : '';
          if (payload === '[DONE]') yield { type: 'finish', reason: null };
          if (!payload || payload === '[DONE]') continue;
          try {
            yield* mapChunk(JSON.parse(payload), ctx);
          } catch (e) {
            if (e instanceof ProviderError) throw e;
          }
        }
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderError('invalid_response', 'The server response is neither an event stream nor JSON.');
      }
      yield* mapChunk(json, ctx);
    } catch (e) {
      throw errorFromException(e, { url, toolsSent, timedOut: watchdog.timedOut, secrets: [secret] });
    } finally {
      watchdog.dispose();
    }
  }
}

function* mapChunk(chunk: unknown, ctx: { url: string; toolsSent: boolean; secrets: (string | undefined)[] }): Generator<ProviderEvent> {
  if (!isObj(chunk)) return;
  if (chunk.error) {
    const status = isObj(chunk.error) && typeof chunk.error.code === 'number' ? chunk.error.code : 500;
    throw errorFromResponse(status, JSON.stringify(chunk), ctx);
  }
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const choice = choices[0];
  if (isObj(choice)) {
    const delta = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : {};
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning };
    if (typeof delta.content === 'string' && delta.content) yield { type: 'text', text: delta.content };
    if (Array.isArray(delta.tool_calls)) {
      for (const [i, tc] of delta.tool_calls.entries()) {
        if (!isObj(tc)) continue;
        const fn = isObj(tc.function) ? tc.function : {};
        const args = fn.arguments;
        yield {
          type: 'tool_call_delta',
          index: typeof tc.index === 'number' ? tc.index : i,
          id: typeof tc.id === 'string' && tc.id ? tc.id : undefined,
          name: typeof fn.name === 'string' && fn.name ? fn.name : undefined,
          argumentsDelta: typeof args === 'string' ? args : args != null ? JSON.stringify(args) : undefined,
        };
      }
    } else if (isObj(delta.function_call)) {
      const fc = delta.function_call;
      yield {
        type: 'tool_call_delta',
        index: 0,
        name: typeof fc.name === 'string' ? fc.name : undefined,
        argumentsDelta: typeof fc.arguments === 'string' ? fc.arguments : undefined,
      };
    }
    if (typeof choice.finish_reason === 'string') yield { type: 'finish', reason: choice.finish_reason };
  }
  if (isObj(chunk.usage)) {
    const u = chunk.usage;
    const count = (v: unknown) => (typeof v === 'number' ? v : undefined);
    const cachedTokens =
      count(isObj(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : undefined) ??
      count(u.prompt_cache_hit_tokens);
    yield {
      type: 'usage',
      promptTokens: count(u.prompt_tokens),
      completionTokens: count(u.completion_tokens),
      ...(cachedTokens === undefined ? {} : { cachedTokens }),
    };
  }
}

