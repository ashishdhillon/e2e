/**
 * The Electron surface of one handle: one app, launched by `app.open()` with
 * an empty user-data directory of the handle's own, its windows read by the
 * in-page reader the web engines use, carried over the DevTools protocol, and
 * driven with trusted input events. Each handle owns its own app process and
 * user-data directory, so a second context shares nothing
 * with the first. Everything here goes through the engine contract of
 * `@e2e-dev/core/engine` and the DevTools protocol itself: the engine starts
 * the binary and speaks the protocol with no library between.
 *
 * The state has two lifetimes, each in a module of its own: the handle's (its
 * user-data directory and scratch files), and the running app's (`AppProcess`
 * and `Windows`).
 */

import { mkdirSync, mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { callAborted, ConfigurationError, Deadline, EngineError, isTimeoutReason, parseKey, pollCondition, raceAbort, sleep, TestError, waitDeadline, withTimeout } from '@e2e-dev/core/engine';
import type {
  EngineCall,
  EngineDisposeOptions,
  EngineEvent,
  EngineObserveOptions,
  EngineScreenList,
  EngineScreenshotOptions,
  EngineSnapshot,
  LocatorAction,
  LocatorExpression,
  NodeRef,
  PointerAction,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  VideoSegment,
} from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, pressKey, swipeWindow, typeText, type ActionContext } from './actions.ts';
import { AppProcess, DISCARD_CLOSE_MS, RESTART_CLOSE_MS, type AppDownload, type AppEvents, type LaunchExtra } from './app-process.ts';
import { answerWithin, Budget, withBudget } from './budget.ts';
import { screenshotBytes, withPixels } from './capture.ts';
import { desktopDriver, driverCall, requireAccessibility, type DesktopDriver } from './desktop-driver.ts';
import { DevTools } from './devtools.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import type { ElectronMainModule, ElectronMenuItem } from './fixtures.ts';
import { closedWindow, invalidState, notActionable } from './errors.ts';
import { checkJsonArgument, EvaluateError, functionSource } from './evaluate.ts';
import { ensureFfmpeg } from './ffmpeg.ts';
import { outsideApp } from './file-bound.ts';
import { menuItems, pressMenuPath } from './menu.ts';
import { nativeCombo } from './native-keys.ts';
import { locateIn, readWindow, snapshotOf, type ReadContext, type WindowRead } from './locate.ts';
import { checkLaunchOptions, type ElectronAppDeclaration, type ResolvedElectronOptions } from './options.ts';
import { retryWhileCommitting } from './page.ts';
import { Recorder } from './video.ts';
import { closedScreen, ROOT_ID, Windows, type AppWindow } from './windows.ts';

/** Input that waits for a move or wheel event to reach the page on a frame. A click sends its press and release alongside the move. */
const FRAME_INPUT = new Set(['mouse.move', 'mouse.wheel', 'hover', 'longPress', 'dragTo', 'swipe', 'swipeTo']);

/** Touch input that waits for frames (`checkStable` or `nextFrame` after lifting). */
const TOUCH_FRAME_INPUT = new Set(['tap', 'doubleTap', 'multiTap', 'check', 'uncheck', 'setInputFiles', 'setInputFilePayloads']);

/** How long a read waits for a crashed window to load again. */
const CRASH_RELOAD_WAIT_MS = 2_000;

/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;

/** How long a window gets to say its document's title. */
const TITLE_MS = 1_000;
/** Give the last listing of a screen wait time to name the open windows in its diagnostic. */
const TITLE_FLOOR_MS = 100;

const NO_EXTRA: LaunchExtra = { args: [], env: {} };

/** The desktop engine's native driver, with the permission it needs to read and drive another app. */
function nativeDriver(what: string): DesktopDriver {
  const driver = desktopDriver(what);
  requireAccessibility(driver, what);
  return driver;
}

function crashed(): Error {
  return invalidState('the window\'s renderer crashed: reload it from the main process with app.evaluate, or restart the app');
}

/** What one handle is opened with: the app, binary and event listeners. */
export interface SurfaceSetup {
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  readonly app: ElectronAppDeclaration;
  /** The Electron binary, or a packaged app's, the runtime resolved. */
  readonly executable: string;
  /** The run's environment, of which the app gets only a few variables. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The handle keeps a trace: the screens a locate matched against and an action left go to `onEvent`. */
  readonly traced?: boolean;
  readonly onEvent?: (event: EngineEvent) => void;
  /** The installed Electron's version, for `info` before the app first launched. */
  readonly installed?: string;
  /** Told once the handle is disposed, so the runtime can release it. */
  readonly released?: () => void;
}

