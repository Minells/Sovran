/** Reviewed optional integrations. This metadata never starts or installs a server. */
import type { McpAuth } from './rules';
import { KUBERNETES_TOOLS, kubernetesCallProblem } from './kubernetes';
import { integrationWriteTools, integrationWriteProblem, reviewedWriteDescription } from './writes';

export const INTEGRATION_IDS = [
  'playwright',
  'devtools',
  'github',
  'context7',
  'gitlab',
  'grafana',
  'terraform',
  'opensearch',
  'kubernetes',
] as const;
/** Retired IDs are accepted only to preserve and disable old user settings. */
export const MANAGED_INTEGRATION_IDS = [...INTEGRATION_IDS, 'sentry'] as const;
export type IntegrationId = (typeof MANAGED_INTEGRATION_IDS)[number];
export const INTEGRATION_PROFILES = [
  'isolated',
  'extension',
  'readonly',
  'collaboration',
  'developer',
  'registry',
  'hcp-readonly',
  'hcp-operations',
  'operations',
] as const;
export type IntegrationProfile = (typeof INTEGRATION_PROFILES)[number];
export const BROWSER_CONNECTIONS = ['isolated', 'cdp', 'no-sandbox', 'auto-connect'] as const;
export type BrowserConnection = (typeof BROWSER_CONNECTIONS)[number];
export const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';
export const PLAYWRIGHT_DOWNLOADABLE_BROWSERS = ['firefox', 'webkit'] as const;
export const PLAYWRIGHT_BROWSERS = ['chrome', ...PLAYWRIGHT_DOWNLOADABLE_BROWSERS] as const;
export type PlaywrightBrowser = (typeof PLAYWRIGHT_BROWSERS)[number];
export type DownloadablePlaywrightBrowser = (typeof PLAYWRIGHT_DOWNLOADABLE_BROWSERS)[number];
export const PLAYWRIGHT_BROWSER_NAMES: Record<PlaywrightBrowser, string> = {
  chrome: 'Google Chrome',
  firefox: 'Firefox',
  webkit: 'WebKit',
};

/** How Settings groups the catalog and the saved servers, in this order. Servers outside the catalog are custom. */
export const INTEGRATION_CATEGORIES = {
  code: 'Code hosting',
  browser: 'Browsers',
  docs: 'Documentation',
  infrastructure: 'Infrastructure',
  observability: 'Monitoring and search',
} as const;
export type IntegrationCategory = keyof typeof INTEGRATION_CATEGORIES;

