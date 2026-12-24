import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SHELL_OPERATORS_HINT } from '../../src/core/permissions/commands';
import type { ApprovalRequest } from '../../src/core/ports';

const shown = vi.hoisted(() => ({ messages: [] as string[], context: [] as unknown[] }));

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: async (message: string) => {
      shown.messages.push(message);
      return undefined;
    },
  },
  commands: { executeCommand: async (...args: unknown[]) => void shown.context.push(args) },
  Uri: { from: (u: unknown) => u },
}));

const { ApprovalCoordinator } = await import('../../src/extension/approvals');
type Host = ConstructorParameters<typeof ApprovalCoordinator>[0];
type Diff = ConstructorParameters<typeof ApprovalCoordinator>[1];

function setup(over: Partial<Host> = {}) {
  const changed: string[] = [];
  const allowed: string[] = [];
  const diff = { register: vi.fn(), show: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const warnings: string[] = [];
  const host: Host = {
    changed: (id) => void changed.push(id),
    visible: () => true,
    reveal: () => {},
    editorColumn: () => undefined,
    activeSessionId: () => 's1',
    openDiffOnProposal: () => false,
    allowCommand: async (entry) => void allowed.push(entry),
    allowMcpTool: async () => {},
    ...over,
  };
  const logger = { info: () => {}, warn: (m: string) => void warnings.push(m), error: () => {}, debug: () => {} };
  const approvals = new ApprovalCoordinator(host, diff as unknown as Diff, logger);
  return { approvals, changed, allowed, diff, warnings };
}

const command = (id: string, cmd = 'npm run build'): ApprovalRequest => ({
  id, callId: `c-${id}`, toolName: 'execute_terminal', title: cmd,
  detail: { kind: 'command', command: cmd, cwd: '.', warnings: [] },
});

beforeEach(() => {
  shown.messages = [];
  shown.context = [];
});

describe('ApprovalCoordinator', () => {
  it('shows a request on its chat until it is answered, and settles it with the answer', async () => {
    const t = setup();
    const answer = t.approvals.request('s1', command('a'), new AbortController().signal);
    expect(t.approvals.viewsFor('s1')).toMatchObject([{ id: 'a', detail: { kind: 'command', allowPrefix: 'npm run build' } }]);
    expect(t.approvals.viewsFor('s2')).toEqual([]);
    expect(t.approvals.awaitingSessions()).toEqual(new Set(['s1']));
    await t.approvals.resolve('a', { approved: true });
    await expect(answer).resolves.toEqual({ approved: true });
    expect(t.approvals.viewsFor('s1')).toEqual([]);
    expect(t.changed).toEqual(['s1', 's1']);
  });

  it('withdraws a request when its run is cancelled while it waits', async () => {
    const t = setup();
    const abort = new AbortController();
    const answer = t.approvals.request('s1', command('a'), abort.signal);
    abort.abort();
    await expect(answer).rejects.toThrow('cancelled');
    expect(t.approvals.awaitingSessions().size).toBe(0);
    await expect(t.approvals.request('s1', command('b'), abort.signal)).rejects.toThrow('cancelled');
  });

  it('offers and saves only the part of a longer command that asks', async () => {
    const t = setup();
    const request = command('a', 'npm test 2>&1 | tail -20');
    request.detail = { kind: 'command', command: request.title, cwd: '.', warnings: [SHELL_OPERATORS_HINT], asksFor: 'npm test' };
    const answer = t.approvals.request('s1', request, new AbortController().signal);
    expect(t.approvals.viewsFor('s1')[0]!.detail).toMatchObject({
      allowPrefix: 'npm test',
      warnings: ['Only "npm test" needs your approval: the rest only reads or is already allowed.'],
    });
    await t.approvals.resolve('a', { approved: true }, 'npm test');
    await answer;
    expect(t.allowed).toEqual(['npm test']);
  });

  it('saves "always allow" only when the entry matches the approved command', async () => {
    const t = setup();
    const first = t.approvals.request('s1', command('a', 'npm test -- a.ts'), new AbortController().signal);
    await t.approvals.resolve('a', { approved: true }, 'rm');
    await first;
    expect(t.allowed).toEqual([]);
    expect(t.warnings).toEqual(['Ignored an allow-list entry that does not match the approved command.']);
    const second = t.approvals.request('s1', command('b', 'npm test -- a.ts'), new AbortController().signal);
    await t.approvals.resolve('b', { approved: true }, 'npm test');
    await second;
    expect(t.allowed).toEqual(['npm test']);
  });

  it('keeps a grant only for the kind of action it describes', async () => {
    const t = setup();
    const answer = t.approvals.request('s1', command('a'), new AbortController().signal);
    await t.approvals.resolve('a', { approved: true, grant: 'session-edits' });
    await expect(answer).resolves.toEqual({ approved: true });
  });

  it('rejects the pending requests of one chat only when its run ends', async () => {
    const t = setup();
    const one = t.approvals.request('s1', command('a'), new AbortController().signal);
    const other = t.approvals.request('s2', command('b'), new AbortController().signal);
    t.approvals.drop('s1');
    await expect(one).resolves.toEqual({ approved: false });
    expect(t.approvals.awaitingSessions()).toEqual(new Set(['s2']));
    await t.approvals.resolve('b', { approved: false });
    await other;
  });

  it('tells the user when nobody can see the request', async () => {
    const t = setup({ visible: () => false });
    void t.approvals.request('s1', command('a'), new AbortController().signal);
    expect(shown.messages).toEqual(['Sovran needs your approval: npm run build']);
    t.approvals.drop('s1');
  });
});
