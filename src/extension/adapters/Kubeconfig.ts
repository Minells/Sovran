/** Reads which contexts a kubeconfig has. Credentials in the file are never returned, stored or logged. */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'yaml';
import { isInside } from '../../core/security/paths';

const MAX_BYTES = 2 * 1024 * 1024;

export interface KubeContext {
  name: string;
  cluster: string;
  namespace?: string;
  current: boolean;
}

/** The files kubectl would use: those of `KUBECONFIG`, else `~/.kube/config`. Only the ones that exist. */
export async function defaultKubeconfigs(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<string[]> {
  const files = env.KUBECONFIG?.split(path.delimiter).filter(path.isAbsolute) ?? [];
  const found = await Promise.all(
    (files.length ? files : [path.join(home, '.kube', 'config')]).map((file) =>
      fs.stat(file).then(
        (stat) => (stat.isFile() ? file : undefined),
        () => undefined,
      ),
    ),
  );
  return [...new Set(found.filter((file) => file !== undefined))];
}

/** The contexts of a file whose cluster and user are in the same file. */
export async function kubeconfigContexts(file: string, roots: readonly string[]): Promise<KubeContext[]> {
  // The server gets this path in KUBECONFIG, a list of files.
  if (!path.isAbsolute(file) || file.includes(path.delimiter))
    throw new Error(`Choose a kubeconfig by its full path, without "${path.delimiter}" in it.`);
  let actual: string;
  let text: string;
  try {
    actual = await fs.realpath(file);
    if ((await fs.stat(actual)).size > MAX_BYTES) throw new Error();
    text = await fs.readFile(actual, 'utf8');
  } catch {
    throw new Error(`Sovran cannot read the kubeconfig ${file} on the extension host.`);
  }
  // A kubeconfig can name a program to sign in with: a repository must not choose it.
  const folders = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => root)));
  if ([...roots, ...folders].some((root) => isInside(root, actual) || isInside(root, file)))
    throw new Error('Choose a kubeconfig outside the workspace: it can start programs, and the workspace can change it.');
  let config: unknown;
  try {
    config = parse(text);
  } catch {
    // The parser's message quotes the file, which holds credentials.
    throw new Error(`${file} is not a valid kubeconfig.`);
  }
  const root = record(config);
  const names = (key: string) => new Set(list(root[key]).map((item) => item.name));
  const clusters = names('clusters');
  const users = names('users');
  const contexts = list(root.contexts).flatMap((item): KubeContext[] => {
    const { cluster, user, namespace } = record(item.context);
    if (typeof item.name !== 'string' || !item.name || typeof cluster !== 'string' || !clusters.has(cluster)) return [];
    if (user && !users.has(user)) return [];
    return [
      {
        name: item.name,
        cluster,
        ...(typeof namespace === 'string' && namespace ? { namespace } : {}),
        current: item.name === root['current-context'],
      },
    ];
  });
  if (!contexts.length)
    throw new Error(
      `${file} has no complete context. If yours is split over several files, join them with "kubectl config view --flatten".`,
    );
  return contexts.sort((a, b) => Number(b.current) - Number(a.current));
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
