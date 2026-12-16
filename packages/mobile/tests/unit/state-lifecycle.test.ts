/** Unit tests for session state lifecycle, dirty-state scrubbing, core launch() round-trip, and DeviceProvider.storage. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import { EngineError, type EngineStorageData } from '@e2e-dev/core/engine';
import type { DeviceLease, DeviceProvider, DeviceStorageContext } from '../../src/provider.ts';
import { packMobileStateBlob } from '../../src/state/codec.ts';
import type { StateCommandRunner } from '../../src/state/index.ts';
import { harness } from '../helpers/harness.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  makeFakeSqlite,
  makeSimulatorLayout,
  makeTar,
  makeTempDir,
  startAttempt,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function blobState(payload: unknown, expiresAt?: string): EngineStorageData {
  return {
    data: new Blob([JSON.stringify(payload)], { type: 'application/json' }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

describe('mobile session state lifecycle', () => {
  it('retains the cleanup receipt when uninstall hides a restored App Group', async () => {
    const groupId = 'group.com.example.shared';
    const sim = makeSimulatorLayout('UDID-1', 'APP-1', groupId);
    const defaults = new Map<string, string>();
    const installed = { ...sim, groups: new Map([[groupId, sim.groupDir!]]), defaults };
    const devices = new Map([['UDID-1', installed]]);
    const { runner, calls } = createIosRunner(devices);
    const options = { platform: 'ios' as const, bundleId: 'com.example.app', receiptDir: makeTempDir(), runner };
    const target = await bootStateHarness(options);
    const snapshot = await packMobileStateBlob({ platform: 'ios', appId: options.bundleId }, [
      { path: 'container.tar', data: Buffer.alloc(0) },
      { path: `app-groups/${groupId}/container.tar`, data: await makeTar([{ name: 'token', content: 'alice' }]) },
      { path: `app-groups/${groupId}/preferences/${groupId}.plist`, data: Buffer.from('<plist><dict><key>loggedIn</key><true/></dict></plist>') },
    ]);
    await target.handle.storage!.set(snapshot, stateCall());
    devices.clear();
    const resets = calls.filter((call) => call.includes('keychain UDID-1 reset')).length;
    await expect(endAttempt(target)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('App Group cleanup') });
    expect(calls.filter((call) => call.includes('keychain UDID-1 reset'))).toHaveLength(resets + 1);
    await expect(target.worker.dispose(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const token = path.join(sim.groupDir!, 'token');
    expect(readFileSync(token, 'utf8')).toBe('alice');
    expect(defaults.has(`${groupId}.plist`)).toBe(true);
    await expect(bootStateHarness({ ...options, runner: { ...runner, hostPlatform: 'linux' } })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', message: expect.stringContaining('needs cleanup'),
    });
    devices.set('UDID-1', installed);
    await bootStateHarness(options);
    expect(existsSync(token)).toBe(false);
    expect(defaults.size).toBe(0);
  });

  it('retries failed secondary preference deletes before the next attempt', async () => {
    const sim = makeSimulatorLayout('UDID-PREFS', 'APP-PREFS');
    const suite = 'UITest Session.plist';
    const defaults = new Map([[suite, '<plist><dict><key>session</key><true/></dict></plist>']]);
    writeFileSync(path.join(sim.dataDir, 'Library', 'Preferences', suite), defaults.get(suite)!);
    const { runner, calls } = createIosRunner(new Map([['UDID-PREFS', { ...sim, defaults }]]), { failPreferenceDeleteOnce: suite });
    const target = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-PREFS', runner });
    await target.handle.storage!.get(stateCall());
    await expect(endAttempt(target)).rejects.toThrow(/could not clear stale iOS preferences/);
    expect(defaults.has(suite)).toBe(true);
    await startAttempt(target);
    expect(defaults.has(suite)).toBe(false);
    expect(calls.filter((call) => call.includes('defaults delete') && call.endsWith(suite))).toHaveLength(2);
    await endAttempt(target);
  });

  it('retries failed cleanup on open, scrubs after failed capture, and scrubs on dispose', async () => {
    const sim = makeSimulatorLayout('UDID-RETRY', 'APP-RETRY');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'alice-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-alice'));

    const { runner } = createIosRunner(
      new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]),
      { failKeychainResetCount: { remaining: 2 } },
    );
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner });
    await h.handle.storage!.get(stateCall());

    await expect(endAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(startAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await startAttempt(h);
    expect(existsSync(sim.keychainPath)).toBe(false);

    // Failed capture still scrubs on handle dispose, and failed handle dispose retries on worker dispose.
    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'bob-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-bob'));
    const failCap = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { backupReturnsUndefined: true });
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failCap.runner });
    await expect(hCap.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await endAttempt(hCap);
    expect(existsSync(sim.keychainPath)).toBe(false);

    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-carol'));
    const failOnce = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { failKeychainResetCount: { remaining: 1 } });
    const hDisp = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failOnce.runner });
    await hDisp.handle.storage!.get(stateCall());
    await expect(endAttempt(hDisp)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await hDisp.worker.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    expect(existsSync(sim.keychainPath)).toBe(false);
  });

  it('retries failed cleanup when another session acquires the same local device', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    writeFileSync(sim.keychainPath, makeFakeSqlite('secret'));
    const { runner } = createIosRunner(new Map([['UDID-1', sim]]), { failKeychainResetCount: { remaining: 2 } });
    const options = { platform: 'ios' as const, bundleId: 'com.example.app', receiptDir: makeTempDir(), runner };
    const first = await bootStateHarness(options);
    await first.handle.storage!.get(stateCall());
    await expect(endAttempt(first)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(first.worker.dispose(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(existsSync(sim.keychainPath)).toBe(true);
    await bootStateHarness({ ...options, slot: 1 });
    expect(existsSync(sim.keychainPath)).toBe(false);
  });

  it('rejects bad envelopes, remote daemon env, display-name bundleIds, and unpinned apps without mutating', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'original');
    const { runner, calls } = createIosRunner(new Map([['UDID-1', { dataDir: sim.dataDir }]]));
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner });

    const rawArchive = async (manifest: unknown, extra: readonly { name: string; content: string }[] = []): Promise<EngineStorageData> => ({
      data: new Blob(
        [
          new Uint8Array(
            gzipSync(
              await makeTar([
                { name: 'manifest.json', content: JSON.stringify(manifest) },
                ...extra.map((e) => ({ name: e.name, content: e.content })),
              ]),
            ),
          ),
        ],
        { type: 'application/gzip' },
      ),
    });
    const badStates: EngineStorageData[] = [
      { data: new Blob(['not gzip'], { type: 'application/gzip' }) },
      await rawArchive({ format: 'SECRET_FORMAT_SENTINEL_999', version: 1, platform: 'ios', appId: 'com.example.app' }),
      await rawArchive({ format: 'mobile-app-state', version: 99, platform: 'ios', appId: 'com.example.app' }),
      await rawArchive(
        { format: 'mobile-app-state', version: 1, platform: 'ios', appId: 'com.example.app' },
        [{ name: 'container.tar', content: '' }, { name: 'secretKeyName.bin', content: 'x' }],
      ),
    ];
    for (const bad of badStates) {
      const err = await h.handle.storage!.set(bad, stateCall()).catch((cause: unknown) => cause);
      expect(err).toMatchObject({ code: 'INVALID_STATE' });
      const msg = (err as Error).message;
      expect(msg).not.toContain('secretKeyName');
      expect(msg).not.toContain('SECRET_FORMAT_SENTINEL_999');
    }
    const wrongPlatform = await packMobileStateBlob({ platform: 'android', appId: 'com.example.app' }, []);
    const wrongApp = await packMobileStateBlob({ platform: 'ios', appId: 'com.secret.SENTINEL_APP_999' }, []);
    await expect(h.handle.storage!.set(wrongPlatform, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'saved session is for platform "android", not "ios"',
    });
    await expect(h.handle.storage!.set(wrongApp, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'saved session is for a different app than "com.example.app"',
    });
    await endAttempt(h);
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('original');

    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://daemon.example.test');
    const hRemote = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner });
    expect(hRemote.handle.storage).toBeUndefined();
    vi.unstubAllEnvs();

    const hDisplay = await bootStateHarness({ platform: 'ios', bundleId: 'Settings', runner });
    await expect(hDisplay.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hUnpinned = await bootStateHarness({ platform: 'ios', appPath: './build/MyApp.app', pinned: false, runner });
    await expect(hUnpinned.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('round-trips a storage Blob through @e2e-dev/core launch() and honors cancellation/timeout', async () => {
    const sim = makeSimulatorLayout('UDID-CORE', 'APP-CORE');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'signed-in-user');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-signed-in'));
    const defaults = new Map([['com.example.core.plist', '<?xml version="1.0"?><plist version="1.0"><dict><key>user</key><string>alice</string></dict></plist>']]);
    const { runner } = createIosRunner(new Map([['UDID-CORE', { dataDir: sim.dataDir, keychainPath: sim.keychainPath, defaults }]]));

    const h = harness({ platform: 'ios', bundleId: 'com.example.core' }, true, runner);
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'UDID-CORE', kind: 'simulator', booted: true }));
    h.fake.respond('devices.list', () => [{ platform: 'ios', target: 'mobile', kind: 'simulator', id: 'UDID-CORE', name: 'iPhone', booted: true, identifiers: {} }]);
    h.fake.respond('command.prepare', () => ({ action: 'ios-runner', platform: 'ios', deviceId: 'UDID-CORE', deviceName: 'iPhone', kind: 'simulator', durationMs: 1, runner: {}, connectMs: 1, healthCheckMs: 1, timing: { totalMs: 1, additiveParts: { connectAfterBuildMs: 1, healthCheckMs: 1 }, containment: { healthCheckMs: [] }, note: '' }, message: 'ok' }));

    const app = { bundleId: 'com.example.core' };
    await using first = await launch(h.engine, { app });
    const storage = await first.storage.get();
    await first.dispose();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    await using second = await launch(h.engine, { app, storage });
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'utf8')).toBe('signed-in-user');
    expect(defaults.get('com.example.core.plist')).toContain('alice');
    await second.dispose();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    // Cancellation and timeout.
    const hangingRunner: StateCommandRunner = {
      hostPlatform: 'darwin',
      execText: (_f, _a, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })),
      execBuffer: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: '' }),
      execWithStdin: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      backupSqlite: async () => undefined,
    };
    const hHang = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: hangingRunner });
    const abort = new AbortController();
    abort.abort();
    await expect(hHang.handle.storage!.get(stateCall(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(hHang.handle.storage!.get(stateCall(25))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });
});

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
      const captured = await setupHandle.storage!.get(stateCall());
      expect(seenLease).toEqual({ id: 'lease-42', daemon: { baseUrl: 'https://farm.example.test' }, device: 'Pixel Cloud' });
      expect((seenLease as unknown as Record<string, unknown>)['secretToken']).toBeUndefined();
      expect(seenContext?.env['CLOUD_KEY']).toBe('k');
      await setupHandle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });

      const testHandle = await h.open();
      await testHandle.storage!.set(captured, stateCall());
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
    await h1.storage!.get(stateCall());
    await expect(h1.dispose({ timeoutMs: 10_000, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(h.open()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const h3 = await h.open();
    expect(clearCalls).toBe(3);

    const abort = new AbortController();
    abort.abort();
    await expect(h3.storage!.get(stateCall(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h3.storage!.set(blobState({}), stateCall(25))).rejects.toMatchObject({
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
    await h3.storage!.get(stateCall());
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

  it('validates provider storage, preserves INVALID_STATE and clears rejected operations once', async () => {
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
      await expect(handle.storage!.get(stateCall())).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringMatching(expectedDetail),
      });
    }
    await expect(handle.storage!.set(blobState({ bad: true }), stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    expect(clearCalls).toBe(1);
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
    await expect(hLate.storage!.set(blobState({}), stateCall(20))).rejects.toMatchObject({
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
    await expect(hStuck.storage!.set(blobState({}), stateCall(20))).rejects.toMatchObject({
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
    await handle.storage!.set(blobState({}), stateCall());
    await h.surface.installApp('/builds/app.app', {}, new AbortController().signal);
    await handle.storage!.get(stateCall());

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

    const caught = await handle.storage!.set(blobState({}), stateCall()).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(EngineError);
    const err = caught as EngineError;
    expect(err.code).toBe('ENGINE_FAILURE');
    expect(err.message).not.toContain('abc123');
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toContain('abc123');
  });
});
