import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type {
  McpAuth,
  McpServerInput,
  McpServerView,
  McpToolPolicy,
  McpToolView,
} from '../../../src/shared/protocol';
import {
  ENV_NAME_PATTERN,
  HEADER_NAME_PATTERN,
  isHttpUrl,
  MCP_MESSAGES,
  MCP_TIMEOUT_SECONDS,
  transportProblems,
} from '../../../src/core/mcp/rules';
import { parseMcpSnippet, type McpDraft } from '../../../src/shared/mcpImport';
import {
  BROWSER_CONNECTIONS,
  DEFAULT_CDP_ENDPOINT,
  INTEGRATION_CATEGORIES,
  INTEGRATIONS,
  integration,
  integrationMigrationProblem,
  type IntegrationCategory,
  type IntegrationId,
  integrationProfileLabel,
  integrationProfileRequiresApproval,
  localCdpPort,
  normalizeCdpEndpoint,
  outdatedIntegration,
  PLAYWRIGHT_BROWSERS,
  PLAYWRIGHT_BROWSER_NAMES,
  supportsBrowserConnection,
  type BrowserConnection,
  type IntegrationDefinition,
  type IntegrationProfile,
  type InstallationState,
  type ManagedIntegration,
  type PlaywrightBrowser,
} from '../../../src/core/mcp/catalog';
import { integrationLegal, MCP_DATA_DISCLOSURE } from '../../../src/core/mcp/legal';
import { sendsKeyInsecurely } from '../../../src/shared/endpoints';
import { useStore } from '../state/store';
import { post } from '../vscode';
import { Button, Icon } from './primitives';
import { SettingsDisclosure } from './SettingsDisclosure';

/*
 * The MCP area of Settings: the servers the user connected, how each is doing, and what each of its tools may do.
 * Everything here writes user settings through the host; tokens go the other way only (webview → host → Secret
 * Storage), so the form never shows one back.
 */

// --------------------------------------------------------------------------------------------- helpers

const STATUS: Record<McpServerView['status'], { label: string; dot: string }> = {
  connected: { label: 'Connected', dot: 'ok' },
  starting: { label: 'Connecting…', dot: 'busy' },
  reconnecting: { label: 'Reconnecting…', dot: 'busy' },
  error: { label: 'Connection failed', dot: 'error' },
  stopped: { label: 'Disconnected', dot: 'off' },
  disabled: { label: 'Configured', dot: 'off' },
};

const HINT_LABEL: Record<McpToolView['hints'][number], { label: string; title: string; tone?: 'warn' }> = {
  'read-only': {
    label: 'read-only',
    title: 'The server says this tool only reads data. It still asks unless you allow it.',
  },
  destructive: {
    label: 'can change data',
    title: 'The server says this tool can change or delete data.',
    tone: 'warn',
  },
  'managed-write': {
    label: 'can change data',
    title: 'Sovran classifies this reviewed tool as a write. Every use requires approval.',
    tone: 'warn',
  },
  'open-world': {
    label: 'external',
    title: 'The server says this tool reaches services outside your machine.',
  },
};

const POLICIES: ReadonlyArray<{ value: McpToolPolicy; label: string; title: string }> = [
  { value: 'off', label: 'Off', title: 'Never offered to the model' },
  { value: 'ask', label: 'Ask', title: 'Asks before every use' },
  { value: 'allow', label: 'Allow', title: 'Runs without asking' },
];

/** The command line or URL, as the user would type it. */
function summary(s: Pick<McpServerView, 'transport' | 'command' | 'args' | 'url'>): string {
  if (s.transport === 'http') return s.url ?? '';
  const quote = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  return [s.command ?? '', ...(s.args ?? []).map(quote)].join(' ');
}

/** "KEY=value" (environment) or "Name: value" (headers), one per line. */
function parsePairs(
  text: string,
  separator: '=' | ':',
  pattern: RegExp,
  message: string,
): { value: Record<string, string>; error: string } {
  const value: Record<string, string> = {};
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf(separator);
    const key = at === -1 ? line : line.slice(0, at).trim();
    if (at === -1)
      return { value, error: `Line ${i + 1}: write ${separator === '=' ? 'NAME=value' : 'Name: value'}.` };
    if (!pattern.test(key)) return { value, error: `Line ${i + 1}: ${message}` };
    value[key] = line.slice(at + 1).trim();
  }
  return { value, error: '' };
}

const pairsText = (pairs: Record<string, string> | undefined, separator: string) =>
  Object.entries(pairs ?? {})
    .map(([k, v]) => `${k}${separator}${v}`)
    .join('\n');

// --------------------------------------------------------------------------------------------- tools

