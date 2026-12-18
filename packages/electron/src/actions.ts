/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the operation's budget. A node
 * action finds the point to act at and makes the gesture a point action
 * makes there. Under `electron({ touchscreen: true })` the taps and gestures
 * are a finger's, while a tap the test asked to click (`pointer: 'mouse'`), a
 * hover, and a secondary tap stay the mouse's.
 */

import { statSync, type Stats } from 'node:fs';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import {
  EngineError,
  parseKey,
  sleep,
  TestError,
  pollCondition,
  withTimeout,
  type LocatorAction,
  type PointerAction,
  type ScrollDirection,
  type SwipeAction,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionablePoint, checkStable, contentBox, waitReady, whole, type Box, type WaitTarget } from './actionability.ts';
import { answerWithin, type Budget } from './budget.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import type { DevTools } from './devtools.ts';
import { GONE, invalidState, lostFocus, notActionable, unsupported } from './errors.ts';
import { nextFrame, scrollExtent, scrollStart, viewportSize } from './in-page/node-ops.ts';
import type { AppWindow, Windows } from './windows.ts';

/** How long a long press holds by default. */
const LONG_PRESS_MS = 800;

/** How long before its operation ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;

/** How long a paced drag (`swipeTo`) takes by default. */
const SWIPE_TO_MS = 300;

/** Why a directory is refused to a file input that takes files only. */

/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;

/** Node's longest timer delay; a longer one overflows and fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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

/** How long a swipe whose frame read failed waits for its window to count a new document, or to close. */
const NEW_DOCUMENT_MS = 1_000;

/** What every action reads beside its window. */
export interface ActionContext {
  readonly devtools: DevTools;
  readonly windows: Windows;
  readonly projectRoot: string;
  /** The window the operation names (`EngineCall.screenId`), which a ref the action carries is bound in. */
  readonly screen: string | undefined;
  /** Whether taps and gestures are a finger's: `electron({ touchscreen: true })`. */
  readonly touchscreen: boolean;
}

/** One action on one node: the node it waits on, and the budget its input goes through. */
interface Step extends WaitTarget {
  readonly context: ActionContext;
  readonly budget: Budget;
}

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/** Where a finger goes down and where it lifts. */
type SwipePath = { readonly from: ViewportPoint; readonly to: ViewportPoint };

/** Puts one finger down at a point, runs `held` while it is down with a `going` guard, and lifts it. */
type Touch = (at: ViewportPoint, held?: (going: () => void) => Promise<void>) => Promise<void>;

interface Size {
  readonly width: number;
  readonly height: number;
}

/** Performs a locator action on a node of the shown window. */
export function performOnNode(context: ActionContext, window: AppWindow, backendNodeId: number, action: LocatorAction, budget: Budget): Promise<void> {
  const step: Step = { context, devtools: context.devtools, window, backendNodeId, operation: budget.call, deadline: budget.waits, budget };
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => hover(budget, window, point));
    case 'longPress':
      if (context.touchscreen) return touchLongPress(budget, window, () => actionablePoint(step, true, { stable: true }), action.durationMs);
      return actionablePoint(step, true).then((point) => longPress(budget, window, point, action.durationMs));
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => budget.send(() => step.devtools.callOn(window.page, backendNodeId, 'blur')));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return fill(step, action.kind === 'fill' ? action.value : '');
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action);
    case 'selectOption':
      return selectOption(step, action);
    case 'setInputFiles':
      return setInputFiles(step, action);
    case 'setInputFilePayloads':
      return setInputFilePayloads(step, action);
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      // Not among the engine's declared actions, so the harness refuses it first.
      throw unsupported('scrollTo is not supported; swipe the container, or scroll a node into view');
  }
}

/** A pointer action at a viewport point of the shown window. */
export async function performAtPoint(context: ActionContext, window: AppWindow, point: ViewportPoint, action: PointerAction, budget: Budget): Promise<void> {
  const at = whole(point);
  const touch = context.touchscreen;
  switch (action.kind) {
    case 'tap':
      return touch && action.pointer !== 'mouse' ? touchTap(budget, window, () => Promise.resolve(at), 1, []) : click(budget, window, at, {});
    case 'doubleTap':
      return touch ? touchTap(budget, window, () => Promise.resolve(at), 2, []) : click(budget, window, at, { clickCount: 2 });
    case 'secondaryTap':
      return click(budget, window, at, { button: 'right' });
    case 'hover':
      return hover(budget, window, at);
    case 'longPress':
      return touch ? touchLongPress(budget, window, () => Promise.resolve(at), action.durationMs) : longPress(budget, window, at, action.durationMs);
    case 'dragTo':
      if (touch) return touchDrag(budget, window, { from: at, to: whole(action.target) }, { holdMs: DRAG_HOLD_MS });
      return drag(budget, window, at, () => Promise.resolve(whole(action.target)));
    case 'swipeTo': {
      const to = whole(action.target);
      if (!touch) return drag(budget, window, at, () => Promise.resolve(to), action.durationMs ?? SWIPE_TO_MS);
      if (Math.hypot(to.x - at.x, to.y - at.y) < MIN_TOUCH_SWIPE_PX / (await zoomOf(window))) throw notActionable('the requested touch swipe path is too short for Chromium to read as a pan');
      return touchDrag(budget, window, { from: at, to }, action.durationMs === undefined ? {} : { durationMs: action.durationMs });
    }
    case 'swipe':
      if (touch) return touchSwipeWindow(budget, window, action, at);
      return swipe(budget, window, at, await window.page.evaluate(viewportSize), action);
  }
}

