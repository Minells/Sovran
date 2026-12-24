import { describe, expect, it } from 'vitest';
import { AgentRunner, type AgentSettings, type RunOptions } from '../../src/core/agent/agentRunner';
import type { AgentEvent } from '../../src/core/agent/events';
import { DETAILED_SUMMARY_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from '../../src/core/context/compaction';
import { MemoryCapabilityStore } from '../../src/core/providers/capabilities';
import { ProviderError, errorFromException } from '../../src/core/providers/errors';
import type { ProviderEvent } from '../../src/core/providers/types';
import { repairInterruptedSession, type Session, type ToolMessage } from '../../src/core/sessions/model';
import { taskFacts, testOutcome, type TaskAction } from '../../src/core/sessions/task';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { nullLogger } from '../../src/core/ports';
import { FakeProcess, MemoryWorkspace, ScriptedApprovals, ScriptedProvider, call, text } from '../fixtures/fakes';

const settings: AgentSettings = {
  maxIterations: 10,
  policy: { approvalMode: 'ask', allowedCommands: ['npm test'], protectedPaths: ['**/.env'] },
  tools: { terminalTimeoutMs: 1000, maxToolResultChars: 20_000, protectedPaths: ['**/.env'] },
  defaultContextWindow: 32_768,
  defaultMaxOutputTokens: 4096,
};

function setup(turns: ConstructorParameters<typeof ScriptedProvider>[0], opts: { files?: Record<string, string>; approvals?: ScriptedApprovals; waits?: number[]; process?: FakeProcess } = {}) {
  const provider = new ScriptedProvider(turns);
  const workspace = new MemoryWorkspace(opts.files ?? { 'src/a.ts': 'const a = 1;\n' });
  const approvals = opts.approvals ?? new ScriptedApprovals();
  const process = opts.process ?? new FakeProcess();
  const capabilities = new MemoryCapabilityStore();
  let n = 0;
  const runner = new AgentRunner({
    provider,
    registry: createBuiltinRegistry(),
    workspace,
    process,
    approvals,
    capabilities,
    logger: nullLogger,
    newId: () => `id${++n}`,
    now: () => 1_700_000_000_000,
    sleep: async (ms) => void opts.waits?.push(ms),
  });
  const session: Session = { id: 's', title: 't', createdAt: 0, updatedAt: 0, mode: 'act', messages: [{ role: 'user', id: 'u1', content: 'go', createdAt: 0 }] };
  const events: AgentEvent[] = [];
  const run = (over: Partial<RunOptions> = {}) =>
    runner.run({
      session,
      providerId: 'p',
      model: { id: 'm' },
      mode: 'act',
      settings,
      grants: { edits: false },
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
      ...over,
    });
  return { provider, workspace, approvals, process, capabilities, session, events, run, runner };
}

const toolMsgs = (s: Session) => s.messages.filter((m): m is ToolMessage => m.role === 'tool');

describe('AgentRunner limits', () => {
  const contextEvent = (events: AgentEvent[]) => events.find((e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context')!;

  it('uses the window the server reports when the user set none, and never sends it as max_tokens', async () => {
    const t = setup([[text('ok')]]);
    await t.run({ model: { id: 'm', serverLimits: { contextWindow: 131072, maxOutputTokens: 32000 } } });
    expect(contextEvent(t.events)).toMatchObject({ contextWindow: 131072, budgetTokens: 131072 - 4096 });
    expect(t.provider.requests[0]!.maxTokens).toBeUndefined();
  });

  it("lets the user's values win over the server's", async () => {
    const t = setup([[text('ok')]]);
    await t.run({ model: { id: 'm', contextWindow: 65536, maxOutputTokens: 8192, serverLimits: { contextWindow: 131072 } } });
    expect(contextEvent(t.events)).toMatchObject({ contextWindow: 65536, budgetTokens: 65536 - 8192 });
    expect(t.provider.requests[0]!.maxTokens).toBe(8192);
  });

  it('keeps the limits the server reported when it learns that a model needs prompted tools', async () => {
    const t = setup([new ProviderError('tools_unsupported', 'no tools', undefined, 400), [text('ok')]]);
    t.capabilities.set('p/m', { contextWindow: 131072, updatedAt: 1 });
    await t.run();
    expect(t.capabilities.get('p/m')).toMatchObject({ toolMode: 'prompted', contextWindow: 131072 });
  });
});

describe('AgentRunner', () => {
  it.each([[0, 'passed'], [1, 'failed'], [null, 'inconclusive']] as const)(
    'records real verification evidence for exit %s',
    async (exitCode, expected) => {
      const process = new FakeProcess({ exitCode, output: 'Observed output' });
      const t = setup([
        [call(0, 'edit_file', { path: 'src/a.ts', old_string: 'a = 1', new_string: 'a = 2' })],
        [call(0, 'execute_terminal', { command: 'npm test' })],
        [text('The tests passed.')],
      ], { process });
      const actions: TaskAction[] = [];
      const result = await t.run({ observeAction: async (action) => { actions.push(action); } });
      expect(result.reason).toBe('completed');
      expect(t.workspace.get('src/a.ts')).toContain('a = 2');
      expect(actions.map((a) => a.status)).toEqual(['running', 'success', 'running', exitCode === 0 ? 'success' : 'error']);
      expect(testOutcome(actions[3]!)).toBe(expected);
      if (exitCode !== 0) expect(actions[3]!.error).toContain('Observed output');
    },
  );

  it('keeps observed effects on provider failure and requires fresh approval on resume', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: false }));
    const t = setup([
      [call(0, 'execute_terminal', { command: 'npm test' })],
      new ProviderError('network', 'connection lost'),
      [call(0, 'read_file', { path: 'src/a.ts' })],
      [call(0, 'execute_terminal', { command: 'npm test' })],
      [text('Inspected the current file.')],
    ], { approvals });
    const actions = new Map<string, TaskAction>();
    const observeAction = async (action: TaskAction) => { actions.set(action.id, action); };
    expect((await t.run({ observeAction })).reason).toBe('error');
    expect(t.process.commands).toHaveLength(1);
    t.workspace.set('src/a.ts', 'current user edit');
    const result = await t.run({
      observeAction,
      resume: { afterMessageId: t.session.messages.at(-1)!.id, facts: taskFacts({
        status: 'error', actions: [...actions.values()], changes: [],
      }) },
    });
    expect(result.reason).toBe('completed');
    expect(t.process.commands).toHaveLength(1);
    expect(approvals.requests[0]?.reason).toContain('resuming');
    expect(t.provider.requests[2]?.messages.at(-1)?.content).toContain('npm test [success, exit 0]');
    expect(toolMsgs(t.session).some((m) => m.toolName === 'read_file' && m.content.includes('current user edit'))).toBe(true);
  });

  it('reopens a crash with an uncertain effect and keeps older session messages readable', () => {
    const t = setup([]);
    const user = t.session.messages[0]!;
    if (user.role !== 'user') throw new Error('Expected user message.');
    user.task = {
      status: 'running', changes: [],
      actions: [{ id: 'one', tool: 'execute_terminal', kind: 'terminal', label: 'npm test', paths: [], status: 'running' }],
    };
    expect(repairInterruptedSession(t.session, 1).messages[0]).toMatchObject({
      task: { status: 'interrupted', actions: [{ status: 'unknown' }] },
    });
    delete user.task;
    expect(repairInterruptedSession(t.session, 1).messages[0]).toEqual(user);
  });

  it('completes a multi-step read → edit flow with approval and a native diff proposal', async () => {
    const t = setup([
      [call(0, 'read_file', { path: 'src/a.ts' })],
      [call(0, 'edit_file', { path: 'src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' })],
      [text('Changed a to 2.')],
    ]);
    const outcome = await t.run();
    expect(outcome.reason).toBe('completed');
    expect(t.workspace.get('src/a.ts')).toBe('const a = 2;\n');
    expect(t.approvals.requests).toHaveLength(1);
    const detail = t.approvals.requests[0]!.detail;
    expect(detail.kind).toBe('edit');
    if (detail.kind === 'edit') expect(detail.diff).toContain('+const a = 2;');
    expect(toolMsgs(t.session).map((m) => m.status)).toEqual(['success', 'success']);
    // The second request carries the tool result back to the model in native format.
    const second = t.provider.requests[1]!;
    expect(second.messages.some((m) => m.role === 'tool' && m.content.includes('const a = 1;'))).toBe(true);
    expect(second.tools?.map((x) => x.function.name)).toContain('edit_file');
  });

  it('plan mode exposes only read tools and refuses writes even if the model calls them', async () => {
    const t = setup([[call(0, 'write_file', { path: 'x.ts', content: 'boom' })], [text('ok')]]);
    await t.run({ mode: 'plan' });
    const offered = t.provider.requests[0]!.tools!.map((x) => x.function.name);
    expect(offered).not.toContain('write_file');
    expect(offered).not.toContain('execute_terminal');
    expect(t.workspace.get('x.ts')).toBeUndefined();
    expect(toolMsgs(t.session)[0]!.status).toBe('denied');
    expect(t.approvals.requests).toHaveLength(0);
  });

  it('returns rejection feedback to the model and does not write', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: false, feedback: 'use let' }));
    const t = setup([[call(0, 'write_file', { path: 'new.ts', content: 'x' })], [text('understood')]], { approvals });
    await t.run();
    expect(t.workspace.get('new.ts')).toBeUndefined();
    const tm = toolMsgs(t.session)[0]!;
    expect(tm.status).toBe('denied');
    expect(tm.content).toContain('use let');
  });

  it('feeds validation errors back so the model can self-correct', async () => {
    const t = setup([[call(0, 'read_file', { file: 'src/a.ts' })], [call(0, 'read_file', { path: 'src/a.ts' })], [text('done')]]);
    await t.run();
    const [first, second] = toolMsgs(t.session);
    expect(first!.status).toBe('error');
    expect(first!.content).toMatch(/Invalid arguments for read_file: path/);
    expect(second!.status).toBe('success');
  });

  it('auto-downgrades to prompted tools when the server rejects native tools, and remembers it', async () => {
    const t = setup([
      new ProviderError('tools_unsupported', 'HTTP 400: does not support tools'),
      (req) => {
        expect(req.tools).toBeUndefined();
        expect(req.messages[0]!.content).toContain('<tool_call>');
        return [text('Let me look.\n<tool_call>\n{"name":"read_file","arguments":{"path":"src/a.ts"}}\n</tool_call>')];
      },
      (req) => {
        const last = req.messages[req.messages.length - 1]!;
        expect(last.role).toBe('user');
        expect(last.content).toContain('<tool_result name="read_file"');
        return [text('It sets a to 1.')];
      },
    ]);
    const outcome = await t.run();
    expect(outcome.reason).toBe('completed');
    expect(t.capabilities.get('p/m')?.toolMode).toBe('prompted');
    expect(t.events.some((e) => e.type === 'notice' && /prompted tools/.test(e.message))).toBe(true);
    const assistant = t.session.messages.find((m) => m.role === 'assistant')!;
    expect(assistant.content).toBe('Let me look.'); // tool_call block hidden from visible text
  });

  it('splits <think> reasoning from visible text', async () => {
    const t = setup([[text('<thi'), text('nk>pondering</think>Answer')]]);
    await t.run();
    const a = t.session.messages.find((m) => m.role === 'assistant');
    expect(a && a.role === 'assistant' && a.reasoning).toBe('pondering');
    expect(a && a.content).toBe('Answer');
  });

  it('asks a busy server again before reporting the error, and honours Retry-After', async () => {
    const busy = (status: number, retryAfterMs?: number) =>
      Object.assign(new ProviderError(status === 429 ? 'rate_limit' : 'server', `HTTP ${status}: busy`, undefined, status), { retryAfterMs });
    const waits: number[] = [];
    const recovered = setup([busy(503), busy(429, 7000), [text('ok')]], { waits });
    expect((await recovered.run()).reason).toBe('completed');
    expect(waits).toEqual([1000, 7000]);
    expect(recovered.session.messages.filter((m) => m.role === 'assistant')).toMatchObject([{ content: 'ok' }]);
    expect(recovered.events.filter((e) => e.type === 'notice')).toHaveLength(2);

    // Two retries, then the error is the user's to see.
    const down = setup([busy(503), busy(503), busy(503), [text('never')]], { waits: [] });
    expect(await down.run()).toMatchObject({ reason: 'error', error: { kind: 'server' } });
    expect(down.provider.requests).toHaveLength(3);

    // Not retried: other errors, and a server that asks for a long wait.
    for (const error of [new ProviderError('auth', 'HTTP 401', undefined, 401), new ProviderError('server', 'HTTP 500', undefined, 500), busy(429, 120_000)]) {
      const t = setup([error, [text('never')]], { waits: [] });
      expect((await t.run()).reason).toBe('error');
      expect(t.provider.requests).toHaveLength(1);
    }
  });

  it('asks again when the connection drops before the reply, and only then', async () => {
    const dropped = () => errorFromException(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), { url: 'http://gateway/v1' });
    const waits: number[] = [];
    const t = setup([dropped(), [text('ok')]], { waits });
    expect((await t.run()).reason).toBe('completed');
    expect(waits).toEqual([1000]);
    expect(t.events.filter((e) => e.type === 'notice')).toMatchObject([{ message: expect.stringMatching(/interrupted\. Retrying in 1 s \(attempt 1 of 2\)/) }]);

    const down = setup([dropped(), dropped(), dropped(), [text('never')]], { waits: [] });
    expect(await down.run()).toMatchObject({ reason: 'error', error: { kind: 'network' } });
    expect(down.provider.requests).toHaveLength(3);

    // A server that is not there is reported at once.
    const refused = setup([errorFromException(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), { url: 'http://gateway/v1' }), [text('never')]], { waits: [] });
    expect((await refused.run()).reason).toBe('error');
    expect(refused.provider.requests).toHaveLength(1);
  });

  it('does not ask again once part of the reply was seen, and never runs a call that did not arrive whole', async () => {
    const dropped = errorFromException(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), { url: 'http://gateway/v1' });
    const cutAfter = (first: ProviderEvent, then: ProviderEvent[]) => {
      const t = setup([], { waits: [] });
      let n = 0;
      t.provider.streamChat = async function* () {
        if (n++) return yield* then;
        yield first;
        throw dropped;
      };
      return { ...t, requests: () => n };
    };
    const seen = cutAfter(text('half'), [text('never')]);
    expect((await seen.run()).reason).toBe('error');
    expect(seen.requests()).toBe(1);

    const calling = cutAfter(call(0, 'write_file', { path: 'b.ts', content: 'x' }), [text('ok')]);
    expect((await calling.run()).reason).toBe('completed');
    expect(calling.requests()).toBe(2);
    expect(calling.workspace.writes).toEqual([]);
  });

  it('says when a reply was cut at the output limit', async () => {
    const cut = setup([[text('half an ans'), { type: 'finish', reason: 'length' }]]);
    await cut.run();
    expect(cut.events.filter((e) => e.type === 'notice')).toMatchObject([{ level: 'warning', message: expect.stringMatching(/output limit/) }]);
    const whole = setup([[text('done'), { type: 'finish', reason: 'stop' }]]);
    await whole.run();
    expect(whole.events.some((e) => e.type === 'notice')).toBe(false);
  });

  it('gives the model file content unchanged, masking only the provider key', async () => {
    const source = 'const token = getToken(); // key-123456\n';
    const t = setup([[call(0, 'read_file', { path: 'src/a.ts' })], [text('ok')]], { files: { 'src/a.ts': source } });
    await t.run({ secrets: ['key-123456'] });
    const result = t.session.messages.find((m) => m.role === 'tool');
    expect(result?.content).toContain('const token = getToken(); // ••••');
  });

  it('stops at the iteration limit', async () => {
    const turns = Array.from({ length: 5 }, () => [call(0, 'list_directory', { path: '.' })]);
    const t = setup(turns);
    const outcome = await t.run({ settings: { ...settings, maxIterations: 3 } });
    expect(outcome.reason).toBe('max_iterations');
    expect(t.provider.requests).toHaveLength(3);
  });

  it('loop guard stops repeated identical failures', async () => {
    const bad = () => [call(0, 'read_file', { path: 'missing.ts' })];
    const t = setup([bad(), bad(), bad(), bad()]);
    const outcome = await t.run();
    expect(outcome.reason).toBe('error');
    expect(outcome.error?.kind).toBe('loop_guard');
  });

  it('auto-runs allow-listed commands but asks for anything with shell operators', async () => {
    const t = setup([[call(0, 'execute_terminal', { command: 'npm test' })], [call(0, 'execute_terminal', { command: 'npm test; rm -rf /' })], [text('ok')]]);
    await t.run();
    expect(t.process.commands.map((c) => c.command)).toEqual(['npm test', 'npm test; rm -rf /']);
    expect(t.approvals.requests).toHaveLength(1);
    expect(t.approvals.requests[0]!.detail.kind).toBe('command');
  });

  it('denies writes in an untrusted workspace', async () => {
    const t = setup([[call(0, 'write_file', { path: 'n.ts', content: 'x' })], [text('ok')]]);
    t.workspace.trusted = false;
    await t.run();
    expect(toolMsgs(t.session)[0]!.status).toBe('denied');
  });

  it('records provider errors on the assistant message with a hint', async () => {
    const t = setup([new ProviderError('auth', 'HTTP 401: bad key', 'Check the API key')]);
    const outcome = await t.run();
    expect(outcome).toMatchObject({ reason: 'error', error: { kind: 'auth', hint: 'Check the API key' } });
  });

  it('cancels while waiting for approval and closes out pending calls', async () => {
    const ac = new AbortController();
    const approvals = new ScriptedApprovals(
      () =>
        new Promise((_resolve, reject) => {
          ac.abort();
          reject(new Error('aborted'));
        }),
    );
    const t = setup([[call(0, 'write_file', { path: 'a.txt', content: 'x' }), call(1, 'read_file', { path: 'src/a.ts' }, 'c1')]], { approvals });
    const outcome = await t.run({ signal: ac.signal });
    expect(outcome.reason).toBe('cancelled');
    expect(toolMsgs(t.session).map((m) => m.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('session edit grant skips later approvals', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: true, grant: 'session-edits' }));
    const t = setup(
      [[call(0, 'write_file', { path: 'a.txt', content: '1' })], [call(0, 'write_file', { path: 'b.txt', content: '2' })], [text('ok')]],
      { approvals },
    );
    const grants = { edits: false };
    await t.run({ grants });
    expect(approvals.requests).toHaveLength(1);
    expect(grants.edits).toBe(true);
    expect(t.workspace.get('b.txt')).toBe('2');
  });
});

