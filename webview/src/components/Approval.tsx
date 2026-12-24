import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ApprovalView, McpToolHint } from '../../../src/shared/protocol';
import { hasShellMetacharacters } from '../../../src/core/permissions/shell';
import { approvalOption } from '../lib/approvals';
import { useStore } from '../state/store';
import { post } from '../vscode';
import { DiffView } from './Diff';
import { Button, Icon } from './primitives';

/*
 * Approvals have two parts. The bar right above the chat input is where the user decides: it never scrolls away, holds
 * every decision (with Enter and Escape as shortcuts) and shows everything a decision needs that is short (the
 * command, warnings, the path). The detail inline in the transcript is where the user reads a long proposal (the diff),
 * in the flow of the conversation. Nothing is decided in two places.
 */

const HIDDEN =
  // eslint-disable-next-line no-control-regex -- invisible/control characters are exactly what this detects
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
/** Makes invisible and direction-changing characters visible so the approved text is the text that runs. */
export const revealHidden = (s: string) =>
  s.replace(HIDDEN, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);

/** Mirrors the host's allow-list rule: the entry, or the entry followed by arguments. The host re-checks it. */
const coversCommand = (entry: string, command: string) => {
  const e = entry.trim().replace(/\s+/g, ' ');
  const c = command.trim().replace(/\s+/g, ' ');
  return e.length > 0 && (c === e || c.startsWith(`${e} `));
};

/** Server claims are separate from Sovran's reviewed managed-write classification. */
const MCP_HINTS: Record<McpToolHint, { icon: string; text: string }> = {
  'read-only': { icon: 'eye', text: 'The server says this tool only reads data.' },
  destructive: { icon: 'warning', text: 'The server says this tool can change or delete data.' },
  'managed-write': {
    icon: 'warning',
    text: 'This reviewed tool can change or delete data. Sovran requires approval for every use.',
  },
  'open-world': { icon: 'globe', text: 'The server says this tool reaches services outside your machine.' },
};

/**
 * Enter is ignored for this long after the bar appears, so an Enter pressed for something else just then (sending a
 * message, a key held down) cannot approve an action the user has not seen. Escape (reject) is never delayed.
 */
export const ARM_MS = 400;

/** DOM id of the inline detail, so the bar can bring it into view. */
export const approvalAnchor = (id: string) => `sv-approval-${id}`;

export function approvalCopy(approval: ApprovalView) {
  const d = approval.detail;
  if (d.kind === 'web') return { title: 'Read this public web page?', verb: 'Fetch', icon: 'globe' };
  if (d.kind === 'edit') {
    return {
      title: d.isNew ? 'Create this file?' : 'Apply these changes?',
      verb: d.isNew ? 'Create' : 'Apply',
      icon: 'git-pull-request-go-to-changes',
    };
  }
  if (d.kind === 'command') return { title: 'Run this command?', verb: 'Run', icon: 'terminal' };
  if (d.kind === 'git') {
    const verb = {
      stage: 'Stage',
      unstage: 'Unstage',
      commit: 'Commit',
      fetch: 'Fetch',
      push: 'Push',
      pull: 'Pull',
      rebase: 'Rebase',
    }[d.operation];
    return {
      title: d.target
        ? `${verb} this Git repository?`
        : d.operation === 'commit'
          ? 'Commit these staged changes?'
          : `${verb} these files?`,
      verb,
      icon: 'git-commit',
    };
  }
  if (d.kind === 'mcp') return { title: 'Run this MCP tool?', verb: 'Run', icon: 'mcp' };
  if (d.kind === 'question') return { title: d.question, verb: 'Answer', icon: 'question' };
  return { title: 'Allow reading a protected file?', verb: 'Allow', icon: 'shield' };
}

const TEXT_FIELD =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"])';
/** Controls Enter already activates. A checkbox is not one of them: Enter there approves, with the box as ticked. */
const ENTER_CONTROL =
  'button, a[href], summary, [role="button"], [role="tab"], [role="radio"], [role="option"], [role^="menuitem"]';

