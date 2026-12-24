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
import type { AgentEvent } from '../core/agent/events';
import type { AgentMode, ApprovalMode, SessionGrants } from '../core/permissions/policy';
import { TOOL_GROUP_LABELS, normalizeExcludedGroups } from '../core/tools/groups';
import { CORE_UNIT, unitOf } from '../core/tools/loading';
import type { RoutingHints } from '../core/tools/routing';
import { estimateTokens } from '../core/context/contextManager';
import { isProtectedPath } from '../core/permissions/policy';
import { IMAGE_LIMITS } from '../core/images/images';
import type { ApprovalPort, DocumentConverterPort, ImageStorePort, WorkspacePort } from '../core/ports';
import { capabilityKey, type CapabilityStore } from '../core/providers/capabilities';
import { REASONING_EFFORTS, leastReasoning } from '../core/providers/reasoning';
import { ProviderError, errorFromException } from '../core/providers/errors';
import { resolveInfillModel } from '../core/providers/modelSelection';
import { effectiveLimits, type ModelInfo } from '../core/providers/limits';
import { knownContextWindow, projectInstructionChars, scaleAgentSettings } from '../core/context/scaling';
import type { ModelConfig, ProviderConfig } from '../core/providers/types';
import { policyPaths, resolveAndVerify, resolveWorkspacePath } from '../core/security/paths';
import {
  DEFAULT_TITLE,
  deriveTitle,
  dropLostCompaction,
  repairInterruptedSession,
  type Session,
  type SessionRepository,
  type SessionSummary,
  type UserMessage,
} from '../core/sessions/model';
import { commandToType } from '../core/sessions/commandToType';
import { generateTitle } from '../core/sessions/titles';
import { addTaskStats, canResume, taskFacts, type TaskAction, type TaskState, type TaskStats } from '../core/sessions/task';
import { redact } from '../core/security/redact';
import { createBuiltinRegistry } from '../core/tools/builtin';
import type { WebFetchPort } from '../core/web/types';
import type {
  AppState,
  EditorContextView,
  HostMessage,
  LiveSessionView,
  ProviderInput,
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
  readAutocompleteModel,
  readConfigFileEnabled,
  readSettings,
  readSettingsView,
  writeConfigFileEnabled,
  writeAutocompleteModel,
  writeNativeToolOverride,
  writeSetting,
  type HostSettings,
} from './config';
import type { ConfigFileHost } from './configFileHost';
import { exportChat } from './exportChat';
import { ApprovalCoordinator } from './approvals';
import { ProviderStore } from './providerStore';
import { SIDEBAR, SurfaceHub, type PanelHost, type Surface } from './surfaces';
import { AttachmentService, type AttachedFile, type AttachmentTarget } from './attachments';
import type { McpHost } from './mcpHost';
import type { HostLogger, ProviderSecrets, SovranStatusBar } from './services';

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
  /** The tokens the server counted so far; time and steps are read when the run ends. */
  stats: TaskStats;
}

/** A message written while the chat was working: it is sent when the run reaches its next step, or ends. */
interface WaitingMessage {
  user: UserMessage;
  /** What the user typed, and the files as they were attached, to give both back. */
  text: string;
  files: AttachedFile[];
}

