import { useEffect, useRef, type RefObject } from 'react';
import { summarizesEarly } from '../../../src/core/context/scaling';
import type { AppState } from '../../../src/shared/protocol';
import { fmtTokens } from '../lib/format';
import { useStore } from '../state/store';
import { post } from '../vscode';
import { Button } from './primitives';

const PARTS = [
  { id: 'messages', label: 'Conversation' },
  { id: 'tools', label: 'Tools' },
  { id: 'system', label: 'Instructions' },
] as const;

const share = (part: number, whole: number) => Math.round((part / whole) * 100);

function whenSummarized(app: AppState): string {
  if (!app.settings.autoCompact) return 'Automatic summaries are off in Settings.';
  return summarizesEarly(app.usage?.contextWindow)
    ? `Sovran summarizes older messages by itself at ${app.settings.compactAtPercent}%.`
    : 'Sovran summarizes older messages by itself when they no longer fit.';
}

/** Opens the summary where it is in the transcript, and moves there. */
function showSummary() {
  const divider = document.querySelector<HTMLDetailsElement>('[data-summary]');
  if (!divider) return;
  divider.open = true;
  divider.scrollIntoView({ block: 'start' });
  divider.querySelector('summary')?.focus({ preventScroll: true });
}

/** What fills the model's context, and what to do about it. A non-modal dialog, opened by the context meter. */
export function ContextPanel({
  meter,
  onClose,
}: {
  /** The button that opens it: a click on it is its own to handle. */
  meter: RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
}) {
  const { app } = useStore();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  useEffect(() => {
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!ref.current?.contains(target) && !meter.current?.contains(target)) onClose(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [onClose, meter]);

  const { usage, compaction } = app;
  if (!usage || usage.contextWindow <= 0) return null;
  const split = usage.breakdown;
  // The split is an estimate. It is shown in proportion to the total, which the server may have counted.
  const estimated = split ? split.system + split.tools + split.messages : 0;
  const parts =
    split && estimated > 0
      ? PARTS.map((p) => ({ ...p, tokens: Math.round((split[p.id] / estimated) * usage.tokens) }))
      : [];
  const running = app.run !== null;
  return (
    <div
      ref={ref}
      className="sv-attach sv-context"
      role="dialog"
      aria-label="Context"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        onClose(true);
      }}
    >
      <div className="sv-context__head">
        <strong>Context</strong>
        <span>
          {usage.source === 'server' ? '' : 'about '}
          {fmtTokens(usage.tokens)} of {fmtTokens(usage.contextWindow)} tokens · {share(usage.tokens, usage.contextWindow)}%
        </span>
      </div>
      <div className="sv-context__bar" aria-hidden="true">
        {(parts.length ? [...parts].reverse() : [{ id: 'messages', tokens: usage.tokens }]).map((p) => (
          <span key={p.id} data-part={p.id} style={{ width: `${(p.tokens / usage.contextWindow) * 100}%` }} />
        ))}
      </div>
      <dl className="sv-context__list">
        {parts.map((p) => (
          <div key={p.id}>
            <dt>
              <i data-part={p.id} aria-hidden="true" />
              {p.label}
            </dt>
            <dd>{fmtTokens(p.tokens)}</dd>
          </div>
        ))}
      </dl>
      {usage.cachedTokens !== undefined || compaction || usage.resultsLeftOut ? (
        <dl className="sv-context__list sv-context__list--more">
          {usage.cachedTokens !== undefined ? (
            <div>
              <dt>Reused from the server’s cache</dt>
              <dd>
                {fmtTokens(usage.cachedTokens)} · {share(usage.cachedTokens, usage.tokens)}%
              </dd>
            </div>
          ) : null}
          {compaction ? (
            <div>
              <dt>Summarized so far</dt>
              <dd>
                <button
                  type="button"
                  className="sv-link-btn"
                  title="Show the summary"
                  onClick={() => {
                    onClose(false);
                    showSummary();
                  }}
                >
                  {compaction.summarizedCount} message{compaction.summarizedCount === 1 ? '' : 's'}
                </button>
              </dd>
            </div>
          ) : null}
          {usage.resultsLeftOut ? (
            <div title="The oldest tool results, left out of the last request to make room">
              <dt>Tool results left out</dt>
              <dd>{usage.resultsLeftOut}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      <p className="sv-context__note">{whenSummarized(app)}</p>
      <div className="sv-context__actions">
        <Button
          disabled={running}
          title={running ? 'Available when Sovran has finished' : 'Summarize older messages to free context'}
          onClick={() => {
            onClose(true);
            post({ type: 'compact' });
          }}
        >
          Summarize now
        </Button>
        <Button
          onClick={() => {
            onClose(false);
            post({ type: 'newSession' });
          }}
        >
          New chat
        </Button>
      </div>
    </div>
  );
}
