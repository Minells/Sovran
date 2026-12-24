import { describe, expect, it } from 'vitest';
import { applySearchReplace } from '../../src/core/tools/edits';
import { nearestLines } from '../../src/core/tools/tolerantMatch';

const edit = (text: string, search: string, replace: string) => applySearchReplace(text, [{ search, replace }]);

describe('edits copied almost right', () => {
  it('ignores spaces at the end of a line and keeps them where nothing changes', () => {
    expect(edit('a();  \nb();\nc();\n', 'a();\nb();', 'a();\nB();')).toBe('a();  \nB();\nc();\n');
    expect(edit('a();\nb();\n', 'a();   \nb();  ', 'A();\nb();')).toBe('A();\nb();\n');
  });
  it('writes the new lines with the indentation of the file', () => {
    expect(edit('f {\n\tif (x) {\n\t\ty();\n\t}\n}\n', '  if (x) {\n    y();\n  }', '  if (x) {\n    y();\n    if (z) {\n      w();\n    }\n  }')).toBe(
      'f {\n\tif (x) {\n\t\ty();\n\t\tif (z) {\n\t\t\tw();\n\t\t}\n\t}\n}\n',
    );
    expect(edit('class A {\n    m() {\n        x();\n    }\n}\n', 'm() {\n    x();\n}', 'm() {\n    x();\n    y();\n}')).toBe('class A {\n    m() {\n        x();\n        y();\n    }\n}\n');
    expect(edit('{\n  a: {\n    b: 1\n  }\n}\n', '    a: {\n        b: 1\n    }', '    a: {\n        b: 2\n    }')).toBe('{\n  a: {\n    b: 2\n  }\n}\n');
  });
  it('refuses when the lines are not nested in the same way', () => {
    expect(() => edit('if a:\n    x()\ny()\n', 'if a:\n\tx()\n\ty()', 'if a:\n\tx()')).toThrow(/not found/);
  });
  it('refuses when two ways to indent the new lines are possible', () => {
    // One level of four spaces against one of two: is the inner line at six or at four?
    expect(() => edit('{\n  a();\n}\n', '    a(); \n', '    a();\n        b();\n')).toThrow(/not found/);
  });
  it('ignores typographic characters and keeps those the edit does not touch', () => {
    expect(edit('x = "L\u2019ordine \u2013 riprova", n = 3;\n', 'x = "L\'ordine - riprova", n = 3;', 'x = "L\'ordine - riprova", n = 4;')).toBe('x = "L\u2019ordine \u2013 riprova", n = 4;\n');
    expect(edit('a\u00A0b\n\u201Cq\u201D\n', 'a b\n"q"', 'a b\n"r"')).toBe('a\u00A0b\n\u201Cr\u201D\n');
  });
  it('ignores line numbers copied with the text', () => {
    expect(edit('a\nb\nc\nd\n', '2: b\n3: c', '2: b\n3: X')).toBe('a\nb\nX\nd\n');
    expect(edit('a\nb\nc\nd\n', '2\tb\n3\tc', 'b\nX')).toBe('a\nb\nX\nd\n');
    expect(edit('ports\n  open\n', '2: open', 'closed')).toBe('ports\n  closed\n');
    expect(() => edit('ports\n  open\n', '8080: open', '8080: closed')).toThrow(/not found/); // content, not a number
    expect(() => edit('a\nb\nc\n', '1: b\n7: c', 'x')).toThrow(/not found/);
    expect(() => edit('a\n\nb\n', '2: ', 'x')).toThrow(/not found/); // only a number: nothing to look for
    expect(() => edit('a\nb\n', '  \n', 'x')).toThrow(/not found/);
  });
  it('refuses when more than one place is almost the same', () => {
    expect(() => edit('  a();  \n  b();\n{\n    a();\n    b();\n}\n', 'a();\nb();', 'c();')).toThrow(/several places \(lines 1, 4\)/);
    expect(() => edit('a();\nb();\n\na();\n', 'a();', 'c();')).toThrow(/matches 2 places \(lines 1, 4\)/);
  });
  it('prefers an exact match, and never uses the tolerant one to replace all', () => {
    expect(edit('a();\n  a();  \n', 'a();\n  a();', 'b();')).toBe('b();  \n');
    expect(() => applySearchReplace('\ta();\n\tb();\n', [{ search: '  a();\n  b();', replace: 'x', replaceAll: true }])).toThrow(/not found/);
  });
  it('keeps Windows line endings and removes whole lines', () => {
    expect(edit('a\r\nb \r\nc\r\n', 'a\nb\n', 'a\n')).toBe('a\r\nc\r\n');
    expect(edit('a\nb \nc\n', 'a\nb\n', '')).toBe('c\n');
  });

  it('finds the closest lines when nothing matches, at most twelve', () => {
    const file = Array.from({ length: 400 }, (_, i) => (i === 200 ? 'export function parse(input: string): Tree {' : `const value${i} = compute(${i});`));
    expect(nearestLines(file.join('\n'), 'function parse(input: string, strict: boolean): Tree {')).toBe(
      '201: export function parse(input: string): Tree {\n202: const value201 = compute(201);\n203: const value202 = compute(202);',
    );
    const block = file.slice(100, 130);
    block[20] = 'const changed = compute(1, 2);';
    const near = nearestLines(file.join('\n'), block.join('\n'))!.split('\n');
    expect(near).toHaveLength(12);
    expect(near).toContain('121: const value120 = compute(120);');
    expect(nearestLines(file.join('\n'), 'SELECT name FROM people')).toBeNull();
    expect(nearestLines('', 'x')).toBeNull();
  });

  it('gives what the exact edit would have given, for random files, edits and ways to copy them', () => {
    let seed = Number(process.env.EDITS_SEED ?? 3);
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const upTo = (n: number) => Math.floor(random() * n);
    const pick = <T,>(list: readonly T[]) => list[upTo(list.length)]!;
    const bodies = ['a();', 'b();', "say('it\u2019s');", 'n = 1;', 'x \u2013 y;', 'if (q) {', '}', 'return n;', '', '// \u201Cnote\u201D', '- item', 'key: 1', 'f(a,\u00A0b);'];
    const ascii = (s: string) => s.replace(/\u2019/g, "'").replace(/\u2013/g, '-').replace(/[\u201C\u201D]/g, '"').replace(/\u00A0/g, ' ');
    const normal = (s: string) => ascii(s).split('\n').map((l) => l.trimEnd()).join('\n');
    let applied = 0;
    let refused = 0;
    for (let n = 0; n < Number(process.env.EDITS_RUNS ?? 20_000); n++) {
      type Line = { level: number; body: string };
      const unit = pick(['\t', '  ', '    ']);
      const lines: Line[] = [];
      let level = 0;
      for (let k = 0; k < 3 + upTo(14); k++) {
        level = Math.max(0, Math.min(4, level + pick([-1, 0, 0, 1])));
        lines.push({ level, body: pick(bodies) });
      }
      const file = lines.map((l) => (l.body ? unit.repeat(l.level) + l.body : '') + (random() < 0.25 ? pick([' ', '  ', '\t']) : ''));
      const from = upTo(lines.length);
      const count = 1 + upTo(Math.min(5, lines.length - from));
      const block = lines.slice(from, from + count);
      const next = block.flatMap((l): Line[] => {
        const r = random();
        if (r < 0.15) return [];
        if (r < 0.35) return [{ level: l.level, body: `new${upTo(9)}();` }];
        if (r < 0.5) return [l, { level: l.level + pick([0, 0, 1]), body: `more${upTo(9)}();` }];
        return [l];
      });
      // How the model wrote both texts: its own unit or a shift, plain characters, line numbers, first line from its first letter.
      const other = pick([unit, '  ', '    ', '\t', '        ']);
      const least = Math.min(...[...block, ...next].filter((l) => l.body).map((l) => l.level), 9);
      const shift = random() < 0.4 && least < 9 ? -upTo(least + 1) : random() < 0.2 ? 1 : 0;
      const plainText = random() < 0.5;
      const write = (list: Line[]) => list.map((l) => (l.body ? other.repeat(l.level + shift) + (plainText ? ascii(l.body) : l.body) : ''));
      let search = write(block);
      let replace = write(next);
      // From the first letter on, the new text starts where the old one did.
      let fromLetter = 0;
      if (random() < 0.2 && block[0]!.body && (!next[0] || next[0].level === block[0]!.level)) {
        fromLetter = 1;
        search[0] = search[0]!.trimStart();
        if (replace[0]) replace[0] = replace[0].trimStart();
      }
      if (random() < 0.15) {
        search = search.map((l, k) => `${from + k + 1}: ${l}`);
        if (random() < 0.5) replace = replace.map((l, k) => `${from + k + 1}: ${l}`);
      }
      const end = random() < 0.3 && replace.length ? '\n' : '';
      const text = `${file.join('\n')}\n`;
      const exact = [...file.slice(0, from), ...next.map((l) => (l.body ? unit.repeat(l.level) + l.body : '')), ...file.slice(from + count)];
      if (text.includes(search.join('\n') + end)) continue; // an exact match, applied as written
      let result: string;
      try {
        result = edit(text, search.join('\n') + end, replace.join('\n') + end);
      } catch {
        refused++;
        continue;
      }
      applied++;
      const wanted = `${exact.join('\n')}\n`;
      // Deleting a whole block without its line break leaves an empty line, as an exact edit does.
      const same = normal(result) === normal(wanted) || (!next.length && normal(result).split('\n').filter(Boolean).join('\n') === normal(wanted).split('\n').filter(Boolean).join('\n'));
      // Without indentation in the lines it replaces, the text says nothing about style: it may stay as the model wrote it.
      const flat = !file.slice(from + fromLetter, from + count).some((l) => /^[ \t]+\S/.test(l));
      const letters = (s: string) => normal(s).split('\n').map((l) => l.trim()).join('\n');
      if (!same && !(flat && letters(result) === letters(wanted))) {
        // The search text may also be somewhere else, exactly or in another style: then the file must be unchanged elsewhere.
        const places = file.filter((_, k) => k + count <= file.length && block.every((l, j) => ascii(file[k + j]!.trim()) === ascii(l.body))).length;
        if (places === 1) throw new Error(JSON.stringify({ text, search: search.join('\n') + end, replace: replace.join('\n') + end, result, wanted }, null, 1));
      }
    }
    expect(applied / (applied + refused)).toBeGreaterThan(0.85);
  }, 600_000);
});
