import * as vscode from 'vscode';
import { exportFileName, exportMarkdown } from '../core/sessions/export';
import type { Session } from '../core/sessions/model';

/**
 * Saves the chat as Markdown where the user picks, with secrets masked (see `exportMarkdown`). Nothing leaves the
 * machine. Returns the file written, or undefined when the user cancelled the dialog.
 */
export async function exportChat(
  session: Session,
  secrets: readonly (string | undefined)[],
): Promise<vscode.Uri | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const name = exportFileName(session);
  const target = await vscode.window.showSaveDialog({
    title: 'Export Chat as Markdown',
    saveLabel: 'Export',
    filters: { Markdown: ['md'] },
    ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, name) } : {}),
  });
  if (!target) return undefined;
  await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(exportMarkdown(session, { secrets })));
  return target;
}
