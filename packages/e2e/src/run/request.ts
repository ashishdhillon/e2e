/** The `request` fixture: HTTP calls from a test, each one a step bounded by the test's budget. */

import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { isArrayBuffer, isUint8Array } from 'node:util/types';
import { ConfigurationError, errorMessage, messageWithCauses, TestError, withCallerCause } from '@e2e-dev/core/lib/internal/errors';
import { validateJsonValue } from '@e2e-dev/core/lib/internal/json-value';
import { isPlainObject, rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { MAX_TIMER_MS, stepTimeout, withAbort, withScopedBudget } from '@e2e-dev/core/lib/internal/time';
import type { NormalizedBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { isSecret } from '@e2e-dev/core/lib/secrets';
import type { APIRequest, APIRequestError, APIRequestFetchOptions, APIRequestOptions } from '@e2e-dev/core/lib/types';
import type { ClientEnvironment } from '@e2e-dev/core/lib/run/client';

/** What one call runs under, read when the call starts. */
export interface RequestWiring {
  readonly environment: Pick<ClientEnvironment, 'steps' | 'budget'> & { readonly target: Pick<ClientEnvironment['target'], 'app'> };
  /** Cancels unread bodies and clones at the end of the attempt or session. */
  readonly lifetime: AbortSignal;
  /** The action timeout in milliseconds, read when each call starts. */
  readonly actionTimeout: () => number;
}

/** Builds the `request` fixture over one attempt. */
export function createRequest(wiring: RequestWiring): APIRequest {
  const call = (method: string) => (url: string, options?: APIRequestOptions) =>
    send(wiring, `request.${method.toLowerCase()}`, () => method, url, options);
  return {
    fetch: (url, options) => send(wiring, 'request.fetch', () => methodOf(options), url, options),
    get: call('GET'),
    post: call('POST'),
    put: call('PUT'),
    patch: call('PATCH'),
    delete: call('DELETE'),
    head: call('HEAD'),
  };
}

/** One call, checked before it is sent: its step label, and what goes out or why it cannot. */
type Prepared = { readonly label: string } & (
  | { readonly url: URL; readonly init: RequestInit; readonly timeoutMs: number | undefined; readonly signal: AbortSignal | undefined }
  | { readonly refused: unknown }
);

/**
 * Sends one request inside a `resource` step that ends at response headers.
 * A refused call still opens the step and rejects inside it. Its
 * label is `METHOD /path` once the method and URL passed, else empty, so
 * nothing a refused URL holds is shown.
 */
function send(
  wiring: RequestWiring,
  api: string,
  readMethod: () => string,
  input: unknown,
  options: APIRequestOptions | undefined,
): Promise<Response> {
  const { environment } = wiring;
  const prepared = prepare(api, readMethod, input, options, environment.target.app.base);
  return environment.steps.run('resource', api, prepared.label, () => {
    if ('refused' in prepared) return Promise.reject(prepared.refused);
    const { url, init, label, signal: caller } = prepared;
    const timeoutMs = prepared.timeoutMs ?? wiring.actionTimeout();
    const { signal } = environment.budget;
    return withAbort(
      () => withScopedBudget(
        timeoutMs,
        signal,
        () => new RequestFailure('timeout', `${label} exceeded its timeout of ${timeoutMs}ms`),
        (scoped) => exchange(url, init, label, scoped, wiring.lifetime, caller),
      ),
      signal,
      () => new TestError('CANCELLED', `${label} cancelled`),
    );
  });
}

/** Checks the method and URL of one call, then its options. The label is the URL as written: `params` never reach it. */
function prepare(
  api: string,
  readMethod: () => string,
  input: unknown,
  options: APIRequestOptions | undefined,
  base: NormalizedBaseUrl | undefined,
): Prepared {
  let method: string;
  let url: URL;
  try {
    method = readMethod();
    url = requestUrl(input, base);
  } catch (refused) {
    return { label: '', refused };
  }
  const label = `${method} ${shownUrl(url, base)}`;
  try {
    const init = requestInit(api, method, url, options);
    return {
      label,
      url: withParams(url, options?.params),
      init,
      timeoutMs: requestTimeout(options?.timeout, api),
      signal: requestSignal(options?.signal),
    };
  } catch (refused) {
    return { label, refused };
  }
}

/** A call's own `timeout`: `stepTimeout`'s rules, at most what a timer can hold. */
function requestTimeout(timeout: unknown, api: string): number | undefined {
  const own = stepTimeout(timeout, api);
  if (own !== undefined && own !== Number.POSITIVE_INFINITY && own > MAX_TIMER_MS) {
    throw new TestError('INVALID_ARGUMENT', `${api} timeout must be at most ${MAX_TIMER_MS} milliseconds, got ${own}`);
  }
  return own;
}

/** A call's own `signal`, which must be an `AbortSignal`: `AbortSignal.any` throws on anything else. */
function requestSignal(signal: unknown): AbortSignal | undefined {
  if (signal === undefined) return undefined;
  if (!(signal instanceof AbortSignal)) throw new TestError('INVALID_ARGUMENT', 'request: signal must be an AbortSignal');
  return signal;
}

/** Keep the existing step error code and let callers distinguish failures without parsing text. */
class RequestFailure extends TestError implements APIRequestError {
  declare readonly code: 'ACTION_FAILED';
  readonly kind: APIRequestError['kind'];

  constructor(kind: APIRequestError['kind'], message: string, cause?: unknown) {
    super('ACTION_FAILED', message, { cause });
    this.kind = kind;
  }
}

/** Fetch treats these statuses as redirects, even without a Location header. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Share one abort listener across calls using the same signal.
const bodySignals = new WeakMap<AbortSignal, AbortSignal>();

/**
 * Fetch forwards an arbitrary abort reason to every pending body read,
 * including clones, after the step has ended. Keep the reason on a safe
 * AbortError so a failed read cannot print the caller's private text.
 */
function bodySignal(caller: AbortSignal): AbortSignal {
  const existing = bodySignals.get(caller);
  if (existing !== undefined) return existing;
  const controller = new AbortController();
  const abort = (): void => controller.abort(withCallerCause(new DOMException('The operation was aborted', 'AbortError'), caller.reason));
  // Listen on a dependent signal so another listener cannot stop propagation.
  const source = AbortSignal.any([caller]);
  if (source.aborted) abort();
  else source.addEventListener('abort', abort, { once: true });
  bodySignals.set(caller, controller.signal);
  return controller.signal;
}

/**
 * The action deadline ends at headers. A body can still be read in a later
 * hook, so only the caller and the lifetime of the attempt keep controlling it.
 */
async function exchange(
  url: URL,
  init: RequestInit,
  label: string,
  scoped: AbortSignal,
  lifetime: AbortSignal,
  caller: AbortSignal | undefined,
): Promise<Response> {
  const untilHeaders = new AbortController();
  const cancel = (): void => untilHeaders.abort(scoped.reason);
  scoped.addEventListener('abort', cancel, { once: true });
  if (scoped.aborted) cancel();
  let response: Response;
  try {
    const signals = [lifetime, untilHeaders.signal];
    if (caller !== undefined) signals.push(bodySignal(caller));
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const prepared = init.body instanceof FormData ? await encodedForm(init, init.body, signal) : init;
    const sent = { ...prepared, signal };
    // Inspect redirects by status unless Fetch must reject them before hashing the body.
    if (init.redirect === 'error' && !init.integrity) sent.redirect = 'manual';
    response = await fetch(url, sent);
  } catch (cause) {
    if (scoped.aborted) throw cause;
    if (caller?.aborted === true) {
      throw withCallerCause(new RequestFailure('aborted', `${label} was aborted by its signal`), caller.reason);
    }
    if (init.body instanceof GuardedUpload && init.body.failure !== undefined) {
      const error = new RequestFailure('network', `${label} failed during a streamed upload`);
      throw withCallerCause(error, init.body.failure.cause);
    }
    // Undici gives this failure no code. Only the integrity path uses native redirect rejection.
    if (init.redirect === 'error' && init.integrity && cause instanceof TypeError &&
      cause.cause instanceof Error && cause.cause.message === 'unexpected redirect') {
      throw new RequestFailure('redirect', `${label} refused a redirect`);
    }
    throw new RequestFailure('network', `${label} failed: ${networkReason(cause)}`, cause);
  } finally {
    scoped.removeEventListener('abort', cancel);
  }
  if (init.redirect === 'error' && REDIRECT_STATUSES.has(response.status)) {
    // No caller can read this body. A cancellation failure must not replace the redirect.
    void response.body?.cancel().catch(() => undefined);
    throw new RequestFailure('redirect', `${label} refused a redirect (HTTP ${response.status})`);
  }
  return safeResponse(response, label);
}

/**
 * `init` with its multipart form encoded once, as bytes under the content type
 * that names their boundary. Node 22 and 24's fetch encodes a `FormData` again
 * to follow a 307 or 308, with a new boundary under the first one's content
 * type, so the server could not read the parts.
 */
async function encodedForm(init: RequestInit, form: FormData, signal: AbortSignal): Promise<RequestInit> {
  const encoded = new Response(form);
  const headers = new Headers(init.headers);
  const type = encoded.headers.get('content-type');
  if (type !== null) headers.set('content-type', type);
  // blob() alone cannot be interrupted while the encoder waits on a file.
  const stream = encoded.body!.pipeThrough(new TransformStream(), { signal });
  return { ...init, headers, body: await new Response(stream).blob() };
}

/** Why fetch failed: undici's `fetch failed` and its causes, an `AggregateError`'s per-address failures included. */
function networkReason(cause: unknown): string {
  return cause instanceof Error ? messageWithCauses(cause) : errorMessage(cause);
}

/** Fetch normalizes only these six methods. Even `patch` is case-sensitive. */
const NORMALIZED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT']);

/** The HTTP token sent on the wire and used in the step label. */
function methodOf(options: APIRequestFetchOptions | undefined): string {
  const method = options?.method;
  if (method === undefined) return 'GET';
  if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) {
    throw new TestError('INVALID_ARGUMENT', 'request.fetch: method must be an HTTP method name, such as "GET"');
  }
  const upper = method.toUpperCase();
  if (UNSENDABLE_METHODS.has(upper)) {
    throw new TestError('INVALID_ARGUMENT', `request.fetch: ${upper} is not supported; CONNECT, TRACE, and TRACK cannot be sent`);
  }
  return NORMALIZED_METHODS.has(upper) ? upper : method;
}

/** The methods Node's fetch refuses to send. */
const UNSENDABLE_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

/** The headers Node's fetch sets, overwrites, or drops, so the test would not send what it names. */
const OVERWRITTEN_HEADERS = new Set(['content-length', 'host', 'sec-fetch-mode']);

/**
 * The headers Node's fetch refuses to send. They are refused here by name, so
 * a runtime whose fetch would send them (Bun) refuses them the same way.
 */
const UNSENDABLE_HEADERS = new Set(['expect', 'keep-alive', 'transfer-encoding', 'upgrade']);

/** The `connection` values sent as written: Node's fetch sends `close` for any value listing it, else `keep-alive`. */
const CONNECTION_VALUES = new Set(['close', 'keep-alive']);

/** Valid `redirect` modes for `fetch`. */
const REDIRECT_MODES = new Set<RequestRedirect>(['follow', 'manual', 'error']);

/**
 * The URL a call goes to: a path resolved against the app URL as `app.open`
 * resolves one, or an absolute one. Only http(s) passes, so unlike a
 * navigation, `about:blank` is refused too. No refusal quotes the input.
 */
function requestUrl(input: unknown, base: NormalizedBaseUrl | undefined): URL {
  if (typeof input !== 'string' || input === '') {
    throw new TestError('INVALID_ARGUMENT', 'request: url must be a non-empty string, a path or an absolute http(s) URL');
  }
  // Only an input with no scheme is a path; `http://[bad` stays malformed.
  if (base === undefined && !/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    throw new ConfigurationError(
      'APP_URL_REQUIRED',
      'request: a path needs an app URL to resolve against; the target declares no app.url, so pass an absolute URL',
    );
  }
  let url: URL;
  try {
    url = new URL(input, base?.href);
  } catch {
    throw new ConfigurationError('POLICY_DENIED', 'request: malformed URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TestError('INVALID_ARGUMENT', 'request: a URL must not contain credentials; send them in headers');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('POLICY_DENIED', 'request: a URL must be a path or an absolute http(s) URL');
  }
  return url;
}

/** The URL as a step label shows it: the path on the app's origin, the origin too elsewhere; never the query. */
function shownUrl(url: URL, base: NormalizedBaseUrl | undefined): string {
  return url.origin === base?.origin ? url.pathname : `${url.origin}${url.pathname}`;
}

/**
 * `url` with `params` after the query it already has. The query is joined as
 * text: `URL.searchParams` would write the existing one again, `%20` as `+`
 * and a bare `flag` as `flag=`. A query string is joined as text too, as
 * Playwright joins one, after one leading `?` is dropped: `%20` and `+` stay,
 * while `URL` still percent-encodes a space, a `#`, a quote, an angle bracket,
 * or a non-ASCII character and drops a tab or a newline. No refusal quotes a value.
 */
function withParams(url: URL, params: unknown): URL {
  if (params === undefined) return url;
  const query = typeof params === 'string' ? params.replace(/^\?/, '') : encodedParams(params);
  // URL.search discards tabs and line breaks but encodes spaces. Skip the separator only when nothing survives.
  if (/^[\t\r\n]*$/.test(query)) return url;
  const sent = new URL(url);
  // The `?` is written out: the `search` setter drops one leading `?`, which would otherwise eat one the params begin with only when the URL had no query.
  // A query that already ends in `&` gets no second one.
  sent.search = url.search === '' ? `?${query}` : url.search.endsWith('&') ? `${url.search}${query}` : `${url.search}&${query}`;
  return sent;
}

/** The query an object or a `URLSearchParams` of params spells. A `Secret` handle is a plain object, so it is refused before its own keys are read as params. */
function encodedParams(params: unknown): string {
  if (isSecret(params)) throw new ConfigurationError('POLICY_DENIED', 'request: params must not be a Secret');
  if (!(params instanceof URLSearchParams) && !isPlainObject(params)) {
    throw new TestError('INVALID_ARGUMENT', 'request: params must be an object of names to string, number, or boolean values, a URLSearchParams, or a query string');
  }
  const added = new URLSearchParams();
  for (const [name, value] of params instanceof URLSearchParams ? params : Object.entries(params)) {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', 'request: params must not contain a Secret');
    if (typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
      throw new TestError('INVALID_ARGUMENT', `request: param "${name}" must be a string, a finite number, or a boolean`);
    }
    added.append(name, String(value));
  }
  return added.toString();
}

const FETCH_OPTIONS = ['duplex', 'referrer', 'referrerPolicy', 'cache', 'integrity', 'keepalive', 'priority'] as const;
/** The options every method takes. `request.fetch` takes `method` too. */
const OPTION_KEYS = ['headers', 'params', 'json', 'body', 'timeout', 'redirect', 'signal', ...FETCH_OPTIONS] as const;

const HEADERS_SHAPE = 'request: headers must be a plain object, a Headers, or an iterable of [name, value] entries';

/** Read at most three items so a malformed pair cannot hang the request. */
function headerPair(entry: unknown): readonly [string, unknown] {
  if (typeof entry !== 'object' || entry === null || !(Symbol.iterator in entry)) throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
  const items: unknown[] = [];
  for (const item of entry as Iterable<unknown>) {
    if (items.length === 2) throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
    items.push(item);
  }
  if (items.length !== 2 || typeof items[0] !== 'string') throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
  return [items[0], items[1]];
}

/** Prefer the iterator even on a plain object. A foreign Headers implements the same protocol. */
function* headerEntries(given: unknown): Generator<readonly [string, unknown]> {
  if (given === undefined) return;
  if (isSecret(given)) throw new ConfigurationError('POLICY_DENIED', 'request: headers must not be a Secret');
  if (typeof given !== 'object' || given === null) throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
  try {
    if (Symbol.iterator in given) {
      // Convert before advancing. The next iteration may mutate a value the previous pair used.
      for (const entry of given as Iterable<unknown>) yield headerPair(entry);
      return;
    }
    if (isPlainObject(given)) {
      for (const key of Object.keys(given)) yield [key, given[key]];
      return;
    }
  } catch {
    // An iterator or getter can throw a message containing a credential.
  }
  throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
}

/** Convert once, then validate exactly the string that will be sent. */
function appendHeader(headers: Headers, name: string, value: unknown): void {
  if (isSecret(value)) throw new TestError('INVALID_ARGUMENT', `request: header "${name}" must not be a Secret`);
  try {
    validateHeaderName(name);
    // String(symbol) would succeed, unlike Fetch's ByteString conversion.
    if (typeof value === 'symbol') throw new TypeError();
    const text = String(value);
    validateHeaderValue(name, text);
    headers.append(name, text);
  } catch {
    // The value is not quoted: it may be a credential.
    throw new TestError('INVALID_ARGUMENT', `request: header "${name}" has an invalid name or value`);
  }
}

/** The fetch init for one call: its method, headers, body, and redirect mode. An option it does not know is refused, never dropped. */
function requestInit(api: string, method: string, url: URL, options: APIRequestOptions | undefined): RequestInit {
  rejectUnknownOptions(api, options, api === 'request.fetch' ? [...OPTION_KEYS, 'method'] : OPTION_KEYS);
  const headers = new Headers();
  let acceptEncodingName: string | undefined;
  let connectionName: string | undefined;
  for (const [name, value] of headerEntries(options?.headers)) {
    const lower = name.toLowerCase();
    if (OVERWRITTEN_HEADERS.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `request: header "${name}" is set by fetch itself; leave it out`);
    }
    if (UNSENDABLE_HEADERS.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `request: header "${name}" cannot be sent with fetch; leave it out`);
    }
    if (lower === 'connection') connectionName = name;
    if (lower === 'accept-encoding') acceptEncodingName = name;
    appendHeader(headers, name, value);
  }
  // Read as fetch sends it: a repeated `connection` is one value, which lists more than one.
  if (connectionName !== undefined && !CONNECTION_VALUES.has((headers.get('connection') ?? '').trim().toLowerCase())) {
    throw new TestError('INVALID_ARGUMENT', `request: header "${connectionName}" must be close or keep-alive; fetch manages the connection`);
  }
  if (acceptEncodingName !== undefined && headers.has('range')) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `request: header "${acceptEncodingName}" cannot be combined with "range"; fetch appends identity to accept-encoding on range requests`,
    );
  }
  let body = requestBody(options, headers);
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new TestError('INVALID_ARGUMENT', `request: a ${method} request takes no body`);
  }
  const redirect = requestRedirect(options?.redirect);
  const init: RequestInit & { duplex?: 'half' } = { method, headers, ...fetchOptions(url, method, options) };
  if (redirect !== undefined) init.redirect = redirect;
  if (init.duplex !== undefined && init.duplex !== 'half') {
    throw new TestError('INVALID_ARGUMENT', 'request: duplex must be "half"');
  }
  if (isUploadStream(body)) {
    if ((body instanceof ReadableStream && body.locked) ||
      ((body instanceof Readable || body instanceof ReadableStream) && Readable.isDisturbed(body))) {
      throw new TestError('INVALID_ARGUMENT', 'request: a body stream must be unlocked and unread');
    }
    if (init.duplex !== 'half') throw new TestError('INVALID_ARGUMENT', 'request: a streamed body requires duplex: "half"');
    if (init.keepalive) throw new TestError('INVALID_ARGUMENT', 'request: keepalive cannot be used with a streamed body');
    body = new GuardedUpload(body);
  }
  // Node and Bun accept async iterables, which the DOM's BodyInit omits.
  if (body !== undefined) init.body = body as BodyInit;
  return init;
}