/** A swipe on the window itself, from its centre. */
export async function swipeWindow(context: ActionContext, window: AppWindow, action: ActionOf<'swipe'>, budget: Budget): Promise<void> {
  if (context.touchscreen) return touchSwipeWindow(budget, window, action);
  const size = await window.page.evaluate(viewportSize);
  await swipe(budget, window, whole({ x: size.width / 2, y: size.height / 2 }), size, action);
}

/** Types into the focused element of the shown window, one character at a time: no key goes out once the caller stopped waiting. */
export async function typeText(context: ActionContext, window: AppWindow, text: string, replace: boolean, budget: Budget): Promise<void> {
  const { keyboard } = window.page;
  if (!(await context.devtools.focusedTakesText(window.page))) throw notActionable('nothing that takes text has keyboard focus; tap the field first');
  if (replace) {
    await withModifiers(budget, window, ['ControlOrMeta'], () => budget.send(() => keyboard.press('A')));
    await budget.send(() => keyboard.press('Delete'));
  }
  await typeKeys(window, text, 0, budget);
}

/** Types text into whatever holds focus, key by key, `delayMs` apart: each character's key, or the character inserted when the layout has none. */
export async function typeKeys(window: AppWindow, text: string, delayMs: number, budget: Budget): Promise<void> {
  let first = true;
  for (const character of text) {
    if (!first && delayMs > 0) await sleep(delayMs, budget.call.signal);
    first = false;
    await budget.send(() => window.page.keyboard.type(character));
  }
}

/** Presses a key in the shown window, wherever focus is. */
export async function pressKey(window: AppWindow, key: string, budget: Budget): Promise<void> {
  const chord = keyChord(key);
  await withModifiers(budget, window, chord.modifiers, () => budget.send(() => window.page.keyboard.press(chord.key)));
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const count = action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1;
  const modifiers = action.modifiers ?? [];
  if (step.context.touchscreen && action.kind !== 'secondaryTap' && action.pointer !== 'mouse') {
    await touchTap(step.budget, step.window, () => actionablePoint(step, true, { stable: true }), count, modifiers);
    return;
  }
  await click(step.budget, step.window, await actionablePoint(step, true), { clickCount: count, button: action.kind === 'secondaryTap' ? 'right' : 'left', modifiers });
}

/** The tap a check or a file chooser makes on the step's node: a finger's on a touchscreen, else a left click. */
function primaryTap(step: Step, at: ViewportPoint): Promise<void> {
  return step.context.touchscreen ? touchTap(step.budget, step.window, () => Promise.resolve(at), 1, []) : click(step.budget, step.window, at, {});
}

async function focus(step: Step): Promise<void> {
  // A node that is gone fails as stale before anything is sent, so the harness locates it again.
  await waitReady(step, 'checkConnected');
  // pressSequentially focuses, then types into whatever holds focus: the node must be the one that does. An element that
  // cannot take focus leaves it where it was, as on the web; the typing that follows says nothing takes text.
  if ((await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'))) === 'moved') throw lostFocus();
}

/** Scrolls the element into view, waiting until it has a box to scroll to: an element that is not rendered cannot be. */
async function scrollIntoView(step: Step): Promise<void> {
  const { session } = step.window.page;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: step.backendNodeId }).catch(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'scrollIntoView'));
      return (await contentBox(step)) !== undefined;
    },
    onTimeout: () => notActionable('the element cannot be scrolled into view: it has no box on screen (hidden, or empty)'),
  });
}

async function fill(step: Step, value: string): Promise<void> {
  const { devtools, window, budget } = step;
  // The text of a label fills the control the label names, as check() acts on it: the control is the one that must be
  // editable and that no modal dialog blocks, since it is the one written to. A label inside a modal can name a control
  // behind it.
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const { backendNodeId } = control;
  await waitReady(control, 'checkEditable');
  // A date, time, color, or range input takes no typed text: its value is set, as a browser's own picker does.
  const set = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'setValue', value));
  if (set !== null) {
    if (!set.ok) throw notActionable(set.reason);
    return;
  }
  // The app's focus handler can hand focus on; text goes only to the node that still holds it.
  const selected = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'selectContents'));
  if (selected === 'moved') throw lostFocus();
  // Text replaces the selection as typing would, with input events and no key events, as fill promises; an empty value
  // is a Delete key, so an editor that keeps its own model sees beforeinput. An empty element in an editing host leaves
  // only a caret, and Delete there would take the text after it: there is nothing to clear.
  if (value !== '') await budget.send(() => window.page.keyboard.insertText(value));
  else if (selected === 'selected') await budget.send(() => window.page.keyboard.press('Delete'));
}

/**
 * The checked state of a node, as the page reads it, else as Chromium's tree
 * does: a custom element can give itself a role and a state through its
 * ElementInternals, which no attribute shows. Null when it has none.
 */
async function readChecked(step: Step): Promise<boolean | null> {
  const { devtools, window, backendNodeId } = step;
  const own = await devtools.callOn(window.page, backendNodeId, 'readChecked');
  if (own !== null) return own;
  const { nodes } = await window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false });
  const checked = nodes[0]?.properties?.find((property) => property.name === 'checked')?.value.value;
  // A mixed checkbox is not checked: check() clicks it.
  return checked === undefined ? null : checked === true || checked === 'true';
}

