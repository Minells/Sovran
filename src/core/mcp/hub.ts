/**
 * The MCP client: one connection per configured server, the tools they offer, and the calls the agent makes to them.
 *
 * The hub turns each tool of a connected server into a `ToolDefinition` (it is a `ToolSource` of the registry), with
 * `risk: 'execute'`: MCP tools exist only in Act mode, never in Plan mode or an untrusted workspace, and ask before they
 * run unless the user allowed them (see `PolicyInput.mcp`). Transports come from a factory the host provides, so the
 * core never spawns a process or opens a socket itself, and tests connect servers in memory.
 */
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import { z } from 'zod';
import { isIntegrationWrite, reviewedWriteApprovalArguments, reviewedWriteParameters } from './writes';
import {
  integrationCallProblem,
  isManagedBrowser,
  integrationDiscoveryProblem,
  integrationToolAllowed,
  integrationToolRequiresApproval,
  reviewedToolDescription,
} from './catalog';
import { estimateTokens } from '../context/contextManager';
import type { Logger, McpToolHint } from '../ports';
import { redact } from '../security/redact';
import type { ToolSource } from '../tools/registry';
import { ToolError, type AnyTool, type ToolResult } from '../tools/types';
import { connectionKey, toolPolicy, transportOf, type McpServerConfig, type McpToolPolicy } from './config';
import { commandNotFound, McpConfigError } from './launch';
import { mcpToolName } from './naming';
import { kubernetesArguments, kubernetesToolParameters } from './kubernetes';
import { compactKubernetesResult } from './kubernetesResults';
import { browserToolDescription, browserToolParameters } from './browserTools';
import {
  FIND_RESULTS,
  PageView,
  compactDevtoolsSnapshot,
  followsPage,
  opensPage,
  readableEvents,
} from './pageView';
import { formatToolResult } from './results';
import type { McpStatus } from './status';

/** Starting a server can include `npx` downloading it on first use. */
const CONNECT_TIMEOUT_MS = 120_000;
/** A request that keeps reporting progress may run this long in total. */
const MAX_TOTAL_MS = 3_600_000;
/** How long the page may take to be read after an action; the action's own answer does not depend on it. */
const PAGE_TIMEOUT_MS = 10_000;
const MAX_DESCRIPTION = 1024;
const MAX_ARGUMENTS_SHOWN = 8000;
/** Lines of the server's stderr kept to explain a failure. */
const STDERR_LINES = 20;
/** A schema larger than this is replaced by a permissive one, so one tool cannot fill the context window. */
const MAX_SCHEMA_CHARS = 16_000;

/**
 * When a server that was working stops, Sovran connects it again after these waits, one per attempt. Only a server that
 * stayed connected for `minUptimeMs` is reconnected: one that crashes right after starting (an `npx` package that fails
 * at once) would otherwise be downloaded and started in a loop. The attempts count again from zero once a connection
 * lasted `stableMs`. Every reconnection changes the tool definitions, so the prompt cache starts over (ADR-034).
 */
export interface McpReconnectPolicy {
  delaysMs: readonly number[];
  minUptimeMs: number;
  stableMs: number;
}

export const MCP_RECONNECT: McpReconnectPolicy = {
  delaysMs: [2_000, 10_000, 30_000],
  minUptimeMs: 10_000,
  stableMs: 300_000,
};

export type { McpStatus };

export interface McpTransportFactory {
  /**
   * Creates (does not start) the transport for a server. `log` receives the server's diagnostic output (stderr) line by
   * line. Throws `McpConfigError` when the server cannot start as configured (a missing token, an unknown variable).
   */
  create(server: McpServerConfig, log: (line: string) => void): Promise<Transport>;
}

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  /** The name the model calls it by. */
  modelName: string;
  policy: McpToolPolicy;
  hints: McpToolHint[];
  requiresApproval?: true;
  /** Estimated tokens its definition adds to every request while it is offered. */
  definitionTokens: number;
}

export interface McpServerState {
  config: McpServerConfig;
  status: McpStatus;
  /** Why the server is not connected, for the user. */
  error?: string;
  /** The server's own name and version, once connected. */
  server?: { name: string; version: string };
  tools: McpToolInfo[];
}

