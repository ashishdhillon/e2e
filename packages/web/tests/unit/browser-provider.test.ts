/**
 * The browser provider seam without a real browser: a scripted provider and a
 * mocked CDP attach. Leases per slot and the hand-off to workers, the endpoint
 * each worker attaches to, replacement after a dropped browser, per-handle
 * leases, and release on every path.
 */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launch, prepare } from '@e2e-dev/core';
import { ConfigurationError, EngineError, type EngineDisposeOptions, type EngineProvisionOptions, type EngineProvisionResult } from '@e2e-dev/core/engine';
import type { ProviderRecordContext, ProviderRecording } from '../../src/provider-recording.ts';
import { connectChromium } from '../../src/chromium/launch.ts';
import { web, type WebEngine } from '../../src/index.ts';
import { WorkerLeases, type BrowserLease, type BrowserProvider, type BrowserReleaseContext, type BrowserRequest, type WebResource } from '../../src/provider.ts';
import { call, openHandle, startWorker, type AnySurface, type AnyWorker, chromiumOf, fakeChromium, testPage } from '../helpers/harness.ts';

vi.mock('../../src/chromium/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/chromium/launch.ts')>()),
  connectChromium: vi.fn(),
}));

// The local encoder is independent of which lease supplies the recording.
vi.mock('../../src/chromium/video.ts', () => ({
  VideoRecorder: class {
    constructor(private readonly dir: string) {}
    private armed = false;
    async arm() { this.armed = true; }
    async pageOpened() { if (this.armed) writeFileSync(path.join(this.dir, 'video.webm'), 'webm'); }
    async stop() {
      this.armed = false;
      if (!existsSync(path.join(this.dir, 'video.webm'))) return [];
      return [{ data: new Blob(['webm'], { type: 'video/webm' }), startedAt: new Date().toISOString() }];
    }
    async pageClosing() {}
    async abandon() {}
  },
}));

/** A browser whose transport can drop between operations. */
function fakeBrowser(contextId: string) {
  const browser = fakeChromium(contextId);
  return { browser, drop: () => browser.connection.close() };
}

/** A scripted provider: leases `lease-<n>` against `wss://<n>.example`, remembering every call. */
function provider(options: { scope?: 'worker' | 'attempt'; failSlot?: number; failRelease?: boolean; reconnect?: boolean; sweep?: 'open' | 'fail' } = {}) {
  const acquired: BrowserRequest[] = [];
  const released: BrowserLease[] = [];
  const open = new Map<string, BrowserLease>();
  const swept: BrowserReleaseContext[] = [];
  let sequence = 0;
  const impl: BrowserProvider = {
    name: 'toy-cloud',
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    async acquire(request) {
      acquired.push(request);
      if (request.slot === options.failSlot) throw new Error(`no capacity for slot ${request.slot}`);
      request.log('starting');
      const n = sequence++;
      const lease = {
        id: `lease-${n}`,
        cdpEndpoint: `wss://${n}.example`,
        ...(options.reconnect === true ? { reconnectEndpoint: `wss://${n}.example/reconnect` } : {}),
        // A provider's own bookkeeping never reaches a worker.
        secret: 'x'.repeat(100),
      } as BrowserLease;
      open.set(lease.id, lease);
      return lease;
    },
    async release(lease) {
      released.push(lease);
      if (options.failRelease === true) throw new Error('stop failed');
      open.delete(lease.id);
    },
    ...(options.sweep === undefined
      ? {}
      : {
          async sweep(context: BrowserReleaseContext) {
            swept.push(context);
            if (options.sweep === 'fail') throw new Error('list failed');
            const ids = [...open.keys()];
            open.clear();
            return ids;
          },
        }),
  };
  return { impl, acquired, released, swept };
}