/**
 * The checked state a native checkbox or radio had when it left the page,
 * or null when the node is no such input or can no longer be reached.
 */
async function leftChecked(control: Step): Promise<boolean | null> {
  try {
    return await control.devtools.callOn(control.window.page, control.backendNodeId, 'readCheckedAsLeft');
  } catch (cause) {
    if (isGone(cause)) return null;
    throw cause;
  }
}

/**
 * The checked state of the control that the label the step clicked names
 * now, when the label is still in the page and names a control other than
 * `gone`, the one that left. Null when the step's node is the control itself,
 * the label left too, or it names no control with a checked state.
 */
async function checkedNamedNow(step: Step, gone: Step): Promise<boolean | null> {
  if (gone.backendNodeId === step.backendNodeId) return null;
  try {
    const backendNodeId = await step.devtools.followLabel(step.window.page, step.backendNodeId);
    if (backendNodeId === step.backendNodeId || backendNodeId === gone.backendNodeId) return null;
    return await readChecked({ ...step, backendNodeId });
  } catch (cause) {
    if (isGone(cause)) return null;
    throw cause;
  }
}

async function setChecked(step: Step, want: boolean): Promise<void> {
  const { devtools, window } = step;
  const kind = want ? 'check' : 'uncheck';
  // The text of a label acts on the control the label names, as on the web: the control is the one whose state is read
  // and that must be enabled, and the label is only what is clicked. A label that replaces itself on the click leaves
  // the control to read.
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const now = await readChecked(control);
  if (now === null) throw notActionable(`the element has no checked state to ${kind}: it is no checkbox, radio, or switch`);
  if (now === want) return;
  // A click on a checked native radio leaves it checked: only another radio of its group clears it. A custom radio
  // clears if its app says so, which the read after the click finds out.
  if (!want && (await devtools.callOn(window.page, control.backendNodeId, 'isNativeRadio'))) throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  // An enabled label still toggles a control marked aria-disabled: the control is waited on to be enabled, as the node clicked is.
  if (control.backendNodeId !== step.backendNodeId) await waitReady(control, 'checkControlEnabled');
  const at = await actionablePoint(step, true, {
    stable: step.context.touchscreen,
    ...(step.context.touchscreen && control.backendNodeId !== step.backendNodeId ? { control: control.backendNodeId } : {}),
  });
  await primaryTap(step, at);
  // A custom widget can set its state in a later task: the state is polled until the deadline, as the checks before the click are.
  let read = false;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      let state: boolean | null;
      try {
        state = await readChecked(control);
      } catch (cause) {
        // The control left the page before its state was read. A label that stays and names a new control now, as an
        // app that renders the box again does, is followed again and that control read, as Playwright reads the
        // label's control after the click. Otherwise leaving says nothing either way: a todo list removes a row once
        // its box is checked, and an app can answer the click with a "Saved" in the box's place, but it can also
        // cancel the click and render an unchecked copy along with its label. A native box is read as it left the
        // page; a custom control, whose state no detached node keeps, is taken to have done its work. One that goes
        // away after it was read unchanged did not take the click.
        if (!isGone(cause)) throw cause;
        const renamed = await checkedNamedNow(step, control);
        if (renamed !== null) {
          if (renamed === want) return true;
          throw notActionable(`clicking the element did not ${kind} it: the control its label names now is ${want ? 'unchecked' : 'checked'}`);
        }
        if (!read) {
          if ((await leftChecked(control)) !== !want) return true;
          throw notActionable(`clicking the element did not ${kind} it: ${control.backendNodeId === step.backendNodeId ? 'it' : 'the control its label names'} left the page ${want ? 'unchecked' : 'checked'}`);
        }
        throw cause;
      }
      read = true;
      return state === want;
    },
    onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
  });
}

async function press(step: Step, action: ActionOf<'press'>): Promise<void> {
  // A key the keyboard cannot send is refused before focus moves.
  const chord = keyChord(action.key);
  await waitReady(step, 'checkConnected');
  // The key goes to what holds focus after the node is focused, as on the web: a node that cannot take focus (a plain div) leaves it where it was.
  await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'));
  await withModifiers(step.budget, step.window, chord.modifiers, () => step.budget.send(() => step.window.page.keyboard.press(chord.key)));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  // An app can fill its options in after a request: the wait lasts until the option is there and enabled.
  await waitReady(step, 'checkSelect', option);
  const outcome = await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

async function setInputFiles(step: Step, action: ActionOf<'setInputFiles'>): Promise<void> {
  const files = action.paths.map((file) => path.resolve(step.context.projectRoot, file));
  // The DevTools call takes a path that names nothing and attaches nothing, reporting success. It attaches a directory as
  // a file named after it, except to an input with webkitdirectory, which takes the files under it: one directory, alone,
  // as a folder upload is.
  let directory = false;
  for (const file of files) {
    const stat = statOf(file);
    if (stat === undefined) throw new TestError('INVALID_ARGUMENT', `setInputFiles: no file at ${file}`);
    if (stat.isDirectory() && files.length === 1) directory = true;
    else if (stat.isDirectory()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is a directory; pass the files themselves, or one directory alone`);
    else if (!stat.isFile()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is not a regular file; pass the files themselves`);
  }
  await attachFiles(step, files.length, (backendNodeId) => step.window.page.session.send('DOM.setFileInputFiles', { files, backendNodeId }), directory);
}

/**
 * What is at a path to upload, or undefined when nothing is. A path the file
 * system refuses to read (too long, a link loop, no permission) is the test's
 * argument to fix, as a missing file is.
 */
function statOf(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    throw new TestError('INVALID_ARGUMENT', `setInputFiles: cannot read ${file}${code === undefined ? '' : ` (${code})`}`, { cause });
  }
}

