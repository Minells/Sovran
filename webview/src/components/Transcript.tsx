import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { ApprovalView, AssistantMessageView, RunViewT, ToolCallView, ToolMessageView } from './types';
import type { CompactionView, McpServerView, SessionMessage } from '../../../src/shared/protocol';
import { renderMarkdown } from '../lib/markdown';
import { documentInfo, elapsed, fmtTokens, imageDescription, isMcpTool, mcpToolLabel, toolInfo, toolTarget, unitsLabel } from '../lib/format';
import { post } from '../vscode';
import { useStore } from '../state/store';
import { ApprovalDetail, approvalAnchor } from './Approval';
import { DiffView } from './Diff';
import { canResume, testOutcome, type TaskAction, type TaskState, type TaskStats } from '../../../src/core/sessions/task';
import type { ContextOrigin, ContextSource, ToolDisplay } from '../../../src/core/sessions/model';
import { canTypeInTerminal } from '../../../src/core/permissions/shell';
import { StickyPrompt } from './StickyPrompt';
import { Button, Icon, IconButton, Mark } from './primitives';

// ------------------------------------------------------------------------------------- markdown

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const action = target.closest<HTMLElement>('[data-action]');
    if (action) {
      const code = action.closest('.sv-code')?.querySelector('pre code')?.textContent ?? '';
      if (action.dataset.action === 'copy') {
        void navigator.clipboard?.writeText(code).then(() => {
          action.querySelector('.codicon')?.classList.replace('codicon-copy', 'codicon-check');
          setTimeout(
            () => action.querySelector('.codicon')?.classList.replace('codicon-check', 'codicon-copy'),
            1200,
          );
        });
      } else if (action.dataset.action === 'insert') {
        post({ type: 'insertCode', code });
      }
      return;
    }
    const pathEl = target.closest<HTMLElement>('[data-path]');
    if (pathEl?.dataset.path) {
      post({
        type: 'openFile',
        path: pathEl.dataset.path,
        line: pathEl.dataset.line ? Number(pathEl.dataset.line) : undefined,
      });
      return;
    }
    const link = target.closest('a');
    if (link) {
      e.preventDefault();
      const href = link.getAttribute('href') ?? '';
      if (/^https?:/i.test(href)) post({ type: 'openExternal', url: href });
    }
  };
  // Safe: markdown-it runs with html:false and the output is sanitized by DOMPurify.
  return <div className="sv-md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

// ------------------------------------------------------------------------------------- tool row

type RowStatus = 'queued' | 'awaiting' | 'running' | 'success' | 'error' | 'denied' | 'cancelled';

const STATUS_ICON: Record<RowStatus, { name: string; spin?: boolean; label: string }> = {
  queued: { name: 'circle-outline', label: 'Queued' },
  awaiting: { name: 'circle-filled', label: 'Waiting for you' },
  running: { name: 'loading', spin: true, label: 'Running' },
  success: { name: 'check', label: 'Done' },
  error: { name: 'error', label: 'Failed' },
  denied: { name: 'circle-slash', label: 'Not allowed' },
  cancelled: { name: 'debug-stop', label: 'Cancelled' },
};

/** MCP servers, to name their tools and units. Passed down rather than read from the store: see Turn. */
type Servers = readonly McpServerView[];

/**
 * Memoized: while a reply streams, only rows whose call, result, approval or output changed render again. Every prop
 * must therefore be stable between renders that do not concern the row (no new objects or callbacks).
 */
