/**
 * The DevTools protocol calls on a window's document and its nodes: the read
 * in the page's own world, the `in-page/` functions that run in the engine's
 * isolated world, and the DOM snapshot.
 */

import { EngineError } from '@e2e-dev/core/engine';
import { decodeJsonTransfer, encodeJsonTransfer, READER_INIT_SCRIPTS, readSemanticsFunction, REGISTRY_KEY, type JsonTransfer, type RawObservedNode, type SemanticMode } from '@e2e-dev/dom';
import type { Connection, Session } from './cdp/connection.ts';
import { closedWindow, stale } from './errors.ts';
import { activeUnder, nodeOp, queryAll, type NodeOps } from './in-page/node-ops.ts';
import { thrown, WORLD_NAME, type PageTarget } from './page.ts';
import { DomSnapshot } from './snapshot.ts';

// The function itself is the receiver. Its arguments cross the protocol as data.
const CALL = 'function (...args) { return this(...args); }';
const NODE_OP = nodeOp.toString();
const ACTIVE_UNDER = activeUnder.toString();

/** What one read of a document asks of the reader. */
export interface PageReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
  /** A second projection of the same document, for a read whose own is not the one a trace shows. */
  readonly screen?: Extract<SemanticMode, { kind: 'tree' }>;
}

/** The nodes one projection of a document listed. */
export interface PageNodes {
  readonly nodes: (RawObservedNode & { readonly ariaRead?: { readonly role: string | null; readonly name: string | null; readonly level: number | null } })[];
  /** The id the reader stamped on each node's element, aligned with `nodes`. */
  readonly ids: string[];
  readonly truncated: boolean;
}

/** One document's read, as the page answers it. */
export interface PageRead extends PageNodes {
  /** The observation projection of the same document, read in the same call, when the read asked for one. */
  readonly screen?: PageNodes;
  readonly title: string;
  /** The window's inner size, in CSS pixels. */
  readonly viewport: { readonly width: number; readonly height: number };
  /** The ids of the elements each selector matched, by selector, in no order across shadow roots. */
  readonly selected: Record<string, string[]>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
}

/**
 * The read, as one function expression of `(options, selectors)`. Its answer
 * is encoded for transfer (`encodeJsonTransfer`), one string that crosses
 * the protocol in one piece; Electron is Chromium, which takes non-ASCII
 * text faster as base64.
 */
const PAGE_READ = `(options, selectors, screen) => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const queryAll = ${queryAll.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  // No prototype: __proto__ is a selector too, and an entry like any other.
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  for (const selector of selectors) {
    try {
      matched[selector] = queryAll(selector);
      for (const element of matched[selector]) keep.add(element);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  const registry = ${JSON.stringify(REGISTRY_KEY)};
  const read = readSemantics(document.documentElement, { ...options, registry, keep });
  const listed = new Set(read.ids);
  const selected = Object.create(null);
  for (const selector in matched) selected[selector] = matched[selector].map((element) => element[REF_KEY]).filter((id) => listed.has(id));
  const part = (read) => ({ nodes: read.nodes, ids: read.ids, truncated: read.truncated });
  const data = { ...part(read), title: document.title, viewport: { width: innerWidth, height: innerHeight }, selected, invalid };
  if (screen !== null) data.screen = part(readSemantics(document.documentElement, { ...options, mode: screen, registry }));
  return encodeJsonTransfer(data, true);
}`;

/**
 * Attaches to every window the app opens from here on, each held before its
 * first document runs a script until `startWindow` lets it go. A
 * window already running when this is sent is attached and not held.
 */
export async function holdNewWindows(root: Session): Promise<void> {
  await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] });
}

/**
 * An inline script can open a blocking dialog as soon as the window runs.
 * Queue the event subscriptions and reader scripts before releasing it.
 * A held window may only answer Page.enable once released.
 */
export function startWindow(session: Session): Promise<void> {
  const enabled = session.send('Page.enable');
  session.send('Runtime.enable').catch(() => undefined);
  for (const source of READER_INIT_SCRIPTS) session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }).catch(() => undefined);
  session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  return enabled;
}

/**
 * Makes a page or frame read as one on a touchscreen (`navigator.maxTouchPoints`,
 * touch event handlers). Mouse input stays mouse input: no touch is made from
 * a click.
 */
export async function emulateTouch(session: Session): Promise<void> {
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
}

/** Failure surfaced when a live window or cross-origin frame rejects touchscreen emulation. */
export function touchEmulationError(scope: 'window' | 'frame', cause: unknown): EngineError {
  const target = scope === 'window' ? 'this window' : 'a cross-origin frame';
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new EngineError('ENGINE_FAILURE', `touchscreen emulation failed on ${target}: ${detail}`, { retryable: false, cause });
}

/**
 * Counts the navigations of the page's frames that run in renderers of their
 * own (a frame of another site), which the page's session never reports: each
 * such frame is attached on a session of its own as it appears, and so are
 * the frames of other sites inside it. With `touchscreen`, each new frame is
 * held before its first document runs a script until it emulates a
 * touchscreen, as its page does, and let go even when that fails. A failure
 * other than the frame going away, to emulate or to follow the frames inside
 * it, goes to `touchFailed`.
 */
