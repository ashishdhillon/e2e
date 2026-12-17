/** Whether the soft keyboard is up, where the keyboard-dismissing drag may start on a screen without pressing anything, and what a pressed key sends to the focused field. */

import type { CaptureSnapshotResult } from 'agent-device';
import { KEY_NAMES, parseKey, type SemanticNode, type ViewportSize } from '@e2e-dev/core/engine';
import { keyboardOnScreen, SCREEN_KINDS, scrollBoxOf, type ProjectedSnapshot } from './nodes.ts';
import type { AgentDeviceClient, MobilePlatform } from './options.ts';
import { contains, unsupported, type Point, type Rect } from './support.ts';

/**
 * Roles to avoid even when their children are listed: the
 * ones a touch presses, toggles, or focuses, and the bars, where a drag
 * never reaches the content.
 */
const CONTROL_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'option',
  'slider',
  'spinbutton',
  'listitem',
  'navigation',
  'toolbar',
  'tablist',
]);

/** Platform kinds that scroll, so a short drag on them reads as the touch that sends the keyboard away. */
const SCROLL_KINDS: ReadonlySet<string> = new Set(['scroll-view', 'table', 'collection-view', 'recycler-view', 'list-view']);

/** Roles a touch does nothing to: a leaf with one of these is content, not a control. */
const STATIC_ROLES: ReadonlySet<string> = new Set(['text', 'image', 'heading', 'status', 'progressbar']);

/**
 * How far a drag starts from any control, in points: a control's touch area
 * runs past its frame (React Native's `hitSlop`, UIKit's own padding), and
 * the drag's first few points are inside touch slop, where it still counts
 * as a tap on whatever it started on.
 */
const CONTROL_CLEARANCE = 8;

/**
 * Beyond this share of the screen, an untyped leaf represents merged content
 * and a navigation bar or toolbar represents its enclosing view.
 */
const MERGED_SHARE = 0.5;

/** The share of each screen edge no drag starts in: the status bar, the home indicator, and the system edge gestures live there. */
const EDGE_SHARE = 0.1;

/** How many candidate points the search lays across the screen's shorter side. */
const GRID_STEPS = 40;

/**
 * Where a keyboard-dismissing drag starts: the point nearest the middle of
 * the screen that is above the keyboard and clear of every control. When the
 * screen has a scroll view the point must be inside one, since a scroll view
 * is what turns the drag into a dismissal and a drag anywhere else does
 * nothing. A control is a node a touch acts on: one with a control role, or
 * a leaf that is not plain content (text, an image), since a React Native
 * `Pressable` with no role is an unnamed leaf like any other. A `Text` with
 * its own `onPress` reads as plain text and is one this misses; a control
 * inside a flattened tree, which shows as one leaf over most of the screen,
 * is the other.
 * A downward scroll can also start in the padding of a list row. A short
 * horizontal drag there could select the row or reveal its swipe actions.
 */
