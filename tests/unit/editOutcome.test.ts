/** What an edit tells the model: the changed lines and the errors it caused (plan 3.2). */
import { describe, expect, it } from 'vitest';
import type { EditorDiagnostic, WorkspacePort } from '../../src/core/ports';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { numberedDiff } from '../../src/core/tools/editOutcome';
import { makeDiff } from '../../src/core/tools/edits';
import type { ToolContext } from '../../src/core/tools/types';
import { FakeProcess, MemoryWorkspace } from '../fixtures/fakes';

const error = (line: number, message: string): EditorDiagnostic => ({ line, message, severity: 'error', source: 'ts' });

/** A language service that sees an error in every line with `BAD`, and in the files that use what `a.ts` lost. */
function setup(files: Record<string, string>, over: Partial<ToolContext> = {}, service?: WorkspacePort['fileErrors']) {
  const ws = new MemoryWorkspace(files);
  const asked: Array<{ files: string[]; changed: boolean }> = [];
  const errorsIn = (text: string) =>
    text.split('\n').flatMap((l, i) => (l.includes('BAD') ? [error(i + 1, `bad: ${l.trim()}`)] : []));
  const workspace = Object.assign(ws, {
    fileErrors:
      service ??
      (async (paths: readonly string[], o: { changed: boolean }) => {
        asked.push({ files: paths.map((p) => p.split(/[\\/]/).pop()!), changed: o.changed });
        return paths.map((path) => {
          const text = ws.files.get(path) ?? '';
          const broken = text.includes("from './a'") && !ws.get('src/a.ts')?.includes('keep');
          return { path, diagnostics: [...errorsIn(text), ...(broken ? [error(1, 'no exported member keep')] : [])] };
        });
      }),
  });
  const ctx: ToolContext = {
    workspace,
    process: new FakeProcess(),
    signal: new AbortController().signal,
    settings: { terminalTimeoutMs: 1000, maxToolResultChars: 20_000, protectedPaths: ['**/.env'] },
    mayRead: (paths) => !paths.some((p) => p.endsWith('.env')),
    recentFiles: new Map(),
    ...over,
  };
  const registry = createBuiltinRegistry();
  const use = async (name: string, args: Record<string, unknown>) => {
    const tool = registry.get(name)!;
    const parsed = tool.schema.parse(args);
    return tool.execute(parsed, ctx, tool.prepare ? await tool.prepare(parsed, ctx) : { paths: [] });
  };
  return { ws, asked, use };
}

describe('the outcome of an edit', () => {
  it('gives the changed lines with their new numbers, and only the errors that are new', async () => {
    const t = setup({ 'src/a.ts': 'one\nBAD old\nkeep\nfour\n' });
    const r = await t.use('edit_file', { path: 'src/a.ts', old_string: 'one\n', new_string: 'one\nextra\nBAD new\n' });
    expect(r.content).toBe(
      [
        'Updated src/a.ts (+2 −0 lines).',
        ' 1  one\n 2 +extra\n 3 +BAD new\n 4  BAD old\n 5  keep\n 6  four',
        '1 new error after this edit:\nsrc/a.ts:3: bad: BAD new',
      ].join('\n\n'),
    );
    expect(r.display).toMatchObject({ kind: 'diff', newProblems: 1 });
  });

  it('checks the files read in the same request that import it', async () => {
    const t = setup({
      'src/a.ts': 'keep\n',
      'src/uses.ts': "import { keep } from './a';\n",
      'src/other.ts': "import x from './b';\n",
      'src/unread.ts': "import { keep } from './a';\n",
    });
    await t.use('read_file', { path: 'src/uses.ts' });
    await t.use('read_file', { path: 'src/other.ts' });
    const r = await t.use('edit_file', { path: 'src/a.ts', old_string: 'keep', new_string: 'gone' });
    expect(t.asked).toEqual([
      { files: ['a.ts', 'uses.ts'], changed: false },
      { files: ['a.ts', 'uses.ts'], changed: true },
    ]);
    expect(r.content).toContain('src/uses.ts:1: no exported member keep');
  });

  it('claims only the lines it wrote when nothing is known about the file before', async () => {
    const t = setup({ 'src/a.py': 'BAD old\nb\n' }, {}, async (paths, o) =>
      o.changed ? [{ path: paths[0]!, diagnostics: [error(1, 'old'), error(2, 'mine')] }] : [],
    );
    const r = await t.use('edit_file', { path: 'src/a.py', old_string: 'b\n', new_string: 'c\n' });
    expect(r.content).toContain('1 new error after this edit:\nsrc/a.py:2: mine');
  });

  it('shows five errors at most, and nothing about a protected file', async () => {
    const t = setup({ 'src/a.ts': 'x\n', '.env': 'SECRET=1\nTOKEN=2\n' });
    const many = await t.use('write_file', { path: 'src/new.ts', content: Array.from({ length: 8 }, (_, i) => `BAD ${i}`).join('\n') });
    expect(many.content).toMatch(/^Created src\/new\.ts \(\+8 −0 lines\)\.\n\n8 new errors after this edit:/);
    expect(many.content).toContain('… and 3 more');
    const secret = await t.use('edit_file', { path: '.env', old_string: 'TOKEN=2', new_string: 'BAD=3' });
    expect(secret.content).toBe('Updated .env (+1 −1 lines).');
  });

  it('never fails or repeats an edit when the service does', async () => {
    const t = setup({ 'src/a.ts': 'x\n' }, {}, async () => {
      throw new Error('gone');
    });
    const r = await t.use('edit_file', { path: 'src/a.ts', old_string: 'x', new_string: 'y' });
    expect(r.content).toBe('Updated src/a.ts (+1 −1 lines).\n\n  -x\n1 +y');
    expect(t.ws.writes).toHaveLength(1);
  });

  it('cuts a long diff and separates its parts', () => {
    const before = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
    const small = numberedDiff(makeDiff('f', before, before.replace('line 5\n', 'five\n').replace('line 300\n', '')).diff);
    expect(small.split('\n')).toContain('  6 +five');
    expect(small.split('\n')).toContain('…');
    expect(small.split('\n')).toContain('    -line 300');
    expect(small.split('\n')).toContain('301  line 301');
    const long = numberedDiff(makeDiff('f', before, before.replaceAll('line', 'row')).diff);
    expect(long.length).toBeLessThan(2_050);
    expect(long).toMatch(/\[… \d+ more changed lines\]$/);
  });
});
