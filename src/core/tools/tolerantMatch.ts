import { diffArrays } from 'diff';

/**
 * Finds text that a model copied almost right: spaces at the end of a line, another indentation, typographic
 * characters, line numbers in front. It never guesses by similarity: apart from those differences every line must be
 * the same. The caller accepts a result only when it is the only one. Where the new lines could be indented in two
 * ways, nothing is found: the model then reads the file again, which costs a step and spoils nothing.
 */

/** Where the text was found (offsets in the file) and what replaces it, in the file's own style. */
export interface TolerantMatch {
  start: number;
  end: number;
  line: number;
  text: string;
}

/** One character for one character, so that offsets stay valid. */
const TYPOGRAPHIC: ReadonlyArray<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, '-'],
  [/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' '],
];
const plain = (s: string) => TYPOGRAPHIC.reduce((t, [from, to]) => t.replace(from, to), s);

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];
const lineAt = (text: string, offset: number) => text.slice(0, offset).split('\n').length;
/** More than one place is already too many; these are enough for the message. */
const MAX_PLACES = 10;

/** Every place where `search` could be. Only a single result is safe to use. */
export function tolerantMatches(text: string, search: string, replace: string): TolerantMatch[] {
  if (!search.trim()) return [];
  const found = everyRule(text, search, replace);
  if (found.length) return found;
  const bare = withoutLineNumbers(search);
  if (!bare?.text.trim()) return [];
  const numbered = everyRule(text, bare.text, withoutLineNumbers(replace)?.text ?? replace);
  // One line alone could be real content, such as `8080: open`: then the number must be the line it is on.
  return bare.count > 1 ? numbered : numbered.filter((m) => m.line === bare.first);
}

function everyRule(text: string, search: string, replace: string): TolerantMatch[] {
  const found = byCharacter(text, search, replace);
  // The rules overlap: the same lines found twice are one place.
  for (const m of byLine(text, search, replace)) if (!found.some((o) => m.start < o.end && o.start < m.end)) found.push(m);
  return found.sort((a, b) => a.start - b.start);
}

/** Typographic characters only, anywhere in a line. Whole lines without their indentation are left to `byLine`. */
function byCharacter(text: string, search: string, replace: string): TolerantMatch[] {
  const inText = plain(text);
  const wanted = plain(search);
  const found: TolerantMatch[] = [];
  for (let at = inText.indexOf(wanted); at >= 0 && found.length < MAX_PLACES; at = inText.indexOf(wanted, at + 1)) {
    const end = at + search.length;
    const before = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
    if (at > 0 && before && !before.trim() && /^[ \t]*(\n|$)/.test(text.slice(end, end + 200))) continue;
    const own = text.slice(at, end).split('\n');
    found.push({ start: at, end, line: lineAt(text, at), text: merge(search.split('\n'), replace.split('\n'), own, (l) => l).join('\n') });
  }
  return found;
}

/** Whole lines, apart from the spaces that end them and the way they are indented. */
function byLine(text: string, search: string, replace: string): TolerantMatch[] {
  const closed = search.endsWith('\n');
  const wanted = (closed ? search.slice(0, -1) : search).split('\n');
  if (!wanted.some((l) => l.trim())) return [];
  const added = replace === '' ? [] : (replace.endsWith('\n') && closed ? replace.slice(0, -1) : replace).split('\n');
  const lines = text.split('\n');
  const unit = unitOfFile(lines);
  const starts = [0];
  for (const l of lines) starts.push(starts.at(-1)! + l.length + 1);
  const body = (l: string) => plain(l.trimEnd()).slice(indentOf(l.trimEnd()).length);
  const bodies = wanted.map(body);
  const found: TolerantMatch[] = [];
  for (let i = 0; i + wanted.length <= lines.length && found.length < MAX_PLACES; i++) {
    if (!bodies.every((b, k) => b === body(lines[i + k]!))) continue;
    const own = lines.slice(i, i + wanted.length);
    const pairs = wanted.flatMap((l, k): Array<[string, string]> => (l.trim() ? [[indentOf(l), indentOf(own[k]!)]] : []));
    // A first line is often copied from its first letter on, with the others as they are in the file.
    const first = wanted[0]!.trim() && !indentOf(wanted[0]!) && indentOf(own[0]!) ? indentOf(own[0]!) : null;
    const next = added.slice(first !== null && added[0] && !indentOf(added[0]) ? 1 : 0).filter((l) => l.trim()).map(indentOf);
    const indent = agreed([ruleFor(pairs, next, unit), ...(first === null ? [] : [ruleFor(pairs.slice(1), next, unit)])], next);
    if (!indent) continue;
    const restyle = (l: string, isFirst: boolean) => {
      const from = indentOf(l);
      return l.trim() ? (isFirst && first !== null && !from ? first : indent(from)) + l.slice(from.length) : l;
    };
    const last = i + wanted.length - 1;
    const end = starts[last]! + lines[last]!.length;
    const takesBreak = closed && last + 1 < lines.length;
    found.push({
      start: starts[i]!,
      end: takesBreak ? end + 1 : end,
      line: i + 1,
      text: merge(wanted, added, own, restyle).join('\n') + (takesBreak && replace.endsWith('\n') ? '\n' : ''),
    });
  }
  return found;
}

