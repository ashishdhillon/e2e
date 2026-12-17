/** The running attempt, published for expectations that have no fixture to hang off. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { InfrastructureError, type TestError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import type { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import type { PassOptions } from '@e2e-dev/core/lib/types';
import type { TimeoutChange, TimeoutUpdate } from '../internal/test-timeout.ts';
import type { SoftFailures } from './soft.ts';

export interface PublishedAttempt {
  readonly attemptId: string;
  /** Setup tests owe their sessions and may not skip themselves. */
  readonly testKind: 'test' | 'setup';
  /** The config default for a poll's `timeout`. */
  readonly assertionTimeout: number;
  /** Config defaults for `toPass`. */
  readonly toPass: Readonly<Required<PassOptions>>;
  /** Callback for the last failed assertion when the phase timeout is the primary error. */
  readonly recordSecondaryError: (error: TestError) => void;
  /** Read at call time: the running phase's signal and deadline. */
  readonly budget: AttemptBudget;
  /** Where `expect.soft` keeps its failures until the body settles. */
  readonly soft: SoftFailures;
  /** Marks the attempt expected to fail (`test.fail`); absent where no mark is allowed. */
  readonly expectFailure?: (reason: string) => void;
  /**
   * Gives the attempt the test timeout `update` makes of the one in force,
   * counted from its start (`test.setTimeout`, `test.slow`), and says what
   * it did; core words any refusal. Absent when the running phase cannot
   * change the timeout.
   */
  readonly setTimeout?: (update: TimeoutUpdate) => TimeoutChange;
  /** Runs `body` as one named step of the attempt (`test.step`); absent where the attempt runs no e2e test. */
  readonly step?: <T>(title: string, body: () => T | Promise<T>) => Promise<T>;
}

/**
 * `globalThis` hosts the slot: test modules load in isolated module realms
 * and share nothing but globals with the runner, and `expect.poll` has no
 * fixture argument to carry the attempt on, nor has `expect.soft`. One attempt runs at a time per
 * process (the in-process runner is capped at one worker, a child worker
 * runs one unit at a time), so a single slot names it unambiguously.
 * `publishAttempt` refuses a second live attempt rather than trusting that.
 * An `e2e mcp` session publishes only while the test it runs has its turn,
 * one at a time per process (`run/standalone-test.ts`); another session's
 * code runs beside that turn, outside the attempt (`outsideAttempt`).
 */
const slot = realmSlot<PublishedAttempt>('e2e.attempt.v1');

/**
 * Async work that belongs to no attempt, whichever one the process has
 * published: `true` from `outsideAttempt`, `false` again where the runner
 * runs a test or hook of its own inside it (`insideAttempt`). Shared like
 * `slot`, across package copies.
 */
const outsideSlot = realmSlot<AsyncLocalStorage<boolean>>('e2e.attempt-outside.v1');

/** The storage every copy of this package in the process reads. */
function outside(): AsyncLocalStorage<boolean> {
  const shared = outsideSlot.get(globalThis);
  if (shared !== undefined) return shared;
  const local = new AsyncLocalStorage<boolean>();
  outsideSlot.set(globalThis, local);
  return local;
}

/**
 * Runs `run`, and all async work it starts, outside any published attempt
 * or suite hook: a standalone `e2e mcp` session's `run_code` while another
 * session's test or hook has its turn. Its polls, `toPass`, and
 * `expect.soft` then neither take that test's deadline and cancellation nor
 * record their failures on it.
 */
export function outsideAttempt<T>(run: () => T): T {
  return outside().run(true, run);
}

/**
 * Runs `run`, and all async work it starts, on the attempt or suite hook the
 * runner publishes for it, whatever `outsideAttempt` the caller inherited: a
 * suite that a standalone session's `run_code` starts runs its tests in that
 * code's async context, and each of them is the runner's own all the same.
 */
export function insideAttempt<T>(run: () => T): T {
  return isOutsideAttempt() ? outside().run(false, run) : run();
}

/** Whether the calling async context runs outside the process's attempt and suite hook (`outsideAttempt`). */
export function isOutsideAttempt(): boolean {
  return outsideSlot.get(globalThis)?.getStore() === true;
}

/** Names the attempt until `until` fires; a stale clear never removes a newer attempt. */
export function publishAttempt(context: PublishedAttempt, until: AbortSignal): void {
  const current = slot.get(globalThis);
  if (current !== undefined) {
    throw new InfrastructureError(
      'WORKER_PROTOCOL',
      `attempt ${context.attemptId} started while attempt ${current.attemptId} was still running`,
    );
  }
  if (until.aborted) return;
  slot.set(globalThis, context);
  until.addEventListener(
    'abort',
    () => {
      if (slot.get(globalThis) === context) slot.delete(globalThis);
    },
    { once: true },
  );
}

/** The attempt a poll runs inside, or undefined in a standalone script or `outsideAttempt`. */
export function currentAttempt(): PublishedAttempt | undefined {
  if (isOutsideAttempt()) return undefined;
  return slot.get(globalThis);
}

/**
 * The attempt the process has published, even to code `outsideAttempt`
 * runs: what process-wide state, such as a suite run's registries, must
 * wait for whoever calls.
 */
export function processAttempt(): PublishedAttempt | undefined {
  return slot.get(globalThis);
}
