/** The managed Kubernetes server: what it may read, how it starts and what the model receives. */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { integrationArguments, integrationCallProblem, integrationToolAllowed, integrationToolReads } from '../../src/core/mcp/catalog';
import { fromEntry } from '../../src/core/mcp/config';
import {
  KUBERNETES_TOOLS,
  kubernetesArguments,
  kubernetesServerConfig,
  kubernetesToolParameters,
} from '../../src/core/mcp/kubernetes';
import { compactKubernetesResult } from '../../src/core/mcp/kubernetesResults';
import { defaultKubeconfigs, kubeconfigContexts } from '../../src/extension/adapters/Kubeconfig';
import { ManagedMcpPackages } from '../../src/extension/adapters/ManagedMcpPackages';

const CONFIG = `apiVersion: v1
kind: Config
clusters: [{name: c1, cluster: {server: "https://127.0.0.1:1"}}]
users: [{name: u1, user: {token: KUBE-TOKEN}}]
contexts:
- {name: one, context: {cluster: c1, user: u1}}
- {name: two words, context: {cluster: c1, user: u1, namespace: shop}}
- {name: elsewhere, context: {cluster: in-another-file, user: u1}}
current-context: two words
`;

let dir: string;
let kubeconfig: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sovran-kubernetes-')));
  kubeconfig = path.join(dir, 'config');
  await fs.writeFile(kubeconfig, CONFIG);
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const managed = (changes = {}) => ({
  id: 'kubernetes' as const,
  profile: 'readonly' as const,
  version: '0.2.0',
  kubeconfig,
  context: 'one',
  ...changes,
});

describe('managed Kubernetes limits', () => {
  it('offers only reads', () => {
    for (const tool of Object.keys(KUBERNETES_TOOLS)) expect(integrationToolReads(managed(), tool)).toBe(true);
    for (const tool of ['pods_exec', 'pods_delete', 'pods_run', 'resources_create_or_update', 'resources_delete', 'resources_scale', 'nodes_log', 'configuration_view', 'helm_install', 'toString'])
      expect(integrationToolAllowed(managed(), tool)).toBe(false);
  });

  it('refuses Secrets before the server does', () => {
    for (const kind of ['Secret', 'secret', 'Secrets', ' Secret '])
      expect(integrationCallProblem(managed(), 'resources_get', { apiVersion: 'v1', kind, name: 'db' })).toMatch(/Secrets/);
    for (const args of [{ kind: 'SecretStore' }, { kind: 'Pod' }, {}])
      expect(integrationCallProblem(managed(), 'resources_list', args)).toBeUndefined();
    expect(kubernetesServerConfig()).toContain('read_only = true');
    expect(kubernetesServerConfig()).toContain('kind = "Secret"');
  });

  it('needs a kubeconfig and a context, and only for Kubernetes', () => {
    expect(integrationArguments(managed())).toEqual([]);
    expect(integrationArguments(managed({ kubeconfig: 'C:\\Users\\me\\.kube\\config' }))).toEqual([]);
    for (const wrong of [{ context: undefined }, { kubeconfig: undefined }, { kubeconfig: '.kube/config' }])
      expect(() => integrationArguments(managed(wrong))).toThrow(/kubeconfig/);
    expect(() =>
      integrationArguments({ id: 'playwright', profile: 'isolated', version: '0.0.84', context: 'one' }),
    ).toThrow(/kubeconfig/);
  });
});

describe('kubeconfig', () => {
  it('lists complete contexts, the current one first, without credentials', async () => {
    const contexts = await kubeconfigContexts(kubeconfig, []);
    expect(contexts).toEqual([
      { name: 'two words', cluster: 'c1', namespace: 'shop', current: true },
      { name: 'one', cluster: 'c1', current: false },
    ]);
  });

  it('refuses a file of the workspace, also through a link', async () => {
    const repository = path.join(dir, 'repository');
    await fs.mkdir(repository);
    const inside = path.join(repository, 'config');
    await fs.copyFile(kubeconfig, inside);
    await expect(kubeconfigContexts(inside, [repository])).rejects.toThrow(/outside the workspace/);
    if (process.platform === 'win32') return;
    const link = path.join(dir, 'link');
    await fs.symlink(inside, link);
    await expect(kubeconfigContexts(link, [repository])).rejects.toThrow(/outside the workspace/);
  });

  it('explains a missing, broken or split file and never quotes it', async () => {
    await expect(kubeconfigContexts(path.join(dir, 'none'), [])).rejects.toThrow(/cannot read/);
    await fs.writeFile(kubeconfig, 'users: [KUBE-TOKEN: }');
    const error = await kubeconfigContexts(kubeconfig, []).catch((e: Error) => e.message);
    expect(error).toMatch(/not a valid kubeconfig/);
    expect(error).not.toContain('KUBE-TOKEN');
    await fs.writeFile(kubeconfig, 'contexts: [{name: a, context: {cluster: b}}]');
    await expect(kubeconfigContexts(kubeconfig, [])).rejects.toThrow(/--flatten/);
  });

  it('proposes the files kubectl uses', async () => {
    const list = [kubeconfig, path.join(dir, 'none')].join(path.delimiter);
    expect(await defaultKubeconfigs({ KUBECONFIG: list }, dir)).toEqual([kubeconfig]);
    expect(await defaultKubeconfigs({}, dir)).toEqual([]);
    await fs.mkdir(path.join(dir, '.kube'));
    await fs.copyFile(kubeconfig, path.join(dir, '.kube', 'config'));
    expect(await defaultKubeconfigs({}, dir)).toEqual([path.join(dir, '.kube', 'config')]);
  });
});

