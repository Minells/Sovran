import * as vscode from 'vscode';
import { matchesAllowList, SHELL_OPERATORS_HINT, suggestAllowPrefix } from '../core/permissions/commands';
import type { ApprovalRequest, ApprovalResponse, Logger } from '../core/ports';
import type { ApprovalView } from '../shared/protocol';
import { DiffPresenter } from './adapters/DiffPresenter';

interface PendingApproval {
  sessionId: string;
  view: ApprovalView;
  settle: (r: ApprovalResponse) => void;
  request: ApprovalRequest;
}

/** What the coordinator needs from the controller: where a chat is shown, and the settings it may change. */
export interface ApprovalHost {
  /** The chat's pending approvals changed: show them where the chat is shown and in the chat list. */
  changed(sessionId: string): void;
  /** Whether someone can see a request of the chat now (its surface is open and visible). */
  visible(sessionId: string): boolean;
  /** Brings the chat into view, reopening it in an editor tab if no surface shows it. */
  reveal(sessionId: string): void;
  /** The editor column a diff for the chat opens in (see SovranController.editorColumn). */
  editorColumn(sessionId: string): vscode.ViewColumn | undefined;
  /** The chat the user used last, for Apply and Reject from the command palette. */
  activeSessionId(): string;
  openDiffOnProposal(): boolean;
  /** "Always allow" for a command: saves the entry the user confirmed and reloads the policy. */
  allowCommand(entry: string, sessionId: string): Promise<void>;
  /** "Always allow" for an MCP tool; reports a failure to save the choice. */
  allowMcpTool(serverId: string, tool: string, sessionId: string): Promise<void>;
}

/**
 * The approvals the agent's runs wait for, across chats: each request is shown by the surface showing its chat, and
 * settled by the user's answer, by the end of its run, or by cancellation.
 */
