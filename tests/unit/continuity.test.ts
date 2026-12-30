/** Large models: what was sent stays as it was (ADR-050), and a reply that is not complete is not taken for one (ADR-051). */
import { describe, expect, it } from 'vitest';
import { AgentRunner, type AgentSettings, type RunOptions } from '../../src/core/agent/agentRunner';
import type { AgentEvent } from '../../src/core/agent/events';
import { CHAT_SUMMARY_OPENING } from '../../src/core/context/compaction';
import { buildContext, INCOMPLETE_NOTES } from '../../src/core/context/contextManager';
import { scaleAgentSettings } from '../../src/core/context/scaling';
import { nullLogger } from '../../src/core/ports';
import { MemoryCapabilityStore } from '../../src/core/providers/capabilities';
import { ProviderError } from '../../src/core/providers/errors';
import type { ChatRequest, ModelConfig, ProviderEvent } from '../../src/core/providers/types';
import type { Session, UserMessage } from '../../src/core/sessions/model';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { FakeProcess, MemoryWorkspace, ScriptedApprovals, call, text } from '../fixtures/fakes';

type Turn = ProviderEvent[] | (() => AsyncGenerator<ProviderEvent>);
const LARGE = 530_000;
const finish = (reason: string | null = 'stop'): ProviderEvent => ({ type: 'finish', reason });
const reasoning = (t: string): ProviderEvent => ({ type: 'reasoning', text: t });
const isSummary = (r: ChatRequest) =>
  String(r.messages.at(-1)?.content).includes(CHAT_SUMMARY_OPENING) || String(r.messages[0]?.content).startsWith('You compress');
const dropped = () => Object.assign(new ProviderError('network', 'The connection was interrupted.'), { interrupted: true });
const dropAfter = (...events: ProviderEvent[]): Turn =>
  async function* () {
    yield* events;
    throw dropped();
  };

function setup(turns: Turn[], o: { files?: Record<string, string>; window?: number; summary?: (n: number) => ProviderEvent[]; model?: Partial<ModelConfig> } = {}) {
  const window = o.window ?? LARGE;
  const main: ChatRequest[] = [];
  const summaries: ChatRequest[] = [];
  const provider = {
    id: 'p',
    listModels: async () => [],
    async *streamChat(r: ChatRequest): AsyncGenerator<ProviderEvent> {
      const list = isSummary(r) ? summaries : main;
      list.push(structuredClone(r));
      if (list === summaries) return yield* (o.summary ?? (() => [text('## Goal and constraints\nAudit.'), finish()]))(summaries.length - 1);
      const turn = turns.shift() ?? [text('done'), finish()];
      yield* typeof turn === 'function' ? turn() : turn;
    },
  };
  let n = 0;
  const workspace = new MemoryWorkspace(o.files ?? {});
  const capabilities = new MemoryCapabilityStore();
  const runner = new AgentRunner({
    provider, registry: createBuiltinRegistry(), workspace, process: new FakeProcess(), approvals: new ScriptedApprovals(),
    capabilities, logger: nullLogger, newId: () => `id${++n}`, now: () => 1_700_000_000_000, sleep: async () => undefined,
  });
  const session: Session = { id: 's', title: 't', createdAt: 0, updatedAt: 0, mode: 'act', messages: [] };
  const events: AgentEvent[] = [];
  const settings: AgentSettings = scaleAgentSettings(
    {
      maxIterations: 25,
      policy: { approvalMode: 'auto', allowedCommands: [], protectedPaths: [] },
      tools: { terminalTimeoutMs: 1000, maxToolResultChars: 20_000, protectedPaths: [] },
      adaptive: { maxIterations: true, maxToolResultChars: true },
      toolLoading: 'auto', defaultContextWindow: 32_768, defaultMaxOutputTokens: 4096,
    },
    window,
  );
  const options = {
    session, model: { id: 'm', contextWindow: window, maxOutputTokens: 16_384, ...o.model }, settings,
    signal: new AbortController().signal, emit: (e: AgentEvent) => void events.push(e),
  };
  const run = (message: string | undefined, over: Partial<RunOptions> = {}) => {
    if (message !== undefined) session.messages.push({ role: 'user', id: `u${++n}`, content: message, createdAt: 0 });
    return runner.run({ ...options, providerId: 'p', mode: 'act', grants: { edits: true }, autoCompact: true, targetedContext: { excluded: () => false }, ...over });
  };
  const notices = () => events.flatMap((e) => (e.type === 'notice' ? [e.message] : []));
  return { runner, run, session, main, summaries, workspace, capabilities, options, notices };
}

