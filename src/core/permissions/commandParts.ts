/**
 * Decides whether a shell command only reads, and which files it would read.
 *
 * Fail closed: anything this parser does not fully understand is `null`, and the command asks as before. Options are
 * listed when they are allowed, never when they are forbidden: programs accept abbreviations (`sort --o=file`) and
 * combined letters (`git grep -nO`), so a list of forbidden options always misses some.
 *
 * Only for sh, bash, zsh, dash and ksh, and only while `CDPATH` is not set (it changes where `cd` goes) and each
 * program is found outside the workspace. The caller also runs today's checks (guardrails, protected paths, hidden
 * characters) on the command as written, and sets `GIT_OPTIONAL_LOCKS=0`, so that `git status` writes nothing.
 */

import * as path from 'node:path';
import picomatch from 'picomatch';
import type { WorkspacePort } from '../ports';
import { policyPaths, resolveAndVerify } from '../security/paths';
import type { CommandPartCheck } from './commands';
import { isProtectedPath } from './policy';

export interface CommandWord {
  text: string;
  /** Holds a `*` the shell expands. */
  glob: boolean;
}

export interface CommandPart {
  /** What joins this part to the previous one. */
  op: '' | '|' | '&&' | '||' | ';';
  words: CommandWord[];
}

/** Something a read-only command opens or lists, relative to `base` (itself relative to the working directory). */
export interface ReadTarget {
  path: string;
  base: string;
  glob: boolean;
  /** `content`: the text reaches the model. `names`: only names, sizes or counts do. */
  reads: 'content' | 'names';
  walk?: Walk;
  /** Git runs here, and uses the repository it finds in this folder or above. */
  repository?: boolean;
}

/** What a program that walks folders leaves out. */
interface Walk {
  /** Hidden folders, and hidden files unless `only` names them. */
  skipsHidden?: boolean;
  /** Folder names it never enters. */
  without?: readonly string[];
  /** File name patterns; other files stay closed. */
  only?: readonly string[];
}

/** Splits a command into simple commands, or returns null when it uses anything else than plain words. */
export function splitCommand(command: string): CommandPart[] | null {
  // Any blank or invisible character besides space, tab and newline may be read differently by the shell.
  if (/[\p{Cc}\p{Cf}]|[^\S ]/u.test(command.replace(/[\t\n]/g, ' '))) return null;
  const parts: CommandPart[] = [];
  let op: CommandPart['op'] = '';
  let words: CommandWord[] = [];
  let text = '';
  let glob = false;
  let open = false;
  const endWord = () => {
    if (open) words.push({ text, glob });
    text = '';
    glob = open = false;
  };
  const endPart = (next: CommandPart['op']) => {
    endWord();
    if (!words.length) return false;
    parts.push({ op, words });
    words = [];
    op = next;
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      text += command.slice(i + 1, end);
      open = true;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; command[j] !== '"'; j++) {
        const q = command[j];
        if (q === undefined || q === '$' || q === '`' || q === '!') return null;
        if (q === '\\' && /["\\$`\n]/.test(command[j + 1] ?? '')) j++;
        if (command[j] === '\n' && command[j - 1] === '\\') continue;
        text += command[j];
      }
      open = true;
      i = j;
    } else if (c === '\\') {
      if (next === undefined) return null;
      i++;
      if (next === '\n') continue;
      text += next;
      open = true;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '#' && !open) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (c === '\n') {
      if ((words.length || open) && !endPart(';')) return null;
    } else if (c === ';') {
      if (!endPart(';')) return null;
    } else if (c === '|') {
      if (next === '&') return null;
      if (!endPart(next === '|' ? '||' : '|')) return null;
      if (next === '|') i++;
    } else if (c === '&') {
      if (next !== '&' || !endPart('&&')) return null;
      i++;
    } else if (c === '>') {
      // Only `2>&1` and output that is thrown away.
      const m = /^>(?: *\/dev\/null|& ?1)(?=[\s;|&]|$)/.exec(command.slice(i));
      if (!m || (open && !/^[12]$/.test(text))) return null;
      text = '';
      open = false;
      i += m[0].length - 1;
    } else if (c === '*') {
      text += c;
      open = glob = true;
    } else if (c === '~' && /[A-Za-z0-9^]$/.test(text)) {
      text += c; // HEAD~1. Elsewhere a shell may read it as the home folder.
    } else if ('$`<(){}~!#?[]'.includes(c)) {
      return null;
    } else {
      text += c;
      open = true;
    }
  }
  endWord();
  if (words.length) parts.push({ op, words });
  else if (op && op !== ';') return null;
  return parts.length ? parts : null;
}

