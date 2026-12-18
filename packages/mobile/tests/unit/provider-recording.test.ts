/**
 * A device provider's own recording of a handle on a leased device, through
 * the engine contract with a scripted provider and client, and agent-device's
 * screen recording on a leased session: start, stop, the retained recording
 * a later handle finishes first, and the session a disposal keeps or resets.
 */

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRecordContext, ProviderRecording, ProviderRecordingResult, ProviderRecordingStopContext } from '../../src/provider-recording.ts';
import type { DeviceLease, DeviceProvider } from '../../src/provider.ts';
import { cleanup, harness, testCall, type Harness } from '../helpers/harness.ts';
import { deferred } from '../helpers/engine.ts';

/** A provider whose service does not record: video stays agent-device's. */
const plainProvider: DeviceProvider = {
  name: 'toy-cloud',
  async acquire(request) {
    return { id: `lease-${request.slot}`, daemon: { baseUrl: `https://${request.slot}.example` }, device: `sim-${request.slot}` };
  },
  async release() {},
};

const records = (h: Harness) => h.fake.methods().filter((method) => method === 'recording.record');
/** Where a lease recording goes: a directory of its own in its handle's temp directory. */
const VIDEO_DIR = /e2e-agent-device-video-[^/]+\/[0-9a-f]{8}$/;

/**
 * A scripted provider whose service records: `start` answers `record`, and
 * each `stop` of a started recording answers what `stop` resolves to.
 */
function recordingProvider(options: {
  start?: (lease: DeviceLease, context: ProviderRecordContext) => Promise<void>;
  stop?: (context: ProviderRecordingStopContext) => Promise<ProviderRecordingResult>;
} = {}) {
  const recorded: { lease: DeviceLease; context: ProviderRecordContext }[] = [];
  const stopped: ProviderRecordingStopContext[] = [];
  const impl: DeviceProvider = {
    name: 'toy-cloud',
    async acquire(request) {
      return { id: `lease-${request.slot}`, daemon: { baseUrl: `https://${request.slot}.example` }, device: `sim-${request.slot}`, session: 'kept by the provider' };
    },
    async release() {},
    async record(lease, context): Promise<ProviderRecording> {
      recorded.push({ lease, context });
      await options.start?.(lease, context);
      return {
        startedAt: '2026-09-28T10:00:00.000Z',
        async stop(stopContext) {
          stopped.push(stopContext);
          if (options.stop !== undefined) return options.stop(stopContext);
          writeFileSync(path.join(stopContext.dir, 'replay.mp4'), 'mp4 bytes');
          return { file: 'replay.mp4' };
        },
      };
    },
  };
  return { impl, recorded, stopped };
}

/** Prepares one leased slot in a runner harness, then starts a worker on it in a harness of its own, with a handle open. */
async function leasedWorker(impl: DeviceProvider): Promise<Harness> {
  const runner = harness({ device: impl });
  const prepared = await runner.prepare();
  const worker = harness({ device: impl });
  await worker.start({ resource: prepared.resources![0]! });
  await worker.open();
  return worker;
}