/**
 * Check that Fetch can send the method and options as requested. Passing the
 * constructed Request to fetch would lose the referrer on Node, and validating
 * a body can consume it.
 */
function fetchOptions(url: URL, method: string, options: APIRequestOptions | undefined): RequestInit & { duplex?: 'half' } {
  const init: RequestInit & { duplex?: 'half' } = {};
  for (const key of FETCH_OPTIONS) {
    const value = options?.[key];
    if (value === undefined) continue;
    // Node 22 ignores priority, including invalid values.
    if (key === 'priority' && value !== 'auto' && value !== 'high' && value !== 'low') {
      throw new TestError('INVALID_ARGUMENT', 'request: priority must be "auto", "high", or "low"');
    }
    Object.assign(init, { [key]: value });
  }
  if (Object.keys(init).length === 0 && NORMALIZED_METHODS.has(method)) return init;
  let checked: Request;
  try {
    checked = new Request(url, { ...init, method });
  } catch {
    // Fetch's TypeError can quote credentials in a referrer.
    throw new TestError('INVALID_ARGUMENT', 'request: invalid Fetch options');
  }
  // Bun can turn a custom verb into GET and silently discard integrity and referrer settings.
  if (checked.method !== method) throw new TestError('INVALID_ARGUMENT', 'request: this runtime cannot send the method as written');
  if (init.integrity && !checked.integrity) throw new TestError('INVALID_ARGUMENT', 'request: this runtime does not support integrity checks');
  if ((init.referrer && init.referrer !== 'about:client' && !checked.referrer) || (init.referrerPolicy && !checked.referrerPolicy)) {
    throw new TestError('INVALID_ARGUMENT', 'request: this runtime does not support the referrer settings');
  }
  if (checked.cache === 'only-if-cached') throw new TestError('INVALID_ARGUMENT', 'request: only-if-cached requires same-origin mode');
  return init;
}

