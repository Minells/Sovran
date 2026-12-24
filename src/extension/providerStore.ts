import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  configFileTemplate,
  mergeProviders,
  parseConfigFile,
  sameProviders,
  updateConfigText,
  type FileConfig,
  type ModelChoiceKey,
} from '../core/config/configFile';
import { capabilityKey, type CapabilityStore, type LearnedCapabilities } from '../core/providers/capabilities';
import { normalizeApiKey, probeConnection } from '../core/providers/connection';
import { ProviderError } from '../core/providers/errors';
import { checkFeatures } from '../core/providers/features';
import type { FeatureResult } from '../shared/features';
import type { ModelInfo, ServerLimits } from '../core/providers/limits';
import { parseModelReference, selectActModel } from '../core/providers/modelSelection';
import { REASONING_EFFORTS, type ReasoningEffort } from '../core/providers/reasoning';
import { OpenAICompatibleProvider } from '../core/providers/openaiCompatible';
import type { ProviderConfig } from '../core/providers/types';
import type {
  AppState,
  ConfigFileView,
  HostMessage,
  ProviderInput,
  ProviderTestResult,
  ProviderView,
  SelectedModel,
} from '../shared/protocol';
import { providerFetch } from './adapters/ProviderTransport';
import {
  readConfigFileEnabled,
  readDefaultModel,
  readPlanModel,
  readProviders,
  readTitleModel,
  writeConfigFileEnabled,
  writeDefaultModel,
  writePlanModel,
  writeProviders,
  writeTitleModel,
} from './config';
import { ConfigFileBusyError, type ConfigFileHost } from './configFileHost';
import type { HostLogger, ProviderSecrets } from './services';

/** The ports the store reads providers, keys and model limits through (the controller's own dependencies). */
export interface ProviderDeps {
  logger: HostLogger;
  secrets: ProviderSecrets;
  capabilities: CapabilityStore;
  configFile: ConfigFileHost;
}

/** What the store needs from the controller: the surfaces it reports to. */
export interface ProviderHost {
  /** Patches the state every surface shares. */
  patch(patch: Partial<AppState>): void;
  /** Sends a message to every surface. */
  send(message: HostMessage): void;
  /** Shows a notice in every surface. */
  notice(level: 'info' | 'warning' | 'error', message: string): void;
  /** The providers or the chosen models changed: the status bar shows them. */
  modelsChanged(): void;
}

/**
 * The model providers and the models chosen for each role: read from Settings, kept in sync with `config.yaml` while it
 * is enabled, with their API keys (in Secret Storage) and the limits their servers report.
 */
export class ProviderStore {
  /** Providers in use: Settings' (which mirror the config file while it is synced). */
  private current: ProviderConfig[] = [];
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
  /** Config file loads and writes run one after the other (a save and a Settings change must not interleave). */
  private configQueue: Promise<void> = Promise.resolve();
  private keyStatus = new Map<string, boolean>();
  private act: SelectedModel | null = null;
  private plan: SelectedModel | null = null;
  private title: SelectedModel | null = null;

  constructor(
    private readonly deps: ProviderDeps,
    private readonly host: ProviderHost,
  ) {}

  /** The providers in use. */
  get providers(): readonly ProviderConfig[] {
    return this.current;
  }

  /** The Act model (Settings' default model). */
  get selected(): SelectedModel | null {
    return this.act;
  }

  /** The Plan model; null uses the Act model. */
  get planModel(): SelectedModel | null {
    return this.plan;
  }

  /** The model that names chats; null uses the chat's model. */
  get titleModel(): SelectedModel | null {
    return this.title;
  }

  get configFile(): ConfigFileView {
    return this.configFileView;
  }

  /** Whether Secret Storage holds a key for the provider. */
  hasKey(providerId: string): boolean {
    return this.keyStatus.get(providerId) ?? false;
  }

