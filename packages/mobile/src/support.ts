/** Shared helpers for the agent-device engine: error constructors, filenames, PNG headers, gestures, the screen location and size. */

import type { CaptureScreenshotResult, PressOptions } from 'agent-device';
import { EngineError, isTimeoutReason, withTimeout, type Momentum, type ScrollDirection, type ViewportSize } from '@e2e-dev/core/engine';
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
   * it is refused unsent. An input that does not answer in time may have
   * landed, so it is `ACTION_MAY_HAVE_COMMITTED` and the runner never repeats it.
   */
  send<T>(dispatch: (signal: AbortSignal) => Promise<T>, holdMs = 0, kind: 'input' | 'swipe' = 'input'): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    if (holdMs >= remaining) {
      return Promise.reject(
        new EngineError(
          'NOT_ACTIONABLE',
          `${this.label} holds for ${holdMs} ms, but only ${Math.floor(remaining)} ms of its timeout are left; raise the timeout or shorten the hold`,
          { retryable: false },
        ),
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

/**
 * The finger gesture that scrolls one rect's content in `direction`. Scrolling
 * down reveals what is below, so the finger travels up; the travel is a share
 * of the rect's extent scaled by momentum, and never leaves the rect. The
 * root scroll sends no share (agent-device's default, see `perform`); these
 * are for a gesture inside one control, and deterministic tests step through
 * a list with `slow`, a quarter of the box, shorter than any row, so every
 * row lands fully on screen at some stop. At three quarters the mobile
 * benchmark's scenario list dragged rows past.
 */
export function swipeWithin(
  rect: Rect,
  direction: ScrollDirection,
  momentum: Momentum | undefined,
): { from: Point; to: Point } {
  const ratio = momentum === 'fast' ? 0.8 : momentum === 'slow' ? 0.25 : 0.5;
  const centre = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const dx = (rect.width * ratio) / 2;
  const dy = (rect.height * ratio) / 2;
  switch (direction) {
    case 'down':
      return { from: { x: centre.x, y: centre.y + dy }, to: { x: centre.x, y: centre.y - dy } };
    case 'up':
      return { from: { x: centre.x, y: centre.y - dy }, to: { x: centre.x, y: centre.y + dy } };
    case 'right':
      return { from: { x: centre.x + dx, y: centre.y }, to: { x: centre.x - dx, y: centre.y } };
    case 'left':
      return { from: { x: centre.x - dx, y: centre.y }, to: { x: centre.x + dx, y: centre.y } };
  }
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
