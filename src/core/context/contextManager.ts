import { escapeAttribute, formatToolResult, neutralizeClosingTags, parseJsonLenient, serializeToolCall } from '../agent/promptedTools';
import { dimensions, estimateImageTokens, IMAGE_LABELS } from '../images/images';
import type { ResolvedToolMode, WireContentPart, WireMessage } from '../providers/types';
import type {
  ContextAttachment,
  ContextBreakdown,
  ContextSource,
  ImageAttachment,
  IncompleteReply,
  SessionMessage,
  ToolMessage,
} from '../sessions/model';
import { truncateMiddle } from '../tools/edits';
import { FORMAT_LABELS } from '../documents/types';
import { redactKnown } from '../security/redact';
import { attachmentBudgetShare, COMPACT_KEEP_SHARE, summarizesEarly } from './scaling';

/** Tells the model what a converted document's Markdown is (the value of the `note` attribute). */
export const DOCUMENT_NOTE = 'Text extracted from the file by Sovran. Images, charts and page layout are not included.';

/** Conservative estimate: code tokenizes densely, so ~3.5 chars/token rather than the usual 4. */
export const CHARS_PER_TOKEN = 3.5;
export function estimateTokens(text: string, charsPerToken = CHARS_PER_TOKEN): number {
  return Math.ceil(text.length / charsPerToken);
}

/** Bounds of a calibrated characters-per-token ratio: no tokenizer in use is denser or sparser than this. */
export const MIN_CHARS_PER_TOKEN = 2.5;
export const MAX_CHARS_PER_TOKEN = 5;
/** Smaller prompts are mostly chat-template overhead, which says little about the tokenizer. */
const MIN_CALIBRATION_TOKENS = 1000;

/**
 * Moves the characters-per-token ratio towards what the server counted. `estimated` is the estimate of a request made
 * with `current`, `actual` the prompt tokens the server reported for it. The new ratio is an exponential moving
 * average (30% of the new observation), within MIN_CHARS_PER_TOKEN and MAX_CHARS_PER_TOKEN. Without a usable report
 * the ratio stays as it is.
 */
export function calibrateCharsPerToken(current: number, estimated: number, actual: number | undefined): number {
  if (!actual || actual <= 0 || estimated < MIN_CALIBRATION_TOKENS) return current;
  const observed = current * (estimated / actual);
  const next = current * 0.7 + observed * 0.3;
  return Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, next));
}

/**
 * The ratio to use after the server refused a request as too long for the model's window. The request was estimated at
 * `estimated` tokens and is in fact longer than `budgetTokens` (the window less the reply), so the ratio was at least
 * budgetTokens / estimated times too high. The new ratio takes that out, and 10% more since the request may have been
 * well over. It is always at least 10% below `current`, and never below MIN_CHARS_PER_TOKEN.
 */
export function overflowCharsPerToken(current: number, estimated: number, budgetTokens: number): number {
  const bound = estimated > 0 && budgetTokens > 0 ? current * Math.min(1, estimated / budgetTokens) : current;
  return Math.max(MIN_CHARS_PER_TOKEN, bound * 0.9);
}

/** Token estimates of the image parts built for a request (the parts themselves only carry a data URL). */
const imageTokens = new WeakMap<WireContentPart, number>();

function contentTokens(content: string | WireContentPart[] | null, charsPerToken = CHARS_PER_TOKEN): number {
  if (content === null) return 0;
  if (typeof content === 'string') return estimateTokens(content, charsPerToken);
  return content.reduce(
    (n, p) => n + (p.type === 'text' ? estimateTokens(p.text, charsPerToken) : (imageTokens.get(p) ?? 1600)),
    0,
  );
}

