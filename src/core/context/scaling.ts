/**
 * Limits that grow with the model's context window.
 *
 * Sovran's defaults suit small local models (8K–32K windows). A model with a large window gets more steps per request,
 * longer tool results, larger attachments and more automatic context. Only a window Sovran knows scales anything: one
 * the user configured or the server reported. The fallback used for unknown models (32 768, see ADR-025) keeps the
 * small-model limits, because the real window of such a model may be much smaller.
 */

/** From this window on (inclusive) a model gets the "large" limits. */
export const LARGE_CONTEXT_WINDOW = 32_768;
/** From this window on (inclusive) a model gets the "extra large" limits. */
export const XL_CONTEXT_WINDOW = 128_000;

/** Defaults for small or unknown windows: the values Sovran always used. */
export const DEFAULT_MAX_ITERATIONS = 25;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 20_000;
export const DEFAULT_MAX_EDITOR_FILE_CHARS = 12_000;
export const DEFAULT_MAX_ATTACHMENT_CHARS = 50_000;
export const DEFAULT_TARGETED_MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_TARGETED_MAX_EXCERPTS = 10;

export type ContextTier = 'base' | 'large' | 'xl';

/** The tier of a known window. `undefined` (window unknown) is always `base`. */
export function contextTier(contextWindow: number | undefined): ContextTier {
  if (contextWindow === undefined) return 'base';
  if (contextWindow >= XL_CONTEXT_WINDOW) return 'xl';
  if (contextWindow >= LARGE_CONTEXT_WINDOW) return 'large';
  return 'base';
}

/** The window to scale limits by: undefined when it is only Sovran's fallback for a model it knows nothing about. */
export function knownContextWindow(limits: { contextWindow: number; contextSource: 'model' | 'server' | 'default' }) {
  return limits.contextSource === 'default' ? undefined : limits.contextWindow;
}

/** Model round-trips per request when the user did not set `sovran.agent.maxIterations`. */
export function defaultMaxIterations(contextWindow: number | undefined): number {
  return { base: DEFAULT_MAX_ITERATIONS, large: 50, xl: 80 }[contextTier(contextWindow)];
}

/** Characters of one tool result when the user did not set `sovran.context.maxToolResultChars`. */
export function defaultMaxToolResultChars(contextWindow: number | undefined): number {
  return contextTier(contextWindow) === 'xl' ? 60_000 : DEFAULT_MAX_TOOL_RESULT_CHARS;
}

/** The largest share of the input budget a single tool result may take (it lowers the user's limit, never raises it). */
export function resultBudgetShare(contextWindow: number | undefined): number {
  return { base: 0.15, large: 0.2, xl: 0.3 }[contextTier(contextWindow)];
}

/**
 * How much of an attached file goes into a message: the active editor's file, and any other attachment (a selection,
 * a picked file, a converted document). Below the large tier these are the fixed limits Sovran always used; above,
 * about 15% and 40% of the window, within bounds. The request still fits attachments to the budget when it is built.
 */
export function attachmentLimits(contextWindow: number | undefined): {
  maxEditorFileChars: number;
  maxAttachmentChars: number;
} {
  if (contextWindow === undefined || contextTier(contextWindow) === 'base') {
    return { maxEditorFileChars: DEFAULT_MAX_EDITOR_FILE_CHARS, maxAttachmentChars: DEFAULT_MAX_ATTACHMENT_CHARS };
  }
  const chars = contextWindow * 3.5;
  return {
    maxEditorFileChars: Math.min(120_000, Math.max(DEFAULT_MAX_EDITOR_FILE_CHARS, Math.floor(chars * 0.15))),
    maxAttachmentChars: Math.min(200_000, Math.max(DEFAULT_MAX_ATTACHMENT_CHARS, Math.floor(chars * 0.4))),
  };
}

/**
 * The share of the input budget, after the system prompt and tool definitions, that attached files may fill in one
 * request. It grows with the window so that an attachment within `attachmentLimits` is not cut again when the request
 * is built; small windows keep the 35% Sovran always used.
 */
export function attachmentBudgetShare(contextWindow: number | undefined): number {
  return { base: 0.35, large: 0.4, xl: 0.5 }[contextTier(contextWindow)];
}

/** Characters of the project's `AGENTS.md` sent with every request. */
export function projectInstructionChars(contextWindow: number | undefined): number {
  return { base: 8_000, large: 16_000, xl: 32_000 }[contextTier(contextWindow)];
}

/**
 * How long a compaction summary may be: the words asked of the model and the tokens it may write. From 128 000 tokens
 * the answer has room for the model's reasoning, and a summary that is cut or empty is refused (`strict`).
 */
export function summaryLimits(contextWindow: number | undefined): { words: number; maxTokens: number; strict?: true } {
  return contextTier(contextWindow) === 'xl' ? { words: 800, maxTokens: 8000, strict: true } : { words: 400, maxTokens: 1200 };
}

/** Tokens for a summary written in the conversation itself, where the model reasons as in the rest of the chat. */
export const CHAT_SUMMARY_TOKENS = 16_000;

/** The share of the input budget that starts a summary, when the user did not set `sovran.context.compactAtPercent`. */
export const DEFAULT_COMPACT_AT = 0.8;
/** The share of the input budget kept word for word when older messages are summarized early. */
export const COMPACT_KEEP_SHARE = 0.25;
/** The most of a conversation the model reads again to summarize it early (about 70 000 tokens), so it stays quick. */
export const COMPACT_TRANSCRIPT_CHARS = 240_000;
/** An early summary must free at least this share of the budget, or it would soon be needed again. */
export const COMPACT_MIN_SHARE = 0.1;

/** Whether older messages are summarized before anything is left out, also inside one long request (ADR-040). */
export function summarizesEarly(contextWindow: number | undefined): boolean {
  return contextTier(contextWindow) === 'xl';
}

/** Lines around each match of `search_files`: with a large window, more text now is better than another read. */
export function defaultSearchContextLines(contextWindow: number | undefined): number {
  return contextTier(contextWindow) === 'xl' ? 2 : 0;
}

/** How large a file the targeted context may read, and how many excerpts it may add to a request. */
export function targetedContextLimits(contextWindow: number | undefined): { maxFileBytes: number; maxExcerpts: number } {
  return contextTier(contextWindow) === 'xl'
    ? { maxFileBytes: 512 * 1024, maxExcerpts: 20 }
    : { maxFileBytes: DEFAULT_TARGETED_MAX_FILE_BYTES, maxExcerpts: DEFAULT_TARGETED_MAX_EXCERPTS };
}

/** Settings whose defaults scale: `adaptive` says which ones the user left unset. */
export interface ScalableSettings {
  maxIterations: number;
  tools: { maxToolResultChars: number };
  adaptive?: { maxIterations?: boolean; maxToolResultChars?: boolean };
}

/** The settings for a run on a model with this window: values the user set stay as they are. */
export function scaleAgentSettings<T extends ScalableSettings>(settings: T, contextWindow: number | undefined): T {
  const adaptive = settings.adaptive;
  if (!adaptive?.maxIterations && !adaptive?.maxToolResultChars) return settings;
  return {
    ...settings,
    ...(adaptive.maxIterations ? { maxIterations: defaultMaxIterations(contextWindow) } : {}),
    tools: {
      ...settings.tools,
      ...(adaptive.maxToolResultChars ? { maxToolResultChars: defaultMaxToolResultChars(contextWindow) } : {}),
    },
  };
}
