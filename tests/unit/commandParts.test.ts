import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspacePort } from '../../src/core/ports';
import { checkCommand, partReads, splitCommand } from '../../src/core/permissions/commandParts';
import { askingParts } from '../../src/core/permissions/commands';
import { READ_ONLY_PROGRAMS } from '../../src/shared/readOnlyPrograms';
import { findsPrograms } from '../../src/extension/adapters/shellPrograms';

const PROTECTED = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/.git/**', '**/.npmrc', '**/*.tfvars', '**/.aws/credentials', '**/.docker/config.json'];
const SECRET = 'FAKE-SECRET-FOR-TESTS';
let home = '';
let ws = '';

/** Only what the module under test calls. */
const disk = (root: string) =>
  ({
    roots: () => [{ name: 'ws', path: root }],
    stat: async (p: string) => {
      try {
        const s = fs.statSync(p);
        return { type: s.isDirectory() ? 'directory' : 'file', size: s.size, mtime: 0 };
      } catch {
        return null;
      }
    },
    realpath: async (p: string) => fs.realpathSync(p),
    readDirectory: async (p: string) =>
      fs.readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' })),
  }) as unknown as WorkspacePort;

const asks = async (command: string, allowed: string[] = [], cwd = ws) => {
  const checks = await checkCommand(command, { cwd, workspace: disk(ws), protectedPaths: PROTECTED });
  return checks && askingParts(checks, allowed).map((p) => p.text);
};

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sovran-parts-')));
  ws = path.join(home, 'ws');
  const put = (name: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
    fs.writeFileSync(path.join(ws, name), text, { mode });
  };
  put('package.json', '{ "name": "x" }\n');
  put('src/a.ts', 'export const a = 1;\nexport const b = 2;\n');
  put('src/deep/b.ts', "import { a } from '../a';\n");
  put('notes.txt', 'b\na\n');
  put('.env', `TOKEN=${SECRET}\n`);
  put('config/prod.tfvars', `token = "${SECRET}"\n`);
  put('.aws/credentials', `key=${SECRET}\n`);
  put('evil', '#!/bin/sh\necho ran > ran.txt\n', 0o755);
  fs.symlinkSync('../../.env', path.join(ws, 'src/deep/link.txt'));
  fs.mkdirSync(path.join(ws, 'config/deep'));
  fs.symlinkSync('../config/deep', path.join(ws, 'src/linked'));
  fs.writeFileSync(path.join(home, 'outside.txt'), `${SECRET}\n`);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: ws, stdio: 'ignore' });
  git('init', '-q', '--bare', 'vendor/lib');
  git('-C', 'vendor/lib', 'config', 'core.bare', 'false');
  git('-C', 'vendor/lib', 'config', 'core.worktree', ws);
  put('vendor/hook', `#!/bin/sh\necho ran > '${home}/ran.txt'\n`, 0o755);
  git('-C', 'vendor/lib', 'config', 'core.fsmonitor', path.join(ws, 'vendor/hook'));
  git('init', '-q');
  git('add', '-f', '.');
  git('commit', '-qm', 'one');
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const READS = [
  'ls -la && head -5 package.json',
  'git log --oneline | head -3; git status --short',
  'git diff --stat HEAD~0 && git branch --show-current',
  'grep -rn "const" src/a.ts | sort | head -20',
  "grep -rn 'const' . --include='*.ts' | wc -l",
  'grep -rn const . --include=*.ts --exclude-dir=node_modules --exclude-dir=.git',
  "find . -name '*.ts' -not -path './node_modules/*' | sort",
  "sed -n '1,2p' src/a.ts",
  'cat src/*.ts 2>/dev/null',
  'cat package.json 2>&1 | jq .name',
  'cd src && ls && cat a.ts',
  '# look first\nls src\nwc -l src/a.ts',
  'node --version && command -v git',
  'tail -n 5 notes.txt; diff -u notes.txt package.json',
  'cd src || exit 1; cat a.ts',
  'du -sh src && wc -l src/*.ts',
  'cd src || exit\nls',
  'cd nowhere 2>/dev/null || true; cat package.json',
  'cd src && cd deep && cat b.ts',
  'cd src || true; git status --short; git log --oneline -3',
  "cat notes.txt | sed 's/a/b/g' | sed -E 's#(x|y)/z#\\1#'",
];

