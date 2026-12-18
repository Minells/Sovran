/**
 * Characters that let a single "command" chain, substitute, redirect or background other commands.
 * Any of them disqualifies a command from allow-list auto-approval.
 *
 * Dependency-free on purpose: the webview imports it to validate allow-list entries as the user types.
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this guards against
const SHELL_META = /[;&|`$<>(){}\n\r\\!*?[\]~]|[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

export function hasShellMetacharacters(command: string): boolean {
  return SHELL_META.test(command);
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what this guards against
const NOT_TYPEABLE = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;

/**
 * Whether a command can be typed into a terminal for the user to run: a single line without tabs, which a shell acts on
 * as they are typed, and without invisible, control or text-direction characters, so the typed text is the text shown.
 */
export function canTypeInTerminal(command: string): boolean {
  return command.trim().length > 0 && !NOT_TYPEABLE.test(command);
}
