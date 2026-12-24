/**
 * The page of a managed Playwright browser, followed by Sovran (ADR-046). A snapshot of a page can take tens of
 * thousands of tokens and stays in the chat, so the model receives a shorter form of it: after an action only what
 * changed, a small page whole, a large one as an outline to search with `browser_find`.
 */
import { estimateTokens } from '../context/contextManager';

/** The most characters of a page, or of its changes, added to the answer of an action. */
export const PAGE_CHARS = 3_000;
const OUTLINE_CHARS = 1_500;
/** Matches of `browser_find` when the model gives no limit: without one, a common word returns most of the page. */
export const FIND_RESULTS = 10;

/** Roles the browser tools act on. */
const INTERACTIVE = new Set(
  (
    'link button textbox checkbox radio combobox listbox option tab menuitem menuitemcheckbox menuitemradio switch ' +
    'slider spinbutton searchbox treeitem gridcell'
  ).split(' '),
);
/** Regions: their reference allows a snapshot of one part of the page. */
const REGIONS = new Set(
  (
    'main navigation form dialog alertdialog table grid list region banner contentinfo complementary search tablist ' +
    'menu tree article iframe tabpanel group'
  ).split(' '),
);

const YAML = /```yaml\n([\s\S]*?)\n?```/;
const POINTER = / \[cursor=pointer\]/g;
const REF = / \[ref=[^\]]+\]/;
const indentOf = (line: string) => line.length - line.trimStart().length;
const roleOf = (line: string) => /^\s*- ([a-z]+)/.exec(line)?.[1] ?? '';
const nameOf = (line: string) => /^\s*- [a-z]+ ("(?:[^"\\]|\\.)*")/.exec(line)?.[1];

/**
 * A Playwright snapshot without link addresses, pointer marks, unnamed wrappers and the references of what cannot be
 * acted on. Every interactive element, also one that only looks clickable, keeps its reference.
 */
export function compactSnapshot(yaml: string): string {
  const lines: string[] = [];
  // Wrappers that were taken out: what is inside moves up.
  const wrappers: { indent: number; shift: number }[] = [];
  for (const line of yaml.split('\n')) {
    const body = line.trimStart();
    if (!body || body.startsWith('- /url:')) continue;
    const indent = indentOf(line);
    while (wrappers.length && wrappers.at(-1)!.indent >= indent) wrappers.pop();
    const shift = wrappers.at(-1)?.shift ?? 0;
    let text = body.replace(POINTER, '');
    if (text === body) {
      if (/^- generic(?: \[active\])?(?: \[ref=[^\]]+\])?:$/.test(text)) {
        wrappers.push({ indent, shift: shift + 2 });
        continue;
      }
      const role = roleOf(text);
      if (role && !INTERACTIVE.has(role) && !REGIONS.has(role)) text = text.replace(REF, '');
    }
    lines.push(' '.repeat(Math.max(0, indent - shift)) + text);
  }
  const inside = (line: string, n: number) => n < lines.length && indentOf(lines[n]!) > indentOf(line);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    // An item with one thing inside takes one line; an element that lost what it had inside loses its colon.
    if (/^\s*- (listitem|cell|rowgroup|paragraph):$/.test(line) && inside(line, i + 1) && !inside(line, i + 2))
      line = ' '.repeat(indentOf(line)) + lines[++i]!.trimStart();
    out.push(line.endsWith(':') && !inside(line, i + 1) ? line.slice(0, -1) : line);
  }
  return out.join('\n');
}

/** The lines only in `before` and only in `after`, by content: an element that just moved is not a change. */
export function pageChanges(before: string, after: string): string[] {
  const count = (page: string) => {
    const lines = new Map<string, number>();
    for (const line of page.split('\n')) if (line.trim()) lines.set(line.trim(), (lines.get(line.trim()) ?? 0) + 1);
    return lines;
  };
  const old = count(before);
  const now = count(after);
  const only = (a: Map<string, number>, b: Map<string, number>, sign: string) =>
    [...a].filter(([line, n]) => (b.get(line) ?? 0) < n).map(([line]) => `${sign} ${line.replace(/^- /, '')}`);
  return [...only(old, now, '-'), ...only(now, old, '+')];
}

