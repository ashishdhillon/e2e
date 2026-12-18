/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the call's budget. A node
 * action finds the point to act at in the page's viewport and makes the
 * gesture a point action makes there; page-side checks and writes run in
 * the node's own document. Under `web({ touchscreen: true })` the taps and
 * gestures are a finger's, while a tap the test asked to click (`pointer:
 * 'mouse'`), a hover, and a secondary tap stay the mouse's.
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
  type SwipeAction,
  type ViewportPoint,
  withTimeout,
} from '@e2e-dev/core/engine';
import { actionableTarget, confirmUnderPointer, op, requireEditableFocus, RETRY_ALIGNS, toPage, waitFrames, waitReady, whole, type ActionableTarget, type Box, type NodeTarget } from './actionability.ts';
import type { MouseButton } from './cdp/input.ts';
import { classifyCdpActionError, classifyCdpInputError, isPreMutationDetached, isStaleProtocolError, lostFocus, notActionable, stale } from './errors.ts';
import { nextFrame, type NodeOps } from './in-page/node-ops.ts';
import { locate } from './locate.ts';
import { newObjectGroup, type CdpPage } from './page.ts';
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
/** How long a paced touch drag (`swipeTo`) takes by default, matching Electron. */
const SWIPE_TO_MS = 300;
/** How far a finger moves before Chromium starts to scroll the content under it, in window pixels; the content never makes it up. */
const TOUCH_SLOP_PX = 15;
/** How long a touch drag holds its finger on the source before it moves, as the mobile engine's iOS drag does (agent-device's `coordinateDragHoldDuration`). */
const DRAG_HOLD_MS = 50;
/** How many moves an unpaced touch drag makes: enough for Chromium to read a pan rather than a jump. */
const TOUCH_STEPS = 8;
/** The shortest swipe Chromium reads as a pan rather than a tap, in window pixels. */
const MIN_TOUCH_SWIPE_PX = 16;
/** How long a finger rests for Chromium to take it to have stopped: past the 40ms after which it does. */
const TOUCH_REST_MS = 60;
/** The most of its box one drag of a touch swipe scrolls, as the mobile engine's drags do: a longer swipe is several equal drags. */
const MAX_DRAG_SHARE = 0.65;

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/** Where a finger goes down and where it lifts. */
type SwipePath = { readonly from: ViewportPoint; readonly to: ViewportPoint };

/** Puts one finger down at a point, runs `held` while it is down, and lifts it. */
type Touch = (at: ViewportPoint, held?: (going: () => void) => Promise<void>) => Promise<void>;

/** One action on one node: the node, and the budget its input goes through. */
interface Step extends NodeTarget {
  readonly registry: CdpRefRegistry;
  /** Where the ref binds, with the locator that named it alone when one did. */
  readonly home: RefHome;
  readonly budget: CallBudget;
  /** The browser runs on another machine: it reads no path of this one. */
  readonly remote: boolean;
  /** Taps and gestures are a finger's: `web({ touchscreen: true })`. */
  readonly touchscreen: boolean;
}

/** What a multi-command gesture checks before each new input: the call's signal, and its budget, which can end with the signal not aborted. */
function gesture(budget: CallBudget): { readonly signal: AbortSignal; readonly check: () => void } {
  return { signal: budget.call.signal, check: () => budget.check() };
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
 * paths. With `options.touchscreen` taps and gestures are a finger's.
 */
export function performOnNode(page: CdpPage, registry: CdpRefRegistry, ref: NodeRef, action: LocatorAction, call: EngineCall, options?: { readonly remote?: boolean; readonly touchscreen?: boolean }): Promise<void> {
  const budget = new CallBudget(call, action.kind, (cause, _label, committed) => classifyCdpActionError(cause, action, committed));
  const touchscreen = options?.touchscreen === true;
  return budget.run(async () => {
    if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) return touchscreen ? touchSwipePage(page, budget, action) : swipeViewport(page, budget, action);
    const home = registry.lookup(ref);
    const step: Step = { page, frameId: home.frameId, registryId: home.registryId, call: budget.call, deadline: budget.waits, registry, home, budget, remote: options?.remote === true, touchscreen };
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
      return step.touchscreen ? touchLongPressNode(step, action.durationMs) : longPressNode(step, action.durationMs);
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => sendOp(step.budget, step, 'blur'));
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
      return step.touchscreen ? touchDragTo(step, action) : dragTo(step, action);
    case 'swipe':
      return step.touchscreen ? touchSwipeNode(step, action) : swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action, false);
  }
}

/**
 * One pointer action at a point in the page's viewport, with nothing
 * resolved behind it: the page decides what the gesture lands on, as it does
 * for a person. With `touchscreen` the taps and gestures are a finger's,
 * unless a tap asks to click (`pointer: 'mouse'`).
 */
export function performAtPoint(page: CdpPage, point: ViewportPoint, action: PointerAction, call: EngineCall, touchscreen = false): Promise<void> {
  const label = `${action.kind} at point`;
  const budget = new CallBudget(call, label, classifyCdpInputError);
  return budget.run(async () => {
    const at = whole(point);
    switch (action.kind) {
      case 'tap':
        return touchscreen && action.pointer !== 'mouse' ? touchTap(page, budget, at, 1) : click(page, budget, at, {});
      case 'doubleTap':
        return touchscreen ? touchTap(page, budget, at, 2) : click(page, budget, at, { clickCount: 2 });
      case 'secondaryTap':
        return click(page, budget, at, { button: 'right' });
      case 'hover':
        return budget.send(() => page.mouse.move(at.x, at.y));
      case 'longPress':
        return touchscreen ? touchLongPress(page, budget, () => Promise.resolve(at), action.durationMs) : longPress(page, budget, at, action.durationMs);
      case 'dragTo':
        if (touchscreen) return touchDrag(page, budget, { from: at, to: whole(action.target) }, { holdMs: DRAG_HOLD_MS });
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)));
      case 'swipeTo': {
        const to = whole(action.target);
        if (!touchscreen) return pointerDrag(page, budget, at, () => Promise.resolve(to), action.durationMs ?? 0);
        if (Math.hypot(to.x - at.x, to.y - at.y) < MIN_TOUCH_SWIPE_PX / (await zoomOf(page))) throw notActionable('the requested touch swipe path is too short for Chromium to read as a pan');
        return touchDrag(page, budget, { from: at, to }, { durationMs: action.durationMs ?? SWIPE_TO_MS });
      }
      case 'swipe':
        if (touchscreen) return touchSwipePage(page, budget, action, at);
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
  const budget = new CallBudget(call, 'keyboard.type', classifyCdpInputError);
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
  const budget = new CallBudget(call, 'keyboard.press', classifyCdpInputError);
  return budget.run(() => budget.send(() => page.keyboard.press(chord(key, modifiers), gesture(budget))));
}

/** A key with its modifiers, in the chord form the keyboard presses. */
function chord(key: string, modifiers: readonly KeyModifier[]): string {
  return [...modifiers, key].join('+');
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const clickCount = action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1;
  const modifiers = action.modifiers ?? [];
  if (step.touchscreen && action.kind !== 'secondaryTap' && action.pointer !== 'mouse') return touchTapNode(step, clickCount, modifiers);
  await clickNode(step, await actionableTarget(step, true), { clickCount, button: action.kind === 'secondaryTap' ? 'right' : 'left', modifiers });
}

/** The tap a check or a file chooser makes on the step's node: a finger's on a touchscreen, else a left click. */
async function primaryTap(step: Step): Promise<void> {
  if (step.touchscreen) return touchTapNode(step, 1, []);
  await clickNode(step, await actionableTarget(step, true), {});
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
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
  await waitReady(step, 'checkEditable');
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

/**
 * Sets a checkbox, switch, or radio with one click, then polls its state
 * until the deadline, so a control that commits after an await passes and
 * one that never changes fails. A control gone by the first read took the
 * click (an app that swaps a picked radio for its selected view); one that
 * goes later, still in its old state, fails.
 */
async function setChecked(step: Step, want: boolean): Promise<void> {
  const verb = want ? 'check' : 'uncheck';
  const control = await followLabel(step);
  const initial = await op(control, 'checkState', want);
  if (initial.kind === 'none') throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${verb}`);
  if (initial.kind === 'already') return;
  if (initial.kind === 'radio') throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  if (control !== step) await waitReady(control, 'checkControlEnabled');
  await primaryTap(step);
  const unchanged = (detail = ''): EngineError => notActionable(`${verb} clicked the control but its checked state did not change${detail}`);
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
        if (!isStaleProtocolError(cause) && !isDetached(cause)) throw cause;
        if (firstRead) return true;
        throw unchanged(' before the control was replaced');
      }
    },
    onTimeout: () => unchanged(),
  });
}