export function wireTokens(m: WireMessage, charsPerToken = CHARS_PER_TOKEN): number {
  let n = 4 + contentTokens(m.content, charsPerToken);
  if (m.role === 'assistant' && m.tool_calls) {
    for (const c of m.tool_calls) n += 8 + estimateTokens(c.function.name + c.function.arguments, charsPerToken);
  }
  // Sent under two names, read under one.
  if (m.role === 'assistant' && m.reasoning_content) n += estimateTokens(m.reasoning_content, charsPerToken);
  return n;
}

export function renderAttachments(attachments: readonly ContextAttachment[] | undefined): string {
  if (!attachments?.length) return '';
  const blocks = attachments.map((a) => {
    const lines = a.startLine ? ` lines="${a.startLine}-${a.endLine ?? a.startLine}"` : '';
    // A converted document says what it was and what the conversion leaves out, so the model neither mistakes the
    // Markdown for the file's own text nor guesses at figures it cannot see.
    const label = a.format ? FORMAT_LABELS[a.format] : undefined;
    const doc = label
      ? ` format="${escapeAttribute(label)}"${a.detail ? ` detail="${escapeAttribute(a.detail)}"` : ''} note="${DOCUMENT_NOTE}"`
      : '';
    const note = a.truncated ? ' truncated="true"' : '';
    return `<file path="${escapeAttribute(a.path)}"${lines}${doc}${note}>\n${neutralizeClosingTags(a.content, ['file', 'context'])}\n</file>`;
  });
  return `<context>\n${blocks.join('\n')}\n</context>\n\n`;
}

/**
 * How an image is named to the model, before the image itself, so it can tell several apart ("the second
 * screenshot"). When the image is not sent, `missing` says why, and the label stands in for it.
 */
export function imageLabel(img: ImageAttachment, missing?: 'unsupported' | 'unavailable'): string {
  const size = dimensions(img);
  const note =
    missing === 'unsupported'
      ? ' note="Not sent: this model does not accept images. Say so if the answer depends on it."'
      : missing === 'unavailable'
        ? ' note="Not sent: the image is no longer available."'
        : '';
  return `<image name="${escapeAttribute(img.name)}" type="${IMAGE_LABELS[img.mime] ?? 'image'}"${size ? ` size="${size}"` : ''}${note}/>`;
}

/**
 * The content of a user message. Without images it is the plain string it always was; with images it becomes parts:
 * each image after its label, then the text. Images the model cannot receive (or that are gone) leave only their label.
 */
function userContent(text: string, images: readonly ImageAttachment[] | undefined, o: Pick<BuildContextOptions, 'images' | 'vision'>): string | WireContentPart[] {
  if (!images?.length) return text;
  const parts: WireContentPart[] = [];
  const labels: string[] = [];
  for (const img of images) {
    const url = o.vision ? o.images?.get(img.id) : undefined;
    if (!url) {
      labels.push(imageLabel(img, o.vision ? 'unavailable' : 'unsupported'));
      continue;
    }
    const part: WireContentPart = { type: 'image_url', image_url: { url } };
    imageTokens.set(part, estimateImageTokens(img));
    parts.push({ type: 'text', text: imageLabel(img) }, part);
  }
  const rest = labels.length ? `${labels.join('\n')}\n\n${text}` : text;
  if (!parts.length) return rest;
  parts.push({ type: 'text', text: rest });
  return parts;
}