/**
 * In-memory files, made in the page with the name and MIME type the test
 * gave: the DevTools protocol sets a file input from paths only, and the
 * type of a file read from disk is the one its name implies.
 */
async function setInputFilePayloads(step: Step, action: ActionOf<'setInputFilePayloads'>): Promise<void> {
  const files = action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') }));
  await attachFiles(step, files.length, (backendNodeId, inDocument) => step.devtools.callOn(step.window.page, backendNodeId, 'setFiles', files, inDocument));
}

/**
 * Gives `count` files, through `attach`, to the file input the node is, or
 * to the one the file chooser it opens belongs to. `[]` clears the input:
 * the DevTools call leaves it as it was for an empty list. `attach` is told
 * whether the input must still be in the document: the one the test named
 * must, a chooser's need not.
 */
async function attachFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory = false): Promise<void> {
  if (!(await step.devtools.callOn(step.window.page, step.backendNodeId, 'isFileInput'))) return await chooseFiles(step, count, attach, directory);
  await waitReady(step, 'checkFileInput');
  const takes = await step.devtools.callOn(step.window.page, step.backendNodeId, 'takesFiles', count);
  if (!takes.ok) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${takes.reason}`);
  await checkFolderUpload(step, step.backendNodeId, count, directory);
  if (count === 0) await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'clearFiles', true));
  else await step.budget.send(() => attach(step.backendNodeId, true));
}

/**
 * Refuses a directory to a file input without webkitdirectory, and files to
 * one with it, as Playwright does: such an input lets the user pick a folder
 * only. Clearing the input passes either way.
 */
async function checkFolderUpload(step: Step, backendNodeId: number, count: number, directory: boolean): Promise<void> {
  if (count === 0) return;
  const folders = await step.devtools.callOn(step.window.page, backendNodeId, 'takesDirectory');
  if (directory && !folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes no directory: it has no webkitdirectory attribute; pass the files themselves');
  if (!directory && folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes a directory: it has a webkitdirectory attribute; pass the path of one directory');
}

/**
 * Files for a control that is no file input itself: a button whose click
 * opens a file chooser. The chooser is held back from the screen, the control
 * clicked, and the files given to the input the chooser belongs to.
 */
async function chooseFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory: boolean): Promise<void> {
  const { session } = step.window.page;
  let opened: (event: Protocol.Page.FileChooserOpenedEvent) => void = () => undefined;
  const chooser = new Promise<Protocol.Page.FileChooserOpenedEvent>((resolve) => {
    opened = resolve;
  });
  const stopListening = session.on('Page.fileChooserOpened', (event) => opened(event));
  await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    await primaryTap(step, await actionablePoint(step, true, { stable: step.context.touchscreen }));
    const { backendNodeId, mode } = await withTimeout(chooser, Math.max(1, step.deadline.remaining()), () => notActionable('the element is not a file input, and clicking it opened no file chooser'));
    if (backendNodeId === undefined) throw notActionable('the file chooser the element opened belongs to no input in the window');
    if (count > 1 && mode !== 'selectMultiple') throw new TestError('INVALID_ARGUMENT', `setInputFiles: the file chooser takes one file, not ${count}`);
    await checkFolderUpload(step, backendNodeId, count, directory);
    if (count === 0) await step.budget.send(() => step.devtools.callOn(step.window.page, backendNodeId, 'clearFiles', false));
    else await step.budget.send(() => attach(backendNodeId, false));
  } finally {
    stopListening();
    await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
  }
}

/** Whether a failure says the node is no longer in the document. */
function isGone(cause: unknown): boolean {
  return (cause instanceof EngineError && cause.code === 'NODE_STALE') || GONE.test(cause instanceof Error ? cause.message : String(cause));
}

async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const target = await step.devtools.backendNodeOf(step.window.page, step.context.windows.bind(action.target, step.context.screen).node);
  if (step.context.touchscreen) return touchDragTo(step, target);
  // The source is pressed where it is now; only then does the target scroll into view, under the held pointer. It is
  // waited for as the source was: in view, and the topmost element at the point the drop lands on.
  await drag(step.budget, step.window, await actionablePoint(step, true), () =>
    actionablePoint({ ...step, backendNodeId: target }, false).catch((cause: unknown) => {
      if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    }),
  );
}

/**
 * Drags the node onto `target` with a finger, as XCUITest's
 * `press(forDuration:thenDragTo:)` does: the source is scrolled into view and
 * waited on, then the target is waited on where it is, since a finger that
 * holds the source cannot scroll to it. Both must be on screen and the topmost
 * element at their points before the finger goes down; it then holds
 * `DRAG_HOLD_MS`, moves to the target, and lifts.
 */
async function touchDragTo(step: Step, target: number): Promise<void> {
  const from = await actionablePoint(step, true, { stable: true });
  const to = await actionablePoint({ ...step, backendNodeId: target }, false, { scroll: false, stable: true });
  // The wait for the target can outlast a layout that moved the source or set it moving, or an app that disabled it: the
  // finger must land where the source was checked, on a source at rest that still takes it. The source is hit-tested
  // once it rests, as `actionablePoint` does, so an overlay drawn while it settled is seen.
  const settled = await checkStable(step, undefined);
  if (!settled.ok) throw notActionable(`the dragTo source moved while its target was waited on: ${settled.reason}`);
  const still = await step.devtools.callOn(step.window.page, step.backendNodeId, 'hitTest', from.x, from.y);
  if (!still.ok) throw notActionable(`the dragTo source moved while its target was waited on: ${still.reason}`);
  const enabled = await step.devtools.callOn(step.window.page, step.backendNodeId, 'checkEnabled', true);
  if (!enabled.ok) throw notActionable(`the dragTo source cannot take the drag after its target was waited on: ${enabled.reason}`);
  await touchDrag(step.budget, step.window, { from, to }, { holdMs: DRAG_HOLD_MS });
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  if (step.context.touchscreen) return touchSwipeNode(step, action);
  const point = await actionablePoint(step, false);
  // The layout can change after the wait for actionability read the box.
  const box = await contentBox(step);
  if (box === undefined) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.window, point, box, action);
}

/**
 * A touch swipe on the node for `distance` of its box, from the
 * part of its box its overflow-clipping ancestors and the window leave in
 * view. The box and the point the swipe starts at are read again until the
 * node is there to take it, has stopped moving, with room for a pan, and nothing covers the
 * start: an overlay that passes is waited out, a node a sticky bar covers is
 * scrolled to the window's centre, and a layout that moves the node moves the
 * path with it.
 */
async function touchSwipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const { devtools, window, backendNodeId } = step;
  const vertical = action.direction === 'up' || action.direction === 'down';
  const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
  let reason: string | undefined;
  let route: SwipePath | undefined;
  let covered = false;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const state = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', false);
      if (!state.ok) {
        reason = state.reason;
        return false;
      }
      // After a read where something covered the start, the node is scrolled to the window's centre, clear of sticky chrome at an edge.
      if (covered) await devtools.callOn(window.page, backendNodeId, 'scrollIntoView');
      else await window.page.session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => devtools.callOn(window.page, backendNodeId, 'scrollIntoView'));
      const still = await checkStable(step, reason);
      if (!still.ok) {
        reason = still.reason;
        return false;
      }
      const box = await contentBox(step);
      const shown = await devtools.callOn(window.page, backendNodeId, 'visibleBox');
      if (box === undefined || shown === null) {
        reason = 'it has no box on screen to swipe';
        return false;
      }
      route = touchSwipePath(shown, ((vertical ? box.height : box.width) * action.distance) / drags, action.direction, await window.page.evaluate(viewportSize), await zoomOf(window));
      if (route === undefined) {
        reason = `it has too little room on screen to swipe ${action.direction}`;
        return false;
      }
      const hit = await devtools.callOn(window.page, backendNodeId, 'hitTest', route.from.x, route.from.y);
      covered = !hit.ok;
      if (!hit.ok) reason = `the swipe cannot start on it: ${hit.reason}`;
      return hit.ok;
    },
    onTimeout: () => notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`),
  });
  if (route === undefined) throw notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`);
  await touchSwipe(step.budget, window, route, drags, action.durationMs);
}

// --- pointer gestures at a point, which node and point actions share ---

async function click(budget: Budget, window: AppWindow, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await withModifiers(budget, window, modifiers, () => budget.send(() => window.page.mouse.click(at.x, at.y, button, clickCount)));
}

async function hover(budget: Budget, window: AppWindow, at: ViewportPoint): Promise<void> {
  await budget.send(() => window.page.mouse.move(at.x, at.y));
}

/**
 * Presses at a point and holds for `durationMs`, never past the operation's
 * end, and releases whatever happens: a release that waited for a press
 * longer than its operation would land on whatever control the next action
 * leaves the pointer over.
 */
async function longPress(budget: Budget, window: AppWindow, at: ViewportPoint, durationMs = LONG_PRESS_MS): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(at.x, at.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  // The release lands before the operation's bound fires, so a press its budget cuts short is up when the step fails.
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.call.signal);
  } finally {
    await mouse.up('left', 1, { local: true });
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the pointer
 * is down, through a move in between so drag handlers see motion before the
 * drop, and a second move at the target so an HTML drag drops there; paced
 * over `durationMs` when given.
 */
async function drag(budget: Budget, window: AppWindow, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(from.x, from.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  try {
    const to = await target();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let step = 1; step <= steps; step += 1) {
      await budget.send(() => mouse.move(Math.round(from.x + ((to.x - from.x) * step) / steps), Math.round(from.y + ((to.y - from.y) * step) / steps)));
      if (durationMs !== undefined) await sleep(durationMs / steps, budget.call.signal);
    }
    // An HTML drag drops only once the target has seen a move after the one that entered it: a release right after the
    // first move over the target ends the drag with no drop.
    await budget.send(() => mouse.move(to.x, to.y));
  } finally {
    await mouse.up('left', 1, { local: true });
  }
}

/**
 * Sends a wheel event at `at` for `action.distance` of `box`, then waits a
 * frame for the app to render. Ignores `durationMs` because wheel events have
 * no drag.
 */
async function swipe(budget: Budget, window: AppWindow, at: ViewportPoint, box: Size, action: { readonly direction: ScrollDirection; readonly distance: number }): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * action.distance));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => window.page.mouse.move(at.x, at.y));
  await sendWheel(budget, window, deltaX, deltaY);
}

// --- touch gestures at a point, for `electron({ touchscreen: true })` ---

/**
 * Runs one touch gesture with `modifiers` held from before it reads where to
 * touch until its finger lifts, so a page that changes as a modifier goes
 * down is read as the touch finds it. The gesture puts its finger down with
 * `touch`, which counts the finger as down once its touchStart is sent, since
 * a send that failed may still have reached the window: any failure from then
 * on, the call's cancellation, and `RELEASE_MARGIN_MS` before its deadline
 * (or a quarter of the time left when the touch starts if less) cancel the
 * touch so the app never reads the failed gesture as a tap. Nothing the finger
 * does after the cancel goes out, and the finger lifts once so a late reply
 * cannot cancel a later gesture. A window that closed before took no input.
 * Then, unless `waitFrame` is false, it waits for the window's next frame until
 * `RELEASE_MARGIN_MS` before the operation's end.
 */
async function touchGesture(budget: Budget, window: AppWindow, modifiers: readonly string[], gesture: (touch: Touch) => Promise<void>, waitFrame = true): Promise<void> {
  const { page } = window;
  if (page.touchEmulationError !== undefined) throw page.touchEmulationError;
  if (page.isClosed()) throw invalidState('the window closed before the finger went down');
  const { signal } = budget.call;
  const cut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
  // Input the window takes: a modifier's keydown, which goes down before the finger, or the finger itself.
  let touched = false;
  const touch: Touch = async (at, held) => {
    if (page.isClosed()) {
      if (touched) throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the window closed after the gesture had sent input, before its next touch', { retryable: false });
      throw invalidState('the window closed before the finger went down');
    }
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
    const delay = Math.max(0, left - Math.min(RELEASE_MARGIN_MS, left / 4));
    const timer = Number.isFinite(delay) && delay <= MAX_TIMER_MS ? setTimeout(stop, delay) : undefined;
    timer?.unref();
    try {
      await budget.send(() => {
        down = true;
        touched = true;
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
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
  // Unless a modifier goes down, nothing is sent before the point is read, so a node that goes stale meanwhile is still one to retry.
  await withModifiers(budget, window, modifiers, () => gesture(touch), () => {
    touched = true;
  });

  // FIXME: Chromium on Linux can answer the lift of a touch no listener can cancel before the page runs its touchend
  // handlers, so a step that returned then would let the next read see the page as it was before the lift. The page
  // handles the input it was sent before its next frame runs. The gesture is done either way, so a window that closed,
  // left its document, or drew no frame in time, such as one a dialog its handler opened holds, ends the wait and not the
  // step. The wait ends before the operation does, since the operation fails at its end.
  if (waitFrame) await answerWithin(page.evaluate(nextFrame), budget.deadline.remaining() - RELEASE_MARGIN_MS);
}

/**
 * Waits `ms` with a finger down, never past `RELEASE_MARGIN_MS` before the
 * operation's end, so the cancel lands before the step fails: a wait the
 * operation cuts short fails with `OPERATION_TIMEOUT`.
 */
async function holdFinger(budget: Budget, ms: number): Promise<void> {
  const held = Math.min(ms, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  await sleep(held, budget.call.signal);
  if (held < ms) throw new EngineError('OPERATION_TIMEOUT', `the touch was cancelled after ${Math.round(held)}ms of ${ms}ms: the step's timeout ran out`, { retryable: false });
}

