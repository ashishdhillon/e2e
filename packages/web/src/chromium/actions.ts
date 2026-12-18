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
  type Momentum,
  type NodeRef,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionableTarget, confirmUnderPointer, op, requireEditableFocus, waitReady, whole, type ActionableTarget, type Box, type NodeTarget } from './actionability.ts';
import type { MouseButton } from './cdp/input.ts';
import { classifyCdpActionError, classifyCdpInputError, isDisconnectedError, isNavigationRaceError, isPreMutationDetached, isStaleProtocolError, lostFocus, notActionable, stale } from './errors.ts';
import { nextFrame, type NodeOps } from './in-page/node-ops.ts';
import { locate } from './locate.ts';
import { isolatedSensitiveBlockInit, newObjectGroup, type CdpPage, type SensitiveFillFailureReason } from './page.ts';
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
/** The share of a box one wheel scroll covers, by momentum. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };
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
  const budget = new CallBudget(call, action.kind, (cause, _label, committed) => classifyCdpActionError(cause, action, committed));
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

/** Retargets a field action from a `<label>` (or text inside one) to its associated control, preserving read-time secure state. */
async function followLabel(step: Step): Promise<Step> {
  const controlId = await step.page.followLabel(step.frameId, step.registryId);
  if (controlId === null) return step;
  const secure = step.home.secure === true || step.registry.isSecure(controlId);
  return { ...step, registryId: controlId, home: secure ? { ...step.home, secure: true } : step.home };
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
      return waitReady(step, 'checkConnected').then(() => sendOp(step.budget, step, 'blur'));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return followLabel(step).then((target) => fill(target, action.kind === 'fill' ? action.value : '', action.kind === 'fill' && action.sensitive));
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
  const budget = new CallBudget(call, label, classifyCdpInputError);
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
        return wheel(page, budget, await page.viewportSize(), action, at);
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
  await clickNode(step, await actionableTarget(step, true), {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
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

/** Monotonic token identifying one sensitive fill so isolated-world cleanup never disarms another fill. */
let nextSensitiveFillToken = 0;

/** Cleanup timeout for disarming isolated-world sensitive-fill guards. */
const SENSITIVE_GUARD_CLEANUP_MS = 2_000;

/** Builds a specific `NOT_ACTIONABLE` error explaining why a sensitive fill was refused. */
function sensitiveFillFailure(reason: SensitiveFillFailureReason | undefined): EngineError {
  switch (reason) {
    case 'type':
      return notActionable('the password field changed type before the secret could be inserted');
    case 'detached':
      return notActionable('the target element detached before the secret could be inserted');
    case 'undelivered':
      return notActionable('the sensitive input did not reach the target element');
    case 'focus':
    default:
      return lostFocus();
  }
}

/** Arms the isolated-world blocker on one foreign frame, tolerating only frames that actually detached. */
async function guardForeignFrame(page: CdpPage, frameId: string, token: number, deadline: Deadline, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.armSensitiveBlock(frameId, token, Math.max(1, deadline.remaining()), signal);
      return;
    } catch (cause) {
      if (page.frame(frameId) === undefined && (isStaleProtocolError(cause) || isDisconnectedError(cause))) return;
      if (attempt === 0 && isNavigationRaceError(cause) && !signal.aborted && !deadline.expired()) continue;
      throw notActionable('unable to guard another frame on the page during sensitive fill');
    }
  }
}

/** Foreign frames that already hold a document or world; uninitialized lazy frames are covered by the temporary init script. */
function foreignFramesToGuard(page: CdpPage, targetFrameId: string, already?: ReadonlySet<string>): string[] {
  return page.frames()
    .filter((frame) =>
      frame.frameId !== targetFrameId
      && !already?.has(frame.frameId)
      && (frame.mainWorldId !== undefined || frame.isolatedWorldId !== undefined || frame.url !== ''),
    )
    .map((frame) => frame.frameId);
}

/** Guards all listed foreign frames in parallel and waits for every install to settle before throwing on any failure. */
async function guardForeignFrames(
  page: CdpPage,
  frameIds: readonly string[],
  token: number,
  deadline: Deadline,
  signal: AbortSignal,
): Promise<void> {
  if (frameIds.length === 0) return;
  const settled = await Promise.allSettled(frameIds.map((frameId) => guardForeignFrame(page, frameId, token, deadline, signal)));
  const failure = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
  if (failure !== undefined) throw failure.reason;
}

/**
 * Date, time, color, and range inputs take their value directly; a text
 * field is focused and selected in the page, then filled through CDP
 * `Input.insertText` (or `Delete` when clearing), which dispatches a trusted,
 * cancellable `beforeinput` event without sending keystrokes to page key
 * listeners.
 */
async function fill(step: Step, value: string, sensitive = false): Promise<void> {
  const { budget, page } = step;
  await waitReady(step, 'checkEditable');
  await page.withFillLock(budget.call.signal, async () => {
    const dispatchText = (): Promise<void> =>
      value === ''
        ? budget.send(() => page.keyboard.press('Delete', gesture(budget)))
        : budget.send(() => page.keyboard.insertText(value));
    if (!sensitive) {
      const outcome = await sendOp(budget, step, 'fillValue', value);
      if (outcome.kind === 'set') {
        if (!outcome.result.ok) throw notActionable(outcome.result.reason);
        return;
      }
      if (outcome.kind === 'lostFocus') throw lostFocus();
      if (outcome.kind === 'inserted') return;
      await dispatchText();
      return;
    }
    const token = (nextSensitiveFillToken += 1);
    const armAbort = new AbortController();
    const armSignal = AbortSignal.any([budget.call.signal, armAbort.signal]);
    let initGuard: { readonly dispose: () => Promise<void>; readonly check: () => void } | undefined;
    const armedFrames = new Set<string>();
    let targetArmed = false;
    let blocked = false;
    let blockReason: SensitiveFillFailureReason | undefined;
    let missedTarget = false;
    let primaryError: unknown;
    let cleanupError: unknown;
    try {
      initGuard = await page.addTemporaryIsolatedInitScript(
        isolatedSensitiveBlockInit(token),
        Math.max(1, budget.waits.remaining()),
        armSignal,
        SENSITIVE_GUARD_CLEANUP_MS,
      ).catch(() => {
        throw notActionable('unable to guard new frames on the page during sensitive fill');
      });
      const preForeign = foreignFramesToGuard(page, step.frameId);
      for (const frameId of preForeign) armedFrames.add(frameId);
      await guardForeignFrames(page, preForeign, token, budget.waits, armSignal);
      const outcome = await sendOp(budget, step, 'prepareSensitiveFill', value, step.home.secure === true);
      if (outcome.kind === 'set') {
        if (!outcome.result.ok) throw notActionable(outcome.result.reason);
      } else if (outcome.kind === 'lostFocus') {
        throw sensitiveFillFailure(outcome.reason);
      } else if (outcome.kind === 'insert') {
        armedFrames.add(step.frameId);
        const targetReady = await page.armSensitiveTarget(
          step.frameId,
          step.registryId,
          token,
          outcome.requireSecure,
          Math.max(1, budget.waits.remaining()),
          armSignal,
        );
        if (!targetReady.ok) throw sensitiveFillFailure(targetReady.reason);
        targetArmed = true;
        const postForeign = foreignFramesToGuard(page, step.frameId, armedFrames);
        for (const frameId of postForeign) armedFrames.add(frameId);
        await guardForeignFrames(page, postForeign, token, budget.waits, armSignal);
        try {
          initGuard.check();
        } catch {
          throw notActionable('unable to guard new frames on the page during sensitive fill');
        }
        await dispatchText();
      }
    } catch (cause) {
      primaryError = cause;
      throw cause;
    } finally {
      armAbort.abort();
      // Dispose the temporary init script BEFORE snapshotting frames to disarm so
      // no document committed during cleanup can remain permanently armed in block mode.
      let removeError: unknown;
      if (initGuard !== undefined) {
        try {
          await initGuard.dispose();
        } catch (cause) {
          removeError = cause;
        }
      }
      const framesToDisarm = new Set<string>([...armedFrames, ...page.frames().map((frame) => frame.frameId)]);
      const disarmSettled = await Promise.allSettled([...framesToDisarm].map(async (frameId) => {
        try {
          const res = await page.disarmSensitiveGuard(frameId, token, SENSITIVE_GUARD_CLEANUP_MS);
          return { frameId, res };
        } catch (cause) {
          if (page.frame(frameId) === undefined || isStaleProtocolError(cause) || isDisconnectedError(cause)) {
            return { frameId, res: null };
          }
          throw cause;
        }
      }));
      const disarmFailure = disarmSettled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
      cleanupError = removeError ?? disarmFailure?.reason;
      const results = disarmSettled
        .filter((entry): entry is PromiseFulfilledResult<{ readonly frameId: string; readonly res: Awaited<ReturnType<CdpPage['disarmSensitiveGuard']>> | null }> => entry.status === 'fulfilled')
        .map((entry) => entry.value);
      const blockedHit = results.find(({ res }) => res?.blocked === true);
      if (blockedHit !== undefined) {
        blocked = true;
        blockReason = blockedHit.res?.reason ?? 'focus';
      }
      if (targetArmed && value !== '') {
        const targetRes = results.find(({ frameId }) => frameId === step.frameId)?.res;
        if (targetRes !== null && targetRes !== undefined && targetRes.matched && !targetRes.delivered) {
          missedTarget = true;
        }
      }
    }
    if (primaryError === undefined && cleanupError !== undefined) {
      throw notActionable('sensitive fill guard cleanup failed on a live frame');
    }
    if (blocked) throw sensitiveFillFailure(blockReason);
    if (missedTarget) throw sensitiveFillFailure('undelivered');
  });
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
  await clickNode(step, await actionableTarget(step, true), {});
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
  await wheel(step.page, step.budget, box, action, found.point);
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

/** A swipe on the page itself: a wheel where the pointer is, sized by the viewport. */
async function swipeViewport(page: CdpPage, budget: CallBudget, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }): Promise<void> {
  await wheel(page, budget, await page.viewportSize(), action);
}

/** A wheel scroll at the pointer or at `point`, its distance a share of `box` by momentum. */
async function wheel(page: CdpPage, budget: CallBudget, box: { readonly width: number; readonly height: number }, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }, point?: ViewportPoint): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[action.momentum ?? 'none']));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => point === undefined
    ? page.mouse.wheel(deltaX, deltaY)
    : page.mouse.wheelAt(point.x, point.y, deltaX, deltaY));
  // Chromium acknowledges the wheel before the compositor updates the document.
  await page.evaluateMainWorld<void>(page.mainFrame, nextFrame).catch(() => undefined);
}