export const ToolRow = memo(function ToolRow({
  call,
  result,
  approval,
  run,
  output,
  servers,
}: {
  call: ToolCallView;
  result?: ToolMessageView;
  approval?: ApprovalView;
  run: RunViewT | null;
  output?: string;
  servers: Servers;
}) {
  const info = toolInfo(call.name);
  const status: RowStatus = result
    ? result.status
    : approval
      ? 'awaiting'
      : run?.activity.callId === call.id && run.activity.phase === 'running'
        ? 'running'
        : run
          ? 'queued'
          : 'cancelled';
  const [open, setOpen] = useState<boolean | null>(null);
  // A pending approval always shows its detail: the bar above links to it, so it must not be folded away.
  const question = approval?.detail.kind === 'question';
  const expanded = !question && status === 'awaiting' || (open ?? (status === 'running' && call.name === 'execute_terminal'));
  const target =
    toolTarget(call.name, call.arguments) || result?.summary || (isMcpTool(call.name) ? (approval?.title ?? mcpToolLabel(call.name, servers)) : '');
  const display = result?.display;
  const verb = status === 'running' || status === 'awaiting' || status === 'queued' ? info.doing : info.done;
  const st = STATUS_ICON[status];
  const showStatusIcon = status !== 'success';

  let meta: React.ReactNode = result?.summary && result.summary !== target ? result.summary : null;
  if (display?.kind === 'diff') {
    meta = (
      <>
        <span className="sv-plus">+{display.added}</span> <span className="sv-minus">−{display.removed}</span>
      </>
    );
  }
  if (status === 'denied') meta = 'not applied';
  // Changes that ran without a human decision are marked, so an Auto-mode transcript stays auditable.
  const auto = result?.autoApproved ? (
    <span className="sv-auto-badge" title={result.autoApproved} aria-label={result.autoApproved}>
      <Icon name="zap" />
      auto
    </span>
  ) : null;

  return (
    <div className="sv-tool" data-status={status}>
      <button
        type="button"
        className="sv-tool__row"
        aria-expanded={expanded}
        disabled={status === 'awaiting'}
        onClick={() => setOpen(!expanded)}
      >
        <Icon
          name={showStatusIcon ? st.name : info.icon}
          spin={st.spin}
          className="sv-tool__icon"
          label={st.label}
        />
        <span className="sv-tool__verb">{verb}</span>
        <span className="sv-tool__target" title={target}>
          {target}
        </span>
        <span className="sv-tool__meta">
          {auto}
          {meta}
        </span>
        <Icon name="chevron-down" className="sv-tool__chevron" />
      </button>
      {display?.kind === 'diff' && display.newProblems ? (
        <div className="sv-new-problems" title="Errors that appeared with this edit. The model has seen them.">
          <Icon name="warning" /> {display.newProblems} new problem{display.newProblems === 1 ? '' : 's'}
        </div>
      ) : null}
      {expanded ? (
        <div className="sv-tool__detail">
          {approval ? <ApprovalDetail approval={approval} /> : null}
          {!approval && status === 'running' && output ? <pre className="sv-output">{output}</pre> : null}
          {result ? <ToolResultDetail result={result} /> : null}
          {!result && !approval && status !== 'running' ? (
            <pre className="sv-output">{call.arguments}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

function ToolResultDetail({ result }: { result: ToolMessageView }) {
  const d = result.display;
  if (d?.kind === 'diff') {
    return (
      <>
        <DiffView diff={d.diff} label={`Changes to ${d.path}`} />
        <Button variant="ghost" icon="go-to-file" onClick={() => post({ type: 'openFile', path: d.path })}>
          Open {d.path}
        </Button>
      </>
    );
  }
  if (d?.kind === 'command') return <CommandResult callId={result.toolCallId} display={d} />;
  if (d?.kind === 'list' && result.status === 'success') {
    return (
      <ul className="sv-list">
        {d.items.map((item) => (
          <li key={item}>{item}</li>
        ))}
        {d.total > d.items.length ? <li>… {d.total - d.items.length} more</li> : null}
      </ul>
    );
  }
  return <pre className="sv-output">{result.content}</pre>;
}

// ------------------------------------------------------------------------------------- transcript

type Block =
  | { kind: 'user'; message: Extract<SessionMessage, { role: 'user' }> }
  | { kind: 'turn'; id: string; messages: AssistantMessageView[] };

function groupBlocks(messages: SessionMessage[]): Block[] {
  const blocks: Block[] = [];
  for (const m of messages) {
    if (m.role === 'user') blocks.push({ kind: 'user', message: m });
    else if (m.role === 'assistant') {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'turn') last.messages.push(m);
      else blocks.push({ kind: 'turn', id: m.id, messages: [m] });
    }
  }
  return blocks;
}

const ERROR_ACTIONS = new Set(['auth', 'not_found', 'network', 'tls', 'timeout']);
const READ_TOOLS = new Set([
  'read_file',
  'list_directory',
  'find_files',
  'search_files',
  'get_workspace_info',
  'get_active_editor_context',
  'update_tasks',
]);

/** `loaded`: the call loaded these tool units instead of doing work (see LoadRow). */
type ToolPart = { kind: 'tool'; key: string; call: ToolCallView; loaded?: string[] };
type ReasoningPart = { kind: 'reasoning'; key: string; message: AssistantMessageView };
type Part =
  | ReasoningPart
  | ToolPart
  | { kind: 'text'; key: string; message: AssistantMessageView }
  | { kind: 'error'; key: string; message: AssistantMessageView }
  | { kind: 'explore'; key: string; items: Array<ToolPart | ReasoningPart> }
  | { kind: 'compaction'; key: string };

/**
 * Flattens a turn into display parts and folds runs of finished, successful read-only tool calls
 * ("exploration") into one collapsible row, so the transcript shows decisions rather than noise. Calls that only
 * loaded tools fold in with them. `keptFrom`: the first message the model still receives, marked with a divider.
 */
function buildParts(
  messages: AssistantMessageView[],
  results: ReadonlyMap<string, ToolMessageView>,
  keptFrom: string | undefined,
): Part[] {
  const raw: Part[] = [];
  for (const m of messages) {
    if (m.id === keptFrom) raw.push({ kind: 'compaction', key: `${m.id}:c` });
    if (m.reasoning) raw.push({ kind: 'reasoning', key: `${m.id}:r`, message: m });
    if (m.content) raw.push({ kind: 'text', key: `${m.id}:t`, message: m });
    if (m.error) raw.push({ kind: 'error', key: `${m.id}:e`, message: m });
    for (const call of m.toolCalls ?? []) {
      const result = results.get(call.id);
      const loaded = result?.status === 'success' && result.loaded?.length ? result.loaded : undefined;
      raw.push({ kind: 'tool', key: call.id, call, ...(loaded ? { loaded } : {}) });
    }
  }
  const out: Part[] = [];
  let bucket: Array<ToolPart | ReasoningPart> = [];
  const flush = () => {
    const tools = bucket.filter((p) => p.kind === 'tool').length;
    if (tools >= 2) out.push({ kind: 'explore', key: `x:${bucket[0]!.key}`, items: bucket });
    else out.push(...bucket);
    bucket = [];
  };
  for (const part of raw) {
    const explorable =
      part.kind === 'tool' &&
      (!!part.loaded || (READ_TOOLS.has(part.call.name) && results.get(part.call.id)?.status === 'success'));
    if (explorable || (part.kind === 'reasoning' && bucket.length > 0))
      bucket.push(part as ToolPart | ReasoningPart);
    else {
      flush();
      out.push(part);
    }
  }
  flush();
  return out;
}

/** "3 files read, 1 search, loaded Git" — `loaded` names the units that calls in the group loaded. */
export function exploreSummary(calls: ToolCallView[], loaded = ''): string {
  const count = (names: string[]) => calls.filter((c) => names.includes(c.name)).length;
  const reads = count(['read_file']);
  const searches = count(['search_files', 'find_files']);
  const listings = count(['list_directory']);
  const lists = count(['update_tasks']);
  const other = calls.length - reads - searches - listings - lists;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [
    reads && plural(reads, 'file read', 'files read'),
    searches && plural(searches, 'search', 'searches'),
    listings && plural(listings, 'folder listed', 'folders listed'),
    other && plural(other, 'check', 'checks'),
    loaded && `loaded ${loaded}`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** A call that loaded tools instead of doing work. Loading is housekeeping: one quiet line, nothing to open. */
const LoadRow = memo(function LoadRow({ units, servers }: { units: string[]; servers: Servers }) {
  return (
    <div className="sv-tool sv-tool--quiet" data-status="success">
      <div className="sv-tool__row">
        <Icon name="extensions" className="sv-tool__icon" />
        <span className="sv-tool__verb">Loaded</span>
        <span className="sv-tool__label">{unitsLabel(units, servers)} tools</span>
      </div>
    </div>
  );
});

const Reasoning = memo(function Reasoning({ message }: { message: AssistantMessageView }) {
  return (
    <details className="sv-reasoning">
      <summary>
        <Icon name="chevron-right" className="sv-reasoning__chevron" />
        {message.streaming && !message.content ? 'Thinking…' : 'Reasoning'}
      </summary>
      <div className="sv-reasoning__body">{message.reasoning}</div>
    </details>
  );
});

/** Whether the error box offers Resume: the request had work to go on from. Without any, Retry does the same. */
const resumesFromError = (messages: AssistantMessageView[], user: UserMessageView | undefined, isLast: boolean) =>
  isLast && canResume(user?.task) && !!messages.at(-1)?.error && messages.some((m) => m.toolCalls?.length);

function ErrorBlock({ message, running, resume }: { message: AssistantMessageView; running: boolean; resume?: string }) {
  const error = message.error!;
  return (
    <div className="sv-error" role="alert">
      <Icon name="error" />
      <div>{error.message}</div>
      {error.hint ? <div className="sv-error__hint">{error.hint}</div> : null}
      {!running ? (
        <div className="sv-error__actions">
          {resume ? (
            <Button
              variant="primary"
              icon="debug-continue"
              title="Go on from where it stopped. Actions that change something ask first."
              onClick={() => post({ type: 'resumeTask', messageId: resume })}
            >
              Resume
            </Button>
          ) : null}
          <Button
            variant="ghost"
            icon="refresh"
            title={resume ? 'Start this request again from the beginning' : undefined}
            onClick={() => post({ type: 'retry' })}
          >
            Retry
          </Button>
          {ERROR_ACTIONS.has(error.kind) ? (
            <Button
              variant="ghost"
              icon="server-environment"
              onClick={() => post({ type: 'setView', view: 'providers' })}
            >
              Check provider settings
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ExploreGroup({
  items,
  render,
  servers,
}: {
  items: Array<ToolPart | ReasoningPart>;
  render: (p: ToolPart | ReasoningPart) => React.ReactNode;
  servers: Servers;
}) {
  const [open, setOpen] = useState(false);
  const calls = items.flatMap((p) => (p.kind === 'tool' && !p.loaded ? [p.call] : []));
  const loaded = items.flatMap((p) => (p.kind === 'tool' && p.loaded ? p.loaded : []));
  return (
    <div className="sv-tool sv-explore" data-status="success">
      <button type="button" className="sv-tool__row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="search" className="sv-tool__icon" />
        <span className="sv-tool__verb">Explored</span>
        <span className="sv-explore__summary">
          {exploreSummary(calls, loaded.length ? unitsLabel(loaded, servers) : '')}
        </span>
        <span className="sv-tool__meta" />
        <Icon name="chevron-down" className="sv-tool__chevron" />
      </button>
      {open ? (
        <div className="sv-tool__detail">
          <div className="sv-tools">{items.map(render)}</div>
        </div>
      ) : null}
    </div>
  );
}

function TurnBody({
  messages,
  results,
  approvals,
  outputs,
  servers,
  run,
  compaction,
  resume,
}: { resume?: string } & Pick<TurnProps, 'messages' | 'results' | 'approvals' | 'outputs' | 'servers' | 'run' | 'compaction'>) {
  const parts = buildParts(messages, results, compaction?.firstKeptId);
  const renderTool = (p: ToolPart | ReasoningPart) =>
    p.kind === 'reasoning' ? (
      <Reasoning key={p.key} message={p.message} />
    ) : p.loaded ? (
      <LoadRow key={p.key} units={p.loaded} servers={servers} />
    ) : (
      <ToolRow
        key={p.key}
        call={p.call}
        result={results.get(p.call.id)}
        approval={approvals.get(p.call.id)}
        run={run}
        output={outputs[p.call.id]}
        servers={servers}
      />
    );

  // Consecutive tool rows share one tight list; prose and errors keep the turn's looser rhythm.
  const segments: Array<{ key: string; tools: Part[] } | Part> = [];
  for (const p of parts) {
    const isRow = p.kind === 'tool' || p.kind === 'explore';
    const last = segments[segments.length - 1];
    if (isRow && last && 'tools' in last) last.tools.push(p);
    else if (isRow) segments.push({ key: `seg:${p.key}`, tools: [p] });
    else segments.push(p);
  }
  return (
    <>
      {segments.map((s) => {
        if ('tools' in s) {
          return (
            <div key={s.key} className="sv-tools">
              {s.tools.map((p) =>
                p.kind === 'explore' ? (
                  <ExploreGroup key={p.key} items={p.items} render={renderTool} servers={servers} />
                ) : (
                  renderTool(p as ToolPart)
                ),
              )}
            </div>
          );
        }
        if (s.kind === 'compaction' && compaction) {
          return <CompactionDivider key={s.key} summary={compaction.summary} count={compaction.summarizedCount} />;
        }
        if (s.kind === 'reasoning') return <Reasoning key={s.key} message={s.message} />;
        if (s.kind === 'error') return <ErrorBlock key={s.key} message={s.message} running={!!run} resume={s.message === messages.at(-1) ? resume : undefined} />;
        if (s.kind === 'text') {
          return (
            <div key={s.key} className={s.message.streaming ? 'sv-streaming' : undefined}>
              <Markdown text={s.message.content} />
            </div>
          );
        }
        return null;
      })}
    </>
  );
}

type UserMessageView = Extract<SessionMessage, { role: 'user' }>;

function UserBlock({ message, canEdit }: { message: UserMessageView; canEdit: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = message.display ?? message.content;
  const submit = () => {
    if (!draft?.trim()) return;
    post({ type: 'editMessage', messageId: message.id, text: draft.trim() });
    setDraft(null);
  };
  if (draft !== null) {
    return (
      <div className="sv-user sv-user--editing" data-user-message={message.id}>
        <textarea
          className="sv-approval__feedback"
          aria-label="Edit message"
          value={draft}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            } else if (e.key === 'Escape') setDraft(null);
          }}
        />
        <div className="sv-approval__actions">
          <Button variant="primary" onClick={submit} disabled={!draft.trim()}>
            Send
          </Button>
          <Button variant="ghost" onClick={() => setDraft(null)}>
            Cancel
          </Button>
          <span className="sv-hint-text">Messages after this one are removed.</span>
        </div>
      </div>
    );
  }
  return (
    <div className="sv-user" data-user-message={message.id}>
      {message.attachments?.length || message.images?.length ? (
        <div className="sv-user__context">
          {(message.attachments ?? []).map((a) => {
            const doc = documentInfo(a.format, a.detail);
            return a.external ? (
              // Files from the computer are outside the workspace, so they cannot be opened from here.
              <span key={a.path} className="sv-chip sv-chip--static" title={`${a.path} (from your computer)${doc ? ` · ${doc.description}` : ''}`}>
                <Icon name={doc?.icon ?? 'device-desktop'} />
                <span>{a.path.split('/').pop()}</span>
              </span>
            ) : (
              <button
                key={`${a.path}:${a.startLine ?? ''}`}
                type="button"
                className="sv-chip"
                title={doc?.description}
                onClick={() => post({ type: 'openFile', path: a.path, line: a.startLine })}
              >
                <Icon name={doc?.icon ?? (a.kind === 'selection' ? 'selection' : 'file')} />
                <span>
                  {a.path.split('/').pop()}
                  {a.startLine ? `:${a.startLine}-${a.endLine}` : ''}
                </span>
              </button>
            );
          })}
          {(message.images ?? []).map((img) => {
            const { icon, description } = imageDescription(img);
            const label = img.name.split('/').pop();
            // Workspace images open in VS Code's image preview; pasted ones and files from the computer have no file here.
            return img.source === 'workspace' ? (
              <button key={img.id} type="button" className="sv-chip" title={description} onClick={() => post({ type: 'openFile', path: img.name })}>
                <Icon name={icon} />
                <span>{label}</span>
              </button>
            ) : (
              <span key={img.id} className="sv-chip sv-chip--static" title={`${img.source === 'external' ? `${img.name} (from your computer) · ` : ''}${description}`}>
                <Icon name={icon} />
                <span>{label}</span>
              </span>
            );
          })}
        </div>
      ) : null}
      {shown}
      {canEdit ? (
        <div className="sv-user__actions">
          <IconButton icon="edit" label="Edit and resend" onClick={() => setDraft(shown)} />
        </div>
      ) : null}
    </div>
  );
}

/** Copies text to the clipboard; `copied` stays true for a moment afterwards, for the button to confirm it. */
function useCopy(): [copied: boolean, copy: (text: string) => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return [copied, (text) => void navigator.clipboard?.writeText(text).then(() => setCopied(true))];
}

function CopyButton({ text }: { text: string }) {
  const [copied, copy] = useCopy();
  return (
    <IconButton icon={copied ? 'check' : 'copy'} label={copied ? 'Copied' : 'Copy response'} onClick={() => copy(text)} />
  );
}

/**
 * A command that ran, with its output, and two ways to take it further now that commands no longer open a terminal by
 * default: copy the output (shortened like the model's copy when it was long), or open a terminal with the command
 * typed, to run it again and read all of it.
 */
function CommandResult({ callId, display }: { callId: string; display: Extract<ToolDisplay, { kind: 'command' }> }) {
  const [copied, copy] = useCopy();
  return (
    <>
      <pre className="sv-output">{`$ ${display.command}\n${display.output || '(no output)'}`}</pre>
      <div className="sv-tool__actions">
        {display.output ? (
          <Button variant="ghost" icon={copied ? 'check' : 'copy'} onClick={() => copy(display.output)}>
            {copied ? 'Copied' : 'Copy output'}
          </Button>
        ) : null}
        {canTypeInTerminal(display.command) ? (
          <Button
            variant="ghost"
            icon="terminal"
            title="Open a terminal in the same folder with this command typed. It runs when you press Enter."
            onClick={() => post({ type: 'openCommandInTerminal', callId })}
          >
            Open in terminal
          </Button>
        ) : null}
      </div>
    </>
  );
}

/**
 * Under a response: the files it changed (always visible, with Undo), and a quiet toolbar that appears on hover or
 * keyboard focus. Retry lives there, as an icon, because regenerating a response is a rare move.
 */
const TASK_STATUS: Record<TaskState['status'], string> = {
  running: 'In progress', completed: 'Completed', continued: 'Continued in your next message', cancelled: 'Stopped',
  max_iterations: 'Step limit reached', error: 'Stopped with an error', interrupted: 'Interrupted',
};

const CONTEXT_ORIGIN: Record<ContextOrigin, string> = {
  attachment: 'Attachment', editor: 'Active editor', stack: 'Stack trace', definition: 'Definition',
  reference: 'Reference', diagnostics: 'Diagnostics', search: 'Text search', git: 'Git diff', path: 'Mentioned file',
  'read-file': 'File read', instructions: 'Project instructions', 'user-instructions': 'Your instructions',
};

function SentContext({ sources }: { sources: ContextSource[] }) {
  if (sources.length === 0) return null;
  return (
    <details className="sv-compaction">
      <summary><Icon name="files" /> Context sent in the last request · {sources.length} excerpt{sources.length === 1 ? '' : 's'}</summary>
      <ul className="sv-compaction__body">
        {sources.map((source, i) => {
          const location = source.startLine === undefined ? source.detail : `lines ${source.startLine}–${source.endLine ?? source.startLine}`;
          return (
            <li key={`${source.path}:${source.startLine}:${i}`}>
              {source.external ? <code>{source.path}</code> : (
                <Button variant="ghost" onClick={() => post({ type: 'openFile', path: source.path, line: source.startLine })}>
                  {source.path}
                </Button>
              )}
              {' · '}{CONTEXT_ORIGIN[source.origin ?? 'attachment']}{location ? ` · ${location}` : ''}
              {source.truncated ? ' · limited' : ''}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function actionOutcome(action: TaskAction): string {
  const test = testOutcome(action);
  if (test === 'passed') return 'Tests passed';
  if (test === 'failed') return 'Tests failed';
  if (action.processIssue === 'start-error') return 'Could not start';
  if (action.processIssue === 'timeout') return 'Timed out';
  if (action.processIssue === 'signal') return 'Terminated by a signal';
  if (action.status === 'unknown') return 'Outcome uncertain';
  if (action.status === 'denied') return 'Not run';
  if (action.status === 'error') return 'Error';
  return action.status === 'success' ? 'Succeeded' : TASK_STATUS.cancelled;
}

function TaskSummary({ user, isLast, running, resumeAbove }: { user: UserMessageView; isLast: boolean; running: boolean; resumeAbove?: boolean }) {
  const task = user.task;
  if (!task || task.status === 'running') return null;
  const commands = task.actions.filter((action) => action.kind === 'terminal');
  const external = task.actions.filter((action) => action.kind !== 'edit' && action.kind !== 'terminal');
  const tests = commands.map(testOutcome);
  const lastTest = tests.filter(Boolean).at(-1);
  const testStatus = lastTest === 'passed' ? 'Tests passed' : lastTest === 'failed'
    ? 'Tests failed' : lastTest === 'inconclusive' ? 'Test outcome unavailable' : 'Tests not run';
  return (
    <div className="sv-task-summary">
      <details className="sv-compaction">
        <summary>Task summary · {TASK_STATUS[task.status]} · {testStatus}</summary>
        <div className="sv-compaction__body">
          {task.changes.map((file, i) => (
            <details key={`${file.path}:${i}`}>
              <summary>{file.path} · +{file.added} −{file.removed}</summary>
              {file.diff ? <DiffView diff={file.diff} label={`Task changes to ${file.path}`} /> : <p>Diff hidden for a protected file.</p>}
            </details>
          ))}
          {[...commands, ...external].map((action) => (
            <div key={action.id} className="sv-task-effect">
              <code>{action.command ?? action.label}</code>
              {action.verification ? ' · Verification' : ''}
              {' · '}{actionOutcome(action)}{typeof action.exitCode === 'number' ? ` (exit ${action.exitCode})` : ''}
              {action.cwd ? <span> · {action.cwd}</span> : null}
              {action.error ? <pre>{action.error}</pre> : null}
            </div>
          ))}
          {commands.length || external.length ? <p>Undo changes covers checkpointed editor edits. Terminal, Git and MCP effects require separate review.</p> : null}
        </div>
      </details>
      {isLast && !running && !resumeAbove && canResume(task) ? (
        <Button variant="ghost" icon="refresh" onClick={() => post({ type: 'resumeTask', messageId: user.id })}>
          Resume
        </Button>
      ) : null}
    </div>
  );
}

/** What the answer cost: time and steps, with the tokens in the tooltip when the server counted them. */
function TurnStats({ stats }: { stats: TaskStats }) {
  const { promptTokens, cachedTokens, completionTokens } = stats;
  const tokens = [
    promptTokens ? `${fmtTokens(promptTokens)} tokens read` : '',
    promptTokens && cachedTokens
      ? `${fmtTokens(cachedTokens)} of them (${Math.round((cachedTokens / promptTokens) * 100)}%) reused from the server's cache`
      : '',
    completionTokens ? `${fmtTokens(completionTokens)} tokens written` : '',
  ].filter(Boolean);
  return (
    <span className="sv-turn__stats sv-tabular" title={tokens.length ? tokens.join('\n') : undefined}>
      {elapsed(stats.durationMs)} · {stats.steps} step{stats.steps === 1 ? '' : 's'}
    </span>
  );
}

function TurnFooter({
  user,
  messages,
  isLast,
  running,
}: {
  user: UserMessageView | undefined;
  messages: AssistantMessageView[];
  isLast: boolean;
  running: boolean;
}) {
  const cp = user?.checkpoint;
  const streaming = isLast && running;
  const canRetry = isLast && !running;
  const text = messages
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join('\n\n');
  const actions = !streaming && (canRetry || !!text);
  if (!cp && !actions && !user?.task) return null;
  const n = cp?.files.length ?? 0;
  return (
    <>
    {user ? <TaskSummary user={user} isLast={isLast} running={running} resumeAbove={resumesFromError(messages, user, isLast)} /> : null}
    <div className="sv-turn__footer">
      {cp && user ? (
        cp.restoredAt ? (
          <span className="sv-turn__files">
            <Icon name="discard" /> Changes to {n} file{n === 1 ? '' : 's'} undone
          </span>
        ) : (
          <>
            <span className="sv-turn__files" title={cp.files.join('\n')}>
              <Icon name="files" /> {n} file{n === 1 ? '' : 's'} changed
            </span>
            {!running ? (
              <Button
                variant="ghost"
                icon="discard"
                onClick={() => post({ type: 'restoreCheckpoint', messageId: user.id })}
              >
                Undo changes
              </Button>
            ) : null}
          </>
        )
      ) : null}
      <span className="sv-composer__spacer" />
      {user?.task?.stats && !streaming ? <TurnStats stats={user.task.stats} /> : null}
      {actions ? (
        <div className="sv-turn__actions" role="toolbar" aria-label="Response actions">
          {text ? <CopyButton text={text} /> : null}
          {canRetry ? (
            <IconButton icon="refresh" label="Retry" title="Retry: generate this response again" onClick={() => post({ type: 'retry' })} />
          ) : null}
        </div>
      ) : null}
    </div>
    </>
  );
}

interface TurnProps {
  messages: AssistantMessageView[];
  /** The user message the turn answers. */
  user: UserMessageView | undefined;
  /** Tool results, approvals and streamed command output, by call id: of the whole chat, so a turn reads its own. */
  results: ReadonlyMap<string, ToolMessageView>;
  approvals: ReadonlyMap<string, ApprovalView>;
  outputs: Readonly<Record<string, string>>;
  servers: Servers;
  run: RunViewT | null;
  isLast: boolean;
  /** The summary whose boundary falls inside this turn. */
  compaction: CompactionView | undefined;
}

/**
 * One reply. Memoized, because a long run gathers hundreds of tool rows and each streamed chunk of text or command
 * output would otherwise render them all again: a turn renders only when something it shows changed (see sameTurn).
 * Nothing inside may read the store, since a context update reaches its readers past the memo; the exception is
 * whatever only mounts while it is current, such as the detail of a pending approval.
 */
const Turn = memo(function Turn({ user, isLast, ...props }: TurnProps) {
  const model = props.messages.find((m) => m.model)?.model?.modelId;
  return (
    <article className="sv-turn" aria-label="Sovran response">
      <div className="sv-turn__label">
        <Mark size={12} />
        <span className="sv-wordmark">sovran</span>
        {model ? <span>{model}</span> : null}
      </div>
      <TurnBody {...props} resume={resumesFromError(props.messages, user, isLast) ? user?.id : undefined} />
      <TurnFooter user={user} messages={props.messages} isLast={isLast} running={!!props.run} />
    </article>
  );
}, sameTurn);

/**
 * Whether a turn shows the same thing with `b` as with `a`. The messages are compared one by one, since the store
 * replaces only those that change; the maps are compared on the turn's own calls. The run's activity matters only to
 * a call still without a result (queued or running); elsewhere only whether a run is going does.
 */
function sameTurn(a: TurnProps, b: TurnProps): boolean {
  if (a.compaction !== b.compaction) return false;
  if (a.isLast !== b.isLast || a.user !== b.user || a.servers !== b.servers || !!a.run !== !!b.run) return false;
  if (a.messages.length !== b.messages.length || a.messages.some((m, i) => m !== b.messages[i])) return false;
  let pending = false;
  for (const m of a.messages) {
    for (const { id } of m.toolCalls ?? []) {
      const result = a.results.get(id);
      if (result !== b.results.get(id) || a.approvals.get(id) !== b.approvals.get(id) || a.outputs[id] !== b.outputs[id]) {
        return false;
      }
      if (!result) pending = true;
    }
  }
  return !pending || a.run === b.run;
}

function CompactionDivider({ summary, count }: { summary: string; count: number }) {
  return (
    <details className="sv-compaction" data-summary>
      <summary>
        <Icon name="fold" /> {count} earlier message{count === 1 ? '' : 's'} summarized for the model · show
        summary
      </summary>
      <div className="sv-compaction__body">
        <Markdown text={summary} />
      </div>
    </details>
  );
}

export function Transcript({ messages, run }: { messages: SessionMessage[]; run: RunViewT | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const blocks = useMemo(() => groupBlocks(messages), [messages]);
  const userMessages = useMemo(() => messages.filter((m): m is UserMessageView => m.role === 'user'), [messages]);
  const results = useMemo(
    () =>
      new Map(messages.filter((m): m is ToolMessageView => m.role === 'tool').map((m) => [m.toolCallId, m])),
    [messages],
  );
  const { app, state } = useStore();
  const approvals = useMemo(() => new Map(app.approvals.map((a) => [a.callId, a])), [app.approvals]);
  // Remounted per session (keyed by the parent), so these start pinned to the bottom.
  const [pinned, setPinned] = useState(true);

  // Follows new content while the user is at the bottom. Instantly: CSS smooth scrolling would animate every streamed
  // chunk, keep restarting, and fight the user's own scrolling.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  // A new approval while following: a detail taller than the view is shown from its start (a diff reads top-down), and
  // following stops so the view stays there. The scroll event that follows updates `pinned`.
  const approvalId = app.approvals[0]?.id;
  useLayoutEffect(() => {
    const el = ref.current;
    const detail = approvalId ? document.getElementById(approvalAnchor(approvalId)) : null;
    if (!el || !detail || !stick.current) return;
    const row = detail.closest('.sv-tool') ?? detail;
    // Below the pinned message, which covers the top of the view (the transcript's scroll-padding-top).
    const space = parseFloat(getComputedStyle(el).scrollPaddingTop) || 8;
    const top = row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - space;
    if (top < el.scrollHeight - el.clientHeight) {
      el.scrollTop = Math.max(0, top);
      stick.current = false;
    }
  }, [approvalId]);

  const reduceMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const jumpToLatest = () => {
    const el = ref.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reduceMotion() ? 'auto' : 'smooth' });
    stick.current = true;
    setPinned(true);
  };
  const running = !!run;

  return (
    <div className="sv-transcript-wrap">
      <StickyPrompt scrollerRef={ref} messages={userMessages} />
      <div
        className="sv-transcript"
        ref={ref}
        // Focusable, so the arrow and Page keys scroll it; Enter and Escape still answer a pending approval.
        tabIndex={0}
        aria-label="Conversation"
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          stick.current = atBottom;
          if (atBottom !== pinned) setPinned(atBottom);
        }}
      >
        {blocks.map((b, i) => {
          if (b.kind === 'user') {
            return (
              <div key={b.message.id} className="sv-block">
                {app.compaction?.firstKeptId === b.message.id ? (
                  <CompactionDivider
                    summary={app.compaction.summary}
                    count={app.compaction.summarizedCount}
                  />
                ) : null}
                <UserBlock message={b.message} canEdit={!running} />
                {b.message.task?.context ? <SentContext sources={b.message.task.context} /> : null}
                {blocks[i + 1]?.kind !== 'turn' ? (
                  <TaskSummary user={b.message} isLast={i === blocks.length - 1} running={running} />
                ) : null}
              </div>
            );
          }
          const prev = blocks[i - 1];
          return (
            <Turn
              key={b.id}
              messages={b.messages}
              user={prev?.kind === 'user' ? prev.message : undefined}
              results={results}
              approvals={approvals}
              outputs={state.toolOutputs}
              servers={app.mcp.servers}
              run={run}
              isLast={i === blocks.length - 1}
              compaction={b.messages.some((m) => m.id === app.compaction?.firstKeptId) ? app.compaction! : undefined}
            />
          );
        })}
      </div>
      {/* While a decision waits, nothing new arrives and the bar links to the proposal, so no jump button covers it. */}
      {!pinned && !approvalId ? (
        <button type="button" className="sv-jump" onClick={jumpToLatest}>
          <Icon name="arrow-down" />
          Latest
        </button>
      ) : null}
    </div>
  );
}
