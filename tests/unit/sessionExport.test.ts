import { describe, expect, it } from 'vitest';
import { BUILTIN_COMMANDS, mergeCommands } from '../../src/core/commands/slashCommands';
import { exportFileName, exportMarkdown } from '../../src/core/sessions/export';
import type { Session } from '../../src/core/sessions/model';

const KEY = 'sk-live-0123456789abcdefghijklmnop';

const session = (): Session => ({
  id: 's',
  title: 'Fix the TTL: cache / tests',
  createdAt: Date.UTC(2026, 11, 16, 9),
  updatedAt: 0,
  mode: 'act',
  modelId: 'qwen-coder',
  messages: [
    {
      role: 'user', id: 'u1', content: 'Review src/a.ts like a senior engineer…', display: '/review src/a.ts', createdAt: 0,
      attachments: [{ kind: 'selection', path: 'src/a.ts', startLine: 3, endLine: 9, content: 'SECRET FILE BODY' }],
      images: [{ id: 'h', name: 'Pasted image 1', source: 'pasted', mime: 'image/png', bytes: 10 }],
    },
    {
      role: 'assistant', id: 'a1', content: `Calling the API with ${KEY}.`, reasoning: 'private thoughts', createdAt: 0,
      model: { providerId: 'p', modelId: 'qwen-coder' },
      toolCalls: [{ id: 'c1', name: 'edit_file', arguments: '{}' }],
    },
    {
      role: 'tool', id: 't1', toolCallId: 'c1', toolName: 'edit_file', content: 'ok', status: 'success', durationMs: 12, createdAt: 0,
      summary: 'src/a.ts', autoApproved: 'Auto-edit mode',
      display: { kind: 'diff', path: 'src/a.ts', diff: '-a = 1\n+a = 2\n', added: 1, removed: 1, isNew: false },
    },
    {
      role: 'tool', id: 't2', toolCallId: 'c2', toolName: 'execute_terminal', content: '', status: 'error', createdAt: 0,
      display: {
        kind: 'command', command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" x', cwd: '.',
        output: 'has ``` inside', exitCode: 1, timedOut: false,
      },
    },
    { role: 'tool', id: 't3', toolCallId: 'c3', toolName: 'write_file', content: 'The user rejected this action.', status: 'denied', createdAt: 0 },
    { role: 'assistant', id: 'a2', content: '', error: { kind: 'server', message: 'HTTP 500', hint: 'Try again.' }, createdAt: 0 },
  ],
});

describe('chat export', () => {
  const md = exportMarkdown(session(), { secrets: [KEY], now: Date.UTC(2026, 11, 16, 10) });

  it('writes a header, the messages as typed and the replies', () => {
    expect(md).toMatch(/^# Fix the TTL: cache \/ tests\n\n- Exported: 2026-12-16T10:00:00.000Z\n- Started: 2026-12-16T09:00:00.000Z\n- Model: qwen-coder\n- Mode: Act/);
    expect(md).toContain('## User\n\n/review src/a.ts');
    expect(md).toContain('- `src/a.ts` (lines 3–9)\n- Image: Pasted image 1');
    expect(md).toContain('## Assistant (qwen-coder)');
    expect(md).toContain('> **Error (server):** HTTP 500 Try again.');
  });

  it('leaves out reasoning, attachment contents and the expanded slash command', () => {
    expect(md).not.toContain('private thoughts');
    expect(md).not.toContain('SECRET FILE BODY');
    expect(md).not.toContain('like a senior engineer');
  });

  it('shows each tool call with its outcome, diffs and command output', () => {
    expect(md).toContain('### Tool `edit_file`: src/a.ts (succeeded, 12 ms, without asking: Auto-edit mode)');
    expect(md).toContain('```diff\n-a = 1\n+a = 2\n```');
    expect(md).toContain('### Tool `execute_terminal` (failed)');
    expect(md).toContain('````console\n$ curl');
    expect(md).toContain('In `.`, exit code 1.');
    expect(md).toContain('### Tool `write_file` (not run)');
  });

  it('masks the keys Sovran holds and credential-like text', () => {
    expect(md).not.toContain(KEY);
    expect(md).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  });

  it('names the file after the title', () => {
    expect(exportFileName(session())).toBe('fix-the-ttl-cache-tests.md');
    expect(exportFileName({ ...session(), title: '???' })).toBe('chat.md');
  });

  it('is an action that workspace commands cannot replace', () => {
    expect(BUILTIN_COMMANDS.find((c) => c.name === 'export')?.kind).toBe('action');
    const merged = mergeCommands([{ name: 'export', description: 'x', kind: 'prompt', source: 'workspace', template: 'x' }]);
    expect(merged.find((c) => c.name === 'export')?.source).toBe('builtin');
  });
});