/** A provider whose `acquire` finds no API key, as a hosted one does when its variable is unset. */
function keyless(scope: 'worker' | 'attempt'): BrowserProvider {
  return {
    name: 'keyless',
    scope,
    acquire: async () => { throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY is not set'); },
    release: async () => undefined,
  };
}
const KEYLESS_FAILURE = { code: 'INVALID_CONFIG', message: 'browser provider "keyless" could not lease a browser: TOY_API_KEY is not set' };

/** Makes `cloud` grant its next lease only after `controller` aborted: a provider whose service call ignores the abort. */
function grantLate(cloud: BrowserProvider, controller: AbortController): void {
  const acquire = cloud.acquire.bind(cloud);
  cloud.acquire = async (request) => {
    controller.abort();
    return acquire(request);
  };
}

/** Makes `cloud` hold back the lease of `slot` until `grant` is called: a service call that ignores the abort and has not answered. */
function stallSlot(cloud: BrowserProvider, slot: number): { grant: () => void } {
  const acquire = cloud.acquire.bind(cloud);
  let grant = (): void => undefined;
  const asked = new Promise<void>((resolve) => { grant = resolve; });
  cloud.acquire = async (request) => {
    if (request.slot === slot) await asked;
    return acquire(request);
  };
  return { grant };
}

const prepareOptions = (demand: number, onNotice: (line: string) => void = () => undefined): EngineProvisionOptions => ({
  runId: 'run-1',
  targetName: 'web',
  projectRoot: process.cwd(),
  headed: false,
  demand,
  signal: new AbortController().signal,
  onEvent: (event) => onNotice(event.message),
});
const cleanup = (): EngineDisposeOptions => ({ signal: new AbortController().signal });

/** What `prepare` provisioned for `cloud`, with the engine that prepared it and every line it reported. */
interface Prepared {
  readonly engine: WebEngine;
  readonly result: EngineProvisionResult<WebResource>;
  readonly lines: string[];
}

/** Requests `demand` browser slots from the provider. */
async function prepared(cloud: BrowserProvider, demand: number): Promise<Prepared> {
  const engine = web({ app: { url: 'https://app.example' }, browser: cloud });
  const lines: string[] = [];
  const result = await engine.provision!(prepareOptions(demand, (line) => lines.push(line)));
  return { engine, result, lines };
}

/** Starts the worker `prepare` handed slot `slot`, as core does in that worker's process. */
async function started({ engine, result }: Prepared, slot = 0, onNotice?: (line: string) => void): Promise<AnyWorker> {
  const data = result.resources?.[slot];
  const { worker } = await startWorker(engine, { ...(data === undefined ? {} : { resource: data }), ...(onNotice === undefined ? {} : { onEvent: (event) => onNotice(event.message) }) });
  return worker;
}

async function opened(worker: AnyWorker, signal?: AbortSignal): Promise<AnySurface> {
  return (await openHandle(worker, signal === undefined ? {} : { signal })).handle;
}

beforeEach(() => {
  vi.stubEnv('BROWSER_TOKEN', 't');
  vi.mocked(connectChromium).mockReset();
  vi.mocked(connectChromium).mockImplementation(async ({ endpoint }) => fakeBrowser(`context-${endpoint}`).browser);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('web({ browser: provider })', () => {
  it('rejects a provider without a name, the two methods, or a known scope', () => {
    expect(() => web({ app: { url: 'https://app.example' }, browser: { name: '' } as unknown as BrowserProvider })).toThrow(/non-empty `name`/);
    expect(() => web({ app: { url: 'https://app.example' }, browser: { name: 'x', acquire: async () => ({}) } as unknown as BrowserProvider })).toThrow(
      /provider "x" must implement release\(\)/,
    );
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, scope: 'run' } as unknown as BrowserProvider })).toThrow(
      /has scope "run"; use "worker" or "attempt"/,
    );
    expect(() => web({ app: { url: 'https://app.example' }, browser: provider({ scope: 'attempt' }).impl })).not.toThrow();
  });

  it('rejects downloads that are not a directory and a read() or whose dir is relative, and takes an absolute POSIX or Windows dir', () => {
    const read = async () => new Uint8Array();
    for (const downloads of [null, { dir: '', read }, { dir: '/downloads' }]) {
      expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, downloads } as unknown as BrowserProvider })).toThrow(
        /provider "toy-cloud" has downloads that are not \{ dir, read\(\) \}/,
      );
    }
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, downloads: { dir: '/downloads', read } } })).not.toThrow();
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, downloads: { dir: 'downloads', read } } })).toThrow(
      /provider "toy-cloud" has downloads.dir "downloads"; name an absolute path on the browser's machine/,
    );
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, downloads: { dir: 'C:\\Users\\kernel\\Downloads', read } } })).not.toThrow();
  });

  it.each([null, 'Authorization', {}])('rejects non-function cdpHeaders: %j', (cdpHeaders) => {
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, cdpHeaders } as unknown as BrowserProvider })).toThrow(
      /provider "toy-cloud" has a cdpHeaders that is not a function/,
    );
  });

  it('rejects a provider together with connect: two browser sources', () => {
    expect(() => web({ app: { url: 'https://app.example' }, browser: provider().impl, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/two browser sources/);
  });

  it('requires a local browser for a dedicated process', async () => {
    const cloud = provider();
    await expect(web({ app: { url: 'https://app.example' }, browser: cloud.impl }).provision!({ ...prepareOptions(1), overrides: { dedicatedProcess: true } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await using shared = prepare(web({ browser: cloud.impl, app: { url: 'https://app.example' } }));
    await expect(launch(shared, { overrides: { dedicatedProcess: true } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(cloud.acquired).toHaveLength(0);
    expect(() => web({ app: { url: 'https://app.example' }, browser: provider().impl, dedicatedProcess: true })).toThrow(/requires a local browser/);
    expect(() => web({ app: { url: 'https://app.example' }, connect: { cdpEndpoint: () => 'ws://x' }, dedicatedProcess: true })).toThrow(/requires a local browser/);
  });

  it('rejects creation-time headers, credentials, user agent, locale, and time zone with an attempt-scoped provider, as persistent connect does', () => {
    const cloud = provider({ scope: 'attempt' }).impl;
    expect(() => web({ app: { url: 'https://app.example' }, browser: cloud, headers: { 'x-preview': 'synthetic' } })).toThrow(/persistent context/);
    expect(() => web({ app: { url: 'https://app.example', basicAuth: { username: 'user', password: 'synthetic' } }, browser: cloud })).toThrow(
      /persistent context; app.basicAuth requires/,
    );
    expect(() => web({ app: { url: 'https://app.example' }, browser: cloud, userAgent: 'synthetic playwright' })).toThrow(/persistent context/);
    expect(() => web({ app: { url: 'https://app.example' }, browser: cloud, locale: 'de-DE' })).toThrow(/persistent context; locale requires/);
    expect(() => web({ app: { url: 'https://app.example' }, browser: cloud, timezoneId: 'Europe/Berlin' })).toThrow(/persistent context; timezoneId requires/);
    expect(() => web({ app: { url: 'https://app.example' }, browser: cloud, deviceScaleFactor: 2 })).toThrow(/persistent context; deviceScaleFactor requires/);
    expect(() => web({ app: { url: 'https://app.example' }, browser: provider().impl, headers: { 'x-preview': 'synthetic' } })).not.toThrow();
    expect(() => web({ app: { url: 'https://app.example', basicAuth: { username: 'user', password: 'synthetic' } }, browser: provider().impl })).not.toThrow();
  });

  it('opens handles with context replacement for worker scope and not for attempt scope, and declares a prepare for both', async () => {
    for (const scope of ['worker', 'attempt'] as const) {
      const preparation = await prepared(provider({ scope }).impl, 1);
      expect(preparation.engine.provision).toBeTypeOf('function');
      const worker = await started(preparation);
      const handle = await opened(worker);
      expect(handle.openApp).toBeTypeOf('function');
      if (scope === 'worker') {
        expect(handle.storage).toBeDefined();
      } else {
        expect(handle.storage).toBeUndefined();
        await expect(handle.reset(call())).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message:
            'context.storage.clear() is unavailable with browser provider "toy-cloud" with scope "attempt": it replaces the browser context, and the context rides one persistent context; every context already starts on a fresh browser, and scope "worker" can clear one mid-test',
        });
      }
      await worker.dispose(cleanup());
      await preparation.result.dispose?.(cleanup());
    }
  });
});

describe('worker scope', () => {
  it('leases one browser per slot at prepare, hands the declared fields to the workers, and each worker attaches to its own', async () => {
    const cloud = provider();
    const preparation = await prepared(cloud.impl, 2);
    const { result, lines } = preparation;
    expect(cloud.acquired.map((request) => [request.slot, request.slots, request.attemptId, request.runId, request.targetName])).toEqual([
      [0, 2, undefined, 'run-1', 'web'],
      [1, 2, undefined, 'run-1', 'web'],
    ]);
    expect(cloud.acquired[0]!.env['BROWSER_TOKEN']).toBe('t');
    expect(lines).toContain('toy-cloud (2 of 2): starting');
    expect(result.resources).toEqual([
      { runId: 'run-1', targetName: 'web', slot: 0, slots: 2, lease: { id: 'lease-0', cdpEndpoint: 'wss://0.example' } },
      { runId: 'run-1', targetName: 'web', slot: 1, slots: 2, lease: { id: 'lease-1', cdpEndpoint: 'wss://1.example' } },
    ]);
    // Nothing was attached in the runner: leasing is not connecting.
    expect(connectChromium).not.toHaveBeenCalled();

    // A worker attaches to the endpoint of the lease it was handed.
    const worker = await started(preparation, 1);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://1.example']);
    await (await opened(worker)).dispose(cleanup());
    await worker.dispose(cleanup());
    // The worker acquired nothing of its own, so it released nothing.
    expect(cloud.acquired).toHaveLength(2);
    expect(cloud.released).toEqual([]);

    // The runner releases what it leased, handing back the provider's own objects.
    lines.length = 0;
    await result.dispose!(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
    expect(cloud.released[0]).toHaveProperty('secret');
    expect(lines).toEqual(['toy-cloud: released 2 browser(s)']);
    await result.dispose!(cleanup());
    expect(cloud.released).toHaveLength(2);
  });

  it('leases nothing for a target with no workers', async () => {
    const cloud = provider();
    expect((await prepared(cloud.impl, 0)).result).toEqual({});
    expect(cloud.acquired).toEqual([]);
    expect(cloud.released).toEqual([]);
  });

  it('releases the slots that leased when another fails, and fails the run before any test', async () => {
    const cloud = provider({ failSlot: 1 });
    await expect(prepared(cloud.impl, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" could not lease a browser: no capacity for slot 1'),
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('treats an acquire that throws before its first await like any other failed slot', async () => {
    const sync: BrowserProvider = {
      name: 'sync',
      acquire(request) {
        if (request.slot === 1) throw new Error('token missing');
        return Promise.resolve({ id: `l-${request.slot}`, cdpEndpoint: 'wss://d.example' });
      },
      async release() {},
    };
    await expect(prepared(sync, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('token missing'),
    });
  });

  it('reports a release failure once every lease was tried', async () => {
    const cloud = provider({ failRelease: true });
    const { result } = await prepared(cloud.impl, 2);
    await expect(result.dispose!(cleanup())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'browser provider "toy-cloud" could not release browser lease-0: stop failed; could not release browser lease-1: stop failed',
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('names the rejected release alongside the acquisition failure when the rollback fails', async () => {
    const cloud = provider({ failSlot: 1, failRelease: true });
    const notice = vi.fn();
    const detail = 'browser provider "toy-cloud" could not release browser lease-0: stop failed';
    await expect(web({ app: { url: 'https://app.example' }, browser: cloud.impl }).provision!(prepareOptions(2, notice))).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      cause: expect.objectContaining({ message: 'browser provider "toy-cloud" could not lease a browser: no capacity for slot 1' }),
      message: `browser provider "toy-cloud" could not lease a browser: no capacity for slot 1\n${detail}`,
    });
    expect(notice).toHaveBeenCalledWith(`cleanup after failed prepare: ${detail}`);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('names every rejected release when the rollback fails', async () => {
    const cloud = provider({ failSlot: 2 });
    const release = vi.fn<BrowserProvider['release']>()
      .mockRejectedValueOnce(new Error('access denied'))
      .mockRejectedValueOnce(new Error('service unavailable'));
    await expect(web({ app: { url: 'https://app.example' }, browser: { ...cloud.impl, release } }).provision!(prepareOptions(3))).rejects.toThrow(
      'no capacity for slot 2\nbrowser provider "toy-cloud" could not release browser lease-0: access denied; could not release browser lease-1: service unavailable',
    );
  });

  it('gives a rollback release that ignores its signal its 30 second budget, then names it', async () => {
    const cloud = provider({ failSlot: 1 });
    const release = vi.fn<BrowserProvider['release']>(() => new Promise(() => undefined));
    const notice = vi.fn();
    vi.useFakeTimers();
    try {
      const preparing = web({ app: { url: 'https://app.example' }, browser: { ...cloud.impl, release } }).provision!(prepareOptions(2, notice)).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(29_999);
      const [lease, context] = release.mock.calls[0]!;
      expect(lease.id).toBe('lease-0');
      expect(context.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(context.signal.aborted).toBe(true);
      const detail = 'browser provider "toy-cloud" did not release browser lease-0 within 30000ms';
      expect(await preparing).toMatchObject({ code: 'ENGINE_FAILURE', cause: expect.objectContaining({ message: 'browser provider "toy-cloud" could not lease a browser: no capacity for slot 1' }), message: expect.stringMatching(new RegExp(`no capacity for slot 1\\n${detail}$`)) });
      expect(notice).toHaveBeenCalledWith(`cleanup after failed prepare: ${detail}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a rejected rollback release when a sibling release stalls past the deadline', async () => {
    const cloud = provider({ failSlot: 2, failRelease: true });
    const release = vi.fn<BrowserProvider['release']>((lease, context) => (lease.id === 'lease-0' ? cloud.impl.release(lease, context) : new Promise(() => undefined)));
    vi.useFakeTimers();
    try {
      const preparing = web({ app: { url: 'https://app.example' }, browser: { ...cloud.impl, release } }).provision!(prepareOptions(3)).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await preparing).toHaveProperty(
        'message',
        expect.stringContaining('no capacity for slot 2\nbrowser provider "toy-cloud" could not release browser lease-0: stop failed; did not release browser lease-1 within 30000ms'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a lease object handed to two slots as pending while its second release stalls', async () => {
    const shared = { id: 'lease-shared', cdpEndpoint: 'wss://shared.example' };
    let releases = 0;
    const { result } = await prepared({ name: 'toy-cloud', acquire: async () => shared, release: () => (releases++ === 0 ? Promise.resolve() : new Promise(() => undefined)) }, 2);
    const abort = new AbortController();
    const disposing = result.dispose!({ signal: abort.signal, timeoutMs: 50 });
    // The first release settles before the abort.
    await new Promise((resolve) => setTimeout(resolve, 0));
    abort.abort();
    await expect(disposing).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'browser provider "toy-cloud" did not release browser lease-shared within 50ms' });
  });

  it('stops waiting for a prepared release once the dispose signal aborts, and skips the sweep past its deadline', async () => {
    const cloud = provider({ sweep: 'open' });
    const { result } = await prepared({ ...cloud.impl, release: () => new Promise(() => undefined) }, 1);
    const abort = new AbortController();
    const disposing = result.dispose!({ signal: abort.signal, timeoutMs: 50 });
    abort.abort();
    await expect(disposing).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'browser provider "toy-cloud" did not release browser lease-0 within 50ms' });
    expect(cloud.swept).toHaveLength(0);
  });

  it('reports ENGINE_FAILURE when a configuration error settles first but another release failed otherwise', async () => {
    const cloud = provider();
    const release: BrowserProvider['release'] = async (lease) => {
      if (lease.id === 'lease-0') throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY was revoked');
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('stop failed');
    };
    const { result } = await prepared({ ...cloud.impl, release }, 2);
    const disposing = result.dispose!({ signal: new AbortController().signal, timeoutMs: 1000 });
    await expect(disposing).rejects.not.toBeInstanceOf(ConfigurationError);
    await expect(disposing).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'browser provider "toy-cloud" could not release browser lease-0: TOY_API_KEY was revoked; could not release browser lease-1: stop failed',
    });
  });

  it('refuses a lease without an id, and has nothing to release for it', async () => {
    for (const lease of [{}, { cdpEndpoint: 'wss://d.example' }, { id: 7, cdpEndpoint: 'wss://d.example' }]) {
      const released: BrowserLease[] = [];
      const odd: BrowserProvider = { name: 'odd', acquire: async () => lease as unknown as BrowserLease, release: async (granted) => { released.push(granted); } };
      await expect(prepared(odd, 1)).rejects.toMatchObject({
        message: expect.stringContaining('browser provider "odd" returned a lease without an id and a cdpEndpoint'),
      });
      expect(released).toEqual([]);
    }
  });

  it('refuses a lease with an id but no cdpEndpoint, or with a reconnectEndpoint that is not one, and releases it with the slots that leased', async () => {
    for (const bad of [{ id: 'bare' }, { id: ' ', cdpEndpoint: 'wss://d.example' }, { id: 'x', cdpEndpoint: ' ' }, { id: 'x', cdpEndpoint: 'wss://d.example', reconnectEndpoint: 7 }]) {
      const released: BrowserLease[] = [];
      const mixed: BrowserProvider = {
        name: 'mixed',
        acquire: async (request) => (request.slot === 0 ? { id: 'lease-0', cdpEndpoint: 'wss://0.example' } : (bad as unknown as BrowserLease)),
        release: async (granted) => { released.push(granted); },
      };
      await expect(prepared(mixed, 2)).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: 'browser provider "mixed" returned a lease without an id and a cdpEndpoint',
      });
      // The provider started a browser for it, so it is billed until released: the failed prepare hands back the very object.
      expect(released).toHaveLength(2);
      expect(released).toContain(bad);
    }
  });

  it('keeps a configuration error from acquire a configuration error, named after the provider', async () => {
    const preparing = prepared(keyless('worker'), 1);
    await expect(preparing).rejects.toBeInstanceOf(ConfigurationError);
    await expect(preparing).rejects.toMatchObject(KEYLESS_FAILURE);
  });

  it('releases the one lease that arrived after prepare was cancelled, under a signal of its own', async () => {
    const cloud = provider();
    const controller = new AbortController();
    grantLate(cloud.impl, controller);
    const signals: AbortSignal[] = [];
    const release = cloud.impl.release.bind(cloud.impl);
    // Fails under an aborted signal, as a fetch handed one does.
    cloud.impl.release = async (granted, context) => {
      signals.push(context.signal);
      context.signal.throwIfAborted();
      await release(granted, context);
    };
    const lines: string[] = [];
    const options = { ...prepareOptions(1, (line) => lines.push(line)), signal: controller.signal };
    await expect(web({ browser: cloud.impl, app: { url: 'http://127.0.0.1/' } }).provision!(options)).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'browser lease from "toy-cloud" cancelled',
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    expect(lines).toContain('toy-cloud: released 1 browser(s)');
    expect(lines).not.toContain('toy-cloud: leased lease-0');
  });

  it('asks the provider for nothing when prepare was cancelled before it asked', async () => {
    const cloud = provider();
    const controller = new AbortController();
    controller.abort();
    await expect(web({ browser: cloud.impl, app: { url: 'http://127.0.0.1/' } }).provision!({ ...prepareOptions(2), signal: controller.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'browser lease from "toy-cloud" cancelled',
    });
    expect(cloud.acquired).toEqual([]);
    expect(cloud.released).toEqual([]);
  });

  it('releases the granted slot as soon as prepare is cancelled, without waiting for a slot that never answers', async () => {
    const cloud = provider();
    const stalled = stallSlot(cloud.impl, 1);
    const signals: AbortSignal[] = [];
    const release = cloud.impl.release.bind(cloud.impl);
    cloud.impl.release = async (granted, context) => {
      signals.push(context.signal);
      await release(granted, context);
    };
    const controller = new AbortController();
    const lines: string[] = [];
    vi.useFakeTimers();
    try {
      let settled = false;
      const preparing = web({ browser: cloud.impl, app: { url: 'http://127.0.0.1/' } })
        .provision!({ ...prepareOptions(2, (line) => lines.push(line)), signal: controller.signal })
        .catch((cause: unknown) => cause)
        .finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(lines).toContain('toy-cloud: leased lease-0');
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      // Slot 0 went back at the abort, under the rollback's signal, while slot 1 is still unanswered.
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const detail = 'browser provider "toy-cloud" did not answer 1 browser request(s) within 30000ms';
      expect(await preparing).toMatchObject({ code: 'CANCELLED', message: `browser lease from "toy-cloud" cancelled\n${detail}` });
      expect(lines).toContain(`cleanup after failed prepare: ${detail}`);
      // The grant that lands past the budget still goes back, once, under a live signal of its own.
      stalled.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a slot granted after another failed as it arrives, once, and fails without spending the rest of the budget', async () => {
    const cloud = provider({ failSlot: 1 });
    const stalled = stallSlot(cloud.impl, 2);
    vi.useFakeTimers();
    try {
      let settled = false;
      const preparing = web({ browser: cloud.impl, app: { url: 'http://127.0.0.1/' } })
        .provision!(prepareOptions(3))
        .catch((cause: unknown) => cause)
        .finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
      expect(settled).toBe(false);
      stalled.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(await preparing).toMatchObject({ code: 'ENGINE_FAILURE', message: 'browser provider "toy-cloud" could not lease a browser: no capacity for slot 1' });
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the request of a slot still waiting on its browser as soon as another slot fails, and leaves the caller\'s signal alone', async () => {
    const cloud = provider({ failSlot: 0 });
    const acquire = cloud.impl.acquire.bind(cloud.impl);
    let waiting: AbortSignal | undefined;
    let deleted = false;
    // A service call that started a machine and waits for its CDP endpoint: only the abort makes it delete the machine and give up.
    cloud.impl.acquire = async (request) => {
      if (request.slot !== 1) return acquire(request);
      waiting = request.signal;
      return new Promise<BrowserLease>((_, reject) => {
        request.signal.addEventListener('abort', () => {
          deleted = true;
          reject(request.signal.reason as Error);
        }, { once: true });
      });
    };
    const caller = new AbortController();
    vi.useFakeTimers();
    try {
      const preparing = web({ browser: cloud.impl, app: { url: 'http://127.0.0.1/' } })
        .provision!({ ...prepareOptions(2), signal: caller.signal })
        .catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(0);
      expect(waiting?.aborted).toBe(true);
      expect(deleted).toBe(true);
      expect(caller.signal.aborted).toBe(false);
      // Slot 1 answered the abort, so the failure is slot 0's own, with nothing left unanswered and none of the budget spent.
      expect(await preparing).toMatchObject({ code: 'ENGINE_FAILURE', message: 'browser provider "toy-cloud" could not lease a browser: no capacity for slot 0' });
      expect(cloud.released).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an EngineError from acquire as ENGINE_FAILURE with the provider\'s own text, whatever its code', async () => {
    const timedOut: BrowserProvider = {
      name: 'slow',
      acquire: async () => { throw new EngineError('OPERATION_TIMEOUT', 'session API timed out', { retryable: false }); },
      release: async () => undefined,
    };
    await expect(prepared(timedOut, 1)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'browser provider "slow" could not lease a browser: session API timed out',
    });
  });

  it('fails the worker start when prepare handed it nothing it can read, or no lease', async () => {
    const cloud = provider();
    const engine = web({ app: { url: 'https://app.example' }, browser: cloud.impl });
    const malformed: unknown[] = [
      undefined,
      'not json',
      {},
      { runId: 'run-1', targetName: 'web', slot: 1, slots: 1 },
      { runId: 'run-1', targetName: 'web', slot: 0, slots: 1, lease: { id: 'x' } },
    ];
    for (const data of malformed) {
      await expect(startWorker(engine, { resource: data as WebResource })).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('browser provider "toy-cloud" prepared nothing for this worker'),
      });
    }
    await expect(startWorker(engine, { resource: { runId: 'run-1', targetName: 'web', slot: 0, slots: 1 } })).rejects.toMatchObject({
      message: expect.stringContaining('worker slot 0 has no browser "toy-cloud" leased'),
    });
    expect(connectChromium).not.toHaveBeenCalled();
  });

  it('leases a replacement in the worker once its browser dropped, releases only what the worker acquired, and the rest on dispose', async () => {
    const cloud = provider();
    const browsers: ReturnType<typeof fakeBrowser>[] = [];
    vi.mocked(connectChromium).mockImplementation(async ({ endpoint }) => {
      const fake = fakeBrowser(`context-${endpoint}`);
      browsers.push(fake);
      return fake.browser;
    });
    const preparation = await prepared(cloud.impl, 2);
    const worker = await started(preparation, 0);
    await (await opened(worker)).dispose(cleanup());
    // A connected browser is kept across handles: no new lease.
    expect(cloud.acquired).toHaveLength(2);

    browsers[0]!.drop();
    const second = await opened(worker);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://0.example', 'wss://2.example']);
    // The replacement is asked for the same slot, from the worker, with no attempt id.
    expect(cloud.acquired.at(-1)).toMatchObject({ slot: 0, slots: 2, runId: 'run-1', targetName: 'web' });
    expect(cloud.acquired.at(-1)?.attemptId).toBeUndefined();
    // The dead lease came from prepare: the runner releases it, not the worker.
    expect(cloud.released).toEqual([]);
    await second.dispose(cleanup());

    browsers[1]!.drop();
    const third = await opened(worker);
    // A dead replacement is the worker's own to release.
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-2']);
    await third.dispose(cleanup());
    await worker.dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-2', 'lease-3']);

    await preparation.result.dispose!(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-2', 'lease-3', 'lease-0', 'lease-1']);
  });

  it('opens a second context on the worker\'s browser: no lease, attach, or release of its own, and the browser outlives it', async () => {
    const cloud = provider();
    const browsers: ReturnType<typeof fakeBrowser>[] = [];
    vi.mocked(connectChromium).mockImplementation(async ({ endpoint }) => {
      const fake = fakeBrowser(`context-${endpoint}`);
      browsers.push(fake);
      return fake.browser;
    });
    const preparation = await prepared(cloud.impl, 1);
    const worker = await started(preparation);
    const first = await opened(worker);
    const second = await opened(worker);
    expect(chromiumOf(second).cookieJar().root).toBe(chromiumOf(first).cookieJar().root);
    await second.dispose(cleanup());
    expect(cloud.acquired).toHaveLength(1);
    expect(cloud.released).toEqual([]);
    expect(connectChromium).toHaveBeenCalledTimes(1);
    expect(browsers[0]!.browser.isConnected()).toBe(true);

    await first.dispose(cleanup());
    await worker.dispose(cleanup());
    await preparation.result.dispose!(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('reports the progress a replacement lease logs through the worker\'s line to the reporter', async () => {
    const cloud = provider();
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValueOnce(fake.browser);
    const lines: string[] = [];
    const worker = await started(await prepared(cloud.impl, 1), 0, (line) => lines.push(line));
    await (await opened(worker)).dispose(cleanup());
    expect(lines).toEqual([]);
    fake.drop();
    await opened(worker);
    expect(lines).toEqual(['toy-cloud: starting']);
    await worker.dispose(cleanup());
  });

  it('releases the replacement on dispose even when closing a handle failed', async () => {
    const cloud = provider();
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValueOnce(fake.browser);
    const worker = await started(await prepared(cloud.impl, 1));
    fake.drop();
    const handle = await opened(worker);
    expect(cloud.acquired).toHaveLength(2);
    vi.spyOn(handle, 'dispose').mockRejectedValueOnce(new Error('video flush failed'));
    await expect(worker.dispose(cleanup())).rejects.toThrow(/video flush failed/);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-1']);
  });

  it('gives back a replacement that arrives after the worker was disposed, and never commits it', async () => {
    const cloud = provider();
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValueOnce(fake.browser);
    const preparation = await prepared(cloud.impl, 1);
    let grant!: () => void;
    const granted = new Promise<void>((resolve) => { grant = resolve; });
    const inner = cloud.impl.acquire.bind(cloud.impl);
    let requested = false;
    cloud.impl.acquire = async (request) => { requested = true; await granted; return inner(request); };
    const worker = await started(preparation);
    fake.drop();
    const opening = expect(opened(worker)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect.poll(() => requested).toBe(true);
    // The connection's dispose waits on the pending attach; the cleanup budget cuts that short.
    await worker.dispose({ signal: AbortSignal.timeout(50) }).catch(() => undefined);
    expect(cloud.released).toEqual([]);
    grant();
    await opening;
    await expect.poll(() => cloud.released.map((lease) => lease.id)).toEqual(['lease-1']);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://0.example']);
  });

  it('fails the open, naming the provider, when no replacement can be leased', async () => {
    const cloud = provider();
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValueOnce(fake.browser);
    const worker = await started(await prepared(cloud.impl, 1));
    fake.drop();
    cloud.impl.acquire = async () => { throw new Error('quota exhausted'); };
    await expect(opened(worker)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" could not lease a browser: quota exhausted'),
    });
    await worker.dispose(cleanup());
    expect(cloud.released).toEqual([]);
  });

  it('keeps a configuration error from a replacement lease a configuration error, named after the provider', async () => {
    const cloud = provider();
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValue(fake.browser);
    const worker = await started(await prepared(cloud.impl, 1));
    fake.drop();
    cloud.impl.acquire = keyless('worker').acquire;
    const opening = opened(worker);
    await expect(opening).rejects.toBeInstanceOf(ConfigurationError);
    await expect(opening).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: 'browser provider "toy-cloud" could not lease a browser: TOY_API_KEY is not set' });
    await worker.dispose(cleanup());
  });
});

describe('attempt scope', () => {
  it('leases nothing at prepare, hands the workers their slots alone, and attaches nothing at start', async () => {
    const cloud = provider({ scope: 'attempt' });
    const preparation = await prepared(cloud.impl, 2);
    expect(preparation.result.resources).toEqual([
      { runId: 'run-1', targetName: 'web', slot: 0, slots: 2 },
      { runId: 'run-1', targetName: 'web', slot: 1, slots: 2 },
    ]);
    expect((await prepared(cloud.impl, 0)).result).toEqual({});
    const worker = await started(preparation);
    expect(cloud.acquired).toEqual([]);
    expect(connectChromium).not.toHaveBeenCalled();
    await worker.dispose(cleanup());
    await preparation.result.dispose!(cleanup());
    expect(cloud.released).toEqual([]);
  });

  it('leases a browser per handle with an id of its own, attaches to it, and releases it when the handle closes, once', async () => {
    const cloud = provider({ scope: 'attempt' });
    const lines: string[] = [];
    const worker = await started(await prepared(cloud.impl, 2), 1, (line) => lines.push(line));
    const { handle: first, events } = await openHandle(worker);
    expect(cloud.acquired.map((request) => [request.slot, request.slots, request.env['BROWSER_TOKEN']])).toEqual([[1, 2, 't']]);
    const firstId = cloud.acquired[0]!.attemptId;
    expect(firstId).toEqual(expect.any(String));
    expect(events).toContainEqual({ type: 'notice', message: 'toy-cloud: starting' });
    expect(lines).toEqual([]);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://0.example']);
    await first.dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    expect(cloud.released[0]).toHaveProperty('secret');
    await first.dispose(cleanup());
    expect(cloud.released).toHaveLength(1);

    await opened(worker);
    expect(cloud.acquired.at(-1)?.attemptId).toEqual(expect.any(String));
    expect(cloud.acquired.at(-1)?.attemptId).not.toBe(firstId);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://0.example', 'wss://1.example']);
    await worker.dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('leases the browser under the id passed to open', async () => {
    const cloud = provider({ scope: 'attempt' });
    const worker = await started(await prepared(cloud.impl, 1));
    const { handle } = await openHandle(worker, { id: 'attempt-1' });
    expect(cloud.acquired.map((request) => request.attemptId)).toEqual(['attempt-1']);
    await handle.dispose(cleanup());
    await worker.dispose(cleanup());
  });

  it('leases a browser of its own for a second handle open beside the first', async () => {
    const cloud = provider({ scope: 'attempt' });
    const worker = await started(await prepared(cloud.impl, 1));
    const first = await opened(worker);
    const second = await opened(worker);
    expect(vi.mocked(connectChromium).mock.calls.map(([target]) => target.endpoint)).toEqual(['wss://0.example', 'wss://1.example']);
    expect(chromiumOf(second).cookieJar().root).not.toBe(chromiumOf(first).cookieJar().root);
    await second.dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-1']);
    await worker.dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-1', 'lease-0']);
  });

  it('trusts every lease to be a fresh browser, even one whose default context id an earlier lease had', async () => {
    const cloud = provider({ scope: 'attempt' });
    vi.mocked(connectChromium).mockImplementation(async () => fakeBrowser('snapshot-context').browser);
    const worker = await started(await prepared(cloud.impl, 1));
    await (await opened(worker)).dispose(cleanup());
    await (await opened(worker)).dispose(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
    await worker.dispose(cleanup());
  });

  it('releases the lease when the handle fails to attach', async () => {
    const cloud = provider({ scope: 'attempt' });
    vi.mocked(connectChromium).mockRejectedValue(new Error('endpoint refused'));
    const worker = await started(await prepared(cloud.impl, 1));
    await expect(opened(worker)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(cloud.acquired).toHaveLength(1);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    await worker.dispose(cleanup());
    expect(cloud.released).toHaveLength(1);
  });

  it('fails the open, naming the provider, when the lease is refused, and has nothing to release', async () => {
    const cloud = provider({ scope: 'attempt', failSlot: 0 });
    const worker = await started(await prepared(cloud.impl, 1));
    await expect(opened(worker)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" could not lease a browser: no capacity for slot 0'),
    });
    expect(connectChromium).not.toHaveBeenCalled();
    await worker.dispose(cleanup());
    expect(cloud.released).toEqual([]);
  });

  it('asks the provider for nothing when the open was cancelled before it asked', async () => {
    const cloud = provider({ scope: 'attempt' });
    const worker = await started(await prepared(cloud.impl, 1));
    const controller = new AbortController();
    controller.abort();
    await expect(opened(worker, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(cloud.acquired).toHaveLength(0);
    await worker.dispose(cleanup());
  });

  it('reports an acquire that gave up on the cancelled open as CANCELLED, not a provider failure', async () => {
    const cloud = provider({ scope: 'attempt' });
    const worker = await started(await prepared(cloud.impl, 1));
    let requested = false;
    cloud.impl.acquire = async (request) => {
      requested = true;
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('aborted by the service client');
    };
    const controller = new AbortController();
    const opening = opened(worker, controller.signal);
    await expect.poll(() => requested).toBe(true);
    controller.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    await worker.dispose(cleanup());
    expect(cloud.released).toEqual([]);
  });

  it('gives back a lease that arrives after the open was cancelled or the worker disposed, and never commits it', async () => {
    for (const how of ['aborted', 'disposed'] as const) {
      const cloud = provider({ scope: 'attempt' });
      const worker = await started(await prepared(cloud.impl, 1));
      let grant!: () => void;
      const granted = new Promise<void>((resolve) => { grant = resolve; });
      let asked!: () => void;
      const asking = new Promise<void>((resolve) => { asked = resolve; });
      const inner = cloud.impl.acquire.bind(cloud.impl);
      cloud.impl.acquire = async (request) => { asked(); await granted; return inner(request); };
      const controller = new AbortController();
      const opening = opened(worker, controller.signal);
      // Aborted once the provider is asked: an open cancelled before it never asks at all.
      await asking;
      if (how === 'aborted') controller.abort();
      else await worker.dispose(cleanup());
      grant();
      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED', message: 'browser lease from "toy-cloud" arrived after the attempt ended' });
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
      expect(connectChromium).not.toHaveBeenCalled();
      if (how === 'aborted') {
        // The next handle starts clean and leases its own browser.
        await opened(worker);
        expect(cloud.acquired.at(-1)?.attemptId).toEqual(expect.any(String));
        await worker.dispose(cleanup());
        expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
      }
      vi.mocked(connectChromium).mockClear();
    }
  });

  it('reports a release that failed as a cleanup error, once, and never holds the lease again', async () => {
    const cloud = provider({ scope: 'attempt', failRelease: true });
    const worker = await started(await prepared(cloud.impl, 1));
    const handle = await opened(worker);
    await expect(handle.dispose(cleanup())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" could not release browser lease-0: stop failed'),
    });
    await handle.dispose(cleanup());
    await worker.dispose(cleanup());
    expect(cloud.released).toHaveLength(1);
  });
});

describe('a lease the worker cannot use', () => {
  const live = (): AbortSignal => new AbortController().signal;

  /** Slot 0's leases as its worker holds them, attached to what prepare leased in `worker` scope, with every line they report. */
  async function workerLeases(cloud: BrowserProvider): Promise<{ leases: WorkerLeases; lines: string[] }> {
    const { result } = await prepared(cloud, 1);
    const lines: string[] = [];
    const leases = new WorkerLeases(cloud, result.resources?.[0], (line) => lines.push(line));
    if (cloud.scope !== 'attempt') await leases.endpoint(live());
    return { leases, lines };
  }

  /** The worker's next lease: a replacement in `worker` scope, a handle's own in `attempt` scope. */
  const lease = (leases: WorkerLeases, signal: AbortSignal): Promise<unknown> => (leases.scope === 'worker' ? leases.endpoint(signal) : leases.leaseFor('attempt-1', signal));

  it('releases a lease that arrived after its request was cancelled under a signal of its own, not the cancelled one', async () => {
    for (const scope of ['worker', 'attempt'] as const) {
      const cloud = provider({ scope });
      const { leases, lines } = await workerLeases(cloud.impl);
      const controller = new AbortController();
      grantLate(cloud.impl, controller);
      const signals: AbortSignal[] = [];
      const release = cloud.impl.release.bind(cloud.impl);
      // Fails under an aborted signal, as a fetch handed one does.
      cloud.impl.release = async (granted, context) => {
        signals.push(context.signal);
        context.signal.throwIfAborted();
        await release(granted, context);
      };
      await expect(lease(leases, controller.signal)).rejects.toMatchObject({
        code: 'CANCELLED',
        message: `browser lease from "toy-cloud" arrived after ${scope === 'worker' ? 'the worker gave up' : 'the attempt ended'}`,
      });
      expect(cloud.released.map((granted) => granted.id)).toEqual([scope === 'worker' ? 'lease-1' : 'lease-0']);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      expect(lines).toContain('toy-cloud: released 1 browser(s)');
    }
  });

  it('names a late lease it could not release, in the cancellation and in a line to the reporter', async () => {
    for (const scope of ['worker', 'attempt'] as const) {
      const cloud = provider({ scope, failRelease: true });
      const { leases, lines } = await workerLeases(cloud.impl);
      const controller = new AbortController();
      grantLate(cloud.impl, controller);
      const id = scope === 'worker' ? 'lease-1' : 'lease-0';
      const detail = `browser provider "toy-cloud" could not release browser ${id}: stop failed`;
      await expect(lease(leases, controller.signal)).rejects.toMatchObject({
        code: 'CANCELLED',
        message: expect.stringContaining(`\n${detail}`),
      });
      expect(lines).toContain(detail);
      expect(lines).not.toContain('toy-cloud: released 1 browser(s)');
    }
  });

  it('names a late lease whose release outlasts its 30 second budget', async () => {
    const cloud = provider({ scope: 'attempt' });
    const { leases, lines } = await workerLeases(cloud.impl);
    const controller = new AbortController();
    grantLate(cloud.impl, controller);
    cloud.impl.release = () => new Promise(() => undefined);
    vi.useFakeTimers();
    try {
      const leasing = lease(leases, controller.signal).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(30_000);
      const detail = 'browser provider "toy-cloud" did not release browser lease-0 within 30000ms';
      expect(await leasing).toMatchObject({ code: 'CANCELLED', message: expect.stringContaining(`\n${detail}`) });
      expect(lines).toContain(detail);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives back a lease with an id but no cdpEndpoint, and fails the request', async () => {
    for (const scope of ['worker', 'attempt'] as const) {
      const cloud = provider({ scope });
      const { leases } = await workerLeases(cloud.impl);
      const bad = { id: 'no-endpoint' } as BrowserLease;
      cloud.impl.acquire = async () => bad;
      await expect(lease(leases, live())).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: 'browser provider "toy-cloud" returned a lease without an id and a cdpEndpoint',
      });
      expect(cloud.released).toHaveLength(1);
      expect(cloud.released[0]).toBe(bad);
    }
  });

  it('keeps a configuration error from acquire a configuration error, named after the provider', async () => {
    const { leases } = await workerLeases(keyless('attempt'));
    const leasing = lease(leases, live());
    await expect(leasing).rejects.toBeInstanceOf(ConfigurationError);
    await expect(leasing).rejects.toMatchObject(KEYLESS_FAILURE);
  });
});

describe('leases a worker left open', () => {
  it('rejects a sweep that is not a function', () => {
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, sweep: 'all' } as unknown as BrowserProvider })).toThrow(
      /provider "toy-cloud" has a sweep that is not a function/,
    );
  });

  it('has the provider sweep up a handle\'s browser once the worker died holding it', async () => {
    const cloud = provider({ scope: 'attempt', sweep: 'open' });
    const preparation = await prepared(cloud.impl, 1);
    const worker = await started(preparation);
    await opened(worker);
    // The worker is killed here: neither the handle nor the worker is disposed.
    await preparation.result.dispose!(cleanup());
    expect(cloud.swept).toHaveLength(1);
    expect(cloud.swept[0]).toMatchObject({ runId: 'run-1', targetName: 'web' });
    expect(cloud.swept[0]!.env['BROWSER_TOKEN']).toBe('t');
    expect(preparation.lines).toEqual(['toy-cloud: released 1 browser(s) a worker left open: lease-0']);
    await worker.dispose(cleanup());
  });

  it('sweeps after releasing what prepare leased, so only a dead worker\'s replacement is left to find', async () => {
    const cloud = provider({ sweep: 'open' });
    const fake = fakeBrowser('context');
    vi.mocked(connectChromium).mockResolvedValueOnce(fake.browser);
    const preparation = await prepared(cloud.impl, 1);
    const worker = await started(preparation);
    await (await opened(worker)).dispose(cleanup());
    fake.drop();
    await opened(worker);
    preparation.lines.length = 0;
    await preparation.result.dispose!(cleanup());
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    expect(preparation.lines).toEqual(['toy-cloud: released 1 browser(s)', 'toy-cloud: released 1 browser(s) a worker left open: lease-1']);
    await worker.dispose(cleanup());
  });

  it('logs nothing when every worker gave its leases back, and sweeps nothing for a target with no workers', async () => {
    const cloud = provider({ scope: 'attempt', sweep: 'open' });
    const preparation = await prepared(cloud.impl, 1);
    const worker = await started(preparation);
    await (await opened(worker)).dispose(cleanup());
    await worker.dispose(cleanup());
    await preparation.result.dispose!(cleanup());
    expect(cloud.swept).toHaveLength(1);
    expect(preparation.lines).toEqual([]);

    expect((await prepared(cloud.impl, 0)).result.dispose).toBeUndefined();
    expect(cloud.swept).toHaveLength(1);
  });

  it('sweeps even when a release failed and reports the release failure, and only logs a sweep that failed', async () => {
    const failing = provider({ failRelease: true, sweep: 'open' });
    const { result } = await prepared(failing.impl, 1);
    await expect(result.dispose!(cleanup())).rejects.toMatchObject({ message: expect.stringContaining('could not release browser lease-0: stop failed') });
    expect(failing.swept).toHaveLength(1);

    const broken = provider({ scope: 'attempt', sweep: 'fail' });
    const sweeper = await prepared(broken.impl, 1);
    await expect(sweeper.result.dispose!(cleanup())).resolves.toBeUndefined();
    expect(sweeper.lines).toEqual(['toy-cloud: could not release the browsers a worker left open: list failed']);
  });

  it('sweeps nothing when prepare failed and no worker started', async () => {
    const cloud = provider({ failSlot: 0, sweep: 'open' });
    await expect(prepared(cloud.impl, 1)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(cloud.swept).toEqual([]);
  });
});

describe('recording', () => {
  /** A provider that records: `stop` writes `replay.mp4`, or whatever name it is told to report. */
  function recordingProvider(options: { failStart?: boolean; report?: string } = {}) {
    const cloud = provider();
    const recorded: { lease: BrowserLease; context: ProviderRecordContext }[] = [];
    const stopped: string[] = [];
    const impl: BrowserProvider = {
      ...cloud.impl,
      async record(lease, context): Promise<ProviderRecording> {
        recorded.push({ lease, context });
        if (options.failStart === true) throw new Error('recordings unavailable');
        return {
          startedAt: '2026-09-28T10:00:00.000Z',
          async stop({ dir }) {
            stopped.push(lease.id);
            writeFileSync(path.join(dir, 'replay.mp4'), 'mp4');
            return options.report === undefined ? { file: 'replay.mp4' } : { file: options.report };
          },
        };
      },
    };
    return { impl, recorded, stopped };
  }

  /** A worker holding slot 0's lease, with one handle open on it. */
  async function recordingWorker(impl: BrowserProvider) {
    const worker = await started(await prepared(impl, 1));
    return { worker, handle: await opened(worker) };
  }

  it('rejects a record that is not a function', () => {
    expect(() => web({ app: { url: 'https://app.example' }, browser: { ...provider().impl, record: 'yes' } as unknown as BrowserProvider })).toThrow(/record that is not a function/);
  });

  it('records the handle through the provider instead of the screencast, as one segment in a directory of its own under the handle\'s', async () => {
    const cloud = recordingProvider();
    const { worker, handle } = await recordingWorker(cloud.impl);
    await handle.artifacts.startVideo!(call());
    expect(cloud.recorded.map(({ lease, context }) => [lease.id, typeof context.attemptId, context.runId, context.targetName])).toEqual([['lease-0', 'string', 'run-1', 'web']]);
    const segments = await handle.artifacts.stopVideo!(call());
    expect(segments).toEqual([{ data: expect.any(Blob), startedAt: '2026-09-28T10:00:00.000Z' }]);
    const [segment] = segments;
    if (segment === undefined || !('data' in segment)) throw new Error('expected one video file');
    expect(segment.data.type).toBe('video/mp4');
    expect(await segment.data.text()).toBe('mp4');
    expect(readdirSync(handle.dir, { recursive: true, encoding: 'utf8' }).filter((name) => /\.(mp4|webm)$/.test(name))).toEqual([expect.stringMatching(/^[0-9a-f]{8}\/replay\.mp4$/)]);
    await handle.dispose(cleanup());
    expect(cloud.stopped).toEqual(['lease-0']);
    await worker.dispose(cleanup());
  });

  it('names the recording by the id passed to open', async () => {
    const cloud = recordingProvider();
    const worker = await started(await prepared(cloud.impl, 1));
    const { handle } = await openHandle(worker, { id: 'attempt-1' });
    await handle.artifacts.startVideo!(call());
    await handle.artifacts.stopVideo!(call());
    expect(cloud.recorded.map(({ context }) => context.attemptId)).toEqual(['attempt-1']);
    await handle.dispose(cleanup());
    await worker.dispose(cleanup());
  });

  it('turns a recording the provider keeps into a link segment, with nothing written locally', async () => {
    const linking: BrowserProvider = {
      ...provider().impl,
      async record(): Promise<ProviderRecording> {
        return { startedAt: '2026-09-28T10:00:00.000Z', stop: async () => ({ url: 'https://recordings.example/r1.mp4', mediaType: 'video/mp4' }) };
      },
    };
    const { worker, handle } = await recordingWorker(linking);
    await handle.artifacts.startVideo!(call());
    expect(await handle.artifacts.stopVideo!(call())).toEqual([
      { url: 'https://recordings.example/r1.mp4', mediaType: 'video/mp4', startedAt: '2026-09-28T10:00:00.000Z' },
    ]);
    await worker.dispose(cleanup());
  });

  it('records through the provider for only the first of two handles opening at once', async () => {
    const cloud = recordingProvider();
    const worker = await started(await prepared(cloud.impl, 1));
    const [first, second] = await Promise.all([opened(worker), opened(worker)]);
    await Promise.all([first.artifacts.startVideo!(call()), second.artifacts.startVideo!(call())]);
    expect(cloud.recorded).toHaveLength(1);
    await Promise.all([testPage(first), testPage(second)]);
    const segments = await Promise.all([first.artifacts.stopVideo!(call()), second.artifacts.stopVideo!(call())]);
    expect(segments.flat().map((segment) => ('data' in segment ? segment.data.type : segment.url)).toSorted()).toEqual(['video/mp4', 'video/webm']);
    await worker.dispose(cleanup());
  });

  it('records the screencast when the provider does not record', async () => {
    const { worker, handle } = await recordingWorker(provider().impl);
    await handle.artifacts.startVideo!(call());
    await testPage(handle);
    const segments = await handle.artifacts.stopVideo!(call());
    expect(segments).toHaveLength(1);
    const [segment] = segments;
    if (segment === undefined || !('data' in segment)) throw new Error('expected one video file');
    expect(segment.data.type).toBe('video/webm');
    expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(true);
    await worker.dispose(cleanup());
  });

  it('stops a recording the handle never collected when the handle closes', async () => {
    const cloud = recordingProvider();
    const { worker, handle } = await recordingWorker(cloud.impl);
    await handle.artifacts.startVideo!(call());
    await handle.dispose(cleanup());
    expect(cloud.stopped).toEqual(['lease-0']);
    await worker.dispose(cleanup());
  });

  it('stops a recording that started after the handle closed, and keeps nothing of it', async () => {
    const cloud = recordingProvider();
    let resume!: () => void;
    const record = cloud.impl.record!.bind(cloud.impl);
    const late: BrowserProvider = {
      ...cloud.impl,
      async record(lease, context) {
        await new Promise<void>((resolve) => { resume = resolve; });
        return record(lease, context);
      },
    };
    const { worker, handle } = await recordingWorker(late);
    const starting = expect(handle.artifacts.startVideo!(call())).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
    await handle.dispose(cleanup());
    await starting;
    // The start gave up when the handle closed; the recording that arrives after is stopped in the background.
    resume();
    await expect.poll(() => cloud.stopped).toEqual(['lease-0']);
    await worker.dispose(cleanup());
  });

  it('reports a recording that failed to start once the handle was cancelled as CANCELLED, not a provider failure', async () => {
    const cancelling: BrowserProvider = {
      ...provider().impl,
      async record() {
        throw new Error('aborted by the signal');
      },
    };
    const { result } = await prepared(cancelling, 1);
    const leases = new WorkerLeases(cancelling, result.resources?.[0], () => undefined);
    const lease = (): BrowserLease | undefined => result.resources?.[0]?.lease;
    const controller = new AbortController();
    controller.abort();
    await expect(leases.recorder('a1', lease)!(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(leases.recorder('a1', lease)!(new AbortController().signal)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('refuses, at the start and named, a recording without a start time and a stop', async () => {
    const malformed = await recordingWorker({ ...provider().impl, record: async () => undefined as unknown as ProviderRecording });
    await expect(malformed.handle.artifacts.startVideo!(call())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" returned a recording of browser lease-0 without a start time and a stop()'),
    });
    await malformed.worker.dispose(cleanup());
  });

  it('shares a stop that timed out and is still in flight, so closing the handle never stops a recording twice', async () => {
    let stops = 0;
    let finish!: () => void;
    const slow: BrowserProvider = {
      ...provider().impl,
      async record(): Promise<ProviderRecording> {
        return {
          startedAt: '2026-09-28T10:00:00.000Z',
          async stop({ dir }) {
            stops += 1;
            await new Promise<void>((resolve) => { finish = resolve; });
            writeFileSync(path.join(dir, 'replay.mp4'), 'mp4');
            return { file: 'replay.mp4' };
          },
        };
      },
    };
    const { worker, handle } = await recordingWorker(slow);
    await handle.artifacts.startVideo!(call());
    // The cleanup budget runs out while the provider is still stopping; the close then waits for that same stop.
    const budget = new AbortController();
    const collecting = handle.artifacts.stopVideo!(call({ signal: budget.signal }));
    await vi.waitFor(() => expect(stops).toBe(1));
    budget.abort();
    await expect(collecting).rejects.toMatchObject({ code: 'CANCELLED' });
    const closing = handle.dispose(cleanup());
    finish();
    await closing;
    expect(stops).toBe(1);
    await worker.dispose(cleanup());
  });

  it('keeps a recording whose stop failed, so closing the handle stops it once more', async () => {
    const cloud = recordingProvider();
    let failures = 1;
    const record = cloud.impl.record!.bind(cloud.impl);
    const flaky: BrowserProvider = {
      ...cloud.impl,
      async record(lease, context) {
        const recording = await record(lease, context);
        return {
          startedAt: recording.startedAt,
          async stop(stopContext) {
            if (failures-- > 0) throw new Error('download interrupted');
            return recording.stop(stopContext);
          },
        };
      },
    };
    const { worker, handle } = await recordingWorker(flaky);
    await handle.artifacts.startVideo!(call());
    await expect(handle.artifacts.stopVideo!(call())).rejects.toThrow('download interrupted');
    await handle.dispose(cleanup());
    expect(cloud.stopped).toEqual(['lease-0']);
    await worker.dispose(cleanup());
  });

  it('names the provider when a recording cannot start, and refuses a stop that names no file it wrote', async () => {
    const failing = await recordingWorker(recordingProvider({ failStart: true }).impl);
    await expect(failing.handle.artifacts.startVideo!(call())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('browser provider "toy-cloud" could not start recording browser lease-0: recordings unavailable'),
    });
    await failing.worker.dispose(cleanup());
    for (const report of ['../escape.mp4', 'missing.mp4']) {
      const { worker, handle } = await recordingWorker(recordingProvider({ report }).impl);
      await handle.artifacts.startVideo!(call());
      await expect(handle.artifacts.stopVideo!(call())).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('browser provider "toy-cloud" recording lease lease-0 finished without naming a file it wrote'),
      });
      await worker.dispose(cleanup());
    }
  });
});

it.each(['worker', 'attempt'] as const)('resolves CDP credentials from the worker environment in %s scope', async (scope) => {
  const toy = provider({ scope });
  const cdpHeaders = vi.fn(async (_lease: BrowserLease, context: BrowserRequest) => ({ Authorization: context.env['WORKER_TOKEN']! }));
  const cloud = { ...toy.impl, cdpHeaders };
  const preparation = await prepared(cloud, 1);
  expect(cdpHeaders).not.toHaveBeenCalled();
  // The worker's process holds the token; the data prepare hands over never carries it.
  vi.stubEnv('WORKER_TOKEN', 'worker-secret');
  expect(JSON.stringify(preparation.result.resources)).not.toContain('worker-secret');
  const worker = await started(preparation);
  await opened(worker);
  expect(connectChromium).toHaveBeenCalledWith({ endpoint: 'wss://0.example', headers: { Authorization: 'worker-secret' } }, expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) }));
  expect(cdpHeaders).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'lease-0' }), expect.objectContaining({ env: expect.objectContaining({ WORKER_TOKEN: 'worker-secret' }) }));
  await worker.dispose(cleanup());
  await preparation.result.dispose!(cleanup());
});

it('accepts endpoint and handshake headers together from a connect resolver', async () => {
  const target = { endpoint: 'wss://authenticated.example', headers: { Authorization: 'synthetic-token' } };
  const { worker } = await startWorker({ connect: { cdpEndpoint: async () => target } });
  expect(connectChromium).toHaveBeenCalledWith(target, expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) }));
  await worker.dispose(cleanup());
});

it.each([false, true])('retains per-handle CDP credentials on reconnect, dedicated endpoint %s', async (reconnect) => {
  const toy = provider({ scope: 'attempt', reconnect });
  const headers = { Authorization: 'synthetic-reconnect-token' };
  const cdpHeaders = vi.fn(async () => headers);
  const cloud = { ...toy.impl, cdpHeaders };
  const browsers: ReturnType<typeof fakeBrowser>[] = [];
  vi.mocked(connectChromium).mockImplementation(async () => {
    const browser = fakeBrowser('same-browser');
    browsers.push(browser);
    return browser.browser;
  });
  const preparation = await prepared(cloud, 1);
  const worker = await started(preparation);
  const handle = await opened(worker);
  browsers[0]!.drop();
  await expect(handle.guard(call(), 'probe', async () => 'recovered')).resolves.toBe('recovered');
  expect(connectChromium).toHaveBeenNthCalledWith(2, { endpoint: reconnect ? 'wss://0.example/reconnect' : 'wss://0.example', headers }, expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) }));
  expect(cdpHeaders).toHaveBeenCalledTimes(2);
  // Recovery is the same browser: no second lease, and one release.
  expect(toy.acquired).toHaveLength(1);
  await worker.dispose(cleanup());
  expect(toy.released.map((lease) => lease.id)).toEqual(['lease-0']);
  await preparation.result.dispose!(cleanup());
});
