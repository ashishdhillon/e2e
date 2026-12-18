/**
 * The running app: one launch of the Electron binary, the page targets it
 * opens attached and registered as windows, its main process reached over
 * the inspector when it has one, and a quit that ends it within a budget.
 * Launches and quits run one at a time.
 */

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import { Deadline, EngineError, OperationQueue, raceAbort, TestError, type EngineCall, type EngineEvent, type LogLocation } from '@e2e-dev/core/engine';
import { emulateTouch, followOtherRenderers, holdNewWindows, startWindow, touchEmulationError } from './devtools.ts';
import { answerWithin, Budget } from './budget.ts';
import type { Connection } from './cdp/connection.ts';
import { HeldInput } from './cdp/input.ts';
import { consoleText, exceptionEvent, levelOf, locationOf } from './console-text.ts';
import type { DialogRouter } from './dialogs.ts';
import type { ElectronMainModule } from './fixtures.ts';
import { closedWindow, invalidState, unsupported } from './errors.ts';
import { appDirectory } from './file-bound.ts';
import { ElectronProcess, type ProcessExit } from './launcher.ts';
import { EvaluateError } from './evaluate.ts';
import { MainProcess } from './main-process.ts';
import { REFUSED_ENV, type ElectronAppDeclaration, type ResolvedElectronOptions } from './options.ts';
import { PageTarget } from './page.ts';
import { screenId, type AppWindow, type Windows } from './windows.ts';

/**
 * Lines of each kind a launch holds until it ends, the oldest of each dropped
 * first: uncaught errors, console errors and warnings, the rest, and the
 * browser's own lines apart, as `app.logs` and `app.errors` keep them, so
 * chatter never pushes an error out.
 */
const HELD_LOG_LIMIT = 500;

/**
 * Characters the lines of each kind a launch holds may add up to, the
 * oldest dropped first but the newest always kept. Core cuts each field
 * only once it has the line, after redaction, so a held line is as long
 * as the app logged it.
 */
const HELD_LOG_CHARS = 1_048_576;

/** How long the app gets to close itself when its data is thrown away anyway: a `beforeunload` handler would otherwise hold every test end for the full budget. */
export const DISCARD_CLOSE_MS = 1_000;

/** How long it gets when `app.open({ restart: true })` keeps its data: time to flush it. */
export const RESTART_CLOSE_MS = 5_000;

/** What the app did on its own, as `onEvent` hears it: a log line, an error nothing caught, a note of the system's. */
export type AppLogEvent = Extract<EngineEvent, { readonly type: 'console' | 'pageError' | 'system' }>;

/** A `HELD_LOG_LIMIT` and `HELD_LOG_CHARS` bucket. */
type HeldKind = 'errors' | 'errorsAndWarnings' | 'other' | 'traceOnly';

/** Where a launched app's events go: the handle that launched it. */
export interface AppEvents {
  log(event: AppLogEvent): void;
  /** Where the shown window went on its own. */
  navigated(url: string): void;
  /** The Electron and Chromium versions of the app that launched. */
  versions(facts: Readonly<Record<string, string>>): void;
}

/** What a launch reads from the worker and the handle. */
export interface LaunchSetup {
  readonly executable: string;
  readonly projectRoot: string;
  readonly app: ElectronAppDeclaration;
  /** The run's environment, of which the app gets only a few variables (`launchEnv`). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataDir: string;
  readonly events: AppEvents;
  /** What `app.open(options)` added for this handle, over the target's arguments and the engine's `env`. */
  readonly extra?: LaunchExtra;
}

/** The arguments and variables one handle's launches add to the target's own. */
export interface LaunchExtra {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The directory the process starts in, over the engine's `cwd`. */
  readonly cwd?: string;
}

/** How long the main process gets to answer a question whose answer is optional. */
const ANSWER_MS = 500;

/** How long a killed app gets to exit, and let go of its files, before its data is deleted. */
const EXIT_WAIT_MS = 2_000;

/** How long a failed launch waits for each answer it asks the app for, to say why it failed. */
const FAILURE_ANSWER_MS = 250;

/**
 * What a failed launch keeps of its time to say why and end the app: the main
 * process and its ready state asked, then the app killed and its exit waited
 * for as long again.
 */
const FAILURE_REPORT_MS = 3 * FAILURE_ANSWER_MS;

/** How long setting the downloads directory may take of a launch's budget. */
const DOWNLOADS_SETUP_MS = 2_000;

/** How long a pointer gesture can wait for an optional window visibility check. */
const VISIBILITY_MS = 25;

/** How long reading a window's OS title may take. */
const TITLE_MS = 1_000;

/** How long connecting to the main process's inspector may take. */
const INSPECTOR_CONNECT_MS = 5_000;

/**
 * How long after its first window loaded an app may still open its
 * inspector. Node prints the inspector's address before it runs the app's
 * code, so an app with a window and no address will never print one.
 */
const INSPECTOR_GRACE_MS = 500;

/** How many of the app's last stderr lines a failed launch quotes. */
const QUOTED_STDERR_LINES = 10;

/** The longest stderr line a launch failure quotes, in characters. */
const QUOTED_LINE_CHARS = 500;

/** One launched app. */
interface RunningApp {
  readonly process: ElectronProcess;
  /** The main process, or undefined for an app that opened no inspector; settles once that is known. */
  readonly main: Promise<MainProcess | undefined>;
  /** Decides `main` as undefined: the app will open no inspector. */
  readonly withoutMain: () => void;
  readonly pages: Map<string, PageTarget>;
  /** Only the launch waiting for its first parsed document listens. */
  wakeLaunch?: () => void;
  /** Rejects during launch if a live window or frame fails required setup such as touchscreen emulation. */
  readonly setupFailure: Promise<never>;
  readonly failSetup: (error: Error) => void;
  readonly held: HeldInput;
}

