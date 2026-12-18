import { readFile } from 'node:fs/promises';
import http, { STATUS_CODES } from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { mimeTypeForPath } from './mime.ts';
import {
  EngineError, isE2EError, raceAbort, rejectUnknownOptions, TestError, timeoutOption, waitDeadline, withTimeout,
  type EngineCall, type EngineStepFactory, type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { Protocol } from 'devtools-protocol';
import type { BrowserMembers, PageResponse, WebRequest, WebRoute } from '../browser.ts';
import { configuredHeadersFor, lowercaseNames } from '../protected-app.ts';
import { parseContinue, parseFulfill, requireNoArguments, type ContinueDecision, type FulfillDecision } from '../route-options.ts';
import { routeMethodMatches, routePatternsEqual, toRoutePattern, toWaitPattern, type NormalizedRoutePattern } from '../route-pattern.ts';
import { message, type BackgroundHandlers } from '../support.ts';
import { ProtocolError, type Session } from './cdp/connection.ts';
import { isDisconnectedError } from './errors.ts';

interface Settings {
  readonly resolveUrl: (url: string) => string;
  readonly projectPath: (path: string) => string;
  readonly handlers: BackgroundHandlers;
  readonly credentialScope: ReadonlySet<string>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  readonly step: EngineStepFactory;
}

type RouteArgs = Parameters<BrowserMembers['route']>;
type WaitOptions = { timeout?: number } | undefined;
type HeadersMap = Readonly<Record<string, string>>;
type AbortListener = (url: string, requestId: string, frameId: string) => void;
type Body = () => Promise<Buffer>;
type ReadBody = (start: () => Promise<Body>) => Promise<Body>;

interface Route {
  readonly pattern: NormalizedRoutePattern;
  readonly matches: (url: string) => boolean;
  readonly handler: RouteArgs[1];
  readonly timeoutMs: number;
}

interface Interception {
  readonly request: WebRequest;
  continued?: ContinueDecision;
  fulfilled?: Buffer;
}

interface InFlight {
  request: WebRequest;
  readonly redirected: boolean;
  interception?: Interception;
  waiting?: Listener<WebRequest>[];
  finish?: (result: Session | string) => void;
}

interface SessionState {
  readonly worker: boolean;
  readonly requests: Map<string, InFlight>;
  readonly paused: Map<string, Interception>;
  readonly redirects: Map<string, { headers: HeadersMap; replace: boolean }>;
  readonly authAttempts: Set<string>;
  readonly fetchIds: Map<string, string>;
  readonly off: (() => void)[];
  registrationBlock?: string;
  activeRoutes: number;
  intercepting: boolean;
  bypassing: boolean;
  cacheDisabled: boolean;
  configuring?: Promise<void>;
}

interface Candidate<T> {
  readonly view: T;
  readonly settle?: () => void;
}

type Listener<T> = (request: WebRequest, make: (signal: AbortSignal) => Candidate<T>) => void;

/** Decodes complete base64 `postDataEntries` with UTF-8 replacement (matching Playwright) or falls back to inline `postData`. */
function postDataOf(request: Protocol.Network.Request): string | undefined {
  const entries = request.postDataEntries;
  if (entries !== undefined && entries.length > 0 && entries.every((entry) => entry.bytes !== undefined)) {
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(entries.map((entry) => Buffer.from(entry.bytes!, 'base64'))));
  }
  return request.postData;
}

/** Converts a request to the public view before any route overrides apply. */
function requestView(request: Protocol.Network.Request): WebRequest {
  const { url, method, headers } = request;
  const postData = postDataOf(request);
  return { url, method, headers: lowercaseNames(headers), ...(postData === undefined ? {} : { postData }) };
}

const NATIVE_FETCH = globalThis.fetch;

/** Decompresses standard HTTP content-encodings using `node:zlib`; returns undefined when an encoding is unsupported or not actually compressed. */
function decodeBody(raw: Buffer, encodings: readonly string[]): Buffer | undefined {
  let current = raw;
  for (const encoding of [...encodings].toReversed()) {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      current = zlib.gunzipSync(current);
    } else if (encoding === 'deflate') {
      try {
        current = zlib.inflateSync(current);
      } catch {
        current = zlib.inflateRawSync(current);
      }
    } else if (encoding === 'br') {
      current = zlib.brotliDecompressSync(current);
    } else if (encoding === 'zstd') {
      const zstdDecompress = (zlib as typeof zlib & { zstdDecompressSync?: (buf: Buffer) => Buffer }).zstdDecompressSync;
      if (typeof zstdDecompress !== 'function') return undefined;
      current = zstdDecompress(current);
    } else if (encoding !== '' && encoding !== 'identity') {
      return undefined;
    }
  }
  return current;
}

