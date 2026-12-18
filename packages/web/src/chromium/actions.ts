/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the call's budget. A node
 * action finds the point to act at in the page's viewport and makes the
 * gesture a point action makes there; page-side checks and writes run in
 * the node's own document.
 */

import { statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { CLOSED_SHADOW_ROOTS_KEY } from '../closed-shadow.ts';
import { scrollExtent } from '../support.ts';
import { mimeTypeForPath } from './mime.ts';
import {
  CallBudget,
  EngineError,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  pollCondition,
  sleep,
  TestError,
  type CallFailureTranslation,
  type Deadline,
  type EngineActions,
  type EngineCall,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineTypeOptions,
  type KeyModifier,
  type LocatorAction,
  type NodeRef,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionableTarget, confirmUnderPointer, op, requireEditableFocus, waitReady, whole, type ActionableTarget, type Box, type NodeTarget } from './actionability.ts';
import type { Session } from './cdp/connection.ts';
import type { MouseButton } from './cdp/input.ts';
import { classifyCdpActionError, classifyCdpInputError, isPreMutationDetached, isStaleProtocolError, lostFocus, notActionable, stale } from './errors.ts';
import { nextFrame, reportChecked, type NodeOps } from './in-page/node-ops.ts';
import { locate } from './locate.ts';
import { newObjectGroup, WORLD_NAME, type CdpPage } from './page.ts';
import { ROOT_NODE_ID, type CdpRefRegistry, type RefHome } from './read.ts';

/** The locator actions this engine performs: the base kinds and the later ones it lists, with held modifiers on a tap. */
export const WEB_ACTIONS: EngineActions = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'], modifiers: true };

/** The pointer actions this engine performs at a point. */
export const WEB_POINTER_ACTIONS: EnginePointerActions = { kinds: POINTER_ACTION_KINDS };

/** How long a long press holds the button when the action names no duration. */
const DEFAULT_LONG_PRESS_MS = 500;
/** How long before its call ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** Below this much budget no `scrollTo` jump starts: a jump is a round trip and a rendered frame. */
const MIN_JUMP_MS = 50;
/** The most bytes one upload carries to a browser on another machine: they cross the protocol in one message. */
const MAX_REMOTE_UPLOAD_BYTES = 50 * 1024 * 1024;

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/** One action on one node: the node, and the budget its input goes through. */
interface Step extends NodeTarget {
  readonly registry: CdpRefRegistry;
  /** Where the ref binds, with the locator that named it alone when one did. */
  readonly home: RefHome;
  readonly budget: CallBudget;
  /** The browser runs on another machine: it reads no path of this one. */
  readonly remote: boolean;
}

/** What a multi-command gesture checks before each new input: the call's signal, and its budget, which can end with the signal not aborted. */
function gesture(budget: CallBudget): { readonly signal: AbortSignal; readonly check: () => void } {
  return { signal: budget.call.signal, check: () => budget.check() };
}

/**
 * A budget for input to one tab. The tab can close while the call awaits a
 * read: the pipe hands over a reply and the tab's detach in one chunk, so the
 * call resumes on a closed tab and its first input is refused before it goes
 * out. Marked sent, that refusal would read as an input that closed its own
 * tab, which a caller counts as done. The first input on a closed tab fails
 * as a closed tab instead. A later one still counts as sent, since an
 * earlier input can have closed the tab.
 */
class TabBudget extends CallBudget {
  constructor(
    private readonly page: CdpPage,
    call: EngineCall,
    label: string,
    translate: CallFailureTranslation,
  ) {
    super(call, label, translate);
  }

  override send<T>(input: () => Promise<T>): Promise<T> {
    if (!this.sent && this.page.isClosed()) {
      this.check();
      throw new EngineError('INVALID_STATE', `${this.label}: the tab closed before the input went out`, { retryable: false });
    }

    return super.send(input);
  }
}

/** Confirms a single-match located ref still uniquely names the same element before acting on it. */
async function verifyUnique(page: CdpPage, registry: CdpRefRegistry, home: RefHome, deadline: Deadline, signal: AbortSignal): Promise<void> {
  const { unique } = home;
  if (unique === undefined) return;
  const { homes = [] } = await locate(page, unique.expression, {
    registry,
    settings: unique.settings,
    deadline: Date.now() + Math.max(1, deadline.remaining()),
    signal,
    store: false,
  });
  if (homes.length !== 1 || homes[0]?.frameId !== home.frameId || homes[0].registryId !== home.registryId) {
    throw stale(homes.length > 1 ? 'the locator now matches more than one element' : 'the located element changed before the action ran');
  }
}

/**
 * Performs one locator action on the node a ref names. A `swipe` on the
 * observation root is the viewport swipe and a `scrollTo` on it scrolls the
 * page; any other action on the root acts on the document element. Stale
 * when the ref no longer binds; `ACTION_MAY_HAVE_COMMITTED` once input may
 * have reached the app. With `options.remote` the browser runs on another
 * machine, so `setInputFiles` carries the files' bytes instead of their
 * paths.
 */
export function performOnNode(page: CdpPage, registry: CdpRefRegistry, ref: NodeRef, action: LocatorAction, call: EngineCall, options?: { readonly remote?: boolean }): Promise<void> {
  const budget = new TabBudget(page, call, action.kind, (cause, _label, committed) => classifyCdpActionError(cause, action, committed));
  return budget.run(async () => {
    if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) return swipeViewport(page, budget, action);
    const home = registry.lookup(ref);
    const step: Step = { page, frameId: home.frameId, registryId: home.registryId, call: budget.call, deadline: budget.waits, registry, home, budget, remote: options?.remote === true };
    if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) return scrollTo(step, action, true);
    await verifyUnique(page, registry, home, budget.waits, budget.call.signal);
    return act(step, action);
  });
}

