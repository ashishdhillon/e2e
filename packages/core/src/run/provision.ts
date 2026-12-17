/** Provision engine resources for one or more runtimes. */
import type { ResolvedTarget } from '../config/resolve.ts';
import { EngineError } from '../engine/contract.ts';
import type { EngineDisposable } from '../engine/index.ts';
import { ConfigurationError, InfrastructureError, translateProvisioningError } from '../internal/errors.ts';
import { Deadline, MAX_TIMER_MS } from '../internal/time.ts';

export interface ProvisionScope {
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly runId: string;
  /** The config's directory, where an engine resolves a relative option (a build path). */
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  /** Whether the run asked for a visible surface, so a hook provisions for the browser it will launch. */
  readonly headed: boolean;
  /** IDs the caller already holds on this engine when starting a guest runtime. */
  readonly reservedResources?: readonly string[] | undefined;
  readonly overrides?: object | undefined;
  /** Where a hook's progress lines go, under the target they concern. */
  readonly notice: (targetName: string, line: string) => void;
}

/** What one target's `provision` reserved, and the most runtimes it allows. */
export interface ProvisionedResources {
  readonly resources?: readonly unknown[];
  readonly limit?: number;
}

export interface ReleaseScope {
  /** The cleanup budget every prepared target shares. */
  readonly timeoutMs: number;
  /** Takes every failure; none skips another target's release. */
  readonly onFailure: (cause: unknown) => void;
  /** Keep the resource reserved while a timed-out disposer is still running. */
  readonly track?: (work: Promise<unknown>) => void;
}

/** What `Engine.provision` provisioned for one target, kept until the run ends. */
interface Reservation extends EngineDisposable {
  readonly target: ResolvedTarget;
}

/**
 * The provision/dispose pairing of a run or a standalone attempt, in one place:
 * every target whose `provision` returned a `dispose` gets it called, whatever
 * happened in between. A `provision` that throws part-way rolls back its own
 * partial leases. Both entry points hold one of these instead of re-deriving
 * the protocol.
 */
export class EngineResources {
  private readonly reservations: Reservation[] = [];
  private readonly idsByEngine = new Map<string, readonly string[]>();

  /** IDs provisioned here across all targets that use this engine. */
  reservedResources(engineName: string): readonly string[] {
    return this.idsByEngine.get(engineName) ?? [];
  }

  /** Reserve resources, retaining cleanup even when a returned resource is invalid. */
  async provision(target: ResolvedTarget, demand: number, scope: ProvisionScope): Promise<ProvisionedResources> {
    const engine = target.engine;
    if (engine.provision === undefined) return {};
    const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
    try {
      const reservedResources = [...(scope.reservedResources ?? []), ...this.reservedResources(engine.name)];
      const result = await engine.provision({
        runId: scope.runId,
        services: scope.services,
        targetName: target.name,
        projectRoot: scope.projectRoot,
        headed: scope.headed,
        ...(reservedResources.length === 0 ? {} : { reservedResources }),
        ...(scope.overrides === undefined ? {} : { overrides: scope.overrides }),
        demand,
        signal: scope.signal,
        onEvent: (event) => scope.notice(target.name, event.message),
      });
      if (result === undefined) return {};
      const invalid = (message: string) => new EngineError('ENGINE_FAILURE', message, { retryable: false });
      if (typeof result !== 'object' || result === null) throw invalid('provision() must return { resources?, reservedResources?, limit?, dispose? }');

      // Register cleanup before reading the allocation. Even a malformed result can hold live leases.
      const { dispose } = result;
      if (dispose !== undefined) {
        if (typeof dispose !== 'function') throw invalid('provision() dispose must be a function');
        this.reservations.push({ target, dispose: dispose.bind(result) });
      }
      const unknown = Object.keys(result).find((key) => key !== 'resources' && key !== 'reservedResources' && key !== 'limit' && key !== 'dispose');
      if (unknown !== undefined) throw invalid(`provision() returned unknown field "${unknown}". Return reservations in resources`);
      const { resources, limit, reservedResources: reserved } = result;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw invalid('provision() limit must be a non-negative integer');
      if (resources !== undefined && !Array.isArray(resources)) throw invalid('provision() resources must be an array');
      if (resources?.length === 0 && demand > 0 && limit !== 0) throw invalid('provision() returned no resources to prepare a runtime with');
      if (reserved !== undefined) {
        const ids = Array.isArray(reserved) ? [...reserved] : undefined;
        if (ids === undefined || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
          throw invalid('provision() reservedResources must be an array of non-empty strings');
        }
        const prior = this.reservedResources(engine.name);
        if (ids.some((id) => prior.includes(id) || scope.reservedResources?.includes(id))) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${target.name}" requested a resource that is already reserved by engine ${engine.name}`);
        }
        this.idsByEngine.set(engine.name, [...prior, ...ids]);
      }
      return { ...(resources === undefined ? {} : { resources }), ...(limit === undefined ? {} : { limit }) };
    } catch (cause) {
      throw translateProvisioningError(cause, label);
    }
  }

  /**
   * Disposes what every prepared target provisioned, all at once under one
   * cleanup deadline: releases are independent, and a run should not wait
   * one budget per target. Each is never cancelled by an interrupt; its
   * signal aborts at the deadline, and one that ignores it is abandoned with
   * `CLEANUP_TIMEOUT` shortly after.
   */
  async close(scope: ReleaseScope): Promise<void> {
    const deadline = new Deadline(scope.timeoutMs);
    this.idsByEngine.clear();
    await Promise.all(
      this.reservations.splice(0).map(async ({ target, dispose }) => {
        const label = `releasing what engine ${target.engine.name} prepared for target "${target.name}"`;
        try {
          const timeoutMs = deadline.remaining();
          await closeWithin(timeoutMs, label, (signal) => dispose({ signal, timeoutMs }), scope.track);
        } catch (cause) {
          scope.onFailure(translateProvisioningError(cause, ` while ${label}`));
        }
      }),
    );
  }
}

/** How long a `dispose` whose signal aborted at the deadline gets to settle with its own failure. */
const CLOSE_GRACE_MS = 100;

/**
 * Runs `run` with a signal that aborts after `timeoutMs`, or as soon as
 * `run` rejects so work it started beside the failure stops. A `run` that
 * settles on the abort reports its own failure (the leases still pending,
 * say); one that ignores it is abandoned with `CLEANUP_TIMEOUT` once
 * `CLOSE_GRACE_MS` more have passed.
 */
async function closeWithin(
  timeoutMs: number, label: string, run: (signal: AbortSignal) => Promise<void>, track: ReleaseScope['track'],
): Promise<void> {
  const budget = new AbortController();
  // A `then`, so a `run` that throws before its first await is a rejection like any other.
  const running = Promise.resolve().then(() => run(budget.signal));
  track?.(running);
  running.catch(() => budget.abort());
  if (timeoutMs === Number.POSITIVE_INFINITY) return running;
  const timedOut = (): InfrastructureError => new InfrastructureError('CLEANUP_TIMEOUT', `${label} timed out`);
  let timer: NodeJS.Timeout | undefined;
  const abandoned = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The reason a cooperative `run` rethrows (`signal.throwIfAborted()`), so it reports the timeout too.
      budget.abort(timedOut());
      timer = setTimeout(() => reject(timedOut()), CLOSE_GRACE_MS);
    }, Math.min(timeoutMs, MAX_TIMER_MS));
  });
  try {
    await Promise.race([running, abandoned]);
  } finally {
    clearTimeout(timer);
    // Abandoned when the grace ran out: its late failure is nobody's to report.
    running.catch(() => undefined);
  }
}