/** `count` taps of one finger at the point `point` answers once `modifiers` are held. */
async function touchTap(budget: Budget, window: AppWindow, point: () => Promise<ViewportPoint>, count: number, modifiers: readonly string[]): Promise<void> {
  await touchGesture(budget, window, modifiers, async (touch) => {
    const at = await point();
    for (let sent = 0; sent < count; sent += 1) await touch(at);
  });
}

/** Holds a finger at the point `point` answers for `durationMs`, never past the operation's end. */
async function touchLongPress(budget: Budget, window: AppWindow, point: () => Promise<ViewportPoint>, durationMs = LONG_PRESS_MS): Promise<void> {
  await touchGesture(budget, window, [], async (touch) => touch(await point(), () => holdFinger(budget, durationMs)));
}

/**
 * Puts a finger down at `route.from`, holds it there for `holdMs` when given,
 * moves it to `route.to`, and lifts it; paced over `durationMs` when given.
 * Every wait is bound by the operation's end, and the lift goes out only once
 * every move was answered, so a move that failed is followed by a cancel
 * instead. `waitFrame` goes to `touchGesture`.
 */
async function touchDrag(budget: Budget, window: AppWindow, route: SwipePath, options: { readonly holdMs?: number; readonly durationMs?: number; readonly waitFrame?: boolean }): Promise<void> {
  const { touchscreen } = window.page;
  const { from, to } = route;
  const { holdMs, durationMs, waitFrame } = options;
  const steps = durationMs === undefined ? TOUCH_STEPS : Math.max(2, Math.round(durationMs / FRAME_MS));
  const moves = Array.from({ length: steps - 1 }, (_, index) => whole({ x: from.x + ((to.x - from.x) * (index + 1)) / steps, y: from.y + ((to.y - from.y) * (index + 1)) / steps }));
  await touchGesture(budget, window, [], (touch) =>
    touch(from, async (going) => {
      const move = (point: ViewportPoint): Promise<void> => {
        going();
        return budget.send(() => touchscreen.move(point.x, point.y));
      };
      // FIXME: a move that scrolls is answered with the page's next frame, about a second away in a `show: false` window on Linux
      // and Windows: one after another, a swipe's moves outlast the step's timeout. So moves go out without waiting for
      // their answers, which are all awaited before the finger lifts. A paced move that failed stops the ones after it.
      const replies: Promise<void>[] = [];
      let failed: { readonly cause: unknown } | undefined;
      const send = (point: ViewportPoint): void => {
        const reply = move(point);
        reply.catch((cause: unknown) => {
          failed ??= { cause };
        });
        replies.push(reply);
      };
      if (holdMs !== undefined) await holdFinger(budget, holdMs);
      if (durationMs === undefined) {
        // FIXME: Chromium reads moves sent together as a jump, and a fling from a jump can run backwards, so the finger then
        // rests until Chromium takes it to have stopped, and makes its last two moves after the rest.
        const last = moves.pop();
        moves.forEach(send);
        await Promise.all(replies);
        await holdFinger(budget, TOUCH_REST_MS);
        if (last !== undefined) await move(last);
        await move(to);
      } else {
        const started = performance.now();
        for (const [index, point] of [...moves, to].entries()) {
          await holdFinger(budget, Math.max(0, started + (durationMs * (index + 1)) / steps - performance.now()));
          if (failed !== undefined) throw failed.cause;
          send(point);
        }
        await Promise.all(replies);
      }
    }),
    waitFrame,
  );
}

