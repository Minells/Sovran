import * as vscode from 'vscode';
import { z } from 'zod';
import type { AgentSettings } from '../core/agent/agentRunner';
import { mergeMcpEntries, parseMcpServers, type McpServerConfig } from '../core/mcp/config';
import { ALWAYS_ASK_LIMITS, type AlwaysAskCommand } from '../core/permissions/commands';
import type { ApprovalMode } from '../core/permissions/policy';
import type { Logger } from '../core/ports';
import { reasoningSchema, sessionHeaderSchema } from '../core/config/providerSchemas';
import { DEFAULT_COMPACT_AT, DEFAULT_MAX_ITERATIONS, DEFAULT_MAX_TOOL_RESULT_CHARS } from '../core/context/scaling';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS } from '../core/providers/limits';
import type { ProviderConfig } from '../core/providers/types';
import type { NativeToolSetting, SettingKey, SettingUpdate, SettingsView } from '../shared/protocol';

const SECTION = 'sovran';

/**
 * Security-relevant settings are read from the *user* (global) scope only. A cloned repository can
 * ship `.vscode/settings.json`; it must not be able to redirect credentials or auto-approve actions.
 */
function userSetting<T>(key: string, fallback: T): T {
  const inspected = vscode.workspace.getConfiguration(SECTION).inspect<T>(key);
  return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
}

function setting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration(SECTION).get<T>(key, fallback);
}

/** Whether the user set `key` in any scope, even to its default value (a workspace may override these keys). */
function isSet(key: string): boolean {
  const i = vscode.workspace.getConfiguration(SECTION).inspect(key);
  return i?.globalValue !== undefined || i?.workspaceValue !== undefined || i?.workspaceFolderValue !== undefined;
}

/**
 * Keys whose default scales with the model's context window. A value written from the Settings view is kept even when
 * it equals the static default: the user chose it, so it must not start scaling again.
 */
const ADAPTIVE_KEYS: readonly SettingKey[] = ['agent.maxIterations', 'context.maxToolResultChars'];

const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  toolMode: z.enum(['auto', 'native', 'prompted', 'none']).optional(),
  vision: z.boolean().optional(),
  reasoning: reasoningSchema.optional(),
  fim: z.literal('llama.cpp-infill').optional(),
});

const providerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  auth: z.object({ type: z.enum(['none', 'bearer', 'header']), headerName: z.string().optional() }).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutSeconds: z.number().min(5).max(1800).optional(),
  sessionHeader: sessionHeaderSchema.optional(),
  models: z.array(modelSchema).optional(),
});

