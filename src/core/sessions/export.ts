import { redact } from '../security/redact';
import { truncateMiddle } from '../tools/edits';
import type { AssistantMessage, Session, ToolMessage, ToolStatus, UserMessage } from './model';

/** Tool output is for reference in an export: long output keeps its start and end. */
const MAX_OUTPUT_CHARS = 4000;
const MAX_DIFF_CHARS = 20_000;

export interface ExportOptions {
  /** Keys and tokens Sovran holds; they are masked along with anything that looks like a credential. */
  secrets?: readonly (string | undefined)[];
  /** When the export is made (milliseconds since the epoch). */
  now?: number;
}

const STATUS: Record<ToolStatus, string> = {
  success: 'succeeded',
  error: 'failed',
  denied: 'not run',
  cancelled: 'cancelled',
};

/** A fenced block that its own text cannot close: the fence is longer than any run of backticks inside. */
function fenced(text: string, language = ''): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n$/, '')}\n${fence}`;
}

function userPart(m: UserMessage): string {
  const lines = ['## User', '', (m.display ?? m.content).trim()];
  const files = (m.attachments ?? []).map((a) => {
    const range = a.startLine === undefined ? '' : ` (lines ${a.startLine}–${a.endLine ?? a.startLine})`;
    return `- \`${a.path}\`${range}`;
  });
  const images = (m.images ?? []).map((image) => `- Image: ${image.name}`);
  if (files.length || images.length) lines.push('', '**Attached** (contents not included):', ...files, ...images);
  return lines.join('\n');
}

function assistantPart(m: AssistantMessage): string {
  const lines = [m.model ? `## Assistant (${m.model.modelId})` : '## Assistant'];
  if (m.content.trim()) lines.push('', m.content.trim());
  if (m.error) lines.push('', `> **Error (${m.error.kind}):** ${m.error.message}${m.error.hint ? ` ${m.error.hint}` : ''}`);
  return lines.join('\n');
}

function toolPart(m: ToolMessage): string {
  const facts = [STATUS[m.status], ...(m.durationMs !== undefined ? [`${m.durationMs} ms`] : [])];
  if (m.autoApproved) facts.push(`without asking: ${m.autoApproved}`);
  const title = `### Tool \`${m.toolName}\`${m.summary ? `: ${m.summary}` : ''} (${facts.join(', ')})`;
  const display = m.display;
  if (display?.kind === 'diff') {
    const change = `${display.isNew ? 'New file' : 'Changed'} \`${display.path}\`: +${display.added} −${display.removed}`;
    return [title, '', change, '', fenced(truncateMiddle(display.diff, MAX_DIFF_CHARS), 'diff')].join('\n');
  }
  if (display?.kind === 'command') {
    const exit = display.timedOut ? 'timed out' : display.exitCode === null ? 'no exit code' : `exit code ${display.exitCode}`;
    const output = truncateMiddle(display.startError ?? display.output, MAX_OUTPUT_CHARS);
    return [title, '', fenced(`$ ${display.command}\n${output}`, 'console'), '', `In \`${display.cwd}\`, ${exit}.`].join('\n');
  }
  return [title, '', fenced(truncateMiddle(m.content, MAX_OUTPUT_CHARS), 'text')].join('\n');
}

/**
 * The chat as Markdown, for people: the user's messages as typed, the replies, and each tool call with its outcome, a
 * diff for file changes and the output of commands (shortened). Reasoning, attachment contents and image bytes are
 * left out. Everything is passed through `redact()`, so known secrets and credential-like text are masked.
 */
export function exportMarkdown(session: Session, o: ExportOptions = {}): string {
  const header = [
    `# ${session.title}`,
    '',
    `- Exported: ${new Date(o.now ?? Date.now()).toISOString()}`,
    `- Started: ${new Date(session.createdAt).toISOString()}`,
    ...(session.modelId ? [`- Model: ${session.modelId}`] : []),
    `- Mode: ${session.mode === 'plan' ? 'Plan' : 'Act'}`,
  ];
  // A rule before each of the user's messages: one exchange, with its replies and tool calls, between two rules.
  const parts = session.messages.map((m) =>
    m.role === 'user' ? `---\n\n${userPart(m)}` : m.role === 'assistant' ? assistantPart(m) : toolPart(m),
  );
  return redact(`${[header.join('\n'), ...parts].join('\n\n')}\n`, o.secrets ?? []);
}

/** A file name for the export: the chat's title in plain characters. */
export function exportFileName(session: Session): string {
  const base = session.title
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .toLowerCase()
    .slice(0, 60);
  return `${base || 'chat'}.md`;
}