/** Only DOM commands need a remote object handle. Release it in the session that owns it. */
async function withHandle(step: Step, run: (objectId: string) => Promise<void>, chooser?: { frameId: string; backendNodeId: number }): Promise<void> {
  const objectGroup = newObjectGroup();
  const frameId = chooser?.frameId ?? step.frameId;
  try {
    const objectId = chooser === undefined
      ? await step.page.resolveRegistryId(frameId, step.registryId, objectGroup)
      : await step.page.resolveBackendNode(frameId, chooser.backendNodeId, objectGroup);
    await run(objectId);
  } finally {
    step.page.releaseGroup(frameId, objectGroup);
  }
}

/**
 * Runs a mutating `NodeOps` call through `budget`: frame and world setup runs
 * before marking input sent, and a pre-mutation detachment withdraws the mark
 * (when nothing earlier in the call sent input) so the harness retries as
 * `NODE_STALE` instead of reporting `ACTION_MAY_HAVE_COMMITTED`.
 */
async function sendOp<K extends keyof NodeOps>(
  budget: CallBudget,
  target: Pick<NodeTarget, 'page' | 'frameId' | 'registryId'> | { readonly page: CdpPage; readonly frameId: string; readonly objectId: string },
  name: K,
  ...args: Parameters<NodeOps[K]>
): Promise<Awaited<ReturnType<NodeOps[K]>>> {
  const alreadySent = budget.sent;
  try {
    const dispatch = <T>(input: () => Promise<T>): Promise<T> => budget.send(input);
    return 'objectId' in target
      ? await target.page.callNodeOp(target.frameId, target.objectId, name, args, dispatch)
      : await target.page.callRegistryOp(target.frameId, target.registryId, name, args, dispatch);
  } catch (cause) {
    if (!alreadySent && isPreMutationDetached(cause)) budget.withdraw();
    throw cause;
  }
}

/** Retargets a field action from a `<label>` (or text inside one) to its associated control. */
async function followLabel(step: Step): Promise<Step> {
  const controlId = await step.page.followLabel(step.frameId, step.registryId);
  return controlId === null ? step : { ...step, registryId: controlId };
}

function act(step: Step, action: LocatorAction): Promise<void> {
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionableTarget(step, false).then(async (target) => {
        step.budget.check();
        await step.page.mouse.move(target.point.x, target.point.y, gesture(step.budget));
        await confirmUnderPointer(step, target, false);
      });
    case 'longPress':
      return longPressNode(step, action.durationMs);
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected', []).then(() => sendOp(step.budget, step, 'blur'));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return followLabel(step).then((target) => fill(target, action.kind === 'fill' ? action.value : ''));
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action.key);
    case 'selectOption':
      return followLabel(step).then((target) => selectOption(target, action));
    case 'setInputFiles':
      return step.remote ? readForRemote(resolvePaths(action.paths)).then((upload) => setInputFiles(step, upload)) : setInputFiles(step, resolvePaths(action.paths));
    case 'setInputFilePayloads':
      return setInputFiles(step, { kind: 'payloads', files: action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') })) });
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action, false);
  }
}

/** One pointer action at a point in the page's viewport, with nothing resolved behind it: the page decides what the gesture lands on, as it does for a person. */
export function performAtPoint(page: CdpPage, point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void> {
  const label = `${action.kind} at point`;
  const budget = new TabBudget(page, call, label, classifyCdpInputError);
  return budget.run(async () => {
    const at = whole(point);
    switch (action.kind) {
      case 'tap':
        return click(page, budget, at, {});
      case 'doubleTap':
        return click(page, budget, at, { clickCount: 2 });
      case 'secondaryTap':
        return click(page, budget, at, { button: 'right' });
      case 'hover':
        return budget.send(() => page.mouse.move(at.x, at.y));
      case 'longPress':
        return longPress(page, budget, at, action.durationMs);
      case 'dragTo':
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)));
      case 'swipeTo':
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? 0);
      case 'swipe':
        return swipeAt(page, budget, at, action);
    }
  });
}

/**
 * Types into whatever holds focus, refusing when nothing that takes
 * keystrokes does. `replace` selects the focused field's whole content in
 * the page and deletes it first.
 */
export function dispatchTypeText(page: CdpPage, { text, replace }: EngineTypeOptions, call: EngineCall): Promise<void> {
  const budget = new TabBudget(page, call, 'keyboard.type', classifyCdpInputError);
  return budget.run(async () => {
    const objectGroup = newObjectGroup();
    const focused = await requireEditableFocus(page, objectGroup);
    try {
      if (replace === true) {
        // Selected in the page rather than with a shortcut, whose binding differs by platform. Focus that left meanwhile would take the Delete.
        if (!(await sendOp(budget, { page, frameId: focused.frameId, objectId: focused.objectId }, 'selectAll'))) throw lostFocus();
        await budget.send(() => page.keyboard.press('Delete', gesture(budget)));
      }
      await budget.send(() => page.keyboard.type(text, gesture(budget)));
    } finally {
      page.releaseGroup(focused.frameId, objectGroup);
    }
  });
}

