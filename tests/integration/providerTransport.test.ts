import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../../src/core/providers/errors';
import { OpenAICompatibleProvider } from '../../src/core/providers/openaiCompatible';
import { providerFetch } from '../../src/extension/adapters/ProviderTransport';

let server: http.Server;
let seen: http.IncomingMessage[] = [];

async function start(handler: http.RequestListener): Promise<string> {
  server = http.createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

afterEach(() => {
  server.closeAllConnections();
  server.close();
  seen = [];
});

const event = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const SSE = { 'content-type': 'text/event-stream' };

async function chat(baseUrl: string, options: { signal?: AbortSignal; timeoutSeconds?: number; onText?: () => void } = {}) {
  const provider = new OpenAICompatibleProvider({
    config: { id: 'p', name: 'P', baseUrl, timeoutSeconds: options.timeoutSeconds ?? 20, models: [] },
    getApiKey: async () => undefined,
    fetch: providerFetch,
  });
  const request = { model: 'm', messages: [{ role: 'user' as const, content: 'ciao è' }] };
  let text = '';
  try {
    for await (const e of provider.streamChat(request, options.signal ?? new AbortController().signal)) {
      if (e.type !== 'text') continue;
      text += e.text;
      options.onText?.();
    }
    return { text };
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    return { text, kind: e.kind, message: e.message };
  }
}

describe('provider transport', () => {
  it('delivers a stream piece by piece', async () => {
    const url = await start((_req, res) => {
      res.writeHead(200, SSE);
      res.write(event('one '));
      setTimeout(() => res.end(event('two') + DONE), 80);
    });
    const times: number[] = [];
    expect(await chat(url, { onText: () => times.push(Date.now()) })).toEqual({ text: 'one two' });
    expect(times[1]! - times[0]!).toBeGreaterThan(40);
  });

  it('sends a UTF-8 body with its length', async () => {
    let body = '';
    const url = await start((req, res) => {
      req.setEncoding('utf8').on('data', (d) => (body += d));
      req.on('end', () => res.writeHead(200, SSE).end(event('ok') + DONE));
    });
    await chat(url);
    expect(JSON.parse(body).messages[0].content).toBe('ciao è');
    expect(seen[0]!.headers['content-length']).toBe(String(Buffer.byteLength(body)));
  });

  it('reads a compressed stream nobody asked for, as it arrives', async () => {
    const url = await start((_req, res) => {
      res.writeHead(200, { ...SSE, 'content-encoding': 'gzip' });
      const zip = zlib.createGzip();
      zip.pipe(res);
      zip.write(event('one '));
      zip.flush(() => setTimeout(() => zip.end(event('two') + DONE), 80));
    });
    const times: number[] = [];
    expect(await chat(url, { onText: () => times.push(Date.now()) })).toEqual({ text: 'one two' });
    expect(times[1]! - times[0]!).toBeGreaterThan(40);
  });

  it('says "cancelled" when stopped before the headers', async () => {
    const url = await start(() => undefined);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 80);
    expect(await chat(url, { signal: stop.signal })).toMatchObject({ kind: 'cancelled' });
  });

  it('says "cancelled", not "interrupted", when stopped in the middle, and closes the connection', async () => {
    let closed: () => void;
    const connectionClosed = new Promise<void>((done) => (closed = done));
    const url = await start((_req, res) => {
      res.on('close', () => closed());
      res.writeHead(200, SSE).write(event('one'));
    });
    const stop = new AbortController();
    const result = await chat(url, { signal: stop.signal, onText: () => setTimeout(() => stop.abort(), 20) });
    expect(result).toMatchObject({ text: 'one', kind: 'cancelled' });
    await connectionClosed;
  });

  it('applies the timeout of the provider', async () => {
    const url = await start(() => undefined);
    const result = await chat(url, { timeoutSeconds: 5 });
    expect(result.kind).toBe('timeout');
  }, 9000);

  it('does not follow a redirect', async () => {
    const url = await start((_req, res) => res.writeHead(302, { location: 'http://example.invalid/' }).end());
    expect(await chat(url)).toMatchObject({ kind: 'redirect' });
    expect(seen).toHaveLength(1);
  });

  it('keeps the message of an error response', async () => {
    const url = await start((_req, res) =>
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"context length exceeded"}}'),
    );
    expect(await chat(url)).toMatchObject({ kind: 'context_length' });
  });

  it('reports a server that closes in the middle', async () => {
    const url = await start((_req, res) => {
      res.writeHead(200, SSE).write(event('one'));
      setTimeout(() => res.destroy(), 40);
    });
    expect(await chat(url)).toMatchObject({ text: 'one', kind: 'network', message: expect.stringContaining('interrupted') });
  });

  it('reports a port nobody listens on', async () => {
    const url = await start(() => undefined);
    await new Promise((done) => server.close(done));
    expect(await chat(url)).toMatchObject({ kind: 'network', message: expect.stringContaining('refused') });
  });

  it('moves to a new connection when the server closed the idle one', async () => {
    let requests = 0;
    const url = await start((req, res) => {
      // The second request arrives on the first connection, which closes without an answer, as an idle timeout would.
      if (++requests === 2) return void req.socket.destroy();
      req.resume().on('end', () => res.writeHead(200, SSE).end(event('ok') + DONE));
    });
    expect(await chat(url)).toEqual({ text: 'ok' });
    await new Promise((done) => setTimeout(done, 20));
    expect(await chat(url)).toEqual({ text: 'ok' });
    expect(requests).toBe(3);
  });

  it('accepts responses without a body and keeps repeated headers', async () => {
    const url = await start((_req, res) => res.writeHead(204, { 'set-cookie': ['a=1', 'b=2'] }).end());
    const res = await providerFetch(url);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('rejects a status that is not valid instead of crashing', async () => {
    const url = await start((_req, res) => res.writeHead(999).end());
    await expect(providerFetch(url)).rejects.toThrow();
  });
});
