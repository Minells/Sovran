import { createHash } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import { nearestLines, tolerantMatches } from './tolerantMatch';
import { ToolError } from './types';

export interface SearchReplace {
  search: string;
  replace: string;
  replaceAll?: boolean;
}

export const contentHash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The line of each occurrence, without overlaps. */
function occurrences(haystack: string, needle: string): number[] {
  const lines: number[] = [];
  let line = 1;
  let from = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
    for (let k = haystack.indexOf('\n', from); k !== -1 && k < i; k = haystack.indexOf('\n', k + 1)) line++;
    from = i;
    lines.push(line);
  }
  return lines;
}

const listed = (lines: readonly number[]) => `lines ${lines.slice(0, 10).join(', ')}${lines.length > 10 ? ', …' : ''}`;

function locateHint(text: string, search: string): string {
  const firstLine = search.split('\n').find((l) => l.trim().length > 0)?.trim();
  if (!firstLine) return '';
  const lines = text.split('\n');
  const idx = lines.findIndex((l) => l.trim() === firstLine);
  return idx === -1
    ? ' Its first line does not appear in the file either.'
    : ` Its first line appears at line ${idx + 1}; compare the following lines (whitespace and indentation must match exactly).`;
}

/**
 * Applies search/replace edits atomically: exact ones first, then those copied almost right (ADR-043). Line endings are normalized for matching and the
 * file's original EOL style is preserved on output. Throws ToolError with actionable guidance.
 */
export function applySearchReplace(original: string, edits: readonly SearchReplace[]): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text = original.replace(/\r\n/g, '\n');
  edits.forEach((edit, i) => {
    const label = edits.length > 1 ? `Edit #${i + 1}: ` : '';
    const search = edit.search.replace(/\r\n/g, '\n');
    const replace = edit.replace.replace(/\r\n/g, '\n');
    if (search.length === 0) throw new ToolError(`${label}the search text is empty. Use write_file to create or replace a whole file.`);
    const places = occurrences(text, search);
    if (places.length === 0) {
      const similar = edit.replaceAll ? [] : tolerantMatches(text, search, replace);
      if (similar.length === 1) {
        const [m] = similar;
        text = text.slice(0, m!.start) + m!.text + text.slice(m!.end);
        return;
      }
      if (similar.length > 1) {
        throw new ToolError(
          `${label}the search text is not in the file as written, and is almost the same in several places (${listed(similar.map((m) => m.line))}). Include more surrounding lines, copied exactly.`,
        );
      }
      const near = nearestLines(text, search);
      throw new ToolError(
        `${label}the search text was not found. Re-read the file and copy the exact text.${locateHint(text, search)}`,
        near ? `The closest lines in the file are:\n${near}` : undefined,
      );
    }
    if (places.length > 1 && !edit.replaceAll) {
      throw new ToolError(
        `${label}the search text matches ${places.length} places (${listed(places)}). Include more surrounding lines to make it unique, or set replace_all.`,
      );
    }
    text = edit.replaceAll ? text.split(search).join(replace) : text.replace(search, () => replace);
  });
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

export interface DiffSummary {
  diff: string;
  added: number;
  removed: number;
}

export function makeDiff(path: string, before: string, after: string): DiffSummary {
  const diff = createTwoFilesPatch(`a/${path}`, `b/${path}`, before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), '', '', {
    context: 3,
  });
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  // Drop the "Index:"/"====" preamble jsdiff emits; keep from the --- header on.
  const start = diff.indexOf('--- ');
  return { diff: start > 0 ? diff.slice(start) : diff, added, removed };
}

/** Keeps head and tail of long text so both the start and the end (e.g. errors) stay visible. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n[… ${omitted.toLocaleString('en-US')} characters omitted …]\n\n${text.slice(text.length - tail)}`;
}

export const isProbablyBinary = (text: string) => text.slice(0, 8000).includes('\0');

export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}