/** A download `context.waitForDownload` saw finish. */
export interface FinishedDownload {
  /** Where the app saved it, in the handle's user-data directory unless the app chose another place. */
  readonly path: string;
  readonly suggestedFilename: string;
}

export class ElectronSurface {
  private readonly userDataDir: string;
  /** Where the handle's recordings and download copies are written, kept until the handle is disposed. */
  private scratchDir: string | undefined;
  /** Downloads copied into the scratch directory, which names each copy. */
  private downloads = 0;
  private recorder: Recorder | undefined;
  /** Recordings started on this handle, for their file names. */
  private recordings = 0;
  /** The versions the last launch reported, for `info`. */
  private versions: Readonly<Record<string, string>> | undefined;
  private disposed: Promise<void> | undefined;
  private readonly devtools = new DevTools();
  private readonly windowList = new Windows();
  private readonly dialogs: DialogRouter;
  private readonly app: AppProcess;
  private readonly events: AppEvents;

  constructor(
    private readonly options: ResolvedElectronOptions,
    private readonly setup: SurfaceSetup,
  ) {
    this.dialogs = new DialogRouter((error) => this.emit({ type: 'error', error }));
    this.app = new AppProcess(options, this.windowList, this.dialogs);
    this.windowList.onShown = (window) => this.recorder?.follow(window?.page);
    this.events = {
      log: (event) => this.emit(event),
      navigated: (url) => this.emit({ type: 'navigation', line: url }),
      versions: (facts) => {
        this.versions = facts;
      },
    };
    // The app's data lives here for the whole handle: `app.open({ restart: true })` keeps it, `context.storage.clear()` empties it.
    this.userDataDir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-'));
  }

  /** Hands one event to the handle's listener; a listener that throws never fails what the app was doing. */
  private emit(event: EngineEvent): void {
    try {
      this.setup.onEvent?.(event);
    } catch {
      // The listener is a reader.
    }
  }

  /** A directory of the handle's own for the recordings core copies into the attempt. */
  private scratch(): string {
    this.scratchDir ??= mkdtempSync(path.join(tmpdir(), 'e2e-electron-artifacts-'));
    return this.scratchDir;
  }

  /** Quits the app and removes everything the handle wrote. Idempotent. */
  dispose(_options: EngineDisposeOptions): Promise<void> {
    this.disposed ??= this.end();
    return this.disposed;
  }

