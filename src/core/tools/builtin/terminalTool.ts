import { z } from 'zod';
import { checkCommand } from '../../permissions/commandParts';
import { commandPathRisks, commandRiskHints } from '../../permissions/commands';
import { resolveAndVerify } from '../../security/paths';
import { isTestCommand } from '../../sessions/task';
import { ToolError, defineTool, type ToolContext } from '../types';

interface TerminalState {
  cwd: string;
  cwdRelative: string;
}

/** The parts of a command Sovran understands completely, for the policy; undefined when it asks as a whole. */
async function understood(command: string, cwd: string, ctx: ToolContext) {
  const checks = await checkCommand(command, {
    cwd,
    workspace: ctx.workspace,
    protectedPaths: ctx.settings.protectedPaths,
  });
  if (!checks) return undefined;
  const programs = [...new Set(checks.map((c) => c.program))];
  const outside = ctx.workspace.roots().map((r) => r.path);
  return (await ctx.process.findsPrograms?.(programs, { cwd, outside })) ? checks : undefined;
}

export const executeTerminalTool = defineTool({
  name: 'execute_terminal',
  risk: 'execute',
  description:
    'Run a shell command in the workspace and return its output and exit code. The user approves commands that can change something. Long output is shortened by itself: do not pipe it into head or tail, which hides the exit code. Avoid interactive or never-ending commands (watchers, dev servers).',
  schema: z.object({
    command: z.string().min(1).max(4000),
    cwd: z.string().optional().describe('Workspace-relative working directory (default: workspace root)'),
    timeout_seconds: z.number().int().min(1).max(3600).optional(),
    verification: z.boolean().optional().describe('Set when the command verifies the task, such as lint or typecheck.'),
  }),
  label: (a) => a.command,
  async prepare(a, ctx) {
    const resolved = await resolveAndVerify(a.cwd ?? '.', ctx.workspace);
    const stat = await ctx.workspace.stat(resolved.absolute);
    if (!stat || stat.type !== 'directory') throw new ToolError(`Working directory ${resolved.relative} does not exist.`);
    const state: TerminalState = { cwd: resolved.absolute, cwdRelative: resolved.relative };
    // Commands can read files the read tools protect, so the paths they name are checked too.
    const risks = commandPathRisks(a.command, {
      protectedPaths: ctx.settings.protectedPaths,
      roots: ctx.workspace.roots().map((r) => r.path),
    });
    const parts = await understood(a.command, resolved.absolute, ctx);
    const warnings = [...new Set([...commandRiskHints(a.command), ...risks])];
    return {
      paths: [],
      command: a.command,
      ...(parts ? { commandParts: parts } : {}),
      risks,
      state,
      approval: { kind: 'command', command: a.command, cwd: resolved.relative, warnings },
    };
  },
  async execute(a, ctx, prepared) {
    const { cwd, cwdRelative } = prepared.state as TerminalState;
    const timeoutMs = a.timeout_seconds ? a.timeout_seconds * 1000 : ctx.settings.terminalTimeoutMs;
    const r = await ctx.process.run(a.command, {
      cwd,
      timeoutMs,
      signal: ctx.signal,
      maxOutputChars: ctx.settings.maxToolResultChars,
      onOutput: ctx.onOutput,
      ...(prepared.commandParts?.every((p) => p.reads) ? { readOnly: true } : {}),
    });
    const status = r.cancelled
      ? 'cancelled by the user'
      : r.timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s and was terminated`
        : `exit code ${r.exitCode ?? `signal ${r.signal ?? 'unknown'}`}`;
    const output = r.output.trim() || '(no output)';
    return {
      content: `$ ${a.command}\n[${status}${r.truncated ? ', output truncated' : ''}]\n${output}`,
      isError: r.cancelled || r.timedOut || r.exitCode !== 0,
      summary: r.timedOut ? 'timed out' : r.cancelled ? 'cancelled' : `exit ${r.exitCode ?? '?'} · ${(r.durationMs / 1000).toFixed(1)}s`,
      display: {
        kind: 'command', command: a.command, cwd: cwdRelative, output: r.output,
        exitCode: r.exitCode, timedOut: r.timedOut, cancelled: r.cancelled, signal: r.signal,
        startError: r.startError, verification: a.verification || isTestCommand(a.command),
      },
    };
  },
});
