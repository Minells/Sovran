import * as path from 'node:path';
import type { EditorDiagnostic } from '../ports';
import type { ToolContext } from './types';

/** What a model reads after its own edit: the changed lines with their new numbers, and the errors that are new. */

export const MAX_DIFF_CHARS = 2_000;
export const MAX_NEW_PROBLEMS = 5;
/** How long an edit waits for a language service, in all. It never makes the edit fail. */
export const PROBLEMS_TIMEOUT_MS = 2_000;
/** Files already read in the same request that import the changed one, checked with it. */
const MAX_IMPORTERS = 5;
const MAX_MESSAGE_CHARS = 300;
const SCRIPT = /\.[cm]?[jt]sx?$/i;

/** `12  same`, `13 +added` and `   -removed`, from a unified diff. */
export function numberedDiff(diff: string, maxChars = MAX_DIFF_CHARS): string {
  const lines = diff.split('\n');
  const width = String(Math.max(...lines.map((l) => Number(/^@@ -\S+ \+(\d+)/.exec(l)?.[1] ?? 0)), 0) + lines.length).length;
  const out: string[] = [];
  let size = 0;
  let next = 0;
  for (const [i, l] of lines.entries()) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
    if (hunk) {
      next = Number(hunk[1]);
      if (out.length) out.push('…');
      continue;
    }
    if (!next || !/^[ +-]/.test(l)) continue;
    const row = `${l[0] === '-' ? ' '.repeat(width) : String(next++).padStart(width)} ${l}`;
    size += row.length + 1;
    if (size > maxChars) {
      const left = lines.slice(i).filter((x) => /^[+-]/.test(x)).length;
      if (left) out.push(`[… ${left} more changed line${left === 1 ? '' : 's'}]`);
      break;
    }
    out.push(row);
  }
  return out.join('\n');
}

/** The new numbers of the lines a unified diff adds. */
function addedLines(diff: string): Set<number> {
  const added = new Set<number>();
  let next = 0;
  for (const l of diff.split('\n')) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
    if (hunk) next = Number(hunk[1]);
    else if (!next) continue;
    else if (l.startsWith('+')) added.add(next++);
    else if (l.startsWith(' ')) next++;
  }
  return added;
}

/** The errors of `after` that `before` does not have. Lines move with an edit, so they do not count. */
function newErrors(before: readonly EditorDiagnostic[], after: readonly EditorDiagnostic[]): EditorDiagnostic[] {
  const key = (d: EditorDiagnostic) => `${d.source ?? ''}\n${d.message}`;
  const known = new Map<string, number>();
  for (const d of before) known.set(key(d), (known.get(key(d)) ?? 0) + 1);
  return after.filter((d) => {
    const left = known.get(key(d)) ?? 0;
    known.set(key(d), left - 1);
    return left <= 0;
  });
}

/** Files of this request that import `file` by a relative path or by its name. */
async function importersOf(file: string, ctx: ToolContext): Promise<string[]> {
  if (!SCRIPT.test(file)) return [];
  const bare = (p: string) => p.replace(SCRIPT, '');
  const name = path.basename(bare(file));
  const target = name === 'index' ? path.basename(path.dirname(file)) : name;
  const found: string[] = [];
  // The latest first: they are the most likely to matter.
  for (const [other, paths] of [...(ctx.recentFiles ?? [])].reverse()) {
    if (other === file || !SCRIPT.test(other) || !ctx.mayRead?.(paths)) continue;
    const text = await ctx.workspace.readFile(other).catch(() => '');
    const imports = text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"]([^'"\n]+)['"]/g);
    if ([...imports].some((m) => [name, target].includes(path.posix.basename(bare(m[1]!))))) found.push(other);
    if (found.length === MAX_IMPORTERS) break;
  }
  return found;
}

export interface NewProblem extends EditorDiagnostic {
  /** Absolute path. */
  path: string;
}

/** Runs `write`, and says which errors appeared with it. Knows nothing when the host or the service does not. */
export async function writeAndCheck(
  ctx: ToolContext,
  o: { path: string; exists: boolean; diff: string; report: boolean },
  write: () => Promise<void>,
): Promise<NewProblem[]> {
  const check = ctx.workspace.fileErrors?.bind(ctx.workspace);
  if (!check || !o.report) {
    await write();
    return [];
  }
  // One limit for both questions: a service that is slow before the edit is not waited for again.
  let left = PROBLEMS_TIMEOUT_MS;
  const ask = async (files: readonly string[], changed: boolean) => {
    if (!files.length || left < 50) return [];
    const started = performance.now();
    try {
      return await check(files, { changed, signal: ctx.signal, timeoutMs: left });
    } catch {
      return []; // Problems are an extra: no service, no answer in time, nothing to say.
    } finally {
      left -= performance.now() - started;
    }
  };
  const files = [o.path, ...(await importersOf(o.path, ctx))];
  const before = new Map((await ask(o.exists ? files : files.slice(1), false)).map((f) => [f.path, f.diagnostics]));
  await write();
  const changedLines = addedLines(o.diff);
  return (await ask(files, true)).flatMap((f) => {
    const errors = f.diagnostics.filter((d) => d.severity === 'error');
    const known = before.get(f.path);
    let fresh: EditorDiagnostic[];
    if (known) fresh = newErrors(known.filter((d) => d.severity === 'error'), errors);
    // Nothing is known about the file before the edit: only errors on the lines it wrote are surely its own.
    else fresh = f.path === o.path ? errors.filter((d) => changedLines.has(d.line)) : [];
    return fresh.map((d) => ({ ...d, path: f.path }));
  });
}

/** The new problems as the model reads them. */
export function describeProblems(problems: readonly NewProblem[], relative: (absolute: string) => string): string {
  if (!problems.length) return '';
  const shown = problems.slice(0, MAX_NEW_PROBLEMS).map((p) => {
    const message = p.message.replace(/\s+/g, ' ').trim();
    return `${relative(p.path)}:${p.line}: ${message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message}`;
  });
  const more = problems.length - shown.length;
  return `${problems.length} new error${problems.length === 1 ? '' : 's'} after this edit:\n${shown.join('\n')}${more ? `\n… and ${more} more` : ''}`;
}
