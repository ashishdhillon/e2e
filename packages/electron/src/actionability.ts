/**
 * The waits before an action: until the node can take it, and for a pointer
 * action the point to send it to.
 */

import { pollCondition, withTimeout, type Deadline, type EngineCall, type ViewportPoint } from '@e2e-dev/core/engine';
import type { DevTools } from './devtools.ts';
import { GONE, notActionable } from './errors.ts';
import type { NodeOps, Readiness } from './in-page/node-ops.ts';
import type { AppWindow } from './windows.ts';

/** A box in viewport CSS pixels. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One node an action waits on: where it is, and the deadline the wait gives up at. */
export interface WaitTarget {
  readonly devtools: DevTools;
  readonly window: AppWindow;
  readonly backendNodeId: number;
  readonly operation: EngineCall;
  readonly deadline: Deadline;
}

/** The checks `waitReady` runs: the `NodeOps` that answer `Readiness`. */
type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

/** Why Chromium's accessibility tree leaves out a node a modal dialog or an `inert` element blocks. */
const INERT_REASONS = new Set(['activeModalDialog', 'inertElement']);

/**
 * Whether Chromium holds the node inert. It alone knows which modal dialog is
 * on top and what a closed shadow root holds; the page-side checks read only
 * the `inert` attributes the page can reach.
 */
async function blocked(target: WaitTarget): Promise<boolean> {
  const { nodes } = await target.window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId: target.backendNodeId, fetchRelatives: false });
  return nodes[0]?.ignoredReasons?.some((reason) => INERT_REASONS.has(reason.name)) === true;
}

/**
 * Whether the node, or the label that draws a checkbox with no box, is the
 * same in two frames in a row. The read waits for two of the window's frames,
 * which a hidden window on Linux or Windows draws about once a second, so it
 * can outlast the wait: one the wait's deadline cuts short learns nothing and
 * answers with `last`, the reason of the wait's last poll, or, before any poll
 * has finished, that the window drew too few frames to show the node holding
 * still. Either way the wait gives up with its own reason before the operation's
 * timeout ends the step.
 */
export async function checkStable(target: WaitTarget, last: string | undefined): Promise<Readiness> {
  const cut = new Error('the stability read outlasted the wait');
  try {
    return await withTimeout(target.devtools.callOn(target.window.page, target.backendNodeId, 'checkStable'), Math.max(1, target.deadline.remaining()), () => cut);
  } catch (cause) {
    if (cause !== cut) throw cause;
    return { ok: false, reason: last ?? 'it is not stable (its window drew no two frames in time to show it holding still)' };
  }
}

/** Waits until a page-side check passes, for actions that need no point. Gives up with the check's last reason at the deadline. */
export async function waitReady<K extends ReadinessCheck>(target: WaitTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const state: Readiness = await target.devtools.callOn(target.window.page, target.backendNodeId, check, ...args);
      if (state.ok && (check === 'checkConnected' || !(await blocked(target)))) return true;
      reason = state.ok ? 'it is inert (a modal or the app blocks it)' : state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

/**
 * Waits until the node can take a pointer action, then returns the point to
 * send it to: in the document, laid out with a box, enabled when `enabled`
 * asks, scrolled into view unless `scroll` is false, its box the same in two
 * frames in a row and still enabled then when `stable` asks, and the topmost
 * thing at its centre (or a label for it). Gives up with the last reason at
 * the deadline.
 */
export async function actionablePoint(
  target: WaitTarget,
  enabled: boolean,
  { scroll = true, stable = false, control }: { readonly scroll?: boolean; readonly stable?: boolean; readonly control?: number } = {},
): Promise<ViewportPoint> {
  const { devtools, window, backendNodeId } = target;
  const { session } = window.page;
  let reason: string | undefined;
  let point: ViewportPoint | undefined;
  let covered = false;
  const probe = async (): Promise<ViewportPoint | string> => {
    const state = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', enabled);
    if (!state.ok) return state.reason;
    // After a read where something covered the element, it is scrolled to the window's centre, clear of sticky chrome at an edge.
    if (scroll && covered) await devtools.callOn(window.page, backendNodeId, 'scrollIntoView');
    else if (scroll) await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => devtools.callOn(window.page, backendNodeId, 'scrollIntoView'));
    if (stable) {
      const still = await checkStable(target, reason);
      if (!still.ok) return still.reason;
      // A control can turn disabled while it scrolls in or settles: it is touched only if it is still enabled at rest.
      const rested = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', enabled);
      if (!rested.ok) return rested.reason;
      if (control !== undefined) {
        const controlRested = await devtools.callOn(window.page, control, 'checkControlEnabled');
        if (!controlRested.ok) return controlRested.reason;
      }
    }
    // A checkbox or radio a label draws has no box of its own: the click goes to the label, as on the web.
    const own = await contentBox(target);
    const box = own ?? pointBox(await devtools.callOn(window.page, backendNodeId, 'labelPoint', scroll));
    if (box === undefined) return 'it has no box on screen (hidden, or empty)';
    // A node wider or taller than the window is clicked in the middle of the part the window shows. One that is not
    // scrolled to, in the middle of the part its scrolling ancestors show too.
    const { cssVisualViewport: viewport } = await session.send('Page.getLayoutMetrics');
    const area = scroll || own === undefined ? { x: 0, y: 0, width: viewport.clientWidth, height: viewport.clientHeight } : await devtools.callOn(window.page, backendNodeId, 'visibleBox');
    const shown = area === null ? undefined : clip(box, area);
    if (shown === undefined) return 'it is outside the window';
    const centre = whole({ x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 });
    const hit = await devtools.callOn(window.page, backendNodeId, 'hitTest', centre.x, centre.y);
    covered = !hit.ok;
    return hit.ok ? centre : hit.reason;
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      point = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`),
  });
  if (point === undefined) throw notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`);
  return point;
}

/** The node's first content box with an area, in viewport CSS pixels; undefined when it has none. A node that is gone fails. */
export async function contentBox(target: Pick<WaitTarget, 'devtools' | 'window' | 'backendNodeId'>): Promise<Box | undefined> {
  const { session } = target.window.page;
  const { quads } = await session.send('DOM.getContentQuads', { backendNodeId: target.backendNodeId }).catch((cause: unknown) => {
    if (cause instanceof Error && GONE.test(cause.message)) throw cause;
    return { quads: [] as number[][] };
  });
  return quads.map(boxOf).find((box) => box.width * box.height > 0);
}

/** A point as the one-pixel box around it, so it clips and centres as any box does. */
function pointBox(point: ViewportPoint | null): Box | undefined {
  return point === null ? undefined : { x: point.x - 0.5, y: point.y - 0.5, width: 1, height: 1 };
}

/** Rounds a point to whole CSS pixels: Chromium truncates fractional pointer coordinates. */
export function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

function boxOf(quad: readonly number[]): Box {
  const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
  const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** The part of a box inside `area`, or undefined when none of it is. */
function clip(box: Box, area: Box): Box | undefined {
  const left = Math.max(area.x, box.x);
  const top = Math.max(area.y, box.y);
  const right = Math.min(area.x + area.width, box.x + box.width);
  const bottom = Math.min(area.y + area.height, box.y + box.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}
