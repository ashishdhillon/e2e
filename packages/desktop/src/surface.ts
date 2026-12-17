/**
 * One runtime drives the declared macOS or Windows app
 * through the engine's native driver (`driver.ts`). The app is launched in
 * the background, and every action goes through the accessibility API or
 * into the app's own event queue, so the user's pointer, focus, and typing
 * stay where they are, unless the target opts into physical input with
 * `physicalInput`.
 */

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ConfigurationError,
  EngineError,
  resolveExpression,
  TestError,
  type EngineApp,
  type EngineCall,
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineEvent,
  type EngineObserveOptions,
  type EngineNoticeEvent,
  type EngineLaunchOptions,
  type EngineScreenList,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type SelectOption,
  type SemanticNode,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { abortError, call, DriverFailure, loadNativeDriver, translate, type ActOptions, type DesktopDriver, type DriverCall, type Envelope, type PointerTarget, type PressOptions, type RawWindow, type Reopened, type RunningCopy } from './driver.ts';
import { toCombo } from './keys.ts';
import { checkAppPath, inheritedEnv, sleep, sweepStateDirectories } from './launch-ownership.ts';
import { desktopApp, launchArgumentList, type DesktopApp } from './app.ts';
import type { WindowsRead } from './launch-report.ts';
import { QUIT, STATUS_ITEMS_UNREAD, windowReadable } from './launch-wait.ts';
import { ancestors, bounded, holds, pressable, sameNode, sameRects, wholeInReadWithItemsOutOfView } from './node-checks.ts';
import { ROOT_ID, projectSnapshot, withStatusItems, type NodeBinding, type ProjectOptions, type ProjectedScreen, type RawSnapshot, type Rect } from './nodes.ts';
import type { DesktopPlatform, ResolvedDesktopOptions } from './options.ts';
import { describeCapture, windowPng } from './png.ts';
import { AppProcess, NOT_SENT, type LaunchTarget } from './app-process.ts';
import { OpenWindows, PointWindows, UNKNOWN_SHEET, UNREADABLE, byPreference, closedWindow, lockedScreen, pointIn, sameSheet, sheetKey, type CallWindow, type WindowListing } from './windows.ts';

/** How far a swipe scrolls, in screens of the scrolled area, by its momentum: the web engine's strides, so a momentum means the same on every engine. */
const SWIPE_PAGES = { slow: 0.75, none: 0.5, fast: 1.5 } as const;

/** The cause of a read that found the app's windows but could read none of them. */

/** The cause of a screenshot withheld because its secure fields could not be shown masked, which the harness reads as masking it could not prove. */
const UNMASKED = new Error('the secure fields of the screenshot could not be placed');

/** The most elements one driver snapshot reads (`MAX_NODES` in `crates/e2e-desktop-napi/src/snapshot.rs`): a larger window is read in part. */
const MAX_SNAPSHOT_NODES = '8,000';

/** How much sooner than the call's cut-off the driver stops a read, so a read cut short still answers with what it read. */
const READ_ANSWER_MARGIN_MS = 200;

/** How many node bindings stay usable; the oldest go first. */
const MAX_BINDINGS = 4096;

/** The scope of the node identities of the app's status items, which are in no window; a window's is its id, a number. */
const STATUS_ITEMS = 'status-items';

/** Codes a read fails with while the app has no window to read: not launched yet, still opening, or just closed. */
const NO_WINDOW_CODES = new Set(['APP_NOT_FOUND', 'WINDOW_NOT_FOUND']);

/** A quit has a deadline even if the caller never aborts disposal. */
const QUIT_CEILING_MS = 30_000;

/** The handle open on this surface: it may emit `snapshot` events when traced. */
interface OpenHandle {
  readonly traced: boolean;
  readonly onEvent?: (event: EngineEvent) => void;
}

/** The app receives only a subset of the environment passed to `start`. */
export interface SurfaceStartOptions {
  readonly app: EngineApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly signal: AbortSignal;
  readonly onEvent: (event: EngineNoticeEvent) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** A read that ran out of time, which proves nothing absent: a retryable `NODE_STALE` that says what it could not tell. */
function partialRead(what: string): EngineError {
  return new EngineError('NODE_STALE', `the window was read only in part, as the read ran out of time, so ${what} cannot be told`, { retryable: true, cause: UNREADABLE });
}

function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

const FULL_PAGE_REFUSAL = 'a desktop window has no page beyond what it shows, so a full-page screenshot is not supported; take the window';

function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

/**
 * The operation with one deadline: `timeoutMs` reads what is left of the
 * budget the call started with, so every call an action makes (a press
 * that focuses first, a type that clears first) shares one budget instead
 * of each getting the whole of it.
 */
function withDeadline(operation: EngineCall): EngineCall {
  const deadline = Date.now() + operation.timeoutMs;
  return {
    ...operation,
    get timeoutMs() {
      return Math.max(0, deadline - Date.now());
    },
  };
}

/** Every query kind an expression uses, in it and in the expressions it is built from. */
function queryKinds(expression: LocatorExpression, kinds = new Set<string>()): Set<string> {
  switch (expression.kind) {
    case 'query':
      kinds.add(expression.query.kind);
      if (expression.scope !== undefined) queryKinds(expression.scope, kinds);
      break;
    case 'filter':
      queryKinds(expression.source, kinds);
      if (expression.has !== undefined) queryKinds(expression.has, kinds);
      if (expression.hasNot !== undefined) queryKinds(expression.hasNot, kinds);
      break;
    case 'index':
      queryKinds(expression.source, kinds);
      break;
    case 'union':
      queryKinds(expression.left, kinds);
      queryKinds(expression.right, kinds);
      break;
    case 'custom':
      if (expression.source !== undefined) queryKinds(expression.source, kinds);
      if (expression.scope !== undefined) queryKinds(expression.scope, kinds);
      break;
  }
  return kinds;
}

/** The label a select names: a bare string, or `{ label }`; a `value` is a desktop option's label too, since a native list has no other value. */
function optionLabel(option: SelectOption): string {
  if (typeof option === 'string') return option;
  if (option.label !== undefined) return option.label;
  if (option.value !== undefined) return option.value;
  throw unsupported('a desktop list selects an option by its label; select by { index } is not supported');
}

export class DesktopSurface {
  private driver: DesktopDriver | undefined;
  private app: DesktopApp = {};
  private projectRoot = process.cwd();
  /** What `app.open()` launches: the target's `appPath` bundle, resolved, else its `bundleId`. */
  private launchTarget: LaunchTarget | undefined;
  /** Whether the app is launched in the foreground: with `desktop({ physicalInput })`, or a run that asked for a visible surface (`--headed`). Physical input stays with `desktop({ physicalInput })` alone, since the engine declares it when it is created. */
  private foreground = false;
  /** A launch owns the process before its first window is readable. */
  private opened = false;
  /** The app process the engine launched, its launch record, and the launches and quits of it. */
  private readonly appProcess = new AppProcess({ driver: () => this.driver, requireDriver: () => this.requireDriver(), onGone: () => this.forget() });
  /** Two handles would share one screen and one app. */
  private handle: OpenHandle | undefined;
  /** How many closes still restore the clipboard or quit the app: a handle opened before they settle could launch the app they then quit. */
  private closing = 0;
  /**
   * The text the handle last copied or cut from an app in the background, which the driver does through accessibility
   * and keeps off the system clipboard; a Paste into an app in the background inserts it. Never logged or reported.
   */
  private copied: string | undefined;
  /** The window a test made active with `screen.activate()`, which every read and command then uses until it closes or the app quits. */
  private chosenWindow: string | undefined;
  /** Where a point is measured, for calls that name no screen and for each window a call named. */
  private readonly points = new PointWindows();
  /** Which window is the first one, and the order the others opened in. */
  private readonly openWindows = new OpenWindows({ locked: () => this.requireDriver().screenLocked() === true, appName: () => this.appProcess.appName });
  /** The newest binding of every node id an observation or a locate handed out, newest last. */
  private readonly bindings = new Map<string, NodeBinding>();
  /** The id handed out for each node identity since the app launched; see `projectSnapshot`. */
  private readonly ids = new Map<string, string>();
  private sequence = 0;
  private loadedDriverVersion = 'unknown';
  /** The run's environment cut to `INHERITED_ENV`: all the app is given of it. */
  private appEnv: Readonly<Record<string, string>> = {};
  /** Reports when the engine attaches to an app the user already had open. */
  private notice: (line: string) => void = () => undefined;
  /** Names this engine to the driver's clipboard keeper: a Copy or Cut it presses saves the user's clipboard, and `releaseClipboard` puts it back. */
  private clipboardHolder: number | undefined;

  /** The version of the package the native driver came from, `unknown` before it loaded. */
  get driverVersion(): string {
    return this.loadedDriverVersion;
  }

  /** `loadDriver` is how the native driver is loaded; tests pass a scripted one. */
  constructor(
    readonly options: ResolvedDesktopOptions,
    readonly platform: DesktopPlatform,
    private readonly loadDriver: () => DesktopDriver = loadNativeDriver,
  ) {}

  // --- lifecycle ---

