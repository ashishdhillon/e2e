/**
 * In-process `UnitRunner`, used when the config cannot cross a process
 * boundary — a supplied `rawConfig` may hold live engine handles and
 * closures. Execution still goes through the scheduler and the same
 * `TargetWorker` core; only the transport and module loading differ, and the
 * scheduler is capped at one worker so nothing overlaps in this process.
 */

import type { ModuleRegistration } from '../collect/registry.ts';
import type { Selection } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, ConfigurationError, serializeError } from '@e2e-dev/core/lib/internal/errors';
import type { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import type { InMemoryAttempts } from './execute.ts';
import type { SessionStore } from './sessions.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from './unit-runner.ts';
import { copyServiceValues, type RunServices } from './services.ts';
import type { MainToWorker } from './worker/protocol.ts';
import type { ChildProcessSpawnOptions } from './worker/handle.ts';
import { TargetWorker, type TargetWorkerDeps } from './worker/session.ts';

export interface InProcessRunnerOptions extends Pick<ChildProcessSpawnOptions,
  'runId' | 'artifactsRoot' | 'rerunDir' | 'headed' | 'holdSteps' | 'reserveHost' | 'resourceFor'> {
  readonly config: ResolvedConfig;
  readonly selection: Selection;
  /**
   * The tests supplied in memory (`RunOptions.tests`). There is no file to
   * re-import, so the unit of their virtual file adopts this registration as
   * its realm; it is one unit with no retries, so nothing asks for a second
   * realm of it. The units of real files, a setup test the in-memory tests
   * need, import their file as always. Their attempts run as described by
   * `InMemoryAttempts`.
   */
  readonly inMemory?: (InMemoryAttempts & { readonly registration: ModuleRegistration }) | undefined;
  readonly sessionStore: SessionStore;
  readonly debug: DebugTrace;
  /** The started services a target sees. Each worker receives a copy of their values, the same as a worker process. */
  readonly servicesFor: (targetName: string) => Pick<RunServices, 'wire' | 'call'>;
}

class InProcessRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private readonly worker: TargetWorker;
  private readonly finish: () => void;
  private exited = false;
  private closing = false;
  /**
   * Set by a fatal error: the worker is dead to the scheduler from then on,
   * as a crashed process would be, so nothing it reports about its unit
   * while it winds down counts, and the unit's results are synthesized when
   * it exits. Unlike a dead process it still disposes its engine, so the
   * failures during fixture teardown and engine disposal are still reported.
   */
  private crashed = false;
  /** Takes what this process failed to catch while the runner lives; see `catchStrays`. */
  private readonly onRejection = (cause: unknown): void => {
    if (isAbandonedRejection(cause)) return;
    if (!this.worker.strayRejection(cause)) this.fail(cause);
  };
  private readonly onException = (cause: unknown): void => this.fail(cause);

  constructor(
    private readonly targetName: string,
    private readonly workerSlot: number,
    private readonly events: UnitRunnerEvents,
    private readonly options: InProcessRunnerOptions,
  ) {
    let finish = (): void => undefined;
    this.exit = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.finish = finish;
    this.worker = new TargetWorker(
      {
        emit: (message) => {
          if (this.exited || (this.crashed && message.type !== 'cleanup-error' && message.type !== 'shutdown-done')) return;
          this.events.onMessage(message);
        },
        fatal: (cause) => this.fail(cause),
        finished: () => this.end('shut down'),
      },
      () => this.bootstrap(),
    );
    this.catchStrays();
    this.worker.start();
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    if (this.exited) return;
    // A unit dispatched while a fatal error is closing the worker would run
    // after its exit; everything else still lands, and shutdown is idempotent.
    if (this.closing && message.type === 'run-unit') return;
    // There is no process to take an abandoned unit down with it, so a forced
    // teardown here is the graceful one: dispose once the unit — whose
    // harness calls the interrupt already aborted — has wound down.
    if (message.type === 'terminate') {
      this.close();
      return;
    }
    this.worker.handle(message);
  }

  /**
   * There is no process to signal, so an in-process worker cannot be forced to
   * stop mid-test: the best available equivalent is to stop accepting units and
   * wind down after the current one. `exit` therefore always means "this
   * worker's work has actually stopped", which the scheduler relies on when
   * draining and when synthesizing results for a lost unit.
   */
  kill(): void {
    this.close();
  }

  /**
   * Catches what a test leaves uncaught the way a worker process does
   * (`worker/entry.ts`): a rejection nobody handled is charged to the attempt
   * in flight, or recorded against the last test that finished, and is
   * otherwise fatal to this worker, as an uncaught exception is (see
   * `fail`). The
   * listeners live exactly as long as the runner, so a host process keeps its
   * own handling before and after the run. The scheduler keeps at most one
   * in-process runner alive at a time, so nothing is charged twice.
   */
  private catchStrays(): void {
    process.on('unhandledRejection', this.onRejection);
    process.on('uncaughtException', this.onException);
  }

  /**
   * Reports an unrecoverable failure and ends the worker the way a process
   * dies: its unit is interrupted and nothing more it reports is passed on,
   * so on exit the scheduler fails the test in flight with `WORKER_CRASH`
   * and skips the unit's others, as it does for a worker process.
   */
  private fail(cause: unknown): void {
    if (this.exited || this.crashed) return;
    this.events.onMessage({ type: 'fatal', error: serializeError(classifyError(cause)) });
    this.crashed = true;
    this.worker.handle({ type: 'interrupt' });
    this.close();
  }

  /** Stops accepting work and asks the queue to wind down. */
  private close(): void {
    if (this.exited) return;
    this.closing = true;
    this.worker.handle({ type: 'shutdown' });
  }

  private end(detail: string): void {
    if (this.exited) return;
    this.exited = true;
    process.off('unhandledRejection', this.onRejection);
    process.off('uncaughtException', this.onException);
    this.events.onExit(detail);
    this.finish();
  }

  private async bootstrap(): Promise<TargetWorkerDeps> {
    const { config } = this.options;
    const target = config.targets.find((candidate) => candidate.name === this.targetName);
    if (target === undefined) {
      throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${this.targetName}"`);
    }
    const selected = this.options.selection.perTarget.find((entry) => entry.target.name === target.name);
    const tests = new Map(selected?.pairs.map(({ test }) => [test.id, test]));
    const { inMemory } = this.options;
    const services = this.options.servicesFor(target.name);
    return {
      config,
      target,
      sessionStore: this.options.sessionStore,
      runId: this.options.runId,
      artifactsRoot: this.options.artifactsRoot,
      rerunDir: this.options.rerunDir,
      headed: this.options.headed,
      workerSlot: this.workerSlot,
      resource: this.options.resourceFor(this.targetName, this.workerSlot),
      reserveHost: this.options.reserveHost,
      isolated: false,
      debug: this.options.debug,
      holdSteps: this.options.holdSteps,
      inMemory,
      services: copyServiceValues(services.wire, services.call),
      servicesForTarget: (targetName: string) => {
        const dest = this.options.servicesFor(targetName);
        return copyServiceValues(dest.wire, dest.call);
      },
      loadTests: async (unit, reusable) => ({
        tests, registration: inMemory?.file === unit.file ? inMemory.registration : reusable,
      }),
    };
  }
}

/** Creates the spawn factory the scheduler uses for in-process execution. */
export function inProcessSpawner(options: InProcessRunnerOptions): SpawnUnitRunner {
  return (targetName, workerSlot, events) => new InProcessRunner(targetName, workerSlot, events, options);
}