export interface McpHubDeps {
  transports: McpTransportFactory;
  logger: Logger;
  /** How Sovran introduces itself to servers. */
  client: { name: string; version: string };
  /** Called whenever a status or a tool list changes. */
  onChange?: () => void;
  /** Values to mask in anything shown or logged (the servers' tokens). */
  secrets?: () => readonly (string | undefined)[];
  /** When to connect a stopped server again; MCP_RECONNECT unless a test needs shorter waits. */
  reconnect?: McpReconnectPolicy;
}

interface Connection {
  config: McpServerConfig;
  /** Bumped on every start and stop: callbacks of an older connection see a different number and do nothing. */
  generation: number;
  status: McpStatus;
  error?: string;
  client?: Client;
  transport?: Transport;
  tools: Tool[];
  /** Definitions remain stable across policy-only updates, but not discovery or reconnects. */
  definitions: WeakMap<Tool, AnyTool>;
  /** What the model knows of the page in a managed Playwright browser. */
  page: PageView;
  server?: { name: string; version: string };
  stderr: string[];
  /** When the current connection was made, to tell a working server that stopped from one that crashes at start. */
  connectedAt?: number;
  /** Automatic reconnections since the last stable connection or the user's own start. */
  attempts: number;
  /** The pending automatic reconnection. */
  retry?: ReturnType<typeof setTimeout>;
}

/** Arguments are an object; a model that sends nothing at all means "no arguments". */
const argumentsSchema = z.preprocess((v) => (v == null ? {} : v), z.record(z.string(), z.unknown()));

function hintsOf(tool: Tool, server: McpServerConfig): McpToolHint[] {
  if (isIntegrationWrite(server.managed, tool.name))
    return ['managed-write', ...(tool.annotations?.openWorldHint === true ? ['open-world' as const] : [])];
  const a = tool.annotations;
  if (!a) return [];
  const hints: McpToolHint[] = [];
  if (a.readOnlyHint === true) hints.push('read-only');
  else if (a.destructiveHint === true) hints.push('destructive');
  if (a.openWorldHint === true) hints.push('open-world');
  return hints;
}

/** The input schema as an OpenAI-style function `parameters` object. */
function parametersOf(tool: Tool, server: McpServerConfig): Record<string, unknown> {
  const upstream = (tool.inputSchema ?? {}) as Record<string, unknown>;
  const { $schema: _ignored, ...schema } =
    reviewedWriteParameters(server.managed, tool.name, upstream) ??
    (isManagedBrowser(server.managed)
      ? browserToolParameters(upstream)
      : server.managed?.id === 'kubernetes'
        ? kubernetesToolParameters(upstream)
        : upstream);
  const object = { ...schema, type: 'object', properties: (schema.properties as object | undefined) ?? {} };
  return JSON.stringify(object).length > MAX_SCHEMA_CHARS
    ? { type: 'object', properties: {}, additionalProperties: true }
    : object;
}