/** Whether a node op refused a node that left its document. */
function isDetached(cause: unknown): boolean {
  return cause instanceof Error && /detached|not in the document|no longer in the/i.test(cause.message);
}

async function press(step: Step, key: string): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await sendOp(step.budget, step, 'focus', true)) === 'moved') throw lostFocus();
  await step.budget.send(() => step.page.afterAction(
    () => step.page.keyboard.press(key, gesture(step.budget)),
    Math.max(1, step.deadline.remaining()),
    step.call.signal,
  ));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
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
      () => primaryTap(step),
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
  if (!page) await waitReady(step, 'checkEnabled', false);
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
  const { extent } = await page.evaluateMainWorld<ReturnType<typeof scrollExtent>>(page.mainFrame, scrollExtent, [{ direction: action.direction, at: point, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY }]);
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

// --- touch gestures, for `web({ touchscreen: true })` ---

/**
 * Waits for `frameId` (and the main frame when different) to paint a frame
 * after a touch lift, bounded by `RELEASE_MARGIN_MS` before the call's end so
 * a dialog or stalled renderer ends the wait without failing the step.
 */
async function waitTouchFrame(page: CdpPage, budget: CallBudget, frameId: string): Promise<void> {
  const left = Math.max(1, budget.deadline.remaining() - RELEASE_MARGIN_MS);
  const frames = frameId === page.mainFrame ? [page.mainFrame] : [frameId, page.mainFrame];
  await withTimeout(
    Promise.all(frames.map((id) => page.evaluateMainWorld<void>(id, nextFrame).catch(() => undefined))),
    left,
    () => new Error('no frame in time'),
  ).catch(() => undefined);
}

