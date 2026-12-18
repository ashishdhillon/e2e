/** Helpers for building and validating engine swipe actions. */

import type { ScrollDirection, SwipeAction } from '../engine/contract.ts';
import { asEngineError, TestError } from './errors.ts';
import { isInputBudgetTimeout, isOperationTimeout } from './time.ts';

/** Default swipe options: half the container and a 400 ms touch drag, matching Maestro's default. */
export const SWIPE = { distance: 0.5, durationMs: 400 } as const;

const DIRECTIONS: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right']);

/**
 * Builds a validated `SwipeAction`, filling unset `distance` and `duration`
 * fields from `defaults`. Throws `INVALID_ARGUMENT` naming `api` when any
 * field is out of range.
 */
export function swipeAction(
  api: string,
  direction: ScrollDirection,
  options: { readonly distance?: number; readonly duration?: number } | undefined,
  defaults: { readonly distance: number; readonly durationMs: number },
): SwipeAction {
  if (typeof direction !== 'string' || !DIRECTIONS.has(direction)) {
    throw new TestError('INVALID_ARGUMENT', `${api} direction must be 'up', 'down', 'left', or 'right', got ${String(direction)}`);
  }

  const distance = options?.distance === undefined ? defaults.distance : options.distance;
  if (typeof distance !== 'number' || !(distance > 0 && distance <= 1)) {
    throw new TestError('INVALID_ARGUMENT', `${api} distance must be a number above 0 and at most 1, got ${String(distance)}`);
  }

  return {
    kind: 'swipe',
    direction,
    distance,
    durationMs: validateSwipeDuration(api, options?.duration) ?? defaults.durationMs,
  };
}

/** Validates a swipe `duration` from 16 to 10000 ms, or returns undefined when unset. */
export function validateSwipeDuration(api: string, duration: number | undefined): number | undefined {
  if (duration === undefined) return undefined;
  if (!Number.isInteger(duration) || duration < 16 || duration > 10_000) {
    throw new TestError('INVALID_ARGUMENT', `${api} duration must be an integer from 16 through 10000, got ${String(duration)}`);
  }
  return duration;
}

/**
 * Cap on the best-effort `scrollIntoView` at the end of a search. Ten seconds
 * leaves room for a device to wait out a transition, confirm the screen has
 * stopped moving, run one or two 800 ms drags, and settle.
 */
export const SCROLL_INTO_VIEW_LIMIT_MS = 10_000;

/**
 * Reports whether `scrollIntoView` failed for a soft reason, so the search
 * should re-check visibility instead of failing: either its budget ran out or
 * the engine rejected it as `NOT_ACTIONABLE`, such as on a moving node.
 */
export function scrollIntoViewGaveUp(cause: unknown): boolean {
  return isOperationTimeout(cause) || isInputBudgetTimeout(cause) || asEngineError(cause)?.code === 'NOT_ACTIONABLE';
}