export interface ManagedIntegration {
  id: IntegrationId;
  profile: IntegrationProfile;
  version: string;
  browserProfile?: string;
  browserConnection?: BrowserConnection;
  browser?: PlaywrightBrowser;
  cdpEndpoint?: string;
  browserUrl?: string;
  instanceUrl?: string;
  /** Kubernetes only: the file with the access, and the one context of it to use. */
  kubeconfig?: string;
  context?: string;
  /** Legacy local configuration only; never executed by current catalog entries. */
  executable?: string;
  /** External MCP endpoint, distinct from the service's API URL. */
  endpoint?: string;
}
export interface IntegrationDefinition {
  id: IntegrationId;
  category: IntegrationCategory;
  name: string;
  description: string;
  icon: string;
  version: string;
  package?: string;
  entry?: string;
  documentation: string;
  requirements: string;
  remote?: {
    url: string;
    configurableInstance?: boolean;
    configurableEndpoint?: boolean;
    token: 'required' | 'optional';
    headers?: (profile: IntegrationProfile) => Record<string, string>;
  };
  security?: string;
  defaultProfile: IntegrationProfile;
  profiles: readonly IntegrationProfile[];
}
const GITLAB_READ_ONLY = 'X-Gitlab-Mcp-Server-Read-Only';
export const INTEGRATIONS: readonly IntegrationDefinition[] = [
  {
    id: 'gitlab',
    category: 'code',
    name: 'GitLab MCP',
    description: 'Work with projects, merge requests, issues and pipelines on your GitLab instance.',
    icon: 'repo',
    version: 'hosted-v1',
    documentation: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
    requirements:
      'MCP enabled on the instance and a fine-grained personal access token with MCP tool → Execute.',
    remote: {
      url: 'https://gitlab.com/api/v4/mcp',
      configurableInstance: true,
      token: 'required',
      headers: (profile) => ({
        'X-Gitlab-Enabled-Mcp-Server-Tools': gitlabTools(profile).join(','),
        ...(profile === 'readonly' ? { [GITLAB_READ_ONLY]: 'true' } : {}),
      }),
    },
    defaultProfile: 'readonly',
    profiles: ['readonly', 'collaboration'],
  },
  {
    id: 'github',
    category: 'code',
    name: 'GitHub MCP',
    description: 'Read issues and pull requests using GitHub’s hosted server and your personal access token.',
    icon: 'github',
    version: 'hosted-v1',
    documentation: 'https://github.com/github/github-mcp-server',
    requirements: 'A GitHub personal access token with access to the repositories you select.',
    remote: {
      url: 'https://api.githubcopilot.com/mcp/',
      token: 'required',
      headers: integrationHeaders,
    },
    defaultProfile: 'readonly',
    profiles: ['readonly', 'collaboration', 'developer'],
  },
  {
    id: 'playwright',
    category: 'browser',
    name: 'Playwright MCP',
    description: 'Navigate pages and interact with web applications in a separate browser session.',
    icon: 'globe',
    version: '0.0.84',
    package: '@playwright/mcp',
    entry: 'node_modules/@playwright/mcp/cli.js',
    documentation: 'https://github.com/microsoft/playwright-mcp',
    requirements:
      'Node.js 20+ with npm. Use Google Chrome or install Firefox or WebKit on the extension host.',
    security: 'Browser tools can reach sites and services available to the extension host.',
    defaultProfile: 'isolated',
    profiles: ['isolated', 'extension'],
  },
  {
    id: 'context7',
    category: 'docs',
    name: 'Context7 MCP',
    description: 'Look up current documentation and code examples for libraries and frameworks.',
    icon: 'book',
    version: 'hosted-v1',
    documentation: 'https://github.com/upstash/context7',
    requirements: 'Internet access. An optional Context7 API key raises the usage limits.',
    remote: { url: 'https://mcp.context7.com/mcp', token: 'optional' },
    security: 'Documentation queries go to Context7. Keep credentials and private code out of queries.',
    defaultProfile: 'readonly',
    profiles: ['readonly'],
  },
  {
    id: 'devtools',
    category: 'browser',
    name: 'Chrome DevTools MCP',
    description: 'Inspect browser errors, network requests and performance in a separate Chrome session.',
    icon: 'tools',
    version: '1.12.0',
    package: 'chrome-devtools-mcp',
    entry: 'node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js',
    documentation: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    requirements:
      'Node.js 20.19+, 22.12+ or 23+ with npm. Launching locally requires Google Chrome on the extension host.',
    security: 'Browser tools can reach sites and services available to the extension host.',
    defaultProfile: 'isolated',
    profiles: ['isolated'],
  },
  {
    id: 'grafana',
    category: 'observability',
    name: 'Grafana MCP',
    description: 'Query metrics and logs, and optionally create or update dashboards and annotations.',
    icon: 'dashboard',
    version: 'remote-v1',
    documentation: 'https://github.com/grafana/mcp-grafana/tree/v2.3.0',
    requirements:
      'An operator-managed Streamable HTTP MCP endpoint, compatible with mcp-grafana 2.3.0 or later. Configure Grafana URL and service account permissions on that server. No local installation.',
    remote: { url: '', configurableEndpoint: true, token: 'required' },
    security:
      'Use an MCP caller bearer token, not the Grafana service account token. The operator controls Grafana credentials, TLS and telemetry. Writes require approval; forced dashboard overwrite is blocked.',
    defaultProfile: 'readonly',
    profiles: ['readonly', 'collaboration'],
  },
  {
    id: 'terraform',
    category: 'infrastructure',
    name: 'Terraform MCP',
    description:
      'Look up Registry documentation, inspect HCP/TFE workspaces and optionally manage workspaces and runs.',
    icon: 'server-environment',
    version: 'remote-v1',
    documentation: 'https://github.com/hashicorp/terraform-mcp-server/tree/v1.4.1',
    requirements:
      'An operator-managed Streamable HTTP MCP endpoint, compatible with terraform-mcp-server 1.4.1, behind an authenticating gateway. For HCP/TFE, the gateway must authenticate callers and replace Authorization with a scoped TFE token. No local installation.',
    remote: { url: '', configurableEndpoint: true, token: 'required' },
    security:
      'Use the MCP gateway bearer token, not the TFE API token. Registry access still requires gateway authentication. The operator controls service credentials and telemetry. Workspace/run writes require approval; automatic apply and destroy-run creation are blocked.',
    defaultProfile: 'registry',
    profiles: ['registry', 'hcp-readonly', 'hcp-operations'],
  },
  {
    id: 'opensearch',
    category: 'observability',
    name: 'OpenSearch MCP',
    description:
      'Search an external OpenSearch MCP server and optionally create indexes or modify individual documents.',
    icon: 'search',
    version: 'external-v1',
    documentation:
      'https://github.com/opensearch-project/opensearch-mcp-server-py/blob/ec714bb377372cb66f140143d8376fb452ab7975/USER_GUIDE.md',
    requirements:
      'An existing Streamable HTTP MCP endpoint with an operator-configured cluster and OPENSEARCH_DYNAMIC_CONNECTION=false. Operations also require OPENSEARCH_SETTINGS_ALLOW_WRITE=true on the server. Optional MCP proxy bearer token.',
    remote: { url: '', configurableEndpoint: true, token: 'optional' },
    security:
      'Cluster credentials, IAM and TLS stay on the external server. Operations require approval and are restricted to explicit index/document routes; connection overrides, scripted document updates, bulk and index deletion are blocked.',
    defaultProfile: 'readonly',
    profiles: ['readonly', 'operations'],
  },
  {
    id: 'kubernetes',
    name: 'Kubernetes MCP',
    description: 'Read workloads, events, logs and resource use of one cluster, to find out why something fails.',
    icon: 'server-process',
    category: 'infrastructure',
    version: '0.2.0',
    package: 'kubernetes-mcp-server',
    entry: 'node_modules/kubernetes-mcp-server/bin/index.js',
    documentation: 'https://github.com/containers/kubernetes-mcp-server',
    requirements:
      'Node.js 20+ with npm to install it (about 90 MB), and a kubeconfig on the extension host. CPU and memory need Metrics Server in the cluster.',
    security:
      'Read-only, for the context you choose. Secrets are refused, but ConfigMaps, pod variables and logs can also hold confidential data and are sent to your model. What it can read is decided by the role of the kubeconfig user: prefer one with view access. A sign-in program named in the kubeconfig is started.',
    defaultProfile: 'readonly',
    profiles: ['readonly'],
  },
];
// A tombstone is never offered in the catalog or allowed to connect.
const RETIRED_SENTRY: IntegrationDefinition = {
  id: 'sentry',
  category: 'observability',
  name: 'Sentry MCP (removed)',
  description: 'Removed from the catalog.',
  icon: 'bug',
  version: 'retired',
  documentation: 'https://mcp.sentry.dev/',
  requirements: 'Sentry was removed from the catalog. Remove this saved connection.',
  defaultProfile: 'readonly',
  profiles: [],
};
export function integration(id: IntegrationId): IntegrationDefinition {
  return id === 'sentry' ? RETIRED_SENTRY : INTEGRATIONS.find((item) => item.id === id)!;
}