/**
 * The page's zoom: how many window pixels one CSS pixel spans. Chromium's
 * touch thresholds are in window pixels, so a page zoomed out to 75% takes a
 * third more CSS pixels to pass them.
 */
async function zoomOf(window: AppWindow): Promise<number> {
  const { cssVisualViewport } = await window.page.session.send('Page.getLayoutMetrics');
  return cssVisualViewport.zoom ?? 1;
}

/**
 * The path of one finger that drags the content under it `scroll` pixels in
 * `direction`: the finger moves the other way, that far and the slop
 * Chromium takes before it scrolls, at the page's `zoom`. From `at` when
 * given, else centred on `area`, a pixel inside it; it ends where it gets to
 * inside the window. Undefined when the path is too short for Chromium to
 * read as a pan.
 */
function touchSwipePath(area: Box, scroll: number, direction: ScrollDirection, viewport: Size, zoom: number, at?: ViewportPoint): SwipePath | undefined {
  const travel = Math.max(1, Math.round(scroll)) + TOUCH_SLOP_PX / zoom;
  // Content scrolls down as the finger moves up.
  const [dx, dy] = direction === 'down' ? [0, -1] : direction === 'up' ? [0, 1] : direction === 'right' ? [-1, 0] : [1, 0];
  const inside = (value: number, start: number, extent: number): number => Math.min(start + extent - 1, Math.max(start + 1, value));
  const from = at ?? whole({ x: inside(area.x + area.width / 2 - (dx * travel) / 2, area.x, area.width), y: inside(area.y + area.height / 2 - (dy * travel) / 2, area.y, area.height) });
  const to = whole({ x: Math.min(viewport.width - 1, Math.max(1, from.x + dx * travel)), y: Math.min(viewport.height - 1, Math.max(1, from.y + dy * travel)) });
  return Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX / zoom ? undefined : { from, to };
}

