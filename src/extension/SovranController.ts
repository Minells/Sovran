import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentRunner } from '../core/agent/agentRunner';
import { neutralizeClosingTags } from '../core/agent/promptedTools';
import {
  CheckpointRecorder,
  mergeSnapshots,
  planRestore,
  restoreFiles,
  type Checkpoint,
  type CheckpointRepository,
  type FileSnapshot,
} from '../core/checkpoints/checkpoints';
import { TaskChanges } from '../core/checkpoints/taskChanges';
import { expandCommand, mergeCommands, parseSlash, type SlashCommand } from '../core/commands/slashCommands';
import { planCompaction } from '../core/context/compaction';
import {
  configFileTemplate,
  mergeProviders,
  parseConfigFile,
  sameProviders,
  updateConfigText,
  type FileConfig,
  type ModelChoiceKey,
} from '../core/config/configFile';
import type { AgentEvent } from '../core/agent/events';
import type { AgentMode, ApprovalMode, SessionGrants } from '../core/permissions/policy';
import { TOOL_GROUP_LABELS, normalizeExcludedGroups } from '../core/tools/groups';
import { CORE_UNIT, unitOf } from '../core/tools/loading';
import type { RoutingHints } from '../core/tools/routing';
import { estimateTokens } from '../core/context/contextManager';
import { isProtectedPath } from '../core/permissions/policy';
import type { ApprovalPort, DocumentConverterPort, ImageStorePort, WorkspacePort } from '../core/ports';
import { capabilityKey, type CapabilityStore } from '../core/providers/capabilities';
import { ProviderError, errorFromException } from '../core/providers/errors';
import { OpenAICompatibleProvider } from '../core/providers/openaiCompatible';
import { parseModelReference, resolveInfillModel, selectActModel } from '../core/providers/modelSelection';
import { normalizeApiKey, probeConnection } from '../core/providers/connection';
import { effectiveLimits, type ModelInfo, type ServerLimits } from '../core/providers/limits';
import { knownContextWindow, scaleAgentSettings } from '../core/context/scaling';
import type { ModelConfig, ProviderConfig } from '../core/providers/types';
import { policyPaths, resolveAndVerify, resolveWorkspacePath } from '../core/security/paths';
import {
  DEFAULT_TITLE,
  deriveTitle,
  messagesForModel,
  repairInterruptedSession,
  type Session,
  type SessionRepository,
  type SessionSummary,
  type UserMessage,
} from '../core/sessions/model';
import { generateTitle } from '../core/sessions/titles';
import { canResume, taskFacts, type TaskAction } from '../core/sessions/task';
import { redact } from '../core/security/redact';
import { createBuiltinRegistry } from '../core/tools/builtin';
import type { WebFetchPort } from '../core/web/types';
import type {
  AppState,
  ConfigFileView,
  EditorContextView,
  HostMessage,
  LiveSessionView,
  ProviderInput,
  ProviderTestResult,
  ProviderView,
  RunView,
  SelectedModel,
  SettingUpdate,
  SurfaceKind,
  View,
  WebviewMessage,
} from '../shared/protocol';
import { endpointLocation } from '../shared/endpoints';
import type { DiffPresenter } from './adapters/DiffPresenter';
import type { CommandLoader, FileIndex } from './workspaceServices';
import type { NodeProcessRunner } from './adapters/NodeProcessRunner';
import type { VscodeWorkspace } from './adapters/VscodeWorkspace';
import { excludesWorkspaceFile } from './workspaceFilePolicy';
import {
  addAllowedCommand,
  readDefaultModel,
  readAutocompleteModel,
  readPlanModel,
  readConfigFileEnabled,
  readProviders,
  readSettings,
  readSettingsView,
  readTitleModel,
  writeConfigFileEnabled,
  writeAutocompleteModel,
  writeDefaultModel,
  writeNativeToolOverride,
  writePlanModel,
  writeProviders,
  writeSetting,
  writeTitleModel,
  type HostSettings,
} from './config';
import { ConfigFileBusyError, type ConfigFileHost } from './configFileHost';
import { exportChat } from './exportChat';
import { ApprovalCoordinator } from './approvals';
import { AttachmentService, type AttachedFile, type AttachmentTarget } from './attachments';
import type { McpHost } from './mcpHost';
import type { HostLogger, ProviderSecrets, SovranStatusBar } from './services';

const DELTA_FLUSH_MS = 40;

export interface ControllerDeps {
  web?: WebFetchPort;
  logger: HostLogger;
  secrets: ProviderSecrets;
  diff: DiffPresenter;
  workspace: VscodeWorkspace;
  process: NodeProcessRunner;
  capabilities: CapabilityStore;
  statusBar: SovranStatusBar;
  repo: SessionRepository;
  checkpoints: CheckpointRepository;
  fileIndex: FileIndex;
  commandLoader: CommandLoader;
  configFile: ConfigFileHost;
  /** Converts PDF, Office and OpenDocument attachments to Markdown, isolated from the extension host. */
  documents: DocumentConverterPort;
  /** Keeps the images sent in chats (on disk, or in memory when chats are not persisted). */
  images: ImageStorePort;
  /** MCP servers: their tools join the agent's, and the Settings view manages them. Absent, Sovran has no MCP. */
  mcp?: McpHost;
  /** Shows the Activity Bar view. */
  reveal: () => Promise<void>;
  /**
   * Opens an editor tab showing `sessionId` (a new chat when undefined), titled `title` from the start so the tab never
   * shows a placeholder. It registers itself with `addPanel`.
   */
  openPanel?: (sessionId: string | undefined, title: string) => Promise<void>;
}

interface ActiveRun {
  sessionId: string;
  abort: AbortController;
  view: RunView;
}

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
interface Surface {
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
}

const SIDEBAR = 'sidebar';
/** Editor tab titles longer than this are shortened; the full title is in the chat header. */
const MAX_TAB_TITLE = 40;

const APPROVAL_LABEL: Record<ApprovalMode, string> = { ask: 'Ask', edits: 'Auto-edit', auto: 'Auto' };

const newSession = (mode: AgentMode): Session => {
  const now = Date.now();
  return { id: randomUUID(), title: DEFAULT_TITLE, createdAt: now, updatedAt: now, mode, messages: [] };
};

/**
 * Host-side authority: owns sessions, runs, approvals and provider configuration, and projects
 * them to the webviews (surfaces) as AppState snapshots plus incremental messages.
 *
 * Several surfaces can be open at once: the Activity Bar view and any number of chats in editor tabs. Each shows one
 * chat; a chat is shown by at most one surface. Each chat can have its own run, so chats in different tabs work in
 * parallel. Messages about a chat go to the surface that shows it; shared state goes to every surface.
 */