/** Sends one key, its modifiers held, to whatever holds focus. */
export function pressKey(page: CdpPage, { key, modifiers = [] }: EnginePressOptions, call: EngineCall): Promise<void> {
  const budget = new TabBudget(page, call, 'keyboard.press', classifyCdpInputError);
  return budget.run(() => budget.send(() => page.keyboard.press(chord(key, modifiers), gesture(budget))));
}

/** A key with its modifiers, in the chord form the keyboard presses. */
function chord(key: string, modifiers: readonly KeyModifier[]): string {
  return [...modifiers, key].join('+');
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  await clickNode(step, await actionableTarget(step, true), {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected', []);
  if ((await sendOp(step.budget, step, 'focus')) === 'moved') throw lostFocus();
}

/**
 * Scrolls the element into view once it lays out a box, as Playwright does:
 * one of no size counts, and it is scrolled once, so a lazy loader that fills
 * the element as it comes into view does not scroll it again.
 */
async function scrollIntoView(step: Step): Promise<void> {
  const noBox = 'it lays out no box (display: none, or not in the page)';
  let reason = noBox;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const { box, moving } = await op(step, 'stableBox');
      // A box of no size (an empty element) still has a place to scroll to.
      if (box === null) {
        reason = noBox;
        // The read above can answer after the call ended: nothing more scrolls then.
        step.budget.check();
        return op(step, 'scrollIntoViewIfNeeded');
      }
      if (moving) {
        reason = 'it is still moving';
        return false;
      }
      // The browser's own scroll, as Playwright's: an element with display: contents scrolls by what lays out its content.
      const frame = step.page.frame(step.frameId);
      if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the element is in went away', { retryable: true });
      return withHandle(step, (objectId) => step.budget.send(() => frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId }))).then(() => true, (cause: unknown) => {
        if (!(cause instanceof Error) || !/layout object/i.test(cause.message)) throw cause;
        step.budget.check();
        return op(step, 'scrollIntoViewIfNeeded');
      });
    },
    onTimeout: () => notActionable(`the element cannot be scrolled into view: ${reason}`),
  });
}

/**
 * Date, time, color, and range inputs take their value directly; a text
 * field is focused and selected in the page, then filled through CDP
 * `Input.insertText` (or `Delete` when clearing), which dispatches a trusted,
 * cancellable `beforeinput` event without sending keystrokes to page key
 * listeners.
 */
async function fill(step: Step, value: string): Promise<void> {
  const { budget, page } = step;
  await waitReady(step, 'checkEditable', []);
  const outcome = await sendOp(budget, step, 'fillValue', value);
  if (outcome.kind === 'set') {
    if (!outcome.result.ok) throw notActionable(outcome.result.reason);
    return;
  }
  if (outcome.kind === 'lostFocus') throw lostFocus();
  if (outcome.kind === 'inserted') return;
  if (value === '') await budget.send(() => page.keyboard.press('Delete', gesture(budget)));
  else await budget.send(() => page.keyboard.insertText(value));
}

/** The binding every check reports through, with the id of its own watch: a binding stays in its world once added. */
const CHECKED_BINDING = '__e2e_checked';

/** Sessions that already registered `CHECKED_BINDING` for `WORLD_NAME`: one registration covers reloads and future isolated worlds on that session. */
const checkedBindings = new WeakMap<Session, Promise<void>>();

/** Registers `CHECKED_BINDING` once per CDP session, deduplicating concurrent callers and clearing failed attempts. */
function ensureCheckedBinding(session: Session): Promise<void> {
  let pending = checkedBindings.get(session);
  if (pending === undefined) {
    pending = session.send('Runtime.addBinding', { name: CHECKED_BINDING, executionContextName: WORLD_NAME }).catch((cause: unknown) => {
      if (checkedBindings.get(session) === pending) checkedBindings.delete(session);
      throw cause;
    });
    checkedBindings.set(session, pending);
  }
  return pending;
}

/** How many checks this process watched: each reports with an id of its own. */
let watches = 0;

/**
 * Watches the native box `control` for a change to `want` until `stop`: the
 * page reports it through a binding only the engine's isolated world has. A
 * report sent before the change closes the tab arrives before the browser
 * detaches the tab's session. Calling `stop` unsubscribes on Node and removes
 * the page-side listeners and timer immediately when the page is still open.
 */