/** Do not reinterpret an old executable or its API credential as an MCP gateway connection. */
export function integrationMigrationProblem(managed: ManagedIntegration | undefined): string | undefined {
  if (managed?.id === 'sentry') return RETIRED_SENTRY.requirements;
  if (
    managed &&
    ['grafana', 'terraform'].includes(managed.id) &&
    (managed.version !== 'remote-v1' || managed.executable !== undefined || managed.instanceUrl !== undefined)
  )
    return `${integration(managed.id).name} now requires a remote MCP endpoint. This saved local connection is disabled. Configure a replacement from the catalog with an MCP gateway token; existing service tokens are not transferred.`;
}

/** The version saved with a connection when the catalog has moved to another one, and its settings still apply. */
export function outdatedIntegration(managed: ManagedIntegration | undefined): string | undefined {
  if (!managed || managed.id === 'sentry') return;
  const item = integration(managed.id);
  return item.package && managed.version !== item.version && item.profiles.includes(managed.profile)
    ? managed.version
    : undefined;
}

/**
 * The headers of a hosted integration, when the saved ones are those Sovran asked for: today, or before it also asked
 * GitLab for a read-only session. Anything else was changed by hand and is refused.
 */
export function integrationRequestHeaders(
  managed: ManagedIntegration,
  saved: Record<string, string> = {},
): Record<string, string> | undefined {
  const headers = integration(managed.id).remote?.headers?.(managed.profile) ?? {};
  const same = Object.entries(headers).every(
    ([key, value]) => saved[key] === value || (key === GITLAB_READ_ONLY && saved[key] === undefined),
  );
  return same && Object.keys(saved).every((key) => key in headers) ? headers : undefined;
}

