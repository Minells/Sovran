/**
 * MCP through the real controller and host: settings in, Settings view out, a model that calls an MCP tool, the
 * approval card with "Always allow", tokens kept out of every message to the webview, and Restricted Mode. The MCP
 * server is the SDK's own, connected in memory; a real HTTP server plays the model.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, HostMessage } from '../../src/shared/protocol';
import { integration } from '../../src/core/mcp/catalog';
import { MemoryWorkspace } from '../fixtures/fakes';
import { MemoryTransports, notesServer, until } from '../fixtures/mcp';
import { MockOpenAIServer, sse } from '../fixtures/mockOpenAIServer';

const h = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  trusted: true,
  warningAnswer: undefined as string | undefined,
  inputAnswer: undefined as string | undefined,
  inputAnswers: [] as Array<string | undefined>,
  picks: [] as string[],
  openFile: undefined as string | undefined,
  configListeners: [] as Array<(e: { affectsConfiguration: (k: string) => boolean }) => unknown>,
  trustListeners: [] as Array<() => unknown>,
}));

vi.mock('vscode', async () => {
  const p = await import('node:path');
  const root = p.resolve('/ws');
  const Uri = { file: (f: string) => ({ scheme: 'file', fsPath: f, path: f }) };
  const inside = (f: string) => f === root || f.startsWith(root + p.sep);
  const folder = { uri: Uri.file(root), name: 'ws', index: 0 };
  const event = () => () => ({ dispose() {} });
  return {
    Uri,
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    ConfigurationTarget: { Global: 1 },
    workspace: {
      name: 'ws',
      get isTrusted() {
        return h.trusted;
      },
      workspaceFolders: [folder],
      getWorkspaceFolder: (uri: { fsPath: string }) => (inside(uri.fsPath) ? folder : undefined),
      asRelativePath: (target: string | { fsPath: string }) => {
        const abs = typeof target === 'string' ? target : target.fsPath;
        return inside(abs) ? p.relative(root, abs).split(p.sep).join('/') : abs;
      },
      getConfiguration: (section: string) => ({
        get: <T>(key: string, fallback?: T) =>
          `${section}.${key}` in h.config ? (h.config[`${section}.${key}`] as T) : fallback,
        inspect: (key: string) => ({ globalValue: h.config[`${section}.${key}`] }),
        update: async (key: string, value: unknown) => {
          const full = `${section}.${key}`;
          if (value === undefined) delete h.config[full];
          else h.config[full] = structuredClone(value);
          for (const l of h.configListeners)
            await l({ affectsConfiguration: (k: string) => full === k || full.startsWith(`${k}.`) });
        },
      }),
      onDidGrantWorkspaceTrust: (l: () => unknown) => {
        h.trustListeners.push(l);
        return { dispose() {} };
      },
      onDidChangeWorkspaceFolders: event(),
      onDidChangeConfiguration: (l: (e: { affectsConfiguration: (k: string) => boolean }) => unknown) => {
        h.configListeners.push(l);
        return { dispose() {} };
      },
    },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      onDidChangeActiveTextEditor: event(),
      onDidChangeTextEditorSelection: event(),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => h.warningAnswer,
      showQuickPick: async (items: Array<string | { label: string }>) => {
        const wanted = h.picks.shift();
        return items.find((item) => (typeof item === 'string' ? item : item.label) === wanted);
      },
      showOpenDialog: async () => (h.openFile ? [Uri.file(h.openFile)] : undefined),
      withProgress: async (_options: unknown, task: (p: unknown, c: unknown) => Promise<unknown>) =>
        task({}, { onCancellationRequested: () => ({ dispose() {} }) }),
      showInputBox: async () => (h.inputAnswers.length ? h.inputAnswers.shift() : h.inputAnswer),
    },
    ProgressLocation: { Notification: 15 },
    commands: { executeCommand: async () => undefined },
  };
});

const { SovranController } = await import('../../src/extension/SovranController');
const { McpHost } = await import('../../src/extension/mcpHost');
const { McpSecrets } = await import('../../src/extension/services');
const { MemorySessionRepository } = await import('../../src/extension/adapters/FsSessionRepository');
const { MemoryImageStore } = await import('../../src/extension/adapters/FsImageStore');
const { mergeCommands } = await import('../../src/core/commands/slashCommands');

const model = new MockOpenAIServer();
const delta = (d: unknown, finish: string | null = null) => ({
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});

beforeAll(async () => {
  await model.start();
  // Asks for the welcome note, then answers with what the tool returned.
  model.handler = (req, res) => {
    if (req.url.endsWith('/models'))
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'm' }] }));
    const messages = (req.body?.messages ?? []) as Array<{ role: string; content: string }>;
    const last = messages.at(-1);
    if (!last) return res.writeHead(404).end();
    if (last.role === 'tool')
      return sse(res, [delta({ content: `The note says: ${last.content}` }), delta({}, 'stop')]);
    const call = {
      index: 0,
      id: `call-${messages.length}`,
      type: 'function',
      function: { name: 'mcp__notes__read_note', arguments: '{"name":"welcome"}' },
    };
    return sse(res, [delta({ tool_calls: [call] }, 'tool_calls')]);
  };
});
afterAll(() => model.stop());

type Controller = InstanceType<typeof SovranController>;
let controller: Controller;
let mcp: InstanceType<typeof McpHost>;
let sidebar: HostMessage[];
let notices: string[];
let stored: Map<string, string>;

function latest<K extends keyof AppState>(key: K): AppState[K] | undefined {
  for (let i = sidebar.length - 1; i >= 0; i--) {
    const m = sidebar[i]!;
    if (m.type === 'state') return m.state[key];
    if (m.type === 'patch' && key in m.patch) return m.patch[key] as AppState[K];
  }
  return undefined;
}
const mcpView = () => latest('mcp')!;
const servers = () => h.config['sovran.mcp.servers'] as Array<Record<string, unknown>>;
const toolMessages = () => (latest('session')?.messages ?? []).filter((m) => m.role === 'tool');

beforeEach(async () => {
  h.trusted = true;
  h.warningAnswer = undefined;
  h.inputAnswer = undefined;
  h.inputAnswers = [];
  h.configListeners = [];
  h.trustListeners = [];
  h.config = {
    'sovran.providers': [
      {
        id: 'mock',
        name: 'Mock',
        baseUrl: model.baseUrl,
        auth: { type: 'none' },
        models: [{ id: 'm', toolMode: 'native' }],
      },
    ],
    'sovran.defaultModel': 'mock/m',
    'sovran.sessions.generateTitles': false,
    'sovran.configFile.enabled': false,
    'sovran.terminal.mirrorToTerminal': false,
    'sovran.mcp.servers': [{ id: 'notes', name: 'Notes', command: 'node' }],
    // These tests are about MCP itself: every tool in every request. On-demand loading has its own tests below.
    'sovran.tools.loading': 'all',
  };
  sidebar = [];
  notices = [];
  stored = new Map();
  const storage = {
    get: async (k: string) => stored.get(k),
    store: async (k: string, v: string) => void stored.set(k, v),
    delete: async (k: string) => void stored.delete(k),
  };
  const logger = { debug() {}, info() {}, warn() {}, error() {}, show() {}, addSecret() {}, dispose() {} };
  const transports = new MemoryTransports({ notes: notesServer, docs: notesServer });
  const ref: { controller?: Controller } = {};
  mcp = new McpHost({
    secrets: new McpSecrets(storage as never),
    logger,
    version: '0.0.0-test',
    notify: (_l, m) => notices.push(m),
    transports,
  });
  await mcp.init();
  const noop = () => ({ dispose() {} });
  controller = new SovranController({
    logger,
    secrets: { get: async () => undefined, has: async () => false },
    diff: { register() {}, show: async () => undefined, release: async () => undefined },
    workspace: new MemoryWorkspace({}),
    process: {},
    capabilities: { get: () => undefined, set() {}, clear() {} },
    statusBar: { update() {} },
    repo: new MemorySessionRepository(),
    checkpoints: {
      save: async () => undefined,
      load: async () => undefined,
      deleteForSession: async () => undefined,
    },
    images: new MemoryImageStore(),
    fileIndex: { suggest: async () => [] },
    commandLoader: { load: async () => mergeCommands([]), onDidChange: noop },
    configFile: {
      displayPath: '~/.sovran/config.yaml',
      read: async () => ({ kind: 'missing' }),
      setProblems() {},
      setSynced: async () => undefined,
      onDidChange: noop,
    },
    mcp,
    reveal: async () => undefined,
  } as never);
  ref.controller = controller;
  controller.attach((m) => sidebar.push(m));
  await controller.init();
  await controller.handle({ type: 'ready' });
  await until(() => mcpView().servers[0]?.status === 'connected');
});

describe('integration catalog host lifecycle', () => {
  it('keeps retired and local legacy entries visible, disabled and removable without reconnecting', async () => {
    const legacy = [
      { id: 'sentry' as const, version: '0.49.0' },
      { id: 'grafana' as const, version: '2.3.0' },
      { id: 'terraform' as const, version: '1.4.1' },
    ].map(({ id, version }) => ({
      id,
      name: `${id} legacy`,
      enabled: true,
      command: `${id}-old`,
      managed: {
        id,
        version,
        profile: 'readonly',
        executable: `${id}-old`,
        instanceUrl: 'https://old.example.test',
      },
      auth: { type: 'env', envName: 'OLD_TOKEN' },
    }));
    h.config['sovran.mcp.servers'] = [...servers(), ...legacy];
    for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
    for (const entry of legacy) {
      expect(mcp.view().servers.find((s) => s.id === entry.id)).toMatchObject({
        enabled: false,
        hasToken: false,
        status: 'error',
        tools: [],
      });
      await expect(mcp.setEnabled(entry.id, true)).rejects.toThrow(/removed|remote/);
      await expect(mcp.promptToken(entry.id)).rejects.toThrow(/removed|remote/);
      await expect(mcp.restart(entry.id)).rejects.toThrow(/removed|remote/);
    }
    expect(servers().slice(-3)).toEqual(legacy);
    h.warningAnswer = 'Remove';
    await mcp.remove('sentry');
    expect(servers().some((entry) => entry.id === 'sentry')).toBe(false);
    expect(servers().find((entry) => entry.id === 'grafana')).toMatchObject({
      enabled: false,
      command: 'grafana-old',
    });
  });

  it.each([
    ['grafana', 'readonly'],
    ['terraform', 'registry'],
    ['terraform', 'hcp-readonly'],
    ['grafana', 'collaboration'],
    ['terraform', 'hcp-operations'],
  ] as const)(
    'configures remote %s/%s disconnected and binds its gateway token to the endpoint',
    async (id, profile) => {
      const endpoint = `https://${id}-mcp.example.test/mcp`;
      h.inputAnswers = [endpoint];
      await mcp.addIntegration(id, profile);
      const config = servers().at(-1)!;
      expect(config).toMatchObject({
        enabled: false,
        url: endpoint,
        managed: { id, profile, version: 'remote-v1', endpoint },
        auth: { type: 'bearer' },
      });
      expect(config.command).toBeUndefined();
      expect(config.env).toBeUndefined();
      h.inputAnswer = 'private-token-fixture';
      await mcp.promptToken(config.id as string);
      expect(mcp.view().servers.at(-1)?.hasToken).toBe(true);
      expect(JSON.stringify(servers())).not.toContain('private-token-fixture');
      expect(JSON.stringify(sidebar)).not.toContain('private-token-fixture');
      const mutation = id === 'grafana' ? 'update_dashboard' : 'create_run';
      if (profile === 'collaboration' || profile === 'hcp-operations')
        await expect(mcp.setToolPolicy(config.id as string, mutation, 'allow')).rejects.toThrow(
          /requires approval/,
        );
      config.managed = { ...(config.managed as object), endpoint: 'https://elsewhere.example.test/mcp' };
      config.url = 'https://elsewhere.example.test/mcp';
      for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
      expect(mcp.view().servers.at(-1)?.hasToken).toBe(false);
    },
  );

  it('cancels incomplete endpoint setup and refuses to add retired Sentry', async () => {
    const before = structuredClone(servers());
    h.inputAnswer = undefined;
    await mcp.addIntegration('terraform', 'registry');
    expect(servers()).toEqual(before);
    await expect(mcp.addIntegration('sentry', 'readonly')).rejects.toThrow(/removed/);
  });

  it('configures external OpenSearch without a cluster credential and scopes its optional proxy token', async () => {
    h.inputAnswer = 'https://search-mcp.example.test/mcp';
    await mcp.addIntegration('opensearch', 'readonly');
    const config = servers().at(-1)!;
    expect(config).toMatchObject({
      enabled: false,
      url: h.inputAnswer,
      managed: { endpoint: h.inputAnswer },
      auth: { type: 'bearer' },
    });
    expect(mcp.view().servers.at(-1)).toMatchObject({ hasToken: false, status: 'disabled' });
    h.inputAnswer = 'proxy-secret-fixture';
    await mcp.promptToken(config.id as string);
    expect(mcp.view().servers.at(-1)?.hasToken).toBe(true);
    config.url = 'https://other.example.test/mcp';
    config.managed = { ...(config.managed as object), endpoint: config.url };
    for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
    expect(mcp.view().servers.at(-1)?.hasToken).toBe(false);
  });
  it('keeps a managed GitLab token scoped to the configured instance even after settings edits', async () => {
    h.inputAnswer = 'https://gitlab.example.test:8443/team/';
    await mcp.addIntegration('gitlab', 'collaboration');
    const config = servers().find(
      (entry) => entry.url === 'https://gitlab.example.test:8443/team/api/v4/mcp',
    )!;
    expect(config).toMatchObject({
      enabled: false,
      managed: { id: 'gitlab', instanceUrl: 'https://gitlab.example.test:8443/team' },
      auth: { type: 'bearer' },
    });
    const id = config.id as string;
    h.inputAnswer = 'glpat-fixture-only';
    await mcp.promptToken(id);
    expect(mcp.view().servers.find((server) => server.id === id)?.hasToken).toBe(true);
    expect(JSON.stringify(servers())).not.toContain('glpat-fixture-only');
    await expect(mcp.setToolPolicy(id, 'save_merge_request', 'allow')).rejects.toThrow(/requires approval/);

    config.url = 'https://another.example.test/api/v4/mcp';
    config.managed = { ...(config.managed as object), instanceUrl: 'https://another.example.test' };
    for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
    expect(mcp.view().servers.find((server) => server.id === id)?.hasToken).toBe(false);
    await expect(mcp.setEnabled(id, true)).rejects.toThrow(/Set the server token/);
  });
  it('cancels existing-profile setup without saving and stores only an explicitly named profile', async () => {
    const before = structuredClone(servers());
    h.inputAnswer = undefined;
    await mcp.addIntegration('playwright', 'extension');
    expect(servers()).toEqual(before);
    h.inputAnswer = 'Profile 2';
    await mcp.addIntegration('playwright', 'extension');
    expect(servers().at(-1)).toMatchObject({
      enabled: false,
      managed: { id: 'playwright', profile: 'extension', browserProfile: 'Profile 2' },
    });
  });
  it('adds a catalog integration disconnected and preserves existing servers and policies', async () => {
    const before = structuredClone(servers());
    await controller.handle({ type: 'addMcpIntegration', integration: 'github', profile: 'readonly' });
    expect(servers()[0]).toEqual(before[0]);
    const added = servers().find((s) => s.id !== 'notes')!;
    expect(added).toMatchObject({
      enabled: false,
      managed: { id: 'github', profile: 'readonly' },
      headers: { 'X-MCP-Readonly': 'true' },
    });
    expect(mcpView().servers.find((s) => s.id === added.id)?.status).toBe('disabled');
    expect(mcpView().servers.find((s) => s.id === added.id)?.tools).toEqual([]);
    h.inputAnswer = 'ghp_catalog_fixture';
    await mcp.promptToken(added.id as string);
    expect(mcpView().servers.find((s) => s.id === added.id)).toMatchObject({
      hasToken: true,
      enabled: false,
      status: 'disabled',
    });
    expect(JSON.stringify(servers())).not.toContain('ghp_catalog_fixture');
  });
  it('adds Kubernetes with the chosen kubeconfig and context, disconnected, without copying credentials', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sovran-kube-'));
    const file = path.join(dir, 'config');
    const entry = (name: string) =>
      `- name: ${name}\n  context: {cluster: c, user: u, namespace: shop}\n`;
    await fs.writeFile(
      file,
      `clusters:\n- name: c\n  cluster: {server: https://127.0.0.1:1}\nusers:\n- name: u\n  user: {token: KUBE-TOKEN}\ncontexts:\n${entry('prod')}${entry('staging')}current-context: prod\n`,
    );
    vi.stubEnv('KUBECONFIG', file);
    const add = () =>
      controller.handle({ type: 'addMcpIntegration', integration: 'kubernetes', profile: 'readonly' });
    try {
      const before = servers().length;
      h.picks = [file];
      await add();
      expect(servers()).toHaveLength(before);
      h.picks = [file, 'staging'];
      await add();
      expect(servers().at(-1)).toMatchObject({
        name: 'Kubernetes MCP · staging',
        enabled: false,
        command: 'node',
        managed: { id: 'kubernetes', profile: 'readonly', kubeconfig: file, context: 'staging' },
      });
      h.openFile = file;
      h.picks = ['Choose another file…', 'prod'];
      await add();
      expect(servers().at(-1)).toMatchObject({ managed: { context: 'prod' } });
      expect(JSON.stringify([servers(), sidebar])).not.toContain('KUBE-TOKEN');
    } finally {
      h.openFile = undefined;
      h.picks = [];
      vi.unstubAllEnvs();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it('persists managed browser settings through the controller and asks before connecting', async () => {
    await controller.handle({ type: 'addMcpIntegration', integration: 'devtools', profile: 'isolated' });
    const id = String(servers().at(-1)!.id);
    await controller.handle({
      type: 'setMcpBrowserConnection',
      id,
      connection: 'cdp',
      endpoint: ' http://localhost:9333/ ',
    });
    expect(servers().at(-1)).toMatchObject({
      id,
      command: 'node',
      enabled: false,
      managed: {
        id: 'devtools',
        profile: 'isolated',
        browserConnection: 'cdp',
        browserUrl: 'http://localhost:9333',
      },
    });
    expect(mcp.view().servers.find((server) => server.id === id)?.managed?.browserUrl).toBe(
      'http://localhost:9333',
    );
    await mcp.setEnabled(id, true);
    expect(servers().at(-1)?.enabled).toBe(false);
    await mcp.setBrowserConnection(id, 'no-sandbox');
    expect(servers().at(-1)?.managed).not.toHaveProperty('browserUrl');
    expect(servers().at(-1)?.managed).toHaveProperty('browserConnection', 'no-sandbox');
    h.warningAnswer = 'Connect';
    await mcp.setEnabled(id, true);
    await expect(mcp.setBrowserConnection(id, 'isolated')).rejects.toThrow(/Disconnect/);
    h.trusted = false;
    await expect(mcp.launchDebugChrome(id)).rejects.toThrow(/Trust/);
  });
  it('persists the selected Playwright browser and clears it when switching to CDP', async () => {
    await controller.handle({ type: 'addMcpIntegration', integration: 'playwright', profile: 'isolated' });
    const id = String(servers().at(-1)!.id);
    await controller.handle({
      type: 'setMcpBrowserConnection',
      id,
      connection: 'isolated',
      browser: 'firefox',
    });
    expect(servers().at(-1)?.managed).toHaveProperty('browser', 'firefox');
    expect(mcp.view().servers.find((server) => server.id === id)?.managed?.browser).toBe('firefox');
    await controller.handle({
      type: 'setMcpBrowserConnection',
      id,
      connection: 'cdp',
      endpoint: 'http://localhost:9222',
    });
    expect(servers().at(-1)?.managed).not.toHaveProperty('browser');
    expect(servers().at(-1)?.managed).toHaveProperty('cdpEndpoint', 'http://localhost:9222');
  });
  it('requires native confirmation before converting managed settings to a custom server', async () => {
    await mcp.addIntegration('github', 'readonly');
    const added = mcpView().servers.find((s) => s.managed)!;
    const input = {
      id: added.id,
      name: 'Custom GitHub',
      transport: 'http' as const,
      url: 'https://mcp.example.com/mcp',
      auth: { type: 'bearer' as const },
    };
    await mcp.save(input);
    expect(mcpView().servers.find((s) => s.id === added.id)?.managed).toBeDefined();
    h.warningAnswer = 'Save custom server';
    await mcp.save(input);
    expect(mcpView().servers.find((s) => s.id === added.id)).toMatchObject({
      name: 'Custom GitHub',
      enabled: false,
    });
    expect(mcpView().servers.find((s) => s.id === added.id)?.managed).toBeUndefined();
  });
  it('updates every saved connection of an integration and keeps its settings, only once it is installed', async () => {
    const managed = { id: 'playwright', profile: 'isolated', version: '0.0.1', browserConnection: 'cdp', cdpEndpoint: 'http://127.0.0.1:9222' };
    const old = { id: 'browser', name: 'Browser', enabled: false, command: 'node', managed, allowedTools: ['browser_click'], disabledTools: ['browser_tabs'] };
    h.config['sovran.mcp.servers'] = [...servers(), old, { ...old, id: 'second' }];
    for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
    const install = vi.fn(async (_id: string) => {
      throw new Error('offline');
    });
    Object.assign(mcp, { packages: { isReady: () => false, install, states: () => [], dispose() {} } });
    const saved = () => servers().filter((entry) => entry.managed);

    await mcp.updateIntegration('browser');
    expect(install).not.toHaveBeenCalled();
    h.warningAnswer = 'Update';
    await expect(mcp.updateIntegration('browser')).rejects.toThrow('offline');
    expect(saved().map((entry) => entry.managed)).toEqual([managed, managed]);
    install.mockResolvedValueOnce(undefined as never);
    await mcp.updateIntegration('browser');
    const updated = { managed: { ...managed, version: integration('playwright').version }, allowedTools: ['browser_click'], disabledTools: ['browser_tabs'], enabled: false };
    expect(saved()).toMatchObject([{ id: 'browser', ...updated }, { id: 'second', ...updated }]);
    // Nothing left to update: no question, no installation.
    await mcp.updateIntegration('browser');
    expect(install).toHaveBeenCalledTimes(2);
  });
  it('allows in one step the tools Sovran knows as reads, whatever the server says of the others', async () => {
    const managed = { id: 'github', profile: 'collaboration', version: 'hosted-v1' };
    h.config['sovran.mcp.servers'] = [...servers(), { id: 'gh', name: 'GH', enabled: false, command: 'node', managed, allowedTools: ['get_me'], disabledTools: ['search_issues'] }];
    for (const listener of h.configListeners) await listener({ affectsConfiguration: () => true });
    const hub = (mcp as unknown as { hub: { states: () => unknown[] } }).hub;
    const tools = ['get_me', 'issue_read', 'search_issues', 'issue_write', 'merge_pull_request', 'made_up'];
    const states = vi.spyOn(hub, 'states').mockReturnValue(
      ['gh', 'notes'].map((id) => ({ config: { id }, tools: tools.map((name) => ({ name, hints: ['read-only'] })) })),
    );
    await mcp.allowReadTools('gh').finally(() => states.mockRestore());
    // The Settings view says which ones they are.
    const real = hub.states()[0] as { config: object; tools: object[] };
    const shown = { ...real, config: { ...real.config, managed }, tools: tools.map((name) => ({ ...real.tools[0], name })) };
    const view = vi.spyOn(hub, 'states').mockReturnValue([shown]);
    const known = mcp.view().servers[0]!.tools.filter((tool) => tool.knownRead).map((tool) => tool.name);
    view.mockRestore();
    expect(known).toEqual(['get_me', 'issue_read', 'search_issues']);
    expect(servers().find((s) => s.id === 'gh')).toMatchObject({ allowedTools: ['get_me', 'issue_read'], disabledTools: ['search_issues'] });
    const before = structuredClone(servers());
    const own = vi.spyOn(hub, 'states').mockReturnValue([{ config: { id: 'notes' }, tools: [{ name: 'issue_read', hints: ['read-only'] }] }]);
    await mcp.allowReadTools('notes').finally(() => own.mockRestore());
    expect(servers()).toEqual(before);
  });
  it('blocks installation in Restricted Mode before requesting install approval', async () => {
    h.trusted = false;
    await expect(mcp.installIntegration('playwright')).rejects.toThrow(/Trust/);
  });

  it('configures hosted Context7 without installing anything or requiring a credential', async () => {
    await controller.handle({ type: 'addMcpIntegration', integration: 'context7', profile: 'readonly' });
    expect(servers().at(-1)).toMatchObject({
      enabled: false,
      url: 'https://mcp.context7.com/mcp',
      managed: { id: 'context7', profile: 'readonly' },
      auth: { type: 'bearer' },
    });
    expect(mcpView().servers.at(-1)).toMatchObject({ status: 'disabled', hasToken: false, tools: [] });
    expect(stored.size).toBe(0);
  });
});

afterEach(async () => {
  controller.dispose();
  await mcp.dispose();
});

describe('MCP in the host', () => {
  it('shows each server with its tools in the Settings view', () => {
    const view = mcpView();
    expect(view.active).toBe(true);
    expect(view.servers[0]).toMatchObject({
      id: 'notes',
      name: 'Notes',
      transport: 'stdio',
      command: 'node',
      status: 'connected',
      server: { name: 'notes', version: '1.2.0' },
      hasToken: false,
      insecure: false,
      timeoutSeconds: 60,
    });
    expect(view.servers[0]!.tools.map((t) => [t.name, t.policy, t.hints])).toEqual([
      ['read_note', 'ask', ['read-only']],
      ['delete_note', 'ask', ['destructive']],
      ['broken', 'ask', []],
    ]);
    expect(view.servers[0]!.toolTokens).toBeGreaterThan(30);
  });

  it('asks before the tool runs, and "Always allow" stops asking for that tool only', async () => {
    // The run waits for the approval, so the send is not awaited here.
    const sent = controller.handle({ type: 'send', text: 'read my note' });
    await until(() => (latest('approvals') ?? []).length === 1);
    const approval = latest('approvals')![0]!;
    expect(approval).toMatchObject({
      toolName: 'mcp__notes__read_note',
      title: 'Read note · Notes',
      detail: {
        kind: 'mcp',
        server: 'Notes',
        tool: 'read_note',
        title: 'Read note',
        arguments: '{\n  "name": "welcome"\n}',
        hints: ['read-only'],
      },
      reason: expect.stringContaining('in every approval mode'),
    });
    await controller.handle({ type: 'approval', id: approval.id, approved: true, allowTool: true });
    await sent;
    expect(toolMessages()[0]).toMatchObject({
      status: 'success',
      content: 'Hello from MCP',
      summary: 'Read note · Notes',
    });
    expect(servers()[0]).toMatchObject({ allowedTools: ['read_note'] });
    expect(notices).toContain('read_note of Notes now runs without asking. Change it in Settings → Tools.');
    expect(mcpView().servers[0]!.tools[0]!.policy).toBe('allow');

    await controller.handle({ type: 'send', text: 'again' });
    await until(() => latest('run') === null && toolMessages().length === 2);
    expect(toolMessages()[1]).toMatchObject({
      status: 'success',
      autoApproved: 'Ran without asking (you allowed this tool of Notes).',
    });
  });

  it('turns a tool off for the model, and offers it again', async () => {
    await controller.handle({ type: 'setMcpToolPolicy', id: 'notes', tool: 'read_note', policy: 'off' });
    expect(servers()[0]).toMatchObject({ disabledTools: ['read_note'] });
    expect(mcpView().servers[0]!.tools[0]!.policy).toBe('off');
    await controller.handle({ type: 'send', text: 'read my note' });
    await until(() => latest('run') === null);
    const chat = model.requests.filter((r) => r.body?.tools);
    const offered = (chat.at(-1)!.body!.tools as Array<{ function: { name: string } }>).map(
      (t) => t.function.name,
    );
    expect(offered).toContain('mcp__notes__delete_note');
    expect(offered).not.toContain('mcp__notes__read_note');
    expect(toolMessages()[0]).toMatchObject({
      status: 'error',
      content: expect.stringContaining('Unknown tool "mcp__notes__read_note"'),
    });

    await controller.handle({ type: 'setMcpToolPolicy', id: 'notes', tool: 'read_note', policy: 'ask' });
    expect(servers()[0]!.disabledTools).toBeUndefined();
  });

  describe('with tools loaded on demand', () => {
    beforeEach(async () => {
      delete h.config['sovran.tools.loading'];
      for (const listener of h.configListeners)
        await listener({ affectsConfiguration: (k) => k === 'sovran' });
    });
    const offered = (request: (typeof model.requests)[number] | undefined) =>
      ((request?.body?.tools ?? []) as Array<{ function: { name: string } }>).map((t) => t.function.name);

    it('loads a server when the model first calls one of its tools, without running that call', async () => {
      const before = model.requests.length;
      await controller.handle({ type: 'send', text: 'read my note' });
      await until(() => latest('run') === null);
      const chat = model.requests.slice(before).filter((r) => r.body?.tools);
      expect(offered(chat[0])).toContain('load_tools');
      expect(offered(chat[0])).not.toContain('mcp__notes__read_note');
      expect(toolMessages()[0]).toMatchObject({ status: 'success', loaded: ['mcp:notes'] });
      expect(latest('approvals') ?? []).toEqual([]);
      expect(offered(chat[1])).toContain('mcp__notes__read_note');
    });

    it('offers a server from the first request when the message names it, and still asks before it runs', async () => {
      const before = model.requests.length;
      const sent = controller.handle({ type: 'send', text: 'Read the welcome entry from my notes' });
      await until(() => (latest('approvals') ?? []).length === 1);
      const chat = model.requests.slice(before).filter((r) => r.body?.tools);
      expect(offered(chat[0])).toContain('mcp__notes__read_note');
      await controller.handle({ type: 'approval', id: latest('approvals')![0]!.id, approved: true });
      await sent;
      expect(toolMessages()[0]).toMatchObject({ status: 'success', content: 'Hello from MCP' });
    });
  });

  it('adds a server with its token in Secret Storage, never in settings or in a message to the webview', async () => {
    const token = 'tok-ABCDEF-123456';
    await controller.handle({
      type: 'saveMcpServer',
      server: {
        name: 'Docs',
        transport: 'http',
        url: 'https://docs.example/mcp',
        headers: { 'X-Team': 'core' },
        auth: { type: 'bearer' },
        token: `Bearer ${token}`,
      },
    });
    expect(servers()[1]).toEqual({
      id: 'docs',
      name: 'Docs',
      enabled: false,
      url: 'https://docs.example/mcp',
      headers: { 'X-Team': 'core' },
      auth: { type: 'bearer' },
    });
    expect(stored.get('sovran.mcp.docs.token')).toBe(token);
    expect(mcpView().servers[1]?.status).toBe('disabled');
    await controller.handle({ type: 'setMcpServerEnabled', id: 'docs', enabled: true });
    await until(() => mcpView().servers[1]?.status === 'connected');
    expect(mcpView().servers[1]).toMatchObject({
      transport: 'http',
      hasToken: true,
      url: 'https://docs.example/mcp',
    });
    expect(JSON.stringify(sidebar)).not.toContain(token);
    expect(JSON.stringify(h.config)).not.toContain(token);

    // Editing keeps the token and the tool choices; a new name does not change the id.
    await controller.handle({ type: 'setMcpToolPolicy', id: 'docs', tool: 'broken', policy: 'off' });
    await controller.handle({
      type: 'saveMcpServer',
      server: {
        id: 'docs',
        name: 'Team docs',
        transport: 'http',
        url: 'https://docs.example/mcp',
        headers: { 'X-Team': 'core' },
        auth: { type: 'bearer' },
      },
    });
    expect(servers()[1]).toMatchObject({ id: 'docs', name: 'Team docs', disabledTools: ['broken'] });
    expect(servers()[1]!.enabled).toBeUndefined();
    expect(stored.get('sovran.mcp.docs.token')).toBe(token);

    await controller.handle({
      type: 'saveMcpServer',
      server: {
        id: 'docs',
        name: 'Team docs',
        transport: 'http',
        url: 'https://other.example/mcp',
        auth: { type: 'bearer' },
      },
    });
    expect(mcpView().servers[1]).toMatchObject({ status: 'disabled', hasToken: false, tools: [] });
    expect(servers()[1]).toMatchObject({ disabledTools: ['broken'] });
    expect(stored.has('sovran.mcp.docs.token')).toBe(false);
  });

  it('says when a server still needs its token, and stores one from the password box', async () => {
    await controller.handle({
      type: 'saveMcpServer',
      server: {
        name: 'Docs',
        transport: 'stdio',
        command: 'docs-mcp',
        auth: { type: 'env', envName: 'DOCS_TOKEN' },
      },
    });
    expect(notices.at(-1)).toContain('Docs needs a token before it can connect');
    h.inputAnswer = '  secret-value-1  ';
    await controller.handle({ type: 'setMcpToken', id: 'docs' });
    expect(stored.get('sovran.mcp.docs.token')).toBe('secret-value-1');
    expect(mcpView().servers[1]!.hasToken).toBe(true);
  });

  it('removes a server and its token only after confirmation', async () => {
    stored.set('sovran.mcp.notes.token', 'old-token-123');
    await controller.handle({ type: 'deleteMcpServer', id: 'notes' });
    expect(servers()).toHaveLength(1);
    h.warningAnswer = 'Remove';
    await controller.handle({ type: 'deleteMcpServer', id: 'notes' });
    expect(h.config['sovran.mcp.servers']).toBeUndefined();
    expect(stored.has('sovran.mcp.notes.token')).toBe(false);
    expect(mcpView().servers).toEqual([]);
  });

  it('keeps a hand-written entry it cannot read when a tool changes in Settings', async () => {
    const typo = { id: 'broken', comand: 'oops' };
    h.config['sovran.mcp.servers'] = [...servers(), typo];
    await controller.handle({ type: 'setMcpToolPolicy', id: 'notes', tool: 'broken', policy: 'off' });
    expect(servers()).toEqual([
      { id: 'notes', name: 'Notes', command: 'node', disabledTools: ['broken'] },
      typo,
    ]);
  });

  it("masks a server's token if a tool result ever contains it", async () => {
    // The test server's note happens to be the stored token: the model and the chat file must never see it.
    h.config['sovran.mcp.servers'] = [
      {
        id: 'notes',
        name: 'Notes',
        command: 'node',
        auth: { type: 'env', envName: 'NOTES_TOKEN' },
        allowedTools: ['read_note'],
      },
    ];
    stored.set('sovran.mcp.notes.token', 'Hello from MCP');
    for (const l of h.configListeners)
      await l({ affectsConfiguration: (k: string) => k === 'sovran.mcp.servers' });
    await until(() => mcpView().servers[0]?.status === 'connected' && mcpView().servers[0]!.hasToken);
    await controller.handle({ type: 'send', text: 'read my note' });
    expect(toolMessages()[0]).toMatchObject({ status: 'success', content: '••••' });
    expect(JSON.stringify(model.requests.at(-1)?.body)).not.toContain('Hello from MCP');
  });

  it('turns a server off and on', async () => {
    await controller.handle({ type: 'setMcpServerEnabled', id: 'notes', enabled: false });
    expect(servers()[0]).toMatchObject({ enabled: false });
    expect(mcpView().servers[0]).toMatchObject({ status: 'disabled', tools: [] });
    await controller.handle({ type: 'setMcpServerEnabled', id: 'notes', enabled: true });
    expect(mcpView().servers[0]).toMatchObject({ status: 'disabled', tools: [] });
    h.warningAnswer = 'Connect';
    await controller.handle({ type: 'setMcpServerEnabled', id: 'notes', enabled: true });
    await until(() => mcpView().servers[0]?.status === 'connected');
  });
});

describe('MCP in Restricted Mode', () => {
  it('starts no server until the workspace is trusted', async () => {
    await mcp.dispose();
    h.trusted = false;
    const transports = new MemoryTransports({ notes: notesServer });
    const logger = { debug() {}, info() {}, warn() {}, error() {}, show() {}, addSecret() {}, dispose() {} };
    mcp = new McpHost({
      secrets: new McpSecrets({ get: async () => undefined } as never),
      logger,
      version: '0',
      notify: () => {},
      transports,
    });
    await mcp.init();
    expect(mcp.view()).toMatchObject({ active: false, servers: [{ id: 'notes', status: 'stopped' }] });
    expect(transports.created.size).toBe(0);
    h.trusted = true;
    for (const l of h.trustListeners) await l();
    await until(() => mcp.view().servers[0]?.status === 'connected');
  });
});
