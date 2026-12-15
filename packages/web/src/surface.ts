/**
 * One open handle of the web engine: its browser context, tabs, and the
 * page every engine operation and extension member delegates to. Action
 * dispatch lives in `actions.ts` and tree capture in `observation.ts`.
 * `AttemptSession` owns the handle's live binding, recovery, references, and
 * recordings. The handle owns a dedicated browser or an attempt lease.
 * `WebWorker` owns the shared browser and worker leases.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, ElementHandle, Frame, FrameLocator, Locator, Page, Request, Route } from 'playwright-core';
import {
  callAborted,
  Deadline,
  EngineError,
  FIRST_SCREEN,
  OperationQueue,
  matchesText,
  raceAbort,
  rejectUnknownOptions,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  TestError,
  type EngineActions,
  type EngineArtifacts,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineKeyboard,
  type EngineNavigateOptions,
  type EngineObserveOptions,
  type EngineLaunchOptions,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineScreens,
  type EngineScreenshotOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineStepFactory,
  type EngineStorage,
  type EngineTypeOptions,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { AppOpenOptions } from '@e2e-dev/core';
import { unreachableReason } from '@e2e-dev/dom';
import { classifyActionError, classifyInputError, dispatchLocatorAction, dispatchPointerAction } from './actions.ts';
import { BrowserConnection, isBrowserName, type BrowserName } from './browser-connection.ts';
import { grantedPermissions, grantPermissions } from './permissions.ts';
import { pressCharacter, pressCharacterOn, requireCharacterPress } from './press-character.ts';
import { AttemptSession, type AttemptTab, type StorageState } from './attempt-session.ts';
import { createBrowser } from './browser.ts';
import type { WebExtension } from './fixtures.ts';
import { navigationEvent, screenHooks, urlResolver } from './page-members.ts';
import { screensOf } from './screens.ts';
import { storageOf } from './storage-state.ts';
import type { BrowserLease, LeaseDownloads } from './provider.ts';
import { installAppLog } from './app-log.ts';
import { environmentFacts, TraceFeed } from './trace-feed.ts';
import { DialogRouter } from './dialogs.ts';
import { applyPostSteps, frameSelectors, projectExpression } from './locators.ts';
import { ROOT_NODE_ID } from './observation.ts';
import { frameProbe } from './frame-probe.ts';
import { probeMatches, withObservedFrame } from './observed-frame.ts';
import { captureObservation } from './observation-capture.ts';
import { maskOptions, secureFieldMasks } from './observe.ts';
import { clipOutsidePage, regionOptions } from './screenshot-region.ts';
import { SHOWN_SELECTOR } from './shown-selector.ts';
import { frameScale, scaleRect, type FrameScale } from './frame-transform.ts';
import { withHiddenCaret } from './screenshot-caret.ts';
import { readThroughNavigation } from './navigation-reads.ts';
import { measureViewportIntersection } from './viewport-measure.ts';
import { withConnectionBudget, withOperationDeadline, type OperationBound } from './operation-budget.ts';
import { CLOSED_SHADOW_ROOTS_KEY } from './closed-shadow.ts';
import { installReaderScripts } from './document-scripts.ts';
import { scrollToEdge } from './scroll-to.ts';
import type { WebMedia } from './media.ts';
import { applyClockCall, readClockNow, type ClockCall } from './clock.ts';
import { locatedNode, prefersBase64Transfer, readSemanticsFunction, SECURE_FIELD_SELECTOR, type FrameInset, type LocatedFrame, type RawNodeData } from '@e2e-dev/dom';
import { readSelector, takeReadsFunction } from './read-selector.ts';
import { httpCredentials, installConfiguredHeaders, configuredHeadersFor } from './protected-app.ts';
import { RefRegistry } from './refs.ts';
import { NO_PAGE_OPEN, type OpenPage, type TabTarget } from './tab-target.ts';
import { contextSettings, isPersistent, persistentContextLimit, type WebLaunchOptions } from './options.ts';
import type { WebWorker } from './worker.ts';
import {
  currentViewport,
  dispatchedInput,
  BackgroundHandlers,
  invalidState,
  isClassified,
  isPwTimeout,
  message,
  navigationStaleOr,
  performPointSwipe,
  pageScriptFailure,
  staleOr,
  translatePwError,
  traverseHistory,
} from './support.ts';

/** Default budget Playwright applies to context operations that carry no explicit timeout. */
const CONTEXT_DEFAULT_TIMEOUT_MS = 30_000;

/** The most a handle that failed to open waits to close what it opened. */
const OPEN_CLEANUP_MS = 30_000;

/** One navigation in flight: the page it navigates, once its tab resolved, and the document request a test route aborted during it. */
interface NavigationWatch {
  page?: Page;
  url?: string;
}

/** A frame element's border box in the top-level viewport, and where its content box sits inside it. */
type FrameBox = NonNullable<LocatedFrame>['ancestors'][number];

type RoutePredicate = (url: URL) => boolean;
type RouteHandler = (route: Route) => Promise<void>;

type FrameInsetOptions = {
  testIdAttribute: string;
  secureFieldSelector: string;
  mode: { kind: 'frameInset' };
};

/** The two reads common to a live frame locator and a pinned frame element. */
interface MeasurableFrame {
  boundingBox(): ReturnType<Locator['boundingBox']>;
  evaluate(read: (element: Element, options: FrameInsetOptions) => FrameInset, options: FrameInsetOptions): Promise<FrameInset>;
}

interface StoredRoute {
  readonly predicate: RoutePredicate;
  readonly handler: RouteHandler;
}

/** One entry of a handle's document setup: an init script, or a clock call. */
type DocumentSetup = { readonly script: string } | { readonly clock: ClockCall };

/** What `perform` honors: the base actions plus blur, in-memory uploads, multi-taps, and scrolls to an edge; `actions.ts` dispatches each. Playwright holds each modifier for the click. */
const WEB_ACTIONS: EngineActions = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'], modifiers: true };

/** A page takes every pointer action of the contract at a bare point too. */
const WEB_POINTER_ACTIONS: EnginePointerActions = { kinds: POINTER_ACTION_KINDS };

/** Internal symbol binding a constructed `WebContext` or test context directly to its `PlaywrightSurface`. */
export const PLAYWRIGHT_SURFACE = Symbol('e2e.web.surface');

/**
 * The handle `WebWorker.open` returns: every operation of the contract is a
 * member, and the members `extend` adds read the same live state.
 */
