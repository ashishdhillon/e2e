/** Fixture configs over one in-memory engine, in the shape `runProject` merges over its defaults. */

import type { Engine } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/index.ts';

/** A config whose one target is `engine`; `extra` overrides the rest. */
export function engineConfig(engine: Engine, extra: Partial<E2EConfig> = {}): Partial<E2EConfig> {
  return { targets: [{ name: 'fake', engine }], ...extra };
}
