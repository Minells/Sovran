/** The page of a managed browser: shorter, followed by Sovran, and never without the references of its controls (ADR-046). */
import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { browserToolParameters } from '../../src/core/mcp/browserTools';
import { integration, integrationCallProblem } from '../../src/core/mcp/catalog';
import { fromEntry } from '../../src/core/mcp/config';
import { McpHub } from '../../src/core/mcp/hub';
import { compactDevtoolsSnapshot, compactSnapshot, pageChanges, pageOutline } from '../../src/core/mcp/pageView';
import { nullLogger } from '../../src/core/ports';
import { MemoryTransports, until } from '../fixtures/mcp';

const SHOP = `- main [ref=e2]:
  - heading [level=1] [ref=e3]:
    - link "Catalog" [ref=e4] [cursor=pointer]:
      - /url: /
  - status [ref=e5]: "Cart: 0"
  - generic [ref=e6] [cursor=pointer]: Open the menu
  - list [ref=e7]:
    - listitem [ref=e8]:
      - link "First" [ref=e9] [cursor=pointer]:
        - /url: /a?x=1
    - listitem [ref=e10] [cursor=pointer]:
      - generic [ref=e11]: Second
  - generic [ref=e12]:
    - generic [ref=e13]:
      - text: City
      - textbox "City" [ref=e14]
      - paragraph [ref=e15]: Where you live`;

describe('a shorter page', () => {
  it('leaves out addresses, wrappers and what cannot be acted on', () => {
    expect(compactSnapshot(SHOP)).toBe(`- main [ref=e2]:
  - heading [level=1]:
    - link "Catalog" [ref=e4]
  - status: "Cart: 0"
  - generic [ref=e6]: Open the menu
  - list [ref=e7]:
    - link "First" [ref=e9]
    - listitem [ref=e10]:
      - generic: Second
  - text: City
  - textbox "City" [ref=e14]
  - paragraph: Where you live`);
  });

  it('keeps the reference of everything that can be clicked or filled in, in any nesting', () => {
    const roles = ['link', 'button', 'textbox', 'checkbox', 'combobox', 'option', 'tab', 'generic', 'listitem', 'cell', 'row', 'paragraph', 'img', 'heading', 'rowgroup'];
    const acts = new Set(roles.slice(0, 7));
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let page = 0; page < 300; page++) {
      const lines: string[] = [];
      const needed: string[] = [];
      let depth = 0;
      for (let i = 0; i < 60; i++) {
        depth = random(depth + 2);
        const role = roles[random(roles.length)]!;
        const pointer = random(4) === 0;
        if (acts.has(role) || pointer) needed.push(`[ref=e${i}]`);
        const name = random(2) ? ` "${['Save', 'a: b', '[ref=e999]', 'x [cursor=pointer]'][random(4)]}"` : '';
        lines.push(`${'  '.repeat(depth)}- ${role}${name} [ref=e${i}]${pointer ? ' [cursor=pointer]' : ''}`);
      }
      const yaml = lines
        .map((line, i) => (/^ */.exec(lines[i + 1] ?? '')![0].length > /^ */.exec(line)![0].length ? `${line}:` : line))
        .join('\n');
      const compact = compactSnapshot(yaml);
      expect(needed.filter((ref) => !compact.includes(ref))).toEqual([]);
    }
  });

  it('lists changes by content, and names a heading after what is inside it', () => {
    expect(pageChanges('- a\n- b\n- b', '  - b\n- b\n- c')).toEqual(['- a', '+ c']);
    expect(pageOutline(compactSnapshot(SHOP))).toContain('Page outline (2 links, 0 buttons, 1 text fields):\n- main [ref=e2]\n- heading "Catalog" [level=1]\n- status: "Cart: 0"\n');
  });

  it('shortens a DevTools snapshot, whose identifiers no offered tool accepts', () => {
    expect(
      compactDevtoolsSnapshot(
        '## Latest page snapshot\nuid=1_0 RootWebArea "Shop" url="http://localhost/"\n  uid=1_3 status atomic live="polite" relevant="additions text"\n    uid=1_4 "Cart: 0"\n  uid=1_7 link "First" url="http://localhost/a"',
      ),
    ).toBe('## Latest page snapshot\nRootWebArea "Shop" url="http://localhost/"\n  status\n    "Cart: 0"\n  link "First"');
  });
});

describe('definitions of the browser tools', () => {
  it('keep names, types and unknown parameters, without what Sovran refuses', () => {
    const type = { type: 'string' };
    const value = { ...type, description: 'Long' };
    expect(
      browserToolParameters({
        type: 'object',
        properties: {
          target: { ...type, description: 'A long description' },
          filename: type,
          fresh: { ...type, description: 'New in a later version' },
          fields: { type: 'array', items: { type: 'object', properties: { value, filename: type }, required: ['value'] } },
        },
        required: ['target'],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        target: { ...type, description: 'Element reference, such as e12, or a unique selector' },
        fresh: { ...type, description: 'New in a later version' },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              value: { ...type, description: '"true" or "false" for a checkbox, the option text for a combobox' },
            },
            required: ['value'],
          },
        },
      },
      required: ['target'],
    });
  });

  it('refuse every parameter that writes to a path', () => {
    const managed = { id: 'devtools' as const, profile: 'isolated' as const, version: integration('devtools').version };
    for (const key of ['filePath', 'requestFilePath', 'responseFilePath'])
      expect(integrationCallProblem(managed, 'get_network_request', { pageId: 1, [key]: 'x' })).toMatch(/cannot save/);
  });
});