/** How redirects are handled: `'follow'` by default, or `'manual'` / `'error'`. */
function requestRedirect(redirect: unknown): RequestRedirect | undefined {
  if (redirect === undefined) return undefined;
  if (typeof redirect !== 'string' || !REDIRECT_MODES.has(redirect as RequestRedirect)) {
    throw new TestError('INVALID_ARGUMENT', 'request: redirect must be "follow", "manual", or "error"');
  }
  return redirect as RequestRedirect;
}

type UploadStream = ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>;
type SentBody = string | FormData | Blob | Uint8Array<ArrayBuffer> | UploadStream;

/**
 * Fetch can reject a response read if the upload fails after headers arrive.
 * Give Fetch a safe error and keep the original for the caller of the request.
 */
class GuardedUpload {
  readonly #source: UploadStream;
  failure?: Error;

  constructor(body: UploadStream) {
    // File streams can emit an error before Fetch asks for the first chunk.
    this.#source = body instanceof Readable ? Readable.toWeb(body, { strategy: { highWaterMark: 0 } }) : body;
  }

  /** Check chunks here because Fetch can quote an invalid value in an error. */
  async *[Symbol.asyncIterator]() {
    try {
      for await (const chunk of this.#source) {
        if (typeof chunk !== 'string' && !isUint8Array(chunk)) {
          throw new TypeError('upload chunks must be strings or Uint8Arrays');
        }
        yield chunk;
      }
    } catch (cause) {
      this.failure = withCallerCause(new Error('upload stream failed'), cause);
      throw this.failure;
    }
  }
}

