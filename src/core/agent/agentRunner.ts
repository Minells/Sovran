import { createHash, randomUUID } from 'node:crypto';
import {
  chatSummaryPrompt,
  planCompaction,
  planRecentCompaction,
  renderForSummary,
  summarize,
  summarizeInChat,
  withTaskList,
  withoutTaskList,
} from '../context/compaction';
import type { DocumentReader } from '../documents/reader';
import {
  appendUserText,
  buildContext,
  calibrateCharsPerToken,
  CHARS_PER_TOKEN,
  estimateTokens,
  overflowCharsPerToken,
} from '../context/contextManager';
import {
  CHAT_SUMMARY_TOKENS,
  COMPACT_KEEP_SHARE,
  COMPACT_MIN_SHARE,
  COMPACT_TRANSCRIPT_CHARS,
  DEFAULT_COMPACT_AT,
  knownContextWindow,
  resultBudgetShare,
  summarizesEarly,
  defaultSearchContextLines,
  summaryLimits,
  targetedContextLimits,
} from '../context/scaling';
import { automaticFile, selectTargetedContext, type ExcludedFile } from '../context/targetedContext';
import { askingParts, commandGuardrails, commandPathRisks } from '../permissions/commands';
import { decide, type AgentMode, type PolicySettings, type SessionGrants } from '../permissions/policy';
import type { ApprovalDetail, ApprovalPort, Logger, ProcessPort, WorkspacePort } from '../ports';
import {
  capabilityKey,
  resolveToolMode,
  resolveVision,
  type CapabilityStore,
} from '../providers/capabilities';
import { effectiveLimits } from '../providers/limits';
import { ProviderError, errorFromException, retryDelay, retryNotice, unfinishedReply, type ProviderErrorKind } from '../providers/errors';
import { leastReasoning, type ReasoningOptions } from '../providers/reasoning';
import type { ChatProvider, ChatRequest, ModelConfig, ProviderEvent, ResolvedToolMode } from '../providers/types';
import { PathError } from '../security/paths';
import { redact, redactKnown } from '../security/redact';
import { finishTaskAction, type TaskAction } from '../sessions/task';
import {
  messagesForModel,
  setCompaction,
  type AssistantMessage,
  type ContextAttachment,
  type ContextSource,
  type ErrorInfo,
  type IncompleteReply,
  type Session,
  type SessionMessage,
  type ToolCall,
  type ToolMessage,
  type ToolStatus,
} from '../sessions/model';
import { truncateMiddle } from '../tools/edits';
import {
  addUnits,
  CORE_UNIT,
  LOAD_TOOLS,
  loadableUnits,
  loadToolsSchema,
  offerTools,
  resolveLoadRequest,
  unitOf,
  unitsWithinBudget,
  withImplied,
  type LoadableUnit,
  type ToolLoadingMode,
} from '../tools/loading';
import type { ToolRegistry } from '../tools/registry';
import { routeToolUnits, type RoutingHints } from '../tools/routing';
import { MAX_QUESTIONS } from '../tools/builtin/chatTools';
import { ASK_USER } from '../tools/groups';
import { ToolError, type AnyTool, type PreparedAction, type ToolContext, type ToolSettings } from '../tools/types';
import type { AgentEvent, RunOutcome, ToolLoadReason } from './events';
import { parseJsonLenient, parseToolCallBlock, renderToolInstructions } from './promptedTools';
import { buildSystemPrompt } from './systemPrompt';
import type { WebFetchPort } from '../web/types';
import { TaggedStreamParser } from './taggedStream';

/** The shortest limit a tool result gets, however small the window (see `toolSettings`). */
const MIN_RESULT_CHARS = 2000;

const defaultsOf = (s: Pick<AgentSettings, 'defaultContextWindow' | 'defaultMaxOutputTokens'>) => ({
  contextWindow: s.defaultContextWindow,
  maxOutputTokens: s.defaultMaxOutputTokens,
});

export interface AgentSettings {
  maxIterations: number;
  policy: PolicySettings;
  tools: ToolSettings;
  defaultContextWindow: number;
  defaultMaxOutputTokens: number;
  /** `auto` offers the core tools and loads the others on demand; missing means `all`, every tool each request. */
  toolLoading?: ToolLoadingMode;
  /** Limits the user left unset: they scale with the model's context window (see `scaleAgentSettings`). */
  adaptive?: { maxIterations?: boolean; maxToolResultChars?: boolean };
  /** The share of the input budget (0 to 1) from which a large window is summarized (default DEFAULT_COMPACT_AT). */
  compactAt?: number;
}

export interface AgentDeps {
  provider: ChatProvider;
  registry: ToolRegistry;
  workspace: WorkspacePort;
  process: ProcessPort;
  approvals: ApprovalPort;
  capabilities: CapabilityStore;
  logger: Logger;
  /** Lets `read_file` read PDF, Office and OpenDocument files (see ToolContext.documents). */
  documents?: DocumentReader;
  web?: WebFetchPort;
  newId?: () => string;
  now?: () => number;
  /** Waits between retries of a busy server; tests replace it. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface RunOptions {
  session: Session;
  providerId: string;
  model: ModelConfig;
  mode: AgentMode;
  settings: AgentSettings;
  grants: SessionGrants;
  /** Asked between two steps: true ends the run there, with `continued`. */
  yieldNow?: () => boolean;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  /** The user's instructions from Sovran's settings, sent in the system prompt of every request. */
  userInstructions?: string;
  projectInstructions?: string;
  projectInstructionsSource?: ContextSource;
  /** Secrets to scrub from any error text (e.g. the provider API key). */
  secrets?: readonly (string | undefined)[];
  /** Summarize older turns instead of dropping them when the context window is full. */
  autoCompact?: boolean;
  /**
   * The current permission policy, read before every action so that changes made during a run (switching the
   * approval mode, "always allow" on a command) apply to the next action. Defaults to `settings.policy`.
   */
  policy?: () => PolicySettings;
  /** Data URLs of the images in the chat's messages, by image id (see `UserMessage.images`). */
  images?: ReadonlyMap<string, string>;
  /** What on-demand loading can know about the request beyond its text: its slash command and the MCP servers. */
  routing?: RoutingHints;
  /** Persist effect intent before dispatch and the observed result afterwards. */
  observeAction?: (action: TaskAction) => Promise<void>;
  resume?: { afterMessageId: string; facts: string };
  targetedContext?: { excluded: ExcludedFile };
}

export type CompactOptions = Pick<
  RunOptions,
  'session' | 'model' | 'settings' | 'signal' | 'emit' | 'secrets'
>;

type ToolResultFactory = (status: ToolStatus, content: string, extra?: Partial<ToolMessage>) => ToolMessage;

/** The automatic context of one request: for the user's message, and for the results of failed commands by call id. */
interface TargetedContext {
  message?: { messageId: string; attachments: readonly ContextAttachment[] };
  /** In a large window: the excerpts kept with each user message, by message id. */
  messageExcerpts: ReadonlyMap<string, readonly ContextAttachment[]>;
  excerpts: ReadonlyMap<string, readonly ContextAttachment[]>;
}

/** What a run keeps across its steps: the recoveries already used and the failures the loop guard counts. */
interface RunState {
  /** Native tool calling was refused, and the model switched to prompted tools. */
  downgraded: boolean;
  /** The server refused images: the rest of the run sends their names. */
  visionRefused: boolean;
  /** A request was sent again after the server found it too long for the window. */
  overflowRetried: boolean;
  /** Automatic compaction of a small window is over for this run: it ran or failed. */
  compacted: boolean;
  /** After a failed summary of a large window: the size of the request from which it is worth trying again. */
  summarizeFrom: number;
  summaryFailures: number;
  /** Replies in a row that were cut at the output limit and continued. */
  continued: number;
  /** The last reply had neither text nor calls, and the model was asked to go on. */
  wasEmpty: boolean;
  /** Optional request fields left out for the rest of the run, because the server may have refused them. */
  withheld: Set<RequestOption>;
  /** The field left out last without the server naming it: the next answer shows that it was the one refused. */
  suspect?: RequestOption;
  /** Retries of the current step after a busy server. */
  retries: number;
  /** Failed calls by name and canonical arguments. */
  failures: Map<string, number>;
  /** Calls in a row that never ran, by tool name. */
  refusals: Map<string, number>;
}

/** Request fields only some servers accept. They are sent until one is refused, and the refusal is remembered. */
type RequestOption = 'tokenCounts' | 'reasoning';
const OPTION_NAMES: Record<RequestOption, RegExp> = {
  tokenCounts: /stream_options|include_usage/i,
  reasoning: /chat_template_kwargs|reasoning|thinking/i,
};

/** The step a provider error ended. */
interface FailedStep {
  assistant: AssistantMessage;
  toolMode: ResolvedToolMode;
  vision: boolean;
  /** The request sent, as estimated, and the budget it was fitted to; undefined when none was built. */
  sent?: { estimatedTokens: number; budgetTokens: number; request: ChatRequest };
}

/** A provider error the run recovers from: the step is sent again after the notice (and the wait, when there is one). */
interface Recovery {
  /** Undefined for a retry the user has nothing to learn from: it is only logged. */
  notice?: string;
  waitMs?: number;
}

interface TurnResult {
  text: string;
  reasoning: string;
  calls: ToolCall[];
  /** The prompt tokens the server counted for this request, when it reported usage. */
  promptTokens?: number;
  /** The reply stopped at the output limit. */
  cut: boolean;
}

type SummaryRequest = (until: string, o: { budgetTokens: number }) => Promise<ChatRequest | undefined>;

