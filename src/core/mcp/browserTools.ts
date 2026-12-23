/**
 * Shorter definitions of the managed browser tools: they are sent with every request, and the servers' own describe
 * options Sovran refuses or that hardly matter. A parameter these tables do not know keeps the server's words.
 */
type Schema = Record<string, unknown>;

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  browser_navigate: 'Open a URL. The answer shows a small page whole, or an outline of a large one.',
  browser_navigate_back: 'Go back to the previous page.',
  browser_snapshot: 'The whole page as text, with the references of its elements. On a large page prefer browser_find.',
  browser_find: 'Find elements of the page and their references by text or regular expression. Give one of the two.',
  browser_click: 'Click an element. The answer says what changed on the page, as after every action.',
  browser_type: 'Type into a text field.',
  browser_fill_form: 'Fill several fields at once.',
  browser_select_option: 'Select options of a dropdown.',
  browser_press_key: 'Press a key.',
  browser_hover: 'Hover over an element.',
  browser_drag: 'Drag an element onto another.',
  browser_wait_for: 'Wait for a text to appear or disappear, or for a time.',
  browser_tabs: 'List, open, close or select tabs.',
  browser_close: 'Close the browser page.',
  browser_handle_dialog: 'Answer an open dialog.',
  browser_console_messages: 'Console messages of the page.',
  browser_network_requests: 'Numbered network requests of the page.',
  browser_resize: 'Resize the browser window, in pixels.',
  list_pages: 'List the open pages and their IDs.',
  select_page: 'Select a page for later calls.',
  new_page: 'Open a URL in a new page.',
  close_page: 'Close a page. The last one stays open.',
  take_snapshot: 'The page as text, from its accessibility tree.',
  list_console_messages: 'Console messages since the last navigation.',
  get_console_message: 'One console message in full.',
  list_network_requests: 'Network requests since the last navigation.',
  get_network_request: 'One network request with its headers and body.',
  performance_start_trace: 'Record a performance trace: Core Web Vitals (LCP, INP, CLS) and what slows the page down.',
  performance_stop_trace: 'Stop the trace being recorded.',
  performance_analyze_insight: 'Details of one insight of a recorded trace.',
};

/** Writes to a path the caller selects are refused (`integrationCallProblem`); the others are rarely of use. */
const LEFT_OUT = new Set([
  'filename',
  'filePath',
  'requestFilePath',
  'responseFilePath',
  'boxes',
  'slowly',
  'verbose',
  'serviceWorkerId',
]);

const REFERENCE = 'Element reference, such as e12, or a unique selector';
const PARAMETERS: Readonly<Record<string, string>> = {
  element: 'What the element is, shown to the user',
  startElement: 'What is dragged, shown to the user',
  endElement: 'Where it goes, shown to the user',
  target: REFERENCE,
  startTarget: REFERENCE,
  endTarget: REFERENCE,
  all: 'Since the session began, not only the last navigation',
  level: 'This level and the more severe ones',
  static: 'Also images, fonts and scripts that loaded',
  filter: 'Regular expression for the URL',
  depth: 'Levels of the page to show',
  maxResults: 'Default 10',
  regex: 'Case-sensitive; "/error/i" ignores case',
  submit: 'Press Enter afterwards',
  isolatedContext: 'Name of a context with its own cookies and storage',
  index: 'Tab to close or select; the current one if omitted',
  value: '"true" or "false" for a checkbox, the option text for a combobox',
  time: 'Seconds, at most 30. With a text, how long to wait for it',
  key: 'Such as ArrowLeft or a',
  pageId: 'From list_pages',
  pageSize: 'How many to return; all if omitted',
  pageIdx: 'Page of results, from 0',
  types: 'Only these types',
  resourceTypes: 'Only these types',
  includePreservedMessages: 'Also the last 3 navigations',
  includePreservedRequests: 'Also the last 3 navigations',
  includeStackTraces: '',
  background: 'Leave the current page in front',
  timeout: 'Milliseconds',
  reqid: 'From list_network_requests',
  msgid: 'From list_console_messages',
  reload: 'Reload the page once recording starts',
  autoStop: 'Stop when the page has loaded',
  ignoreCache: 'Reload without the HTTP cache',
  insightSetId: 'From the results of the trace',
  insightName: 'Such as LCPBreakdown',
  // Their names say it.
  text: '',
  textGone: '',
  url: '',
  width: '',
  height: '',
  accept: '',
  fields: '',
  name: '',
  type: '',
  values: '',
  action: '',
  button: '',
  doubleClick: '',
  modifiers: '',
  bringToFront: '',
  promptText: '',
};

export const browserToolDescription = (tool: string) =>
  Object.hasOwn(DESCRIPTIONS, tool) ? DESCRIPTIONS[tool] : undefined;

/** The server's schema, with the same names and types and shorter words. */
export function browserToolParameters(schema: Schema): Schema {
  const shorten = (node: unknown): unknown => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    const out: Schema = {};
    for (const [key, value] of Object.entries(node)) {
      // The bounds of a safe integer say nothing to a model.
      if ((key === 'maximum' || key === 'minimum') && Math.abs(Number(value)) === Number.MAX_SAFE_INTEGER) continue;
      out[key] = key === 'properties' ? properties(value as Schema) : key === 'items' ? shorten(value) : value;
    }
    return out;
  };
  const properties = (all: Schema): Schema =>
    Object.fromEntries(
      Object.entries(all)
        .filter(([name]) => !LEFT_OUT.has(name))
        .map(([name, value]) => {
          const { description, ...rest } = shorten(value) as Schema;
          const words = Object.hasOwn(PARAMETERS, name) ? PARAMETERS[name] : description;
          return [name, words ? { ...rest, description: words } : rest];
        }),
    );
  return shorten(schema) as Schema;
}