function descriptionOf(tool: Tool, server: McpServerConfig): string {
  const reviewed =
    reviewedToolDescription(server.managed, tool.name) ??
    (isManagedBrowser(server.managed) ? browserToolDescription(tool.name) : undefined);
  if (reviewed) return `${reviewed} (MCP server "${server.name}")`;
  const text = (tool.description ?? '').trim();
  const cut = text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…` : text;
  return `${tool.title ? `${tool.title.slice(0, MAX_DESCRIPTION)}. ` : ''}${cut || `Tool "${tool.name}".`} (MCP server "${server.name}")`;
}

/** Words of a line that explains a failure, in the server's own output. */
const ERROR_LINE =
  /\b(error|exception|fatal|panic|failed|failure|cannot|can't|unable|denied|refused|not found|no such|invalid|missing|unauthori[sz]ed|forbidden)\b/i;

/**
 * The line of a server's stderr that best explains a failure: the last that reads like an error, else the last one.
 * A crash rarely ends on its reason (Node ends with its version, Python with the exception after the traceback).
 */
export function tellingLine(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) if (ERROR_LINE.test(lines[i]!)) return lines[i];
  return lines.at(-1);
}

export class McpHub implements ToolSource {
  private connections = new Map<string, Connection>();
  private readonly closing = new Map<string, Promise<void>>();
  private active = false;
  private generation = 0;
  private cache: AnyTool[] | undefined;
  private disposed = false;

  constructor(private readonly deps: McpHubDeps) {}

  // ------------------------------------------------------------------------------------------ lifecycle

  /**
   * Applies the configured servers: starts new and enabled ones, stops removed and disabled ones, and reconnects those
   * whose connection settings changed. While inactive (an untrusted workspace) no server runs.
   */
  update(servers: readonly McpServerConfig[], active: boolean): void {
    if (this.disposed) return;
    this.active = active;
    const next = new Map<string, Connection>();
    for (const config of servers) {
      const old = this.connections.get(config.id);
      const keep =
        old && connectionKey(old.config) === connectionKey(config) && old.config.enabled === config.enabled;
      if (old && keep) {
        old.config = config;
        if (active && config.enabled && old.status === 'stopped') {
          old.attempts = 0;
          void this.start(old);
        }
        if (!active && old.status !== 'disabled') void this.stop(old);
        next.set(config.id, old);
        continue;
      }
      if (old) void this.stop(old);
      const conn: Connection = {
        config,
        generation: 0,
        status: config.enabled ? 'stopped' : 'disabled',
        tools: [],
        definitions: new WeakMap(),
        page: new PageView(),
        stderr: [],
        attempts: 0,
      };
      next.set(config.id, conn);
      if (active && config.enabled) void this.start(conn);
    }
    for (const [id, old] of this.connections) if (!next.has(id)) void this.stop(old);
    this.connections = next;
    this.changed();
  }

  /** Connects again (after a crash, a new token or a change on the server's side). */
  async restart(id: string): Promise<void> {
    const conn = this.connections.get(id);
    if (!conn || !conn.config.enabled || !this.active) return;
    conn.attempts = 0;
    const stopped = this.stop(conn);
    const generation = conn.generation;
    this.changed();
    await stopped;
    if (this.stale(conn, generation) || !this.active) return;
    await this.start(conn);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.connections.values()].map((c) => this.stop(c)));
    await Promise.all(this.closing.values());
    this.connections.clear();
    this.cache = undefined;
  }

  private stale(conn: Connection, generation: number) {
    return this.disposed || conn.generation !== generation || this.connections.get(conn.config.id) !== conn;
  }

  /** Connects the server. `automatic`: a reconnection Sovran started on its own, which may be tried again. */
  private async start(conn: Connection, automatic = false): Promise<void> {
    const generation = (conn.generation = ++this.generation);
    const { config } = conn;
    conn.status = 'starting';
    conn.error = undefined;
    conn.stderr = [];
    conn.tools = [];
    conn.page.forget();
    this.changed();
    let client: Client | undefined;
    try {
      await this.closing.get(config.id);
      if (this.stale(conn, generation)) return;
      const transport = await this.deps.transports.create(config, (line) =>
        this.onLog(conn, generation, line),
      );
      if (this.stale(conn, generation)) return void transport.close().catch(() => undefined);
      client = new Client(this.deps.client, {
        listChanged: {
          tools: { onChanged: (error, tools) => this.onToolsChanged(conn, generation, error, tools) },
        },
      });
      client.onclose = () => this.onClosed(conn, generation);
      client.onerror = (e) => this.deps.logger.debug(`MCP ${config.id}: ${this.clean(e.message)}`);
      conn.client = client;
      conn.transport = transport;
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      if (this.stale(conn, generation)) return void client.close().catch(() => undefined);
      const tools = client.getServerCapabilities()?.tools
        ? (await client.listTools(undefined, { timeout: config.timeoutSeconds * 1000 })).tools
        : [];
      if (this.stale(conn, generation)) return void client.close().catch(() => undefined);
      const discoveryProblem = integrationDiscoveryProblem(
        config.managed,
        tools.map((tool) => tool.name),
      );
      if (discoveryProblem) throw new McpConfigError(discoveryProblem);
      const info = client.getServerVersion();
      conn.server = info ? { name: info.name, version: info.version } : undefined;
      conn.tools = tools.filter((tool) => integrationToolAllowed(config.managed, tool.name));
      conn.status = 'connected';
      conn.connectedAt = Date.now();
      this.deps.logger.info(
        `MCP ${config.id}: connected${info ? ` to ${info.name} ${info.version}` : ''} · ${tools.length} tool${tools.length === 1 ? '' : 's'}`,
      );
    } catch (e) {
      if (this.stale(conn, generation)) return;
      const error = this.clean(this.describeStartFailure(e, conn));
      void this.stop(conn);
      this.deps.logger.warn(`MCP ${config.id}: ${error}`);
      // A configuration problem (a missing token, a profile the server breaks) does not go away by trying again.
      if (!automatic || e instanceof McpConfigError || !this.scheduleReconnect(conn, error)) {
        conn.status = 'error';
        conn.error = error;
      }
    }
    this.changed();
  }

  private stop(conn: Connection): Promise<void> {
    conn.generation = ++this.generation;
    clearTimeout(conn.retry);
    conn.retry = undefined;
    conn.connectedAt = undefined;
    const { client, transport } = conn;
    conn.client = undefined;
    conn.transport = undefined;
    conn.server = undefined;
    conn.tools = [];
    conn.error = undefined;
    conn.status = conn.config.enabled ? 'stopped' : 'disabled';
    const id = conn.config.id;
    if (!client) return this.closing.get(id) ?? Promise.resolve();
    const closing = this.close(client, transport).finally(() => {
      if (this.closing.get(id) === closing) this.closing.delete(id);
    });
    this.closing.set(id, closing);
    return closing;
  }

  private async close(client: Client, transport: Transport | undefined): Promise<void> {
    // A Streamable HTTP server keeps a session until it is told to end it; never wait long for that.
    const terminate = (transport as { terminateSession?: () => Promise<void> } | undefined)?.terminateSession;
    if (terminate)
      await Promise.race([
        terminate.call(transport).catch(() => undefined),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    await client.close().catch(() => undefined);
  }

  private onClosed(conn: Connection, generation: number) {
    if (this.stale(conn, generation) || conn.status !== 'connected') return;
    const last = tellingLine(conn.stderr);
    const error = `The server stopped${last ? `: ${last}` : '.'}`;
    const policy = this.deps.reconnect ?? MCP_RECONNECT;
    const uptime = Date.now() - (conn.connectedAt ?? Date.now());
    if (uptime >= policy.stableMs) conn.attempts = 0;
    conn.client = undefined;
    conn.transport = undefined;
    conn.tools = [];
    conn.connectedAt = undefined;
    this.deps.logger.warn(`MCP ${conn.config.id}: ${error}`);
    if (uptime < policy.minUptimeMs || !this.scheduleReconnect(conn, error)) {
      conn.status = 'error';
      conn.error = error;
    }
    this.changed();
  }

  /**
   * Connects the server again after the next wait of the policy, showing it as reconnecting meanwhile. False when the
   * attempts are used up: the server then stays in error until the user restarts it.
   */
  private scheduleReconnect(conn: Connection, error: string): boolean {
    const delay = (this.deps.reconnect ?? MCP_RECONNECT).delaysMs[conn.attempts];
    if (delay === undefined || this.disposed || !this.active || !conn.config.enabled) return false;
    conn.attempts++;
    conn.status = 'reconnecting';
    conn.error = error;
    const generation = conn.generation;
    this.deps.logger.info(
      `MCP ${conn.config.id}: reconnecting in ${Math.round(delay / 1000)} s (attempt ${conn.attempts}).`,
    );
    conn.retry = setTimeout(() => {
      conn.retry = undefined;
      if (this.stale(conn, generation) || !this.active || !conn.config.enabled) return;
      void this.start(conn, true);
    }, delay);
    return true;
  }

  private onToolsChanged(conn: Connection, generation: number, error: Error | null, tools: Tool[] | null) {
    if (this.stale(conn, generation) || conn.status !== 'connected') return;
    if (error)
      return this.deps.logger.warn(
        `MCP ${conn.config.id}: could not refresh the tool list: ${this.clean(error.message)}`,
      );
    const problem = integrationDiscoveryProblem(
      conn.config.managed,
      (tools ?? []).map((tool) => tool.name),
    );
    if (problem) {
      void this.stop(conn);
      conn.status = 'error';
      conn.error = problem;
      this.changed();
      return;
    }
    // Playwright announces the same list again after the first page. A tool that did not change stays the same object, so
    // a call the model wrote from the earlier list is still valid (the runner compares objects).
    const before = new Map(conn.tools.map((tool) => [tool.name, tool]));
    conn.tools = (tools ?? [])
      .filter((tool) => integrationToolAllowed(conn.config.managed, tool.name))
      .map((tool) => {
        const old = before.get(tool.name);
        return old && JSON.stringify(old) === JSON.stringify(tool) ? old : tool;
      });
    this.deps.logger.info(`MCP ${conn.config.id}: tool list changed · ${conn.tools.length} tools`);
    this.changed();
  }

  private onLog(conn: Connection, generation: number, line: string) {
    if (this.stale(conn, generation) || !line.trim()) return;
    const clean = this.clean(line.trim()).slice(0, 500);
    conn.stderr.push(clean);
    if (conn.stderr.length > STDERR_LINES) conn.stderr.shift();
    this.deps.logger.debug(`MCP ${conn.config.id} › ${clean}`);
  }

  private changed() {
    this.cache = undefined;
    this.deps.onChange?.();
  }

  private clean(text: string) {
    return redact(text, this.deps.secrets?.() ?? []);
  }

  // ------------------------------------------------------------------------------------------ state

  states(): McpServerState[] {
    return [...this.connections.values()].map((c) => ({
      config: c.config,
      status: c.status,
      ...(c.error ? { error: c.error } : {}),
      ...(c.server ? { server: c.server } : {}),
      tools: c.tools.map((t) => {
        const modelName = mcpToolName(c.config.id, t.name);
        return {
          name: t.name,
          ...(t.title ? { title: this.clean(t.title.slice(0, MAX_DESCRIPTION)) } : {}),
          ...(t.description ? { description: this.clean(t.description) } : {}),
          modelName,
          policy: toolPolicy(c.config, t.name),
          hints: hintsOf(t, c.config),
          ...(integrationToolRequiresApproval(c.config.managed, t.name)
            ? { requiresApproval: true as const }
            : {}),
          definitionTokens: estimateTokens(
            modelName + descriptionOf(t, c.config) + JSON.stringify(parametersOf(t, c.config)),
          ),
        };
      }),
    }));
  }

  /** The server and tool behind a model-facing name, for labels. */
  describe(modelName: string): { server: string; tool: string } | undefined {
    for (const c of this.connections.values()) {
      const t = c.tools.find((x) => mcpToolName(c.config.id, x.name) === modelName);
      if (t) return { server: c.config.name, tool: t.title ?? t.name };
    }
    return undefined;
  }

  // ------------------------------------------------------------------------------------------ tools

  /** Tools of connected servers, except those turned off. Rebuilt only when something changed. */
  tools(): readonly AnyTool[] {
    if (this.cache) return this.cache;
    const out: AnyTool[] = [];
    const names = new Set<string>();
    for (const c of this.connections.values()) {
      if (c.status !== 'connected') continue;
      for (const t of c.tools) {
        if (toolPolicy(c.config, t.name) === 'off') continue;
        const name = mcpToolName(c.config.id, t.name);
        if (names.has(name)) {
          this.deps.logger.warn(`MCP ${c.config.id}: skipped a second tool named "${t.name}".`);
          continue;
        }
        names.add(name);
        let definition = c.definitions.get(t);
        if (!definition) {
          definition = this.toolDefinition(c.config.id, t, name);
          c.definitions.set(t, definition);
        }
        out.push(definition);
      }
    }
    return (this.cache = out);
  }

  private toolDefinition(serverId: string, tool: Tool, name: string): AnyTool {
    const server = () => this.connections.get(serverId)?.config;
    const label = () => `${tool.title ?? tool.name} · ${server()?.name ?? serverId}`;
    const connection = this.connections.get(serverId)!;
    const generation = connection.generation;
    const definition: AnyTool = {
      name,
      description: this.clean(descriptionOf(tool, connection.config)),
      schema: argumentsSchema,
      parameters: parametersOf(tool, connection.config),
      risk: 'execute',
      source: { kind: 'mcp', serverId },
      group: `mcp:${serverId}`,
      requiresTrust: true,
      unavailable: () => {
        const current = this.connections.get(serverId);
        if (
          current !== connection ||
          current.generation !== generation ||
          current.status !== 'connected' ||
          !current.tools.includes(tool)
        ) {
          return `${tool.name} is no longer available from this MCP connection.`;
        }
        const config = server();
        return !this.active || !config?.enabled || toolPolicy(config, tool.name) === 'off'
          ? `${tool.name} is turned off in Sovran's MCP settings.`
          : undefined;
      },
      mcpPolicy: () => {
        const config = server();
        return {
          server: config?.name ?? serverId,
          allowed: !!config && toolPolicy(config, tool.name) === 'allow',
        };
      },
      label,
      prepare: async (args: Record<string, unknown>) => {
        // Read at call time: the user may have changed the tool's policy while the run was going.
        const config = server();
        const policy = config ? toolPolicy(config, tool.name) : 'off';
        if (!config || policy === 'off')
          throw new ToolError(`${tool.name} is turned off in Sovran's MCP settings.`);
        const problem = integrationCallProblem(config.managed, tool.name, args);
        if (problem) throw new ToolError(problem);
        const shown = JSON.stringify(
          reviewedWriteApprovalArguments(config.managed, tool.name, args),
          null,
          2,
        );
        return {
          paths: [],
          mcp: { server: config.name, allowed: policy === 'allow' },
          approval: {
            kind: 'mcp',
            serverId,
            server: config.name,
            tool: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            arguments:
              shown.length > MAX_ARGUMENTS_SHOWN ? `${shown.slice(0, MAX_ARGUMENTS_SHOWN)}\n…` : shown,
            hints: hintsOf(tool, config),
            ...(integrationToolRequiresApproval(config.managed, tool.name) ? { requiresApproval: true } : {}),
          },
        };
      },
      execute: async (args: Record<string, unknown>, ctx) => {
        const reason = definition.unavailable?.();
        if (reason) throw new ToolError(reason);
        return this.callTool(serverId, tool.name, args, ctx.signal, label());
      },
    };
    return definition;
  }

  /** Calls a tool. Protocol failures become a `ToolError` the model can read; a failed tool is an error result. */
  async callTool(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    summary?: string,
  ): Promise<ToolResult> {
    const conn = this.connections.get(serverId);
    const name = conn?.config.name ?? serverId;
    if (conn?.status === 'reconnecting') {
      throw new ToolError(
        `The MCP server ${name} stopped (${conn.error ?? 'no reason given'}). Sovran is connecting it again; its tools return when it is back.`,
      );
    }
    if (!conn?.client || conn.status !== 'connected') {
      throw new ToolError(
        `The MCP server ${name} is not connected${conn?.error ? ` (${conn.error})` : ''}. Restart it in Sovran Settings → Tools.`,
      );
    }
    if (signal.aborted) throw new ToolError('Cancelled by the user.');
    if (!this.active || !conn.config.enabled || toolPolicy(conn.config, tool) === 'off') {
      throw new ToolError(`${tool} is turned off in Sovran's MCP settings.`);
    }
    if (!integrationToolAllowed(conn.config.managed, tool) || !conn.tools.some((t) => t.name === tool))
      throw new ToolError(`${tool} is no longer offered by ${name}.`);
    const problem = integrationCallProblem(conn.config.managed, tool, args);
    if (problem) throw new ToolError(problem);
    const timeout = conn.config.timeoutSeconds * 1000;
    const playwright = conn.config.managed?.id === 'playwright';
    const kubernetes = conn.config.managed?.id === 'kubernetes';
    try {
      const result = await conn.client.callTool(
        {
          name: tool,
          arguments:
            playwright && tool === 'browser_find'
              ? { maxResults: FIND_RESULTS, ...args }
              : kubernetes
                ? kubernetesArguments(tool, args)
                : args,
        },
        { signal, timeout, resetTimeoutOnProgress: true, maxTotalTimeout: MAX_TOTAL_MS },
      );
      const formatted = formatToolResult(result);
      if (!formatted.isError) {
        if (playwright) formatted.text = await this.followPage(conn, tool, args, formatted.text, signal);
        else if (kubernetes) formatted.text = compactKubernetesResult(tool, formatted.text);
        else if (conn.config.managed?.id === 'devtools' && tool === 'take_snapshot')
          formatted.text = compactDevtoolsSnapshot(formatted.text);
      }
      return { content: formatted.text, isError: formatted.isError, ...(summary ? { summary } : {}) };
    } catch (e) {
      if (signal.aborted) throw e;
      throw new ToolError(this.describeCallFailure(e, conn));
    }
  }

  /** The answer of a Playwright tool with a shorter snapshot, or with what the action did to the page (ADR-046). */
  private async followPage(
    conn: Connection,
    tool: string,
    args: Record<string, unknown>,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (tool === 'browser_snapshot')
      return conn.page.snapshot(text, args.target === undefined && args.depth === undefined);
    const answer = readableEvents(text);
    if (!followsPage(tool, args)) {
      if (tool === 'browser_close' || args.action === 'close') conn.page.forget();
      return answer;
    }
    // With the snapshot turned off, the page does not reach the model by another way.
    if (!conn.client || toolPolicy(conn.config, 'browser_snapshot') === 'off') return answer;
    try {
      const result = await conn.client.callTool(
        { name: 'browser_snapshot', arguments: {} },
        { signal, timeout: PAGE_TIMEOUT_MS },
      );
      const snapshot = formatToolResult(result);
      // An open dialog or a closed page: the answer already says so.
      return snapshot.isError ? answer : conn.page.after(answer, snapshot.text, opensPage(tool));
    } catch (e) {
      this.deps.logger.debug(`MCP ${conn.config.id}: could not read the page: ${this.clean(String(e))}`);
      return answer;
    }
  }

  // ------------------------------------------------------------------------------------------ messages

  private describeStartFailure(e: unknown, conn: Connection): string {
    const last = tellingLine(conn.stderr);
    const tail = last ? ` The server said: ${last}` : '';
    if (e instanceof McpConfigError) return e.message;
    const err = e as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT' && transportOf(conn.config) === 'stdio') {
      return commandNotFound(conn.config.command ?? '');
    }
    if (SdkError.isInstance(e) && e.code === SdkErrorCode.RequestTimeout) {
      return `The server did not answer within ${CONNECT_TIMEOUT_MS / 1000} seconds.${tail}`;
    }
    if (SdkError.isInstance(e) && e.code === SdkErrorCode.ConnectionClosed) {
      return `The server closed the connection while starting.${tail || ' Check the command and its arguments, then Show logs.'}`;
    }
    const status = (e as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 300 && status < 400) {
      const target = /Redirect to (\S+) not followed/.exec(e instanceof Error ? e.message : '')?.[1];
      return `The server redirected to ${target ?? 'another address'}. Sovran does not follow redirects to another address, so tokens and headers reach only the server you entered. If that is the right server, use its URL.`;
    }
    if (typeof status === 'number') {
      const hint =
        status === 401 || status === 403
          ? conn.config.managed?.id === 'context7'
            ? ' Set or replace the Context7 API key, then retry.'
            : ' Check the token and where it is sent.'
          : status === 429
            ? ' The service is rate-limiting requests. Wait before retrying.'
            : status === 404
              ? ' Check the URL: it is usually the server address followed by /mcp.'
              : '';
      return `The server answered ${status}.${hint}`;
    }
    const message = this.clean(e instanceof Error ? e.message : String(e));
    return `${message || 'The server could not be started.'}${tail && !message.includes(last ?? '') ? tail : ''}`;
  }

  private describeCallFailure(e: unknown, conn: Connection): string {
    const name = conn.config.name;
    if (SdkError.isInstance(e) && e.code === SdkErrorCode.RequestTimeout) {
      return `${name} did not answer within ${conn.config.timeoutSeconds} seconds. If this tool is slow, raise the timeout in Sovran Settings → Tools.`;
    }
    if (
      SdkError.isInstance(e) &&
      (e.code === SdkErrorCode.ConnectionClosed || e.code === SdkErrorCode.NotConnected)
    ) {
      return `${name} stopped during the call. Restart it in Sovran Settings → Tools.`;
    }
    if (ProtocolError.isInstance(e)) return `${name} refused the call: ${this.clean(e.message)}`;
    return `The call to ${name} failed: ${this.clean(e instanceof Error ? e.message : String(e))}`;
  }
}