/**
 * Runs one touch gesture with `modifiers` held from before it finds where
 * to touch until its finger lifts, so a page that moves its controls, or
 * points a label at another control, as a modifier goes down is touched as
 * it is then. The gesture puts its finger down with `touch`, which counts
 * the finger as down once its touchStart is sent, since a send that failed
 * may still have reached the page: any failure from then on, the call's
 * cancellation, and `RELEASE_MARGIN_MS` before its deadline, or a quarter
 * of the time left when the touch starts if that is less, cancel the touch,
 * so the app never reads the failed gesture as a tap. Nothing the finger
 * does after the cancel goes out. The finger
 * lifts once, as the mouse's button does in `holding`, and the cancel goes
 * out before the call fails: a touchStart whose reply comes after the call
 * ended cannot cancel the touch of a later gesture. A tab that closes once
 * a modifier went down closed because of the gesture. Then, unless
 * `waitFrame` is false, it waits for the touched frame's next frame until
 * `RELEASE_MARGIN_MS` before the call's end.
 */
async function touchGesture(
  page: CdpPage,
  budget: CallBudget,
  modifiers: readonly KeyModifier[],
  run: (touch: Touch) => Promise<void>,
  { frameId = page.mainFrame, waitFrame = true }: { readonly frameId?: string; readonly waitFrame?: boolean } = {},
): Promise<void> {
  const { signal } = budget.call;
  const cut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
  const touch: Touch = async (at, held) => {
    let down = false;
    let stopped = false;
    let lifting: Promise<void> | undefined;
    const lift = (cancel: boolean): Promise<void> => {
      if (lifting === undefined && down) {
        // A lift the browser refused can leave the touch active, and the next gesture would start inside it.
        lifting = cancel
          ? page.touchscreen.cancel()
          : page.touchscreen.end().catch(async (cause: unknown) => {
              await page.touchscreen.cancel().catch(() => undefined);
              throw cause;
            });
      }

      return lifting ?? Promise.resolve();
    };
    const stop = (): void => {
      stopped = true;
      void lift(true).catch(() => undefined);
    };
    // Fails what the finger does next once the touch was cancelled.
    const going = (): void => {
      if (stopped) throw cut();
    };
    signal.addEventListener('abort', stop, { once: true });
    // A call with little time left keeps a share of it for the touch, so a tap that takes a moment is not cancelled at once.
    const left = budget.deadline.remaining();
    const timer = setTimeout(stop, Math.max(0, left - Math.min(RELEASE_MARGIN_MS, left / 4)));
    try {
      await budget.send(() => {
        down = true;
        return page.touchscreen.start(at.x, at.y);
      });
      going();
      await held?.(going);
      budget.check();
      going();
      await lift(false);
    } catch (cause) {
      await lift(true).catch(() => undefined);
      throw cause;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
  let pressed = false;
  // Noted as each key goes out: a keydown handler can close the tab before the press answers.
  const pressing = (): void => {
    if (!page.isClosed()) pressed = true;
  };
  try {
    await page.keyboard.withModifiers(modifiers, { ...gesture(budget), pressing }, () => run(touch), modifiers.length > 0);
  } catch (cause) {
    // A modifier that went down is input the page took: a tab its handler closed was closed by this gesture, though what
    // failed next, such as the wait for the element, reports that nothing was sent.
    if (pressed && page.isClosed() && !(cause instanceof EngineError && cause.code === 'ACTION_MAY_HAVE_COMMITTED')) {
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the tab closed once a modifier went down for the touch', { retryable: false, cause });
    }
    throw cause;
  }

  // FIXME: Chromium on Linux can answer the lift of a touch no listener can cancel before the page runs its touchend
  // handlers, so a step that returned then would let the next read see the page as it was before the lift. The page
  // handles the input it was sent before its next frame runs. The gesture is done either way, so a tab that closed, left
  // its document, or drew no frame in time, such as one a dialog its handler opened holds, ends the wait and not the step.
  // The wait ends before the call does, since the call fails at its end.
  if (waitFrame) await waitTouchFrame(page, budget, frameId);
}

/**
 * Waits `ms` with a finger down, never past `RELEASE_MARGIN_MS` before the
 * call's end, so the cancel reaches the page before the step fails: a wait
 * that would run past that, or starts past it, fails with
 * `OPERATION_TIMEOUT`. A paced gesture that fell behind its schedule waits
 * no time and still stops there.
 */
async function holdFinger(budget: CallBudget, ms: number): Promise<void> {
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  await sleep(Math.max(0, Math.min(ms, left)), budget.call.signal);
  if (left <= 0 || ms > left) throw new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
}

/** `count` taps of one finger at a point, and the navigation they start. */
async function touchTap(page: CdpPage, budget: CallBudget, at: ViewportPoint, count: number): Promise<void> {
  await touchGesture(page, budget, [], (touch) => page.afterAction(async () => {
    for (let sent = 0; sent < count; sent += 1) await touch(at);
  }, Math.max(1, budget.waits.remaining()), budget.call.signal));
}

/** `count` taps of one finger on the node, at the point its actionability check finds once `modifiers` are held, and the navigation they start. */
async function touchTapNode(step: Step, count: number, modifiers: readonly KeyModifier[]): Promise<void> {
  const { page, budget } = step;
  await touchGesture(page, budget, modifiers, async (touch) => {
    const { point } = await actionableTarget(step, true);
    await page.afterAction(async () => {
      for (let sent = 0; sent < count; sent += 1) await touch(point);
    }, Math.max(1, budget.waits.remaining()), budget.call.signal);
  }, { frameId: step.frameId });
}

/** Holds a finger at the point `point` answers for `durationMs`, never past the call's end, and waits for the navigation it starts. */
async function touchLongPress(page: CdpPage, budget: CallBudget, point: () => Promise<ViewportPoint>, durationMs = DEFAULT_LONG_PRESS_MS, frameId = page.mainFrame): Promise<void> {
  await touchGesture(page, budget, [], async (touch) => {
    const at = await point();
    await page.afterAction(() => touch(at, () => holdFinger(budget, durationMs)), Math.max(1, budget.waits.remaining()), budget.call.signal);
  }, { frameId });
}

/** Holds a finger on the node where its actionability check finds it. */
async function touchLongPressNode(step: Step, durationMs: number | undefined): Promise<void> {
  await touchLongPress(step.page, step.budget, async () => (await actionableTarget(step, true)).point, durationMs, step.frameId);
}

/**
 * Puts a finger down at `route.from`, holds it there for `holdMs` when
 * given, moves it to `route.to`, and lifts it. Moves paced over
 * `durationMs` go out one by one at their times, and the finger lifts once
 * the last one is answered. Unpaced moves go out together, then the finger
 * rests `TOUCH_REST_MS` and makes its last two moves. Every wait ends before
 * the call does, and a gesture it cuts short fails with `OPERATION_TIMEOUT`,
 * its finger cancelled. `frameId` and `waitFrame` go to `touchGesture`.
 */
async function touchDrag(page: CdpPage, budget: CallBudget, route: SwipePath, options: { readonly holdMs?: number; readonly durationMs?: number; readonly frameId?: string; readonly waitFrame?: boolean }): Promise<void> {
  const { from, to } = route;
  const { holdMs, durationMs, frameId, waitFrame } = options;
  const steps = durationMs === undefined ? TOUCH_STEPS : Math.max(2, Math.round(durationMs / FRAME_MS));
  const at = (index: number): ViewportPoint => whole({ x: from.x + ((to.x - from.x) * index) / steps, y: from.y + ((to.y - from.y) * index) / steps });
  await touchGesture(page, budget, [], (touch) => touch(from, async (going) => {
    const move = (point: ViewportPoint): Promise<void> => {
      going();
      return budget.send(() => page.touchscreen.move(point.x, point.y));
    };
    if (holdMs !== undefined) await holdFinger(budget, holdMs);
    if (durationMs === undefined) {
      // FIXME: a move that scrolls is answered with the page's next frame. When moves land in a frame each, as paced ones do,
      // Chromium's scroll prediction (its ResamplingScrollEvents feature) scrolls a page with no touch listener that blocks
      // scrolling half a move further than the finger went, and never takes it back. Sent together, the moves are read as
      // one jump, and a fling from a jump can run backwards, so the finger rests before its last move.
      const moves = Array.from({ length: steps - 1 }, (_, index) => at(index + 1));
      const last = moves.pop();
      await Promise.all(moves.map(move));
      await holdFinger(budget, TOUCH_REST_MS);
      if (last !== undefined) await move(last);
      // FIXME: Chromium drops a move to where the finger already is, so the last move after the rest goes somewhere.
      await move(to);
      return;
    }
    // FIXME: as a move is answered with the page's next frame, moves that each waited for their answer would stretch the
    // drag past `durationMs` whenever the page draws slower than one frame a move. So each move goes out at its time
    // without waiting, and every answer is awaited before the finger lifts. A move that failed stops the ones after it.
    const replies: Promise<void>[] = [];
    let failed: { readonly cause: unknown } | undefined;
    const startedAt = performance.now();
    for (let index = 1; index <= steps; index += 1) {
      await holdFinger(budget, Math.max(0, startedAt + (durationMs * index) / steps - performance.now()));
      if (failed !== undefined) throw failed.cause;
      const reply = move(at(index));
      reply.catch((cause: unknown) => {
        failed ??= { cause };
      });
      replies.push(reply);
    }
    await Promise.all(replies);
  }), { ...(frameId === undefined ? {} : { frameId }), ...(waitFrame === undefined ? {} : { waitFrame }) });
}

/**
 * Drags the node onto another with a finger, as XCUITest's
 * `press(forDuration:thenDragTo:)` does: the source is scrolled into view
 * and waited on, then the target is waited on where it is, since a finger
 * that holds the source cannot scroll to it. Both must be on screen and the
 * topmost element at their points before the finger goes down; it then
 * holds `DRAG_HOLD_MS`, moves to the target, and lifts.
 */
async function touchDragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const { page, registry } = step;
  const otherHome = registry.lookup(action.target);
  const other: NodeTarget = { page, frameId: otherHome.frameId, registryId: otherHome.registryId, call: step.call, deadline: step.deadline };
  const from = await actionableTarget(step, true);
  await verifyUnique(page, registry, otherHome, step.deadline, step.call.signal);
  const to = await actionableTarget(other, false, { scroll: false });
  // The target's wait can outlast a layout that moved or covered the source: the finger must land where the source was checked.
  const again = await actionableTarget(step, true, { scroll: false });
  if (again.point.x !== from.point.x || again.point.y !== from.point.y) throw notActionable('the dragTo source moved while its target was waited on');
  await touchDrag(page, step.budget, { from: from.point, to: to.point }, { holdMs: DRAG_HOLD_MS, frameId: step.frameId });
}

/**
 * The page's zoom: how many window pixels one CSS pixel spans. Chromium's
 * touch thresholds are in window pixels, so a page zoomed out to 75% takes a
 * third more CSS pixels to pass them.
 */
async function zoomOf(page: CdpPage): Promise<number> {
  const { cssVisualViewport } = await page.session.send('Page.getLayoutMetrics');
  const zoom = cssVisualViewport.zoom;
  return zoom !== undefined && zoom > 0 ? zoom : 1;
}

/**
 * The path of one finger that drags the content under it `scroll` pixels in
 * `direction`: the finger moves the other way, that far and the slop
 * Chromium takes before it scrolls, at the page's `zoom`. From `at` when
 * given, else centred on `area` and a pixel inside it; it ends where it gets
 * to inside the viewport. Undefined when that path is too short for Chromium
 * to read as a pan.
 */
function touchSwipePath(area: Box, scroll: number, direction: ScrollDirection, viewport: { readonly width: number; readonly height: number }, zoom: number, at?: ViewportPoint): SwipePath | undefined {
  const travel = Math.max(1, Math.round(scroll)) + TOUCH_SLOP_PX / zoom;
  // Content scrolls down as the finger moves up.
  const [dx, dy] = direction === 'down' ? [0, -1] : direction === 'up' ? [0, 1] : direction === 'right' ? [-1, 0] : [1, 0];
  const inside = (value: number, start: number, size: number): number => Math.min(start + size - 1, Math.max(start + 1, value));
  const from = at ?? whole({ x: inside(area.x + area.width / 2 - (dx * travel) / 2, area.x, area.width), y: inside(area.y + area.height / 2 - (dy * travel) / 2, area.y, area.height) });
  const to = whole({ x: Math.min(viewport.width - 1, Math.max(1, from.x + dx * travel)), y: Math.min(viewport.height - 1, Math.max(1, from.y + dy * travel)) });
  return Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX / zoom ? undefined : { from, to };
}

/**
 * Runs in the page: picks the first point in `candidates` that lands on the
 * same scroll container as `centre` (without being intercepted by a nested
 * scroller or fixed overlay), falling back to `centre`.
 */
function pickTouchSwipeStart({ direction, centre, candidates, closedRootsKey }: {
  direction: ScrollDirection;
  centre: ViewportPoint;
  candidates: readonly ViewportPoint[];
  closedRootsKey: string;
}): ViewportPoint {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  const closedRoots = (globalThis as Record<symbol, unknown>)[Symbol.for(closedRootsKey)] as WeakMap<Element, ShadowRoot> | undefined;
  const hitAt = (point: ViewportPoint): Element | null => {
    let node = document.elementFromPoint(point.x, point.y);
    while (node !== null) {
      const root: ShadowRoot | null | undefined = node.shadowRoot ?? closedRoots?.get(node);
      const inner = root?.elementFromPoint(point.x, point.y) ?? null;
      if (inner === null || inner === node) break;
      node = inner;
    }
    return node;
  };
  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
    && !contained(rootStyle) && !contained(getComputedStyle(document.body));
  const slotOf = (element: Element): Element | null => {
    if (element.assignedSlot !== null) return element.assignedSlot;
    const root = element.parentElement === null ? undefined : closedRoots?.get(element.parentElement);
    return root === undefined ? null : [...root.querySelectorAll('slot')].find((slot) => slot.assignedNodes().includes(element)) ?? null;
  };
  const parentOf = (element: Element): Element | null => {
    const slot = slotOf(element);
    if (slot !== null) return slot;
    if (element.parentElement !== null) return element.parentElement;
    const parent = element.parentNode;
    return parent !== null && parent.nodeType === 11 && 'host' in parent ? (parent as ShadowRoot).host : null;
  };
  const scrollContainerOf = (start: Element | null): Element | null => {
    let node = start;
    while (node !== null && node !== document.documentElement) {
      const clientExtent = vertical ? node.clientHeight : node.clientWidth;
      const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
      const style = getComputedStyle(node);
      const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
      if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
        const offset = Math.abs(vertical ? node.scrollTop : node.scrollLeft);
        const towardEnd = (direction === 'down' || direction === 'right') !== (!vertical && style.direction === 'rtl');
        const room = towardEnd ? scrollSize - clientExtent - offset : offset;
        if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') return node;
      }
      node = parentOf(node);
    }
    return null;
  };
  const isBlockedOverlay = (start: Element | null): boolean => {
    for (let node = start; node !== null && node !== document.documentElement; node = parentOf(node)) {
      const style = getComputedStyle(node);
      if (style.position === 'fixed' || style.touchAction === 'none') return true;
    }
    return false;
  };
  const measured = scrollContainerOf(hitAt(centre));
  for (const candidate of candidates) {
    const hit = hitAt(candidate);
    if (hit === null) continue;
    if (scrollContainerOf(hit) !== measured) continue;
    if (measured === null && isBlockedOverlay(hit)) continue;
    return candidate;
  }
  return centre;
}

