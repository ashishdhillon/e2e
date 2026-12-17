import { launch, prepare } from '@e2e-dev/core';
import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineDisposeOptions, type EngineProvisionOptions } from '@e2e-dev/core/lib/engine/index';
import type { ResolvedTarget } from '../../src/config/project.ts';
import { EngineResources } from '@e2e-dev/core/lib/run/provision';
import { web, type BrowserProvider } from '@e2e-dev/web/engine';
import { provisionResources } from '../../src/run/resources.ts';
import { gate } from '../helpers/gate.ts';
import { idleStart } from '../helpers/fake-engine.ts';

/** A target whose engine's `provision` hands over `workers`, and records whether its `dispose` ran. */
function targetPreparing(workers: readonly unknown[], disposed: string[], reservedResources?: readonly string[]): ResolvedTarget {
  const engine = defineEngine({
    name: 'fake',
    version: '1.0.0',
    platform: 'fake',
    start: idleStart,
    provision: async () => ({ resources: workers, reservedResources, dispose: async () => void disposed.push('fake') }),
  });
  // The hook reads the target's name and engine alone.
  return { name: 'web', engine } as unknown as ResolvedTarget;
}

/** A target whose engine's `provision` hands over one worker, with a disposal callback. */
function targetDisposing(dispose: (options: EngineDisposeOptions) => Promise<void>): ResolvedTarget {
  const engine = defineEngine({ name: 'leasing', version: '1.0.0', platform: 'fake', start: idleStart, provision: async () => ({ resources: [{}], dispose }) });
  return { name: 'web', engine } as unknown as ResolvedTarget;
}

/** A hole at index 1, which `forEach` never visits and JSON writes as `null`. */
function sparse(first: unknown): unknown[] {
  const entries = [first];
  entries.length = 2;
  return entries;
}

const scope = { runId: 'run', projectRoot: '/tmp/project', signal: new AbortController().signal, headed: false, notice: () => undefined };

