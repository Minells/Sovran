import { createContext, useContext } from 'react';
import type { FeatureResult } from '../../../src/shared/features';
import type { AppState, DirectoryListingView, FileSuggestionView, HostMessage, ProviderTestResult, SessionMessage } from '../../../src/shared/protocol';

export interface Notice {
  id: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

export interface UiState {
  app: AppState | null;
  notices: Notice[];
  toolOutputs: Record<string, string>;
  providerTests: Record<string, ProviderTestResult & { requestId: string }>;
  /** The last "Check features" of each provider. */
  providerFeatures: Record<string, { modelId: string; results: FeatureResult[]; running: boolean; error?: string }>;
  focusToken: number;
  focusText?: string;
  /** Text the host gave back, until the composer takes it. */
  returnedText: string;
  fileSuggestions: { requestId: string; items: FileSuggestionView[] } | null;
  /** Latest folder listing for the attach menu, matched to its request. */
  directoryListing: { requestId: string; listing: DirectoryListingView } | null;
  /** Provider ids the host assigned to `saveProvider` requests, by request id (guided setup). */
  savedProviders: Record<string, string>;
  /** True while the guided setup is open, so it stays on screen after its provider is saved. */
  setupActive: boolean;
}

export type UiAction = HostMessage | { type: 'dismissNotice'; id: string } | { type: 'setup'; active: boolean } | { type: 'returnTaken' };

export const initialUiState: UiState = {
  app: null,
  notices: [],
  toolOutputs: {},
  providerTests: {},
  providerFeatures: {},
  focusToken: 0,
  returnedText: '',
  fileSuggestions: null,
  directoryListing: null,
  savedProviders: {},
  setupActive: false,
};

const MAX_OUTPUT = 60_000;

function updateMessages(state: UiState, sessionId: string, fn: (messages: SessionMessage[]) => SessionMessage[]): UiState {
  const app = state.app;
  if (!app?.session || app.session.id !== sessionId) return state;
  return { ...state, app: { ...app, session: { ...app.session, messages: fn(app.session.messages) } } };
}

export function reducer(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case 'state':
      return {
        ...state,
        app: action.state,
        toolOutputs: state.app?.session?.id === action.state.session?.id ? state.toolOutputs : {},
      };
    case 'patch': {
      if (!state.app) return state;
      const sessionChanged = action.patch.session && action.patch.session.id !== state.app.session?.id;
      return { ...state, app: { ...state.app, ...action.patch }, toolOutputs: sessionChanged ? {} : state.toolOutputs };
    }
    case 'messageUpsert':
      return updateMessages(state, action.sessionId, (msgs) => {
        const i = msgs.findIndex((m) => m.id === action.message.id);
        if (i === -1) return [...msgs, action.message];
        const next = msgs.slice();
        next[i] = action.message;
        return next;
      });
    case 'messageRemoved':
      return updateMessages(state, action.sessionId, (msgs) => msgs.filter((m) => m.id !== action.messageId));
    case 'messageDelta':
      return updateMessages(state, action.sessionId, (msgs) =>
        msgs.map((m) => {
          if (m.id !== action.messageId || m.role !== 'assistant') return m;
          return action.field === 'content' ? { ...m, content: m.content + action.text } : { ...m, reasoning: (m.reasoning ?? '') + action.text };
        }),
      );
    case 'toolOutput': {
      if (state.app?.session?.id !== action.sessionId) return state;
      const prev = state.toolOutputs[action.callId] ?? '';
      const next = (prev + action.chunk).slice(-MAX_OUTPUT);
      return { ...state, toolOutputs: { ...state.toolOutputs, [action.callId]: next } };
    }
    case 'notice': {
      const notices = [...state.notices.filter((n) => n.message !== action.message), { id: action.id, level: action.level, message: action.message }];
      return { ...state, notices: notices.slice(-3) };
    }
    case 'dismissNotice':
      return { ...state, notices: state.notices.filter((n) => n.id !== action.id) };
    case 'providerTest':
      return { ...state, providerTests: { ...state.providerTests, [action.providerId]: { ...action.result, requestId: action.requestId } } };
    case 'providerFeatures': {
      const { type: _type, providerId, ...check } = action;
      return { ...state, providerFeatures: { ...state.providerFeatures, [providerId]: check } };
    }
    case 'providerSaved':
      return { ...state, savedProviders: { ...state.savedProviders, [action.requestId]: action.providerId } };
    case 'setup':
      return state.setupActive === action.active ? state : { ...state, setupActive: action.active };
    case 'focusComposer':
      return { ...state, focusToken: state.focusToken + 1, focusText: action.text };
    case 'returnText':
      return { ...state, returnedText: [state.returnedText, action.text].filter(Boolean).join('\n\n') };
    case 'returnTaken':
      return { ...state, returnedText: '' };
    case 'fileSuggestions':
      return { ...state, fileSuggestions: { requestId: action.requestId, items: action.items } };
    case 'directoryListing':
      return { ...state, directoryListing: { requestId: action.requestId, listing: action.listing } };
    default:
      return state;
  }
}

export interface StoreValue {
  state: UiState;
  app: AppState;
  dispatch: (a: UiAction) => void;
}

export const StoreContext = createContext<StoreValue | null>(null);

export function useStore(): StoreValue {
  const v = useContext(StoreContext);
  if (!v) throw new Error('StoreContext missing');
  return v;
}
