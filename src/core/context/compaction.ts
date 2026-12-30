import type { TaskItem } from '../../shared/taskList';
import { TaggedStreamParser } from '../agent/taggedStream';
import { unfinishedReply } from '../providers/errors';
import type { ChatProvider, ChatRequest, ModelConfig } from '../providers/types';
import type { SessionMessage } from '../sessions/model';
import { taskFacts } from '../sessions/task';
import { truncateMiddle } from '../tools/edits';

export const SUMMARY_SYSTEM_PROMPT = `You compress the history of a coding-agent conversation so the agent can continue the task with a smaller context.
Write a factual summary in Markdown with exactly these sections:
## Goal
## Decisions and constraints
## Files read or changed (paths, and what changed)
## Current state
## Open tasks
Rules: keep exact file paths, identifiers, commands and error messages that matter; drop pleasantries and repeated tool output; never invent facts; at most 400 words.`;

/**
 * Chooses which prefix of the conversation to summarize: everything before the last `keepTurns` user turns.
 * Returns null when there is nothing worth compacting. Always cuts at a user message, so tool calls and
 * their results are never split.
 */
export function planCompaction(messages: readonly SessionMessage[], keepTurns = 2): { firstKeptIndex: number } | null {
  const userIdx = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  if (userIdx.length <= keepTurns) return null;
  const firstKeptIndex = userIdx[userIdx.length - keepTurns]!;
  return firstKeptIndex > 0 ? { firstKeptIndex } : null;
}

/** What a summary contains in large windows, where it may be written in the middle of a long request. */
const DETAILED_STRUCTURE = `Write a factual summary in Markdown with exactly these sections:
## Goal and constraints
What the user asked for, in their terms, with every rule, preference and correction they gave.
## Decisions
What was decided, and why.
## Work done
## In progress and still to do
Where the work stopped, and the next step.
## Files
Each path read or changed: what changed, and the facts from it that still matter (names, values, line numbers).
## Commands and results
The commands that matter, whether they passed, and exact error messages still open.
## Open problems
Rules: keep exact file paths, identifiers, commands, values and error messages that matter; keep every item of a list the user asked to collect; carry over what a previous summary says unless it is outdated; drop pleasantries and repeated tool output; never invent facts; write "None" in an empty section; at most 800 words, more only for items the user asked to collect.`;

/** The summary prompt for a transcript, when the conversation itself cannot be continued (see `chatSummaryPrompt`). */
export const DETAILED_SUMMARY_SYSTEM_PROMPT = `You compress the history of a coding-agent conversation so the agent can continue the task with a smaller context. The agent will not see these messages again: what you leave out is lost.
${DETAILED_STRUCTURE}`;

export const CHAT_SUMMARY_OPENING = '[Note from Sovran, not from the user] Pause the task and summarize this conversation.';

/**
 * Asks for the summary as the next message of the conversation itself. The model then reads everything it replaces, and
 * the server reuses its cache instead of reading a transcript from the start.
 */
export function chatSummaryPrompt(words: number): string {
  return `${CHAT_SUMMARY_OPENING} Do not call tools and do not go on with the task in this reply. Your summary takes the place of the messages above: you will not see them again, and what you leave out is lost. It also replaces the summary of the earlier conversation in your instructions, if there is one; leave out its task list, which Sovran keeps by itself.
${DETAILED_STRUCTURE.replace('at most 800 words', `at most ${words} words`)}`;
}

/** Characters a message takes in a request (tool results as cut by the result limit). */
export function messageChars(m: SessionMessage, maxResultChars = Infinity, withReasoning = false): number {
  const excerpts = m.role === 'assistant' ? 0 : (m.excerpts ?? []).reduce((n, a) => n + a.content.length, 0);
  if (m.role === 'tool') return Math.min(m.content.length, maxResultChars) + excerpts;
  if (m.role === 'assistant') {
    const reasoning = withReasoning ? (m.reasoning?.length ?? 0) : 0;
    return reasoning + m.content.length + (m.toolCalls ?? []).reduce((n, c) => n + c.name.length + c.arguments.length + 30, 0);
  }
  return m.content.length + excerpts + (m.attachments ?? []).reduce((n, a) => n + a.content.length, 0);
}