describe('AgentRunner parallel reads', () => {
  /** Delays reads of the given files and records when each read starts and ends. */
  function slowReads(workspace: MemoryWorkspace, delays: Record<string, number>) {
    const log: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const read = workspace.readFile.bind(workspace);
    workspace.readFile = async (abs: string) => {
      const name = abs.split(/[\\/]/).at(-1)!;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, delays[name] ?? 0));
      log.push(`end ${name}`);
      inFlight--;
      return read(abs);
    };
    return { log, maxInFlight: () => maxInFlight };
  }

  it('runs the read-only calls of one reply together and commits their results in call order', async () => {
    const t = setup(
      [[call(0, 'read_file', { path: 'src/a.ts' }), call(1, 'read_file', { path: 'src/b.ts' })], [text('ok')]],
      { files: { 'src/a.ts': 'const a = 1;\n', 'src/b.ts': 'const b = 2;\n' } },
    );
    // The first file is slower, so it finishes last: the transcript must still follow the calls.
    const reads = slowReads(t.workspace, { 'a.ts': 30, 'b.ts': 1 });
    const outcome = await t.run();
    expect(outcome.reason).toBe('completed');
    expect(reads.maxInFlight()).toBe(2);
    expect(reads.log.indexOf('end b.ts')).toBeLessThan(reads.log.indexOf('end a.ts'));
    expect(toolMsgs(t.session).map((m) => [m.toolCallId, m.status])).toEqual([['c0', 'success'], ['c1', 'success']]);
    expect(toolMsgs(t.session)[0]!.content).toContain('const a = 1;');
    const committed = t.events.flatMap((e) => (e.type === 'message_committed' && e.message.role === 'tool' ? [e.message.toolCallId] : []));
    expect(committed).toEqual(['c0', 'c1']);
  });

  it('keeps writes one at a time, each after its own approval', async () => {
    const writesAtRequest: number[] = [];
    const approvals = new ScriptedApprovals(() => {
      writesAtRequest.push(t.workspace.writes.length);
      return { approved: true };
    });
    const t = setup(
      [
        [
          call(0, 'write_file', { path: 'n1.ts', content: 'one' }),
          call(1, 'write_file', { path: 'n2.ts', content: 'two' }),
          call(2, 'edit_file', { path: 'src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 3;' }),
        ],
        [text('ok')],
      ],
      { approvals },
    );
    await t.run();
    // Each approval is asked only once the previous change is written.
    expect(toolMsgs(t.session).map((m) => [m.toolCallId, m.status])).toEqual([
      ['c0', 'success'],
      ['c1', 'success'],
      ['c2', 'success'],
    ]);
    expect(writesAtRequest).toEqual([0, 1, 2]);
  });

  it('asks for a protected read after the others, in its place in the transcript', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: true }));
    const t = setup(
      [
        [
          call(0, 'read_file', { path: 'src/a.ts' }),
          call(1, 'read_file', { path: '.env' }),
          call(2, 'read_file', { path: 'src/b.ts' }),
        ],
        [text('ok')],
      ],
      { approvals, files: { 'src/a.ts': 'a', 'src/b.ts': 'b', '.env': 'KEY=value' } },
    );
    const reads = slowReads(t.workspace, {});
    await t.run();
    expect(approvals.requests).toHaveLength(1);
    expect(approvals.requests[0]!.callId).toBe('c1');
    // The protected file is read last, after its approval; the others did not wait for it.
    expect(reads.log.filter((entry) => entry.startsWith('start'))).toEqual(['start a.ts', 'start b.ts', 'start .env']);
    expect(toolMsgs(t.session).map((m) => [m.toolCallId, m.status])).toEqual([
      ['c0', 'success'],
      ['c1', 'success'],
      ['c2', 'success'],
    ]);
  });

  it('cancels every read in flight and answers each call', async () => {
    const ac = new AbortController();
    const t = setup(
      [[call(0, 'read_file', { path: 'src/a.ts' }), call(1, 'read_file', { path: 'src/b.ts' }), call(2, 'write_file', { path: 'n.ts', content: 'x' })]],
      { files: { 'src/a.ts': 'a', 'src/b.ts': 'b' } },
    );
    const read = t.workspace.readFile.bind(t.workspace);
    t.workspace.readFile = async (abs: string) => {
      ac.abort();
      return read(abs);
    };
    const outcome = await t.run({ signal: ac.signal });
    expect(outcome.reason).toBe('cancelled');
    expect(toolMsgs(t.session).map((m) => [m.toolCallId, m.status])).toEqual([
      ['c0', 'cancelled'],
      ['c1', 'cancelled'],
      ['c2', 'cancelled'],
    ]);
    expect(t.workspace.writes).toEqual([]);
  });

  it('stops on repeated identical failures inside a batch of reads', async () => {
    const t = setup([
      [call(0, 'read_file', { path: 'missing.ts' }), call(1, 'read_file', { path: 'missing.ts' }), call(2, 'read_file', { path: 'missing.ts' }), call(3, 'read_file', { path: 'src/a.ts' })],
    ]);
    const outcome = await t.run();
    expect(outcome.error?.kind).toBe('loop_guard');
    expect(toolMsgs(t.session).map((m) => m.status)).toEqual(['error', 'error', 'error', 'cancelled']);
  });
});