function PolicyChoice({ server, tool }: { server: McpServerView; tool: McpToolView }) {
  const label = `${tool.title ?? tool.name}: when the agent uses it`;
  const policies = tool.requiresApproval ? POLICIES.filter((policy) => policy.value !== 'allow') : POLICIES;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = policies.findIndex((p) => p.value === tool.policy);
    const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const p = policies[(next + policies.length) % policies.length]!;
    post({ type: 'setMcpToolPolicy', id: server.id, tool: tool.name, policy: p.value });
    (e.currentTarget.querySelector(`[data-value="${p.value}"]`) as HTMLButtonElement | null)?.focus();
  };
  return (
    <div className="sv-segment sv-mcp-policy" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {policies.map((p) => (
        <button
          key={p.value}
          type="button"
          role="radio"
          data-value={p.value}
          aria-checked={tool.policy === p.value}
          tabIndex={tool.policy === p.value ? 0 : -1}
          title={p.title}
          onClick={() => post({ type: 'setMcpToolPolicy', id: server.id, tool: tool.name, policy: p.value })}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}

function ToolList({ server }: { server: McpServerView }) {
  const reads = server.tools.filter((t) => t.policy === 'ask' && t.knownRead);
  const offered = server.tools.filter((t) => t.policy !== 'off').length;
  const allowed = server.tools.filter((t) => t.policy === 'allow').length;
  const status = [`${offered} enabled`, ...(allowed ? [`${allowed} without asking`] : [])].join(' · ');
  return (
    <SettingsDisclosure title="Tool permissions" status={status}>
      <p className="sv-field__help">
        Ask requires approval for each use. Allow lets the tool run without asking in Act mode.
      </p>
      {reads.length ? (
        <div className="sv-approval__actions">
          <Button
            icon="eye"
            title={`${reads.map((t) => t.name).join(', ')}. The list is Sovran's, not the server's.`}
            onClick={() => post({ type: 'allowMcpReadTools', id: server.id })}
          >
            Allow all read-only tools ({reads.length})
          </Button>
        </div>
      ) : null}
      <ul className="sv-mcp-tools__list" aria-label={`Tools of ${server.name}`}>
        {server.tools.map((t) => (
          <li key={t.name} className="sv-mcp-tool" data-policy={t.policy}>
            <div className="sv-mcp-tool__head">
              <code className="sv-mcp-tool__name" title={t.modelName}>
                {t.name}
              </code>
              {t.hints.map((h) => (
                <span
                  key={h}
                  className={`sv-badge${HINT_LABEL[h].tone ? ' sv-badge--warn' : ''}`}
                  title={HINT_LABEL[h].title}
                >
                  {HINT_LABEL[h].label}
                </span>
              ))}
              <PolicyChoice server={server} tool={t} />
            </div>
            {t.title || t.description ? (
              <p className="sv-mcp-tool__description" title={t.description}>
                {t.title && t.title !== t.name ? <strong>{t.title}. </strong> : null}
                {t.description}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsDisclosure>
  );
}

// --------------------------------------------------------------------------------------------- server card

const BROWSER_CONNECTION_LABELS: Record<BrowserConnection, string> = {
  isolated: 'Isolated sandbox (default)',
  cdp: 'Connect via debugging port',
  'no-sandbox': 'Launch without sandbox',
  'auto-connect': 'Use running Chrome profile',
};
const BROWSER_TRUST_HELP =
  'Certificate trust depends on the selected browser and how the extension host is configured.';

function BrowserConnectionSettings({
  serverId,
  managed,
  currentEndpoint,
  dependenciesReady,
  enabled,
  active,
}: {
  serverId: string;
  managed: ManagedIntegration;
  currentEndpoint: string;
  dependenciesReady: boolean;
  enabled: boolean;
  active: boolean;
}) {
  const savedConnection = managed.browserConnection ?? 'isolated';
  const savedBrowser = managed.browser ?? 'chrome';
  const [connection, setConnection] = useState(savedConnection);
  const [browser, setBrowser] = useState(savedBrowser);
  const [endpoint, setEndpoint] = useState(currentEndpoint);
  const [error, setError] = useState('');
  const fieldId = useId();
  const browserId = useId();
  const endpointInput = useRef<HTMLInputElement>(null);
  const showBrowser =
    managed.id === 'playwright' && (connection === 'isolated' || connection === 'no-sandbox');
  const dirty =
    connection !== savedConnection ||
    (connection === 'cdp' && endpoint !== currentEndpoint) ||
    (showBrowser && browser !== savedBrowser);
  const localPort = localCdpPort(currentEndpoint);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enabled || !dirty) return;
    try {
      const normalized = connection === 'cdp' ? normalizeCdpEndpoint(endpoint) : undefined;
      if (normalized) setEndpoint(normalized);
      post({
        type: 'setMcpBrowserConnection',
        id: serverId,
        connection,
        ...(normalized ? { endpoint: normalized } : {}),
        ...(showBrowser && browser !== 'chrome' ? { browser } : {}),
      });
    } catch (problem) {
      setError((problem as Error).message);
      endpointInput.current?.focus();
    }
  }

  return (
    <form className="sv-field" aria-label="Browser settings" onSubmit={save} noValidate>
      <label className="sv-field">
        Browser connection mode
        <select
          name="browserConnection"
          value={connection}
          disabled={enabled}
          onChange={(event) => {
            setConnection(event.target.value as BrowserConnection);
            setError('');
          }}
        >
          {BROWSER_CONNECTIONS.filter(
            (mode) =>
              (mode !== 'auto-connect' || managed.id === 'devtools') &&
              (mode !== 'no-sandbox' || browser === 'chrome'),
          ).map((mode) => (
            <option key={mode} value={mode}>
              {mode === 'isolated' && browser !== 'chrome'
                ? 'Isolated browser (default)'
                : BROWSER_CONNECTION_LABELS[mode]}
            </option>
          ))}
        </select>
      </label>
      {showBrowser ? (
        <div className="sv-field">
          <label htmlFor={browserId} title={BROWSER_TRUST_HELP}>
            Browser
          </label>
          <select
            id={browserId}
            name="browser"
            aria-describedby={`${browserId}-help`}
            value={browser}
            disabled={enabled}
            onChange={(event) => {
              const next = event.target.value as PlaywrightBrowser;
              setBrowser(next);
              if (next !== 'chrome' && connection === 'no-sandbox') setConnection('isolated');
            }}
          >
            {PLAYWRIGHT_BROWSERS.map((value) => (
              <option key={value} value={value}>
                {PLAYWRIGHT_BROWSER_NAMES[value]}
                {value === 'chrome' ? ' (default)' : ''}
              </option>
            ))}
          </select>
          <p id={`${browserId}-help`} className="sv-field__help">
            {BROWSER_TRUST_HELP}
          </p>
        </div>
      ) : null}
      {connection === 'cdp' ? (
        <div className="sv-field">
          <label htmlFor={fieldId} className="sv-field">
            CDP endpoint
            <input
              id={fieldId}
              ref={endpointInput}
              name="cdpEndpoint"
              type="url"
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              required
              maxLength={1900}
              aria-invalid={!!error}
              aria-describedby={`${fieldId}-help${error ? ` ${fieldId}-error` : ''}`}
              value={endpoint}
              disabled={enabled}
              onChange={(event) => {
                setEndpoint(event.target.value);
                setError('');
              }}
            />
          </label>
          <p id={`${fieldId}-help`} className="sv-field__help">
            Enter a debugging origin reachable from the extension host, such as {DEFAULT_CDP_ENDPOINT}. The
            MCP can access open tabs and signed-in accounts.
          </p>
          {error ? (
            <p id={`${fieldId}-error`} className="sv-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : connection === 'auto-connect' ? (
        <p className="sv-field__help">
          In running Chrome 144 or later on the extension host, enable remote debugging at{' '}
          <code>chrome://inspect/#remote-debugging</code> and allow the incoming connection in Chrome.
        </p>
      ) : connection === 'no-sandbox' ? (
        <p className="sv-field__help">
          Use this for containers where Chrome cannot start with its process sandbox.
        </p>
      ) : null}
      {enabled ? (
        <p className="sv-field__help">Disconnect before changing browser settings.</p>
      ) : (
        <div className="sv-approval__actions">
          {dirty ? <Button type="submit">Save browser settings</Button> : null}
          {showBrowser && browser !== 'chrome' && !dirty && dependenciesReady ? (
            <Button
              type="button"
              disabled={!active}
              onClick={() => post({ type: 'installMcpPlaywrightBrowser', id: serverId })}
            >
              Install {PLAYWRIGHT_BROWSER_NAMES[browser]}
            </Button>
          ) : null}
          {connection === 'cdp' && !dirty && localPort ? (
            <Button
              type="button"
              disabled={!active}
              onClick={() => post({ type: 'launchMcpDebugChrome', id: serverId })}
            >
              Launch Chrome with debugging
            </Button>
          ) : null}
        </div>
      )}
    </form>
  );
}

function ServerCard({
  server: s,
  onEdit,
  active,
  installation,
  host,
}: {
  installation?: InstallationState;
  host?: string;
  server: McpServerView;
  onEdit: (opener: HTMLButtonElement) => void;
  active: boolean;
}) {
  const migration = integrationMigrationProblem(s.managed);
  const status = STATUS[s.status];
  const item = s.managed && integration(s.managed.id);
  const keyLabel = item?.id === 'context7' ? 'API key' : 'token';
  const needsToken = s.auth.type !== 'none' && !s.hasToken && item?.remote?.token !== 'optional';
  const busy = s.status === 'starting';
  const managed = s.managed;
  const localIntegration = !!item?.package;
  const outdated = outdatedIntegration(managed);
  const needsInstall = localIntegration && !outdated && installation?.status !== 'ready';
  const hasError = s.status === 'error';
  const configureToken = () => post({ type: 'setMcpToken', id: s.id });
  const restart = () => post({ type: 'restartMcpServer', id: s.id });
  const currentEndpoint =
    managed?.browserConnection === 'cdp'
      ? (managed.cdpEndpoint ?? managed.browserUrl ?? '')
      : DEFAULT_CDP_ENDPOINT;

  return (
    <section className="sv-integration" aria-label={s.name}>
      <div className="sv-integration__head">
        <div className="sv-integration__identity">
          <strong>{s.name}</strong>
          <span className="sv-integration__status" role="status">
            <span className="sv-mcp-dot" data-state={status.dot} aria-hidden="true" />
            {status.label}
          </span>
        </div>
        <Button
          disabled={!!migration || (!s.enabled && (!active || needsToken || needsInstall || !!outdated))}
          onClick={() => post({ type: 'setMcpServerEnabled', id: s.id, enabled: !s.enabled })}
        >
          {s.enabled ? 'Disconnect' : 'Connect'}
        </Button>
      </div>
      <p className="sv-field__help">
        {s.transport === 'http' ? 'Remote' : 'Local'}
        {installation?.status === 'ready' ? ' · Dependencies installed' : ''}
        {item ? ` · ${item.description}` : ''}
      </p>
      {outdated && item ? (
        <div className="sv-field" role="group" aria-label={`Update ${s.name}`}>
          <p className="sv-field__note">
            Sovran now uses version {item.version}; this connection has {outdated}. Its settings and tool permissions stay.
          </p>
          <div className="sv-approval__actions">
            <Button
              variant="primary"
              disabled={!active || installation?.status === 'installing'}
              onClick={() => post({ type: 'updateMcpIntegration', id: s.id })}
            >
              {installation?.status === 'installing' ? 'Updating…' : 'Update'}
            </Button>
          </div>
        </div>
      ) : null}
      {hasError && s.error && !outdated ? (
        <p className="sv-field__error" role="alert">
          {s.error}
        </p>
      ) : null}
      {s.status === 'reconnecting' ? (
        <p className="sv-field__help">{s.error ? `${s.error} ` : ''}Sovran is connecting it again.</p>
      ) : null}
      {installation?.error ? (
        <p className="sv-field__error" role="alert">
          {installation.error}
        </p>
      ) : null}
      {s.insecure ? (
        <p className="sv-field__note">This server sends its token over unencrypted HTTP.</p>
      ) : null}
      {managed && supportsBrowserConnection(managed) ? (
        <BrowserConnectionSettings
          key={`${managed.browserConnection ?? 'isolated'}:${currentEndpoint}:${managed.browser ?? 'chrome'}`}
          serverId={s.id}
          managed={managed}
          currentEndpoint={currentEndpoint}
          dependenciesReady={!needsInstall}
          enabled={s.enabled}
          active={active}
        />
      ) : null}
      {migration && managed && managed.id !== 'sentry' ? (
        <Button
          onClick={() =>
            post({
              type: 'addMcpIntegration',
              integration: managed.id as Exclude<IntegrationId, 'sentry'>,
              profile: managed.profile,
            })
          }
        >
          Configure remote replacement
        </Button>
      ) : null}
      {!migration &&
      (needsToken || needsInstall || (hasError && !outdated) || (item?.remote?.token === 'optional' && !s.hasToken)) ? (
        <div className="sv-approval__actions">
          {needsToken || (item?.remote?.token === 'optional' && !s.hasToken) ? (
            <Button icon="key" onClick={configureToken}>
              {keyLabel === 'API key'
                ? 'Set API key (optional)'
                : item?.remote?.token === 'optional'
                  ? 'Set token (optional)'
                  : 'Set token'}
            </Button>
          ) : null}
          {localIntegration && needsInstall && managed ? (
            <Button
              disabled={!active || s.enabled || installation?.status === 'installing'}
              onClick={() => {
                if (managed.id !== 'sentry') post({ type: 'installMcpIntegration', integration: managed.id });
              }}
            >
              {installation?.status === 'installing' ? 'Installing…' : 'Install dependencies'}
            </Button>
          ) : null}
          {hasError && !outdated ? (
            <>
              <Button icon="debug-restart" disabled={!active} onClick={restart}>
                Try again
              </Button>
              <Button variant="ghost" icon="output" onClick={() => post({ type: 'showLogs' })}>
                Show logs
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {s.status === 'connected' ? (
        s.tools.length ? (
          <ToolList server={s} />
        ) : (
          <span className="sv-field__help">This server offers no tools.</span>
        )
      ) : null}
      <SettingsDisclosure title="Advanced settings">
        {managed ? <IntegrationLegalDetails id={managed.id} /> : null}
        <div className="sv-field">
          <div className="sv-field__help">
            {s.transport === 'http' ? 'Remote server' : 'Local server'}
            {s.server ? ` · ${s.server.name} ${s.server.version}` : ''}
          </div>
          <code className="sv-integration__endpoint">
            {item?.package ? `${item.package}@${managed!.version}` : summary(s)}
          </code>
          {managed ? (
            <div className="sv-field__help">
              {item?.id !== 'context7'
                ? integrationProfileLabel(managed.id, managed.profile)
                : item.requirements}
              {managed.browserProfile ? ` (${managed.browserProfile})` : ''} · {host ?? 'Extension host'}
            </div>
          ) : null}
        </div>
        <div className="sv-approval__actions">
          <Button icon="edit" onClick={(event) => onEdit(event.currentTarget)}>
            {managed ? 'Edit as custom' : 'Edit'} <span className="sv-visually-hidden">{s.name}</span>
          </Button>
          {!migration && s.auth.type !== 'none' && s.hasToken ? (
            <Button variant="ghost" icon="key" onClick={configureToken}>
              Replace {keyLabel}
            </Button>
          ) : null}
          {s.enabled && active && !hasError ? (
            <Button variant="ghost" icon="debug-restart" disabled={busy} onClick={restart}>
              Restart
            </Button>
          ) : null}
          <Button variant="danger" icon="trash" onClick={() => post({ type: 'deleteMcpServer', id: s.id })}>
            Remove <span className="sv-visually-hidden">{s.name}</span>
          </Button>
        </div>
      </SettingsDisclosure>
    </section>
  );
}

// --------------------------------------------------------------------------------------------- form

type TokenPlace = McpAuth['type'];

interface FormValues {
  id?: string;
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  tokenPlace: TokenPlace;
  tokenName: string;
  token: string;
  timeout: string;
}

function valuesOf(s: Partial<McpServerView> | Omit<McpDraft, 'notes'>): FormValues {
  const auth = s.auth ?? { type: 'none' };
  return {
    id: 'id' in s ? s.id : undefined,
    name: s.name ?? '',
    transport: s.transport ?? 'stdio',
    command: s.command ?? '',
    args: (s.args ?? []).join('\n'),
    env: pairsText(s.env, '='),
    cwd: s.cwd ?? '',
    url: s.url ?? '',
    headers: pairsText(s.headers, ': '),
    tokenPlace: auth.type,
    tokenName: auth.type === 'header' ? auth.headerName : auth.type === 'env' ? auth.envName : '',
    token: 'token' in s && s.token ? s.token : '',
    timeout:
      'timeoutSeconds' in s && s.timeoutSeconds && s.timeoutSeconds !== MCP_TIMEOUT_SECONDS.default
        ? String(s.timeoutSeconds)
        : '',
  };
}

/** The form's values as the message the host takes, or the first problem per field. */
function check(v: FormValues): {
  input?: McpServerInput;
  errors: Partial<
    Record<'name' | 'command' | 'url' | 'env' | 'headers' | 'tokenName' | 'timeout' | 'form', string>
  >;
} {
  const errors: ReturnType<typeof check>['errors'] = {};
  const local = v.transport === 'stdio';
  if (!v.name.trim()) errors.name = 'Give this server a name.';
  if (local && !v.command.trim())
    errors.command = 'Enter the command that starts the server, for example npx.';
  if (!local && !isHttpUrl(v.url)) errors.url = MCP_MESSAGES.url;
  const env = parsePairs(v.env, '=', ENV_NAME_PATTERN, MCP_MESSAGES.envName);
  if (local && env.error) errors.env = env.error;
  const headers = parsePairs(v.headers, ':', HEADER_NAME_PATTERN, MCP_MESSAGES.headerName);
  if (!local && headers.error) errors.headers = headers.error;
  const needsName = v.tokenPlace === 'header' || v.tokenPlace === 'env';
  if (
    needsName &&
    !(v.tokenPlace === 'env' ? ENV_NAME_PATTERN : HEADER_NAME_PATTERN).test(v.tokenName.trim())
  ) {
    errors.tokenName = v.tokenPlace === 'env' ? MCP_MESSAGES.envName : MCP_MESSAGES.headerName;
  }
  const timeout = v.timeout ? Number(v.timeout) : undefined;
  if (
    timeout !== undefined &&
    (!Number.isInteger(timeout) || timeout < MCP_TIMEOUT_SECONDS.min || timeout > MCP_TIMEOUT_SECONDS.max)
  ) {
    errors.timeout = `Enter a number of seconds from ${MCP_TIMEOUT_SECONDS.min} to ${MCP_TIMEOUT_SECONDS.max}.`;
  }
  if (Object.keys(errors).length) return { errors };

  const auth: McpAuth =
    v.tokenPlace === 'header'
      ? { type: 'header', headerName: v.tokenName.trim() }
      : v.tokenPlace === 'env'
        ? { type: 'env', envName: v.tokenName.trim() }
        : { type: v.tokenPlace };
  const args = v.args.split(/\r?\n/).filter((a) => a.trim());
  const input: McpServerInput = {
    ...(v.id ? { id: v.id } : {}),
    name: v.name.trim(),
    transport: v.transport,
    ...(local
      ? {
          command: v.command.trim(),
          ...(args.length ? { args } : {}),
          ...(Object.keys(env.value).length ? { env: env.value } : {}),
          ...(v.cwd.trim() ? { cwd: v.cwd.trim() } : {}),
        }
      : { url: v.url.trim(), ...(Object.keys(headers.value).length ? { headers: headers.value } : {}) }),
    auth,
    ...(timeout ? { timeoutSeconds: timeout } : {}),
    ...(auth.type !== 'none' && v.token.trim() ? { token: v.token.trim() } : {}),
  };
  const problem = transportProblems(input)[0];
  return problem ? { errors: { form: problem } } : { input, errors };
}

function ImportSnippet({ onDraft }: { onDraft: (draft: McpDraft) => void }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<ReturnType<typeof parseMcpSnippet> | null>(null);
  const id = useId();
  const drafts = result && 'drafts' in result ? result.drafts : [];
  return (
    <details className="sv-mcp-import">
      <summary>
        <Icon name="clippy" />
        Paste the JSON from the server's README
      </summary>
      <div className="sv-field">
        <label htmlFor={id} className="sv-sr-only">
          JSON snippet
        </label>
        <textarea
          id={id}
          className="sv-textarea sv-textarea--code"
          rows={6}
          spellCheck={false}
          value={text}
          placeholder={
            '{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "…"] }\n  }\n}'
          }
          onChange={(e) => {
            setText(e.target.value);
            setResult(null);
          }}
        />
        <span className="sv-field__help">
          The Claude Desktop, Cursor, Cline and VS Code formats all work. Tokens in it move to Secret Storage.
        </span>
        <div className="sv-approval__actions">
          <Button
            icon="arrow-down"
            disabled={!text.trim()}
            onClick={() => {
              const r = parseMcpSnippet(text);
              setResult(r);
              if ('drafts' in r && r.drafts.length === 1) onDraft(r.drafts[0]!);
            }}
          >
            Fill in the form
          </Button>
        </div>
        {result && 'error' in result ? (
          <span className="sv-field__error" role="alert">
            {result.error}
          </span>
        ) : null}
        {drafts.length > 1 ? (
          <div className="sv-discovered" role="group" aria-label="Servers in the snippet">
            <span className="sv-field__help">
              The snippet has {drafts.length} servers. Pick one; paste again for the others.
            </span>
            {drafts.map((d) => (
              <button key={d.name} type="button" className="sv-chip" onClick={() => onDraft(d)}>
                <Icon name={d.transport === 'http' ? 'globe' : 'terminal'} />
                <span>{d.name}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function ServerForm({
  initial,
  hasToken,
  onDone,
}: {
  initial: FormValues;
  hasToken: boolean;
  onDone: (saved?: boolean) => void;
}) {
  const [v, setV] = useState(initial);
  const [notes, setNotes] = useState<string[]>([]);
  const [touched, setTouched] = useState(false);
  const set = (patch: Partial<FormValues>) => setV((x) => ({ ...x, ...patch }));
  const { input, errors } = check(v);
  const shown = touched ? errors : {};
  const local = v.transport === 'stdio';
  // The places a token can go depend on the transport; switching keeps a choice that still fits.
  const places: Array<[TokenPlace, string]> = local
    ? [
        ['none', 'None'],
        ['env', 'Environment variable'],
      ]
    : [
        ['none', 'None'],
        ['bearer', 'Bearer token'],
        ['header', 'Custom header'],
      ];
  const setTransport = (transport: 'stdio' | 'http') => {
    const fits =
      transport === 'stdio' ? v.tokenPlace === 'env' || v.tokenPlace === 'none' : v.tokenPlace !== 'env';
    set({ transport, ...(fits ? {} : { tokenPlace: 'none' as const, tokenName: '' }) });
  };
  const insecure =
    !local &&
    isHttpUrl(v.url) &&
    sendsKeyInsecurely(v.url.trim(), v.tokenPlace === 'env' ? 'none' : v.tokenPlace);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!input) return;
    post({ type: 'saveMcpServer', server: input });
    onDone(true);
  };

  return (
    <form
      className="sv-form sv-card sv-mcp-form"
      onSubmit={submit}
      noValidate
      aria-label={v.id ? `Edit ${initial.name}` : 'Add MCP server'}
    >
      <div className="sv-card__head">
        <Icon name="mcp" />
        <span className="sv-card__title">{v.id ? `Edit ${initial.name}` : 'New MCP server'}</span>
      </div>
      {!v.id ? (
        <ImportSnippet
          onDraft={(d) => {
            setV({ ...valuesOf(d), id: undefined });
            setNotes(d.notes);
            setTouched(false);
          }}
        />
      ) : null}
      {notes.length ? (
        <ul className="sv-mcp-notes" aria-label="What the import changed">
          {notes.map((n) => (
            <li key={n}>
              <Icon name="info" />
              {n}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="sv-field">
        <label htmlFor="sv-mcp-name">Name</label>
        <input
          id="sv-mcp-name"
          value={v.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="GitHub"
          autoFocus
          aria-invalid={!!shown.name}
        />
        {shown.name ? <span className="sv-field__error">{shown.name}</span> : null}
      </div>
      <div className="sv-field">
        <fieldset>
          <legend>Where it runs</legend>
          <div className="sv-segment sv-segment--block" role="radiogroup" aria-label="Where it runs">
            <button type="button" role="radio" aria-checked={local} onClick={() => setTransport('stdio')}>
              <Icon name="terminal" /> Local command
            </button>
            <button type="button" role="radio" aria-checked={!local} onClick={() => setTransport('http')}>
              <Icon name="globe" /> Remote URL
            </button>
          </div>
        </fieldset>
        <span className="sv-field__help">
          {local
            ? 'Sovran starts the program and talks to it over stdin and stdout.'
            : 'Sovran connects to the server over Streamable HTTP.'}
        </span>
      </div>

      {local ? (
        <>
          <div className="sv-field">
            <label htmlFor="sv-mcp-command">Command</label>
            <input
              id="sv-mcp-command"
              value={v.command}
              onChange={(e) => set({ command: e.target.value })}
              placeholder="npx"
              spellCheck={false}
              aria-invalid={!!shown.command}
            />
            {shown.command ? (
              <span className="sv-field__error">{shown.command}</span>
            ) : (
              <span className="sv-field__help">
                The program only, for example npx, uvx, docker or a full path.
              </span>
            )}
          </div>
          <div className="sv-field">
            <label htmlFor="sv-mcp-args">Arguments</label>
            <textarea
              id="sv-mcp-args"
              className="sv-textarea sv-textarea--code"
              rows={3}
              value={v.args}
              onChange={(e) => set({ args: e.target.value })}
              placeholder={'-y\n@modelcontextprotocol/server-filesystem\n${workspaceFolder}'}
              spellCheck={false}
            />
            <span className="sv-field__help">
              One per line. {'${workspaceFolder}'}, {'${userHome}'} and {'${env:NAME}'} are filled in when the
              server starts.
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="sv-field">
            <label htmlFor="sv-mcp-url">URL</label>
            <input
              id="sv-mcp-url"
              value={v.url}
              onChange={(e) => set({ url: e.target.value })}
              placeholder="https://mcp.example.com/mcp"
              spellCheck={false}
              aria-invalid={!!shown.url}
            />
            {shown.url ? (
              <span className="sv-field__error">{shown.url}</span>
            ) : (
              <span className="sv-field__help">The server's MCP endpoint, often ending in /mcp.</span>
            )}
          </div>
        </>
      )}

      <div className="sv-field">
        <fieldset>
          <legend>Token</legend>
          <div className="sv-segment sv-segment--block" role="radiogroup" aria-label="Where the token goes">
            {places.map(([p, label]) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={v.tokenPlace === p}
                onClick={() => set({ tokenPlace: p })}
              >
                {label}
              </button>
            ))}
          </div>
        </fieldset>
        {v.tokenPlace === 'header' || v.tokenPlace === 'env' ? (
          <input
            aria-label={v.tokenPlace === 'env' ? 'Environment variable name' : 'Header name'}
            value={v.tokenName}
            onChange={(e) => set({ tokenName: e.target.value })}
            placeholder={v.tokenPlace === 'env' ? 'GITHUB_PERSONAL_ACCESS_TOKEN' : 'X-Api-Key'}
            spellCheck={false}
            aria-invalid={!!shown.tokenName}
          />
        ) : null}
        {shown.tokenName ? <span className="sv-field__error">{shown.tokenName}</span> : null}
        {v.tokenPlace !== 'none' ? (
          <input
            type="password"
            aria-label="Token"
            autoComplete="off"
            value={v.token}
            onChange={(e) => set({ token: e.target.value })}
            placeholder={hasToken ? 'Token stored for the current connection' : 'Paste the token'}
          />
        ) : null}
        <span className="sv-field__help">
          {v.tokenPlace === 'none'
            ? 'For servers that need no credentials.'
            : `${
                v.tokenPlace === 'bearer'
                  ? 'Sent as "Authorization: Bearer <token>".'
                  : v.tokenPlace === 'header'
                    ? `Sent in the ${v.tokenName.trim() || 'chosen'} header.`
                    : `Given to the server as ${v.tokenName.trim() || 'this variable'}.`
              } Kept in VS Code Secret Storage, never in settings.`}
        </span>
        {insecure ? (
          <span className="sv-field__note" role="note">
            This URL uses http, so the token would travel unencrypted. Use https for anything that is not on
            this machine.
          </span>
        ) : null}
      </div>
      <SettingsDisclosure
        title="Advanced connection settings"
        warning={!!(shown.env || shown.headers || shown.timeout)}
        description={shown.env || shown.headers || shown.timeout ? 'Review the connection fields' : undefined}
      >
        {local ? (
          <>
            <div className="sv-field">
              <label htmlFor="sv-mcp-env">Environment</label>
              <textarea
                id="sv-mcp-env"
                className="sv-textarea sv-textarea--code"
                rows={2}
                value={v.env}
                onChange={(e) => set({ env: e.target.value })}
                placeholder="LOG_LEVEL=info"
                spellCheck={false}
                aria-invalid={!!shown.env}
              />
              {shown.env ? (
                <span className="sv-field__error">{shown.env}</span>
              ) : (
                <span className="sv-field__help">
                  NAME=value, one per line. Saved in settings.json as plain text: put the token below instead.
                </span>
              )}
            </div>
            <div className="sv-field">
              <label htmlFor="sv-mcp-cwd">Working folder</label>
              <input
                id="sv-mcp-cwd"
                value={v.cwd}
                onChange={(e) => set({ cwd: e.target.value })}
                placeholder="The first workspace folder"
                spellCheck={false}
              />
            </div>
          </>
        ) : (
          <div className="sv-field">
            <label htmlFor="sv-mcp-headers">Headers</label>
            <textarea
              id="sv-mcp-headers"
              className="sv-textarea sv-textarea--code"
              rows={2}
              value={v.headers}
              onChange={(e) => set({ headers: e.target.value })}
              placeholder="X-Team: platform"
              spellCheck={false}
              aria-invalid={!!shown.headers}
            />
            {shown.headers ? (
              <span className="sv-field__error">{shown.headers}</span>
            ) : (
              <span className="sv-field__help">
                Name: value, one per line. Saved in settings.json as plain text: put the token below instead.
              </span>
            )}
          </div>
        )}
        <div className="sv-field">
          <label htmlFor="sv-mcp-timeout">Timeout (seconds)</label>
          <input
            id="sv-mcp-timeout"
            className="sv-number"
            inputMode="numeric"
            value={v.timeout}
            placeholder={String(MCP_TIMEOUT_SECONDS.default)}
            onChange={(e) => set({ timeout: e.target.value.replace(/\D/g, '') })}
            aria-invalid={!!shown.timeout}
          />
          {shown.timeout ? (
            <span className="sv-field__error">{shown.timeout}</span>
          ) : (
            <span className="sv-field__help">A request that sends nothing for this long is stopped.</span>
          )}
        </div>
      </SettingsDisclosure>
      {shown.form ? (
        <span className="sv-field__error" role="alert">
          {shown.form}
        </span>
      ) : null}
      <div className="sv-approval__actions">
        <Button type="submit" variant="primary">
          {v.id ? 'Save server' : 'Add server'}
        </Button>
        <Button variant="ghost" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

// --------------------------------------------------------------------------------------------- area

function IntegrationLegalDetails({ id }: { id: IntegrationId }) {
  const legal = integrationLegal(id);
  if (!legal) return null;
  return (
    <div className="sv-field">
      <p className="sv-field__help">
        {legal.license ? `Reference server license: ${legal.license.name}.` : 'Hosted service terms apply.'}
        {' Third-party integration; Sovran’s MIT license does not replace provider licenses or agreements.'}
      </p>
      <p className="sv-field__help">{legal.permissions}</p>
      <div className="sv-approval__actions">
        {legal.license ? (
          <Button variant="ghost" onClick={() => post({ type: 'openExternal', url: legal.license!.url })}>
            Server license
          </Button>
        ) : null}
        {legal.terms.map((term) => (
          <Button
            key={term.url}
            variant="ghost"
            onClick={() => post({ type: 'openExternal', url: term.url })}
          >
            {term.name}
          </Button>
        ))}
      </div>
    </div>
  );
}

function CatalogEntry({
  item,
  servers,
  installation,
  remoteHost,
  onDone,
}: {
  item: IntegrationDefinition;
  servers: McpServerView[];
  installation?: InstallationState;
  remoteHost?: boolean;
  onDone: () => void;
}) {
  const [profile, setProfile] = useState(item.defaultProfile);
  const server = servers.find((s) => s.status === 'connected') ?? servers[0];
  const status = server ? STATUS[server.status] : { label: 'Not configured', dot: 'off' };
  const add = () => {
    if (item.id === 'sentry') return;
    post({ type: 'addMcpIntegration', integration: item.id, profile });
    onDone();
  };
  return (
    <li className="sv-integration" aria-label={item.name}>
      <div className="sv-integration__head">
        <div className="sv-integration__identity">
          <strong>
            <Icon name={item.icon} /> {item.name}
          </strong>
          <span className="sv-integration__status">
            <span className="sv-mcp-dot" data-state={status.dot} aria-hidden="true" />
            {item.remote ? 'Remote' : 'Local'} · {status.label}
          </span>
        </div>
        <Button onClick={server ? onDone : add}>
          {server ? 'Manage' : 'Configure'} <span className="sv-visually-hidden">{item.name}</span>
        </Button>
      </div>
      <p>{item.description}</p>
      <p className="sv-field__help">
        {item.requirements}
        {item.package ? ' No account required.' : ''}
        {installation?.status === 'ready' ? ' Dependencies installed.' : ''}
      </p>
      <IntegrationLegalDetails id={item.id} />
      <SettingsDisclosure title="Advanced settings">
        {item.package ? (
          <code className="sv-integration__endpoint">
            {item.package}@{item.version}
          </code>
        ) : null}
        {item.profiles.length > 1 ? (
          <label className="sv-field">
            {item.remote ? 'Access mode' : 'Browser profile'}
            <select
              value={profile}
              onChange={(event) => setProfile(event.target.value as IntegrationProfile)}
            >
              {item.profiles.map((value) => (
                <option key={value} value={value} disabled={value === 'extension' && remoteHost}>
                  {integrationProfileLabel(item.id, value)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {profile === 'extension' ? (
          <p className="sv-field__help">
            Requires the Playwright companion extension and tab confirmation. Approved tabs can expose
            signed-in accounts.
          </p>
        ) : null}
        {integrationProfileRequiresApproval(item.id, profile) ? (
          <p className="sv-field__help">
            Each write requires approval. Limit credentials to the resources and permissions you need.
          </p>
        ) : profile === 'collaboration' ? (
          <p className="sv-field__help">
            Issue and pull request writes start on Ask. Limit your token to the repositories and permissions
            you need.
          </p>
        ) : null}
        {item.security ? <p className="sv-field__help">{item.security}</p> : null}
        <p className="sv-field__help">{MCP_DATA_DISCLOSURE}</p>
        <div className="sv-approval__actions">
          {server ? <Button onClick={add}>Configure another</Button> : null}
          <Button variant="ghost" onClick={() => post({ type: 'openExternal', url: item.documentation })}>
            Documentation
          </Button>
        </div>
      </SettingsDisclosure>
    </li>
  );
}

type Category = IntegrationCategory | 'custom';
const CATEGORIES = Object.entries({ ...INTEGRATION_CATEGORIES, custom: 'Custom servers' }) as Array<
  [Category, string]
>;
const categoryOf = (server: McpServerView): Category =>
  server.managed ? integration(server.managed.id).category : 'custom';

function IntegrationCatalog({ onDone }: { onDone: (category?: Category) => void }) {
  const {
    app: { mcp },
  } = useStore();
  const heading = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <section className="sv-field">
      <div className="sv-integration__head">
        <h3 ref={heading} tabIndex={-1}>
          MCP catalog
        </h3>
        <Button variant="ghost" icon="arrow-left" onClick={() => onDone()}>
          Back
        </Button>
      </div>
      <div role="group" aria-label="Integration catalog">
        {CATEGORIES.map(([category, label]) => {
          const items = INTEGRATIONS.filter((item) => item.category === category);
          return items.length ? (
            <SettingsDisclosure
              key={category}
              title={label}
              description={items.map((item) => item.name.replace(/ MCP$/, '')).join(', ')}
            >
              <ul className="sv-mcp-catalog" aria-label={label}>
                {items.map((item) => (
                  <CatalogEntry
                    key={item.id}
                    item={item}
                    servers={mcp.servers.filter((server) => server.managed?.id === item.id)}
                    installation={mcp.catalog?.entries.find((entry) => entry.id === item.id)}
                    remoteHost={mcp.catalog?.remote}
                    onDone={() => onDone(category)}
                  />
                ))}
              </ul>
            </SettingsDisclosure>
          ) : null;
        })}
      </div>
    </section>
  );
}

export function McpArea() {
  const {
    app: { mcp },
  } = useStore();
  const [editing, setEditing] = useState<{ key: string; values: FormValues; hasToken: boolean } | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [openCategories, setOpenCategories] = useState<Partial<Record<Category, boolean>>>({});
  const setCategory = (category: Category, open: boolean) =>
    setOpenCategories((current) => ({ ...current, [category]: open }));
  const list = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  const edit = (server: McpServerView, button: HTMLButtonElement) => {
    opener.current = button;
    setEditing({ key: server.id, values: valuesOf(server), hasToken: server.hasToken });
  };

  useLayoutEffect(() => {
    if (editing || browsing || !opener.current) return;
    const previous = opener.current;
    opener.current = null;
    previous.focus();
    if (document.activeElement !== previous) list.current?.querySelector('button')?.focus();
  }, [editing, browsing]);

  const installations = new Map(mcp.catalog?.entries.map((entry) => [entry.id, entry]));
  const connectedIn = (servers: McpServerView[]) =>
    servers.filter((server) => server.status === 'connected').length;
  const attentionIn = (servers: McpServerView[]) =>
    servers.filter(
      (server) =>
        server.status === 'error' ||
        server.insecure ||
        (server.enabled &&
          server.auth.type !== 'none' &&
          !server.hasToken &&
          (!server.managed || integration(server.managed.id).remote?.token !== 'optional')) ||
        (server.managed && installations.get(server.managed.id)?.error),
    ).length;
  const attention = attentionIn(mcp.servers);
  const status = !mcp.active
    ? 'Restricted Mode'
    : mcp.servers.length
      ? `${connectedIn(mcp.servers)} connected`
      : 'None configured';

  return (
    <SettingsDisclosure
      title="MCP integrations"
      status={status}
      description={
        mcp.active && attention
          ? `${attention} ${attention === 1 ? 'server needs' : 'servers need'} attention`
          : undefined
      }
      warning={!mcp.active || attention > 0}
    >
      {!mcp.active ? (
        <p className="sv-fineprint sv-mcp-restricted" role="note">
          <Icon name="shield" />
          <span>
            This workspace is in Restricted Mode, so MCP servers do not start. Trust the workspace to use
            their tools.
          </span>
        </p>
      ) : null}
      <div hidden={!!editing || browsing} ref={list}>
        <div className="sv-integration-list">
          <div className="sv-approval__actions">
            <Button
              icon="add"
              onClick={(event) => {
                opener.current = event.currentTarget;
                setBrowsing(true);
              }}
            >
              Browse Catalog
            </Button>
            <Button
              variant="ghost"
              onClick={(event) => {
                opener.current = event.currentTarget;
                setEditing({ key: 'new-custom', values: valuesOf({}), hasToken: false });
              }}
            >
              Custom MCP Server
            </Button>
          </div>
          <div>
            {CATEGORIES.map(([category, label]) => {
              const servers = mcp.servers.filter((server) => categoryOf(server) === category);
              if (!servers.length) return null;
              const problems = mcp.active ? attentionIn(servers) : 0;
              return (
                <SettingsDisclosure
                  key={category}
                  title={label}
                  status={`${connectedIn(servers)} of ${servers.length} connected`}
                  description={`${servers.map((server) => server.name).join(', ')}${
                    problems ? ` · ${problems} ${problems === 1 ? 'needs' : 'need'} attention` : ''
                  }`}
                  warning={problems > 0}
                  open={!!openCategories[category]}
                  onOpenChange={(open) => setCategory(category, open)}
                >
                  {servers.map((server) => (
                    <ServerCard
                      key={server.id}
                      server={server}
                      onEdit={(button) => edit(server, button)}
                      active={mcp.active}
                      host={mcp.catalog?.host}
                      installation={server.managed ? installations.get(server.managed.id) : undefined}
                    />
                  ))}
                </SettingsDisclosure>
              );
            })}
          </div>
        </div>
      </div>
      {browsing ? (
        <IntegrationCatalog
          onDone={(category) => {
            setBrowsing(false);
            // What was just configured is in sight, not behind a closed category.
            if (category) setCategory(category, true);
          }}
        />
      ) : null}
      {editing ? (
        <ServerForm
          key={editing.key}
          initial={editing.values}
          hasToken={editing.hasToken}
          onDone={(saved) => {
            setEditing(null);
            // Whatever this form saves is a custom server.
            if (saved) setCategory('custom', true);
          }}
        />
      ) : null}
    </SettingsDisclosure>
  );
}