/** A worker's directory of the recording `stopped` names, which every stop of one recording shares. */
function stopDirs(stopped: readonly ProviderRecordingStopContext[]): string[] {
  return stopped.map((context) => context.dir);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('device provider recording', () => {
  it('refuses a provider whose record is not a function', () => {
    const odd = { name: 'x', acquire: async () => ({}), release: async () => undefined, record: 'yes' } as unknown as DeviceProvider;
    expect(() => harness({ device: odd })).toThrow(/mobile: device provider "x" has a record that is not a function/);
  });

  it('records through the provider instead of agent-device, from the worker, with the lease id and the declared lease fields', async () => {
    vi.stubEnv('DEVICE_SERVICE_TOKEN', 't');
    const cloud = recordingProvider();
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    // The lease as it traveled to the worker: the id rode the binding, the provider's own field stayed behind.
    expect(cloud.recorded).toHaveLength(1);
    expect(cloud.recorded[0]!.lease).toEqual({ id: 'lease-0', device: 'sim-0', daemon: { baseUrl: 'https://0.example' } });
    const { signal: _signal, env, ...context } = cloud.recorded[0]!.context;
    expect(context).toEqual({ runId: 'run-1', targetName: 'ios', attemptId: expect.any(String) });
    expect(env['DEVICE_SERVICE_TOKEN']).toBe('t');
    const segments = await worker.handle.artifacts!.stopVideo!(testCall());
    expect(cloud.stopped).toHaveLength(1);
    const dir = cloud.stopped[0]!.dir;
    expect(dir).toMatch(VIDEO_DIR);
    expect(segments).toEqual([{ data: expect.any(Blob), startedAt: '2026-09-28T10:00:00.000Z' }]);
    const { data } = segments[0] as { data: Blob };
    expect(data.type).toBe('video/mp4');
    expect(await data.text()).toBe('mp4 bytes');
    // The provider's file stays for core to stream out until the handle closes, and goes with it.
    expect(existsSync(path.join(dir, 'replay.mp4'))).toBe(true);
    await worker.handle.dispose(cleanup());
    expect(existsSync(dir)).toBe(false);
    // agent-device recorded nothing, and nothing is left for the handle's close to stop.
    expect(records(worker)).toEqual([]);
    expect(cloud.stopped).toHaveLength(1);
  });

  it('passes each handle id to the provider as its recording attemptId, with a directory of its own', async () => {
    const cloud = recordingProvider();
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await worker.handle.artifacts!.stopVideo!(testCall());
    await worker.handle.dispose(cleanup());
    await worker.open({ id: 'attempt-1' });
    await worker.handle.artifacts!.startVideo!(testCall());
    await worker.handle.artifacts!.stopVideo!(testCall());
    const [first, second] = cloud.recorded.map(({ context }) => context.attemptId);
    expect(second).toBe('attempt-1');
    expect(first).not.toBe(second);
    expect(new Set(stopDirs(cloud.stopped)).size).toBe(2);
  });

  it('reports a recording the service keeps as a link', async () => {
    const cloud = recordingProvider({ stop: async () => ({ url: 'https://toy.example/replays/lease-0.mp4', mediaType: 'video/mp4' }) });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(await worker.handle.artifacts!.stopVideo!(testCall())).toEqual([
      { url: 'https://toy.example/replays/lease-0.mp4', mediaType: 'video/mp4', startedAt: '2026-09-28T10:00:00.000Z' },
    ]);
  });

  it('keeps the agent-device recording for a provider without record', async () => {
    const worker = await leasedWorker(plainProvider);
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(worker.fake.lastArgs('recording.record')).toEqual({
      platform: 'ios',
      device: 'sim-0',
      action: 'start',
      path: expect.stringMatching(/e2e-agent-device-video-[^/]+\/video-[0-9a-f]{8}\.mp4$/),
      quality: 'medium',
      recordingScope: 'device',
      hideTouches: true,
    });
    await worker.handle.artifacts!.stopVideo!(testCall());
    expect(records(worker)).toHaveLength(2);
  });

  it('keeps the agent-device recording for a worker whose device rides no lease', async () => {
    const cloud = recordingProvider();
    const worker = harness({ device: cloud.impl });
    await worker.start();
    await worker.open();
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(cloud.recorded).toEqual([]);
    expect(records(worker)).toHaveLength(1);
  });

  it('names the provider and the lease when record fails, and has nothing to stop when the handle closes', async () => {
    const cloud = recordingProvider({
      start: async () => {
        throw new Error('recording quota exceeded');
      },
    });
    const worker = await leasedWorker(cloud.impl);
    await expect(worker.handle.artifacts!.startVideo!(testCall())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'device provider "toy-cloud" could not start recording: recording quota exceeded for lease lease-0',
    });
    await worker.handle.dispose(cleanup());
    expect(cloud.stopped).toEqual([]);
    expect(records(worker)).toEqual([]);
  });

  it('cancels a start whose budget ran out, and stops the recording that came up anyway when the handle closes', async () => {
    let arrive: (() => void) | undefined;
    const cloud = recordingProvider({ start: () => new Promise<void>((resolve) => (arrive = resolve)) });
    const worker = await leasedWorker(cloud.impl);
    const budget = new AbortController();
    const starting = worker.handle.artifacts!.startVideo!(testCall(budget.signal));
    budget.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    arrive!();
    await worker.handle.dispose(cleanup());
    expect(cloud.stopped).toHaveLength(1);
  });

  it('stops a provider recording without closing its leased session when the worker is disposed with its handle open', async () => {
    const cloud = recordingProvider();
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await worker.worker.dispose(cleanup(true));
    expect(stopDirs(cloud.stopped)).toEqual([expect.stringMatching(VIDEO_DIR)]);
    expect(worker.fake.calls).toEqual([{ method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } }]);
  });

  it('keeps a recording whose stop failed, so closing the handle stops it once more', async () => {
    let failures = 1;
    const cloud = recordingProvider({
      stop: async (context) => {
        if (failures-- > 0) throw new Error('replay not ready');
        writeFileSync(path.join(context.dir, 'replay.mp4'), 'mp4 bytes');
        return { file: 'replay.mp4' };
      },
    });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'device provider "toy-cloud" recording lease lease-0 could not finish: replay not ready',
    });
    expect(cloud.stopped).toHaveLength(1);
    await worker.handle.dispose(cleanup());
    expect(cloud.stopped).toHaveLength(2);
    // Stopped for good: the next handle opens with nothing recording.
    await worker.open();
    await worker.handle.dispose(cleanup());
    expect(cloud.stopped).toHaveLength(2);
  });

  it('finishes a retained provider recording before the next handle records in the same worker', async () => {
    const stopped = deferred<ProviderRecordingResult>();
    const events: string[] = [];
    const cloud = recordingProvider({
      start: async () => { events.push('record'); },
      stop: async () => {
        if (cloud.stopped.length < 3) throw new Error('stop unavailable');
        const result = await stopped.promise;
        events.push('stopped');
        return result;
      },
    });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('stop unavailable');
    await worker.handle.dispose(cleanup());
    const opening = worker.open();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cloud.stopped).toHaveLength(3);
      expect(cloud.recorded).toHaveLength(1);
      await expect(worker.handle.artifacts!.startVideo!(testCall())).rejects.toThrow('this mobile handle was disposed');
    } finally {
      stopped.resolve({ url: 'https://toy.example/a1.mp4', mediaType: 'video/mp4' });
      await opening;
    }
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(events).toEqual(['record', 'stopped', 'record']);
    await worker.handle.artifacts!.stopVideo!(testCall());
    // The second handle's recording lands in a directory of its own.
    expect(cloud.stopped.at(-1)!.dir).not.toBe(cloud.stopped[0]!.dir);
    expect(records(worker)).toEqual([]);
  });

  it('blocks the next handle while its retained provider recording cannot stop', async () => {
    let unavailable = true;
    const cloud = recordingProvider({ stop: async () => {
      if (unavailable) throw new Error('stop unavailable');
      return { url: 'https://toy.example/a1.mp4', mediaType: 'video/mp4' };
    } });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('stop unavailable');
    await worker.handle.dispose(cleanup());
    await expect(worker.open()).rejects.toThrow('stop unavailable');
    await expect(worker.handle.artifacts!.startVideo!(testCall())).rejects.toThrow('this mobile handle was disposed');
    expect(cloud.recorded).toHaveLength(1);
    expect(cloud.stopped).toHaveLength(3);
    unavailable = false;
    await worker.open();
    expect(cloud.stopped).toHaveLength(4);
    expect(new Set(stopDirs(cloud.stopped)).size).toBe(1);
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(cloud.recorded).toHaveLength(2);
  });

  it('does not open another handle or record when a retained provider stop wait is cancelled', async () => {
    const stopped = deferred<ProviderRecordingResult>();
    const cloud = recordingProvider({ stop: async () => {
      if (cloud.stopped.length < 3) throw new Error('stop unavailable');
      return stopped.promise;
    } });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('stop unavailable');
    await worker.handle.dispose(cleanup());
    const budget = new AbortController();
    const opening = worker.open({ signal: budget.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    budget.abort();
    try {
      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect(worker.handle.artifacts!.startVideo!(testCall())).rejects.toThrow('this mobile handle was disposed');
      expect(cloud.recorded).toHaveLength(1);
      expect(cloud.stopped).toHaveLength(3);
    } finally {
      stopped.resolve({ url: 'https://toy.example/a1.mp4', mediaType: 'video/mp4' });
    }
  });

  it('resets a leased session whose native recording still cannot stop after its handle closed', async () => {
    const runner = harness({ device: plainProvider });
    const prepared = await runner.prepare();
    const worker = harness({ device: plainProvider });
    await worker.start({ resource: prepared.resources![0]! });
    let active = false;
    let failStop = true;
    const recording = (args: unknown) => {
      if ((args as { action: string }).action === 'start') {
        if (active) throw new Error('recording already active');
        active = true;
      } else {
        if (failStop) throw new Error('native recorder busy');
        active = false;
      }
      return {};
    };
    worker.fake.respond('recording.record', recording);
    worker.fake.respond('sessions.close', () => { active = false; return {}; });
    await worker.open();
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('native recorder busy');
    await worker.handle.dispose(cleanup());
    await worker.worker.dispose(cleanup(true));
    expect(worker.fake.calls.at(-1)).toEqual({ method: 'sessions.close', args: undefined });

    const replacement = harness({ device: plainProvider });
    replacement.fake.respond('recording.record', recording);
    failStop = false;
    await replacement.start({ resource: prepared.resources![0]! });
    await replacement.open();
    await replacement.handle.artifacts!.startVideo!(testCall());
    expect(await replacement.handle.artifacts!.stopVideo!(testCall())).toEqual([]);
    expect(replacement.fake.lastArgs('recording.record')).toEqual({ platform: 'ios', device: 'sim-0', action: 'stop' });
  });

  it('resets an unconfirmed native recording before another handle in the same worker', async () => {
    const worker = await leasedWorker(plainProvider);
    worker.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'stop') throw new Error('native recorder busy');
      return {};
    });
    await worker.handle.artifacts!.startVideo!(testCall());
    await worker.handle.dispose(cleanup());
    await worker.open();
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(worker.fake.methods()).toEqual(['devices.boot', 'recording.record', 'recording.record', 'sessions.close', 'recording.record']);
  });

  it('fails the next handle when its native recording reset cannot close the session', async () => {
    const worker = await leasedWorker(plainProvider);
    worker.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'stop') throw new Error('native recorder busy');
      return {};
    });
    worker.fake.respond('sessions.close', () => { throw new Error('reset failed'); });
    await worker.handle.artifacts!.startVideo!(testCall());
    await worker.handle.dispose(cleanup());
    await expect(worker.open()).rejects.toThrow('reset failed');
    await expect(worker.handle.artifacts!.startVideo!(testCall())).rejects.toThrow('this mobile handle was disposed');
    expect(worker.fake.methods()).toEqual(['devices.boot', 'recording.record', 'recording.record', 'sessions.close']);
  });

  it('keeps an unconfirmed native recording after its stop wait was cancelled', async () => {
    const worker = await leasedWorker(plainProvider);
    const stopping = deferred<void>();
    const stopped = deferred<object>();
    worker.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action !== 'stop') return {};
      stopping.resolve();
      return stopped.promise;
    });
    await worker.handle.artifacts!.startVideo!(testCall());
    const budget = new AbortController();
    const pending = worker.handle.artifacts!.stopVideo!(testCall(budget.signal));
    await stopping.promise;
    budget.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await worker.handle.dispose({ signal: budget.signal });
    await worker.worker.dispose(cleanup(true));
    try {
      expect(worker.fake.calls.at(-1)).toEqual({ method: 'sessions.close', args: undefined });
    } finally {
      stopped.resolve({});
    }
  });

  it('preserves a session after native stop succeeded even when moving its artifact fails', async () => {
    const worker = await leasedWorker(plainProvider);
    const elsewhere = path.join(mkdtempSync(path.join(tmpdir(), 'e2e-device-provider-')), 'elsewhere.mp4');
    worker.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'stop') {
        writeFileSync(elsewhere, 'video');
        // A directory where the recording's file goes: the move fails.
        const { path: target } = worker.fake.calls.find((call) => call.method === 'recording.record')!.args as { path: string };
        mkdirSync(target);
        return { outPath: elsewhere };
      }
      return {};
    });
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow();
    await worker.handle.dispose(cleanup());
    await worker.worker.dispose(cleanup(true));
    expect(worker.fake.methods()).toEqual(['devices.boot', 'recording.record', 'recording.record']);
  });

  it('clears a confirmed provider stop before rejecting its invalid artifact', async () => {
    let stops = 0;
    const cloud = recordingProvider({ stop: async () => ++stops === 1 ? { file: 'missing.mp4' } : { url: 'https://toy.example/replay.mp4', mediaType: 'video/mp4' } });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('finished without naming a file');
    await worker.handle.dispose(cleanup());
    await worker.open();
    await worker.handle.artifacts!.startVideo!(testCall());
    expect(await worker.handle.artifacts!.stopVideo!(testCall())).toEqual([
      { url: 'https://toy.example/replay.mp4', mediaType: 'video/mp4', startedAt: '2026-09-28T10:00:00.000Z' },
    ]);
    await worker.worker.dispose(cleanup(true));
    expect(cloud.stopped).toHaveLength(2);
    expect(worker.fake.methods()).toEqual(['devices.boot']);
  });

  it.each([
    ['succeeds', 2],
    ['fails again', 3],
  ] as const)('keeps the reusable session when the disposal retry %s', async (_outcome, failedStops) => {
    let stops = 0;
    const cloud = recordingProvider({ stop: async () => {
      if (++stops <= failedStops) throw new Error('stop unavailable');
      return { url: 'https://toy.example/replay.mp4', mediaType: 'video/mp4' };
    } });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    await expect(worker.handle.artifacts!.stopVideo!(testCall())).rejects.toThrow('stop unavailable');
    await worker.handle.dispose(cleanup());
    await worker.worker.dispose(cleanup(true));
    expect(cloud.stopped).toHaveLength(3);
    expect(new Set(stopDirs(cloud.stopped)).size).toBe(1);
    expect(worker.fake.methods()).toEqual(['devices.boot']);
  });

  it('closes a revoked session while the provider stop is pending and waits for the close', async () => {
    const stopping = deferred<void>();
    const stopped = deferred<ProviderRecordingResult>();
    const cloud = recordingProvider({ stop: () => { stopping.resolve(); return stopped.promise; } });
    const worker = await leasedWorker(cloud.impl);
    await worker.handle.artifacts!.startVideo!(testCall());
    const budget = new AbortController();
    const pending = worker.handle.artifacts!.stopVideo!(testCall(budget.signal));
    await stopping.promise;
    budget.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await worker.handle.dispose({ signal: budget.signal });
    const closed = deferred<void>();
    worker.fake.respond('sessions.close', () => closed.promise);
    const reuse = new AbortController();
    const disposing = worker.worker.dispose(cleanup(reuse.signal));
    try {
      expect(worker.fake.methods()).not.toContain('sessions.close');
      reuse.abort();
      expect(worker.fake.calls.at(-1)).toEqual({ method: 'sessions.close', args: undefined });
      expect(cloud.stopped).toHaveLength(1);
      stopped.resolve({ url: 'https://toy.example/replay.mp4', mediaType: 'video/mp4' });
      const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('pending')));
      expect(await Promise.race([disposing, nextTurn])).toBe('pending');
    } finally {
      stopped.resolve({ url: 'https://toy.example/replay.mp4', mediaType: 'video/mp4' });
      closed.resolve();
      await disposing;
    }
    expect(worker.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(1);
  });
});