/** Sends one upstream HTTP(S) request via `node:http`/`node:https` so forbidden Fetch headers like `sec-fetch-mode` pass through verbatim. */
function rawHttpRequest(
  url: string,
  method: string,
  headers: HeadersMap,
  payload: string | Buffer<ArrayBuffer> | undefined,
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly status: number; readonly statusText: string; readonly headers: HeadersMap; readonly setCookies: readonly string[]; readonly body: Buffer; readonly decoded: boolean }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const bodyBuf = payload === undefined ? undefined : typeof payload === 'string' ? Buffer.from(payload) : payload;
    const outHeaders: Record<string, string> = { ...headers };
    if (bodyBuf !== undefined && outHeaders['content-length'] === undefined && outHeaders['transfer-encoding'] === undefined) {
      outHeaders['content-length'] = String(bodyBuf.byteLength);
    }
    const req = transport.request(parsed, { method, headers: outHeaders, signal }, (res) => {
      const chunks: Buffer[] = [];
      let completed = false;
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', (err) => reject(err));
      res.on('aborted', () => reject(new Error('upstream response aborted')));
      res.on('end', () => {
        completed = true;
        const status = res.statusCode ?? 0;
        const rawBytes = Buffer.concat(chunks);
        const bodyless = method.toUpperCase() === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
        const declaredLength = res.headers['content-length'] === undefined ? undefined : Number(res.headers['content-length']);
        if (!bodyless && declaredLength !== undefined && Number.isFinite(declaredLength) && rawBytes.byteLength < declaredLength) {
          reject(new Error(`upstream response truncated: received ${rawBytes.byteLength} of ${declaredLength} bytes`));
          return;
        }
        const responseHeaders: Record<string, string> = {};
        const setCookies: string[] = [];
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          const lower = key.toLowerCase();
          if (lower === 'set-cookie') {
            for (const entry of Array.isArray(value) ? value : [value]) setCookies.push(entry);
            responseHeaders['set-cookie'] = setCookies.join('\n');
          } else {
            responseHeaders[lower] = Array.isArray(value) ? value.join(', ') : value;
          }
        }
        let body: Buffer = rawBytes;
        let decoded = false;
        const encodings = responseHeaders['content-encoding']?.toLowerCase().split(',').map((e) => e.trim()).filter(Boolean);
        if (!bodyless && encodings !== undefined && encodings.length > 0 && rawBytes.byteLength > 0) {
          try {
            const plain = decodeBody(rawBytes, encodings);
            if (plain !== undefined) {
              body = plain;
              decoded = true;
              delete responseHeaders['content-encoding'];
              responseHeaders['content-length'] = String(body.byteLength);
            }
          } catch {
            // Unrecognized or invalid encoding: leave raw bytes and headers untouched.
          }
        }
        resolve({ url, status, statusText: res.statusMessage ?? '', headers: responseHeaders, setCookies, body, decoded });
      });
      res.on('close', () => {
        if (!completed) reject(new Error('upstream connection closed prematurely'));
      });
    });
    req.on('error', (err) => reject(err));
    if (bodyBuf !== undefined) req.end(bodyBuf);
    else req.end();
  });
}

/** Translates raw upstream transport errors from `route.fetch()` into `ENGINE_FAILURE`, keeping e2e/abort/timeout errors intact. */
function translateUpstreamError(cause: unknown, signal: AbortSignal): never {
  if (isE2EError(cause)) throw cause;
  if (signal.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      throw new EngineError('OPERATION_TIMEOUT', 'route.fetch timed out', { retryable: false, cause });
    }
    throw cause;
  }
  if (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError')) throw cause;
  throw new EngineError('ENGINE_FAILURE', `route.fetch failed: ${message(cause)}`, { retryable: false, cause });
}

/** A body read always gives the caller its own bytes or the original read failure. */
async function readResponseBody(api: 'route.fetch' | 'waitForResponse', read: Body): Promise<Body> {
  try {
    const bytes = await read();
    return async () => Buffer.from(bytes);
  } catch (cause) {
    const error = new TestError('ACTION_FAILED', `${api}: response body could not be read: ${message(cause)}`);
    return () => Promise.reject(error);
  }
}

/**
 * Exposes the same response readers to wait predicates and route handlers.
 * `ok` is the 2xx rule `request` and `toBeOK` hold to, as on the Playwright engine.
 */
function webResponse(url: string, status: number, statusText: string, headers: HeadersMap, body: Body): WebResponse {
  const text = async () => new TextDecoder().decode(await body());
  return {
    url, status, ok: status >= 200 && status <= 299, statusText, headers, body, text,
    // oxlint-disable-next-line e2e/no-unchecked-json -- the public caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
  };
}

/** A matched response's body gets its own action budget after the wait ends. */
function readWithBudget(call: EngineCall, start: () => Promise<Body>): Promise<Body> {
  const ms = Math.round(waitDeadline(call.timeoutMs).remaining());
  return withTimeout(raceAbort(start, call.signal, 'waitForResponse body'), ms, () => new TestError('ACTION_FAILED',
    `waitForResponse: response body did not finish within ${ms}ms`));
}

/** Keeps an accepted view alive while canceling in-progress reads of rejected candidates. */
function responseCandidate(
  request: WebRequest, response: Protocol.Network.Response, read: Body, signal: AbortSignal, readBody: ReadBody,
): Candidate<PageResponse> {
  let settled = false;
  let pending: Promise<Body> | undefined;
  const start = () => pending ??= readResponseBody('waitForResponse', read);
  const body = async (): Promise<Buffer> => {
    if (!settled && !signal.aborted) {
      const during = await raceAbort(start(), signal, 'waitForResponse body').catch((cause: unknown) => {
        if (!settled) throw cause;
        return undefined;
      });
      if (during) return during();
    }
    return (await readBody(start))();
  };
  const view = { ...webResponse(response.url, response.status, response.statusText, lowercaseNames(response.headers), body), request };
  return { view, settle: () => { settled = true; void start(); } };
}