export function keyboardDragStart(
  projected: ProjectedSnapshot,
  viewport: ViewportSize,
  keyboardTop: number,
  platform: MobilePlatform,
): { point: Point; onRow: boolean; inScrollView: boolean } | undefined {
  const controls: Rect[] = [];
  const rows: Rect[] = [];
  const scrollViews: Rect[] = [];
  const merged = viewport.width * viewport.height * MERGED_SHARE;
  for (const entry of projected.index) {
    const { rect, role, children, states } = entry.node;
    if (rect === undefined || states?.hidden === true || SCREEN_KINDS.has(entry.kind)) continue;
    if (SCROLL_KINDS.has(entry.kind)) {
      scrollViews.push(rect);
      continue;
    }
    const oversized = rect.width * rect.height > merged;
    // SwiftUI can report the entire NavigationStack as a bar. Its buttons still have their own frames.
    if (platform === 'ios' && oversized && (role === 'toolbar' || role === 'navigation')) continue;
    if (platform === 'ios' && role === 'listitem' && scrollBoxOf(entry.parent) !== undefined) {
      rows.push(grow(rect, CONTROL_CLEARANCE));
      continue;
    }
    if ((role !== undefined && CONTROL_ROLES.has(role)) || (children === undefined && !STATIC_ROLES.has(role ?? '') && !oversized)) {
      controls.push(grow(rect, CONTROL_CLEARANCE));
    }
  }
  const left = viewport.width * EDGE_SHARE;
  const right = viewport.width * (1 - EDGE_SHARE);
  const top = viewport.height * EDGE_SHARE;
  const bottom = Math.min(viewport.height * (1 - EDGE_SHARE), keyboardTop - CONTROL_CLEARANCE);
  const centre = { x: viewport.width / 2, y: viewport.height / 2 };
  // The grid is anchored on the centre, so a screen with nothing there starts where a user's thumb would.
  const step = Math.min(viewport.width, viewport.height) / GRID_STEPS;
  let best: { point: Point; distance: number; onRow: boolean } | undefined;
  for (let y = centre.y - Math.floor((centre.y - top) / step) * step; y <= bottom; y += step) {
    for (let x = centre.x - Math.floor((centre.x - left) / step) * step; x <= right; x += step) {
      const point = { x, y };
      if (scrollViews.length > 0 && !scrollViews.some((view) => contains(view, point))) continue;
      if (controls.some((control) => contains(control, point))) continue;
      const distance = Math.hypot(x - centre.x, y - centre.y);
      const onRow = rows.some((row) => contains(row, point));
      if (best === undefined || (best.onRow !== onRow ? !onRow : distance < best.distance)) best = { point, distance, onRow };
    }
  }
  return best && { point: best.point, onRow: best.onRow, inScrollView: scrollViews.length > 0 };
}

/** A rect grown by `margin` on every side. */
function grow(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2, height: rect.height + margin * 2 };
}

/** The parts of a capture the keyboard answer reads. */
export type KeyboardCapture = Partial<Pick<CaptureSnapshotResult, 'nodes' | 'keyboard' | 'viewport'>>;

/** Why a capture cannot say whether the keyboard is shown, as the error `context.isKeyboardShown()` fails with. */
export type KeyboardUnknown = {
  readonly code: 'ENGINE_FAILURE' | 'UNSUPPORTED_CAPABILITY';
  readonly message: string;
  /** Set when the keyboard is moving, so a later capture can answer. */
  readonly settling?: true;
};

const CANNOT_TELL = 'cannot tell whether the keyboard is shown:';

/**
 * Whether a capture shows the soft keyboard: the one rule behind
 * `context.isKeyboardShown()`, the dismissing drag, and the keyboard state
 * an action's target is bound with. An observation's `keyboardVisible`
 * reports only what agent-device measured, not this answer.
 * A visibility agent-device reported answers (a probe, or a rejected docked
 * frame that still says), then a measured or derived frame (`true`) or a
 * proven `absent` (`false`). A rejected docked frame that does not say
 * answers from keyboard elements drawn on screen; with none, the keyboard
 * is moving, or was left in the tree off screen, so the capture cannot
 * answer yet. Any other reading answers `true` from a keyboard element
 * drawn on screen ({@link keyboardOnScreen}) and never `false`: only `absent`
 * proves there is no keyboard, so a tree with no keys fails, as incomplete
 * when it was sparse or cut (`truncated`), else as unsupported.
 */
export function keyboardShownIn(capture: KeyboardCapture, truncated: boolean): boolean | KeyboardUnknown {
  const fact = capture.keyboard;
  const nodes = capture.nodes ?? [];
  if (fact?.kind === 'visibility-only') return fact.visible;
  if (fact?.kind === 'visible' || fact?.kind === 'derived') return true;
  if (fact?.kind === 'absent') return false;
  if (fact?.kind === 'tree-rejected') {
    if (fact.visible !== undefined) return fact.visible;
    if (keyboardOnScreen(nodes, capture.viewport)) return true;
    return {
      code: 'ENGINE_FAILURE',
      message: `${CANNOT_TELL} agent-device found keyboard elements but rejected where they sit, and none is drawn on screen, as while the keyboard slides in or out. Read it again once it settles.`,
      settling: true,
    };
  }
  if (keyboardOnScreen(nodes, capture.viewport)) return true;
  if (truncated) {
    return {
      code: 'ENGINE_FAILURE',
      message: `${CANNOT_TELL} agent-device measured nothing, and the accessibility tree it returned was incomplete (sparse or cut), so missing keys cannot be read as no keyboard. Read it again once the screen has rendered.`,
    };
  }
  const reading = fact === undefined ? 'it reported no keyboard reading' : `its keyboard reading was unmeasurable (${fact.reason})`;
  return {
    code: 'UNSUPPORTED_CAPABILITY',
    message: `${CANNOT_TELL} the tree shows no keyboard drawn on screen, and agent-device did not prove the keyboard absent: ${reading}`,
  };
}

