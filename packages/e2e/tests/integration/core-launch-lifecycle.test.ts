/** Cancellation, cleanup, storage expiry, secrets and replay on launched contexts. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTool } from '@e2e-dev/core/agent';
import { launch, prepare, secrets, type Context, type Engine } from '@e2e-dev/core';
import { z } from 'zod';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import { scripted, shop } from '../helpers/core-shop.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('@e2e-dev/core launch lifecycle', { timeout: 60_000 }, () => {
  let dir = '';
  let launched: { dispose(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-lifecycle-'));
    launched = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const opened of launched) await opened.dispose().catch(() => undefined);
  });

  async function host<E extends Engine>(engine: E, options: Parameters<typeof launch>[1] = {}): Promise<Context<E>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  const recordings = (cacheDir: string): string[] =>
    existsSync(cacheDir) ? readdirSync(cacheDir, { recursive: true }).map(String).filter((file) => file.endsWith('.json')) : [];

  it('refuses an aborted signal with CANCELLED before the engine prepares, for direct and prepared launches', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    await expect(launch(fake.engine, { cwd: dir, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.events).toEqual([]);
    await using runtime = prepare(fake.engine, { cwd: dir });
    await expect(launch(runtime, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.events).toEqual([]);
    await launch(runtime);
    expect(fake.stats()).toMatchObject({ opens: 1 });
  });

  it('blocks reuse while a timed-out launch still holds its slot', async () => {
    const resume = gate();
    const fake = createFakeEngine({ onOpen: () => resume.promise });
    const runtime = prepare(fake.engine, { cwd: dir, timeout: 100 });
    try {
      await expect(launch(runtime)).rejects.toMatchObject({ code: 'LAUNCH_TIMEOUT' });
      await expect(launch(runtime)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(fake.stats().opens).toBe(1);
    } finally {
      resume.open();
      await runtime.dispose();
    }
    expect(fake.stats().closes).toBe(1);
  });

  it.each(['prepare', 'launch'])('waits for an interrupted %s before releasing its reservation', async (stage) => {
    const blocked = gate();
    const resume = gate();
    const block = () => { blocked.open(); return resume.promise; };
    const fake = createFakeEngine({
      preparedWorkers: 1,
      ...(stage === 'prepare' ? { onStart: block } : { onOpen: block }),
    });
    const runtime = prepare(fake.engine, { cwd: dir });
    const opening = expect(launch(runtime)).rejects.toMatchObject({ code: 'CANCELLED' });
    await blocked.promise;
    const closing = runtime.dispose();
    await opening;
    expect(fake.stats().disposes).toBe(0);
    resume.open();
    await closing;
    expect(fake.events).toEqual(stage === 'prepare'
      ? ['prepare', 'start', 'dispose', 'prepare.dispose']
      : ['prepare', 'start', 'open:0', 'close:0', 'dispose', 'prepare.dispose']);
  });

  it('rejects legacy prepare before allocation and disposes incompatible workers', async () => {
    const engine = { name: 'legacy', version: '1', platform: 'custom' };
    const dispose = vi.fn();
    const reserve = vi.fn();
    await expect(launch({ ...engine, start() {}, prepare: reserve } as never)).rejects.toThrow('prepare() is no longer supported');
    expect(reserve).not.toHaveBeenCalled();
    await expect(launch({ ...engine, start: async () => ({ open: vi.fn(), dispose }) } as never, { cwd: dir })).rejects.toThrow('Replace worker.open()');
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('reports a failed close when the runtime arrives after the launch timeout', async () => {
    const fake = createFakeEngine({
      onStart: ({ signal }) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
      onDispose: () => { throw new Error('late close failed'); },
    });
    const runtime = prepare(fake.engine, { cwd: dir, timeout: 200 });
    await expect(launch(runtime)).rejects.toMatchObject({ code: 'LAUNCH_TIMEOUT' });
    await expect(runtime.dispose()).rejects.toMatchObject({ errors: [{ message: expect.stringContaining('late close failed') }] });
  });

  it('reports failed startup cleanup to the runtime owner or the direct caller', async () => {
    const fake = createFakeEngine({
      preparedWorkers: 1,
      onStart: () => { throw new Error('startup failed'); },
      onPrepareDispose: () => { throw new Error('release failed'); },
    });
    const runtime = prepare(fake.engine, { cwd: dir });
    await expect(launch(runtime)).rejects.toThrow('startup failed');
    await expect(runtime.dispose()).rejects.toMatchObject({ errors: [{ message: expect.stringContaining('release failed') }] });
    await expect(launch(fake.engine, { cwd: dir })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      errors: [{ message: expect.stringContaining('startup failed') }, { message: expect.stringContaining('release failed') }],
    });
  });

  it.each(['launch', 'restore'])('releases the slot before reporting cancellation during %s', async (stage) => {
    const blocked = gate();
    const resume = gate();
    const closing = gate();
    const release = gate();
    const events: string[] = [];
    const fake = createFakeEngine({
      storage: true, maxHandles: 1,
      onOpen: (_, index) => {
        if (index === 1 && stage === 'launch') { blocked.open(); return resume.promise; }
      },
      onRestore: () => { blocked.open(); return resume.promise; },
      onClose: async (index) => {
        if (index !== 1) return;
        closing.open();
        await release.promise;
        events.push('closed');
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    const storage = await first.storage.get();
    await first.dispose();
    const controller = new AbortController();
    const opening = launch(runtime, { storage, signal: controller.signal });
    const rejected = expect(opening.finally(() => events.push('rejected'))).rejects.toMatchObject({ code: 'CANCELLED' });
    await blocked.promise;
    controller.abort();
    resume.open();
    await closing.promise;
    release.open();
    await rejected;
    expect(events).toEqual(['closed', 'rejected']);
    await launch(runtime);
  });

  it('keeps starting the shared engine when the first caller cancels', async () => {
    const starting = gate();
    const release = gate();
    const fake = createFakeEngine({
      onStart: async () => {
        starting.open();
        await release.promise;
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const controller = new AbortController();
    const first = launch(runtime, { signal: controller.signal });
    await starting.promise;
    const second = launch(runtime);
    controller.abort();
    release.open();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    await using context = await second;
    await context.app.open();
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 1, disposes: 0 });
  });

  it('cancels only the affected context before and after its members are built', async () => {
    const aborting = new AbortController();
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 2) aborting.abort();
        return {};
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const context = await launch(runtime);
    const cancelled = new AbortController();
    await using sibling = await launch(runtime, { signal: cancelled.signal });
    cancelled.abort();
    await expect(sibling.app.open()).rejects.toMatchObject({ code: 'CANCELLED' });
    await context.app.open();
    expect(fake.stats()).toMatchObject({ opens: 2 });
    await expect(launch(runtime, { signal: aborting.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 3, closes: 1 });
  });

  it('joins the close an abort listener starts while the close cancels a running call', async () => {
    const opened: { context?: Context; joined?: Promise<void> | undefined } = {};
    let locating = false;
    const fake = createFakeEngine({
      locate: (_expression, call) => new Promise((_resolve, reject) => {
        locating = true;
        call.signal.addEventListener('abort', () => {
          opened.joined = opened.context?.dispose();
          reject(call.signal.reason);
        }, { once: true });
      }),
    });
    const context = await host(fake.engine);
    opened.context = context;
    await context.app.open();
    const running = context.screen.getByRole('button', 'Send').tap().catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(locating).toBe(true));
    const closing = context.dispose();
    await closing;
    expect(await running).toMatchObject({ code: 'CANCELLED' });
    expect(opened.joined).toBe(closing);
    expect(fake.stats()).toMatchObject({ closes: 1, disposes: 1 });
  });

  it('reports each context\'s failures on its own close and runtime failures on runtime.dispose()', async () => {
    const fake = createFakeEngine({
      onDispose: () => { throw new Error('runtime cleanup failed'); },
    });
    const runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    const second = await launch(runtime);
    fake.emit(0, { type: 'error', error: new Error('first route failed') });
    fake.emit(1, { type: 'error', error: new Error('second route failed') });
    await expect(first.dispose()).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('first route failed') }],
    });
    expect(fake.stats().disposes).toBe(0);
    const last = second.dispose();
    await expect(last).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('second route failed') }],
    });
    await expect(runtime.dispose()).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('runtime cleanup failed') }],
    });
    expect(second.dispose()).toBe(last);
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it('reports a queued engine error when runtime.dispose() closes an outstanding context', async () => {
    const fake = createFakeEngine();
    const runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    await launch(runtime);
    await first.dispose();
    queueMicrotask(() => fake.emit(1, { type: 'error', error: new Error('queued route failed') }));
    const closing = runtime.dispose();
    await expect(closing).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('queued route failed') }],
    });
    expect(runtime.dispose()).toBe(closing);
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it('reports a failed handle close only to its owner and keeps the sibling usable', async () => {
    const fake = createFakeEngine({
      onClose: (index) => {
        if (index === 0) throw new Error('first handle failed to close');
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    await using sibling = await launch(runtime);
    const closing = first.dispose();
    await expect(closing).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('first handle failed to close') }],
    });
    expect(first.dispose()).toBe(closing);
    expect(fake.stats().disposes).toBe(0);
    await sibling.app.open();
    await expect(sibling.dispose()).resolves.toBeUndefined();
    await runtime.dispose();
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it.each([true, false])('reports cleanup of a failed launch() once, with another context open: %s', async (otherOpen) => {
    const closing = gate();
    const release = gate();
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 1) throw new Error('members refused');
        return {};
      },
      onClose: async (index) => {
        if (index !== 1) return;
        closing.open();
        await release.promise;
        throw new Error('the handle did not close');
      },
    });
    const runtime = prepare(fake.engine, { cwd: dir });
    const context = await launch(runtime);
    const opening = launch(runtime);
    await closing.promise;
    if (!otherOpen) await context.dispose();
    release.open();
    const cleanup = { message: expect.stringContaining('the handle did not close') };
    await expect(opening).rejects.toThrow('members refused');
    if (otherOpen) await context.app.open();
    await expect(launch(runtime)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await context.dispose();
    await expect(runtime.dispose()).rejects.toMatchObject({ errors: [cleanup] });
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it('keeps a caught model failure to its call: the close succeeds and another agent still runs', async () => {
    const cacheless = await host(createFakeEngine({ scene: shop }).engine, { agents: { default: {}, working: { executor: scripted() } } });
    await cacheless.screen.navigate('/');
    await expect(cacheless.agent.act('checkout')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    await expect(cacheless.agent.act('checkout', { agent: 'working' })).resolves.toBeDefined();
    await expect(cacheless.dispose()).resolves.toBeUndefined();
  });

  it('refuses act options that are not a plain object', async () => {
    const context = await host(createFakeEngine({ scene: shop }).engine, { agents: { default: { executor: scripted() } } });
    for (const options of [[], 'checkout', null]) {
      await expect(context.agent.act('checkout', options as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('refuses a tool factory in launch({ agents }), since a program starts no services for one to read', async () => {
    const lookup = defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
    await expect(launch(createFakeEngine().engine, { cwd: dir, agents: { default: { tools: { lookup: () => lookup } } } as never })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('agents.default'),
    });
  });

  it('takes a secret provider, prefers a value it was given over E2E_SECRET_<NAME>, and names launch({ secrets }) for one it lacks', async () => {
    vi.stubEnv('E2E_SECRET_TOKEN', 'from-the-environment');
    vi.stubEnv('E2E_SECRET_KEY', 'overridden-provider');
    vi.stubEnv('E2E_SECRET_PIN', 'pin-from-the-environment');
    const fields = ['Token', 'Key', 'Pin'].map((name) => ({ id: name.toLowerCase(), role: 'textbox', name, value: '' }));
    const fake = createFakeEngine({ scene: () => fields });
    // An entry left undefined still reads its E2E_SECRET_<NAME>, beside ones given in code.
    const context = await host(fake.engine, { secrets: { TOKEN: 'given-in-code', KEY: () => 'from-a-provider', PIN: undefined } });
    await context.screen.navigate('/');
    await context.screen.getByLabel('Token').fill(secrets.get('TOKEN'));
    await context.screen.getByLabel('Key').fill(secrets.get('KEY'));
    await context.screen.getByLabel('Pin').fill(secrets.get('PIN'));
    expect(fake.callsOf(0, 'perform').map((call) => call.action).filter((action) => action?.kind === 'fill')).toMatchObject([
      { kind: 'fill', value: 'given-in-code' },
      { kind: 'fill', value: 'from-a-provider' },
      { kind: 'fill', value: 'pin-from-the-environment' },
    ]);
    await expect(context.screen.getByLabel('Token').fill(secrets.get('MISSING'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
      message: expect.stringContaining('launch({ secrets })'),
    });
  });

  it('keeps a provider value redacted for existing and new contexts until runtime.dispose()', async () => {
    const code = 'one-time-code-73819';
    const fake = createFakeEngine({ scene: () => [
      { id: 'code', role: 'textbox', name: 'Code', value: '' },
      { id: 'echo', role: 'paragraph', name: '', text: `Your code is ${code}` },
    ] });
    const observer = await host(fake.engine);
    await observer.app.open();
    await using runtime = prepare(fake.engine, { cwd: dir, secrets: { CODE: () => code } });
    const first = await launch(runtime);
    await using second = await launch(runtime);
    await first.app.open();
    await second.app.open();
    await first.screen.getByLabel('Code').fill(secrets.get('CODE'));
    const masked = 'Your code is <secret:CODE>';
    expect(await second.screen.tree()).toContain(masked);
    await first.dispose();
    expect(await second.screen.tree()).toContain(masked);

    await using third = await launch(runtime);
    await second.dispose();
    await third.app.open();
    expect(await third.screen.tree()).toContain(masked);
    expect(await observer.screen.tree()).toContain(masked);
    await third.dispose();
    await runtime.dispose();
    expect(await observer.screen.tree()).toContain(code);
  });

  it('refuses a storage Blob that expires while the engine prepares', async () => {
    const now = Date.now();
    using clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const expiring = createFakeEngine({ storage: true, storageExpiresAt: new Date(now + 1_000).toISOString() });
    const storage = await (await host(expiring.engine)).storage.get();
    const onPrepare = vi.fn(() => { clock.mockReturnValue(now + 1_001); });
    const slow = createFakeEngine({ storage: true, preparedWorkers: 1, onPrepare });
    await expect(launch(slow.engine, { cwd: dir, storage })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(onPrepare).toHaveBeenCalledOnce();
    expect(slow.stats()).toMatchObject({ opens: 0, disposes: 1 });
  });

  describe('context.agent cache', () => {
    const checkout = async (session: Context, agent = 'default') => {
      await session.app.open();
      const result = await session.agent.act('checkout with the coupon', { agent });
      await session.screen.getByRole('status', 'Paid').waitFor();
      return result.cache?.mode;
    };

    it('isolates recordings by context and agent name, including outside a test', async () => {
      const cacheDir = path.join(dir, 'cache');
      const executor = scripted();
      await using runtime = prepare(createFakeEngine({ scene: shop }).engine, {
        cwd: dir, cache: { dir: cacheDir, mode: 'read-write' as const },
        agents: { default: { executor }, express: { executor } },
      });
      const round = async (name?: string, agent?: string) => {
        await using session = await launch(runtime, { name });
        return await checkout(session, agent);
      };
      for (const mode of ['missed', 'self-finalized']) {
        expect(await round()).toBe(mode);
        expect(await round('checkout')).toBe(mode);
        expect(await round('checkout', 'express')).toBe(mode);
        expect(await round('coupon')).toBe(mode);
      }
      expect(executor.calls).toBe(4);
      expect(recordings(cacheDir)).toHaveLength(4);
    });

    it('uses the live redaction ledger for the agent context', async () => {
      const cacheDir = path.join(dir, 'cache');
      const round = async (TOKEN: string) => {
        await using opened = await host(createFakeEngine({ scene: shop }).engine, {
          secrets: { TOKEN }, cache: { dir: cacheDir, mode: 'read-write' },
          agents: { default: { executor: scripted(), context: `Sign in with ${TOKEN}.` } },
        });
        return await checkout(opened);
      };
      expect(await round('first-token-1234')).toBe('missed');
      expect(await round('second-token-5678')).toBe('self-finalized');
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('honors CI defaults, explicit modes and E2E_CACHE_DIR', async () => {
      vi.stubEnv('CI', 'true');
      const cacheDir = path.join(dir, 'from-env');
      vi.stubEnv('E2E_CACHE_DIR', cacheDir);
      const round = async (cache: 'read-write' | 'off' | { mode?: 'read-write' }) => {
        await using session = await host(createFakeEngine({ scene: shop }).engine, { agents: { default: { executor: scripted() } }, cache });
        return await checkout(session);
      };
      expect(await round({})).toBe('missed');
      expect(recordings(cacheDir)).toEqual([]);
      expect(await round('read-write')).toBe('missed');
      expect(recordings(cacheDir)).toHaveLength(1);
      expect(await round({})).toBe('self-finalized');
      expect(await round('off')).toBeUndefined();
    });
  });
});