/** Detect a streaming source without opening the iterator or locking the stream. */
function isUploadStream(body: unknown): body is UploadStream {
  return body instanceof ReadableStream ||
    (typeof body === 'object' && body !== null && Symbol.asyncIterator in body);
}

/** The body of one call: `json` serialized, else `body` as given; content-type defaults to JSON for `json`. */
function requestBody(options: APIRequestOptions | undefined, headers: Headers): SentBody | undefined {
  const json: unknown = options?.json;
  const raw: unknown = options?.body;
  if (json !== undefined && raw !== undefined) throw new TestError('INVALID_ARGUMENT', 'request: pass json or body, not both');
  if (raw !== undefined) return rawBody(raw, headers);
  if (json === undefined) return undefined;
  validateJsonValue(json, 'request: json');
  const text = JSON.stringify(json);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return text;
}

/**
 * `body` as fetch takes it, held as it is when the call is made: the fetch
 * starts a turn later, so a form or bytes the test changes meanwhile would go
 * out changed. A `Blob` cannot change. Fetch names the content type of a
 * form, a multipart form, and a `Blob` with a type; text is `text/plain` and
 * bytes have none. A streamed body stays live and can only be sent once.
 */
function rawBody(raw: unknown, headers: Headers): SentBody {
  if (typeof raw === 'string') {
    // Bun does not supply Fetch's default content type for strings.
    if (!headers.has('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
    return raw;
  }
  if (isSecret(raw)) throw new ConfigurationError('POLICY_DENIED', 'request: body must not be a Secret');
  if (raw instanceof URLSearchParams) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    return raw.toString();
  }
  if (raw instanceof FormData) {
    // Fetch keeps a content type the call names and leaves the boundary it generated out of it, so no server could read the parts.
    if (headers.has('content-type')) {
      throw new TestError('INVALID_ARGUMENT', 'request: header "content-type" cannot be set with a FormData body; fetch writes it with the multipart boundary');
    }
    const form = new FormData();
    for (const [name, value] of raw) form.append(name, value);
    return form;
  }
  if (raw instanceof Blob) return raw;
  try {
    // Not `instanceof`: an ArrayBuffer made in another realm, such as a vm context, is bytes too.
    if (isArrayBuffer(raw)) return new Uint8Array(raw.slice(0));
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
  } catch {
    throw new TestError('INVALID_ARGUMENT', 'request: body bytes cannot be read; their buffer was detached');
  }
  if (isUploadStream(raw)) {
    try {
      if (raw instanceof ReadableStream || typeof raw[Symbol.asyncIterator] === 'function') return raw;
    } catch {
      throw new TestError('INVALID_ARGUMENT', 'request: cannot read the body iterator');
    }
  }
  throw new TestError('INVALID_ARGUMENT', 'request: body must be a string, URLSearchParams, FormData, Blob, ArrayBuffer, typed array, DataView, ReadableStream, or async iterable');
}

/**
 * A constructed Response loses the network URL and redirect history. Keep
 * the original and its native clones, but don't let JSON errors quote the body.
 */
function safeResponse(response: Response, label: string): Response {
  // Bun keeps fragments from both request and redirect URLs, even on a native clone.
  const fragment = response.url.indexOf('#');
  if (fragment !== -1) Object.defineProperty(response, 'url', { configurable: true, value: response.url.slice(0, fragment) });
  const clone = response.clone.bind(response);
  Object.defineProperties(response, {
    clone: { configurable: true, writable: true, value: () => safeResponse(clone(), label) },
    json: {
      configurable: true, writable: true,
      value: async () => {
        const text = await response.text();
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new SyntaxError(`the response body of ${label} is not valid JSON`);
        }
      },
    },
  });
  return response;
}