/** From the indentation the model uses to the one of the file. */
type Rule = (indent: string) => string;

/** The rule to use when every possible one indents the new lines in the same way; null when they differ. */
function agreed(rules: ReadonlyArray<Rule | null>, next: readonly string[]): Rule | null {
  const [first, ...others] = rules.filter((r) => r !== null);
  return first && next.every((l) => others.every((r) => r(l) === first(l))) ? first : null;
}

/** One rule for all lines, or null when they do not follow one: then the structure differs, not only the style. */
function ruleFor(pairs: ReadonlyArray<[string, string]>, next: readonly string[], unit: string | null): Rule | null {
  const known = new Map(pairs);
  if (pairs.some(([from, to]) => known.get(from) !== to)) return null;
  // The model wrote the indentation of the file: its new lines stay as they are, like in an exact edit.
  if (pairs.every(([from, to]) => from === to) && !next.some((l) => isForeign(l, unit))) return (s) => s;
  return agreed([shiftRule(known, next, unit), unitRule(known, next, unit)], next);
}

/** The same text added to, or taken from, every line, without bringing tabs in a file with spaces or the opposite. */
function shiftRule(known: ReadonlyMap<string, string>, next: readonly string[], unit: string | null): Rule | null {
  const [a, b] = [...known][0] ?? ['', ''];
  const more = b.endsWith(a) ? b.slice(0, b.length - a.length) : '';
  const less = a.endsWith(b) ? a.slice(0, a.length - b.length) : '';
  const rule: Rule = (s) => more + s.slice(less.length);
  if ([...known].some(([x, y]) => !x.startsWith(less) || rule(x) !== y) || next.some((l) => !l.startsWith(less))) return null;
  return next.some((l) => isForeign(rule(l), unit)) ? null : rule;
}

/** Spaces in a file indented with tabs, or the opposite. */
const isForeign = (indent: string, unit: string | null) => unit !== null && indent.includes(unit === '\t' ? ' ' : '\t');

/** Another unit: so many steps deeper in one style are as many in the other. */
function unitRule(known: ReadonlyMap<string, string>, next: readonly string[], to: string | null): Rule | null {
  const from = unitOf([...known.keys(), ...next]);
  if (!from || !to || from === to) return null;
  const steps = (s: string, unit: string) => (s === unit.repeat(s.length / unit.length) ? s.length / unit.length : Number.NaN);
  const [shift, ...others] = new Set([...known].map(([x, y]) => steps(y, to) - steps(x, from)));
  if (others.length || shift === undefined || next.some((l) => !(steps(l, from) + shift >= 0))) return null;
  return Number.isNaN(shift) ? null : (s) => to.repeat(steps(s, from) + shift);
}

/** The step of a few indentations: a tab, or the largest number of spaces that divides them all. */
function unitOf(indents: readonly string[]): string | null {
  const used = indents.filter(Boolean);
  if (!used.length) return null;
  if (used.every((s) => /^\t+$/.test(s))) return '\t';
  if (!used.every((s) => /^ +$/.test(s))) return null;
  const gcd = (x: number, y: number): number => (y ? gcd(y, x % y) : x);
  return ' '.repeat(used.map((s) => s.length).reduce(gcd));
}

/** The step most lines of a file use: how much a line is deeper, or less deep, than the one before. */
function unitOfFile(lines: readonly string[]): string | null {
  const steps = new Map<string, number>();
  let previous = '';
  for (const l of lines) {
    // The lines of a comment block start with one space more, which is no step.
    if (!l.trim() || l.trimStart().startsWith('*')) continue;
    const indent = indentOf(l);
    const [shorter, longer] = indent.length < previous.length ? [indent, previous] : [previous, indent];
    const step = longer.startsWith(shorter) ? longer.slice(shorter.length) : '';
    if (step) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = indent;
  }
  return [...steps].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]?.[0] ?? null;
}