describe('AgentRunner token calibration', () => {
  const contexts = (events: AgentEvent[]) =>
    events.flatMap((e) => (e.type === 'context' ? [e.estimatedTokens] : []));
  const usage = (promptTokens: number) => ({ type: 'usage' as const, promptTokens });
  /** Two requests: a read, then the answer. `report` says what the server counted for the first one. */
  const twoTurns = (report?: number) => [
    [call(0, 'read_file', { path: 'src/a.ts' }), ...(report ? [usage(report)] : [])],
    [text('ok')],
  ];

  it('estimates the next request with the ratio the server reported', async () => {
    const control = setup(twoTurns());
    await control.run();
    const [first, second] = contexts(control.events);
    expect(first).toBeGreaterThan(1000);

    // The server counted fewer tokens than estimated: the next estimate shrinks towards its count.
    const sparse = setup(twoTurns(Math.round(first! * 0.8)));
    await sparse.run();
    const [sparseFirst, sparseSecond] = contexts(sparse.events);
    expect(sparseFirst).toBe(first);
    expect(sparseSecond).toBeLessThan(second!);

    // It counted more: the next estimate grows.
    const dense = setup(twoTurns(Math.round(first! * 1.3)));
    await dense.run();
    expect(contexts(dense.events)[1]).toBeGreaterThan(second!);
  });

  it('starts every run from the fixed ratio', async () => {
    /** Two runs in one chat; only the first run's usage report differs. */
    const twoRuns = async (report?: number) => {
      const t = setup([...twoTurns(report), [text('again')]]);
      await t.run();
      const first = contexts(t.events);
      t.session.messages.push({ role: 'user', id: 'u2', content: 'go', createdAt: 0 });
      t.events.length = 0;
      await t.run();
      return { first, second: contexts(t.events) };
    };
    const plain = await twoRuns();
    const calibrated = await twoRuns(100_000);
    // The report changed the estimates of the first run...
    expect(calibrated.first[1]).toBeGreaterThan(plain.first[1]!);
    // ...but the next run starts again from 3.5 characters per token.
    expect(calibrated.second[0]).toBe(plain.second[0]);
  });
});