/** Where one launched app's events go: the handle that launched it, for as long as that app is the running one. */
interface AppReport {
  /** Sends what one page logged, naming the window it came from once that is known, or what the main process logged for no page. */
  log(page: PageTarget | undefined, event: AppLogEvent): void;
  navigated(url: string): void;
  /** Whether this app is still the running one: a dialog of one that was replaced is no later handle's to answer for. */
  current(): boolean;
}

/** A download the app started: the name the server or the link gave it, where it is saved, and Electron's state for it. */
export interface AppDownload {
  readonly filename: string;
  readonly path: string;
  readonly state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}

export class AppProcess {
  private app: RunningApp | undefined;
  private exit: string | undefined;
  /** The exit of an app a failed launch killed, which the next quit waits for. */
  private exiting: Promise<unknown> | undefined;
  private directory: string | undefined;
  readonly lifecycle = new OperationQueue();

  constructor(
    private readonly options: ResolvedElectronOptions,
    private readonly windows: Windows,
    private readonly dialogs: DialogRouter,
  ) {}

  /** Whether an app is running. */
  get running(): boolean {
    return this.app !== undefined;
  }

  /** A quit initiated in app.evaluate can return before the child process exits. */
  async waitForPendingExit(budget: Budget): Promise<void> {
    const app = this.app;
    if (app === undefined) return;
    const main = await app.main;
    if (main === undefined) return;
    // A veto can arrive after before-quit. A disconnected inspector can no longer confirm it, so wait for exit.
    let observedQuit = false;
    while (this.app === app) {
      budget.check();
      const probe = main.evaluate(() => Reflect.get(globalThis, Symbol.for('e2e.quitting')) === true, undefined).catch(async (cause: unknown) => {
        // The inspector can disconnect before the first probe, while the process is still exiting.
        if (!closedWindow(cause)) throw cause;
        await app.process.exited;
        return false;
      });
      const quitting = await answerWithin(probe, Math.min(ANSWER_MS, budget.deadline.remaining()));
      if (quitting === false || (quitting === undefined && !observedQuit)) break;
      observedQuit = true;
      if (await answerWithin(app.process.exited, Math.min(100, budget.deadline.remaining())) !== undefined) break;
    }
    budget.check();
  }

  /** The directory the running app's own pages are in, once it launched; see `appDirectory`. */
  get appDirectory(): string | undefined {
    return this.directory;
  }

  /** Why nothing can be read or run: the app quit on its own during the test, or was never opened. */
  notRunning(): Error {
    const { exit } = this;
    return invalidState(exit === undefined ? 'the app is not running: open it with app.open()' : `the app quit on its own${exit === '' ? '' : ` ${exit}`}: open it again with app.open()`);
  }

  /** Quits the running app, if any: a graceful quit within `graceMs` and the budget, then its process tree killed. */
  async quit(budget: { readonly timeoutMs: number }, graceMs: number, exitWaitMs = EXIT_WAIT_MS): Promise<void> {
    // A failed launch waited only briefly for the app it killed: its files in the user-data directory, removed after
    // this quit, are let go of first.
    const exiting = this.exiting;
    this.exiting = undefined;
    if (exiting !== undefined) await answerWithin(exiting, EXIT_WAIT_MS);
    const app = this.app;
    this.app = undefined;
    this.exit = undefined;
    this.directory = undefined;
    this.windows.clear();
    if (app === undefined) return;
    await stop(app, Math.min(budget.timeoutMs, graceMs), exitWaitMs);
    if (app.process.ended === undefined && exitWaitMs < EXIT_WAIT_MS) this.exiting = app.process.exited;
  }

