import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isInside } from '../../core/security/paths';

/** Shells whose words, quotes and operators `commandParts.ts` reads as they do. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
/** Built into every one of those shells, which never look for them in PATH. */
const BUILT_IN = new Set(['cd', 'command', 'echo', 'exit', 'pwd', 'test', 'true']);
/** Variables that make a shell or a program load a file: it must not be one of the workspace. */
const LOADS_A_FILE = ['BASH_ENV', 'ENV', 'ZDOTDIR', 'RIPGREP_CONFIG_PATH', 'GIT_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'];

/**
 * Whether a command made of these programs does in this shell what their names say. A folder of the workspace in PATH
 * could hold another `cat`. Free of `vscode` imports, so it is unit-testable.
 */
export async function findsPrograms(
  names: readonly string[],
  o: { shell: string; env: NodeJS.ProcessEnv; cwd: string; outside: readonly string[]; platform?: NodeJS.Platform },
): Promise<boolean> {
  const { env } = o;
  if ((o.platform ?? process.platform) === 'win32' || !SHELLS.has(path.basename(o.shell))) return false;
  // `cd src` would go somewhere else.
  if (env.CDPATH !== undefined) return false;
  const folders = await Promise.all(o.outside.map((f) => fs.realpath(f).catch(() => f)));
  const isOutside = async (file: string) => {
    if (!path.isAbsolute(file)) return false;
    const real = await fs.realpath(file).catch(() => file);
    return ![...o.outside, ...folders].some((f) => isInside(f, file) || isInside(f, real));
  };
  for (const name of LOADS_A_FILE) if (env[name] && !(await isOutside(env[name]))) return false;
  for (const name of names) {
    if (BUILT_IN.has(name)) continue;
    if (name.includes('/')) return false;
    let found = false;
    for (const dir of (env.PATH ?? '').split(path.delimiter)) {
      // An empty or relative entry is a folder of wherever the command runs.
      const file = path.join(path.isAbsolute(dir) ? dir : path.join(o.cwd, dir), name);
      const runs = await fs
        .access(file, fs.constants.X_OK)
        .then(async () => (await fs.stat(file)).isFile())
        .catch(() => false);
      if (!runs) continue;
      if (!(await isOutside(file))) return false;
      found = true;
      break;
    }
    if (!found) return false;
  }
  return true;
}
