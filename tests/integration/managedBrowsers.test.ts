/** Opt-in: uses previously installed locked packages and system Chrome; never installs or attaches to personal data. */
import * as http from 'node:http';
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpHub } from '../../src/core/mcp/hub';
import { fromEntry } from '../../src/core/mcp/config';
import { estimateTokens } from '../../src/core/context/contextManager';
import { integration } from '../../src/core/mcp/catalog';
import { nullLogger } from '../../src/core/ports';
import { ManagedMcpPackages } from '../../src/extension/adapters/ManagedMcpPackages';
import { NodeMcpTransports } from '../../src/extension/adapters/McpTransports';
import { until } from '../fixtures/mcp';

const storage = process.env.SOVRAN_MCP_SMOKE_STORAGE;
describe.skipIf(!storage)('real managed browser servers', () => {
  const fixture = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(
      '<title>Sovran MCP fixture</title><h1>Browser fixture</h1><button onclick="this.textContent=\'Clicked successfully\'">Click fixture</button><script>console.log("fixture console");fetch("/data")</script>',
    );
  });
  let url: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  });
  it.each(['playwright', 'devtools'] as const)(
    'handshakes, filters, calls and stops %s',
    async (id) => {
      const packages = new ManagedMcpPackages({
        resources: `${process.cwd()}/resources/mcp`,
        storage: storage!,
        roots: () => [],
        authorize() {},
        changed() {},
      });
      const transports = new NodeMcpTransports({
        variables: () => ({ env: process.env, userHome: storage! }),
        token: async () => undefined,
        managedLaunch: async (server) => {
          const launch = await packages.launch(server);
          return { ...launch, args: [...launch.args!, '--headless'] };
        },
      });
      let transport: StdioClientTransport | undefined;
      let pid: number | null | undefined;
      const hub = new McpHub({
        transports: {
          create: async (server, log) => {
            transport = (await transports.create(server, log)) as StdioClientTransport;
            return transport;
          },
        },
        logger: nullLogger,
        client: { name: 'sovran-test', version: '0.1.0' },
      });
      try {
        hub.update(
          [
            fromEntry({
              id,
              command: 'node',
              timeoutSeconds: 30,
              managed: { id, profile: 'isolated', version: integration(id).version },
            }),
          ],
          true,
        );
        await until(() => ['connected', 'error'].includes(hub.states()[0]!.status), 20_000);
        expect(hub.states()[0]!.error).toBeUndefined();
        pid = transport?.pid;
        expect(pid).toBeGreaterThan(0);
        const names = hub.states()[0]!.tools.map((tool) => tool.name);
        expect(names.length).toBeGreaterThan(5);
        const definitions = hub
          .tools()
          .map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));
        const tokens = estimateTokens(JSON.stringify(definitions));
        process.stdout.write(`${id}: ${definitions.length} definitions, ${tokens} tokens\n`);
        expect(tokens).toBeLessThan(id === 'playwright' ? 2_500 : 2_000);
        expect(JSON.stringify(definitions)).not.toMatch(/"(filename|\w*[fF]ilePath)"/);
        expect(names).not.toContain('browser_evaluate');
        expect(names).not.toContain('evaluate_script');
        expect(names).not.toContain('browser_file_upload');
        const call = async (tool: string, args: Record<string, unknown> = {}) => {
          const result = await hub.callTool(id, tool, args, new AbortController().signal);
          expect(result.isError, result.content).toBe(false);
          return result.content;
        };
        if (id === 'playwright') {
          expect(await call('browser_navigate', { url })).toContain('Sovran MCP fixture');
          const snapshot = await call('browser_snapshot');
          expect(snapshot).toContain('Browser fixture');
          const ref = /button "Click fixture" \[ref=([^\]]+)\]/.exec(snapshot)?.[1];
          expect(ref).toBeDefined();
          await call('browser_click', { target: ref });
          expect(await call('browser_snapshot')).toContain('Clicked successfully');
          await call('browser_close');
        } else {
          const pages = await call('new_page', { url });
          const pageId = Number(/(?:^|\n)(\d+):.*127\.0\.0\.1/.exec(pages)?.[1]);
          expect(Number.isFinite(pageId), pages).toBe(true);
          expect(await call('take_snapshot', { pageId })).toContain('Browser fixture');
          expect(await call('list_console_messages', { pageId })).toContain('fixture console');
          expect(await call('list_network_requests', { pageId })).toContain(url);
        }
        await expect(
          hub.callTool(
            id,
            id === 'playwright' ? 'browser_run_code' : 'evaluate_script',
            {},
            new AbortController().signal,
          ),
        ).rejects.toThrow(/no longer offered/);
      } finally {
        await hub.dispose();
        packages.dispose();
      }
      expect(hub.tools()).toEqual([]);
      await until(() => {
        try {
          process.kill(pid!, 0);
          return false;
        } catch {
          return true;
        }
      }, 3000);
    },
    60_000,
  );

  it('completes a purchase over a large page within the budget of ADR-046', async () => {
    const items = Array.from(
      { length: 120 },
      (_, i) =>
        `<article><div><h3><a href="/items/${i}/product-with-a-long-readable-slug-${i}?variant=blue">Product ${i}</a></h3></div><span>€ ${i + 5}</span><button onclick="this.textContent='Added ${i}';cart.textContent='Cart: 1 item'">Add product ${i}</button><a href="/compare?left=${i}">Compare</a></article>`,
    ).join('');
    const nav = Array.from({ length: 24 }, (_, i) => `<li><a href="/section/${i}?ref=top-${i}">Section ${i}</a></li>`).join('');
    const fields = Array.from({ length: 24 }, (_, i) => `<label>Field ${i} <input name="f${i}"></label>`).join('<br>');
    const pages: Record<string, string> = {
      '/list': `<title>Catalog</title><nav><ul>${nav}</ul></nav><main><h1>Catalog</h1><p id="cart" role="status">Cart: 0 items</p>${items}<a href="/form">Checkout</a></main>`,
      '/form': `<title>Checkout</title><main><h1>Checkout</h1><form onsubmit="event.preventDefault();document.querySelector('h1').textContent='Order AB-1234 saved'">${fields}<button>Save order</button></form></main>`,
    };
    const shop = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(pages[(req.url ?? '').split('?')[0]!] ?? '<title>None</title>');
    });
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
    const packages = new ManagedMcpPackages({
      resources: `${process.cwd()}/resources/mcp`,
      storage: storage!,
      roots: () => [],
      authorize() {},
      changed() {},
    });
    const transports = new NodeMcpTransports({
      variables: () => ({ env: process.env, userHome: storage! }),
      token: async () => undefined,
      managedLaunch: async (server) => {
        const launch = await packages.launch(server);
        return { ...launch, args: [...launch.args!, '--headless'] };
      },
    });
    let announced = 0;
    const logger = { ...nullLogger, info: (line: string) => void (announced += Number(line.includes('tool list changed'))) };
    const hub = new McpHub({ transports, logger, client: { name: 'sovran-test', version: '0.1.0' } });
    // What a chat sends in all: every earlier answer goes along with each later request.
    let inChat = 0;
    let sent = 0;
    try {
      const managed = { id: 'playwright' as const, profile: 'isolated' as const, version: integration('playwright').version };
      hub.update([fromEntry({ id: 'playwright', command: 'node', timeoutSeconds: 30, managed })], true);
      await until(() => ['connected', 'error'].includes(hub.states()[0]!.status), 20_000);
      const call = async (tool: string, args: Record<string, unknown> = {}) => {
        const result = await hub.callTool('playwright', tool, args, new AbortController().signal);
        expect(result.isError, result.content).toBe(false);
        sent += inChat += estimateTokens(result.content);
        return result.content;
      };
      const find = async (name: string) => {
        const target = new RegExp(`"${name}"[^\\n]*\\[ref=([^\\]]+)\\]`).exec(await call('browser_find', { text: name }))?.[1];
        expect(target, name).toBeDefined();
        return target;
      };
      const offered = hub.tools();
      const port = (shop.address() as { port: number }).port;
      expect(await call('browser_navigate', { url: `http://127.0.0.1:${port}/list` })).toContain('Page outline');
      expect(await call('browser_click', { target: await find('Add product 87') })).toContain('Cart: 1 item');
      expect(await call('browser_click', { target: await find('Checkout') })).toContain('heading "Checkout"');
      expect(await call('browser_type', { target: await find('Field 3'), text: 'Rome' })).toContain('Rome');
      expect(await call('browser_click', { target: await find('Save order') })).toContain('Order AB-1234 saved');
      // The server announces its tools again after the first page: they are the same ones the model was offered.
      expect(announced).toBeGreaterThan(0);
      expect(hub.tools().every((tool, i) => tool === offered[i])).toBe(true);
      expect(inChat).toBeLessThanOrEqual(2_500);
      expect(sent).toBeLessThanOrEqual(15_000);
      process.stdout.write(`purchase: ${inChat} tokens in the chat, ${sent} sent\n`);
    } finally {
      await hub.dispose();
      packages.dispose();
      shop.closeAllConnections();
      await new Promise<void>((resolve) => shop.close(() => resolve()));
    }
  }, 60_000);
});