export function supportedNode(id: IntegrationId, version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return id === 'devtools'
    ? major >= 23 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19)
    : major >= 20;
}
export function supportsBrowserConnection(managed: ManagedIntegration): boolean {
  return managed.profile === 'isolated' && (managed.id === 'playwright' || managed.id === 'devtools');
}

export function playwrightBrowser(managed: ManagedIntegration): PlaywrightBrowser | undefined {
  if (
    managed.id === 'playwright' &&
    managed.profile === 'isolated' &&
    managed.browserConnection !== 'cdp' &&
    managed.browserConnection !== 'auto-connect'
  )
    return managed.browser ?? 'chrome';
}

export function normalizeCdpEndpoint(value: string): string {
  try {
    if (value.includes('@')) throw new Error();
    return normalizeIntegrationUrl(value, true);
  } catch {
    throw new Error(
      'Enter a Chrome debugging origin, such as http://127.0.0.1:9222 or an HTTPS origin. Omit credentials, paths, queries and fragments.',
    );
  }
}

export function browserCdpEndpoint(managed: ManagedIntegration): string | undefined {
  if (managed.browserConnection === 'cdp')
    return normalizeCdpEndpoint(
      (managed.id === 'playwright' ? managed.cdpEndpoint : managed.browserUrl) ?? '',
    );
}

/** Chrome launched by Sovran listens on loopback with an explicit port. */
export function localCdpPort(endpoint: string): number | undefined {
  try {
    const url = new URL(normalizeCdpEndpoint(endpoint));
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
      return Number(url.port) || undefined;
  } catch {
    // Hide the launcher while the saved endpoint is invalid.
  }
}

function browserConnectionArguments(managed: ManagedIntegration): string[] {
  const { id, browserConnection, cdpEndpoint, browserUrl } = managed;
  if (
    (browserConnection !== undefined && !supportsBrowserConnection(managed)) ||
    (browserConnection === 'auto-connect' && id !== 'devtools') ||
    (cdpEndpoint !== undefined && (id !== 'playwright' || browserConnection !== 'cdp')) ||
    (browserUrl !== undefined && (id !== 'devtools' || browserConnection !== 'cdp'))
  )
    throw new Error(
      'This browser connection mode or endpoint is unavailable for the selected integration profile.',
    );
  if (managed.profile === 'extension')
    return ['--extension', '--profile-dir-name', managed.browserProfile!, '--browser', 'chrome', '--sandbox'];
  const endpoint = browserCdpEndpoint(managed);
  if (endpoint) return [id === 'playwright' ? '--cdp-endpoint' : '--browserUrl', endpoint];
  if (browserConnection === 'auto-connect') return ['--autoConnect'];
  const noSandbox = browserConnection === 'no-sandbox';
  const browser = playwrightBrowser(managed);
  if (browser)
    return [
      '--isolated',
      '--browser',
      browser,
      ...(browser === 'chrome' ? [noSandbox ? '--no-sandbox' : '--sandbox'] : []),
    ];
  return ['--isolated', ...(noSandbox ? ['--chromeArg=--no-sandbox'] : [])];
}

