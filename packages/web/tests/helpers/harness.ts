/**
 * What engine-level tests drive the web engine through, as core drives it:
 * a worker started from `web()`, a handle it opens with the events and
 * background errors it reports, a call like the one core makes, and a step
 * builder for context and screen members that records each step.
 */

import {
  EngineError,
  guardKeyboard,
  navigationLabel,
  TestError,
  type EngineApp,
  type EngineCall,
  type EngineEvent,
  type EngineLaunchOptions,
  type EngineStartOptions,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { createScreen, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import { createBrowser } from '../../src/browser.ts';
import type { WebScreenMembers, WebScreen } from '../../src/fixtures.ts';
import { web, type WebEngine } from '../../src/engine.ts';
import type { WebOptions } from '../../src/options.ts';
import type { WebResource } from '../../src/provider.ts';
import { screenHooks, urlResolver } from '../../src/page-members.ts';
import { PlaywrightSurface } from '../../src/surface.ts';
import { WebWorker } from '../../src/worker.ts';
import { Connection } from '../../src/chromium/cdp/connection.ts';
import type { LaunchedChromium } from '../../src/chromium/launch.ts';
import { createChromiumBrowser } from '../../src/chromium/browser.ts';
import { chromiumScreenHooks } from '../../src/chromium/page-members.ts';
import { ChromiumSurface } from '../../src/chromium/surface.ts';
import { ChromiumWorker } from '../../src/chromium/worker.ts';

/** A worker `web()` starts: Chromium's over CDP, or Playwright's for Firefox and WebKit. */
export type AnyWorker = WebWorker | ChromiumWorker;

/** A handle either worker opens. */
export type AnySurface = PlaywrightSurface | ChromiumSurface;

/** A step's own numeric `timeout`, as core reads it: 0 is no limit, and a negative or non-finite one is refused. */
function stepTimeout(timeout: number, api: string): number {
  if (!Number.isFinite(timeout) || timeout < 0) throw new TestError('INVALID_ARGUMENT', `${api} timeout must be a finite number of milliseconds, 0 or more; got ${String(timeout)}`);
  return timeout === 0 ? Number.POSITIVE_INFINITY : timeout;
}

/** A call with `timeoutMs` and no deadline of its own, as an engine method receives it. */
export function call(overrides: Partial<EngineCall> = {}): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test', ...overrides };
}

/**
 * The app core hands an engine: `url` as declared, parsed as core's base
 * URL, at its `origin`. Without core's policy: a test may serve a host core
 * would refuse plain HTTP for.
 */
export function appAt(url: string | undefined, extra: Partial<EngineApp> & { readonly declared?: Record<string, unknown> } = {}): EngineApp {
  const parsed = url !== undefined && URL.canParse(url) ? new URL(url) : undefined;
  const file = parsed?.protocol === 'file:';
  const base = parsed === undefined ? undefined : { href: parsed.href, origin: file ? 'file://' : parsed.origin, basePath: parsed.pathname };
  const origin = parsed === undefined || file ? undefined : parsed.origin;
  const site = parsed === undefined || file ? undefined : parsed.hostname;
  return {
    ...(base === undefined ? {} : { base }),
    ...(origin === undefined ? {} : { origin }),
    ...(site === undefined ? {} : { site }),
    ...extra,
    declared: { ...(url === undefined ? {} : { url }), ...extra.declared },
  };
}

export interface StartedWorker {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly notices: string[];
}

/** Starts one worker of `web(options)`, or of `engine`, for `app`. */
export async function startWorker(
  options: WebOptions | WebEngine = {},
  start: Partial<EngineStartOptions<WebResource>> = {},
): Promise<StartedWorker> {
  const engine = 'name' in options ? options : web(options);
  const notices: string[] = [];
  const worker = await engine.start!({
    app: appAt(undefined),
    projectRoot: process.cwd(),
    headed: false,
    signal: new AbortController().signal,
    onEvent: (event) => notices.push(event.message),
    ...start,
  });
  if (!(worker instanceof WebWorker) && !(worker instanceof ChromiumWorker)) throw new Error('web() started a worker that is not a web worker');
  return { engine, worker, notices };
}

export interface OpenedHandle {
  readonly handle: AnySurface;
  /** Every event the handle reported but `error`, in order. */
  readonly events: EngineEvent[];
  /** Every background error the handle reported as an `error` event. */
  readonly errors: unknown[];
  /** Disposes the handle. */
  close(): Promise<void>;
}

/** Opens one handle on `worker`, recording what it reports. */
export async function openHandle(worker: AnyWorker, options: Partial<EngineLaunchOptions> = {}): Promise<OpenedHandle> {
  const events: EngineEvent[] = [];
  const errors: unknown[] = [];
  const handle: AnySurface = await worker.launch({
    signal: new AbortController().signal,
    onEvent: (event) => (event.type === 'error' ? errors.push(event.error) : events.push(event)),
    ...options,
  });
  return { handle, events, errors, close: () => handle.dispose({ signal: AbortSignal.timeout(10_000) }) };
}

/**
 * The Playwright handle behind `handle`, for a test that drives Playwright's
 * own objects. A Chromium handle has none: such a test has to be ported to
 * `testPage` or the handle's own members before it runs against Chromium.
 */
export function playwrightOf(handle: AnySurface): PlaywrightSurface {
  if (handle instanceof PlaywrightSurface) return handle;
  throw new Error('this test drives Playwright objects, which a Chromium (CDP) handle does not have; port it to testPage() or the handle members');
}

/** The Chromium handle for tests that exercise the protocol directly. */
export function chromiumOf(handle: AnySurface): ChromiumSurface {
  if (handle instanceof ChromiumSurface) return handle;
  throw new Error('expected a Chromium handle');
}

/** The page of a handle's shown tab, as setup code drives it on either engine. */
export interface TestPage {
  /** Navigates the shown tab, opening the handle's first one when it has none, and waits for `load`. */
  goto(url: string): Promise<void>;
  /** Replaces the shown tab's document with `html`. */
  setContent(html: string): Promise<void>;
  /** Runs `fn` in the page's own world and resolves with its JSON result. */
  evaluate<R, A = undefined>(fn: string | ((arg: A) => R | Promise<R>), arg?: A): Promise<R>;
  /** The shown tab's URL. */
  url(): string;
}

/** Wraps a function or expression so the page calls it with the argument. */
function pageSource(fn: string | ((arg: never) => unknown)): string {
  return typeof fn === 'string' ? `(arg) => (${fn})` : String(fn);
}

/** The shown tab of `handle` for setup code, opening the first tab when there is none. */
export async function testPage(handle: AnySurface): Promise<TestPage> {
  if (handle instanceof PlaywrightSurface) {
    const page = await handle.ensurePage();
    return {
      goto: async (url) => { await page.goto(url, { waitUntil: 'load' }); },
      setContent: (html) => page.setContent(html),
      evaluate: <R, A>(fn: string | ((arg: A) => R | Promise<R>), arg?: A) =>
        page.evaluate(`(${pageSource(fn as (arg: never) => unknown)})(${JSON.stringify(arg) ?? 'undefined'})`) as Promise<R>,
      url: () => page.url(),
    };
  }
  const shown = () => handle.target(undefined).page;
  await handle.targetOf(call({ timeoutMs: 10_000 }), { openPage: true });
  const evaluate = async <R, A>(fn: string | ((arg: A) => R | Promise<R>), arg?: A): Promise<R> => {
    const page = shown();
    return page.evaluateMainWorld<R>(page.mainFrame, pageSource(fn as (arg: never) => unknown), [arg]);
  };
  return {
    goto: (url) => handle.navigate({ url, options: { waitUntil: 'load' } }, call({ timeoutMs: 10_000 })),
    setContent: (html) => evaluate((markup: string) => new Promise<void>((resolve) => {
      document.open();
      window.addEventListener('load', () => resolve(), { once: true });
      document.write(markup);
      document.close();
    }), html),
    evaluate,
    url: () => shown().url(),
  };
}

/** One step a `testStep` factory ran. */
export interface RecordedStep {
  readonly name: string;
  readonly label: string;
  readonly kind: 'resource' | 'assertion';
  readonly timeoutMs: number;
  readonly verifies: boolean;
}

export interface StepTimeouts {
  readonly action?: number;
  readonly assertion?: number;
  readonly test?: number;
}

/**
 * A step builder as core's: each step resolves its budget the way core does
 * (`action` by default, `assertion`, `test` or `lifecycle`, a number, 0 for none, `false`
 * for the test's), capped by the test's, aborts its call with a timeout
 * reason at that budget, and records itself in `steps`, with the budget it
 * declared.
 */
export function testStep(steps: RecordedStep[] = [], timeouts: StepTimeouts = {}, screenId?: string): EngineStepFactory {
  const action = timeouts.action ?? 5_000;
  const assertion = timeouts.assertion ?? 5_000;
  const test = timeouts.test ?? 10_000;
  return (options, run) => (...args) => {
    const kind = options.kind ?? 'resource';
    const label = options.label?.(...args) ?? '';
    let budget: number;
    try {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      budget =
        declared === undefined || declared === 'action' ? action
        : declared === 'assertion' ? assertion
        : declared === 'test' || declared === 'lifecycle' || declared === 'navigation' || declared === false ? test
        : stepTimeout(declared, options.name);
    } catch (cause) {
      return Promise.reject(cause);
    }
    // As core's: no step outlives the test, so a budget of none is the test's.
    const timeoutMs = Math.min(budget, test);
    steps.push({ name: options.name, label, kind, timeoutMs: budget, verifies: options.verifies ?? kind === 'assertion' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', `the step exceeded its ${String(timeoutMs)}ms budget`, { retryable: false })), timeoutMs);
    const stepCall: EngineCall = { signal: controller.signal, timeoutMs, origin: 'test', ...(screenId === undefined ? {} : { screenId }) };
    return Promise.resolve()
      .then(() => run(stepCall, ...args))
      .finally(() => clearTimeout(timer));
  };
}

/**
 * Runs `trigger`, waits for the tab it opens, and focuses it, as a test
 * does with `context.waitForScreen()` and `activate()`. Resolves with its
 * screen id.
 */
export async function focusOpened(handle: AnySurface, trigger: () => Promise<void>): Promise<string> {
  const before = new Set((await handle.screens.list(call())).screens.map(({ id }) => id));
  await trigger();
  const deadline = Date.now() + 10_000;
  for (;;) {
    const opened = (await handle.screens.list(call())).screens.find(({ id }) => !before.has(id));
    if (opened !== undefined) {
      await handle.screens.focus({ id: opened.id }, call());
      return opened.id;
    }
    if (Date.now() > deadline) throw new Error('no tab opened');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Bind the engine's step hooks with no screen id, as for calls on the focused tab. */
export function drive(handle: AnySurface, step: EngineStepFactory, resolveUrl = urlResolver(handle.worker.app)) {
  const { members, metadata } = handle instanceof ChromiumSurface ? createChromiumBrowser(handle, step, resolveUrl) : createBrowser(handle, step, resolveUrl);
  const hooks = handle instanceof ChromiumSurface ? chromiumScreenHooks(handle, resolveUrl) : screenHooks(handle, resolveUrl);
  const core = createScreen({ engine: {} } as ScreenContext);
  const extension = hooks.screen(core, step);
  const shown = Object.assign(extension, {
    keyboard: guardKeyboard(hooks.keyboard({} as typeof core.keyboard, step)),
    navigate: step<[url: string, options?: { timeout?: number }], void>({
      name: 'screen.navigate',
      label: (url) => navigationLabel(url, handle.worker.app.base?.href),
      timeout: (_url, options) => options?.timeout ?? 'navigation',
    }, (operation, url) => handle.navigate({ url, options: { waitUntil: 'load' } }, operation)),
    back: step<[options?: { timeout?: number }], void>({ name: 'screen.back', timeout: (options) => options?.timeout ?? 'navigation' }, (operation) => handle.back(operation)),
    url: step({ name: 'screen.url' }, (operation) => handle.screens.url(operation)),
    title: step({ name: 'screen.title' }, (operation) => handle.screens.title(operation)),
  }) satisfies WebScreenMembers & Pick<WebScreen, 'navigate' | 'back' | 'title'>;
  return { ...members, metadata, shown };
}

export type Driver = ReturnType<typeof drive>;

/** Drive the handle with the given test step budgets and record the steps. */
export function driverOf(handle: AnySurface, steps: RecordedStep[] = [], timeouts: StepTimeouts = {}): Driver {
  return drive(handle, testStep(steps, timeouts));
}

/** A CDP browser that attaches blank pages and acknowledges context setup without a process. */
export function fakeChromium(defaultBrowserContextId: string): LaunchedChromium {
  let sequence = 0;
  let receive!: (message: string) => void;
  const connection = new Connection({
    onMessage(handler) { receive = handler; },
    onClose() {},
    close() {},
    send(raw) {
      const { id, method, params, sessionId } = JSON.parse(raw) as {
        id: number; method: string; params: { browserContextId?: string; targetId?: string }; sessionId?: string;
      };
      let result: object = {};
      if (method === 'Browser.getVersion') result = { product: 'Chrome/123', userAgent: 'Chrome/123' };
      if (method === 'Target.getBrowserContexts') result = { browserContextIds: [], defaultBrowserContextId };
      if (method === 'Target.getTargets') result = { targetInfos: [] };
      if (method === 'Target.createBrowserContext') result = { browserContextId: `context-${++sequence}` };
      if (method === 'Target.createTarget') {
        const targetId = `page-${++sequence}`;
        const targetInfo = { type: 'page', targetId, browserContextId: params.browserContextId ?? defaultBrowserContextId, url: 'about:blank' };
        receive(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: targetId, targetInfo } }));
        result = { targetId };
      }
      if (method === 'Target.closeTarget') receive(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: params.targetId } }));
      if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: sessionId, url: 'about:blank' } } };
      receive(JSON.stringify({ id, result }));
    },
  });
  return {
    connection,
    version: '123',
    isConnected: () => !connection.isClosed(),
    onDisconnect: (handler) => connection.onClose(handler),
    close: async () => connection.close(),
  };
}