describe('AgentRunner context overflow', () => {
  const overflow = () =>
    new ProviderError('context_length', "HTTP 400: This model's maximum context length is 4000 tokens", 'Start a new chat', 400);
  /** A model without tools, so the requests carry only the conversation, and a window it almost fills. */
  const model = { id: 'm', toolMode: 'none' as const, contextWindow: 4000, maxOutputTokens: 500 };
  /** Earlier exchanges that fit the budget by Sovran's estimate. */
  const history = (session: Session) => {
    const earlier = [1, 2, 3].flatMap((n) => [
      { role: 'user' as const, id: `q${n}`, content: `question ${n} ${'x'.repeat(1750)}`, createdAt: 0 },
      { role: 'assistant' as const, id: `a${n}`, content: `answer ${n} ${'y'.repeat(1750)}`, createdAt: 0 },
    ]);
    session.messages.unshift(...earlier);
  };
  const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'notice' ? [e.message] : []));

  it('sends less of the conversation once when the server finds it too long', async () => {
    const t = setup([overflow(), [text('ok')]]);
    history(t.session);
    const outcome = await t.run({ model });
    expect(outcome.reason).toBe('completed');
    expect(t.provider.requests).toHaveLength(2);
    expect(t.provider.requests[1]!.messages.length).toBeLessThan(t.provider.requests[0]!.messages.length);
    expect(notices(t.events).some((n) => n.includes('did not fit in the context window'))).toBe(true);
    // The refused attempt leaves nothing in the transcript.
    expect(t.session.messages.filter((m) => m.role === 'assistant' && m.error)).toEqual([]);
  });

  it('summarizes earlier messages instead, when automatic compaction is on', async () => {
    const t = setup([overflow(), [text('## Goal\nAnswer the questions')], [text('ok')]]);
    history(t.session);
    const outcome = await t.run({ model, autoCompact: true });
    expect(outcome.reason).toBe('completed');
    expect(t.session.compaction?.summary).toContain('Answer the questions');
    expect(t.events.map((e) => e.type)).toContain('compacted');
  });

  it('asks for a longer summary on a model with an extra large window only', async () => {
    const summaryRequest = async (contextWindow: number | undefined) => {
      const t = setup([[text('## Goal\nAnswer the questions')]]);
      history(t.session);
      const compacted = await t.runner.compact({
        session: t.session,
        model: { id: 'm', contextWindow },
        settings,
        signal: new AbortController().signal,
        emit: (e) => t.events.push(e),
      });
      expect(compacted).toBe(true);
      const request = t.provider.requests[0]!;
      return { maxTokens: request.maxTokens, system: String(request.messages[0]!.content) };
    };
    const small = await summaryRequest(undefined);
    expect(small.maxTokens).toBe(1200);
    expect(small.system).toBe(SUMMARY_SYSTEM_PROMPT);
    const large = await summaryRequest(131_072);
    expect(large.maxTokens).toBe(8000);
    expect(large.system).toBe(DETAILED_SUMMARY_SYSTEM_PROMPT);
  });

  it('reports a second refusal in the same run', async () => {
    const t = setup([overflow(), overflow(), [text('never')]]);
    history(t.session);
    const outcome = await t.run({ model });
    expect(outcome).toMatchObject({ reason: 'error', error: { kind: 'context_length', hint: 'Start a new chat' } });
    expect(t.provider.requests).toHaveLength(2);
  });
});