  /** Reads the providers, syncs the config file and reads the chosen models, at startup. */
  async init() {
    this.configFileView.path = this.deps.configFile.displayPath;
    await this.reload();
    await this.reloadConfigFile('startup');
    this.readChoices();
  }

  /** Reads the chosen models from Settings; the Act model only when `rereadAct`, else the current one is checked again. */
  readChoices(rereadAct = true) {
    this.act = this.validSelection(rereadAct ? parseModelReference(readDefaultModel()) : this.act);
    this.plan = this.parseModelRef(readPlanModel());
    this.title = this.parseModelRef(readTitleModel());
  }

  /** Chooses a model for a role and saves it in Settings. */
  async choose(role: 'act' | 'plan' | 'title', sel: SelectedModel | null) {
    const ref = sel ? `${sel.providerId}/${sel.modelId}` : '';
    if (role === 'act') {
      this.act = sel;
      await writeDefaultModel(ref);
    } else if (role === 'plan') {
      this.plan = sel;
      await writePlanModel(ref);
    } else {
      this.title = sel;
      await writeTitleModel(ref);
    }
  }

  /** Providers or model choices changed in Settings (the panel, the composer or settings.json): mirror them. */
  settingsChanged() {
    if (this.syncing) void this.queueConfig(() => this.pushSettingsToFile());
  }

  /**
   * Adds models to a provider in Settings, skipping the ones it already has. Returns the provider, or undefined when
   * Settings have no provider with that id.
   */
  async addModels(providerId: string, modelIds: string[]): Promise<ProviderConfig | undefined> {
    const provider = this.settingsProviders.find((p) => p.id === providerId);
    if (!provider) return undefined;
    const known = new Set((provider.models ?? []).map((m) => m.id));
    const added = [...new Set(modelIds)].filter((id) => !known.has(id));
    if (added.length) {
      provider.models = [...(provider.models ?? []), ...added.map((id) => ({ id }))];
      await writeProviders(this.settingsProviders);
      this.useProviders();
    }
    return provider;
  }

  /** Changes how much a model reasons, for a model whose reasoning control is set. */
  async setReasoningEffort(sel: SelectedModel, effort: ReasoningEffort) {
    const model = this.settingsProviders.find((p) => p.id === sel.providerId)?.models?.find((m) => m.id === sel.modelId);
    if (!model?.reasoning || !REASONING_EFFORTS[model.reasoning.control].includes(effort)) return;
    model.reasoning = { ...model.reasoning, effort };
    await writeProviders(this.settingsProviders);
    this.useProviders();
    this.host.patch({ providers: this.views() });
  }

  /** Reads the providers from Settings again, with which of them have a key. */
  async reload() {
    this.settingsProviders = readProviders(this.deps.logger);
    this.useProviders();
    await Promise.all(
      this.providers.map(async (p) => this.keyStatus.set(p.id, await this.deps.secrets.has(p.id))),
    );
    this.detectServerLimits();
  }

