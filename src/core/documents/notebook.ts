/**
 * Jupyter notebooks as text: the cells with their code and textual output. The file itself is JSON in which one chart
 * is tens of thousands of characters of base64.
 */
import { truncateMiddle } from '../tools/edits';

export const isNotebook = (file: string) => /\.ipynb$/i.test(file);

/** Characters of the output of one cell: enough for a table or an error, not for a training log. */
const OUTPUT_CHARS = 2_000;

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
/** The format writes text as one string or as a list of lines. */
const text = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.filter((v) => typeof v === 'string').join('') : '';
/** The colors a traceback carries for a terminal. */
// eslint-disable-next-line no-control-regex
const plain = (value: string) => value.replace(/\u001b\[[\d;]*m/g, '');

function outputOf(output: Json): string {
  if (output.output_type === 'stream') return text(output.text);
  if (output.output_type === 'error')
    return Array.isArray(output.traceback) && output.traceback.length
      ? output.traceback.filter((line) => typeof line === 'string').join('\n')
      : `${text(output.ename)}: ${text(output.evalue)}`;
  const data = object(output.data);
  const shown = text(data['text/plain']) || text(data['text/markdown']) || text(data['text/html']);
  const media = Object.keys(data).filter((type) => /^(image|audio|video)\//.test(type));
  return [shown, ...media.map((type) => `[${type} left out]`)].filter(Boolean).join('\n');
}

/** Undefined when the file is not a notebook Sovran understands: it is then read as the JSON it is. */
export function notebookText(json: string): { text: string; cells: number } | undefined {
  let notebook: Json;
  try {
    notebook = object(JSON.parse(json));
  } catch {
    return undefined;
  }
  if (!Array.isArray(notebook.cells)) return undefined;
  const metadata = object(notebook.metadata);
  const language = text(object(metadata.language_info).name) || text(object(metadata.kernelspec).language);
  const cells = list(notebook.cells);
  const parts = cells.map((cell, i) => {
    const source = text(cell.source).trimEnd();
    const kind = cell.cell_type === 'code' ? 'code' : cell.cell_type === 'markdown' ? 'markdown' : 'raw';
    const head = `[Cell ${i + 1}: ${kind}]`;
    if (kind !== 'code') return `${head}\n${source}`;
    const output = plain(list(cell.outputs).map(outputOf).filter(Boolean).join('\n')).trimEnd();
    return `${head}\n\`\`\`${language}\n${source}\n\`\`\`${output ? `\n[Output]\n${truncateMiddle(output, OUTPUT_CHARS)}` : ''}`;
  });
  return { text: parts.join('\n\n') || '(no cells)', cells: cells.length };
}
