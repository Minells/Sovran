/** Large windows: the conversation is summarized before anything is left out, also inside one long request (ADR-040). */
import { describe, expect, it } from 'vitest';
import { AgentRunner, type AgentSettings, type RunOptions } from '../../src/core/agent/agentRunner';
import type { AgentEvent } from '../../src/core/agent/events';
import { CHAT_SUMMARY_OPENING, DETAILED_SUMMARY_SYSTEM_PROMPT, planRecentCompaction, renderForSummary, summarize } from '../../src/core/context/compaction';
import { buildContext } from '../../src/core/context/contextManager';
import { scaleAgentSettings, summaryLimits } from '../../src/core/context/scaling';
import { MemoryCapabilityStore } from '../../src/core/providers/capabilities';
import { ProviderError } from '../../src/core/providers/errors';
import type { ChatProvider, ChatRequest, ProviderEvent } from '../../src/core/providers/types';
import {
  dropLostCompaction,
  messagesForModel,
  setCompaction,
  type Session,
  type SessionMessage,
} from '../../src/core/sessions/model';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { nullLogger } from '../../src/core/ports';
import { FakeProcess, MemoryWorkspace, ScriptedApprovals, ScriptedProvider, call, text } from '../fixtures/fakes';

const REMOVED = '[Earlier tool output removed';
const LARGE = 530_000;

const user = (id: string, content = 'please change the billing flow'): SessionMessage => ({ role: 'user', id, content, createdAt: 0 });
const step = (id: string, result: string, name = 'read_file', args = '{"path":"a.ts"}'): SessionMessage[] => [
  { role: 'assistant', id: `a-${id}`, content: 'Next I check this.', createdAt: 0, toolCalls: [{ id, name, arguments: args }] },
  { role: 'tool', id: `t-${id}`, toolCallId: id, toolName: name, status: 'success', content: result, createdAt: 0 },
];

const inChat = (r: ChatRequest) => String(r.messages.at(-1)?.content).includes(CHAT_SUMMARY_OPENING);
const fromTranscript = (r: ChatRequest) => String(r.messages[0]?.content).startsWith('You compress');

/** Answers the main requests with `reply` and the summary requests with `summary`. */
class Model implements ChatProvider {
  readonly id = 'p';
  main: ChatRequest[] = [];
  summaries: ChatRequest[] = [];
  constructor(
    private readonly reply: (n: number) => ProviderEvent[],
    private readonly summary: (n: number) => ProviderEvent[] = () => [text('## Goal and constraints\nBilling.')],
  ) {}
  async listModels() {
    return [];
  }
  async *streamChat(r: ChatRequest): AsyncGenerator<ProviderEvent> {
    const isSummary = inChat(r) || fromTranscript(r);
    const list = isSummary ? this.summaries : this.main;
    list.push(structuredClone(r));
    yield* (isSummary ? this.summary : this.reply)(list.length - 1);
  }
}

function setup(provider: Model, messages: SessionMessage[], opts: { window?: number; files?: Record<string, string>; compactAt?: number; process?: FakeProcess } = {}) {
  const window = opts.window ?? LARGE;
  let n = 0;
  const runner = new AgentRunner({
    provider,
    registry: createBuiltinRegistry(),
    workspace: new MemoryWorkspace(opts.files ?? {}),
    process: opts.process ?? new FakeProcess(),
    approvals: new ScriptedApprovals(),
    capabilities: new MemoryCapabilityStore(),
    logger: nullLogger,
    newId: () => `id${++n}`,
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
  });
  const session: Session = { id: 's', title: 't', createdAt: 0, updatedAt: 0, mode: 'act', messages };
  const events: AgentEvent[] = [];
  const settings: AgentSettings = scaleAgentSettings(
    {
      maxIterations: 25,
      policy: { approvalMode: 'auto', allowedCommands: [], protectedPaths: [] },
      tools: { terminalTimeoutMs: 1000, maxToolResultChars: 20_000, protectedPaths: [] },
      adaptive: { maxIterations: true, maxToolResultChars: true },
      toolLoading: 'auto',
      defaultContextWindow: 32_768,
      defaultMaxOutputTokens: 4096,
      ...(opts.compactAt ? { compactAt: opts.compactAt } : {}),
    },
    window,
  );
  const model = { id: 'm', contextWindow: window, maxOutputTokens: Math.min(16_384, Math.floor(window / 8)) };
  const options = { session, model, settings, signal: new AbortController().signal, emit: (e: AgentEvent) => void events.push(e) };
  const run = (over: Partial<RunOptions> = {}) =>
    runner.run({ ...options, providerId: 'p', mode: 'act', grants: { edits: true }, autoCompact: true, ...over });
  const tokens = () => events.flatMap((e) => (e.type === 'context' ? [e.estimatedTokens] : []));
  const notices = () => events.flatMap((e) => (e.type === 'notice' ? [e.message] : []));
  return { provider, runner, session, events, options, run, tokens, notices };
}