export function readProviders(logger?: Logger): ProviderConfig[] {
  const raw = userSetting<unknown[]>('providers', []);
  const seen = new Set<string>();
  const out: ProviderConfig[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const parsed = providerSchema.safeParse(entry);
    if (!parsed.success) {
      logger?.warn(`Ignoring invalid provider in settings: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      continue;
    }
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    out.push(parsed.data);
  }
  return out;
}

export async function writeProviders(providers: ProviderConfig[]): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('providers', providers, vscode.ConfigurationTarget.Global);
}

/** MCP servers (`sovran.mcp.servers`), user scope only: a repository must never be able to start a process (T18). */
export function readMcpServers(logger?: Logger): McpServerConfig[] {
  const { servers, problems } = parseMcpServers(userSetting<unknown[]>('mcp.servers', []));
  for (const p of problems) logger?.warn(`Ignoring an invalid entry in sovran.mcp.servers: ${p}`);
  return servers;
}

/** Writes the servers to user settings, keeping in place any entry Sovran could not read. */
export async function writeMcpServers(servers: readonly McpServerConfig[]): Promise<void> {
  const next = mergeMcpEntries(userSetting<unknown[]>('mcp.servers', []), servers);
  await vscode.workspace.getConfiguration(SECTION).update('mcp.servers', next.length ? next : undefined, vscode.ConfigurationTarget.Global);
}

export function readDefaultModel(): string {
  const value = userSetting<unknown>('defaultModel', '');
  return typeof value === 'string' ? value : '';
}

export async function writeDefaultModel(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('defaultModel', value, vscode.ConfigurationTarget.Global);
}

export function readPlanModel(): string {
  return userSetting('planModel', '');
}

export function readAutocompleteModel(): string {
  const value = userSetting<unknown>('autocomplete.model', '');
  return typeof value === 'string' ? value.trim() : '';
}

export async function writeAutocompleteModel(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update(
    'autocomplete.model', value || undefined, vscode.ConfigurationTarget.Global,
  );
}

export function readAutocompleteEnabled(): boolean {
  return userSetting<unknown>('autocomplete.enabled', false) === true;
}

export async function writePlanModel(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('planModel', value, vscode.ConfigurationTarget.Global);
}

/** Whether `~/.sovran/config.yaml` is used (and kept in sync with Settings) when it exists. */
export function readConfigFileEnabled(): boolean {
  return userSetting('configFile.enabled', true);
}

export async function writeConfigFileEnabled(value: boolean): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('configFile.enabled', value ? undefined : false, vscode.ConfigurationTarget.Global);
}

/** The model that names chats, as providerId/modelId. Empty means the chat's own model. */
export function readTitleModel(): string {
  return userSetting('sessions.titleModel', '');
}

export async function writeTitleModel(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('sessions.titleModel', value || undefined, vscode.ConfigurationTarget.Global);
}

/**
 * The approval mode a window starts in. `sovran.approvals.mode` replaces the older `sovran.approvals.fileEdits`
 * (`auto` there meant "apply edits without asking", which is now the `edits` mode); the old key is still honoured
 * when the new one has not been set.
 */
export function readDefaultApprovalMode(): ApprovalMode {
  const inspected = vscode.workspace.getConfiguration(SECTION).inspect<string>('approvals.mode');
  const value = inspected?.globalValue;
  if (value === 'ask' || value === 'edits' || value === 'auto') return value;
  return userSetting<string>('approvals.fileEdits', 'ask') === 'auto' ? 'edits' : 'ask';
}

export interface HostSettings {
  agent: AgentSettings;
  includeActiveEditor: boolean;
  projectInstructions: boolean;
  /** The user's instructions for every chat, at most CUSTOM_INSTRUCTIONS_MAX characters. */
  customInstructions: string;
  persistSessions: boolean;
  openDiffOnProposal: boolean;
  mirrorToTerminal: boolean;
  /** Remove credential-like variables from the environment of agent commands. */
  hideSecretVariables: boolean;
  autoCompact: boolean;
  /** Name new chats with the model (an extra short request) instead of the first words of the first message. */
  generateTitles: boolean;
}

/** Malformed user values never become a workspace override or crash the settings reader. */
function readToolNames(key: string): string[] {
  const raw = userSetting<unknown>(key, []);
  return Array.isArray(raw)
    ? [
        ...new Set(
          raw.filter(
            (name): name is string => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name),
          ),
        ),
      ]
    : [];
}

/** Like AGENTS.md: instructions sent with every request stay short. */
const CUSTOM_INSTRUCTIONS_MAX = 8000;

function readCustomInstructions(): string {
  const raw = userSetting<unknown>('agent.customInstructions', '');
  return typeof raw === 'string' ? raw.trim().slice(0, CUSTOM_INSTRUCTIONS_MAX) : '';
}

/** Malformed entries are skipped; the user scope only, so a workspace can neither add nor remove guardrails. */
function readAlwaysAskCommands(): AlwaysAskCommand[] {
  const raw = userSetting<unknown>('approvals.alwaysAskCommands', []);
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return [];
      const { command, reason } = entry as { command?: unknown; reason?: unknown };
      if (typeof command !== 'string') return [];
      const words = command.trim().replace(/\s+/g, ' ');
      if (!words || words.length > ALWAYS_ASK_LIMITS.commandChars) return [];
      return [{
        command: words,
        ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, ALWAYS_ASK_LIMITS.reasonChars) } : {}),
      }];
    })
    .slice(0, ALWAYS_ASK_LIMITS.entries);
}

export function readSettings(): HostSettings {
  const protectedPaths = userSetting<string[]>('security.protectedPaths', []).filter((p) => typeof p === 'string');
  return {
    agent: {
      maxIterations: Math.min(200, Math.max(1, setting('agent.maxIterations', DEFAULT_MAX_ITERATIONS))),
      policy: {
        approvalMode: readDefaultApprovalMode(),
        disabledTools: readToolNames('tools.disabled'),
        forceAskTools: readToolNames('tools.forceAsk'),
        allowedCommands: userSetting<string[]>('approvals.allowedCommands', []).filter(
          (c) => typeof c === 'string',
        ),
        allowReadOnlyCommands: userSetting('approvals.allowReadOnlyCommands', true),
        alwaysAskCommands: readAlwaysAskCommands(),
        protectedPaths,
      },
      tools: {
        terminalTimeoutMs: Math.max(5, userSetting('terminal.timeoutSeconds', 120)) * 1000,
        maxToolResultChars: Math.min(
          200_000,
          Math.max(2000, setting('context.maxToolResultChars', DEFAULT_MAX_TOOL_RESULT_CHARS)),
        ),
        protectedPaths,
      },
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
      defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      compactAt: Math.min(95, Math.max(50, setting('context.compactAtPercent', DEFAULT_COMPACT_AT * 100))) / 100,
      toolLoading: userSetting<string>('tools.loading', 'auto') === 'all' ? 'all' : 'auto',
      adaptive: {
        maxIterations: !isSet('agent.maxIterations'),
        maxToolResultChars: !isSet('context.maxToolResultChars'),
      },
    },
    includeActiveEditor: setting('context.includeActiveEditor', true),
    projectInstructions: setting('context.projectInstructions', true),
    // User scope only: a cloned repository must not add instructions through `.vscode/settings.json` (AGENTS.md is
    // the project's channel, and it is shown as such).
    customInstructions: readCustomInstructions(),
    persistSessions: setting('sessions.persist', true),
    openDiffOnProposal: setting('diff.openOnProposal', true),
    // User scope only: a workspace must not decide whether commands open a terminal. Off by default, because every
    // command and its output are already shown in the chat.
    mirrorToTerminal: userSetting('terminal.mirrorToTerminal', false),
    // User scope only: a workspace must not decide which credentials its commands can read.
    hideSecretVariables: userSetting<unknown>('terminal.hideSecretVariables', false) === true,
    autoCompact: setting('context.autoCompact', true),
    // User scope only: it decides whether the first message goes out in an extra request.
    generateTitles: userSetting('sessions.generateTitles', true),
  };
}

/** Keys that may be overridden per workspace; the others are user-scope only and ignore workspace values. */
const WORKSPACE_OVERRIDABLE: readonly SettingKey[] = [
  'agent.maxIterations',
  'diff.openOnProposal',
  'context.includeActiveEditor',
  'context.autoCompact',
  'context.compactAtPercent',
  'context.projectInstructions',
  'context.maxToolResultChars',
  'sessions.persist',
];

/** Snapshot for the Settings view. Values are the effective ones Sovran uses. */
export function readSettingsView(s: HostSettings = readSettings()): SettingsView {
  const config = vscode.workspace.getConfiguration(SECTION);
  const overridden = WORKSPACE_OVERRIDABLE.filter((key) => {
    const i = config.inspect(key);
    return i?.workspaceValue !== undefined || i?.workspaceFolderValue !== undefined;
  });
  return {
    autocompleteEnabled: readAutocompleteEnabled(),
    defaultApprovalMode: s.agent.policy.approvalMode,
    allowedCommands: [...s.agent.policy.allowedCommands],
    allowReadOnlyCommands: s.agent.policy.allowReadOnlyCommands === true,
    alwaysAskCommands: (s.agent.policy.alwaysAskCommands ?? []).map((c) => ({ ...c })),
    disabledTools: [...(s.agent.policy.disabledTools ?? [])],
    forceAskTools: [...(s.agent.policy.forceAskTools ?? [])],
    protectedPaths: [...s.agent.policy.protectedPaths],
    defaultProtectedPaths: config.inspect<string[]>('security.protectedPaths')?.defaultValue ?? [],
    maxIterations: s.agent.maxIterations,
    terminalTimeoutSeconds: Math.round(s.agent.tools.terminalTimeoutMs / 1000),
    mirrorToTerminal: s.mirrorToTerminal,
    openDiffOnProposal: s.openDiffOnProposal,
    includeActiveEditor: s.includeActiveEditor,
    autoCompact: s.autoCompact,
    compactAtPercent: Math.round((s.agent.compactAt ?? DEFAULT_COMPACT_AT) * 100),
    projectInstructions: s.projectInstructions,
    maxToolResultChars: s.agent.tools.maxToolResultChars,
    persistSessions: s.persistSessions,
    generateTitles: s.generateTitles,
    toolLoading: s.agent.toolLoading ?? 'auto',
    overriddenByWorkspace: overridden,
  };
}

/**
 * Writes one validated setting to the user (global) scope. A value equal to the default removes the user entry
 * instead, so settings.json stays minimal and future changes to the defaults (e.g. new protected paths) still apply.
 */
export async function writeSetting(update: SettingUpdate): Promise<void> {
  if (update.key === 'tools.disabled' || update.key === 'tools.forceAsk') {
    return queueNativeToolWrite(() => writeUserSetting(update));
  }
  return writeUserSetting(update);
}

async function writeUserSetting(update: SettingUpdate): Promise<void> {
  const config = vscode.workspace.getConfiguration(SECTION);
  const isDefault =
    !ADAPTIVE_KEYS.includes(update.key) &&
    JSON.stringify(config.inspect(update.key)?.defaultValue) === JSON.stringify(update.value);
  await config.update(update.key, isDefault ? undefined : update.value, vscode.ConfigurationTarget.Global);
  // The new key supersedes the legacy one; clear it so the two can never disagree.
  if (update.key === 'approvals.mode' && config.inspect('approvals.fileEdits')?.globalValue !== undefined) {
    await config.update('approvals.fileEdits', undefined, vscode.ConfigurationTarget.Global);
  }
}

let nativeToolWrites = Promise.resolve();

function queueNativeToolWrite(write: () => Promise<void>): Promise<void> {
  const result = nativeToolWrites.then(write);
  nativeToolWrites = result.catch(() => {});
  return result;
}

/** Apply a single checkbox or list edit to the current user setting, including edits awaiting a webview patch. */
export function writeNativeToolOverride(key: NativeToolSetting, name: string, included: boolean): Promise<void> {
  return queueNativeToolWrite(async () => {
    const current = readToolNames(key);
    if (current.includes(name) === included) return;
    if (included && current.length >= 200) throw new Error('A native tool override list can contain up to 200 names.');
    await writeUserSetting({
      key,
      value: included ? [...current, name] : current.filter((item) => item !== name),
    });
  });
}

export async function addAllowedCommand(entry: string): Promise<void> {
  const current = userSetting<string[]>('approvals.allowedCommands', []).filter((c) => typeof c === 'string');
  if (current.includes(entry)) return;
  await vscode.workspace.getConfiguration(SECTION).update('approvals.allowedCommands', [...current, entry], vscode.ConfigurationTarget.Global);
}

export const affectsSovran = (e: vscode.ConfigurationChangeEvent) => e.affectsConfiguration(SECTION);
