/** Shorter results of the managed Kubernetes server (ADR-049): they stay in the chat. */
import { parse } from 'yaml';

const MAX_EVENTS = 100;
const EVENTS_HEADER = '# The following events (YAML format) were found:\n';

/** Events as one line each, newest first: the server returns eight lines each, ordered by name. */
function compactEvents(text: string): string {
  const start = text.indexOf(EVENTS_HEADER);
  if (start < 0) return text;
  let events: Record<string, unknown>[];
  try {
    events = parse(text.slice(start + EVENTS_HEADER.length)) as typeof events;
  } catch {
    return text;
  }
  if (!Array.isArray(events)) return text;
  const lines = events
    .map((event) => {
      const object = (event.InvolvedObject ?? {}) as Record<string, unknown>;
      // Go prints "2026-12-24 10:45:30.55 +0000 UTC".
      const time = String(event.Timestamp).replace(/(?:\.\d+)? \+0000 UTC$/, 'Z');
      const message = String(event.Message).replace(/\s+/g, ' ');
      return `${time} ${event.Type} ${event.Reason} ${event.Namespace} ${object.Kind}/${object.Name}: ${message}`;
    })
    .sort()
    .reverse();
  const left = lines.length - MAX_EVENTS;
  return [
    text.slice(0, start).trim(),
    ...lines.slice(0, MAX_EVENTS),
    left > 0 ? `[${left} older events left out. Filter by namespace or fieldSelector to see them.]` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** `kubectl apply` keeps a copy of the whole manifest in an annotation: the same content twice. */
const withoutLastApplied = (text: string) =>
  text.replace(/^( *)kubectl\.kubernetes\.io\/last-applied-configuration:.*\n(?:\1 +.*(?:\n|$)|[ \t]*\n)*/gm, '');

export function compactKubernetesResult(tool: string, text: string): string {
  if (tool === 'events_list') return compactEvents(text);
  return tool === 'pods_get' || tool === 'resources_get' ? withoutLastApplied(text) : text;
}
