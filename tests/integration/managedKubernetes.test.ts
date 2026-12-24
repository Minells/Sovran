/**
 * Opt-in: downloads the locked server from npm and reads the current context of the kubeconfig in
 * SOVRAN_KUBERNETES_SMOKE, where tests/fixtures/kubernetes-smoke.yaml was applied beforehand (docs/DEVELOPMENT.md).
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { estimateTokens } from '../../src/core/context/contextManager';
import { integration } from '../../src/core/mcp/catalog';
import { fromEntry } from '../../src/core/mcp/config';
import { McpHub } from '../../src/core/mcp/hub';
import { KUBERNETES_TOOLS } from '../../src/core/mcp/kubernetes';
import { nullLogger } from '../../src/core/ports';
import { kubeconfigContexts } from '../../src/extension/adapters/Kubeconfig';
import { ManagedMcpPackages } from '../../src/extension/adapters/ManagedMcpPackages';
import { NodeMcpTransports } from '../../src/extension/adapters/McpTransports';
import { until } from '../fixtures/mcp';

const kubeconfig = process.env.SOVRAN_KUBERNETES_SMOKE;
const NAMESPACE = 'sovran-smoke';

describe.skipIf(!kubeconfig)('real managed Kubernetes server', () => {
  let storage: string;
  let hub: McpHub;
  let packages: ManagedMcpPackages;
  const call = (tool: string, args: Record<string, unknown> = {}) =>
    hub.callTool('kube', tool, args, new AbortController().signal);
  const read = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await call(tool, args);
    expect(result.isError, result.content).toBe(false);
    return result.content;
  };

  beforeAll(async () => {
    storage = await fs.mkdtemp(path.join(os.tmpdir(), 'sovran-kubernetes-smoke-'));
    packages = new ManagedMcpPackages({
      resources: path.resolve('resources/mcp'),
      storage,
      roots: () => [],
      authorize() {},
      changed() {},
    });
    await packages.install('kubernetes', new AbortController().signal);
    hub = new McpHub({
      transports: new NodeMcpTransports({
        variables: () => ({ env: process.env, userHome: storage }),
        token: async () => undefined,
        managedLaunch: (server) => packages.launch(server),
      }),
      logger: nullLogger,
      client: { name: 'sovran-test', version: '0.0.0' },
    });
    const [context] = await kubeconfigContexts(kubeconfig!, []);
    const { version } = integration('kubernetes');
    hub.update(
      [
        fromEntry({
          id: 'kube',
          command: 'node',
          managed: { id: 'kubernetes', profile: 'readonly', version, kubeconfig, context: context!.name },
        }),
      ],
      true,
    );
    await until(() => ['connected', 'error'].includes(hub.states()[0]!.status), 20_000);
    expect(hub.states()[0]!.error).toBeUndefined();
  }, 120_000);
  afterAll(async () => {
    await hub?.dispose();
    packages?.dispose();
    await fs.rm(storage, { recursive: true, force: true });
  });

  it('offers the reviewed reads within 1,500 tokens', () => {
    const definitions = hub
      .tools()
      .map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));
    expect(hub.states()[0]!.tools.map((tool) => tool.name).sort()).toEqual(Object.keys(KUBERNETES_TOOLS).sort());
    const tokens = estimateTokens(JSON.stringify(definitions));
    process.stdout.write(`kubernetes: ${definitions.length} definitions, ${tokens} tokens\n`);
    expect(tokens).toBeLessThan(1_500);
  });

  it('finds out why a pod fails', async () => {
    expect(await read('namespaces_list')).toContain(NAMESPACE);
    const pods = await read('pods_list_in_namespace', { namespace: NAMESPACE });
    const name = /\b(broken-\S+)/.exec(pods)?.[1];
    expect(name, pods).toBeDefined();
    expect(await read('events_list', { namespace: NAMESPACE, fieldSelector: 'type=Warning' })).toMatch(
      new RegExp(`Z Warning BackOff ${NAMESPACE} Pod/broken-`),
    );
    expect(await read('pods_log', { namespace: NAMESPACE, name })).toContain('cannot reach db');
    const deployment = await read('resources_get', {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      namespace: NAMESPACE,
      name: 'broken',
    });
    expect(deployment).toContain('replicas: 1');
    expect(deployment).not.toContain('last-applied-configuration');
    expect(await read('api_resources_list', { kind: 'Deployment' })).toContain('apps/v1');
    expect(await read('pods_top', { namespace: NAMESPACE, all_namespaces: false })).toContain('web-');
    expect(await read('nodes_top')).toMatch(/CPU/);
  });

  it('refuses Secrets and writes', async () => {
    await expect(call('resources_get', { apiVersion: 'v1', kind: 'Secret', name: 'db' })).rejects.toThrow(/Secrets/);
    await expect(call('resources_delete', { apiVersion: 'v1', kind: 'ConfigMap', name: 'x' })).rejects.toThrow(
      /no longer offered/,
    );
  });
});