async function watchChecked(control: Step, want: boolean): Promise<{ readonly reported: () => boolean; readonly stop: () => void }> {
  const { page, frameId } = control;
  const frame = page.frame(frameId);
  if (frame === undefined) throw stale('the frame the element is in went away');
  const { session } = frame;
  const id = String(++watches);
  let reported = false;
  let cleanupId: string | undefined;
  let stopped = false;
  const unsubscribe = session.on('Runtime.bindingCalled', (event) => {
    if (event.name === CHECKED_BINDING && event.payload === id) reported = true;
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    if (cleanupId === undefined) return;
    const handle = cleanupId;
    cleanupId = undefined;
    if (page.isClosed()) return;
    if (reported) {
      page.releaseObject(session, handle);
      return;
    }
    void session.send('Runtime.callFunctionOn', {
      objectId: handle,
      functionDeclaration: 'function() { this(); }',
      returnByValue: true,
    }).catch(() => undefined).finally(() => page.releaseObject(session, handle));
  };
  const objectGroup = newObjectGroup();
  try {
    await ensureCheckedBinding(session);
    const executionContextId = await page.ensureIsolatedWorld(frameId);
    const backendNodeId = await page.backendNodeOf(frameId, await page.resolveRegistryId(frameId, control.registryId, objectGroup));
    const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
    if (object.objectId === undefined) throw stale(`node ${control.registryId} is no longer in the page`);
    const cleanup = await page.callFunction(
      frameId,
      reportChecked.toString(),
      [{ objectId: object.objectId }, { value: CHECKED_BINDING }, { value: id }, { value: want }, { value: Math.max(1, control.deadline.remaining()) }],
      { world: 'isolated', returnByValue: false },
    );
    cleanupId = cleanup.objectId;
  } catch (cause) {
    stop();
    throw cause;
  } finally {
    page.releaseGroup(frameId, objectGroup);
  }
  return { reported: () => reported, stop };
}

/**
 * The failures of a check or uncheck whose box reported the wanted state,
 * after which its tab closed before the state was read.
 */
const changedThenClosed = new WeakSet<Error>();

/** Whether `cause` is a check or uncheck that did its work and closed its tab: the surface takes it as done when the tab closed as a tab does. */
export function closedByChange(cause: unknown): boolean {
  return cause instanceof Error && changedThenClosed.has(cause);
}

/**
 * Sets a checkbox, switch, or radio with one click, then polls its state
 * until the deadline, so a control that commits after an await passes and
 * one that never changes fails. A control gone by the first read took the
 * click (an app that swaps a picked radio for its selected view); one that
 * goes later, still in its old state, fails. A tab that closes once the
 * click went out, as a popup whose Done checkbox closes it does, cannot be
 * read: the click counts as done only when the page reported the box
 * changing to the wanted state (`reportChecked`), which the surface takes as
 * done when the tab closed as a tab does. A box that cancelled the click,
 * closed its tab on mousedown, or whose `change` handler set it back, those
 * on the document and the window included, and a tab that closes after a
 * read found the control unchanged, fail the action. A box set back in a
 * later task and then closed passes unless a read came between the two:
 * the page has no way to report its state as it closes.
 */
async function setChecked(step: Step, want: boolean): Promise<void> {
  const { page, budget } = step;
  const verb = want ? 'check' : 'uncheck';
  const control = await followLabel(step);
  const initial = await op(control, 'checkState', want);
  if (initial.kind === 'none') throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${verb}`);
  if (initial.kind === 'already') return;
  if (initial.kind === 'radio') throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  if (control !== step) await waitReady(control, 'checkControlEnabled', [], { explainClose: true });
  const unchanged = (detail = ''): EngineError => notActionable(`${verb} clicked the control but its checked state did not change${detail}`);
  const watch = await watchChecked(control, want);
  // A browser that went away closed every tab with it, and says nothing of the box.
  const tabClosed = (): boolean => page.isClosed() && !page.connection.isClosed();
  // A tab that closed is done only if its box reported the wanted state: a click that went out can have changed
  // nothing, as one a handler cancels.
  const closedFailure = (cause: unknown): EngineError => {
    if (!watch.reported()) return unchanged(' before its tab closed');
    const done = new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} changed the control, and its tab closed before its state was read`, { retryable: false, cause });
    changedThenClosed.add(done);
    return done;
  };
  try {
    try {
      await clickNode(step, await actionableTarget(step, true, { explainClose: true }), {});
    } catch (cause) {
      // A tab that closed before the click went out, as while its box was still disabled, says nothing of a change:
      // the click's own failure says why it never went out.
      if (tabClosed() && budget.sent) throw closedFailure(cause);
      throw cause;
    }
    let first = true;
    await pollCondition({
      deadline: step.deadline,
      signal: step.call.signal,
      negated: false,
      evaluate: async () => {
        const firstRead = first;
        first = false;
        try {
          return (await op(control, 'readChecked')) === want;
        } catch (cause) {
          // A read that found the box unchanged came first: the tab closing later does not change it back.
          if (tabClosed()) throw firstRead ? closedFailure(cause) : unchanged(' before its tab closed');
          if (!isStaleProtocolError(cause) && !isDetached(cause)) throw cause;
          if (firstRead) return true;
          throw unchanged(' before the control was replaced');
        }
      },
      onTimeout: () => unchanged(),
    });
  } finally {
    watch.stop();
  }
}

/** Whether a node op refused a node that left its document. */
function isDetached(cause: unknown): boolean {
  return cause instanceof Error && /detached|not in the document|no longer in the/i.test(cause.message);
}