/** The options a program may get. `long` names end with `=` when they take a value. */
interface Options {
  flags?: string;
  values?: string;
  long?: readonly string[];
  /** Accepts `-20`. */
  count?: boolean;
}

/** The words that are not options, or null when an option is not in the list. `values` collects what options take. */
function operands(args: readonly CommandWord[], o: Options, values: Record<string, string[]> = {}): CommandWord[] | null {
  const rest: CommandWord[] = [];
  const take = (name: string, value: string | undefined) => value !== undefined && (values[name] ??= []).push(value);
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === '--') return [...rest, ...args.slice(i + 1)];
    if (t === '-' || !t.startsWith('-')) {
      rest.push(args[i]!); // `-` counts: the second name after it may be written to
      continue;
    }
    if (o.count && /^-\d+$/.test(t)) continue;
    if (t.startsWith('--')) {
      const name = t.slice(2).split('=', 1)[0]!;
      const valued = o.long?.includes(`${name}=`) ?? false;
      if (!valued && (t.includes('=') || !o.long?.includes(name))) return null;
      if (valued) take(name, t.includes('=') ? t.slice(t.indexOf('=') + 1) : args[++i]?.text);
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      if (o.values?.includes(t[k]!)) {
        take(t[k]!, k === t.length - 1 ? args[++i]?.text : t.slice(k + 1));
        break;
      }
      if (!o.flags?.includes(t[k]!)) return null;
    }
  }
  return rest;
}

type Reads = { targets: CommandWord[]; reads: ReadTarget['reads']; walk?: Walk } | null;

const NOTHING: Reads = { targets: [], reads: 'names' };
const names = (targets: CommandWord[] | null): Reads => targets && { targets, reads: 'names' };
const content = (targets: CommandWord[] | null): Reads => targets && { targets, reads: 'content' };
const HERE: CommandWord = { text: '.', glob: false };

/** Programs none of whose options write or run anything. Every word may name a file. */
const HARMLESS_NAMES = new Set('ls pwd echo printf stat du df wc basename dirname realpath readlink which true test uname whoami sleep tr exit'.split(' '));
const HARMLESS_CONTENT = new Set('cat head nl cut paste column fold rev cmp comm'.split(' '));
/**
 * `<name> --version`, and nothing else. Many tools do not belong here: yarn, cargo, go or mvn start the program or the
 * plugins that files of the workspace name, even to print their version.
 */
const VERSIONED = new Set('git node npm python python3 docker'.split(' '));

const FIND_TESTS = new Set('-print -print0 -empty -not -o -or -a -and -prune -depth -xdev -mount'.split(' '));
const FIND_VALUES = new Set('-name -iname -path -ipath -type -maxdepth -mindepth -size -mtime -mmin -newer -regex -iregex -perm'.split(' '));

const LOG: Options = {
  flags: 'isw',
  values: 'n',
  count: true,
  long: 'oneline graph all decorate decorate= no-decorate stat shortstat numstat name-only name-status summary format= pretty pretty= date= since= until= after= before= author= grep= max-count= no-merges merges first-parent reverse follow abbrev-commit no-color no-patch'.split(' '),
};
const LISTS_CHANGES = new Set(['--stat', '--shortstat', '--numstat', '--name-only', '--name-status', '--summary', '--no-patch']);

function git(args: readonly CommandWord[]): Reads {
  const rest = args[0]?.text === '--no-pager' ? args.slice(1) : args;
  const [sub, ...a] = rest;
  const lists = a.some((w) => LISTS_CHANGES.has(w.text));
  switch (sub?.text) {
    case 'status':
      return names(operands(a, { flags: 'sbu', long: ['short', 'branch', 'porcelain', 'porcelain=', 'ignored', 'untracked-files='] }));
    case 'log':
      return names(operands(a, LOG));
    // Without one of these options they print the changed text, protected files included: git_diff and git_show filter it.
    case 'diff':
    case 'show':
      return lists ? names(operands(a, { ...LOG, long: [...LOG.long!, 'cached', 'staged'] })) : null;
    case 'branch': {
      const o = operands(a, { flags: 'arv', long: ['all', 'remotes', 'list', 'show-current', 'no-color'] });
      return o && !o.length ? NOTHING : null; // a name creates a branch
    }
    case 'tag':
    case 'remote':
      return a.length ? null : NOTHING;
    case 'stash':
      return a.length === 1 && a[0]!.text === 'list' ? NOTHING : null;
    case 'rev-parse':
      return names(operands(a, { long: ['show-toplevel', 'abbrev-ref', 'short', 'short=', 'verify', 'is-inside-work-tree', 'git-dir', 'show-prefix'] }));
    case 'ls-files':
      return names(operands(a, { flags: 'cdmo', long: ['cached', 'deleted', 'modified', 'others', 'exclude-standard'] }));
    case 'describe':
      return names(operands(a, { long: ['tags', 'always', 'dirty', 'abbrev=', 'long'] }));
    case 'blame':
      return content(operands(a, { flags: 'wlse', values: 'L', long: ['date='] }));
    default:
      return null;
  }
}

