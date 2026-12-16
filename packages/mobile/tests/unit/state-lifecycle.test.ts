/** Unit tests for the DeviceProvider.storage seam and surface dirty-state scrubbing lifecycle. */

import { describe, expect, it, vi } from 'vitest';
import { EngineError, type EngineCall, type EngineStorageData } from '@e2e-dev/core/engine';
import type { DeviceLease, DeviceProvider, DeviceStorageContext } from '../../src/provider.ts';
import { harness } from '../helpers/harness.ts';

function operation(timeoutMs = 10_000, signal = new AbortController().signal): EngineCall {
  return { timeoutMs, signal, origin: 'test' };
}

function blobState(payload: unknown, expiresAt?: string): EngineStorageData {
  return {
    data: new Blob([JSON.stringify(payload)], { type: 'application/json' }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

describe('DeviceProvider.storage seam', () => {
  it('enables storage on hosted providers with storage, passes travelled lease fields only, and scrubs dirty state', async () => {
    const events: string[] = [];
    let seenLease: DeviceLease | undefined;
    let seenContext: DeviceStorageContext | undefined;
    const prevCloudKey = process.env['CLOUD_KEY'];
    process.env['CLOUD_KEY'] = 'k';

    try {
      const provider: DeviceProvider = {
        name: 'cloud-farm',
        async acquire() {
          return { id: 'lease-42', daemon: { baseUrl: 'https://farm.example.test' }, device: 'Pixel Cloud', secretToken: 'runner-only' } as DeviceLease;
        },
        async release() {},
        storage: {
          async get(lease, context) {
            seenLease = lease;
            seenContext = context;
            events.push(`get:${lease.id}`);
            return blobState({ token: 'remote-alice' });
          },
          async set(lease, _state, context) {
            context.onMutate?.();
            events.push(`set:${lease.id}`);
          },
          async clear(lease) {
            events.push(`clear:${lease.id}`);
          },
        },
      };

      const h = harness({ platform: 'android', device: provider, bundleId: 'com.example.cloud' });
      const prepared = await h.prepare({ runId: 'run-cloud', targetName: 'cloud', demand: 1 });
      h.fake.respond('devices.boot', () => ({ platform: 'android', target: 'mobile', device: 'Pixel Cloud', id: 'remote-1', kind: 'emulator', booted: true }));
      await h.start({ resource: prepared.resources![0]! });

      const setupHandle = await h.open();
      expect(setupHandle.storage).toBeDefined();
      const captured = await setupHandle.storage!.get(operation());
      expect(seenLease).toEqual({ id: 'lease-42', daemon: { baseUrl: 'https://farm.example.test' }, device: 'Pixel Cloud' });
      expect((seenLease as unknown as Record<string, unknown>)['secretToken']).toBeUndefined();
      expect(seenContext?.env['CLOUD_KEY']).toBe('k');
      await setupHandle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });

      const testHandle = await h.open();
      await testHandle.storage!.set(captured, operation());
      await testHandle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
      expect(events).toEqual(['get:lease-42', 'clear:lease-42', 'set:lease-42', 'clear:lease-42']);
    } finally {
      if (prevCloudKey === undefined) delete process.env['CLOUD_KEY'];
      else process.env['CLOUD_KEY'] = prevCloudKey;
    }
  });

  it('retries failed clear on open and worker dispose, and honors cancellation/timeout', async () => {
    let failClearsRemaining = 2;
    let clearCalls = 0;
    let releaseRestore: (() => void) | undefined;

    const provider: DeviceProvider = {
      name: 'flaky-clear-farm',
      acquire: async () => ({ id: 'lease-retry', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      storage: {
        get: async (_lease, ctx) => {
          if (ctx.signal.aborted) throw new Error('aborted');
          return blobState({ ok: true });
        },
        set: async () =>
          new Promise<void>((resolve) => {
            releaseRestore = resolve;
          }),
        clear: async () => {
          clearCalls += 1;
          if (failClearsRemaining > 0) {
            failClearsRemaining -= 1;
            throw new Error('temporary clear error');
          }
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-retry', targetName: 'cloud', demand: 1 });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-1', kind: 'simulator', booted: true }));
    await h.start({ resource: prepared.resources![0]! });

    const h1 = await h.open();
    await h1.storage!.get(operation());
    await expect(h1.dispose({ timeoutMs: 10_000, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(h.open()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const h3 = await h.open();
    expect(clearCalls).toBe(3);

    const abort = new AbortController();
    abort.abort();
    await expect(h3.storage!.get(operation(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h3.storage!.set(blobState({}), operation(25))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    releaseRestore?.();

    // Failed handle dispose retries clear during worker dispose; if worker scrub still fails, session reuse is revoked
    // and a replacement worker on the same prepared slot refuses to start until clear() succeeds.
    failClearsRemaining = 3;
    let closedSessions = 0;
    h.fake.respond('sessions.close', () => {
      closedSessions += 1;
      return { closed: true };
    });
    await h3.storage!.get(operation());
    await expect(h3.dispose({ timeoutMs: 10_000, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const reuse = new AbortController();
    await expect(
      h.worker.dispose({ timeoutMs: 10_000, signal: new AbortController().signal, reuseSignal: reuse.signal }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(clearCalls).toBe(5);
    expect(closedSessions).toBe(1);

    // Replacement worker on the original prepared binding cannot start while clear() keeps failing.
    await expect(h.start({ resource: prepared.resources![0]! })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(clearCalls).toBe(6);

    // Once clear() recovers, a replacement worker clears the dirty app on start before serving any handle.
    await h.start({ resource: prepared.resources![0]! });
    expect(clearCalls).toBe(7);
  });

  it('validates provider.storage shape, rejects invalid returned EngineStorageData, preserves INVALID_STATE without clearing, and rejects invalid bundleIds', async () => {
    const badShape = { name: 'broken', acquire: async () => ({ id: 'l', daemon: { baseUrl: 'https://x' } }), release: async () => {}, storage: { get: async () => ({}) } };
    expect(() => harness({ platform: 'ios', device: badShape as unknown as DeviceProvider })).toThrow(/storage must implement set/i);

    const stateless: DeviceProvider = { name: 'stateless', acquire: async () => ({ id: 'l', daemon: { baseUrl: 'https://x' } }), release: async () => {} };
    const hStateless = harness({ platform: 'ios', device: stateless, bundleId: 'com.example.cloud' });
    const prepStateless = await hStateless.prepare({ runId: 'run-stateless', targetName: 'cloud', demand: 1 });
    hStateless.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-0', kind: 'simulator', booted: true }));
    await hStateless.start({ resource: prepStateless.resources![0]! });
    const statelessHandle = await hStateless.open();
    expect(statelessHandle.storage).toBeUndefined();

    let clearCalls = 0;
    const badCaptures: ReadonlyArray<{ readonly value: unknown; readonly expectedDetail: RegExp }> = [
      { value: null, expectedDetail: /must return \{ data, expiresAt\? \}/ },
      { value: {}, expectedDetail: /\bdata: expected Blob/ },
      { value: { data: 'not-a-blob' }, expectedDetail: /\bdata: expected Blob/ },
      { value: { data: new Blob(['ok']), expiresAt: 'not-a-timestamp' }, expectedDetail: /expiresAt must be a valid ISO-8601 timestamp/ },
    ];
    let captureIdx = 0;
    const provider: DeviceProvider = {
      name: 'bad-payload-farm',
      acquire: async () => ({ id: 'lease-bad', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      storage: {
        get: async () => badCaptures[captureIdx++]!.value as EngineStorageData,
        set: async () => {
          throw new EngineError('INVALID_STATE', 'snapshot rejected before mutation', { retryable: false });
        },
        clear: async () => {
          clearCalls += 1;
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-bad', targetName: 'cloud', demand: 1 });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-1', kind: 'simulator', booted: true }));
    await h.start({ resource: prepared.resources![0]! });
    const handle = await h.open();

    for (const { expectedDetail } of badCaptures) {
      await expect(handle.storage!.get(operation())).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringMatching(expectedDetail),
      });
    }
    await expect(handle.storage!.set(blobState({ bad: true }), operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    expect(clearCalls).toBe(0);

    // Display-name bundleId is rejected with UNSUPPORTED_CAPABILITY.
    const hDisplay = harness({ platform: 'ios', device: provider, bundleId: 'Settings' });
    const prep2 = await hDisplay.prepare({ runId: 'run-disp', targetName: 'cloud', demand: 1 });
    hDisplay.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-2', kind: 'simulator', booted: true }));
    await hDisplay.start({ resource: prep2.resources![0]! });
    const displayHandle = await hDisplay.open();
    await expect(displayHandle.storage!.get(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('drains timed-out restore before scrubbing late onMutate and blocks reuse if dispose cannot drain it', async () => {
    const events: string[] = [];
    let releaseLateRestore: (() => void) | undefined;
    let restoreCall = 0;

    const provider: DeviceProvider = {
      name: 'slow-restore-farm',
      acquire: async () => ({ id: 'lease-slow', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      storage: {
        get: async () => blobState({}),
        set: async (_lease, _state, context) => {
          restoreCall += 1;
          if (restoreCall === 1) {
            await new Promise<void>((resolve) => {
              releaseLateRestore = () => {
                context.onMutate?.();
                events.push('restore-late-mutate');
                resolve();
              };
            });
            return;
          }
          // Second restore never settles within dispose cleanup budget.
          await new Promise<void>(() => undefined);
        },
        clear: async () => {
          events.push('clear');
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-slow', targetName: 'cloud', demand: 1 });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-slow', kind: 'simulator', booted: true }));
    let closedSessions = 0;
    h.fake.respond('sessions.close', () => {
      closedSessions += 1;
      return { closed: true };
    });
    await h.start({ resource: prepared.resources![0]! });

    // 1. Restore times out BEFORE calling onMutate; handle dispose waits for it to settle,
    // observes the late onMutate, and runs clear() strictly after restore finishes.
    const hLate = await h.open();
    await expect(hLate.storage!.set(blobState({}), operation(20))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    const ending = hLate.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual([]);
    releaseLateRestore?.();
    await ending;
    expect(events).toEqual(['restore-late-mutate', 'clear']);

    // 2. Restore times out and never settles; worker dispose fails to drain, revokes session reuse,
    // and blocks any replacement worker on the same prepared binding from starting.
    const hStuck = await h.open();
    await expect(hStuck.storage!.set(blobState({}), operation(20))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    const reuse = new AbortController();
    await expect(
      h.worker.dispose({ timeoutMs: 30, signal: new AbortController().signal, reuseSignal: reuse.signal }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(closedSessions).toBe(1);
    await expect(h.start({ resource: prepared.resources![0]! })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('undrained'),
    });
    expect(events).toEqual(['restore-late-mutate', 'clear']);
  });

  it('drains in-flight device commands before clearing and clears every app touched on a handle', async () => {
    const events: string[] = [];
    let releaseOpen: (() => void) | undefined;

    const provider: DeviceProvider = {
      name: 'multi-app-farm',
      acquire: async () => ({ id: 'lease-multi', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      storage: {
        get: async (_lease, ctx) => blobState({ appId: ctx.appId }),
        set: async (_lease, _state, ctx) => {
          ctx.onMutate?.();
        },
        clear: async (_lease, ctx) => {
          events.push(`clear:${ctx.appId}`);
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, appPath: '/builds/app.app' }, false);
    const prepared = await h.prepare({ runId: 'run-multi', targetName: 'cloud', demand: 1 });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-multi', kind: 'simulator', booted: true }));
    let installCount = 0;
    h.fake.respond('apps.install', () => {
      installCount += 1;
      return { packageName: installCount === 1 ? 'com.example.a' : 'com.example.b', bundleId: installCount === 1 ? 'com.example.a' : 'com.example.b' };
    });
    h.fake.respond('apps.open', () =>
      new Promise((resolve) => {
        releaseOpen = () => {
          events.push('open-settled');
          resolve({ appName: 'A', bundleId: 'com.example.a' });
        };
      }),
    );
    await h.start({ resource: prepared.resources![0]! });
    const handle = await h.open();

    // Touch app A (restore), then install a different build from appPath (app B) and capture app B.
    await h.surface.installApp('/builds/app.app', {}, new AbortController().signal);
    await handle.storage!.set(blobState({}), operation());
    await h.surface.installApp('/builds/app.app', {}, new AbortController().signal);
    await handle.storage!.get(operation());

    // Leave a timed-out device command in `inflight`.
    const openAbort = new AbortController();
    const pendingOpen = h.surface.openApp('com.example.b', {}, openAbort.signal);
    await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
    openAbort.abort();
    await expect(pendingOpen).rejects.toMatchObject({ code: 'CANCELLED' });

    // handle dispose waits for the in-flight device command before clearing BOTH com.example.a and com.example.b.
    const ending = handle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual([]);
    releaseOpen?.();
    await ending;
    expect(events).toEqual(['open-settled', 'clear:com.example.a', 'clear:com.example.b']);
  });

  it('keeps raw third-party provider error text in cause only and never echoes it into EngineError.message', async () => {
    const provider: DeviceProvider = {
      name: 'leaky-error-farm',
      acquire: async () => ({ id: 'lease-secret', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      storage: {
        get: async () => blobState({}),
        set: async () => {
          throw new Error('token=abc123');
        },
        clear: async () => {},
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-secret', targetName: 'cloud', demand: 1 });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-secret', kind: 'simulator', booted: true }));
    await h.start({ resource: prepared.resources![0]! });
    const handle = await h.open();

    const caught = await handle.storage!.set(blobState({}), operation()).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(EngineError);
    const err = caught as EngineError;
    expect(err.code).toBe('ENGINE_FAILURE');
    expect(err.message).not.toContain('abc123');
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toContain('abc123');
  });
});