/**
 * Builds again the last request of each chat, up to a message: a summary asked for later (`/compact`) then continues
 * what the server has in its cache. In memory only; without it the summary is written from a transcript.
 */
const chatRequests = new WeakMap<Session, { model: string; build: SummaryRequest }>();

/** Errors about the request itself: a summary asked for in the chat may still work from a transcript. */
const REQUEST_ERRORS = new Set<ProviderErrorKind>(['bad_request', 'context_length', 'tools_unsupported', 'vision_unsupported', 'invalid_response']);

/** The name of a prompted tool call that could not be parsed; its arguments carry the parse error. */
const INVALID_CALL = '__invalid__';
const LOOP_GUARD_LIMIT = 3;
/**
 * Calls to one tool in a row that never ran (malformed, unknown, or refused by the policy) before the run stops: a
 * model that varies its arguments slightly escapes LOOP_GUARD_LIMIT. Results of calls that ran, such as a failing
 * command, and the user's rejections never count.
 */
const REFUSAL_GUARD_LIMIT = 5;
/** Replies in a row cut at the output limit that the model is asked to continue, in a large window. */
const MAX_CONTINUATIONS = 3;
/** Failed summaries after which a run stops asking: each one takes up to three long replies. */
const MAX_SUMMARY_FAILURES = 2;
/** Read-only calls of one reply that run at the same time (searches spawn processes; keep the machine responsive). */
const MAX_PARALLEL_READS = 4;