/**
 * A touch swipe in the window for `distance` of the scroll container under
 * `at`, or under the window's centre, as `SwipeAction` sizes a swipe of the
 * screen: from `at` when given, else centred on the part of that container
 * the window shows, or on the window when no container scrolls there, so the
 * finger goes down on what was measured. A path too short for a pan fails
 * before the finger goes down.
 */
async function touchSwipeWindow(budget: Budget, window: AppWindow, action: SwipeAction, at?: ViewportPoint): Promise<void> {
  const viewport = await window.page.evaluate(viewportSize);
  const center = whole({ x: viewport.width / 2, y: viewport.height / 2 });
  const { extent, box } = await window.page.evaluate(scrollExtent, action.direction, at ?? center);
  const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
  const zoom = await zoomOf(window);
  const area = box ?? { x: 0, y: 0, ...viewport };
  const travel = (extent * action.distance) / drags;
  let route = touchSwipePath(area, travel, action.direction, viewport, zoom, at);
  // Shifting the start away from center toward an edge can land on a nested scroller, sticky bar, or touch-action barrier.
  if (at === undefined && route !== undefined && (route.from.x !== center.x || route.from.y !== center.y)) {
    const start = await window.page.evaluate(scrollStart, action.direction, center, route.from);
    if (start !== undefined && (start.x !== route.from.x || start.y !== route.from.y)) {
      route = touchSwipePath(area, travel, action.direction, viewport, zoom, whole(start));
    }
  }
  if (route === undefined) throw notActionable(`there is no room on screen to swipe ${action.direction} from there`);
  await touchSwipe(budget, window, route, drags, action.durationMs);
}

