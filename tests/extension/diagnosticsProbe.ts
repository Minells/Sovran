// Bundled only into the smoke runner's temporary directory, never exported by the product extension.
import { CheckpointRecorder } from '../../src/core/checkpoints/checkpoints';
import { createBuiltinRegistry } from '../../src/core/tools/builtin';
import { FileErrors } from '../../src/extension/adapters/FileErrors';
import { VscodeWorkspace } from '../../src/extension/adapters/VscodeWorkspace';

export async function readDiagnostics(args: unknown) {
  const tool = createBuiltinRegistry().get('get_diagnostics')!;
  const workspace = new CheckpointRecorder(new VscodeWorkspace());
  const unexpectedProcess = async (): Promise<never> => {
    throw new Error('Diagnostics must not spawn a process.');
  };
  return tool.execute(
    tool.schema.parse(args),
    {
      workspace,
      process: { run: unexpectedProcess, runFile: unexpectedProcess },
      signal: new AbortController().signal,
      settings: { protectedPaths: ['**/.env'], maxToolResultChars: 2000, terminalTimeoutMs: 1000 },
    },
    { paths: [] },
  );
}

/**
 * Edits files like the agent does, with what each edit reports back. The language service answers about `ready` first:
 * an edit waits for it two seconds at most, and on a slow machine its start takes longer.
 */
export async function editFiles(steps: ReadonlyArray<{ tool: string; args: unknown }>, ready: string) {
  const registry = createBuiltinRegistry();
  const errors = new FileErrors();
  const started = await errors.check([ready], { changed: false, signal: new AbortController().signal, timeoutMs: 60_000 });
  if (!started.length) throw new Error('The TypeScript service did not start.');
  const workspace = new CheckpointRecorder(new VscodeWorkspace(undefined, errors));
  const unexpectedProcess = async (): Promise<never> => {
    throw new Error('An edit must not spawn a process.');
  };
  const recentFiles = new Map<string, readonly string[]>();
  try {
    const results: Array<{ content: string; ms: number }> = [];
    for (const step of steps) {
      const tool = registry.get(step.tool)!;
      const args = tool.schema.parse(step.args);
      const ctx = {
        workspace,
        process: { run: unexpectedProcess, runFile: unexpectedProcess },
        signal: new AbortController().signal,
        settings: { protectedPaths: ['**/.env'], maxToolResultChars: 20_000, terminalTimeoutMs: 1000 },
        mayRead: () => true,
        recentFiles,
      };
      const prepared = tool.prepare ? await tool.prepare(args, ctx) : { paths: [] };
      const started = Date.now();
      results.push({ content: (await tool.execute(args, ctx, prepared)).content, ms: Date.now() - started });
    }
    return results;
  } finally {
    errors.dispose();
  }
}