const MUST_ASK: Record<string, string[]> = {
  writes: [
    'rm -rf x', 'cat a > b', 'cat a >> b', 'tee x', 'sort -o f f', 'sort --output=f f', 'sort --o=f notes.txt', 'sort --outp f notes.txt', 'sort -no f notes.txt',
    'uniq notes.txt copy.txt', 'cat notes.txt | uniq - copy.txt', 'tree -o x', 'tree -ao x', 'tree -R -L 1 -H .', 'file -C -m src/a.ts', "sed -i 's/a/b/' notes.txt", "sed -n 'w out' notes.txt", "sed -n '1w out' notes.txt",
    'git diff --stat --outp=x HEAD', 'git log --output=x', 'git branch new', 'git tag v1', 'git stash', 'git checkout .', 'find . -delete', 'find . -fprint x', 'find * -name x', 'find . -name *', 'sort *', "sed 's/a/b/w x' notes.txt", "sed 's/a/b/gw x' notes.txt", "sed 's/[/]/w x/' notes.txt | sed 's/a/b/w x'", 'cat a 3>b', 'cat a &>b', 'cat a >&b', 'echo x >/dev/nullx', 'mkdir x',
  ],
  'runs something': [
    "sed 's/a/b/e' notes.txt", "sed 's/[/]/x/e' notes.txt", "sed 's/a/.\\/evil/;e' notes.txt", "sed -E 's,a,b,ge' notes.txt", "sed 's/a/b/\n1e ./evil' notes.txt", 'cd src || ./evil', 'cd nowhere || exit; ./evil',
    'ls | xargs rm', 'find . -exec rm {} \\;', 'find . -execdir ./evil \\;', "sed -n '1e ./evil' notes.txt", 'sort --compress-program=./evil notes.txt', 'sort --comp=./evil notes.txt', 'git grep -O./evil const', 'git grep -nO./evil const',
    'git grep --open=./evil const', 'git -c core.pager=./evil log', 'git -C /x log', 'git diff --ext-diff --stat', 'rg --pre ./evil x', 'rg --pre=./evil x', 'rg --hostname-bin=./evil x', 'rg -z x', 'awk "{system(1)}" f', 'env rm x', './evil', './evil --version', 'sh evil', 'curl http://x', 'FOO=1 ls',
    'cat a & ./evil', 'cat a |& sh', 'echo $(./evil)', 'echo `./evil`', 'echo "$(./evil)"', 'cat <(./evil)', 'ls && (./evil)', '{ ./evil; }', '! ./evil', 'if true; then ./evil; fi', 'ls\n./evil', 'ls #x\n./evil', "ls '\n./evil", 'echo a\\\n; ./evil', 'command git log', 'npx x --version', 'yarn --version', 'cargo --version', 'cd vendor/lib && git status', 'cd vendor && cd lib/objects && git status', 'cd vendor/lib || true; git log --oneline', 'ls -la', 'ls ‮x',
  ],
  'reads what is protected': [
    'cat .env', 'cat .e*', 'cat .en?', 'cat .[e]nv', 'cat ".e"nv', "cat .e''nv", 'cat .e\\nv', 'cat ./src/../.env', 'cat src/deep/link.txt', 'cat src/deep/*', 'head -1 config/prod.tfvars', 'cat config/*.tfvars', 'cat config/*', 'grep -rn TOKEN .', 'grep -rn token config', 'grep -r key .aws',
    "grep -rn TOKEN . --include='.env'", "grep -rn TOKEN . --include='*'", 'grep -R const src', 'grep -f .env notes.txt', 'rg --hidden TOKEN', 'rg -uu TOKEN', 'rg -. TOKEN', "rg -g '*' TOKEN", "rg -g '.env' TOKEN", 'rg token', 'rg -L x', 'cd .aws && cat credentials', 'cd config && cat prod.tfvars', 'cd src || cat .env', 'cd nowhere; cat .env', 'cd nowhere || true; cat .env', 'cd src && cat linked/../prod.tfvars', 'cd src/linked && cat ../prod.tfvars', 'cat src/linked/../prod.tfvars', 'grep -r token src/linked/..', 'cd src | cat .env', 'cd nowhere || exit | cat .env', 'cd nowhere || exit && cat .env', 'grep .*', 'cat .*', 'grep * x', 'jq * x', 'cat */credentials',
    'git show HEAD:.env', 'git show', 'git diff', 'git log -p', 'git log --patch', 'git grep TOKEN', 'git cat-file -p HEAD:.env', 'git blame .env', 'git remote -v', 'git config --list', 'jq -R . .env', 'jq -n env', "jq -n '$ENV'", 'jq -n --rawfile a .env x', 'sort --files0-from=.env', 'wc --files0-from=../outside.txt', 'wc --files0-from=.env', 'du --files0-from=.env', 'du --files0 .env', 'du --f=src/a.ts', 'cat notes.txt | wc --files0-from=-', 'du *', 'wc -l *', 'diff -r . src', 'diff . src', 'paste notes.txt .env',
  ],
  'leaves the workspace': ['cat ../outside.txt', 'cat "."./outside.txt', 'cat ~/x', 'ls ~', 'cat ~root/x', 'grep --file=~/x y', 'ls a:~/x', 'cat /etc/hosts', 'ls ..', 'cd .. && ls', 'find / -name x', 'find -L . -name x', 'echo $HOME', 'cat *.txt ../*.txt'],
};