export interface BuildContextOptions {
  systemPrompt: string;
  messages: readonly SessionMessage[];
  toolMode: ResolvedToolMode;
  /** Tokens available for prompt (context window minus output reserve). */
  budgetTokens: number;
  /** Tokens consumed by tool schemas sent alongside the messages. */
  toolSchemaTokens: number;
  maxToolResultChars: number;
  /** Summary of compacted earlier conversation, injected into the system prompt. */
  summary?: string;
  /** Data URLs of the images user messages carry, by image id. An image missing here is sent as its label only. */
  images?: ReadonlyMap<string, string>;
  /** Whether the model receives images. When false, each image is sent as its label only. */
  vision?: boolean;
  targeted?: { messageId: string; attachments: readonly ContextAttachment[] };
  /** The excerpts of earlier and current user messages that may still be sent, by message id (see UserMessage.excerpts). */
  messageExcerpts?: ReadonlyMap<string, readonly ContextAttachment[]>;
  /** The excerpts of failed commands that may still be sent, by the id of their call (see ToolMessage.excerpts). */
  excerpts?: ReadonlyMap<string, readonly ContextAttachment[]>;
  /** Sends the reasoning of the messages this model wrote back to it (native tools only). */
  reasoningOf?: { providerId: string; modelId: string };
  secrets?: readonly (string | undefined)[];
  /** Characters per token for the estimates, when calibrated from what the server counted (default CHARS_PER_TOKEN). */
  charsPerToken?: number;
  /** The model's known context window (undefined when unknown): attachments may fill more of a larger one. */
  contextWindow?: number;
}

export interface BuildContextResult {
  messages: WireMessage[];
  estimatedTokens: number;
  /** The same request before anything was left out to fit the budget. */
  rawTokens: number;
  /** `estimatedTokens` by part. Tools counts the schemas sent alongside the messages only. */
  breakdown: ContextBreakdown;
  droppedTurns: number;
  elidedResults: number;
  sources: ContextSource[];
}

const ELIDED = '[Earlier tool output removed to fit the context window. Re-run the tool if you need it again.]';

function fitAttachments(o: BuildContextOptions, fixed: number): Map<string, ContextAttachment[]> {
  const output = new Map<string, ContextAttachment[]>();
  const cpt = o.charsPerToken ?? CHARS_PER_TOKEN;
  const recentUser = o.messages.findLastIndex((message) => message.role === 'user');
  const recentReads = o.messages.slice(recentUser + 1).flatMap((message) =>
    message.role === 'tool' && message.content.length <= Math.min(2000, o.maxToolResultChars)
      ? message.contextSources ?? [] : [],
  );
  const targeted = o.targeted?.attachments.filter((candidate) => !recentReads.some((source) =>
    source.origin === 'read-file' && source.path === candidate.path &&
    source.startLine !== undefined && candidate.startLine !== undefined &&
    source.endLine !== undefined && candidate.endLine !== undefined &&
    source.startLine <= candidate.startLine && source.endLine >= candidate.endLine,
  ));
  let remaining = Math.max(0, Math.floor((o.budgetTokens - fixed) * attachmentBudgetShare(o.contextWindow)));
  for (const message of [...o.messages].reverse()) {
    if (message.role !== 'user' || remaining <= 0) continue;
    const attachments = message.attachments ?? [];
    const selected: ContextAttachment[] = [];
    const candidates = [
      ...attachments.filter((a) => a.origin !== 'editor'),
      // These stay even when the model reads the same lines later: taking them out would change what was already sent.
      ...(o.messageExcerpts?.get(message.id) ?? []),
      ...(o.targeted?.messageId === message.id ? targeted ?? [] : []),
      ...attachments.filter((a) => a.origin === 'editor'),
    ];
    for (const candidate of candidates) {
      const startLine = candidate.format ? undefined : candidate.startLine ?? 1;
      const content = redactKnown(candidate.content, o.secrets);
      const endLine = startLine === undefined ? undefined : startLine + content.split(/\r?\n/).length - 1;
      if (selected.some((a) => a.path === candidate.path && (
        a.startLine === undefined || startLine === undefined ||
        (a.startLine <= endLine! && a.endLine! >= startLine)
      ))) continue;
      const attachment = { ...candidate, content, startLine, endLine, origin: candidate.origin ?? 'attachment' as const };
      const overhead = estimateTokens(renderAttachments([{ ...attachment, content: '' }]), cpt) + 8;
      const room = Math.floor((remaining - overhead) * cpt);
      if (room <= 0) continue;
      if (content.length > room) {
        attachment.content = content.slice(0, room);
        attachment.endLine = startLine === undefined ? undefined : startLine + attachment.content.split(/\r?\n/).length - 1;
        attachment.truncated = true;
      }
      while (estimateTokens(renderAttachments([attachment]), cpt) > remaining && attachment.content.length > 0) {
        attachment.content = attachment.content.slice(0, Math.floor(attachment.content.length * 0.8));
        attachment.endLine = startLine === undefined ? undefined : startLine + attachment.content.split(/\r?\n/).length - 1;
        attachment.truncated = true;
      }
      if (!attachment.content && content) continue;
      selected.push(attachment);
      remaining -= estimateTokens(renderAttachments([attachment]), cpt);
    }
    output.set(message.id, selected);
  }
  return output;
}