/** Headings and regions of a large page, with how much there is to act on. */
export function pageOutline(page: string): string {
  const lines = page.split('\n');
  const heads: string[] = [];
  lines.forEach((line, i) => {
    if (!/^\s*- (heading|main|navigation|form|dialog|alertdialog|table|search|alert|status)\b/.test(line)) return;
    let head = line.trim().replace(/:$/, '');
    // A heading whose text is inside another element says nothing without it.
    if (roleOf(line) === 'heading' && !nameOf(line) && !line.includes(': ')) {
      for (let j = i + 1; j < lines.length && indentOf(lines[j]!) > indentOf(line); j++) {
        const name = nameOf(lines[j]!);
        if (!name) continue;
        head = head.replace('- heading', `- heading ${name}`);
        break;
      }
    }
    heads.push(head);
  });
  let shown = '';
  for (const head of heads) {
    if (shown.length + head.length > OUTLINE_CHARS) {
      shown += `… ${heads.length} headings and regions in total\n`;
      break;
    }
    shown += `${head}\n`;
  }
  const many = (role: string) => lines.filter((line) => roleOf(line) === role).length;
  return (
    `Page outline (${many('link')} links, ${many('button')} buttons, ${many('textbox')} text fields):\n${shown}` +
    `Use browser_find to locate an element, or browser_snapshot for the whole page (about ${estimateTokens(page)} tokens).`
  );
}

/** What the model already knows of the page, for one connection. */
export class PageView {
  private page = '';
  private url = '';

  /** The answer of `browser_snapshot`, shortened. A part of a page is not what later changes are compared with. */
  snapshot(answer: string, whole: boolean): string {
    const yaml = YAML.exec(answer);
    if (!yaml) return answer;
    const page = compactSnapshot(yaml[1]!);
    if (whole) this.remember(page, answer);
    return answer.replace(YAML, () => page || 'The page is empty.');
  }

  /** The answer of an action, followed by what it did to the page. `opens`: the action goes to a page. */
  after(answer: string, snapshot: string, opens: boolean): string {
    const yaml = YAML.exec(snapshot);
    if (!yaml) return answer;
    const page = compactSnapshot(yaml[1]!);
    const before = this.page;
    const moved = this.remember(page, snapshot) || opens;
    const whole = () => (page.length <= PAGE_CHARS ? `The page now:\n${page || '(empty)'}` : pageOutline(page));
    if (moved) return `${answer}\n${whole()}`;
    const changes = pageChanges(before, page).join('\n');
    if (!changes) return `${answer}\nNothing visible changed on the page.`;
    return `${answer}\n${changes.length <= PAGE_CHARS ? `Changes on the page:\n${changes}` : whole()}`;
  }

  /** The next action shows its page: another tab, or none, is in front now. */
  forget() {
    this.page = this.url = '';
  }

  private remember(page: string, answer: string): boolean {
    const url = /^- Page URL: (.*)$/m.exec(answer)?.[1] ?? '';
    const moved = url !== this.url;
    this.page = page;
    this.url = url;
    return moved;
  }
}

/** Tools that read, or after which a snapshot would open a page again. */
const NOT_FOLLOWED = new Set([
  'browser_snapshot',
  'browser_find',
  'browser_console_messages',
  'browser_network_requests',
  'browser_close',
]);
/** Whether the page is looked at after a call. */
export function followsPage(tool: string, args: Record<string, unknown>): boolean {
  return !NOT_FOLLOWED.has(tool) && !(tool === 'browser_tabs' && ['list', 'close'].includes(String(args.action)));
}
export const opensPage = (tool: string) => /^browser_(navigate|navigate_back|tabs)$/.test(tool);

/** The server names files the model cannot read; the tool that returns the same thing is of use. */
export const readableEvents = (answer: string) =>
  answer.replace(/^- New console entries: .*$/gm, '- New console entries: read them with browser_console_messages');

/**
 * A DevTools snapshot without link addresses and element identifiers: no DevTools tool Sovran offers acts on them.
 */
export function compactDevtoolsSnapshot(answer: string): string {
  return answer.replace(/^( *)uid=\S+ (.*)$/gm, (_all, indent: string, node: string) => {
    if (node.startsWith('RootWebArea')) return indent + node;
    return indent + node.replace(/ url="[^"]*"/g, '').replace(/ (atomic|live="[^"]*"|relevant="[^"]*")(?= |$)/g, '');
  });
}
