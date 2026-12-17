/** `@e2e-dev/core` contexts as they open: secrets a storage Blob carries, opening failures, and a dispose that races an opening. */
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launch, prepare, type Context, type Engine } from '@e2e-dev/core';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

const TOKEN = 'carried-token-7741';
/** A screen that shows the token, as an app echoes a value its stored session holds. */
const echoing = (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text: `signed in as ${TOKEN}` }];

describe('@e2e-dev/core context opening', { timeout: 30_000 }, () => {
  let dir = '';
  let launched: { dispose(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-opening-'));
    launched = [];
  });

  afterEach(async () => {
    for (const opened of launched) await opened.dispose().catch(() => undefined);
  });

  async function host<E extends Engine>(engine: E, options: Parameters<typeof launch>[1] = {}): Promise<Context<E>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  /** Storage read on a context configured with `TOKEN`, which is disposed of before the Blob is restored anywhere. */
  async function savedStorage(): Promise<Blob> {
    const saving = await launch(createFakeEngine({ scene: echoing, storage: true }).engine, { cwd: dir, secrets: { TOKEN } });
    const storage = await saving.storage.get();
    await saving.dispose();
    return storage;
  }

  it('redacts the secrets a storage Blob carries in a context restored with it through launch({ storage })', async () => {
    const storage = await savedStorage();
    const restored = await host(createFakeEngine({ scene: echoing, storage: true }).engine, { storage });
    await restored.screen.navigate('/');
    const tree = await restored.screen.tree();
    expect(tree).toContain('signed in as <secret:TOKEN>');
    expect(tree).not.toContain(TOKEN);
  });

  it('redacts them after storage.set() and on another launch with the same storage', async () => {
    const storage = await savedStorage();
    await using runtime = prepare(createFakeEngine({ scene: echoing, storage: true }).engine, { cwd: dir });
    const plain = await launch(runtime);
    await plain.screen.navigate('/');
    // Nothing configured or shared names the value yet.
    expect(await plain.screen.tree()).toContain(TOKEN);

    const sibling = await launch(runtime, { storage });
    await sibling.screen.navigate('/');
    expect(await sibling.screen.tree()).not.toContain(TOKEN);
    await sibling.dispose();
    expect(await plain.screen.tree()).toContain('signed in as <secret:TOKEN>');
    await plain.dispose();
    await runtime.dispose();

    const other = await host(createFakeEngine({ scene: echoing, storage: true }).engine);
    await other.storage.set(storage);
    await other.screen.navigate('/');
    expect(await other.screen.tree()).toContain('signed in as <secret:TOKEN>');
  });

  it.each(['launch', 'extend'])('redacts %s errors on direct and shared launches', async (stage) => {
    const SECRET = 'proxy-password-90210';
    const options = { cwd: dir, secrets: { SECRET } };
    const fail = () => { throw Object.assign(new Error(`proxy refused user:${SECRET}`, { cause: new Error(SECRET) }), { cookie: SECRET }); };
    const fake = createFakeEngine(stage === 'launch' ? { onOpen: fail } : { extend: () => fail });
    await using runtime = prepare(fake.engine, options);
    for (const open of [() => launch(fake.engine, options), () => launch(runtime)]) {
      const error = await open().then(() => undefined, (cause: Error) => cause);
      expect(error?.message).toContain('<secret:SECRET>');
      expect(error?.cause).toBeUndefined();
      expect(`${error?.message} ${error?.stack} ${JSON.stringify(error)}`).not.toContain(SECRET);
    }
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 1 });
  });

  it('redacts the screenshot path of an agent error an opening throws', async () => {
    const SECRET = 'opening-secret-5521';
    const fake = createFakeEngine({ onOpen: () => { throw new AgentError('ACTION_FAILED', 'opening failed', { screenshot: `/artifacts/${SECRET}.png` }); } });
    const error = await launch(fake.engine, { cwd: dir, secrets: { SECRET } }).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'ACTION_FAILED', screenshot: '/artifacts/<secret:SECRET>.png' });
  });

  it('keeps the successful parallel launch open when another rejects, until its caller closes it', async () => {
    const fake = createFakeEngine({
      artifacts: true,
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('open refused');
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    await first.app.open();
    const screenshot = await first.screen.screenshot('first');
    const results = await Promise.allSettled([launch(runtime), launch(runtime)]);
    await first.dispose();
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ message: expect.stringContaining('open refused') });
        continue;
      }
      await using sibling = result.value;
      expect(fake.stats()).toMatchObject({ opens: 3, closes: 2, disposes: 0 });
      expect(existsSync(screenshot)).toBe(true);
      await sibling.app.open();
    }
    expect(fake.stats()).toMatchObject({ closes: 3, disposes: 0 });
    await runtime.dispose();
    expect(fake.stats().disposes).toBe(1);
    expect(existsSync(screenshot)).toBe(false);
  });

  it('lets the first close finish while a sibling is still closing and waits for both before ending the runtime', async () => {
    const closing = gate();
    const release = gate();
    const fake = createFakeEngine({
      onClose: async (index) => {
        if (index !== 1) return;
        closing.open();
        await release.promise;
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const context = await launch(runtime);
    const sibling = await launch(runtime);
    const pending = sibling.dispose();
    await closing.promise;
    await context.dispose();
    const ending = runtime.dispose();
    expect(fake.stats().disposes).toBe(0);
    expect(sibling.dispose()).toBe(pending);
    release.open();
    await pending;
    await ending;
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it('keeps temporary artifacts until the prepared runtime closes', async () => {
    const fake = createFakeEngine({ artifacts: true });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const first = await launch(runtime);
    await first.app.open();
    const screenshot = await first.screen.screenshot('first');
    {
      await using sibling = await launch(runtime);
      await first.dispose();
      expect(existsSync(screenshot)).toBe(true);
      await sibling.app.open();
    }
    expect(existsSync(screenshot)).toBe(true);
    await runtime.dispose();
    expect(existsSync(screenshot)).toBe(false);
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 1 });
  });

  it('refuses an expired Blob or one from another engine version before the engine prepares or starts', async () => {
    const expiring = createFakeEngine({ storage: true, storageExpiresAt: '2000-01-01T00:00:00Z' });
    const expired = await (await host(expiring.engine)).storage.get();
    const newer = createFakeEngine({ storage: true, version: '2.0.0' });
    const versioned = await (await host(newer.engine)).storage.get();
    for (const [storage, code] of [[expired, 'SESSION_EXPIRED'], [versioned, 'SESSION_MISMATCH']] as const) {
      const fresh = createFakeEngine({ storage: true, preparedWorkers: 1 });
      await expect(launch(fresh.engine, { cwd: dir, storage })).rejects.toMatchObject({ code });
      expect(fresh.events).toEqual([]);
    }
  });

  it('refuses a Blob from another app once the handle names its app, before the engine restores it', async () => {
    // The engine factory holds the app, so only an open handle says where it runs.
    const other = createFakeEngine({ storage: true, app: { url: 'http://127.0.0.1:9/other' } });
    const mismatched = await (await host(other.engine)).storage.get();
    const fresh = createFakeEngine({ storage: true, preparedWorkers: 1 });
    await expect(launch(fresh.engine, { cwd: dir, storage: mismatched })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    expect(fresh.restoredStates).toEqual([]);
    expect(fresh.events).toEqual(['prepare', 'start', 'open:0', 'close:0', 'dispose', 'prepare.dispose']);
  });

  it('allows a fresh launch after the first launch rejects storage from another app', async () => {
    const source = await host(createFakeEngine({ storage: true, app: { url: 'http://127.0.0.1:9/other' } }).engine);
    const storage = await source.storage.get();
    const fake = createFakeEngine({ storage: true, preparedWorkers: 1 });
    await using runtime = prepare(fake.engine, { cwd: dir });
    await expect(launch(runtime, { storage })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    // The refused context closed its handle; the prepared engine stays for the next launch.
    expect(fake.events).toEqual(['prepare', 'start', 'open:0', 'close:0']);
    await using context = await launch(runtime);
    await context.app.open();
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 2 });
    expect(fake.restoredStates).toEqual([]);
  });

  it.each([true, false])('keeps the runtime while another context is opening, even if opening fails: %s', async (fail) => {
    const started = gate();
    const release = gate();
    const fake = createFakeEngine({
      onOpen: async (_options, index) => {
        if (index !== 1) return;
        started.open();
        await release.promise;
        if (fail) throw new Error('open refused');
      },
    });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const context = await launch(runtime);
    const opening = launch(runtime);
    await started.promise;
    await context.dispose();
    expect(fake.stats()).toMatchObject({ closes: 1, disposes: 0 });
    release.open();
    if (fail) {
      await expect(opening).rejects.toThrow('open refused');
    } else {
      const sibling = await opening;
      await sibling.app.open();
      await sibling.dispose();
    }
    expect(fake.stats().disposes).toBe(0);
    await runtime.dispose();
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 1 });
  });
});