  private async end(): Promise<void> {
    try {
      const uncollected = this.recorder;
      this.recorder = undefined;
      await uncollected?.abandon().catch(() => undefined);
      await this.app.lifecycle.run(() => this.app.quit({ timeoutMs: DISCARD_CLOSE_MS }, DISCARD_CLOSE_MS));
    } finally {
      // Retried: Chromium's helper processes can still be closing their files in it.
      rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (this.scratchDir !== undefined) rmSync(this.scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.setup.released?.();
    }
  }

  /** Waits for the dialog handlers running now, within the call's budget: what they fail with goes out as `error` events. Never throws. */
  async flush(call: EngineCall): Promise<void> {
    await answerWithin(this.dialogs.settled(), call.timeoutMs);
  }

  /** Facts about what the handle runs on: the versions of its last launch, else the installed binary's. */
  info(): Readonly<Record<string, string>> {
    if (this.versions !== undefined) return this.versions;
    const { installed } = this.setup;
    return installed === undefined ? {} : { electron: installed };
  }

  // --- the app ---

  /** Apply overrides to this launch only. */
  async openApp(options: unknown, operation: EngineCall): Promise<void> {
    const { restart, extra } = checkLaunchOptions(options, this.root);
    const budget = new Budget(operation, 'app.open');
    return await this.app.lifecycle.run(async () => {
      budget.check();
      if (!restart) await budget.run(() => this.app.waitForPendingExit(budget));
      if (this.app.running && !restart) {
        if (extra !== undefined) throw new TestError('INVALID_ARGUMENT', 'the app is already running; pass { restart: true } or call app.close() first');
        return;
      }
      if (restart) await this.app.quit(operation, RESTART_CLOSE_MS);
      await this.launch(operation, budget, extra ?? NO_EXTRA);
    }, operation.signal);
  }

  /** `app.close()`: quits the app and preserves its data for the next launch. */
  async closeApp(operation: EngineCall): Promise<void> {
    const budget = new Budget(operation, 'app.close');
    return await this.app.lifecycle.run(async () => {
      budget.check();
      await this.app.quit(operation, RESTART_CLOSE_MS);
    }, operation.signal);
  }

  /** `storage.clear()`: quits the app and empties its data, leaving it closed for the next `app.open()`. */
  async reset(operation: EngineCall): Promise<void> {
    const budget = new Budget(operation, 'context.storage.clear');
    budget.check();
    return await this.app.lifecycle.run(async () => {
      budget.check();
      await this.app.quit(operation, DISCARD_CLOSE_MS);
      // A quit that took the rest of the time leaves the app's data as it was.
      budget.check();
      // A disposed handle already deleted it: emptying it again would bring it back.
      this.checkOpen();
      rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      // As private as mkdtemp made it: the app's data is no other local user's to list.
      mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
    }, operation.signal);
  }

  /** `app.userDataDir`: the handle's own directory, there before the app is launched so a test can put data in it. */
  dataDirectory(): string {
    return this.userDataDir;
  }

  /** The project root, which a test's relative paths resolve against. */
  get root(): string {
    return this.setup.projectRoot;
  }

  private checkOpen(): void {
    if (this.disposed !== undefined) throw invalidState('the context has closed');
  }

  private async launch(operation: EngineCall, budget: Budget, extra: LaunchExtra): Promise<void> {
    this.checkOpen();
    const { executable, projectRoot, app, env } = this.setup;
    await this.app.launch({ executable, projectRoot, app, env, userDataDir: this.userDataDir, events: this.events, extra }, operation, budget);
    await this.recorder?.snap();
  }

  // --- reading ---

  private readContext(): ReadContext {
    return { testIdAttribute: this.options.testIdAttribute };
  }

  /**
   * Reads the window an operation goes to: the one `screen` names, else the
   * shown one. A window can close between being picked and being read, before
   * its close event arrives: it is discarded and, for the shown window, the
   * one shown in its place is read; a named window is never swapped for
   * another, so its closing fails the read. A window whose renderer crashed
   * answers nothing: the read waits, until `deadline`, for the app to load it
   * again, then says it crashed. Undefined when no window is open.
   */
  private async readTarget(screen: string | undefined, deadline: Deadline): Promise<WindowRead | undefined> {
    return await this.inTarget(screen, deadline, (window) => readWindow(this.devtools, window, 'tree', this.readContext()));
  }

  /** Runs one read of the window an operation goes to, as `readTarget` describes. */
  private async inTarget<T>(screen: string | undefined, deadline: Deadline, read: (window: AppWindow) => Promise<T>): Promise<T | undefined> {
    let named: AppWindow | undefined;
    for (;;) {
      const where = this.windowList.resolve(screen);
      if (where.kind === 'none') return undefined;
      if (where.kind === 'closed') throw closedScreen(where.screen);
      const { window } = where;
      // The first window closed and another became first while this read ran: not the window the read began on.
      if (named !== undefined && window !== named) throw new TestError('ACTION_FAILED', 'the window closed while it was read');
      if (screen !== undefined) named = window;
      if (this.windowList.isCrashed(window)) {
        const { page } = window;
        let stopListening: () => void = () => undefined;
        const loadedOrClosed = new Promise<void>((resolve) => {
          const stops = [page.on('load', resolve), page.on('close', resolve)];
          stopListening = () => stops.forEach((stop) => stop());
        });
        await answerWithin(loadedOrClosed, deadline.remaining());
        stopListening();
        // A crashed window that closed leaves the one shown in its place to read.
        if (page.isClosed()) continue;
        if (this.windowList.isCrashed(window)) throw crashed();
      }
      // A read the renderer's crash leaves pending would never settle: the crash ends it, and the next pass waits.
      let stopWaiting: () => void = () => undefined;
      const crash = new Promise<'crashed'>((resolve) => {
        stopWaiting = window.page.on('crash', () => resolve('crashed'));
      });
      try {
        const raw = await Promise.race([read(window), crash]);
        if (raw !== 'crashed') return raw;
      } catch (cause) {
        if (!this.closedUnder(window, cause)) throw cause;
      } finally {
        stopWaiting();
      }
    }
  }

  /**
   * Whether work on a window failed because the window closed, which can
   * happen before its close event arrives. It is forgotten here, so the
   * caller goes on with the window shown in its place.
   */
  private closedUnder(window: AppWindow, cause: unknown): boolean {
    if (!window.page.isClosed() && !closedWindow(cause)) return false;
    this.windowList.discard(window.page);
    return true;
  }

  async observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    if (!this.app.running) throw this.app.notRunning();
    return await withBudget(operation, 'observe', async () => {
      // An observation (the agent's, failure evidence) never waits on a crashed window.
      const raw = await this.readTarget(operation.screenId, new Deadline(0));
      if (raw === undefined) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } };
      // An observation goes to a model, a report, or a file: never of a local file the app's own pages are not.
      const left = this.leftApp(raw.window);
      if (left !== undefined) throw new ConfigurationError('POLICY_DENIED', left);
      const snapshot = snapshotOf(raw, this.windowList.open());
      return options.pixels === true
        ? await withPixels(this.devtools, raw, snapshot, {
          fullPage: options.fullPage === true,
          ...(options.scale === undefined ? {} : { scale: options.scale }),
        })
        : snapshot;
    });
  }

  async locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    // An app that is not running has nothing to find, ever: say so rather than let the locator wait out its timeout.
    if (!this.app.running) throw this.app.notRunning();
    return await withBudget(operation, 'locate', async (budget) => {
      // A crashed window is waited on briefly, for a reload already under way; every read waiting the whole timeout
      // would make each step of a test whose app crashed take it.
      const traced = this.setup.traced === true;
      const located = await this.inTarget(operation.screenId, new Deadline(Math.min(CRASH_RELOAD_WAIT_MS, budget.waits.remaining())), (window) =>
        locateIn(this.devtools, window, expression, this.readContext(), traced),
      );
      if (located === undefined) return [];
      if (traced && located.screen !== undefined && this.leftApp(located.screen.window) === undefined) this.emit({ type: 'snapshot', snapshot: snapshotOf(located.screen, this.windowList.open()) });
      return located.nodes;
    });
  }

  /**
   * Hands the trace the screen an action left, as `locate` hands it the one
   * it matched against: bounded to a second, and never failing the action.
   */
  private async traceScreen(screen: string | undefined): Promise<void> {
    if (this.setup.traced !== true) return;
    try {
      const raw = await answerWithin(this.readTarget(screen, new Deadline(0)), TRACE_READ_MS);
      if (raw !== undefined && this.leftApp(raw.window) === undefined) this.emit({ type: 'snapshot', snapshot: snapshotOf(raw, this.windowList.open()) });
    } catch {
      // The trace is evidence; a read that fails never fails the step.
    }
  }

  // --- acting ---

  private actions(operation: EngineCall): ActionContext {
    return {
      devtools: this.devtools,
      windows: this.windowList,
      projectRoot: this.setup.projectRoot,
      screen: operation.screenId,
      touchscreen: this.options.touchscreen,
    };
  }

  /** Why the window is not one to observe, trace, or capture: it shows a local file outside the app's directory. */
  private leftApp(window: AppWindow): string | undefined {
    return outsideApp(window.page.url(), this.app.appDirectory);
  }

  /**
   * The window an operation's input goes to: the one it names, else the shown
   * one. `INVALID_STATE` while the app is not running or has no open window,
   * and `ACTION_FAILED` for a window the operation names that has closed.
   */
  private requireWindow(operation: EngineCall): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    const where = this.windowList.resolve(operation.screenId);
    if (where.kind === 'none') throw invalidState('the app has no open window');
    if (where.kind === 'closed') throw closedScreen(where.screen);
    if (where.window.page.touchEmulationError !== undefined) throw where.window.page.touchEmulationError;
    return where.window;
  }

  /**
   * Every action goes through here: its input within the operation's budget,
   * then time for the UI to settle when an agent acts (it reads the screen
   * right after; a test's own steps verify with `expect`), then the screen
   * it left for the trace.
   */
  private async act(operation: EngineCall, label: string, window: AppWindow, input: (budget: Budget) => Promise<void>): Promise<void> {
    const { page } = window;
    let release: (() => void) | undefined;
    try {
      await withBudget(operation, label, (budget) => page.exclusive(async () => {
        // Hidden X11 windows can go a second between frames. Wake only this window for the gesture.
        const needsFrames = FRAME_INPUT.has(label) || (this.options.touchscreen && TOUCH_FRAME_INPUT.has(label));
        if (process.platform === 'linux' && needsFrames && !(await this.app.windowVisible(page))) {
          budget.check();
          release = page.keepDrawing();
        }
        await input(budget);
      }, budget.deadline));
    } finally {
      // A renderer that never answers must not keep drawing after the call times out.
      release?.();
    }
    if (operation.origin === 'agent') await this.settle(operation);
    await this.traceScreen(operation.screenId);
  }

  /**
   * The time an agent's action gets to settle before it reads the screen.
   * The action is done: the call's timeout ending the wait fails nothing, a
   * cancellation does.
   */
  private async settle(operation: EngineCall): Promise<void> {
    try {
      await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
    } catch (cause) {
      if (!isTimeoutReason(operation.signal.reason)) throw cause;
    }
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    if (ref.id === ROOT_ID) {
      const window = this.requireWindow(operation);
      if (action.kind === 'scrollIntoView') return;
      if (action.kind !== 'swipe') throw notActionable(`the window takes swipe and scrollIntoView only, not ${action.kind}; act on a node`);
      await this.act(operation, 'swipe', window, (budget) => swipeWindow(this.actions(operation), window, action, budget));
      return;
    }
    const { window, node } = this.windowList.bind(ref, operation.screenId);
    await this.act(operation, action.kind, window, async (budget) => {
      // Bound again once its turn has come: the gesture before it may have loaded another document.
      this.windowList.bind(ref, operation.screenId);
      return await performOnNode(this.actions(operation), window, await this.devtools.backendNodeOf(window.page, node), action, budget);
    });
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, action.kind, window, (budget) => performAtPoint(this.actions(operation), window, point, action, budget));
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, 'keyboard.type', window, (budget) => typeText(this.actions(operation), window, text, options.replace, budget));
  }

  async pressKey(key: string, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, 'keyboard.press', window, (budget) => pressKey(window, key, budget));
  }

  /**
   * `screen.keyboard.press(key, { native: true })`: the key goes through
   * the operating system to the screen's OS window, as a keyboard's
   * would, so the app's menu takes its accelerators and `before-input-event`
   * sees it. macOS only; the window must be shown and be the app's key window.
   */
  async pressNativeKey(key: string, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    // Refused before it waits its turn; the modifiers held when the turn comes are added then.
    nativeCombo(key);
    const driver = nativeDriver('a native key press');
    await this.act(operation, 'keyboard.press', window, async (budget) => {
      const combo = nativeCombo(key, window.page.keyboard.modifiers());
      const windowId = await this.app.osWindowId(window.page);
      if (windowId === undefined) throw notActionable('a native key goes to an OS window, and the active window is a view inside one: activate the window that holds it');
      const pid = this.app.pid();
      await driverCall(driver, budget, true, (call) => driver.press({ pid, windowId, combo, physical: false, ...call }));
      // The key went down and up through the OS: a hold of it by `keyboard.down` ended, as a page press ends it.
      const pressed = parseKey(key)?.key;
      if (pressed !== undefined) window.page.keyboard.forget(pressed.kind === 'named' ? pressed.name : pressed.char);
    });
  }

  // --- the app's menu bar ---

  /** `app.menu.items()`: the app's menu bar, read through macOS accessibility with the menus closed. */
  async menuItems(operation: EngineCall): Promise<readonly ElectronMenuItem[]> {
    const driver = nativeDriver('app.menu');
    const pid = this.app.pid();
    return await withBudget(operation, 'app.menu.items', async (budget) => menuItems(await driverCall(driver, budget, false, ({ timeoutMs }) => driver.menuBar(pid, timeoutMs))));
  }

  /**
   * `app.menu.click(path)`: waits for the item the path names to be
   * there and enabled, then presses it as choosing it from the open menu
   * does, with the menus closed and the app where it is (`pressMenuPath`).
   */
  async clickMenu(menuPath: readonly (string | RegExp)[], operation: EngineCall): Promise<void> {
    const driver = nativeDriver('app.menu');
    const pid = this.app.pid();
    await withBudget(operation, 'app.menu.click', (budget) => pressMenuPath(driver, budget, pid, menuPath));
    await this.traceScreen(operation.screenId);
  }

  // --- the keyboard and mouse of screens ---

  /**
   * `screen.keyboard.*` and `screen.mouse.*`: input to the window the
   * operation goes to, wherever its focus and pointer are, taking its turn after the gestures
   * before it as every action does.
   */
  async input(label: string, send: (window: AppWindow, budget: Budget) => Promise<void>, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, label, window, (budget) => send(window, budget));
  }

  // --- windows as screens ---

  /** `screens.list`: the open windows in the order they opened, each with the id that names it in an operation. */
  async screens(operation: EngineCall): Promise<EngineScreenList> {
    // No title of a window that left the app's directory: nothing of it is read, and a listed title reaches errors and reports.
    const screens = await this.windowList.screens(async (window) => (this.leftApp(window) === undefined ? this.windowTitle(window, operation) : ''));
    if (operation.screenId !== undefined && !this.app.running) throw this.app.notRunning();
    return screens;
  }

  /**
   * The open window of a screen's own member (`url`, `evaluate`, `activate`,
   * `close`), by the screen its operation names. A missing window is `ACTION_FAILED`.
   */
  screenWindow(screen: string | undefined): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    const where = this.windowList.resolve(screen);
    switch (where.kind) {
      case 'window':
        return where.window;
      case 'closed':
        throw closedScreen(where.screen);
      case 'none':
        throw new TestError('ACTION_FAILED', 'the app has no open window; context.screens() lists the open ones');
    }
  }

  /** During shutdown the last window can close before the process exits. Keep polling until the app reports its exit. */
  waitedScreenWindow(screen: string | undefined): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    if (this.windowList.open().length === 0) throw invalidState('the app has no open window');
    return this.screenWindow(screen);
  }

  /** `screen.activate()`: reads and acts in the window from now on. */
  async activateWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    await withBudget(operation, 'activate window', async (budget) => {
      // Commit the active window only if the step still has time after raising it.
      budget.check();
      await window.page.bringToFront().catch(() => undefined);
      budget.check();
      this.windowList.activate(window);
    });
  }

  /** Close the named window, including the last one. */
  async closeWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    if (window.page.isClosed()) return;
    await withBudget(operation, 'close window', (budget) => budget.send(() => this.app.closeWindow(window.page)));
  }

  /** `screen.evaluate()`: runs test code in the window's page, with the app's own globals. */
  async evaluateInWindow<R, A>(window: AppWindow, fn: (arg: A) => R | Promise<R>, arg: A, operation: EngineCall): Promise<R> {
    const api = 'screen.evaluate';
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', `${api}: the window has closed`);
    checkJsonArgument(arg, api);
    // Its message is the test's, never read for a pattern.
    const run = window.page.evaluateInPage(functionSource(fn, api), arg).catch((cause: unknown) => {
      throw cause instanceof EvaluateError ? new TestError('EVALUATE_FAILED', `${api}: ${cause.message}`, { cause }) : cause;
    });
    // A cancelled step never awaits it.
    run.catch(() => undefined);
    // Not input: a timeout is the function's, and nothing the engine sent may have committed.
    return (await withBudget(operation, api, () => run)) as R;
  }

  /** `screen.reload()`: the window's document loaded again. */
  async reloadWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    const api = 'screen.reload';
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', `${api}: the window has closed`);
    await withBudget(operation, api, (budget) => window.page.reload(budget, operation.signal));
  }

  /** The document title, falling back to the OS title for an empty or unresponsive page. */
  private async windowTitle(window: AppWindow, operation: EngineCall): Promise<string> {
    const startedMs = Date.now();
    const timeoutMs = Math.max(TITLE_FLOOR_MS, operation.timeoutMs);
    const document = this.windowList.isCrashed(window) ? undefined : await answerWithin(window.page.title(), Math.min(TITLE_MS, timeoutMs));
    if (document !== undefined && document !== '') return document;
    return (await answerWithin(this.app.windowTitle(window.page), timeoutMs - (Date.now() - startedMs))) ?? '';
  }

  /**
   * The selected window's document title, read
   * within the operation so a read the deadline cuts off is a timeout and
   * never another title, else the OS window's for a document with none. A
   * window whose renderer crashed is waited on as `readShown` waits on it:
   * briefly, for the app to load it again, and then said to have crashed.
   */
  async currentTitle(window: AppWindow, operation: EngineCall): Promise<string> {
    const left = this.leftApp(window);
    if (left !== undefined) throw new ConfigurationError('POLICY_DENIED', left);
    const { page } = window;
    const read = async (): Promise<string> => {
      const document = await page.title();
      // The OS title is read within the operation too: a main process that answers late has said nothing, not ''.
      return document !== '' ? document : await this.app.answeredWindowTitle(page);
    };
    return await withBudget(operation, 'window title', async (budget) => {
      for (;;) {
        if (this.windowList.isCrashed(window)) {
          let stopListening: () => void = () => undefined;
          const loadedOrClosed = new Promise<void>((resolve) => {
            const stops = [page.on('load', resolve), page.on('close', resolve)];
            stopListening = () => stops.forEach((stop) => stop());
          });
          await answerWithin(loadedOrClosed, Math.min(CRASH_RELOAD_WAIT_MS, budget.waits.remaining()));
          stopListening();
          if (page.isClosed()) throw invalidState('the window closed');
          if (this.windowList.isCrashed(window)) throw crashed();
        }
        // A read the renderer's crash leaves pending would never settle: the crash ends it, and the next pass waits.
        let stopWaiting: () => void = () => undefined;
        const crash = new Promise<'crashed'>((resolve) => {
          stopWaiting = page.on('crash', () => resolve('crashed'));
        });
        try {
          const title = await Promise.race([read(), crash]);
          if (title !== 'crashed' || !this.windowList.isCrashed(window)) return title;
        } finally {
          stopWaiting();
        }
      }
    });
  }

  /** A renderer crash ends waits on its own screen, even when a different window is active. */
  screenCrashed(screen: string | undefined): boolean {
    const where = this.windowList.resolve(screen);
    return where.kind === 'window' && this.windowList.isCrashed(where.window);
  }

  /** Whether the app is running: a wait on its window goes on through a window closing or loading, and ends when the app is gone. */
  get appRunning(): boolean {
    return this.app.running;
  }

  /** `context.onDialog()`: answers the app's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  /** Runs a function in the app's main process. */
  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A, operation: EngineCall): Promise<R> {
    // Started outside the bound, so a failure of the function's own is reported as it is.
    const run = this.app.evaluate(fn, arg);
    // A cancelled step never awaits it.
    run.catch(() => undefined);
    // Not input: a timeout is the function's, and nothing the engine sent may have committed.
    return await withBudget(operation, 'app.evaluate', () => run);
  }

  // --- reads of one node ---

  async measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    const { window, node } = this.windowList.bind(ref, operation.screenId);
    return await withBudget(operation, 'measure viewport intersection', async () => this.devtools.callOn(window.page, await this.devtools.backendNodeOf(window.page, node), 'viewportIntersection'));
  }

  // --- history ---

  /** Goes to the previous history entry of the named window and waits for it to load. */
  async back(operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, 'back', window, async (budget) => {
      const { page } = window;
      const { session } = page;
      const { previous, before } = await retryWhileCommitting(
        async () => {
          const { currentIndex, entries } = await session.send('Page.getNavigationHistory');
          const entry = entries[currentIndex - 1];
          if (entry === undefined) throw notActionable('the window has no page to go back to');
          const snapshot = { document: page.generation, withinDocument: page.sameDocumentNavigations, inChildFrames: page.childFrameNavigations };
          await budget.send(() => session.send('Page.navigateToHistoryEntry', { entryId: entry.id }));
          return { previous: entry, before: snapshot };
        },
        budget.waits,
        operation.signal,
        () => {
          if (budget.sent) budget.withdraw();
        },
      );
      // The command answers as the navigation starts: the step ends once the window shows the entry, a document that
      // loaded or, for an entry of the same document (a fragment, pushState, at the same URL too), the navigation to it,
      // as web()'s back waits for load. An entry only a frame inside the page made moves no part of the page's own
      // document, and is at the URL the window shows: a frame's navigation ends the step only while the window shows
      // the entry's URL, so a frame of the page being left that navigates on its own does not end a back to another
      // URL. The history's current entry cannot tell: it names the pending entry as soon as the command answers. Out of
      // time, the window may already be on its way to the entry (a document that committed and is still loading): a
      // timeout, which the budget reports as a back that may have happened, so the next step checks the window first.
      await pollCondition({
        deadline: budget.waits,
        signal: operation.signal,
        negated: false,
        evaluate: () => {
          if (page.generation !== before.document) return Promise.resolve(page.hasLoaded);
          if (page.sameDocumentNavigations !== before.withinDocument) return Promise.resolve(true);
          return Promise.resolve(page.childFrameNavigations !== before.inChildFrames && page.url() === previous.url);
        },
        onTimeout: () => new EngineError('OPERATION_TIMEOUT', 'the window did not show its previous page in time', { retryable: false }),
      });
    });
  }

  // --- downloads ---

  /**
   * Runs `trigger` and waits for the next download the app starts to finish,
   * then hands core the file (a `download` event), which it copies into the
   * attempt. The trigger is test code: its error is reported as it is.
   */
  async waitForDownload(trigger: () => Promise<void>, operation: EngineCall): Promise<FinishedDownload> {
    const deadline = waitDeadline(operation.timeoutMs);
    const unanswered = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms: the app's main process did not answer`);
    // Read in the main process, which a busy app keeps from answering: each read ends with the wait. Its timeout is an
    // operation timeout, which the poll takes for a read the deadline cut off when it started with under a tick left.
    const readTimedOut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'context.waitForDownload: the app\'s main process did not answer', { retryable: false });
    // A step cancelled while the app was asked ends then, as cancelled.
    const downloads = (): Promise<readonly AppDownload[]> =>
      raceAbort(() => withTimeout(this.app.downloads(), Math.max(1, deadline.remaining()), readTimedOut), operation.signal, 'context.waitForDownload');
    // Any other read that timed out had time to answer in: the main process did not.
    const blocked = (cause: unknown): unknown => (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT' ? unanswered() : cause);
    const before = (await downloads().catch((cause: unknown) => Promise.reject(blocked(cause)))).length;
    // A trigger never runs once the wait is out of time, or its step was cancelled while the app was asked.
    if (operation.signal.aborted) throw callAborted(operation.signal, 'context.waitForDownload');
    if (deadline.expired()) throw unanswered();
    const triggerMs = await runTrigger(trigger, deadline, 'context.waitForDownload', operation);
    const timedOut = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms; the trigger resolved after ${triggerMs}ms`);
    if (deadline.expired()) throw timedOut();
    let finished: AppDownload | undefined;
    // The last read starts at the deadline with almost no time: the poll ends that one with the ordinary timeout.
    await raceAbort(() => pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: async () => {
        const next = (await downloads())[before];
        if (next === undefined || next.state === 'progressing') return false;
        finished = next;
        return true;
      },
      onTimeout: timedOut,
    }), operation.signal, 'context.waitForDownload').catch((cause: unknown) => Promise.reject(blocked(cause)));
    if (finished === undefined) throw invalidState('the download was lost');
    if (finished.state !== 'completed') throw new EngineError('ENGINE_FAILURE', `the download of ${finished.filename} was ${finished.state}`, { retryable: false });
    // The app's own file, which the test reads and may move or delete as soon as this returns: the report reads a copy of
    // its own in the handle's scratch directory, which goes when the handle does.
    let data: Blob | undefined;
    try {
      const copies = path.join(this.scratch(), 'downloads');
      mkdirSync(copies, { recursive: true });
      this.downloads += 1;
      const copy = path.join(copies, `${String(this.downloads)}${path.extname(finished.filename)}`);
      await copyFile(finished.path, copy);
      data = await openAsBlob(copy);
    } catch {
      // Gone before it was copied: the download finished, and only the report's copy is lost.
    }
    // None is reported once the wait gave up: a late one would land in a later step.
    if (operation.signal.aborted) throw callAborted(operation.signal, 'context.waitForDownload');
    if (deadline.expired()) throw timedOut();
    if (data !== undefined) this.emit({ type: 'download', data, suggestedFilename: finished.filename });
    return { path: finished.path, suggestedFilename: finished.filename };
  }

  // --- pixels ---

  /** The window's viewport, or the whole page `options` asks for, cut to its clip, as a PNG. */
  async screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    const window = this.requireWindow(operation);
    const region = options.fullPage === true || options.clip !== undefined ? options : undefined;
    const png = await withBudget(operation, 'screenshot', () => screenshotBytes(this.devtools, window, () => this.leftApp(window), region));
    return new Blob([png], { type: 'image/png' });
  }

  // --- video ---

  /** Starts a recording: of the shown window now, and of each one shown after it, through a relaunch too. */
  async startVideo(operation: EngineCall): Promise<void> {
    if (this.recorder !== undefined) throw invalidState('a video is already recording');
    const ffmpeg = await withBudget(operation, 'video start', () => ensureFfmpeg(this.setup.env, operation.signal));
    this.recordings += 1;
    // Never pixels of a local file outside the app's directory, as no screenshot is.
    const recorder = new Recorder(ffmpeg, this.scratch(), path.join('video', `video-${this.recordings}.webm`), (page) => outsideApp(page.url(), this.app.appDirectory) === undefined);
    this.recorder = recorder;
    recorder.follow(this.windowList.current()?.page);
  }

  /** Stops the recording and returns its file, which core copies into the attempt; the file goes with the handle. */
  async stopVideo(): Promise<readonly VideoSegment[]> {
    const recorder = this.recorder;
    this.recorder = undefined;
    const recorded = (await recorder?.stop()) ?? [];
    return await Promise.all(recorded.map(async ({ file, startedAt }) => ({ data: await openAsBlob(file, { type: 'video/webm' }), startedAt })));
  }
}

/**
 * Runs a wait's trigger, test code, within the wait's deadline, and returns
 * how long it took. A trigger still running at the deadline fails the wait
 * and is left to finish on its own; its error, before then, is its own.
 */
async function runTrigger(trigger: () => Promise<void>, deadline: Deadline, api: string, operation: EngineCall): Promise<number> {
  const started = Date.now();
  // A step cancelled before its trigger runs never runs it; one cancelled while it runs ends then, as cancelled, not at
  // its timeout.
  await raceAbort(
    () => {
      // Test code: a trigger written in JavaScript, or one that does not return its promise, returns none.
      const running = (async () => await trigger())();
      running.catch(() => undefined);
      return withTimeout(running, Math.max(1, deadline.remaining()), () => new TestError('ACTION_FAILED', `${api} exceeded its timeout of ${operation.timeoutMs}ms while its trigger ran`));
    },
    operation.signal,
    api,
  );
  return Date.now() - started;
}