/** What one pressed key sends: agent-device's keyboard Enter, text typed into the focused field, or the delete key typed as `\b`. */
export type SoftKey = { readonly kind: 'enter' } | { readonly kind: 'delete' } | { readonly kind: 'text'; readonly text: string };

/**
 * One key of the contract grammar on a touch surface. `Enter` submits
 * through the soft keyboard. `Space`, a single character, and `Backspace`
 * are typed into the focused field: agent-device types a `\b` as the delete
 * key, through XCUITest on iOS and as `KEYCODE_DEL` on Android, the same
 * text its own Maestro `eraseText` sends. agent-device exposes no other key
 * event, so modifiers and the other named keys (`Escape`, `Tab`, `Delete`,
 * the arrows) have nothing to land on and are refused before anything is sent.
 */
export function softKey(key: string): SoftKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw unsupported(`"${key}" is not a key: press takes one key in the form [Modifier+]...Key, a named key (${KEY_NAMES.join(', ')}) or one character`);
  }
  if (parsed.modifiers.length > 0) {
    throw unsupported(`agent-device cannot hold ${parsed.modifiers.join('+')} on a device surface; press the key alone`);
  }
  if (parsed.key.kind === 'char') return { kind: 'text', text: parsed.key.char };
  switch (parsed.key.name) {
    case 'Enter':
      return { kind: 'enter' };
    case 'Space':
      return { kind: 'text', text: ' ' };
    case 'Backspace':
      return { kind: 'delete' };
    default:
      throw unsupported(
        `agent-device cannot press ${parsed.key.name} on a device surface; only Enter, Space, Backspace, and single characters reach the soft keyboard`,
      );
  }
}

/**
 * Whether a press focuses this node before its key goes out: a node `fill`
 * also types into (`takesText`, an unclassified iOS field included), except
 * a `combobox` the platform does not say takes text, which is a picker.
 * Anything else is pressed where focus already is.
 */
export function typesIntoNode(field: { readonly node: SemanticNode; readonly takesText: boolean }): boolean {
  return field.takesText && (field.node.role !== 'combobox' || field.node.states?.readonly === false);
}

/**
 * Whether Backspace may go to this node once it holds focus: a field by role
 * (`textbox`, `searchbox`, or an editable `combobox`). An unclassified iOS
 * `other` that `fill` takes is left out: it is as often a container of text
 * as a drawn field, a tap on a container leaves focus where it was, and the
 * delete would land in that field.
 */
export function deletesFromNode(node: SemanticNode): boolean {
  return node.role === 'textbox' || node.role === 'searchbox' || (node.role === 'combobox' && node.states?.readonly === false);
}

/** A node's role, with the state that kept a press from reaching its text. */
export function describeField(node: SemanticNode): string {
  const role = node.role ?? 'unknown';
  if (node.states?.disabled === true) return `a disabled ${role}`;
  if (node.states?.readonly === true) return `a read-only ${role}`;
  return role;
}

/** Sends a {@link softKey} to whatever holds focus. */
export function sendSoftKey(client: AgentDeviceClient, key: SoftKey): Promise<unknown> {
  if (key.kind === 'enter') return client.command.keyboard({ action: 'enter' });
  return client.interactions.type({ text: key.kind === 'delete' ? '\b' : key.text });
}
