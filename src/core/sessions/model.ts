import type { TaskItem } from '../../shared/taskList';
import type { AgentMode } from '../permissions/policy';
import type { DocumentFormat } from '../documents/types';
import type { ImageMime } from '../images/images';
import type { TaskState } from './task';

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments as produced by the model. */
  arguments: string;
}

export interface ContextAttachment {
  kind: 'file' | 'selection';
  /** Workspace-relative path, or `~/…` / an absolute path for a file picked from outside the workspace. */
  path: string;
  /** Picked by the user from outside the workspace with the system file dialog. */
  external?: boolean;
  startLine?: number;
  endLine?: number;
  origin?: ContextOrigin;
  /** Markdown converted from a document of this format (PDF, Word…) rather than the file's own text. */
  format?: DocumentFormat;
  /** Facts about the document for the model, such as "12 pages". */
  detail?: string;
  content: string;
  truncated?: boolean;
}

export type ContextOrigin = 'attachment' | 'editor' | 'stack' | 'definition' | 'reference' | 'diagnostics' | 'search' | 'git' | 'path' | 'read-file' | 'instructions' | 'user-instructions';
export type ContextSource = Pick<ContextAttachment, 'path' | 'startLine' | 'endLine' | 'origin' | 'detail' | 'truncated' | 'external'>;

export type ToolDisplay =
  | { kind: 'diff'; path: string; diff: string; added: number; removed: number; isNew: boolean; /** Errors that appeared with this edit. */ newProblems?: number }
  | {
      kind: 'command';
      command: string;
      cwd: string;
      output: string;
      exitCode: number | null;
      timedOut: boolean;
      cancelled?: boolean;
      signal?: string | null;
      startError?: string;
      verification?: boolean;
    }
  | { kind: 'list'; items: string[]; total: number }
  | { kind: 'text'; text: string };

export interface ErrorInfo {
  kind: string;
  message: string;
  hint?: string;
}

export interface CheckpointRef {
  id: string;
  /** Workspace-relative paths changed during the run started by this message. */
  files: string[];
  restoredAt?: number;
}

export interface UserMessage {
  role: 'user';
  id: string;
  /** Exactly what is sent to the model (slash commands are expanded). */
  content: string;
  /** What the user typed, when it differs from `content` (e.g. "/review src/a.ts"). */
  display?: string;
  attachments?: ContextAttachment[];
  /** Images for a vision model. Their bytes live in the image store, never in the session file. */
  images?: ImageAttachment[];
  /** File excerpts Sovran chose for this message in a large window. They stay with it in every later request (ADR-050). */
  excerpts?: ContextAttachment[];
  checkpoint?: CheckpointRef;
  task?: TaskState;
  createdAt: number;
}

export interface ImageAttachment {
  /** SHA-256 of the bytes: the image's name in the image store of its chat. */
  id: string;
  /** Workspace-relative path, `~/…` for a file from the computer, or "Pasted image 1". */
  name: string;
  source: 'workspace' | 'external' | 'pasted';
  mime: ImageMime;
  bytes: number;
  width?: number;
  height?: number;
}

export interface AssistantMessage {
  role: 'assistant';
  id: string;
  content: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  model?: { providerId: string; modelId: string };
  error?: ErrorInfo;
  /** Why the reply is not complete, when Sovran asked the model to go on: it reads a note after it (ADR-051). */
  incomplete?: IncompleteReply;
  /** Set while streaming; cleared on commit. */
  streaming?: boolean;
  createdAt: number;
}

/**
 * `cut`: at the output limit. `dropped`: the connection closed. `empty`: neither text nor tool calls. `reasoned`: the
 * reasoning alone reached the output limit.
 */
export type IncompleteReply = 'cut' | 'dropped' | 'empty' | 'reasoned';

export type ToolStatus = 'success' | 'error' | 'denied' | 'cancelled';

export interface ToolMessage {
  role: 'tool';
  id: string;
  toolCallId: string;
  toolName: string;
  /** Exactly what is sent back to the model. */
  content: string;
  status: ToolStatus;
  summary?: string;
  display?: ToolDisplay;
  contextSources?: ContextSource[];
  /** File excerpts chosen after this command failed. They follow the result in every later request (ADR-041). */
  excerpts?: ContextAttachment[];
  durationMs?: number;
  /** Set when a file change or command ran without asking the user, with the policy's reason (Auto mode, allow-list…). */
  autoApproved?: string;
  /** Tool units this call loaded instead of running (`load_tools`, or a call to a tool that was not loaded). */
  loaded?: string[];
  createdAt: number;
}

export type SessionMessage = UserMessage | AssistantMessage | ToolMessage;

/** Estimated tokens of a request by part: instructions (system prompt, summary), tool definitions, conversation. */
export interface ContextBreakdown {
  system: number;
  tools: number;
  messages: number;
}

