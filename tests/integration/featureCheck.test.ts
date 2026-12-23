/** "Check features" against real HTTP servers that behave differently (plan 2.5). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type * as http from 'node:http';
import { checkFeatures } from '../../src/core/providers/features';
import { OpenAICompatibleProvider } from '../../src/core/providers/openaiCompatible';
import type { ModelConfig } from '../../src/core/providers/types';
import { FEATURE_REQUESTS, type FeatureResult } from '../../src/shared/features';
import { delta, MockOpenAIServer, sse, type RecordedRequest } from '../fixtures/mockOpenAIServer';

const server = new MockOpenAIServer();
beforeEach(async () => {
  server.requests = [];
  await server.start();
});
afterEach(() => server.stop());

async function check(model: ModelConfig = { id: 'm' }) {
  const results: FeatureResult[] = [];
  const provider = new OpenAICompatibleProvider({
    config: { id: 'p', name: 'P', baseUrl: server.baseUrl, auth: { type: 'none' }, sessionHeader: 'X-Session-Id' },
    getApiKey: async () => undefined,
  });
  const lesson = await checkFeatures(provider, model, {
    signal: new AbortController().signal,
    nonce: 'n1',
    now: () => performance.now(),
    onResult: (r) => results.push(r),
  });
  return { lesson, results, states: Object.fromEntries(results.map((r) => [r.id, r.state])) };
}

const text = (req: RecordedRequest) => JSON.stringify(req.body!.messages);
const usage = (cached?: number) => ({
  choices: [],
  usage: { prompt_tokens: 6100, completion_tokens: 2, ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) },
});
const refuse = (res: http.ServerResponse, message: string) => res.writeHead(400).end(JSON.stringify({ error: { message } }));

describe('Check features', () => {
  it('finds everything on a capable server, with one request for each thing it says it sends', async () => {
    let long = 0;
    server.handler = (req, res) => {
      const thinks = (req.body!.chat_template_kwargs as { enable_thinking?: boolean } | undefined)?.enable_thinking !== false;
      const reasoning = thinks ? [delta({ reasoning_content: 'Hmm.' })] : [];
      if (req.body!.tools) return sse(res, [...reasoning, delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'get_weather', arguments: '{}' } }] }, 'tool_calls')]);
      if (text(req).includes('image_url')) return sse(res, [...reasoning, delta({ content: 'Red.' }, 'stop')]);
      const cached = text(req).length > 5000 ? (long++ ? 6016 : 0) : undefined;
      return sse(res, [...reasoning, delta({ content: 'OK' }, 'stop'), usage(cached)]);
    };
    const r = await check();
    expect(r.states).toEqual({ tools: 'yes', tokenCounts: 'yes', cache: 'yes', reasoning: 'yes', images: 'yes' });
    expect(r.results.find((x) => x.id === 'cache')!.detail).toContain('6,016 of 6,100 tokens reused');
    expect(r.lesson).toMatchObject({ toolMode: 'native', tokenCounts: undefined, vision: undefined });
    expect(server.requests).toHaveLength(FEATURE_REQUESTS);
    // The size announced to the user, by Sovran's own estimate of prose (4 characters per token or more).
    expect(text(server.requests[2]!).length / 4.5).toBeGreaterThan(5500);
    expect(text(server.requests[2]!).length / 4.5).toBeLessThan(6500);
    expect(server.requests.every((q) => q.headers['x-session-id'] === 'n1')).toBe(true);
  });

  it('says what is missing on a strict one, and remembers it', async () => {
    server.handler = (req, res) => {
      if (req.body!.tools) return refuse(res, '"auto" tool choice requires --enable-auto-tool-choice');
      if (req.body!.stream_options) return refuse(res, 'Unknown parameter: stream_options');
      if (req.body!.chat_template_kwargs) return refuse(res, 'Unknown parameter: chat_template_kwargs');
      if (text(req).includes('image_url')) return refuse(res, 'this-model is not a multimodal model');
      return sse(res, [delta({ content: 'OK' }, 'stop')]);
    };
    const r = await check({ id: 'm', reasoning: { control: 'chat-template' } });
    expect(r.states).toEqual({ tools: 'no', tokenCounts: 'no', cache: 'unknown', reasoning: 'no', images: 'no' });
    expect(r.lesson).toEqual({ toolMode: 'prompted', vision: false, reasoningRefused: 'chat-template' });
    expect(r.results.find((x) => x.id === 'cache')!.advice).toContain('--enable-prompt-tokens-details');
  });

  it('judges the cache by the time when the server does not count', async () => {
    let long = 0;
    server.handler = (req, res) => {
      const wait = text(req).length > 5000 && !long++ ? 700 : 0;
      setTimeout(() => sse(res, [delta({ content: 'OK' }, 'stop')]), wait);
    };
    const r = await check();
    expect(r.results.find((x) => x.id === 'cache')).toMatchObject({ state: 'yes', detail: expect.stringContaining('Judging by the time') });
    // Accepted without effect: not a promise.
    expect(r.states).toMatchObject({ tools: 'unknown', tokenCounts: 'no', reasoning: 'unknown', images: 'unknown' });
  });

  it('stops at once when the server cannot be used', async () => {
    server.handler = (_req, res) => res.writeHead(401).end('{"error":{"message":"bad key"}}');
    await expect(check()).rejects.toMatchObject({ kind: 'auth' });
    expect(server.requests).toHaveLength(1);
  });
});
