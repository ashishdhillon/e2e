/**
 * What a `web()` target adds to `context` on Chromium, over the DevTools
 * protocol: routes, waits, cookies, emulation, the network, dialogs,
 * downloads, and the clock. Every argument is checked by the same helpers
 * the Playwright engine uses, outside the handle's guard, so a refusal keeps
 * its classification.
 */

import {
  isE2EError,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  type EngineCall,
  type EngineStepFactory,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { BrowserMembers, CookieFilter, PageResponse, RouteMatcher, WebMetadata, WebRequest, WebRoute } from '../browser.ts';
import { clockInstallLabel, clockTicks, clockTicksLabel, clockTime, clockTimeLabel, pausedInThePast, translateClockError, type ClockCall } from '../clock.ts';
import { cookieUrlsLabel, resolveCookieUrls } from '../cookies.ts';
import type { DialogHandler } from '../dialogs.ts';
import { initScriptLabel, testInitScriptSource } from '../init-scripts.ts';
import { MEDIA_KEYS, mediaLabel, mediaProblem, type WebMedia } from '../media.ts';
import { obj } from '../objects.ts';
import { callTimedOut } from '../operation-budget.ts';
import { patternLabel, toRoutePattern } from '../route-pattern.ts';
import { ProtocolError } from './cdp/connection.ts';
import { clearCookies, getCookies, setCookies } from './cookies.ts';
import type { DownloadWait } from './downloads.ts';
import { isDisconnectedError, translateCdpError } from './errors.ts';
import type { ChromiumSurface } from './surface.ts';

type Options = { timeout?: number } | undefined;
type Pattern = string | RegExp | RouteMatcher;

/**
 * Carries any value thrown by user callback code (including primitives such as
 * `"Target closed"`) across `surface.guard`'s translation boundary so engine
 * translators never misclassify it by message and the caller receives the
 * exact thrown value.
 */
class UserCallbackError {
  constructor(readonly value: unknown) {}
}

/** Wraps a user callback so its sync throws and async rejections cross `surface.guard` as `UserCallbackError`. */
function wrapUserCallback<Args extends unknown[], Result>(fn: (...args: Args) => Result | Promise<Result>): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (cause) {
      throw new UserCallbackError(cause);
    }
  };
}

/**
 * The translation of a wait or a download: a failure of the browser is the
 * engine's, and anything else (what a test's predicate or trigger threw) is
 * thrown as it was, so an `expect` keeps `ASSERTION_FAILED` and primitive
 * throws such as `"Target closed"` are never misclassified as disconnects.
 */
function keepTestFailures(cause: unknown, label: string): Error {
  if (cause instanceof UserCallbackError) throw cause.value;
  if (cause instanceof ProtocolError || isE2EError(cause) || isDisconnectedError(cause)) return translateCdpError(cause, label);
  throw cause;
}

