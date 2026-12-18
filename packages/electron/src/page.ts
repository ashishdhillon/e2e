/**
 * One page target of the app: a window's or a view's web contents, its
 * DevTools session, the isolated world the engine's page-side code runs in,
 * and its keyboard and mouse.
 */

import { EngineError, sleep, type Deadline } from '@e2e-dev/core/engine';
import { ProtocolError, type Session } from './cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, type InputTarget } from './cdp/input.ts';
import { callForPlainData } from './evaluate.ts';

/** How long past its operation's end a gesture may still hold the page's input, to release what it pressed. */
const RELEASE_MS = 1_000;

/** Node's longest timer delay; a longer one fires at once. An operation's budget reaches it for `timeout: 0`. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The largest stride CDP accepts. Only the act of capturing matters, not the encoded frames. */
const SKIP_FRAMES = 2 ** 31 - 1;

/** The isolated world the engine's own page-side reads run in, apart from the app's globals. */
export const WORLD_NAME = '__e2e_electron__';

/** Chromium rejects top-level Page commands while a new RenderFrameHost has committed in the renderer but not yet in the browser process. */
const COMMITTING_PAGE = /Not attached to an active page/;
const COMMIT_RETRY_MS = 10;

/**
 * Retries a CDP `Page.*` command across Chromium's brief RenderDocument commit
 * gap until it succeeds or `deadline` expires. Calls `onRefused` on a
 * committing-page refusal so a caller can withdraw an optimistic commit mark
 * before waiting.
 */
export async function retryWhileCommitting<T>(
  send: () => Promise<T>,
  deadline: Deadline,
  signal?: AbortSignal,
  onRefused?: () => void,
): Promise<T> {
  let lastCause: unknown;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && deadline.remaining() <= 0) {
      throw new EngineError('OPERATION_TIMEOUT', 'timed out waiting for the page to finish committing', {
        retryable: false,
        cause: lastCause,
      });
    }
    try {
      return await send();
    } catch (cause) {
      if (!(cause instanceof ProtocolError) || cause.code !== -32000 || !COMMITTING_PAGE.test(cause.message)) throw cause;
      lastCause = cause;
      onRefused?.();
      const remaining = deadline.remaining();
      if (remaining <= 0) {
        throw new EngineError('OPERATION_TIMEOUT', 'timed out waiting for the page to finish committing', { retryable: false, cause });
      }
      await sleep(Math.min(COMMIT_RETRY_MS, remaining), signal);
    }
  }
}

type PageEvent = 'close' | 'crash' | 'load' | 'document';

/** What a page function threw, as the protocol reports it. */
export function thrown(details: { readonly text: string; readonly exception?: { readonly description?: string } }): string {
  return details.exception?.description ?? details.text;
}

export class PageTarget implements InputTarget {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly held: HeldInput;
  private address: string;
  private closed = false;
  private staysOpen: (() => Promise<boolean>) | undefined;
  private isolated: Promise<number> | undefined;
  private readonly bindings = new Map<string, Promise<void>>();
  private readonly scripts = new Map<string, { contextId: number | undefined; handle: Promise<string> }>();
  private documents = 0;
  private withinDocument = 0;
  private inChildFrames = 0;
  /** Whether the current document fired its load event. */
  private loaded = false;
  private gestures: Promise<unknown> = Promise.resolve();
  private readonly handlers = new Map<PageEvent, Set<() => void>>();

  constructor(
    readonly targetId: string,
    readonly session: Session,
    url: string,
    /** The window whose page opened this one with `window.open` or a link, when one did. */
    readonly opener?: PageTarget,
    held: HeldInput = opener?.held ?? new HeldInput(),
  ) {
    this.address = url;
    this.held = held;
    this.keyboard = new Keyboard(this, held);
    this.mouse = new Mouse(this, this.keyboard, held);
  }

  url(): string {
    return this.address;
  }

  navigated(url: string): void {
    this.address = url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /**
   * The browser destroyed the page's own target, as it does when the window
   * closes and when the app quits: `staysOpen` tells the two apart. A
   * connection that drops closes the page without this.
   */
  destroyed(staysOpen: () => Promise<boolean>): void {
    this.staysOpen = staysOpen;
    this.emit('close');
  }

  /** Whether the window closed while its app stays open: the browser destroyed the page's own target, and the app is not quitting. */
  async closedAlone(): Promise<boolean> {
    return this.staysOpen !== undefined && (await this.staysOpen());
  }

  on(event: PageEvent, handler: () => void): () => void {
    let handlers = this.handlers.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      this.handlers.set(event, handlers);
    }
    handlers.add(handler);
    return () => void handlers.delete(handler);
  }