/**
 * Swipes one finger along `route` `drags` times, as the mobile engine does:
 * each drag takes `durationMs` and lifts while the finger moves, so the
 * content coasts on, further after a shorter drag. Then it waits a frame for
 * the app to render the scroll. Drags that cannot fit in the time left fail
 * with `OPERATION_TIMEOUT` before the finger goes down, with an
 * `OPERATION_TIMEOUT` cause, as `SwipeAction.durationMs` asks. A later drag
 * that no longer fits is not started, and one cut short once a drag went
 * out fails too, both as input that may have reached the app. A window the
 * swipe took to another document is done with, no further drag and no
 * frame. One that closes between drags, or whose connection drops after the
 * finger lifted, may have scrolled, and the swipe fails as one that may have
 * committed.
 */
async function touchSwipe(budget: Budget, window: AppWindow, route: SwipePath, drags: number, durationMs: number): Promise<void> {
  const { page } = window;
  const generation = page.generation;
  const needed = drags * durationMs;
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  if (needed >= left) {
    const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(left))} ms of its timeout remain`, { retryable: false });
    throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
  }

  for (let sent = 0; sent < drags; sent += 1) {
    if (sent > 0) {
      if (page.isClosed()) {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the window closed after the swipe sent ${sent} of its ${drags} drags`, { retryable: false });
      }

      if (page.generation !== generation) return;

      const remaining = budget.deadline.remaining() - RELEASE_MARGIN_MS;
      if (durationMs >= remaining) {
        const short = `the next takes ${durationMs} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`;
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the swipe sent ${sent} of its ${drags} drags, and ${short}. Raise the timeout.`, {
          retryable: false,
          cause: new EngineError('OPERATION_TIMEOUT', `the swipe's ${short}`, { retryable: false }),
        });
      }
    }

    // The swipe waits for a frame after its last drag instead.
    await touchDrag(budget, window, route, { durationMs, waitFrame: false });
  }

  const frameWait = new Error('no frame in time');
  try {
    await withTimeout(page.evaluate(nextFrame), Math.max(1, budget.deadline.remaining() - RELEASE_MARGIN_MS), () => frameWait);
  } catch (cause) {
    // The swipe already landed: a blocking dialog or a hidden window slow to draw ends the frame wait, not the step.
    if (cause === frameWait) return;
    // The read fails as the swipe takes the window to another document, a moment before the page counts the new one.
    if (!page.isClosed() && page.generation === generation) {
      await answerWithin(Promise.race([page.next('document'), page.next('close')]), Math.min(NEW_DOCUMENT_MS, budget.deadline.remaining() - RELEASE_MARGIN_MS));
    }
    if (!page.isClosed() && page.generation !== generation) return;
    throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the swipe went out, and its window did not render the frame after it', { retryable: false, cause });
  }
}

/**
 * A wheel turn where the pointer is, then a frame. Chromium answers the send
 * once the compositor took the event, and the page gets it with its next
 * frame. Wait for that frame even in a `show: false` window that reports
 * visible. A document that reports hidden might never render a frame, so
 * the send alone is enough there.
 */
export async function sendWheel(budget: Budget, window: AppWindow, deltaX: number, deltaY: number): Promise<void> {
  await budget.send(() => window.page.mouse.wheel(deltaX, deltaY));
  await window.page.evaluate(nextFrame);
}

/**
 * Runs `input` with `modifiers` held. Each press passes the budget's check
 * on its own: a modifier the app was slow to take is not followed by the key
 * once the caller stopped waiting. `input` sends through the budget itself,
 * so a gesture that reads its point first counts as sent only once it sends.
 * Every modifier that went down comes up, whatever happens. `pressed` is told
 * as each modifier's keydown goes out.
 */
export async function withModifiers(budget: Budget, window: AppWindow, modifiers: readonly string[], input: () => Promise<void>, pressed?: () => void): Promise<void> {
  const { keyboard } = window.page;
  const held: string[] = [];
  const pinned: string[] = [];
  try {
    for (const modifier of modifiers) {
      // One the test already holds (`screen.keyboard.down('Shift')`) stays the test's to release, and is pinned here in case another window closes.
      if (keyboard.holds(modifier)) {
        keyboard.pinModifier(modifier);
        pinned.push(modifier);
        continue;
      }
      await budget.send(() => {
        held.push(modifier);
        pressed?.();
        return keyboard.down(modifier, { local: true });
      });
    }
    budget.check();
    await input();
  } finally {
    for (const modifier of pinned) keyboard.unpinModifier(modifier);
    for (const modifier of held.toReversed()) await keyboard.up(modifier, { local: true });
  }
}

/**
 * A key of the contract grammar as the keyboard presses it: the key and the
 * modifiers held with it. The keyboard has the named keys and the characters
 * of a US layout; any other character (`é`, `ß`) is
 * `UNSUPPORTED_CAPABILITY`, as the contract asks of a key a surface cannot
 * deliver.
 */
export function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseKey(key);
  if (parsed === undefined) throw unsupported(`${JSON.stringify(key)} is not a key of the contract grammar`);
  const name = parsed.key.kind === 'char' ? parsed.key.char : parsed.key.name;
  if (!hasKey(name)) {
    throw unsupported(`the keyboard cannot press ${JSON.stringify(name)}: only named keys and the characters of a US keyboard have a key; type other text with fill or pressSequentially`);
  }
  return { key: name, modifiers: parsed.modifiers };
}