export function integrationArguments(managed: ManagedIntegration): string[] {
  const problem = integrationMigrationProblem(managed);
  if (problem) throw new Error(problem);
  const item = integration(managed.id);
  if (outdatedIntegration(managed))
    throw new Error(
      `Sovran now uses ${item.name} ${item.version}, and this connection was saved with ${managed.version}. Select Update on its card in Settings → Tools.`,
    );
  if (item.version !== managed.version || !item.profiles.includes(managed.profile))
    throw new Error(
      'This integration version or profile is unavailable. Add the current catalog entry instead.',
    );
  if (managed.id === 'gitlab') {
    if (!managed.instanceUrl || normalizeGitLabInstance(managed.instanceUrl) !== managed.instanceUrl)
      throw new Error('Enter a valid HTTPS GitLab instance URL.');
  } else if (managed.instanceUrl !== undefined) {
    throw new Error('This integration has a fixed endpoint.');
  }
  if (managed.executable !== undefined)
    throw new Error('This integration does not use an external executable.');
  if (managed.browser !== undefined && !playwrightBrowser(managed))
    throw new Error('Browser selection is only available for local Playwright sessions.');
  if (managed.browserConnection === 'no-sandbox' && managed.browser && managed.browser !== 'chrome')
    throw new Error('Launch without sandbox is only available for Chrome.');
  if (item.remote?.configurableEndpoint) {
    if (!managed.endpoint || normalizeIntegrationUrl(managed.endpoint) !== managed.endpoint)
      throw new Error('Enter the full Streamable HTTP MCP endpoint URL.');
  } else if (managed.endpoint !== undefined)
    throw new Error('This integration does not use a configurable MCP endpoint.');
  if (
    !['playwright', 'devtools'].includes(managed.id) &&
    [managed.browserConnection, managed.cdpEndpoint, managed.browserUrl].some((value) => value !== undefined)
  )
    throw new Error('This integration does not use browser connection settings.');
  if (managed.id === 'kubernetes') {
    // Absolute on POSIX or Windows; this file also runs in the webview, without Node's path module.
    if (!managed.context || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(managed.kubeconfig ?? ''))
      throw new Error('Choose a kubeconfig and one of its contexts. Add the catalog entry again.');
  } else if (managed.kubeconfig !== undefined || managed.context !== undefined)
    throw new Error('This integration does not use a kubeconfig.');
  if (managed.id === 'playwright') {
    if (managed.profile === 'extension' && !/^[a-zA-Z0-9 _-]{1,80}$/.test(managed.browserProfile ?? ''))
      throw new Error('Choose an explicit local Chrome profile before using the browser extension.');
    return [
      ...browserConnectionArguments(managed),
      '--no-webmcp',
      // Sovran asks for the page itself and shortens it (ADR-046).
      '--snapshot-mode',
      'none',
      '--image-responses',
      'omit',
      '--redact-url-params',
      'access_token,code,token',
      '--timeout-navigation',
      '30000',
      '--idle-timeout',
      '300000',
    ];
  }
  if (managed.id === 'devtools')
    return [
      ...browserConnectionArguments(managed),
      '--no-usage-statistics',
      '--no-performance-crux',
      '--no-javascript-evaluation',
      '--no-file-navigations',
      '--category-input=false',
      '--category-emulation=false',
      '--category-memory=false',
      '--category-experimental-third-party=false',
      '--category-experimental-webmcp=false',
      '--category-extensions=false',
      '--category-pwa=false',
      '--redact-network-headers',
    ];
  return [];
}

/** Base URL only, including an optional relative root. Reject characters that could change the request target. */
export function normalizeGitLabInstance(input: string): string {
  const value = input.trim();
  const problem = 'Enter an HTTPS GitLab instance URL, for example https://gitlab.example.com/gitlab.';
  if (
    value.length > 1900 ||
    !/^https:\/\/[a-z0-9.:[\]-]+(?:\/[a-z0-9._~-]+)*\/?$/i.test(value) ||
    value.split('/').some((segment) => segment === '.' || segment === '..') ||
    /\/api\/v4(?:\/|$)/i.test(value)
  )
    throw new Error(problem);
  try {
    return new URL(value).href.replace(/\/$/, '');
  } catch {
    throw new Error(problem);
  }
}

export function integrationEndpoint(managed: ManagedIntegration): string | undefined {
  if (managed.id === 'gitlab') return `${normalizeGitLabInstance(managed.instanceUrl ?? '')}/api/v4/mcp`;
  if (integration(managed.id).remote?.configurableEndpoint)
    return normalizeIntegrationUrl(managed.endpoint ?? '');
  return integration(managed.id).remote?.url;
}

