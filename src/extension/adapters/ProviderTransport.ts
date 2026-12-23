import * as http from 'node:http';
import * as https from 'node:https';
import { pipeline, Readable } from 'node:stream';
import * as zlib from 'node:zlib';

/** Statuses whose responses never have a body (the Response constructor refuses one). */
const NO_BODY = new Set([204, 205, 304]);
/** How many times a request moves to another connection because the pooled one was already closed. */
const STALE_CONNECTIONS = 2;
const KEEP_ALIVE_MS = 30_000;

/** Not asked for, but some gateways compress anyway. Each part is flushed as it arrives, so streaming still streams. */
function decompressor(encoding: string | undefined) {
  const flush = zlib.constants.Z_SYNC_FLUSH;
  switch (encoding?.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip({ flush, finishFlush: flush });
    case 'deflate':
      return zlib.createInflate({ flush, finishFlush: flush });
    case 'br':
      return zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH });
    default:
      return undefined;
  }
}

function toResponse(res: http.IncomingMessage, signal: AbortSignal | null | undefined): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    for (const v of Array.isArray(value) ? value : [value ?? '']) headers.append(name, v);
  }
  if (NO_BODY.has(status)) {
    res.resume();
    return new Response(null, { status, headers });
  }
  const inflate = decompressor(res.headers['content-encoding']);
  // The callback is required; a failure reaches the reader through the last stream.
  const body: Readable = inflate ? pipeline(res, inflate, () => undefined) : res;
  // Node reports a cancelled response as a connection reset: say that it was cancelled instead.
  const cancel = () => body.destroy(new DOMException('This operation was aborted', 'AbortError'));
  signal?.addEventListener('abort', cancel, { once: true });
  body.once('close', () => signal?.removeEventListener('abort', cancel));
  return new Response(Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>, { status, headers });
}

/**
 * `fetch` for model requests, on Node's own HTTP client (ADR-039). The built-in fetch closes a request after 300 seconds
 * without data, and an extension cannot change that, because VS Code uses its own dispatcher: a server that reads a long
 * conversation before it answers may need more. Here only the caller's signal ends a wait. VS Code adds the user's
 * proxy and the system certificates to Node's client as it does for fetch. Redirects are never followed (ADR-021).
 */
export const providerFetch: typeof fetch = (input, init = {}) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const client = url.protocol === 'https:' ? https : http;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : undefined;
    const send = (staleLeft: number) => {
      let answered = false;
      const request = client.request(
        url,
        { method: init.method ?? 'GET', headers, ...(init.signal ? { signal: init.signal } : {}) },
        (res) => {
          answered = true;
          try {
            resolve(toResponse(res, init.signal));
          } catch (e) {
            // A status or a header that Response refuses.
            res.destroy();
            reject(e);
          }
        },
      );
      request.setSocketKeepAlive(true, KEEP_ALIVE_MS);
      request.on('error', (e: NodeJS.ErrnoException) => {
        // The server closed an idle connection just as it was picked for this request, which it never read.
        const stale = request.reusedSocket && !answered && (e.code === 'ECONNRESET' || e.code === 'EPIPE');
        if (stale && staleLeft > 0 && !init.signal?.aborted) send(staleLeft - 1);
        else reject(e);
      });
      request.end(body);
    };
    send(STALE_CONNECTIONS);
  });