export class PlaywrightSurface implements EngineSessionHandle<WebExtension> {
  readonly actions = WEB_ACTIONS;
  readonly pointerActions = WEB_POINTER_ACTIONS;
  readonly domClasses = true;
  /** `app-log.ts` reports each console message and uncaught error with the tab it came from. */
  readonly logs = true;
  readonly errors = true;
  readonly keyboard: EngineKeyboard = {
    type: (options, call) => this.typeText(options, call),
    press: (options, call) => this.pressKey(options, call),
  };
  /** A tab is a screen: a call that names one reads or acts on it in the background. */
  readonly screens: Required<EngineScreens> = screensOf(this);
  /** Absent on a persistent context, which keeps the storage of the browser it rides. */
  readonly storage?: EngineStorage;
  readonly artifacts: EngineArtifacts = {
    // Playwright captures the whole page, and masks secure fields outside the viewport too.
    screenshot: (options, call) => this.screenshot(options, call),
    startVideo: (call) => this.guard(call, 'video', (current) => this.requireSession().startVideo(current.signal)),
    stopVideo: (call) => this.requireSession().collectVideo(call),
  };
  /**
   * The handlers nobody awaits (dialog routing, route handlers): what they
   * fail with reaches `onEvent` as `error` events, which core throws from
   * the next step that enters the handle.
   */
  readonly handlers: BackgroundHandlers;
  readonly dialogs: DialogRouter;
  readonly browserName: BrowserName;
  readonly testIdAttribute: string;
  /** The attempt's id, or an opaque one: the provider's per-handle lease and recording are named by it. */
  private readonly attemptId: string;
  private session: AttemptSession | undefined;
  /** The browser a provider leased for this handle alone, released when it closes. */
  private lease: BrowserLease | undefined;
  private dedicated: BrowserConnection | undefined;
  private readonly leaseLog: ((line: string) => void) | undefined;
  private disposed = false;
  /**
   * What every document of the handle runs before the page's own scripts,
   * in the order it was added: the configured init scripts, then the test's
   * init scripts and successful clock calls. Each context the handle opens
   * applies it, so a replacement context gives its documents the same order.
   */
  private readonly documentSetup: DocumentSetup[];
  /** Whether the handle called `context.clock`, even a call that failed after Playwright installed it. */
  private readonly clockState = { used: false };
  /**
   * One entry per navigation the engine has in flight: the app log leaves
   * the tab's navigation to the step that started it, and the entry is set
   * to the URL of a document request a test route aborted during it.
   */
  private readonly navigations = new Set<NavigationWatch>();
  /** What the handle tells its trace beside the app log; absent when it is not traced. */
  private readonly trace: TraceFeed | undefined;
  /**
   * The handle's network routes. Registered on the context, not a page, so
   * they cover every page the handle opens (the first navigation included)
   * and re-applied to each context it replaces on `reset` or a storage set.
   */
  private readonly routes: StoredRoute[] = [];
  /** Reports one event to the harness; a listener that throws is ignored. */
  readonly emit: (event: EngineEvent) => void;
  /** Effective context DPR for full-page `scale: 'device'` capture, or `undefined` when the launch viewport is `null`. */
  private captureDeviceScaleFactor: number | undefined;

  /** `dir` is the handle's own directory for its video segments and downloads, removed when it closes. */
  private constructor(readonly worker: WebWorker, options: EngineLaunchOptions<WebLaunchOptions>, readonly dir: string) {
    const { settings } = worker;
    this.browserName = settings.browserName;
    this.testIdAttribute = settings.testIdAttribute;
    this.attemptId = options.id ?? randomUUID();
    this.handlers = new BackgroundHandlers((error) => this.emit({ type: 'error', error }));
    this.dialogs = new DialogRouter(this.handlers);
    this.documentSetup = worker.configuredInitScripts().map((script) => ({ script }));
    const onEvent = options.onEvent;
    this.emit = (event) => {
      try {
        onEvent?.(event);
      } catch {
        // A listener that throws must not fail the page event that fed it.
      }
    };
    this.leaseLog = onEvent === undefined ? undefined : (line) => this.emit({ type: 'notice', message: line });
    if (!isPersistent(settings)) this.storage = storageOf(this);
    this.trace = options.traced === true
      ? new TraceFeed((snapshot) => this.emit({ type: 'snapshot', snapshot }), (screen) => this.openTarget(screen), { testIdAttribute: this.testIdAttribute, site: worker.app.site, base64Transfer: prefersBase64Transfer(this.browserName) })
      : undefined;
  }

