import { WebSocket } from 'ws';
import type { CdpTarget } from '../../browser-connection.ts';
import { Connection, type Transport } from './connection.ts';

/** One budget covers discovery and the WebSocket handshake. */
export interface ConnectOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** A server can echo arbitrary parts of a handshake, including transformed credentials. */
export function connectionFailure(target: CdpTarget, cause: unknown): unknown {
  if (target.headers === undefined) return cause;
  const error = new Error('CDP connection failed; check the endpoint, handshake headers, and connection timeout');
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) error.name = cause.name;
  return error;
}

/** Fetches a CDP discovery URL; follows up to 5 same-origin redirects only when no custom handshake headers are configured. */
async function fetchDiscovery(target: URL, headers: CdpTarget['headers'], signal: AbortSignal): Promise<Response> {
  if (headers !== undefined) return fetch(target, { signal, headers: { ...headers }, redirect: 'error' });
  let current = target;
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(current, { signal, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (location === null) throw new Error(`CDP discovery redirect missing location (HTTP ${response.status})`);
      const next = new URL(location, current);
      if (next.origin !== target.origin) throw new Error('CDP discovery redirected across origins');
      current = next;
      continue;
    }
    return response;
  }
  throw new Error('CDP discovery exceeded maximum redirects');
}

/** Discovers the browser endpoint, preserving a provider's path prefix and query string. */
async function debuggerUrl({ endpoint, headers }: CdpTarget, signal: AbortSignal): Promise<URL> {
  const url = new URL(endpoint);
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return url;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Expected an HTTP(S) or WebSocket CDP endpoint');
  const trimmedPath = url.pathname.replace(/\/+$/, '');
  const hasVersion = trimmedPath.endsWith('/json/version');
  if (!hasVersion) url.pathname = `${trimmedPath}/json/version`;
  let response = await fetchDiscovery(url, headers, signal);
  if (response.status === 404 && !hasVersion) {
    await response.body?.cancel();
    const withSlash = new URL(url.href);
    withSlash.pathname = `${url.pathname}/`;
    response = await fetchDiscovery(withSlash, headers, signal);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`CDP discovery failed with HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  const address: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'webSocketDebuggerUrl') : undefined;
  if (typeof address !== 'string' || !/^wss?:\/\//i.test(address)) throw new Error('CDP discovery returned no webSocketDebuggerUrl');
  const socket = new URL(address);
  if (headers !== undefined && (socket.host !== url.host || (url.protocol === 'https:' && socket.protocol !== 'wss:'))) {
    throw new Error('CDP discovery returned an untrusted WebSocket endpoint');
  }
  return socket;
}

/** Disables compression because a single screenshot can exceed the browser's decompression limit. */
function handshake(url: URL, headers: CdpTarget['headers'], signal: AbortSignal): Promise<Connection> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = new WebSocket(url, { headers: { ...headers }, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const abort = (): void => {
      reject(signal.reason);
      socket.terminate();
    };
    signal.addEventListener('abort', abort, { once: true });
    // A terminated handshake emits an error. After open, close carries any failure to the connection.
    socket.on('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    socket.once('open', () => {
      signal.removeEventListener('abort', abort);
      const transport: Transport = {
        send: (message) => socket.send(message),
        onMessage: (handler) => socket.on('message', (data) => {
          const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
          handler(bytes.toString('utf8'));
        }),
        onClose: (handler) => socket.once('close', handler),
        close: () => socket.terminate(),
      };
      resolve(new Connection(transport));
    });
  });
}

/** Unwraps undici's `TypeError: fetch failed` wrapper without returning an empty-message `AggregateError`. */
function unwrapFetchFailure(cause: unknown): unknown {
  if (!(cause instanceof TypeError) || cause.message !== 'fetch failed' || !(cause.cause instanceof Error)) return cause;
  const inner = cause.cause;
  if (inner.message !== '') return inner;
  if (inner instanceof AggregateError) {
    const nested = inner.errors.filter((entry): entry is Error => entry instanceof Error && entry.message !== '');
    const messages = [...new Set(nested.map((entry) => entry.message))];
    if (messages.length === 1) return nested[0];
    if (messages.length > 1) return new Error(messages.join('; '));
  }
  return cause;
}

/** Opens one flat CDP connection. Closing it leaves the remote browser running. */
export async function openCdpSocket(target: CdpTarget, options: ConnectOptions): Promise<{ connection: Connection; close(): void }> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    signal.throwIfAborted();
    const url = await debuggerUrl(target, signal);
    const connection = await handshake(url, target.headers, signal);
    return { connection, close: () => connection.close() };
  } catch (cause) {
    throw connectionFailure(target, unwrapFetchFailure(cause));
  }
}
