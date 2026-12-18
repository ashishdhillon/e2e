/** The services `e2e mcp` sessions share, each with its place in the order sessions started them. */

import { SharedProcesses } from '../run/process-pool.ts';
import type { RunServices } from '../run/services.ts';

/** A service in the pool, with `order`, its place among the services that sessions started. */
export type PooledService = RunServices & { readonly order: number };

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
  acquire(key: string, start: (signal: AbortSignal) => Promise<PooledService>, signal: AbortSignal): Promise<PooledService> {
    return this.shared.acquire(key, start, signal);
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