/**
 * What a key press means for a pending approval: Enter approves, Escape rejects. The keys stay with whatever has them
 * already: text being typed (anywhere, including the chat input), menus and lists, a focused button (Enter presses
 * it), and handlers that took the key (`preventDefault`). The empty chat input passes them on, so after sending a
 * message the user can answer without reaching for the mouse. Modified keys and auto-repeat never count.
 */
export function approvalKey(e: KeyboardEvent): 'approve' | 'reject' | null {
  if ((e.key !== 'Enter' && e.key !== 'Escape') || !keyIsFree(e)) return null;
  return e.key === 'Enter' ? 'approve' : 'reject';
}

/** Whether nothing else has this key press: see `approvalKey`. */
function keyIsFree(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
    return false;
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return false;
  if (t?.matches(TEXT_FIELD)) {
    const value = (t as HTMLInputElement).value ?? '';
    if (!t.hasAttribute('data-approval-keys') || value.trim()) return false;
  } else if (e.key === 'Enter' && t?.closest(ENTER_CONTROL)) {
    return false;
  }
  return true;
}

/** Ignores Enter for a moment after the bar appears, and after an Enter that sent a message (see ARM_MS). */
function useArming() {
  const armed = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const arm = useCallback(() => {
    armed.current = false;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => (armed.current = true), ARM_MS);
  }, []);
  useEffect(() => {
    arm();
    return () => clearTimeout(timer.current);
  }, [arm]);
  return { armed, arm };
}

type QuestionView = Extract<ApprovalView['detail'], { kind: 'question' }>;