  /**
   * Launches the app on the handle's user-data directory and waits for its
   * first window to load, all within one budget: `budget` when the operation
   * did other work before the launch, such as quitting the app.
   */
  async launch(setup: LaunchSetup, operation: EngineCall, budget = new Budget(operation, 'app.open')): Promise<void> {
    // One budget for the whole launch, ending a little before the operation does so the launch reports why it failed
    // rather than the operation timing out; each phase gets what the ones before it left.
    // An operation cancelled, or out of time after the quit before it, starts no app.
    budget.check();
    // A failed launch then asks the app why and quits it: that is left out of the launch's own time, up to half of it.
    // With under 1.5 s left, half is less than the report can take, so a very short launch can still end in TEST_TIMEOUT.
    const available = budget.waits.remaining();
    const timeout = Math.max(1, available - Math.min(FAILURE_REPORT_MS, available / 2));
    const deadline = new Deadline(timeout);
    let started: ReturnType<AppProcess['start']>;
    let opened = false;
    try {
      started = this.start(setup);
    } catch (cause) {
      // The operating system refused the binary outright, before any process existed.
      throw new EngineError('ENGINE_FAILURE', `could not launch ${setup.executable}: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
    }
    const { app, launched } = started;
    this.app = app;
    const quitEarly = app.process.exited.then(() => {
      throw new Error('the app quit');
    });
    quitEarly.catch(() => undefined);
    try {
      // Any window counts, not the first one opened: a splash screen may close, or never finish loading, before the app's real window is there.
      const open = (): PageTarget[] => this.windows.open().map((window) => window.page);
      const window = (): Promise<PageTarget> => raceAbort(() => Promise.race([loaded(app, open, deadline, operation.signal), quitEarly, app.setupFailure]), operation.signal, 'waiting for the first window to load');
      let first = await window();
      opened = true;
      // Still inside the launch: an app that quits here, or a caller that stopped waiting, fails it. A window that loaded
      // as the wait for one ran out still gets the operation's time to connect its main process and place its downloads:
      // with none left, an app with an inspector would be taken for one with none, and save downloads where it likes.
      const left = (): number => Math.max(1, budget.waits.remaining());
      const reported = await raceAbort(() => Promise.race([this.setUp(app, setup, left), quitEarly, app.setupFailure]), operation.signal, 'setting up the app');
      // A splash screen can close while the app is set up: the launch ends on a window that is there.
      while (first.isClosed()) first = await window();
      const { appPath } = setup.app;
      // The window the launch ends on, which need not be the first registered: that one may be a splash or a blank page.
      this.directory = appDirectory({ reported, declared: appPath === undefined ? undefined : path.resolve(setup.projectRoot, appPath), firstDocument: first.url(), projectRoot: setup.projectRoot });
      // The window that loaded is the one read, not one still on its way.
      this.windows.startOn(this.windows.show(open().indexOf(first)));
    } catch (cause) {
      // Read before the engine's own quit, which ends the process too.
      const exited = app.process.ended;
      const main = exited === undefined ? await answerWithin(app.main, FAILURE_ANSWER_MS) : undefined;
      // Electron can stall before its ready event on a loaded machine; say so rather than blame the app's window.
      const ready = main === undefined ? undefined : await answerWithin(main.evaluate(({ app: electronApp }) => electronApp.isReady(), undefined), FAILURE_ANSWER_MS);
      const stuck = [...app.pages.values()].filter((page) => !this.windows.has(page)).length;
      // Killed, with no graceful quit and only a moment's wait for its exit: an app that failed to launch has nothing to
      // save, and the time is the report's. The next quit waits for the rest.
      await this.quit({ timeoutMs: 0 }, 0, FAILURE_ANSWER_MS);
      if (cause instanceof EngineError) throw cause;
      throw launchError(setup, app.process, { exited, ready, stuck, timeout, opened }, cause);
    } finally {
      launched();
    }
  }

  /**
   * What a launch does once the app has a window that loaded: its main
   * process connected, its downloads placed, its versions reported. Resolves
   * to the app path the main process reports, or undefined when it cannot be asked.
   */
  private async setUp(app: RunningApp, setup: LaunchSetup, left: () => number): Promise<string | undefined> {
    // Only now is an app with no inspector known to have none: the address is printed before the app's own code runs.
    // One that printed it is being connected to, and that has a bound of its own.
    setTimeout(() => {
      if (!app.process.inspectorSeen) app.withoutMain();
    }, INSPECTOR_GRACE_MS).unref();
    const main = await answerWithin(app.main, Math.min(left(), INSPECTOR_GRACE_MS + INSPECTOR_CONNECT_MS));
    const downloads = path.join(setup.userDataDir, 'Downloads');
    if (main === undefined) {
      if (app.process.ended === undefined) setup.events.log({ type: 'system', level: 'warning', text: `[engine] ${NO_INSPECTOR}` });
      // The browser's own setting, for an app whose main process cannot be asked: it places what the default session downloads.
      await answerWithin(app.process.browser.root.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }), Math.min(left(), DOWNLOADS_SETUP_MS));
    } else {
      await placeDownloads(main, downloads, Math.min(left(), DOWNLOADS_SETUP_MS));
      await watchQuit(main, Math.min(left(), ANSWER_MS));
      await keepWindowsDrawing(main, Math.min(left(), ANSWER_MS));
    }
    const versions = await answerWithin(readVersions(app, main), left());
    if (versions !== undefined) setup.events.versions(versions);
    return main === undefined ? undefined : await answerWithin(main.evaluate(({ app: electronApp }) => electronApp.getAppPath(), undefined), Math.min(left(), ANSWER_MS));
  }

  /**
   * Starts the binary and follows it (`watch`). Nothing is awaited: a binary
   * that cannot start shows as a process that ended.
   */
  private start(setup: LaunchSetup): { readonly app: RunningApp; readonly launched: () => void } {
    const { appPath, launchArguments } = setup.app;
    const args = [
      `--user-data-dir=${setup.userDataDir}`,
      // The app makes its first window in its ready handler, maybe before the browser reads the engine's first command:
      // that window may not be held, and its first document can start before it emulates a touchscreen. Every renderer
      // reads this switch as it starts, so every document has touch events from its first script. The switch alone
      // leaves `navigator.maxTouchPoints` at 0 and the pointer media queries on a mouse, which only emulation changes.
      ...(this.options.touchscreen ? ['--touch-events=enabled'] : []),
      ...(appPath === undefined ? [] : [path.resolve(setup.projectRoot, appPath)]),
      ...(launchArguments ?? []),
      ...(setup.extra?.args ?? []),
    ];
    const process = new ElectronProcess({ executable: setup.executable, args, cwd: path.resolve(setup.projectRoot, setup.extra?.cwd ?? this.options.cwd ?? '.'), env: launchEnv(setup.env, [this.options.env, setup.extra?.env ?? {}]) });
    let withoutMain: () => void = () => undefined;
    const none = new Promise<undefined>((resolve) => {
      withoutMain = () => resolve(undefined);
    });
    void process.exited.then(withoutMain);
    // The main process is no window: its lines name none, and keep the prefix that tells them from a window's.
    const log = (type: string, text: string, location: LogLocation | undefined): void => {
      if (text.trim() !== '') watched.log(undefined, { type: 'console', level: levelOf(type), text: `[main] ${text}`, ...(location === undefined ? {} : { location }) });
    };
    const connected = process.inspector.then((address) => MainProcess.connect(address, INSPECTOR_CONNECT_MS, log)).catch(() => undefined);
    const main = Promise.race([connected, none]);
    // Node keeps a finished process alive for its inspector's client: let go, or the app never exits.
    process.onWaitingForInspector(() => void connected.then((client) => client?.close()));
    void process.exited.then(() => connected.then((client) => client?.close()));
    let failSetup: (error: Error) => void = () => undefined;
    const setupFailure = new Promise<never>((_, reject) => {
      failSetup = reject;
    });
    setupFailure.catch(() => undefined);
    const app: RunningApp = { process, main, withoutMain, pages: new Map(), setupFailure, failSetup, held: new HeldInput() };
    const watched = this.watch(app, setup.events);
    return { app, launched: watched.launched };
  }

  /**
   * Follows one launched app: its page targets, attached as they appear, registered as
   * windows once they answer, its logs sent to the handle that launched it,
   * and its own quit noticed. Its logs stop once another launch replaced it,
   * so an app slow to die never writes into a later launch's events; what it logs
   * while it quits still arrives.
   *
   * What a page logs waits until it is registered as a window or known never
   * to be one, since a page logs before it answers, and until the launch
   * that started it chose the window it ends on, which is the first: a
   * splash registered before it is not. The main process's lines wait in
   * the same line during the launch, so the two keep the order they came
   * in. It returns where the main process's lines go, and `launched`, which
   * ends that second wait once the launch is over.
   */
  private watch(app: RunningApp, events: AppEvents): { readonly log: AppReport['log']; readonly launched: () => void } {
    const { root } = app.process.browser;
    const current = (): boolean => this.app === app;
    const replaced = (): boolean => this.app !== undefined && this.app !== app;
    /** Each page known to be a window or not: the window it registered as, else undefined. */
    const windowOf = new WeakMap<PageTarget, AppWindow | undefined>();
    /** What was logged and not yet sent, in the order it came; undefined is the main process. */
    const held: { readonly page: PageTarget | undefined; readonly event: AppLogEvent; readonly kind: HeldKind; readonly chars: number }[] = [];
    let launching = true;
    const release = (): void => {
      if (launching || replaced()) return;
      // A page not yet known holds only its own entries, so one that never answers stops no other window's or the
      // main process's: the rest go in the order they came.
      const waiting: typeof held = [];
      for (const next of held.splice(0)) {
        if (next.page !== undefined && !windowOf.has(next.page)) {
          waiting.push(next);
          continue;
        }

        const window = next.page === undefined ? undefined : windowOf.get(next.page);
        const { event } = next;
        events.log(window === undefined || event.type === 'system' ? event : { ...event, screenId: screenId(window), ...(this.windows.isFirst(window) ? { firstScreen: true } : {}) });
      }

      held.push(...waiting);
    };
    const report: AppReport = {
      log: (page, event) => {
        if (replaced()) return;
        const kind = heldKind(event);
        const chars =
          event.type === 'pageError' ? (event.text?.length ?? 0) + (event.error === undefined ? 0 : event.error.name.length + event.error.message.length + event.error.stack.length)
          : event.text.length + (event.type === 'console' ? (event.location?.url.length ?? 0) : 0);
        held.push({ page, event, kind, chars });

        const same = held.filter((each) => each.kind === kind);
        let count = same.length;
        let total = same.reduce((sum, each) => sum + each.chars, 0);
        for (const oldest of same) {
          if (count === 1 || (count <= HELD_LOG_LIMIT && total <= HELD_LOG_CHARS)) break;
          held.splice(held.indexOf(oldest), 1);
          count -= 1;
          total -= oldest.chars;
        }

        release();
      },
      navigated: (url) => {
        if (current()) events.navigated(url);
      },
      current,
    };
    const adopt = async (info: Protocol.Target.TargetInfo, sessionId: string): Promise<void> => {
      const session = app.process.browser.session(sessionId);
      // A window or a view is a page target; workers, and the browser itself, are not windows.
      if (info.type !== 'page' || app.pages.has(info.targetId)) {
        session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        return;
      }
      const page = new PageTarget(info.targetId, session, info.url, info.openerId === undefined ? undefined : app.pages.get(info.openerId), app.held, this.options.touchscreen);
      app.pages.set(info.targetId, page);
      let window: AppWindow | undefined;
      try {
        // A window that has loaded nothing has no renderer and never answers: it becomes a window once it does.
        session.on('Page.domContentEventFired', () => app.wakeLaunch?.());
        await this.follow(page, report, app.process.browser, app.failSetup);
        if (current() && !page.isClosed()) {
          window = this.windows.add(page);
          app.wakeLaunch?.();
        }
      } finally {
        windowOf.set(page, window);
        release();
      }
    };
    root.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => void adopt(targetInfo, sessionId).catch(() => undefined));
    root.on('Target.targetInfoChanged', ({ targetInfo }) => app.pages.get(targetInfo.targetId)?.navigated(targetInfo.url));
    root.on('Target.targetDestroyed', ({ targetId }) => {
      app.pages.get(targetId)?.emit('close');
      app.pages.delete(targetId);
    });
    void root.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined);
    // Each new window waits, before its first document runs a script, for the scripts the reader depends on (`follow`).
    void holdNewWindows(root).catch(() => undefined);
    void app.process.exited.then((exit) => {
      for (const page of app.pages.values()) page.emit('close');
      app.pages.clear();
      // The app quit on its own (its last window closed, or it called app.quit()): there is nothing left to close.
      if (!current()) return;
      this.app = undefined;
      this.windows.clear();
      this.exit = describeExit(exit);
    });
    return {
      log: report.log,
      launched: () => {
        launching = false;
        release();
      },
    };
  }

  /**
   * Starts one page's protocol domains and sends its log to the handle,
   * answers its dialogs, and keeps its crashed and navigated states.
   * Resolves once the page answers, which a page with a renderer does.
   */
  private async follow(page: PageTarget, report: AppReport, browser: Connection, failSetup: (error: Error) => void): Promise<void> {
    const { session } = page;
    const { log } = report;
    let mainFrame: string | undefined;
    const navigatedTo = (url: string): void => {
      page.navigated(url);
      if (this.windows.isShownPage(page)) report.navigated(url);
    };
    session.on('Runtime.consoleAPICalled', (event) => {
      const text = consoleText(event.args);
      const location = locationOf(event.stackTrace);
      if (text.trim() !== '') log(page, { type: 'console', level: levelOf(event.type), text, ...(location === undefined ? {} : { location }) });
    });
    // The browser's own lines (a failed load, a deprecation): the app's console calls are `Runtime.consoleAPICalled`.
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.text.trim() !== '') log(page, { type: 'console', level: entry.level === 'verbose' ? 'debug' : levelOf(entry.level), text: entry.text, traceOnly: true });
    });
    session.on('Runtime.exceptionThrown', ({ exceptionDetails }) => log(page, exceptionEvent(exceptionDetails)));
    // A beforeunload guard is accepted: dismissing it would keep the window open through the engine's own quit. Any
    // other dialog goes to the handler `context.onDialog` registered.
    session.on('Page.javascriptDialogOpening', ({ type, message }) => {
      const answer = async (accept: boolean): Promise<void> => {
        await session.send('Page.handleJavaScriptDialog', { accept });
      };
      if ((type !== 'alert' && type !== 'confirm') || !report.current()) {
        void answer(type === 'beforeunload').catch(() => undefined);
        return;
      }
      log(page, { type: 'system', level: 'info', text: `${type} dialog opened: ${message}` });
      this.dialogs.dispatch({ type, message, answer });
    });
    // A crashed renderer answers nothing, and reads say so until it reloads. The session lives on: the renderer the
    // reload starts answers on it, in a new document.
    session.on('Inspector.targetCrashed', () => {
      this.windows.markCrashed(page);
      page.crashed();
      log(page, { type: 'pageError', error: { name: 'Crash', message: 'a window\'s renderer crashed', stack: '' } });
      page.emit('crash');
    });
    session.on('Page.loadEventFired', () => {
      this.windows.markLoaded(page);
      page.markLoaded();
    });
    // A javascript: URL that returns HTML replaces the document without a frameNavigated event.
    session.on('Runtime.executionContextsCleared', () => page.documentChanged());
    session.on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId !== undefined) {
        page.navigatedInChildFrame();
        return;
      }
      mainFrame = frame.id;
      page.documentChanged();
      navigatedTo(frame.url + (frame.urlFragment ?? ''));
    });
    session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
      if (frameId !== mainFrame) {
        if (mainFrame !== undefined) page.navigatedInChildFrame();
        return;
      }
      page.navigatedWithinDocument();
      navigatedTo(url);
    });
    const { touchscreen } = this.options;
    const recordTouchFailure = (scope: 'window' | 'frame', cause: unknown): void => {
      if (closedWindow(cause) || page.isClosed()) return;
      const error = touchEmulationError(scope, cause);
      log(page, { type: 'system', level: 'error', text: error.message });
      page.failTouchEmulation(error);
      failSetup(error);
    };
    followOtherRenderers(page, session, browser, touchscreen, (cause) => recordTouchFailure('frame', cause));
    // Sent before the window is let go, so the first document of a window the engine held already reads as one on a touchscreen.
    // A live window or frame that rejects touchscreen emulation records the failure so launch and subsequent steps fail closed.
    const touch = touchscreen
      ? emulateTouch(session).catch((cause: unknown) => recordTouchFailure('window', cause))
      : undefined;
    const enabled = startWindow(session);
    for (const start of [
      session.send('Page.getFrameTree').then(({ frameTree }) => {
        mainFrame ??= frameTree.frame.id;
      }),
      session.send('Log.enable'),
      // A hidden or background window still takes focus, as the window a user works in does.
      session.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]) {
      start.catch(() => undefined);
    }
    await Promise.all([enabled, touch]);
  }

  /** The running app's main process, or why a function cannot run there. */
  private async main(app: RunningApp): Promise<MainProcess> {
    const main = await app.main;
    if (main === undefined) throw unsupported(NO_INSPECTOR);
    return main;
  }

  /** Runs a function in the app's main process; a failure is the function's own unless the app quit under it. */
  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const main = await this.main(app);
    try {
      return await main.evaluate(fn, arg);
    } catch (cause) {
      // An app that exits under the function fails it before its exit is seen: wait for that a moment. Only then:
      // the function's own error is reported at once.
      const exiting = this.app === app && (closedWindow(cause) || /Execution context was destroyed/.test(String(cause)));
      if (exiting) await answerWithin(app.process.exited, ANSWER_MS);
      if (this.app !== app) throw new EngineError('INVALID_STATE', 'the app quit while app.evaluate ran', { retryable: false, cause });
      if (!(cause instanceof EvaluateError)) throw cause;
      // Its message is the test's, never read for a pattern.
      throw new TestError('EVALUATE_FAILED', `app.evaluate: ${cause.message}`, { cause });
    }
  }

  /** Every download the app started since it launched, in order, each as it stands now. */
  async downloads(): Promise<readonly AppDownload[]> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    return await (await this.main(app)).evaluate(() => (globalThis as { e2eDownloads?: AppDownload[] }).e2eDownloads ?? [], undefined);
  }

  /** The page can report visible even when its native window was opened with show: false. */
  async windowVisible(page: PageTarget): Promise<boolean> {
    // Only a confirmed visible window can skip the gesture's temporary drawing request.
    const visible = this.evaluate(({ BrowserWindow, webContents }, targetId) => {
      const contents = webContents.fromDevToolsTargetId(targetId);
      if (contents === undefined) return false;
      const window = BrowserWindow.fromWebContents(contents);
      return window !== null && window.isVisible() && !window.isMinimized();
    }, page.targetId);
    return (await answerWithin(visible, VISIBILITY_MS)) === true;
  }

  /** The OS window title of a page's `BrowserWindow`, read in the main process; undefined for a view, or when the app does not answer. */
  async windowTitle(page: PageTarget): Promise<string | undefined> {
    const main = this.app === undefined ? undefined : await answerWithin(this.app.main, TITLE_MS);
    if (main === undefined) return undefined;
    const title = await answerWithin(
      main.evaluate(osWindowTitle, page.targetId),
      TITLE_MS,
    );
    return title ?? undefined;
  }

  /**
   * The OS window title of a page's `BrowserWindow`, as `windowTitle` reads
   * it, but waited for as long as the caller waits: '' only when the app
   * answered with none (a view, or an app with no main-process inspector),
   * never because it answered late.
   */
  async answeredWindowTitle(page: PageTarget): Promise<string> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const main = await app.main;
    if (main === undefined) return '';
    return (await main.evaluate(osWindowTitle, page.targetId)) ?? '';
  }

  /** The id of the running app's main process, which owns its menu bar and its OS windows. */
  pid(): number {
    const pid = this.app?.process.pid;
    if (pid === undefined) throw this.notRunning();
    return pid;
  }

  /**
   * The OS window id of the `BrowserWindow` that shows a page, as the native
   * driver names windows (the window server's id on macOS), read in the main
   * process; undefined for a page in no window of its own.
   */
  async osWindowId(page: PageTarget): Promise<string | undefined> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const source = await (await this.main(app)).evaluate(mediaSourceId, page.targetId);
    return source === undefined ? undefined : /^window:(\d+):/.exec(source)?.[1];
  }

  /** Closes one window, past any `beforeunload` guard, and resolves once it is gone. */
  async closeWindow(page: PageTarget): Promise<void> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const gone = page.isClosed() ? Promise.resolve() : page.next('close');
    const main = await answerWithin(app.main, ANSWER_MS);
    // The main process closes a view as well as a window; the protocol's own close is for an app with no inspector.
    const closed = await main
      ?.evaluate(({ webContents }, targetId) => {
        const contents = webContents.fromDevToolsTargetId(targetId);
        if (contents === undefined || contents.isDestroyed()) return false;
        contents.close({ waitForBeforeUnload: false });
        return true;
      }, page.targetId)
      .catch(() => false);
    if (closed !== true) await app.process.browser.root.send('Target.closeTarget', { targetId: page.targetId });
    await gone;
  }
}

/**
 * A stderr line as a failed launch quotes it: whole up to `QUOTED_LINE_CHARS`
 * characters, and only its length past that. Any cut, at white space too,
 * could keep the start of a secret, which the run's redaction, matching whole
 * values only, would let through.
 */
function quotedLine(line: string): string {
  return line.length <= QUOTED_LINE_CHARS ? line : `(a line of ${line.length} characters)`;
}

const NO_INSPECTOR =
  'the app\'s main process opened no inspector, so app.evaluate and context.waitForDownload cannot run in it and windows are known by their document titles only: a packaged app built with the EnableNodeCliInspectArguments fuse off ignores --inspect';

/** Ends an app: a graceful quit within `graceMs`, then its process tree killed and waited for. */
async function stop(app: RunningApp, graceMs: number, exitWaitMs: number): Promise<void> {
  const { process } = app;
  if (process.ended !== undefined) return;
  if (graceMs > 0 && (await quitGracefully(app, graceMs))) return;
  process.killNow();
  // Its files in the user-data directory are deleted next: wait, briefly, until it has let go of them.
  await answerWithin(process.exited, exitWaitMs);
}

/** Asks the app to quit, and whether it exited within `graceMs`. */
async function quitGracefully(app: RunningApp, graceMs: number): Promise<boolean> {
  const { process } = app;
  const main = await answerWithin(app.main, ANSWER_MS);
  if (main === undefined) {
    void process.browser.root.send('Browser.close').catch(() => undefined);
  } else {
    // A beforeunload guard would keep its window open, and the app's quit handlers from running: Electron ignores one
    // whose will-prevent-unload event is prevented.
    await answerWithin(
      main.evaluate(({ webContents }) => {
        for (const contents of webContents.getAllWebContents()) contents.on('will-prevent-unload', (event) => event.preventDefault());
      }, undefined),
      Math.min(graceMs, ANSWER_MS),
    );
    void main.evaluate(({ app: electronApp }) => electronApp.quit(), undefined).catch(() => undefined);
  }
  return (await answerWithin(process.exited, graceMs)) !== undefined;
}

/** The first of the app's open windows, in the order they were registered (see `Windows.open`), to have a parsed document: a window is read from then on. */
async function loaded(app: RunningApp, pages: () => PageTarget[], deadline: Deadline, signal: AbortSignal): Promise<PageTarget> {
  try {
    while (!signal.aborted && app.process.ended === undefined) {
      // Arm before reading so a window that finishes parsing during another's read wakes us too.
      const changed = new Promise<void>((resolve) => {
        app.wakeLaunch = resolve;
      });
      const open = pages();
      const ready = await Promise.all(open.map((page) => parsed(page, Math.min(ANSWER_MS, deadline.remaining()))));
      const first = open.find((page, index) => ready[index] === true && !page.isClosed());
      if (first !== undefined) return first;
      if (deadline.expired()) break;
      // A busy renderer can miss a probe even after its last event.
      await answerWithin(changed, Math.min(100, deadline.remaining()));
    }
    throw new Error('no window loaded');
  } finally {
    delete app.wakeLaunch;
  }
}

/**
 * Whether the page's document has been parsed. A window starts on an empty
 * document while its first page is on the way, and that document is done at
 * once: the target's own address, which names the page being loaded, says the
 * window is not there yet.
 */
async function parsed(page: PageTarget, withinMs: number): Promise<boolean> {
  // A renderer that crashed or is busy never answers, and a window that closed fails the read: neither is loaded.
  const read = await answerWithin(page.session.send('Runtime.evaluate', { expression: '[document.readyState, location.href]', returnByValue: true }), withinMs);
  if (read === undefined) return false;
  const [state, address] = read.result.value as [string, string];
  if (address === 'about:blank' && page.url() !== address && page.url() !== '') return false;
  return state === 'interactive' || state === 'complete';
}

/** Why a launch failed, from what the app did: not `OPERATION_TIMEOUT`, whose message the harness replaces. */
function launchError(
  setup: LaunchSetup,
  process: ElectronProcess,
  seen: { readonly exited: ProcessExit | undefined; readonly ready: boolean | undefined; readonly stuck: number; readonly timeout: number; readonly opened: boolean },
  cause: unknown,
): EngineError {
  const { appPath } = setup.app;
  const output = stderrQuote(process);
  if (process.spawnError !== undefined) {
    return new EngineError('ENGINE_FAILURE', `could not launch ${setup.executable}${appPath === undefined ? '' : ` with ${appPath}`}: ${process.spawnError.message}`, { retryable: false, cause: process.spawnError });
  }
  if (seen.exited !== undefined) {
    const how = describeExit(seen.exited);
    return new EngineError('INVALID_STATE', `the app quit ${seen.opened ? 'right after it opened its first window' : 'before it opened a window'}${how === '' ? '' : ` (${how})`}${noDisplayHint(output)}${output}`, { retryable: false, cause });
  }
  const message =
    seen.ready === false
      ? `Electron did not become ready within ${seen.timeout}ms (its ready event never fired), so the app opened no window`
      : seen.stuck > 0
        ? `the app opened no window that loaded a page within ${seen.timeout}ms: ${seen.stuck} window${seen.stuck === 1 ? ' has' : 's have'} loaded nothing yet`
        : `the app opened no window within ${seen.timeout}ms`;
  return new EngineError('INVALID_STATE', `${message}${keychainHint()}${output}`, { retryable: false, cause });
}

/** What the app wrote to stderr, for a failure's message; empty when it wrote nothing. */
function stderrQuote(process: ElectronProcess): string {
  // A longer line is left out: a minified stack or a data: URL in one would fill the report.
  const lines = process.stderrTail(QUOTED_STDERR_LINES).map(quotedLine);
  return lines.length === 0 ? '' : `. The app wrote to stderr:\n${lines.join('\n')}`;
}

/** Electron has no headless mode: on a machine with no display it exits at once, and its own message is easy to miss. */
function noDisplayHint(output: string): string {
  return /Missing X server|Unable to open X display|cannot open display/i.test(output) ? ': there is no display, and Electron has no headless mode; run under a virtual display such as xvfb-run' : '';
}

/** An unsigned macOS build that reads the keychain waits on a prompt no test can answer. */
function keychainHint(): string {
  return process.platform === 'darwin' ? ' (an app that waits on a keychain prompt opens none: add \'--use-mock-keychain\' to app.launchArguments)' : '';
}

function describeExit({ code, signal }: ProcessExit): string {
  return signal !== null ? `on ${signal}` : code !== null ? `with exit code ${code}` : '';
}

/** The Electron and Chromium versions of the running app, for the report's environment. */
/** Runs in the main process: the title of the `BrowserWindow` that shows a DevTools target, undefined for a view. */
function osWindowTitle({ BrowserWindow, webContents }: ElectronMainModule, targetId: string): string | undefined {
  const contents = webContents.fromDevToolsTargetId(targetId);
  return contents === undefined ? undefined : BrowserWindow.fromWebContents(contents)?.getTitle();
}

/**
 * Runs in the main process: the media source id of the `BrowserWindow` whose
 * own page a DevTools target is (`window:<id>:0`), undefined for a view.
 * `fromWebContents` also answers the window a `WebContentsView` sits in,
 * where an OS key goes to whichever page has focus, not to the view.
 */
function mediaSourceId({ BrowserWindow, webContents }: ElectronMainModule, targetId: string): string | undefined {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (contents === undefined) return undefined;
  const window = BrowserWindow.fromWebContents(contents);
  return window?.webContents.id === contents.id ? window.getMediaSourceId() : undefined;
}

async function readVersions(app: RunningApp, main: MainProcess | undefined): Promise<{ electron: string; chromium: string }> {
  if (main !== undefined) return await main.evaluate(() => ({ electron: process.versions.electron ?? '', chromium: process.versions.chrome ?? '' }), undefined);
  // Without the main process, the browser's own answer: the app can change its user agent, so this is the fallback.
  const { product, userAgent } = await app.process.browser.root.send('Browser.getVersion');
  return { electron: /Electron\/(\S+)/.exec(userAgent)?.[1] ?? '', chromium: product.replace(/^[^/]*\//, '') };
}

/**
 * Sends downloads to the handle's own directory, never the user's: Electron
 * saves one without asking in a hidden window. A download the app placed
 * itself, in its own `will-download` handler, stays where the app put it.
 * A name already taken in the directory, by this launch or one before it of
 * the same handle, gets a number (`note (1).txt`), as a browser numbers one, so
 * no download replaces another.
 */
async function placeDownloads(main: MainProcess, directory: string, withinMs: number): Promise<void> {
  const saved = existsSync(directory) ? readdirSync(directory) : [];
  await answerWithin(
    main.evaluate(({ app: electronApp, session, webContents }, { downloads, saved: earlier }) => {
      electronApp.setPath('downloads', downloads);
      // Compared without case: two names that differ only in case are one file on macOS and Windows.
      const taken = new Set(earlier.map((name) => name.toLowerCase()));
      // A file the app wrote there itself since launch is taken too; an Electron before getBuiltinModule knows only the list.
      const files = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:fs') as { existsSync(file: string): boolean } | undefined;
      // A file's folder, its separators either way round: an app on Windows may write either.
      const folderOf = (file: string): string => file.replace(/[\\/][^\\/]*$/, '').replaceAll('\\', '/').toLowerCase();
      const unique = (name: string): string => {
        const dot = name.lastIndexOf('.');
        const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
        let candidate = name;
        for (let count = 1; taken.has(candidate.toLowerCase()) || files?.existsSync(`${downloads}/${candidate}`) === true; count += 1) candidate = `${stem} (${count})${extension}`;
        taken.add(candidate.toLowerCase());
        return candidate;
      };
      // A session's path is read when it starts, which may be before this runs: each download is placed explicitly, in
      // the sessions there are (a partition the app's ready handler made, too) and in every one made later.
      const placed = new Set<Electron.Session>();
      const place = (target: Electron.Session): void => {
        if (placed.has(target)) return;
        placed.add(target);
        target.on('will-download', (_event, item) => {
          const chosen = item.getSavePath();
          if (chosen === '') item.setSavePath(`${downloads}/${unique(item.getFilename())}`);
          // A path the app chose in the downloads folder is taken, so a later download is not given it.
          else if (folderOf(chosen) === folderOf(`${downloads}/-`)) taken.add((chosen.split(/[\\/]/).pop() ?? '').toLowerCase());
          // What `context.waitForDownload` reads: each download the app started, and how it ended.
          const entry = { filename: item.getFilename(), path: item.getSavePath(), state: 'progressing' };
          const log = ((globalThis as { e2eDownloads?: (typeof entry)[] }).e2eDownloads ??= []);
          log.push(entry);
          item.once('done', (_done, state) => {
            entry.path = item.getSavePath();
            entry.state = state;
          });
        });
      };
      place(session.defaultSession);
      for (const contents of webContents.getAllWebContents()) place(contents.session);
      electronApp.on('session-created', place);
      // A session the app made before this ran, with no window on it yet, is placed when a window first uses it.
      electronApp.on('web-contents-created', (_event, contents) => place(contents.session));
    }, { downloads: directory, saved }),
    withinMs,
  );
}

/** Track a quit until exit, or until the app or one of its windows vetoes it. */
async function watchQuit(main: MainProcess, withinMs: number): Promise<void> {
  await answerWithin(main.evaluate(({ app, BrowserWindow }) => {
    const quitting = Symbol.for('e2e.quitting');
    const state = globalThis as { [quitting]?: boolean };
    const veto = (event: { readonly defaultPrevented: boolean }): void => {
      // Later listeners can prevent the same event.
      queueMicrotask(() => { if (event.defaultPrevented) state[quitting] = false; });
    };
    app.on('before-quit', (event) => {
      state[quitting] = true;
      veto(event);
    });
    app.on('will-quit', veto);
    const watch = (window: Electron.BrowserWindow): void => {
      window.on('close', veto);
      window.webContents.on('will-prevent-unload', (event) => {
        // For beforeunload, preventing the event lets the window close.
        queueMicrotask(() => { if (!event.defaultPrevented) state[quitting] = false; });
      });
    };
    for (const window of BrowserWindow.getAllWindows()) watch(window);
    app.on('browser-window-created', (_event, window) => watch(window));
  }, undefined), withinMs);
}

/**
 * Keeps the app's windows drawing while the app hides them, as the engine's
 * launch switches keep covered ones. `hide()` stops a window's compositor on
 * Windows and Linux: a screenshot of it then never returns and a recording
 * gets no frame, whatever the DevTools protocol asks for. Electron keeps the
 * compositor of a window whose contents have background throttling off, so
 * it is turned off for every window, the ones opened later too. Only the
 * main process can: an app with no inspector keeps the limit.
 */
async function keepWindowsDrawing(main: MainProcess, withinMs: number): Promise<void> {
  await answerWithin(
    main.evaluate(({ app: electronApp, webContents }) => {
      for (const contents of webContents.getAllWebContents()) contents.setBackgroundThrottling(false);
      electronApp.on('browser-window-created', (_event, window) => window.webContents.setBackgroundThrottling(false));
    }, undefined),
    withinMs,
  );
}

/**
 * The app's environment: the few variables of the run's that a process needs
 * to start and draw (`INHERITED_ENV`, and the locale's `LC_*`), with each of
 * `layers` over them in turn: the engine's `env` option, then a test's own. The rest of the run's environment stays
 * with the runner: it holds provider keys and tokens, and an app can log or
 * upload what it is given. Never `ELECTRON_RUN_AS_NODE`, which would start
 * the binary as plain Node.js, nor `NODE_OPTIONS`.
 */
export function launchEnv(runEnv: Readonly<Record<string, string | undefined>>, layers: readonly Readonly<Record<string, string>>[], platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  // Windows reads a variable's name in any case: a later layer's `path` replaces an earlier `PATH`, never sits beside it.
  const set = (key: string, value: string): void => {
    if (platform === 'win32') for (const known of Object.keys(env)) if (known !== key && known.toUpperCase() === key.toUpperCase()) delete env[known];
    env[key] = value;
  };
  for (const [key, value] of Object.entries(runEnv)) {
    const name = key.toUpperCase();
    if (value !== undefined && validEnvName(key) && (INHERITED_ENV.has(name) || name.startsWith('LC_'))) set(key, value);
  }
  for (const layer of layers) for (const [key, value] of Object.entries(layer)) if (validEnvName(key) && !REFUSED_ENV.has(key.toUpperCase())) set(key, value);
  return env;
}

/** Which `HELD_LOG_LIMIT` and `HELD_LOG_CHARS` bucket a held line counts against. */
function heldKind(event: AppLogEvent): HeldKind {
  // The browser's own lines and dialog notices reach the trace alone: they never push out a line `app.logs` keeps.
  if (event.type === 'system' || (event.type === 'console' && event.traceOnly === true)) {
    return 'traceOnly';
  }

  if (event.type === 'pageError') {
    return 'errors';
  }

  return event.type === 'console' && (event.level === 'error' || event.level === 'warning') ? 'errorsAndWarnings' : 'other';
}

/** Whether a string is a variable name `spawn` will not split into another variable. */
function validEnvName(key: string): boolean {
  return key !== '' && !key.includes('=');
}

/** The variables of the run's environment an app is started with, by their upper-case names. */
const INHERITED_ENV: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', '__CF_USER_TEXT_ENCODING',
  // A display to draw on, and the session it belongs to.
  'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS',
  // What Windows processes read to find the system and the user's profile.
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
]);