describe('AgentRunner questions', () => {
  const ask = (n = 0) => call(n, 'ask_user', { question: `Where ${n}?`, options: [{ label: 'Env', detail: 'At start' }, { label: 'Table' }] });

  it('shows the question once and gives the model the answer, in every mode', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: true, answer: ' Both, please ' }));
    // "Always ask" has nothing to approve here: the question itself is what the user sees.
    const policy = { ...settings.policy, forceAskTools: ['ask_user'] };
    const t = setup([[ask()], [text('ok')]], { approvals });
    await t.run({ mode: 'plan', settings: { ...settings, policy } });
    expect(approvals.requests).toHaveLength(1);
    expect(approvals.requests[0]).toMatchObject({ title: 'Where 0?', detail: { kind: 'question', options: [{ label: 'Env', detail: 'At start' }, { label: 'Table' }] } });
    expect(toolMsgs(t.session)[0]).toMatchObject({ status: 'success', content: 'The user answered: Both, please', summary: 'Both, please' });
  });

  it('tells the model to decide when the user skips, and after three questions', async () => {
    const approvals = new ScriptedApprovals(() => ({ approved: false }));
    const t = setup([[ask(0), ask(1)], [ask(2), ask(3)], [text('ok')]], { approvals });
    const outcome = await t.run();
    expect(outcome.reason).toBe('completed');
    expect(approvals.requests.map((r) => r.title)).toEqual(['Where 0?', 'Where 1?', 'Where 2?']);
    const results = toolMsgs(t.session);
    expect(results.map((m) => m.status)).toEqual(['success', 'success', 'success', 'success']);
    expect(results[0]!.content).toMatch(/skipped the question.*state the assumption/);
    expect(results[3]!.content).toMatch(/already asked 3 questions/);
  });

  it('ends with the run when it is stopped while the question waits', async () => {
    const abort = new AbortController();
    const approvals = new ScriptedApprovals(() => { abort.abort(); throw new Error('cancelled'); });
    const t = setup([[ask()], [text('ok')]], { approvals });
    expect((await t.run({ signal: abort.signal })).reason).toBe('cancelled');
    expect(toolMsgs(t.session)[0]!.status).toBe('cancelled');
  });
});