/** Resolves after `ms`, or at once when the run is cancelled. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Runs `fn` on every item, at most `limit` at a time, and settles all of them (in the order of `items`). */
async function settleLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const settled: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        settled[index] = { status: 'fulfilled', value: await fn(items[index]!) };
      } catch (reason) {
        settled[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return settled;
}

/** The chat's identifier for `sessionHeader`: random, the same for the whole chat, and not the id of its file. */
const chatIdentifier = (session: Session) => createHash('sha256').update(`sovran:${session.id}`).digest('hex').slice(0, 32);

/** The characters-per-token ratio last measured in each chat, for the model it was measured with. Never saved. */
const measuredRatios = new WeakMap<Session, { model: string; ratio: number }>();

/**
 * The agent loop: context → model → tool calls → validation → policy → approval → execution → repeat.
 * Pure orchestration over ports; owns no I/O of its own.
 */
export class AgentRunner {
  private readonly newId: () => string;
  private readonly now: () => number;
  /**
   * Characters per token for the context estimates of the current run. It starts at CHARS_PER_TOKEN and moves towards
   * what the server counts, when it reports usage; between runs it is kept in memory only (see measuredRatios). Tool
   * loading decisions keep the fixed ratio, so the units offered do not change in the middle of a run.
   */
  private charsPerToken = CHARS_PER_TOKEN;
  /** Results of calls that never ran: malformed, unknown, or refused before dispatch (see REFUSAL_GUARD_LIMIT). */
  private readonly refused = new WeakSet<ToolMessage>();
  /** Calls whose arguments stopped at the output limit. */
  private readonly cutCalls = new WeakSet<ToolCall>();

  constructor(private readonly deps: AgentDeps) {
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => Date.now());
  }

  async run(o: RunOptions): Promise<RunOutcome> {
    // A large window starts from the ratio measured last in this chat with this model; smaller ones from the fixed one.
    const measured = measuredRatios.get(o.session);
    const remembers = summarizesEarly(this.inputBudget(o).knownWindow);
    this.charsPerToken = remembers && measured?.model === `${o.providerId}/${o.model.id}` ? measured.ratio : CHARS_PER_TOKEN;
    const key = capabilityKey(o.providerId, o.model.id);
    const state: RunState = {
      downgraded: false,
      visionRefused: false,
      overflowRetried: false,
      compacted: false,
      summarizeFrom: 0,
      summaryFailures: 0,
      continued: 0,
      wasEmpty: false,
      withheld: new Set(),
      retries: 0,
      failures: new Map(),
      refusals: new Map(),
    };
    let iteration = 0;

    const latest = [...o.session.messages].reverse().find((m) => m.role === 'user');
    if (
      latest?.role === 'user' &&
      latest.images?.length &&
      !resolveVision(o.model.vision, this.deps.capabilities.get(key))
    ) {
      o.emit({
        type: 'notice',
        level: 'info',
        message: `${o.model.name ?? o.model.id} does not accept images, so it receives only their names. Choose a vision model to show it the images.`,
      });
    }

    this.prepareToolUnits(o);
    const target = o.targetedContext;
    const allowed = (name: string) => {
      const tool = this.deps.registry.get(name);
      const policy = o.policy?.() ?? o.settings.policy;
      return !!tool && !policy.forceAskTools?.includes(name) && !this.deps.registry.unavailable(tool, o.mode, {
        ...policy,
        excludedToolGroups: o.session.excludedToolGroups,
        workspaceTrusted: this.deps.workspace.isTrusted(),
      });
    };
    const lastFailure = () => latest?.task?.actions.findLast((a) => a.kind === 'terminal' && !!a.error);
    let failed = lastFailure();
    const changedPaths = o.resume && latest?.task ? [...new Set([
      ...latest.task.changes.map((file) => file.path),
      ...latest.task.actions.flatMap((action) => action.paths),
    ])] : [];
    const collect = (failedOutput: string | undefined) => latest && target ? selectTargetedContext({
      prompt: latest.content,
      failedOutput,
      changedPaths,
      activePath: latest.attachments?.find((a) => a.origin === 'editor')?.path,
      excluded: target.excluded,
      allowed,
      secrets: o.secrets,
      ...targetedContextLimits(this.inputBudget(o).knownWindow),
      tool: {
        workspace: this.deps.workspace,
        process: this.deps.process,
        signal: AbortSignal.any([o.signal, AbortSignal.timeout(1200)]),
        settings: { ...this.toolSettings(o), protectedPaths: (o.policy?.() ?? o.settings.policy).protectedPaths },
      },
    }).catch(() => []) : Promise.resolve([]);
    let selected = await collect(failed?.error);
    // In a large window the excerpts for a failed command follow its result, so what was sent before stays as it is.
    const besideResult = summarizesEarly(this.inputBudget(o).knownWindow);
    // For the same reason those chosen for the user's message are kept with it. A retry chooses them again; a resumed
    // request keeps them, and what was chosen now goes with the message that resumes it.
    const excerptKey = (a: ContextAttachment) => `${a.path}:${a.startLine}-${a.endLine}\n${a.content}`;
    if (besideResult && latest?.role === 'user') {
      if (o.resume) {
        const kept = new Set((latest.excerpts ?? []).map(excerptKey));
        selected = selected.filter((a) => !kept.has(excerptKey(a)));
      } else {
        if (selected.length) latest.excerpts = selected;
        else delete latest.excerpts;
        selected = [];
      }
    }
    const answered = new Set(o.session.messages.flatMap((m) => (m.role === 'tool' ? [m.id] : [])));
    const storeExcerpts = async () => {
      const failure = o.session.messages.findLast(
        (m): m is ToolMessage =>
          m.role === 'tool' && m.toolName === 'execute_terminal' && m.status === 'error' && !answered.has(m.id),
      );
      if (!failure) return;
      answered.add(failure.id);
      const sent = new Set(
        [...selected, ...messagesForModel(o.session).flatMap((m) => (m.role === 'assistant' ? [] : (m.excerpts ?? [])))].map(excerptKey),
      );
      const excerpts = (await collect(failure.content))
        .map((a) => ({ ...a, content: redactKnown(a.content, o.secrets) }))
        .filter((a) => !sent.has(excerptKey(a)));
      if (excerpts.length) failure.excerpts = excerpts;
    };
    /** The targeted context of the next request: selected again after a newer command failed, each file checked again. */
    const targetedFor = async (): Promise<TargetedContext> => {
      const failure = lastFailure();
      if (besideResult) await storeExcerpts();
      else if (failure !== failed) {
        failed = failure;
        selected = await collect(failed?.error);
      }
      const check = async (attachments: readonly ContextAttachment[]) => {
        const checked: ContextAttachment[] = [];
        if (!target || !this.deps.workspace.isTrusted()) return checked;
        const policy = o.policy?.() ?? o.settings.policy;
        for (const attachment of attachments) {
          if (o.signal.aborted || !allowed('read_file')) break;
          if (await automaticFile(attachment.path, this.deps.workspace, policy.protectedPaths, target.excluded)) {
            checked.push(attachment);
          }
        }
        return checked;
      };
      const excerpts = new Map<string, ContextAttachment[]>();
      const messageExcerpts = new Map<string, ContextAttachment[]>();
      if (besideResult) {
        for (const m of messagesForModel(o.session)) {
          if (m.role === 'assistant' || !m.excerpts?.length) continue;
          if (m.role === 'tool') excerpts.set(m.toolCallId, await check(m.excerpts));
          else messageExcerpts.set(m.id, await check(m.excerpts));
        }
      }
      const checked = await check(selected);
      return { excerpts, messageExcerpts, ...(latest && checked.length ? { message: { messageId: latest.id, attachments: checked } } : {}) };
    };

    while (iteration < o.settings.maxIterations) {
      if (o.signal.aborted) return { reason: 'cancelled' };
      iteration++;
      const toolMode = resolveToolMode(o.model.toolMode, this.deps.capabilities.get(key));
      // A refusal in this run counts at once, whether or not the capability store kept it.
      const vision = !state.visionRefused && resolveVision(o.model.vision, this.deps.capabilities.get(key));
      o.emit({ type: 'iteration', iteration, maxIterations: o.settings.maxIterations });

      const assistant: AssistantMessage = {
        role: 'assistant',
        id: this.newId(),
        content: '',
        streaming: true,
        model: { providerId: o.providerId, modelId: o.model.id },
        createdAt: this.now(),
      };

      let turn: TurnResult;
      let built: Awaited<ReturnType<AgentRunner['prepareRequest']>>;
      try {
        if (besideResult) {
          chatRequests.set(o.session, {
            model: key,
            build: async (until, limits) => this.summaryRequest(o, state, toolMode, vision, await targetedFor(), until, limits),
          });
        }
        built = await this.prepareRequest(o, state, toolMode, vision, await targetedFor());
        if (!built) return { reason: 'cancelled' };
        o.session.messages.push(assistant);
        o.emit({ type: 'message_started', message: { ...assistant } });
        turn = await this.streamTurn(assistant, built.request, toolMode, o);
      } catch (e) {
        const err =
          e instanceof ProviderError ? e : errorFromException(e, { url: o.providerId, secrets: o.secrets });
        const partial = assistant.content.trim();
        const waitMs = besideResult && partial && !o.signal.aborted ? retryDelay(err, state.retries) : undefined;
        if (waitMs !== undefined) {
          // Part of the reply is already on screen: it stays, and the model goes on from there.
          assistant.content = partial;
          this.commitIncomplete(o, assistant, 'dropped');
          o.emit({ type: 'notice', level: 'info', message: retryNotice(err, o.model.name ?? o.model.id, waitMs, state.retries++) });
          await (this.deps.sleep ?? sleep)(waitMs, o.signal);
          iteration--;
          continue;
        }
        const recovery = this.recoveryFor(err, o, key, state, { assistant, toolMode, vision, sent: built });
        if (!recovery) return this.failTurn(o, assistant, err);
        // The step is sent again: what was started of it goes, and the iteration keeps its number.
        this.removeMessage(o, assistant.id);
        if (recovery.notice) o.emit({ type: 'notice', level: 'info', message: recovery.notice });
        if (recovery.waitMs !== undefined) await (this.deps.sleep ?? sleep)(recovery.waitMs, o.signal);
        iteration--;
        continue;
      }

      state.retries = 0;
      if (state.suspect) {
        this.learnRefusal(key, state.suspect, o.model);
        state.suspect = undefined;
      }
      // Images are estimated apart from text, so a request that carries any cannot calibrate the ratio.
      if (!built.request.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))) {
        this.charsPerToken = calibrateCharsPerToken(this.charsPerToken, built.estimatedTokens, turn.promptTokens);
        measuredRatios.set(o.session, { model: key, ratio: this.charsPerToken });
      }
      assistant.streaming = undefined;
      assistant.content = turn.text;
      if (turn.reasoning) assistant.reasoning = turn.reasoning;
      if (turn.calls.length) assistant.toolCalls = turn.calls;
      if (o.signal.aborted) {
        this.commitOrDrop(o, assistant);
        this.cancelRemaining(o, turn.calls);
        return { reason: 'cancelled' };
      }
      const name = o.model.name ?? o.model.id;
      if (turn.calls.length === 0) {
        // A message of the user that waits says how to go on better than a note.
        if (!turn.text && !o.yieldNow?.()) {
          if (state.wasEmpty) {
            return this.failTurn(o, assistant, new ProviderError(
              'invalid_response',
              `${name} returned an empty reply twice.`,
              turn.cut
                ? "Its reasoning reached the output limit. Raise the model's maximum output tokens, or lower its reasoning."
                : 'Try again. If it keeps happening, check the model on its server.',
            ));
          }
          state.wasEmpty = true;
          this.commitIncomplete(o, assistant, turn.cut ? 'reasoned' : 'empty');
          o.emit({ type: 'notice', level: 'info', message: `${name} returned an empty reply. Sovran asked it to go on.` });
          continue;
        }
        if (turn.cut && besideResult && state.continued < MAX_CONTINUATIONS && !o.yieldNow?.()) {
          state.continued++;
          this.commitIncomplete(o, assistant, 'cut');
          o.emit({ type: 'notice', level: 'info', message: `${name} reached its output limit. Sovran asked it to continue.` });
          continue;
        }
      }
      state.wasEmpty = false;
      state.continued = 0;
      // A reply cut at the output limit looks complete: say so.
      if (turn.cut) {
        o.emit({
          type: 'notice',
          level: 'warning',
          message: `${name} reached its output limit, so this reply may be cut off. ${
            turn.calls.length ? 'If a call was cut, Sovran asks for it in smaller parts. If it happens often,' : 'Ask it to continue, or'
          } raise the model's maximum output tokens.`,
        });
      }
      o.emit({ type: 'message_committed', message: { ...assistant } });
      if (turn.calls.length === 0) return { reason: 'completed' };

      const stopped = await this.runCalls(o, turn.calls, built.offered, built.loadable, state);
      if (stopped) return stopped;
      // Every call has its result: the chat is ready for another message.
      if (o.yieldNow?.()) return { reason: 'continued' };
    }

    o.emit({
      type: 'notice',
      level: 'warning',
      message: `Reached the limit of ${o.settings.maxIterations} steps. Send "continue" to keep going, or raise sovran.agent.maxIterations.`,
    });
    return { reason: 'max_iterations' };
  }

  /**
   * Builds the next request, compacting the conversation first when automatic compaction is on and it is time, and
   * reports the context it fills. Undefined when the run was cancelled meanwhile. A small window is compacted once per
   * run, when whole turns no longer fit; one of 128 000 tokens or more as often as needed, before anything is left out.
   * After a summary that failed, a large window tries once more when the request has grown by COMPACT_MIN_SHARE.
   */
  private async prepareRequest(
    o: RunOptions,
    state: RunState,
    toolMode: ResolvedToolMode,
    vision: boolean,
    targeted: TargetedContext,
  ) {
    let built = this.buildRequest(o, state, toolMode, vision, targeted);
    const early = summarizesEarly(this.inputBudget(o).knownWindow);
    const compactAt = o.settings.compactAt ?? DEFAULT_COMPACT_AT;
    const due = () => (early ? built.rawTokens > Math.max(built.budgetTokens * compactAt, state.summarizeFrom) : built.droppedTurns > 0);
    const plan = o.autoCompact && !state.compacted && due() ? this.compactionPlan(o, early ? undefined : 2) : null;
    if (plan) {
      const done = await this.compactAt(o, plan, capabilityKey(o.providerId, o.model.id));
      if (!done) {
        state.summarizeFrom =
          ++state.summaryFailures < MAX_SUMMARY_FAILURES ? built.rawTokens + built.budgetTokens * COMPACT_MIN_SHARE : Infinity;
      } else {
        // The prompt changed from the start: a good moment to drop tools the conversation no longer uses.
        this.prepareToolUnits(o);
        built = this.buildRequest(o, state, toolMode, vision, targeted);
      }
      // When the newest step alone is still too much, the next steps may be summarized after it. A summary that would
      // free too little is never planned (COMPACT_MIN_SHARE), so this cannot repeat without progress.
      state.compacted = !early;
      if (o.signal.aborted) return undefined;
    }
    if (built.droppedTurns > 0) {
      o.emit({
        type: 'notice',
        level: 'info',
        message: `Context window is full: ${built.droppedTurns} earlier exchange(s) are no longer sent to the model.`,
      });
    }
    o.emit({
      type: 'context',
      estimatedTokens: built.estimatedTokens,
      budgetTokens: built.budgetTokens,
      contextWindow: built.contextWindow,
      breakdown: built.breakdown,
      ...(built.elidedResults ? { resultsLeftOut: built.elidedResults } : {}),
      sources: [
        ...(o.userInstructions?.trim()
          ? [{ path: 'sovran.agent.customInstructions', origin: 'user-instructions' as const, external: true }]
          : []),
        ...(o.projectInstructionsSource ? [o.projectInstructionsSource] : []),
        ...built.sources,
      ],
    });
    return built;
  }

  /**
   * How the run recovers from a provider error by sending the step again, or undefined when it does not. Each recovery
   * is used at most once per run (busy servers: a few times per step) and is recorded in `state`. The order matters:
   * a refusal of images or tools is not a busy server, whatever its status.
   */
  private recoveryFor(
    err: ProviderError,
    o: RunOptions,
    key: string,
    state: RunState,
    step: FailedStep,
  ): Recovery | undefined {
    const name = o.model.name ?? o.model.id;
    // Nothing of the reply arrived: sending the step again does not repeat text the user already saw.
    const unseen = !step.assistant.content && !step.assistant.reasoning && !o.signal.aborted;
    const refused = unseen && step.sent ? this.refusedOption(err, step.sent.request) : undefined;
    if (refused) {
      state.withheld.add(refused.option);
      state.suspect = refused.named ? undefined : refused.option;
      if (refused.named) this.learnRefusal(key, refused.option, o.model);
      this.deps.logger.info(`${name} answered HTTP ${err.status}: retrying without ${refused.option}.`);
      return refused.option === 'reasoning'
        ? { notice: `${name} refused the reasoning setting. Sovran retried without it. Check "reasoning" for this model.` }
        : {};
    }
    // Like tools: an unconfigured model that refuses images is remembered as text-only, and the step is retried with
    // each image's name in its place. A model configured with `vision: true` reports the error instead.
    if (err.kind === 'vision_unsupported' && step.vision && o.model.vision === undefined && !state.visionRefused) {
      state.visionRefused = true;
      this.deps.capabilities.set(key, { ...this.deps.capabilities.get(key), vision: false, updatedAt: this.now() });
      return {
        notice: `${name} does not accept images. Sovran sent their names instead and retried; it will not send images to this model again.`,
      };
    }
    if (
      err.kind === 'tools_unsupported' &&
      step.toolMode === 'native' &&
      (o.model.toolMode ?? 'auto') === 'auto' &&
      !state.downgraded
    ) {
      state.downgraded = true;
      // Merge: the same record also holds the limits the server reported.
      this.deps.capabilities.set(key, {
        ...this.deps.capabilities.get(key),
        toolMode: 'prompted',
        updatedAt: this.now(),
      });
      return {
        notice: `${name} rejected native tool calling. Sovran switched this model to prompted tools and retried.`,
      };
    }
    // The server counts more tokens than Sovran estimated. Once per run: estimate more conservatively, so the next
    // request is compacted (when automatic compaction is on) or trimmed to fit. A second refusal is reported: then the
    // configured window is probably larger than the one the server runs with.
    if (err.kind === 'context_length' && step.sent && !state.overflowRetried && unseen) {
      state.overflowRetried = true;
      this.charsPerToken = overflowCharsPerToken(this.charsPerToken, step.sent.estimatedTokens, step.sent.budgetTokens);
      return {
        notice: `The conversation did not fit in the context window of ${name}. Sovran now counts its size more conservatively and retried with less of it.`,
      };
    }
    // A tool call that was still arriving never ran: calls run only once the whole reply is here. Reasoning is no answer:
    // it goes, and the model reasons again.
    const waitMs = !step.assistant.content && !o.signal.aborted ? retryDelay(err, state.retries) : undefined;
    if (waitMs !== undefined) return { notice: retryNotice(err, name, waitMs, state.retries++), waitMs };
    return undefined;
  }

  /**
   * The optional field to leave out after a refused request: the one the server names or, when it only says that the
   * request is wrong, the first one sent.
   */
  private refusedOption(err: ProviderError, request: ChatRequest): { option: RequestOption; named: boolean } | undefined {
    if (err.status !== 400 && err.status !== 422) return undefined;
    const sent = (Object.keys(OPTION_NAMES) as RequestOption[]).filter((option) => request[option]);
    const named = sent.find((option) => OPTION_NAMES[option].test(err.message));
    if (named) return { option: named, named: true };
    return err.kind === 'bad_request' && sent[0] ? { option: sent[0], named: false } : undefined;
  }

  private learnRefusal(key: string, option: RequestOption, model: ModelConfig) {
    const learned =
      option === 'reasoning' ? { reasoningRefused: model.reasoning?.control } : { tokenCounts: false as const };
    this.deps.capabilities.set(key, { ...this.deps.capabilities.get(key), ...learned, updatedAt: this.now() });
  }

  /** The model's reasoning option, unless its server refused it. */
  private reasoningFor(key: string, model: ModelConfig, state?: RunState): ReasoningOptions | undefined {
    if (state?.withheld.has('reasoning')) return undefined;
    return this.deps.capabilities.get(key)?.reasoningRefused === model.reasoning?.control ? undefined : model.reasoning;
  }

  /** Ends the run on a provider error it does not recover from, keeping what arrived of the reply with the error. */
  private failTurn(o: RunOptions, assistant: AssistantMessage, err: ProviderError): RunOutcome {
    assistant.streaming = undefined;
    if (err.kind === 'cancelled' || o.signal.aborted) {
      this.commitOrDrop(o, assistant);
      return { reason: 'cancelled' };
    }
    const info: ErrorInfo = {
      kind: err.kind,
      message: redact(err.message, o.secrets ?? []),
      hint: err.hint,
    };
    assistant.error = info;
    this.deps.logger.warn(`Provider error (${err.kind}): ${info.message}`);
    o.emit({ type: 'message_committed', message: { ...assistant } });
    return { reason: 'error', error: info };
  }

  /**
   * Runs the tool calls of one reply and commits their results in order. Returns how the run ends when a call was
   * cancelled or the loop guard stopped it; undefined when the run goes on.
   */
  private async runCalls(
    o: RunOptions,
    calls: readonly ToolCall[],
    offered: ReadonlyMap<string, AnyTool>,
    loadable: readonly LoadableUnit[],
    { failures, refusals }: Pick<RunState, 'failures' | 'refusals'>,
  ): Promise<RunOutcome | undefined> {
    for (let i = 0; i < calls.length; ) {
      if (o.signal.aborted) {
        this.cancelRemaining(o, calls.slice(i));
        return { reason: 'cancelled' };
      }
      // Consecutive read-only calls run together; anything else, and a lone read, runs on its own as before.
      const reads = this.readBatch(calls, i, offered);
      const results = reads.length > 1
        ? await this.executeReads(reads, o, offered, loadable)
        : [await this.executeCall(calls[i]!, o, offered, loadable)];
      // Results are committed in the order of the calls, and the checks below run as if the calls ran one by one:
      // a cancellation or the loop guard drops the results of the calls after it, as they would never have run.
      for (const [j, result] of results.entries()) {
        const index = i + j;
        const call = calls[index]!;
        o.session.messages.push(result);
        o.emit({ type: 'message_committed', message: { ...result } });
        if (result.status === 'cancelled') {
          this.cancelRemaining(o, calls.slice(index + 1));
          return { reason: 'cancelled' };
        }
        const signature = `${call.name}:${canonicalArguments(call.arguments)}`;
        if (result.status === 'error' || result.status === 'denied') {
          const count = (failures.get(signature) ?? 0) + 1;
          failures.set(signature, count);
          if (count >= LOOP_GUARD_LIMIT) {
            const message = `Stopped: the agent repeated the same failing action (${call.name}) ${count} times.`;
            o.emit({ type: 'notice', level: 'warning', message });
            this.cancelRemaining(o, calls.slice(index + 1));
            return { reason: 'error', error: { kind: 'loop_guard', message } };
          }
        } else {
          failures.delete(signature);
        }
        if (this.refused.has(result)) {
          const count = (refusals.get(call.name) ?? 0) + 1;
          refusals.set(call.name, count);
          if (count >= REFUSAL_GUARD_LIMIT) {
            const what = call.name === INVALID_CALL ? 'tool calls' : `calls to ${call.name}`;
            const message = `Stopped: ${count} ${what} in a row could not run (malformed, unknown or refused by the policy).`;
            o.emit({ type: 'notice', level: 'warning', message });
            this.cancelRemaining(o, calls.slice(index + 1));
            return { reason: 'error', error: { kind: 'loop_guard', message } };
          }
        } else {
          refusals.delete(call.name);
        }
      }
      i += results.length;
    }
    return undefined;
  }

  private buildRequest(
    o: RunOptions, state: RunState, toolMode: ResolvedToolMode, vision: boolean,
    targeted: TargetedContext,
    /** For a summary: only the messages before this id, fitted to its own budget. */
    summary?: { until: string; budgetTokens: number },
  ) {
    const key = capabilityKey(o.providerId, o.model.id);
    const learned = this.deps.capabilities.get(key);
    const reasoning = this.reasoningFor(key, o.model, state);
    const available = toolMode === 'none' ? [] : this.availableTools(o);
    const offer =
      o.settings.toolLoading === 'auto'
        ? offerTools(available, o.session.toolUnits ?? [], loadableUnits(available, (tool) => this.tokensOf(tool)))
        : { core: available, loaded: [], index: [] };
    const tools = [...offer.core, ...offer.loaded];
    // load_tools sits between the core and the loaded units: neither it nor anything before it changes as units load.
    const schemas = [
      ...this.deps.registry.schemas(offer.core),
      ...(offer.index.length ? [loadToolsSchema(offer.index)] : []),
      ...this.deps.registry.schemas(offer.loaded),
    ];
    const env = this.deps.workspace.environment();
    const systemPrompt = buildSystemPrompt({
      mode: o.mode,
      toolMode,
      tools: schemas,
      onDemandTools: offer.index.length > 0,
      os: env.os,
      shell: env.shell,
      folders: this.deps.workspace.roots().map((r) => r.name),
      date: new Date(this.now()).toISOString().slice(0, 10),
      trusted: this.deps.workspace.isTrusted(),
      userInstructions: o.userInstructions,
      projectInstructions: o.projectInstructions,
    });
    const { contextWindow, knownWindow, ...input } = this.inputBudget(o);
    const budgetTokens = summary?.budgetTokens ?? input.budgetTokens;
    const schemaTokens = toolMode === 'native' ? estimateTokens(JSON.stringify(schemas), this.charsPerToken) : 0;
    // Prompted tools are described inside the system prompt; the breakdown still counts them as tools.
    const promptedToolTokens =
      toolMode === 'prompted' && schemas.length
        ? estimateTokens(renderToolInstructions(schemas), this.charsPerToken)
        : 0;
    const messages = messagesForModel(o.session);
    const resume = o.resume;
    let anchor = resume ? messages.findIndex((m) => m.id === resume.afterMessageId) : -1;
    // The point the run resumed from is in the summary: its facts take the place of the request that opened the turn.
    if (resume && anchor < 0 && o.session.compaction && o.session.messages.some((m) => m.id === resume.afterMessageId)) anchor = 0;
    const original = anchor >= 0 ? messages.slice(0, anchor + 1).findLast((m) => m.role === 'user') : undefined;
    const continueId = resume && anchor >= 0 ? `${resume.afterMessageId}-resume` : undefined;
    const all: SessionMessage[] =
      resume && continueId
        ? [
            ...messages.slice(0, anchor + 1).filter((m, i) => i !== anchor || m !== original).map((m) => m === original
              ? { ...m, attachments: undefined, images: undefined } : m),
            {
              role: 'user', id: continueId, content: resume.facts, createdAt: 0,
              attachments: original?.attachments, images: original?.images,
            },
            ...messages.slice(anchor + 1),
          ]
        : messages;
    const end = summary ? all.findIndex((m) => m.id === summary.until) : all.length;
    const ctx = buildContext({
      systemPrompt,
      messages: all.slice(0, Math.max(0, end)),
      toolMode,
      budgetTokens,
      toolSchemaTokens: schemaTokens,
      maxToolResultChars: this.toolSettings(o).maxToolResultChars,
      summary: o.session.compaction?.summary,
      images: o.images,
      vision,
      targeted: targeted.message && continueId ? { ...targeted.message, messageId: continueId } : targeted.message,
      messageExcerpts: targeted.messageExcerpts,
      excerpts: targeted.excerpts,
      reasoningOf: reasoning?.preserve ? { providerId: o.providerId, modelId: o.model.id } : undefined,
      secrets: o.secrets,
      charsPerToken: this.charsPerToken,
      contextWindow: knownWindow,
    });
    return {
      offered: new Map(tools.map((tool) => [tool.name, tool])),
      loadable: offer.index,
      request: {
        model: o.model.id,
        messages: ctx.messages,
        tools: toolMode === 'native' && schemas.length ? schemas : undefined,
        temperature: o.model.temperature,
        maxTokens: o.model.maxOutputTokens,
        ...(learned?.tokenCounts !== false && !state.withheld.has('tokenCounts') ? { tokenCounts: true } : {}),
        ...(reasoning ? { reasoning } : {}),
        sessionId: chatIdentifier(o.session),
      },
      droppedTurns: ctx.droppedTurns,
      elidedResults: ctx.elidedResults,
      rawTokens: ctx.rawTokens,
      estimatedTokens: ctx.estimatedTokens,
      breakdown: {
        system: Math.max(0, ctx.breakdown.system - promptedToolTokens),
        tools: ctx.breakdown.tools + promptedToolTokens,
        messages: ctx.breakdown.messages,
      },
      budgetTokens,
      contextWindow,
      sources: ctx.sources,
    };
  }

  /**
   * The conversation as it was sent, up to a message, for a summary that continues it. Undefined when that message is
   * not there, or when something would have to be left out: then it is no longer what the server has in its cache.
   */
  private summaryRequest(
    o: RunOptions, state: RunState, toolMode: ResolvedToolMode, vision: boolean,
    targeted: TargetedContext, until: string, { budgetTokens }: { budgetTokens: number },
  ): ChatRequest | undefined {
    const built = this.buildRequest(o, state, toolMode, vision, targeted, { until, budgetTokens });
    return built.request.messages.length > 1 && !built.droppedTurns && built.rawTokens <= built.budgetTokens ? built.request : undefined;
  }

  /** Tools the model may use in this chat and mode, whether or not their unit is loaded. */
  private availableTools(o: RunOptions): AnyTool[] {
    return this.deps.registry.list(o.mode, {
      ...(o.policy?.() ?? o.settings.policy),
      excludedToolGroups: o.session.excludedToolGroups,
      workspaceTrusted: this.deps.workspace.isTrusted(),
    }).filter((tool) => !tool.minContextWindow || (this.inputBudget(o).knownWindow ?? 0) >= tool.minContextWindow);
  }

  private tokensOf(tool: AnyTool): number {
    return estimateTokens(JSON.stringify(this.deps.registry.schema(tool)));
  }

  /**
   * Tool settings for this model. The result limit is the user's, lowered so that one result cannot take more than a
   * share of the input budget (15%, more for large windows: see `resultBudgetShare`); tools then page at that size.
   */
  private toolSettings(o: Pick<RunOptions, 'model' | 'settings'>): ToolSettings {
    const { budgetTokens, knownWindow } = this.inputBudget(o);
    const cap = Math.floor(budgetTokens * resultBudgetShare(knownWindow) * this.charsPerToken);
    const maxToolResultChars = Math.min(o.settings.tools.maxToolResultChars, Math.max(MIN_RESULT_CHARS, cap));
    return { ...o.settings.tools, maxToolResultChars, searchContextLines: defaultSearchContextLines(knownWindow) };
  }

  /**
   * The model's context window, the part of it left for the request once the reply is reserved, and the window to
   * scale limits by (undefined when it is only the fallback for a model Sovran knows nothing about).
   */
  private inputBudget(o: Pick<RunOptions, 'model' | 'settings'>) {
    const limits = effectiveLimits(o.model, o.model.serverLimits, defaultsOf(o.settings));
    const { contextWindow, reserveTokens } = limits;
    return {
      contextWindow,
      budgetTokens: Math.max(1024, contextWindow - reserveTokens),
      knownWindow: knownContextWindow(limits),
    };
  }

  /**
   * With on-demand loading, the units a run starts with: those the chat has used, whatever fits the budget for this
   * model, and what the user's message asks for. Within a chat units only accumulate, so the prompt prefix stays
   * stable. They are chosen afresh only when the server's prompt cache is gone anyway: for another model, or after a
   * compaction. Units the visible conversation used or loaded stay; the others go.
   */
  private prepareToolUnits(o: RunOptions) {
    if (o.settings.toolLoading !== 'auto') return;
    const toolMode = resolveToolMode(o.model.toolMode, this.deps.capabilities.get(capabilityKey(o.providerId, o.model.id)));
    if (toolMode === 'none') return;
    const basis = `${o.providerId}/${o.model.id}#${o.session.compaction?.firstKeptId ?? ''}`;
    const previous = o.session.toolUnits;
    // Units the chat already had are not reported again when they are chosen afresh.
    const known = new Set(previous ?? []);
    if (previous === undefined || o.session.toolUnitsBasis !== basis) {
      o.session.toolUnits = [];
      o.session.toolUnitsBasis = basis;
      this.loadUnits(o, this.unitsInHistory(o), 'history', undefined, known);
    }
    const available = this.availableTools(o);
    const coreTokens = available
      .filter((tool) => unitOf(tool) === CORE_UNIT)
      .reduce((sum, tool) => sum + this.tokensOf(tool), 0);
    const units = loadableUnits(available, (tool) => this.tokensOf(tool));
    this.loadUnits(o, unitsWithinBudget(coreTokens, units, this.inputBudget(o).budgetTokens), 'budget', undefined, known);
    const latest = o.session.messages.findLast((m) => m.role === 'user');
    if (latest?.role === 'user') {
      const routed = routeToolUnits(
        latest.content,
        units.map((unit) => unit.id),
        o.routing,
      );
      const why = new Map(routed.map((r) => [r.unit, r.reason]));
      this.loadUnits(o, routed.map((r) => r.unit), 'router', why, known);
    }
    const dropped = (previous ?? []).filter((unit) => !o.session.toolUnits?.includes(unit));
    if (dropped.length) o.emit({ type: 'tools_unloaded', units: dropped });
  }

  /** Units of the tools the visible conversation called or loaded, in order of first appearance. */
  private unitsInHistory(o: RunOptions): string[] {
    const used: string[] = [];
    const use = (unit: string | undefined) => {
      if (unit && unit !== CORE_UNIT && !used.includes(unit)) used.push(unit);
    };
    for (const message of messagesForModel(o.session)) {
      if (message.role === 'tool') for (const unit of message.loaded ?? []) use(unit);
      if (message.role !== 'assistant') continue;
      for (const c of message.toolCalls ?? []) {
        const tool = this.deps.registry.get(c.name);
        use(tool && unitOf(tool));
      }
    }
    return used;
  }

  /**
   * Adds units to the chat. Their tools are offered from the next model request. Units in `known` were loaded before
   * and are not reported as news.
   */
  private loadUnits(
    o: RunOptions,
    units: readonly string[],
    reason: ToolLoadReason,
    why?: ReadonlyMap<string, string>,
    known?: ReadonlySet<string>,
  ): string[] {
    const added = addUnits((o.session.toolUnits ??= []), units);
    const news = known ? added.filter((unit) => !known.has(unit)) : added;
    if (!news.length) return added;
    const detail = why && news.map((unit) => `${unit}: ${why.get(unit) ?? 'needed by another unit'}`);
    o.emit({ type: 'tools_loaded', units: news, reason, ...(detail ? { detail } : {}) });
    return added;
  }

  /**
   * Summarizes everything before the last `keepTurns` user turns into `session.compaction`.
   * The transcript keeps every message for the user; only what the model receives changes.
   * Returns false when there is nothing to compact or summarization failed (the caller then falls back to dropping turns).
   */
  async compact(o: CompactOptions, keepTurns = 2): Promise<boolean> {
    const plan = this.compactionPlan(o, keepTurns);
    return !!plan && this.compactAt(o, plan, capabilityKey(this.deps.provider.id, o.model.id));
  }

  /** Whether `compact` has something to summarize. */
  canCompact(o: Pick<CompactOptions, 'session' | 'model' | 'settings'>, keepTurns = 2): boolean {
    return !!this.compactionPlan(o, keepTurns);
  }

  /**
   * What to summarize: everything before the last `keepTurns` user turns or, for a large window, without `keepTurns` or
   * when there are not enough turns, everything but the newest quarter of the budget.
   */
  private compactionPlan(o: Pick<CompactOptions, 'session' | 'model' | 'settings'>, keepTurns?: number) {
    const visible = messagesForModel(o.session);
    const byTurns = keepTurns === undefined ? null : planCompaction(visible, keepTurns);
    const { budgetTokens, knownWindow } = this.inputBudget(o);
    if (byTurns || !summarizesEarly(knownWindow)) return byTurns;
    return planRecentCompaction(visible, {
      keepChars: budgetTokens * COMPACT_KEEP_SHARE * this.charsPerToken,
      minChars: budgetTokens * COMPACT_MIN_SHARE * this.charsPerToken,
      maxResultChars: this.toolSettings(o).maxToolResultChars,
      withReasoning: o.model.reasoning?.preserve,
    });
  }

  /**
   * The summary asked for as the next message of the chat: the model reads all it replaces and the server reuses its
   * cache. The second time it is shorter and with the least reasoning. Undefined when the chat cannot be continued or
   * no usable summary came back: the caller then summarizes a transcript.
   */
  private async summaryInChat(o: CompactOptions, key: string, until: string, words: number): Promise<string | undefined> {
    const chat = chatRequests.get(o.session);
    if (chat?.model !== key) return undefined;
    const { contextWindow } = this.inputBudget(o);
    // Never more than the user or the server allows for a reply, when that is known to be less.
    const maxTokens = Math.min(CHAT_SUMMARY_TOKENS, Math.max(8000, o.model.maxOutputTokens ?? Infinity), o.model.serverLimits?.maxOutputTokens ?? Infinity);
    for (const least of [false, true]) {
      const request = await chat.build(until, { budgetTokens: contextWindow - maxTokens - 1000 });
      if (!request || o.signal.aborted) return undefined;
      appendUserText(request.messages, chatSummaryPrompt(least ? words / 2 : words));
      if (least && request.reasoning) {
        request.reasoning = { ...leastReasoning(request.reasoning.control), preserve: request.reasoning.preserve };
      }
      try {
        const text = await this.retrying(o, () =>
          summarizeInChat(this.deps.provider, { ...request, maxTokens }, o.signal, this.deps.capabilities.get(key)?.marksEnd),
        );
        if (text) return text;
      } catch (e) {
        if (o.signal.aborted || !(e instanceof ProviderError) || !REQUEST_ERRORS.has(e.kind)) throw e;
        this.deps.logger.info(`Summary in the chat refused (${e.kind}): using a transcript.`);
        return undefined;
      }
    }
    return undefined;
  }

  private async compactAt(o: CompactOptions, plan: { firstKeptIndex: number }, key: string): Promise<boolean> {
    const visible = messagesForModel(o.session);
    const firstKept = visible[plan.firstKeptIndex];
    if (!firstKept) return false;
    o.emit({ type: 'compaction_started' });
    const limits = effectiveLimits(o.model, o.model.serverLimits, defaultsOf(o.settings));
    const summary = summaryLimits(knownContextWindow(limits));
    // The transcript leaves room for the summary and the prompt around it (1 500 tokens for the default summary).
    const room = Math.max(2048, limits.contextWindow - summary.maxTokens - 300);
    const maxChars = summary.strict
      ? Math.min(COMPACT_TRANSCRIPT_CHARS, Math.floor(room * this.charsPerToken * 0.85))
      : Math.floor(room * 3.5 * 0.85);
    const previous = o.session.compaction;
    // The request that opens the visible messages may be there only for the ones after it (see messagesForModel), and
    // then the previous summary has counted it.
    const recounted = previous && visible[0]?.id !== previous.firstKeptId ? 1 : 0;
    try {
      const inChat = summary.strict && (await this.summaryInChat(o, key, firstKept.id, summary.words));
      if (o.signal.aborted) return false;
      const transcript = inChat ? '' : renderForSummary(visible.slice(0, plan.firstKeptIndex), withoutTaskList(previous?.summary), maxChars, summary.strict);
      // A large window's summary needs its tokens for the text: the model reasons as little as its control allows.
      const reasoning = summary.strict && this.reasoningFor(key, o.model);
      const extra = {
        sessionId: chatIdentifier(o.session),
        marksEnd: this.deps.capabilities.get(key)?.marksEnd,
        ...(reasoning ? { reasoning: leastReasoning(reasoning.control) } : {}),
      };
      const text = inChat || await this.retrying(o, () =>
        summarize(this.deps.provider, o.model, transcript, o.signal, summary, extra),
      );
      const compaction = {
        summary: withTaskList(redact(text, o.secrets ?? []), o.session.tasks),
        firstKeptId: firstKept.id,
        summarizedCount: (previous?.summarizedCount ?? 0) + plan.firstKeptIndex - recounted,
        createdAt: this.now(),
      };
      setCompaction(o.session, compaction);
      o.emit({ type: 'compacted', compaction: { ...compaction } });
      return true;
    } catch (e) {
      if (o.signal.aborted) return false;
      const message = e instanceof Error ? redact(e.message, o.secrets ?? []) : String(e);
      this.deps.logger.warn(`Compaction failed: ${message}`);
      o.emit({
        type: 'notice',
        level: 'warning',
        message: `Could not summarize earlier messages (${message}). ${summary.strict ? 'The oldest tool output is left out instead when the window is full.' : 'Older messages will be dropped instead.'}`,
      });
      return false;
    }
  }

  /** Asks again when the server is busy or the connection drops. Only for requests whose reply the user does not see. */
  private async retrying<T>(o: CompactOptions, request: () => Promise<T>): Promise<T> {
    for (let retries = 0; ; retries++) {
      try {
        return await request();
      } catch (e) {
        const waitMs = e instanceof ProviderError && !o.signal.aborted ? retryDelay(e, retries) : undefined;
        if (waitMs === undefined) throw e;
        o.emit({
          type: 'notice',
          level: 'info',
          message: retryNotice(e as ProviderError, o.model.name ?? o.model.id, waitMs, retries),
        });
        await (this.deps.sleep ?? sleep)(waitMs, o.signal);
        if (o.signal.aborted) throw e;
      }
    }
  }

  private async streamTurn(
    assistant: AssistantMessage,
    request: ReturnType<AgentRunner['buildRequest']>['request'],
    toolMode: ResolvedToolMode,
    o: RunOptions,
  ): Promise<TurnResult> {
    const parser = new TaggedStreamParser({ think: 'stream', tool_call: 'block' });
    const partials = new Map<number, { id?: string; name?: string; args: string }>();
    const blocks: string[] = [];
    let text = '';
    let reasoning = '';
    let finishReason: string | null = null;
    let ended = false;
    let usage: Extract<ProviderEvent, { type: 'usage' }> | undefined;

    const onSegments = (segments: { kind: string; text: string }[]) => {
      for (const s of segments) {
        if (s.kind === 'text') {
          text += s.text;
          assistant.content = text;
          o.emit({ type: 'text_delta', messageId: assistant.id, text: s.text });
        } else if (s.kind === 'think') {
          reasoning += s.text;
          assistant.reasoning = reasoning;
          o.emit({ type: 'reasoning_delta', messageId: assistant.id, text: s.text });
        } else if (s.kind === 'tool_call') {
          blocks.push(s.text);
        }
      }
    };

    for await (const ev of this.deps.provider.streamChat(request, o.signal)) {
      switch (ev.type) {
        case 'text':
          onSegments(parser.push(ev.text));
          break;
        case 'reasoning':
          reasoning += ev.text;
          assistant.reasoning = reasoning;
          o.emit({ type: 'reasoning_delta', messageId: assistant.id, text: ev.text });
          break;
        case 'tool_call_delta': {
          let p = partials.get(ev.index);
          if (!p) {
            p = { args: '' };
            partials.set(ev.index, p);
          }
          if (ev.id && !p.id) p.id = ev.id;
          if (ev.name && !p.name) {
            p.name = ev.name;
            o.emit({ type: 'tool_call_streaming', messageId: assistant.id, name: ev.name });
          }
          if (ev.argumentsDelta) p.args += ev.argumentsDelta;
          break;
        }
        case 'usage':
          // Some servers report running totals with every chunk: the last report counts.
          usage = { ...usage, ...ev };
          break;
        case 'finish':
          ended = true;
          finishReason = ev.reason ?? finishReason;
          break;
        default:
          break;
      }
    }
    onSegments(parser.flush());
    if (usage) o.emit(usage);
    const promptTokens = usage?.promptTokens;
    // A server that marks the end of its replies did not finish one without the mark. Others never do: they are trusted.
    const key = capabilityKey(o.providerId, o.model.id);
    const learned = this.deps.capabilities.get(key);
    if (ended && !learned?.marksEnd) this.deps.capabilities.set(key, { ...learned, marksEnd: true, updatedAt: this.now() });
    if (!ended && learned?.marksEnd && !o.signal.aborted) throw unfinishedReply();
    const cut = finishReason === 'length';

    const calls: ToolCall[] = [];
    if (partials.size > 0) {
      for (const [, p] of [...partials.entries()].sort(([a], [b]) => a - b)) {
        if (!p.name) continue;
        calls.push({ id: p.id ?? `call_${this.newId()}`, name: p.name, arguments: p.args || '{}' });
      }
    } else if (toolMode !== 'none') {
      // Prompted mode, or a native-mode model that emitted Hermes-style <tool_call> text.
      for (const block of blocks) {
        const parsed = parseToolCallBlock(block);
        calls.push(
          parsed.ok
            ? { id: `call_${this.newId()}`, name: parsed.name, arguments: parsed.argumentsJson }
            : {
                id: `call_${this.newId()}`,
                name: INVALID_CALL,
                arguments: JSON.stringify({ error: parsed.error }),
              },
        );
      }
    }
    // Only the last call can have been cut, and then its arguments are not complete JSON.
    const last = calls.at(-1);
    if (cut && last && (last.name === INVALID_CALL || !parseJsonLenient(last.arguments).ok)) this.cutCalls.add(last);
    return { text: text.trim(), reasoning: reasoning.trim(), calls, cut, ...(promptTokens ? { promptTokens } : {}) };
  }

  /**
   * The read-only calls starting at `start`, up to the first call that is not one: tools offered in this request with
   * `risk: 'read'`, never MCP tools or `load_tools`. Whether each may run without asking is decided when it runs.
   */
  private readBatch(calls: readonly ToolCall[], start: number, offered: ReadonlyMap<string, AnyTool>): ToolCall[] {
    const batch: ToolCall[] = [];
    for (const call of calls.slice(start)) {
      const tool = call.name === LOAD_TOOLS ? undefined : this.deps.registry.get(call.name);
      if (!tool || tool.risk !== 'read' || tool.mcpPolicy || call.name === ASK_USER || offered.get(call.name) !== tool) break;
      batch.push(call);
    }
    return batch;
  }

  /**
   * Runs read-only calls in parallel (at most MAX_PARALLEL_READS at a time), with the run's signal. A call that needs
   * approval (a protected path, a Web URL) does not ask from here: it runs afterwards, on its own and in order, as if
   * the calls ran one by one. Returns the results in the order of the calls.
   */
  /** Files read or edited so far in one request. */
  private readonly recentFiles = new WeakMap<RunOptions, Map<string, readonly string[]>>();

  /** Questions asked so far in one request. */
  private readonly questions = new WeakMap<RunOptions, number>();

  private recentFilesOf(o: RunOptions): Map<string, readonly string[]> {
    let files = this.recentFiles.get(o);
    if (!files) this.recentFiles.set(o, (files = new Map()));
    return files;
  }

  private async executeReads(
    calls: readonly ToolCall[],
    o: RunOptions,
    offered: ReadonlyMap<string, AnyTool>,
    loadable: readonly LoadableUnit[],
  ): Promise<ToolMessage[]> {
    const settled = await settleLimited(calls, MAX_PARALLEL_READS, (call) =>
      this.executeCall(call, o, offered, loadable, true),
    );
    // A call that throws ends the run, as it does when calls run one by one; the others have settled by now.
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed) throw failed.reason;
    const results: ToolMessage[] = [];
    for (const [i, s] of settled.entries()) {
      const done = (s as PromiseFulfilledResult<ToolMessage | undefined>).value;
      results.push(done ?? (await this.executeCall(calls[i]!, o, offered, loadable)));
    }
    return results;
  }

  private executeCall(
    call: ToolCall,
    o: RunOptions,
    offered: ReadonlyMap<string, AnyTool>,
    loadable?: readonly LoadableUnit[],
  ): Promise<ToolMessage>;
  /** With `deferApproval`, a call that would ask returns undefined before asking or emitting anything. */
  private executeCall(
    call: ToolCall,
    o: RunOptions,
    offered: ReadonlyMap<string, AnyTool>,
    loadable: readonly LoadableUnit[],
    deferApproval: true,
  ): Promise<ToolMessage | undefined>;
  private async executeCall(
    call: ToolCall,
    o: RunOptions,
    offered: ReadonlyMap<string, AnyTool>,
    loadable: readonly LoadableUnit[] = [],
    deferApproval = false,
  ): Promise<ToolMessage | undefined> {
    const started = this.now();
    const result = (status: ToolStatus, content: string, extra: Partial<ToolMessage> = {}): ToolMessage => ({
      role: 'tool',
      id: this.newId(),
      toolCallId: call.id,
      toolName: call.name,
      // Only the secrets Sovran holds are masked: the model must read files and output exactly as they are.
      content: truncateMiddle(
        redactKnown(content, o.secrets ?? []),
        this.toolSettings(o).maxToolResultChars,
      ),
      status,
      durationMs: this.now() - started,
      createdAt: this.now(),
      ...extra,
    });
    const refuse: ToolResultFactory = (status, content, extra) => {
      const message = result(status, content, extra);
      this.refused.add(message);
      return message;
    };

    if (this.cutCalls.has(call)) {
      return refuse(
        'error',
        `Your reply reached the output limit in the middle of this call, so it did not run. The same call would be cut again: make it smaller. For a long file, create it with the first part, then add the rest with one edit per reply.`,
      );
    }
    if (call.name === INVALID_CALL) {
      const parsed = parseJsonLenient(call.arguments);
      const msg = parsed.ok ? String((parsed.value as { error?: unknown }).error) : 'Invalid tool call.';
      return refuse('error', msg);
    }
    // Offered only while something is deferred; otherwise the name is unknown like any other.
    if (call.name === LOAD_TOOLS && loadable.length) return this.loadTools(call, o, loadable, result, refuse);
    const tool = this.deps.registry.get(call.name);
    if (!tool) {
      const names = [...offered.keys(), ...(loadable.length ? [LOAD_TOOLS] : [])].join(', ');
      const more = loadable.length
        ? ` More tools load with ${LOAD_TOOLS}: ${loadable.map((unit) => unit.id).join(', ')}.`
        : '';
      return refuse('error', `Unknown tool "${call.name}". Available tools: ${names}.${more}`);
    }
    if (o.mode === 'plan' && tool.risk !== 'read') {
      return refuse(
        'denied',
        `${tool.name} is not available in Plan mode (read-only). Describe the change in your plan instead.`,
      );
    }

    // A tool that was available but not loaded: load its unit for the next request instead of running it here, since
    // the model did not see its definition. Unavailable tools are never in `loadable` and fall through to the denial.
    const unit = offered.has(call.name) ? undefined : loadable.find((u) => u.tools.includes(tool));
    if (unit) {
      const units = withImplied([unit.id]).filter((id) => loadable.some((u) => u.id === id));
      this.loadUnits(o, units, 'call');
      return result(
        'success',
        `${call.name} was not loaded yet, so it did not run. Sovran loaded ${units.join(', ')}: call ${call.name} again with the same arguments.`,
        { loaded: units, summary: units.join(', ') },
      );
    }

    if (offered.get(call.name) !== tool) {
      return refuse(
        'denied',
        `${call.name} was not offered in this model request, or its definition changed. Request the current tools before retrying.`,
      );
    }
    const unavailable = () =>
      this.deps.registry.unavailable(tool, o.mode, {
        ...(o.policy?.() ?? o.settings.policy),
        excludedToolGroups: o.session.excludedToolGroups,
        workspaceTrusted: this.deps.workspace.isTrusted(),
      });
    const unavailableReason = unavailable();
    if (unavailableReason) return refuse('denied', unavailableReason);
    if (o.signal.aborted) return result('cancelled', 'Cancelled by the user.');

    const parsedJson = parseJsonLenient(call.arguments);
    if (!parsedJson.ok)
      return refuse('error', `Arguments for ${tool.name} are not valid JSON: ${parsedJson.error}`);
    const parsed = tool.schema.safeParse(parsedJson.value);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      return refuse('error', `Invalid arguments for ${tool.name}: ${issues}`);
    }
    const args = parsed.data;
    const label = safeLabel(() => tool.label(args), call.name);

    const ctx: ToolContext = {
      workspace: this.deps.workspace,
      process: this.deps.process,
      signal: o.signal,
      settings: { ...this.toolSettings(o), protectedPaths: (o.policy?.() ?? o.settings.policy).protectedPaths },
      onOutput: (chunk) => o.emit({ type: 'tool_output', callId: call.id, chunk }),
      recentFiles: this.recentFilesOf(o),
      mayRead: (paths) =>
        decide({
          toolName: 'read_file',
          risk: 'read',
          mode: o.mode,
          workspaceTrusted: this.deps.workspace.isTrusted(),
          paths,
          settings: o.policy?.() ?? o.settings.policy,
          grants: o.grants,
        }).action === 'allow',
      ...(this.deps.documents ? { documents: this.deps.documents } : {}),
      ...(this.deps.web ? { web: this.deps.web } : {}),
      setTasks: (tasks) => {
        o.session.tasks = tasks.map((t) => ({ ...t, text: redactKnown(t.text, o.secrets ?? []) }));
        o.emit({ type: 'tasks' });
      },
      ask: async (question) => {
        const asked = this.questions.get(o) ?? 0;
        if (asked >= MAX_QUESTIONS) return 'limit';
        this.questions.set(o, asked + 1);
        o.emit({ type: 'tool_phase', callId: call.id, toolName: tool.name, label, phase: 'awaiting_approval' });
        const response = await this.deps.approvals.request(
          { id: this.newId(), callId: call.id, toolName: tool.name, title: question.question, detail: { kind: 'question', ...question } },
          o.signal,
        );
        return response.approved && response.answer?.trim() ? response.answer.trim() : undefined;
      },
    };

    let prepared;
    try {
      prepared = tool.prepare ? await tool.prepare(args, ctx) : { paths: [] };
    } catch (e) {
      // Preparing checks the call against the workspace (an edit whose search text is not in the file, a bad cwd).
      return refuse('error', describeToolFailure(e), { summary: label });
    }

    if (o.signal.aborted) return result('cancelled', 'Cancelled by the user.', { summary: label });
    const preparedUnavailable = unavailable();
    if (preparedUnavailable) return refuse('denied', preparedUnavailable, { summary: label });

    const checkedWith = ctx.settings.protectedPaths;
    const evaluate = (policy = o.policy?.() ?? o.settings.policy) => {
      const mcp = tool.mcpPolicy?.() ?? prepared.mcp;
      const commandRisks =
        !mcp && prepared.command
          ? commandPathRisks(prepared.command, {
              protectedPaths: policy.protectedPaths,
              roots: this.deps.workspace.roots().map((r) => r.path),
            })
          : [];
      const decision = decide({
        toolName: tool.name,
        risk: tool.risk,
        mode: o.mode,
        workspaceTrusted: this.deps.workspace.isTrusted(),
        paths: prepared.paths,
        command: prepared.command,
        // They were read with the protected paths of that moment.
        commandParts: samePaths(policy.protectedPaths, checkedWith) ? prepared.commandParts : undefined,
        risks: [...(prepared.risks ?? []), ...commandRisks],
        mcp,
        network: prepared.network,
        settings: policy,
        grants: o.grants,
      });
      if (o.resume && (tool.risk !== 'read' || mcp) && decision.action === 'allow') {
        return { action: 'ask' as const, reason: 'Review actions with side effects while resuming this task.' };
      }
      return decision;
    };
    const decision = evaluate();
    if (decision.action === 'deny') return refuse('denied', decision.reason, { summary: label });
    // Changes made without a human decision are labelled, so the transcript shows what ran unattended.
    let approvedReason: string | undefined;

    if (decision.action === 'ask') {
      if (deferApproval) return undefined;
      o.emit({ type: 'tool_phase', callId: call.id, toolName: tool.name, label, phase: 'awaiting_approval' });
      const detail = (prepared.approval?.kind === 'command' ? withAskingPart(prepared.approval, prepared, o.policy?.() ?? o.settings.policy) : prepared.approval) ?? {
        kind: 'read' as const,
        path: prepared.paths[0] ?? label,
        reason: decision.reason,
      };
      let response;
      try {
        response = await this.deps.approvals.request(
          {
            id: this.newId(),
            callId: call.id,
            toolName: tool.name,
            title: label,
            detail,
            reason: decision.reason,
          },
          o.signal,
        );
      } catch {
        return result('cancelled', 'The run was cancelled while waiting for approval.', { summary: label });
      }
      if (o.signal.aborted)
        return result('cancelled', 'The run was cancelled while waiting for approval.', { summary: label });
      if (!response.approved) {
        const feedback = response.feedback?.trim() ? ` User feedback: ${response.feedback.trim()}` : '';
        return result('denied', `The user rejected this action.${feedback}`, { summary: label });
      }
      approvedReason = decision.reason;
      if (response.grant === 'session-edits') o.grants.edits = true;
    }

    const observed = o.observeAction && (tool.risk !== 'read' || prepared.mcp)
      ? {
          id: this.newId(),
          tool: tool.name,
          kind: prepared.mcp ? 'mcp' : prepared.command ? 'terminal' : tool.group === 'git' ? 'git' : tool.risk === 'write' ? 'edit' : 'external',
          label: redact(label, o.secrets),
          paths: prepared.paths.map((p) => redact(p, o.secrets)),
          status: 'running',
          ...(prepared.approval?.kind === 'command' ? {
            command: redact(prepared.approval.command, o.secrets),
            cwd: redact(prepared.approval.cwd, o.secrets),
          } : {}),
        } satisfies TaskAction
      : undefined;
    const finish = async (message: ToolMessage): Promise<ToolMessage> => {
      if (observed) {
        await o.observeAction?.(finishTaskAction(observed, message.status, message.content, message.display, o.secrets ?? []));
      }
      return message;
    };
    if (observed) {
      try {
        await o.observeAction?.(observed);
      } catch {
        return result('error', 'The action could not be recorded before dispatch. It was not run.');
      }
    }
    o.emit({ type: 'tool_phase', callId: call.id, toolName: tool.name, label, phase: 'running' });
    // No await between this final check and dispatch. UI event listeners may also change policy or cancel.
    if (o.signal.aborted) return finish(result('cancelled', 'Cancelled before dispatch.', { summary: label }));
    const finalUnavailable = unavailable();
    if (finalUnavailable) return finish(result('denied', finalUnavailable, { summary: label }));
    const finalDecision = evaluate();
    if (finalDecision.action === 'deny') return finish(result('denied', finalDecision.reason, { summary: label }));
    if (finalDecision.action === 'ask' && approvedReason !== finalDecision.reason) {
      return finish(result(
        'denied',
        'Permissions changed before execution. Request this action again for approval.',
        { summary: label },
      ));
    }
    ctx.settings = { ...ctx.settings, protectedPaths: (o.policy?.() ?? o.settings.policy).protectedPaths };
    const audit =
      !approvedReason && finalDecision.action === 'allow' && tool.risk !== 'read'
        ? { autoApproved: finalDecision.reason }
        : {};
    ctx.revalidate = () => {
      if (o.signal.aborted) throw new ToolError('Cancelled by the user.');
      const unavailableReason = unavailable();
      if (unavailableReason) throw new ToolError(unavailableReason);
      const policy = o.policy?.() ?? o.settings.policy;
      const current = evaluate(policy);
      if (current.action === 'deny') throw new ToolError(current.reason);
      if (current.action === 'ask' && current.reason !== approvedReason) {
        throw new ToolError('Permissions changed before execution. Request this action again for approval.');
      }
      ctx.settings.protectedPaths = policy.protectedPaths;
    };
    try {
      const r = await tool.execute(args, ctx, prepared);
      if (o.signal.aborted && tool.risk !== 'write') {
        return finish(result('cancelled', r.content || 'Cancelled.', {
          summary: r.summary ?? label,
          display: r.display,
          ...audit,
        }));
      }
      return finish(result(r.isError ? 'error' : 'success', r.content, {
        summary: r.summary ?? label,
        display: r.display,
        ...(r.contextSources && r.content.length <= this.toolSettings(o).maxToolResultChars
          ? { contextSources: r.contextSources } : {}),
        ...audit,
      }));
    } catch (e) {
      if (o.signal.aborted) return finish(result('cancelled', 'Cancelled by the user.', { summary: label }));
      this.deps.logger.warn(`Tool ${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      return finish(result('error', describeToolFailure(e), { summary: label }));
    }
  }

  /** `load_tools`: adds units to the chat and runs nothing else, so it needs no approval in any mode. */
  private loadTools(
    call: ToolCall,
    o: RunOptions,
    loadable: readonly LoadableUnit[],
    result: ToolResultFactory,
    refuse: ToolResultFactory,
  ): ToolMessage {
    const parsed = parseJsonLenient(call.arguments);
    if (!parsed.ok) return refuse('error', `Arguments for ${LOAD_TOOLS} are not valid JSON: ${parsed.error}`);
    const request = resolveLoadRequest(parsed.value, loadable);
    if (!request.ok) return refuse('error', request.error);
    const added = this.loadUnits(o, request.units, 'model');
    const names = loadable
      .filter((unit) => request.units.includes(unit.id))
      .flatMap((unit) => unit.tools.map((tool) => tool.name));
    const units = request.units.join(', ');
    return result(
      'success',
      added.length
        ? `Loaded ${units}: ${names.join(', ')}. Use them from your next step.`
        : `Already loaded: ${units} (${names.join(', ')}).`,
      { loaded: request.units, summary: units },
    );
  }

  private removeMessage(o: RunOptions, id: string) {
    const idx = o.session.messages.findIndex((m) => m.id === id);
    if (idx !== -1) o.session.messages.splice(idx, 1);
    o.emit({ type: 'message_removed', messageId: id });
  }

  /** Keeps a partially streamed message if it has content; otherwise removes it. */
  private commitOrDrop(o: RunOptions, assistant: AssistantMessage) {
    assistant.streaming = undefined;
    if (assistant.content.trim() || assistant.reasoning?.trim() || assistant.toolCalls?.length) {
      o.emit({ type: 'message_committed', message: { ...assistant } });
    } else {
      this.removeMessage(o, assistant.id);
    }
  }

  /** Keeps a reply that is not complete; the model reads why after it (see INCOMPLETE_NOTES). */
  private commitIncomplete(o: RunOptions, assistant: AssistantMessage, why: IncompleteReply) {
    assistant.streaming = undefined;
    assistant.incomplete = why;
    o.emit({ type: 'message_committed', message: { ...assistant } });
  }

  private cancelRemaining(o: RunOptions, calls: readonly ToolCall[]) {
    for (const call of calls) {
      if (o.session.messages.some((m) => m.role === 'tool' && m.toolCallId === call.id)) continue;
      const msg: ToolMessage = {
        role: 'tool',
        id: this.newId(),
        toolCallId: call.id,
        toolName: call.name,
        content: 'Not executed: the run was cancelled.',
        status: 'cancelled',
        createdAt: this.now(),
      };
      o.session.messages.push(msg);
      o.emit({ type: 'message_committed', message: { ...msg } });
    }
  }
}

/** Stable form of tool arguments, so whitespace or key order cannot slip a repeated failure past the loop guard. */
export function canonicalArguments(raw: string): string {
  const parsed = parseJsonLenient(raw);
  if (!parsed.ok) return raw.trim();
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, sort(x)]),
          )
        : v;
  return JSON.stringify(sort(parsed.value));
}

const samePaths = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((p, i) => p === b[i]);

/** Names the only part of a longer command that asks, so that the user can allow just that. */
function withAskingPart(
  detail: Extract<ApprovalDetail, { kind: 'command' }>,
  prepared: PreparedAction,
  policy: PolicySettings,
): ApprovalDetail {
  const parts = prepared.commandParts;
  if (!policy.allowReadOnlyCommands || !parts || parts.length < 2 || prepared.risks?.length) return detail;
  if (commandGuardrails(detail.command, policy.alwaysAskCommands).length) return detail;
  const asking = askingParts(parts, policy.allowedCommands);
  const texts = new Set(asking.map((p) => p.text));
  return texts.size === 1 && asking.every((p) => p.allowable) ? { ...detail, asksFor: asking[0]!.text } : detail;
}

function describeToolFailure(e: unknown): string {
  if (e instanceof ToolError || e instanceof PathError) return e.message;
  return `The tool failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`;
}

function safeLabel(fn: () => string, fallback: string): string {
  try {
    return fn() || fallback;
  } catch {
    return fallback;
  }
}