/** The new lines in the file's style. A line the edit does not change keeps every character it has in the file. */
function merge(search: readonly string[], replace: readonly string[], own: readonly string[], restyle: (line: string, first: boolean) => string): string[] {
  const out: string[] = [];
  let at = 0;
  let removed: number[] = [];
  for (const part of diffArrays([...search], [...replace])) {
    if (part.removed) {
      removed = part.value.map((_, k) => at + k);
      at += part.value.length;
    } else if (part.added) {
      const paired = removed.length === part.value.length;
      part.value.forEach((l, k) => {
        const line = restyle(l, out.length === 0);
        out.push(paired ? keepEnds(restyle(search[removed[k]!]!, out.length === 0), line, own[removed[k]!]!) : line);
      });
      removed = [];
    } else {
      for (const _ of part.value) out.push(own[at++]!);
      removed = [];
    }
  }
  return out;
}

/** Keeps the file's own characters where a changed line begins and ends as before. */
function keepEnds(before: string, after: string, line: string): string {
  const own = line.slice(0, before.length);
  if (own.length < before.length || line.slice(before.length).trim()) return after;
  const shortest = Math.min(before.length, after.length);
  let head = 0;
  while (head < shortest && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shortest - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return own.slice(0, head) + after.slice(head, after.length - tail) + own.slice(own.length - tail);
}

/** Removes `12: `, `12 | ` or `12<tab>` when every line has one and they count up; null otherwise. */
function withoutLineNumbers(text: string): { text: string; first: number; count: number } | null {
  const lines = text.split('\n');
  const tail = lines.length > 1 && lines.at(-1) === '' ? [lines.pop()!] : [];
  let previous: number | null = null;
  const bare: string[] = [];
  for (const l of lines) {
    const m = /^ *(\d+)(?:\t|: ?| ?\| ?)(.*)$/.exec(l);
    if (!m || (previous !== null && Number(m[1]) !== previous + 1)) return null;
    previous = Number(m[1]);
    bare.push(m[2]!);
  }
  return { text: [...bare, ...tail].join('\n'), first: previous! - bare.length + 1, count: bare.length };
}

/** Lines shown to a model whose search text was not found. */
const NEAREST_LINES = 12;

/** The lines most like `search`, numbered; null when nothing resembles it. Only for the message, never to edit. */
export function nearestLines(text: string, search: string): string | null {
  const bare = withoutLineNumbers(search)?.text ?? search;
  const wanted = bare.split('\n').filter((l, i, all) => l.trim() || (i > 0 && i < all.length - 1)).slice(0, 60);
  const words = (l: string) => new Set(plain(l).match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu));
  const wantedWords = wanted.map(words);
  const known = new Set(wantedWords.flatMap((w) => [...w]));
  const total = wantedWords.reduce((n, w) => n + w.size, 0);
  if (!total) return null;
  const lines = text.split('\n');
  // Only the words that matter are kept, so that a long file stays quick.
  const fileWords = lines.map((l) => {
    const all = words(l);
    return { size: all.size, shared: new Set([...all].filter((w) => known.has(w))) };
  });
  let best = { score: 0, at: 0 };
  for (let i = 0; i < lines.length; i++) {
    let score = 0;
    for (let k = 0; k < wanted.length && i + k < lines.length; k++) {
      const { size, shared } = fileWords[i + k]!;
      if (!shared.size) continue;
      let same = 0;
      for (const w of wantedWords[k]!) if (shared.has(w)) same++;
      // Words the search does not have count against a line, so that a long one is not like everything.
      score += (same * 2 * wantedWords[k]!.size) / (wantedWords[k]!.size + size);
    }
    if (score > best.score) best = { score, at: i };
  }
  if (best.score < total * 0.4) return null;
  const trimmed = (l: string | undefined) => plain(l ?? '').trim();
  const differs = Math.max(0, wanted.findIndex((l, k) => trimmed(l) !== trimmed(lines[best.at + k])));
  const from = best.at + Math.max(0, Math.min(differs - 3, wanted.length - NEAREST_LINES));
  const count = Math.min(NEAREST_LINES, Math.max(wanted.length, 3));
  return lines
    .slice(from, from + count)
    .map((l, k) => `${from + k + 1}: ${l.length > 300 ? `${l.slice(0, 300)}…` : l}`)
    .join('\n');
}