/** Predicates run concurrently, so a streaming response cannot obstruct a later match. */
async function waitFor<T>(
  api: 'waitForRequest' | 'waitForResponse',
  listeners: Set<Listener<T>>,
  pattern: RouteArgs[0] | ((value: T) => boolean | Promise<boolean>),
  options: WaitOptions,
  call: EngineCall,
  base: () => string,
): Promise<T> {
  rejectUnknownOptions(`context.${api}`, options, ['timeout']);
  const timeout = timeoutOption(options);
  const wanted = toWaitPattern(`context.${api}`, pattern);
  const url = typeof wanted === 'function' ? undefined : urlPattern(wanted.url, base);
  const scope = new AbortController();
  const signal = AbortSignal.any([scope.signal, call.signal]);
  let listener!: Listener<T>;
  const match = new Promise<Candidate<T>>((resolve, reject) => {
    listener = (request, make) => {
      if (typeof wanted !== 'function' && (!url?.matches(request.url) || !routeMethodMatches(wanted, request.method))) return;
      const candidate = make(signal);
      if (typeof wanted !== 'function') return resolve(candidate);
      // Pass through the predicate's exact rejection, including thrown non-Errors.
      try {
        void Promise.resolve(wanted(candidate.view)).then((accept) => { if (accept) resolve(candidate); }, reject);
      } catch (cause) {
        reject(cause);
      }
    };
    listeners.add(listener);
  });
  try {
    const accepted = await withTimeout(raceAbort(match, signal, api), timeout ? Math.min(call.timeoutMs, timeout) : call.timeoutMs,
      () => new EngineError('OPERATION_TIMEOUT', `${api} timed out`, { retryable: false }));
    accepted.settle?.();
    return accepted.view;
  } finally {
    listeners.delete(listener);
    scope.abort();
  }
}

/** Chromium requires one entry per Set-Cookie line. */
function headerEntries(headers: HeadersMap): Protocol.Fetch.HeaderEntry[] {
  return Object.entries(headers).flatMap(([name, field]) =>
    (name === 'set-cookie' ? field.split('\n') : [field]).map((value) => ({ name, value })));
}

/** Commas and scheme names inside quoted challenge parameters are data. */
function challengesBasic(header: string | null): boolean {
  const challenges = header?.replace(/"(?:[^"\\]|\\.)*"/g, '""') ?? '';
  return /(?:^|,)\s*basic(?:\s|,|$)/i.test(challenges);
}

/** Drops both Network and Fetch bookkeeping for a completed request. */
function forgetRequest(state: SessionState, id: string): void {
  state.paused.delete(id);
  state.requests.delete(id);
  state.redirects.delete(id);
  const fetchId = state.fetchIds.get(id);
  if (fetchId !== undefined) state.authAttempts.delete(fetchId);
  state.fetchIds.delete(id);
}

const BROWSER_HEADERS = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method',
  'connection', 'content-length', 'cookie', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer',
  'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via',
]);

/** Leave cookies and framing to Chromium, and retain the browser's own origin and security headers. */
function continueHeaders(request: WebRequest, overrides: HeadersMap): Protocol.Fetch.HeaderEntry[] {
  const headers = { ...overrides };
  for (const [name, value] of Object.entries(headers)) {
    if (BROWSER_HEADERS.has(name) || /^(?:proxy-|sec-|:)/.test(name) ||
      (/^x-(?:http-method(?:-override)?|method-override)$/.test(name) && /^(?:connect|trace|track)$/i.test(value))) {
      delete headers[name];
    }
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (name === 'origin' || name === 'referer' || name.startsWith('sec-') ||
      name === 'access-control-request-headers' || name === 'access-control-request-method') {
      headers[name] = value;
    }
  }
  return headerEntries(headers);
}

/** Sends fixture bytes without converting binary bodies through a string. */
async function fulfill(session: Session, requestId: string, interception: Interception, decision: FulfillDecision): Promise<void> {
  const { status, path: file, json } = decision;
  const bytes = file !== undefined ? await readFile(file) : Buffer.from(json !== undefined ? JSON.stringify(json) : decision.body ?? '');
  const headers = { ...lowercaseNames(decision.headers) };
  const { request } = interception;
  const origin = request.headers['origin'];
  if (origin && origin !== URL.parse(request.url)?.origin && headers['access-control-allow-origin'] === undefined) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] ??= 'true';
  }
  const type = decision.contentType ?? (json !== undefined ? 'application/json'
    : file !== undefined ? mimeTypeForPath(file) ?? 'application/octet-stream' : undefined);
  if (type !== undefined) headers['content-type'] = type;
  if (bytes.length) headers['content-length'] ??= String(bytes.length);
  // Chromium can discard the body before Network.getResponseBody, e.g. for a rejected stylesheet.
  interception.fulfilled = bytes;
  await session.send('Fetch.fulfillRequest', {
    requestId, responseCode: status, responsePhrase: STATUS_CODES[status] ?? 'Unknown',
    responseHeaders: headerEntries(headers), body: bytes.toString('base64'),
  });
}

