import * as vscode from 'vscode';
import type { EditorDiagnostic, FileDiagnostics } from '../../core/ports';

const TS_EXTENSION = 'vscode.typescript-language-features';
const SCRIPT = /\.[cm]?[jt]sx?$/i;

interface TsDiagnostic {
  message?: unknown;
  category?: unknown;
  code?: unknown;
  startLocation?: { line?: unknown };
}

const extensionOf = (file: string) => /\.[^./\\]+$/.exec(file)?.[0].toLowerCase() ?? '';

/**
 * The errors of files that may not be open in a tab. TypeScript and JavaScript: VS Code publishes problems only for
 * files in a tab, so its own service is asked, with a command that is not a documented API. Other languages: the
 * Problems collection, which their servers also fill for documents opened without a tab.
 */
export class FileErrors implements vscode.Disposable {
  /** How many times each file's problems were published, to know when they follow an edit. */
  private readonly published = new Map<string, number>();
  private readonly before = new Map<string, number>();
  /** Whether something publishes problems for a kind of file; `false` after waiting for it in vain. */
  private readonly active = new Map<string, boolean>();
  private readonly waiting = new Set<() => void>();
  private readonly subscription: vscode.Disposable;

  constructor() {
    this.subscription = vscode.languages.onDidChangeDiagnostics((e) => {
      for (const uri of e.uris) {
        if (uri.scheme !== 'file') continue;
        this.published.set(uri.fsPath, (this.published.get(uri.fsPath) ?? 0) + 1);
        this.active.set(extensionOf(uri.fsPath), true);
      }
      for (const wake of this.waiting) wake();
    });
  }

  dispose() {
    this.subscription.dispose();
    this.waiting.clear();
  }

  /** Files nothing is known about are left out. `changed`: the first file was just written. */
  async check(files: readonly string[], o: { changed: boolean; signal: AbortSignal; timeoutMs: number }): Promise<FileDiagnostics[]> {
    const first = files[0];
    if (!first || o.signal.aborted) return [];
    const found: FileDiagnostics[] = [];
    let done = false;
    const work = (async () => {
      for (const file of files) {
        const diagnostics = SCRIPT.test(file) ? await this.fromTypeScript(file) : await this.fromProblems(file, o.changed && file === first, o);
        if (done) return;
        if (diagnostics) found.push({ path: file, diagnostics });
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, o.timeoutMs);
      onAbort = resolve;
      o.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      done = true;
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onAbort!);
      work.catch(() => undefined);
    }
    return [...found];
  }

  private async fromTypeScript(file: string): Promise<EditorDiagnostic[] | undefined> {
    const extension = vscode.extensions.getExtension(TS_EXTENSION);
    if (!extension) return undefined;
    if (!extension.isActive) await extension.activate();
    await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const all: EditorDiagnostic[] = [];
    for (const command of ['syntacticDiagnosticsSync', 'semanticDiagnosticsSync']) {
      const reply = await vscode.commands.executeCommand<{ body?: unknown } | undefined>('typescript.tsserverRequest', command, {
        file, // Text: VS Code 1.95 does not convert a Uri.
        includeLinePosition: true,
      });
      if (!Array.isArray(reply?.body)) return undefined;
      for (const d of reply.body as TsDiagnostic[]) {
        const line = d.startLocation?.line;
        if (d.category !== 'error' || typeof d.message !== 'string' || typeof line !== 'number') continue;
        all.push({ line, severity: 'error', message: `${d.message}${typeof d.code === 'number' ? ` (ts ${d.code})` : ''}`, source: 'ts' });
      }
    }
    return all;
  }

  private async fromProblems(
    file: string,
    written: boolean,
    o: { signal: AbortSignal; timeoutMs: number },
  ): Promise<EditorDiagnostic[] | undefined> {
    const seen = this.published.get(file) ?? 0;
    const kind = extensionOf(file);
    if (!written) {
      this.before.set(file, seen);
      return seen ? this.problems(file) : undefined;
    }
    const known = this.before.get(file) ?? 0;
    this.before.delete(file);
    // Nothing publishes problems for this kind of file: waiting again would only slow every edit down.
    if (this.active.get(kind) === false) return undefined;
    const arrived = await this.publishedAfter(file, known, o);
    if (!arrived) {
      if (!this.active.get(kind) && !o.signal.aborted) this.active.set(kind, false);
      return undefined;
    }
    return this.problems(file);
  }

  private publishedAfter(file: string, known: number, o: { signal: AbortSignal; timeoutMs: number }): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        o.signal.removeEventListener('abort', finish);
        this.waiting.delete(wake);
        resolve((this.published.get(file) ?? 0) > known);
      };
      const wake = () => {
        if ((this.published.get(file) ?? 0) > known) finish();
      };
      // Just under the limit of the whole check, so that waiting in vain is noticed here.
      const timer = setTimeout(finish, o.timeoutMs * 0.9);
      o.signal.addEventListener('abort', finish, { once: true });
      this.waiting.add(wake);
      wake();
    });
  }

  private problems(file: string): EditorDiagnostic[] {
    return vscode.languages
      .getDiagnostics(vscode.Uri.file(file))
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error)
      .map((d) => ({ line: d.range.start.line + 1, severity: 'error', message: d.message, ...(d.source ? { source: d.source } : {}) }));
  }
}