/** A question from the model, in the place of an approval. Text typed in the chat input answers it too. */
export function QuestionBar({ id, detail }: { id: string; detail: QuestionView }) {
  const [active, setActive] = useState(0);
  const { armed, arm } = useArming();
  const answer = (text: string) => post({ type: 'approval', id, approved: true, answer: text });
  const skip = () => post({ type: 'approval', id, approved: false });
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.defaultPrevented) arm();
    if (!keyIsFree(e)) return;
    const count = detail.options.length;
    const chosen = /^[1-5]$/.test(e.key) ? detail.options[Number(e.key) - 1] : e.key === 'Enter' ? detail.options[active] : undefined;
    if (chosen) {
      e.preventDefault();
      if (armed.current) answer(chosen.label);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((active + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      skip();
    }
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
  return (
    <section className="sv-approval-bar" aria-label="Question from Sovran" data-kind="question">
      <div className="sv-question__head">
        <Icon name="question" className="sv-approval-bar__icon" />
        <span className="sv-approval-bar__title">{revealHidden(detail.question)}</span>
      </div>
      <div className="sv-answers">
        {detail.options.map((o, i) => (
          <button
            key={i}
            type="button"
            className="sv-answer"
            data-active={i === active || undefined}
            aria-keyshortcuts={String(i + 1)}
            onMouseEnter={() => setActive(i)}
            onClick={() => answer(o.label)}
          >
            <kbd aria-hidden="true">{i + 1}</kbd>
            <span>
              <strong>{revealHidden(o.label)}</strong>
              {o.detail ? <small>{revealHidden(o.detail)}</small> : null}
            </span>
          </button>
        ))}
      </div>
      <div className="sv-question__foot">
        <span>Or type another answer below.</span>
        <button type="button" className="sv-link-btn" title="Sovran decides and says what it assumed (Esc)" onClick={skip}>
          Skip
        </button>
      </div>
    </section>
  );
}

type Step = 'decide' | 'feedback' | 'allow';

/** The decision for the first pending approval, above the chat input. Keyed by approval id, so each starts fresh. */
export function ApprovalBar({ approval }: { approval: ApprovalView }) {
  const { app } = useStore();
  const d = approval.detail;
  const copy = approvalCopy(approval);
  const [step, setStep] = useState<Step>('decide');
  const [feedback, setFeedback] = useState('');
  const [grant, setGrant] = useState(false);
  const [allowEntry, setAllowEntry] = useState('');
  const { armed, arm } = useArming();
  const allowError =
    step !== 'allow' || d.kind !== 'command'
      ? ''
      : !allowEntry.trim()
        ? 'Enter the start of the command to allow.'
        : hasShellMetacharacters(allowEntry)
          ? 'Shell operators cannot be allowed.'
          : !coversCommand(allowEntry, d.asksFor ?? d.command)
            ? 'The entry must be the start of this command.'
            : '';

  const respond = (approved: boolean, always?: { allowCommand: string } | { allowTool: true }) =>
    post({
      type: 'approval',
      id: approval.id,
      approved,
      grant: approved && grant && d.kind === 'edit' ? 'session-edits' : undefined,
      feedback: !approved && feedback.trim() ? feedback.trim() : undefined,
      ...always,
    });

  // Enter and Escape decide while no form is open. An Effect Event reads the checkbox as it is at the key press.
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    // This Enter sent a message: the second one of a double press must not approve.
    if (e.key === 'Enter' && e.defaultPrevented) arm();
    const decision = approvalKey(e);
    if (!decision) return;
    e.preventDefault();
    if (decision === 'approve' && !armed.current) return;
    respond(decision === 'approve');
  });
  useEffect(() => {
    if (step !== 'decide') return;
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [step]);

  const showDetail = () => {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document
      .getElementById(approvalAnchor(approval.id))
      ?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  };

  // In an unattended mode the bar says why this action still needs a human, first, then the warnings about it.
  const paused = app.approvalMode !== 'ask' && !!approval.reason;
  const notice = (
    <ApprovalNotice
      lead={paused ? `${approvalOption(app.approvalMode).label} mode still asks:` : undefined}
      reasons={[
        ...new Set([
          ...(paused && approval.reason ? [approval.reason] : []),
          ...(d.kind === 'command' || d.kind === 'git' ? d.warnings : []),
        ]),
      ]}
    />
  );
  const target =
    d.kind === 'web' ? d.url : 'path' in d ? d.path : null;

  return (
    <section className="sv-approval-bar" aria-label={copy.title} data-kind={d.kind}>
      <div className="sv-approval-bar__head">
        <Icon name={copy.icon} className="sv-approval-bar__icon" />
        <div className="sv-approval-bar__summary">
          <span className="sv-approval-bar__title">{copy.title}</span>
          {target ? (
            d.kind === 'edit' ? (
              <button
                type="button"
                className="sv-approval-bar__target"
                title="Show the changes in the chat"
                onClick={showDetail}
              >
                <code>{target}</code>
                <span className="sv-tabular sv-approval-bar__stats">
                  <span className="sv-plus">+{d.added}</span> <span className="sv-minus">−{d.removed}</span>
                </span>
              </button>
            ) : (
              <code className="sv-approval-bar__path">{revealHidden(target)}</code>
            )
          ) : d.kind === 'git' ? (
            <span className="sv-approval-bar__path">
              <code>{revealHidden(d.repository)}</code> · {revealHidden(d.branch)}
            </span>
          ) : d.kind === 'mcp' ? (
            <span className="sv-approval-bar__path">
              <code>{d.tool}</code> on {d.server}
            </span>
          ) : null}
        </div>
        {step === 'decide' ? (
          <div className="sv-approval-bar__actions">
            <button
              type="button"
              className="sv-btn"
              onClick={() => respond(false)}
              title="Reject (Esc)"
              aria-label="Reject"
              aria-keyshortcuts="Escape"
            >
              Reject <kbd aria-hidden="true">Esc</kbd>
            </button>
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={() => respond(true)}
              title={`${copy.verb} (Enter)`}
              aria-label={copy.verb}
              aria-keyshortcuts="Enter"
            >
              <Icon name="check" />
              {copy.verb} <kbd aria-hidden="true">↵</kbd>
            </button>
          </div>
        ) : null}
      </div>

      {d.kind === 'web' ? (
        <>
          <div className="sv-approval__meta">
            Reads this public URL and its robots.txt, with up to 3 redirects per resource within the same
            origin. No login or browser cookies. Page body up to 1 MiB, robots.txt up to 128 KiB and 30 seconds
            total. Every URL asks for approval.
          </div>
          {notice}
        </>
      ) : d.kind === 'git' ? (
        <>
          <button type="button" className="sv-link-btn" onClick={showDetail}>
            {d.target
              ? 'Review refs'
              : `Review ${d.files.length} file(s)${d.message !== undefined ? ' and commit message' : ''}`}
          </button>
          {d.target ? (
            <pre className="sv-approval__command">
              {revealHidden(d.target.destination)}
              {'\n'}
              {d.target.refs.map(revealHidden).join('\n')}
            </pre>
          ) : null}
          {notice}
        </>
      ) : d.kind === 'command' ? (
        <>
          <pre className="sv-approval__command">{revealHidden(d.command)}</pre>
          <div className="sv-approval__facts">
            <div className="sv-approval__meta">{d.cwd === '.' ? 'in the workspace folder' : `in ${d.cwd}`}</div>
            {notice}
          </div>
        </>
      ) : d.kind === 'read' ? (
        <>
          <div className="sv-approval__meta">{d.reason}</div>
          {notice}
        </>
      ) : d.kind === 'mcp' ? (
        <>
          {d.hints.length ? (
            <ul
              className="sv-approval__hints"
              aria-label={
                d.hints.includes('managed-write')
                  ? 'Tool effects and review requirements'
                  : 'What the server says about this tool'
              }
            >
              {d.hints.map((h) => (
                <li key={h} data-tone={h === 'destructive' || h === 'managed-write' ? 'warn' : undefined}>
                  <Icon name={MCP_HINTS[h].icon} />
                  {MCP_HINTS[h].text}
                </li>
              ))}
            </ul>
          ) : null}
          <pre className="sv-approval__command sv-approval__arguments" aria-label="Arguments">
            {revealHidden(d.arguments)}
          </pre>
          {notice}
        </>
      ) : (
        notice
      )}

      {step === 'decide' ? (
        <div className="sv-approval-bar__options">
          {d.kind === 'edit' && app.approvalMode === 'ask' ? (
            <label className="sv-check">
              <input type="checkbox" checked={grant} onChange={(e) => setGrant(e.target.checked)} />
              Apply future edits in this chat without asking
            </label>
          ) : null}
          {d.kind === 'command' && d.allowPrefix ? (
            <button
              type="button"
              className="sv-link-btn"
              title={`Run now and stop asking for "${d.allowPrefix}" commands`}
              onClick={() => {
                setAllowEntry(d.allowPrefix ?? '');
                setStep('allow');
              }}
            >
              Always allow…
            </button>
          ) : null}
          {d.kind === 'mcp' && !d.requiresApproval ? (
            <button
              type="button"
              className="sv-link-btn"
              title={`Run now and stop asking for ${d.tool}. Change it in Settings → Tools.`}
              onClick={() => respond(true, { allowTool: true })}
            >
              Always allow {d.tool}
            </button>
          ) : null}
          <button type="button" className="sv-link-btn" onClick={() => setStep('feedback')}>
            Reject with feedback…
          </button>
        </div>
      ) : step === 'feedback' ? (
        <div className="sv-approval-bar__form">
          <textarea
            className="sv-approval__feedback"
            placeholder="Tell Sovran what to do instead (optional)"
            aria-label="Feedback for the agent"
            value={feedback}
            autoFocus
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                respond(false);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setStep('decide');
              }
            }}
          />
          <div className="sv-approval-bar__form-actions">
            <span className="sv-hint-text">
              <kbd>↵</kbd> send · <kbd>⇧↵</kbd> new line · <kbd>Esc</kbd> back
            </span>
            <Button variant="ghost" onClick={() => setStep('decide')}>
              Back
            </Button>
            <Button variant="primary" onClick={() => respond(false)}>
              Send rejection
            </Button>
          </div>
        </div>
      ) : d.kind === 'command' ? (
        <div className="sv-approval-bar__form sv-allow">
          <label className="sv-allow__label" htmlFor={`allow-${approval.id}`}>
            Always run commands that start with:
          </label>
          <input
            id={`allow-${approval.id}`}
            className="sv-allow__input"
            value={allowEntry}
            spellCheck={false}
            autoFocus
            aria-invalid={!!allowError}
            onChange={(e) => setAllowEntry(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !allowError) {
                e.preventDefault();
                respond(true, { allowCommand: allowEntry.trim() });
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setStep('decide');
              }
            }}
          />
          <span className={allowError ? 'sv-field__error' : 'sv-field__help'}>
            {allowError || 'Saved to your allowed commands. It also applies inside longer commands whose other parts only read. Risky commands still ask.'}
          </span>
          <div className="sv-approval-bar__form-actions">
            <Button variant="ghost" onClick={() => setStep('decide')}>
              Back
            </Button>
            <Button
              variant="primary"
              icon="check"
              disabled={!!allowError}
              onClick={() => respond(true, { allowCommand: allowEntry.trim() })}
            >
              Run and always allow
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Why an action asks, in one quiet line instead of a banner and a list: the reason Auto or Auto-edit still asks, or the
 * first warning, in full. More warnings open from "+N more", and every reason shows in the tooltip.
 */