/** What the model reads after a reply of its own that was not complete. */
export const INCOMPLETE_NOTES: Readonly<Record<IncompleteReply, string>> = {
  cut: 'Your reply reached the output limit and was cut. Continue exactly where it stopped, without repeating what you wrote.',
  dropped:
    'The connection dropped before your reply was complete. Continue exactly where it stopped, without repeating what you wrote. If you were calling a tool, call it again: it did not run.',
  empty: 'Your last reply had neither text nor a tool call. Go on with the task: call a tool, or write your answer.',
  reasoned: 'Your last reply reached the output limit while you were still reasoning. Reason briefly, then call a tool or write your answer.',
};
const incompleteNote = (why: IncompleteReply) => `[Note from Sovran, not from the user] ${INCOMPLETE_NOTES[why]}`;

/** Adds text for the model at the end of `messages`, inside the last one when it is already the user's (many chat templates require alternation). */
export function appendUserText(messages: WireMessage[], text: string): void {
  const last = messages.at(-1);
  if (last?.role !== 'user') messages.push({ role: 'user', content: text });
  else if (typeof last.content === 'string') last.content += `\n\n${text}`;
  else last.content.push({ type: 'text', text: `\n\n${text}` });
}

const sourceOf = ({ path, startLine, endLine, origin, detail, truncated, external }: ContextAttachment): ContextSource => ({
  path, startLine, endLine, origin, detail, truncated, external,
});

/**
 * The arguments of an earlier call as valid JSON: some servers read them to fill the chat template, and refuse every
 * later request when a call was cut in the middle. Its result already says what went wrong.
 */
function wireArguments(raw: string): string {
  if (!raw) return '{}';
  try {
    JSON.parse(raw);
    return raw;
  } catch {
    const repaired = parseJsonLenient(raw);
    return repaired.ok ? JSON.stringify(repaired.value) : '{}';
  }
}