/** No URL credentials, variables, query or fragment; HTTP is limited to literal loopback hosts. */
export function normalizeIntegrationUrl(input: string, originOnly = false): string {
  const value = input.trim();
  const problem = 'Use HTTPS (or HTTP on localhost), without credentials, query, fragment or variables.';
  try {
    if (
      value.length > 1900 ||
      !/^https?:\/\//i.test(value) ||
      /[\\\s${}?#]/.test(value) ||
      value.split('/').some((p) => p === '.' || p === '..')
    )
      throw new Error();
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw new Error();
    if (originOnly && url.pathname !== '/') throw new Error();
    return url.href.replace(/\/$/, '');
  } catch {
    throw new Error(originOnly ? `${problem} Enter only the service origin, without a path.` : problem);
  }
}

export interface IntegrationConnection {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  auth: McpAuth;
}

/** Canonical persisted connection. Used by setup and checked again before requesting any secret. */
export function integrationConnection(managed: ManagedIntegration): IntegrationConnection {
  integrationArguments(managed);
  const item = integration(managed.id);
  if (item.remote)
    return {
      url: integrationEndpoint(managed),
      headers: item.remote.headers?.(managed.profile),
      auth: { type: 'bearer' },
    };
  return { command: 'node', args: [], auth: { type: 'none' } };
}

export function integrationHeaders(profile: IntegrationProfile = 'readonly'): Record<string, string> {
  return {
    'X-MCP-Tools': githubTools(profile).join(','),
    ...(profile === 'readonly' ? { 'X-MCP-Readonly': 'true' } : {}),
  };
}
const GITHUB_READ_TOOLS = [
  'get_me',
  'issue_read',
  'pull_request_read',
  'search_issues',
  'search_pull_requests',
];
const GITHUB_WRITE_TOOLS = ['issue_write', 'add_issue_comment', 'create_pull_request'];
const GITHUB_DEVELOPER_READ = [
  'list_pull_requests',
  'search_repositories',
  'list_branches',
  'list_commits',
  'list_issues',
  'actions_list',
  'actions_get',
  'list_releases',
  'get_latest_release',
];
const GITHUB_DEVELOPER_WRITE = [
  'update_pull_request',
  'pull_request_review_write',
  'add_comment_to_pending_review',
  'merge_pull_request',
];
const githubTools = (profile: IntegrationProfile) => [
  ...GITHUB_READ_TOOLS,
  ...(profile === 'collaboration' || profile === 'developer' ? GITHUB_WRITE_TOOLS : []),
  ...(profile === 'developer' ? [...GITHUB_DEVELOPER_READ, ...GITHUB_DEVELOPER_WRITE] : []),
];
const GITLAB_READ_TOOLS = [
  'get_mcp_server_version',
  'get_project',
  'list_projects',
  'list_groups',
  'get_merge_request',
  'list_merge_requests',
  'get_work_item',
  'list_work_items',
  'get_issue',
  'list_branches',
  'list_commits',
  'get_pipeline',
  'list_pipelines',
  'get_job',
];
const GITLAB_WRITE_TOOLS = [
  'save_merge_request',
  'create_merge_request',
  'update_merge_request',
  'save_merge_request_review',
  'accept_merge_request',
  'save_work_item',
  'create_issue',
  'save_note',
];
const gitlabTools = (profile: IntegrationProfile) => [
  ...GITLAB_READ_TOOLS,
  ...(profile === 'collaboration' ? GITLAB_WRITE_TOOLS : []),
];

export function integrationToolRequiresApproval(
  managed: ManagedIntegration | undefined,
  tool: string,
): boolean {
  return (
    (managed?.id === 'gitlab' && GITLAB_WRITE_TOOLS.includes(tool)) ||
    (managed?.id === 'github' &&
      managed.profile === 'developer' &&
      [...GITHUB_WRITE_TOOLS, ...GITHUB_DEVELOPER_WRITE].includes(tool)) ||
    (!!managed && integrationWriteTools(managed.id, managed.profile).includes(tool))
  );
}

export function integrationProfileRequiresApproval(id: IntegrationId, profile: IntegrationProfile): boolean {
  return (
    (id === 'gitlab' && profile === 'collaboration') ||
    (id === 'github' && profile === 'developer') ||
    integrationWriteTools(id, profile).length > 0
  );
}
const CONTEXT7_TOOLS: Readonly<Record<string, string>> = {
  'resolve-library-id': 'Find the Context7 ID for a library or framework. Send a public documentation query.',
  'query-docs':
    'Find docs and code examples for a Context7 library ID. Keep credentials and private code out of the query.',
};
const PLAYWRIGHT_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_hover',
  'browser_drag',
  'browser_wait_for',
  'browser_tabs',
  'browser_close',
  'browser_handle_dialog',
  'browser_console_messages',
  'browser_network_requests',
  'browser_resize',
];
const DEVTOOLS_TOOLS = [
  'list_pages',
  'select_page',
  'new_page',
  'close_page',
  'take_snapshot',
  'list_console_messages',
  'get_console_message',
  'list_network_requests',
  'get_network_request',
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
];
const GRAFANA_READ_TOOLS = [
  'list_datasources',
  'get_datasource',
  'search_dashboards',
  'get_dashboard_summary',
  'get_dashboard_property',
  'get_dashboard_panel_queries',
  'list_prometheus_metric_metadata',
  'list_prometheus_metric_names',
  'list_prometheus_label_names',
  'list_prometheus_label_values',
  'query_prometheus',
  'list_loki_label_names',
  'list_loki_label_values',
  'query_loki_logs',
  'query_loki_stats',
];
const GRAFANA_DASHBOARD_READS = ['get_dashboard_by_uid', 'get_annotations', 'get_annotation_tags'];
const TERRAFORM_APPLY_READS = ['get_apply_details', 'get_apply_logs'];
const TERRAFORM_REGISTRY_TOOLS = [
  'search_provider_docs',
  'get_provider_details',
  'get_latest_provider_version',
  'search_modules',
  'get_module_details',
  'get_latest_module_version',
  'search_policies',
  'get_policy_details',
  'get_provider_capabilities',
];
const TERRAFORM_HCP_READ_TOOLS = [
  'list_workspaces',
  'get_workspace_details',
  'list_runs',
  'get_run_details',
  'get_plan_details',
  'get_plan_logs',
];
const terraformTools = (profile: IntegrationProfile) =>
  profile === 'hcp-readonly' || profile === 'hcp-operations'
    ? [
        ...TERRAFORM_REGISTRY_TOOLS,
        ...TERRAFORM_HCP_READ_TOOLS,
        ...(profile === 'hcp-operations'
          ? [...TERRAFORM_APPLY_READS, ...integrationWriteTools('terraform', profile)]
          : []),
      ]
    : TERRAFORM_REGISTRY_TOOLS;