/**
 * A touch swipe on the page for `distance` of the scroll container under
 * `at`, or under the viewport's centre, as a wheel swipe there measures it:
 * from `at` when given, else centred on the part of that container the
 * viewport shows (or on the viewport when no container scrolls there), verified
 * to hit the same scroll container so a nested scroller or sticky overlay near
 * the edge cannot swallow the gesture. A path too short for a pan fails before
 * the finger goes down.
 */
async function touchSwipePage(page: CdpPage, budget: CallBudget, action: SwipeAction, at?: ViewportPoint): Promise<void> {
  const [viewport, zoom] = await Promise.all([page.viewportSize(), zoomOf(page)]);
  const centre = at ?? whole({ x: viewport.width / 2, y: viewport.height / 2 });
  const { extent, box } = await page.evaluateMainWorld<ReturnType<typeof scrollExtent>>(page.mainFrame, scrollExtent, [{ direction: action.direction, at: centre, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY }]);
  budget.check();
  const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
  const area = box ?? { x: 0, y: 0, ...viewport };
  const scroll = (extent * action.distance) / drags;
  let route = touchSwipePath(area, scroll, action.direction, viewport, zoom, at);
  if (route === undefined) throw notActionable(at === undefined ? 'there is not enough visible room in the viewport for a touch swipe' : 'there is not enough room from the starting point to pan in that direction');
  if (at === undefined && (route.from.x !== centre.x || route.from.y !== centre.y)) {
    const ideal = route.from;
    const candidates = [1, 0.75, 0.5, 0.25, 0].map((t) => whole({ x: centre.x + (ideal.x - centre.x) * t, y: centre.y + (ideal.y - centre.y) * t }));
    const start = await page.evaluateMainWorld<ViewportPoint>(page.mainFrame, pickTouchSwipeStart, [{ direction: action.direction, centre, candidates, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY }]);
    budget.check();
    if (start.x !== ideal.x || start.y !== ideal.y) {
      route = touchSwipePath(area, scroll, action.direction, viewport, zoom, start);
      if (route === undefined) throw notActionable('there is not enough visible room in the viewport for a touch swipe');
    }
  }
  await touchSwipe(page, budget, page.mainFrame, route, drags, action.durationMs);
}