export function followOtherRenderers(page: PageTarget, parent: Session, browser: Connection, touchscreen: boolean, touchFailed: (cause: unknown) => void): void {
  parent.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== 'iframe') return;
    const frame = browser.session(sessionId);
    frame.on('Page.frameNavigated', () => page.navigatedInChildFrame());
    frame.on('Page.navigatedWithinDocument', () => page.navigatedInChildFrame());
    followOtherRenderers(page, frame, browser, touchscreen, touchFailed);
    frame.send('Page.enable').catch(() => undefined);
    if (touchscreen) {
      emulateTouch(frame)
        .catch((cause: unknown) => {
          if (!closedWindow(cause)) touchFailed(cause);
        })
        .finally(() => frame.send('Runtime.runIfWaitingForDebugger').catch(() => undefined));
    }
  });
  parent.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: touchscreen, flatten: true, filter: [{ type: 'iframe' }] }).catch((cause: unknown) => {
    if (touchscreen && !closedWindow(cause)) touchFailed(cause);
  });
}

let objectGroups = 0;

/** A DevTools object group of one call's own: releasing it frees that call's handles and never another's still in use. */
function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

export class DevTools {
  /** Runs `work` in the window's isolated world with an object group of its own, released when the call ends. */
  private async inWorld<T>(page: PageTarget, work: (session: Session, contextId: number, group: string) => Promise<T>): Promise<T> {
    const { session } = page;
    const contextId = await page.world();
    const group = newObjectGroup();
    try {
      return await work(session, contextId, group);
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  }

  /**
   * Runs one of `NodeOps` on a node in the isolated world and returns its
   * JSON result. The node is resolved fresh from its backend id, so a node
   * the document dropped fails as stale.
   */
  callOn<K extends keyof NodeOps>(page: PageTarget, backendNodeId: number, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the window`);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: object.objectId }, { value: name }, { value: args }],
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      return result.value;
    });
  }

  /**
   * The backend id of the element a field action on the node works on: the
   * node's own, or, for the text of a label, the control the label names
   * (`followLabel` in `NodeOps`).
   */
  followLabel(page: PageTarget, backendNodeId: number): Promise<number> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the window`);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: object.objectId }, { value: 'followLabel' satisfies keyof NodeOps }, { value: [] }],
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      if (result.objectId === undefined) return backendNodeId;
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    });
  }

  /**
   * Whether the element with keyboard focus takes typed text. Page script
   * stops at the host of a closed shadow root; the DevTools protocol reaches
   * into one, so the walk goes on inside until it finds the focused element.
   */
  focusedTakesText(page: PageTarget): Promise<boolean> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const focusedUnder = async (objectId: string): Promise<string | undefined> =>
        (await session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: ACTIVE_UNDER, arguments: [{ objectId }], objectGroup })).result.objectId;
      const { result: document } = await session.send('Runtime.evaluate', { expression: 'document', contextId: executionContextId, objectGroup });
      const first = document.objectId === undefined ? undefined : await focusedUnder(document.objectId);
      if (first === undefined) return false;
      let active: string = first;
      for (;;) {
        const { node } = await session.send('DOM.describeNode', { objectId: active, depth: 1, pierce: true });
        const closed = node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (closed === undefined) break;
        const { object: root } = await session.send('DOM.resolveNode', { backendNodeId: closed.backendNodeId, executionContextId, objectGroup });
        // Nothing focused inside: the host itself has focus.
        const inner: string | undefined = root.objectId === undefined ? undefined : await focusedUnder(root.objectId);
        if (inner === undefined) break;
        active = inner;
      }
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: active }, { value: 'takesText' satisfies keyof NodeOps }, { value: [] }],
        returnByValue: true,
      });
      return result.value === true;
    });
  }

  /**
   * Reads the window's document in the page's own world, where the reader's
   * scripts keep closed shadow roots and the order of modal dialogs, and
   * queries `selectors` in the same call.
   */
  async read(page: PageTarget, options: PageReadOptions, selectors: readonly string[]): Promise<PageRead> {
    const { screen, ...read } = options;
    const { result, exceptionDetails } = await page.session.send('Runtime.callFunctionOn', {
      objectId: await page.script(PAGE_READ),
      functionDeclaration: CALL,
      arguments: [{ value: read }, { value: selectors }, { value: screen ?? null }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
    // The reader's own answer; the caller checks that its ids and nodes align.
    return decodeJsonTransfer(result.value as JsonTransfer<PageRead>);
  }

  /**
   * The backend id of the element a read listed under `id`, which every node
   * call addresses it by. A node the document dropped, or one of a document
   * the window no longer shows, fails as stale.
   */
  async backendNodeOf(page: PageTarget, id: string): Promise<number> {
    const { session } = page;
    const objectGroup = newObjectGroup();
    try {
      const { result } = await session.send('Runtime.evaluate', { expression: `globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(id)})?.deref()`, objectGroup });
      if (result.objectId === undefined) throw stale(`node ${id} is no longer in the window`);
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** One DOM snapshot of the window's main document, the only place one is captured; undefined while it has none. */
  async snapshot(page: PageTarget): Promise<DomSnapshot | undefined> {
    const { documents, strings } = await page.session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    const document = documents[0];
    return document === undefined ? undefined : new DomSnapshot(document, strings);
  }
}