/** Converts canonical session messages to the wire format for a tool mode, keeping the protocol valid. */
function toWire(
  messages: readonly SessionMessage[],
  toolMode: ResolvedToolMode,
  maxToolResultChars: number,
  media: Pick<BuildContextOptions, 'images' | 'vision' | 'excerpts' | 'secrets' | 'reasoningOf'>,
  attachments: ReadonlyMap<string, ContextAttachment[]>,
  sources: Map<WireMessage, ContextSource[]>,
  toolWires: Set<WireMessage>,
): WireMessage[][] {
  const turns: WireMessage[][] = [];
  let turn: WireMessage[] = [];
  const results = new Map(messages.filter((m): m is ToolMessage => m.role === 'tool').map((m) => [m.toolCallId, m]));

  const pushUserText = (text: string, entries: readonly ContextSource[]) => {
    const last = turn[turn.length - 1];
    // Prompted mode: merge consecutive user-role messages; many chat templates require strict alternation.
    if (last && last.role === 'user') {
      if (typeof last.content === 'string') last.content += `\n\n${text}`;
      else last.content.push({ type: 'text', text: `\n\n${text}` });
      if (entries.length) sources.set(last, [...(sources.get(last) ?? []), ...entries]);
    } else {
      const wire: WireMessage = { role: 'user', content: text };
      toolWires.add(wire);
      if (entries.length) sources.set(wire, [...entries]);
      turn.push(wire);
    }
  };

  /** What a call sends back: its result, then the excerpts chosen for it when it failed. */
  const resultOf = (call: string) => {
    const r = results.get(call);
    const content = truncateMiddle(r?.content ?? 'No result: the action did not run.', maxToolResultChars);
    const excerpts = (media.excerpts?.get(call) ?? []).map((a) => ({ ...a, content: redactKnown(a.content, media.secrets) }));
    return {
      status: r?.status ?? ('cancelled' as const),
      content: excerpts.length ? `${content}\n\n${renderAttachments(excerpts).trimEnd()}` : content,
      sources: [
        ...(r?.contextSources && r.content.length <= maxToolResultChars ? r.contextSources : []),
        ...excerpts.map(sourceOf),
      ],
    };
  };

  for (const m of messages) {
    if (m.role === 'user') {
      if (turn.length) turns.push(turn);
      const selected = attachments.get(m.id) ?? [];
      const wire: WireMessage = { role: 'user', content: userContent(renderAttachments(selected) + m.content, m.images, media) };
      sources.set(wire, selected.map(sourceOf));
      turn = [wire];
      continue;
    }
    if (m.role === 'assistant') {
      const calls = m.toolCalls ?? [];
      if (!m.content.trim() && calls.length === 0) {
        if (m.incomplete) appendUserText(turn, incompleteNote(m.incomplete));
        continue;
      }
      if (toolMode === 'native') {
        const previous = turn.at(-1);
        const merged = previous?.role === 'assistant' && !previous.tool_calls?.length ? previous : undefined;
        if (merged) turn.pop();
        const content = merged ? [merged.content, m.content].filter(Boolean).join('\n\n') : m.content;
        const own = media.reasoningOf && m.model?.modelId === media.reasoningOf.modelId && m.model.providerId === media.reasoningOf.providerId;
        const reasoning = [merged?.reasoning_content, own && redactKnown(m.reasoning ?? '', media.secrets)].filter(Boolean).join('\n\n');
        turn.push({
          role: 'assistant',
          content: content || null,
          ...(calls.length
            ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: wireArguments(c.arguments) } })) }
            : {}),
          ...(reasoning ? { reasoning_content: reasoning, reasoning } : {}),
        });
        // Every native tool call must be answered, even if the result was lost (e.g. interrupted run).
        for (const c of calls) {
          const r = resultOf(c.id);
          const wire: WireMessage = { role: 'tool', tool_call_id: c.id, content: r.content };
          if (r.sources.length) sources.set(wire, r.sources);
          toolWires.add(wire);
          turn.push(wire);
        }
      } else {
        const text = [m.content, ...calls.map((c) => serializeToolCall(c.name, c.arguments))].filter(Boolean).join('\n\n');
        const previous = turn.at(-1);
        if (previous?.role === 'assistant') previous.content = [previous.content, text].filter(Boolean).join('\n\n');
        else turn.push({ role: 'assistant', content: text });
        for (const c of calls) {
          const r = resultOf(c.id);
          pushUserText(formatToolResult(c.name, c.id, r.content, r.status), r.sources);
        }
      }
      if (m.incomplete) appendUserText(turn, incompleteNote(m.incomplete));
    }
    // Tool messages are emitted together with their assistant message above.
  }
  if (turn.length) turns.push(turn);
  return turns;
}


/**
 * What leaves a large window goes in steps of this share of the budget: between two steps the same content stays out, so
 * the start of the request does not change and the server's prompt cache keeps working.
 */
const REMOVAL_STEP_SHARE = 0.2;

/**
 * Builds the request messages within a token budget:
 * 1) elide tool output, 2) drop oldest whole turns, 3) shrink the largest remaining tool results.
 * The latest turn is always kept. Small windows elide all the output outside the last two turns at once; from 128 000
 * tokens the oldest results go first, in steps, and the newest quarter of the budget is never elided.
 */