/**
 * A touch swipe on the node for `distance` of its box, from
 * the part of its box its overflow-clipping ancestors and the viewport leave
 * in view. The node is scrolled into view as the browser does it, only when
 * it needs to be. The box and the start are read again until the node is
 * there to take it, holds still, has room for a pan, and nothing covers the start:
 * after a read where something did, the node is scrolled to the end, the
 * centre, then the start of the view in turn, as a tap's wait does. A frame
 * on the way must hold still for a frame.
 */
async function touchSwipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const { page } = step;
  const vertical = action.direction === 'up' || action.direction === 'down';
  const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
  let reason: string | undefined;
  let route: SwipePath | undefined;
  let covered = false;
  let retries = 0;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      route = undefined;
      const align = covered ? RETRY_ALIGNS[retries++ % RETRY_ALIGNS.length] : undefined;
      covered = false;
      // Checked before any scroll, as a tap's wait does: a hidden or inert node, or one with no area, is not worth moving
      // the page for.
      const ready = await op(step, 'checkEnabled', false);
      if (!ready.ok) {
        if (ready.final === true) throw notActionable(`the element cannot take the swipe: ${ready.reason}`);
        reason = ready.reason;
        return false;
      }
      if ((await op(step, 'box')) === null) {
        reason = 'it has no box on screen to swipe';
        return false;
      }
      step.budget.check();
      if (align === undefined) {
        // The browser's own scroll, as Playwright's: it leaves alone an element that shows, or one that fills the view.
        const frame = page.frame(step.frameId);
        if (frame === undefined) throw stale('the frame the element is in went away');
        await withHandle(step, async (objectId) => {
          await frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId });
        }).catch(async (cause: unknown) => {
          if (!(cause instanceof Error) || !/layout object/i.test(cause.message)) throw cause;
          await op(step, 'scrollIntoViewIfNeeded');
        });
      }
      const area = await (align === undefined ? op(step, 'swipeArea') : op(step, 'swipeArea', align));
      if (!area.ok) {
        if (area.final === true) throw notActionable(`the element cannot take the swipe: ${area.reason}`);
        reason = area.reason;
        return false;
      }
      const { shown, box } = area;
      // Two corners of the part in view, in the page's viewport: the frames on the way move and scale them.
      const corner = async (x: number, y: number): Promise<ViewportPoint> => (await toPage(page, step.frameId, { x, y })).point;
      const [topLeft, bottomRight] = await Promise.all([corner(shown.x, shown.y), corner(shown.x + shown.width, shown.y + shown.height)]);
      const scale = { x: (bottomRight.x - topLeft.x) / shown.width, y: (bottomRight.y - topLeft.y) / shown.height };
      const inPage = { x: topLeft.x, y: topLeft.y, width: bottomRight.x - topLeft.x, height: bottomRight.y - topLeft.y };
      const [viewport, zoom] = await Promise.all([page.viewportSize(), zoomOf(page)]);
      route = touchSwipePath(inPage, ((vertical ? box.height * scale.y : box.width * scale.x) * action.distance) / drags, action.direction, viewport, zoom);
      if (route === undefined) {
        reason = 'there is not enough visible room in the element for a touch swipe';
        return false;
      }
      const local = { x: shown.x + (route.from.x - topLeft.x) / scale.x, y: shown.y + (route.from.y - topLeft.y) / scale.y };
      const hit = await op(step, 'hitTest', local.x, local.y);
      if (hit.ok) {
        const framed = await toPage(page, step.frameId, local);
        if (framed.hit && step.frameId === page.mainFrame) return true;
        if (framed.hit) {
          // A frame on the way can slide while the node holds still in it: the start must hold still where it is drawn.
          await waitFrames(page, [...framed.ancestorFrameIds, step.frameId]);
          const rested = await toPage(page, step.frameId, local);
          // A transition can show its starting position twice while it waits for its first frame, as a tap's wait reads it.
          const settled = framed.animated || rested.animated ? await waitFrames(page, [...framed.ancestorFrameIds, step.frameId]).then(() => toPage(page, step.frameId, local)) : rested;
          const { from } = route;
          if ([rested, settled].some(({ point }) => Math.abs(point.x - from.x) > 0.5 || Math.abs(point.y - from.y) > 0.5)) {
            reason = 'the frame it is in is still moving';
            return false;
          }
          if (settled.hit) return true;
        }
      }
      covered = true;
      reason = hit.ok ? 'the frame it is in is hidden, or something covers the frame where the swipe would start' : `the swipe cannot start on it: ${hit.reason}`;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`),
  });
  if (route === undefined) throw notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`);
  await touchSwipe(page, step.budget, step.frameId, route, drags, action.durationMs);
}

