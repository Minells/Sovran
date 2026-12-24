/** Request fields only some servers accept: they are tried, a refusal is remembered, and the chat goes on (ADR-042). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type * as http from 'node:http';
import { AgentRunner, type RunOptions } from '../../src/core/agent/agentRunner';
import type { AgentEvent } from '../../src/core/agent/events';
import { nullLogger } from '../../src/core/ports';
import { MemoryCapabilityStore } from '../../src/core/providers/capabilities';
import { OpenAICompatibleProvider } from '../../src/core/providers/openaiCompatible';
import type { Session } from '../../src/core/sessions/model';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { FakeProcess, MemoryWorkspace, ScriptedApprovals } from '../fixtures/fakes';
import { delta, MockOpenAIServer, sse, type RecordedRequest } from '../fixtures/mockOpenAIServer';

const server = new MockOpenAIServer();
beforeEach(async () => {
  server.requests = [];
  await server.start();
});
afterEach(() => server.stop());

const refuse = (res: http.ServerResponse, message: string, status = 400) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message } }));
const usage = (u: Record<string, unknown>) => ({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, ...u } });
const answer = (res: http.ServerResponse, u: Record<string, unknown> = {}) => sse(res, [delta({ content: 'ok' }, 'stop'), usage(u)]);

function setup(model: RunOptions['model'] = { id: 'm' }) {
  const capabilities = new MemoryCapabilityStore();
  const session: Session = { id: 's', title: 't', createdAt: 0, updatedAt: 0, mode: 'act', messages: [] };
  const events: AgentEvent[] = [];
  let n = 0;
  const ask = (content = 'go') => {
    session.messages.push({ role: 'user', id: `u${++n}`, content, createdAt: 0 });
    return new AgentRunner({
      provider: new OpenAICompatibleProvider({
        config: { id: 'p', name: 'P', baseUrl: server.baseUrl, auth: { type: 'none' } },
        getApiKey: async () => undefined,
      }),
      registry: createBuiltinRegistry(),
      workspace: new MemoryWorkspace({ 'a.ts': 'x' }),
      process: new FakeProcess(),
      approvals: new ScriptedApprovals(),
      capabilities,
      logger: nullLogger,
      newId: () => `id${++n}`,
      sleep: async () => undefined,
    }).run({
      session,
      providerId: 'p',
      model,
      mode: 'act',
      settings: {
        maxIterations: 10,
        policy: { approvalMode: 'ask', allowedCommands: [], protectedPaths: [] },
        tools: { terminalTimeoutMs: 1000, maxToolResultChars: 20_000, protectedPaths: [] },
        defaultContextWindow: 32_768,
        defaultMaxOutputTokens: 4096,
      },
      grants: { edits: false },
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
    });
  };
  return { capabilities, session, events, ask };
}
const bodies = () => server.requests.map((r: RecordedRequest) => r.body!);
const notices = (events: AgentEvent[]) => events.filter((e) => e.type === 'notice');

describe('token counts', () => {
  it.each([
    [{ prompt_tokens_details: { cached_tokens: 880 } }, 880],
    [{ prompt_cache_hit_tokens: 640 }, 640],
    [{ prompt_tokens_details: null }, undefined],
  ])('are asked for, with the part reused from the cache: %j', async (extra, cachedTokens) => {
    server.handler = (_req, res) => answer(res, extra);
    const t = setup();
    expect((await t.ask()).reason).toBe('completed');
    expect(bodies()[0]!.stream_options).toEqual({ include_usage: true });
    const event = t.events.find((e) => e.type === 'usage');
    expect(event).toMatchObject({ promptTokens: 1000, completionTokens: 20 });
    expect(event && 'cachedTokens' in event ? event.cachedTokens : undefined).toBe(cachedTokens);
  });

  it.each([
    [400, 'Unknown parameter: stream_options'],
    [422, 'Extra inputs are not permitted'],
  ])('are not asked for again after HTTP %d "%s"', async (status, message) => {
    server.handler = (req, res) => (req.body?.stream_options ? refuse(res, message, status) : answer(res));
    const t = setup();
    expect((await t.ask()).reason).toBe('completed');
    expect((await t.ask()).reason).toBe('completed');
    expect(bodies().map((b) => !!b.stream_options)).toEqual([true, false, false]);
    expect(t.capabilities.get('p/m')).toMatchObject({ tokenCounts: false });
    expect(notices(t.events)).toEqual([]);
    expect(t.session.messages.some((m) => m.role === 'assistant' && m.error)).toBe(false);
  });

  it('are not blamed for a request that is wrong anyway', async () => {
    server.handler = (_req, res) => refuse(res, 'Invalid request');
    const t = setup();
    expect(await t.ask()).toMatchObject({ reason: 'error', error: { kind: 'bad_request' } });
    expect(bodies()).toHaveLength(2);
    expect(t.capabilities.get('p/m')).toBeUndefined();
  });

  it('keep the measured size of the text for the next message only with a large window', async () => {
    server.handler = (_req, res) => answer(res, { prompt_tokens: 40_000 });
    const sizes = async (contextWindow: number) => {
      const t = setup({ id: 'm', contextWindow });
      await t.ask('x'.repeat(70_000));
      await t.ask();
      return t.events.flatMap((e) => (e.type === 'context' ? [e.estimatedTokens] : []));
    };
    const [first, second] = await sizes(530_000);
    expect(second).toBeGreaterThan(first! * 1.1);
    const [small, again] = await sizes(65_536);
    expect(again).toBeLessThan(small! * 1.01);
  });
});

describe('the reasoning option', () => {
  const reasoning = { control: 'chat-template', effort: 'high', preserve: true } as const;
  const thinking = (res: http.ServerResponse) =>
    sse(res, [
      delta({ reasoning_content: 'I should read a.ts.' }),
      delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }, 'tool_calls'),
    ]);

  it('sends nothing about reasoning unless it is set', async () => {
    server.handler = (_req, res) => (server.requests.length === 1 ? thinking(res) : answer(res));
    await setup().ask();
    expect(JSON.stringify(bodies())).not.toMatch(/chat_template_kwargs|reasoning/);
  });

  it('controls the template and gives the model its own reasoning back', async () => {
    server.handler = (_req, res) => (server.requests.length === 1 ? thinking(res) : answer(res));
    const t = setup({ id: 'm', reasoning });
    await t.ask();
    const [first, second] = bodies();
    expect(first!.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: 'high', clear_thinking: false });
    const sent = (second!.messages as Record<string, unknown>[]).find((m) => m.role === 'assistant');
    expect(sent).toMatchObject({ reasoning_content: 'I should read a.ts.', reasoning: 'I should read a.ts.' });

    // Another model wrote it: it is not sent.
    for (const m of t.session.messages) if (m.role === 'assistant') m.model = { providerId: 'p', modelId: 'other' };
    await t.ask();
    expect(JSON.stringify(bodies().at(-1)!.messages)).not.toContain('I should read');
  });

  it.each([
    [{ control: 'chat-template', effort: 'off' } as const, { chat_template_kwargs: { enable_thinking: false } }],
    [{ control: 'openai', effort: 'low', preserve: true } as const, { reasoning_effort: 'low' }],
  ])('maps %j', async (option, fields) => {
    server.handler = (_req, res) => answer(res);
    await setup({ id: 'm', reasoning: option }).ask();
    expect(bodies()[0]).toMatchObject(fields);
  });

  it('is left out after a refusal, which is said once, and tried again with the other control', async () => {
    server.handler = (req, res) => (req.body?.chat_template_kwargs ? refuse(res, 'Unrecognized request argument supplied: chat_template_kwargs') : answer(res));
    const t = setup({ id: 'm', reasoning });
    expect((await t.ask()).reason).toBe('completed');
    await t.ask();
    expect(bodies().map((b) => !!b.chat_template_kwargs)).toEqual([true, false, false]);
    expect(notices(t.events)).toHaveLength(1);
    expect(t.capabilities.get('p/m')).toMatchObject({ reasoningRefused: 'chat-template' });
    expect(t.capabilities.get('p/m')).not.toHaveProperty('tokenCounts');
  });

  it('is found by elimination when the server does not name the field', async () => {
    server.handler = (req, res) => (req.body?.chat_template_kwargs ? refuse(res, 'Bad request') : answer(res));
    const t = setup({ id: 'm', reasoning });
    expect((await t.ask()).reason).toBe('completed');
    expect(bodies()).toHaveLength(3);
    expect(t.capabilities.get('p/m')).toMatchObject({ reasoningRefused: 'chat-template' });
    expect(t.capabilities.get('p/m')).not.toHaveProperty('tokenCounts');
  });
});
