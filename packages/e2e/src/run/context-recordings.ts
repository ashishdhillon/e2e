/** One replay cache per context. All use the same report's step indexes for verification. */

import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import type { NormalizedBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';

/** What keys the attempt's recordings: `createAgentCacheContext`'s options, but for the context's name. */
type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

export class ContextRecordings {
  private readonly held: AgentCacheContext[] = [];

  constructor(private readonly identity: AttemptCacheIdentity) {}

  /** A cross-target client keeps the destination visible, with the parent in its cache key. */
  cache(key?: string, destination?: ResolvedTarget, overrides?: object, baseUrl?: NormalizedBaseUrl): AgentCacheContext | undefined {
    const parent = this.identity.target;
    const resolved = destination ? replayIdentity(destination, overrides, baseUrl) : parent;
    const target = resolved.targetId === parent.targetId ? resolved : {
      ...resolved,
      appIdentity: canonicalDigest({
        parent: { targetId: parent.targetId, appIdentity: parent.appIdentity },
        destination: resolved.appIdentity,
      }),
    };
    const cache = createAgentCacheContext({ ...this.identity, target, actor: key });
    if (cache !== undefined) this.held.push(cache);
    return cache;
  }

  /**
   * Settles what every context's agent steps recorded, by how the attempt
   * ended. Returns what became of each recording, by its step's index. Call it once the contexts are closed; `settlement` is
   * undefined for an interrupted attempt.
   */
  async settle(settlement: AttemptSettlement | undefined): Promise<ReadonlyMap<number, CacheWrite>> {
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    return writes;
  }
}