export function buildContext(o: BuildContextOptions): BuildContextResult {
  const system: WireMessage = {
    role: 'system',
    content: o.summary ? `${o.systemPrompt}\n\n# Summary of the earlier conversation\n${o.summary}` : o.systemPrompt,
  };
  const cpt = o.charsPerToken ?? CHARS_PER_TOKEN;
  const sum = (msgs: WireMessage[]) => msgs.reduce((n, m) => n + wireTokens(m, cpt), 0);
  const fixed = wireTokens(system, cpt) + o.toolSchemaTokens;
  const sourceByMessage = new Map<WireMessage, ContextSource[]>();
  const toolWires = new Set<WireMessage>();
  const turns = toWire(o.messages, o.toolMode, o.maxToolResultChars, o, fitAttachments(o, fixed), sourceByMessage, toolWires);
  const total = () => fixed + turns.reduce((n, t) => n + sum(t), 0);
  let elidedResults = 0;
  let droppedTurns = 0;

  // Tool results are always plain strings (only the user's own messages carry images).
  const isToolResult = (m: WireMessage): m is Extract<WireMessage, { role: 'tool' | 'user' }> & { content: string } =>
    typeof m.content === 'string' && toolWires.has(m);

  const elide = (m: WireMessage & { content: string }) => {
    m.content = ELIDED;
    sourceByMessage.delete(m);
    elidedResults++;
  };
  const rawTokens = total();
  const inSteps = summarizesEarly(o.contextWindow);
  const step = Math.max(1, Math.floor(o.budgetTokens * REMOVAL_STEP_SHARE));
  const toFree = (tokens: number) =>
    inSteps ? Math.ceil((tokens - o.budgetTokens) / step) * step : tokens - o.budgetTokens;
  if (rawTokens > o.budgetTokens && inSteps) {
    const results = turns.flat().filter(isToolResult);
    let firstRecent = results.length - 1;
    for (let recent = 0; firstRecent > 0; firstRecent--) {
      recent += wireTokens(results[firstRecent]!, cpt);
      if (recent + wireTokens(results[firstRecent - 1]!, cpt) > o.budgetTokens * COMPACT_KEEP_SHARE) break;
    }
    let left = toFree(rawTokens);
    for (const m of results.slice(0, Math.max(0, firstRecent))) {
      if (left <= 0) break;
      if (m.content.length <= ELIDED.length) continue;
      left -= wireTokens(m, cpt);
      elide(m);
      left += wireTokens(m, cpt);
    }
  } else if (rawTokens > o.budgetTokens) {
    for (const m of turns.slice(0, -2).flat()) {
      if (isToolResult(m) && m.content.length > ELIDED.length) elide(m);
    }
  }
  for (let left = toFree(total()); left > 0 && turns.length > 1; droppedTurns++) left -= sum(turns.shift()!);
  if (total() > o.budgetTokens) {
    const last = turns[turns.length - 1] ?? [];
    const candidates = last.filter(isToolResult).sort((a, b) => (b.content?.length ?? 0) - (a.content?.length ?? 0));
    for (const m of candidates) {
      if (total() <= o.budgetTokens) break;
      const shortened = truncateMiddle(m.content ?? '', 2000);
      if (shortened !== m.content) sourceByMessage.delete(m);
      m.content = shortened;
    }
  }

  if (droppedTurns > 0) {
    system.content += `\n\nNote: ${droppedTurns} earlier exchange(s) were omitted to fit the context window.`;
  }
  const messages = [system, ...turns.flat()];
  const estimatedTokens = total();
  const breakdown = { system: fixed - o.toolSchemaTokens, tools: o.toolSchemaTokens, messages: estimatedTokens - fixed };
  const sources = messages.flatMap((m) => sourceByMessage.get(m) ?? []);
  return { messages, estimatedTokens, rawTokens, breakdown, droppedTurns, elidedResults, sources };
}
