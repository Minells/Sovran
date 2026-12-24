/** Text files that are not UTF-8. Editing them stays refused (`writeTools.ts`): it would change their encoding. */
import type { WorkspacePort } from '../ports';
import { isValidUtf8 } from '../tools/edits';

/**
 * The text of a file read as UTF-8 whose characters were partly lost: read again as Windows-1252, which gives every
 * byte a character and is what most old files in Western languages use. Undefined when the file is UTF-8.
 */
export async function legacyText(
  text: string,
  absolute: string,
  workspace: Pick<WorkspacePort, 'readBytes'>,
): Promise<string | undefined> {
  if (!text.includes('�') || !workspace.readBytes) return undefined;
  const bytes = await workspace.readBytes(absolute);
  return isValidUtf8(bytes) ? undefined : new TextDecoder('windows-1252').decode(bytes);
}
