/** Shared helpers for the agent-device engine: error constructors, filenames, PNG headers, gestures, the screen location and size. */

import type { CaptureScreenshotResult, PressOptions } from 'agent-device';
import { EngineError, isTimeoutReason, withTimeout, type ScrollDirection, type ViewportSize } from '@e2e-dev/core/engine';
import type { AgentDeviceClient } from './options.ts';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Whether a point lies inside a rect, edges included. */
export function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

/**
 * A scroll container's box, and whether agent-device reports content hidden
 * above or below it.
 */
export interface ScrollBox extends Rect {
  readonly hiddenAbove: boolean;
  readonly hiddenBelow: boolean;
}

export function cancelled(text: string): EngineError {
  return new EngineError('CANCELLED', text, { retryable: false });
}

/**
 * The least time an input gets to answer once sent, however little budget
 * was left: a tap that lands is then not reported as cut off.
 */
const MIN_ANSWER_MS = 250;

/**
 * One operation's budget (its `timeoutMs`). The call's signal aborts at the
 * same deadline, but an abort only cancels: the budget is what tells a
 * timeout before any input went out (`OPERATION_TIMEOUT`) from one after
 * (`ACTION_MAY_HAVE_COMMITTED`). Every device command the operation sends
 * runs under it: the inputs through `send`, the snapshots and screenshots
 * through `read`.
 */
export class InputBudget {
  private readonly endsAt: number;
  private sent = false;

  /**
   * `track` keeps the SDK request in flight, past a timeout that abandons
   * it, until its promise settles. Cancellation can settle that promise
   * before already accepted native work ends.
   */
  constructor(
    private readonly label: string,
    timeoutMs: number,
    private readonly track: <T>(pending: Promise<T>, kind: 'read' | 'input' | 'swipe') => Promise<T>,
    private readonly signal: AbortSignal,
  ) {
    this.endsAt = Date.now() + timeoutMs;
  }

  /**
   * Press requests receive caller cancellation and are cancelled when this
   * wait expires, including its existing acknowledgement allowance.
   */
  press(client: AgentDeviceClient, options: PressOptions): Promise<unknown> {
    return this.send((signal) => client.interactions.press({ ...options, signal }));
  }

  /** One swipe command, including a timed pan or a batch of drags toward an edge. */
  swipe<T>(dispatch: () => Promise<T>, holdMs = 0): Promise<T> {
    return this.send(dispatch, holdMs, 'swipe');
  }