/** Binds the context members and live browser metadata to an open Chromium handle. */
export function createChromiumBrowser(surface: ChromiumSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): { members: BrowserMembers; metadata: WebMetadata } {
  surface.bindStep(step);
  const baseHref = (): string => resolveUrl('');

  /** One checked clock call as a step; `pauseAt` is compared with the page clock first. */
  const clockStep = <Args extends unknown[]>(method: ClockCall['method'], label: ((...args: Args) => string) | undefined, build: (...args: Args) => ClockCall) => {
    const name = `context.clock.${method}`;
    return step<Args, void>({ name, ...(label === undefined ? {} : { label }) }, (call, ...args) => {
      const clockCall = build(...args);
      return surface.guard(call, name, async ({ signal }) => {
        if (clockCall.method === 'pauseAt' && clockCall.ms < ((await surface.clockNow()) ?? -Infinity)) throw pausedInThePast(name);
        await surface.clock(clockCall, signal);
      }, (cause) => translateClockError(cause, name, clockCall.method));
    });
  };

  const resize = step<[size: ViewportSize], void>(
    { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: surface.settings.deviceScaleFactor ?? 1 }) },
    (call, size) => surface.guard(call, 'setViewport', () => surface.setViewport(size)),
  );

  /** Runs one download wait: the trigger is test code, so the deadline never cuts it. */
  const downloads = async (call: EngineCall, trigger: () => Promise<void>, count: number, api: 'context.waitForDownload' | 'context.waitForDownloads', options: { timeout?: number; count?: number } | undefined) => {
    const wait: DownloadWait = {};
    try {
      return await surface.guard(call, 'download', (current) => surface.downloads().collectDownloads(wrapUserCallback(trigger), count, api, current, options, wait), keepTestFailures, 'test-code');
    } catch (cause) {
      // A call budget that runs out around the wait still names the downloads it saw.
      const triggerCause = wait.triggerFailure?.cause instanceof UserCallbackError ? wait.triggerFailure.cause.value : wait.triggerFailure?.cause;
      const fromTrigger = wait.triggerFailure !== undefined && Object.is(cause, triggerCause);
      throw !fromTrigger && wait.timedOut !== undefined && callTimedOut(call) ? wait.timedOut() : cause;
    }
  };

  const members: BrowserMembers = {
    addInitScript: step({ name: 'context.addInitScript', label: (script) => initScriptLabel(script) }, async (call, script: unknown, ...rest: unknown[]) => {
      const source = await testInitScriptSource(script, rest.length === 0 ? undefined : { arg: rest[0] }, (file) => surface.projectPath(file));
      await surface.guard(call, 'addInitScript', () => surface.addInitScript(source));
    }) as BrowserMembers['addInitScript'],
    route: step<[pattern: Pattern, handler: (route: WebRoute) => void | Promise<void>], void>(
      { name: 'context.route', label: (pattern) => patternLabel(pattern) },
      (call, pattern, handler) => {
        // Resolved against this binding's app URL first, so a relative pattern with none is refused before it registers.
        urlPattern(toRoutePattern('context.route', pattern).url, baseHref);
        return surface.guard(call, 'route', () => surface.route(pattern, handler, call));
      },
    ),
    unroute: step({ name: 'context.unroute', label: (pattern) => patternLabel(pattern) }, (call, pattern: Pattern) =>
      surface.guard(call, 'unroute', (current) => surface.unroute(pattern, current.signal))),
    unrouteAll: step({ name: 'context.unrouteAll' }, (call) => surface.guard(call, 'unrouteAll', (current) => surface.unrouteAll(current.signal))),
    waitForResponse: step<[pattern: Pattern | ((response: PageResponse) => boolean | Promise<boolean>), options?: Options], PageResponse>(
      { name: 'context.waitForResponse', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => timeoutOption(options) },
      (call, pattern, options) => {
        rejectUnknownOptions('context.waitForResponse', options, ['timeout']);
        const wrapped = typeof pattern === 'function' ? wrapUserCallback(pattern) : pattern;
        return surface.guard(call, 'waitForResponse', (current) => surface.network().waitForResponse(wrapped, options, current), keepTestFailures);
      },
    ),
    waitForRequest: step<[pattern: Pattern | ((request: WebRequest) => boolean | Promise<boolean>), options?: Options], WebRequest>(
      { name: 'context.waitForRequest', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => timeoutOption(options) },
      (call, pattern, options) => {
        rejectUnknownOptions('context.waitForRequest', options, ['timeout']);
        const wrapped = typeof pattern === 'function' ? wrapUserCallback(pattern) : pattern;
        return surface.guard(call, 'waitForRequest', (current) => surface.network().waitForRequest(wrapped, options, current), keepTestFailures);
      },
    ),
    cookies: step({ name: 'context.cookies', label: cookieUrlsLabel }, (call, urls?: string | readonly string[]) => {
      const targets = resolveCookieUrls(urls, resolveUrl);
      return surface.guard(call, 'cookies', () => {
        const { root, browserContextId } = surface.cookieJar();
        return getCookies(root, browserContextId, targets);
      });
    }),
    setCookies: step({ name: 'context.setCookies' }, (call, cookies: Parameters<BrowserMembers['setCookies']>[0]) =>
      surface.guard(call, 'setCookies', () => {
        const { root, browserContextId } = surface.cookieJar();
        return setCookies(root, browserContextId, cookies, baseHref, resolveUrl);
      })),
    clearCookies: step({ name: 'context.clearCookies' }, (call, options?: CookieFilter) =>
      surface.guard(call, 'clearCookies', () => {
        const { root, browserContextId } = surface.cookieJar();
        return clearCookies(root, browserContextId, options);
      })),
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
      async (call, trigger: () => Promise<void>, options?: Options) => {
        const [file] = await downloads(call, trigger, 1, 'context.waitForDownload', options);
        return { path: file!.path, suggestedFilename: file!.suggestedFilename };
      },
    ),
    waitForDownloads: step(
      { name: 'context.waitForDownloads', timeout: (_trigger, options) => timeoutOption(options) },
      async (call, trigger: () => Promise<void>, options: { count: number; timeout?: number }) => {
        rejectUnknownOptions('context.waitForDownloads', options, ['count', 'timeout']);
        const count = options?.count;
        if (!Number.isSafeInteger(count) || count < 1) {
          throw new TestError('INVALID_ARGUMENT', 'waitForDownloads: count must be a positive safe integer');
        }
        const files = await downloads(call, trigger, count, 'context.waitForDownloads', options);
        return files.map(({ path, suggestedFilename }) => ({ path, suggestedFilename }));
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