/** Parses one RFC 6265 `Set-Cookie` header against `url` for CDP `Network.setCookies`; undefined when rejected by cookie rules. */
function parseSetCookie(header: string, url: URL): Protocol.Network.CookieParam | undefined {
  const parts = header.split(';');
  const first = parts.shift() ?? '';
  const eq = first.indexOf('=');
  if (eq <= 0) return undefined;
  const name = first.slice(0, eq).trim();
  if (name === '') return undefined;
  const value = first.slice(eq + 1).trim();
  const isLocal = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  const secureOrigin = url.protocol === 'https:' || isLocal;
  let domain: string | undefined;
  let cookiePath: string | undefined;
  let maxAge: number | undefined;
  let expires: number | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: Protocol.Network.CookieSameSite | undefined;
  for (const raw of parts) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const sep = trimmed.indexOf('=');
    const attr = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim().toLowerCase();
    const val = sep === -1 ? '' : trimmed.slice(sep + 1).trim();
    switch (attr) {
      case 'domain': {
        const cleaned = val.replace(/^\./, '').toLowerCase();
        if (cleaned !== '') domain = cleaned;
        break;
      }
      case 'path':
        if (val.startsWith('/')) cookiePath = val;
        break;
      case 'max-age':
        if (/^-?\d+$/.test(val)) maxAge = Number(val);
        break;
      case 'expires': {
        const parsed = Date.parse(val);
        if (Number.isFinite(parsed)) expires = Math.floor(parsed / 1000);
        break;
      }
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'samesite': {
        const mode = val.toLowerCase();
        if (mode === 'strict') sameSite = 'Strict';
        else if (mode === 'lax') sameSite = 'Lax';
        else if (mode === 'none') sameSite = 'None';
        break;
      }
    }
  }
  const host = url.hostname.toLowerCase();
  if (domain !== undefined && host !== domain && !host.endsWith(`.${domain}`)) return undefined;
  if (secure && !secureOrigin) return undefined;
  if (name.startsWith('__Secure-') && (!secure || !secureOrigin)) return undefined;
  if (name.startsWith('__Host-') && (!secure || !secureOrigin || domain !== undefined || cookiePath !== '/')) return undefined;
  const lastSlash = url.pathname.lastIndexOf('/');
  const defaultPath = url.pathname.startsWith('/') && lastSlash > 0 ? url.pathname.slice(0, lastSlash) : '/';
  const finalExpires = maxAge !== undefined ? (maxAge <= 0 ? 1 : Math.floor(Date.now() / 1000) + maxAge) : expires !== undefined ? Math.max(1, expires) : undefined;
  const pathValue = cookiePath ?? defaultPath;
  // Chromium forces `secure: true` whenever `url` uses https:, even if `secure: false` is passed.
  const cookieUrl = secure ? url.href : `http://${url.host}${url.pathname}`;
  return {
    name,
    value,
    url: cookieUrl,
    path: pathValue,
    ...(domain === undefined ? {} : { domain: `.${domain}` }),
    ...(finalExpires === undefined ? {} : { expires: finalExpires }),
    ...(secure ? { secure: true } : { secure: false }),
    ...(httpOnly ? { httpOnly: true } : {}),
    ...(sameSite === undefined ? {} : { sameSite }),
  };
}

/** Routes and waits shared by every attached page and out-of-process frame in one context. */
export class CdpNetworkManager {
  private readonly sessions = new Map<Session, SessionState>();
  private readonly serviceWorkers = new Set<Session>();
  private readonly requests = new Set<Listener<WebRequest>>();
  private readonly responses = new Set<Listener<PageResponse>>();
  private readonly abortListeners = new Set<AbortListener>();
  private readonly aborted = new Map<string, string>();
  private readonly readBody: ReadBody;
  private readonly headers: HeadersMap | undefined;
  private routes: Route[] = [];
  private offline = false;

  constructor(private readonly settings: Settings) {
    this.headers = settings.headers === undefined ? undefined : lowercaseNames(settings.headers);
    this.readBody = settings.step({ name: 'context.waitForResponse.body' }, readWithBudget);
  }

  /** Observes a test's abort before the navigation receives its network error. */
  onRouteAbort(listener: AbortListener): () => void {
    this.abortListeners.add(listener);
    return () => void this.abortListeners.delete(listener);
  }

  /** Whether the last request for this URL was aborted by a route. */
  wasRouteAborted(url: string): boolean {
    return this.aborted.has(url);
  }