export class ApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly host: ApprovalHost,
    private readonly diff: DiffPresenter,
    private readonly logger: Logger,
  ) {}

  /** The views of the chat's pending approvals, in request order. */
  viewsFor(sessionId: string): ApprovalView[] {
    return [...this.pending.values()].filter((a) => a.sessionId === sessionId).map((a) => a.view);
  }

  /** The chats with at least one pending approval. */
  awaitingSessions(): Set<string> {
    return new Set([...this.pending.values()].map((a) => a.sessionId));
  }

  /** The approval port of one chat's runs: the request is shown by the surface showing that chat. */
  request(sessionId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalResponse> {
    return new Promise<ApprovalResponse>((resolve, reject) => {
      const d = request.detail;
      const view: ApprovalView = {
        id: request.id,
        callId: request.callId,
        toolName: request.toolName,
        title: request.title,
        detail:
          d.kind === 'web'
            ? { kind: 'web', url: d.url }
            : d.kind === 'git'
              ? {
                  kind: 'git',
                  operation: d.operation,
                  repository: d.repository,
                  branch: d.branch,
                  files: [...d.files],
                  ...(d.message !== undefined ? { message: d.message } : {}),
                  ...(d.target ? { target: d.target } : {}),
                  preview: d.preview,
                  warnings: [...d.warnings],
                }
              : d.kind === 'edit'
                ? {
                    kind: 'edit',
                    path: d.path,
                    isNew: d.isNew,
                    diff: d.diff,
                    added: d.added,
                    removed: d.removed,
                  }
                : d.kind === 'command'
                  ? {
                      kind: 'command',
                      command: d.command,
                      cwd: d.cwd,
                      ...(d.asksFor
                        ? {
                            asksFor: d.asksFor,
                            warnings: [
                              `Only "${d.asksFor}" needs your approval: the rest only reads or is already allowed.`,
                              ...d.warnings.filter((w) => w !== SHELL_OPERATORS_HINT),
                            ],
                            allowPrefix: suggestAllowPrefix(d.asksFor),
                          }
                        : {
                            warnings: d.warnings,
                            allowPrefix: d.warnings.length ? null : suggestAllowPrefix(d.command),
                          }),
                    }
                  : d.kind === 'mcp'
                    ? {
                        kind: 'mcp',
                        server: d.server,
                        tool: d.tool,
                        ...(d.title ? { title: d.title } : {}),
                        arguments: d.arguments,
                        hints: d.hints,
                        ...(d.requiresApproval ? { requiresApproval: true } : {}),
                      }
                    : d.kind === 'question'
                      ? { kind: 'question', question: d.question, options: d.options.map((o) => ({ ...o })) }
                      : { kind: 'read', path: d.path, reason: d.reason },
        ...(request.reason ? { reason: request.reason } : {}),
      };
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(request.id);
        if (d.kind === 'edit') void this.diff.release(request.id);
        this.changed(sessionId);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('cancelled'));
      };
      if (signal.aborted) return reject(new Error('cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(request.id, {
        sessionId,
        view,
        request,
        settle: (r) => {
          cleanup();
          resolve(r);
        },
      });
      if (d.kind === 'edit') {
        this.diff.register(request.id, d.proposedContent);
        if (this.host.openDiffOnProposal())
          void this.diff.show(request.id, d.path, d.absolutePath, d.isNew, this.host.editorColumn(sessionId));
      }
      this.changed(sessionId);
      // Nobody sees the request: the view is collapsed, or the chat's tab is closed or behind another tab.
      if (!this.host.visible(sessionId)) {
        void vscode.window
          .showInformationMessage(d.kind === 'question' ? `Sovran has a question: ${request.title}` : `Sovran needs your approval: ${request.title}`, d.kind === 'question' ? 'Answer' : 'Review')
          .then((c) => {
            if (c) this.host.reveal(sessionId);
          });
      }
    });
  }

  /** Settles the chat's pending approvals as rejected (its run ended or was stopped). Other chats keep theirs. */
  drop(sessionId: string) {
    for (const a of [...this.pending.values()]) if (a.sessionId === sessionId) a.settle({ approved: false });
  }

  async showDiff(id: string) {
    const pending = this.pending.get(id);
    const d = pending?.request.detail;
    if (pending && d?.kind === 'edit')
      await this.diff.show(id, d.path, d.absolutePath, d.isNew, this.host.editorColumn(pending.sessionId));
  }

  /**
   * Apply or Reject from a proposal's diff editor, or from the command palette. `uri` is the diff the button belongs
   * to; without it, the file change waiting in the last chat used (or the only one waiting).
   */
  async decideProposal(approved: boolean, uri?: unknown) {
    const edits = [...this.pending.values()].filter((a) => a.request.detail.kind === 'edit');
    const fromDiff = DiffPresenter.approvalId(uri);
    const pending = fromDiff
      ? edits.find((a) => a.request.id === fromDiff)
      : (edits.find((a) => a.sessionId === this.host.activeSessionId()) ??
        (edits.length === 1 ? edits[0] : undefined));
    if (!pending) {
      void vscode.window.showInformationMessage('No file change is waiting for your approval.');
      return;
    }
    await this.resolve(pending.request.id, { approved });
  }

  async resolve(id: string, response: ApprovalResponse, allowCommand?: string, allowTool?: boolean) {
    const pending = this.pending.get(id);
    if (!pending) return;
    const detail = pending.request.detail;
    // Grants only apply to the kind of action they describe.
    if (response.grant === 'session-edits' && detail.kind !== 'edit') delete response.grant;
    if (response.approved && allowCommand && detail.kind === 'command') {
      // "Always allow": the entry must match the command being approved, so it cannot widen anything else.
      if (matchesAllowList(detail.asksFor ?? detail.command, [allowCommand])) {
        await this.host.allowCommand(allowCommand, pending.sessionId);
      } else {
        this.logger.warn('Ignored an allow-list entry that does not match the approved command.');
      }
    }
    // "Always allow" on an MCP tool: the tool named by the pending request, never one the webview names.
    if (response.approved && allowTool && detail.kind === 'mcp' && !detail.requiresApproval) {
      // The call runs either way: failing to save the choice must not leave the run waiting.
      await this.host.allowMcpTool(detail.serverId, detail.tool, pending.sessionId);
    }
    pending.settle(response);
  }

  private changed(sessionId: string) {
    this.host.changed(sessionId);
    // Enables Apply and Reject on the proposal's diff editor.
    void vscode.commands.executeCommand('setContext', 'sovran.approvalPending', this.pending.size > 0);
  }
}
