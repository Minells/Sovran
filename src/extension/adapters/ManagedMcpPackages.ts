import { writeMcpPackageNotices } from './McpPackageNotices';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  browserCdpEndpoint,
  integration,
  integrationArguments,
  integrationEndpoint,
  integrationConnection,
  integrationRequestHeaders,
  localCdpPort,
  playwrightBrowser,
  PLAYWRIGHT_BROWSER_NAMES,
  supportedNode,
  INTEGRATIONS,
  type IntegrationId,
  type DownloadablePlaywrightBrowser,
  type InstallationState,
  type ManagedIntegration,
} from '../../core/mcp/catalog';
import type { McpServerConfig } from '../../core/mcp/config';
import { isInside } from '../../core/security/paths';
import { kubernetesServerConfig } from '../../core/mcp/kubernetes';
import { kubeconfigContexts } from './Kubeconfig';
import { MCP_INHERITED_ENV } from '../../core/mcp/launch';
import { runFileProcess } from './processExecution';

interface Installed {
  digest: string;
  node: string;
  nodeVersion: string;
}
export interface ManagedPackageOptions {
  resources: string;
  storage: string;
  roots(): readonly string[];
  authorize(): void;
  changed(): void;
  remote?: boolean;
  browser?: () => Promise<string | undefined>;
  run?: typeof runFileProcess;
}

