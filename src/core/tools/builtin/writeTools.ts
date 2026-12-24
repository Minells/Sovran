import * as path from 'node:path';
import { isNotebook } from '../../documents/notebook';
import { z } from 'zod';
import { isInside, policyPaths, resolveAndVerify, type ResolvedPath } from '../../security/paths';
import { applySearchReplace, contentHash, isProbablyBinary, isValidUtf8, makeDiff, type SearchReplace } from '../edits';
import { describeProblems, numberedDiff, writeAndCheck } from '../editOutcome';
import { ToolError, defineTool, type PreparedAction, type ToolContext, type ToolResult } from '../types';

interface EditState {
  resolved: ResolvedPath;
  exists: boolean;
  originalHash: string;
  proposed: string;
}

async function readExisting(ctx: ToolContext, resolved: ResolvedPath): Promise<{ exists: boolean; text: string }> {
  const stat = await ctx.workspace.stat(resolved.absolute);
  if (!stat) return { exists: false, text: '' };
  if (stat.type === 'directory') throw new ToolError(`${resolved.relative} is a directory.`);
  // read_file shows its cells, not the JSON an edit would have to match and keep valid.
  if (isNotebook(resolved.absolute))
    throw new ToolError(`${resolved.relative} is a Jupyter notebook: Sovran reads notebooks but does not edit them. Tell the user what to change in which cell.`);
  const text = await ctx.workspace.readFile(resolved.absolute);
  if (isProbablyBinary(text)) throw new ToolError(`${resolved.relative} is a binary file and cannot be edited.`);
  // Text in another encoding (Windows-1252, Shift JIS…) reads as UTF-8 with U+FFFD in place of what could not be
  // decoded. Writing that back would destroy those characters in the whole file, so the edit is refused. A file open
  // in the editor is read from its buffer, already decoded with its own encoding, and never gets here.
  if (text.includes('\uFFFD') && ctx.workspace.readBytes && !isValidUtf8(await ctx.workspace.readBytes(resolved.absolute))) {
    throw new ToolError(
      `${resolved.relative} is not UTF-8 text, so editing it would corrupt its non-ASCII characters. Ask the user to open it in the editor with its encoding, or to convert it to UTF-8.`,
    );
  }
  return { exists: true, text };
}

/** The edits applied, or an error that shows the closest lines if `read_file` could open the file without asking. */
async function edited(ctx: ToolContext, resolved: ResolvedPath, text: string, edits: readonly SearchReplace[]): Promise<string> {
  try {
    return applySearchReplace(text, edits);
  } catch (e) {
    if (!(e instanceof ToolError) || !e.excerpt) throw e;
    if (!ctx.mayRead?.(await policyPaths(resolved, ctx.workspace))) throw e;
    throw new ToolError(`${e.message}\n${e.excerpt}`);
  }
}

async function proposal(
  ctx: ToolContext,
  resolved: ResolvedPath,
  exists: boolean,
  original: string,
  proposed: string,
): Promise<PreparedAction> {
  if (exists && original === proposed) throw new ToolError(`The change would not modify ${resolved.relative}.`);
  const { diff, added, removed } = makeDiff(resolved.relative, original, proposed);
  const state: EditState = { resolved, exists, originalHash: contentHash(original), proposed };
  return {
    // Through a symbolic link, the file that is really written decides whether the path is protected.
    paths: await policyPaths(resolved, ctx.workspace),
    state,
    approval: {
      kind: 'edit',
      path: resolved.relative,
      absolutePath: resolved.absolute,
      isNew: !exists,
      diff,
      added,
      removed,
      originalContent: original,
      proposedContent: proposed,
    },
  };
}

/** A path as the model writes it; in a workspace with several folders it starts with the folder's name. */
function shownPath(absolute: string, ctx: ToolContext): string {
  const roots = ctx.workspace.roots();
  const root = roots.find((r) => isInside(r.path, absolute));
  if (!root) return absolute;
  const local = path.relative(root.path, absolute).split(path.sep).join('/');
  return roots.length > 1 ? `${root.name}/${local}` : local;
}