function ApprovalNotice({ lead, reasons }: { lead?: string; reasons: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const [first, ...more] = reasons;
  if (first === undefined) return null;
  return (
    <div className="sv-approval__notice" role="note" title={reasons.join('\n')}>
      <Icon name="shield" />
      <div className="sv-approval__notice-body">
        {lead ? <span className="sv-approval__notice-lead">{lead} </span> : null}
        <span className="sv-approval__notice-reason">{first}</span>
        {more.length && open ? (
          <ul className="sv-approval__notice-more">
            {more.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {more.length ? (
        <button type="button" className="sv-link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Less' : `+${more.length} more`}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The proposal inside the transcript, under the tool call that made it. File changes are read here (the bar above is
 * only a summary); commands, MCP calls and protected reads are short and the bar shows them whole, so this only points there.
 */
export function ApprovalDetail({ approval }: { approval: ApprovalView }) {
  const d = approval.detail;
  return (
    <div className="sv-approval" id={approvalAnchor(approval.id)} data-kind={d.kind}>
      {d.kind === 'git' ? (
        <>
          <div className="sv-approval__meta">
            <code>{revealHidden(d.repository)}</code> · {revealHidden(d.branch)}
          </div>
          {d.target ? (
            <pre className="sv-approval__command">
              {revealHidden(d.target.destination)}
              {'\n'}
              {d.target.refs.map(revealHidden).join('\n')}
            </pre>
          ) : (
            <ul className="sv-list" aria-label="Files included in the Git action">
              {d.files.map((file) => (
                <li key={file}>
                  <code>{revealHidden(JSON.stringify(file))}</code>
                </li>
              ))}
            </ul>
          )}
          {d.message !== undefined ? (
            <pre className="sv-approval__command" aria-label="Commit message">
              {revealHidden(d.message)}
            </pre>
          ) : null}
          {d.preview ? (
            <>
              <p className="sv-approval__meta">
                The preview may be shortened. Inspect truncated sections before approving.
              </p>
              <DiffView diff={d.preview} label="Git change preview" />
            </>
          ) : null}
        </>
      ) : d.kind === 'edit' ? (
        <>
          <div className="sv-approval__meta">
            <span className="sv-tabular">
              <span className="sv-plus">+{d.added}</span> <span className="sv-minus">−{d.removed}</span>
              {d.isNew ? ' · new file' : ''}
            </span>
            <span className="sv-composer__spacer" />
            <Button
              variant="ghost"
              icon="diff"
              onClick={() => post({ type: 'openApprovalDiff', id: approval.id })}
            >
              Open diff editor
            </Button>
          </div>
          <DiffView diff={d.diff} />
        </>
      ) : null}
      <p className="sv-approval__hint">
        <Icon name="arrow-down" />
        <span>Waiting for your decision above the chat input</span>
        <span className="sv-nowrap">
          · <kbd>↵</kbd> {approvalCopy(approval).verb.toLowerCase()}
        </span>
        <span className="sv-nowrap">
          · <kbd>Esc</kbd> reject
        </span>
      </p>
    </div>
  );
}