export interface ContextUsage {
  tokens: number;
  contextWindow: number;
  source: 'estimate' | 'server';
  /** Prompt tokens of the last request the server reused from its cache, when it says so. */
  cachedTokens?: number;
  /** Old tool results left out of the last request to make room. */
  resultsLeftOut?: number;
  updatedAt: number;
  /** Estimated split of the last request, whatever `source` says about `tokens`. */
  breakdown?: ContextBreakdown;
}

export interface CompactionState {
  summary: string;
  /** Messages before this id are represented to the model only by `summary`. */
  firstKeptId: string;
  summarizedCount: number;
  createdAt: number;
  /** The summary this one replaced, for a chat cut back to before `firstKeptId` (a retry): see `dropLostCompaction`. */
  previous?: CompactionState;
}

export interface Session {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode: AgentMode;
  providerId?: string;
  modelId?: string;
  messages: SessionMessage[];
  /** Missing means all groups selected, preserving older chats. Empty groups remain excluded after reconnects. */
  excludedToolGroups?: string[];
  /**
   * Tool units loaded on demand, in load order (the core is always offered). Missing until the chat first runs with
   * on-demand loading; it then starts from the units of the tool calls in its history.
   */
  toolUnits?: string[];
  /** Model and compaction the units were chosen for; when either changes they are chosen afresh. */
  toolUnitsBasis?: string;
  usage?: ContextUsage;
  compaction?: CompactionState;
  /** The steps of the request in progress, as the model reported them last. */
  tasks?: TaskItem[];
}

/**
 * Messages the model still sees verbatim (after the compaction boundary, if any). A boundary inside a request keeps the
 * user's message that opened it: the model needs the request, and chat templates expect a user message first.
 */
export function messagesForModel(session: Session): SessionMessage[] {
  if (!session.compaction) return session.messages;
  const idx = session.messages.findIndex((m) => m.id === session.compaction!.firstKeptId);
  if (idx === -1) return session.messages;
  const kept = session.messages.slice(idx);
  if (kept[0]!.role === 'user') return kept;
  const opening = session.messages.slice(0, idx).findLast((m) => m.role === 'user');
  return opening ? [opening, ...kept] : kept;
}

/** How many replaced summaries a chat keeps (see `CompactionState.previous`). */
const MAX_PREVIOUS_SUMMARIES = 5;

/** Puts a new summary in place, keeping those it replaces. */
export function setCompaction(session: Session, next: Omit<CompactionState, 'previous'>): CompactionState {
  const chain: CompactionState[] = [];
  for (let c = session.compaction; c && chain.length < MAX_PREVIOUS_SUMMARIES; c = c.previous) chain.push(c);
  const previous = chain.reduceRight<CompactionState | undefined>((older, { previous: _older, ...c }) => ({
    ...c, ...(older ? { previous: older } : {}),
  }), undefined);
  return (session.compaction = { ...next, ...(previous ? { previous } : {}) });
}

/** After messages were removed: goes back to the last summary whose boundary is still in the chat, or to none. */
export function dropLostCompaction(session: Session): void {
  const ids = new Set(session.messages.map((m) => m.id));
  while (session.compaction && !ids.has(session.compaction.firstKeptId)) session.compaction = session.compaction.previous;
  if (!session.compaction) delete session.compaction;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface SessionRepository {
  list(): Promise<SessionSummary[]>;
  load(id: string): Promise<Session | undefined>;
  save(session: Session): Promise<void>;
  delete(id: string): Promise<void>;
}

export const DEFAULT_TITLE = 'New chat';

export function deriveTitle(text: string): string {
  const line = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return DEFAULT_TITLE;
  const clean = line.replace(/\s+/g, ' ');
  return clean.length > 60 ? `${clean.slice(0, 57).trimEnd()}…` : clean;
}

export function summarize(session: Session): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.filter((m) => m.role !== 'tool').length,
  };
}

/**
 * After a restart, a session may contain a message that was streaming or tool calls that never
 * got a result. Normalize them so the transcript and the wire protocol stay consistent.
 */
export function repairInterruptedSession(session: Session, now: number): Session {
  const answered = new Set(
    session.messages.filter((m): m is ToolMessage => m.role === 'tool').map((m) => m.toolCallId),
  );
  const messages: SessionMessage[] = [];
  for (const m of session.messages) {
    if (m.role === 'assistant' && m.streaming) messages.push({ ...m, streaming: undefined });
    else if (m.role === 'user' && m.task?.status === 'running') {
      messages.push({
        ...m,
        task: {
          ...m.task,
          status: 'interrupted',
          actions: m.task.actions.map((a) => a.status === 'running' ? { ...a, status: 'unknown' } : a),
        },
      });
    }
    else messages.push(m);
    if (m.role === 'assistant' && m.toolCalls) {
      for (const call of m.toolCalls) {
        if (!answered.has(call.id)) {
          messages.push({
            role: 'tool',
            id: `${call.id}-interrupted`,
            toolCallId: call.id,
            toolName: call.name,
            content: 'This action was interrupted before it completed.',
            status: 'cancelled',
            createdAt: now,
          });
          answered.add(call.id);
        }
      }
    }
  }
  return { ...session, messages };
}