/**
 * The cut that keeps about `keepChars` of the newest messages. It falls at a user message when that keeps at least half
 * as much; otherwise before an assistant message, so calls and results stay together. The newest step is always kept.
 * Null when what comes before the cut is shorter than `minChars`: summarizing it would free too little.
 */
export function planRecentCompaction(
  messages: readonly SessionMessage[],
  o: { keepChars: number; minChars: number; maxResultChars: number; withReasoning?: boolean },
): { firstKeptIndex: number } | null {
  const { keepChars, minChars } = o;
  const chars = (m: SessionMessage) => messageChars(m, o.maxResultChars, o.withReasoning);
  let size = 0;
  let cut = -1;
  let userCut = -1;
  for (let i = messages.length - 1; i > 0; i--) {
    const m = messages[i]!;
    size += chars(m);
    if (m.role === 'tool') continue;
    if (cut !== -1 && size > keepChars) break;
    cut = i;
    if (m.role === 'user' && size >= keepChars / 2) userCut = i;
  }
  if (cut <= 0) return null;
  const firstKeptIndex = userCut > 0 ? userCut : cut;
  const removed = messages.slice(0, firstKeptIndex).filter((m, i) => i > 0 || m.role !== 'user');
  if (!removed.length || removed.reduce((n, m) => n + chars(m), 0) < minChars) return null;
  return { firstKeptIndex };
}

/** The largest limit per result that fits all of them in `room` characters: long results give way, short ones stay whole. */
function fairLimit(lengths: readonly number[], room: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let left = room;
  for (const [i, length] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - i));
    if (length > share) return share;
    left -= length;
  }
  return Infinity;
}

const TASKS_HEADING = '## Task list (exact)';

/** A summary followed by the task list as it is: the summarizer must not reword it, nor drop a step. */
export function withTaskList(summary: string, tasks: readonly TaskItem[] | undefined): string {
  if (!tasks?.some((t) => t.state !== 'done')) return summary;
  return `${summary}\n\n${TASKS_HEADING}\n${tasks.map((t) => `- [${t.state}] ${t.text}`).join('\n')}`;
}

/** The summary alone: an older list would contradict the current one. */
export const withoutTaskList = (summary: string | undefined) => summary?.split(`\n\n${TASKS_HEADING}\n`)[0];

const SHORT_RESULT = 600;

/**
 * Renders messages as a compact plain-text transcript for the summarizer, within a character budget. Tool results are
 * cut to 600 characters, or with `wholeResults` only as much as the budget requires.
 */
export function renderForSummary(
  messages: readonly SessionMessage[],
  previousSummary: string | undefined,
  maxChars: number,
  wholeResults = false,
): string {
  let resultLimit = SHORT_RESULT;
  if (wholeResults) {
    const results = messages.filter((m) => m.role === 'tool').map((m) => m.content.length);
    const rest = renderForSummary(messages.filter((m) => m.role !== 'tool'), previousSummary, Infinity).length;
    resultLimit = Math.max(SHORT_RESULT, fairLimit(results, maxChars - rest - results.length * 80));
  }
  const lines: string[] = [];
  if (previousSummary) lines.push(`PREVIOUS SUMMARY:\n${previousSummary}\n`);
  for (const m of messages) {
    if (m.role === 'user') {
      const files = [...(m.attachments?.map((a) => a.path) ?? []), ...(m.images?.map((i) => `${i.name} (image)`) ?? [])].join(', ');
      lines.push(`USER: ${m.content}${files ? `\n(attached: ${files})` : ''}`);
      if (m.task) lines.push(`EXTENSION-OBSERVED TASK STATE:\n${taskFacts(m.task)}`);
    } else if (m.role === 'assistant') {
      if (m.content.trim()) lines.push(`ASSISTANT: ${m.content.trim()}`);
      for (const c of m.toolCalls ?? []) lines.push(`ASSISTANT CALLED ${c.name}(${truncateMiddle(c.arguments, 300)})`);
      if (m.error) lines.push(`ERROR: ${m.error.message}`);
    } else {
      lines.push(`RESULT of ${m.toolName} [${m.status}]: ${truncateMiddle(m.content, resultLimit)}`);
    }
  }
  return truncateMiddle(lines.join('\n'), Math.max(2000, maxChars));
}

