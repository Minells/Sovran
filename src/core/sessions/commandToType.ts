import { canTypeInTerminal } from '../permissions/shell';
import type { Session } from './model';

/**
 * The command a tool call of this chat ran and the folder it ran in, to type into a terminal for the user, or why it
 * cannot be typed. The host reads it from the chat, never from the webview, so only a command that ran can be typed.
 */
export function commandToType(
  session: Pick<Session, 'messages'>,
  callId: string,
): { command: string; cwd: string } | { error: string } {
  const result = session.messages.find((m) => m.role === 'tool' && m.toolCallId === callId);
  const display = result?.role === 'tool' ? result.display : undefined;
  if (display?.kind !== 'command') return { error: 'This command is no longer in the chat.' };
  if (!canTypeInTerminal(display.command)) {
    return {
      error: 'This command has line breaks, tabs or hidden characters, so Sovran does not type it into a terminal. Copy it instead.',
    };
  }
  return { command: display.command, cwd: display.cwd };
}