describe('EngineResources.provision', () => {
  it('passes prior IDs for the same engine alongside caller reservations and overrides', async () => {
    const engines = new EngineResources();
    const target = targetPreparing([], []);
    const calls: EngineProvisionOptions[] = [];
    const ids = ['first'];
    const engine = {
      ...target.engine,
      provision: async (options: EngineProvisionOptions) => {
        calls.push(options);
        return { reservedResources: ids };
      },
    };
    await provisionResources(engines, { ...target, engine }, 1, scope);
    ids[0] = 'other';
    await provisionResources(engines, { ...target, engine: { ...engine, name: 'other' } }, 1, scope);
    ids[0] = 'second';
    const overrides = { device: 'chosen' };
    await provisionResources(engines, { ...target, name: 'second', engine }, 1, { ...scope, reservedResources: ['parent'], overrides });
    expect(calls.map((call) => call.reservedResources)).toEqual([undefined, undefined, ['parent', 'first']]);
    expect(calls[2]?.overrides).toBe(overrides);
    expect(engines.reservedResources('fake')).toEqual(['first', 'second']);
    expect(engines.reservedResources('other')).toEqual(['other']);
    await engines.close({ timeoutMs: 500, onFailure: (cause) => { throw cause; } });
    expect(engines.reservedResources('fake')).toEqual([]);
  });

  it.each([
    ['a non-array', 'device'],
    ['an empty ID', ['']],
    ['a non-string ID', ['device', 3]],
    ['a hole', sparse('device')],
  ] as const)('rejects %s in reservedResources and still closes the allocation', async (_label, value) => {
    const engines = new EngineResources();
    const disposed: string[] = [];
    await expect(engines.provision(targetPreparing([{}], disposed, value as readonly string[]), 1, scope)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('reservedResources'),
    });
    expect(engines.reservedResources('fake')).toEqual([]);
    await engines.close({ timeoutMs: 500, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });

  it('rejects overlapping scheduled targets and releases both allocations', async () => {
    const engines = new EngineResources();
    const disposed: string[] = [];
    const target = targetPreparing([{}], disposed, ['desktop']);
    await provisionResources(engines, target, 1, scope);
    await expect(provisionResources(engines, { ...target, name: 'other' }, 1, scope)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('already reserved'),
    });
    await engines.close({ timeoutMs: 500, onFailure: (cause) => { throw cause; } });
    expect(disposed).toHaveLength(2);
  });

  it('applies the limit provision returns and respects a smaller allocation', async () => {
    const target = targetPreparing([{ device: 'A' }], []);
    const { engine } = target;
    const calls: number[] = [];
    const limited = { ...target, engine: {
      ...engine,
      provision: async (options: Parameters<NonNullable<typeof engine.provision>>[0]) => {
        calls.push(options.demand);
        return { ...await engine.provision!(options), limit: 2 };
      },
    } };
    const engines = new EngineResources();
    await expect(provisionResources(engines, limited, 4, scope)).resolves.toEqual({ workers: 1, limit: 2, resources: [{ device: 'A' }] });
    expect(calls).toEqual([4]);
    await engines.close({ timeoutMs: 500, onFailure: (cause) => { throw cause; } });
  });

  it('caps a desktop without reservations', async () => {
    const target = targetPreparing([], []);
    const engine = defineEngine({ name: 'desktop', version: '1', platform: 'desktop', provision: async () => ({ limit: 1 }) });
    await expect(provisionResources(new EngineResources(), { ...target, engine }, 5, scope)).resolves.toEqual({ workers: 1, limit: 1, resources: undefined });
  });

  it.each([0, -1, 1.5, NaN])('refuses limit %s and still closes what provision returned', async (limit) => {
    const target = targetPreparing([], []);
    let closed = false;
    const engine = { ...target.engine, provision: async () => ({ limit, dispose: async () => { closed = true; } }) };
    const engines = new EngineResources();
    await expect(provisionResources(engines, { ...target, engine }, 4, scope)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await engines.close({ timeoutMs: 500, onFailure: (cause) => { throw cause; } });
    expect(closed).toBe(true);
  });

  it('refuses a dedicated launch on a target with zero capacity', async () => {
    const engine = defineEngine({ name: 'none', version: '1', platform: 'native', provision: async () => ({ limit: 0 }) });
    await expect(launch(engine)).rejects.toMatchObject({ category: 'configuration', code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('passes a live reservation to a standalone engine without serialization', async () => {
    const resource = { connect: () => 1 };
    await using runtime = prepare(defineEngine({
      name: 'local', version: '1', platform: 'local',
      provision: async () => ({ resources: [resource] }),
      start: async (options) => {
        expect(options.resource).toBe(resource);
        return idleStart();
      },
    }));
    await using context = await launch(runtime);
    expect(context.platform).toBe('local');
  });

  it('releases a cancelled standalone reservation before another launch takes its slot', async () => {
    const entered = gate();
    const release = gate();
    let disposed = 0;
    const engine = defineEngine({
      name: 'exclusive', version: '1', platform: 'native', start: idleStart,
      provision: async () => {
        entered.open();
        await release.promise;
        return { limit: 1, dispose: async () => { disposed++; } };
      },
    });
    const controller = new AbortController();
    const opening = launch(engine, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    release.open();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(disposed).toBe(1);
    await using client = await launch(engine);
    await expect(launch(engine)).rejects.toMatchObject({ category: 'infrastructure', retryable: true });
    expect(client.platform).toBe('native');
  });

  it('hands JSON worker entries over as they are', async () => {
    const engines = new EngineResources();
    const workers = [{ device: 'A', port: 4723, tags: ['fast'] }, null, 'B'];
    await expect(engines.provision(targetPreparing(workers, []), 3, scope)).resolves.toEqual({ resources: workers });
  });

  it('uses the first demand entries of more, and says so', async () => {
    const engines = new EngineResources();
    const notices: string[] = [];
    const workers = [{ device: 'A' }, { device: 'B' }, { device: 'C' }];
    await expect(provisionResources(engines, targetPreparing(workers, []), 2, { ...scope, notice: (target, line) => notices.push(`${target}: ${line}`) })).resolves.toEqual({ workers: 2, limit: undefined, resources: workers.slice(0, 2) });
    expect(notices).toEqual(['web: engine fake provisioned 3 resources for a demand of 2. Using the first 2']);
  });

  it('keeps an interrupted provision CANCELLED and names the lease its rollback could not release', async () => {
    const interrupt = new AbortController();
    let leased!: () => void;
    const firstLeased = new Promise<void>((resolve) => { leased = resolve; });
    const provider: BrowserProvider = {
      name: 'farm',
      async acquire({ slot }) {
        if (slot === 0) {
          leased();
          return { id: 'lease-0', cdpEndpoint: 'wss://0.example' };
        }
        await firstLeased;
        interrupt.abort();
        throw new Error('gave up');
      },
      release: async () => { throw new Error('stop failed'); },
    };
    const engine = web({ browser: provider, app: { url: 'https://app.example.com' } });
    const target = { name: 'web', engine } as unknown as ResolvedTarget;
    await expect(new EngineResources().provision(target, 2, { ...scope, signal: interrupt.signal })).rejects.toMatchObject({
      category: 'infrastructure',
      code: 'CANCELLED',
      message: expect.stringContaining('could not release browser lease-0: stop failed'),
    });
  });

  it('accepts an empty allocation for preflight and disposes it', async () => {
    const disposed: string[] = [];
    const engines = new EngineResources();
    await expect(provisionResources(engines, targetPreparing([], disposed), 0, scope)).resolves.toMatchObject({ workers: 0 });
    await engines.close({ timeoutMs: 1000, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });

  it.each([
    ['no resources', [], 'no resources', 1],
    ['a function', [{ connect: () => undefined }], 'provision() resource 0 must be JSON-safe, found function'],
    ['a class instance', [{ url: new URL('https://grid.example.com') }], 'provision() resource 0 must be JSON-safe'],
    ['a non-finite number', [{ port: 1 }, { port: Number.NaN }], 'provision() resource 1 contains a non-finite number'],
    ['undefined in a list', [[undefined]], 'provision() resource 0 must be JSON-safe, found undefined'],
    ['a hole', sparse({ device: 'A' }), 'provision() resource 1 is missing'],
    ['a BigInt', [{ port: 4723n }], 'provision() resource 0 must be JSON-safe, found bigint'],
    // Past the slots the run asked for, an entry is still checked: the array is validated as a whole.
    ['a bad entry past the slots', [{ device: 'A' }, { port: Number.NaN }], 'provision() resource 1 contains a non-finite number', 1],
  ])('refuses %s as a non-retryable engine failure, and still disposes what it prepared', async (_name, workers, message, slots?: number) => {
    const disposed: string[] = [];
    const engines = new EngineResources();
    await expect(provisionResources(engines, targetPreparing(workers, disposed), slots ?? workers.length, scope)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining(message),
    });
    await engines.close({ timeoutMs: 1000, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });
});

describe('EngineResources.close', () => {
  it('aborts the dispose signal at the deadline, so a dispose that settles on it reports its own failure', async () => {
    const engines = new EngineResources();
    let signal: AbortSignal | undefined;
    await engines.provision(targetDisposing((options) => {
      signal = options.signal;
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('farm did not release browser lease-1 within 300ms'))));
    }), 1, scope);
    const failures: unknown[] = [];
    await engines.close({ timeoutMs: 300, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining('farm did not release browser lease-1 within 300ms') })]);
    expect(signal?.aborted).toBe(true);
  });

  it('aborts the dispose signal as soon as dispose rejects, so work it started stops before the deadline', async () => {
    const engines = new EngineResources();
    let signal: AbortSignal | undefined;
    await engines.provision(targetDisposing(async (options) => {
      signal = options.signal;
      throw new Error('farm refused release');
    }), 1, scope);
    const failures: unknown[] = [];
    await engines.close({ timeoutMs: 60_000, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining('farm refused release') })]);
    expect(signal?.aborted).toBe(true);
  });

  it('reports CLEANUP_TIMEOUT for a dispose that rethrows its aborted signal at the deadline', async () => {
    const engines = new EngineResources();
    await engines.provision(targetDisposing((options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      try {
        options.signal.throwIfAborted();
      } catch (reason) {
        reject(reason);
      }
    }))), 1, scope);
    const failures: unknown[] = [];
    await engines.close({ timeoutMs: 50, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('releasing what engine leasing prepared for target "web" timed out') })]);
  });

  it('abandons a dispose that ignores its signal with CLEANUP_TIMEOUT', async () => {
    const engines = new EngineResources();
    await engines.provision(targetDisposing(() => new Promise(() => undefined)), 1, scope);
    const failures: unknown[] = [];
    await engines.close({ timeoutMs: 50, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('releasing what engine leasing prepared for target "web" timed out') })]);
  });
});