describe('the hub follows the page', () => {
  let hub: McpHub | undefined;
  afterEach(async () => hub?.dispose());

  /** A stand-in for Playwright MCP: the test decides the page, and sees every call. */
  async function browser(disabledTools: string[] = []) {
    const state = { url: 'http://localhost/', page: SHOP, dialog: false, calls: [] as [string, unknown][] };
    const s = new McpServer({ name: 'Playwright', version: '0' });
    const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], isError });
    const add = (name: string, answer: () => ReturnType<typeof text>) =>
      s.registerTool(name, { description: name, inputSchema: z.looseObject({}) }, async (args) => {
        state.calls.push([name, args]);
        return answer();
      });
    for (const name of ['browser_navigate', 'browser_click', 'browser_tabs', 'browser_close', 'browser_find'])
      add(name, () => text(`${name} done\n- New console entries: ../x.log#L1`));
    add('browser_snapshot', () =>
      state.dialog
        ? text('### Error', true)
        : text(`### Page\n- Page URL: ${state.url}\n### Snapshot\n\`\`\`yaml\n${state.page}\n\`\`\``),
    );
    hub = new McpHub({ transports: new MemoryTransports({ playwright: () => s }), logger: nullLogger, client: { name: 't', version: '0' } });
    const managed = { id: 'playwright' as const, profile: 'isolated' as const, version: integration('playwright').version };
    hub.update([fromEntry({ id: 'playwright', command: 'node', managed, disabledTools })], true);
    await until(() => hub!.states()[0]!.status === 'connected');
    const call = async (tool: string, args: Record<string, unknown> = {}) =>
      (await hub!.callTool('playwright', tool, args, new AbortController().signal)).content;
    return { state, call };
  }

  it('answers with a small page, then with its changes, then that nothing changed', async () => {
    const { state, call } = await browser();
    expect(await call('browser_navigate', { url: 'http://localhost/' })).toBe(
      `browser_navigate done\n- New console entries: read them with browser_console_messages\nThe page now:\n${compactSnapshot(SHOP)}`,
    );
    state.page = SHOP.replace('Cart: 0', 'Cart: 1');
    expect(await call('browser_click')).toMatch(/\nChanges on the page:\n- status: "Cart: 0"\n\+ status: "Cart: 1"$/);
    expect(await call('browser_click')).toMatch(/\nNothing visible changed on the page\.$/);
    // Opening the same address again shows the page: this may be another chat, which never saw it.
    expect(await call('browser_navigate', { url: 'http://localhost/' })).toContain('The page now:');
  });

  it('answers with an outline of a large page, also when an action leads there or changes most of it', async () => {
    const { state, call } = await browser();
    const large = (word: string) => `- main [ref=e2]:\n${Array.from({ length: 200 }, (_, i) => `  - button "${word} ${i}" [ref=e${i + 3}]`).join('\n')}`;
    await call('browser_navigate', { url: 'http://localhost/' });
    state.page = large('Buy');
    state.url = 'http://localhost/list';
    const answer = await call('browser_click');
    expect(answer).toContain('Page outline (0 links, 200 buttons, 0 text fields):');
    expect(answer.length).toBeLessThan(500);
    state.page = large('Sell');
    expect(await call('browser_click')).toContain('Page outline');
    expect(await call('browser_snapshot')).toContain('- button "Sell 199" [ref=e202]');
  });

  it('gives the answer of the action alone when the page cannot be read, and catches up later', async () => {
    const { state, call } = await browser();
    await call('browser_navigate', { url: 'http://localhost/' });
    state.dialog = true;
    state.page = SHOP.replace('Cart: 0', 'Cart: 1');
    expect(await call('browser_click')).toMatch(/browser_console_messages$/);
    state.dialog = false;
    expect(await call('browser_click')).toContain('+ status: "Cart: 1"');
  });

  it('does not look at the page after closing it, and shows the next one whole', async () => {
    const { state, call } = await browser();
    await call('browser_navigate', { url: 'http://localhost/' });
    state.calls.length = 0;
    await call('browser_tabs', { action: 'close' });
    await call('browser_close');
    expect(state.calls.map(([name]) => name)).toEqual(['browser_tabs', 'browser_close']);
    expect(await call('browser_click')).toContain('The page now:');
  });

  it('limits what a search returns, unless the model asks for more', async () => {
    const { state, call } = await browser();
    await call('browser_find', { text: 'a' });
    await call('browser_find', { text: 'a', maxResults: 40 });
    expect(state.calls).toEqual([
      ['browser_find', { text: 'a', maxResults: 10 }],
      ['browser_find', { text: 'a', maxResults: 40 }],
    ]);
  });

  it('keeps the page to itself when the user turned the snapshot off', async () => {
    const { state, call } = await browser(['browser_snapshot']);
    expect(await call('browser_navigate', { url: 'http://localhost/' })).not.toContain('Catalog');
    expect(state.calls.map(([name]) => name)).toEqual(['browser_navigate']);
  });
});
