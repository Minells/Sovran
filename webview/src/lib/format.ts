import { FORMAT_LABELS, type DocumentFormat } from '../../../src/core/documents/types';
import { dimensions, IMAGE_LABELS, type ImageMime } from '../../../src/core/images/images';

export interface ToolInfo {
  icon: string;
  done: string;
  doing: string;
}

const TOOLS: Record<string, ToolInfo> = {
  read_file: { icon: 'file', done: 'Read', doing: 'Reading' },
  list_directory: { icon: 'folder', done: 'Listed', doing: 'Listing' },
  find_files: { icon: 'search', done: 'Found', doing: 'Finding' },
  search_files: { icon: 'search', done: 'Searched', doing: 'Searching' },
  get_workspace_info: { icon: 'info', done: 'Inspected', doing: 'Inspecting' },
  get_active_editor_context: { icon: 'eye', done: 'Checked', doing: 'Checking' },
  list_document_symbols: { icon: 'file', done: 'Listed symbols in', doing: 'Listing symbols in' },
  go_to_definition: { icon: 'search', done: 'Looked up definition at', doing: 'Looking up definition at' },
  find_references: { icon: 'search', done: 'Searched for references at', doing: 'Searching for references at' },
  write_file: { icon: 'new-file', done: 'Wrote', doing: 'Writing' },
  edit_file: { icon: 'edit', done: 'Edited', doing: 'Editing' },
  apply_diff: { icon: 'diff', done: 'Edited', doing: 'Editing' },
  execute_terminal: { icon: 'terminal', done: 'Ran', doing: 'Running' },
  ask_user: { icon: 'question', done: 'Asked', doing: 'Asking' },
  update_tasks: { icon: 'checklist', done: 'Updated the task list', doing: 'Updating the task list' },
  load_tools: { icon: 'extensions', done: 'Loaded', doing: 'Loading' },
};

/** Names of the tool units Sovran loads on demand. Git's three units read as one; MCP units are named by server. */
const UNIT_LABELS: Record<string, string> = {
  diagnostics: 'Diagnostics',
  symbols: 'Symbols',
  git: 'Git',
  'git.changes': 'Git',
  'git.remote': 'Git',
  web: 'Web fetch',
};

/** "Git, Context7 MCP" for loaded units, without repeating a name. */
export function unitsLabel(units: readonly string[], servers: ReadonlyArray<{ id: string; name: string }>): string {
  const label = (unit: string) =>
    UNIT_LABELS[unit] ??
    (unit.startsWith('mcp:') ? (servers.find((s) => `mcp:${s.id}` === unit)?.name ?? unit.slice(4)) : unit);
  return [...new Set(units.map(label))].join(', ');
}

const MCP_TOOL: ToolInfo = { icon: 'mcp', done: 'Used', doing: 'Using' };

export const isMcpTool = (name: string) => name.startsWith('mcp__');

export const toolInfo = (name: string): ToolInfo =>
  TOOLS[name] ?? (isMcpTool(name) ? MCP_TOOL : { icon: 'tools', done: name.replace(/_/g, ' '), doing: name.replace(/_/g, ' ') });

/**
 * "create_issue · GitHub" for an MCP tool: from the connected servers when it is still there, else from its name
 * (`mcp__<server>__<tool>`), which is how a chat from before the server was removed still reads well.
 */
export function mcpToolLabel(name: string, servers: ReadonlyArray<{ name: string; tools: ReadonlyArray<{ name: string; title?: string; modelName: string }> }>): string {
  for (const s of servers) {
    const t = s.tools.find((x) => x.modelName === name);
    if (t) return `${t.title ?? t.name} · ${s.name}`;
  }
  const m = /^mcp__([a-z0-9-]+)__(.+)$/.exec(name);
  return m ? `${m[2]} · ${m[1]}` : name;
}

/** Human target of a tool call (path, pattern, query, command) from its raw JSON arguments. */
export function toolTarget(name: string, rawArgs: string): string {
  let a: Record<string, unknown> = {};
  try {
    a = JSON.parse(rawArgs || '{}') as Record<string, unknown>;
  } catch {
    return '';
  }
  const pick = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
  switch (name) {
    case 'find_files':
      return pick('pattern');
    case 'search_files':
      return pick('query');
    case 'execute_terminal':
      return pick('command');
    case 'ask_user':
      return pick('question');
    case 'get_workspace_info':
      return 'workspace';
    case 'get_active_editor_context':
      return 'active editor';
    case 'list_directory':
      return pick('path') || '.';
    case 'load_tools':
      return Array.isArray(a.units) ? a.units.filter((u) => typeof u === 'string').join(', ') : pick('units');
    default:
      // MCP tools have no common argument to show; the row names the tool and its server instead.
      return isMcpTool(name) ? '' : pick('path');
  }
}

export function relativeTime(ts: number, now = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function dayGroup(ts: number, now = new Date()): string {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= start) return 'Today';
  if (ts >= start - 86_400_000) return 'Yesterday';
  if (ts >= start - 7 * 86_400_000) return 'Previous 7 days';
  return 'Older';
}

export const fmtTokens = (n: number) =>
  n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

const DOCUMENT_ICONS: Record<DocumentFormat, string> = {
  pdf: 'file-pdf',
  docx: 'file-text',
  odt: 'file-text',
  xlsx: 'table',
  ods: 'table',
  pptx: 'preview',
  odp: 'preview',
  zip: 'file-zip',
};

/**
 * The icon and description of an attachment converted from a document ("PDF document, 12 pages"), or undefined for a
 * text file. Saved chats may name a format this version does not know, which counts as text.
 */
export function documentInfo(format: string | undefined, detail?: string): { icon: string; description: string } | undefined {
  if (!format || !Object.hasOwn(FORMAT_LABELS, format)) return undefined;
  const label = FORMAT_LABELS[format as DocumentFormat];
  return { icon: DOCUMENT_ICONS[format as DocumentFormat], description: detail ? `${label}, ${detail}` : label };
}

/** The icon and description of an image attachment ("PNG image, 1280×720"). */
export function imageDescription(image: { mime: ImageMime; width?: number; height?: number }): { icon: string; description: string } {
  const label = IMAGE_LABELS[image.mime] ?? 'Image';
  const size = dimensions(image);
  return { icon: 'file-media', description: size ? `${label}, ${size}` : label };
}
