/**
 * The managed Kubernetes server: the reads Sovran offers, with shorter definitions, and what it asks the server to
 * refuse (ADR-049). The real limit is the role the cluster gives to the kubeconfig's user. The webview uses this file
 * through the catalog: what needs the YAML parser is in kubernetesResults.ts.
 */
type Schema = Record<string, unknown>;

/** Every tool offered, with the words the model reads. None of them changes the cluster. */
export const KUBERNETES_TOOLS: Readonly<Record<string, string>> = {
  namespaces_list: 'List the namespaces.',
  events_list: 'Recent events, newest first: why pods fail or restart. Filter with fieldSelector type=Warning.',
  pods_list_in_namespace: 'List the pods of a namespace with status and restarts.',
  pods_get: 'One pod as YAML.',
  pods_log: 'Log of a pod.',
  pods_top: 'CPU and memory of pods. Needs Metrics Server.',
  nodes_top: 'CPU and memory of nodes. Needs Metrics Server.',
  resources_list:
    'List resources of any kind, such as apps/v1 Deployment, v1 Service or v1 Node. Secrets are never available.',
  resources_get: 'One resource of any kind as YAML. Secrets are never available.',
  api_resources_list: 'Find the apiVersion of a kind, for example of a custom resource.',
};

const LABELS = 'Such as app=web,env=prod';
const PARAMETERS: Readonly<Record<string, string>> = {
  namespace: "Default: all when listing, else the context's",
  labelSelector: LABELS,
  label_selector: LABELS,
  fieldSelector: 'Such as status.phase=Running or involvedObject.name=web-1',
  limit: 'Items per page',
  continue: 'Token of the previous page, with the same filters',
  tail: 'Lines from the end, default 100',
  previous: 'Log of the container before its last restart',
  container: 'Needed when the pod has several',
};

/** The server's parameters, with the same names and types and shorter words. */
export function kubernetesToolParameters(upstream: Schema): Schema {
  const properties = Object.entries((upstream.properties ?? {}) as Record<string, Schema>).map(
    ([name, { description: _long, pattern: _pattern, ...rest }]) => [
      name,
      Object.hasOwn(PARAMETERS, name) ? { ...rest, description: PARAMETERS[name] } : rest,
    ],
  );
  return { ...upstream, properties: Object.fromEntries(properties) };
}

/** Items of a list when the model gives no limit: a cluster may have thousands. The answer has the next page. */
const LIST_LIMIT = 100;
const LISTS = ['namespaces_list', 'pods_list_in_namespace', 'resources_list'];

export const kubernetesArguments = (tool: string, args: Record<string, unknown>): Record<string, unknown> =>
  LISTS.includes(tool) ? { limit: LIST_LIMIT, ...args } : args;

/** The server refuses Secrets too; this check does not depend on it. */
export function kubernetesCallProblem(args: Record<string, unknown>): string | undefined {
  return typeof args.kind === 'string' && /^secrets?$/i.test(args.kind.trim())
    ? 'Secrets are not available to the model. Ask the user to check the value outside the chat.'
    : undefined;
}

/** What the server is started with: one context, only the reads above, no Secrets, no telemetry. */
export function kubernetesServerConfig(): string {
  return [
    'read_only = true',
    // One cluster: the server cannot reach the other contexts of the kubeconfig.
    'cluster_provider_strategy = "disabled"',
    'toolsets = ["core"]',
    `enabled_tools = ${JSON.stringify(Object.keys(KUBERNETES_TOOLS))}`,
    'list_output = "table"',
    '',
    '[telemetry]',
    'enabled = false',
    '',
    '[[denied_resources]]',
    'group = ""',
    'version = "v1"',
    'kind = "Secret"',
    '',
  ].join('\n');
}