/**
 * Swipes one finger along `route` `drags` times, as the mobile engine does:
 * each drag takes `durationMs` and lifts while the finger moves, so the
 * content coasts on, further after a shorter drag. Then it waits a frame for
 * the page to render the scroll. Drags that cannot fit in the time left fail
 * with `OPERATION_TIMEOUT` before the finger goes down, with an
 * `OPERATION_TIMEOUT` cause, as `SwipeAction.durationMs` asks. A later drag
 * that no longer fits is not started, and one cut short once a drag went
 * out fails too, both as input that may have reached the page. A drag that
 * took the frame the swipe is in, `frameId`, to another document, or removed
 * it, ends the swipe as done, with no further drag and no frame.
 */
async function touchSwipe(page: CdpPage, budget: CallBudget, frameId: string, route: SwipePath, drags: number, durationMs: number): Promise<void> {
  const needed = drags * durationMs;
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  if (needed >= left) {
    const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(left))} ms of its timeout remain`, { retryable: false });
    throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
  }

  const loaderId = page.frame(frameId)?.loaderId;
  for (let drag = 0; drag < drags; drag += 1) {
    if (drag > 0 && page.frame(frameId)?.loaderId !== loaderId) return;

    const remaining = budget.deadline.remaining() - RELEASE_MARGIN_MS;
    if (drag > 0 && durationMs >= remaining) {
      const short = `the next takes ${durationMs} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`;
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the swipe sent ${drag} of its ${drags} drags, and ${short}. Raise the timeout.`, {
        retryable: false,
        cause: new EngineError('OPERATION_TIMEOUT', `the swipe's ${short}`, { retryable: false }),
      });
    }

    // The swipe waits for a frame after its last drag instead.
    await touchDrag(page, budget, route, { durationMs, waitFrame: false });
  }

  // Chromium answers the last move before the compositor updates the document; a swipe that left the document has no frame to wait for.
  await waitTouchFrame(page, budget, frameId);
}