const removed = (r: ChatRequest) => r.messages.filter((m) => typeof m.content === 'string' && m.content.includes(REMOVED)).length;

/** One exchange of a chat whose tool steps already happened; `scale` fits its size to the window. */
const exchange = (i: number, scale: number): SessionMessage[] => [
  user(`u${i}`),
  ...step(`r${i}`, 'r'.repeat(42_000 * scale)),
  ...step(`w${i}`, 'Updated', 'write_file', JSON.stringify({ path: 'a.ts', content: 'w'.repeat(14_000 * scale) })),
  ...step(`e${i}`, 'o'.repeat(18_000 * scale), 'execute_terminal', '{"command":"npm test"}'),
];

describe('summarizing before anything is left out', () => {
  it.each([[LARGE, 1], [131_072, 0.5]] as const)('keeps a chat of 60 exchanges whole in a window of %d', async (window, scale) => {
    const t = setup(new Model(() => [text('Done.')]), [], { window });
    for (let i = 0; i < 60; i++) {
      t.session.messages.push(...exchange(i, scale));
      await t.run();
    }
    const budget = window - Math.min(16_384, window / 8);
    expect(Math.max(...t.tokens())).toBeLessThanOrEqual(budget * 0.8);
    expect(t.provider.summaries.length).toBeGreaterThan(1);
    expect(t.provider.main.filter(removed)).toEqual([]);
    expect(t.notices()).toEqual([]);
  });

  it('summarizes inside one long request, and the model always receives the request and whole results', async () => {
    const files = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`src/f${i}.ts`, `// file ${i}\n${'q'.repeat(50_000)}`]));
    const t = setup(
      new Model((n) => (n < 70 ? [call(0, 'read_file', { path: `src/f${n}.ts` }, `c${n}`)] : [text('done')])),
      [user('u1', 'Audit src')],
      { files },
    );
    expect((await t.run()).reason).toBe('completed');
    expect(t.provider.summaries.length).toBeGreaterThan(1);
    for (const [i, r] of t.provider.main.entries()) {
      expect(r.messages[1]).toMatchObject({ role: 'user', content: 'Audit src' });
      const results = r.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      if (i) expect(results.at(-1)).toContain(`// file ${i - 1}\n`);
      expect(results.every((c) => c.length > 50_000)).toBe(true);
    }
    // Every message is counted once, although the request that opened the turn is sent again after each summary.
    const kept = t.session.messages.findIndex((m) => m.id === t.session.compaction!.firstKeptId);
    expect(t.session.compaction!.summarizedCount).toBe(kept);
  });

  it('keeps summarizing when a large output reserve leaves room for little more than one step', async () => {
    // Five files of 14 000 characters in each step: the newest step alone is more than 80% of the 30 000 tokens left.
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.ts`, `// file ${i}\n${'q'.repeat(18_500)}`]));
    const t = setup(
      new Model((n) => (n < 8 ? Array.from({ length: 5 }, (_, k) => call(k, 'read_file', { path: `src/f${n * 5 + k}.ts` }, `c${n}-${k}`)) : [text('done')])),
      [user('u1', 'Audit src')],
      { files },
    );
    const model = { id: 'm', contextWindow: 130_000, maxOutputTokens: 100_000 };
    expect((await t.run({ model })).reason).toBe('completed');
    // Every step but the first finds the step before it summarized.
    expect(t.provider.summaries).toHaveLength(7);
    expect(t.provider.main.filter(removed)).toEqual([]);
  });

  it('starts at the percentage the user chose', async () => {
    const messages = [...Array.from({ length: 15 }, (_, i) => exchange(i, 1)).flat(), user('last')];
    const at80 = setup(new Model(() => [text('ok')]), structuredClone(messages));
    await at80.run();
    expect(at80.provider.summaries).toHaveLength(0);
    const at50 = setup(new Model(() => [text('ok')]), structuredClone(messages), { compactAt: 0.5 });
    await at50.run();
    expect(at50.provider.summaries).toHaveLength(1);
  });

  it('says so and leaves out the oldest output when the summary fails, asking again only when the chat has grown', async () => {
    const t = setup(
      new Model((n) => (n < 3 ? [call(0, 'read_file', { path: 'a.ts' }, `c${n}`)] : [text('ok')]), () => [text('cut'), { type: 'finish', reason: 'length' }]),
      [...Array.from({ length: 35 }, (_, i) => exchange(i, 1)).flat(), user('last')],
      { files: { 'a.ts': 'x' } },
    );
    expect((await t.run()).reason).toBe('completed');
    expect(t.session.compaction).toBeUndefined();
    // More than the window holds already: the chat cannot be continued, so a transcript is summarized.
    expect(t.provider.summaries.map(inChat)).toEqual([false]);
    expect(t.notices()).toEqual([expect.stringContaining('The oldest tool output is left out instead')]);
    expect(removed(t.provider.main[0]!)).toBeGreaterThan(0);
  });

  it('asks for the summary again when the server was only busy, and gives up after two retries', async () => {
    const busy = () => new ProviderError('server', 'HTTP 503: busy', undefined, 503);
    const chat = () => [...Array.from({ length: 35 }, (_, i) => exchange(i, 1)).flat(), user('last')];
    const once = setup(new Model(() => [text('ok')], (n) => { if (n === 0) throw busy(); return [text('## Goal and constraints\nBilling.')]; }), chat());
    await once.run();
    expect(once.provider.summaries).toHaveLength(2);
    expect(once.session.compaction).toBeDefined();
    expect(once.provider.main.filter(removed)).toEqual([]);
    expect(once.notices()).toEqual([expect.stringMatching(/busy \(HTTP 503\)\. Retrying/)]);

    const down = setup(new Model(() => [text('ok')], () => { throw busy(); }), chat());
    expect((await down.run()).reason).toBe('completed');
    expect(down.provider.summaries).toHaveLength(3);
    expect(down.notices().at(-1)).toContain('The oldest tool output is left out instead');
  });

  it('carries the task list exactly into every summary, once and as it is now', async () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.ts`, 'q'.repeat(50_000)]));
    const list = (n: number) => ['Read every file', 'Write the "report"', 'Run the tests'].map((text, i) => ({ text, state: i < n ? 'done' : i === n ? 'doing' : 'todo' }));
    const t = setup(
      new Model((n) =>
        n === 0 || n === 34
          ? [call(0, 'update_tasks', { tasks: list(n && 1) }, `l${n}`), call(1, 'read_file', { path: `src/f${n}.ts` }, `c${n}`)]
          : n < 70
            ? [call(0, 'read_file', { path: `src/f${n % 40}.ts` }, `c${n}`)]
            : [text('done')],
      ),
      [user('u1', 'Audit src')],
      { files },
    );
    const seen: string[] = [];
    await t.run({ emit: (e) => { if (e.type === 'compacted') seen.push(e.compaction.summary); } });
    expect(t.session.tasks).toEqual(list(1));
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[0]).toMatch(/- \[doing\] Read every file\n- \[todo\] Write the "report"\n- \[todo\] Run the tests$/);
    expect(seen.at(-1)).toMatch(/- \[done\] Read every file\n- \[doing\] Write the "report"\n- \[todo\] Run the tests$/);
    expect(seen.every((summary) => summary.split('## Task list').length === 2)).toBe(true);
    // Only the summary being replaced carries a list, and the model is told to leave it out.
    expect(t.provider.summaries.every((r) => String(r.messages.at(-1)!.content).includes('leave out its task list'))).toBe(true);
  });

  it('summarizes a single long request on demand', async () => {
    const one = [user('u1', 'Audit src'), ...Array.from({ length: 12 }, (_, i) => step(`c${i}`, 'z'.repeat(60_000))).flat()];
    const t = setup(new Model(() => []), one);
    expect(t.runner.canCompact(t.options, 1)).toBe(true);
    expect(await t.runner.compact(t.options, 1)).toBe(true);
    expect(messagesForModel(t.session)[0]).toMatchObject({ id: 'u1' });
    expect(messagesForModel(t.session).length).toBeLessThan(one.length);
    const small = setup(new Model(() => []), one, { window: 65_536 });
    expect(small.runner.canCompact(small.options, 1)).toBe(false);
  });

  it('still sends the facts of a resumed run whose starting point was summarized', async () => {
    const messages = [user('u1', 'Audit src'), ...Array.from({ length: 40 }, (_, i) => step(`c${i}`, 'z'.repeat(40_000))).flat()];
    const t = setup(new Model(() => [text('ok')]), messages);
    await t.run({ resume: { afterMessageId: 't-c1', facts: 'Original goal: Audit src. Prior actions: none.' } });
    expect(t.session.compaction).toBeDefined();
    expect(t.provider.main[0]!.messages[1]).toMatchObject({ role: 'user', content: expect.stringContaining('Original goal: Audit src') });
  });
});

describe('where an early summary cuts', () => {
  const limits = { keepChars: 1000, minChars: 100, maxResultChars: 60_000 };

  it('prefers a user message, and otherwise keeps calls with their results', () => {
    const turns = [user('u1'), ...step('a', 'x'.repeat(900)), user('u2'), ...step('b', 'x'.repeat(700))];
    expect(planRecentCompaction(turns, limits)).toEqual({ firstKeptIndex: 3 });
    const long = [user('u1'), ...step('a', 'x'.repeat(900)), ...step('b', 'x'.repeat(400)), ...step('c', 'x'.repeat(400))];
    expect(planRecentCompaction(long, limits)).toEqual({ firstKeptIndex: 3 });
  });

  it('keeps the newest step however long, and does nothing when little would be freed', () => {
    const huge = [user('u1'), ...step('a', 'x'.repeat(900)), ...step('b', 'x'.repeat(50_000))];
    expect(planRecentCompaction(huge, limits)).toEqual({ firstKeptIndex: 3 });
    expect(planRecentCompaction([user('u1'), ...step('a', 'x'.repeat(50_000))], limits)).toBeNull();
    expect(planRecentCompaction(huge, { ...limits, minChars: 5000 })).toBeNull();
  });
});

describe('the summary itself', () => {
  const ask = (turns: ProviderEvent[][]) => {
    const provider = new ScriptedProvider(turns);
    return { provider, result: summarize(provider, { id: 'm' }, 'T', new AbortController().signal, summaryLimits(LARGE)) };
  };

  it('asks once more when only reasoning came back, and refuses a summary cut at the limit', async () => {
    const empty = ask([[text('<think>hmm</think>')], [text('## Work done\nAll.')]]);
    await expect(empty.result).resolves.toBe('## Work done\nAll.');
    expect(empty.provider.requests[0]!.messages[0]!.content).toBe(DETAILED_SUMMARY_SYSTEM_PROMPT);
    await expect(ask([[text('')], [text('')]]).result).rejects.toThrow('empty summary');
    await expect(ask([[text('## Goal'), { type: 'finish', reason: 'length' }]]).result).rejects.toThrow('cut at the output limit');
  });

  it('shows the model long results as far as they fit, shortening the longest first', () => {
    const messages = [user('u1'), ...step('a', 'a'.repeat(3000)), ...step('b', 'b'.repeat(30_000))];
    const whole = renderForSummary(messages, undefined, 20_000, true);
    expect(whole.length).toBeLessThanOrEqual(20_000);
    expect(whole).toContain('a'.repeat(3000));
    expect(whole.split('b').length).toBeGreaterThan(10_000);
    expect(renderForSummary(messages, undefined, 20_000)).not.toContain('a'.repeat(700));
  });
});

describe('leaving output out of a large window', () => {
  const build = (results: number, contextWindow: number | undefined) =>
    buildContext({
      systemPrompt: 'S',
      messages: [user('u1'), ...Array.from({ length: results }, (_, i) => step(`c${i}`, `${i} `.padEnd(3500, 'x'))).flat()],
      toolMode: 'native',
      budgetTokens: 20_000,
      toolSchemaTokens: 0,
      maxToolResultChars: 60_000,
      contextWindow,
    });

  it('removes the oldest first, in steps, and never the newest quarter', () => {
    const contents = (n: number) => build(n, LARGE).messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    const gone = (n: number) => contents(n).filter((c) => c.startsWith(REMOVED)).length;
    expect(gone(19)).toBe(0);
    const counts = [20, 21, 22, 23, 24, 25, 26].map(gone);
    // The same results stay out while the conversation grows by a fifth of the budget.
    expect(new Set(counts).size).toBeLessThanOrEqual(3);
    expect(contents(26).slice(0, gone(26)).every((c) => c.startsWith(REMOVED))).toBe(true);
    const many = contents(60);
    expect(many.slice(-4).every((c) => c.length === 3500)).toBe(true);
  });

  it('reports the size before anything was removed', () => {
    const r = build(30, LARGE);
    expect(r.estimatedTokens).toBeLessThanOrEqual(20_000);
    expect(r.rawTokens).toBeGreaterThan(30_000);
  });
});

describe('the summary boundary of a chat', () => {
  it('goes back to the summary before when its messages are removed', () => {
    const messages = [user('u1'), ...step('a', 'x'), user('u2'), ...step('b', 'x'), user('u3')];
    const session: Session = { id: 's', title: 't', createdAt: 0, updatedAt: 0, mode: 'act', messages };
    setCompaction(session, { summary: 'first', firstKeptId: 'u2', summarizedCount: 3, createdAt: 1 });
    setCompaction(session, { summary: 'second', firstKeptId: 'a-b', summarizedCount: 4, createdAt: 2 });
    expect(messagesForModel(session).map((m) => m.id)).toEqual(['u2', 'a-b', 't-b', 'u3']);
    session.messages = messages.slice(0, 4);
    dropLostCompaction(session);
    expect(session.compaction).toMatchObject({ summary: 'first', firstKeptId: 'u2' });
    session.messages = messages.slice(0, 1);
    dropLostCompaction(session);
    expect(session.compaction).toBeUndefined();
  });
});

describe('excerpts after a failed command', () => {
  const failing = () => {
    const files: Record<string, string> = {
      'src/pay.ts': Array.from({ length: 300 }, (_, i) => `export const l${i} = ${i};`).join('\n'),
    };
    for (let i = 0; i < 6; i++) files[`src/f${i}.ts`] = 'q'.repeat(50_000);
    const provider = new Model((n) =>
      n < 6
        ? [call(0, 'read_file', { path: `src/f${n}.ts` }, `c${n}`)]
        : n === 6
          ? [call(0, 'execute_terminal', { command: 'npm test' }, 'x1')]
          : [text('I see')],
    );
    return { files, provider };
  };
  const flat = (r: ChatRequest) => JSON.stringify(r.tools ?? []) + JSON.stringify(r.messages).slice(0, -1);
  const output = 'AssertionError: expected 1 to be 2\n    at pay (src/pay.ts:120:5)';

  it('follow the result, stay there in later runs and leave everything sent before untouched', async () => {
    const { files, provider } = failing();
    const t = setup(provider, [user('u1', 'Refactor the payment module')], { files, process: new FakeProcess({ exitCode: 1, output }) });
    const targetedContext = { excluded: () => false };
    await t.run({ targetedContext });
    const [before, after] = t.provider.main.slice(-2);
    expect(flat(after!).startsWith(flat(before!))).toBe(true);
    const result = (r: ChatRequest) => String(r.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'x1')!.content);
    expect(result(after!)).toContain('<file path="src/pay.ts"');
    expect(result(after!)).toContain('export const l119 = 119;');

    t.session.messages.push(user('u2', 'go on'));
    await t.run({ targetedContext });
    expect(result(t.provider.main.at(-1)!)).toBe(result(after!));

    // The file became off limits: its excerpt is no longer sent.
    t.session.messages.push(user('u3', 'go on'));
    await t.run({ targetedContext, policy: () => ({ approvalMode: 'auto', allowedCommands: [], protectedPaths: ['src/pay.ts'] }) });
    expect(result(t.provider.main.at(-1)!)).not.toContain('export const l119');
  });

  it('go to the message of the user below 128 000 tokens, as before', async () => {
    const provider = new Model((n) => (n === 0 ? [call(0, 'execute_terminal', { command: 'npm test' }, 'x1')] : [text('I see')]));
    const { files } = failing();
    const t = setup(provider, [user('u1', 'Refactor the payment module')], { files, window: 65_536, process: new FakeProcess({ exitCode: 1, output }) });
    await t.run({ targetedContext: { excluded: () => false } });
    expect(t.session.messages.some((m) => m.role === 'tool' && m.excerpts)).toBe(false);
  });
});
