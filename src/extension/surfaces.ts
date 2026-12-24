import type * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { Session } from '../core/sessions/model';
import type { AppState, HostMessage, SurfaceKind, View } from '../shared/protocol';
import type { AttachedFile } from './attachments';

/** The id of the Activity Bar view's surface. */
export const SIDEBAR = 'sidebar';

/** Streamed text and command output are batched for this long before they go to the webview. */
const DELTA_FLUSH_MS = 40;
/**
 * The webview draws the whole reply again for each batch, which takes longer as the reply grows (about 3 ms per 1,000
 * characters): longer replies are sent in larger batches, so that it always has time left for the user.
 */
const MAX_DELTA_FLUSH_MS = 250;
const flushDelay = (chars: number) => Math.min(MAX_DELTA_FLUSH_MS, Math.max(DELTA_FLUSH_MS, chars / 100));

type MessageDelta = Extract<HostMessage, { type: 'messageDelta' }>;
type ToolOutput = Extract<HostMessage, { type: 'toolOutput' }>;

/** What the controller needs from an editor tab that shows a chat. */
export interface PanelHost {
  reveal(): void;
  setTitle(title: string): void;
  /** Whether the tab is the active editor (VS Code then reports no active text editor). */
  readonly active: boolean;
  /** Whether the tab is on screen (not behind another tab in its group). */
  readonly visible: boolean;
  readonly viewColumn: vscode.ViewColumn | undefined;
}

/**
 * A webview that shows Sovran: the Activity Bar view ("sidebar") or a chat in an editor tab ("panel"). Each has its own
 * chat, screen and composer context; providers, settings, modes and the chat list are shared by all of them.
 */
export interface Surface {
  readonly id: string;
  readonly kind: SurfaceKind;
  /** Undefined while the webview is not resolved (the view is collapsed, or a tab is restoring). */
  post: ((m: HostMessage) => void) | undefined;
  session: Session;
  /** Panels always show the chat; lists and settings open in the sidebar. */
  view: View;
  attachments: AttachedFile[];
  includeEditor: boolean;
  panel?: PanelHost;
  /** Whether the Activity Bar view is on screen; its webview stays connected, but unloaded, while it is hidden. */
  visible?: () => boolean;
}

/**
 * The surfaces Sovran shows, the one the user worked in last, and the messages they are sent: to all of them, to one,
 * or to the one showing a chat. Streamed text and command output are batched (see DELTA_FLUSH_MS).
 */
export class SurfaceHub {
  private readonly surfaces = new Map<string, Surface>();
  private lastFocused: string = SIDEBAR;
  private readonly deltas = new Map<string, MessageDelta>();
  private readonly outputs = new Map<string, ToolOutput>();
  /** The reply each chat is streaming, and its length so far. */
  private readonly streamed = new Map<string, { messageId: string; chars: number }>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly sidebar: Surface) {
    this.surfaces.set(SIDEBAR, sidebar);
  }

  get(id: string): Surface | undefined {
    return this.surfaces.get(id);
  }

  values(): IterableIterator<Surface> {
    return this.surfaces.values();
  }

  /** Registers an editor tab; it is the surface the user works in now. */
  add(surface: Surface) {
    this.surfaces.set(surface.id, surface);
    this.lastFocused = surface.id;
  }

  /** Forgets an editor tab; when it was the last one used, commands go to the sidebar again. */
  remove(id: string) {
    this.surfaces.delete(id);
    if (this.lastFocused === id) this.lastFocused = SIDEBAR;
  }

  /** A surface received focus, or the user worked in it. */
  focused(id: string) {
    if (this.surfaces.has(id)) this.lastFocused = id;
  }

  /** The surface that commands without one of their own act on: the last one used that still exists. */
  target(): Surface {
    return this.surfaces.get(this.lastFocused) ?? this.sidebar;
  }

  /** The surface showing `sessionId`, other than `except`. */
  surfaceFor(sessionId: string, except?: Surface): Surface | undefined {
    for (const s of this.surfaces.values()) if (s !== except && s.session.id === sessionId) return s;
    return undefined;
  }

  /** Sends to every surface: state they all share (providers, settings, modes, the chat list). */
  send(m: HostMessage) {
    for (const s of this.surfaces.values()) s.post?.(m);
  }

  sendTo(surface: Surface, m: HostMessage) {
    surface.post?.(m);
  }

  /** Sends to the surface showing the chat, if any (a chat runs on while its tab is closed). */
  sendToSession(sessionId: string, m: HostMessage) {
    const s = this.surfaceFor(sessionId);
    if (s) this.sendTo(s, m);
  }

  patch(p: Partial<AppState>) {
    this.send({ type: 'patch', patch: p });
  }

  patchSurface(surface: Surface, p: Partial<AppState>) {
    this.sendTo(surface, { type: 'patch', patch: p });
  }

  patchSession(sessionId: string, p: Partial<AppState>) {
    this.sendToSession(sessionId, { type: 'patch', patch: p });
  }

  /** Shows a notice in `to`, or in every surface when it concerns them all (providers, settings, the config file). */
  notice(level: 'info' | 'warning' | 'error', message: string, to?: Surface) {
    const m: HostMessage = { type: 'notice', id: randomUUID(), level, message };
    if (to) this.sendTo(to, m);
    else this.send(m);
  }

  /** Streamed text of a message, joined with what is still waiting to be sent. */
  queueDelta(sessionId: string, messageId: string, field: MessageDelta['field'], text: string) {
    const key = `${messageId}:${field}`;
    const prev = this.deltas.get(key);
    if (prev) prev.text += text;
    else
      this.deltas.set(key, {
        type: 'messageDelta',
        sessionId,
        messageId,
        field,
        text,
      });
    // Reasoning is plain text, which is cheap to draw.
    if (field === 'reasoning') return this.scheduleFlush();
    const reply = this.streamed.get(sessionId);
    const chars = (reply?.messageId === messageId ? reply.chars : 0) + text.length;
    this.streamed.set(sessionId, { messageId, chars });
    this.scheduleFlush(flushDelay(chars));
  }

  /** Output of a running command, joined with what is still waiting to be sent. */
  queueOutput(sessionId: string, callId: string, chunk: string) {
    const prev = this.outputs.get(callId);
    if (prev) prev.chunk += chunk;
    else
      this.outputs.set(callId, {
        type: 'toolOutput',
        sessionId,
        callId,
        chunk,
      });
    this.scheduleFlush();
  }

  /** Sends the batched text and output now: before anything that must arrive after them. */
  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const d of this.deltas.values()) this.sendToSession(d.sessionId, d);
    for (const o of this.outputs.values()) this.sendToSession(o.sessionId, o);
    this.deltas.clear();
    this.outputs.clear();
  }

  dispose() {
    clearTimeout(this.flushTimer);
  }

  private scheduleFlush(delay = DELTA_FLUSH_MS) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), delay);
  }
}