const OPENSEARCH_READ_TOOLS = [
  'ListIndexTool',
  'IndexMappingTool',
  'SearchIndexTool',
  'CountTool',
  'MsearchTool',
  'ClusterHealthTool',
  'GetShardsTool',
];

/** Terraform can initialize with only Registry tools when its TFE client setup fails. */
export function integrationDiscoveryProblem(
  managed: ManagedIntegration | undefined,
  tools: readonly string[],
): string | undefined {
  if (managed && integrationWriteTools(managed.id, managed.profile).some((name) => !tools.includes(name)))
    return `${integration(managed.id).name} does not offer all writes required by the selected profile. Check the token permissions and server configuration${managed.id === 'opensearch' ? ' (including OPENSEARCH_SETTINGS_ALLOW_WRITE=true)' : ''}, then reconnect. No write access was added to existing read profiles.`;
  if (
    managed?.id === 'terraform' &&
    (managed.profile === 'hcp-readonly' || managed.profile === 'hcp-operations') &&
    !tools.some((name) => TERRAFORM_HCP_READ_TOOLS.includes(name))
  )
    return 'HCP/TFE read tools are unavailable. Check the stored token, service URL, certificate trust and account access, then reconnect. Public Registry is available as a separate profile.';
}
/** An upper bound for managed profiles, independently of server annotations and per-tool Allow choices. */
export function integrationToolAllowed(managed: ManagedIntegration | undefined, tool: string): boolean {
  if (!managed) return true;
  try {
    integrationArguments(managed);
  } catch {
    return false;
  }
  switch (managed.id) {
    case 'playwright':
      return PLAYWRIGHT_TOOLS.includes(tool);
    case 'devtools':
      return DEVTOOLS_TOOLS.includes(tool);
    case 'context7':
      return Object.hasOwn(CONTEXT7_TOOLS, tool);
    case 'github':
      return githubTools(managed.profile).includes(tool);
    case 'gitlab':
      return gitlabTools(managed.profile).includes(tool);
    case 'grafana':
      return [
        ...GRAFANA_READ_TOOLS,
        ...(managed.profile === 'collaboration'
          ? GRAFANA_DASHBOARD_READS
          : []),
        ...integrationWriteTools(managed.id, managed.profile),
      ].includes(tool);
    case 'terraform':
      return terraformTools(managed.profile).includes(tool);
    case 'opensearch':
      return [...OPENSEARCH_READ_TOOLS, ...integrationWriteTools(managed.id, managed.profile)].includes(tool);
    case 'kubernetes':
      return Object.hasOwn(KUBERNETES_TOOLS, tool);
    case 'sentry':
      return false;
  }
}

const BROWSER_READ_TOOLS = [
  'browser_snapshot',
  'browser_find',
  'browser_console_messages',
  'browser_network_requests',
  'list_pages',
  'take_snapshot',
  'list_console_messages',
  'get_console_message',
  'list_network_requests',
  'get_network_request',
  'performance_analyze_insight',
];
const KNOWN_READS: Partial<Record<IntegrationId, readonly string[]>> = {
  playwright: BROWSER_READ_TOOLS,
  devtools: BROWSER_READ_TOOLS,
  context7: Object.keys(CONTEXT7_TOOLS),
  github: [...GITHUB_READ_TOOLS, ...GITHUB_DEVELOPER_READ],
  gitlab: GITLAB_READ_TOOLS,
  grafana: [...GRAFANA_READ_TOOLS, ...GRAFANA_DASHBOARD_READS],
  terraform: [...TERRAFORM_REGISTRY_TOOLS, ...TERRAFORM_HCP_READ_TOOLS, ...TERRAFORM_APPLY_READS],
  opensearch: OPENSEARCH_READ_TOOLS,
  kubernetes: Object.keys(KUBERNETES_TOOLS),
};