  /** Opens one handle on `worker`; a handle that fails to open closes what it opened before the failure is thrown. */
  static async open(worker: WebWorker, options: EngineLaunchOptions<WebLaunchOptions>): Promise<PlaywrightSurface> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'e2e-web-'));
    const handle = new PlaywrightSurface(worker, options, dir);
    try {
      worker.begin(handle);
      await handle.start(options);
    } catch (cause) {
      await handle.dispose({ signal: AbortSignal.timeout(OPEN_CLEANUP_MS) }).catch(() => undefined);
      throw cause;
    }
    return handle;
  }

  private async start(options: EngineLaunchOptions<WebLaunchOptions>): Promise<void> {
    const { worker } = this;
    const { app } = worker;
    const settings = contextSettings(worker.settings, options.overrides);
    this.captureDeviceScaleFactor = settings.viewport === null ? undefined : (settings.deviceScaleFactor ?? 1);
    if (settings.dedicatedProcess) this.dedicated = new BrowserConnection();
    const credentials = options.basicAuth === undefined ? undefined : httpCredentials(options.basicAuth, worker.credentialScope, this.browserName);
    const persistent = await worker.persistentBinding(this.attemptId, options.signal, this.leaseLog);
    this.lease = persistent?.lease;
    // `validate` admitted only grants.
    const permissions = app.declared['permissions'];
    const granted = grantedPermissions(this.browserName, permissions);
    const { documentSetup, routes, dialogs, clockState } = this;
    const session = new AttemptSession({
      videoDir: this.dir,
      viewport: settings.viewport,
      screencast: settings.screencast,
      media: settings.media,
      acquire: (signal) => worker.acquireBrowser(signal, this.dedicated),
      contextOptions: {
        viewport: settings.viewport,
        ...(settings.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: settings.deviceScaleFactor }),
        acceptDownloads: true,
        ...(credentials === undefined ? {} : { httpCredentials: credentials }),
        ...(settings.userAgent === undefined ? {} : { userAgent: settings.userAgent }),
        ...(settings.locale === undefined ? {} : { locale: settings.locale }),
        ...(settings.timezoneId === undefined ? {} : { timezoneId: settings.timezoneId }),
        // On the context too, so a tab the app opens itself paints with the configured values before the session reaches it.
        ...settings.media,
        ...(settings.headers === undefined ? {} : { serviceWorkers: 'block' as const }),
      },
      configure: async (target) => {
        await installReaderScripts(target);
        // A fresh context has no document yet, so a clock call only registers the clock's script and its log.
        for (const setup of documentSetup) {
          if ('script' in setup) await target.addInitScript(setup.script);
          else await applyClockCall(target.clock, setup.clock);
        }
        target.setDefaultTimeout(CONTEXT_DEFAULT_TIMEOUT_MS);
        target.on('dialog', (dialog) => { void dialogs.dispatch(dialog); });
        installAppLog(target, this.emit, {
          ownNavigation: (page) => this.navigates(page),
          testPage: () => this.openPage(),
          leftOut: (page) => session.isLeftOut(page),
          withScreen: (page, kind, chars, deliver) => { session.withScreen(page, kind, chars, deliver); },
        }, this.browserName);
        await installConfiguredHeaders(target, worker.credentialScope, settings.headers);
        if (granted.length > 0) await grantPermissions(target, granted, permissions === 'all');
        for (const stored of routes) await target.route(stored.predicate, stored.handler);
      },
      clockUsed: () => clockState.used,
      ...(persistent === undefined ? {} : { persistent }),
      // A provider records the whole browser: the handle whose browser it is records through it, a second one on a shared browser has the page screencast.
      record: this.lease !== undefined || !worker.shares(this) ? worker.leases?.recorder(this.attemptId, () => this.leaseInUse()) : undefined,
    });
    this.session = session;
    await session.start(options.signal);
  }

  /** The lease this handle's browser comes from: its own, or the worker's shared one. */
  private leaseInUse(): BrowserLease | undefined {
    return this.lease ?? this.worker.leases?.sharedLease();
  }

  /**
   * Closes the handle: retires the session before awaiting its cleanup, so
   * late work reaches nothing, then releases a browser leased for it alone
   * and removes its directory, each whatever the earlier steps did.
   */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const session = this.session;
    this.session = undefined;
    const lease = this.lease;
    this.lease = undefined;
    try {
      if (session !== undefined) await session.close(options.signal);
    } finally {
      try {
        if (this.dedicated) await raceAbort(this.dedicated.dispose(), options.signal, 'closing the dedicated browser');
        if (lease !== undefined) await this.worker.leases?.releaseLease(lease, options.signal, this.leaseLog);
      } finally {
        this.worker.forget(this);
        await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** Waits for the route and dialog handlers still running, whose failures go out as `error` events; never throws. */
  flush(call: EngineCall): Promise<void> {
    return this.handlers.flush(call);
  }

  /** The browser the handle runs on and the user agent its page reports, for the trace header. */
  async info(call: EngineCall): Promise<Readonly<Record<string, string>>> {
    let identity: { name: string; version: string } | undefined;
    try {
      identity = this.browserIdentity();
    } catch {
      identity = undefined;
    }
    return environmentFacts(identity, this.openPage(), call.signal);
  }

  /** What the browser does, flat on `context`, its metadata, `app.baseUrl`, and each screen's navigation, page calls, and selector queries, all over this handle. */
  extend(step: EngineStepFactory): WebExtension {
    const resolveUrl = urlResolver(this.worker.app);
    const { members, metadata } = createBrowser(this, step, resolveUrl);
    Object.defineProperty(members, PLAYWRIGHT_SURFACE, { value: this });
    return {
      context: members,
      metadata,
      app: { get baseUrl() { return resolveUrl('').replace(/\/$/, ''); } },
      ...screenHooks(this, resolveUrl),
    };
  }

  /** Returns the handle's session. */
  requireSession(): AttemptSession {
    if (this.session === undefined) throw invalidState('the context this browser belongs to has closed');
    return this.session;
  }

  /** Adds one init script to the current context, for every document it creates from now on. */
  async addInitScript(source: string): Promise<void> {
    const context = this.requireContext();
    this.documentSetup.push({ script: source });
    await context.addInitScript(source);
  }

  /**
   * Runs one clock call on the current context and logs it for a context
   * that replaces this one. Playwright logs the call for the context's next
   * documents before it runs it, so the call is logged whether it succeeds
   * or fails, and a replacement context replays what a new document would.
   * The attempt counts as using the clock from the start of the call:
   * Playwright installs the clock before a call can fail. The log is the one
   * this attempt started with, so a call that resolves after its step timed
   * out never reaches the next attempt's.
   */
  async clock(call: ClockCall): Promise<void> {
    const setup = this.documentSetup;
    const { clock } = this.requireContext();
    this.clockState.used = true;
    try {
      await applyClockCall(clock, call);
    } finally {
      setup.push({ clock: call });
    }
  }

  /**
   * The latest time a page clock of the current context reads, across every
   * frame, or undefined when none has one yet. Playwright runs a call in
   * every frame and fails it when one frame refuses, so the latest decides.
   */
  async clockNow(): Promise<number | undefined> {
    const frames = this.requireContext().pages().flatMap((page) => page.frames());
    // A frame that detaches or navigates while it is read has no clock to compare with.
    const times = await Promise.all(frames.map((frame) => frame.evaluate(readClockNow).catch(() => undefined)));
    const read = times.filter((time) => typeof time === 'number');
    return read.length === 0 ? undefined : Math.max(...read);
  }

  /** Registers one attempt-scoped route on the current context. */
  async route(predicate: RoutePredicate, handler: RouteHandler): Promise<void> {
    const context = this.requireContext();
    this.routes.push({ predicate, handler });
    await context.route(predicate, handler);
  }

  /** The configured headers a request to `url` carries, lowercased; `undefined` off the app's origin and `credentialOrigins`. */
  configuredHeaders(url: string): Readonly<Record<string, string>> | undefined {
    return configuredHeadersFor(url, this.worker.credentialScope, this.worker.settings.headers);
  }

  /** Resolves a file a test names against the project root, as config paths do, never `process.cwd()`. */
  projectPath(file: string): string {
    return path.resolve(this.worker.projectRoot, file);
  }

  /** Removes one registered route from the attempt and the current context. */
  async unroute(predicate: RoutePredicate, handler: RouteHandler): Promise<void> {
    const context = this.requireContext();
    const index = this.routes.findIndex(
      (stored) => stored.predicate === predicate && stored.handler === handler,
    );
    if (index !== -1) this.routes.splice(index, 1);
    await context.unroute(predicate, handler);
  }

  /** The attempt's open page, or undefined, for a reader beside the test (the trace): unlike `requirePage`, it never throws. */
  private openPage(): Page | undefined {
    return this.openTarget(undefined)?.page;
  }

  /** The open tab `screen` names, or the one shown for none; undefined when it is not open. */
  private openTarget(screen: string | undefined): TabTarget | undefined {
    try {
      return this.session?.target(screen);
    } catch {
      return undefined;
    }
  }

  /**
   * The tab an operation reads or acts on: the one it names
   * (`EngineCall.screenId`), which stays in the background, else the
   * tab shown. `openPage` is for a navigation, which opens the attempt's page
   * when it has none.
   */
  async targetOf(operation: EngineCall, options: OpenPage = {}): Promise<TabTarget> {
    const target = await this.requireSession().readyTarget(operation.screenId, options, operation.signal);
    target.checkpoint(operation.signal, 'tab setup')();
    return target;
  }

  /**
   * Runs `work` on the tab an operation reads or acts on, in the caller's
   * own turn when that is the tab shown: calls made together reach the page
   * in the order they were made.
   */
  onTab<T>(operation: EngineCall, work: (tab: TabTarget) => Promise<T>): Promise<T> {
    const { target, ready } = this.requireSession().resolved(operation.screenId);
    if (ready === undefined) return work(target);
    // The setup can outlast the operation: nothing reaches the page once its caller was told it failed.
    return ready.then(() => {
      target.checkpoint(operation.signal, 'tab setup')();
      return work(target);
    });
  }

  requirePage(): Page {
    const page = this.requireSession().current().page;
    if (page === null || page.isClosed()) throw invalidState(NO_PAGE_OPEN);
    return page;
  }

  requireContext(): BrowserContext {
    return this.requireSession().current().context;
  }

  /**
   * The downloads of a leased browser, read through its provider, when the
   * provider serves them; undefined for a local launch, a `connect`, or a
   * provider that does not, whose downloads Playwright saves as usual.
   */
  remoteDownloads(): LeaseDownloads | undefined {
    return this.worker.leases?.downloads(() => this.leaseInUse());
  }

  /** Why a download from a leased browser may never reach the runner, when its provider serves none. */
  unservedDownloads(): string | undefined {
    const provider = this.worker.settings.provider;
    if (provider === undefined || provider.downloads !== undefined) return undefined;
    return `browser provider "${provider.name}" serves no downloads, so a browser on another machine keeps the file on its own disk (BrowserProvider.downloads)`;
  }

  /** Creates the active page through the attempt's sole binding owner. */
  ensurePage(): Promise<Page> {
    return this.requireSession().ensurePage();
  }

  /** Sizes the open page, or the one the next navigation opens, for the rest of the attempt. */
  setViewport(size: { readonly width: number; readonly height: number }): Promise<void> {
    return this.requireSession().setViewport(size);
  }

  /** Emulates media features on the open page, or the one the next navigation opens, for the rest of the attempt. */
  emulateMedia(media: WebMedia): Promise<void> {
    return this.requireSession().emulateMedia(media);
  }

  /** Takes the attempt's browser offline or back online, for the rest of the attempt. */
  setOffline(offline: boolean): Promise<void> {
    return this.requireSession().setOffline(offline);
  }

  /**
   * The single entry of every operation: refuses a cancelled operation, races `fn` against the
   * operation signal so an abort mid-call surfaces as `CANCELLED` instead of
   * waiting out Playwright, bounds it by the operation's budget so a call a
   * hung page never answers is `OPERATION_TIMEOUT`, and translates raw errors at the contract
   * boundary. `translate` overrides the default translation for operations
   * with a documented retryable failure mode; `bound` is `test-code` for an
   * operation that runs the test's own code, which the deadline never cuts.
   */
  async guard<T>(
    operation: EngineCall,
    label: string,
    fn: (operation: EngineCall) => Promise<T>,
    translate: (cause: unknown, label: string) => Error = translatePwError,
    bound: OperationBound = 'deadline',
  ): Promise<T> {
    try {
      return this.session === undefined
        ? await withOperationDeadline(operation, label, (remaining) => fn({ ...operation, ...remaining() }), bound)
        : await this.session.run(operation, label, fn, bound);
    } catch (cause) {
      throw translate(cause, label);
    }
  }

  // --- steering: the session hooks ---

  /**
   * Resolve every caller's URL against the app and wait for
   * `domcontentloaded` unless `waitUntil` names another event on `screen.navigate`.
   */
  navigate(options: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const run = (current: EngineCall) => this.navigateTab(options, current);
    return operation.screenId === undefined || operation.screenId === FIRST_SCREEN ? this.mutate(operation, 'navigation', run) : run(operation);
  }

  /** Navigate inside the lifecycle queue when this call can open the first tab. */
  private async navigateTab({ url, options }: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const waitUntil = navigationEvent(options);
    const resolved = urlResolver(this.worker.app)(url);
    await this.acted(operation, this.guard(operation, 'navigation', (currentOperation) =>
      this.navigating(currentOperation, (page) => page.goto(resolved, { waitUntil, timeout: currentOperation.timeoutMs }), { openPage: true }),
    ));
  }

  back(operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'navigation', (currentOperation) =>
      this.navigating(currentOperation, (page) => traverseHistory(page, 'back', this.browserName, currentOperation)),
    ));
  }

  /**
   * Reads the engine and version of the browser the handle is connected to,
   * both asked of the driver: a browser attached over CDP was not launched
   * from `web({ browser })`, and its version is no package's.
   */
  browserIdentity(): { readonly name: BrowserName; readonly version: string } {
    const { browser } = this.requireSession().current();
    const name = browser.browserType().name();
    if (!isBrowserName(name)) {
      throw new EngineError('ENGINE_FAILURE', `the driver reported an unknown browser "${name}"`, { retryable: false });
    }
    return { name, version: browser.version() };
  }

  /**
   * Sets the viewport for the agent's `resize` verb, as `context.setViewport`
   * does, and shows the screen after it. The size is the attempt's, so a
   * call that names a background tab sizes that tab now and every other one
   * when it is next shown or named.
   */
  resize(size: ViewportSize, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'resize', async (currentOperation) => {
      await this.setViewport(size);
      if (currentOperation.signal.aborted) throw callAborted(currentOperation.signal, 'resize');
      if (operation.screenId !== undefined) await this.targetOf(currentOperation);
    }));
  }

  /**
   * Runs one navigation the engine itself makes, so the app log leaves it to
   * the step that asked for it. A navigation that fails after a test route
   * aborted its document request, or while the test holds the browser
   * offline, failed because of what the test did: an action failure, not an
   * engine fault. `operation` names the tab that navigates, or none for the
   * one shown, which `openPage` opens when no tab is open. The navigation
   * stays that page's whichever tab is shown while it runs.
   */
  async navigating(operation: EngineCall, work: (page: Page) => Promise<unknown>, options: OpenPage = {}): Promise<void> {
    const watch: NavigationWatch = {};
    let uncommitted: AttemptTab | undefined;
    const run = async ({ page, tab }: TabTarget): Promise<void> => {
      watch.page = page;
      if (options.openPage && tab.needsNavigation) uncommitted = tab;
      await work(page);
      if (uncommitted !== undefined) {
        operation.signal.throwIfAborted();
        uncommitted.needsNavigation = false;
        uncommitted = undefined;
      }
    };
    this.navigations.add(watch);
    try {
      await (options.openPage === true ? this.targetOf(operation, options).then(run) : this.onTab(operation, run));
    } catch (cause) {
      if (isClassified(cause) || isPwTimeout(cause)) throw cause;
      const reason = watch.url !== undefined
        ? `a route aborted the request for ${watch.url}`
        : this.session?.navigatedOffline() === true
          ? "the browser is offline (context.setNetwork('offline'))"
          : undefined;
      if (reason !== undefined) throw new TestError('ACTION_FAILED', `navigation failed: ${reason}: ${message(cause)}`, { cause });
      if (options.openPage === true) {
        const unreachable = unreachableReason(cause);
        if (unreachable !== undefined) throw new EngineError('APP_UNREACHABLE', unreachable, { retryable: false, cause });
      }
      throw cause;
    } finally {
      this.navigations.delete(watch);
      // Classify offline failures while the page is still live, then discard Chromium's pending error document.
      if (uncommitted !== undefined) await this.session?.closeTab(uncommitted).catch(() => undefined);
    }
  }

  /** Whether the engine has a navigation in flight on `page`. */
  private navigates(page: Page): boolean {
    for (const watch of this.navigations) if (watch.page === page) return true;
    return false;
  }

  /**
   * Records a request a test route is about to abort, when it loads the
   * document of a tab the engine is navigating. Never throws: the abort must follow.
   */
  noteRouteAbort(request: Request): void {
    if (this.navigations.size === 0 || !request.isNavigationRequest()) return;
    const frame = frameOf(request);
    if (frame === undefined) return;
    for (const watch of this.navigations) {
      if (watch.page?.mainFrame() === frame) watch.url ??= request.url();
    }
  }

  /** Resolves with what an action resolved with once the trace has the screen it left (`TraceFeed.screenAfterAction`); an action that failed leaves none. */
  async acted<T>(operation: EngineCall, work: Promise<T>): Promise<T> {
    const result = await work;
    await this.trace?.screenAfterAction(operation);
    return result;
  }

  private readonly lifecycle = new OperationQueue();

  /** Bound the wait, including queue admission, independently of a mutation already dispatched. */
  mutate(call: EngineCall, label: string, work: (current: EngineCall) => Promise<void>): Promise<void> {
    return withConnectionBudget(call, label, (remaining) =>
      this.lifecycle.run(() => work({ ...call, ...remaining() }), remaining().signal),
    );
  }

  /** Foreground the first tab or open the configured URL, replacing all tabs on restart. */
  openApp(options: AppOpenOptions | undefined, call: EngineCall): Promise<void> {
    return this.mutate(call, 'app.open', async (current) => {
      rejectUnknownOptions('app.open', options, ['restart']);
      const session = this.requireSession();
      const first = session.openTabs().find((tab) => session.isFirst(tab) && session.isOpen(tab));
      if (!options?.restart && first !== undefined && !first.needsNavigation) {
        if (first !== session.shownTab()) await this.guard(current, 'tab', () => session.showTab(first));
        return;
      }
      const url = this.worker.app.base?.href ?? urlResolver(this.worker.app)('');
      const deadline = new Deadline(current.timeoutMs);
      if (options?.restart) await this.closeTabs(current);
      // Chromium can still be committing its error document after goto rejects.
      else if (first?.needsNavigation) await this.guard(current, 'tab', () => session.closeTab(first));
      await this.navigateTab({ url }, { ...current, screenId: FIRST_SCREEN, timeoutMs: deadline.remaining() });
    });
  }

  /** Closes every tab and keeps the context, its storage, routes, and scripts with it: the next navigation opens a fresh first tab. */
  closeApp(operation: EngineCall): Promise<void> {
    return this.mutate(operation, 'close', (current) => this.closeTabs(current));
  }

  /** Close the tabs as part of a close or restart already in the queue. */
  private async closeTabs(operation: EngineCall): Promise<void> {
    return this.guard(operation, 'close', () => this.requireSession().closeTabs(), translatePwError, 'mutation');
  }

  /** Replaces the context with a clean one with no tab open, as `closeApp` leaves it; a persistent context cannot be replaced. */
  reset(operation: EngineCall): Promise<void> {
    if (isPersistent(this.worker.settings)) return Promise.reject(persistentContextLimit(this.worker.settings));
    return this.mutate(operation, 'state reset', (current) => this.replaceStorage(undefined, current));
  }

  /** Replace the context within the lifecycle turn that read and validated the storage. */
  replaceStorage(state: StorageState | undefined, operation: EngineCall): Promise<void> {
    return this.guard(operation, 'state replacement', (current) => this.requireSession().replace(state, current), translatePwError, 'mutation');
  }

  /**
   * Measures how much of a located or observed element is inside the
   * viewport with the page's `IntersectionObserver`, the check Playwright's
   * `toBeInViewport` makes, so scrolling and overflow ancestors and frames
   * clip it. An element with no box, or an empty one, is outside. It runs
   * in the page's own world, so an app that replaces `IntersectionObserver`
   * changes what it reads.
   */
  measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    return this.guard(operation, 'measure viewport intersection', (currentOperation) => this.readingTab(currentOperation, async (tab) => {
      const target = await tab.refs.lookup(ref);
      let element: ElementHandle;
      if (target.kind === 'element') {
        element = target.element;
      } else {
        // A strict locator that matches anything but one element no longer names the node it located.
        const handles = await target.locator.elementHandles();
        if (handles.length !== 1) {
          for (const handle of handles) void handle.dispose().catch(() => undefined);
          throw new EngineError('NODE_STALE', `node reference ${ref.id} no longer matches one element`, { retryable: true });
        }
        element = handles[0]!;
      }
      try {
        currentOperation.signal.throwIfAborted();
        const measured = await element.evaluate(measureViewportIntersection);
        if (measured === 'detached') throw new EngineError('NODE_STALE', 'node is detached; locate it again', { retryable: true });
        if (measured === 'unsupported') {
          throw new EngineError('UNSUPPORTED_CAPABILITY', 'the browser has no IntersectionObserver to measure the viewport with', {
            retryable: false,
          });
        }
        return measured;
      } finally {
        if (target.kind === 'locator') void element.dispose().catch(() => undefined);
      }
    }), navigationStaleOr);
  }

  // --- location tier ---

  /**
   * Resolves one expression to every node it currently matches, fully read,
   * in one in-page round trip. A `displayValue` query is filtered here by the
   * value each element reported, so no per-node calls are needed; any
   * `first`/`last`/`nth` on such a query then selects among those matches, and
   * a filter placed after a position is checked on the selected element. A
   * `visible` query drops the candidates whose hidden state the same read
   * reported before either of those, so a position is among shown matches.
   */
  locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    return this.guard(
      operation,
      'locate',
      (currentOperation) => this.readingTab(currentOperation, async (tab) => {
        const probe = frameProbe(expression);
        if (probe !== undefined) {
          if (probe.path.some((selector) => selector.includes(' >>> '))) return [];
          return await withObservedFrame(tab, this.worker.app.site, probe.id, probe.selectors, async (target, frames) => {
            const hidden = await Promise.all(frames.map((frame) => frame.evaluate(readSemanticsFunction<{ kind: 'hidden' }>, {
              testIdAttribute: this.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'hidden' as const },
            })));
            const geometry = await this.frameGeometry(frames, hidden.some(Boolean));
            const matches = await this.locateNow(tab, probe.source, currentOperation, { target, ...geometry });
            return matches.map((node) => ({ ...node, framePath: probe.path }));
          }) ?? [];
        }
        try {
          return await this.locateNow(tab, expression, currentOperation);
        } catch (cause) {
          throw (await pageScriptFailure(frameScope(tab.page, expression), cause, 'locate', currentOperation.timeoutMs)) ?? cause;
        }
      }),
      staleOr,
    );
  }

  /**
   * Runs a read of the tab the operation is on. A tab the app closes under
   * the read makes it stale, as a navigation does: nothing was dispatched,
   * and the read repeats on the tab shown next, or fails there for a tab the
   * operation named.
   */
  private readingTab<T>(operation: EngineCall, read: (tab: TabTarget) => Promise<T>): Promise<T> {
    return this.onTab(operation, async (tab) => {
      try {
        return await read(tab);
      } catch (cause) {
        if (tab.closed()) throw new EngineError('NODE_STALE', 'the tab closed while it was read', { retryable: true, cause });
        throw cause;
      }
    });
  }

  /** The body of `locate`, inside its guard. */
  private async locateNow(
    tab: TabTarget,
    expression: LocatorExpression,
    currentOperation: EngineCall,
    observed?: { target: ElementHandle<Element>; box: LocatedFrame; hidden: boolean },
  ): Promise<readonly SemanticNode[]> {
    const { refs, page } = tab;
    const frame = observed ?? await this.frameOf(page, expression);
    const projected = projectExpression(page, expression, { testIdAttribute: this.testIdAttribute, frameHidden: frame.hidden });
    const { displayValue, name, steps } = projected;
    // Every match is read by the `e2e-read` selector engine in the task that finds it, so a
    // page that replaces it a frame later cannot detach it before the read. A
    // predicate-filtered match is one element among many candidates (every input with a
    // value, every control the label engine kept). Re-resolving it by position at action
    // time would act on a neighbor whenever the page inserted or removed an element in
    // between, so such matches are pinned to the handles of the elements the query returned,
    // and their reads are taken back from those very handles: what was read and what is
    // acted on are one set of elements by construction.
    const read = readSelector({ testIdAttribute: this.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR });
    const reading = projected.locator.locator(read.selector);
    const handles = observed !== undefined
      ? await probeMatches(observed.target, reading)
      : displayValue !== null || name !== null
        ? ((await reading.elementHandles()) as ElementHandle<Element>[])
        : null;
    /** Disposes every handle this locate took, on the paths that hand none of them out. */
    const releaseHandles = (): void => {
      for (const handle of handles ?? []) void handle.dispose().catch(() => undefined);
    };
    const first = handles?.[0];
    const taken =
      handles === null
        ? await reading.evaluateAll(takeReadsFunction, { token: read.token })
        : first === undefined
          ? []
          : await first.evaluate(takeReadsFunction, { token: read.token, elements: handles });
    const reads = taken
      .filter((raw) => raw !== null)
      .map((raw) => (frame.hidden ? { ...raw, states: { ...raw.states, hidden: true } } : raw));
    if (reads.length !== taken.length) {
      releaseHandles();
      throw new TestError(
        'INVALID_LOCATOR',
        'a selector that captures with * (*css=article >> text=Hello) is not supported: use filter({ has }) instead',
      );
    }
    const candidates = reads.flatMap((raw, index) => (projected.visible && raw.states.hidden ? [] : [{ raw, index }]));
    // An exact label query matches any of the control's labels as the engine's reader names
    // them, so text a label marks aria-hidden (a required-field marker) never hides a field,
    // and an aria-label override or a second label does not either.
    const predicate =
      displayValue !== null
        ? (raw: RawNodeData) => matchesText(raw.value ?? '', displayValue)
        : name !== null
          ? (raw: RawNodeData) =>
              raw.labels !== null && raw.labels.some((label) => matchesText(label, name))
          : null;
    const matches =
      predicate === null
        ? candidates
        : await applyPostSteps(
            candidates.filter(({ raw }) => predicate(raw)),
            steps,
            // A filter after a position runs on that one element alone.
            async ({ index }, options) => {
              const filtered = projected.locator.nth(index).filter(options);
              if (observed === undefined) return (await filtered.count()) > 0;
              const hits = await probeMatches(observed.target, filtered);
              try {
                return hits.length === 1 && await hits[0]!.evaluate((hit, selected) => hit === selected, handles![index]!);
              } finally {
                for (const hit of hits) void hit.dispose().catch(() => undefined);
              }
            },
          );
    if (observed !== undefined && handles !== null && matches.length > 0) {
      const elements = matches.map(({ index }) => handles[index]!);
      const found = await observed.target.evaluate((target, hits) => hits.includes(target), elements).catch((cause: unknown) => {
        releaseHandles();
        throw cause;
      });
      if (!found) {
        releaseHandles();
        return [];
      }
    }
    if (currentOperation.signal.aborted) {
      releaseHandles();
      throw callAborted(currentOperation.signal, 'locate');
    }
    try { tab.check(); } catch (cause) {
      releaseHandles();
      throw cause;
    }
    if (handles !== null) {
      // Only the matches keep their handles; the rest would otherwise live until the page goes.
      const kept = new Set(matches.map(({ index }) => index));
      for (const [index, handle] of handles.entries()) {
        if (!kept.has(index)) void handle.dispose().catch(() => undefined);
      }
    }
    return matches.map(({ raw, index }) => {
      const pinned = handles?.[index];
      // A single match keeps the strict locator, so a ref that turns
      // ambiguous between locate and perform is stale instead of acting
      // on whichever element is first.
      const locator = reads.length === 1 ? projected.locator : projected.locator.nth(index);
      const id = refs.storeLocated(
        pinned === undefined ? { kind: 'locator', locator } : { kind: 'element', element: pinned },
      );
      const { scale } = frame;
      const drawn = scale === undefined ? raw : { ...raw, rect: raw.rect === null ? null : scaleRect(raw.rect, scale), origin: raw.origin === null ? null : { x: raw.origin.x * scale.x, y: raw.origin.y * scale.y } };
      return locatedNode({ id, revision: '' }, drawn, frame.box);
    });
  }

  /**
   * One action on a located or observed node. A `swipe` on the observation
   * root sends a wheel event at the viewport's center sized by the scroll
   * container under it, needing only the page. `scrollTo` on the root also
   * needs only the page, scrolling the page or the container under the
   * viewport's center. Every other action on the root acts on the document
   * element the root stands for.
   */
  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(
      operation,
      action.kind,
      (currentOperation) => this.onTab(currentOperation, async (tab) => {
        const { refs, page } = tab;
        if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) {
          tab.requireObservation();
          const viewport = await currentViewport(page);
          return performPointSwipe(page, { x: viewport.width / 2, y: viewport.height / 2 }, action.direction, action.distance, currentOperation.signal);
        }
        if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) {
          tab.requireObservation();
          return scrollToEdge(page, undefined, action.edge, currentOperation);
        }
        const character = action.kind === 'press' ? requireCharacterPress(action.key, this.browserName) : undefined;
        const target = await refs.lookup(ref);
        currentOperation.signal.throwIfAborted();
        try {
          if (character === undefined) await dispatchLocatorAction(target, action, currentOperation, (other) => refs.lookup(other));
          else await pressCharacterOn(target, page, character, currentOperation, tab.checkpoint(currentOperation.signal, action.kind));
        } catch (cause) {
          // The input went out and its own tab closed: closing was what it did.
          if (dispatchedInput(cause) && tab.closed()) return;
          throw cause;
        }
      }),
      (cause) => classifyActionError(cause, action),
    ));
  }

  /** One pointer action at a viewport point in CSS pixels, with nothing resolved behind it; see `dispatchPointerAction`. */
  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, `${action.kind} at point`, (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      return dispatchPointerAction(tab.page, point, action, currentOperation.signal);
    }), classifyInputError));
  }

  /**
   * Types into whatever holds focus. Keystrokes into a document body are
   * accepted by the browser and lost, so the focused element is checked for
   * editability first and the call refuses rather than "typing" into nothing.
   * `replace` clears with select-all and delete: the only locator-free clear,
   * scoped by the browser to the whole editing host, so it is opt-in.
   */
  private typeText({ text, replace }: EngineTypeOptions, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'keyboard.type', (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      const checkpoint = tab.checkpoint(currentOperation.signal, 'keyboard.type');
      const { page } = tab;
      await this.requireEditableFocus(page);
      checkpoint();
      if (replace === true) {
        await page.keyboard.press('ControlOrMeta+A');
        checkpoint();
        await page.keyboard.press('Delete');
        checkpoint();
      }
      await page.keyboard.type(text);
    }), classifyInputError));
  }

  /** Sends one key, its modifiers held, to whatever holds focus, in the contract's key grammar Playwright shares. */
  private pressKey({ key: name, modifiers = [] }: EnginePressOptions, operation: EngineCall): Promise<void> {
    const key = [...modifiers, name].join('+');
    return this.acted(operation, this.guard(operation, 'keyboard.press', (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      const character = requireCharacterPress(key, this.browserName);
      const { page } = tab;
      return character === undefined ? page.keyboard.press(key) : pressCharacter(page, character, tab.checkpoint(currentOperation.signal, 'keyboard.press'));
    }), classifyInputError));
  }

  /**
   * Refuses focused typing when nothing that takes keystrokes has focus, in
   * any frame of the page. Text fields and contenteditable hosts take them;
   * so does any other focusable element the app made focusable (a canvas, a
   * widget with a tabindex and its own key handling), because focusing it is
   * how the app opted into keys. Focus on the body, a button, a link, a
   * select, or a non-text input means the keystrokes would be discarded.
   */
  private async requireEditableFocus(page: Page): Promise<void> {
    const editable = await Promise.all(
      page.frames().map((frame) =>
        frame
          .evaluate((key) => {
            const recorded: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for(key));
            let active = document.activeElement;
            while (active !== null) {
              const root = active.shadowRoot ?? recorded?.get(active);
              const leaf = root?.activeElement;
              if (leaf === undefined || leaf === null) break;
              active = leaf;
            }
            if (active === null || active === document.body || active === document.documentElement) return false;
            if (active instanceof HTMLInputElement) {
              return !active.disabled && !active.readOnly && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color'].includes(active.type);
            }
            if (active instanceof HTMLTextAreaElement) return !active.disabled && !active.readOnly;
            if (active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement ||
                active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement) {
              return false;
            }
            return true;
          }, CLOSED_SHADOW_ROOTS_KEY)
          .catch(() => false),
      ),
    );
    if (!editable.some(Boolean)) {
      throw new EngineError(
        'NOT_ACTIONABLE',
        'nothing that takes keystrokes has focus: the typed text would reach no field. Tap the field first, or type into a listed input by id.',
        { retryable: false },
      );
    }
  }

  /**
   * Checks that every frame selector along the expression matches exactly one
   * element, each counted inside the frame before it, the way `project` walks
   * the same chain; a frame-scoped `count` is 0 until that frame's document
   * has loaded, which is what makes `FRAME_NOT_FOUND` worth retrying. Returns
   * the innermost frame's content box in the top-level viewport, where its
   * document's viewport starts, with the box of every frame around it, each
   * of which clips what shows of the ones inside (undefined for an expression
   * in the main document, null for a frame with no box, or one a transform on
   * a frame of the chain turns or mirrors, which draws it elsewhere), the
   * scale the frames of the chain draw its document at, and
   * whether a frame along the chain is hidden: a frame element's own `hidden`
   * state, read in the document around it, so a cross-origin frame reads too.
   * Every node in a hidden frame is hidden, and so are the frames under it.
   */
  private async frameOf(page: Page, expression: LocatorExpression): Promise<{ box: LocatedFrame; scale?: FrameScale; hidden: boolean }> {
    let scope: Page | FrameLocator = page;
    const elements: Locator[] = [];
    let hidden = false;
    for (const selector of frameSelectors(expression)) {
      let count: number;
      try {
        count = await scope.locator(selector).count();
        if (count === 1 && !hidden) hidden = (await scope.locator(selector).locator(SHOWN_SELECTOR).count()) === 0;
      } catch (cause) {
        throw translatePwError(cause, 'frame resolution');
      }
      if (count === 0) {
        throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${selector}`, {
          retryable: true,
        });
      }
      if (count > 1) {
        throw new EngineError('FRAME_AMBIGUOUS', `${count} frames match ${selector}`, {
          retryable: false,
        });
      }
      elements.push(scope.locator(selector));
      scope = scope.frameLocator(selector);
    }
    return this.frameGeometry(elements, hidden);
  }

  /** Clip the inner viewport to each enclosing frame, including pinned probe frames. */
  private async frameGeometry(elements: readonly MeasurableFrame[], hidden: boolean): Promise<{ box: LocatedFrame; hidden: boolean }> {
    if (elements.length === 0) return { box: undefined, hidden };
    try {
      // Each frame is placed from its box in its own document, carried into the top viewport by the frames above it:
      // Playwright adds an out-of-process frame's position to the boxes in it unscaled, so a frame a scaled frame of
      // another site holds would land as if that frame were drawn at its laid-out size.
      let scale: FrameScale = { x: 1, y: 1 };
      let origin = { x: 0, y: 0 };
      const boxes: FrameBox[] = [];
      for (const each of elements) {
        // A frame with no box shows nothing of the frames inside it.
        if ((await each.boundingBox()) === null) return { box: null, hidden };
        const handle = await each.elementHandle();
        try {
          const own = await frameScale(handle);
          if (own === null) return { box: null, hidden };
          const local = await handle.evaluate((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return { x, y, width, height };
          });
          const border = { x: origin.x + local.x * scale.x, y: origin.y + local.y * scale.y, width: local.width * scale.x, height: local.height * scale.y };
          scale = { x: scale.x * own.x, y: scale.y * own.y };
          const inset = scaleRect(await handle.evaluate(readSemanticsFunction<{ kind: 'frameInset' }>, {
            testIdAttribute: this.testIdAttribute,
            secureFieldSelector: SECURE_FIELD_SELECTOR,
            mode: { kind: 'frameInset' as const },
          }), scale);
          origin = { x: border.x + inset.x, y: border.y + inset.y };
          boxes.push({ border, inset });
        } finally {
          await handle.dispose();
        }
      }
      const innermost = boxes.at(-1);
      if (innermost === undefined) return { box: undefined, hidden };
      return { box: { ...innermost, ancestors: boxes.slice(0, -1) }, scale, hidden };
    } catch (cause) {
      throw translatePwError(cause, 'frame resolution');
    }
  }

  // --- artifacts ---

  /** Redacted at the source: secure fields in every frame are masked, and the caret is hidden without editing styles, as in observation pixels. The viewport, or the page region `options` asks for. */
  private screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    return this.guard(operation, 'screenshot', (currentOperation) => this.onTab(currentOperation, ({ page }) => {
      // The masks are resolved in the document showing when the capture
      // starts. A capture that fails while the page replaces that document
      // is taken of the replacing one, masked by the same rule, within the
      // step's own deadline.
      return readThroughNavigation(page, currentOperation, 'screenshot', async (deadline) => {
        try {
          const masks = await secureFieldMasks(page);
          const png = await withHiddenCaret(page, () => page.screenshot({
            timeout: Math.max(1, deadline.remaining()),
            caret: 'initial',
            ...regionOptions(options),
            ...maskOptions(masks),
          }));
          return new Blob([new Uint8Array(png)], { type: 'image/png' });
        } catch (cause) {
          throw clipOutsidePage(cause, options) ?? cause;
        }
      });
    }));
  }

  // --- observation ---

  /**
   * Captures one atomic semantic observation. Secure fields are masked in the
   * page before the tree leaves the engine, and every node stays reachable
   * through its document's element list until the next observation replaces
   * the generation; an action makes the node's handle on first use.
   *
   * With `options.pixels`, masked viewport pixels are captured alongside the
   * tree rather than after it, so the image and the node geometry describe the
   * page as closely in time as two engine calls can.
   */
  observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    // A capture that lost its document to a navigation reads as a stale node:
    // nothing was dispatched, so the runner re-observes the new document
    // within the same deadline instead of failing the call.
    return this.guard(
      operation,
      'observe',
      (currentOperation) => this.readingTab(currentOperation, (tab) => tab.observeInTurn(currentOperation, (turn) => this.captureInTurn(tab, turn, options))),
      navigationStaleOr,
    );
  }

  /** One observation that holds its tab's turn: captured privately, then published only into the tab and connection that requested it. */
  private async captureInTurn(
    tab: TabTarget,
    operation: EngineCall,
    options: EngineObserveOptions | undefined,
  ): Promise<EngineSnapshot> {
    const { refs, page } = tab;
    const capture = refs.beginCapture();
    const captured = await captureObservation(page, refs, {
      testIdAttribute: this.testIdAttribute,
      site: this.worker.app.site,
      base64Transfer: prefersBase64Transfer(this.browserName),
      deviceScaleFactor: this.captureDeviceScaleFactor,
    }, operation, options);
    const { snapshot, generation } = captured;
    try {
      if (operation.signal.aborted) throw callAborted(operation.signal, 'observe');
      tab.check();
      refs.publish(capture, captured);
      tab.observed();
      return withScreens(snapshot, this.requireSession(), tab.tab);
    } catch (cause) {
      RefRegistry.dispose(generation);
      throw cause;
    }
  }
}

/** The page or frame an expression's frame selectors lead to, unresolved. */
function frameScope(page: Page, expression: LocatorExpression): Page | FrameLocator {
  let scope: Page | FrameLocator = page;
  for (const selector of frameSelectors(expression)) scope = scope.frameLocator(selector);
  return scope;
}

/** The snapshot with the open tabs, two or more, and the place of the one observed, read off the session: no tab's page is asked anything. */
function withScreens(snapshot: EngineSnapshot, session: AttemptSession, observed: AttemptTab): EngineSnapshot {
  const open = session.openTabs().filter((tab) => session.isOpen(tab));
  const active = open.indexOf(observed);
  return open.length >= 2 && active >= 0 ? { ...snapshot, screens: { count: open.length, active } } : snapshot;
}

/** The frame a request belongs to; undefined for a popup's first navigation, which Playwright issues before the popup's frame exists. */
function frameOf(request: Request): Frame | undefined {
  try {
    return request.frame();
  } catch {
    return undefined;
  }
}
