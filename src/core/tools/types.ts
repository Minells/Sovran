import type { z } from 'zod';
import type { DocumentReader } from '../documents/reader';
import type { ApprovalDetail, Question, ProcessPort, WorkspacePort } from '../ports';
import type { CommandPartCheck } from '../permissions/commands';
import type { TaskItem } from '../../shared/taskList';
import type { ToolRisk } from '../permissions/policy';
import type { ContextSource, ToolDisplay } from '../sessions/model';
import type { WebFetchPort } from '../web/types';

export interface ToolSettings {
  terminalTimeoutMs: number;
  maxToolResultChars: number;
  /** Globs whose contents must never be returned by bulk-read tools such as search_files. */
  protectedPaths: readonly string[];
  /** Lines around each match of `search_files` when the model does not say; 0 when absent. */
  searchContextLines?: number;
}

export interface ToolContext {
  workspace: WorkspacePort;
  process: ProcessPort;
  signal: AbortSignal;
  settings: ToolSettings;
  onOutput?: (chunk: string) => void;
  /** Runtime-owned live permission check for a tool about to perform a delayed effect. */
  revalidate?: () => void;
  /** Converts documents for `read_file`. Without it (or without `workspace.readBytes`), documents read as binary. */
  documents?: DocumentReader;
  /** Whether `read_file` could open these workspace-relative paths without asking. Absent means no. */
  mayRead?: (paths: readonly string[]) => boolean;
  /** Files read or edited in this request: absolute path and the paths its protection depends on. */
  recentFiles?: Map<string, readonly string[]>;
  web?: WebFetchPort;
  /** Replaces the task list of the chat. */
  setTasks?: (tasks: TaskItem[]) => void;
  /** Asks the user a question: the answer, undefined when skipped, `limit` when too many were asked. */
  ask?: (question: Question) => Promise<string | undefined | 'limit'>;
}

export interface PreparedAction {
  /** Workspace-relative paths the action touches (for the permission policy). */
  paths: string[];
  command?: string;
  /** The parts of `command`, when each of them is understood (see `permissions/commandParts.ts`). */
  commandParts?: readonly CommandPartCheck[];
  /** Context-dependent reasons the action must be confirmed even when the approval mode would allow it. */
  risks?: string[];
  /** Set for a tool of an MCP server: it asks unless the user allowed it (see `PolicyInput.mcp`). */
  mcp?: { server: string; allowed: boolean };
  network?: { url: string };
  approval?: ApprovalDetail;
  /** Tool-private state carried from prepare() to execute(). */
  state?: unknown;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  summary?: string;
  display?: ToolDisplay;
  contextSources?: ContextSource[];
}

export interface ToolDefinition<A = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  /**
   * The JSON Schema offered to the model, when it does not come from `schema`: an MCP server describes its tools in
   * JSON Schema, and the server validates the arguments itself.
   */
  parameters?: Record<string, unknown>;
  risk: ToolRisk;
  /** Provenance and deterministic context grouping; absent metadata means a native tool. */
  source?: { kind: 'native' } | { kind: 'mcp'; serverId: string };
  group?: string;
  /**
   * The set of tools this one is loaded with when tools load on demand (see `tools/loading.ts`). Native tools name
   * theirs; absent means the always-offered core. MCP tools load with their server.
   */
  unit?: string;
  /** Offered only when the model's window is known to be at least this large. */
  minContextWindow?: number;
  /** Some read tools also require a trusted extension host (e.g. Git or network access). */
  requiresTrust?: boolean;
  /** Synchronous, side-effect-free live availability check. Returns a reason when unavailable. */
  unavailable?(): string | undefined;
  /** Current MCP permission, read again after approval rather than trusting prepared state. */
  mcpPolicy?(): { server: string; allowed: boolean };
  /** Short human label for the UI, e.g. "src/app.ts" or "npm test". */
  label(args: A): string;
  prepare?(args: A, ctx: ToolContext): Promise<PreparedAction>;
  execute(args: A, ctx: ToolContext, prepared: PreparedAction): Promise<ToolResult>;
}

/** An expected, user-explainable tool failure. Its message is returned to the model verbatim. */
export class ToolError extends Error {
  override name = 'ToolError';

  constructor(
    message: string,
    /** Lines of the file that help to correct the call, for a tool to add only if the model may read them. */
    readonly excerpt?: string,
  ) {
    super(message);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any>;

export function defineTool<A>(tool: ToolDefinition<A>): ToolDefinition<A> {
  return tool;
}