  /** Load the driver once per runtime. Only `app.open()` touches the user's app. */
  async start(options: SurfaceStartOptions): Promise<void> {
    // The Windows driver cannot yet tell a copy the user started from one another run launched, so it never attaches.
    if (this.options.attach && this.platform !== 'macos') {
      throw new ConfigurationError('INVALID_CONFIG', 'desktop({ attach: true }) attaches on macOS only; on Windows the session launches its own copy. Remove attach from the config');
    }
    this.projectRoot = options.projectRoot;
    this.app = desktopApp(options.app.declared);
    this.notice = (message) => options.onEvent({ type: 'notice', message });
    // Clear this before startup can fail so cleanup never quits another runtime's app.
    this.appProcess.clearLaunch();
    this.forget();
    this.foreground = this.options.physicalInput || options.headed;
    const driver = (this.driver = this.loadDriver());
    this.clipboardHolder = driver.inputId();
    this.appEnv = inheritedEnv(options.env, this.platform);
    // A killed process may have left an app running.
    await sweepStateDirectories(driver);
    // The owner process ID lets a later sweep identify abandoned state directories.
    await this.appProcess.open(driver);
    const status = driver.status();
    this.loadedDriverVersion = driver.version;
    // Windows asks for no permission: `status` answers true for both there.
    if (!status.accessibility) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'the desktop engine has no Accessibility permission. In System Settings > Privacy & Security > Accessibility, allow the app that starts e2e (your terminal, IDE, or CI agent), then run again',
        { retryable: false },
      );
    }
    this.launchTarget = await this.resolveLaunchTarget(options.signal);
    this.notice(`desktop driver ${this.loadedDriverVersion} on ${this.platform === 'windows' ? 'Windows' : 'macOS'}`);
  }

  /**
   * What `app.open()` launches. An `appPath` on macOS is an `.app` bundle,
   * which is what gets launched even when `bundleId` is set too, and its
   * `CFBundleIdentifier` must then equal `bundleId`. On Windows it is an
   * `.exe`, which `bundleId` must then name.
   */
  private async resolveLaunchTarget(signal: AbortSignal): Promise<LaunchTarget | undefined> {
    if (this.app.appPath === undefined) return this.app.bundleId === undefined ? undefined : { bundleId: this.app.bundleId, label: this.app.bundleId };
    const bundle = path.resolve(this.projectRoot, this.app.appPath);
    const checked = await checkAppPath(bundle, this.app.bundleId, this.platform, signal);
    if ('problem' in checked) throw new EngineError('ENGINE_FAILURE', checked.problem, { retryable: false });
    return { path: await realpath(bundle), label: checked.bundleId };
  }

  /**
   * Opens the one handle this runtime serves. A second while one is open, or
   * while the last one still closes, is `UNSUPPORTED_CAPABILITY`: both would
   * drive the one app on the one screen.
   */
  open(options: Pick<EngineLaunchOptions, 'traced' | 'onEvent'>): void {
    if (this.handle !== undefined) {
      throw unsupported('the desktop runtime supports one context at a time on this screen. Close the open one first');
    }
    if (this.closing > 0) {
      throw unsupported('the desktop runtime supports one context at a time on this screen, and the last one is still closing. Wait for its close to finish first');
    }
    this.handle = { traced: options.traced === true, ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }) };
    this.copied = undefined;
    this.forget();
  }

  /** Facts about what the handle runs on, for the trace page. */
  info(): Readonly<Record<string, string>> {
    return { platform: this.platform, 'desktop-driver': this.loadedDriverVersion };
  }

  /**
   * Closes the handle and quits the app it launched, so the next one starts
   * from a closed app as the first one did. The handle stops reaching the app
   * at once, and the surface stays taken until the close settles. A quit that
   * fails is reported, and the engine keeps the process as its own, so
   * `dispose` tries again.
   */
  async close(signal: AbortSignal, timeoutMs = QUIT_CEILING_MS): Promise<void> {
    this.handle = undefined;
    this.copied = undefined;
    this.forget();
    this.closing += 1;
    try {
      await this.releaseClipboard(signal, timeoutMs);
      await this.appProcess.quit(signal, timeoutMs);
    } finally {
      this.closing -= 1;
    }
  }

  async dispose(signal: AbortSignal, timeoutMs = QUIT_CEILING_MS): Promise<void> {
    let quit = false;
    try {
      await this.releaseClipboard(signal, timeoutMs);
      await this.appProcess.quit(signal, timeoutMs);
      quit = true;
    } finally {
      await this.appProcess.close(quit);
      this.driver = undefined;
      this.handle = undefined;
      this.copied = undefined;
      this.forget();
    }
  }

  /**
   * Puts back the clipboard the user had before this engine's first Copy or
   * Cut, once no other session in the process still holds it, and unless
   * the user copied something since (the driver's `releaseClipboard`). It
   * runs before the app quits: an app that quits hands the pasteboard the
   * data it promised, which would read as a newer copy. A failure is logged
   * and never fails the cleanup; its message names no clipboard content. It
   * takes at most half the cleanup's time: the driver waits for another
   * session's Copy or Cut to end first, and the quit after it must keep time
   * to stop the app.
   */
  private async releaseClipboard(signal: AbortSignal, timeoutMs: number): Promise<void> {
    const driver = this.driver;
    const holder = this.clipboardHolder;
    if (driver === undefined || holder === undefined) return;
    try {
      await call(() => driver.releaseClipboard(holder), { label: 'restore the clipboard', input: false, signal, timeoutMs: timeoutMs / 2 });
    } catch (cause) {
      this.notice(`the clipboard from before the session's Copy or Cut could not be put back: ${(cause as Error).message}`);
    } finally {
      // The next attempt holds under a new name: a release cut off here may still run, and must not end that one's hold.
      this.clipboardHolder = driver.inputId();
    }
  }

    async doctor(info: Pick<EngineDoctorOptions, 'app' | 'projectRoot' | 'signal'>): Promise<readonly EngineDoctorCheck[]> {
    const checks: EngineDoctorCheck[] = [];
    let driver: DesktopDriver | undefined;
    try {
      driver = this.loadDriver();
    } catch (cause) {
      checks.push({ id: 'desktop-driver', status: 'fail', message: (cause as Error).message });
    }
    if (driver !== undefined) {
      const status = driver.status();
      checks.push({ id: 'desktop-driver', status: 'pass', message: `desktop driver ${driver.version}` });
      // Windows asks for neither permission: UI Automation and window capture need none.
      if (this.platform === 'macos') checks.push(
        status.accessibility
          ? { id: 'accessibility', status: 'pass', message: 'Accessibility permission granted' }
          : { id: 'accessibility', status: 'fail', message: 'Allow the app that starts e2e in System Settings > Privacy & Security > Accessibility' },
        status.screenRecording
          ? { id: 'screen-recording', status: 'pass', message: 'Screen Recording permission granted' }
          : { id: 'screen-recording', status: 'warn', message: 'Screenshots need Screen Recording: allow the app that starts e2e in System Settings > Privacy & Security > Screen Recording' },
      );
    }
    const app = desktopApp(info.app.declared);
    if (app.appPath !== undefined) {
      const bundle = path.resolve(info.projectRoot, app.appPath);
      // What start checks of the bundle, so a bundle doctor passes is one start accepts.
      const checked = existsSync(bundle) ? await checkAppPath(bundle, app.bundleId, this.platform, info.signal) : { problem: `app.appPath ${bundle} does not exist; build the app or fix the path` };
      checks.push('problem' in checked ? { id: 'app-path', status: 'fail', message: checked.problem } : { id: 'app-path', status: 'pass', message: bundle });
    }
    return checks;
  }

  // --- the app ---

  /**
   * Launches the app if needed. A restart quits the engine's previous copy.
   * The new copy opens in the background unless `physicalInput` or the run's
   * `--headed`, with the target's launch arguments. A copy the engine did
   * not launch (the developer's own) is left alone, and never read or
   * driven. A launch that failed after the app started still leaves the
   * engine owning the new process, so the end of the attempt quits it.
   *
   * With `desktop({ attach: true })`, a copy that runs already is attached
   * to instead, as it is: it is not brought forward, given launch arguments,
   * or ever quit.
   */
  async openApp(context: EngineCall, restart = false): Promise<void> {
    // The budget counts from the call, so time spent waiting for another launch or quit is part of it.
    // A launch is the whole app's: it waits for whichever window the app shows, not the one the call names.
    const { screenId: _named, ...appWide } = context;
    const operation = withDeadline(appWide);
    await this.appProcess.lifecycle.run(async () => {
      // Check after earlier launches and quits in the queue have finished.
      const pid = this.appProcess.pid;
      if (!restart && this.opened && pid !== undefined && await this.appProcess.running(pid)) return;
      await this.launchFresh(operation);
      this.opened = true;
    }, operation.signal);
  }

  /** `restart` once no other launch or quit of this surface is running. */
  private async launchFresh(operation: EngineCall): Promise<void> {
    const target = this.launchTarget;
    if (target === undefined) throw unsupported("launching the app needs the target's app.bundleId or app.appPath");
    if (this.options.attach) {
      const copy = await this.appProcess.attach(target, operation);
      this.forget();
      if (copy !== undefined) {
        // The copy runs with the arguments the user started it with: a session that needs its own cannot have them, so it fails rather than drive a copy set up otherwise.
        if (launchArgumentList(this.app, this.platform).length > 0) {
          this.appProcess.drop();
          throw invalidState(`${copy.app || target.label} is already running (process ${copy.pid}), and desktop({ attach: true }) cannot give a running copy the target's launchArguments; quit the app, or remove launchArguments`);
        }
        this.notice(`attached to the copy of ${this.appProcess.appName ?? target.label} the user already runs (process ${copy.pid}), with the user's own documents and accounts; closing the session leaves it open`);
        await this.reopenAttached(copy, operation);
        await this.waitReadable(operation, target.label, { attached: true, runningBefore: [] });
        return;
      }
    }
    const launched = await this.appProcess.launch(target, { arguments: launchArgumentList(this.app, this.platform), macos: this.platform === 'macos', environment: this.appEnv, activate: this.foreground }, operation);
    this.forget();
    // A checkout's addon built before the driver reported them answers without the list.
    await this.waitReadable(operation, target.label, { attached: false, runningBefore: launched.running_before ?? [] });
  }

  /**
   * Sends an attached copy that shows no window the reopen event a click on its Dock icon sends, in the background, so
   * the session opens on a window it can use: Finder, and an app that runs on with its last window closed, open one. One
   * that opens none (a menu bar app) opens with no window, on its status items alone. A reopen the driver could not send, or could
   * not confirm, opens on what the app shows and says which in the progress line; running out of time or being cancelled
   * fails the open. On a locked screen nothing is sent: the open fails there anyway.
   */
  private async reopenAttached(copy: RunningCopy, operation: EngineCall): Promise<void> {
    // A locked screen lists no window of any app: the read after this fails on it, and the app is sent nothing first.
    if (this.requireDriver().screenLocked() === true) return;
    const app = this.appProcess.appName ?? 'the app';
    let reopened: Reopened;
    try {
      reopened = await this.input(`reopen ${app}`, operation, (driver, inputId, timeoutMs) => driver.reopen(copy.pid, copy.started ?? null, inputId, timeoutMs));
    } catch (cause) {
      if (!(cause instanceof DriverFailure)) throw cause;
      // A call that ended after `open` ran may have delivered the event, so the line never claims it did not.
      this.notice(
        cause.notDelivered
          ? `${app} shows no window, and the session could not send it the reopen event that opens one (${cause.message}); it opens with no window`
          : `${app} shows no window, and the reopen event the session sent may or may not have reached it (${cause.message}); it opens on the screen it shows now`,
      );
      return;
    }
    if (!reopened.sent) return;
    this.notice(
      reopened.window
        ? `${app} showed no window, so the session sent it the reopen event a click on its Dock icon sends, and it opened one in the background`
        : `${app} showed no window and opened none on the reopen event a click on its Dock icon sends; the session opens with no window`,
    );
  }

  /** Waits until the window of the app the engine launched or attached to can be read, as `windowReadable` says. */
  private async waitReadable(operation: EngineCall, label: string, opened: { readonly attached: boolean; readonly runningBefore: readonly number[] }): Promise<void> {
    let shown: string | undefined;
    await windowReadable(operation, {
      ...opened,
      app: this.appProcess.appName ?? label,
      foreground: this.foreground,
      read: async (timeoutMs) => {
        const read = await this.readWindows(withDeadline({ ...operation, timeoutMs }));
        shown = read.screen?.windowId;
        return read;
      },
      readable: (read) => this.readable(read),
      inDock: () => this.inDock(),
      exited: async () => {
        if (this.appProcess.pid === undefined || (await this.appProcess.running(this.appProcess.pid))) return false;
        this.forget();
        this.appProcess.drop();
        return true;
      },
      screenLocked: () => this.requireDriver().screenLocked(),
    });
    if (shown !== undefined) this.openWindows.launched(shown);
  }

  /**
   * `screen.activate()`: reads and acts in the window `id` names from now
   * on, rather than the focused one, until it closes or the app quits.
   */
  async activateWindow(id: string, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    const windows = await this.ownWindows(operation);
    if (!windows.some((window) => window.id === id)) throw notActionable('the window has closed; context.screens() lists the open ones');
    this.chosenWindow = id;
    // A point taken in the window read before is not in this one's coordinates: the next point action measures from the window now in use.
    this.points.forgetActive();
  }

  /**
   * `screen.close()`: closes the window `id` names as its close button does.
   * One that already closed is left alone.
   */
  async closeWindow(id: string, operation: EngineCall): Promise<void> {
    const { pid } = this.appProcess;
    if (pid === undefined) return;
    await this.input('close window', operation, (driver, inputId, timeoutMs) => driver.closeWindow(pid, id, inputId, timeoutMs)).catch((cause: unknown) => {
      // Already closed: the driver found no such window, and pressed nothing. One accessibility cannot read is still open.
      if (cause instanceof DriverFailure && cause.notDelivered && cause.code === 'WINDOW_NOT_FOUND' && cause.details.kind === undefined) return;
      // The app is open and the window is there: it has no close button, or accessibility cannot reach it.
      if (cause instanceof DriverFailure && cause.notDelivered && (cause.code === 'WINDOW_NOT_FOUND' || cause.code === 'ACTION_NOT_SUPPORTED')) throw notActionable(`close window: ${cause.message}`);
      throw translate(cause, 'close window', true);
    });
  }

  /** `screens.list`: the windows a test can name, the first one first and the rest in the order they were first listed. A listing that failed, or a locked screen's, is never none: it would pass for every window having closed. */
  async screens(operation: Pick<EngineCall, 'signal' | 'timeoutMs' | 'screenId'>): Promise<EngineScreenList> {
    if (operation.screenId !== undefined) this.requireApp();
    const windows = await this.ownWindows(operation, operation.screenId === undefined ? 'whileRunning' : 'appMustRun');
    const listed = this.openWindows.inOrder(windows);
    const { pid } = this.appProcess;
    if (listed.length === 0 && pid !== undefined && (await this.appProcess.running(pid))) this.unlessLocked();
    const active = this.activeWindow(windows)?.id;
    // URL filters read the listed location. The app and window label belongs only on observations.
    const screens = listed.map((window) => ({ id: window.id, title: window.title ?? '' }));
    return { screens, primaryId: this.openWindows.firstId, activeId: active };
  }

  /** `screens.activate`: `activateWindow` on the window a screen id names. */
  async activateScreen(screen: string, operation: EngineCall): Promise<void> {
    await this.activateWindow(await this.openScreen(screen, operation), operation);
  }

  /** `screens.close`: `closeWindow` on the window a screen id names. */
  async closeScreen(screen: string, operation: EngineCall): Promise<void> {
    await this.closeWindow(await this.openScreen(screen, operation), operation);
  }

  /** The open window a screen id names; `ACTION_FAILED` for one that closed, and for the first one while the app has no window. */
  private async openScreen(screen: string, operation: EngineCall): Promise<string> {
    this.requireApp();
    const where = this.named({ screenId: screen }, await this.ownWindows(operation, 'appMustRun'));
    if (where.kind !== 'window') throw closedWindow(screen);
    return where.id;
  }

  /** Where a call goes, by its `EngineCall.screenId`, in a listing made for that call. */
  private named({ screenId }: Pick<EngineCall, 'screenId'>, windows: readonly RawWindow[]): CallWindow {
    return this.openWindows.resolve(screenId, windows);
  }

  /**
   * The window a test made active, while the app still lists it. Once it
   * closed, commands follow the focused window again, as a closed tab hands
   * the screen to another. A locked screen lists no window, which is no proof
   * that one closed: it fails the read instead.
   */
  private activeChoice(windows: readonly RawWindow[]): string | undefined {
    const chosen = this.chosenWindow;
    if (chosen === undefined || windows.some((window) => window.id === chosen)) return chosen;
    this.unlessLocked();
    this.chosenWindow = undefined;
    this.points.forgetActive();
    return undefined;
  }

  /** The window a command reads or acts in: the one the test made active, else the first by `byPreference`. */
  private activeWindow(windows: readonly RawWindow[]): RawWindow | undefined {
    const chosen = this.activeChoice(windows);
    return chosen === undefined ? byPreference(windows)[0] : windows.find((window) => window.id === chosen);
  }

  /** `app.close()`: the app quit, as at the end of every test. A copy the session attached to is the user's, and is never quit. */
  async closeApp(signal: AbortSignal, timeoutMs: number): Promise<void> {
    await this.appProcess.quitLaunched(
      signal,
      timeoutMs,
      () => unsupported(`${this.appProcess.appName ?? 'the app'} is a copy the user started, which the session attached to; the engine never quits it. Ask the user to quit it`),
    );
  }

  /** Every binding of the screen before: after a launch or a quit, none names a control that still exists. */
  private forget(): void {
    this.opened = false;
    this.points.clear();
    this.chosenWindow = undefined;
    this.openWindows.reset();
    this.bindings.clear();
    this.ids.clear();
  }

  /** The node id for an identity: the one it had before, else a new one, never handed out before since the app launched. */
  private idFor(identity: string | undefined): string {
    let id = identity === undefined ? undefined : this.ids.get(identity);
    if (id === undefined) {
      id = `n${(this.sequence += 1)}`;
      if (identity !== undefined) this.ids.set(identity, id);
    }
    return id;
  }

  /**
   * Projects a snapshot, its node identities scoped to `scope`: the window
   * read, or the status items. An identity of that scope a complete snapshot
   * no longer has is retired: a control that went, or now has a look-alike
   * sibling, never passes its id on to another. A snapshot cut short retires
   * only the identities it saw a look-alike take. Another scope's identities
   * stay, so its controls keep their ids when it is read again. A snapshot
   * that left out items of a long list out of view retires as a complete one
   * does: it cannot tell an item that went from one out of view, and an
   * item's id kept for a later read could pass on to a new item named the
   * same.
   */
  private project(raw: RawSnapshot, scope: string, options: Pick<ProjectOptions, 'minimized' | 'origin' | 'offscreenItems'> & { readonly interactive: boolean }): ProjectedScreen {
    // An interactive read prunes the tree, a whole one does not: each keeps its own identities, so one never retires the other's ids.
    const prefix = `${scope}|${options.interactive ? 'i' : 'w'}|`;
    const used = new Set<string>();
    const shared = new Set<string>();
    const screen = projectSnapshot(
      raw,
      (identity) => {
        if (identity === undefined) return this.idFor(undefined);
        const scoped = `${prefix}${identity}`;
        used.add(scoped);
        return this.idFor(scoped);
      },
      { ...options, onLookAlike: (identity) => shared.add(`${prefix}${identity}`), priorIdOf: (identity) => this.ids.get(`${prefix}${identity}`) },
    );
    // A read that ran out of time saw only part of the window: what it did not reach may still be there, so only an identity it saw a twin take retires.
    const partial = raw.complete === false || raw.truncated === true;
    for (const identity of this.ids.keys()) if (identity.startsWith(prefix) && !used.has(identity) && (!partial || shared.has(identity))) this.ids.delete(identity);
    return screen;
  }

  // --- reading the screen ---

  /**
   * One snapshot of a window of the app the engine launched, projected: the
   * window `windowId` names, else the one the test made active (and no other
   * while it is open), else the focused one, the visible ones, and the rest, in
   * that order, the first one accessibility can read. `forMask` is a
   * read that only places secure fields: it reads every node even with
   * `snapshot: 'interactive'`, which leaves out a secure node with no action
   * of its own, and hands out no ids, so the ids of the screen the harness
   * holds stay as they are. `whole` reads every node too, with ids, for a
   * locator: a label left out of an interactive read would match nothing,
   * and a negative assertion on it pass. Only a locator's read lists the items
   * of a long list that are out of view (`offscreenItems`, which defaults to
   * `whole`), after the rest of the window: an observation leaves them out, so
   * what the window shows (its toolbar, column headers, search field, and the
   * rows on screen) fits the node budget however long the list is. A read of
   * the screen in use (no `windowId`, not `forMask`) has the app's status
   * items beside the window, and alone for an app with no window.
   * Undefined, an empty screen, before
   * `app.open()` and while the running app shows neither; a copy of the app
   * the engine did not launch is never read. A read that fails is no empty
   * screen, which would let a negative assertion pass: an app that quit is
   * `INVALID_STATE`, a locked screen is `ENGINE_FAILURE`, and windows none of
   * which could be read are a retryable `NODE_STALE`, so a locator reads
   * again until its deadline.
   */
  private async capture(operation: EngineCall, windowId?: string, forMask = false, whole = false, offscreenItems = whole): Promise<ProjectedScreen | undefined> {
    return this.readable(await this.readWindows(operation, windowId, forMask, whole, offscreenItems));
  }

  /** The screen of a read, as `capture` answers; throws the retryable `NODE_STALE` of a read that found windows and could read none. */
  private readable({ windows, candidates, screen }: WindowsRead): ProjectedScreen | undefined {
    if (screen !== undefined) return screen;
    // Only a dialog macOS put over the app is open: no screen of the app's own, and no empty one either.
    if (candidates === 0 && windows.some((window) => window.system === true)) {
      throw new EngineError('NODE_STALE', `only a system dialog is over ${this.appProcess.appName ?? 'the app'}; reading again`, { retryable: true, cause: UNREADABLE });
    }
    if (candidates === 0) return undefined;
    // A locked screen still lists the app's windows, none of them readable: say so rather than that each closed.
    this.unlessLocked();
    throw new EngineError('NODE_STALE', `no window of ${this.appProcess.appName ?? 'the app'} could be read through accessibility, or each closed while it was read`, { retryable: true, cause: UNREADABLE });
  }

  /** One read for `capture`: the app's windows, the first of those asked for that accessibility can read, and `where` the read went. */
  private async readWindows(operation: EngineCall, windowId?: string, forMask = false, whole = false, offscreenItems = whole): Promise<WindowsRead & { readonly where: CallWindow }> {
    const windows = await this.ownWindows(operation, 'appMustRun');
    const where: CallWindow = windowId === undefined ? this.named(operation, windows) : { kind: 'window', id: windowId };
    // The first window while the app has none is whichever opens next: no window the test made active stands in for it.
    const target = where.kind === 'active' ? this.activeChoice(windows) : where.kind === 'window' ? where.id : undefined;
    if (windows.length === 0 && this.appProcess.pid !== undefined) this.unlessLocked();
    // A window the list no longer has is closed: its identities go, so windows opened and closed one after another do not pile them up.
    const open = new Set(windows.map((window) => window.id));
    for (const identity of this.ids.keys()) {
      const scope = identity.slice(0, identity.indexOf('|'));
      if (scope !== STATUS_ITEMS && !open.has(scope)) this.ids.delete(identity);
    }
    this.points.keep(open);
    const candidates = target === undefined ? byPreference(windows) : windows.filter((window) => window.id === target);
    const read = { windows, candidates: candidates.length, where };
    const failures: DriverFailure[] = [];
    const { pid } = this.appProcess;
    if (pid === undefined) return { ...read, failures };
    const interactive = this.options.interactiveOnly && !forMask && !whole;
    let screen: ProjectedScreen | undefined;
    for (const window of candidates) {
      if (window.accessible === false) continue;
      // A mask needs only what is drawn, and an item out of view is not.
      const offscreen = offscreenItems && !forMask;
      try {
        const raw = await this.read('snapshot', operation, (driver, timeoutMs) => driver.snapshot({ pid, windowId: window.id, maxDepth: this.options.maxDepth, interactive, offscreenItems: offscreen, timeoutMs }));
        if (forMask) {
          let scratch = 0;
          return { ...read, failures, screen: projectSnapshot(raw, () => `mask${(scratch += 1)}`) };
        }
        const projected = this.project(raw, raw.window?.id ?? window.id, { minimized: window.minimized === true, interactive, offscreenItems: offscreen });
        const sheet = sheetKey(window);
        screen = sheet === undefined ? projected : { ...projected, sheet };
        break;
      } catch (cause) {
        // A panel accessibility cannot read, or a window that just closed: try the next one.
        if (cause instanceof DriverFailure && NO_WINDOW_CODES.has(cause.code)) {
          failures.push(cause);
          continue;
        }
        throw translate(cause, 'snapshot', false);
      }
    }
    // The status items belong to the screen in use, not to one window asked for by its id, and not to a window's pixels.
    // With no window of the app's own to read they are the screen, but under a system dialog only for an app with no
    // Dock icon: one with a Dock icon has a window coming, and its status items alone must not pass for its screen.
    const alone = screen === undefined && candidates.length === 0 && (!windows.some((window) => window.system === true) || !this.inDock());
    if (windowId === undefined && !forMask && (screen !== undefined || alone)) {
      const label = 'status items';
      const raw = await this.read(label, operation, (driver, timeoutMs) => driver.statusItems({ pid, maxDepth: this.options.maxDepth, interactive, offscreenItems, timeoutMs })).catch((cause: unknown) => {
        const error = translate(cause, label, false);
        throw screen === undefined && error instanceof EngineError && error.code === 'NODE_STALE' ? new EngineError('NODE_STALE', error.message, { retryable: true, cause: STATUS_ITEMS_UNREAD }) : error;
      });
      // An app that shows none any more has none of their identities left to keep.
      if (raw === null) for (const identity of this.ids.keys()) if (identity.startsWith(`${STATUS_ITEMS}|`)) this.ids.delete(identity);
      const items = raw === null ? undefined : this.project(raw, STATUS_ITEMS, { interactive, offscreenItems, ...(screen === undefined ? {} : { origin: screen.window }) });
      screen = screen === undefined || items === undefined ? (screen ?? items) : withStatusItems(screen, items);
    }
    return { ...read, failures, ...(screen === undefined ? {} : { screen }) };
  }

  /** Whether the launched app shows in the Dock. One that does not, such as a menu bar app, may never open a window: its status items alone are its screen. */
  private inDock(): boolean {
    const { pid } = this.appProcess;
    return pid === undefined || this.requireDriver().inDock(pid) !== false;
  }

  /** Throws `lockedScreen` while the screen is locked. */
  private unlessLocked(): void {
    if (this.requireDriver().screenLocked() === true) throw lockedScreen(this.appProcess.appName);
  }

  /** A launched process can answer reads while its first window is still opening. */
  private requireApp(): void {
    if (this.appProcess.pid === undefined) throw invalidState('the app is not running; open it with app.open()');
  }

  /** Throws `INVALID_STATE` unless the process the engine launched still runs. */
  private async requireRunning(): Promise<void> {
    const { pid } = this.appProcess;
    if (pid === undefined || (await this.appProcess.running(pid))) return;
    throw new EngineError('INVALID_STATE', `${this.appProcess.appName ?? 'the app'} quit (process ${pid}); open it again with app.open()`, { retryable: false, cause: QUIT });
  }

  /**
   * The windows of the process the engine launched; none before
   * `app.open()`. What an app that quit, and a listing that failed, come to
   * is `listing`'s to say (`WindowListing`).
   */
  private async ownWindows(operation: Pick<EngineCall, 'signal' | 'timeoutMs'>, listing: WindowListing = 'lenient'): Promise<readonly RawWindow[]> {
    const { pid } = this.appProcess;
    if (pid === undefined) return [];
    // An id another process took over since the app quit names none of its windows.
    if (!(await this.appProcess.running(pid))) {
      if (listing === 'appMustRun') await this.requireRunning();
      return [];
    }
    try {
      const windows = await this.read('list windows', operation, (driver) => driver.listWindows(pid));
      const own = windows.filter((window) => window.pid === undefined || window.pid === pid);
      this.openWindows.see(own);
      return own;
    } catch (cause) {
      if (!(cause instanceof DriverFailure && NO_WINDOW_CODES.has(cause.code))) throw translate(cause, 'list windows', false);
      switch (listing) {
        case 'lenient':
          return [];
        case 'appMustRun':
          await this.requireRunning();
          break;
        case 'whileRunning':
          if (!(await this.appProcess.running(pid))) return [];
      }
      // The process still runs, so the list failed, not the app: no empty screen, which would let a negative assertion pass.
      throw new EngineError('NODE_STALE', `the windows of ${this.appProcess.appName ?? 'the app'} could not be listed while it runs; reading again`, { retryable: true, cause });
    }
  }

  /** The window of the launched process a command reads or acts in. */
  private async ownWindow(operation: EngineCall): Promise<RawWindow | undefined> {
    return this.activeWindow(await this.ownWindows(operation));
  }

  async observe(context: EngineCall, options: EngineObserveOptions | undefined): Promise<EngineSnapshot> {
    this.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported(FULL_PAGE_REFUSAL);
    const operation = withDeadline(context);
    const read = await this.readWindows(operation);
    const screen = this.readable(read);
    if (screen === undefined) {
      return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'window' }, viewport: { width: 0, height: 0 } };
    }
    this.remember(screen.bindings.values());
    // The listing that found the window also places it among the ones `screens` lists: no second listing, and placed before
    // the capture, whose own listings can drop a window that closed since and reorder the rest.
    const listed = this.openWindows.inOrder(read.windows);
    const active = listed.findIndex((window) => window.id === screen.windowId);
    let withheld = false;
    const pixels = options?.pixels === true ? await this.pixelsFor(screen, operation).catch((cause: unknown) => {
      // Out of time or cancelled is no screenshot at all, and the observation with it.
      if (cause instanceof EngineError && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED')) throw cause;
      // A capture that failed (no Screen Recording permission) is no screenshot, as on the mobile engine, not masking that could not be proven.
      withheld = cause instanceof Error && cause.cause === UNMASKED;
      return undefined;
    }) : undefined;
    this.points.taken(read.where, pointIn(screen));
    // Pixels withheld for their secure fields still report the regions masked, none, so the harness reads masking it could not prove (MASKING_UNPROVEN), not a missing screenshot.
    return {
      ...this.snapshotOf(screen),
      ...(listed.length >= 2 && active >= 0 ? { screens: { count: listed.length, active } } : {}),
      ...(pixels === undefined ? (withheld ? { maskedRegionCount: 0 } : {}) : { pixels: pixels.pixels, maskedRegionCount: pixels.masked }),
    };
  }

  private snapshotOf(screen: ProjectedScreen): EngineSnapshot {
    const location = this.locationOf(screen.title);
    return {
      root: bounded(screen.root),
      viewport: screen.viewport,
      ...(screen.truncated ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
  }

  /** Where a window is, as `EngineSnapshot.location` says it: the app and the window's title. */
  private locationOf(title: string | undefined): string | undefined {
    const app = this.appProcess.appName;
    return app === undefined ? title : title === undefined ? app : `${app} › ${title}`;
  }

  async locate(expression: LocatorExpression, context: EngineCall): Promise<readonly SemanticNode[]> {
    // A field's placeholder names it when it has no label, so a placeholder query would read the same text twice; it is refused, as before.
    if (queryKinds(expression).has('placeholder')) {
      throw unsupported("the desktop engine names a field with no label by its placeholder, so find it with getByRole('textbox', name) or getByLabel(name)");
    }
    this.requireApp();
    const operation = withDeadline(context);
    // A locator reads the whole window whatever `snapshot` says, as on the mobile engine: the interactive read leaves out static text.
    const read = await this.readWindows(operation, undefined, false, true);
    const screen = this.readable(read);
    if (screen === undefined) return [];
    const handle = this.handle;
    if (handle?.traced === true && handle.onEvent !== undefined) {
      try {
        handle.onEvent({ type: 'snapshot', snapshot: this.snapshotOf(screen) });
      } catch {
        // The trace is evidence; a listener that throws never fails the step.
      }
    }
    // A read the deadline stopped is the locator's time running out: it answers as the timeout it is, so the wait ends on what its last whole read found (core never takes a cut read for an answer).
    if (screen.timedOut) throw new EngineError('OPERATION_TIMEOUT', 'the window could not be read whole before the deadline', { retryable: false });
    // A read cut short (by a stall, or at the depth limit) can leave out a match: no match would not prove a control absent, and one would not prove it the only one. The locator reads again until its deadline.
    if (screen.truncated) {
      throw new EngineError(
        'NODE_STALE',
        `the window was read only in part (the app did not answer for part of it, it is deeper than the ${this.options.maxDepth} levels a snapshot reads, which desktop({ maxDepth }) raises, or it holds more than the ${MAX_SNAPSHOT_NODES} elements it reads), so the matches cannot be counted`,
        { retryable: true },
      );
    }
    const matches = resolveExpression(expression, [screen.root]);
    // A read that left out items of a long list out of view holds everything the window shows, but an item left out is one more hidden node: only an expression that never matches one is answered from it. Any other reads again.
    if (screen.elided && !wholeInReadWithItemsOutOfView(expression, screen.root)) {
      throw new EngineError(
        'NODE_STALE',
        `the window holds a list too long to read whole (more than the ${MAX_SNAPSHOT_NODES} elements a snapshot reads), and the locator can match items of it out of view, so its matches cannot be counted; find the item with getByRole, narrow the list with the app's search field, a filter, or a sort, or scroll it into view`,
        { retryable: true },
      );
    }
    this.points.taken(read.where, pointIn(screen));
    this.remember(matches.flatMap((match) => screen.bindings.get(match.ref.id) ?? []));
    return matches;
  }

  // --- acting ---

  /** The binding of a node, which must be in the window the call names, else in the one a test made active. */
  private binding(ref: NodeRef, where: CallWindow): NodeBinding {
    const binding = this.bindings.get(ref.id);
    if (binding === undefined) throw new EngineError('NODE_STALE', `node ${ref.id} is not on the screen`, { retryable: true });
    // A status item's node is in no window: it is on every screen, the first one too while the app has no window.
    if (binding.windowId !== undefined && (where.kind === 'pendingFirst' || (where.kind === 'window' && binding.windowId !== where.id))) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is in another window than the one the call names`, { retryable: true });
    }
    // A node read before a test made another window active is not on the screen in use: the harness locates it again there.
    // A status item's node is in no window, and on the screen whichever window is active.
    if (where.kind === 'active' && this.chosenWindow !== undefined && binding.windowId !== undefined && binding.windowId !== this.chosenWindow) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is in another window than the active one`, { retryable: true });
    }
    return binding;
  }

  /** Brings a window of the app forward, and the app with it. Finding the window can wait on the app: a call given up on must not bring it forward later, over what the user or the next step is doing. */
  private async raise(pid: number, window: string, operation: EngineCall): Promise<void> {
    await this.input('focus window', operation, (driver, inputId, timeoutMs) => driver.focusWindow(pid, window, inputId, timeoutMs)).catch((cause: unknown) => Promise.reject(translate(cause, 'focus window', true)));
  }

  /**
   * Makes the window a call named the app's key window before a key goes to
   * it: macOS hands a key to the key window alone, so the window comes
   * forward first, and the app with it. `windows` is the listing the window
   * was found in. Nothing is sent unless the window is then shown to be key.
   */
  private async makeKey(window: string, windows: readonly RawWindow[], label: string, operation: EngineCall): Promise<void> {
    if (windows.find((candidate) => candidate.id === window)?.is_focused === true) return;
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    await this.raise(pid, window, operation);
    const forward = (await this.ownWindows(operation, 'appMustRun')).find((candidate) => candidate.id === window);
    if (forward === undefined) throw notActionable(`${label}: the window closed as it was brought forward; nothing was sent`);
    if (forward.is_focused !== true) {
      throw notActionable(`${label}: the window was brought forward but did not become the app's key window (another window, a sheet or a panel of the app, kept the keyboard), so a key would land elsewhere; nothing was sent`);
    }
  }

  /**
   * Keeps the newest binding of each node: an id names the same control in
   * every snapshot, and the newest snapshot's ref is the one to act on. A
   * control that has since gone keeps its last ref, which the driver
   * refuses as stale.
   */
  private remember(bindings: Iterable<NodeBinding>): void {
    const fresh = new Set<string>();
    for (const binding of bindings) {
      this.bindings.delete(binding.id);
      this.bindings.set(binding.id, binding);
      fresh.add(binding.id);
    }
    // The oldest go first, but never one just read: a screen larger than the cap keeps every node.
    for (const oldest of this.bindings.keys()) {
      if (this.bindings.size <= MAX_BINDINGS) break;
      if (!fresh.has(oldest)) this.bindings.delete(oldest);
    }
  }

  private refOf(binding: NodeBinding, action: string): string {
    if (binding.ref === undefined) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) is not a control the engine can ${action}`);
    return binding.ref;
  }

  async perform(ref: NodeRef, action: LocatorAction, context: EngineCall): Promise<void> {
    this.requireApp();
    const operation = withDeadline(context);
    // Taken before the first wait: a key this call sends belongs to the handle open when it began.
    const owner = this.handle;
    // Only a call that names a window lists them here: one that names none acts on the node's own window, as read.
    const listed = operation.screenId === undefined ? undefined : await this.ownWindows(operation, 'appMustRun');
    const where: CallWindow = listed === undefined ? { kind: 'active' } : this.named(operation, listed);
    if (ref.id === ROOT_ID) {
      // The window is in view unless it is minimized: toHaveScreenshot on a window locator scrolls it into view first.
      if (action.kind === 'scrollIntoView') {
        const shown = await this.capture(operation);
        if (shown === undefined || shown.root.states?.hidden === true) throw notActionable('the window is not on screen (minimized, or closed), so it cannot be brought into view');
        return;
      }
      if (action.kind !== 'swipe') throw notActionable(`the window takes swipe and scrollIntoView only, not ${action.kind}; act on a node`);
      // The root is the window as it is now: read it again, since a locate or a restart may have moved on from the last observation.
      const screen = await this.capture(operation);
      if (screen !== undefined) this.remember(screen.bindings.values());
      const axis = action.direction === 'left' || action.direction === 'right' ? 'horizontal' : 'vertical';
      const target = screen?.scrollTargets?.[axis];
      if (target === undefined && screen?.cutShort === true) throw partialRead(`what in it scrolls ${axis === 'vertical' ? 'up and down' : 'sideways'}`);
      if (target === undefined) throw notActionable(`the window has nothing that scrolls ${axis === 'vertical' ? 'up and down' : 'sideways'}`);
      await this.scroll(this.binding({ id: target, revision: '' }, where), action.direction, action.momentum, operation);
      return this.settle(operation);
    }
    const binding = this.binding(ref, where);
    switch (action.kind) {
      case 'tap': {
        const scrolled = await this.shown(binding, 'tap', operation);
        const click = (): Promise<void> => this.refCommand('click', binding, operation);
        if (scrolled) await afterChange('click', click);
        else await click();
        break;
      }
      case 'secondaryTap':
        // The driver checks the control offers a context menu, live, before it scrolls one out of view into view (or
        // refuses one it cannot reach), and counts a failure after that scroll as delivered: the observed actions may be
        // from a read that stalled, which proves no menu absent.
        await this.refCommand('rightClick', binding, operation);
        break;
      case 'doubleTap':
        // A double click needs the real pointer; declared with `physicalInput` alone. A node with no ref (a plain view, text) takes it at its center.
        if (binding.ref === undefined) return await this.pointAtNode(binding, 'doubleTap', where, operation);
        await this.refCommand('doubleClick', binding, operation);
        break;
      case 'focus':
        await this.refCommand('focus', binding, operation);
        break;
      case 'clear':
        await this.refCommand('clear', binding, operation);
        break;
      case 'check':
      case 'uncheck':
        // The driver reads the live state, so a box already right gets nothing; the observed state may be stale. A box it
        // must press while a scroll area holds it out of view is scrolled into view first, or refused, as a tap is.
        await this.refCommand(action.kind, binding, operation);
        break;
      case 'scrollIntoView':
        // A node outside the window is read offscreen, as hidden, so one not hidden is in view already. It is scrolled only when it
        // can be (a ref and the driver's ScrollTo): most static text has no ref, and a button need not take the scroll action, which an
        // element screenshot asks for before it captures.
        if (binding.states?.hidden !== true && (binding.ref === undefined || !binding.actions.includes('ScrollTo'))) break;
        await this.refCommand('scrollTo', binding, operation);
        break;
      case 'hover':
        if (binding.ref === undefined) return await this.pointAtNode(binding, 'hover', where, operation);
        await this.refCommand('hover', binding, operation);
        break;
      case 'fill':
        await this.refCommand('setValue', binding, operation, { value: action.value });
        break;
      case 'press': {
        // A key the engine cannot press is refused before focus moves, and so is one this Mac's keyboard layout cannot type (a digit shortcut on AZERTY).
        const combo = toCombo(action.key, this.platform);
        const window = binding.windowId;
        if (window === undefined) throw notActionable(`node ${binding.id} belongs to a status item, in no window, and a key goes through a window; fill() sets a field's text there`);
        await this.read('press', operation, (driver) => driver.checkCombo(combo)).catch((cause: unknown) => Promise.reject(translate(cause, 'press', false)));
        // With `physicalInput` the key goes through the real keyboard to the window in front: the control's window comes forward
        // first, so a control in a window a test made active while another held the keyboard can take focus. The checks
        // below still run before the key.
        if (this.options.physicalInput && this.appProcess.pid !== undefined) await this.raise(this.appProcess.pid, window, operation);
        // A call that names the window sends its key there, whichever window holds the keyboard: it is made the key window first.
        else if (listed !== undefined) await this.makeKey(window, listed, `press ${action.key}`, operation);
        await this.refCommand('focus', binding, operation);
        try {
          // The key goes to the process, which hands it to its key window: with another window that could be it, the control's must be the one shown focused.
          // A window on another Space, which the window list shows as not visible, is still the control's: with `physicalInput` the press brings it forward.
          const windows = await this.ownWindows(operation);
          const home = windows.find((candidate) => candidate.id === window);
          if (home === undefined) throw notActionable(`the window node ${binding.id} was read in is gone`);
          if (home.minimized === true) throw notActionable(`the window node ${binding.id} was read in is minimized, so no key reaches it`);
          const rivals = windows.filter((candidate) => candidate.id !== window && candidate.visible !== false && candidate.minimized !== true);
          if (rivals.length > 0 && home.is_focused !== true) {
            throw notActionable(`node ${binding.id} is in a window that cannot be shown to be the app's key window, so the key could land in another window`);
          }
          // Focusing can hand focus on (a dialog it opens): the driver sends the key only while the control's own element still holds it.
          await this.sendKey(combo, window, `press ${action.key}`, operation, owner, binding.ref);
        } catch (cause) {
          // The focus already moved: a retry of the whole press would focus the control a second time, which an app's focus handler sees.
          if (cause instanceof EngineError && cause.retryable) {
            throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `press ${action.key}: ${cause.message} (the control was already focused)`, { retryable: false, cause });
          }
          throw cause;
        }
        break;
      }
      case 'selectOption':
        await this.select(binding, optionLabel(action.value), operation);
        break;
      case 'swipe':
        await this.scroll(binding, action.direction, action.momentum, operation);
        break;
      case 'longPress':
      case 'setInputFiles':
      case 'setInputFilePayloads':
      case 'dragTo':
        // Not declared in `actions` (engine.ts), so the harness never sends them; kept exhaustive.
        throw unsupported(`the desktop engine cannot perform ${action.kind}`);
    }
    await this.settle(operation);
  }

  /** The agent reads the screen right after acting, so its actions let the UI settle first; a test's own steps verify with `expect`. */
  private async settle(operation: EngineCall): Promise<void> {
    if (operation.origin === 'agent') await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
  }

  /**
   * Refuses a tap on a node the read found off screen, which accessibility would press all the same: one a scroll area
   * holds out of view. When the driver can scroll it into view, it does, and answers only once the element shows: a
   * fresh read could not tell a look-alike node that moved from its siblings.
   */
  private async shown(binding: NodeBinding, what: string, operation: EngineCall): Promise<boolean> {
    if (binding.states?.hidden !== true) return false;
    // Only a node a scroll area holds out of view is scrolled: the driver checks it shows by its frame and the scroll
    // areas around it, which a minimized window or a collapsed control would pass unchanged.
    if (binding.scrolledOut === true && binding.ref !== undefined && binding.actions.includes('ScrollTo')) {
      await this.refCommand('scrollTo', binding, operation);
      return true;
    }
    throw notActionable(`node ${binding.id} is not on screen, so a ${what} would reach a control the user cannot; scroll it into view first`);
  }

  /** One action on a node's ref, failures translated. */
  private async refCommand(action: string, binding: NodeBinding, operation: EngineCall, extra: { value?: string; direction?: string; pages?: number; physical?: boolean } = {}): Promise<void> {
    try {
      await this.tryRef(action, binding, operation, extra);
    } catch (cause) {
      throw translate(cause, action, true);
    }
  }

  /** One action on a node's ref, a failure left as the driver reported it so a caller can tell what was sent. */
  private async tryRef(action: string, binding: NodeBinding, operation: EngineCall, extra: Pick<ActOptions, 'value' | 'direction' | 'pages' | 'physical'> = {}): Promise<unknown> {
    const ref = this.refOf(binding, action);
    return await this.input(action, operation, (driver, inputId, timeoutMs) => driver.act({ ref, action, inputId, timeoutMs, ...extra }));
  }

  /**
   * Chooses an option of a list or dropdown, never by setting the value,
   * which would put a missing option in an editable combo box as free text:
   * one is refused. For a pop-up button the driver opens its menu, chooses
   * the item, checks the button shows it, and closes the menu again when the
   * option is missing. A stale ref is `NODE_STALE`, so the harness locates
   * the list again. A failure after the menu opened stays one that may have
   * chosen something; a menu the driver could not close is named, since it
   * covers the window for the steps after.
   */
  private async select(binding: NodeBinding, label: string, operation: EngineCall): Promise<void> {
    // An editable combo box takes any text: a missing option would land in it as free text.
    if (binding.role === 'combobox' && binding.actions.includes('SetValue')) {
      throw unsupported(`this combo box is editable and takes any text, so a select of "${label}" could not tell a missing option from a chosen one; fill() it and check its value`);
    }
    try {
      await this.tryRef('select', binding, operation, { value: label });
    } catch (cause) {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.code === 'ELEMENT_NOT_FOUND') throw notActionable(`the list has no option "${label}"`);
      if (cause instanceof DriverFailure && !cause.notDelivered && cause.details.menu === 'open') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `select "${label}": ${cause.message}. The list's menu is still open`, { retryable: false, cause });
      }
      throw translate(cause, `select "${label}"`, true);
    }
  }

  private async scroll(binding: NodeBinding, direction: string, momentum: string | undefined, operation: EngineCall): Promise<void> {
    const pages = momentum === 'fast' ? SWIPE_PAGES.fast : momentum === 'slow' ? SWIPE_PAGES.slow : SWIPE_PAGES.none;
    await this.refCommand('scroll', binding, operation, { direction, pages });
  }

  /** A pointer action at the center of a node the driver gave no ref, through the checks a point action makes: the node's window forward, the point inside it. */
  private async pointAtNode(binding: NodeBinding, kind: 'hover' | 'doubleTap', where: CallWindow, operation: EngineCall): Promise<void> {
    const what = kind === 'hover' ? 'hover' : 'double-click';
    if (binding.windowId === undefined) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) has no box on screen to ${what}`);
    if (binding.states?.hidden === true) throw notActionable(`node ${binding.id} is not on screen; scroll it into view first`);
    // With no ref, the driver cannot check the node is still there: the pointer goes where a fresh read of its window finds it now, or nowhere.
    // The box it was read with could hold what replaced it, and a node with a stable id may have moved.
    const now = await this.capture(operation, binding.windowId, false, !binding.interactive, binding.offscreenItems);
    if (now?.cutShort === true) throw partialRead(`whether node ${binding.id} is still on screen`);
    // A read stopped at the depth limit left out what is below some nodes: a control at the center may be one of them.
    if (kind === 'doubleTap' && now?.truncated === true) {
      throw new EngineError('NODE_STALE', `the window was read only in part (it is deeper than the ${this.options.maxDepth} levels a snapshot reads, which desktop({ maxDepth }) raises, or holds more than the ${MAX_SNAPSHOT_NODES} elements it reads), so what is at the center of node ${binding.id} cannot be told`, { retryable: true });
    }
    const fresh = [...(now?.bindings.values() ?? [])].find((candidate) => sameNode(candidate, binding));
    if (fresh === undefined) throw new EngineError('NODE_STALE', `node ${binding.id} (${binding.role ?? 'unknown'}) is no longer on screen; observe again`, { retryable: true });
    if (fresh.states?.hidden === true) throw notActionable(`node ${binding.id} is not on screen; scroll it into view first`);
    const rect = fresh.rect;
    if (rect === undefined || rect.width <= 0 || rect.height <= 0) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) has no box on screen to ${what}`);
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    // A point names no element: the driver's check takes any control of the window there. Any other control at this node's center (a button inside it, even one reaching past its box, or one laid over it) would take the double-click, so it is refused here, from the same read. The node's ancestors hold the point by being around it, and only one that takes a press of its own (a button the text is in) takes the click, as the driver judges it. A hover presses nothing.
    if (kind === 'doubleTap') {
      const around = new Set(now === undefined ? [] : ancestors(now.root, fresh.id));
      const other = [...(now?.bindings.values() ?? [])].find(
        (candidate) =>
          candidate.id !== fresh.id &&
          (!around.has(candidate.id) || pressable(candidate)) &&
          candidate.ref !== undefined &&
          candidate.states?.hidden !== true &&
          candidate.rect !== undefined &&
          holds(candidate.rect, center),
      );
      if (other !== undefined) throw notActionable(`a ${other.role ?? 'control'} is at the center of node ${binding.id}, so a double-click there would press it; act on that control instead`);
    }
    this.points.taken(where, { id: binding.windowId, sheet: now?.sheet });
    // Coming forward can reveal a control over the node: the driver checks after the move that none is under a double-click.
    await this.pointerAt(center, { kind }, operation, kind === 'doubleTap');
  }

  /** Physical pointer input at a point in the window: only with `physicalInput`, and only then declared. */
  async performAt(point: ViewportPoint, action: PointerAction, context: EngineCall): Promise<void> {
    this.requireApp();
    await this.pointerAt(point, action, context, false);
  }

  /**
   * `performAt`, and `content` when the point is on a node with no ref, which takes no click of its own: the driver
   * then refuses a control under the pointer after the move, not only another window.
   */
  private async pointerAt(point: ViewportPoint, action: PointerAction, context: EngineCall, content: boolean): Promise<void> {
    const operation = withDeadline(context);
    if (action.kind !== 'hover' && action.kind !== 'tap' && action.kind !== 'doubleTap' && action.kind !== 'secondaryTap') {
      throw unsupported(`the desktop engine cannot perform ${action.kind} at a point`);
    }
    // The point is in the observed window's coordinates: find that window where it is now (it may have moved), or the app's own window before any observation.
    const windows = await this.ownWindows(operation, operation.screenId === undefined ? 'lenient' : 'appMustRun');
    const where = this.named(operation, windows);
    // A call that names a window measures in that one, and from the sheet its last read there saw.
    const observed = this.points.observed(where);
    const measured = where.kind === 'window' ? where.id : observed?.id;
    const target = where.kind === 'active' && measured === undefined ? this.activeWindow(windows) : windows.find((candidate) => candidate.id === measured);
    const window = target?.bounds;
    if (target === undefined || window === undefined) throw notActionable('the window the point was taken from is no longer on screen; observe again');
    if (point.x < 0 || point.y < 0 || point.x >= window.width || point.y >= window.height) {
      throw notActionable(`(${point.x}, ${point.y}) is outside the ${window.width}x${window.height} window; a click there would land on another app`);
    }
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    // Physical input lands on whatever is frontmost at the point: bring the window forward first.
    await this.raise(pid, target.id, operation);
    // Coming forward can move the window (onto another space, out from under the menu bar): the click is measured from where it is now.
    const forward = (await this.ownWindows(operation)).find((candidate) => candidate.id === target.id);
    const focused = forward?.bounds;
    if (forward === undefined || focused === undefined) throw notActionable('the window the point was taken from closed as it was brought forward; observe again');
    // A click carries no window, only screen coordinates: if another window (a sheet, a panel the app raised) took focus as this one came forward, it could be the one under the point.
    if (forward.is_focused !== true) throw notActionable('another window took focus as the window the point was taken from was brought forward, and could be under the point; observe again');
    // A sheet counts as its window's focus, for keys. The point was taken on the sheet there then (in the observation, or as this action began when none came first): one that opened since could cover it, one that closed uncovered what was under it, and one in its place is another.
    const sheetThen = observed === undefined ? sheetKey(target) : observed.sheet;
    const sheetNow = sheetKey(forward);
    if (!sameSheet(sheetNow, sheetThen)) {
      const what = sheetThen === undefined ? 'a sheet opened over the window' : sheetNow === undefined ? 'the sheet the point was taken on closed' : 'another sheet took the place of the one the point was taken on';
      throw notActionable(`${what} since the point was taken, and the click could land on something else; observe again`);
    }
    if (point.x >= focused.width || point.y >= focused.height) {
      throw notActionable(`(${point.x}, ${point.y}) is outside the ${focused.width}x${focused.height} window; a click there would land on another app`);
    }
    // Unrounded: the driver takes fractional points, and rounding could carry a point past the window's edge.
    const kind = action.kind;
    // The driver checks the window again after the move, before the click: a sheet or window that opens meanwhile would take it.
    const takes = {
      pid,
      windowId: target.id,
      sheet: sheetNow !== undefined,
      ...((sheetNow === undefined || sheetNow === UNKNOWN_SHEET ? {} : { sheetId: sheetNow }) satisfies Partial<PointerTarget>),
      ...((content ? { content } : {}) satisfies Partial<PointerTarget>),
    };
    await this.input(kind, operation, (driver, inputId, timeoutMs) => driver.pointer(focused.x + point.x, focused.y + point.y, kind, inputId, timeoutMs, takes)).catch((cause: unknown) => Promise.reject(translate(cause, kind, true)));
    await this.settle(operation);
  }

  /** The keyboard capability's `type`: keystrokes into the focused field, which a fresh snapshot names. */
  async typeText(text: string, options: { readonly replace: boolean }, context: EngineCall): Promise<void> {
    this.requireApp();
    // Refused before anything is sent: with replace, the select-all and delete would already have emptied the field.
    if (text.includes('\0')) throw notActionable('a NUL character cannot be typed');
    const operation = withDeadline(context);
    const owner = this.handle;
    // A call that names a window types into that one: it is made the key window before its focused field is read.
    const where = await this.keyWindow('type', operation);
    if (where.kind === 'pendingFirst') await this.noWindowForKey();
    const screen = await this.capture(operation);
    if (screen === undefined && this.appProcess.pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    const focused = screen === undefined ? undefined : [...screen.bindings.values()].find((binding) => binding.ref !== undefined && binding.states?.focused === true);
    // A read that ran out of time may stop short of the focused field: no proof that none has focus.
    if (focused === undefined && screen?.cutShort === true) throw partialRead('which field has keyboard focus');
    if (focused === undefined) throw notActionable('no field has keyboard focus; tap or focus the field first');
    // Text goes only into a control that takes it; a list or button with focus would take the select-all and delete as commands.
    if (!focused.actions.includes('TypeText')) {
      throw notActionable(`the ${focused.role ?? 'control'}${focused.name === undefined ? '' : ` "${focused.name}"`} that has keyboard focus takes no text; tap or focus a text field first`);
    }
    if (focused.windowId === undefined) throw notActionable('the field that has keyboard focus belongs to a status item, in no window, and typing goes through a window; fill() sets its text');
    // Keystrokes, so the app's key handlers run; with `physicalInput` they go through the real keyboard.
    const type = (): Promise<unknown> => this.tryRef('type', focused, operation, { value: text, physical: this.options.physicalInput });
    if (options.replace) {
      // Cleared as on a keyboard, select all and then delete: the app's key handlers see the delete, and a field that takes keys but refuses an accessibility write is cleared too.
      const window = focused.windowId;
      await this.selectAll(focused, window, operation, owner);
      // The app may move focus on select all, and the delete's handler on from an emptied field: the driver sends the
      // delete, and then types, only while the field's own element still holds the app's focus, and never focuses it back.
      await afterChange('delete the selection', () => this.sendKey('backspace', window, 'delete the selection', operation, owner, focused.ref));
      await afterChange('type', type);
    } else await type().catch((cause: unknown) => Promise.reject(translate(cause, 'type', true)));
    await this.settle(operation);
  }

  /**
   * Selects all the text of the focused field. Through accessibility first:
   * Cmd+A sent to a Mac app in the background goes to its menu bar, not the
   * field, and selects nothing, so the delete after it would remove one
   * character; Windows takes Ctrl+A from the real keyboard only. A field whose
   * selection cannot be set gets the key only with `physicalInput`, through
   * the real keyboard; without it, nothing is sent.
   */
  private async selectAll(focused: NodeBinding, window: string, operation: EngineCall, owner: OpenHandle | undefined): Promise<void> {
    try {
      await this.tryRef('selectAll', focused, operation);
    } catch (cause) {
      if (!(cause instanceof DriverFailure && cause.notDelivered && cause.code === 'ACTION_NOT_SUPPORTED')) throw translate(cause, 'select all', true);
      if (!this.options.physicalInput) {
        throw notActionable("the focused field's text cannot be selected through accessibility, and Select All sent to an app in the background selects nothing; use fill(), or set desktop({ physicalInput: true })");
      }
      await this.sendKey(toCombo('ControlOrMeta+a', this.platform), window, 'select all', operation, owner, focused.ref);
    }
  }

  /** One key to whatever holds focus in the app's window. */
  async pressKey(key: string, context: EngineCall): Promise<void> {
    this.requireApp();
    const operation = withDeadline(context);
    const owner = this.handle;
    const combo = toCombo(key, this.platform);
    const where = await this.keyWindow(`press ${key}`, operation);
    const window = where.kind === 'window' ? where.id : where.kind === 'active' ? (await this.ownWindow(operation))?.id : undefined;
    if (window === undefined) await this.noWindowForKey();
    else await this.sendKey(combo, window, `press ${key}`, operation, owner);
    // As after every other agent action: the app reacts to the key before the agent reads the screen again.
    await this.settle(operation);
  }

  /** Where a call's keys go; a window it names is made the app's key window first. */
  private async keyWindow(label: string, operation: EngineCall): Promise<CallWindow> {
    if (operation.screenId === undefined) return { kind: 'active' };
    const windows = await this.ownWindows(operation, 'appMustRun');
    const where = this.named(operation, windows);
    if (where.kind === 'window') await this.makeKey(where.id, windows, label, operation);
    return where;
  }

  /** Throws for a key with no window to go to: the app is not running, or runs with none open. */
  private async noWindowForKey(): Promise<never> {
    if (this.appProcess.pid === undefined || !(await this.appProcess.running(this.appProcess.pid))) throw invalidState('the app is not running; open it with app.open()');
    // Most apps run on with their last window closed: a key goes to a window, so none can be sent. A locked screen lists
    // none of the windows it hides, so it is no proof of that.
    this.unlessLocked();
    throw notActionable(`${this.appProcess.appName ?? 'the app'} runs but has no window, so no key can reach it; nothing was sent`);
  }

  /**
   * Sends one key combo to the launched process's window; with `focusedRef`, only while that control still holds the
   * app's focus, checked by the driver right before the key goes. Without `physicalInput`
   * the key goes into the process's event queue, which hands it to its key
   * window, so the driver sends it only while the window named is that one.
   * With `physicalInput`, the driver brings the window forward and presses the key
   * on the real keyboard.
   *
   * On macOS without `physicalInput`, Select All, Copy, Cut, and Paste into an app in the background are done on its
   * focused text through accessibility: the text a Copy or Cut takes is kept in `copied`, and a Paste inserts it. A Copy
   * or Cut sent as a key first saves the user's clipboard, which `releaseClipboard` puts back.
   *
   * `owner` is the handle open when the call began, taken before its first wait: once another handle took its place,
   * nothing is sent.
   */
  private async sendKey(combo: string, window: string, label: string, operation: EngineCall, owner: OpenHandle | undefined, focusedRef?: string): Promise<void> {
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    const physical = this.options.physicalInput;
    // The handle the call began under closed during its reads: its key, and a Paste of its text, must not reach the
    // app the next handle uses, nor a Copy fill that handle's buffer.
    if (this.handle !== owner) throw invalidState(`${label}: the context that asked for the key closed before the key went to the driver; nothing was sent`);
    const paste = this.copied;
    try {
      const optional = {
        ...(focusedRef === undefined ? {} : { focusedRef }),
        ...(this.clipboardHolder === undefined ? {} : { clipboardHolder: this.clipboardHolder }),
        ...(paste === undefined ? {} : { paste }),
      } satisfies Partial<PressOptions>;
      const pressed = await this.input(label, operation, (driver, inputId, timeoutMs) => driver.press({ pid, windowId: window, combo, physical, backgroundEdits: true, inputId, timeoutMs, ...optional }));
      if (pressed.copied !== undefined && this.handle === owner) this.copied = pressed.copied;
    } catch (cause) {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.details.cause === 'exact_window_focus_unconfirmed') {
        throw notActionable(`${label}: the window is not the app's key window, so a key sent to the app would land in another; nothing was sent`);
      }
      throw translate(cause, label, true);
    }
  }

  // --- pixels ---

  /** A PNG of the window, secure fields masked, cut to `options.clip` when it names one. */
  async screenshot(options: EngineScreenshotOptions, context: EngineCall): Promise<Uint8Array<ArrayBuffer>> {
    this.requireApp();
    if (options.fullPage === true) throw unsupported(FULL_PAGE_REFUSAL);
    const operation = withDeadline(context);
    const screen = await this.capture(operation);
    // `capture` already refused an app that quit and a locked screen, so with a launched process, the app runs with no window.
    if (screen === undefined) {
      throw this.appProcess.pid === undefined ? invalidState('the app has no window to capture; open it with app.open()') : notActionable(`${this.appProcess.appName ?? 'the app'} runs but has no window to capture`);
    }
    const { pixels } = await this.pixelsFor(screen, operation, options.clip);
    return pixels.data;
  }

  /**
   * The window's pixels with every secure field painted over. The fields
   * come from the snapshot taken just before, and the window is read again
   * after the capture: a secure field without bounds, a partial snapshot, or
   * a field that moved in between withholds the image rather than ship it
   * unproven. That is a refusal of policy, `POLICY_DENIED`, as on the mobile
   * engine: the image could hold a credential. A window with no secure field
   * that closed, changed size, or was read in part because the read ran out
   * of time is a capture that failed, and the next one may work. `clip`, in
   * the window's points, keeps that part of the masked image.
   */
  private async pixelsFor(observed: ProjectedScreen, operation: EngineCall, clip?: EngineScreenshotOptions['clip']): Promise<{ pixels: ObservationPixels & { readonly data: Uint8Array<ArrayBuffer> }; masked: number }> {
    if (observed.windowId === undefined) throw notActionable(`${this.appProcess.appName ?? 'the app'} has no window to capture: a screenshot is of a window, and its status items are in none`);
    const unmasked = (reason: string): ConfigurationError => new ConfigurationError('POLICY_DENIED', `${reason}, so the screenshot is withheld`, { cause: UNMASKED });
    // The secure fields come from a whole read of the window, never an interactive one, which can leave a secure node out.
    const screen = this.options.interactiveOnly ? await this.capture(operation, observed.windowId, true) : (observed.windowRead ?? observed);
    if (screen?.windowId === undefined) throw new EngineError('ENGINE_FAILURE', 'the window closed before it could be captured', { retryable: false });
    const windowId = screen.windowId;
    // The image goes out beside the observed tree: a window that changed size since that read would pair it with the wrong viewport and boxes.
    if (screen.viewport.width !== observed.viewport.width || screen.viewport.height !== observed.viewport.height) {
      throw new EngineError('ENGINE_FAILURE', 'the window changed size between the read and the capture', { retryable: false });
    }
    const secure = screen.secureRects;
    if (secure === undefined) throw unmasked('a secure field on screen has no bounds to mask');
    // A snapshot cut short can leave out a secure field, which would then go unmasked.
    if (screen.truncated) {
      // One that ran out of time and saw no secure field may read whole next time: a capture that failed, not a refusal.
      if (screen.cutShort && secure.length === 0) throw new EngineError('ENGINE_FAILURE', 'the window was read only in part, as the read ran out of time, so it cannot be shown to hold no secure field', { retryable: false });
      throw unmasked(
        screen.cutShort
          ? 'the snapshot did not read the whole window, so a secure field may be missing from it'
          : `the window is deeper than desktop({ maxDepth }) reads (${this.options.maxDepth} levels), or holds more than the ${MAX_SNAPSHOT_NODES} elements a snapshot reads, so a secure field may be missing from the read`,
      );
    }
    // Keep the unmasked capture in the private directory until cleanup below.
    const directory = await mkdtemp(path.join(this.appProcess.home ?? tmpdir(), 'shot-'));
    try {
      const file = path.join(directory, 'window.png');
      const shot = await this.read('screenshot', operation, (driver, timeoutMs) => driver.screenshot({ windowId, path: file, timeoutMs })).catch((cause: unknown) =>
        Promise.reject(translate(cause, 'screenshot', false)),
      );
      // The snapshot and the capture are two calls: read the window again, and withhold the image if a secure field moved, came, or went between them.
      const after = await this.capture(operation, windowId, true).catch((cause: unknown) => {
        if (cause instanceof EngineError && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED')) throw cause;
        // The image holds a secure field the read after it could not place: that is masking not proven, not a capture that failed.
        if (secure.length > 0) throw unmasked('the window could not be read again after the capture, so its secure fields cannot be placed');
        throw cause;
      });
      if (after === undefined || after.windowId !== windowId || after.truncated || !sameRects(after.secureRects, secure) || after.viewport.width !== screen.viewport.width || after.viewport.height !== screen.viewport.height) {
        // Only a secure field, seen in either read or possibly below the depth a read stops at, makes this a matter of masking; a read that ran out of time is tried again.
        if (secure.length > 0 || (after !== undefined && ((after.truncated && !after.cutShort) || after.secureRects?.length !== 0))) throw unmasked('the window changed while it was captured, so its secure fields cannot be placed');
        throw new EngineError('ENGINE_FAILURE', 'the window closed or changed size while it was captured', { retryable: false });
      }
      const scale = typeof shot.scale_factor === 'number' && shot.scale_factor > 0 ? shot.scale_factor : 1;
      const raw = new Uint8Array(await readFile(file));
      const expected = { width: Math.round(screen.viewport.width * scale), height: Math.round(screen.viewport.height * scale) };
      const rects: Rect[] = secure.map((rect) => ({ x: rect.x * scale, y: rect.y * scale, width: rect.width * scale, height: rect.height * scale }));
      const scaledClip = clip === undefined ? undefined : { x: clip.x * scale, y: clip.y * scale, width: clip.width * scale, height: clip.height * scale };
      const result = await windowPng(raw, expected, rects, scaledClip);
      if (result.kind === 'mismatch') {
        const mismatch = `the window capture (${await describeCapture(raw)}) does not match the window's ${expected.width}x${expected.height} pixels`;
        if (rects.length > 0) throw unmasked(`${mismatch}, so its secure fields cannot be placed`);
        throw new EngineError('ENGINE_FAILURE', mismatch, { retryable: false });
      }
      if (result.kind === 'outside') {
        throw new TestError('INVALID_ARGUMENT', `the clip (${clip?.width}x${clip?.height} at ${clip?.x}, ${clip?.y}) is outside the ${screen.viewport.width}x${screen.viewport.height} window`);
      }
      // Masking runs off the event loop; a capture cancelled meanwhile is not returned.
      if (operation.signal.aborted) throw abortError(operation.signal, 'screenshot');
      return { pixels: { data: result.data, mediaType: 'image/png', scale }, masked: rects.length };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  // --- plumbing ---

  private requireDriver(): DesktopDriver {
    if (this.driver === undefined) throw invalidState('the desktop engine is not initialized');
    return this.driver;
  }

  /** A driver call that reads: refused once the budget is spent, its failure left untranslated for the caller. */
  private read<T>(label: string, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>, start: (driver: DesktopDriver, timeoutMs: number) => Promise<Envelope<T>>): Promise<T> {
    return this.driverCall(start, { label, input: false, signal: operation.signal, timeoutMs: operation.timeoutMs });
  }

  /** Cancels input the driver has yet to send when the call ends early. The caller translates any failure. */
  private input<T>(label: string, operation: EngineCall, start: (driver: DesktopDriver, inputId: number, timeoutMs: number) => Promise<Envelope<T>>): Promise<T> {
    const inputId = this.requireDriver().inputId();
    return this.driverCall((driver, timeoutMs) => start(driver, inputId, timeoutMs), {
      label,
      input: true,
      signal: operation.signal,
      timeoutMs: operation.timeoutMs,
      onCutOff: () => this.driver?.cancelInput(inputId),
    });
  }

  private async driverCall<T>(start: (driver: DesktopDriver, timeoutMs: number) => Promise<Envelope<T>>, options: DriverCall): Promise<T> {
    const driver = this.requireDriver();
    // Nothing is sent once the operation's budget is spent: a later step of an action never starts past the deadline.
    if (options.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', `${options.label}: the operation's budget ran out before it was sent`, { retryable: false, cause: NOT_SENT });
    // A read the driver stops at its deadline answers with what it read, marked incomplete: it must answer before the call is cut off.
    const driverMs = options.input ? options.timeoutMs : Math.max(options.timeoutMs - READ_ANSWER_MARGIN_MS, options.timeoutMs / 2);
    return await call(() => start(driver, driverMs), options);
  }
}

/**
 * Runs the input that follows one that already changed the app (a clear
 * before a type): its failure, whatever the driver says it sent, is
 * `ACTION_MAY_HAVE_COMMITTED`, so the step is never repeated as if nothing
 * happened.
 */
async function afterChange(label: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (cause) {
    // Only the driver's own failure is unnamed: an engine error already says which command it is.
    const message = cause instanceof DriverFailure ? `${label}: ${cause.message}` : (cause as Error).message;
    throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${message} (an earlier command of this step changed the app)`, { retryable: false, cause });
  }
}