async function press(step: Step, key: string): Promise<void> {
  await waitReady(step, 'checkConnected', []);
  if ((await sendOp(step.budget, step, 'focus', true)) === 'moved') throw lostFocus();
  await step.budget.send(() => step.page.afterAction(
    () => step.page.keyboard.press(key, gesture(step.budget)),
    Math.max(1, step.deadline.remaining()),
    step.call.signal,
  ));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', [option]);
  const outcome = await sendOp(step.budget, step, 'selectOption', option);
  if (!outcome.ok) throw notActionable(outcome.reason);
}

/** One file as the page is given it. */
interface FilePayload {
  readonly name: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly lastModified?: number;
  readonly relativePath?: string;
}

/** Files for an upload: paths on this machine, or in-memory payloads. `carried` is set for a browser on another machine: the files' bytes, none for a directory. */
type Upload =
  | { readonly kind: 'paths'; readonly paths: readonly string[]; readonly directory: boolean; readonly carried?: readonly FilePayload[] }
  | { readonly kind: 'payloads'; readonly files: readonly FilePayload[] };

/**
 * Absolute paths for `setInputFiles`, each one that exists: files, or one
 * directory alone (for a `webkitdirectory` input). A missing path, or a mix
 * the browser cannot upload, fails before anything is clicked.
 */