describe('AgentRunner commands that only read', () => {
  const files = { 'src/a.ts': 'const a = 1;\n', '.env': 'TOKEN=1\n' };
  const readOnly = { ...settings, policy: { ...settings.policy, allowReadOnlyCommands: true } };
  /** Runs one command and says whether it asked, and with what. */
  const attempt = async (command: string, policy: Partial<AgentSettings['policy']> = {}, over: Partial<RunOptions> = {}) => {
    const process = new FakeProcess();
    process.findsPrograms = async () => true;
    const t = setup([[call(0, 'execute_terminal', { command })], [text('ok')]], { files, process });
    await t.run({ settings: { ...readOnly, policy: { ...readOnly.policy, ...policy } }, ...over });
    const [request] = t.approvals.requests;
    return { process, asked: !!request, detail: request?.detail, result: toolMsgs(t.session)[0]! };
  };

  it('runs them without asking and says so', async () => {
    const r = await attempt('ls src && cat src/a.ts | head -5');
    expect(r.asked).toBe(false);
    expect(r.result).toMatchObject({ status: 'success', autoApproved: 'Ran without asking (it only reads).' });
    expect(r.process.readOnly).toEqual([true]);
  });

  it('runs an allowed command inside a longer one, and names the part that asks', async () => {
    const allowed = await attempt('npm test 2>&1 | tail -20');
    expect(allowed.result.autoApproved).toContain('in your allowed commands');
    expect(allowed.process.readOnly).toEqual([false]);
    const asks = await attempt('npm run build 2>&1 | tail -20');
    expect(asks.detail).toMatchObject({ kind: 'command', asksFor: 'npm run build' });
    // Two different parts, or one fed by a pipe: there is no single command to allow.
    expect((await attempt('npm run a && npm run b')).detail).not.toHaveProperty('asksFor');
    expect((await attempt('cat src/a.ts | npm run a')).detail).not.toHaveProperty('asksFor');
  });

  it('still asks for everything that asked before for a reason', async () => {
    for (const command of ['cat .env', 'cat .e*', 'grep -r TOKEN .', 'cat ../x', 'ls > out.txt', 'git push && ls'])
      expect((await attempt(command)).asked, command).toBe(true);
    expect((await attempt('ls src', { alwaysAskCommands: [{ command: 'ls' }] })).asked).toBe(true);
    expect((await attempt('ls src', { forceAskTools: ['execute_terminal'] })).asked).toBe(true);
    // Someone who reviews every read reviews these too.
    expect((await attempt('cat src/a.ts', { forceAskTools: ['read_file'] })).asked).toBe(true);
    expect((await attempt('ls src', { allowReadOnlyCommands: false })).asked).toBe(true);
    expect((await attempt('npm test | tail -5', { allowReadOnlyCommands: false })).asked).toBe(true);
    expect((await attempt('ls src', {}, { mode: 'plan' })).result.status).toBe('denied');
  });

  it('asks when the shell or the programs are not known', async () => {
    const t = setup([[call(0, 'execute_terminal', { command: 'ls src' })], [text('ok')]], { files });
    await t.run({ settings: readOnly });
    expect(t.approvals.requests).toHaveLength(1);
  });
});