  /** Resolves at the page's next `event`. */
  next(event: PageEvent): Promise<void> {
    return new Promise((resolve) => {
      const stop = this.on(event, () => {
        stop();
        resolve();
      });
    });
  }

  emit(event: PageEvent): void {
    if (event === 'close') {
      if (this.closed) return;
      this.closed = true;
      this.keyboard.reset();
      this.mouse.reset();
    }
    for (const handler of this.handlers.get(event) ?? []) handler();
  }

  /** The document's title; empty while the page has no document to ask. */
  async title(): Promise<string> {
    const { result } = await this.session.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    return typeof result.value === 'string' ? result.value : '';
  }

  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  /**
   * A node id carries this generation to reject nodes of an old document.
   * Both context teardown and frame navigation can advance it in one load.
   */
  get generation(): number {
    return this.documents;
  }

  private nextNodeId = 1;

  /** Reserves `count` ids for one read's new nodes and returns the first: a read that was abandoned never shares one with a later read. */
  reserveIds(count: number): number {
    const first = this.nextNodeId;
    this.nextNodeId += count;
    return first;
  }

  /** How many times the page went to another history entry of the same document (a fragment, pushState, back to one). */
  get sameDocumentNavigations(): number {
    return this.withinDocument;
  }

  /** The page went to another entry of its document. */
  navigatedWithinDocument(): void {
    this.withinDocument += 1;
  }

  /** How many times a frame inside the page navigated, to another document or within its own. */
  get childFrameNavigations(): number {
    return this.inChildFrames;
  }

  /** A frame inside the page navigated. */
  navigatedInChildFrame(): void {
    this.inChildFrames += 1;
  }

  /** Whether the current document has fired its load event. */
  get hasLoaded(): boolean {
    return this.loaded;
  }

  /** The current document fired its load event. */
  markLoaded(): void {
    this.loaded = true;
    this.emit('load');
  }

  /** The page has another document: the isolated world of the last one is dropped, and its nodes are no longer this page's. */
  documentChanged(): void {
    this.isolated = undefined;
    this.scripts.clear();
    this.documents += 1;
    this.loaded = false;
    this.emit('document');
  }

  /**
   * The renderer crashed: its document is gone, and so is every answer it
   * owed. A gesture still waiting for one would hold the next back for good,
   * and nothing it pressed is held in the renderer that comes next.
   */
  crashed(): void {
    this.documentChanged();
    this.bindings.clear();
    this.gestures = Promise.resolve();
    this.keyboard.reset();
    this.mouse.reset();
  }

  /**
   * Runs one gesture after the ones before it have let go. A gesture its
   * caller stopped waiting for still has keys and buttons to release once
   * the page answers; the next one starts with none held. One that never
   * lets go (a page that stopped drawing frames answers no wait for one)
   * holds its turn only a moment past `deadline`, its operation's end. Its
   * turn starts when the one before it ends, however long it waited: a
   * gesture that gave up waiting lets none past the one still holding input.
   */
  exclusive<T>(gesture: () => Promise<T>, deadline: Deadline): Promise<T> {
    const before = this.gestures;
    const run = before.then(gesture);
    const settled = run.then(() => undefined, () => undefined);
    this.gestures = before.then(
      () =>
        new Promise<void>((resolve) => {
          const lapsed = setTimeout(resolve, Math.min(Math.max(0, deadline.remaining()) + RELEASE_MS, MAX_TIMER_MS));
          lapsed.unref();
          void settled.then(() => {
            clearTimeout(lapsed);
            resolve();
          });
        }),
    );
    return run;
  }

  private recording = false;
  private captures = 0;

  /** Video owns the session's one screencast while it records, even if a gesture or screenshot is in progress. */
  setRecording(active: boolean): void {
    this.recording = active;
    if (this.captures > 0) this.drawForCapture(!active);
  }