/** `--include=*.ts` without quotes: no file has such a name, so the shell leaves it as it is. */
const PATTERN_OPTION = /^--(?:include|exclude|exclude-dir|glob)=/;

function reads(part: CommandPart): Reads {
  const r = partTargets(part);
  if (!r) return null;
  // `.*` also stands for the parent folder, and only the last segment of a path is expanded here.
  if (r.targets.some((w) => w.glob && !/^(?:[^*]*\/)?(?!\.)[^/]*$/.test(w.text))) return null;
  // A `*` anywhere else becomes one or more words: `grep .*` would take a file name as its pattern and read the others.
  const misplaced = part.words.slice(1).some((w) => w.glob && !PATTERN_OPTION.test(w.text) && !r.targets.includes(w));
  return misplaced ? null : r;
}

function partTargets(part: CommandPart): Reads {
  const name = part.words[0]!.text;
  const args = part.words.slice(1);
  if (part.words[0]!.glob) return null;
  if (args.length === 1 && args[0]!.text === '--version' && VERSIONED.has(name)) return NOTHING;
  if (name === 'command') return args.length === 2 && args[0]!.text === '-v' ? NOTHING : null;
  // Every word counts, options and their values included.
  const every = () => args.flatMap((w) => [w, ...(w.text.includes('=') ? [{ ...w, text: w.text.slice(w.text.indexOf('=') + 1) }] : [])]);
  // GNU `du` and `wc` take file names from inside a file (`--files0-from`, which may be shortened) and print those they
  // do not find, so its text. An expanded `*` could be a file called like that option.
  if ((name === 'du' || name === 'wc') && args.some((w) => w.text.startsWith('--f') || (w.glob && /^[*-]/.test(w.text)))) return null;
  if (HARMLESS_NAMES.has(name)) return names(every());
  if (HARMLESS_CONTENT.has(name)) return content(every());
  // From here on an expanded `*` could turn a file called `-delete` into an option.
  if (args.some((w) => w.glob && /^[*-]/.test(w.text) && !PATTERN_OPTION.test(w.text))) return null;
  switch (name) {
    case 'tail': // not -f, which never ends
      return content(operands(args, { flags: 'qvr', values: 'nc', count: true, long: ['lines=', 'bytes=', 'quiet'] }));
    case 'sort':
      return content(operands(args, { flags: 'nrufhVgsbdMc', values: 'kt', long: ['numeric-sort', 'reverse', 'unique', 'ignore-case', 'human-numeric-sort', 'version-sort', 'stable', 'key=', 'field-separator='] }));
    case 'uniq': {
      const o = operands(args, { flags: 'cdui', values: 'fsw', long: ['count', 'repeated', 'unique', 'ignore-case'] });
      return o && o.length <= 1 ? content(o) : null; // the second name is written to
    }
    case 'diff':
      return content(operands(args, { flags: 'uqwbBiyacNs', values: 'UC', long: ['brief', 'unified', 'unified=', 'ignore-all-space', 'ignore-space-change', 'side-by-side', 'color='] }));
    case 'file':
      return names(operands(args, { flags: 'biI', long: ['brief', 'mime', 'mime-type', 'mime-encoding'] }));
    case 'tree':
      return names(operands(args, { flags: 'adfiFpsDhCn', values: 'LIP', long: ['dirsfirst', 'noreport', 'gitignore', 'prune', 'filelimit='] }));
    case 'jq': {
      const o = operands(args, { flags: 'rcnesSMj', long: ['raw-output', 'compact-output', 'null-input', 'exit-status', 'slurp', 'sort-keys', 'tab'] });
      // `env` and `$ENV` hold credentials; modules and `input_filename` reach other files.
      return o?.length && !/\benv\b|\$ENV|\$__|\b(?:import|include|input_filename|get_search_list)\b/.test(o[0]!.text) ? content(o.slice(1)) : null;
    }
    case 'sed': {
      const o = operands(args, { flags: 'nE' });
      const line = '(?:\\d+|\\$)';
      const print = new RegExp(`^${line}(?:,${line})?p(?:;${line}(?:,${line})?p)*$`);
      // One substitution and nothing after its last delimiter but `g`, `I`, `p` or a number: never `e` (runs) or `w` (writes).
      const replace = /^s([/|#,])(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gIp\d]*$/;
      const script = o?.[0]?.text ?? '';
      const safe = replace.test(script) || (args.some((w) => w.text === '-n') && print.test(script));
      return o && safe ? content(o.slice(1)) : null;
    }
    case 'find': {
      const targets: CommandWord[] = [];
      let i = 0;
      for (; i < args.length && !/^[-(]/.test(args[i]!.text); i++) targets.push(args[i]!);
      for (; i < args.length; i++) {
        const t = args[i]!.text;
        if (FIND_VALUES.has(t)) i++;
        else if (!FIND_TESTS.has(t) && t !== '(' && t !== ')') return null;
      }
      return names(targets);
    }
    case 'grep':
    case 'egrep':
    case 'fgrep': {
      const values: Record<string, string[]> = {};
      const o = operands(args, {
        flags: 'rnilLvwxcoEFPHhsqaI',
        values: 'mABCe',
        count: true,
        long: ['include=', 'exclude=', 'exclude-dir=', 'color=', 'recursive', 'line-number', 'ignore-case', 'files-with-matches', 'count', 'only-matching', 'extended-regexp', 'fixed-strings', 'word-regexp', 'invert-match', 'no-messages', 'no-filename', 'with-filename', 'max-count=', 'context=', 'after-context=', 'before-context='],
      }, values);
      if (!o) return null;
      const files = values.e ? o : o.slice(1);
      const recursive = args.some((w) => /^-[a-zA-Z]*r/.test(w.text) || w.text === '--recursive');
      const without = (values['exclude-dir'] ?? []).filter((v) => /^[\w.-]+$/.test(v));
      return { targets: files.length || !recursive ? files : [HERE], reads: 'content', walk: { without, only: values.include } };
    }
    case 'rg': {
      const values: Record<string, string[]> = {};
      const o = operands(args, {
        flags: 'niSswxFlcovUNHIP',
        values: 'ABCmgtTe',
        long: ['files', 'glob=', 'type=', 'type-not=', 'line-number', 'no-line-number', 'heading', 'no-heading', 'ignore-case', 'smart-case', 'fixed-strings', 'word-regexp', 'count', 'count-matches', 'files-with-matches', 'only-matching', 'multiline', 'max-count=', 'max-depth=', 'context=', 'after-context=', 'before-context=', 'color=', 'sort=', 'stats', 'json'],
      }, values);
      if (!o) return null;
      // A glob also opens the hidden files it matches, so only plain extensions are understood.
      const only = [...(values.g ?? []), ...(values.glob ?? [])].filter((g) => !g.startsWith('!'));
      if (only.some((g) => !/^\*\.(?:\w+|\{\w+(?:,\w+)*\})$/.test(g))) return null;
      const files = values.e || args.some((w) => w.text === '--files') ? o : o.slice(1);
      return { targets: files.length ? files : [HERE], reads: 'content', walk: { skipsHidden: true, only: only.length ? only : undefined } };
    }
    case 'git':
      return git(args);
    default:
      return null;
  }
}

/** More `cd` than this and the command asks. */
const MAX_FOLDERS = 8;

/**
 * What each part of a command reads, or null for a part that may do more than read. After a `cd`, whether it worked is
 * unknown (`cd x || true; cat y`), so what follows is listed from every folder the shell could be in.
 */
export function partReads(parts: readonly CommandPart[]): Array<ReadTarget[] | null> {
  let bases = ['.'];
  return parts.map((part) => {
    const [name, to, extra] = part.words;
    if (name!.text === 'cd') {
      if (!to || extra || to.glob || to.text.startsWith('-') || bases.length * 2 > MAX_FOLDERS) return null;
      const from = bases;
      bases = [...from, ...from.map((b) => path.posix.join(b, to.text))];
      return from.map((base) => ({ path: to.text, base, glob: false, reads: 'names' }));
    }
    const r = reads(part);
    if (!r) return null;
    const found = r.targets.flatMap((w) => bases.map((base) => ({ path: w.text, base, glob: w.glob, reads: r.reads, ...(r.walk ? { walk: r.walk } : {}) })));
    if (name!.text !== 'git') return found;
    return [...bases.map((base) => ({ path: '.', base, glob: false, reads: 'names' as const, repository: true })), ...found];
  });
}

export interface ReadCheck {
  /** Absolute folder the command runs in. */
  cwd: string;
  workspace: WorkspacePort;
  protectedPaths: readonly string[];
}

/** What one command may list and check, about half a second. Past this it asks: `search_files` never does. */
const MAX_LISTED = 20_000;
const MAX_CHECKED = 4_000;

/** Whether `read_file` would open everything these targets name without asking. */
export async function targetsAreReadable(targets: readonly ReadTarget[], c: ReadCheck): Promise<boolean> {
  let listed = 0;
  let checked = 0;
  const isOpen = async (absolute: string) => {
    const paths = await policyPaths(await resolveAndVerify(absolute, c.workspace), c.workspace);
    return !paths.some((p) => isProtectedPath(p, c.protectedPaths));
  };
  const folderIsOpen = async (folder: string, walk: Walk): Promise<boolean> => {
    if (!walk.only && !(await isOpen(path.join(folder, 'x')))) return false; // `**/.git/**` covers all of it
    for (const e of await c.workspace.readDirectory(folder)) {
      if (++listed > MAX_LISTED) return false;
      const child = path.join(folder, e.name);
      const hidden = !!walk.skipsHidden && e.name.startsWith('.');
      if (e.type === 'directory') {
        if (!hidden && !walk.without?.includes(e.name) && !(await folderIsOpen(child, walk))) return false;
      } else if (walk.only ? picomatch.isMatch(e.name, walk.only as string[], { dot: true, nocase: true }) : !hidden) {
        if (++checked > MAX_CHECKED || !(await isOpen(child))) return false;
      }
    }
    return true;
  };
  /**
   * A cloned project can carry, as plain files, a repository whose configuration runs programs: Git uses any folder
   * with a `HEAD` file it meets on its way up. A `.git` folder cannot be cloned, so it is the user's own.
   */
  const repositoryIsOwn = async (folder: string) => {
    const root = (await resolveAndVerify(folder, c.workspace)).root.path;
    for (let dir = folder; ; dir = path.dirname(dir)) {
      if (await c.workspace.stat(path.join(dir, 'HEAD'))) return false;
      if (dir === root || dir === path.dirname(dir)) return true;
    }
  };
  try {
    for (const t of targets) {
      // After a linked folder, `..` is not the folder the path seems to name.
      if (/(?:^|\/)\.\.(?:\/|$)/.test(t.path)) return false;
      const absolute = path.resolve(c.cwd, t.base, t.path);
      if (t.repository && !(await repositoryIsOwn(absolute))) return false;
      let found = [absolute];
      if (t.glob) {
        const folder = path.dirname(absolute);
        const pattern = path.basename(absolute);
        if (folder.includes('*')) return false;
        const matches = picomatch(pattern, { dot: pattern.startsWith('.'), nobrace: true, noextglob: true });
        const list = (await c.workspace.stat(folder)) ? await c.workspace.readDirectory(folder) : [];
        found = list.filter((e) => matches(e.name)).map((e) => path.join(folder, e.name));
      }
      for (const f of found) {
        await resolveAndVerify(f, c.workspace); // throws outside the workspace, links included
        if (t.reads === 'names') continue;
        const stat = await c.workspace.stat(f);
        if (stat && !(stat.type === 'directory' ? await folderIsOpen(f, t.walk ?? {}) : await isOpen(f))) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * What each part of a command needs, or null when the command is not understood and asks as a whole. Reads the
 * workspace, so it runs while the call is prepared; `askingParts` then applies the user's allowed commands.
 */
export async function checkCommand(command: string, c: ReadCheck): Promise<CommandPartCheck[] | null> {
  const parts = splitCommand(command);
  if (!parts) return null;
  const checks: CommandPartCheck[] = [];
  for (const [i, targets] of partReads(parts).entries()) {
    const { words, op } = parts[i]!;
    const plain = words.every((w) => !w.glob && /^[\w@%+=:,./-]+$/.test(w.text));
    checks.push({
      text: words.map((w) => w.text).join(' '),
      program: words[0]!.text,
      reads: !!targets && (await targetsAreReadable(targets, c)),
      // An allowed command may start a pipe, but nothing may be piped into it.
      allowable: plain && op !== '|',
    });
  }
  return checks;
}