function resolvePaths(paths: readonly string[]): Upload & { readonly kind: 'paths' } {
  let directories = 0;
  const resolved = paths.map((file) => {
    const absolute = path.resolve(file);
    try {
      if (statSync(absolute).isDirectory()) directories += 1;
    } catch (cause) {
      throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    return absolute;
  });
  if (directories > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: Multiple directories are not supported');
  if (directories === 1 && resolved.length > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File paths must be all files or a single directory');
  return { kind: 'paths', paths: resolved, directory: directories === 1 };
}

/** Collects every file under `rootDir` with its POSIX `webkitRelativePath` (`<rootName>/...`), sorted deterministically. */
async function collectDirectoryFiles(rootDir: string): Promise<{ readonly file: string; readonly relativePath: string }[]> {
  const rootName = path.basename(rootDir);
  const out: { readonly file: string; readonly relativePath: string }[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile() || (entry.isSymbolicLink() && (await stat(full)).isFile())) out.push({ file: full, relativePath: rel });
    }
  };
  await walk(rootDir, rootName);
  return out;
}

/**
 * Reads an upload's files here, for a browser attached over WebSocket or on
 * another machine, which does not receive raw runner paths. A file that cannot
 * be read, or more bytes than one message carries, fails before anything is
 * clicked; each file is sized before it is read, so one past the limit is never loaded.
 */
async function readForRemote(upload: Upload & { readonly kind: 'paths' }): Promise<Upload> {
  const entries: { readonly file: string; readonly relativePath?: string }[] = upload.directory
    ? await collectDirectoryFiles(upload.paths[0]!)
    : upload.paths.map((file) => ({ file }));
  let bytes = 0;
  const carried: FilePayload[] = [];
  const tooLarge = (): TestError => new TestError('INVALID_ARGUMENT', `setInputFiles: the files are larger than the ${MAX_REMOTE_UPLOAD_BYTES / (1024 * 1024)} MB one upload carries to a browser on another machine`);
  for (const { file, relativePath } of entries) {
    let info: Awaited<ReturnType<typeof stat>>;
    let content: Buffer;
    try {
      info = await stat(file);
      if (bytes + info.size > MAX_REMOTE_UPLOAD_BYTES) throw tooLarge();
      content = await readFile(file);
    } catch (cause) {
      if (cause instanceof TestError) throw cause;
      throw new TestError('INVALID_ARGUMENT', `setInputFiles could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    // The file can have grown since it was sized.
    bytes += content.byteLength;
    if (bytes > MAX_REMOTE_UPLOAD_BYTES) throw tooLarge();
    carried.push({
      name: path.basename(file),
      mimeType: mimeTypeForPath(file) ?? '',
      base64: content.toString('base64'),
      lastModified: Math.trunc(info.mtimeMs),
      ...(relativePath === undefined ? {} : { relativePath }),
    });
  }
  return { ...upload, carried };
}

/**
 * Attaches files to a file input, or to a control that opens a file chooser
 * when clicked (a button over a hidden input): that one is tapped with the
 * chooser awaited, and fails `NOT_ACTIONABLE` when none opens. An empty list
 * clears the input.
 */
async function setInputFiles(step: Step, upload: Upload): Promise<void> {
  const count = upload.kind === 'paths' ? upload.paths.length : upload.files.length;
  // Retarget a `<label>` (or descendant) to its associated `<input type="file">` without clicking, matching Playwright.
  const labelled = await followLabel(step);
  let target = step;
  if (labelled !== step) {
    const labelledState = await op(labelled, 'fileInputState', count);
    if (labelledState.kind !== 'chooser') target = labelled;
  }
  let reason = '';
  let state: 'chooser' | 'ready' | undefined;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const checked = await op(target, 'fileInputState', count);
      if (checked.kind === 'notReady') {
        reason = checked.reason;
        return false;
      }
      if (checked.kind === 'invalid') throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${checked.reason}`);
      state = checked.kind;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (state === 'chooser') {
    // One chooser-opened upload of a page at a time, through its files: a chooser names no click, so two waiting at once could take each other's.
    return step.page.withFileChooser(
      async () => clickNode(step, await actionableTarget(step, true), {}),
      ({ frameId, backendNodeId, mode }) => {
        if (count > 1 && mode === 'selectSingle') throw new TestError('INVALID_ARGUMENT', 'setInputFiles: Non-multiple file input can only accept single file');
        return withHandle(step, (objectId) => attach(step.budget, { page: step.page, frameId, objectId }, upload, false), { frameId, backendNodeId: backendNodeId ?? -1 });
      },
      Math.max(1, step.deadline.remaining()),
      step.call.signal,
    );
  }
  await withHandle(target, (objectId) => attach(step.budget, { page: target.page, frameId: target.frameId, objectId }, upload, true));
}

/**
 * Sets an upload's files on a file input: paths through the browser,
 * payloads and the bytes carried to a remote browser written in the page.
 * `inDocument` is false for a chooser's input, which the app need not have
 * placed in the document.
 */
async function attach(budget: CallBudget, input: { page: CdpPage; frameId: string; objectId: string }, upload: Upload, inDocument: boolean): Promise<void> {
  if (upload.kind === 'payloads') {
    if (upload.files.length === 0) {
      await sendOp(budget, input, 'clearFiles', inDocument);
      return;
    }
    budget.check();
    const takesDirectory = await op(input, 'takesDirectory');
    if (takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: [webkitdirectory] input requires passing a path to a directory');
    await sendOp(budget, input, 'setFiles', upload.files, inDocument);
    return;
  }
  if (upload.paths.length === 0) {
    await sendOp(budget, input, 'clearFiles', inDocument);
    return;
  }
  budget.check();
  const takesDirectory = await op(input, 'takesDirectory');
  if (upload.directory && !takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File input does not support directories, pass individual files instead');
  if (!upload.directory && takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: [webkitdirectory] input requires passing a path to a directory');
  const { carried } = upload;
  if (carried !== undefined) {
    await sendOp(budget, input, 'setFiles', carried, inDocument);
    return;
  }
  const frame = input.page.frame(input.frameId);
  if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the file input is in went away', { retryable: true });
  if (upload.directory) {
    // Chromium enumerates `webkitdirectory` files asynchronously after `DOM.setFileInputFiles` resolves; wait for its `change` event.
    const armed = frame.session.send('Runtime.callFunctionOn', {
      objectId: input.objectId,
      functionDeclaration: `function () {
        this.__e2eDirDone = new Promise((resolve) => {
          const onDone = () => { cleanup(); resolve(true); };
          const cleanup = () => {
            this.removeEventListener('change', onDone);
            this.removeEventListener('cancel', onDone);
          };
          this.addEventListener('change', onDone, { once: true });
          this.addEventListener('cancel', onDone, { once: true });
          this.__e2eDirCleanup = cleanup;
        });
      }`,
      returnByValue: true,
    });
    await budget.send(() => armed);
    try {
      await budget.send(() => frame.session.send('DOM.setFileInputFiles', { files: [...upload.paths], objectId: input.objectId }));
      await budget.send(() => frame.session.send('Runtime.callFunctionOn', {
        objectId: input.objectId,
        functionDeclaration: 'function () { return this.__e2eDirDone; }',
        awaitPromise: true,
        returnByValue: true,
      }));
    } finally {
      await frame.session.send('Runtime.callFunctionOn', {
        objectId: input.objectId,
        functionDeclaration: 'function () { this.__e2eDirCleanup?.(); delete this.__e2eDirCleanup; delete this.__e2eDirDone; }',
        returnByValue: true,
      }).catch(() => undefined);
    }
    return;
  }
  await budget.send(() => frame.session.send('DOM.setFileInputFiles', { files: [...upload.paths], objectId: input.objectId }));
}

/**
 * Drags the node onto another using trusted pointer input. Chromium's drag
 * interception (`Input.setInterceptDrags`) delivers trusted `pointerdown`,
 * `dragstart`, `dragenter`, `dragover`, `drop`, and `dragend` events for
 * draggable elements, and regular pointer events otherwise. The target is
 * measured once the source is pressed and re-checked after the first move
 * in case `dragstart` shifted or hid the drop zone.
 */
async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const { page, budget, registry } = step;
  const otherHome = registry.lookup(action.target);
  const other: NodeTarget = { page, frameId: otherHome.frameId, registryId: otherHome.registryId, call: step.call, deadline: step.deadline };
  const target = async (): Promise<ActionableTarget> => {
    try {
      await verifyUnique(page, registry, otherHome, step.deadline, step.call.signal);
      return await actionableTarget(other, false);
    } catch (cause) {
      if (budget.sent && cause instanceof EngineError && (cause.code === 'NOT_ACTIONABLE' || cause.code === 'NODE_STALE')) {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    }
  };
  const source = await actionableTarget(step, true);
  await moveOverNode(step, source);
  let before: ActionableTarget | undefined;
  await pointerDrag(
    page,
    budget,
    source.point,
    async () => {
      before = await target();
      return before.point;
    },
    undefined,
    async () => {
      if (before === undefined) return (await target()).point;
      // `dragstart` can move or hide the drop zone: re-measure when it no longer sits at the earlier point.
      const still = await op(other, 'hitTest', before.local.x, before.local.y).catch(() => undefined);
      return still?.ok === true ? before.point : (await target()).point;
    },
  );
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const found = await actionableTarget(step, 'swipe');
  const box: Box | null = found.ownBox;
  if (box === null) throw notActionable('the element has no box on screen to swipe');
  await wheel(step.page, step.budget, action.direction === 'up' || action.direction === 'down' ? box.height : box.width, action, found.point);
}

/**
 * Scrolls the node's container (or with `page`, the page, else what is under
 * the viewport's centre) to an edge, one jump and one rendered frame at a
 * time, until a jump finds it there and moves nothing: content that loads at
 * the edge after a jump's frame gets another jump.
 */
async function scrollTo(step: Step, action: ActionOf<'scrollTo'>, page: boolean): Promise<void> {
  const { edge } = action;
  if (!page) await waitReady(step, 'checkEnabled', [false]);
  let jumps = 0;
  let firstExtent: number | undefined;
  let grew = false;
  const frame = (): Promise<void> => step.page.evaluateMainWorld<void>(step.frameId, nextFrame).catch(() => undefined);
  // Three causes, three reasons: no jump fit the budget, the end kept moving, or the budget ended before a jump confirmed it.
  const outOfBudget = (): EngineError => {
    const done = `${jumps} ${jumps === 1 ? 'jump' : 'jumps'}`;
    const reason = jumps === 0
      ? `the budget ran out before the first jump toward the ${edge} edge`
      : grew
        ? `more content kept loading at the ${edge} edge after ${done}, until the budget ran out`
        : `the budget ran out after ${done}, before a jump confirmed the ${edge} edge`;
    return new EngineError('OPERATION_TIMEOUT', reason, { retryable: false });
  };
  for (;;) {
    if (step.budget.deadline.remaining() < MIN_JUMP_MS) throw outOfBudget();
    step.call.signal.throwIfAborted();
    const { atEdge, moved, extent } = await op(step, 'scrollToEdge', edge, page);
    // At the edge with nothing to move: nothing loaded there since the last jump's frame.
    if (atEdge && !moved) return;
    jumps += 1;
    firstExtent ??= extent;
    if (extent > firstExtent) grew = true;
    await frame();
  }
}

// --- gestures at a point, which node and point actions share ---

/** What a click takes beside its point. */
interface ClickOptions {
  readonly clickCount?: number;
  readonly button?: MouseButton;
  readonly modifiers?: readonly KeyModifier[];
}

/** Clicks at a point with the requested modifiers, button, and consecutive click count. */
async function click(page: CdpPage, budget: CallBudget, at: ViewportPoint, options: ClickOptions): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await budget.send(() => page.afterAction(
    () => page.mouse.click(at.x, at.y, { clickCount, button, modifiers, ...gesture(budget) }),
    Math.max(1, budget.waits.remaining()),
    budget.call.signal,
  ));
}

/**
 * Clicks a node at the point its actionability check found. A pointer that
 * rests there already is pressed where it is. Any other is moved there
 * first, ahead of the call's first input, and the node checked again under
 * it: an app that remounts, moves, covers, or disables its target as the
 * pointer enters has another element at the point by then, or one a press
 * does nothing to, and a press sent with the move would land on that.
 * Stale then, with nothing pressed, so the harness locates the node again.
 */
async function clickNode(step: Step, target: ActionableTarget, options: ClickOptions): Promise<void> {
  const { page, budget } = step;
  const { point } = target;
  const modifiers = options.modifiers ?? [];
  const run = async (): Promise<void> => {
    let moved = false;
    if (!page.mouse.isAt(point.x, point.y)) {
      budget.check();
      await page.mouse.move(point.x, point.y, gesture(budget));
      moved = true;
    }
    if (moved || modifiers.length > 0) await confirmUnderPointer(step, target);
    await click(page, budget, point, { ...options, modifiers: [] });
  };
  if (modifiers.length === 0) return run();
  await page.keyboard.withModifiers(modifiers, gesture(budget), run, true);
}

/**
 * Presses the left button with `down`, runs `held` with it down, and
 * releases it once, at whichever comes first: the end of `held`, the call's
 * cancellation, or its deadline. A press whose reply never comes, or a read
 * that stalls with the button down, would otherwise outlive its call with
 * the button held. Every release is the one promise, `held`'s own included
 * (it is handed `release` for a gesture that ends on one): a release that
 * went out is never sent again, however late its reply, so the app hears
 * one `mouseup` and a late reply cannot release the press of a later gesture.
 */
async function holding<T>(page: CdpPage, budget: CallBudget, down: () => Promise<void>, held: (release: (cancel?: boolean) => Promise<void>) => Promise<T>): Promise<T> {
  const { mouse } = page;
  const { signal } = budget.call;
  let pressed = false;
  let releasing: Promise<void> | undefined;
  const release = (cancel = false): Promise<void> => {
    // Kept only once a release goes out: an end that found nothing held yet leaves the next one free to release.
    if (releasing === undefined && pressed && mouse.holds('left')) releasing = mouse.up({ cancel });
    return releasing ?? Promise.resolve();
  };
  const end = (): void => void release(true).catch(() => undefined);
  signal.addEventListener('abort', end, { once: true });
  const timer = setTimeout(end, Math.max(0, budget.deadline.remaining()));
  try {
    await budget.send(() => {
      pressed = true;
      return down();
    });
    const result = await held(release);
    await release();
    return result;
  } catch (cause) {
    // The gesture's own failure is the one to report.
    await release(true).catch(() => undefined);
    throw cause;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
  }
}

/** Moves the pointer to the locator and checks whether hover invalidated the hit target. */
async function moveOverNode(step: Step, target: ActionableTarget): Promise<void> {
  const { point } = target;
  if (step.page.mouse.isAt(point.x, point.y)) return;
  step.budget.check();
  await step.page.mouse.move(point.x, point.y, gesture(step.budget));
  await confirmUnderPointer(step, target);
}

/** Presses a locator and waits for any navigation it initiates. */
async function longPressNode(step: Step, durationMs: number | undefined): Promise<void> {
  const target = await actionableTarget(step, true);
  await moveOverNode(step, target);
  const { page, budget } = step;
  await page.afterAction(
    () => longPress(page, budget, target.point, durationMs),
    Math.max(1, budget.waits.remaining()),
    budget.call.signal,
  );
}

/** Presses at a point and holds for `durationMs`, never past the call's end, and releases whatever happens. */
async function longPress(page: CdpPage, budget: CallBudget, at: ViewportPoint, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
  const { mouse } = page;
  const down = () => (mouse.isAt(at.x, at.y) ? mouse.down() : mouse.downAt(at.x, at.y));
  const held = await holding(page, budget, down, async () => {
    const time = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
    await sleep(time, budget.call.signal);
    return time;
  });
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the button
 * is down (an app may rearrange on the press), through the midpoint so drag
 * handlers see motion before the drop; with `durationMs`, paced one move a
 * frame across it.
 */
async function pointerDrag(
  page: CdpPage,
  budget: CallBudget,
  from: ViewportPoint,
  target: () => Promise<ViewportPoint>,
  durationMs?: number,
  confirmTarget?: () => Promise<ViewportPoint>,
): Promise<void> {
  const { mouse } = page;
  const down = () => (mouse.isAt(from.x, from.y) ? mouse.down() : mouse.downAt(from.x, from.y));
  await holding(page, budget, down, async (release) => {
    const initial = whole(await target());
    if (durationMs === undefined) {
      const middle = whole({ x: (from.x + initial.x) / 2, y: (from.y + initial.y) / 2 });
      // Chromium coalesces consecutive moves. The app must see motion before release, and the first move can start an HTML drag.
      await budget.send(() => mouse.move(middle.x, middle.y, gesture(budget)));
      const to = confirmTarget === undefined ? initial : whole(await confirmTarget());
      // Complete the final move (and its `dragover` handler during an HTML drag) before releasing so `drop` sees the updated drop effect.
      await budget.send(() => mouse.move(to.x, to.y, gesture(budget)));
      await budget.send(() => release());
      return;
    }
    const to = initial;
    const steps = Math.max(2, Math.round(durationMs / FRAME_MS));
    const startedAt = performance.now();
    for (let index = 1; index <= steps; index += 1) {
      const due = startedAt + (durationMs * index) / steps;
      await sleep(Math.max(0, due - performance.now()), budget.call.signal);
      await budget.send(() => mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps, gesture(budget)));
    }
  });
}

/** A swipe on the page itself: a wheel at the viewport's centre, sized by the scroll container under it. */
async function swipeViewport(page: CdpPage, budget: CallBudget, action: ActionOf<'swipe'>): Promise<void> {
  const viewport = await page.viewportSize();
  await swipeAt(page, budget, whole({ x: viewport.width / 2, y: viewport.height / 2 }), action);
}

/**
 * Sends a wheel event at `point` for `action.distance` of the scroll container
 * under it. Moves the pointer before measuring because a `:hover` rule can
 * reveal or swap the element at `point` and change which container scrolls.
 * Follow-up steps of `screen.scrollUntilVisible` (`continuation: true`) skip
 * that move when the pointer already rests at `point` with no button held.
 */
async function swipeAt(page: CdpPage, budget: CallBudget, point: ViewportPoint, action: { readonly direction: ScrollDirection; readonly distance: number; readonly continuation?: boolean }): Promise<void> {
  if (!(action.continuation === true && page.mouse.isAt(point.x, point.y) && page.mouse.pressed().length === 0)) {
    await budget.send(() => page.mouse.move(point.x, point.y));
  }
  const extent = await page.evaluateMainWorld<number>(page.mainFrame, scrollExtent, [{ direction: action.direction, at: point, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY }]);
  budget.check();
  await wheel(page, budget, extent, action, point);
}

/** Sends a wheel event at `point` for `action.distance` of `extent` along the swipe axis. */
async function wheel(page: CdpPage, budget: CallBudget, extent: number, action: { readonly direction: ScrollDirection; readonly distance: number }, point: ViewportPoint): Promise<void> {
  const { direction } = action;
  const distance = Math.max(1, Math.round(extent * action.distance));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => page.mouse.wheelAt(point.x, point.y, deltaX, deltaY));
  // Chromium acknowledges the wheel before the compositor updates the document.
  await page.evaluateMainWorld<void>(page.mainFrame, nextFrame).catch(() => undefined);
}