describe('managed Kubernetes start', () => {
  const system = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform as string];
  const name = `kubernetes-mcp-server-${system}-${process.arch === 'x64' ? 'amd64' : 'arm64'}`;
  const setup = (withProgram: boolean) => {
    const storage = path.join(dir, 'storage');
    const manager = new ManagedMcpPackages({
      resources: path.resolve('resources/mcp'),
      storage,
      roots: () => [],
      authorize() {},
      changed() {},
      run: async (_exe, args, options) => {
        if (args[0] !== '--version') {
          const main = path.join(options.cwd, 'node_modules/kubernetes-mcp-server');
          await fs.mkdir(main, { recursive: true });
          await fs.writeFile(path.join(main, 'package.json'), '{"version":"0.2.0"}');
          if (withProgram) {
            const bin = path.join(options.cwd, 'node_modules', name, 'bin');
            await fs.mkdir(bin, { recursive: true });
            await fs.writeFile(path.join(bin, `${name}${system === 'windows' ? '.exe' : ''}`), '');
          }
        }
        const stdout = args[0] === '--version' ? 'v22.23.4\n' : '';
        return { stdout, stderr: '', output: stdout, exitCode: 0, signal: null, durationMs: 1, timedOut: false, cancelled: false, truncated: false };
      },
    });
    return { storage, manager };
  };
  const server = (changes = {}) => fromEntry({ id: 'kube', command: 'node', managed: managed(changes) });

  it('starts the program of this platform with one context and leaves the credentials where they are', async () => {
    const { storage, manager } = setup(true);
    await manager.install('kubernetes', new AbortController().signal);
    const launch = await manager.launch(server());
    expect(path.basename(launch.command!)).toContain(name);
    const [selection, original] = launch.env!.KUBECONFIG!.split(path.delimiter);
    expect(original).toBe(kubeconfig);
    expect(JSON.parse(await fs.readFile(selection!, 'utf8'))).toEqual({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'one',
    });
    expect(await fs.readFile(launch.args![1]!, 'utf8')).toBe(kubernetesServerConfig());
    for (const file of await fs.readdir(path.join(storage, 'kubernetes/kube')))
      expect(await fs.readFile(path.join(storage, 'kubernetes/kube', file), 'utf8')).not.toContain('KUBE-TOKEN');
    await expect(manager.launch(server({ context: 'gone' }))).rejects.toThrow(/no longer in/);
    await expect(manager.launch({ ...server(), env: { KUBECONFIG: '/x' } })).rejects.toThrow(/configuration changed/);
  });

  it('says so when npm left out the program of this platform', async () => {
    const { manager } = setup(false);
    await expect(manager.install('kubernetes', new AbortController().signal)).rejects.toThrow(name);
    expect(manager.isReady('kubernetes')).toBe(false);
  });
});

describe('managed Kubernetes context use', () => {
  it('limits lists unless the model chooses', () => {
    expect(kubernetesArguments('resources_list', { kind: 'Pod' })).toEqual({ kind: 'Pod', limit: 100 });
    expect(kubernetesArguments('resources_list', { limit: 5 })).toEqual({ limit: 5 });
    expect(kubernetesArguments('pods_log', { name: 'a' })).toEqual({ name: 'a' });
  });

  it('keeps names, types and required parameters with fewer words', () => {
    const upstream = {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string', description: 'long' },
        tail: { type: 'integer', minimum: 0, description: 'long' },
        labelSelector: { type: 'string', pattern: '^x$', description: 'long' },
      },
    };
    expect(kubernetesToolParameters(upstream)).toEqual({
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string' },
        tail: { type: 'integer', minimum: 0, description: expect.any(String) },
        labelSelector: { type: 'string', description: expect.any(String) },
      },
    });
  });

  it('writes events on one line, newest first, and keeps the next page', () => {
    const event = (time: string, type: string, message: string) => `- InvolvedObject:
    Kind: Pod
    Name: web-1
    apiVersion: v1
  Message: ${message}
  Namespace: shop
  Reason: Failed
  Timestamp: ${time} +0000 UTC
  Type: ${type}
`;
    const text = `# continue: abc\n# The following events (YAML format) were found:\n${event('2026-12-24 10:00:00', 'Normal', 'old')}${event('2026-12-24 11:00:00.55', 'Warning', '"two\\n  lines"')}`;
    expect(compactKubernetesResult('events_list', text)).toBe(
      '# continue: abc\n2026-12-24 11:00:00Z Warning Failed shop Pod/web-1: two lines\n2026-12-24 10:00:00Z Normal Failed shop Pod/web-1: old',
    );
    expect(compactKubernetesResult('events_list', '# No events found')).toBe('# No events found');
    const many = `# The following events (YAML format) were found:\n${event('2026-12-24 10:00:00', 'Normal', 'x').repeat(130)}`;
    expect(compactKubernetesResult('events_list', many)).toMatch(/\[30 older events left out/);
  });

  it('leaves out the copy of the manifest kept by kubectl apply, and nothing after it', () => {
    const yaml =
      'metadata:\n  annotations:\n    a: b\n    kubectl.kubernetes.io/last-applied-configuration: |\n      {"spec":1}\n    z: y\n  name: web\n';
    const expected = 'metadata:\n  annotations:\n    a: b\n    z: y\n  name: web\n';
    expect(compactKubernetesResult('resources_get', yaml)).toBe(expected);
    expect(compactKubernetesResult('pods_log', yaml)).toBe(yaml);
  });
});
