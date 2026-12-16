import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationError } from '@e2e-dev/core/engine';
import type { DeviceProviderStorage } from '../../src/provider.ts';
import { deferred, observed } from '../helpers/engine.ts';
import { harness } from '../helpers/harness.ts';

const call = { signal: new AbortController().signal, origin: 'test', timeoutMs: 5_000 } as const;
const snapshot = { data: new Blob(['session']) };

/** Two workers on the same prepared provider binding, without sharing any surface state. */
async function slot(set: DeviceProviderStorage['set'], get: DeviceProviderStorage['get'] = async () => snapshot) {
  const clear = vi.fn(async () => {});
  const device = {
    name: 'receipt-test',
    acquire: async () => ({ id: 'leased', daemon: { baseUrl: 'https://farm.example.test' } }),
    release: async () => {},
    storage: { get, set, clear },
  };
  const options = { device, bundleId: 'com.example.app' };
  const original = harness(options);
  const prepared = await original.prepare({ runId: 'storage-receipt' });
  const resource = prepared.resources![0]!;
  await original.start({ resource });
  const handle = await original.open();
  return {
    original, handle, clear, receiptDir: resource.receiptDir!,
    replace: () => harness(options).start({ resource }),
    replaceWithoutStorage: async () => {
      await harness({ ...options, device: { ...device, storage: undefined } }).start({ resource });
    },
  };
}

describe('storage receipts', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('clears a failed capture before a replacement worker can reuse the signed-in app', async () => {
    const { handle, clear, replace } = await slot(async () => {}, async () => { throw new Error('capture failed'); });
    await expect(handle.storage!.get(call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('clears a partial restore even when the provider never calls onMutate', async () => {
    const { handle, clear } = await slot(async () => { throw new Error('failed after writing'); });
    await expect(handle.storage!.set(snapshot, call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await handle.dispose(call);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('preserves SESSION_INVALID without exposing the rejected session', async () => {
    const { handle } = await slot(async () => { throw new ConfigurationError('SESSION_INVALID', 'token=secret'); });
    await expect(handle.storage!.set(snapshot, call)).rejects.toMatchObject({
      category: 'configuration', code: 'SESSION_INVALID', message: expect.not.stringContaining('token=secret'),
    });
  });

  it('revokes a restore queued behind launch before worker cleanup and lease reuse', async () => {
    const restore = vi.fn(async () => {});
    const { original, handle, clear, replace } = await slot(restore);
    await handle.storage!.get(call);
    const launch = deferred<object>();
    original.fake.respond('apps.open', () => launch.promise);
    const opening = handle.openApp!(undefined, call);
    await vi.waitFor(() => expect(original.fake.methods()).toContain('apps.open'));
    const restoring = handle.storage!.set(snapshot, call);
    const operations = Promise.allSettled([opening, restoring]);
    const disposal = original.worker.dispose({ ...call, reuseSignal: new AbortController().signal });
    launch.resolve({ appBundleId: 'com.example.app' });
    await disposal;
    expect((await operations)[1]).toMatchObject({ status: 'rejected', reason: { code: 'INVALID_STATE' } });
    expect(restore).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('deducts time spent waiting for a launch from the provider restore budget', async () => {
    const restore = vi.fn<DeviceProviderStorage['set']>(async () => {});
    const { original, handle } = await slot(restore);
    const launch = deferred<object>();
    original.fake.respond('apps.open', () => launch.promise);
    const opening = handle.openApp!(undefined, call);
    await vi.waitFor(() => expect(original.fake.methods()).toContain('apps.open'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const restoring = handle.storage!.set(snapshot, call);
      vi.setSystemTime(Date.now() + 4_000);
      launch.resolve({ appBundleId: 'com.example.app' });
      await Promise.all([opening, restoring]);
      expect(restore.mock.calls[0]?.[2].timeoutMs).toBe(1_000);
    } finally {
      vi.useRealTimers();
      await handle.dispose(call);
    }
  });

  it('starts the pinned app fresh after restoring storage into an open handle', async () => {
    const { original, handle } = await slot(async () => {});
    await handle.openApp!(undefined, call);
    await handle.storage!.set(snapshot, call);
    await expect(handle.observe!({}, call)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--restored'] }, call);
    expect(original.fake.lastArgs('apps.open')).toMatchObject({ relaunch: true, launchArgs: ['--restored'] });
    await handle.dispose(call);
  });

  it('blocks replacements before the first mutation and recovers after a late restore settles', async () => {
    const started = deferred();
    const finish = deferred();
    const { original, handle, clear, replace, replaceWithoutStorage } = await slot(async () => {
      started.resolve();
      await finish.promise;
    });
    const pending = handle.storage!.set(snapshot, call);
    await started.promise;
    try {
      await expect(replace()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('undrained') });
      await expect(replaceWithoutStorage()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('undrained') });
      await expect(handle.dispose({ ...call, timeoutMs: 10 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    } finally {
      finish.resolve();
      await pending;
    }
    await original.open();
    expect(clear).toHaveBeenCalledTimes(1);
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('refuses a replacement without storage until a worker clears the dirty lease', async () => {
    const { handle, clear, replace, replaceWithoutStorage } = await slot(async () => {});
    await handle.storage!.set(snapshot, call);
    clear.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(handle.dispose(call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(replaceWithoutStorage()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    await replace();
    expect(clear).toHaveBeenCalledTimes(2);
    await replaceWithoutStorage();
  });

  it('invalidates observed nodes when a restore mutates but has not settled by its deadline', async () => {
    const finish = deferred();
    const { original, handle } = await slot(async (_lease, _state, context) => {
      context.onMutate?.();
      await finish.promise;
    });
    await handle.openApp!(undefined, call);
    const about = await observed(original, 'About');
    try {
      await expect(handle.storage!.set(snapshot, { ...call, timeoutMs: 25 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await expect(handle.perform!(about.ref, { kind: 'tap' }, call)).rejects.toMatchObject({ code: 'NODE_STALE' });
    } finally {
      finish.resolve();
      await handle.dispose(call);
    }
  });

  it('pins receipts directly under the original temp root and preserves write and read failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mobile-receipt-'));
    const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    vi.stubEnv(variable, root);
    try {
      const set = vi.fn(async () => {});
      const { handle, replace, receiptDir } = await slot(set);
      expect(dirname(receiptDir)).toBe(root);
      vi.stubEnv(variable, join(root, 'other'));
      writeFileSync(receiptDir, 'not a directory');
      await expect(handle.storage!.set(snapshot, call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', cause: expect.any(Error) });
      expect(set).not.toHaveBeenCalled();
      rmSync(receiptDir);
      await handle.storage!.set(snapshot, call);
      const files = readdirSync(receiptDir);
      expect(files).toHaveLength(1);
      for (const corrupt of ['{', '{"undrained":false,"appIds":[123]}']) {
        writeFileSync(join(receiptDir, files[0]!), corrupt);
        await expect(replace()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', cause: expect.any(Error) });
      }
      await handle.dispose(call);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