/** External packages live only in extension storage; lockfiles ship with Sovran, never come from the workspace. */
export class ManagedMcpPackages {
  private readonly state = new Map<IntegrationId, InstallationState>();
  private readonly startingDebugPorts = new Set<number>();
  private installing?: AbortController;
  constructor(private readonly options: ManagedPackageOptions) {}
  states(): InstallationState[] {
    return INTEGRATIONS.map(
      (item) =>
        this.state.get(item.id) ?? {
          id: item.id,
          status: item.package ? 'missing' : 'remote',
        },
    );
  }
  isReady(id: IntegrationId): boolean {
    return this.state.get(id)?.status === 'ready';
  }
  async inspect(): Promise<void> {
    for (const item of INTEGRATIONS.filter((i) => i.package)) {
      try {
        await this.installed(item.id);
        this.state.set(item.id, { id: item.id, status: 'ready' });
      } catch {
        this.state.set(item.id, { id: item.id, status: 'missing' });
      }
    }
    this.options.changed();
  }
  private async manifest(id: IntegrationId) {
    const item = integration(id);
    if (!item.package)
      throw new Error('This integration is hosted and does not need a package installation.');
    const folder = path.join(this.options.resources, id);
    const [manifest, lock] = await Promise.all(
      ['package.json', 'package-lock.json'].map((name) => fs.readFile(path.join(folder, name), 'utf8')),
    );
    if (
      JSON.parse(manifest!).dependencies?.[item.package] !== item.version ||
      JSON.parse(lock!).packages?.['']?.dependencies?.[item.package] !== item.version
    )
      throw new Error(
        'The bundled integration manifest does not match the reviewed version. Reinstall Sovran.',
      );
    const digest = createHash('sha256').update(manifest!).update(lock!).digest('hex');
    const directory = path.join(this.options.storage, `${id}-${item.version}-${digest.slice(0, 12)}`);
    return { item, manifest: manifest!, lock: lock!, digest, directory };
  }
  private async installed(id: IntegrationId) {
    const manifest = await this.manifest(id);
    const record = JSON.parse(
      await fs.readFile(path.join(manifest.directory, 'ready.json'), 'utf8'),
    ) as Installed;
    if (record.digest !== manifest.digest || !path.isAbsolute(record.node))
      throw new Error('The managed installation is incomplete. Install dependencies again.');
    if ((await fs.readFile(path.join(manifest.directory, 'package-lock.json'), 'utf8')) !== manifest.lock)
      throw new Error('The installed lockfile changed. Install dependencies again.');
    // Kubernetes: the program for this platform, without the script that would only start it. npm leaves out an
    // optional package it cannot download, and reports success.
    const program = id === 'kubernetes' ? kubernetesProgram() : manifest.item.entry!;
    const entry = await fs.realpath(path.join(manifest.directory, program)).catch(() => {
      throw new Error(
        `npm did not install ${program.split('/')[1]}. Check that your npm registry offers it, then install again.`,
      );
    });
    const root = await fs.realpath(manifest.directory);
    const pkg = JSON.parse(
      await fs.readFile(
        path.join(manifest.directory, 'node_modules', manifest.item.package!, 'package.json'),
        'utf8',
      ),
    );
    if (!isInside(root, entry) || !(await fs.stat(entry)).isFile() || pkg.version !== manifest.item.version)
      throw new Error('The managed entrypoint does not match the reviewed installation.');
    return { ...manifest, record, entry };
  }
  private async nodePath(): Promise<string> {
    const roots = await Promise.all(this.options.roots().map((root) => fs.realpath(root).catch(() => root)));
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    for (const folder of (process.env.PATH ?? process.env.Path ?? '')
      .split(path.delimiter)
      .filter(path.isAbsolute)) {
      const node = await fs.realpath(path.join(folder, nodeName)).catch(() => undefined);
      if (!node || roots.some((root) => isInside(root, node))) continue;
      if ((await fs.stat(node)).isFile()) return node;
    }
    throw new Error('Install Node.js with npm on the extension host, outside the workspace, then retry.');
  }
  private async nodeVersion(
    node: string,
    cwd: string,
    signal: AbortSignal,
    id: IntegrationId,
  ): Promise<string> {
    const result = await (this.options.run ?? runFileProcess)(node, ['--version'], {
      cwd,
      timeoutMs: 10_000,
      maxOutputChars: 1000,
      signal,
      disallowedExecutableRoots: this.options.roots(),
      beforeSpawn: this.options.authorize,
    });
    const version = result.stdout.trim().replace(/^v/, '');
    if (result.exitCode !== 0 || !supportedNode(id, version))
      throw new Error(
        `${integration(id).name} needs a compatible Node.js on the extension host. ${integration(id).requirements}`,
      );
    return version;
  }
  async install(id: IntegrationId, signal: AbortSignal): Promise<void> {
    if (this.installing) throw new Error('Another integration installation is running.');
    this.options.authorize();
    const abort = new AbortController();
    this.installing = abort;
    const combined = AbortSignal.any([signal, abort.signal]);
    let staging: string | undefined;
    this.state.set(id, { id, status: 'installing' });
    this.options.changed();
    try {
      const manifest = await this.manifest(id);
      await fs.mkdir(this.options.storage, { recursive: true });
      const node = await this.nodePath();
      const nodeVersion = await this.nodeVersion(node, this.options.storage, combined, id);
      const npmCandidates = [
        path.join(path.dirname(node), 'node_modules/npm/bin/npm-cli.js'),
        path.join(path.dirname(node), '../lib/node_modules/npm/bin/npm-cli.js'),
        path.join(path.dirname(node), 'npm'),
      ];
      let npm: string | undefined;
      for (const candidate of npmCandidates) {
        const actual = await fs.realpath(candidate).catch(() => undefined);
        if (
          actual?.endsWith('npm-cli.js') &&
          !this.options.roots().some((root) => isInside(root, actual)) &&
          (await fs.stat(actual)).isFile()
        ) {
          npm = actual;
          break;
        }
      }
      if (!npm)
        throw new Error('npm was not found next to Node.js. Install Node.js with npm on the extension host.');
      this.options.authorize();
      combined.throwIfAborted();
      staging = `${manifest.directory}.installing-${randomUUID()}`;
      await fs.mkdir(staging);
      await Promise.all([
        fs.writeFile(path.join(staging, 'package.json'), manifest.manifest),
        fs.writeFile(path.join(staging, 'package-lock.json'), manifest.lock),
      ]);
      const result = await (this.options.run ?? runFileProcess)(
        node,
        [
          npm,
          'ci',
          '--ignore-scripts',
          '--omit=dev',
          '--no-audit',
          '--no-fund',
          '--loglevel=error',
          '--cache',
          path.join(this.options.storage, 'cache'),
        ],
        {
          cwd: staging,
          timeoutMs: 180_000,
          maxOutputChars: 4000,
          signal: combined,
          disallowedExecutableRoots: this.options.roots(),
          inheritEnv: MCP_INHERITED_ENV,
          beforeSpawn: this.options.authorize,
        },
      );
      if (result.cancelled || combined.aborted)
        throw new Error('Installation cancelled. Nothing was connected.');
      if (result.exitCode !== 0 || result.timedOut)
        throw new Error(
          'npm could not complete the locked installation. Check the host’s network, certificate trust and npm configuration, then retry.',
        );
      this.options.authorize();
      combined.throwIfAborted();
      await writeMcpPackageNotices(staging, manifest.lock);
      this.options.authorize();
      combined.throwIfAborted();
      await fs.writeFile(
        path.join(staging, 'ready.json'),
        JSON.stringify({ digest: manifest.digest, node, nodeVersion } satisfies Installed),
      );
      // Replacing an incomplete installation is explicit and cannot touch a workspace or a different version.
      await fs.rm(manifest.directory, { recursive: true, force: true });
      await fs.rename(staging, manifest.directory);
      staging = undefined;
      await this.installed(id);
      this.state.set(id, { id, status: 'ready' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Installation failed.';
      this.state.set(id, { id, status: 'error', error: message });
      throw error;
    } finally {
      if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      this.installing = undefined;
      this.options.changed();
    }
  }

  async installPlaywrightBrowser(browser: DownloadablePlaywrightBrowser, signal: AbortSignal): Promise<void> {
    if (this.installing) throw new Error('Another integration installation is running.');
    this.options.authorize();
    const abort = new AbortController();
    this.installing = abort;
    const combined = AbortSignal.any([signal, abort.signal]);
    const name = PLAYWRIGHT_BROWSER_NAMES[browser];
    try {
      const { record, entry, directory } = await this.installed('playwright');
      combined.throwIfAborted();
      await this.nodeVersion(record.node, directory, combined, 'playwright');
      const result = await (this.options.run ?? runFileProcess)(
        record.node,
        [entry, 'install-browser', browser],
        {
          cwd: directory,
          timeoutMs: 300_000,
          maxOutputChars: 4000,
          signal: combined,
          disallowedExecutableRoots: this.options.roots(),
          inheritEnv: MCP_INHERITED_ENV,
          beforeSpawn: this.options.authorize,
        },
      );
      if (result.cancelled || combined.aborted) throw new Error(`${name} installation cancelled.`);
      if (result.exitCode !== 0 || result.timedOut)
        throw new Error(
          `Could not install ${name}. Check the extension host’s network, proxy and certificate trust, then try again.`,
        );
    } finally {
      this.installing = undefined;
    }
  }

  private async requirePlaywrightBrowser(
    installed: Awaited<ReturnType<ManagedMcpPackages['installed']>>,
    browser: DownloadablePlaywrightBrowser,
  ): Promise<void> {
    // Resolve the executable using the same pinned Playwright package and cache settings as MCP.
    const check = 'require("node:fs").accessSync(require(process.argv[1])[process.argv[2]].executablePath())';
    const core = path.join(installed.directory, 'node_modules', 'playwright-core');
    const result = await (this.options.run ?? runFileProcess)(
      installed.record.node,
      ['-e', check, core, browser],
      {
        cwd: installed.directory,
        timeoutMs: 10_000,
        maxOutputChars: 1000,
        signal: new AbortController().signal,
        disallowedExecutableRoots: this.options.roots(),
        inheritEnv: MCP_INHERITED_ENV,
        beforeSpawn: this.options.authorize,
      },
    );
    if (result.exitCode !== 0 || result.timedOut)
      throw new Error(
        `Playwright cannot find ${PLAYWRIGHT_BROWSER_NAMES[browser]} on the extension host. Disconnect, install it from the server card, then connect again.`,
      );
  }

  async launch(server: McpServerConfig): Promise<McpServerConfig> {
    const managed = server.managed;
    if (!managed) return server;
    const args = integrationArguments(managed);
    this.options.authorize();
    const item = integration(managed.id);
    if (item.remote) {
      const expected = integrationConnection(managed);
      const headers = integrationRequestHeaders(managed, server.headers);
      if (
        server.command ||
        server.url !== integrationEndpoint(managed) ||
        JSON.stringify(server.auth) !== JSON.stringify(expected.auth) ||
        server.args?.length ||
        Object.keys(server.env ?? {}).length ||
        server.cwd ||
        !headers
      ) {
        throw new Error(
          `The managed ${item.name} endpoint, authentication or filters changed. Add the catalog entry again, or explicitly edit it as a custom server.`,
        );
      }
      const saved = Object.keys(server.headers ?? {}).length;
      return Object.keys(headers).length === saved ? server : { ...server, headers };
    }
    if (managed.profile === 'extension' && this.options.remote)
      throw new Error(
        'Existing desktop Chrome profiles are unavailable on Remote hosts. Use a separate browser on the extension host.',
      );
    if (
      server.url ||
      server.command !== 'node' ||
      server.auth.type !== 'none' ||
      server.args?.length ||
      Object.keys(server.env ?? {}).length ||
      server.cwd ||
      Object.keys(server.headers ?? {}).length
    ) {
      throw new Error(
        'The managed launch configuration changed. Add the catalog entry again, or explicitly edit it as a custom server.',
      );
    }
    let installed: Awaited<ReturnType<ManagedMcpPackages['installed']>>;
    try {
      installed = await this.installed(managed.id);
    } catch {
      throw new Error(
        `Install ${integration(managed.id).name} dependencies in Sovran Settings → Tools before connecting.`,
      );
    }
    if (managed.id === 'kubernetes') return this.launchKubernetes(server, managed, installed.entry);
    await this.nodeVersion(
      installed.record.node,
      this.options.storage,
      new AbortController().signal,
      managed.id,
    );
    const endpoint = browserCdpEndpoint(managed);
    const playwright = playwrightBrowser(managed);
    if (endpoint) {
      if (!(await cdpReady(endpoint)))
        throw new Error(
          `Chrome debugging is unavailable at ${endpoint} from the extension host. Start Chrome with remote debugging and select Try again.`,
        );
    } else if (playwright && playwright !== 'chrome') {
      await this.requirePlaywrightBrowser(installed, playwright);
    } else if (managed.browserConnection !== 'auto-connect') {
      const browser = await this.chrome();
      if (managed.profile !== 'extension') args.push('--executable-path', browser);
    }
    if (managed.id === 'playwright') {
      const output = path.join(this.options.storage, 'artifacts', server.id);
      await fs.mkdir(output, { recursive: true });
      args.push('--output-dir', output, '--output-max-size', String(20 * 1024 * 1024));
    }
    this.options.authorize();
    return {
      ...server,
      command: installed.record.node,
      args: [installed.entry, ...args],
      cwd: installed.directory,
      env:
        managed.id === 'devtools'
          ? { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' }
          : {},
    };
  }

  /** The kubeconfig stays where it is: a second file, read first, only names the context to use. */
  private async launchKubernetes(
    server: McpServerConfig,
    managed: ManagedIntegration,
    program: string,
  ): Promise<McpServerConfig> {
    const contexts = await kubeconfigContexts(managed.kubeconfig!, this.options.roots());
    if (!contexts.some((context) => context.name === managed.context))
      throw new Error(
        `The context "${managed.context}" is no longer in ${managed.kubeconfig}. Add Kubernetes again from the catalog.`,
      );
    const folder = path.join(this.options.storage, 'kubernetes', server.id);
    const config = path.join(folder, 'config.toml');
    const selection = path.join(folder, 'context.json');
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await Promise.all([
      fs.writeFile(config, kubernetesServerConfig(), { mode: 0o600 }),
      fs.writeFile(
        selection,
        JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': managed.context }),
        { mode: 0o600 },
      ),
    ]);
    this.options.authorize();
    return {
      ...server,
      command: program,
      args: ['--config', config],
      cwd: folder,
      env: { KUBECONFIG: [selection, managed.kubeconfig].join(path.delimiter) },
    };
  }

  private async chrome(): Promise<string> {
    const browser = await (this.options.browser ?? (() => findChrome(this.options.roots())))();
    if (!browser) throw new Error('Install Google Chrome on the extension host to launch it from Sovran.');
    return browser;
  }

  /** This is a standalone Chrome window and remains open until the user closes it. */
  async launchDebugChrome(managed: ManagedIntegration): Promise<string> {
    this.options.authorize();
    integrationArguments(managed);
    const endpoint = browserCdpEndpoint(managed);
    const port = endpoint && localCdpPort(endpoint);
    if (!endpoint || !port)
      throw new Error('To launch Chrome on this host, use a loopback HTTP endpoint with a port.');
    if (this.startingDebugPorts.has(port))
      throw new Error(`Chrome is already starting on debugging port ${port}.`);
    this.startingDebugPorts.add(port);
    try {
      await this.startDebugChrome(port);
      return endpoint;
    } finally {
      this.startingDebugPorts.delete(port);
    }
  }

  private async startDebugChrome(port: number): Promise<void> {
    const browser = await this.chrome();
    const profile = path.join(this.options.storage, 'chrome-debug', String(port));
    await fs.mkdir(profile, { recursive: true, mode: 0o700 });
    const listener = createServer();
    try {
      listener.listen({ host: '127.0.0.1', port });
      await once(listener, 'listening');
    } catch {
      throw new Error(
        `Debugging port ${port} is unavailable. Use Connect if Chrome is already listening, or choose another port.`,
      );
    } finally {
      listener.close();
    }
    this.options.authorize();
    const child = spawn(
      browser,
      [
        `--user-data-dir=${profile}`,
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${port}`,
        '--no-first-run',
        'about:blank',
      ],
      { cwd: this.options.storage, detached: true, stdio: 'ignore' },
    );
    try {
      await once(child, 'spawn');
      const deadline = Date.now() + 10_000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
        if (await cdpReady(`http://127.0.0.1:${port}`)) {
          child.unref();
          return;
        }
        await delay(250);
      }
    } catch {
      // Report a launch failure with an actionable message for both process and readiness errors.
    }
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    throw new Error(
      `Chrome did not open debugging port ${port}. Close any Chrome window using Sovran's debug profile and try again.`,
    );
  }

  dispose(): void {
    this.installing?.abort();
  }
}

function kubernetesProgram(): string {
  const system = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform as string];
  const processor = { x64: 'amd64', arm64: 'arm64' }[process.arch as string];
  if (!system || !processor)
    throw new Error(`Kubernetes MCP is not available for ${process.platform} on ${process.arch}.`);
  const name = `kubernetes-mcp-server-${system}-${processor}`;
  return `node_modules/${name}/bin/${name}${system === 'windows' ? '.exe' : ''}`;
}

/** Check Chrome's discovery endpoint without following redirects or reading an unbounded response. */
async function cdpReady(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    const body = response.body;
    if (!body) return false;
    try {
      if (!response.ok) return false;
      const decoder = new TextDecoder();
      let size = 0;
      let contents = '';
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > 16_384) return false;
        contents += decoder.decode(chunk, { stream: true });
      }
      const debuggerUrl = new URL(JSON.parse(contents + decoder.decode())?.webSocketDebuggerUrl);
      return ['ws:', 'wss:'].includes(debuggerUrl.protocol);
    } finally {
      await body.cancel().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

/** Known system installations only: never resolve a browser from the workspace or an arbitrary PATH entry. */
async function findChrome(roots: readonly string[]): Promise<string | undefined> {
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        ]
      : process.platform === 'win32'
        ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
            .filter((root): root is string => !!root && path.isAbsolute(root))
            .map((root) => path.join(root, 'Google/Chrome/Application/chrome.exe'))
        : ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'];
  const canonicalRoots = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => root)));
  for (const candidate of candidates) {
    const actual = await fs.realpath(candidate).catch(() => undefined);
    if (!actual || canonicalRoots.some((root) => isInside(root, actual))) continue;
    try {
      await fs.access(actual, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      if ((await fs.stat(actual)).isFile()) return actual;
    } catch {
      /* Try another system installation. */
    }
  }
  return undefined;
}