export class SovranController implements vscode.Disposable {
  private settings: HostSettings = readSettings();
  /** Providers in use: Settings' (which mirror the config file while it is synced). */
  private providers: ProviderConfig[] = [];
  /** Providers from `sovran.providers`, the store the UI writes to. */
  private settingsProviders: ProviderConfig[] = [];
  /** Providers from the last valid version of the config file. */
  private fileProviders: ProviderConfig[] = [];
  /** The config file is enabled, exists and was valid once: it and Settings mirror each other. */
  private syncing = false;
  /** Settings could not be updated from the file (for example settings.json has errors): use the file's providers. */
  private settingsStale = false;
  /** `providerId|baseUrl` whose model limits were already read in this session. */
  private readonly limitsChecked = new Set<string>();
  private configFileView: ConfigFileView = { path: '', state: 'missing', providers: 0, problems: [] };
  /** In-flight title requests, aborted on dispose. */
  private readonly titleRequests = new Set<AbortController>();
  /** Config file loads and writes run one after the other (a save and a Settings change must not interleave). */
  private configQueue: Promise<void> = Promise.resolve();
  private keyStatus = new Map<string, boolean>();
  private selected: SelectedModel | null = null;
  private planModel: SelectedModel | null = null;
  private titleModel: SelectedModel | null = null;
  private commands: SlashCommand[] = mergeCommands([]);
  private mode: AgentMode = 'act';
  /** Approval mode for this window. Starts from `sovran.approvals.mode`; the composer and Settings change it. */
  private approvalMode: ApprovalMode = 'ask';
  /** Whether the user confirmed the Auto-mode warning in this window. */
  private autoConfirmed = false;
  private sessions: SessionSummary[] = [];
  private readonly loaded = new Map<string, Session>();
  /** Chats deleted in this window: a run still winding down must not save them back. */
  private readonly deleted = new Set<string>();
  /** The Activity Bar view. It always exists; its webview comes and goes with the view. */
  private readonly sidebar: Surface;
  /** The sidebar first, then editor tabs in the order they were opened. */
  private readonly surfaces = new Map<string, Surface>();
  /** The surface the user worked in last: commands without a surface of their own (Ask About Selection) go there. */
  private lastFocused: string = SIDEBAR;
  /** Runs in progress, by session id. Each chat runs on its own, so chats in different tabs work in parallel. */
  private readonly runs = new Map<string, ActiveRun>();
  private readonly approvals: ApprovalCoordinator;
  /** Files, documents and images for the next message of each surface. */
  private readonly attachments: AttachmentService;
  private editor: EditorContextView | null = null;
  /** The last focused text editor: a chat in an editor tab is the active editor, but the code beside it still counts. */
  private lastTextEditor: vscode.TextEditor | undefined;
  private readonly grants = new Map<string, SessionGrants>();
  private readonly registry = createBuiltinRegistry();
  private readonly deltas = new Map<string, Extract<HostMessage, { type: 'messageDelta' }>>();
  private readonly outputs = new Map<string, Extract<HostMessage, { type: 'toolOutput' }>>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** Debounced saves, per session: chats running in parallel must not cancel each other's save. */
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private editorTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: ControllerDeps) {
    this.approvals = new ApprovalCoordinator(
      {
        changed: (sessionId) => {
          this.patchSession(sessionId, { approvals: this.approvals.viewsFor(sessionId) });
          this.liveSessionsChanged();
        },
        visible: (sessionId) => {
          const shown = this.surfaceFor(sessionId);
          return !!shown?.post && !(shown.panel && !shown.panel.visible);
        },
        reveal: (sessionId) => {
          const s = this.surfaceFor(sessionId);
          void (s ? this.revealSurface(s) : this.openInEditor(sessionId));
        },
        editorColumn: (sessionId) => this.editorColumn(this.surfaceFor(sessionId)),
        activeSessionId: () => this.target().session.id,
        openDiffOnProposal: () => this.settings.openDiffOnProposal,
        allowCommand: async (entry, sessionId) => {
          await addAllowedCommand(entry);
          this.settings = readSettings(); // the running agent reads the policy live, so the next command benefits
          this.notice(
            'info',
            `Commands starting with "${entry}" now run without asking. Manage the list in Settings.`,
            this.surfaceFor(sessionId),
          );
        },
        allowMcpTool: async (serverId, tool, sessionId) => {
          await this.deps.mcp?.allowTool(serverId, tool).catch((e: unknown) => {
            this.notice(
              'error',
              `Could not save "always allow" for ${tool}: ${e instanceof Error ? e.message : String(e)}`,
              this.surfaceFor(sessionId),
            );
          });
        },
      },
      this.deps.diff,
      this.deps.logger,
    );
    this.attachments = new AttachmentService(deps, {
      textEditor: () => this.textEditor(),
      editorBlock: (uri, rel) => this.editorBlock(uri, rel),
      protectedPaths: () => this.settings.agent.policy.protectedPaths,
      nextRunWindow: () => this.nextRunWindow(),
      chosenModel: () => {
        const sel = this.effectiveModel();
        const model = sel
          ? this.providers.find((p) => p.id === sel.providerId)?.models?.find((m) => m.id === sel.modelId)
          : undefined;
        return sel && model ? { providerId: sel.providerId, model } : undefined;
      },
    });
    if (deps.mcp) this.registry.addSource(deps.mcp.hub);
    this.sidebar = this.createSurface(SIDEBAR, 'sidebar', newSession('act'));
    this.surfaces.set(SIDEBAR, this.sidebar);
    this.loaded.set(this.sidebar.session.id, this.sidebar.session);
  }

  private createSurface(id: string, kind: SurfaceKind, session: Session, panel?: PanelHost): Surface {
    return {
      id,
      kind,
      post: undefined,
      session,
      view: 'chat',
      attachments: [],
      includeEditor: this.settings.includeActiveEditor,
      panel,
    };
  }

  // ------------------------------------------------------------------ lifecycle

  async init() {
    this.sidebar.includeEditor = this.settings.includeActiveEditor;
    this.approvalMode = this.settings.agent.policy.approvalMode;
    // Choosing Auto as the start-up default in settings is itself the informed choice.
    this.autoConfirmed = this.approvalMode === 'auto';
    this.configFileView.path = this.deps.configFile.displayPath;
    await this.reloadProviders();
    await this.reloadConfigFile('startup');
    this.selected = this.validSelection(parseModelReference(readDefaultModel()));
    this.planModel = this.parseModelRef(readPlanModel());
    this.titleModel = this.parseModelRef(readTitleModel());
    this.commands = await this.deps.commandLoader.load().catch(() => mergeCommands([]));
    if (!vscode.workspace.isTrusted) this.mode = 'plan';
    this.sidebar.session.mode = this.mode;
    this.sessions = await this.deps.repo.list().catch(() => []);
    this.updateEditorContext();
    this.updateStatusBar();

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleEditorUpdate()),
      vscode.window.onDidChangeTextEditorSelection(() => this.scheduleEditorUpdate()),
      vscode.workspace.onDidGrantWorkspaceTrust(async () => {
        this.commands = await this.deps.commandLoader.load();
        this.patch({ workspace: this.workspaceView(), commands: this.commandViews() });
        this.refreshTools();
      }),
      this.deps.commandLoader.onDidChange(async () => {
        this.commands = await this.deps.commandLoader.load();
        this.patch({ commands: this.commandViews() });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.patch({ workspace: this.workspaceView() })),
      ...(this.deps.mcp
        ? [
            this.deps.mcp.onDidChange(() => {
              this.patch({ mcp: this.mcpView() });
              this.refreshTools();
            }),
          ]
        : []),
      this.deps.configFile.onDidChange(() => void this.reloadConfigFile('change')),
      vscode.workspace.onDidChangeConfiguration(async (e) => {
        if (!e.affectsConfiguration('sovran')) return;
        this.settings = readSettings();
        await this.reloadProviders();
        if (e.affectsConfiguration('sovran.configFile.enabled'))
          void this.reloadConfigFile(readConfigFileEnabled() ? 'enable' : 'startup');
        // Providers or model choices changed in Settings (the panel, the composer or settings.json): mirror them.
        else if (this.syncing) void this.queueConfig(() => this.pushSettingsToFile());
        this.selected = this.validSelection(
          e.affectsConfiguration('sovran.defaultModel') ? parseModelReference(readDefaultModel()) : this.selected,
        );
        this.planModel = this.parseModelRef(readPlanModel());
        this.titleModel = this.parseModelRef(readTitleModel());
        this.updateStatusBar();
        this.updateEditorContext();
        // `sovran.sessions.persist` decides where chats are kept, so the history may now be another list.
        this.sessions = await this.deps.repo.list().catch(() => this.sessions);
        this.patch({
          sessions: this.sessions,
          providers: this.providerViews(),
          selected: this.selected,
          planModel: this.planModel,
          titleModel: this.titleModel,
          autocompleteModel: readAutocompleteModel(),
          settings: readSettingsView(this.settings),
        });
        this.patchContexts();
        this.refreshTools();
      }),
    );
  }

  // ------------------------------------------------------------------ surfaces

  /** Connects the Activity Bar view's webview. */
  attach(post: (m: HostMessage) => void) {
    this.sidebar.post = post;
  }

  detach() {
    this.sidebar.post = undefined;
  }

  /**
   * Registers an editor tab. It shows `sessionId` when that chat exists (a restored tab, or "Open in Editor"), else a
   * new chat. A chat shown by another surface moves here, so every chat has one place. Call before the webview loads.
   */
  async addPanel(
    id: string,
    post: (m: HostMessage) => void,
    panel: PanelHost,
    sessionId?: string,
  ): Promise<void> {
    const session = (sessionId && (await this.loadSession(sessionId))) || this.blankSession();
    const surface = this.createSurface(id, 'panel', session, panel);
    surface.post = post;
    this.surfaces.set(id, surface);
    this.lastFocused = id;
    const previous = this.surfaceFor(session.id, surface);
    if (previous) this.showSession(previous, this.blankSession());
    panel.setTitle(this.tabTitle(session));
    this.liveSessionsChanged();
  }

  /** The editor tab was closed. A run in its chat continues; if it needs approval, Sovran offers to reopen the chat. */
  removePanel(id: string) {
    const surface = this.surfaces.get(id);
    if (!surface || surface.kind !== 'panel') return;
    this.surfaces.delete(id);
    if (this.lastFocused === id) this.lastFocused = SIDEBAR;
    this.forget(surface.session);
    this.liveSessionsChanged();
  }

  /** A surface received focus (its webview reported it, or its editor tab became active). */
  surfaceFocused(id: string) {
    if (this.surfaces.has(id)) this.lastFocused = id;
  }

  /** The surface that commands without one of their own act on: the last one used that still exists. */
  private target(): Surface {
    return this.surfaces.get(this.lastFocused) ?? this.sidebar;
  }

  /** The surface showing `sessionId`, other than `except`. */
  private surfaceFor(sessionId: string, except?: Surface): Surface | undefined {
    for (const s of this.surfaces.values()) if (s !== except && s.session.id === sessionId) return s;
    return undefined;
  }

  private async revealSurface(s: Surface) {
    if (s.panel) s.panel.reveal();
    else await this.deps.reveal();
  }

  private blankSession(): Session {
    const s = newSession(this.mode);
    this.loaded.set(s.id, s);
    return s;
  }

  private async loadSession(id: string): Promise<Session | undefined> {
    const cached = this.loaded.get(id);
    if (cached) return cached;
    const stored = await this.deps.repo.load(id).catch(() => undefined);
    if (!stored) return undefined;
    const s = repairInterruptedSession(stored, Date.now());
    this.loaded.set(id, s);
    return s;
  }

  /** Drops an empty chat nobody shows any more from memory (it was never saved). */
  private forget(session: Session) {
    if (session.messages.length === 0 && !this.surfaceFor(session.id) && !this.runs.has(session.id))
      this.loaded.delete(session.id);
  }

  /** Shows `session` in `surface` and sends the surface a full snapshot. */
  private showSession(surface: Surface, session: Session) {
    const previous = surface.session;
    surface.session = session;
    surface.view = 'chat';
    if (previous !== session) this.forget(previous);
    surface.panel?.setTitle(this.tabTitle(session));
    this.sendState(surface);
    this.liveSessionsChanged();
  }

  /**
   * A full snapshot. Pending text deltas go out first: the snapshot already contains their text, and a delta arriving
   * after it would add the text twice.
   */
  private sendState(surface: Surface) {
    this.flush();
    this.sendTo(surface, { type: 'state', state: this.snapshot(surface) });
  }

  private tabTitle(session: Session): string {
    return this.titleForTab(session.title);
  }

  private titleForTab(t: string): string {
    return t.length > MAX_TAB_TITLE ? `${t.slice(0, MAX_TAB_TITLE - 1).trimEnd()}…` : t;
  }

  /** Sends the chat's header (title and messages) to the surface showing it and renames its editor tab. */
  private sessionChanged(session: Session) {
    const surface = this.surfaceFor(session.id);
    if (!surface) return;
    this.patchSurface(surface, {
      session: { id: session.id, title: session.title, messages: session.messages },
    });
    surface.panel?.setTitle(this.tabTitle(session));
  }

  /** Opens a chat in an editor tab, or focuses the tab that already shows it. Without an id, a new chat. */
  async openInEditor(sessionId?: string) {
    if (!this.deps.openPanel) return;
    const shown = sessionId ? this.surfaceFor(sessionId) : undefined;
    if (shown?.panel) return shown.panel.reveal();
    // The chat may not be loaded yet (opened from the list): its summary has the title.
    const title =
      (sessionId &&
        (this.loaded.get(sessionId)?.title ?? this.sessions.find((s) => s.id === sessionId)?.title)) ||
      DEFAULT_TITLE;
    await this.deps.openPanel(sessionId, this.titleForTab(title));
  }

  /**
   * "Open Chat in Editor" in the view: the view's chat moves to an editor tab and the view starts a new chat. An empty
   * chat has nothing to move, so a new chat opens in the editor instead.
   */
  async moveSidebarToEditor() {
    const session = this.sidebar.session;
    await this.openInEditor(session.messages.length ? session.id : undefined);
  }

  dispose() {
    for (const run of this.runs.values()) run.abort.abort();
    for (const ac of this.titleRequests) ac.abort();
    for (const d of this.disposables) d.dispose();
    clearTimeout(this.flushTimer);
    for (const t of this.persistTimers.values()) clearTimeout(t);
    clearTimeout(this.editorTimer);
  }

  // ------------------------------------------------------------------ webview messages

  /** Handles a validated message from the webview of surface `from` (the Activity Bar view when omitted). */
  async handle(msg: WebviewMessage, from: string = SIDEBAR): Promise<void> {
    const surface = this.surfaces.get(from);
    if (!surface) return;
    // Anything but the start-up handshake means the user is working in this surface.
    if (msg.type !== 'ready') this.lastFocused = from;
    try {
      switch (msg.type) {
        case 'ready':
          return this.sendState(surface);
        case 'focused':
          return;
        case 'send':
          return await this.sendPrompt(surface, msg.text);
        case 'cancel':
          return this.cancel(surface.session.id);
        case 'approval':
          return await this.approvals.resolve(
            msg.id,
            { approved: msg.approved, grant: msg.grant, feedback: msg.feedback },
            msg.allowCommand,
            msg.allowTool,
          );
        case 'openApprovalDiff':
          return await this.approvals.showDiff(msg.id);
        case 'newSession':
          return this.newSession(surface);
        case 'openSession':
          return await this.openSession(surface, msg.id);
        case 'openSessionInEditor':
          return await this.openInEditor(msg.id);
        case 'renameSession':
          return await this.renameSession(msg.id, msg.title);
        case 'deleteSession':
          return await this.deleteSession(msg.id);
        case 'setMode':
          return this.setMode(msg.mode);
        case 'setToolGroup': {
          if (surface.session.id !== msg.sessionId) return;
          const session = surface.session;
          const excluded = normalizeExcludedGroups(session.excludedToolGroups);
          session.excludedToolGroups = msg.selected
            ? excluded.filter((id) => id !== msg.group)
            : [...new Set([...excluded, msg.group])];
          session.updatedAt = Date.now();
          this.schedulePersist(session);
          this.patchSurface(surface, this.toolsView(session));
          return;
        }
        case 'setApprovalMode':
          return await this.setApprovalMode(msg.mode);
        case 'pickModel':
          return await this.pickModel();
        case 'selectModel':
          return await this.selectModel({ providerId: msg.providerId, modelId: msg.modelId });
        case 'setModel':
          return await this.setModel(
            msg.role,
            msg.providerId && msg.modelId ? { providerId: msg.providerId, modelId: msg.modelId } : null,
          );
        case 'openConfigFile':
          return await this.openConfigFile();
        case 'reloadConfigFile':
          return await this.reloadConfigFile('change');
        case 'stopConfigFile':
          return await this.stopConfigFile();
        case 'useConfigFile':
          return await writeConfigFileEnabled(true); // onDidChangeConfiguration syncs, Settings winning the merge
        case 'addModels':
          return await this.addModels(msg.providerId, msg.modelIds, msg.select);
        case 'discoverModels':
          return await this.discoverAndPick();
        case 'updateSetting':
          return await this.updateSetting(msg.setting);
        case 'setNativeToolOverride':
          return await writeNativeToolOverride(msg.key, msg.name, msg.included);
        case 'showLogs':
          return this.deps.logger.show();
        case 'attachFiles':
          return await this.attachFiles(surface);
        case 'removeAttachment':
          surface.attachments = surface.attachments.filter((a) => a.id !== msg.id);
          return this.patchSurface(surface, { context: this.contextView(surface) });
        case 'setIncludeEditor':
          surface.includeEditor = msg.value;
          return this.patchSurface(surface, { context: this.contextView(surface) });
        case 'openFile':
          return await this.openFile(msg.path, msg.line, surface);
        case 'openExternal':
          return await this.openExternal(msg.url);
        case 'insertCode':
          return await this.insertCode(msg.code, surface);
        case 'setView':
          return await this.setView(surface, msg.view);
        case 'saveProvider':
          return await this.saveProvider(msg.provider, msg.requestId, surface);
        case 'deleteProvider':
          return await this.deleteProvider(msg.id);
        case 'testProvider':
          return await this.testProvider(msg.requestId, msg.providerId, surface);
        case 'setApiKey':
          return await this.promptApiKey(msg.providerId);
        case 'openSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'sovran');
          return;
        case 'saveMcpServer':
          return await this.deps.mcp?.save(msg.server);
        case 'addMcpIntegration':
          return await this.deps.mcp?.addIntegration(msg.integration, msg.profile);
        case 'installMcpIntegration':
          return await this.deps.mcp?.installIntegration(msg.integration);
        case 'installMcpPlaywrightBrowser':
          return await this.deps.mcp?.installPlaywrightBrowser(msg.id);
        case 'setMcpBrowserConnection':
          return await this.deps.mcp?.setBrowserConnection(msg.id, msg.connection, msg.endpoint, msg.browser);
        case 'launchMcpDebugChrome':
          return await this.deps.mcp?.launchDebugChrome(msg.id);
        case 'deleteMcpServer':
          return await this.deps.mcp?.remove(msg.id);
        case 'setMcpServerEnabled':
          return await this.deps.mcp?.setEnabled(msg.id, msg.enabled);
        case 'restartMcpServer':
          return await this.deps.mcp?.restart(msg.id);
        case 'setMcpToolPolicy':
          return await this.deps.mcp?.setToolPolicy(msg.id, msg.tool, msg.policy);
        case 'setMcpToken':
          return await this.deps.mcp?.promptToken(msg.id);
        case 'restoreCheckpoint':
          return await this.restoreCheckpoint(surface, msg.messageId);
        case 'retry':
          return await this.retry(surface);
        case 'resumeTask':
          return await this.resumeTask(surface, msg.messageId);
        case 'editMessage':
          return await this.editMessage(surface, msg.messageId, msg.text);
        case 'compact':
          return await this.compactNow(surface);
        case 'suggestFiles':
          return this.sendTo(surface, {
            type: 'fileSuggestions',
            requestId: msg.requestId,
            items: await this.attachments.suggest(msg.query),
          });
        case 'attachPath':
          return await this.attachPath(surface, msg.path);
        case 'listDirectory':
          return this.sendTo(surface, {
            type: 'directoryListing',
            requestId: msg.requestId,
            listing: await this.attachments.listDirectory(msg.path),
          });
        case 'attachImage':
          if (this.attachments.attachPasted(this.attachTarget(surface), msg.data))
            this.patchSurface(surface, { context: this.contextView(surface) });
          return;
        case 'uploadFiles':
          if (await this.attachments.upload(this.attachTarget(surface)))
            this.patchSurface(surface, { context: this.contextView(surface) });
          return;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.deps.logger.error(`Failed to handle ${msg.type}: ${message}`);
      this.notice('error', message, surface);
    }
  }

  // ------------------------------------------------------------------ state projection

  /** The full state for one surface: its chat and screen, plus everything the surfaces share. */
  snapshot(surface: Surface = this.sidebar): AppState {
    const session = surface.session;
    return {
      surface: surface.kind,
      view: surface.view,
      workspace: this.workspaceView(),
      providers: this.providerViews(),
      selected: this.selected,
      mode: this.mode,
      approvalMode: this.approvalMode,
      sessions: this.sessions,
      liveSessions: this.liveSessionViews(),
      session: { id: session.id, title: session.title, messages: session.messages },
      run: this.runs.get(session.id)?.view ?? null,
      approvals: this.approvals.viewsFor(session.id),
      context: this.contextView(surface),
      grants: { edits: this.grantsFor(session.id).edits },
      planModel: this.planModel,
      titleModel: this.titleModel,
      autocompleteModel: readAutocompleteModel(),
      usage: this.usageView(session),
      compaction: this.compactionView(session),
      commands: this.commandViews(),
      settings: readSettingsView(this.settings),
      configFile: this.configFileView,
      mcp: this.mcpView(),
      ...this.toolsView(session),
    };
  }

  private mcpView(): AppState['mcp'] {
    return this.deps.mcp?.view() ?? { active: false, servers: [] };
  }

  private toolsView(session: Session): Pick<AppState, 'toolGroups' | 'nativeTools' | 'toolAvailability'> {
    const definitions = this.registry.all();
    const modelSelection = this.effectiveModel();
    const model = this.providers
      .find((provider) => provider.id === modelSelection?.providerId)
      ?.models?.find((item) => item.id === modelSelection?.modelId);
    const toolAvailability = !model ? 'no-model' : model.toolMode === 'none' ? 'model-disabled' : 'available';
    const selection = { ...this.settings.agent.policy, workspaceTrusted: this.deps.workspace.isTrusted() };
    const groups = new Map<string, NonNullable<AppState['toolGroups']>[number]>();
    // With on-demand loading: groups with tools outside the core, and the tokens of those the chat has not loaded.
    const loadedUnits = new Set(session.toolUnits ?? []);
    const loadable = new Set<string>();
    const deferredTokens = new Map<string, number>();
    const servers = this.deps.mcp?.view().servers ?? [];
    // Include disconnected integrations so the chat choice survives connection and list changes.
    for (const server of servers) {
      const id = `mcp:${server.id}`;
      groups.set(id, {
        id,
        label: server.name,
        selected: !session.excludedToolGroups?.includes(id),
        availableTools: 0,
        definitionTokens: 0,
      });
    }
    for (const tool of definitions) {
      const id = tool.group ?? 'other';
      const group = groups.get(id) ?? {
        id,
        label: TOOL_GROUP_LABELS[id] ?? id,
        selected: !session.excludedToolGroups?.includes(id),
        availableTools: 0,
        definitionTokens: 0,
      };
      if (toolAvailability === 'available' && !this.registry.unavailable(tool, this.mode, selection)) {
        const tokens = estimateTokens(JSON.stringify(this.registry.schema(tool)));
        group.availableTools++;
        group.definitionTokens += tokens;
        const unit = unitOf(tool);
        if (unit !== CORE_UNIT) {
          loadable.add(id);
          if (!loadedUnits.has(unit)) deferredTokens.set(id, (deferredTokens.get(id) ?? 0) + tokens);
        }
      }
      groups.set(id, group);
    }
    if (this.settings.agent.toolLoading === 'auto') {
      for (const group of groups.values()) {
        if (!loadable.has(group.id)) continue;
        group.loading = deferredTokens.has(group.id) ? 'on-demand' : 'loaded';
        group.sentTokens = group.definitionTokens - (deferredTokens.get(group.id) ?? 0);
      }
    }
    return {
      toolAvailability,
      toolGroups: [...groups.values()],
      nativeTools: definitions
        .filter((tool) => tool.source?.kind !== 'mcp')
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          group: tool.group ?? 'other',
          risk: tool.risk,
          unavailable: this.registry.unavailable(tool, this.mode, {
            ...selection,
            excludedToolGroups: session.excludedToolGroups,
          }),
        })),
    };
  }

  private refreshTools(): void {
    for (const surface of this.surfaces.values()) this.patchSurface(surface, this.toolsView(surface.session));
  }

  /** Chats open in editor tabs or running, so the chat list can show where each one is and whether it needs you. */
  private liveSessionViews(): LiveSessionView[] {
    const ids = new Set<string>(this.runs.keys());
    for (const s of this.surfaces.values()) if (s.kind === 'panel') ids.add(s.session.id);
    const awaiting = this.approvals.awaitingSessions();
    return [...ids].map((id) => ({
      id,
      inEditor: this.surfaceFor(id)?.kind === 'panel',
      running: this.runs.has(id),
      needsApproval: awaiting.has(id),
    }));
  }

  private liveSessionsChanged() {
    this.patch({ liveSessions: this.liveSessionViews() });
  }

  private usageView(s: Session): AppState['usage'] {
    return s.usage
      ? {
          tokens: s.usage.tokens,
          contextWindow: s.usage.contextWindow,
          source: s.usage.source,
          ...(s.usage.breakdown ? { breakdown: s.usage.breakdown } : {}),
        }
      : null;
  }

  private compactionView(s: Session): AppState['compaction'] {
    const c = s.compaction;
    return c ? { summary: c.summary, firstKeptId: c.firstKeptId, summarizedCount: c.summarizedCount } : null;
  }

  private commandViews(): AppState['commands'] {
    return this.commands.map(({ name, description, source }) => ({ name, description, source }));
  }

  private rel(absPath: string): string {
    return vscode.workspace.asRelativePath(absPath, (vscode.workspace.workspaceFolders?.length ?? 0) > 1);
  }

  /** Sends to every surface: state they all share (providers, settings, modes, the chat list). */
  private send(m: HostMessage) {
    for (const s of this.surfaces.values()) s.post?.(m);
  }

  private sendTo(surface: Surface, m: HostMessage) {
    surface.post?.(m);
  }

  /** Sends to the surface showing the chat, if any (a chat runs on while its tab is closed). */
  private sendToSession(sessionId: string, m: HostMessage) {
    const s = this.surfaceFor(sessionId);
    if (s) this.sendTo(s, m);
  }

  private patch(p: Partial<AppState>) {
    this.send({ type: 'patch', patch: p });
  }

  private patchSurface(surface: Surface, p: Partial<AppState>) {
    this.sendTo(surface, { type: 'patch', patch: p });
  }

  private patchSession(sessionId: string, p: Partial<AppState>) {
    this.sendToSession(sessionId, { type: 'patch', patch: p });
  }

  /** Each surface has its own attachments; the active editor is the same for all. */
  private patchContexts() {
    for (const s of this.surfaces.values()) this.patchSurface(s, { context: this.contextView(s) });
  }

  /** A notice for every surface, from services outside the controller (MCP servers). */
  showNotice(level: 'info' | 'warning' | 'error', message: string) {
    this.notice(level, message);
  }

  /** Shows a notice in `to`, or in every surface when it concerns them all (providers, settings, the config file). */
  private notice(level: 'info' | 'warning' | 'error', message: string, to?: Surface) {
    const m: HostMessage = { type: 'notice', id: randomUUID(), level, message };
    if (to) this.sendTo(to, m);
    else this.send(m);
  }

  private workspaceView(): AppState['workspace'] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return {
      name: vscode.workspace.name ?? null,
      trusted: vscode.workspace.isTrusted,
      hasFolder: folders.length > 0,
    };
  }

  private providerViews(): ProviderView[] {
    return this.providers.map((p) => ({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      authType: p.auth?.type ?? 'bearer',
      headerName: p.auth?.headerName,
      timeoutSeconds: p.timeoutSeconds,
      hasKey: this.keyStatus.get(p.id) ?? false,
      models: (p.models ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        serverLimits: this.serverLimits(p.id, m.id),
        toolMode: m.toolMode ?? 'auto',
        fim: m.fim,
        learnedToolMode: this.deps.capabilities.get(capabilityKey(p.id, m.id))?.toolMode,
      })),
    }));
  }


  private contextView(surface: Surface) {
    return {
      editor: this.editor,
      includeEditor: surface.includeEditor,
      attachments: surface.attachments.map(({ id, path: p, label, external, format, detail, image }) => ({
        id,
        path: p,
        label,
        ...(external ? { external } : {}),
        ...(format ? { format } : {}),
        ...(detail ? { detail } : {}),
        ...(image ? { image } : {}),
      })),
    };
  }

  private grantsFor(sessionId: string): SessionGrants {
    let g = this.grants.get(sessionId);
    if (!g) {
      g = { edits: false };
      this.grants.set(sessionId, g);
    }
    return g;
  }

  private updateStatusBar() {
    const effective = this.effectiveModel();
    const model = effective ? this.modelLabel(effective) : null;
    const baseUrl = effective
      ? this.providers.find((p) => p.id === effective.providerId)?.baseUrl
      : undefined;
    this.deps.statusBar.update({
      model,
      location: endpointLocation(baseUrl),
      endpoint: baseUrl ?? null,
      mode: this.mode,
      approvalMode: this.approvalMode,
      running: this.runs.size > 0,
    });
  }

  private modelLabel(sel: SelectedModel): string {
    const m = this.providers.find((p) => p.id === sel.providerId)?.models?.find((x) => x.id === sel.modelId);
    return m?.name ?? sel.modelId;
  }

  // ------------------------------------------------------------------ editor context

  private scheduleEditorUpdate() {
    clearTimeout(this.editorTimer);
    this.editorTimer = setTimeout(() => this.updateEditorContext(true), 150);
  }

  /**
   * Why the active file must not be attached automatically. Files outside the workspace (for example
   * ~/.aws/credentials opened from a terminal) and protected paths are never sent without an explicit action.
   */
  private editorBlock(uri: vscode.Uri, rel: string): EditorContextView['blocked'] {
    if (!vscode.workspace.getWorkspaceFolder(uri)) return 'outside';
    if (isProtectedPath(rel, this.settings.agent.policy.protectedPaths)) return 'protected';
    return undefined;
  }

  /**
   * The text editor the user means by "the active file". While a chat in an editor tab is focused it is the active
   * editor and VS Code reports no text editor, so the last text editor counts as long as it is still on screen (the code
   * beside the chat). Without a focused chat tab this is simply the active text editor, as before.
   */
  private textEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (active) return (this.lastTextEditor = active);
    const last = this.lastTextEditor;
    const chatTabActive = [...this.surfaces.values()].some((s) => s.panel?.active);
    return chatTabActive && last && (vscode.window.visibleTextEditors ?? []).includes(last)
      ? last
      : undefined;
  }

  private updateEditorContext(push = false) {
    const ed = this.textEditor();
    let next: EditorContextView | null = null;
    if (ed && ed.document.uri.scheme === 'file') {
      const rel = vscode.workspace.asRelativePath(
        ed.document.uri,
        (vscode.workspace.workspaceFolders?.length ?? 0) > 1,
      );
      const sel = ed.selection;
      const base = path.basename(ed.document.uri.fsPath);
      const blocked = this.editorBlock(ed.document.uri, rel);
      next = sel.isEmpty
        ? { path: rel, label: base }
        : {
            path: rel,
            label: `${base}:${sel.start.line + 1}-${sel.end.line + 1}`,
            startLine: sel.start.line + 1,
            endLine: sel.end.line + 1,
          };
      if (blocked) next.blocked = blocked;
    }
    if (JSON.stringify(next) === JSON.stringify(this.editor)) return;
    this.editor = next;
    if (push) this.patchContexts();
  }

  /** The attachment service's view of a surface: the same list of files, and notices shown on that surface. */
  private attachTarget(surface: Surface): AttachmentTarget {
    return {
      attachments: surface.attachments,
      includeEditor: surface.includeEditor,
      notice: (level, message) => this.notice(level, message, surface),
    };
  }

  /** Quick pick of workspace files for the next message of `surface` (the last chat used, from the command). */
  async attachFiles(surface: Surface = this.target()) {
    if (await this.attachments.pickWorkspaceFiles(this.attachTarget(surface)))
      this.patchSurface(surface, { context: this.contextView(surface) });
  }

  // ------------------------------------------------------------------ sessions

  /** Changes what a surface shows. Chats in editor tabs only show chats: lists and settings open in the view. */
  private async setView(surface: Surface, view: View) {
    if (surface.kind === 'panel' && view !== 'chat') {
      await this.setView(this.sidebar, view);
      return this.deps.reveal();
    }
    surface.view = view;
    this.patchSurface(surface, { view });
  }

  /** Shows a screen of the Activity Bar view (History, Settings, Providers). */
  showView(view: View) {
    void this.setView(this.sidebar, view);
  }

  focusComposer(surface: Surface = this.target(), text?: string) {
    void this.setView(surface, 'chat');
    this.sendTo(surface, { type: 'focusComposer', text });
  }

  /** "Ask Sovran About Selection": the last chat used shows it, with the active file or selection attached. */
  async askAboutSelection() {
    const surface = this.target();
    await this.revealSurface(surface);
    surface.includeEditor = true;
    this.patchSurface(surface, { context: this.contextView(surface) });
    this.focusComposer(surface);
  }

  /** Focuses the last Sovran surface used: the view, or the chat in an editor tab. */
  async focus() {
    await this.revealSurface(this.target());
  }

  /** Starts a new chat in `surface` (the view when called from its New Chat button or the command). */
  newSession(surface: Surface = this.sidebar) {
    if (surface.session.messages.length === 0) {
      void this.setView(surface, 'chat');
    } else {
      this.showSession(surface, this.blankSession());
    }
    this.sendTo(surface, { type: 'focusComposer' });
  }

  /** Shows a chat in `surface`. A chat already open in another tab or in the view is focused there instead. */
  private async openSession(surface: Surface, id: string) {
    const elsewhere = this.surfaceFor(id, surface);
    if (elsewhere) return this.revealSurface(elsewhere);
    if (surface.session.id === id) return this.setView(surface, 'chat');
    const s = await this.loadSession(id);
    if (!s) {
      this.notice('error', 'This chat could not be loaded. It may have been deleted.', surface);
      this.sessions = await this.deps.repo.list();
      this.patch({ sessions: this.sessions });
      return;
    }
    this.showSession(surface, s);
  }

  private async renameSession(id: string, title: string) {
    const s = this.loaded.get(id) ?? (await this.deps.repo.load(id));
    if (!s) return;
    s.title = title;
    s.updatedAt = Date.now();
    await this.persist(s);
    this.sessionChanged(s);
  }

  private async deleteSession(id: string) {
    const summary = this.sessions.find((s) => s.id === id);
    const choice = await vscode.window.showWarningMessage(
      `Delete "${summary?.title ?? 'this chat'}"?`,
      { modal: true, detail: 'This cannot be undone.' },
      'Delete',
    );
    if (choice !== 'Delete') return;
    this.deleted.add(id);
    this.cancel(id);
    this.cancelPersist(id);
    await this.deps.repo.delete(id);
    await this.deps.checkpoints.deleteForSession(id).catch(() => undefined);
    await this.deps.images.deleteForSession(id).catch(() => undefined);
    this.loaded.delete(id);
    this.grants.delete(id);
    this.sessions = await this.deps.repo.list();
    // The surface that showed it (the view or an editor tab) starts a new chat.
    const shown = this.surfaceFor(id);
    if (shown) this.showSession(shown, this.blankSession());
    this.patch({ sessions: this.sessions });
  }

  private schedulePersist(session: Session) {
    clearTimeout(this.persistTimers.get(session.id));
    this.persistTimers.set(
      session.id,
      setTimeout(() => {
        this.persistTimers.delete(session.id);
        void this.persist(session);
      }, 500),
    );
  }

  private cancelPersist(sessionId: string) {
    clearTimeout(this.persistTimers.get(sessionId));
    this.persistTimers.delete(sessionId);
  }

  private async persist(session: Session) {
    if (session.messages.length === 0 || this.deleted.has(session.id)) return;
    try {
      await this.deps.repo.save(session);
      this.sessions = await this.deps.repo.list();
      this.patch({ sessions: this.sessions });
    } catch (e) {
      this.deps.logger.error(`Saving session failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ------------------------------------------------------------------ modes & models

  setMode(mode: AgentMode) {
    if (mode === 'act' && !vscode.workspace.isTrusted) {
      this.notice(
        'warning',
        'Act mode needs a trusted workspace. Use "Manage Workspace Trust" to trust this folder.',
      );
      mode = 'plan';
    }
    this.mode = mode;
    // The mode is the window's, so it applies to every open chat.
    for (const s of this.surfaces.values()) s.session.mode = mode;
    this.updateStatusBar();
    this.patch({ mode });
    this.refreshTools();
  }

  toggleMode() {
    this.setMode(this.mode === 'plan' ? 'act' : 'plan');
  }

  /**
   * Changes how much Act mode may do without asking, for this window. Turning on Auto needs a native confirmation
   * once per window: it is an informed choice, and a compromised webview could not switch it on silently.
   */
  async setApprovalMode(mode: ApprovalMode): Promise<void> {
    if (mode !== 'ask' && !vscode.workspace.isTrusted) {
      this.notice(
        'warning',
        'Automatic approvals need a trusted workspace. Use "Manage Workspace Trust" to trust this folder.',
      );
      return this.patch({ approvalMode: this.approvalMode });
    }
    if (mode === 'auto' && !this.autoConfirmed) {
      const choice = await vscode.window.showWarningMessage(
        'Turn on Auto mode?',
        {
          modal: true,
          detail:
            'Sovran will edit files and run commands without asking.\n\n' +
            'It still asks for protected files, commands that delete, push, publish, use sudo, reach the network or leave the workspace, and anything with hidden characters. Every response can be undone with "Undo changes", but commands are not sandboxed.\n\n' +
            'Use Auto only in repositories you trust.',
        },
        'Turn On Auto',
      );
      if (choice !== 'Turn On Auto') return this.patch({ approvalMode: this.approvalMode });
      this.autoConfirmed = true;
    }
    // Plan mode stays read-only: the approval mode is remembered and applies when the user switches to Act.
    this.approvalMode = mode;
    this.deps.logger.info(`Approval mode: ${mode}`);
    this.updateStatusBar();
    this.patch({ approvalMode: mode });
  }

  async pickApprovalMode() {
    const options: Array<{ value: ApprovalMode; icon: string; description: string }> = [
      { value: 'ask', icon: 'shield', description: 'Approve every file change and command' },
      { value: 'edits', icon: 'edit', description: 'Apply file changes without asking; commands still ask' },
      { value: 'auto', icon: 'zap', description: 'No approvals, except protected files and risky commands' },
    ];
    const items = options.map((o) => ({
      value: o.value,
      label: `${o.value === this.approvalMode ? '$(check) ' : ''}$(${o.icon}) ${APPROVAL_LABEL[o.value]}`,
      description: o.description,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Sovran: Approvals in Act Mode',
      placeHolder: `Current: ${APPROVAL_LABEL[this.approvalMode]}`,
    });
    if (pick) await this.setApprovalMode(pick.value);
  }

  /** Sets a model role from Settings. A null optional role uses the corresponding chat model. */
  private async setModel(role: 'act' | 'plan' | 'title' | 'autocomplete', sel: SelectedModel | null) {
    if (role === 'autocomplete') {
      const ref = sel ? `${sel.providerId}/${sel.modelId}` : '';
      if (sel && !resolveInfillModel(this.providers, ref, '')) return;
      await writeAutocompleteModel(ref);
      return this.patch({ autocompleteModel: ref });
    }
    if (role === 'title') {
      if (sel && !this.exists(sel)) return;
      this.titleModel = sel;
      await writeTitleModel(sel ? `${sel.providerId}/${sel.modelId}` : '');
      return this.patch({ titleModel: sel });
    }
    if (role === 'plan') {
      if (sel && !this.exists(sel)) return;
      this.planModel = sel;
      await writePlanModel(sel ? `${sel.providerId}/${sel.modelId}` : '');
      this.patch({ planModel: sel });
    } else {
      if (!this.exists(sel)) return;
      this.selected = sel;
      await writeDefaultModel(`${sel.providerId}/${sel.modelId}`);
      this.patch({ selected: sel });
    }
    this.updateStatusBar();
    this.refreshTools();
  }

  /** Adds discovered or typed models to a provider (onboarding), optionally selecting one as the Act model. */
  private async addModels(providerId: string, modelIds: string[], select?: string) {
    const provider = this.settingsProviders.find((p) => p.id === providerId);
    if (!provider) return;
    const known = new Set((provider.models ?? []).map((m) => m.id));
    const added = [...new Set(modelIds)].filter((id) => !known.has(id));
    if (added.length) {
      provider.models = [...(provider.models ?? []), ...added.map((id) => ({ id }))];
      await writeProviders(this.settingsProviders);
      this.useProviders();
    }
    if (select && provider.models?.some((m) => m.id === select))
      await this.setModel('act', { providerId, modelId: select });
    this.patch({ providers: this.providerViews(), selected: this.selected });
  }

  private async updateSetting(update: SettingUpdate) {
    await writeSetting(update);
    if (update.key === 'sessions.persist') {
      const choice = await vscode.window.showInformationMessage(
        'Sovran: the chat history setting applies after the window reloads.',
        'Reload Window',
      );
      if (choice) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
    // onDidChangeConfiguration refreshes the state and pushes it to the webview.
  }

  private validSelection(sel: SelectedModel | null): SelectedModel | null {
    return selectActModel(this.providers, sel);
  }

  private exists(sel: SelectedModel | null): sel is SelectedModel {
    return (
      !!sel &&
      !!this.providers.find((p) => p.id === sel.providerId)?.models?.some((m) => m.id === sel.modelId)
    );
  }

  private parseModelRef(ref: string): SelectedModel | null {
    const sel = parseModelReference(ref);
    return this.exists(sel) ? sel : null;
  }

  /** The model used for the next request: the Plan model in Plan mode when one is set, else the Act model. */
  private effectiveModel(): SelectedModel | null {
    if (this.mode === 'plan' && this.exists(this.planModel)) return this.planModel;
    return this.validSelection(this.selected);
  }

  /** Selects the model for the *current* mode. */
  async selectModel(sel: SelectedModel) {
    if (!this.exists(sel)) return;
    if (this.mode === 'plan') {
      this.planModel = sel;
      await writePlanModel(`${sel.providerId}/${sel.modelId}`);
      this.patch({ planModel: sel });
    } else {
      this.selected = sel;
      await writeDefaultModel(`${sel.providerId}/${sel.modelId}`);
      this.patch({ selected: sel });
    }
    this.updateStatusBar();
    this.refreshTools();
  }

  async pickModel() {
    if (this.providers.length === 0) {
      await this.setView(this.sidebar, 'providers');
      await this.deps.reveal();
      return;
    }
    type Item = vscode.QuickPickItem & { sel?: SelectedModel; action?: 'discover' | 'manage' | 'same' };
    const items: Item[] = [];
    const effective = this.effectiveModel();
    if (this.mode === 'plan') {
      const act = this.validSelection(this.selected);
      items.push({
        label: `${this.planModel ? '' : '$(check) '}$(link) Same as Act model`,
        description: act ? this.modelLabel(act) : undefined,
        action: 'same',
      });
    }
    for (const p of this.providers) {
      items.push({ label: p.name, kind: vscode.QuickPickItemKind.Separator });
      for (const m of p.models ?? []) {
        const current =
          (this.mode !== 'plan' || this.planModel) &&
          effective?.providerId === p.id &&
          effective.modelId === m.id;
        items.push({
          label: `${current ? '$(check) ' : ''}${m.name ?? m.id}`,
          description: m.name ? m.id : undefined,
          sel: { providerId: p.id, modelId: m.id },
        });
      }
      if (!p.models?.length)
        items.push({
          label: '$(warning) No models configured',
          description: 'Use Discover models',
          action: 'discover',
        });
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: '$(refresh) Discover models from servers…', action: 'discover' });
    items.push({ label: '$(server-environment) Manage providers…', action: 'manage' });
    const pick = await vscode.window.showQuickPick(items, {
      title: this.mode === 'plan' ? 'Sovran: Select Model for Plan Mode' : 'Sovran: Select Model',
      placeHolder:
        this.mode === 'plan'
          ? 'Plan mode can use a different (e.g. larger) model than Act mode'
          : 'Choose the model for this chat',
    });
    if (!pick) return;
    if (pick.sel) return this.selectModel(pick.sel);
    if (pick.action === 'same') {
      this.planModel = null;
      await writePlanModel('');
      this.updateStatusBar();
      return this.patch({ planModel: null });
    }
    if (pick.action === 'manage') {
      await this.setView(this.sidebar, 'providers');
      return this.deps.reveal();
    }
    if (pick.action === 'discover') return this.discoverAndPick();
  }

  private async discoverAndPick() {
    const found = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Sovran: Discovering models…',
        cancellable: true,
      },
      async (_p, token) => {
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        const results: Array<{
          provider: ProviderConfig;
          models: string[];
          info?: ModelInfo[];
          error?: string;
        }> = [];
        await Promise.all(
          this.providers.map(async (provider) => {
            try {
              const info = await this.createProvider(provider).listModelInfo(ac.signal);
              results.push({ provider, models: info.map((m) => m.id), info });
            } catch (e) {
              const err = e instanceof ProviderError ? e : errorFromException(e, { url: provider.baseUrl });
              results.push({ provider, models: [], error: err.message });
            }
          }),
        );
        return results;
      },
    );
    type Item = vscode.QuickPickItem & { providerId?: string; modelId?: string };
    const items: Item[] = [];
    for (const r of found) {
      items.push({ label: r.provider.name, kind: vscode.QuickPickItemKind.Separator });
      if (r.error) items.push({ label: `$(error) ${r.error}` });
      for (const m of r.models) {
        const known = r.provider.models?.some((x) => x.id === m);
        items.push({
          label: m,
          description: known ? 'configured' : 'add',
          providerId: r.provider.id,
          modelId: m,
        });
      }
    }
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Sovran: Discovered Models',
      placeHolder: 'Pick a model to add and select',
    });
    if (!pick?.providerId || !pick.modelId) return;
    const provider = this.providers.find((p) => p.id === pick.providerId);
    if (!provider) return;
    const info = found.find((r) => r.provider.id === provider.id)?.info;
    if (info) this.storeServerLimits(provider, info, pick.modelId);
    if (!provider.models?.some((m) => m.id === pick.modelId)) {
      const target = this.settingsProviders.find((p) => p.id === provider.id);
      if (!target) return;
      target.models = [...(target.models ?? []), { id: pick.modelId }];
      await writeProviders(this.settingsProviders);
      this.useProviders();
    }
    await this.selectModel({ providerId: provider.id, modelId: pick.modelId });
    this.patch({ providers: this.providerViews() });
  }

  // ------------------------------------------------------------------ providers

  private async reloadProviders() {
    this.settingsProviders = readProviders(this.deps.logger);
    this.useProviders();
    await Promise.all(
      this.providers.map(async (p) => this.keyStatus.set(p.id, await this.deps.secrets.has(p.id))),
    );
    this.detectServerLimits();
  }

  private useProviders() {
    this.providers = this.syncing && this.settingsStale ? this.fileProviders : this.settingsProviders;
  }

  // ------------------------------------------------------------------ config file (synced with Settings)

  private queueConfig(task: () => Promise<void>): Promise<void> {
    this.configQueue = this.configQueue.then(() =>
      task().catch((e) =>
        this.deps.logger.error(`config.yaml sync failed: ${e instanceof Error ? e.message : String(e)}`),
      ),
    );
    return this.configQueue;
  }

  /** `startup`/`change`: read the file; `enable`: the user turned the file back on, so Settings win the first merge. */
  private reloadConfigFile(trigger: 'startup' | 'change' | 'enable'): Promise<void> {
    return this.queueConfig(() => this.loadConfigFile(trigger));
  }

  private modelRefs(): Record<ModelChoiceKey, string> {
    const ref = (s: SelectedModel | null) => (s ? `${s.providerId}/${s.modelId}` : '');
    return {
      defaultModel: ref(this.selected),
      planModel: ref(this.planModel),
      titleModel: ref(this.titleModel),
    };
  }

  private settingsModelRefs(): Set<string> {
    return new Set(this.settingsProviders.flatMap((p) => (p.models ?? []).map((m) => `${p.id}/${m.id}`)));
  }

  /**
   * Writes `providers` into the file, keeping its comments. Never writes text the file would reject, and never over
   * unsaved edits in the editor; returns false (after telling the user) when it did not write.
   */
  private async writeConfigText(
    current: string,
    providers: readonly ProviderConfig[],
    what: string,
    choices: Partial<Record<ModelChoiceKey, string>> = {},
  ): Promise<boolean> {
    const file = this.deps.configFile;
    let next: string;
    try {
      next = updateConfigText(current, providers, choices);
    } catch (e) {
      this.notice(
        'warning',
        `${what} saved in Settings but not in ${file.displayPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
    if (next === current) return true;
    const known = new Set([
      ...this.settingsModelRefs(),
      ...providers.flatMap((p) => (p.models ?? []).map((m) => `${p.id}/${m.id}`)),
    ]);
    const check = parseConfigFile(next, { otherModels: known });
    if (!check.ok) {
      this.notice(
        'warning',
        `${what} saved in Settings but cannot be written to ${file.displayPath}: ${check.problems[0]!.message}`,
      );
      return false;
    }
    try {
      await file.write(next);
    } catch (e) {
      const why =
        e instanceof ConfigFileBusyError
          ? `${e.message} Save or revert it; when you save it, its version wins.`
          : e instanceof Error
            ? e.message
            : String(e);
      this.notice('warning', `${what} saved in Settings but not in ${file.displayPath}. ${why}`);
      return false;
    }
    await file.markApplied(next);
    return true;
  }

  /** Settings changed while synced: write the difference into the file. A no-op when both already agree. */
  private async pushSettingsToFile() {
    if (!this.syncing) return;
    const read = await this.deps.configFile.read();
    if (read.kind !== 'text') return;
    if (!parseConfigFile(read.text, { otherModels: this.settingsModelRefs() }).ok) {
      if (!sameProviders(this.settingsProviders, this.fileProviders)) {
        this.notice(
          'warning',
          `Your change is saved in Settings. ${this.deps.configFile.displayPath} has problems, so it was not updated; when you fix it, its version wins.`,
        );
      }
      return;
    }
    if (this.deps.configFile.isNewContent(read.text)) {
      // The file changed too and Sovran has not applied it yet (its notification is still on the way). A hand edit is
      // never overwritten: apply the file first; it wins over the Settings change made in the same moment.
      const discarded = !sameProviders(this.settingsProviders, this.fileProviders);
      await this.loadConfigFile('change');
      if (discarded) {
        this.notice(
          'warning',
          `${this.deps.configFile.displayPath} changed at the same time and its version was applied. Repeat your change if you still need it.`,
        );
      }
      return;
    }
    // Model choices made in the UI go into the file too (only the ones it declares).
    if (await this.writeConfigText(read.text, this.settingsProviders, 'Your change is', this.modelRefs())) {
      this.fileProviders = this.settingsProviders;
    }
  }

  /**
   * Reads `config.yaml` and syncs it with Settings. While the file is enabled and valid the two mirror each other: a
   * saved file updates Settings, a Settings change updates the file (pushSettingsToFile). The first sync joins both
   * sides so nothing is lost. A file with problems is underlined and its last valid version stays in use.
   */
  private async loadConfigFile(trigger: 'startup' | 'change' | 'enable') {
    const file = this.deps.configFile;
    const read = await file.read();
    const view = (
      state: ConfigFileView['state'],
      problems: ConfigFileView['problems'] = [],
    ): ConfigFileView => ({
      path: file.displayPath,
      state,
      providers: this.syncing ? this.fileProviders.length : 0,
      problems,
    });
    const stopSyncing = async (state: ConfigFileView['state']) => {
      file.setProblems([]);
      // Settings already mirror the file, so nothing is lost; the next sync starts by joining both sides again.
      this.syncing = false;
      this.settingsStale = false;
      this.fileProviders = [];
      await file.setSynced(false);
      this.useProviders();
      this.configFileView = view(state);
      await this.refreshProviders();
    };

    if (!readConfigFileEnabled()) return stopSyncing(read.kind === 'missing' ? 'missing' : 'ignored');
    if (read.kind === 'missing') return stopSyncing('missing');

    const result =
      read.kind === 'text'
        ? parseConfigFile(read.text, { otherModels: this.settingsModelRefs() })
        : {
            ok: false as const,
            problems: [{ message: read.message, line: 0, column: 0, endLine: 0, endColumn: 0 }],
          };
    if (!result.ok) {
      file.setProblems(result.problems);
      this.configFileView = view(
        'error',
        result.problems.slice(0, 5).map((p) => ({ line: p.line + 1, message: p.message })),
      );
      this.patch({ configFile: this.configFileView });
      this.deps.logger.warn(
        `config.yaml has ${result.problems.length} problem(s); keeping the last valid version.`,
      );
      if (trigger !== 'startup') {
        const count = result.problems.length;
        void vscode.window
          .showWarningMessage(
            `Sovran: ${file.displayPath} has ${count} problem${count === 1 ? '' : 's'}. Sovran keeps using the last valid version.`,
            'Show Problems',
          )
          .then((c) => c && vscode.commands.executeCommand('workbench.actions.view.problems'));
      }
      return;
    }

    file.setProblems([]);
    const text = read.kind === 'text' ? read.text : '';
    if (this.syncing && trigger !== 'enable' && !file.isNewContent(text)) {
      // The file holds what was already synced (a repeated or late watcher event, Sovran's own write, Reload): it did
      // not change, so it must not undo a Settings change made since. Settings go to the file instead (a no-op when
      // they agree). Decided by content, not by event, so "the side that changed wins" holds whatever the watcher does.
      this.configFileView = view('ok');
      await this.pushSettingsToFile();
      await this.refreshProviders();
      return;
    }
    const ownWrite = file.isOwnWrite(text);
    const previous = new Map(this.fileProviders.map((p) => [p.id, JSON.stringify(p)]));
    let providers = result.config.providers;
    if (!file.isSynced() || trigger === 'enable') {
      // First sync: join both sides. A file turned back on is stale, so Settings win there; otherwise the file does.
      providers =
        trigger === 'enable'
          ? mergeProviders(providers, this.settingsProviders).providers
          : mergeProviders(this.settingsProviders, providers).providers;
      if (!sameProviders(providers, result.config.providers))
        await this.writeConfigText(text, providers, 'The providers from Settings are');
      await file.setSynced(true);
      if (trigger === 'enable')
        this.notice('info', `Using ${file.displayPath} again, in sync with Settings.`);
    }
    this.syncing = true;
    this.fileProviders = providers;
    this.settingsStale = false;
    if (!sameProviders(this.settingsProviders, providers)) {
      try {
        await writeProviders(providers);
      } catch (e) {
        // Sovran keeps working from the file; only the Settings copy is behind.
        this.settingsStale = true;
        this.notice(
          'warning',
          `Could not update Settings from ${file.displayPath}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    await this.reloadProviders();
    if (file.isNewContent(text)) {
      await this.applyModelChoices(result.config);
      await file.markApplied(text);
    }
    this.configFileView = view('ok');
    await this.refreshProviders();
    this.deps.logger.info(`config.yaml synced · ${providers.length} provider(s)`);
    if (trigger === 'change' && !ownWrite) {
      vscode.window.setStatusBarMessage(`$(check) Sovran: applied ${file.displayPath}`, 4000);
      const changed = providers.filter((p) => previous.get(p.id) !== JSON.stringify(p));
      for (const p of changed) void this.connectFileProvider(p);
    }
  }

  /** Opens the file, creating it from the providers in Settings when it does not exist yet. */
  private async openConfigFile() {
    if (!readConfigFileEnabled()) await writeConfigFileEnabled(true);
    const file = this.deps.configFile;
    if (await file.create(configFileTemplate(this.settingsProviders))) await this.reloadConfigFile('change');
    await file.open(() => configFileTemplate(this.settingsProviders));
  }

  /** Back to Settings only: keep the file but ignore it, or move it to the trash. Providers stay in Settings either way. */
  private async stopConfigFile() {
    const file = this.deps.configFile;
    const choice = await vscode.window.showWarningMessage(
      `Stop using ${file.displayPath}?`,
      {
        modal: true,
        detail:
          'Your providers stay in Sovran Settings, which already match the file, and you keep editing them there.\n\n' +
          'Keep the File: it stays on disk and is ignored. You can use it again later from Settings.\n' +
          'Move to Trash: it goes to the system trash, where you can still restore it.',
      },
      'Keep the File',
      'Move to Trash',
    );
    if (choice === 'Keep the File') {
      await writeConfigFileEnabled(false); // onDidChangeConfiguration stops the sync
    } else if (choice === 'Move to Trash') {
      await this.queueConfig(async () => {
        await file.trash();
        await file.setSynced(false);
      });
      await this.reloadConfigFile('startup');
      this.notice('info', `Moved ${file.displayPath} to the trash. Your providers stay in Settings.`);
    }
  }

  /** Selects the models the file names. Called only when the file content is new, so later picks in the UI stick. */
  private async applyModelChoices(config: FileConfig) {
    const act = config.defaultModel ? this.parseModelRef(config.defaultModel) : null;
    if (act) {
      this.selected = act;
      await writeDefaultModel(config.defaultModel!);
    }
    const plan = config.planModel ? this.parseModelRef(config.planModel) : null;
    if (plan) {
      this.planModel = plan;
      await writePlanModel(config.planModel!);
    }
    const title = config.titleModel ? this.parseModelRef(config.titleModel) : null;
    if (title) {
      this.titleModel = title;
      await writeTitleModel(config.titleModel!);
    }
  }

  /** Re-validates the selections against the current providers and pushes them to the UI. */
  private async refreshProviders() {
    this.selected = this.validSelection(this.selected);
    if (!this.exists(this.planModel)) this.planModel = null;
    if (!this.exists(this.titleModel)) this.titleModel = null;
    this.updateStatusBar();
    this.patch({
      providers: this.providerViews(),
      selected: this.selected,
      planModel: this.planModel,
      titleModel: this.titleModel,
      configFile: this.configFileView,
    });
  }

  /** After a save: asks for a missing key, then tests the connection and reports it where the user is (the editor). */
  private async connectFileProvider(p: ProviderConfig) {
    const needsKey = (p.auth?.type ?? 'bearer') !== 'none';
    if (needsKey && !this.keyStatus.get(p.id)) {
      const choice = await vscode.window.showInformationMessage(
        `Sovran: ${p.name} needs an API key. Keys are kept in VS Code Secret Storage, not in the file.`,
        'Set Key',
      );
      if (choice !== 'Set Key') return;
      await this.promptApiKey(p.id);
      if (!this.keyStatus.get(p.id)) return;
    }
    const current = this.providers.find((x) => x.id === p.id);
    if (!current) return;
    const result = await this.checkConnection(current);
    this.send({ type: 'providerTest', requestId: `config-${p.id}-${Date.now()}`, providerId: p.id, result });
    if (result.ok) {
      const noModels =
        !current.models?.length && result.models?.length ? ' Add the models you want under "models:".' : '';
      void vscode.window.showInformationMessage(`Sovran: ${p.name}: ${result.message}.${noModels}`);
    } else {
      void vscode.window.showWarningMessage(
        `Sovran: could not connect to ${p.name}. ${result.message}${result.hint ? ` ${result.hint}` : ''}`,
      );
    }
  }

  private createProvider(config: ProviderConfig) {
    return new OpenAICompatibleProvider({
      config,
      getApiKey: async () => {
        const key = await this.deps.secrets.get(config.id);
        this.deps.logger.addSecret(key);
        return key;
      },
    });
  }

  private slug(name: string): string {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'provider';
    let id = base;
    for (let i = 2; this.providers.some((p) => p.id === id); i++) id = `${base}-${i}`;
    return id;
  }

  private async saveProvider(input: ProviderInput, requestId?: string, from: Surface = this.sidebar) {
    const existing = input.id ? this.settingsProviders.find((p) => p.id === input.id) : undefined;
    const id = existing?.id ?? this.slug(input.name);
    const config: ProviderConfig = {
      id,
      name: input.name,
      baseUrl: input.baseUrl.replace(/\/+$/, ''),
      auth: {
        type: input.authType,
        ...(input.authType === 'header' && input.headerName ? { headerName: input.headerName } : {}),
      },
      ...(existing?.headers ? { headers: existing.headers } : {}),
      ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}),
      models: input.models.map((m) => {
        // Keep what the form does not edit (name, temperature); the form's fields replace the old values, and an
        // emptied field removes them, so the model falls back to what the server reports or to the default.
        const {
          contextWindow: _c,
          maxOutputTokens: _o,
          toolMode: _t,
          fim: _f,
          ...kept
        } = existing?.models?.find((x) => x.id === m.id) ?? { id: m.id };
        return {
          ...kept,
          id: m.id,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
          ...(m.toolMode && m.toolMode !== 'auto' ? { toolMode: m.toolMode } : {}),
          ...(m.fim ? { fim: m.fim } : {}),
        };
      }),
    };
    if (existing && existing.baseUrl !== config.baseUrl) {
      for (const m of existing.models ?? []) this.deps.capabilities.clear(capabilityKey(id, m.id));
    }
    this.settingsProviders = existing
      ? this.settingsProviders.map((p) => (p.id === id ? config : p))
      : [...this.settingsProviders, config];
    await writeProviders(this.settingsProviders);
    this.useProviders();
    if (config.auth?.type !== 'none' && !(await this.deps.secrets.has(id))) await this.promptApiKey(id);
    if (!this.selected) this.selected = this.validSelection(null);
    if (this.selected) await writeDefaultModel(`${this.selected.providerId}/${this.selected.modelId}`);
    this.updateStatusBar();
    this.patch({ providers: this.providerViews(), selected: this.selected });
    if (requestId) {
      // Guided setup: confirm the save, then test the connection and report the models the server offers.
      this.sendTo(from, { type: 'providerSaved', requestId, providerId: id });
      await this.testProvider(requestId, id, from);
    } else {
      this.notice('info', `Saved ${config.name}.`);
    }
  }

  private async deleteProvider(id: string) {
    const p = this.settingsProviders.find((x) => x.id === id);
    if (!p) return;
    const choice = await vscode.window.showWarningMessage(
      `Remove provider "${p.name}"?`,
      { modal: true, detail: 'Its stored API key is deleted too.' },
      'Remove',
    );
    if (choice !== 'Remove') return;
    this.settingsProviders = this.settingsProviders.filter((x) => x.id !== id);
    await writeProviders(this.settingsProviders);
    this.useProviders();
    await this.deps.secrets.delete(id);
    this.keyStatus.delete(id);
    this.selected = this.validSelection(this.selected);
    this.updateStatusBar();
    this.patch({ providers: this.providerViews(), selected: this.selected });
  }

  async promptApiKey(providerId?: string) {
    let id = providerId;
    if (!id) {
      const pick = await vscode.window.showQuickPick(
        this.providers.map((p) => ({ label: p.name, description: p.baseUrl, id: p.id })),
        { title: 'Sovran: Set Provider API Key' },
      );
      id = pick?.id;
    }
    const provider = this.providers.find((p) => p.id === id);
    if (!provider || !id) return;
    const value = await vscode.window.showInputBox({
      title: `API key for ${provider.name}`,
      prompt:
        'Paste the key only, without "Bearer ". Stored in VS Code Secret Storage, never in settings. Leave empty and press Enter to remove the key.',
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return;
    const { key, notes } = normalizeApiKey(value);
    if (key) await this.deps.secrets.set(id, key);
    else await this.deps.secrets.delete(id);
    this.keyStatus.set(id, !!key);
    if (key) this.detectServerLimits();
    if (key && notes.length)
      this.notice('info', `Saved the key for ${provider.name} without ${notes.join(', ')}.`);
    this.patch({ providers: this.providerViews() });
  }

  /** Answers the surface that asked: request ids are only unique within one webview. */
  private async testProvider(requestId: string, providerId: string, from: Surface) {
    const config = this.providers.find((p) => p.id === providerId);
    if (!config) return;
    this.sendTo(from, {
      type: 'providerTest',
      requestId,
      providerId,
      result: await this.checkConnection(config),
    });
  }

  /** Lists the server's models, or (for gateways without /models) sends a one-token completion. */
  /** Lists the server's models, or (for gateways without /models, or that refuse it to the key) pings the chat. */
  private async checkConnection(config: ProviderConfig): Promise<ProviderTestResult> {
    const { info, ...result } = await probeConnection(
      this.createProvider(config),
      config.models?.[0]?.id,
      config.baseUrl,
    );
    if (info && this.storeServerLimits(config, info)) this.patch({ providers: this.providerViews() });
    return result;
  }

  // ------------------------------------------------------------------ model limits reported by servers

  private serverLimits(providerId: string, modelId: string): ServerLimits | undefined {
    const c = this.deps.capabilities.get(capabilityKey(providerId, modelId));
    return c?.contextWindow || c?.maxOutputTokens
      ? { contextWindow: c.contextWindow, maxOutputTokens: c.maxOutputTokens }
      : undefined;
  }

  /**
   * Remembers the limits a server declared for the provider's configured models (and `extra`). A model the server lists
   * without limits loses the old ones, since the server changed. Returns whether anything changed.
   */
  private storeServerLimits(provider: ProviderConfig, info: readonly ModelInfo[], extra?: string): boolean {
    const wanted = new Set([...(provider.models ?? []).map((m) => m.id), ...(extra ? [extra] : [])]);
    let changed = false;
    for (const m of info) {
      if (!wanted.has(m.id)) continue;
      const key = capabilityKey(provider.id, m.id);
      const {
        contextWindow: oldCtx,
        maxOutputTokens: oldOut,
        ...rest
      } = this.deps.capabilities.get(key) ?? { updatedAt: 0 };
      if (oldCtx === m.contextWindow && oldOut === m.maxOutputTokens) continue;
      this.deps.capabilities.set(key, {
        ...rest,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        updatedAt: Date.now(),
      });
      changed = true;
    }
    return changed;
  }

  /**
   * Reads the limits of every provider once per session (and again when its URL changes), in the background. Skips
   * providers that need a key Sovran does not have, and those whose models all have both limits set by the user.
   */
  private detectServerLimits() {
    for (const p of this.providers) {
      const key = `${p.id}|${p.baseUrl}`;
      if (this.limitsChecked.has(key) || !p.models?.length) continue;
      if ((p.auth?.type ?? 'bearer') !== 'none' && !this.keyStatus.get(p.id)) continue;
      if (p.models.every((m) => m.contextWindow && m.maxOutputTokens)) continue;
      this.limitsChecked.add(key);
      const provider = this.createProvider(p);
      void (async () => {
        try {
          const info = provider.listModelInfo
            ? await provider.listModelInfo(AbortSignal.timeout(15_000))
            : [];
          if (this.storeServerLimits(p, info)) this.patch({ providers: this.providerViews() });
        } catch (e) {
          this.deps.logger.debug(
            `Could not read model limits from ${p.id}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      })();
    }
  }

  // ------------------------------------------------------------------ runs

  private async sendPrompt(surface: Surface, text: string) {
    const session = surface.session;
    if (this.runs.has(session.id)) {
      this.notice(
        'warning',
        'Sovran is still working in this chat. Stop it before sending another message.',
        surface,
      );
      return;
    }
    const slash = parseSlash(text);
    const command = slash ? this.commands.find((c) => c.name === slash.name) : undefined;
    if (command?.kind === 'action') {
      if (command.name === 'compact') return this.compactNow(surface);
      if (command.name === 'new') return this.newSession(surface);
      if (command.name === 'export') return this.exportChat(surface);
    }
    const user: UserMessage = {
      role: 'user',
      id: randomUUID(),
      content: command && slash ? expandCommand(command, slash.args) : text,
      ...(command ? { display: text } : {}),
      createdAt: Date.now(),
    };
    const attachments = await this.attachments.collect(this.attachTarget(surface));
    if (attachments.length) user.attachments = attachments;
    const images = await this.attachments.collectImages(this.attachTarget(surface), session.id);
    if (images.length) user.images = images;
    surface.attachments = [];
    this.patchSurface(surface, { context: this.contextView(surface) });
    await this.startRun(session, user);
  }

  private resolveModel(session: Session): { provider: ProviderConfig; model: ModelConfig } | undefined {
    const resolved = this.nextRunModel();
    if (!resolved) {
      this.notice('error', 'Add a model provider before chatting.', this.surfaceFor(session.id));
      void this.setView(this.sidebar, 'providers');
    }
    return resolved;
  }

  /** The provider and model the next request uses, with the limits the server reported; undefined when none is set. */
  private nextRunModel(): { provider: ProviderConfig; model: ModelConfig } | undefined {
    const sel = this.effectiveModel();
    const provider = sel && this.providers.find((p) => p.id === sel.providerId);
    const model = sel && provider?.models?.find((m) => m.id === sel.modelId);
    if (!provider || !model) return undefined;
    // A copy: the limits the server reported are used for this run and never written back to settings or the file.
    return { provider, model: { ...model, serverLimits: this.serverLimits(provider.id, model.id) } };
  }

  /** The known context window of the model the next request uses (see `knownWindow`). */
  private nextRunWindow(): number | undefined {
    const next = this.nextRunModel();
    return next && this.knownWindow(next.model);
  }

  /**
   * The model's context window when Sovran knows it (the user's value or the one the server reported), for the limits
   * that scale with it. Undefined for a model Sovran knows nothing about: it keeps the limits for small models.
   */
  private knownWindow(model: ModelConfig): number | undefined {
    const { defaultContextWindow, defaultMaxOutputTokens } = this.settings.agent;
    return knownContextWindow(
      effectiveLimits(model, model.serverLimits, {
        contextWindow: defaultContextWindow,
        maxOutputTokens: defaultMaxOutputTokens,
      }),
    );
  }

  /** A runner for one chat: its approval requests carry the chat, so they reach the surface that shows it. */
  private createRunner(provider: ProviderConfig, workspace: WorkspacePort, sessionId: string) {
    const approvals: ApprovalPort = {
      request: (request, signal) => this.approvals.request(sessionId, request, signal),
    };
    return new AgentRunner({
      provider: this.createProvider(provider),
      registry: this.registry,
      workspace,
      process: this.deps.process,
      approvals,
      capabilities: this.deps.capabilities,
      logger: this.deps.logger,
      documents: this.attachments.documents,
      web: this.deps.web,
    });
  }

  private beginRun(
    session: Session,
    activity: RunView['activity'],
    maxIterations = this.settings.agent.maxIterations,
  ): ActiveRun {
    const abort = new AbortController();
    const view: RunView = {
      sessionId: session.id,
      iteration: 0,
      maxIterations,
      startedAt: Date.now(),
      activity,
    };
    const run: ActiveRun = { sessionId: session.id, abort, view };
    this.runs.set(session.id, run);
    this.patchSession(session.id, { run: view });
    this.updateStatusBar();
    this.liveSessionsChanged();
    return run;
  }

  private endRun(session: Session) {
    this.runs.delete(session.id);
    this.updateStatusBar();
    this.liveSessionsChanged();
  }

  /** Appends `user` (if needed) and runs the agent for it. `mergeInto` keeps an earlier checkpoint when retrying. */
  private async startRun(session: Session, user: UserMessage, mergeInto?: Checkpoint, resume = false) {
    // Checked again here, with nothing awaited before beginRun: two quick sends must not start two runs in one chat.
    if (this.runs.has(session.id)) return;
    const resolved = this.resolveModel(session);
    if (!resolved) return;
    const { provider, model } = resolved;
    const previous = resume ? user.task : undefined;
    const resumeAnchor = previous && session.messages.at(-1)?.id;
    user.task = { status: 'running', actions: previous?.actions.slice() ?? [], changes: previous?.changes.slice() ?? [] };
    const task = user.task;
    if (provider.auth?.type !== 'none' && !this.keyStatus.get(provider.id)) {
      this.notice(
        'warning',
        `${provider.name} has no API key stored. Requests are sent without credentials.`,
        this.surfaceFor(session.id),
      );
    }

    if (!session.messages.includes(user)) session.messages.push(user);
    if (session.title === DEFAULT_TITLE) {
      // The first words are the title right away; a generated title replaces them when (and if) it arrives.
      session.title = deriveTitle(user.display ?? user.content);
      // The expanded text (a slash command's prompt) says more than what was typed; attachments are never sent.
      if (this.settings.generateTitles) void this.nameSession(session, user.content, { provider, model });
    }
    session.updatedAt = Date.now();
    session.providerId = provider.id;
    session.modelId = model.id;
    this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
    this.sessionChanged(session);
    void this.persist(session);

    const mode: AgentMode = vscode.workspace.isTrusted ? this.mode : 'plan';
    // Limits the user left unset scale with the model's window, for this run only.
    const settings = scaleAgentSettings(this.settings.agent, this.knownWindow(model));
    const run = this.beginRun(session, { phase: 'thinking', label: 'Thinking' }, settings.maxIterations);
    let secrets: readonly (string | undefined)[] = [];
    // Every write in this run goes through the recorder, so the run can be undone as a unit.
    // The checkpoint is saved as files change, not only when the run ends: after a crash or a window closed
    // mid-run the changes are still on disk, and "Undo changes" must still be there. Saves run one at a time.
    const checkpointId = mergeInto?.id ?? randomUUID();
    let checkpointSaves: Promise<void> = Promise.resolve();
    const saveCheckpoint = () =>
      this.saveCheckpoint(session, user, recorder.changedFiles(), checkpointId, mergeInto, resume);
    const changes = new TaskChanges(previous?.changes ?? [], mergeInto?.files ?? [], resume);
    const recorder: CheckpointRecorder = new CheckpointRecorder(this.deps.workspace, (file, after) => {
      const snapshot = { ...file };
      checkpointSaves = checkpointSaves.then(async () => {
        const resolved = await resolveAndVerify(snapshot.absolutePath, this.deps.workspace).catch(() => undefined);
        const names = resolved ? await policyPaths(resolved, this.deps.workspace) : [];
        const protectedFile = !resolved || names.some((name) => isProtectedPath(name, this.settings.agent.policy.protectedPaths));
        task.changes = changes.record(snapshot, after, this.rel(snapshot.absolutePath), protectedFile, secrets);
        await saveCheckpoint();
        this.schedulePersist(session);
      });
    });
    const runner = this.createRunner(provider, recorder, session.id);
    this.deps.logger.info(`Run started · ${provider.id}/${model.id} · ${mode} mode`);
    try {
      const secret = await this.deps.secrets.get(provider.id);
      this.deps.logger.addSecret(secret);
      secrets = [secret, ...(this.deps.mcp?.secrets() ?? [])];
      const instructions = await this.projectInstructions();
      const observeAction = async (action: TaskAction) => {
        const index = task.actions.findIndex((entry) => entry.id === action.id);
        if (index < 0) task.actions.push(action);
        else task.actions[index] = action;
        await checkpointSaves;
        if (this.deleted.has(session.id)) return;
        try {
          await this.deps.repo.save(session);
        } catch {
          if (action.status === 'running') {
            task.actions.pop();
            throw new Error('Could not persist the action before dispatch.');
          }
          this.deps.logger.warn('Could not save the observed action result.');
        }
      };
      const outcome = await runner.run({
        session,
        providerId: provider.id,
        model,
        mode,
        settings,
        grants: this.grantsFor(session.id),
        signal: run.abort.signal,
        emit: (e) => this.onAgentEvent(session, e),
        userInstructions: this.settings.customInstructions,
        projectInstructions: instructions?.content,
        projectInstructionsSource: instructions?.content.trim() ? {
          path: instructions.path, origin: 'instructions', startLine: 1,
          endLine: instructions.content.split(/\r?\n/).length, truncated: instructions.truncated,
        } : undefined,
        // MCP tokens too: a server could echo its own token in a result, which would reach the model and the chat file.
        secrets,
        observeAction,
        ...(previous && resumeAnchor ? { resume: {
          afterMessageId: resumeAnchor,
          facts: [
            'Resume the task below. Inspect the workspace as it is now before making changes.',
            'Treat the recorded actions as prior effects. Do not repeat them without a fresh user decision.',
            '',
            `Original goal: ${redact(user.content, secrets)}`,
            '',
            '<task_state>',
            neutralizeClosingTags(taskFacts(previous), ['task_state']),
            '</task_state>',
          ].join('\n'),
        } } : {}),
        autoCompact: this.settings.autoCompact,
        // Read live: switching the approval mode or allowing a command mid-run applies to the next action.
        policy: () => ({ ...this.settings.agent.policy, approvalMode: this.approvalMode }),
        images: await this.attachments.imageUrls(session, model, provider.id),
        routing: this.routingHints(user),
        targetedContext: { excluded: excludesWorkspaceFile },
      });
      task.status = outcome.reason;
      this.deps.logger.info(
        `Run finished · ${outcome.reason}${outcome.error ? ` · ${outcome.error.kind}` : ''}`,
      );
    } catch (e) {
      task.status = run.abort.signal.aborted ? 'cancelled' : 'error';
      const message = redact(e instanceof Error ? e.message : String(e), secrets);
      this.deps.logger.error(`Run crashed: ${message}`);
      this.notice('error', `The run stopped unexpectedly: ${message}`, this.surfaceFor(session.id));
    } finally {
      this.flush();
      this.approvals.drop(session.id);
      await checkpointSaves;
      await saveCheckpoint();
      this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
      session.updatedAt = Date.now();
      this.cancelPersist(session.id);
      await this.persist(session);
      this.endRun(session);
      this.patchSession(session.id, {
        run: null,
        approvals: [],
        grants: { edits: this.grantsFor(session.id).edits },
      });
    }
  }

  /**
   * Asks the model for a short title, in parallel with the run (a few tokens, so it barely delays it). Runs on the
   * title model when one is set, else on the chat's model. The title is kept only if the user has not renamed the chat
   * or deleted it meanwhile; any failure keeps the first-words title.
   */
  private async nameSession(
    session: Session,
    text: string,
    chat: { provider: ProviderConfig; model: ModelConfig },
  ) {
    const derived = session.title;
    const sel = this.exists(this.titleModel) ? this.titleModel : null;
    const provider = sel ? this.providers.find((p) => p.id === sel.providerId) : chat.provider;
    const model = sel ? provider?.models?.find((m) => m.id === sel.modelId) : chat.model;
    if (!provider || !model) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    this.titleRequests.add(ac);
    try {
      const title = await generateTitle(this.createProvider(provider), model, text, ac.signal);
      if (!title || session.title !== derived || !this.loaded.has(session.id)) return;
      session.title = title;
      this.sessionChanged(session);
      await this.persist(session);
    } catch (e) {
      const err = e instanceof ProviderError ? e : errorFromException(e, { url: provider.baseUrl });
      this.deps.logger.warn(`Naming the chat with ${provider.id}/${model.id} failed: ${err.message}`);
    } finally {
      clearTimeout(timer);
      this.titleRequests.delete(ac);
    }
  }

  private async saveCheckpoint(
    session: Session,
    user: UserMessage,
    files: FileSnapshot[],
    id: string,
    mergeInto?: Checkpoint,
    preserveExternalEdits = false,
  ) {
    const merged = mergeInto ? mergeSnapshots(mergeInto.files, files, preserveExternalEdits) : files;
    if (merged.length === 0) {
      // Every file is back as it was (an edit the same run reverted): nothing is left to undo.
      if (user.checkpoint?.id === id) {
        delete user.checkpoint;
        this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
      }
      return;
    }
    const checkpoint: Checkpoint = {
      id,
      sessionId: session.id,
      userMessageId: user.id,
      createdAt: Date.now(),
      files: merged,
    };
    try {
      await this.deps.checkpoints.save(checkpoint);
    } catch (e) {
      this.deps.logger.error(`Saving checkpoint failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    user.checkpoint = { id: checkpoint.id, files: merged.map((f) => this.rel(f.absolutePath)) };
    this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
  }

  // ------------------------------------------------------------------ rollback, retry, rewind

  private async restoreCheckpoint(surface: Surface, messageId: string) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.notice('warning', 'Stop the current run before undoing changes.', surface);
    const user = session.messages.find((m): m is UserMessage => m.id === messageId && m.role === 'user');
    if (!user?.checkpoint || user.checkpoint.restoredAt) return;
    const checkpoint = await this.deps.checkpoints.load(session.id, user.checkpoint.id);
    if (!checkpoint)
      return this.notice('error', 'The snapshot for these changes is no longer available.', surface);
    const plan = await planRestore(checkpoint.files, this.deps.workspace);
    const modified = plan.filter((p) => p.state === 'modified');
    let includeModified = false;
    if (modified.length) {
      const names = modified
        .slice(0, 6)
        .map((p) => this.rel(p.snapshot.absolutePath))
        .join('\n');
      const choice = await vscode.window.showWarningMessage(
        `${modified.length} file${modified.length === 1 ? ' was' : 's were'} changed after Sovran edited ${modified.length === 1 ? 'it' : 'them'}.`,
        { modal: true, detail: `${names}\n\nRestoring discards those later changes.` },
        'Restore all',
        'Skip changed files',
      );
      if (!choice) return;
      includeModified = choice === 'Restore all';
    }
    const result = await restoreFiles(plan, this.deps.workspace, includeModified);
    user.checkpoint.restoredAt = Date.now();
    this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
    await this.persist(session);
    this.notice(
      'info',
      `Undid changes to ${result.restored.length} file${result.restored.length === 1 ? '' : 's'}${result.skipped.length ? `; kept ${result.skipped.length} you changed` : ''}. Use Undo in the editor to reverse this.`,
      surface,
    );
  }

  /** Asks whether discarded responses should also have their file changes undone. */
  private async confirmRewind(users: readonly UserMessage[]): Promise<'none' | 'undo' | 'keep' | 'cancel'> {
    const pending = users.filter((u) => u.checkpoint && !u.checkpoint.restoredAt);
    if (pending.length === 0) return 'none';
    const files = [...new Set(pending.flatMap((u) => u.checkpoint!.files))];
    const choice = await vscode.window.showWarningMessage(
      `Also undo the file changes from the discarded response${pending.length === 1 ? '' : 's'}?`,
      {
        modal: true,
        detail: `${files.length} file${files.length === 1 ? '' : 's'} changed:\n${files.slice(0, 8).join('\n')}${files.length > 8 ? '\n…' : ''}`,
      },
      'Undo changes',
      'Keep changes',
    );
    return choice === 'Undo changes' ? 'undo' : choice === 'Keep changes' ? 'keep' : 'cancel';
  }

  private async undoMessages(session: Session, users: readonly UserMessage[], surface: Surface) {
    let skipped = 0;
    for (const u of [...users].reverse()) {
      if (!u.checkpoint || u.checkpoint.restoredAt) continue;
      const cp = await this.deps.checkpoints.load(session.id, u.checkpoint.id);
      if (!cp) continue;
      const result = await restoreFiles(
        await planRestore(cp.files, this.deps.workspace),
        this.deps.workspace,
        false,
      );
      skipped += result.skipped.length;
      u.checkpoint.restoredAt = Date.now();
    }
    if (skipped)
      this.notice(
        'warning',
        `Kept ${skipped} file${skipped === 1 ? '' : 's'} you changed after Sovran edited ${skipped === 1 ? 'it' : 'them'}.`,
        surface,
      );
  }

  /** Drops the compaction boundary when the message it points to no longer exists. */
  private fixCompaction(session: Session) {
    if (session.compaction && !session.messages.some((m) => m.id === session.compaction!.firstKeptId))
      delete session.compaction;
  }

  private async retry(surface: Surface) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.notice('warning', 'Stop the current run before retrying.', surface);
    let i = session.messages.length - 1;
    while (i >= 0 && session.messages[i]!.role !== 'user') i--;
    if (i < 0) return;
    const user = session.messages[i] as UserMessage;
    const decision = await this.confirmRewind([user]);
    if (decision === 'cancel') return;
    let mergeInto: Checkpoint | undefined;
    if (decision === 'undo') {
      await this.undoMessages(session, [user], surface);
      delete user.checkpoint;
    } else if (decision === 'keep' && user.checkpoint) {
      mergeInto = await this.deps.checkpoints.load(session.id, user.checkpoint.id);
    }
    session.messages.length = i + 1;
    this.fixCompaction(session);
    this.resync(session);
    await this.startRun(session, user, mergeInto);
  }

  private async resumeTask(surface: Surface, messageId: string) {
    const session = surface.session;
    const user = session.messages.findLast((message): message is UserMessage => message.role === 'user');
    if (this.runs.has(session.id) || user?.id !== messageId || !canResume(user.task)) return;
    const checkpoint = user.checkpoint && !user.checkpoint.restoredAt
      ? await this.deps.checkpoints.load(session.id, user.checkpoint.id)
      : undefined;
    if (surface.session !== session || user !== session.messages.findLast((m) => m.role === 'user')) return;
    await this.startRun(session, user, checkpoint, true);
  }

  private async editMessage(surface: Surface, messageId: string, text: string) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.notice('warning', 'Stop the current run before editing a message.', surface);
    const i = session.messages.findIndex((m) => m.id === messageId && m.role === 'user');
    if (i < 0) return;
    const original = session.messages[i] as UserMessage;
    const discarded = session.messages.slice(i).filter((m): m is UserMessage => m.role === 'user');
    const decision = await this.confirmRewind(discarded);
    if (decision === 'cancel') return;
    if (decision === 'undo') await this.undoMessages(session, discarded, surface);
    session.messages.length = i;
    this.fixCompaction(session);
    const slash = parseSlash(text);
    const command = slash
      ? this.commands.find((c) => c.name === slash.name && c.kind === 'prompt')
      : undefined;
    const user: UserMessage = {
      role: 'user',
      id: randomUUID(),
      content: command && slash ? expandCommand(command, slash.args) : text,
      ...(command ? { display: text } : {}),
      ...(original.attachments ? { attachments: original.attachments } : {}),
      ...(original.images ? { images: original.images } : {}),
      createdAt: Date.now(),
    };
    this.resync(session);
    await this.startRun(session, user);
  }

  /** Sends a full snapshot to the surface showing the chat, after its messages were cut (retry, edit). */
  private resync(session: Session) {
    const surface = this.surfaceFor(session.id);
    if (surface) this.sendState(surface);
  }

  /** Summarizes the older messages of `surface`'s chat (the last chat used, from the command). */
  /** Saves the chat shown on `surface` as Markdown, masking every key Sovran holds and credential-like text. */
  async exportChat(surface: Surface = this.target()) {
    const session = surface.session;
    if (!session.messages.length) return this.notice('info', 'There is nothing to export in this chat yet.', surface);
    try {
      const secrets = [
        ...(await Promise.all(this.providers.map((p) => this.deps.secrets.get(p.id)))),
        ...(this.deps.mcp?.secrets() ?? []),
      ];
      const file = await exportChat(session, secrets);
      if (file) this.notice('info', `Exported the chat to ${vscode.workspace.asRelativePath(file)}.`, surface);
    } catch (e) {
      this.notice('error', `Could not export the chat: ${e instanceof Error ? e.message : String(e)}`, surface);
    }
  }

  async compactNow(surface: Surface = this.target()) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.notice('warning', 'Stop the current run before compacting.', surface);
    if (!planCompaction(messagesForModel(session), 1)) {
      return this.notice('info', 'There is not enough conversation to summarize yet.', surface);
    }
    const resolved = this.resolveModel(session);
    if (!resolved) return;
    const run = this.beginRun(session, { phase: 'compacting', label: 'Summarizing earlier messages' });
    const secret = await this.deps.secrets.get(resolved.provider.id);
    try {
      await this.createRunner(resolved.provider, this.deps.workspace, session.id).compact(
        {
          session,
          model: resolved.model,
          settings: this.settings.agent,
          signal: run.abort.signal,
          emit: (e) => this.onAgentEvent(session, e),
          secrets: [secret],
        },
        1,
      );
    } finally {
      this.endRun(session);
      await this.persist(session);
      this.patchSession(session.id, { run: null });
    }
  }

  /** Attaches a workspace file named by the webview (`@` mention, attach menu). */
  private async attachPath(surface: Surface, p: string) {
    if (await this.attachments.attachWorkspacePath(this.attachTarget(surface), p))
      this.patchSurface(surface, { context: this.contextView(surface) });
  }

  /** Stops the run of one chat. Without an id ("Stop Agent"): the last chat used, or every run when it is idle. */
  cancel(sessionId?: string) {
    const ids = sessionId
      ? [sessionId]
      : this.runs.has(this.target().session.id)
        ? [this.target().session.id]
        : [...this.runs.keys()];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (!run) continue;
      run.abort.abort();
      run.view = { ...run.view, activity: { phase: 'thinking', label: 'Stopping' } };
      this.patchSession(id, { run: run.view });
    }
  }

  /** What on-demand tool loading may know besides the message: the slash command's units and the MCP servers. */
  private routingHints(user: UserMessage): RoutingHints {
    const slash = user.display ? parseSlash(user.display) : null;
    const command = slash ? this.commands.find((c) => c.name === slash.name && c.kind === 'prompt') : undefined;
    return {
      ...(command?.tools?.length ? { commandUnits: command.tools } : {}),
      servers: (this.deps.mcp?.view().servers ?? []).map((server) => ({
        id: server.id,
        name: server.name,
        ...(server.managed ? { integration: server.managed.id } : {}),
      })),
    };
  }

  private async projectInstructions() {
    if (!this.settings.projectInstructions || !vscode.workspace.isTrusted) return undefined;
    const root = this.deps.workspace.roots()[0];
    if (!root) return undefined;
    try {
      // Sent with every request, unasked: a link out of the workspace or to a protected file is never followed.
      const file = await resolveAndVerify(path.join(root.path, 'AGENTS.md'), this.deps.workspace);
      const paths = await policyPaths(file, this.deps.workspace);
      if (paths.some((p) => isProtectedPath(p, this.settings.agent.policy.protectedPaths))) return undefined;
      const text = await this.deps.workspace.readFile(file.absolute);
      return { path: file.relative, content: text.slice(0, 8000), truncated: text.length > 8000 };
    } catch {
      return undefined;
    }
  }

  /** Projects a run's events to the surface showing its chat. The chat may move between surfaces while it runs. */
  private onAgentEvent(session: Session, e: AgentEvent) {
    const visible = !!this.surfaceFor(session.id);
    const run = this.runs.get(session.id);
    const setActivity = (activity: RunView['activity'], extra: Partial<RunView> = {}) => {
      if (!run) return;
      run.view = { ...run.view, ...extra, activity };
      this.patchSession(session.id, { run: run.view });
    };
    switch (e.type) {
      case 'iteration':
        return setActivity(
          { phase: 'thinking', label: 'Thinking' },
          { iteration: e.iteration, maxIterations: e.maxIterations },
        );
      case 'message_started':
        this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: e.message });
        return;
      case 'text_delta':
      case 'reasoning_delta': {
        const field = e.type === 'text_delta' ? 'content' : 'reasoning';
        if (run && run.view.activity.phase === 'thinking' && field === 'content')
          setActivity({ phase: 'streaming', label: 'Writing' });
        if (!visible) return;
        const key = `${e.messageId}:${field}`;
        const prev = this.deltas.get(key);
        if (prev) prev.text += e.text;
        else
          this.deltas.set(key, {
            type: 'messageDelta',
            sessionId: session.id,
            messageId: e.messageId,
            field,
            text: e.text,
          });
        return this.scheduleFlush();
      }
      case 'tool_call_streaming':
        return setActivity({
          phase: 'streaming',
          label: `Preparing ${this.deps.mcp?.describe(e.name) ?? e.name.replace(/_/g, ' ')}`,
          toolName: e.name,
        });
      case 'message_committed':
        this.flush();
        this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: e.message });
        return this.schedulePersist(session);
      case 'message_removed':
        this.flush();
        this.sendToSession(session.id, {
          type: 'messageRemoved',
          sessionId: session.id,
          messageId: e.messageId,
        });
        return;
      case 'tool_phase':
        return setActivity({ phase: e.phase, label: e.label, toolName: e.toolName, callId: e.callId });
      case 'tool_output': {
        if (!visible) return;
        const prev = this.outputs.get(e.callId);
        if (prev) prev.chunk += e.chunk;
        else
          this.outputs.set(e.callId, {
            type: 'toolOutput',
            sessionId: session.id,
            callId: e.callId,
            chunk: e.chunk,
          });
        return this.scheduleFlush();
      }
      case 'notice':
        // A chat with no surface (its tab was closed) has nobody to tell; the log still has it.
        if (!visible) return this.deps.logger.info(`Notice in a chat that is not shown: ${e.message}`);
        return this.notice(e.level, e.message, this.surfaceFor(session.id));
      case 'context':
        {
          const user = session.messages.findLast((m): m is UserMessage => m.role === 'user');
          if (user?.task && e.sources) {
            user.task.context = e.sources;
            this.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
          }
        }
        session.usage = {
          tokens: e.estimatedTokens,
          contextWindow: e.contextWindow,
          source: 'estimate',
          updatedAt: Date.now(),
          ...(e.breakdown ? { breakdown: e.breakdown } : {}),
        };
        this.patchSession(session.id, { usage: this.usageView(session) });
        return;
      case 'usage':
        if (e.promptTokens && session.usage) {
          session.usage = {
            ...session.usage,
            tokens: e.promptTokens,
            source: 'server',
            updatedAt: Date.now(),
          };
          this.patchSession(session.id, { usage: this.usageView(session) });
        }
        return;
      case 'tools_loaded':
        this.deps.logger.info(
          `Tools loaded (${e.reason}) · ${e.detail ? e.detail.join(' · ') : e.units.join(', ')}`,
        );
        if (visible) this.patchSurface(this.surfaceFor(session.id)!, this.toolsView(session));
        return;
      case 'tools_unloaded':
        this.deps.logger.info(`Tools unloaded (no longer used) · ${e.units.join(', ')}`);
        if (visible) this.patchSurface(this.surfaceFor(session.id)!, this.toolsView(session));
        return;
      case 'compaction_started':
        return setActivity({ phase: 'compacting', label: 'Summarizing earlier messages' });
      case 'compacted':
        this.patchSession(session.id, { compaction: this.compactionView(session) });
        if (visible) {
          this.notice(
            'info',
            `Summarized ${e.compaction.summarizedCount} earlier messages to free context. The full transcript is still shown here.`,
            this.surfaceFor(session.id),
          );
        }
        return this.schedulePersist(session);
    }
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), DELTA_FLUSH_MS);
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const d of this.deltas.values()) this.sendToSession(d.sessionId, d);
    for (const o of this.outputs.values()) this.sendToSession(o.sessionId, o);
    this.deltas.clear();
    this.outputs.clear();
  }

  // ------------------------------------------------------------------ approvals

  /**
   * Apply or Reject from a proposal's diff editor, or from the command palette. `uri` is the diff the button belongs
   * to; without it, the file change waiting in the last chat used (or the only one waiting).
   */
  async decideProposal(approved: boolean, uri?: unknown) {
    await this.approvals.decideProposal(approved, uri);
  }

  // ------------------------------------------------------------------ editor helpers

  /**
   * Where a file or diff opens for a chat in an editor tab: in the group of the code beside it, or a new group next to
   * it, never over the chat (that would hide the approval bar). Undefined for the view: the active group, as always.
   */
  private editorColumn(surface: Surface | undefined): vscode.ViewColumn | undefined {
    const column = surface?.panel?.viewColumn;
    if (!column) return undefined;
    const code = this.lastTextEditor?.viewColumn;
    return code && code !== column ? code : vscode.ViewColumn.Beside;
  }

  private async openFile(p: string, line: number | undefined, surface: Surface) {
    let resolved;
    try {
      resolved = resolveWorkspacePath(p, this.deps.workspace.roots());
    } catch {
      return this.notice('warning', `Cannot open ${p}: it is not inside the workspace.`, surface);
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absolute));
    const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preview: true,
      viewColumn: this.editorColumn(surface),
    });
  }

  private async openExternal(url: string) {
    let parsed: vscode.Uri;
    try {
      parsed = vscode.Uri.parse(url, true);
    } catch {
      return;
    }
    if (parsed.scheme !== 'https' && parsed.scheme !== 'http') return;
    await vscode.env.openExternal(parsed);
  }

  private async insertCode(code: string, surface: Surface) {
    const ed = this.textEditor();
    if (!ed) return this.notice('warning', 'Open a file to insert code.', surface);
    await ed.edit((b) => b.replace(ed.selection, code));
  }
}