  /**
   * Sends one input with what is left of the budget. With none left it sends
   * nothing: `OPERATION_TIMEOUT`, or `ACTION_MAY_HAVE_COMMITTED` once an
   * earlier input of this operation went out. A gesture that holds (`holdMs`)
   * at least as long as the budget left could only be cut off mid-gesture, so
   * it is refused unsent: `NOT_ACTIONABLE`, or `ACTION_MAY_HAVE_COMMITTED`
   * with an `OPERATION_TIMEOUT` cause after an earlier input went out, so
   * callers know the timeout ran out rather than the device failing (see
   * `SwipeAction.durationMs`). An input that does not answer in time
   * may have landed, so it is `ACTION_MAY_HAVE_COMMITTED` and the runner
   * never repeats it.
   */
  send<T>(dispatch: (signal: AbortSignal) => Promise<T>, holdMs = 0, kind: 'input' | 'swipe' = 'input'): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    if (holdMs >= remaining) {
      const left = `holds for ${holdMs} ms, but only ${Math.floor(remaining)} ms of its timeout are left`;
      return Promise.reject(
        this.sent
          ? new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} sent partial input, and the next part ${left}. Raise the timeout.`, {
            retryable: false,
            cause: new EngineError('OPERATION_TIMEOUT', `${this.label} ${left}`, { retryable: false }),
          })
          : new EngineError('NOT_ACTIONABLE', `${this.label} ${left}; raise the timeout or shorten the hold`, { retryable: false }),
      );
    }
    const answerMs = Math.max(remaining, MIN_ANSWER_MS);
    const deadline = new AbortController();
    const requestSignal = AbortSignal.any([this.signal, deadline.signal]);
    const pending = this.track(dispatch(requestSignal), kind);
    this.sent = true;
    return withTimeout(pending, answerMs, () => {
      deadline.abort();
      return this.maybeCommitted();
    });
  }

  /**
   * Runs one device read with what is left of the budget. With none left it
   * reads nothing. A read that does not answer in time is `OPERATION_TIMEOUT`,
   * or `ACTION_MAY_HAVE_COMMITTED` once an input of this operation went out,
   * so the runner never repeats that input.
   */
  read<T>(dispatch: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    const deadline = new AbortController();
    const requestSignal = AbortSignal.any([this.signal, deadline.signal]);
    return withTimeout(this.track(dispatch(requestSignal), 'read'), remaining, () => {
      deadline.abort();
      return this.sent
        ? this.maybeCommitted()
        : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before the device answered`, { retryable: false });
    });
  }

  /**
   * The failure an operation ends with once its call's signal aborted on its
   * timeout (`isTimeoutReason`): a cancellation the abort caused becomes
   * `OPERATION_TIMEOUT`, or `ACTION_MAY_HAVE_COMMITTED` once an input of the
   * operation went out or `mutated` says one may have. Any other failure,
   * and every failure of a call that was not timed out, is returned as it is.
   */
  settle(cause: unknown, mutated = false): unknown {
    if (!this.signal.aborted || !isTimeoutReason(this.signal.reason)) return cause;
    if (!isCancellation(cause, this.signal.reason)) return cause;
    return this.sent || mutated
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false, cause });
  }

  /** Whether this operation has dispatched any input. */
  get hasSent(): boolean {
    return this.sent;
  }

  /** Milliseconds left of the budget; zero or less once it is spent. */
  remainingMs(): number {
    return this.endsAt - Date.now();
  }

  /** The failure of a command the spent budget did not send. */
  private spent(): EngineError {
    return this.sent
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false });
  }

  private maybeCommitted(): EngineError {
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} timed out before the device answered; its input may have been dispatched`, {
      retryable: false,
      cause: new EngineError('OPERATION_TIMEOUT', `${this.label} timed out`, { retryable: false }),
    });
  }
}

/**
 * Whether a failure is the abort itself rather than something the device
 * said: a cancellation, an `OPERATION_TIMEOUT` (the abort's own reason, or
 * one an earlier wait raised), or a bare `AbortError`.
 */
function isCancellation(cause: unknown, reason: unknown): boolean {
  if (cause === reason) return true;
  if (cause instanceof EngineError) return cause.code === 'CANCELLED' || cause.code === 'OPERATION_TIMEOUT';
  return cause instanceof Error && cause.name === 'AbortError';
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

export function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

/** Constrains a caller-supplied artifact label to a safe filename. */
export function sanitizeFilename(name: string): string {
  // Leading dots go, so the result is never `.` or `..`, nor a hidden file.
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || 'artifact';
}

/** One finger drag in logical pixels for agent-device's `pan`, with a start point and travel delta. */
export interface Drag {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
}

/** Fraction of the box inset from the edge the content scrolls in from where a drag starts. */
const DRAG_START = 0.25;

/** Maximum fraction of the box one drag covers, ending 10% before the far edge. */
const MAX_SINGLE_DRAG = 0.65;

/** Coordinate unit for device node bounds: iOS points, Android dp, or physical pixels under `coordinates: 'px'`. */
export type BoxUnit = 'points' | 'dp' | 'px';

/**
 * Minimum vertical distance for a centring drag, roughly 1.5x platform touch
 * slop (11 to 12 pt on iOS, 8 dp or 21 to 28 px on Android). Shorter drags
 * register as taps or barely move the list while still paying a full pan.
 */
const MIN_CENTRING_MOVE: Readonly<Record<BoxUnit, number>> = { points: 16, dp: 12, px: 32 };

/**
 * Splits a scroll of `distance` of `box` in `direction` into equal drags,
 * each covering at most `MAX_SINGLE_DRAG` of the box.
 */
export function swipeDrags(box: Rect, direction: ScrollDirection, distance: number): Drag[] {
  const count = Math.ceil(distance / MAX_SINGLE_DRAG);
  const drag = dragWithin(box, direction, distance / count);
  return Array.from({ length: count }, () => drag);
}

/**
 * Builds one drag that scrolls `box` in `direction` by `distance`, matching
 * Appium's WebDriverAgent. Scrolling down reveals content below, so the finger
 * moves up. The drag starts `DRAG_START` in from that edge, centred on the
 * cross axis, to stay clear of footers and tab bars.
 */
export function dragWithin(box: Rect, direction: ScrollDirection, distance: number): Drag {
  const vertical = direction === 'up' || direction === 'down';
  const extent = vertical ? box.height : box.width;
  const sign = direction === 'down' || direction === 'right' ? -1 : 1;
  const start = (vertical ? box.y : box.x) + extent * (sign < 0 ? 1 - DRAG_START : DRAG_START);
  const travel = sign * extent * distance;
  return vertical
    ? { x: box.x + box.width / 2, y: start, dx: 0, dy: travel }
    : { x: start, y: box.y + box.height / 2, dx: travel, dy: 0 };
}

/**
 * Returns vertical drags to move `rect` toward the middle of `container`, or
 * an empty list when the node should stay put:
 *
 * - A node already inside its container within 1 pixel stays put. A
 *   pull-to-refresh list treats a drag on its first row as a refresh, and row
 *   bounds can sit a fraction of a pixel past the top edge. A row flush with
 *   an edge that has hidden content past it still counts as clipped because
 *   agent-device clips row bounds to the screen.
 * - A node taller than its container moves only far enough to fill it,
 *   aligning whichever edge is closer.
 *
 * Drags are vertical only because rows in vertical lists are often off-center
 * horizontally, and a sideways drag can trigger a row swipe action. Moves
 * shorter than `MIN_CENTRING_MOVE` for `unit` are skipped, and no move exceeds
 * the container's height.
 */
export function centringDrags(rect: Rect, container: ScrollBox, unit: BoxUnit): Drag[] {
  const top = container.y;
  const bottom = container.y + container.height;
  const end = rect.y + rect.height;
  const cutAbove = rect.y < top - 1 || (container.hiddenAbove && rect.y <= top);
  const cutBelow = end > bottom + 1 || (container.hiddenBelow && end >= bottom);
  if (!cutAbove && !cutBelow) return [];

  const offset = rect.height > container.height
    ? Math.max(rect.y - top, 0) + Math.min(end - bottom, 0)
    : rect.y + rect.height / 2 - (top + container.height / 2);
  const direction = offset > 0 ? 'down' : 'up';
  if (Math.abs(offset) < MIN_CENTRING_MOVE[unit]) return [];
  return swipeDrags(container, direction, Math.min(Math.abs(offset) / container.height, 1));
}

/**
 * The location a device surface reports in a snapshot: the foreground app
 * and the screen shown, `<app> / <screen title>`. A simulator has no address
 * bar, so this is an opaque address the harness shows to the model and the
 * report and anchors trace replay on; it changes exactly when the app or its
 * screen changes. It is deliberately not a URL: no scheme, no colon, so the
 * harness never mistakes it for one and applies an origin policy to it.
 * Undefined when neither the app nor a title is known.
 */
export function screenLocation(app: string | undefined, title: string | undefined): string | undefined {
  const parts = [app, title]
    .map((part) => (part === undefined ? '' : part.replaceAll(/\s+/g, ' ').trim()))
    .filter((part) => part !== '');
  return parts.length === 0 ? undefined : parts.join(' / ');
}

/** The screenshot fields a viewport probe and masking read off agent-device's response. */
export type RawScreenshotResult = Partial<Pick<CaptureScreenshotResult, 'path' | 'width' | 'height' | 'logicalWidth' | 'logicalHeight' | 'pixelDensity' | 'coordinates'>>;

/**
 * The device's logical screen size as its screenshot reports it, in points:
 * the logical dimensions when given, else the pixel dimensions over the
 * density. Undefined when the response carries neither.
 */
export function logicalScreenSize(
  result: RawScreenshotResult,
): ViewportSize | undefined {
  const logical =
    result.logicalWidth !== undefined && result.logicalHeight !== undefined
      ? { width: result.logicalWidth, height: result.logicalHeight }
      : result.width !== undefined && result.height !== undefined && result.pixelDensity !== undefined && result.pixelDensity > 0
        ? { width: result.width / result.pixelDensity, height: result.height / result.pixelDensity }
        : undefined;
  if (logical === undefined || logical.width <= 0 || logical.height <= 0) return undefined;
  return logical;
}

/**
 * The install fields this engine reads off agent-device's response. Its
 * `app` is left out: it echoes the `app` passed in, else the identity, else
 * the build's path, so it cannot tell an id from a file.
 */
export type InstallIdentity = Pick<Awaited<ReturnType<AgentDeviceClient['apps']['install']>>, 'appId' | 'bundleId' | 'package'>;

/**
 * The app an install of `build` opens by: the identity agent-device reported,
 * else the `app` it was installed as. Fails when neither names one, saying
 * to name it with `namedBy`.
 */
export function installedIdentity(result: InstallIdentity, app: string | undefined, build: string, namedBy: string): { app: string; bundleId?: string } {
  const identity = result.bundleId ?? result.package ?? result.appId;
  const opensBy = identity ?? app;
  if (opensBy === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `installed ${build}, but agent-device reported no bundle id or package for it, so nothing can open it: name the app with ${namedBy}`,
      { retryable: false },
    );
  }
  return { app: opensBy, ...(identity === undefined ? {} : { bundleId: identity }) };
}
