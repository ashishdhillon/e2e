/** The services `e2e mcp` sessions share, each with its place in the order sessions started them. */

import { SharedProcesses } from '../run/process-pool.ts';
import type { RunServices } from '../run/services.ts';

/** A service in the pool, with `order` and an `onExit` hook for dependent services. */
export type PooledService = RunServices & {
  readonly order: number;
  /** Runs `notify` if this service exits unexpectedly; returns an unsubscribe function. */
  readonly onExit: (notify: () => void) => () => void;
};

export class ServicePool {
  /**
   * Sessions on the same config file share each of its services, keyed by
   * the file's absolute path and the service's name. The first session that
   * needs a service starts it, and the last one holding it stops it. An open
   * cancelled while a service starts waits for that service to stop, so the
   * services it already holds stop after it.
   */
  private readonly shared = new SharedProcesses<PooledService>({ waitForAbandonedStart: true });
  private started = 0;

  /** Joins the service `key` names, or starts it with `start` once a stop of it still running has finished. */
  acquire(
    key: string,
    start: (signal: AbortSignal, exited: () => void) => Promise<Omit<PooledService, 'onExit'>>,
    signal: AbortSignal,
  ): Promise<PooledService> {
    return this.shared.acquire(
      key,
      async (scope, exited) => {
        const listeners = new Set<() => void>();
        let evicted = false;
        const onUnexpectedExit = (): void => {
          if (evicted) return;
          evicted = true;
          exited();
          for (const notify of listeners) notify();
          listeners.clear();
        };
        const started = await start(scope, onUnexpectedExit);
        return {
          ...started,
          onExit: (notify) => {
            if (evicted) {
              notify();
              return () => undefined;
            }
            listeners.add(notify);
            return () => {
              listeners.delete(notify);
            };
          },
        };
      },
      signal,
    );
  }

  /**
   * The place in the start order of a service whose own start begins now,
   * after the services it needs are held, so a service that is slow to
   * start keeps its place.
   */
  nextOrder(): number {
    this.started += 1;

    return this.started;
  }

  /**
   * Resolves once every stop still running, and every abandoned start's
   * cleanup, has finished, including ones that begin while it waits.
   */
  drained(): Promise<void> {
    return this.shared.drained();
  }
}
