import { processAttempt } from '../expect/attempt.ts';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { onBun } from '../internal/runtime.ts';
import { processSuiteHook } from '../internal/test-timeout.ts';

/** Public runner copies in isolated realms share one suite owner per process. */
const suiteOwner = realmSlot<object>('e2e.public-runner.owners.v2');

/**
 * Refuses e2e/runner on Bun: a run there keeps its config's secret
 * references and output apart by async context, which Bun does not carry
 * into a module's top level (`config/bun-loader.ts`).
 */
export function refuseBun(): void {
  if (onBun) throw new InfrastructureError('NODE_UNSUPPORTED', 'e2e/runner needs Node.js: on Bun, run tests with the e2e CLI');
}

/** Reserves the process before a suite can change registries or claim output. */
export function reserveSuiteRun(): () => void {
  refuseBun();
  if (suiteOwner.get(globalThis) !== undefined) throw new ConfigurationError('RUNNER_BUSY', 'a public run is already in progress; await it before starting another');
  // The process's attempt, even to a standalone MCP session's run_code: the suite would share its registries and output.
  if (processAttempt() !== undefined) throw new ConfigurationError('RUNNER_BUSY', 'an attempt is still running; await it before starting a suite');
  // No attempt is published while a suite hook or a worker fixture's teardown runs, and a nested test's test.setTimeout() would reach that hook.
  if (processSuiteHook() !== undefined) throw new ConfigurationError('RUNNER_BUSY', 'a suite hook is still running; await it before starting a suite');
  const owner = {};
  suiteOwner.set(globalThis, owner);
  return () => { if (suiteOwner.get(globalThis) === owner) suiteOwner.delete(globalThis); };
}