/** Tools Sovran itself knows as reads. What a server says about its own tools is not enough (ADR-031). */
export function integrationToolReads(managed: ManagedIntegration | undefined, tool: string): boolean {
  return (
    !!managed &&
    integrationToolAllowed(managed, tool) &&
    !integrationToolRequiresApproval(managed, tool) &&
    !!KNOWN_READS[managed.id]?.includes(tool)
  );
}

export function reviewedToolDescription(
  managed: ManagedIntegration | undefined,
  tool: string,
): string | undefined {
  const writeDescription = reviewedWriteDescription(managed, tool);
  if (writeDescription) return writeDescription;
  if (managed?.id === 'kubernetes' && Object.hasOwn(KUBERNETES_TOOLS, tool)) return KUBERNETES_TOOLS[tool];
  return managed?.id === 'context7' && Object.hasOwn(CONTEXT7_TOOLS, tool) ? CONTEXT7_TOOLS[tool] : undefined;
}
export const isManagedBrowser = (managed: ManagedIntegration | undefined) =>
  managed?.id === 'playwright' || managed?.id === 'devtools';

/** Managed browser tools return text; saving a result to a caller-selected host path is outside these profiles. */
export function integrationCallProblem(
  managed: ManagedIntegration | undefined,
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  if (
    managed?.id === 'opensearch' &&
    Object.keys(args).some((key) => /^(opensearch_|aws_)/i.test(key) && key !== 'opensearch_cluster_name')
  )
    return 'OpenSearch connection and credential overrides are unavailable. Configure the cluster on the external MCP server.';
  if (managed?.id === 'kubernetes') return kubernetesCallProblem(args);
  const writeProblem = integrationWriteProblem(managed, tool, args);
  if (writeProblem) return writeProblem;
  if (
    managed?.id === 'github' &&
    managed.profile === 'developer' &&
    tool === 'merge_pull_request' &&
    (typeof args.expectedHeadSha !== 'string' || !/^[0-9a-f]{40}$/i.test(args.expectedHeadSha))
  )
    return 'Read the pull request first and provide its full head commit SHA as expectedHeadSha.';
  if (!isManagedBrowser(managed)) return;
  if (['filename', 'filePath', 'requestFilePath', 'responseFilePath'].some((key) => args[key] !== undefined))
    return 'Managed browser tools cannot save results to a caller-selected path. Request an inline result instead.';
  if (['browser_navigate', 'new_page'].includes(tool)) {
    try {
      if (['http:', 'https:'].includes(new URL(String(args.url)).protocol)) return;
    } catch {
      /* Invalid URL. */
    }
    return 'Managed browser navigation accepts only HTTP or HTTPS URLs.';
  }
  return;
}
export const PROFILE_LABELS: Record<IntegrationProfile, string> = {
  isolated: 'Separate browser session',
  extension: 'Existing Chrome profile (advanced)',
  readonly: 'Read issues and pull requests',
  collaboration: 'Issues and pull requests with optional writes',
  developer: 'Repositories, reviews and Actions',
  registry: 'Public Registry documentation',
  'hcp-readonly': 'Registry and HCP/TFE workspace and run reads',
  'hcp-operations': 'HCP/TFE workspace and run operations (approval required)',
  operations: 'Index and document operations (approval required)',
};

export function integrationProfileLabel(id: IntegrationId, profile: IntegrationProfile): string {
  if (id === 'grafana')
    return profile === 'collaboration'
      ? 'Dashboards and annotations with writes (approval required)'
      : 'Read dashboards, metrics and logs';
  if (id === 'opensearch' && profile === 'readonly') return 'Read indexes and cluster health';
  if (id === 'kubernetes') return 'Read workloads, events and logs of one cluster';
  if (id === 'gitlab')
    return profile === 'collaboration'
      ? 'Merge requests and issues with writes'
      : 'Read projects, merge requests and pipelines';
  return PROFILE_LABELS[profile];
}
export interface InstallationState {
  id: IntegrationId;
  status: 'missing' | 'installing' | 'ready' | 'remote' | 'error';
  error?: string;
}
export interface IntegrationCatalogView {
  host: string;
  remote?: boolean;
  entries: InstallationState[];
}
