import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../../src/core/sessions/model';
import type { HostMessage } from '../../src/shared/protocol';
import { SIDEBAR, SurfaceHub, type Surface } from '../../src/extension/surfaces';

const session = (id: string): Session => ({
  id,
  title: id,
  createdAt: 0,
  updatedAt: 0,
  mode: 'act',
  messages: [],
});

const surface = (id: string, sessionId: string, inbox: HostMessage[]): Surface => ({
  id,
  kind: id === SIDEBAR ? 'sidebar' : 'panel',
  post: (m) => inbox.push(m),
  session: session(sessionId),
  view: 'chat',
  attachments: [],
  includeEditor: true,
});

describe('SurfaceHub', () => {
  afterEach(() => vi.useRealTimers());

  it('sends commands to the last surface used, and to the sidebar once that one is gone', () => {
    const hub = new SurfaceHub(surface(SIDEBAR, 's1', []));
    const tab = surface('tab1', 's2', []);
    hub.add(tab);
    expect(hub.target()).toBe(tab);
    hub.focused(SIDEBAR);
    expect(hub.target()).toBe(hub.sidebar);
    hub.focused('tab1');
    hub.remove('tab1');
    expect(hub.target()).toBe(hub.sidebar);
    hub.focused('tab1');
    expect(hub.target()).toBe(hub.sidebar);
  });

  it('sends a chat message only to the surface showing that chat', () => {
    const side: HostMessage[] = [];
    const tabbed: HostMessage[] = [];
    const hub = new SurfaceHub(surface(SIDEBAR, 's1', side));
    hub.add(surface('tab1', 's2', tabbed));
    hub.patchSession('s2', { mode: 'plan' });
    hub.patchSession('closed', { mode: 'plan' });
    hub.notice('info', 'everyone');
    expect(side.map((m) => m.type)).toEqual(['notice']);
    expect(tabbed.map((m) => m.type)).toEqual(['patch', 'notice']);
  });

  it('sends a long reply in larger batches, and starts again with the next reply', () => {
    vi.useFakeTimers();
    const inbox: HostMessage[] = [];
    const hub = new SurfaceHub(surface(SIDEBAR, 's1', inbox));
    const arrivesAfter = (messageId: string, chars: number) => {
      inbox.length = 0;
      hub.queueDelta('s1', messageId, 'content', 'x'.repeat(chars));
      let ms = 0;
      while (!inbox.length) vi.advanceTimersByTime((ms += 10) && 10);
      return ms;
    };
    expect(arrivesAfter('m1', 2_000)).toBe(40);
    expect(arrivesAfter('m1', 8_000)).toBe(100);
    expect(arrivesAfter('m1', 90_000)).toBe(250);
    expect(arrivesAfter('m2', 10)).toBe(40);
    // What must arrive after the text sends it at once.
    inbox.length = 0;
    hub.queueDelta('s1', 'm1', 'content', 'y'.repeat(90_000));
    hub.flush();
    expect(inbox).toHaveLength(1);
  });

  it('joins streamed text and output, and sends them after the batching delay or on flush', () => {
    vi.useFakeTimers();
    const inbox: HostMessage[] = [];
    const hub = new SurfaceHub(surface(SIDEBAR, 's1', inbox));
    hub.queueDelta('s1', 'm1', 'content', 'Hel');
    hub.queueDelta('s1', 'm1', 'content', 'lo');
    hub.queueOutput('s1', 'c1', 'out');
    expect(inbox).toEqual([]);
    vi.runAllTimers();
    expect(inbox).toEqual([
      { type: 'messageDelta', sessionId: 's1', messageId: 'm1', field: 'content', text: 'Hello' },
      { type: 'toolOutput', sessionId: 's1', callId: 'c1', chunk: 'out' },
    ]);
    hub.queueDelta('s1', 'm1', 'reasoning', 'x');
    hub.flush();
    expect(inbox).toHaveLength(3);
    vi.runAllTimers();
    expect(inbox).toHaveLength(3);
  });
});