  /**
   * A screencast makes Chromium draw a hidden window at its normal frame rate.
   * Skip the frames on the wire. Commands on this session go out in order,
   * so the next input need not wait for a reply.
   */
  private drawForCapture(active: boolean): void {
    const command = active
      ? this.session.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: SKIP_FRAMES })
      : this.session.send('Page.stopScreencast');
    void command.catch(() => undefined);
  }

  /** Keeps frames flowing until the last screenshot or gesture releases the window. */
  keepDrawing(): () => void {
    this.captures += 1;
    if (!this.recording && this.captures === 1) this.drawForCapture(true);
    return () => {
      this.captures -= 1;
      if (!this.recording && this.captures === 0) this.drawForCapture(false);
    };
  }

  /** A hidden window may never answer a screenshot request unless something captures it. */
  async captured<T>(capture: () => Promise<T>): Promise<T> {
    const release = this.keepDrawing();
    try {
      return await capture();
    } finally {
      release();
    }
  }

  /** The execution context of the engine's isolated world in the page's main frame, made once per document. */
  world(): Promise<number> {
    if (this.isolated === undefined) {
      const session = this.session;
      const world = (async () => {
        const { frameTree } = await session.send('Page.getFrameTree');
        const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: WORLD_NAME, grantUniveralAccess: false });
        return executionContextId;
      })();
      this.isolated = world;
      world.catch(() => {
        if (this.isolated === world) this.isolated = undefined;
      });
    }
    return this.isolated;
  }

  /** The execution context of the current document's isolated world if it has already been created. */
  currentWorld(): Promise<number> | undefined {
    return this.isolated;
  }

  /** Registers a DevTools runtime binding in the engine's isolated world once per session. */
  ensureBinding(name: string): Promise<void> {
    let pending = this.bindings.get(name);
    if (pending === undefined) {
      pending = this.session.send('Runtime.addBinding', { name, executionContextName: WORLD_NAME }).then(() => undefined);
      this.bindings.set(name, pending);
      pending.catch(() => {
        if (this.bindings.get(name) === pending) this.bindings.delete(name);
      });
    }
    return pending;
  }

  /**
   * Keeps a function as a private DevTools handle until Chromium destroys
   * its context. Only constant engine sources belong here, never call data.
   * A failed installation leaves the next read free to try again.
   */
  script(source: string, contextId?: number): Promise<string> {
    const cached = this.scripts.get(source);
    if (cached !== undefined && cached.contextId === contextId) return cached.handle;
    const installed = this.session.send('Runtime.evaluate', {
      expression: `(${source})`,
      ...(contextId === undefined ? {} : { contextId }),
    }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      if (result.objectId === undefined) throw new Error('the window could not install the page function');
      return result.objectId;
    });
    this.scripts.set(source, { contextId, handle: installed });
    installed.catch(() => {
      if (this.scripts.get(source)?.handle === installed) this.scripts.delete(source);
    });
    return installed;
  }

  /**
   * Runs test code in the page's own world, where the app's globals are:
   * `source` is a function expression called with `arg`. Rejects with
   * `EvaluateError` when the code throws.
   */
  async evaluateInPage(source: string, arg: unknown): Promise<unknown> {
    const { session } = this;
    const { result: scope } = await session.send('Runtime.evaluate', { expression: 'globalThis' });
    if (scope.objectId === undefined) throw new Error('the page has no global object to run code on');
    try {
      return await callForPlainData(session, { objectId: scope.objectId, source, arg, userGesture: true });
    } finally {
      void session.send('Runtime.releaseObject', { objectId: scope.objectId }).catch(() => undefined);
    }
  }

  /**
   * Reloads the page's document and resolves once the new one has loaded: a
   * load the document before it was still finishing does not count. Rejects
   * when the window closes or its renderer crashes instead.
   */
  async reload(
    budget: { readonly send: <T>(input: () => Promise<T>) => Promise<T>; readonly withdraw: () => void; readonly waits: Deadline },
    signal?: AbortSignal,
  ): Promise<void> {
    let before = this.documents;
    const stopRetry = new AbortController();
    const onSignalAbort = (): void => stopRetry.abort(signal?.reason);
    if (signal?.aborted) stopRetry.abort(signal.reason);
    else signal?.addEventListener('abort', onSignalAbort, { once: true });
    let stop: () => void = () => undefined;
    const ended = new Promise<never>((_resolve, reject) => {
      const gone = (): void => {
        stopRetry.abort();
        reject(new Error('the window closed or its renderer crashed while it reloaded (Target closed)'));
      };
      const stops = [this.on('close', gone), this.on('crash', gone)];
      stop = () => stops.forEach((off) => off());
    });
    ended.catch(() => undefined);
    try {
      const sendReload = (): Promise<unknown> => {
        // Re-read before each attempt so an earlier navigation that finished during a commit-gap retry cannot satisfy this reload.
        before = this.documents;
        return this.session.send('Page.reload');
      };
      const reload = retryWhileCommitting(() => budget.send(sendReload), budget.waits, stopRetry.signal, () => budget.withdraw());
      reload.catch(() => undefined);
      await Promise.race([reload, ended]);
      while (this.documents === before) await Promise.race([this.next('document'), ended]);
      if (!this.loaded) await Promise.race([this.next('load'), ended]);
    } finally {
      stop();
      stopRetry.abort();
      signal?.removeEventListener('abort', onSignalAbort);
    }
  }

  /** Calls a self-contained page function in the isolated world with JSON arguments and returns its JSON result. */
  async evaluate<A extends readonly unknown[], R>(fn: (...args: A) => R | Promise<R>, ...args: A): Promise<R> {
    const session = this.session;
    const contextId = await this.world();
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
    if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
    return result.value as R;
  }
}
