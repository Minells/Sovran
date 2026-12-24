/**
 * MCP in the VS Code host: reads the servers from user settings, keeps their tokens in Secret Storage, starts them only
 * in trusted workspaces, and projects their state for the Settings view. The connections themselves are the core's
 * `McpHub`; this class is the glue around it, so the controller only forwards messages.
 */
import * as vscode from 'vscode';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { defaultKubeconfigs, kubeconfigContexts } from './adapters/Kubeconfig';
import { ManagedMcpPackages } from './adapters/ManagedMcpPackages';
import {
  browserCdpEndpoint,
  integration,
  integrationArguments,
  integrationEndpoint,
  integrationConnection,
  integrationProfileLabel,
  integrationProfileRequiresApproval,
  integrationToolReads,
  integrationToolRequiresApproval,
  normalizeGitLabInstance,
  outdatedIntegration,
  normalizeCdpEndpoint,
  normalizeIntegrationUrl,
  integrationMigrationProblem,
  playwrightBrowser,
  PLAYWRIGHT_BROWSER_NAMES,
  supportsBrowserConnection,
  type BrowserConnection,
  type IntegrationDefinition,
  type ManagedIntegration,
  type IntegrationId,
  type IntegrationProfile,
  type PlaywrightBrowser,
} from '../core/mcp/catalog';
import {
  connectionKey,
  fromEntry,
  mcpServerEntrySchema,
  MCP_TIMEOUT_SECONDS,
  newServerId,
  requiresToken,
  toEntry,
  transportOf,
  type McpServerConfig,
  type McpToolPolicy,
} from '../core/mcp/config';
import { integrationLegalSummary, MCP_DATA_DISCLOSURE } from '../core/mcp/legal';
import { McpHub, type McpServerState, type McpTransportFactory } from '../core/mcp/hub';
import { normalizeApiKey } from '../core/providers/connection';
import { redact } from '../core/security/redact';
import type { McpServerInput, McpServerView, McpView } from '../shared/protocol';
import { sendsKeyInsecurely } from '../shared/endpoints';
import { NodeMcpTransports } from './adapters/McpTransports';
import { readMcpServers, writeMcpServers } from './config';
import type { HostLogger, McpSecrets } from './services';

/** Bind managed credentials to their approved destination and connection. */
function credentialKey(server: McpServerConfig): string {
  if (server.managed && ['sentry', 'grafana', 'terraform', 'opensearch'].includes(server.managed.id)) {
    const destination = createHash('sha256').update(connectionKey(server)).digest('hex');
    return `${server.id}.${server.managed.id}.${destination}`;
  }
  if (server.managed?.id !== 'gitlab') return server.id;
  const destination = createHash('sha256')
    .update(server.managed.instanceUrl ?? '')
    .digest('hex');
  return `${server.id}.gitlab.${destination}`;
}

const MAX_DESCRIPTION_SHOWN = 2000;

/** Contexts of cloud clusters are long and differ at the end, where the cluster's name is. */
const shortContext = (context: string) => (context.length > 60 ? `…${context.slice(-59)}` : context);

export interface McpHostDeps {
  managed?: { resources: string; storage: string; host: string; remote?: boolean };
  secrets: McpSecrets;
  logger: HostLogger;
  /** Sovran's version, sent to servers when connecting. */
  version: string;
  /** Tells the user something (the controller shows it in every surface). */
  notify: (level: 'info' | 'warning' | 'error', message: string) => void;
  /** How servers are reached. Defaults to the SDK's stdio and Streamable HTTP transports; tests connect in memory. */
  transports?: McpTransportFactory;
}

export class McpHost implements vscode.Disposable {
  readonly hub: McpHub;
  private readonly packages?: ManagedMcpPackages;
  private servers: McpServerConfig[] = [];
  /** Tokens of the configured servers, kept to mask them in logs and errors. */
  private readonly tokens = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly disposables: vscode.Disposable[] = [];
  /** Settings writes run one after the other, each on the latest list, so quick changes never undo each other. */
  private writes: Promise<unknown> = Promise.resolve();
  /** Reloads run one after the other, each reading the settings at its turn, so the last applied is the latest. */
  private reloading: Promise<void> = Promise.resolve();