  private useProviders() {
    this.current = this.syncing && this.settingsStale ? this.fileProviders : this.settingsProviders;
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
  reloadConfigFile(trigger: 'startup' | 'change' | 'enable'): Promise<void> {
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
      this.host.notice(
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
      this.host.notice(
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
      this.host.notice('warning', `${what} saved in Settings but not in ${file.displayPath}. ${why}`);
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
        this.host.notice(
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
        this.host.notice(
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
      await this.refresh();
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
      this.host.patch({ configFile: this.configFileView });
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
      await this.refresh();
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
        this.host.notice('info', `Using ${file.displayPath} again, in sync with Settings.`);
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
        this.host.notice(
          'warning',
          `Could not update Settings from ${file.displayPath}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    await this.reload();
    if (file.isNewContent(text)) {
      await this.applyModelChoices(result.config);
      await file.markApplied(text);
    }
    this.configFileView = view('ok');
    await this.refresh();
    this.deps.logger.info(`config.yaml synced · ${providers.length} provider(s)`);
    if (trigger === 'change' && !ownWrite) {
      vscode.window.setStatusBarMessage(`$(check) Sovran: applied ${file.displayPath}`, 4000);
      const changed = providers.filter((p) => previous.get(p.id) !== JSON.stringify(p));
      for (const p of changed) void this.connectFileProvider(p);
    }
  }

  /** Opens the file, creating it from the providers in Settings when it does not exist yet. */
  async openConfigFile() {
    if (!readConfigFileEnabled()) await writeConfigFileEnabled(true);
    const file = this.deps.configFile;
    if (await file.create(configFileTemplate(this.settingsProviders))) await this.reloadConfigFile('change');
    await file.open(() => configFileTemplate(this.settingsProviders));
  }

  /** Back to Settings only: keep the file but ignore it, or move it to the trash. Providers stay in Settings either way. */
  async stopConfigFile() {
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
      this.host.notice('info', `Moved ${file.displayPath} to the trash. Your providers stay in Settings.`);
    }
  }

  /** Selects the models the file names. Called only when the file content is new, so later picks in the UI stick. */
  private async applyModelChoices(config: FileConfig) {
    const act = config.defaultModel ? this.parseModelRef(config.defaultModel) : null;
    if (act) {
      this.act = act;
      await writeDefaultModel(config.defaultModel!);
    }
    const plan = config.planModel ? this.parseModelRef(config.planModel) : null;
    if (plan) {
      this.plan = plan;
      await writePlanModel(config.planModel!);
    }
    const title = config.titleModel ? this.parseModelRef(config.titleModel) : null;
    if (title) {
      this.title = title;
      await writeTitleModel(config.titleModel!);
    }
  }

  /** Re-validates the selections against the current providers and pushes them to the UI. */
  private async refresh() {
    this.act = this.validSelection(this.selected);
    if (!this.exists(this.planModel)) this.plan = null;
    if (!this.exists(this.titleModel)) this.title = null;
    this.host.modelsChanged();
    this.host.patch({
      providers: this.views(),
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
    this.host.send({
      type: 'providerTest',
      requestId: `config-${p.id}-${Date.now()}`,
      providerId: p.id,
      result,
    });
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

  createProvider(config: ProviderConfig) {
    return new OpenAICompatibleProvider({
      config,
      fetch: providerFetch,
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

  /** Saves a provider from the form, asking for its key when it needs one it does not have. Returns what was saved. */
  async save(input: ProviderInput): Promise<ProviderConfig> {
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
      ...(existing?.sessionHeader ? { sessionHeader: existing.sessionHeader } : {}),
      ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}),
      models: input.models.map((m) => {
        // Keep what the form does not edit (name, temperature); the form's fields replace the old values, and an
        // emptied field removes them, so the model falls back to what the server reports or to the default.
        const {
          contextWindow: _c,
          maxOutputTokens: _o,
          toolMode: _t,
          fim: _f,
          reasoning: _r,
          ...kept
        } = existing?.models?.find((x) => x.id === m.id) ?? { id: m.id };
        return {
          ...kept,
          id: m.id,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
          ...(m.toolMode && m.toolMode !== 'auto' ? { toolMode: m.toolMode } : {}),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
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
    if (!this.selected) this.act = this.validSelection(null);
    if (this.selected) await writeDefaultModel(`${this.selected.providerId}/${this.selected.modelId}`);
    this.host.modelsChanged();
    this.host.patch({ providers: this.views(), selected: this.selected });
    return config;
  }

  async delete(id: string) {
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
    this.act = this.validSelection(this.selected);
    this.host.modelsChanged();
    this.host.patch({ providers: this.views(), selected: this.selected });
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
      this.host.notice('info', `Saved the key for ${provider.name} without ${notes.join(', ')}.`);
    this.host.patch({ providers: this.views() });
  }

  /** Lists the server's models, or (for gateways without /models, or that refuse it to the key) pings the chat. */
  async checkConnection(config: ProviderConfig): Promise<ProviderTestResult> {
    const { info, ...result } = await probeConnection(
      this.createProvider(config),
      config.models?.[0]?.id,
      config.baseUrl,
    );
    if (info && this.storeServerLimits(config, info)) this.host.patch({ providers: this.views() });
    return result;
  }

  /** Checks in progress, by provider. */
  private readonly featureChecks = new Map<string, AbortController>();

  /** Tries what the server supports with a few requests, reports each result and remembers what it learned. */
  async checkFeatures(
    providerId: string,
    modelId: string,
    report: (update: { results: FeatureResult[]; running: boolean; error?: string }) => void,
  ) {
    const config = this.providers.find((p) => p.id === providerId);
    const model = config?.models?.find((m) => m.id === modelId);
    if (!config || !model || this.featureChecks.has(providerId)) return;
    const abort = new AbortController();
    this.featureChecks.set(providerId, abort);
    const results: FeatureResult[] = [];
    report({ results: [], running: true });
    let error: string | undefined;
    try {
      const lesson = await checkFeatures(this.createProvider(config), model, {
        signal: abort.signal,
        nonce: randomUUID(),
        now: () => performance.now(),
        onResult: (result) => {
          results.push(result);
          report({ results: [...results], running: true });
        },
      });
      const key = capabilityKey(providerId, modelId);
      this.deps.capabilities.set(key, { ...this.deps.capabilities.get(key), ...lesson, updatedAt: Date.now() } as LearnedCapabilities);
      this.host.patch({ providers: this.views() });
    } catch (e) {
      if (!abort.signal.aborted) {
        error = e instanceof ProviderError ? [e.message, e.hint].filter(Boolean).join(' ') : String(e);
      }
    } finally {
      this.featureChecks.delete(providerId);
    }
    report({ results: [...results], running: false, ...(error ? { error } : {}) });
  }

  stopFeatureCheck(providerId: string) {
    this.featureChecks.get(providerId)?.abort();
  }

  // ------------------------------------------------------------------ model limits reported by servers

  serverLimits(providerId: string, modelId: string): ServerLimits | undefined {
    const c = this.deps.capabilities.get(capabilityKey(providerId, modelId));
    return c?.contextWindow || c?.maxOutputTokens
      ? { contextWindow: c.contextWindow, maxOutputTokens: c.maxOutputTokens }
      : undefined;
  }

  /**
   * Remembers the limits a server declared for the provider's configured models (and `extra`). A model the server lists
   * without limits loses the old ones, since the server changed. Returns whether anything changed.
   */
  storeServerLimits(provider: ProviderConfig, info: readonly ModelInfo[], extra?: string): boolean {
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
          if (this.storeServerLimits(p, info)) this.host.patch({ providers: this.views() });
        } catch (e) {
          this.deps.logger.debug(
            `Could not read model limits from ${p.id}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      })();
    }
  }

  /** The providers as the webview shows them, with key status and the limits servers reported. */
  views(): ProviderView[] {
    return this.providers.map((p) => ({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      authType: p.auth?.type ?? 'bearer',
      headerName: p.auth?.headerName,
      timeoutSeconds: p.timeoutSeconds,
      hasKey: this.keyStatus.get(p.id) ?? false,
      models: (p.models ?? []).map((m) => ({
        reasoning: m.reasoning,
        reasoningRefused:
          !!m.reasoning &&
          this.deps.capabilities.get(capabilityKey(p.id, m.id))?.reasoningRefused === m.reasoning.control,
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

  validSelection(sel: SelectedModel | null): SelectedModel | null {
    return selectActModel(this.providers, sel);
  }

  exists(sel: SelectedModel | null): sel is SelectedModel {
    return (
      !!sel &&
      !!this.providers.find((p) => p.id === sel.providerId)?.models?.some((m) => m.id === sel.modelId)
    );
  }

  private parseModelRef(ref: string): SelectedModel | null {
    const sel = parseModelReference(ref);
    return this.exists(sel) ? sel : null;
  }
}