/** Tools first, as chat templates write them. */
const flat = (r: ChatRequest) => JSON.stringify(r.tools ?? []) + JSON.stringify(r.messages).slice(0, -1);
const wire = (r: ChatRequest) => r.messages.map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : ''}`);

describe('excerpts of the files a message names', () => {
  const files = { 'src/pay.ts': Array.from({ length: 40 }, (_, i) => `export const l${i} = ${i};`).join('\n'), 'src/b.ts': 'b' };
  const read = (path: string, id: string) => [call(0, 'read_file', { path }, id), finish()];

  it('stay with it when the model reads the file and in the messages that follow', async () => {
    const t = setup([read('src/b.ts', 'c1'), read('src/pay.ts', 'c2'), [text('ok'), finish()]], { files });
    await t.run('Improve src/pay.ts');
    await t.run('Now add a comment to src/b.ts');
    expect(String(t.main[0]!.messages[1]!.content)).toContain('<file path="src/pay.ts"');
    for (const [i, r] of t.main.slice(1).entries()) expect(flat(r).startsWith(flat(t.main[i]!))).toBe(true);
    expect(String(t.main.at(-1)!.messages.at(-1)!.content)).toContain('<file path="src/b.ts"');
  });

  it('are checked again before every request, and chosen again by a retry', async () => {
    const t = setup([], { files: { ...files } });
    await t.run('Improve src/pay.ts');
    await t.run('go on', { policy: () => ({ approvalMode: 'auto', allowedCommands: [], protectedPaths: ['src/pay.ts'] }) });
    expect(flat(t.main[1]!)).not.toContain('export const l1 ');
    t.session.messages.length = 1;
    t.workspace.set('src/pay.ts', 'export const fresh = 1;');
    await t.run(undefined);
    expect(String(t.main[2]!.messages[1]!.content)).toContain('fresh');
    expect(String(t.main[2]!.messages[1]!.content)).not.toContain('export const l1 ');
  });

  it('are not kept below 128 000 tokens, as before', async () => {
    const t = setup([], { files, window: 65_536 });
    await t.run('Improve src/pay.ts');
    expect(String(t.main[0]!.messages[1]!.content)).toContain('<file path="src/pay.ts"');
    expect((t.session.messages[0] as UserMessage).excerpts).toBeUndefined();
  });
});

describe('replies that are not complete', () => {
  it.each([
    ['nothing', [finish()], 'empty'],
    ['only reasoning', [reasoning('I should read a.ts.'), finish()], 'empty'],
    ['reasoning up to the output limit', [reasoning('Well…'), finish('length')], 'reasoned'],
  ] as const)('asks to go on once after %s', async (_name, reply, why) => {
    const t = setup([[...reply], [text('The answer.'), finish()]], { window: 65_536 });
    expect((await t.run('Fix it')).reason).toBe('completed');
    expect(wire(t.main[1]!).at(-1)).toContain(INCOMPLETE_NOTES[why]);
    // One message of the user: many chat templates want user and assistant to alternate.
    expect(t.main[1]!.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(t.session.messages.at(-1)).toMatchObject({ content: 'The answer.' });
  });

  it('ends with an error after two empty replies in a row, not as if it were done', async () => {
    const t = setup([[finish()], [reasoning('hm'), finish()]]);
    expect(await t.run('Fix it')).toMatchObject({ reason: 'error', error: { kind: 'invalid_response', message: expect.stringContaining('empty reply twice') } });
    expect(t.main).toHaveLength(2);
  });

  it('leaves an empty reply alone when a message of the user is waiting', async () => {
    const t = setup([[finish()]]);
    expect((await t.run('Fix it', { yieldNow: () => true })).reason).toBe('completed');
    expect(t.main).toHaveLength(1);
  });

  it('continues a text cut at the output limit, up to three times in a row, and keeps what was sent', async () => {
    const cut = (part: string) => [text(part), finish('length')];
    const t = setup([cut('one'), cut('two'), [text('three'), finish()], [text('ok'), finish()]]);
    expect((await t.run('Explain')).reason).toBe('completed');
    expect(t.main).toHaveLength(3);
    expect(wire(t.main[1]!).slice(-2)).toEqual(['assistant: one', expect.stringContaining(INCOMPLETE_NOTES.cut)]);
    await t.run('Thanks');
    for (const [i, r] of t.main.slice(1).entries()) expect(flat(r).startsWith(flat(t.main[i]!))).toBe(true);

    const endless = setup(Array.from({ length: 9 }, () => cut('again')));
    expect((await endless.run('Explain')).reason).toBe('completed');
    expect(endless.main).toHaveLength(4);
    expect(endless.notices().at(-1)).toContain('may be cut off');

    const small = setup([cut('one')], { window: 65_536 });
    await small.run('Explain');
    expect(small.main).toHaveLength(1);
    expect(small.notices()).toEqual([expect.stringContaining('may be cut off')]);
  });

  it.each([LARGE, 65_536])('says why a call cut at the output limit did not run, and sends valid JSON back (window %d)', async (window) => {
    const cut = call(0, 'write_file', '{"path":"src/new.ts","content":"line 1\\nline', 'w');
    const t = setup([[cut, finish('length')], [text('ok'), finish()]], { window });
    await t.run('Create it');
    expect(t.workspace.writes).toEqual([]);
    expect(t.main[1]!.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringMatching(/output limit in the middle of this call.*make it smaller/s) });
    const sent = t.main[1]!.messages.find((m) => m.role === 'assistant');
    expect(sent?.role === 'assistant' && sent.tool_calls?.[0]?.function.arguments).toBe('{}');
  });

  it('runs a complete call although the reply stopped at the limit', async () => {
    const t = setup([[call(0, 'write_file', { path: 'b.ts', content: 'x' }), finish('length')], [text('ok'), finish()]]);
    await t.run('Create it');
    expect(t.workspace.writes).toHaveLength(1);
  });

  it('retries when the connection drops while the model reasons', async () => {
    const t = setup([dropAfter(reasoning('Let me think')), [text('ok'), finish()]], { window: 65_536 });
    expect((await t.run('Fix')).reason).toBe('completed');
    expect(t.session.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
    expect(flat(t.main[1]!)).toBe(flat(t.main[0]!));
  });

  it('goes on from the text that arrived before the connection dropped, within the usual retries', async () => {
    const t = setup([dropAfter(text('Half of '), call(0, 'write_file', { path: 'b.ts', content: 'x' })), [text('it.'), finish()]]);
    expect((await t.run('Explain')).reason).toBe('completed');
    expect(wire(t.main[1]!).slice(-2)).toEqual(['assistant: Half of', expect.stringContaining(INCOMPLETE_NOTES.dropped)]);
    expect(t.workspace.writes).toEqual([]);
    const down = setup(Array.from({ length: 5 }, () => dropAfter(text('Half'))));
    expect((await down.run('Explain')).reason).toBe('error');
    expect(down.main).toHaveLength(3);
  });

  it('takes a stream without its end mark for a dropped one only when the server sends marks', async () => {
    const t = setup([[text('Hello.')], [text('Hello.'), finish(null)], [call(0, 'write_file', { path: 'b.ts', content: 'x' })], [text('ok'), finish()]]);
    // Nothing is known yet: accepted, as for servers that never send one.
    await t.run('Hi');
    expect(t.main).toHaveLength(1);
    await t.run('Hi again');
    expect(t.capabilities.get('p/m')?.marksEnd).toBe(true);
    await t.run('Write b.ts');
    expect(t.workspace.writes).toEqual([]);
    expect(t.main).toHaveLength(4);
  });
});

describe('a summary written in the chat', () => {
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/f${i}.ts`, `// file ${i}\n${'q'.repeat(50_000)}`]));
  const reads = () => Array.from({ length: 45 }, (_, i): Turn => [call(0, 'read_file', { path: `src/f${i}.ts` }, `c${i}`), finish()]);
  const reasoningOption = { reasoning: { control: 'chat-template', effort: 'high', preserve: true } } as const;

  it('continues what was sent, with the same tools and reasoning, and reads all it replaces', async () => {
    const t = setup(reads(), { files, model: reasoningOption });
    expect((await t.run('Audit src')).reason).toBe('completed');
    expect(t.summaries).toHaveLength(1);
    const summary = t.summaries[0]!;
    const summarized = (r: ChatRequest) => String(r.messages[0]!.content).includes('Summary of the earlier conversation');
    const before = t.main.findLast((r) => !summarized(r))!;
    expect(summary.tools).toEqual(before.tools);
    expect(summary.reasoning).toEqual(before.reasoning);
    // Everything but the note at the end is the start of the request sent just before.
    expect(before.messages.slice(0, summary.messages.length - 1)).toEqual(summary.messages.slice(0, -1));
    const after = t.main.find(summarized)!;
    const readIn = (r: ChatRequest) => r.messages.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []));
    expect(new Set([...readIn(summary), ...readIn(after)]).size).toBe(readIn(before).length + 1);
  });

  it('is asked for again, shorter and with less reasoning, when it is cut, empty or a tool call; then a transcript', async () => {
    const unusable = [[text('## Goal'), finish('length')], [call(0, 'read_file', { path: 'src/f1.ts' }), finish()]];
    const t = setup(reads(), { files, model: reasoningOption, summary: (n) => unusable[n] ?? [text('## Goal and constraints\nFrom a transcript.'), finish()] });
    await t.run('Audit src');
    expect(t.summaries).toHaveLength(3);
    expect(String(t.summaries[1]!.messages.at(-1)!.content)).toContain('at most 400 words');
    expect(t.summaries[1]!.reasoning).toEqual({ control: 'chat-template', effort: 'off', preserve: true });
    expect(t.summaries[2]!.tools).toBeUndefined();
    expect(t.session.compaction?.summary).toContain('From a transcript.');
    expect(t.notices()).toEqual([]);
  });

  it('does not accept a summary whose stream ended without its mark', async () => {
    const t = setup(reads(), { files, summary: (n) => (n === 0 ? [text('## Goal and constr')] : [text('## Goal and constraints\nWhole.'), finish()]) });
    await t.run('Audit src');
    expect(t.session.compaction?.summary).toContain('Whole.');
  });

  it('is tried again later in the run after it failed', async () => {
    const t = setup([...reads(), ...Array.from({ length: 10 }, (_, i): Turn => [call(0, 'read_file', { path: `src/f${45 + i}.ts` }, `d${i}`), finish()])], {
      files, summary: (n) => (n < 3 ? [finish('length')] : [text('## Goal and constraints\nAudit.'), finish()]),
    });
    await t.run('Audit src');
    expect(t.summaries).toHaveLength(4);
    expect(t.session.compaction).toBeDefined();

    const never = setup([...reads(), ...reads().slice(0, 30)], { files, summary: () => [finish('length')] });
    expect((await never.run('Audit src')).reason).toBe('completed');
    expect(never.session.compaction).toBeUndefined();
    expect(never.summaries.length).toBeLessThanOrEqual(6);
  });

  it('is used by /compact after a run, and a transcript when nothing was sent since VS Code started', async () => {
    const t = setup(reads().slice(0, 15), { files });
    await t.run('Audit src');
    const stored = structuredClone(t.session);
    expect(await t.runner.compact(t.options, 1)).toBe(true);
    expect(t.summaries.map((r) => !!r.tools)).toEqual([true]);
    expect(await t.runner.compact({ ...t.options, session: stored }, 1)).toBe(true);
    expect(t.summaries.map((r) => !!r.tools)).toEqual([true, false]);
  });
});

it('repairs the arguments of an earlier call that are almost JSON, and leaves valid ones as they were', () => {
  const args = (raw: string) => {
    const r = buildContext({
      systemPrompt: 'S', toolMode: 'native', budgetTokens: 10_000, toolSchemaTokens: 0, maxToolResultChars: 1000,
      messages: [
        { role: 'user', id: 'u', content: 'x', createdAt: 0 },
        { role: 'assistant', id: 'a', content: '', createdAt: 0, toolCalls: [{ id: 'c', name: 'read_file', arguments: raw }] },
      ],
    });
    const m = r.messages.find((x) => x.role === 'assistant');
    return m?.role === 'assistant' ? m.tool_calls![0]!.function.arguments : undefined;
  };
  expect(args('{ "path": "a.ts" }')).toBe('{ "path": "a.ts" }');
  expect(args('{"path":"a.ts",}')).toBe('{"path":"a.ts"}');
  expect(args('{"path":"a')).toBe('{}');
});