describe('AgentRunner edits that do not match', () => {
  const attempt = (path: string): ConstructorParameters<typeof ScriptedProvider>[0] => [
    [call(0, 'edit_file', { path, old_string: 'token = "guess"', new_string: 'x' })],
    [text('ok')],
  ];
  const files = { 'src/a.ts': 'token = "abc";\n', '.env': 'token = "secret-value"\n' };

  it('shows the closest lines, so the model corrects the call without another read', async () => {
    const t = setup(attempt('src/a.ts'), { files });
    await t.run();
    expect(toolMsgs(t.session)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('1: token = "abc";') });
  });

  it('never shows lines the model could not read without asking', async () => {
    const t = setup(attempt('.env'), { files });
    await t.run();
    expect(toolMsgs(t.session)[0]!.content).toContain('was not found');
    expect(toolMsgs(t.session)[0]!.content).not.toContain('secret-value');
    const review = setup(attempt('src/a.ts'), { files });
    await review.run({ settings: { ...settings, policy: { ...settings.policy, forceAskTools: ['read_file'] } } });
    expect(toolMsgs(review.session)[0]!.content).not.toContain('abc');
  });
});

describe('AgentRunner refusal guard', () => {
  /** An edit whose search text is not in the file, different each time so the identical-failure guard never fires. */
  const miss = (n: number) => [call(0, 'edit_file', { path: 'src/a.ts', old_string: `missing ${n}`, new_string: 'x' })];
  const range = (count: number, from = 0) => Array.from({ length: count }, (_, i) => from + i);

  it('stops after five calls to one tool in a row that could not run, even with different arguments', async () => {
    const t = setup([...range(6).map(miss), [text('never')]]);
    const outcome = await t.run();
    expect(outcome).toMatchObject({ reason: 'error', error: { kind: 'loop_guard' } });
    expect(outcome.error?.message).toContain('5 calls to edit_file in a row could not run');
    expect(t.provider.requests).toHaveLength(5);
    expect(t.approvals.requests).toHaveLength(0);
  });

  it('starts counting again once a call to the tool runs', async () => {
    const edit = [call(0, 'edit_file', { path: 'src/a.ts', old_string: 'a = 1', new_string: 'a = 2' })];
    const t = setup([...range(4).map(miss), edit, ...range(4, 4).map(miss), [text('done')]]);
    expect((await t.run()).reason).toBe('completed');
    expect(t.workspace.get('src/a.ts')).toContain('a = 2');
  });

  it('never counts commands that fail or actions the user rejects', async () => {
    const failing = new FakeProcess({ exitCode: 1, output: 'FAIL' });
    const commands = range(10).map((n) => [call(0, 'execute_terminal', { command: `npm test -- case${n}` })]);
    const t = setup([...commands, [text('done')]], { process: failing });
    expect((await t.run({ settings: { ...settings, maxIterations: 20 } })).reason).toBe('completed');
    expect(failing.commands).toHaveLength(10);

    const edits = range(6).map((n) => [call(0, 'edit_file', { path: 'src/a.ts', old_string: 'a = 1', new_string: `a = ${n + 10}` })]);
    const rejected = setup([...edits, [text('done')]], { approvals: new ScriptedApprovals(() => ({ approved: false })) });
    expect((await rejected.run()).reason).toBe('completed');
    expect(rejected.approvals.requests).toHaveLength(6);
  });
});

describe('AgentRunner user instructions', () => {
  it('sends them in the system prompt and lists them in the context sent', async () => {
    const t = setup([[text('ok')]]);
    await t.run({ userInstructions: 'Answer in Italian.' });
    expect(t.provider.requests[0]!.messages[0]!.content).toContain('# User instructions (from Sovran settings)\nAnswer in Italian.');
    const context = t.events.find((e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context')!;
    expect(context.sources?.[0]).toMatchObject({ origin: 'user-instructions', external: true });
  });
});
