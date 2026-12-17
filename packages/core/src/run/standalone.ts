/** Hosts own engine resources. A client can borrow an existing runtime or start a dedicated one. */
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { DebugTrace } from '../internal/debug.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { cancelledError, withAbort, withTimeout } from '../internal/time.ts';
import { availability, HostReservations, resourceBusy, type HostAllocation, type ReserveHost } from './reservations.ts';
import { EngineHost } from './engine-host.ts';
import type { SessionEvent } from '../engine/session.ts';
import { EngineResources } from './provision.ts';
import { processSecrets, registerEngineRedactions } from './secrecy.ts';
import type { SessionHost } from './automation-session.ts';

const standalone = new HostReservations();

export interface StandaloneHostOptions {
  readonly reserveHost?: ReserveHost | undefined;
  readonly overrides?: object | undefined;
  readonly startupSignal?: AbortSignal | undefined;
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly signal: AbortSignal;
  /** A failed startup has no host for the caller to close and collect these errors from. */
  readonly onStartupCleanup?: (error: SerializedError) => void;
  readonly beforeStart?: (signal: AbortSignal, debug: DebugTrace) => Promise<void>;
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly notice?: (target: string, message: string, level?: 'info' | 'warning') => void;
  /** Events from all open handles. Progress notices go to `notice`. */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  readonly debug?: DebugTrace;
}

/** A shared host accepts new sessions until it closes. */
export interface StandaloneHost extends SessionHost {
  close(): Promise<readonly SerializedError[]>;
}

/** Prepare the runtime. Callers close their own sessions before releasing it. */
export async function startHost(options: StandaloneHostOptions): Promise<StandaloneHost> {
  const { config, target } = options;
  registerEngineRedactions([target.engine], config.allSecrets);
  const end = new AbortController();
  const signal = AbortSignal.any([options.signal, end.signal]);
  // A client can cancel startup. Once open, its signal must not interrupt the host's cleanup.
  const cancel = () => end.abort(new InfrastructureError('CANCELLED', 'opening the host was cancelled'));
  options.startupSignal?.addEventListener('abort', cancel, { once: true });
  if (options.startupSignal?.aborted) cancel();
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const engines = new EngineResources();
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let engine: EngineHost | undefined;
  const reserveHost = options.reserveHost ?? standalone.reserve;
  const reservation = reserveHost(target.engine.name, target.name);
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    const settled = () => pending.delete(work);
    void work.then(settled, settled);
  };
  let allocation: HostAllocation | 'abandoned' | undefined;
  const commit = (value: HostAllocation | 'abandoned') => {
    allocation = value;
    reservation.commit(value);
  };
  let tearingDown: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      try { await engine?.dispose(); } catch (cause) { failure(cause); }
      try {
        await engines.close({ timeoutMs: config.cleanupTimeout, onFailure: failure, track });
      } catch (cause) { failure(cause); }
      if (pending.size === 0) return reservation.release();
      // Without committed IDs, refuse new requests until the late work settles.
      if (!allocation) commit('abandoned');
      void Promise.allSettled(pending).then(reservation.release);
    })();
    return tearingDown;
  };
  const cancelled = (): InfrastructureError => new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
  try {
    if (signal.aborted) throw cancelled();
    const held = await availability(reservation, target.engine.name, signal);
    const checkCapacity = (limit: number | undefined) => {
      if (limit !== undefined && held.occupied >= limit) {
        const message = `target "${target.name}" has no free runtime slots (limit ${limit})`;
        if (held.fixed < limit) throw resourceBusy(message);
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', message);
      }
    };
    checkCapacity(held.limit);
    const provisioning = engines.provision(target, 1, {
      runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice,
      reservedResources: held.reservedResources, overrides: options.overrides, services: options.services,
    });
    const { resources, limit } = await withAbort(provisioning, signal, cancelledError).catch(async (cause: unknown) => {
      if (signal.aborted) {
        const settled = provisioning.catch(() => undefined);
        const timeout = () => new InfrastructureError('CLEANUP_TIMEOUT', `provisioning target "${target.name}" did not stop after cancellation`);
        await withTimeout(settled, config.cleanupTimeout, timeout).catch((error: unknown) => {
          // No IDs are known yet. Refuse further acquisitions until late leases have been released.
          commit('abandoned');
          failure(error);
          void settled.then(teardown);
        });
      }
      throw cause;
    });
    checkCapacity(limit);
    commit({ reservedResources: engines.reservedResources(target.engine.name), limit });
    if (signal.aborted) throw cancelled();
    await options.beforeStart?.(signal, debug);
    if (signal.aborted) throw cancelled();
    const resource = resources?.[0];
    engine = new EngineHost({
      config, target, headed: options.headed, reserveHost, overrides: options.overrides, services: options.services,
      ...(resource === undefined ? {} : { resource }),
      interruptSignal: signal, debug, track,
      onEvent: (event) => {
        if (event.type === 'notice') notice(target.name, event.message);
        else options.onEvent?.(event);
      },
    });
    await engine.start();
    if (signal.aborted) throw cancelled();
  } catch (cause) {
    end.abort();
    if (allocation !== 'abandoned') await teardown();
    for (const error of errors) {
      if (options.onStartupCleanup) options.onStartupCleanup(error);
      else notice(target.name, error.message);
    }
    throw cause;
  } finally {
    options.startupSignal?.removeEventListener('abort', cancel);
  }
  return {
    config, target, runId, engine, signal, services: options.services ?? {},
    onLaunchCleanup: (error) => errors.push(error),
    close: async () => {
      end.abort();
      await teardown();
      return errors;
    },
  };
}