async function commit(ctx: ToolContext, prepared: PreparedAction): Promise<ToolResult> {
  const state = prepared.state as EditState;
  const current = await readExisting(ctx, state.resolved);
  // Staleness check: never overwrite a file that changed after the user saw the diff.
  if (current.exists !== state.exists || contentHash(current.text) !== state.originalHash) {
    throw new ToolError(`${state.resolved.relative} changed while the edit was awaiting approval. Re-read it and propose the change again.`);
  }
  const approval = prepared.approval;
  const stats = approval?.kind === 'edit' ? approval : undefined;
  const file = state.resolved.absolute;
  // A protected file was approved for this change, not for reading what is around it.
  const report = ctx.mayRead?.(prepared.paths) ?? false;
  const problems = await writeAndCheck(
    ctx,
    { path: file, exists: state.exists, diff: stats?.diff ?? '', report },
    () => ctx.workspace.writeFile(file, state.proposed),
  );
  ctx.recentFiles?.set(file, prepared.paths);
  const added = stats?.added ?? 0;
  const removed = stats?.removed ?? 0;
  return {
    content: [
      `${state.exists ? 'Updated' : 'Created'} ${state.resolved.relative} (+${added} −${removed} lines).`,
      // The model has just written all of a new file.
      report && state.exists && stats ? numberedDiff(stats.diff) : '',
      describeProblems(problems, (p) => shownPath(p, ctx)),
    ]
      .filter(Boolean)
      .join('\n\n'),
    summary: `+${added} −${removed}`,
    display: stats ? { kind: 'diff', path: stats.path, diff: stats.diff, added, removed, isNew: stats.isNew, ...(problems.length ? { newProblems: problems.length } : {}) } : undefined,
  };
}

export const writeFileTool = defineTool({
  name: 'write_file',
  risk: 'write',
  description:
    'Create a new file or completely replace an existing one with the given content. Prefer edit_file or apply_diff for changes to existing files.',
  schema: z.object({
    path: z.string().min(1).describe('Workspace-relative file path'),
    content: z.string().describe('The complete file content'),
  }),
  label: (a) => a.path,
  async prepare(a, ctx) {
    const resolved = await resolveAndVerify(a.path, ctx.workspace);
    const existing = await readExisting(ctx, resolved);
    return proposal(ctx, resolved, existing.exists, existing.text, a.content);
  },
  execute: (_a, ctx, prepared) => commit(ctx, prepared),
});

export const editFileTool = defineTool({
  name: 'edit_file',
  risk: 'write',
  description:
    'Replace an exact text fragment in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first.',
  schema: z.object({
    path: z.string().min(1),
    old_string: z.string().min(1).describe('Exact existing text to replace'),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().default(false),
  }),
  label: (a) => a.path,
  async prepare(a, ctx) {
    const resolved = await resolveAndVerify(a.path, ctx.workspace);
    const existing = await readExisting(ctx, resolved);
    if (!existing.exists) throw new ToolError(`File not found: ${resolved.relative}. Use write_file to create it.`);
    const next = await edited(ctx, resolved, existing.text, [{ search: a.old_string, replace: a.new_string, replaceAll: a.replace_all }]);
    return proposal(ctx, resolved, true, existing.text, next);
  },
  execute: (_a, ctx, prepared) => commit(ctx, prepared),
});

export const applyDiffTool = defineTool({
  name: 'apply_diff',
  risk: 'write',
  description:
    'Apply several search/replace edits to one file atomically. Each search must match exactly once. Use for multiple related changes in the same file.',
  schema: z.object({
    path: z.string().min(1),
    edits: z
      .array(z.object({ search: z.string().min(1), replace: z.string() }))
      .min(1)
      .max(50)
      .describe('Edits applied in order'),
  }),
  label: (a) => `${a.path} (${a.edits.length} edits)`,
  async prepare(a, ctx) {
    const resolved = await resolveAndVerify(a.path, ctx.workspace);
    const existing = await readExisting(ctx, resolved);
    if (!existing.exists) throw new ToolError(`File not found: ${resolved.relative}. Use write_file to create it.`);
    const next = await edited(ctx, resolved, existing.text, a.edits);
    return proposal(ctx, resolved, true, existing.text, next);
  },
  execute: (_a, ctx, prepared) => commit(ctx, prepared),
});