/** How long a summary may be: the words asked of the model and the tokens it may write (see `summaryLimits`). */
export interface SummaryLimits {
  words: number;
  maxTokens: number;
  /** Asks for the detailed structure, asks again once when the answer is empty, and refuses one that was cut. */
  strict?: boolean;
}

/** The summary prompt for a word limit: `SUMMARY_SYSTEM_PROMPT` itself for the default 400 words. */
export function summaryPrompt(words: number): string {
  return SUMMARY_SYSTEM_PROMPT.replace('at most 400 words.', `at most ${words} words.`);
}

type SummaryExtra = Pick<ChatRequest, 'reasoning' | 'sessionId'> & {
  /** The server marks the end of its replies: one without the mark was cut (see LearnedCapabilities.marksEnd). */
  marksEnd?: boolean;
};

/** Runs a tool-free completion that summarizes the transcript. */
export async function summarize(
  provider: ChatProvider,
  model: ModelConfig,
  transcript: string,
  signal: AbortSignal,
  limits: SummaryLimits = { words: 400, maxTokens: 1200 },
  { marksEnd, ...extra }: SummaryExtra = {},
): Promise<string> {
  const request: ChatRequest = {
    model: model.id,
    messages: [
      { role: 'system', content: limits.strict ? DETAILED_SUMMARY_SYSTEM_PROMPT : summaryPrompt(limits.words) },
      { role: 'user', content: `Summarize this conversation:\n\n${transcript}` },
    ],
    maxTokens: limits.maxTokens,
    ...extra,
  };
  for (let attempt = 1; ; attempt++) {
    const { text, cut } = await requestSummary(provider, request, signal, marksEnd);
    // A cut summary misses its last sections, and nothing would tell the agent.
    if (limits.strict && cut) throw new Error('the summary was cut at the output limit');
    if (text) return text;
    if (!limits.strict || attempt === 2) throw new Error('The model returned an empty summary.');
  }
}

/** The summary written in the conversation itself, or undefined when it is empty, cut, or a tool call. */
export async function summarizeInChat(
  provider: ChatProvider,
  request: ChatRequest,
  signal: AbortSignal,
  marksEnd?: boolean,
): Promise<string | undefined> {
  const { text, cut, called } = await requestSummary(provider, request, signal, marksEnd, true);
  return cut || called || !text ? undefined : text;
}

async function requestSummary(
  provider: ChatProvider,
  request: ChatRequest,
  signal: AbortSignal,
  marksEnd = false,
  inChat = false,
): Promise<{ text: string; cut: boolean; called: boolean }> {
  // Only in the chat does the model know tools it could call by mistake.
  const parser = new TaggedStreamParser({ think: 'stream', ...(inChat ? { tool_call: 'block' as const } : {}) });
  let text = '';
  let cut = false;
  let called = false;
  let ended = false;
  const take = (segments: { kind: string; text: string }[]) => {
    for (const s of segments) {
      if (s.kind === 'text') text += s.text;
      else if (s.kind === 'tool_call') called = true;
    }
  };
  for await (const ev of provider.streamChat(request, signal)) {
    if (ev.type === 'text') take(parser.push(ev.text));
    else if (ev.type === 'tool_call_delta') called = true;
    else if (ev.type === 'finish') {
      ended = true;
      if (ev.reason === 'length') cut = true;
    }
  }
  take(parser.flush());
  if (marksEnd && !ended && !signal.aborted) throw unfinishedReply();
  return { text: text.trim(), cut, called };
}