  /** Installs listeners before enabling delivery, including when a popup is paused on startup. */
  async attachSession(session: Session, type: 'page' | 'worker' = 'page'): Promise<void> {
    if (this.sessions.has(session)) return;
    const state: SessionState = {
      worker: type === 'worker', requests: new Map(), paused: new Map(), redirects: new Map(), fetchIds: new Map(), authAttempts: new Set(),
      off: [], activeRoutes: 0, intercepting: false, bypassing: false, cacheDisabled: false,
    };
    this.sessions.set(session, state);
    const announce = (sent: InFlight, paused?: Interception) => {
      if (paused) {
        sent.interception = paused;
        const postData = sent.request.postData ?? paused.request.postData;
        sent.request = {
          ...sent.request,
          headers: { ...sent.request.headers, ...paused.request.headers },
          ...(postData === undefined ? {} : { postData }),
        };
      }
      const waiting = sent.waiting;
      delete sent.waiting;
      for (const listener of waiting ?? []) {
        if (this.requests.has(listener)) listener(sent.request, () => ({ view: sent.request }));
      }
    };
    // A worker reports Network events while its parent handles Fetch. Frame navigations can switch sessions too.
    const ownerOf = (id: string, field: 'requests' | 'fetchIds' | 'redirects' = 'requests') => {
      if (state[field].has(id)) return state;
      for (const candidate of this.sessions.values()) {
        if (candidate[field].has(id)) return candidate;
      }
      return state;
    };
    const finish = (id: string, failure?: string) => {
      const owner = ownerOf(id);
      const sent = owner.requests.get(id);
      if (sent) announce(sent);
      sent?.finish?.(failure ?? session);
      if (owner.worker) forgetRequest(ownerOf(id, 'fetchIds'), id);
      forgetRequest(owner, id);
      if (owner !== state) forgetRequest(state, id);
    };
    state.off.push(
      session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, initiator }) => {
        if (initiator.type === 'preflight' || /^data:/i.test(request.url)) return;
        const previous = state.requests.get(requestId);
        if (previous && redirectResponse) {
          announce(previous);
          this.response(session, requestId, previous, redirectResponse);
          previous.finish?.('Response body is unavailable for redirect responses');
        }
        const view = requestView(request);
        if (this.aborted.get(view.url) !== requestId) this.aborted.delete(view.url);
        const sent: InFlight = { request: view, redirected: redirectResponse !== undefined, waiting: [...this.requests] };
        state.requests.set(requestId, sent);
        // Only Fetch carries cookies added by the browser. Either event can arrive first.
        const fetchState = state.worker && state.intercepting ? ownerOf(requestId, 'fetchIds') : state;
        const paused = fetchState.paused.get(requestId);
        fetchState.paused.delete(requestId);
        if (paused || !state.intercepting || !/^https?:/.test(view.url)) announce(sent, paused);
      }),
      session.on('Network.responseReceived', ({ requestId, response }) => {
        const sent = ownerOf(requestId).requests.get(requestId);
        if (sent) {
          announce(sent);
          this.response(session, requestId, sent, response);
        }
      }),
      session.on('Network.loadingFinished', ({ requestId }) => finish(requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => finish(requestId, errorText)),
      session.on('Fetch.requestPaused', (event) => {
        const paused: Interception = { request: requestView(event.request) };
        const preflightMethod = paused.request.method === 'OPTIONS' ? paused.request.headers['access-control-request-method'] : undefined;
        const isPreflight = preflightMethod !== undefined && preflightMethod !== '';
        const preflightMatched = isPreflight && this.routes.some((route) =>
          route.matches(paused.request.url) && routeMethodMatches(route.pattern, preflightMethod));
        let redirected = event.redirectedRequestId !== undefined;
        if (event.networkId && !preflightMatched) {
          const sent = ownerOf(event.networkId).requests.get(event.networkId);
          // A cross-origin redirect can start a fresh Fetch job with only the Network id in common.
          redirected ||= sent?.redirected === true;
          if (sent?.waiting) announce(sent, paused);
          else state.paused.set(event.networkId, paused);
          const earlier = state.fetchIds.get(event.networkId);
          if (earlier !== undefined && earlier !== event.requestId) state.authAttempts.delete(earlier);
          state.fetchIds.set(event.networkId, event.requestId);
        }
        const work = (preflightMatched ? this.preflight(session, event.requestId, paused.request.headers)
          : isPreflight ? this.continuePreflight(session, event.requestId, paused.request)
          : redirected ? this.continueRedirect(session, event.networkId ? ownerOf(event.networkId, 'redirects') : state, event, paused.request)
          : this.route(session, state, event, paused)).catch(() => {
          // A target can close before an automatic continuation reaches Chromium.
          return session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined);
        });
        this.settings.handlers.track('route', work);
      }),
      session.on('Fetch.authRequired', (event) => {
        void this.authenticate(session, state, event).catch(() =>
          session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined));
      }),
    );
    try {
      await Promise.all([
        // A worker starts online with no rule. Its offline rule cannot hold it back (the page starts it either way),
        // so a refusal must not drop it from request tracking too.
        this.configure(session, state), ...(type !== 'worker' ? [this.emulate(session)] : this.offline ? [this.emulate(session).catch(() => undefined)] : []),
        ...(type === 'page' && this.headers !== undefined ? [this.blockRegistration(session, state)] : []),
      ]);
      state.off.push(session.onDetach(() => void this.detachSession(session).catch(() => undefined)));
    } catch (cause) {
      await this.detachSession(session);
      throw cause;
    }
  }

  /** Bypassing a service worker alone still lets it register and fetch without the configured headers. */
  private async blockRegistration(session: Session, state: SessionState): Promise<void> {
    const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'if (globalThis.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => undefined',
    });
    state.registrationBlock = identifier;
  }

  /** Apply connectivity before the worker runs, keeping its internal fetches out of page request waits. */
  async attachServiceWorker(session: Session): Promise<void> {
    this.serviceWorkers.add(session);
    session.onDetach(() => this.serviceWorkers.delete(session));
    await Promise.all([session.send('Network.enable'), session.send('Runtime.enable')]);
    await this.emulate(session);
    await session.send('Runtime.runIfWaitingForDebugger');
  }

  /** Releases a detached target and settles body readers still waiting for its events. */
  async detachSession(session: Session): Promise<void> {
    const state = this.sessions.get(session);
    if (!state) return;
    this.sessions.delete(session);
    for (const remove of state.off) remove();
    for (const request of state.requests.values()) request.finish?.('session detached');
    if (state.worker) {
      for (const id of state.requests.keys()) {
        for (const parent of this.sessions.values()) if (parent.fetchIds.has(id)) forgetRequest(parent, id);
      }
      return;
    }
    state.requests.clear();
    state.paused.clear();
    state.redirects.clear();
    state.authAttempts.clear();
    state.fetchIds.clear();
    // A persistent page can outlive this manager. Leaving Fetch enabled would stall its requests.
    const reset: Promise<void>[] = [];
    if (state.registrationBlock !== undefined) reset.push(session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: state.registrationBlock }));
    reset.push(this.configure(session, state, true));
    if (this.offline) reset.push(this.emulate(session, false));
    await Promise.allSettled(reset);
  }

  /** Waits for the first matching page request across this context. */
  waitForRequest(pattern: Parameters<BrowserMembers['waitForRequest']>[0], options: WaitOptions, call: EngineCall): Promise<WebRequest> {
    return waitFor('waitForRequest', this.requests, pattern, options, call, () => this.settings.resolveUrl(''));
  }

  /** Matches at headers and defers the body read until completion. */
  waitForResponse(pattern: Parameters<BrowserMembers['waitForResponse']>[0], options: WaitOptions, call: EngineCall): Promise<PageResponse> {
    return waitFor('waitForResponse', this.responses, pattern, options, call, () => this.settings.resolveUrl(''));
  }

  /** Delivers a response to current waits, sharing the protocol read between them. */
  private response(session: Session, requestId: string, sent: InFlight, response: Protocol.Network.Response): void {
    if (!this.responses.size) return;
    const { continued, fulfilled } = sent.interception ?? {};
    const request = continued ? { ...sent.request, ...continued } : sent.request;
    if (continued?.url) response = { ...response, url: continued.url };
    const done = new Promise<Session | string>((resolve) => { sent.finish = resolve; });
    const bytes = async () => {
      if (response.status === 204 || request.method === 'HEAD') return Buffer.alloc(0);
      if (fulfilled && (response.status < 300 || response.status >= 400)) return fulfilled;
      const finished = await done;
      if (typeof finished === 'string') throw new Error(finished);
      const result = await finished.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
        if (finished === session) throw cause;
        return session.send('Network.getResponseBody', { requestId });
      });
      return Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
    };
    let pending: Promise<Buffer> | undefined;
    const read = () => pending ??= bytes();
    for (const listener of this.responses) {
      listener(request, (signal) => responseCandidate(request, response, read, signal, this.readBody));
    }
  }

  /** Registers a handler above all earlier routes. */
  async addRoute(pattern: RouteArgs[0], handler: RouteArgs[1], call: EngineCall): Promise<void> {
    const normalized = toRoutePattern('context.route', pattern);
    const { matches } = urlPattern(normalized.url, () => this.settings.resolveUrl(''));
    const route = { pattern: normalized, handler, matches, timeoutMs: call.timeoutMs };
    this.routes.unshift(route);
    try {
      await this.refresh();
    } catch (cause) {
      this.routes = this.routes.filter((entry) => entry !== route);
      if (!this.routes.length) await this.refresh().catch(() => undefined);
      throw cause;
    }
  }

  /** Removes structurally identical patterns, including the method qualifier. */
  async removeRoutes(pattern: RouteArgs[0]): Promise<void> {
    const normalized = toRoutePattern('context.unroute', pattern);
    this.routes = this.routes.filter((route) => !routePatternsEqual(route.pattern, normalized));
    await this.refresh();
  }

  /** Keeps configured headers and authentication after removing test routes. */
  async clearRoutes(): Promise<void> {
    this.routes = [];
    await this.refresh();
  }

  /** Applies the same interception rules to all sessions. */
  private async refresh(): Promise<void> {
    await Promise.all(Array.from(this.sessions, ([session, state]) => this.configure(session, state)));
  }

  /** Dispatch the first setup before the target resumes, then serialize changes for that session. */
  private configure(session: Session, state: SessionState, detach = false): Promise<void> {
    // Fetch.disable would resume a paused request when its own handler removes the last route.
    if (!detach && state.activeRoutes > 0 && !this.routes.length) return Promise.resolve();
    const bypass = !detach && this.headers !== undefined;
    const disableCache = bypass || (!detach && this.routes.length > 0);
    const handleAuthRequests = !detach && this.settings.basicAuth !== undefined;
    const intercept = disableCache || handleAuthRequests;
    // Dedicated workers inherit interception and connectivity from the page and cannot configure either directly.
    if (state.worker) {
      state.intercepting = intercept;
      return Promise.resolve();
    }
    const apply = async () => {
      const changes: Promise<void>[] = [];
      if (state.cacheDisabled !== disableCache) {
        changes.push(session.send('Network.setCacheDisabled', { cacheDisabled: disableCache }).then(() => { state.cacheDisabled = disableCache; }));
      }
      if (state.bypassing !== bypass) {
        changes.push(session.send('Network.setBypassServiceWorker', { bypass }).then(() => { state.bypassing = bypass; }));
      }
      if (state.intercepting !== intercept) {
        const command = intercept ? session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests }) : session.send('Fetch.disable');
        changes.push(command.then(() => { state.intercepting = intercept; }));
      }
      const failure = (await Promise.allSettled(changes)).find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    };
    const pending = state.configuring ? state.configuring.then(apply, apply) : apply();
    state.configuring = pending;
    return pending;
  }

  /** New targets inherit the current connectivity setting. */
  async setOffline(offline: boolean): Promise<void> {
    this.offline = offline;
    await Promise.all([...this.sessions.keys(), ...this.serviceWorkers].map((session) => this.emulate(session)));
  }

  /** Applies the network state to one page or frame. */
  private emulate(session: Session, offline = this.offline): Promise<void> {
    const conditions = { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    if (this.sessions.get(session)?.worker) {
      // Chromium 160 stopped carrying a page's offline state into its dedicated workers. Only a worker already gone,
      // or a Chromium without the per-rule command (which still carries it), leaves nothing to apply.
      // The top-level `offline` is deprecated, but a Chromium before the per-rule `offline` field requires it.
      return session.send('Network.emulateNetworkConditionsByRule', { offline, matchedNetworkConditions: [{ urlPattern: '', ...conditions }] }).then(() => undefined, (cause: unknown) => {
        if (isDisconnectedError(cause) || (cause instanceof ProtocolError && cause.code === -32601)) return;
        throw cause;
      });
    }
    return session.send('Network.emulateNetworkConditions', conditions);
  }

  /** Only an allowed server can receive credentials, once per request, never a proxy. */
  private async authenticate(session: Session, state: SessionState, event: Protocol.Fetch.AuthRequiredEvent): Promise<void> {
    const { authChallenge, requestId } = event;
    const { basicAuth, credentialScope } = this.settings;
    const origin = URL.parse(authChallenge.origin)?.origin;
    const provide = basicAuth !== undefined && authChallenge.source !== 'Proxy' && origin !== undefined &&
      credentialScope.has(origin) && !state.authAttempts.has(requestId);
    if (provide) state.authAttempts.add(requestId);
    await session.send('Fetch.continueWithAuth', {
      requestId, authChallengeResponse: provide ? { response: 'ProvideCredentials', ...basicAuth } : { response: 'CancelAuth' },
    });
  }

  /** Resolves headers against the final destination of a continue override. */
  private configured(url: string): HeadersMap | undefined {
    return configuredHeadersFor(url, this.settings.credentialScope, this.headers);
  }

  /** Reads the upstream response without following a redirect or deciding the route. */
  private async upstream(session: Session, request: WebRequest, original: Protocol.Network.Request, timeoutMs: number): Promise<WebResponse> {
    const signal = AbortSignal.timeout(timeoutMs);
    const { basicAuth, credentialScope } = this.settings;
    const headers = { ...request.headers, ...this.configured(request.url) };
    const entries = original.postDataEntries;
    let payload: string | Buffer<ArrayBuffer> | undefined = request.postData;
    if (entries?.length) {
      payload = Buffer.concat(entries.map(({ bytes }) => {
        if (bytes === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
        return Buffer.from(bytes, 'base64');
      }));
    }
    if (original.hasPostData && payload === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
    if (payload !== undefined) headers['content-type'] ??= 'application/octet-stream';
    if (globalThis.fetch === NATIVE_FETCH && /^https?:/i.test(request.url)) {
      const sendRaw = () => raceAbort(() => rawHttpRequest(request.url, request.method, headers, payload, signal), signal, 'route.fetch');
      try {
        let result = await sendRaw();
        if (result.status === 401 && basicAuth && credentialScope.has(new URL(request.url).origin) &&
          headers['authorization'] === undefined && challengesBasic(result.headers['www-authenticate'] ?? null)) {
          headers['authorization'] = `Basic ${Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64')}`;
          result = await sendRaw();
        }
        if (result.setCookies.length) {
          const targetUrl = new URL(result.url || request.url);
          const cookies = result.setCookies.map((header) => parseSetCookie(header, targetUrl)).filter((cookie): cookie is Protocol.Network.CookieParam => cookie !== undefined);
          if (cookies.length > 0) await Promise.all(cookies.map((cookie) => session.send('Network.setCookie', cookie).catch(() => undefined)));
        }
        const bytes = result.body;
        return webResponse(result.url, result.status, result.statusText, result.headers, async () => Buffer.from(bytes));
      } catch (cause) {
        translateUpstreamError(cause, signal);
      }
    }
    const send = () => raceAbort(() => fetch(request.url, {
      signal, method: request.method, headers, redirect: 'manual',
      ...(payload === undefined ? {} : { body: payload }),
    }), signal, 'route.fetch');
    try {
      let result = await send();
      if (result.status === 401 && basicAuth && credentialScope.has(new URL(request.url).origin) &&
        headers['authorization'] === undefined && challengesBasic(result.headers.get('www-authenticate'))) {
        await result.body?.cancel();
        headers['authorization'] = `Basic ${Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64')}`;
        result = await send();
      }
      const responseHeaders = Object.fromEntries(result.headers);
      const setCookies = result.headers.getSetCookie();
      if (setCookies.length) {
        responseHeaders['set-cookie'] = setCookies.join('\n');
        const targetUrl = new URL(result.url || request.url);
        const cookies = setCookies.map((header) => parseSetCookie(header, targetUrl)).filter((cookie): cookie is Protocol.Network.CookieParam => cookie !== undefined);
        if (cookies.length > 0) await Promise.all(cookies.map((cookie) => session.send('Network.setCookie', cookie).catch(() => undefined)));
      }
      if (result.bodyUsed) {
        const body = await readResponseBody('route.fetch', async () => Buffer.from(await result.arrayBuffer()));
        return webResponse(result.url, result.status, result.statusText, responseHeaders, body);
      }
      const bytes = Buffer.from(await raceAbort(() => result.arrayBuffer(), signal, 'route.fetch'));
      // Node fetch decodes the body but keeps the upstream representation headers.
      // Leave headers intact on bodyless responses and when undici did not decode a zstd frame.
      const bodyless = request.method.toUpperCase() === 'HEAD' || result.status === 204 || result.status === 304 || (result.status >= 100 && result.status < 200);
      const encodings = responseHeaders['content-encoding']?.toLowerCase().split(',').map((encoding) => encoding.trim());
      const undecodedZstd = encodings?.includes('zstd') === true && bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd;
      if (!bodyless && !undecodedZstd && encodings?.every((encoding) => ['gzip', 'x-gzip', 'deflate', 'br', 'zstd'].includes(encoding))) {
        delete responseHeaders['content-encoding'];
        responseHeaders['content-length'] = String(bytes.byteLength);
      }
      const body = async (): Promise<Buffer> => Buffer.from(bytes);
      return webResponse(result.url, result.status, result.statusText, responseHeaders, body);
    } catch (cause) {
      translateUpstreamError(cause, signal);
    }
  }

  /** Let the route decide the actual request, without exposing a browser-generated OPTIONS request. */
  private preflight(session: Session, requestId: string, headers: HeadersMap): Promise<void> {
    return session.send('Fetch.fulfillRequest', {
      requestId, responseCode: 204, responseHeaders: headerEntries({
        'access-control-allow-origin': headers['origin'] ?? '*',
        'access-control-allow-methods': headers['access-control-request-method']!,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': headers['access-control-request-headers'] ?? '',
      }),
    });
  }

  /** Forward an unmatched CORS preflight upstream while keeping configured headers and Chromium's preflight control headers. */
  private continuePreflight(session: Session, requestId: string, request: WebRequest): Promise<void> {
    const configured = this.configured(request.url);
    return session.send('Fetch.continueRequest', {
      requestId,
      ...(configured === undefined ? {} : { headers: continueHeaders(request, { ...request.headers, ...configured }) }),
    });
  }

  /** Retain the first hop's overrides without entering a test route twice. */
  private continueRedirect(session: Session, state: SessionState, { networkId, requestId }: Protocol.Fetch.RequestPausedEvent, request: WebRequest): Promise<void> {
    const original = networkId === undefined ? undefined : state.redirects.get(networkId);
    const headers = original?.replace ? original.headers : { ...request.headers, ...original?.headers };
    return session.send('Fetch.continueRequest', { requestId, ...(original === undefined ? {} : { headers: continueHeaders(request, headers) }) });
  }

  /** Takes one snapshot of the handler stack for a paused request. */
  private async route(session: Session, state: SessionState, event: Protocol.Fetch.RequestPausedEvent, interception: Interception): Promise<void> {
    const { requestId, networkId, frameId } = event;
    const { request } = interception;
    const resume = async ({ headers, postData, ...changes }: ContinueDecision = {}, recordContinued = false): Promise<void> => {
      const configured = this.configured(changes.url ?? request.url);
      const merged = headers === undefined && configured === undefined ? undefined : { ...lowercaseNames(headers ?? request.headers), ...configured };
      if (merged && changes.url && new URL(changes.url).origin !== new URL(request.url).origin) {
        for (const name of ['cookie', 'authorization', 'proxy-authorization']) {
          if (configured?.[name] === undefined && merged[name] === request.headers[name]) delete merged[name];
        }
      }
      if (recordContinued) {
        interception.continued = {
          ...changes,
          ...(merged === undefined ? {} : { headers: merged }),
          ...(postData === undefined ? {} : { postData }),
        };
      }
      if (networkId && merged) {
        // Never replay Chromium's own cookies or challenge credentials on a redirect.
        const overrides = { ...lowercaseNames(headers ?? {}) };
        if (overrides['authorization'] === request.headers['authorization']) delete overrides['authorization'];
        state.redirects.set(networkId, { headers: { ...overrides, ...configured }, replace: headers !== undefined });
      }
      await session.send('Fetch.continueRequest', {
        requestId, ...changes,
        ...(merged === undefined ? {} : { headers: continueHeaders(request, merged) }),
        ...(postData === undefined ? {} : { postData: Buffer.from(postData).toString('base64') }),
      });
    };
    const abort = async (): Promise<void> => {
      const id = networkId ?? requestId;
      this.aborted.set(request.url, id);
      if (this.aborted.size > 256) this.aborted.delete(this.aborted.keys().next().value!);
      for (const listener of this.abortListeners) {
        try {
          listener(request.url, id, frameId);
        } catch {
          // A failed observer must not leave a paused request hanging.
        }
      }
      await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    };
    const routes = this.routes.filter((route) => route.matches(request.url) && routeMethodMatches(route.pattern, request.method));
    const next = async (): Promise<void> => {
      const route = routes.shift();
      if (!route) return resume();
      let decision: Promise<void> | undefined;
      const decide = (name: string, act: () => Promise<void>): Promise<void> => {
        if (decision) return Promise.reject(new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`));
        // Synchronous validation failures leave the handler free to choose another action.
        try {
          decision = act();
        } catch (cause) {
          return Promise.reject(cause);
        }
        decision = decision.catch(async (cause: unknown) => {
          // The page can cancel the request while its route handler is awaiting something else.
          if (cause instanceof ProtocolError && cause.message.endsWith('Invalid InterceptionId.')) return;
          await abort().catch(() => undefined);
          throw cause;
        });
        // A handler may start a decision without awaiting it, then do unrelated work.
        void decision.catch(() => undefined);
        return decision;
      };
      const publicRoute: WebRoute = {
        request,
        fetch: async (...args: unknown[]) => {
          requireNoArguments('route.fetch', args);
          return this.upstream(session, request, event.request, route.timeoutMs);
        },
        fulfill: (response) => decide('fulfill', () => {
          const parsed = parseFulfill(response, this.settings.projectPath);
          if (networkId && parsed.status >= 300 && parsed.status < 400) {
            const configured = this.configured(request.url);
            if (configured !== undefined) state.redirects.set(networkId, { headers: { ...configured }, replace: false });
          }
          return fulfill(session, requestId, interception, parsed);
        }),
        continue: (overrides) => decide('continue', () => {
          const result = parseContinue(overrides, request.url, this.settings.resolveUrl);
          return resume(result, true);
        }),
        fallback: (...args: unknown[]) => decide('fallback', () => {
          requireNoArguments('route.fallback', args);
          return next();
        }),
        abort: (...args: unknown[]) => decide('abort', () => {
          requireNoArguments('route.abort', args);
          return abort();
        }),
      };
      try {
        await route.handler(publicRoute);
        if (!decision) throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
        await decision;
      } catch (cause) {
        this.settings.handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${message(cause)}`));
        if (!decision) await abort().catch(() => undefined);
        else await decision.catch(() => undefined);
      }
    };
    if (!routes.length) return resume();
    state.activeRoutes += 1;
    try {
      await next();
    } finally {
      state.activeRoutes -= 1;
      if (state.activeRoutes === 0 && !this.routes.length && this.sessions.get(session) === state) await this.configure(session, state);
    }
  }
}