  constructor(private readonly deps: McpHostDeps) {
    if (deps.managed)
      this.packages = new ManagedMcpPackages({
        ...deps.managed,
        roots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        authorize: () => this.requireTrust(),
        changed: () => this.changed(),
      });
    this.hub = new McpHub({
      transports:
        deps.transports ??
        new NodeMcpTransports({
          managedLaunch: (server) => {
            if (!this.packages) throw new Error('Managed integrations are unavailable in this host.');
            return this.packages.launch(server);
          },
          variables: () => ({
            workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            userHome: os.homedir(),
            env: process.env,
          }),
          roots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
          token: async (server) => this.deps.secrets.get(credentialKey(server)),
        }),
      logger: deps.logger,
      client: { name: 'sovran', version: deps.version },
      onChange: () => this.changed(),
      secrets: () => [...this.tokens.values()],
    });
  }

  async init(): Promise<void> {
    await this.packages?.inspect();
    await this.reload();
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sovran.mcp.servers')) void this.reload();
      }),
      // Servers start only in trusted workspaces: MCP tools exist only in Act mode, and Restricted Mode is Plan only.
      vscode.workspace.onDidGrantWorkspaceTrust(() => void this.reload()),
    );
  }

  /** Reads the settings again and applies them. */
  private reload(): Promise<void> {
    const next = this.reloading.then(
      () => this.apply(),
      () => this.apply(),
    );
    this.reloading = next.catch((e: unknown) =>
      this.deps.logger.error(
        `Applying the MCP settings failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
    return next;
  }

  private async apply(): Promise<void> {
    const servers = readMcpServers(this.deps.logger);
    const tokens = await Promise.all(
      servers.map(
        async (s) =>
          [
            s.id,
            s.auth.type === 'none' || integrationMigrationProblem(s.managed)
              ? undefined
              : await this.deps.secrets.get(credentialKey(s)),
          ] as const,
      ),
    );
    this.servers = servers;
    this.tokens.clear();
    for (const [id, token] of tokens) {
      if (!token) continue;
      this.tokens.set(id, token);
      this.deps.logger.addSecret(token);
    }
    this.hub.update(servers, vscode.workspace.isTrusted);
  }

  /** The servers' tokens, to mask in anything the agent sends to the model or saves (a server may echo its token). */
  secrets(): string[] {
    return [...this.tokens.values()];
  }

  onDidChange(listener: () => void): vscode.Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private changed() {
    for (const l of this.listeners) l();
  }

  // ------------------------------------------------------------------------------------------ view

  view(): McpView {
    return {
      active: vscode.workspace.isTrusted,
      servers: this.hub.states().map((s) => this.serverView(s)),
      ...(this.packages && this.deps.managed
        ? {
            catalog: {
              host: this.deps.managed.host,
              remote: this.deps.managed.remote,
              entries: this.packages.states(),
            },
          }
        : {}),
    };
  }

  private serverView({ config: c, status, error, server, tools }: McpServerState): McpServerView {
    const migration = integrationMigrationProblem(c.managed);
    const offered = tools.filter((t) => t.policy !== 'off');
    return {
      id: c.id,
      ...(c.managed ? { managed: c.managed } : {}),
      name: c.name,
      enabled: c.enabled,
      transport: transportOf(c),
      ...(c.command ? { command: c.command } : {}),
      ...(c.args ? { args: c.args } : {}),
      ...(c.env ? { env: c.env } : {}),
      ...(c.cwd ? { cwd: c.cwd } : {}),
      ...(c.url ? { url: c.url } : {}),
      ...(c.headers ? { headers: c.headers } : {}),
      auth: c.auth,
      hasToken: this.tokens.has(c.id),
      insecure: !!c.url && sendsKeyInsecurely(c.url, c.auth.type === 'env' ? 'none' : c.auth.type),
      timeoutSeconds: c.timeoutSeconds,
      status: migration ? 'error' : status,
      ...(migration || error ? { error: migration ?? error } : {}),
      ...(server ? { server } : {}),
      tools: tools.map((t) => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(t.description ? { description: t.description.slice(0, MAX_DESCRIPTION_SHOWN) } : {}),
        modelName: t.modelName,
        policy: t.policy,
        hints: t.hints,
        ...(t.requiresApproval ? { requiresApproval: true } : {}),
        ...(integrationToolReads(c.managed, t.name) ? { knownRead: true } : {}),
      })),
      toolTokens: offered.reduce((sum, t) => sum + t.definitionTokens, 0),
    };
  }

  /** "create_issue · GitHub" for a model-facing tool name, or undefined when it is not an MCP tool. */
  describe(modelName: string): string | undefined {
    const d = this.hub.describe(modelName);
    return d && `${d.tool} · ${d.server}`;
  }

  // ------------------------------------------------------------------------------------------ changes

  /** Applies `change` to the latest server list in settings and writes it. Returns what `change` returns. */
  private mutate<T>(
    change: (servers: McpServerConfig[]) => { servers: McpServerConfig[]; result: T } | undefined,
    effects?: {
      beforeWrite?: (result: T) => Promise<void>;
      afterWrite?: (result: T) => Promise<void>;
    },
  ): Promise<T | undefined> {
    return this.serializeWrite(async () => {
      const outcome = change(readMcpServers());
      if (!outcome) return undefined;
      await effects?.beforeWrite?.(outcome.result);
      await writeMcpServers(outcome.servers);
      await effects?.afterWrite?.(outcome.result);
      await this.reload();
      return outcome.result;
    });
  }

  private serializeWrite<T>(write: () => Promise<T>): Promise<T> {
    const run = this.writes.then(write);
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Saves the configuration. A new destination requires a new Connect action and its own credential. */
  async save(input: McpServerInput): Promise<void> {
    const selected = this.servers.find((s) => s.id === input.id);
    if (
      selected?.managed &&
      (await vscode.window.showWarningMessage(
        'Save this integration as a custom server?',
        {
          modal: true,
          detail:
            'Sovran will use your command or URL directly. Connect again to use the custom configuration. Tool permissions are preserved.',
        },
        'Save custom server',
      )) !== 'Save custom server'
    )
      return;
    const key = this.tokenValue(input.auth, input.token ?? '');
    const saved = await this.mutate(
      (servers) => {
        const existing = input.id ? servers.find((s) => s.id === input.id) : undefined;
        if (input.id && !existing) throw new Error(`The MCP server "${input.name}" was removed meanwhile.`);
        if (existing && (!selected || connectionKey(existing) !== connectionKey(selected)))
          throw new Error('The MCP connection changed while editing. Open its settings again.');
        const id = existing?.id ?? newServerId(input.name, new Set(servers.map((s) => s.id)));
        const local = input.transport === 'stdio';
        const entry = mcpServerEntrySchema.safeParse(
          toEntry({
            id,
            name: input.name.trim(),
            enabled: false,
            ...(local
              ? { command: input.command, args: input.args, env: input.env, cwd: input.cwd }
              : { url: input.url, headers: input.headers }),
            auth: input.auth,
            timeoutSeconds: input.timeoutSeconds ?? existing?.timeoutSeconds ?? MCP_TIMEOUT_SECONDS.default,
            allowedTools: existing?.allowedTools ?? [],
            disabledTools: existing?.disabledTools ?? [],
          }),
        );
        if (!entry.success) throw new Error(entry.error.issues.map((i) => i.message).join(' '));
        const config = fromEntry(entry.data);
        const changed = !!existing && connectionKey(existing) !== connectionKey(config);
        config.enabled = !!existing?.enabled && !changed;
        const next = existing ? servers.map((s) => (s.id === id ? config : s)) : [...servers, config];
        return { servers: next, result: { config, changed, existing } };
      },
      {
        beforeWrite: async ({ config, changed, existing }) => {
          if (changed || config.auth.type === 'none') {
            await this.storeToken(existing ?? config, undefined);
            if (existing && credentialKey(existing) !== credentialKey(config))
              await this.storeToken(config, undefined);
          }
        },
        afterWrite: async ({ config }) => {
          if (config.auth.type !== 'none' && key) await this.storeToken(config, key);
        },
      },
    );
    if (!saved) return;
    const { config } = saved;
    if (key && config.auth.type !== 'none' && config.enabled) await this.hub.restart(config.id);
    if (requiresToken(config) && !this.tokens.has(config.id)) {
      this.deps.notify(
        'info',
        `${config.name} needs a token before it can connect. Use Set token on its card in Settings → Tools.`,
      );
    }
    this.changed();
  }

  async remove(id: string): Promise<void> {
    const server = this.servers.find((s) => s.id === id);
    if (!server) return;
    const choice = await vscode.window.showWarningMessage(
      `Remove the MCP server "${server.name}"?`,
      {
        modal: true,
        detail: 'Sovran stops it and deletes its stored token. Its tools are no longer offered to the model.',
      },
      'Remove',
    );
    if (choice !== 'Remove') return;
    await this.mutate(
      (servers) => {
        const current = servers.find((s) => s.id === id);
        if (!current) return;
        if (connectionKey(current) !== connectionKey(server))
          throw new Error('The server changed while awaiting confirmation. Review it again.');
        return { servers: servers.filter((s) => s.id !== id), result: current };
      },
      {
        beforeWrite: (removed) => this.storeToken(removed, undefined),
      },
    );
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const selected = this.servers.find((s) => s.id === id);
    if (!selected || selected.enabled === enabled) return;
    if (enabled) {
      this.requireTrust();
      const migration = integrationMigrationProblem(selected.managed);
      if (migration) throw new Error(migration);
      if (requiresToken(selected) && !this.tokens.has(id))
        throw new Error('Set the server token before connecting.');
      if ((selected.managed || selected.command) && !(await this.confirmConnection(selected))) return;
    }
    await this.mutate((servers) => {
      const current = servers.find((s) => s.id === id);
      if (!current || current.enabled === enabled) return;
      if (enabled) {
        this.requireTrust();
        if (connectionKey(current) !== connectionKey(selected))
          throw new Error('The server changed while awaiting confirmation. Connect again.');
        if (requiresToken(current) && !this.tokens.has(id))
          throw new Error('Set the server token before connecting.');
      }
      return { servers: servers.map((s) => (s.id === id ? { ...s, enabled } : s)), result: true };
    });
  }

  private async confirmConnection(server: McpServerConfig): Promise<boolean> {
    const managed = server.managed;
    const item = managed && integration(managed.id);
    const host = this.deps.managed?.host ?? 'the extension host';
    const detail = item
      ? [
          item.remote
            ? `Connects to ${integrationEndpoint(managed)}.`
            : `Runs ${item.package}@${item.version} on ${host}.`,
          supportsBrowserConnection(managed)
            ? this.browserConnectionDetail(managed)
            : item.id === 'context7'
              ? undefined
              : `${integrationProfileLabel(item.id, managed.profile)}.`,
          managed.context ? `Context ${managed.context} from ${managed.kubeconfig}.` : undefined,
          item.security,
          integrationLegalSummary(item.id),
          MCP_DATA_DISCLOSURE,
          managed.profile === 'extension'
            ? `Chrome profile ${managed.browserProfile} uses the Playwright companion extension. Approved tabs can expose signed-in accounts.`
            : undefined,
          integrationProfileRequiresApproval(item.id, managed.profile)
            ? 'Each write requires approval.'
            : managed.profile === 'collaboration'
              ? 'Issue and pull request writes start on Ask.'
              : undefined,
        ]
      : [
          `Runs on ${host} with your permissions.`,
          [server.command, ...(server.args ?? []).map((arg) => JSON.stringify(arg))].join(' '),
        ];
    detail.push('While enabled, this server reconnects in trusted windows.');
    const choice = await vscode.window.showWarningMessage(
      `Connect ${server.name}?`,
      { modal: true, detail: redact(detail.filter(Boolean).join('\n'), this.secrets()) },
      'Connect',
    );
    return choice === 'Connect';
  }

  private browserConnectionDetail(managed: ManagedIntegration): string {
    integrationArguments(managed);
    const endpoint = browserCdpEndpoint(managed);
    if (endpoint)
      return `Connects to Chrome at ${endpoint}. The server can access open tabs and signed-in accounts.`;
    if (managed.browserConnection === 'auto-connect')
      return 'Connects to your running Chrome profile after you allow debugging in Chrome. The server can access open tabs and signed-in accounts.';
    const browser = playwrightBrowser(managed);
    if (browser && browser !== 'chrome')
      return `Launches a separate ${PLAYWRIGHT_BROWSER_NAMES[browser]} session.`;
    if (managed.browserConnection === 'no-sandbox')
      return 'Launches a separate Chrome session with Chrome’s process sandbox disabled.';
    return 'Launches a separate Chrome session with Chrome’s process sandbox enabled.';
  }

  async setBrowserConnection(
    id: string,
    browserConnection: BrowserConnection,
    endpoint?: string,
    browser?: PlaywrightBrowser,
  ): Promise<void> {
    await this.mutate((servers) => {
      const current = servers.find((server) => server.id === id);
      if (!current?.managed || !supportsBrowserConnection(current.managed))
        throw new Error('This MCP server has no managed browser connection settings.');
      if (current.enabled) throw new Error('Disconnect the MCP server to change its browser connection.');
      const { id: integrationId, profile, version } = current.managed;
      const managed: ManagedIntegration = { id: integrationId, profile, version, browserConnection };
      if (browser !== undefined) managed.browser = browser;
      if (browserConnection === 'cdp') {
        const url = normalizeCdpEndpoint(endpoint ?? '');
        if (integrationId === 'playwright') managed.cdpEndpoint = url;
        else managed.browserUrl = url;
      }
      integrationArguments(managed);
      return {
        servers: servers.map((server) => (server.id === id ? { ...server, managed } : server)),
        result: true,
      };
    });
  }

  async launchDebugChrome(id: string): Promise<void> {
    this.requireTrust();
    const server = readMcpServers().find((server) => server.id === id);
    if (!server?.managed || !supportsBrowserConnection(server.managed) || !this.packages)
      throw new Error('This MCP server cannot launch a Chrome debugging session.');
    if (server.enabled)
      throw new Error('Disconnect the MCP server before launching a separate Chrome window.');
    const endpoint = await this.packages.launchDebugChrome(server.managed);
    this.deps.notify('info', `Chrome is listening at ${endpoint}. Select Connect to use it.`);
  }

  async setToolPolicy(id: string, tool: string, policy: McpToolPolicy): Promise<void> {
    await this.mutate((servers) => {
      const current = servers.find((s) => s.id === id);
      if (!current) return undefined;
      if (policy === 'allow' && integrationToolRequiresApproval(current.managed, tool))
        throw new Error('This managed tool requires approval for each use.');
      const next = servers.map((s) =>
        s.id !== id
          ? s
          : {
              ...s,
              allowedTools:
                policy === 'allow'
                  ? [...new Set([...s.allowedTools, tool])]
                  : s.allowedTools.filter((t) => t !== tool),
              disabledTools:
                policy === 'off'
                  ? [...new Set([...s.disabledTools, tool])]
                  : s.disabledTools.filter((t) => t !== tool),
            },
      );
      return { servers: next, result: true };
    });
  }

  /** Allows the tools of a managed integration that Sovran knows as reads. A tool the user turned off stays off. */
  async allowReadTools(id: string): Promise<void> {
    const offered = this.hub.states().find((state) => state.config.id === id)?.tools ?? [];
    await this.mutate((servers) => {
      const current = servers.find((s) => s.id === id);
      const reads = offered
        .map((tool) => tool.name)
        .filter((tool) => integrationToolReads(current?.managed, tool) && !current!.disabledTools.includes(tool));
      if (!current || !reads.length) return undefined;
      const allowedTools = [...new Set([...current.allowedTools, ...reads])];
      return { servers: servers.map((s) => (s.id === id ? { ...s, allowedTools } : s)), result: true };
    });
  }

  /** "Always allow" on an approval: the tool runs without asking from now on. */
  async allowTool(serverId: string, tool: string): Promise<void> {
    const server = this.servers.find((s) => s.id === serverId);
    if (!server) return;
    await this.setToolPolicy(serverId, tool, 'allow');
    this.deps.notify(
      'info',
      `${tool} of ${server.name} now runs without asking. Change it in Settings → Tools.`,
    );
  }

  async restart(id: string): Promise<void> {
    const migration = integrationMigrationProblem(this.servers.find((s) => s.id === id)?.managed);
    if (migration) throw new Error(migration);
    await this.hub.restart(id);
  }

  /** Asks for the token in a password box. An empty answer removes it. */
  async promptToken(id: string): Promise<void> {
    const server = this.servers.find((s) => s.id === id);
    if (!server || server.auth.type === 'none') return;
    const migration = integrationMigrationProblem(server.managed);
    if (migration) throw new Error(migration);
    const where =
      server.auth.type === 'bearer'
        ? 'Sent as "Authorization: Bearer <token>". Paste the token only.'
        : server.auth.type === 'header'
          ? `Sent in the ${server.auth.headerName} header.`
          : `Given to the server as the ${server.auth.envName} environment variable.`;
    const value = await vscode.window.showInputBox({
      title: `Token for ${server.name}`,
      prompt: `${server.managed && ['grafana', 'terraform'].includes(server.managed.id) ? 'Use the MCP caller/gateway token, not the Grafana/TFE product API token. ' : ''}${where} Stored in VS Code Secret Storage, never in settings. Leave empty and press Enter to remove it.`,
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return;
    await this.serializeWrite(async () => {
      const current = readMcpServers().find((s) => s.id === id);
      if (!current || connectionKey(current) !== connectionKey(server))
        throw new Error('The server changed while setting the token. Try again.');
      await this.storeToken(current, this.tokenValue(server.auth, value) || undefined);
    });
    await this.hub.restart(id);
    this.changed();
  }

  private async storeToken(server: McpServerConfig, key: string | undefined): Promise<void> {
    const destination = credentialKey(server);
    if (key) {
      await this.deps.secrets.set(destination, key);
      this.tokens.set(server.id, key);
      this.deps.logger.addSecret(key);
      return;
    }
    await this.deps.secrets.delete(destination);
    this.tokens.delete(server.id);
  }

  private tokenValue(auth: McpServerConfig['auth'], value: string): string {
    return auth.type === 'bearer' ? normalizeApiKey(value).key : value.trim();
  }

  async dispose(): Promise<void> {
    this.packages?.dispose();
    for (const d of this.disposables) d.dispose();
    this.listeners.clear();
    await this.hub.dispose();
  }

  private requireTrust(): void {
    if (!vscode.workspace.isTrusted)
      throw new Error('Trust the workspace before installing or connecting integrations.');
  }

  async addIntegration(id: IntegrationId, profile: IntegrationProfile): Promise<void> {
    const item = integration(id);
    if (id === 'sentry') throw new Error(item.requirements);
    const managed: ManagedIntegration = { id, profile, version: item.version };
    if (!item.profiles.includes(profile)) throw new Error('This integration profile is unavailable.');
    if (item.remote?.configurableInstance) {
      const value = await vscode.window.showInputBox({
        title: 'GitLab instance URL',
        prompt: 'Enter the base HTTPS URL, including any instance path.',
        value: 'https://gitlab.com',
        ignoreFocusOut: true,
        validateInput: (input) => {
          try {
            normalizeGitLabInstance(input);
          } catch (error) {
            return error instanceof Error ? error.message : 'Enter a valid HTTPS GitLab instance URL.';
          }
        },
      });
      if (value === undefined) return;
      managed.instanceUrl = normalizeGitLabInstance(value);
    }
    if (item.remote?.configurableEndpoint) {
      const endpoint = await this.promptIntegrationUrl(
        `${item.name} endpoint`,
        'Enter the full Streamable HTTP MCP endpoint provided by your administrator, not the product website or REST API URL. Use the MCP gateway token, not a product API token.',
        '',
      );
      if (endpoint === undefined) return;
      managed.endpoint = endpoint;
    }
    if (profile === 'extension') {
      if (this.deps.managed?.remote)
        throw new Error(
          'Existing desktop Chrome profiles are unavailable on Remote hosts. Use a separate browser on the extension host or configure an explicit custom bridge.',
        );
      const browserProfile = await vscode.window.showInputBox({
        title: 'Choose the Chrome profile for Playwright',
        prompt:
          'Enter the profile directory name shown in chrome://version (for example Profile 2). Install the Playwright companion extension there. Approved tabs can expose signed-in accounts. No automatic profile selection.',
        ignoreFocusOut: true,
        validateInput: (value) =>
          /^[a-zA-Z0-9 _-]{1,80}$/.test(value)
            ? undefined
            : 'Enter a profile directory name without path separators.',
      });
      if (browserProfile === undefined) return;
      managed.browserProfile = browserProfile;
    }
    if (id === 'kubernetes' && !(await this.chooseCluster(managed))) return;
    integrationArguments(managed);
    await this.mutate((servers) => {
      const server = fromEntry({
        id: newServerId(item.name, new Set(servers.map((s) => s.id))),
        name:
          id === 'gitlab' && managed.instanceUrl
            ? `GitLab MCP · ${managed.instanceUrl.slice('https://'.length)}`.slice(0, 80)
            : managed.instanceUrl || managed.endpoint
              ? `${item.name} · ${new URL(managed.instanceUrl ?? managed.endpoint!).host}`.slice(0, 80)
              : managed.context
                ? `${item.name} · ${shortContext(managed.context)}`
                : item.name,
        enabled: false,
        managed,
        ...integrationConnection(managed),
      });
      return { servers: [...servers, server], result: true };
    });
  }

  /** Asks for the kubeconfig and the context, and puts them in `managed`. False when the user cancels. */
  private async chooseCluster(managed: ManagedIntegration): Promise<boolean> {
    const files = await defaultKubeconfigs();
    const other = 'Choose another file…';
    let file = files.length
      ? await vscode.window.showQuickPick([...files, other], {
          title: 'Kubeconfig',
          placeHolder: 'The file with the access to your cluster. Sovran does not copy it.',
          ignoreFocusOut: true,
        })
      : other;
    if (file === other)
      file = (
        await vscode.window.showOpenDialog({ title: 'Choose a kubeconfig', openLabel: 'Use this kubeconfig' })
      )?.[0]?.fsPath;
    if (!file) return false;
    const contexts = await kubeconfigContexts(
      file,
      (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    );
    const choice = await vscode.window.showQuickPick(
      contexts.map((context) => ({
        label: context.name,
        description: context.current ? 'current' : '',
        detail: `Cluster ${context.cluster} · namespace ${context.namespace ?? 'default'}`,
      })),
      {
        title: 'Kubernetes context',
        placeHolder: 'The only cluster this connection can reach. Add another connection for another cluster.',
        ignoreFocusOut: true,
      },
    );
    if (!choice) return false;
    managed.kubeconfig = file;
    managed.context = choice.label;
    return true;
  }

  private async promptIntegrationUrl(
    title: string,
    prompt: string,
    value: string,
    originOnly = false,
  ): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
      title,
      prompt,
      value,
      ignoreFocusOut: true,
      validateInput: (text) => {
        try {
          normalizeIntegrationUrl(text, originOnly);
        } catch (error) {
          return error instanceof Error ? error.message : 'Enter a valid URL.';
        }
      },
    });
    return input === undefined ? undefined : normalizeIntegrationUrl(input, originOnly);
  }

  async installIntegration(id: IntegrationId): Promise<void> {
    this.requireTrust();
    if (!this.packages) throw new Error('Managed installations are unavailable in this host.');
    if (this.servers.some((s) => s.enabled && s.managed?.id === id))
      throw new Error('Disconnect this integration before installing its dependencies.');
    const item = integration(id);
    if (!item.package) return;
    const choice = await vscode.window.showWarningMessage(
      `Install ${item.name} dependencies?`,
      {
        modal: true,
        detail: `Downloads ${this.installDetail(item)}\n\nNothing connects. License/NOTICE files are preserved. A package inventory and legal notices are saved with the installation.`,
      },
      'Install',
    );
    if (choice !== 'Install') return;
    await this.withInstallProgress(`Installing ${item.name}`, (signal) => this.packages!.install(id, signal));
  }

  /**
   * Moves the saved connections of an integration to the version Sovran now uses, keeping their profile, browser
   * settings and tool permissions. Nothing changes if the installation fails.
   */
  async updateIntegration(id: string): Promise<void> {
    this.requireTrust();
    const packages = this.packages;
    if (!packages) throw new Error('Managed installations are unavailable in this host.');
    const selected = this.servers.find((server) => server.id === id);
    const from = outdatedIntegration(selected?.managed);
    if (!selected?.managed || !from) return;
    const item = integration(selected.managed.id);
    const outdated = (server: McpServerConfig) =>
      server.managed?.id === item.id && !!outdatedIntegration(server.managed);
    const reconnects = this.servers.some((server) => outdated(server) && server.enabled);
    const choice = await vscode.window.showWarningMessage(
      `Update ${item.name} from ${from} to ${item.version}?`,
      {
        modal: true,
        detail: `${packages.isReady(item.id) ? 'Its dependencies are already installed.' : `Downloads ${this.installDetail(item)}`}\n\nThe profile, the browser settings and the tool permissions stay as they are.${reconnects ? ' The server then connects again.' : ''}`,
      },
      'Update',
    );
    if (choice !== 'Update') return;
    if (!packages.isReady(item.id))
      await this.withInstallProgress(`Updating ${item.name}`, (signal) => packages.install(item.id, signal));
    await this.mutate((servers) => ({
      servers: servers.map((server) =>
        outdated(server) ? { ...server, managed: { ...server.managed!, version: item.version } } : server,
      ),
      result: true,
    }));
    this.deps.notify('info', `${item.name} is updated to ${item.version}.`);
  }

  private installDetail(item: IntegrationDefinition): string {
    return `${item.package}@${item.version} and its locked dependencies from npm to extension storage on ${this.deps.managed?.host}. npm install scripts are disabled.${item.id === 'kubernetes' ? '' : ' No browser is downloaded.'}\n\n${integrationLegalSummary(item.id)}`;
  }

  async installPlaywrightBrowser(id: string): Promise<void> {
    this.requireTrust();
    const packages = this.packages;
    if (!packages) throw new Error('Managed installations are unavailable in this host.');
    const selected = this.servers.find((server) => server.id === id);
    const browser = selected?.managed && playwrightBrowser(selected.managed);
    if (!selected || !browser || browser === 'chrome')
      throw new Error('Save Firefox or WebKit in the Playwright browser settings before installing it.');
    if (selected.enabled) throw new Error('Disconnect this Playwright server before installing the browser.');
    const name = PLAYWRIGHT_BROWSER_NAMES[browser];
    const choice = await vscode.window.showWarningMessage(
      `Install ${name} for Playwright?`,
      {
        modal: true,
        detail: `Downloads the browser required by the managed Playwright version to the Playwright cache on ${this.deps.managed?.host}.`,
      },
      'Install',
    );
    if (choice !== 'Install') return;
    const current = this.servers.find((server) => server.id === id);
    if (!current || current.enabled || connectionKey(current) !== connectionKey(selected))
      throw new Error('The server changed while awaiting confirmation. Install again from its server card.');
    await this.withInstallProgress(`Installing ${name} for Playwright`, (signal) =>
      packages.installPlaywrightBrowser(browser, signal),
    );
    this.deps.notify('info', `${name} is ready for Playwright. Select Connect to use it.`);
  }

  private async withInstallProgress(
    title: string,
    install: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    this.requireTrust();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, cancellation) => {
        const abort = new AbortController();
        const listener = cancellation.onCancellationRequested(() => abort.abort());
        try {
          await install(abort.signal);
        } finally {
          listener.dispose();
        }
      },
    );
  }
}