/** Editor tab titles longer than this are shortened; the full title is in the chat header. */
const MAX_TAB_TITLE = 40;
/** A run at least this long says when it ends, if its chat is not on screen. */
const NOTIFY_AFTER_MS = 30_000;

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
  /** Providers, their keys and limits, the config file, and the models chosen for each role. */
  private readonly providerStore: ProviderStore;
  /** In-flight title requests, aborted on dispose. */
  private readonly titleRequests = new Set<AbortController>();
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
  /** The Activity Bar view (it always exists; its webview comes and goes with the view), then the editor tabs. */
  private readonly surfaces: SurfaceHub;
  /** Runs in progress, by session id. Each chat runs on its own, so chats in different tabs work in parallel. */
  private readonly runs = new Map<string, ActiveRun>();
  /** At most one per chat; with no run in progress, one that could not be given back yet (its chat is not on screen). */
  private readonly waiting = new Map<string, WaitingMessage>();
  private readonly approvals: ApprovalCoordinator;
  /** Files, documents and images for the next message of each surface. */
  private readonly attachments: AttachmentService;
  private editor: EditorContextView | null = null;
  /** The last focused text editor: a chat in an editor tab is the active editor, but the code beside it still counts. */
  private lastTextEditor: vscode.TextEditor | undefined;
  private readonly grants = new Map<string, SessionGrants>();
  private readonly registry = createBuiltinRegistry();
  /** Debounced saves, per session: chats running in parallel must not cancel each other's save. */
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private editorTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: ControllerDeps) {
    this.approvals = new ApprovalCoordinator(
      {
        changed: (sessionId) => {
          this.surfaces.patchSession(sessionId, { approvals: this.approvals.viewsFor(sessionId) });
          this.liveSessionsChanged();
        },
        visible: (sessionId) => !!this.onScreen(sessionId),
        reveal: (sessionId) => {
          const s = this.surfaces.surfaceFor(sessionId);
          void (s ? this.revealSurface(s) : this.openInEditor(sessionId));
        },
        editorColumn: (sessionId) => this.editorColumn(this.surfaces.surfaceFor(sessionId)),
        activeSessionId: () => this.surfaces.target().session.id,
        openDiffOnProposal: () => this.settings.openDiffOnProposal,
        allowCommand: async (entry, sessionId) => {
          await addAllowedCommand(entry);
          this.settings = readSettings(); // the running agent reads the policy live, so the next command benefits
          this.surfaces.notice(
            'info',
            `Commands starting with "${entry}" now run without asking. Manage the list in Settings.`,
            this.surfaces.surfaceFor(sessionId),
          );
        },
        allowMcpTool: async (serverId, tool, sessionId) => {
          await this.deps.mcp?.allowTool(serverId, tool).catch((e: unknown) => {
            this.surfaces.notice(
              'error',
              `Could not save "always allow" for ${tool}: ${e instanceof Error ? e.message : String(e)}`,
              this.surfaces.surfaceFor(sessionId),
            );
          });
        },
      },
      this.deps.diff,
      this.deps.logger,
    );
    this.providerStore = new ProviderStore(deps, {
      patch: (p) => this.surfaces.patch(p),
      send: (m) => this.surfaces.send(m),
      notice: (level, message) => this.surfaces.notice(level, message),
      modelsChanged: () => this.updateStatusBar(),
    });
    this.attachments = new AttachmentService(deps, {
      textEditor: () => this.textEditor(),
      editorBlock: (uri, rel) => this.editorBlock(uri, rel),
      protectedPaths: () => this.settings.agent.policy.protectedPaths,
      nextRunWindow: () => this.nextRunWindow(),
      chosenModel: () => {
        const sel = this.effectiveModel();
        const model = sel
          ? this.providerStore.providers.find((p) => p.id === sel.providerId)?.models?.find((m) => m.id === sel.modelId)
          : undefined;
        return sel && model ? { providerId: sel.providerId, model } : undefined;
      },
    });
    if (deps.mcp) this.registry.addSource(deps.mcp.hub);
    this.surfaces = new SurfaceHub(this.createSurface(SIDEBAR, 'sidebar', newSession('act')));
    this.loaded.set(this.surfaces.sidebar.session.id, this.surfaces.sidebar.session);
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
    this.surfaces.sidebar.includeEditor = this.settings.includeActiveEditor;
    this.approvalMode = this.settings.agent.policy.approvalMode;
    // Choosing Auto as the start-up default in settings is itself the informed choice.
    this.autoConfirmed = this.approvalMode === 'auto';
    await this.providerStore.init();
    this.commands = await this.deps.commandLoader.load().catch(() => mergeCommands([]));
    if (!vscode.workspace.isTrusted) this.mode = 'plan';
    this.surfaces.sidebar.session.mode = this.mode;
    this.sessions = await this.deps.repo.list().catch(() => []);
    this.updateEditorContext();
    this.updateStatusBar();

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleEditorUpdate()),
      vscode.window.onDidChangeTextEditorSelection(() => this.scheduleEditorUpdate()),
      vscode.workspace.onDidGrantWorkspaceTrust(async () => {
        this.commands = await this.deps.commandLoader.load();
        this.surfaces.patch({ workspace: this.workspaceView(), commands: this.commandViews() });
        this.refreshTools();
      }),
      this.deps.commandLoader.onDidChange(async () => {
        this.commands = await this.deps.commandLoader.load();
        this.surfaces.patch({ commands: this.commandViews() });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.surfaces.patch({ workspace: this.workspaceView() })),
      ...(this.deps.mcp
        ? [
            this.deps.mcp.onDidChange(() => {
              this.surfaces.patch({ mcp: this.mcpView() });
              this.refreshTools();
            }),
          ]
        : []),
      this.deps.configFile.onDidChange(() => void this.providerStore.reloadConfigFile('change')),
      vscode.workspace.onDidChangeConfiguration(async (e) => {
        if (!e.affectsConfiguration('sovran')) return;
        this.settings = readSettings();
        if (e.affectsConfiguration('sovran.context.includeActiveEditor'))
          for (const s of this.surfaces.values()) s.includeEditor = this.settings.includeActiveEditor;
        await this.providerStore.reload();
        if (e.affectsConfiguration('sovran.configFile.enabled'))
          void this.providerStore.reloadConfigFile(readConfigFileEnabled() ? 'enable' : 'startup');
        else this.providerStore.settingsChanged();
        this.providerStore.readChoices(e.affectsConfiguration('sovran.defaultModel'));
        this.updateStatusBar();
        this.updateEditorContext();
        // `sovran.sessions.persist` decides where chats are kept, so the history may now be another list.
        this.sessions = await this.deps.repo.list().catch(() => this.sessions);
        this.surfaces.patch({
          sessions: this.sessions,
          providers: this.providerStore.views(),
          selected: this.providerStore.selected,
          planModel: this.providerStore.planModel,
          titleModel: this.providerStore.titleModel,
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
  attach(post: (m: HostMessage) => void, visible?: () => boolean) {
    this.surfaces.sidebar.post = post;
    this.surfaces.sidebar.visible = visible;
  }

  detach() {
    this.surfaces.sidebar.post = undefined;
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
    this.surfaces.add(surface);
    const previous = this.surfaces.surfaceFor(session.id, surface);
    if (previous) this.showSession(previous, this.blankSession());
    panel.setTitle(this.tabTitle(session));
    this.liveSessionsChanged();
  }

  /** The editor tab was closed. A run in its chat continues; if it needs approval, Sovran offers to reopen the chat. */
  removePanel(id: string) {
    const surface = this.surfaces.get(id);
    if (!surface || surface.kind !== 'panel') return;
    this.surfaces.remove(id);
    this.forget(surface.session);
    this.liveSessionsChanged();
  }

  /** A surface received focus (its webview reported it, or its editor tab became active). */
  surfaceFocused(id: string) {
    this.surfaces.focused(id);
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
    if (session.messages.length === 0 && !this.surfaces.surfaceFor(session.id) && !this.runs.has(session.id))
      this.loaded.delete(session.id);
  }

  /** Shows `session` in `surface` and sends the surface a full snapshot. */
  private showSession(surface: Surface, session: Session) {
    const previous = surface.session;
    surface.session = session;
    surface.view = 'chat';
    if (previous !== session) {
      this.forget(previous);
      // Removing the active file holds for one chat.
      surface.includeEditor = this.settings.includeActiveEditor;
    }
    surface.panel?.setTitle(this.tabTitle(session));
    this.sendState(surface);
    this.liveSessionsChanged();
  }

  /**
   * A full snapshot. Pending text deltas go out first: the snapshot already contains their text, and a delta arriving
   * after it would add the text twice.
   */
  private sendState(surface: Surface) {
    this.surfaces.flush();
    this.surfaces.sendTo(surface, { type: 'state', state: this.snapshot(surface) });
    if (!this.runs.has(surface.session.id)) this.giveBack(surface.session.id);
  }

  private tabTitle(session: Session): string {
    return this.titleForTab(session.title);
  }

  private titleForTab(t: string): string {
    return t.length > MAX_TAB_TITLE ? `${t.slice(0, MAX_TAB_TITLE - 1).trimEnd()}…` : t;
  }

  /** Sends the chat's header (title and messages) to the surface showing it and renames its editor tab. */
  private sessionChanged(session: Session) {
    const surface = this.surfaces.surfaceFor(session.id);
    if (!surface) return;
    this.surfaces.patchSurface(surface, {
      session: { id: session.id, title: session.title, messages: session.messages },
    });
    surface.panel?.setTitle(this.tabTitle(session));
  }

  /** Opens a chat in an editor tab, or focuses the tab that already shows it. Without an id, a new chat. */
  async openInEditor(sessionId?: string) {
    if (!this.deps.openPanel) return;
    const shown = sessionId ? this.surfaces.surfaceFor(sessionId) : undefined;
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
    const session = this.surfaces.sidebar.session;
    await this.openInEditor(session.messages.length ? session.id : undefined);
  }

  dispose() {
    for (const run of this.runs.values()) run.abort.abort();
    for (const ac of this.titleRequests) ac.abort();
    for (const d of this.disposables) d.dispose();
    this.surfaces.dispose();
    for (const t of this.persistTimers.values()) clearTimeout(t);
    clearTimeout(this.editorTimer);
  }

  // ------------------------------------------------------------------ webview messages

  /** Handles a validated message from the webview of surface `from` (the Activity Bar view when omitted). */
  async handle(msg: WebviewMessage, from: string = SIDEBAR): Promise<void> {
    const surface = this.surfaces.get(from);
    if (!surface) return;
    // Anything but the start-up handshake means the user is working in this surface.
    if (msg.type !== 'ready') this.surfaces.focused(from);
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
        case 'editWaiting':
          return this.giveBack(surface.session.id);
        case 'removeWaiting':
          return this.setWaiting(surface.session.id, undefined);
        case 'approval':
          return await this.approvals.resolve(
            msg.id,
            { approved: msg.approved, grant: msg.grant, feedback: msg.feedback, answer: msg.answer },
            msg.allowCommand,
            msg.allowTool,
          );
        case 'openApprovalDiff':
          return await this.approvals.showDiff(msg.id);
        case 'openCommandInTerminal':
          return await this.openCommandInTerminal(surface, msg.callId);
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
          this.surfaces.patchSurface(surface, this.toolsView(session));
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
          return await this.providerStore.openConfigFile();
        case 'reloadConfigFile':
          return await this.providerStore.reloadConfigFile('change');
        case 'stopConfigFile':
          return await this.providerStore.stopConfigFile();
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
          return this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
        case 'setIncludeEditor':
          surface.includeEditor = msg.value;
          return this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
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
          return await this.providerStore.delete(msg.id);
        case 'checkProviderFeatures':
          return await this.providerStore.checkFeatures(msg.providerId, msg.modelId, (update) =>
            this.surfaces.sendTo(surface, {
              type: 'providerFeatures',
              providerId: msg.providerId,
              modelId: msg.modelId,
              ...update,
            }),
          );
        case 'stopProviderFeatures':
          return this.providerStore.stopFeatureCheck(msg.providerId);
        case 'testProvider':
          return await this.testProvider(msg.requestId, msg.providerId, surface);
        case 'setApiKey':
          return await this.providerStore.promptApiKey(msg.providerId);
        case 'openSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'sovran');
          return;
        case 'saveMcpServer':
          return await this.deps.mcp?.save(msg.server);
        case 'addMcpIntegration':
          return await this.deps.mcp?.addIntegration(msg.integration, msg.profile);
        case 'installMcpIntegration':
          return await this.deps.mcp?.installIntegration(msg.integration);
        case 'updateMcpIntegration':
          return await this.deps.mcp?.updateIntegration(msg.id);
        case 'allowMcpReadTools':
          return await this.deps.mcp?.allowReadTools(msg.id);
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
          return this.surfaces.sendTo(surface, {
            type: 'fileSuggestions',
            requestId: msg.requestId,
            items: await this.attachments.suggest(msg.query),
          });
        case 'attachPath':
          return await this.attachPath(surface, msg.path);
        case 'listDirectory':
          return this.surfaces.sendTo(surface, {
            type: 'directoryListing',
            requestId: msg.requestId,
            listing: await this.attachments.listDirectory(msg.path),
          });
        case 'attachImage':
          if (this.attachments.attachPasted(this.attachTarget(surface), msg.data))
            this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
          return;
        case 'uploadFiles':
          if (await this.attachments.upload(this.attachTarget(surface)))
            this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
          return;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.deps.logger.error(`Failed to handle ${msg.type}: ${message}`);
      this.surfaces.notice('error', message, surface);
    }
  }

  // ------------------------------------------------------------------ state projection

  /** The full state for one surface: its chat and screen, plus everything the surfaces share. */
  snapshot(surface: Surface = this.surfaces.sidebar): AppState {
    const session = surface.session;
    return {
      surface: surface.kind,
      view: surface.view,
      workspace: this.workspaceView(),
      providers: this.providerStore.views(),
      selected: this.providerStore.selected,
      mode: this.mode,
      approvalMode: this.approvalMode,
      sessions: this.sessions,
      liveSessions: this.liveSessionViews(),
      session: { id: session.id, title: session.title, messages: session.messages },
      run: this.runs.get(session.id)?.view ?? null,
      approvals: this.approvals.viewsFor(session.id),
      waiting: this.waitingView(session.id),
      tasks: this.tasksView(session),
      context: this.contextView(surface),
      grants: { edits: this.grantsFor(session.id).edits },
      planModel: this.providerStore.planModel,
      titleModel: this.providerStore.titleModel,
      autocompleteModel: readAutocompleteModel(),
      usage: this.usageView(session),
      compaction: this.compactionView(session),
      commands: this.commandViews(),
      settings: readSettingsView(this.settings),
      configFile: this.providerStore.configFile,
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
    const model = this.providerStore.providers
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
    for (const surface of this.surfaces.values()) this.surfaces.patchSurface(surface, this.toolsView(surface.session));
  }

  /** Chats open in editor tabs or running, so the chat list can show where each one is and whether it needs you. */
  private liveSessionViews(): LiveSessionView[] {
    const ids = new Set<string>(this.runs.keys());
    for (const s of this.surfaces.values()) if (s.kind === 'panel') ids.add(s.session.id);
    const awaiting = this.approvals.awaitingSessions();
    return [...ids].map((id) => ({
      id,
      inEditor: this.surfaces.surfaceFor(id)?.kind === 'panel',
      running: this.runs.has(id),
      needsApproval: awaiting.has(id),
    }));
  }

  private liveSessionsChanged() {
    this.surfaces.patch({ liveSessions: this.liveSessionViews() });
  }

  private usageView(s: Session): AppState['usage'] {
    return s.usage
      ? {
          tokens: s.usage.tokens,
          contextWindow: s.usage.contextWindow,
          source: s.usage.source,
          ...(s.usage.cachedTokens === undefined ? {} : { cachedTokens: s.usage.cachedTokens }),
          ...(s.usage.resultsLeftOut ? { resultsLeftOut: s.usage.resultsLeftOut } : {}),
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

  /** Each surface has its own attachments; the active editor is the same for all. */
  private patchContexts() {
    for (const s of this.surfaces.values()) this.surfaces.patchSurface(s, { context: this.contextView(s) });
  }

  /** A notice for every surface, from services outside the controller (MCP servers). */
  showNotice(level: 'info' | 'warning' | 'error', message: string) {
    this.surfaces.notice(level, message);
  }

  private workspaceView(): AppState['workspace'] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return {
      name: vscode.workspace.name ?? null,
      trusted: vscode.workspace.isTrusted,
      hasFolder: folders.length > 0,
    };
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
      ? this.providerStore.providers.find((p) => p.id === effective.providerId)?.baseUrl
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
    const m = this.providerStore.providers
      .find((p) => p.id === sel.providerId)
      ?.models?.find((x) => x.id === sel.modelId);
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
      notice: (level, message) => this.surfaces.notice(level, message, surface),
    };
  }

  /** Quick pick of workspace files for the next message of `surface` (the last chat used, from the command). */
  async attachFiles(surface: Surface = this.surfaces.target()) {
    if (await this.attachments.pickWorkspaceFiles(this.attachTarget(surface)))
      this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
  }

  // ------------------------------------------------------------------ sessions

  /** Changes what a surface shows. Chats in editor tabs only show chats: lists and settings open in the view. */
  private async setView(surface: Surface, view: View) {
    if (surface.kind === 'panel' && view !== 'chat') {
      await this.setView(this.surfaces.sidebar, view);
      return this.deps.reveal();
    }
    surface.view = view;
    this.surfaces.patchSurface(surface, { view });
  }

  /** Shows a screen of the Activity Bar view (History, Settings, Providers). */
  showView(view: View) {
    void this.setView(this.surfaces.sidebar, view);
  }

  focusComposer(surface: Surface = this.surfaces.target(), text?: string) {
    void this.setView(surface, 'chat');
    this.surfaces.sendTo(surface, { type: 'focusComposer', text });
  }

  /** "Ask Sovran About Selection": the last chat used shows it, with the active file or selection attached. */
  async askAboutSelection() {
    const surface = this.surfaces.target();
    await this.revealSurface(surface);
    surface.includeEditor = true;
    this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
    this.focusComposer(surface);
  }

  /** Focuses the last Sovran surface used: the view, or the chat in an editor tab. */
  async focus() {
    await this.revealSurface(this.surfaces.target());
  }

  /** Starts a new chat in `surface` (the view when called from its New Chat button or the command). */
  newSession(surface: Surface = this.surfaces.sidebar) {
    if (surface.session.messages.length === 0) {
      surface.includeEditor = this.settings.includeActiveEditor;
      this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
      void this.setView(surface, 'chat');
    } else {
      this.showSession(surface, this.blankSession());
    }
    this.surfaces.sendTo(surface, { type: 'focusComposer' });
  }

  /** Shows a chat in `surface`. A chat already open in another tab or in the view is focused there instead. */
  private async openSession(surface: Surface, id: string) {
    const elsewhere = this.surfaces.surfaceFor(id, surface);
    if (elsewhere) return this.revealSurface(elsewhere);
    if (surface.session.id === id) return this.setView(surface, 'chat');
    const s = await this.loadSession(id);
    if (!s) {
      this.surfaces.notice('error', 'This chat could not be loaded. It may have been deleted.', surface);
      this.sessions = await this.deps.repo.list();
      this.surfaces.patch({ sessions: this.sessions });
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
    this.waiting.delete(id);
    this.cancel(id);
    this.cancelPersist(id);
    await this.deps.repo.delete(id);
    await this.deps.checkpoints.deleteForSession(id).catch(() => undefined);
    await this.deps.images.deleteForSession(id).catch(() => undefined);
    this.loaded.delete(id);
    this.grants.delete(id);
    this.sessions = await this.deps.repo.list();
    // The surface that showed it (the view or an editor tab) starts a new chat.
    const shown = this.surfaces.surfaceFor(id);
    if (shown) this.showSession(shown, this.blankSession());
    this.surfaces.patch({ sessions: this.sessions });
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
      this.surfaces.patch({ sessions: this.sessions });
    } catch (e) {
      this.deps.logger.error(`Saving session failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ------------------------------------------------------------------ modes & models

  setMode(mode: AgentMode) {
    if (mode === 'act' && !vscode.workspace.isTrusted) {
      this.surfaces.notice(
        'warning',
        'Act mode needs a trusted workspace. Use "Manage Workspace Trust" to trust this folder.',
      );
      mode = 'plan';
    }
    this.mode = mode;
    // The mode is the window's, so it applies to every open chat.
    for (const s of this.surfaces.values()) s.session.mode = mode;
    this.updateStatusBar();
    this.surfaces.patch({ mode });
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
      this.surfaces.notice(
        'warning',
        'Automatic approvals need a trusted workspace. Use "Manage Workspace Trust" to trust this folder.',
      );
      return this.surfaces.patch({ approvalMode: this.approvalMode });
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
      if (choice !== 'Turn On Auto') return this.surfaces.patch({ approvalMode: this.approvalMode });
      this.autoConfirmed = true;
    }
    // Plan mode stays read-only: the approval mode is remembered and applies when the user switches to Act.
    this.approvalMode = mode;
    this.deps.logger.info(`Approval mode: ${mode}`);
    this.updateStatusBar();
    this.surfaces.patch({ approvalMode: mode });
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
      if (sel && !resolveInfillModel(this.providerStore.providers, ref, '')) return;
      await writeAutocompleteModel(ref);
      return this.surfaces.patch({ autocompleteModel: ref });
    }
    if (role === 'title') {
      if (sel && !this.providerStore.exists(sel)) return;
      await this.providerStore.choose('title', sel);
      return this.surfaces.patch({ titleModel: sel });
    }
    if (role === 'plan') {
      if (sel && !this.providerStore.exists(sel)) return;
      await this.providerStore.choose('plan', sel);
      this.surfaces.patch({ planModel: sel });
    } else {
      if (!this.providerStore.exists(sel)) return;
      await this.providerStore.choose('act', sel);
      this.surfaces.patch({ selected: sel });
    }
    this.updateStatusBar();
    this.refreshTools();
  }

  /** Adds discovered or typed models to a provider (onboarding), optionally selecting one as the Act model. */
  private async addModels(providerId: string, modelIds: string[], select?: string) {
    const provider = await this.providerStore.addModels(providerId, modelIds);
    if (!provider) return;
    if (select && provider.models?.some((m) => m.id === select))
      await this.setModel('act', { providerId, modelId: select });
    this.surfaces.patch({ providers: this.providerStore.views(), selected: this.providerStore.selected });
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

  /** The model used for the next request: the Plan model in Plan mode when one is set, else the Act model. */
  private effectiveModel(): SelectedModel | null {
    const { planModel } = this.providerStore;
    if (this.mode === 'plan' && this.providerStore.exists(planModel)) return planModel;
    return this.providerStore.validSelection(this.providerStore.selected);
  }

  /** Selects the model for the *current* mode. */
  async selectModel(sel: SelectedModel) {
    if (!this.providerStore.exists(sel)) return;
    if (this.mode === 'plan') {
      await this.providerStore.choose('plan', sel);
      this.surfaces.patch({ planModel: sel });
    } else {
      await this.providerStore.choose('act', sel);
      this.surfaces.patch({ selected: sel });
    }
    this.updateStatusBar();
    this.refreshTools();
  }

  async pickModel() {
    if (this.providerStore.providers.length === 0) {
      await this.setView(this.surfaces.sidebar, 'providers');
      await this.deps.reveal();
      return;
    }
    type Item = vscode.QuickPickItem & { sel?: SelectedModel; action?: 'discover' | 'manage' | 'same' | 'effort' };
    const items: Item[] = [];
    const effective = this.effectiveModel();
    if (this.mode === 'plan') {
      const act = this.providerStore.validSelection(this.providerStore.selected);
      items.push({
        label: `${this.providerStore.planModel ? '' : '$(check) '}$(link) Same as Act model`,
        description: act ? this.modelLabel(act) : undefined,
        action: 'same',
      });
    }
    for (const p of this.providerStore.providers) {
      items.push({ label: p.name, kind: vscode.QuickPickItemKind.Separator });
      for (const m of p.models ?? []) {
        const current =
          (this.mode !== 'plan' || this.providerStore.planModel) &&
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
    const reasoning = this.nextRunModel()?.model.reasoning;
    if (effective && reasoning) {
      items.push({
        label: '$(lightbulb) Reasoning effort…',
        description: `${reasoning.effort ?? 'server default'} · ${this.modelLabel(effective)}`,
        action: 'effort',
      });
    }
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
    if (pick.action === 'effort' && effective && reasoning) {
      const effort = await vscode.window.showQuickPick(
        REASONING_EFFORTS[reasoning.control].map((value) => ({
          label: `${value === reasoning.effort ? '$(check) ' : ''}${value}`,
          value,
        })),
        { title: `Sovran: Reasoning Effort for ${this.modelLabel(effective)}`, placeHolder: 'More reasoning takes longer' },
      );
      if (effort) await this.providerStore.setReasoningEffort(effective, effort.value);
      return;
    }
    if (pick.action === 'same') {
      await this.providerStore.choose('plan', null);
      this.updateStatusBar();
      return this.surfaces.patch({ planModel: null });
    }
    if (pick.action === 'manage') {
      await this.setView(this.surfaces.sidebar, 'providers');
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
          this.providerStore.providers.map(async (provider) => {
            try {
              const info = await this.providerStore.createProvider(provider).listModelInfo(ac.signal);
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
    const provider = this.providerStore.providers.find((p) => p.id === pick.providerId);
    if (!provider) return;
    const info = found.find((r) => r.provider.id === provider.id)?.info;
    if (info) this.providerStore.storeServerLimits(provider, info, pick.modelId);
    if (!provider.models?.some((m) => m.id === pick.modelId)) {
      if (!(await this.providerStore.addModels(provider.id, [pick.modelId]))) return;
    }
    await this.selectModel({ providerId: provider.id, modelId: pick.modelId });
    this.surfaces.patch({ providers: this.providerStore.views() });
  }

  private async saveProvider(input: ProviderInput, requestId?: string, from: Surface = this.surfaces.sidebar) {
    const config = await this.providerStore.save(input);
    if (requestId) {
      // Guided setup: confirm the save, then test the connection and report the models the server offers.
      this.surfaces.sendTo(from, { type: 'providerSaved', requestId, providerId: config.id });
      await this.testProvider(requestId, config.id, from);
    } else {
      this.surfaces.notice('info', `Saved ${config.name}.`);
    }
  }

  /** Answers the surface that asked: request ids are only unique within one webview. */
  private async testProvider(requestId: string, providerId: string, from: Surface) {
    const config = this.providerStore.providers.find((p) => p.id === providerId);
    if (!config) return;
    this.surfaces.sendTo(from, {
      type: 'providerTest',
      requestId,
      providerId,
      result: await this.providerStore.checkConnection(config),
    });
  }

  async promptApiKey(providerId?: string) {
    await this.providerStore.promptApiKey(providerId);
  }

  // ------------------------------------------------------------------ runs

  private async sendPrompt(surface: Surface, text: string) {
    const session = surface.session;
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
    // Taken at once: a file attached while these are read belongs to the message after this one.
    const target = this.attachTarget(surface);
    const files = surface.attachments;
    surface.attachments = [];
    const attachments = await this.attachments.collect(target);
    if (attachments.length) user.attachments = attachments;
    const images = await this.attachments.collectImages(target, session.id);
    if (images.length) user.images = images;
    this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
    // Nothing is awaited from here to the start of the run, so a message is never lost between two runs.
    if (this.runs.has(session.id)) this.wait(session.id, { user, text, files });
    else await this.startRun(session, user);
  }

  // ------------------------------------------------------------------ messages written while a chat works

  /** The surface where the user can see the chat now, if any. */
  private onScreen(sessionId: string): Surface | undefined {
    const shown = this.surfaces.surfaceFor(sessionId);
    const visible = shown?.panel ? shown.panel.visible : (shown?.visible?.() ?? true);
    return shown?.post && visible ? shown : undefined;
  }

  /** While the request goes on, or can be resumed; a finished one has nothing left to show. */
  private tasksView(session: Session): AppState['tasks'] {
    if (!session.tasks?.some((t) => t.state !== 'done')) return null;
    const user = session.messages.findLast((m): m is UserMessage => m.role === 'user');
    return this.runs.has(session.id) || canResume(user?.task) ? session.tasks : null;
  }

  private waitingView(sessionId: string): AppState['waiting'] {
    const w = this.waiting.get(sessionId);
    return w ? { text: w.text, files: w.files.length } : null;
  }

  private setWaiting(sessionId: string, message: WaitingMessage | undefined) {
    if (message) this.waiting.set(sessionId, message);
    else if (!this.waiting.delete(sessionId)) return;
    this.surfaces.patchSession(sessionId, { waiting: this.waitingView(sessionId) });
  }

  /** Sent at the next step of the run; what is written after it joins it. */
  private wait(sessionId: string, next: WaitingMessage) {
    const first = this.waiting.get(sessionId);
    if (!first) return this.setWaiting(sessionId, next);
    const a = first.user;
    const b = next.user;
    const display = a.display ?? b.display;
    const attachments = [...(a.attachments ?? []), ...(b.attachments ?? [])].filter(
      (file, i, all) => all.findIndex((f) => f.path === file.path && f.startLine === file.startLine) === i,
    );
    const images = [...(a.images ?? []), ...(b.images ?? [])].filter(
      (image, i, all) => all.findIndex((other) => other.id === image.id) === i,
    );
    const text = `${first.text}\n\n${next.text}`;
    this.setWaiting(sessionId, {
      text,
      files: [...first.files, ...next.files],
      user: {
        ...b,
        content: `${a.content}\n\n${b.content}`,
        ...(display !== undefined ? { display: text } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(images.length ? { images: images.slice(0, IMAGE_LIMITS.maxPerMessage) } : {}),
      },
    });
  }

  /** Puts the waiting message back in the input, with its files. Not on screen, it stays until its chat is shown. */
  private giveBack(sessionId: string) {
    const w = this.waiting.get(sessionId);
    const surface = this.onScreen(sessionId);
    if (!w || !surface) return;
    this.setWaiting(sessionId, undefined);
    surface.attachments = [
      ...w.files,
      ...surface.attachments.filter((a) => !w.files.some((f) => f.path === a.path)),
    ];
    this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
    this.surfaces.sendTo(surface, { type: 'returnText', text: w.text });
  }

  /** After a run: sends the waiting message, or gives it back when the run was stopped or failed. */
  private async sendWaiting(session: Session, ended: 'done' | 'stopped') {
    const w = this.waiting.get(session.id);
    if (!w) return;
    if (ended === 'stopped' || !this.resolveModel(session)) return this.giveBack(session.id);
    this.setWaiting(session.id, undefined);
    await this.startRun(session, { ...w.user, createdAt: Date.now() });
  }

  private resolveModel(session: Session): { provider: ProviderConfig; model: ModelConfig } | undefined {
    const resolved = this.nextRunModel();
    if (!resolved) {
      this.surfaces.notice('error', 'Add a model provider before chatting.', this.surfaces.surfaceFor(session.id));
      void this.setView(this.surfaces.sidebar, 'providers');
    }
    return resolved;
  }

  /** The provider and model the next request uses, with the limits the server reported; undefined when none is set. */
  private nextRunModel(): { provider: ProviderConfig; model: ModelConfig } | undefined {
    const sel = this.effectiveModel();
    const provider = sel && this.providerStore.providers.find((p) => p.id === sel.providerId);
    const model = sel && provider?.models?.find((m) => m.id === sel.modelId);
    if (!provider || !model) return undefined;
    // A copy: the limits the server reported are used for this run and never written back to settings or the file.
    return { provider, model: { ...model, serverLimits: this.providerStore.serverLimits(provider.id, model.id) } };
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
      provider: this.providerStore.createProvider(provider),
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
    activity: Omit<RunView['activity'], 'since'>,
    maxIterations = this.settings.agent.maxIterations,
  ): ActiveRun {
    const abort = new AbortController();
    const view: RunView = {
      sessionId: session.id,
      iteration: 0,
      maxIterations,
      startedAt: Date.now(),
      activity: { ...activity, since: Date.now() },
    };
    const run: ActiveRun = { sessionId: session.id, abort, view, stats: { durationMs: 0, steps: 0 } };
    this.runs.set(session.id, run);
    this.surfaces.patchSession(session.id, { run: view, tasks: this.tasksView(session) });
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
    // A list belongs to one request: a message that takes over from an unfinished one goes on with its list.
    const before = session.messages.findLast((m): m is UserMessage => m.role === 'user');
    if (!resume && (!before || before === user || before.task?.status === 'completed')) delete session.tasks;
    if (provider.auth?.type !== 'none' && !this.providerStore.hasKey(provider.id)) {
      this.surfaces.notice(
        'warning',
        `${provider.name} has no API key stored. Requests are sent without credentials.`,
        this.surfaces.surfaceFor(session.id),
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
    this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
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
      const instructions = await this.projectInstructions(projectInstructionChars(this.knownWindow(model)));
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
        yieldNow: () => this.waiting.has(session.id),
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
      this.surfaces.notice('error', `The run stopped unexpectedly: ${message}`, this.surfaces.surfaceFor(session.id));
    } finally {
      task.stats = addTaskStats(previous?.stats, {
        ...run.stats,
        durationMs: Date.now() - run.view.startedAt,
        steps: run.view.iteration,
      });
      this.surfaces.flush();
      this.approvals.drop(session.id);
      await checkpointSaves;
      await saveCheckpoint();
      this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
      session.updatedAt = Date.now();
      this.cancelPersist(session.id);
      await this.persist(session);
      this.endRun(session);
      this.surfaces.patchSession(session.id, {
        run: null,
        tasks: this.tasksView(session),
        approvals: [],
        grants: { edits: this.grantsFor(session.id).edits },
      });
    }
    this.notifyEnd(session, task.status, Date.now() - run.view.startedAt);
    await this.sendWaiting(session, task.status === 'cancelled' || task.status === 'error' ? 'stopped' : 'done');
  }

  /** Tells the user that a long run ended while its chat was not on screen. Not when they stopped it, or it goes on. */
  private notifyEnd(session: Session, status: TaskState['status'], durationMs: number) {
    const ended = { completed: 'finished', error: 'stopped with an error', max_iterations: 'reached its step limit' }[status as string];
    if (!ended || durationMs < NOTIFY_AFTER_MS || this.deleted.has(session.id) || this.onScreen(session.id)) return;
    if (status !== 'error' && this.waiting.has(session.id)) return;
    void vscode.window.showInformationMessage(`Sovran ${ended}: ${session.title}`, 'Open').then((choice) => {
      if (choice) void this.revealChat(session.id);
    });
  }

  /** Brings a chat on screen: where it is shown, or in an editor tab. */
  private async revealChat(sessionId: string) {
    const shown = this.surfaces.surfaceFor(sessionId);
    if (!shown) return this.deleted.has(sessionId) ? undefined : this.openInEditor(sessionId);
    if (!shown.panel) await this.setView(shown, 'chat');
    await this.revealSurface(shown);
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
    const sel = this.providerStore.exists(this.providerStore.titleModel) ? this.providerStore.titleModel : null;
    const provider = sel ? this.providerStore.providers.find((p) => p.id === sel.providerId) : chat.provider;
    const model = sel ? provider?.models?.find((m) => m.id === sel.modelId) : chat.model;
    if (!provider || !model) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    this.titleRequests.add(ac);
    try {
      const control = model.reasoning?.control;
      const refused = this.deps.capabilities.get(capabilityKey(provider.id, model.id))?.reasoningRefused;
      // A title needs no reasoning, which would also use up its few tokens.
      const reasoning = control && control !== refused ? leastReasoning(control) : undefined;
      const title = await generateTitle(this.providerStore.createProvider(provider), model, text, ac.signal, reasoning);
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
        this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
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
    this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
  }

  // ------------------------------------------------------------------ rollback, retry, rewind

  private async restoreCheckpoint(surface: Surface, messageId: string) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.surfaces.notice('warning', 'Stop the current run before undoing changes.', surface);
    const user = session.messages.find((m): m is UserMessage => m.id === messageId && m.role === 'user');
    if (!user?.checkpoint || user.checkpoint.restoredAt) return;
    const checkpoint = await this.deps.checkpoints.load(session.id, user.checkpoint.id);
    if (!checkpoint)
      return this.surfaces.notice('error', 'The snapshot for these changes is no longer available.', surface);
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
    this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
    await this.persist(session);
    this.surfaces.notice(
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
      this.surfaces.notice(
        'warning',
        `Kept ${skipped} file${skipped === 1 ? '' : 's'} you changed after Sovran edited ${skipped === 1 ? 'it' : 'them'}.`,
        surface,
      );
  }

  /** Goes back to an earlier summary, or to none, when the message the boundary points to no longer exists. */
  private fixCompaction(session: Session) {
    dropLostCompaction(session);
  }

  private async retry(surface: Surface) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.surfaces.notice('warning', 'Stop the current run before retrying.', surface);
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
      return this.surfaces.notice('warning', 'Stop the current run before editing a message.', surface);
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
    const surface = this.surfaces.surfaceFor(session.id);
    if (surface) this.sendState(surface);
  }

  /** Summarizes the older messages of `surface`'s chat (the last chat used, from the command). */
  /** Saves the chat shown on `surface` as Markdown, masking every key Sovran holds and credential-like text. */
  async exportChat(surface: Surface = this.surfaces.target()) {
    const session = surface.session;
    if (!session.messages.length)
      return this.surfaces.notice('info', 'There is nothing to export in this chat yet.', surface);
    try {
      const secrets = [
        ...(await Promise.all(this.providerStore.providers.map((p) => this.deps.secrets.get(p.id)))),
        ...(this.deps.mcp?.secrets() ?? []),
      ];
      const file = await exportChat(session, secrets);
      if (file) this.surfaces.notice('info', `Exported the chat to ${vscode.workspace.asRelativePath(file)}.`, surface);
    } catch (e) {
      this.surfaces.notice(
        'error',
        `Could not export the chat: ${e instanceof Error ? e.message : String(e)}`,
        surface,
      );
    }
  }

  async compactNow(surface: Surface = this.surfaces.target()) {
    const session = surface.session;
    if (this.runs.has(session.id))
      return this.surfaces.notice('warning', 'Stop the current run before compacting.', surface);
    const resolved = this.resolveModel(session);
    if (!resolved) return;
    const runner = this.createRunner(resolved.provider, this.deps.workspace, session.id);
    if (!runner.canCompact({ session, model: resolved.model, settings: this.settings.agent }, 1)) {
      return this.surfaces.notice('info', 'There is not enough conversation to summarize yet.', surface);
    }
    const run = this.beginRun(session, { phase: 'compacting', label: 'Summarizing earlier messages' });
    const secret = await this.deps.secrets.get(resolved.provider.id);
    try {
      await runner.compact(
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
      this.surfaces.patchSession(session.id, { run: null });
    }
    await this.sendWaiting(session, run.abort.signal.aborted ? 'stopped' : 'done');
  }

  /** Attaches a workspace file named by the webview (`@` mention, attach menu). */
  private async attachPath(surface: Surface, p: string) {
    if (await this.attachments.attachWorkspacePath(this.attachTarget(surface), p))
      this.surfaces.patchSurface(surface, { context: this.contextView(surface) });
  }

  /** Stops the run of one chat. Without an id ("Stop Agent"): the last chat used, or every run when it is idle. */
  cancel(sessionId?: string) {
    const ids = sessionId
      ? [sessionId]
      : this.runs.has(this.surfaces.target().session.id)
        ? [this.surfaces.target().session.id]
        : [...this.runs.keys()];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (!run) continue;
      run.abort.abort();
      run.view = { ...run.view, activity: { phase: 'thinking', label: 'Stopping', since: Date.now() } };
      this.surfaces.patchSession(id, { run: run.view });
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

  /** The part of a long `AGENTS.md` the user was told about. */
  private longInstructions?: number;

  private async projectInstructions(maxChars: number) {
    if (!this.settings.projectInstructions || !vscode.workspace.isTrusted) return undefined;
    const root = this.deps.workspace.roots()[0];
    if (!root) return undefined;
    try {
      // Sent with every request, unasked: a link out of the workspace or to a protected file is never followed.
      const file = await resolveAndVerify(path.join(root.path, 'AGENTS.md'), this.deps.workspace);
      const paths = await policyPaths(file, this.deps.workspace);
      if (paths.some((p) => isProtectedPath(p, this.settings.agent.policy.protectedPaths))) return undefined;
      const text = await this.deps.workspace.readFile(file.absolute);
      const truncated = text.length > maxChars;
      if (truncated && this.longInstructions !== maxChars) {
        this.surfaces.notice(
          'warning',
          `AGENTS.md has ${text.length.toLocaleString('en-US')} characters: this model receives the first ${maxChars.toLocaleString('en-US')}. Put what matters most at the top, or shorten it.`,
        );
      }
      // Said once, and again only for a model that receives another part of it.
      this.longInstructions = truncated ? maxChars : undefined;
      return { path: file.relative, content: text.slice(0, maxChars), truncated };
    } catch {
      return undefined;
    }
  }

  /** Projects a run's events to the surface showing its chat. The chat may move between surfaces while it runs. */
  private onAgentEvent(session: Session, e: AgentEvent) {
    const visible = !!this.surfaces.surfaceFor(session.id);
    const run = this.runs.get(session.id);
    const setActivity = (activity: Omit<RunView['activity'], 'since'>, extra: Partial<RunView> = {}) => {
      if (!run) return;
      run.view = { ...run.view, ...extra, activity: { ...activity, since: Date.now() } };
      this.surfaces.patchSession(session.id, { run: run.view });
    };
    switch (e.type) {
      case 'iteration':
        return setActivity(
          { phase: 'thinking', label: 'Thinking' },
          { iteration: e.iteration, maxIterations: e.maxIterations },
        );
      case 'message_started':
        this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: e.message });
        return;
      case 'text_delta':
      case 'reasoning_delta': {
        const field = e.type === 'text_delta' ? 'content' : 'reasoning';
        if (run && run.view.activity.phase === 'thinking' && field === 'content')
          setActivity({ phase: 'streaming', label: 'Writing' });
        else if (run?.view.activity.tokens !== undefined) setActivity({ phase: 'thinking', label: 'Thinking' });
        if (!visible) return;
        return this.surfaces.queueDelta(session.id, e.messageId, field, e.text);
      }
      case 'tool_call_streaming':
        return setActivity({
          phase: 'streaming',
          label: `Preparing ${this.deps.mcp?.describe(e.name) ?? e.name.replace(/_/g, ' ')}`,
          toolName: e.name,
        });
      case 'message_committed':
        this.surfaces.flush();
        this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: e.message });
        return this.schedulePersist(session);
      case 'message_removed':
        this.surfaces.flush();
        this.surfaces.sendToSession(session.id, {
          type: 'messageRemoved',
          sessionId: session.id,
          messageId: e.messageId,
        });
        return;
      case 'tool_phase':
        return setActivity({ phase: e.phase, label: e.label, toolName: e.toolName, callId: e.callId });
      case 'tasks':
        this.surfaces.patchSession(session.id, { tasks: this.tasksView(session) });
        return this.schedulePersist(session);
      case 'tool_output': {
        if (!visible) return;
        return this.surfaces.queueOutput(session.id, e.callId, e.chunk);
      }
      case 'notice':
        // A chat with no surface (its tab was closed) has nobody to tell; the log still has it.
        if (!visible) return this.deps.logger.info(`Notice in a chat that is not shown: ${e.message}`);
        return this.surfaces.notice(e.level, e.message, this.surfaces.surfaceFor(session.id));
      case 'context':
        {
          const user = session.messages.findLast((m): m is UserMessage => m.role === 'user');
          if (user?.task && e.sources) {
            user.task.context = e.sources;
            this.surfaces.sendToSession(session.id, { type: 'messageUpsert', sessionId: session.id, message: user });
          }
        }
        session.usage = {
          tokens: e.estimatedTokens,
          contextWindow: e.contextWindow,
          source: 'estimate',
          updatedAt: Date.now(),
          ...(e.resultsLeftOut ? { resultsLeftOut: e.resultsLeftOut } : {}),
          ...(e.breakdown ? { breakdown: e.breakdown } : {}),
        };
        this.surfaces.patchSession(session.id, { usage: this.usageView(session) });
        // The request goes out now: until the reply starts, the status says how much the model has to read.
        if (run?.view.activity.phase === 'thinking' && !run.abort.signal.aborted)
          setActivity({ phase: 'thinking', label: 'Thinking', tokens: e.estimatedTokens });
        return;
      case 'usage':
        if (run) {
          const { type: _type, ...tokens } = e;
          run.stats = addTaskStats(run.stats, { durationMs: 0, steps: 0, ...tokens });
        }
        if (e.promptTokens && session.usage) {
          session.usage = {
            ...session.usage,
            tokens: e.promptTokens,
            source: 'server',
            ...(e.cachedTokens === undefined ? {} : { cachedTokens: e.cachedTokens }),
            updatedAt: Date.now(),
          };
          this.surfaces.patchSession(session.id, { usage: this.usageView(session) });
        }
        return;
      case 'tools_loaded':
        this.deps.logger.info(
          `Tools loaded (${e.reason}) · ${e.detail ? e.detail.join(' · ') : e.units.join(', ')}`,
        );
        if (visible) this.surfaces.patchSurface(this.surfaces.surfaceFor(session.id)!, this.toolsView(session));
        return;
      case 'tools_unloaded':
        this.deps.logger.info(`Tools unloaded (no longer used) · ${e.units.join(', ')}`);
        if (visible) this.surfaces.patchSurface(this.surfaces.surfaceFor(session.id)!, this.toolsView(session));
        return;
      case 'compaction_started':
        return setActivity({ phase: 'compacting', label: 'Summarizing earlier messages' });
      case 'compacted':
        this.surfaces.patchSession(session.id, { compaction: this.compactionView(session) });
        if (visible) {
          this.surfaces.notice(
            'info',
            `Summarized ${e.compaction.summarizedCount} earlier messages to free context. The full transcript is still shown here.`,
            this.surfaces.surfaceFor(session.id),
          );
        }
        return this.schedulePersist(session);
    }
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
      return this.surfaces.notice('warning', `Cannot open ${p}: it is not inside the workspace.`, surface);
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absolute));
    const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preview: true,
      viewColumn: this.editorColumn(surface),
    });
  }

  /** Opens a terminal where a command of the chat ran, with the command typed: the user reads it and presses Enter. */
  private async openCommandInTerminal(surface: Surface, callId: string) {
    if (!vscode.workspace.isTrusted) {
      return this.surfaces.notice('warning', 'Trust the workspace to run commands from the chat.', surface);
    }
    const found = commandToType(surface.session, callId);
    if ('error' in found) return this.surfaces.notice('warning', found.error, surface);
    let cwd: string;
    try {
      cwd = (await resolveAndVerify(found.cwd, this.deps.workspace)).absolute;
    } catch {
      return this.surfaces.notice('warning', `Cannot open a terminal in ${found.cwd}: it is not inside the workspace.`, surface);
    }
    if ((await this.deps.workspace.stat(cwd))?.type !== 'directory') {
      return this.surfaces.notice('warning', `Cannot open a terminal in ${found.cwd}: the folder no longer exists.`, surface);
    }
    const terminal = vscode.window.createTerminal({ name: 'Sovran', cwd, iconPath: new vscode.ThemeIcon('terminal') });
    terminal.show();
    terminal.sendText(found.command, false);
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
    if (!ed) return this.surfaces.notice('warning', 'Open a file to insert code.', surface);
    await ed.edit((b) => b.replace(ed.selection, code));
  }
}
