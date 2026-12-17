/**
 * Web context operations shared by all tabs of one browser context.
 *
 * Layering rule: validation (URL resolution, JSON checks, cookie URLs, the
 * download trigger) runs outside `surface.guard`, so a runner error keeps its
 * classification and only Playwright faults are translated. The URL rule is
 * never re-implemented here: `resolveNavigationUrl` is the one place that
 * says which URLs a test may open.
 */

import { openAsBlob } from 'node:fs';
import { copyFile, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import type { Download, Request, Response, Route } from 'playwright-core';
import type { JsonValue } from '@e2e-dev/core';
import {
  timeoutOption,
  raceAbort,
  waitDeadline,
  rejectUnknownOptions,
  TestError,
  withTimeout,
  type EngineCall,
  type WebResponse,
  type EngineStepFactory,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import {
  clockInstallLabel,
  clockTicks,
  clockTicksLabel,
  clockTime,
  clockTimeLabel,
  pausedInThePast,
  translateClockError,
  type BrowserClock,
  type ClockCall,
} from './clock.ts';
import { cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import type { DialogHandler } from './dialogs.ts';
import { onDownloads, saveDownloadsTo, saveFromBrowser, saveLocally } from './downloads.ts';
import { message as causeMessage, sanitizeFilename, translatePwError } from './support.ts';
import { callTimedOut } from './operation-budget.ts';
import { initScriptLabel, testInitScriptSource } from './init-scripts.ts';
import { MEDIA_KEYS, mediaLabel, mediaProblem, type WebMedia } from './media.ts';
import { lowercaseNames } from './protected-app.ts';
import { parseContinue, parseFulfill, requireNoArguments } from './route-options.ts';
import {
  patternLabel,
  routeMethodMatches,
  routePatternsEqual,
  toRoutePattern,
  toWaitPattern,
  type NormalizedRoutePattern,
} from './route-pattern.ts';
import { urlPattern } from '@e2e-dev/dom';
import type { BrowserName } from './browser-connection.ts';
import type { PlaywrightSurface } from './surface.ts';

/**
 * One of `json`, `body`, or `path`, or none for an empty body. `path` names a
 * file relative to the project root; its `Content-Type` follows its
 * extension unless `contentType` or a `content-type` header sets one.
 */
export type RouteFulfillResponse = {
  status?: number;
  /** Response headers; `set-cookie` may join several cookies with `\n`, as `route.fetch()` reports them. */
  headers?: Record<string, string>;
  /** Sets the `Content-Type` response header. */
  contentType?: string;
} & (
  | { json: JsonValue; body?: never; path?: never }
  | { body: string | Uint8Array; json?: never; path?: never }
  | { path: string; json?: never; body?: never }
  | { body?: never; json?: never; path?: never }
);

/** What `continue` changes about the request before it goes to the network. */
export interface RouteContinueOverrides {
  /** Resolved against the base URL like `goto`; must keep the request's scheme. */
  url?: string;
  /** Request method. */
  method?: string;
  /** Replaces every request header; `undefined` drops one, and the configured `headers` for an allowed origin are added on top. */
  headers?: Record<string, string | undefined>;
  /** Request body. */
  postData?: string;
}

/** A request the page made: what a route handler reads as `route.request` and `waitForRequest` returns. */
export interface WebRequest {
  /** Request URL. */
  readonly url: string;
  /** HTTP method, as the page sent it. */
  readonly method: string;
  /**
   * Request headers, lower-cased names. The cookie headers the browser adds
   * on its own are there only when a route intercepts the request, so always
   * in `route.request`.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** Request body as text; absent when the request has none. */
  readonly postData?: string;
}

/** What `waitForResponse` returns and its predicate reads: a `WebResponse` and the request it answers. */
export interface PageResponse extends WebResponse {
  /** The request this response answers. */
  readonly request: WebRequest;
}

export interface WebRoute {
  /** The intercepted request. */
  readonly request: WebRequest;
  /** Reads the upstream response without deciding the route or following redirects. */
  fetch(): Promise<WebResponse>;
  /** Fulfills the intercepted request once. */
  fulfill(response: RouteFulfillResponse): Promise<void>;
  /** Sends the intercepted request to the network once, skipping every other route. */
  continue(overrides?: RouteContinueOverrides): Promise<void>;
  /** Hands the intercepted request to the route registered before this one, or the network when none matches. */
  fallback(): Promise<void>;
  /** Aborts the intercepted request once. */
  abort(): Promise<void>;
}

/** A URL pattern narrowed to one HTTP method. */
export interface RouteMatcher {
  /** The HTTP method to match, case-insensitive: `'POST'` and `'post'` are the same. */
  readonly method: string;
  /**
   * The URL pattern: a string using the same grammar as a plain `route`
   * pattern, or a `RegExp`. `route`, `waitForResponse`, and `waitForRequest`
   * match requests against it; `unroute` compares it structurally.
   */
  readonly url: string | RegExp;
}

/** The response type `request` returns too, defined in core so the shapes cannot drift. */
export type { WebResponse } from '@e2e-dev/core/engine';

/**
 * Reads the body once the response is known and keeps the outcome: a body
 * that arrived returns a copy of its bytes on every call, a body the browser could not
 * read rejects every call with `ACTION_FAILED` naming the cause. Swallowing
 * that failure would hand the test an empty string the server never sent,
 * indistinguishable from a real empty body. `failure` names the reason the
 * browser reported on a page request (`net::ERR_CONTENT_LENGTH_MISMATCH` for
 * a connection cut short of the declared length, `net::ERR_ABORTED` for a
 * request the page aborted), and the error behind the read is the fallback,
 * as for a redirect, whose body the browser never keeps.
 */
async function readResponseBody(
  api: 'waitForResponse' | 'route.fetch',
  body: () => Promise<Buffer>,
  failure: () => string | undefined = () => undefined,
): Promise<() => Promise<Buffer>> {
  try {
    const bytes = await body();
    return () => Promise.resolve(Buffer.from(bytes));
  } catch (cause) {
    const error = new TestError(
      'ACTION_FAILED',
      `${api}: response body could not be read: ${failure() ?? causeMessage(cause)}`,
    );
    return () => Promise.reject(error);
  }
}

/** The `WebRequest` over a Playwright request: one reading for route handlers and `waitForRequest`, so the two cannot drift. */
function webRequest(request: Request): WebRequest {
  const postData = request.postData();
  return {
    url: request.url(),
    method: request.method(),
    headers: request.headers(),
    ...(postData === null ? {} : { postData }),
  };
}

/**
 * Keeps the failure of a test's wait predicate away from Playwright: its
 * waiter rewrites the message of whatever the predicate throws, in place,
 * and fails on a thrown non-`Error`. `call` throws a stand-in that remembers
 * the cause, and `translate`, given to `surface.guard`, throws that cause
 * untranslated, so an `expect` in a predicate keeps `ASSERTION_FAILED` and a
 * plain throw reads as the test's own `ERROR`, never `ENGINE_FAILURE`. Only
 * the rejection that ended the wait is translated, so a predicate that fails
 * after a timeout cannot replace it.
 */
function predicateFailures() {
  const causes = new WeakMap<Error, { readonly cause: unknown }>();
  return {
    async call<T>(predicate: (candidate: T) => unknown, candidate: T): Promise<boolean> {
      try {
        return Boolean(await predicate(candidate));
      } catch (cause) {
        const standIn = new Error('wait predicate failed');
        causes.set(standIn, { cause });
        throw standIn;
      }
    },
    translate(cause: unknown, label: string): Error {
      const failure = cause instanceof Error ? causes.get(cause) : undefined;
      if (failure !== undefined) throw failure.cause;
      return translatePwError(cause, label);
    },
  };
}

type PredicateFailures = ReturnType<typeof predicateFailures>;

/** Memoizes `make` per candidate, so the view a wait predicate saw is the one the wait returns. */
function viewOnce<Candidate extends object, View>(make: (candidate: Candidate) => View): (candidate: Candidate) => View {
  const views = new WeakMap<Candidate, View>();
  return (candidate) => {
    let view = views.get(candidate);
    if (view === undefined) {
      view = make(candidate);
      views.set(candidate, view);
    }
    return view;
  };
}

/**
 * The `WebResponse` over a Playwright response's metadata and a reader for its body bytes.
 * `ok` is the 2xx rule `request` and `toBeOK` hold to, not Playwright's `ok()`, which also passes status 0.
 */
function webResponse(
  response: { url(): string; status(): number; statusText(): string; headers(): Record<string, string> },
  body: () => Promise<Buffer>,
): WebResponse {
  const text = async (): Promise<string> => new TextDecoder().decode(await body());
  const status = response.status();
  return {
    url: response.url(),
    status,
    ok: status >= 200 && status <= 299,
    statusText: response.statusText(),
    headers: response.headers(),
    body,
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
    text,
  };
}

export interface CookieFields {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
  /** Unix timestamp in whole seconds. */
  expires?: number;
  /** HttpOnly flag. */
  httpOnly?: boolean;
  /** Secure flag. */
  secure?: boolean;
  /** SameSite attribute. */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** `url`, or `domain` with an optional `path`, never both. */
export type Cookie = CookieFields &
  (
    | { url: string; domain?: never; path?: never }
    | { url?: never; domain: string; path?: string }
  );

/** Cookie filters are combined; strings match exactly, RegExp matches the field. */
export interface CookieFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

/** The operations shared by all tabs on a web context. */
export interface BrowserMembers {
  /**
   * Adds a script every document runs before the page's own, from the next
   * navigation on: JavaScript source, a `{ path }` relative to the project
   * root, or a function.
   */
  addInitScript(script: string | { path: string } | (() => unknown)): Promise<void>;
  /** Adds an init script function called with one JSON argument. */
  addInitScript<Arg extends JsonValue>(script: (arg: Arg) => unknown, arg: Arg): Promise<void>;
  /** Adds an attempt-scoped network route, optionally narrowed to one HTTP method. */
  route(
    pattern: string | RegExp | RouteMatcher,
    handler: (route: WebRoute) => void | Promise<void>,
  ): Promise<void>;
  /**
   * Removes the routes registered with the same pattern: the same string or
   * `RegExp` source and flags, and the same method for a `{ method, url }`
   * pattern. It does not URL-match registered routes.
   */
  unroute(pattern: string | RegExp | RouteMatcher): Promise<void>;
  /** Removes all routes registered on this context, preserving the configured headers. */
  unrouteAll(): Promise<void>;
  /**
   * Waits for a response in any tab matching a URL pattern, a
   * `{ method, url }` matcher, or a predicate. The predicate runs per response
   * until one returns or resolves to a truthy value; throwing fails the wait
   * with the predicate's own error.
   */
  waitForResponse(
    pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<PageResponse>;
  /**
   * Waits for a request from any tab matching a URL pattern, a
   * `{ method, url }` matcher, or a predicate, and resolves when the page sends
   * it before any response arrives. Predicate matching and errors work the
   * same way as in `waitForResponse`.
   */
  waitForRequest(
    pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<WebRequest>;
  /**
   * Returns every cookie of the browser, or only those a request to `urls`
   * (one URL or several) would carry. A relative URL resolves against the
   * base URL.
   */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  /** Sets cookies after URL validation. */
  setCookies(cookies: readonly Cookie[]): Promise<void>;
  /** Removes matching cookies only; without filters removes every cookie, preserving other storage. */
  clearCookies(options?: CookieFilter): Promise<void>;
  /** Sets the viewport size. */
  setViewport(size: { width: number; height: number }): Promise<void>;
  /**
   * Emulates CSS media features on every open tab and every tab opened after
   * them, the app's own included, for the rest of the attempt, as Playwright's
   * `page.emulateMedia` does: the page's `@media` rules and `matchMedia` both
   * read them. A feature left out keeps its value. Works before the first
   * navigation, so the page loads with them.
   */
  emulateMedia(media: WebMedia): Promise<void>;
  /**
   * Takes the browser offline or back online for the rest of the attempt:
   * every tab, every tab opened after, and the page's service workers.
   * Offline, a request that reaches the network fails as it does with no
   * connection, and `navigator.onLine` is `false`. A service worker can
   * still answer from its cache. Every attempt starts online.
   */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
  /** Registers an attempt-scoped dialog handler and returns an unsubscribe function. */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
  /** Runs a trigger and waits for its download, in whichever tab it starts. */
  waitForDownload(
    trigger: () => Promise<void>,
    options?: { timeout?: number },
  ): Promise<DownloadedFile>;
  /** Runs one trigger and waits for the requested number of completed downloads, in whichever tabs they start. */
  waitForDownloads(
    trigger: () => Promise<void>,
    options: { count: number; timeout?: number },
  ): Promise<readonly DownloadedFile[]>;
  /**
   * Controls time in the attempt's pages, as Playwright's `page.clock` does:
   * `Date`, timers, and `requestAnimationFrame` in every tab and frame, the
   * ones the app opens included. It covers the whole browser, survives
   * navigation, `app.open({ restart: true })`, and `context.storage.clear()`, and ends with the
   * attempt.
   */
  readonly clock: BrowserClock;
}

interface StoredRoute {
  readonly pattern: NormalizedRoutePattern;
  readonly pwHandler: (route: Route) => Promise<void>;
  readonly predicate: (url: URL) => boolean;
}

/** A saved download as `waitForDownload` and `waitForDownloads` return it: the absolute path of the file, and the name the app suggested. */
export interface DownloadedFile {
  readonly path: string;
  readonly suggestedFilename: string;
}

type Options = { timeout?: number } | undefined;

/** The error a trigger threw, so a wait's translation keeps its classification: the trigger is test code. */
function keepTriggerFailure(failure: () => { cause: unknown } | undefined): (cause: unknown, label: string) => Error {
  return (cause, label) => {
    const trigger = failure();
    if (trigger !== undefined && Object.is(cause, trigger.cause)) throw cause;
    return translatePwError(cause, label);
  };
}

/**
 * What a trigger wait that failed throws: the trigger's own failure as it
 * was, else its timeout message when the call's budget ran out first.
 */
function timeoutUnlessTrigger(call: EngineCall, cause: unknown, triggerFailure: { cause: unknown } | undefined, timedOut: () => TestError): unknown {
  if (triggerFailure !== undefined && Object.is(cause, triggerFailure.cause)) return cause;
  return callTimedOut(call) ? timedOut() : cause;
}

/**
 * Runs `trigger` once and saves the first `count` downloads it starts, in
 * start order, into the handle's directory, and reports each as a
 * `download` event, a blob of the saved file, for the attempt's folder. One budget bounds the start,
 * completion and save of every file; on failure the unfinished downloads are
 * canceled and nothing is reported after it.
 */
async function collectDownloads(
  surface: PlaywrightSurface,
  call: EngineCall,
  trigger: () => Promise<void>,
  count: number,
  api: 'context.waitForDownload' | 'context.waitForDownloads',
): Promise<DownloadedFile[]> {
  const deadline = waitDeadline(call.timeoutMs);
  const waitMs = Math.round(deadline.remaining());
  const scope = new AbortController();
  const signal = AbortSignal.any([call.signal, scope.signal]);
  const started: Download[] = [];
  let triggerFailure: { cause: unknown } | undefined;
  let triggerMs: number | undefined;
  let finished = false;
  let stopListening = (): void => {};
  const timedOut = (): TestError => new TestError(
    'ACTION_FAILED',
    triggerMs === undefined
      ? `${api} exceeded its timeout of ${waitMs}ms`
      : started.length < count
        ? `${count === 1 ? 'no download' : `${started.length} of ${count} downloads`} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`
        : `${count === 1 ? 'the download' : `${count} downloads`} did not finish within ${waitMs}ms`,
  );
  const requireOpen = (): void => {
    if (scope.signal.aborted || deadline.expired()) throw timedOut();
  };
  try {
    return await withTimeout(surface.guard({ ...call, signal }, 'download', async (currentOperation) => {
      requireOpen();
      const browserContext = surface.requireContext();
      const remote = surface.remoteDownloads();
      if (remote !== undefined) await saveDownloadsTo(browserContext, remote.dir, currentOperation.signal);
      requireOpen();
      let allStarted!: () => void;
      const received = new Promise<void>((resolve) => { allStarted = resolve; });
      const onDownload = (download: Download): void => {
        if (scope.signal.aborted || started.length === count) return;
        started.push(download);
        if (started.length === count) allStarted();
      };
      stopListening = onDownloads(browserContext, onDownload);
      const triggerStart = Date.now();
      try {
        await trigger();
      } catch (cause) {
        triggerFailure = { cause };
        throw cause;
      }
      triggerMs = Date.now() - triggerStart;
      await raceAbort(received, currentOperation.signal, 'download');
      const dir = await mkdtemp(path.join(surface.dir, 'download-'));
      const files: DownloadedFile[] = [];
      for (const [index, download] of started.entries()) {
        const suggestedFilename = download.suggestedFilename();
        const file = path.join(dir, `${String(index + 1)}-${sanitizeFilename(suggestedFilename)}`);
        if (remote === undefined) await saveLocally(download, file, surface.unservedDownloads());
        else await saveFromBrowser(download, remote, file, currentOperation.signal);
        if (currentOperation.signal.aborted) throw timedOut();
        files.push({ path: file, suggestedFilename });
      }
      // Every file is opened before any is reported, and none is once the wait gave up: a late one reports nothing into a later step.
      // The report reads a copy of its own, so a test that moves or deletes its file right away loses nothing.
      const copies = await mkdtemp(path.join(surface.dir, 'download-report-'));
      const opened: Blob[] = [];
      for (const [index, { path: saved }] of files.entries()) {
        requireOpen();
        const copy = path.join(copies, path.basename(saved) || String(index + 1));
        await copyFile(saved, copy);
        opened.push(await openAsBlob(copy));
      }
      requireOpen();
      if (currentOperation.signal.aborted) throw timedOut();
      finished = true;
      for (const [index, { suggestedFilename }] of files.entries()) surface.emit({ type: 'download', data: opened[index]!, suggestedFilename });
      return files;
    }, keepTriggerFailure(() => triggerFailure), 'test-code'), deadline.remaining(), timedOut);
  } catch (cause) {
    throw timeoutUnlessTrigger(call, cause, triggerFailure, timedOut);
  } finally {
    // The owner closes even when a trigger never settles; late work cannot report a download.
    scope.abort();
    stopListening();
    if (!finished) {
      for (const download of started) void download.cancel().catch(() => undefined);
    }
  }
}

/** What `context.metadata` reads on a web target. */
export interface WebMetadata {
  /** The engine the driver reports, including Chromium for CDP connections. */
  readonly browser: BrowserName;
  /** The running browser version, independent of any user agent override. */
  readonly version: string;
}

/** Bind context operations and live browser metadata to an open handle. */
export function createBrowser(surface: PlaywrightSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): { members: BrowserMembers; metadata: WebMetadata } {
  const { handlers } = surface;
  const routes: StoredRoute[] = [];

  /**
   * One checked clock call as a step. `pauseAt` is compared with the page
   * clock first: Playwright logs a call for the next documents before it
   * runs it, so a time it refused would still move them.
   */
  const clockStep = <Args extends unknown[]>(method: ClockCall['method'], label: ((...args: Args) => string) | undefined, build: (...args: Args) => ClockCall) => {
    const name = `context.clock.${method}`;
    return step<Args, void>({ name, ...(label === undefined ? {} : { label }) }, (call, ...args) => {
      const clockCall = build(...args);
      return surface.guard(call, name, async () => {
        if (clockCall.method === 'pauseAt' && clockCall.ms < ((await surface.clockNow()) ?? -Infinity)) throw pausedInThePast(name);
        await surface.clock(clockCall);
      }, (cause) => translateClockError(cause, name, clockCall.method));
    });
  };

  /** Unregisters the stored routes `match` selects, newest first. */
  const removeRoutes = async (match: (stored: StoredRoute) => boolean): Promise<void> => {
    for (let i = routes.length - 1; i >= 0; i -= 1) {
      const stored = routes[i]!;
      if (!match(stored)) continue;
      await surface.unroute(stored.predicate, stored.pwHandler);
      routes.splice(i, 1);
    }
  };

  /**
   * Relative URLs and URL matching need the configured base. Resolving the
   * empty reference yields the base itself, and raises `APP_URL_REQUIRED`
   * when there is none.
   */
  const baseHref = (): string => resolveUrl('');

  /**
   * What Playwright's waiter calls with each candidate of `waitForResponse`
   * or `waitForRequest`: the test's predicate over the candidate's view, or
   * the route pattern over its request's URL and method. The pattern compiles
   * here, before the wait, so an invalid glob fails before anything waits.
   */
  const waitMatcher = <Candidate, View>(
    wanted: NormalizedRoutePattern | ((view: View) => unknown),
    requestOf: (candidate: Candidate) => Request,
    failures: PredicateFailures,
  ): ((view: (candidate: Candidate) => View) => (candidate: Candidate) => boolean | Promise<boolean>) => {
    // The context also reports what a service worker fetches itself, which a page never saw: the wait is for a request of a page, in any tab.
    const ofPage = (candidate: Candidate): boolean => requestOf(candidate).serviceWorker() === null;
    if (typeof wanted === 'function') return (view) => (candidate) => ofPage(candidate) && failures.call(wanted, view(candidate));
    const { matches } = urlPattern(wanted.url, baseHref);
    return () => (candidate) => {
      const request = requestOf(candidate);
      return ofPage(candidate) && matches(request.url()) && routeMethodMatches(wanted, request.method());
    };
  };

  const readBody = step({ name: 'context.waitForResponse.body' }, (call, start: () => Promise<() => Promise<Buffer>>) => {
    const waitMs = Math.round(waitDeadline(call.timeoutMs).remaining());
    return raceAbort(
      withTimeout(start(), waitMs, () => new TestError('ACTION_FAILED', `waitForResponse: response body did not finish within ${waitMs}ms`)),
      call.signal,
      'waitForResponse body',
    );
  });

  /**
   * The `PageResponse` over one response a wait saw. Its body is read once,
   * when first asked for. While the wait runs, a read is bounded by
   * `waitSignal` only, since the wait's own timeout already bounds a predicate
   * that reads it; a read still pending when the wait ends is cancelled with
   * it, unless its response is the one the wait returns. `settle` starts
   * reading that response at once, while the browser still holds the body. A
   * read that starts after the wait is a step of its own on the action
   * budget: the wait's timeout bounds the match, never a body still
   * streaming in behind headers that already arrived.
   */
  const responseView = (response: Response, waitSignal: AbortSignal) => {
    let started: Promise<() => Promise<Buffer>> | undefined;
    let settled = false;
    const start = () =>
      (started ??= readResponseBody('waitForResponse', () => response.body(), () => response.request().failure()?.errorText));
    const read = async (): Promise<Buffer> => {
      if (!settled && !waitSignal.aborted) {
        const inWait = await raceAbort(start(), waitSignal, 'waitForResponse body').catch((cause: unknown) => {
          // The wait returned this response while the read was pending: it goes on as a read of that response.
          if (settled) return undefined;
          throw cause;
        });
        if (inWait) return inWait();
      }
      return (await readBody(start))();
    };
    const view: PageResponse = { ...webResponse(response, read), request: webRequest(response.request()) };
    return {
      response: view,
      settle(): PageResponse {
        settled = true;
        // Never rejects: `readResponseBody` keeps a failed read for the readers.
        void start();
        return view;
      },
    };
  };


  const route = (pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>, call: EngineCall): Promise<void> => {
    const wirePattern = toRoutePattern('context.route', pattern);
    const { matches } = urlPattern(wirePattern.url, baseHref);
    const predicate = (url: URL) => matches(url.href);
    /** `route.fetch`, bounded by the action timeout of the step that registered the route, as no step awaits a handler. */
    const fetchMs = call.timeoutMs;
    // Playwright never surfaces a throwing route handler to the test, so a
    // contract violation (no decision, two decisions) or a failing handler
    // goes out as the handle's error event, which fails the next step with its real cause.
    const handleRoute = async (pwRoute: Route): Promise<void> => {
      let decided = false;
      const request = pwRoute.request();
      // Noted before the abort, so a navigation it fails reads as aborted by the test.
      const abort = async (): Promise<void> => {
        surface.noteRouteAbort(request);
        await pwRoute.abort();
      };
      const decide = (name: string) => {
        if (decided) {
          throw new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`);
        }
        decided = true;
      };
      // Validation runs before `decide`, so a rejected option leaves the
      // request to the abort below. A Playwright call that fails after the
      // decision aborts too, rather than leaving the page's request pending.
      const decideWith = async (name: string, act: () => Promise<void>): Promise<void> => {
        decide(name);
        try {
          await act();
        } catch (cause) {
          await abort().catch(() => undefined);
          throw cause;
        }
      };
      const publicRoute: WebRoute = {
        request: webRequest(request),
        fetch: async (...args: unknown[]) => {
          requireNoArguments('route.fetch', args);
          const operation = { signal: AbortSignal.timeout(fetchMs), timeoutMs: fetchMs, origin: call.origin };
          return surface.guard(operation, 'route.fetch', async (currentOperation) => {
            const configured = surface.configuredHeaders(request.url());
            const response = await pwRoute.fetch({
              headers: { ...lowercaseNames(request.headers()), ...configured },
              timeout: currentOperation.timeoutMs,
              maxRedirects: 0,
            });
            try {
              return webResponse(response, await readResponseBody('route.fetch', () => response.body()));
            } finally {
              await response.dispose();
            }
          });
        },
        fulfill: async (response) => {
          const decision = parseFulfill(response, (file) => surface.projectPath(file));
          await decideWith('fulfill', () => pwRoute.fulfill({
            ...decision,
            ...(decision.json === undefined && decision.path === undefined && decision.body === undefined
              ? { body: '' }
              : {}),
          }));
        },
        continue: async (overrides) => {
          const { headers, ...decision } = parseContinue(overrides, request.url(), resolveUrl);
          // `continue` skips every route registered before this one, the
          // configured-headers route included, so it merges those headers itself.
          const configured = surface.configuredHeaders(decision.url ?? request.url());
          await decideWith('continue', () => pwRoute.continue({
            ...decision,
            ...(headers === undefined && configured === undefined
              ? {}
              : { headers: { ...lowercaseNames(headers ?? request.headers()), ...configured } }),
          }));
        },
        fallback: async (...args: unknown[]) => {
          requireNoArguments('route.fallback', args);
          await decideWith('fallback', () => pwRoute.fallback());
        },
        abort: async (...args: unknown[]) => {
          requireNoArguments('route.abort', args);
          await decideWith('abort', abort);
        },
      };
      try {
        await handler(publicRoute);
        if (!decided) {
          throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
        }
      } catch (cause) {
        handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${causeMessage(cause)}`));
        if (!decided) await abort().catch(() => undefined);
      }
    };
    // Tracked so `flush` waits for a handler still running.
    const pwHandler = (pwRoute: Route): Promise<void> => {
      // A route narrowed to another method steps aside for the routes
      // registered before it, exactly as if its URL predicate had not
      // matched: the request still reaches an older route, or the network.
      if (!routeMethodMatches(wirePattern, pwRoute.request().method())) {
        // Nothing awaits a route handler; a fallback that fails because the
        // page closed under the request is dropped, as the configured
        // headers route drops its own.
        return pwRoute.fallback().catch(() => undefined);
      }
      const work = handleRoute(pwRoute);
      handlers.track('route', work);
      return work;
    };
    return surface.guard(call, 'route', async () => {
      routes.push({ pattern: wirePattern, pwHandler, predicate });
      await surface.route(predicate, pwHandler);
    });
  };

  const resize = step<[size: ViewportSize], void>(
    { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: surface.worker.settings.deviceScaleFactor ?? 1 }) },
    (call, size) => surface.guard(call, 'setViewport', () => surface.setViewport(size)),
  );

  const members: BrowserMembers = {
    addInitScript: step({ name: 'context.addInitScript', label: (script) => initScriptLabel(script) }, async (call, script: unknown, ...rest: unknown[]) => {
      const source = await testInitScriptSource(script, rest.length === 0 ? undefined : { arg: rest[0] }, (file) => surface.projectPath(file));
      await surface.guard(call, 'addInitScript', () => surface.addInitScript(source));
    }) as BrowserMembers['addInitScript'],
    route: step<[pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>], void>({ name: 'context.route', label: (pattern) => patternLabel(pattern) }, (call, pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>) => route(pattern, handler, call)),
    unroute: step({ name: 'context.unroute', label: (pattern) => patternLabel(pattern) }, (call, pattern: string | RegExp | RouteMatcher) => {
      const wirePattern = toRoutePattern('context.unroute', pattern);
      return surface.guard(call, 'unroute', () => removeRoutes((stored) => routePatternsEqual(stored.pattern, wirePattern)));
    }),
    unrouteAll: step({ name: 'context.unrouteAll' }, (call) => surface.guard(call, 'unrouteAll', () => removeRoutes(() => true))),
    waitForResponse: step<[pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>), options?: Options], PageResponse>(
      { name: 'context.waitForResponse', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => timeoutOption(options) },
      (call, pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>), options?: Options) => {
        rejectUnknownOptions('context.waitForResponse', options, ['timeout']);
        const failures = predicateFailures();
        const match = waitMatcher(toWaitPattern('context.waitForResponse', pattern), (response: Response) => response.request(), failures);
        return surface.guard(call, 'waitForResponse', async (currentOperation) => {
          // On the context: the tab that answers need not be the active one, as `screen` stays on the first.
          const browserContext = surface.requireContext();
          // Ends the body reads of the responses the wait passed over once it settles,
          // so a predicate still reading one stops instead of holding it for the context.
          const waited = new AbortController();
          const reads = AbortSignal.any([currentOperation.signal, waited.signal]);
          try {
            const view = viewOnce((response: Response) => responseView(response, reads));
            const response = await browserContext.waitForEvent('response', {
              predicate: match((candidate) => view(candidate).response),
              timeout: currentOperation.timeoutMs,
              signal: currentOperation.signal,
            });
            return view(response).settle();
          } finally {
            waited.abort();
          }
        }, failures.translate);
      },
    ),
    waitForRequest: step<[pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>), options?: Options], WebRequest>(
      { name: 'context.waitForRequest', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => timeoutOption(options) },
      (call, pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>), options?: Options) => {
        rejectUnknownOptions('context.waitForRequest', options, ['timeout']);
        const failures = predicateFailures();
        const match = waitMatcher(toWaitPattern('context.waitForRequest', pattern), (request: Request) => request, failures);
        return surface.guard(call, 'waitForRequest', async (currentOperation) => {
          const view = viewOnce(webRequest);
          const request = await surface.requireContext().waitForEvent('request', {
            predicate: match(view),
            timeout: currentOperation.timeoutMs,
            signal: currentOperation.signal,
          });
          return view(request);
        }, failures.translate);
      },
    ),
    cookies: step({ name: 'context.cookies', label: cookieUrlsLabel }, (call, urls?: string | readonly string[]) => {
      const targets = resolveCookieUrls(urls, resolveUrl);
      return surface.guard(call, 'cookies', async () => {
        // The driver reads an empty list as no filter; a list that came out
        // empty must not widen to every site's cookies.
        const cookies = targets?.length === 0 ? [] : await surface.requireContext().cookies(targets);
        return cookies.map(
          (cookie): Cookie => ({
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path,
            ...(cookie.expires >= 0 ? { expires: Math.floor(cookie.expires) } : {}),
            httpOnly: cookie.httpOnly,
            secure: cookie.secure,
            ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
          }),
        );
      });
    }),
    setCookies: step({ name: 'context.setCookies' }, (call, cookies: readonly Cookie[]) => {
      validateCookies(cookies);
      const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
      // The harness's URL rule decides which cookie targets are admitted; a
      // domain cookie is checked as the origin it would be sent to. The rule
      // admits `about:blank` for navigation, which holds no cookie. A `url`
      // cookie is set on the URL the rule resolved, so a relative one lands
      // on the base URL the way `goto` would.
      const targets = cookies.map((cookie) => {
        const target = resolveCookieUrl(cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url, resolveUrl);
        return cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : { url: target };
      });
      return surface.guard(call, 'setCookies', async () => {
        await surface.requireContext().addCookies(
          cookies.map((cookie, index) => ({
            name: cookie.name,
            value: cookie.value,
            ...targets[index]!,
            ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
            ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
            ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
            ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
          })),
        );
      });
    }),
    clearCookies: step({ name: 'context.clearCookies' }, (call, options?: CookieFilter) => {
      rejectUnknownOptions('context.clearCookies', options, ['name', 'domain', 'path']);
      for (const field of ['name', 'domain', 'path'] as const) {
        const value = options?.[field];
        if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) {
          throw new TestError('INVALID_ARGUMENT', `context.clearCookies ${field} must be a string or RegExp`);
        }
      }
      return surface.guard(call, 'clearCookies', () => surface.requireContext().clearCookies(options));
    }),
    setViewport: (size) => resize(typeof size === 'object' && size !== null ? { width: size.width, height: size.height } : size),
    emulateMedia: step({ name: 'context.emulateMedia', label: (media) => mediaLabel(media) }, async (call, media: WebMedia) => {
      if (typeof media !== 'object' || media === null) {
        throw new TestError('INVALID_ARGUMENT', 'context.emulateMedia takes { colorScheme?, reducedMotion? }');
      }
      rejectUnknownOptions('context.emulateMedia', media, MEDIA_KEYS);
      for (const key of MEDIA_KEYS) {
        const problem = mediaProblem((name) => `context.emulateMedia({ ${name} })`, key, media[key]);
        if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', problem);
      }
      // Read once, so a test that changes its object later changes nothing here.
      const requested = obj({ colorScheme: media.colorScheme, reducedMotion: media.reducedMotion });
      await surface.guard(call, 'emulateMedia', () => surface.emulateMedia(requested));
    }),
    setNetwork: step({ name: 'context.setNetwork', label: (state) => String(state) }, async (call, state: 'online' | 'offline') => {
      if (state !== 'online' && state !== 'offline') {
        throw new TestError('INVALID_ARGUMENT', `context.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`);
      }
      await surface.guard(call, 'setNetwork', () => surface.setOffline(state === 'offline'));
    }),
    // A step, so the registration is recorded as `context.onDialog`.
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      const unsubscribe = surface.dialogs.add(handler);
      return async () => unsubscribe();
    }),
    waitForDownload: step(
      { name: 'context.waitForDownload', timeout: (_trigger, options) => timeoutOption(options) },
      async (call, trigger: () => Promise<void>, _options?: Options) => {
        const [file] = await collectDownloads(surface, call, trigger, 1, 'context.waitForDownload');
        return file!;
      },
    ),
    waitForDownloads: step(
      { name: 'context.waitForDownloads', timeout: (_trigger, options) => timeoutOption(options) },
      (call, trigger: () => Promise<void>, options: { count: number; timeout?: number }) => {
        rejectUnknownOptions('context.waitForDownloads', options, ['count', 'timeout']);
        const count = options?.count;
        if (!Number.isSafeInteger(count) || count < 1) {
          throw new TestError('INVALID_ARGUMENT', 'waitForDownloads: count must be a positive safe integer');
        }
        return collectDownloads(surface, call, trigger, count, 'context.waitForDownloads');
      },
    ),
    // Steps, so an argument a check refuses rejects like a failed call.
    clock: {
      install: clockStep('install', (value) => clockInstallLabel(value), (options?: { time?: number | string | Date }) => {
        rejectUnknownOptions('context.clock.install', options, ['time']);
        const time = options?.time;
        return { method: 'install', ms: time === undefined ? Date.now() : clockTime('context.clock.install', time) };
      }),
      fastForward: clockStep('fastForward', (value) => clockTicksLabel(value), (ticks: number | string) => ({ method: 'fastForward', ms: clockTicks('context.clock.fastForward', ticks) })),
      runFor: clockStep('runFor', (value) => clockTicksLabel(value), (ticks: number | string) => ({ method: 'runFor', ms: clockTicks('context.clock.runFor', ticks) })),
      pauseAt: clockStep('pauseAt', (value) => clockTimeLabel(value), (time: number | string | Date) => ({ method: 'pauseAt', ms: clockTime('context.clock.pauseAt', time) })),
      resume: clockStep('resume', undefined, () => ({ method: 'resume' })),
      setFixedTime: clockStep('setFixedTime', (value) => clockTimeLabel(value), (time: number | string | Date) => ({ method: 'setFixedTime', ms: clockTime('context.clock.setFixedTime', time) })),
      setSystemTime: clockStep('setSystemTime', (value) => clockTimeLabel(value), (time: number | string | Date) => ({ method: 'setSystemTime', ms: clockTime('context.clock.setSystemTime', time) })),
    },
  };
  const metadata: WebMetadata = {
    get browser() {
      return surface.browserIdentity().name;
    },
    get version() {
      return surface.browserIdentity().version;
    },
  };
  return { members, metadata };
}