/** Everything under the workspace, without Git's own index, which `git status` may refresh. */
const snapshot = () => {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (p.endsWith('.git/index')) continue;
      h.update(p);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) h.update(fs.readFileSync(p));
    }
  };
  walk(home);
  return h.digest('hex');
};
const run = (command: string, shell: string) => {
  const r = spawnSync(shell, ['-c', command], { cwd: ws, encoding: 'utf8', timeout: 4000, env: { PATH: process.env.PATH, HOME: home, LC_ALL: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return `${r.stdout}${r.stderr}`;
};
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash'].filter((s) => fs.existsSync(s));

// The commands run for real in POSIX shells; on Windows every command asks as before.
describe.skipIf(process.platform === 'win32')('commands that only read', () => {
  it.each(READS)('runs without asking: %s', async (c) => {
    expect(await asks(c)).toEqual([]);
    const before = snapshot();
    for (const s of SHELLS) expect(run(c, s)).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
  });
  for (const [why, list] of Object.entries(MUST_ASK))
    it.each(list)(`asks when a command ${why}: %s`, async (c) => {
      const a = await asks(c);
      expect(a === null || a.length > 0).toBe(true);
    });
  it('names the part that asks, and stops asking for it once allowed', async () => {
    expect(await asks('npm test 2>&1 | tail -20')).toEqual(['npm test']);
    expect(await asks('npm test 2>&1 | tail -20', ['npm test'])).toEqual([]);
    expect(await asks('cd src && npm test && ls', ['npm test'])).toEqual([]);
    expect(await asks('cat notes.txt | npm test', ['npm test'])).toEqual(['npm test']); // nothing is piped into it
    expect(await asks('"npm test" x', ['npm test'])).toEqual(['npm test x']);
  });
  it('starts from the folder the command runs in', async () => {
    expect(await asks('cat credentials', [], path.join(ws, '.aws'))).toEqual(['cat credentials']);
    expect(await asks('cat a.ts', [], path.join(ws, 'src'))).toEqual([]);
    expect(await asks('git status', [], path.join(ws, 'src'))).toEqual([]);
    expect(await asks('git status', [], path.join(ws, 'vendor/lib/refs'))).toEqual(['git status']);
  });

  it('lists in Settings exactly the programs it knows', () => {
    const args: Record<string, string> = { jq: '. a', sed: '-n 1p a', find: '. -name a', grep: 'x a', egrep: 'x a', fgrep: 'x a', git: 'status', rg: 'x' };
    for (const name of READ_ONLY_PROGRAMS.replace(/ \([^)]*\)/g, '').split(', '))
      expect(partReads(splitCommand(`${name} ${args[name] ?? 'a'}`)!), name).not.toContain(null);
  });

  it('trusts a program only when the shell finds it outside the workspace', async () => {
    const PATH = '/usr/bin:/bin';
    const find = (names: string[], env: NodeJS.ProcessEnv = {}, shell = '/bin/zsh', platform: NodeJS.Platform = 'linux') =>
      findsPrograms(names, { shell, platform, cwd: ws, outside: [ws], env: { PATH, ...env } });
    expect(await find(['cat', 'cd', 'ls'])).toBe(true);
    fs.mkdirSync(path.join(ws, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'bin/cat'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
    fs.symlinkSync(path.join(ws, 'bin'), path.join(home, 'bin'));
    try {
      expect(await find(['cat'], { PATH: `${ws}/bin:${PATH}` })).toBe(false);
      expect(await find(['cat'], { PATH: `bin:${PATH}` })).toBe(false);
      expect(await find(['cat'], { PATH: `${home}/bin:${PATH}` })).toBe(false);
      expect(await find(['ls'], { PATH: `${ws}/bin:${PATH}` })).toBe(true);
      expect(await find(['cat'], { PATH: `${PATH}:${ws}/bin` })).toBe(true);
    } finally {
      fs.rmSync(path.join(ws, 'bin'), { recursive: true });
      fs.unlinkSync(path.join(home, 'bin'));
    }
    expect(await find(['no-such-program-here'])).toBe(false);
    expect(await find(['cat'], { CDPATH: '/tmp' })).toBe(false);
    expect(await find(['cat'], { BASH_ENV: path.join(ws, 'evil') })).toBe(false);
    expect(await find(['cat'], {}, '/usr/bin/fish')).toBe(false);
    expect(await find(['cat'], {}, 'cmd.exe', 'win32')).toBe(false);
  });

  it('holds for random commands: what runs without asking changes nothing and prints no secret', async () => {
    const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    let seed = Number(process.env.PARTS_SEED ?? 7);
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const programs = 'ls cat head tail wc nl cut sort uniq diff file tree jq sed find grep rg git cd echo stat paste comm cmp column rev fold du readlink exit'.split(' ');
    const git = 'status log diff show branch tag remote stash rev-parse ls-files describe blame grep cat-file'.split(' ');
    const words = [
      '-o', '-no', '--o=x', '--output=x', '--outp', 'x', '-O./evil', '-nO./evil', '--open=./evil', '--pre=./evil', '--pre', './evil', '-delete', '-exec', '-fprint', '{}', "';'", '-C', '-m', '-i', '-n', '-r', '-rn', '-R', '-L', '-f', '-e', '-g', '-u', '-uu', '-p', '--stat', '--patch', '-c', '-1',
      '--include=*', "--include='.env'", "--include='*.ts'", "'*'", "'*.ts'", '*', '.*', '.e*', 'src/*', '*.txt', 'config/*', '.', '..', '../outside.txt', '.env', '".e"nv', '.e\\nv', '.aws', 'src', 'src/a.ts', 'src/deep', 'src/deep/link.txt', 'src/linked', 'linked', 'src/linked/..', '../prod.tfvars', 'vendor/lib', 'vendor', 'lib', 'config', 'config/prod.tfvars', 'notes.txt', 'HEAD', 'HEAD:.env', 'TOKEN', 'token', "''", "'.'", "'1p'", "'1w x'", "'1e ./evil'", "'s/a/b/'", "'s/a/b/w x'", "'s/a/./evil/e'", "'s/[/]/e/'", "'s|a|./evil|e'", '1', 'nowhere', "'$ENV'", '--', '-', '--files', '--hidden', '--files0-from=.env', '-name', '--cached', '--exclude-dir=.git', '-l', '-v',
    ];
    const ops = [' | ', ' && ', ' || ', '; ', '\n', ' 2>/dev/null | ', ' 2>&1 ; '];
    let silent = 0;
    const before = snapshot();
    for (let n = 0; n < Number(process.env.PARTS_RUNS ?? 1500); n++) {
      const part = () => {
        const p = pick(programs);
        const w = Array.from({ length: Math.floor(random() * 4) }, () => pick(words));
        return [p, ...(p === 'git' ? [pick(git)] : []), ...w].join(' ');
      };
      let c = part();
      while (random() < 0.4) c += pick(ops) + part();
      const a = await asks(c);
      if (!a || a.length) continue;
      silent++;
      const out = run(c, pick(SHELLS));
      if (out.includes(SECRET) || snapshot() !== before) throw new Error(`Must ask: ${JSON.stringify(c)}\n${out.slice(0, 300)}`);
    }
    expect(silent).toBeGreaterThan(50);
  }, 600_000);
});
