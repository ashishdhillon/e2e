import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { runLimits } from '../../src/config/agent.ts';
import { resolveAgents, resolveSecrets } from '../../src/config/resolve.ts';
import { startHost } from '../../src/run/standalone.ts';
import { launch, prepare } from '../../src/core/launch.ts';
import { type Engine, type EngineExtension, type EngineSessionHandle, type EngineSnapshot } from '../../src/engine/index.ts';
import { createHandleSession } from '../../src/engine/session.ts';
import { normalizeBaseUrl } from '../../src/internal/urls.ts';
import { replayIdentity } from '../../src/run/sessions.ts';

const signal = new AbortController().signal;
const call = { signal, timeoutMs: 1_000, origin: 'test' } as const;
const dispose = async () => undefined;
const snapshot: EngineSnapshot = {
  root: { ref: { id: 'root', revision: '1' }, role: 'heading', name: 'Account' },
  viewport: { width: 320, height: 640 },
};

/** Each launch receives the handle metadata of the requested destination. */
function engine(handle: EngineSessionHandle): Engine {
  return {
    name: 'example', version: '1', platform: 'test',
    start: async () => ({ launch: async () => handle, dispose }),
  };
}

describe('handle metadata', () => {
  it.each(['ftp://shop.test', 'https://user:pass@shop.test', 'https://shop.test/?x', 'https://shop.test/#x'])('refuses %s and closes the handle', async (baseUrl) => {
    const close = vi.fn(dispose);
    await expect(launch(engine({ baseUrl, dispose: close }))).rejects.toMatchObject({ code: 'INVALID_APP_URL' });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    ['https://shop.test', true, true],
    ['https://shop.test', false, false],
    ['file:///tmp/site/index.html', true, false],
  ] as const)('reads %s and its pixel policy once', async (baseUrl, allowed, expected) => {
    const read = vi.fn(() => allowed);
    const handle = { baseUrl, get allowPixels() { return read(); }, dispose };
    const { session, open } = createHandleSession({ engine: engine(handle), targetName: 'test', artifactsDir: tmpdir() });
    await open({ launch: async () => handle, dispose }, { signal });
    expect(session.baseUrl).toEqual(normalizeBaseUrl(baseUrl));
    expect(session.allowPixels).toBe(expected);
    expect(session.allowPixels).toBe(expected);
    expect(read).toHaveBeenCalledOnce();
    await session.close(call);
  });

  it('allows trusted tree reads while preventing agent and trace access', async () => {
    const withheld = 'outside the allowed screen';
    const handle = { dispose, observe: async () => ({ ...snapshot, withheld }) };
    const driver = engine(handle);
    await using context = await launch(driver, {
      agents: { default: { executor: { name: 'reader', runStep: async (step) => {
        await step.observe();
        return { status: 'passed', summary: 'read' };
      } } } },
    });
    expect(await context.screen.tree()).toContain('Account');
    await expect(context.agent.act('Read this screen')).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining(withheld) });
    const { session, open } = createHandleSession({ engine: driver, targetName: 'test', artifactsDir: tmpdir(), traced: true });
    await open({ launch: async () => handle, dispose }, { signal });
    const screen = vi.fn();
    session.screens.route(screen);
    session.screens.push({ ...snapshot, withheld });
    expect(await session.observe(call)).toMatchObject({ withheld });
    expect(screen).not.toHaveBeenCalled();
    await session.close(call);
  });

  it('redacts engine credentials before a prepared runtime can fail during provisioning', async () => {
    const value = 'synthetic-transport-key';
    const driver: Engine = {
      ...engine({ dispose }),
      redactions: () => [{ name: 'transport', values: [value] }],
      provision: async () => { throw new Error(`cannot connect with ${value}`); },
    };
    await using prepared = prepare(driver);
    await expect(launch(prepared)).rejects.toThrow(/cannot connect with <secret:transport>/);
  });

  it('validates client overrides before startup and on subsequent launches', async () => {
    const validateOverrides = vi.fn(() => undefined);
    const driver: Engine<unknown, string, EngineExtension, { size: number }> = { ...engine({ dispose }), validateOverrides };
    await using prepared = prepare(driver);
    await using first = await launch(prepared, { overrides: { size: 1 } });
    await using second = await launch(prepared, { overrides: { size: 2 } });
    expect(first).not.toBe(second);
    expect(validateOverrides.mock.calls).toEqual([[{ size: 1 }], [{ size: 2 }]]);
  });

  it('rejects an async validateOverrides hook synchronously', async () => {
    const driver: Engine<unknown, string, EngineExtension, { size: number }> = {
      ...engine({ dispose }),
      validateOverrides: (async () => { throw new Error('late rejection'); }) as unknown as (overrides: { size: number }) => void,
    };
    await expect(launch(driver, { overrides: { size: 1 } })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('validateOverrides() must be synchronous'),
    });
  });

  it('fails closed with POLICY_DENIED when a withheld snapshot has unavailable semantics', async () => {
    const handle: EngineSessionHandle = {
      dispose,
      observe: async () => ({
        ...snapshot,
        root: { ref: { id: 'root', revision: '1' } },
        treeUnavailable: true,
        withheld: 'outside the app',
      }),
    };
    const { session, open } = createHandleSession({ engine: engine(handle), targetName: 'test', artifactsDir: tmpdir() });
    await open({ launch: async () => handle, dispose }, { signal });
    await expect(session.observe(call)).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      message: 'outside the app',
    });
    await session.close(call);
  });

  it('skips assertion evidence when the executor returns a verdict without observing a withheld handle', async () => {
    const screenshot = vi.fn(async () => new Blob([], { type: 'image/png' }));
    const observe = vi.fn(async () => ({ ...snapshot, withheld: 'outside the app' }));
    await using context = await launch(engine({ dispose, observe, artifacts: { screenshot } }), {
      agents: { default: { executor: { name: 'judge', runStep: async () => ({ status: 'passed' as const, summary: 'ok' }) } } },
    });
    await context.agent.assert('page shows account');
    expect(observe).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('skips assertion evidence screenshot when a custom executor catches POLICY_DENIED from a withheld screen', async () => {
    const screenshot = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    const handle: EngineSessionHandle = {
      dispose,
      observe: async () => ({ ...snapshot, withheld: 'outside the app' }),
      artifacts: { screenshot },
    };
    await using context = await launch(engine(handle), {
      agents: {
        default: {
          executor: {
            name: 'catching-judge',
            runStep: async (step) => {
              try {
                await step.observe();
              } catch {
                return { status: 'blocked', summary: 'withheld', errorCode: 'POLICY_DENIED' };
              }
              return { status: 'passed', summary: 'ok' };
            },
          },
        },
      },
    });
    await expect(context.agent.assert('page shows account')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('skips assertion evidence screenshot when a later observation fails after an earlier success', async () => {
    const screenshot = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    let failObserve = false;
    const handle: EngineSessionHandle = {
      dispose,
      observe: async () => {
        if (failObserve) throw new Error('navigation interrupted observation');
        return snapshot;
      },
      artifacts: { screenshot },
    };
    await using context = await launch(engine(handle), {
      agents: {
        default: {
          executor: {
            name: 'catching-judge',
            runStep: async (step) => {
              await step.observe();
              failObserve = true;
              try {
                await step.observe();
              } catch {
                return { status: 'passed', summary: 'ignored second failure' };
              }
              return { status: 'passed', summary: 'ok' };
            },
          },
        },
      },
    });
    await context.agent.assert('page shows account');
    expect(screenshot).not.toHaveBeenCalled();
  });
});

describe('storage and replay identity', () => {
  const set = vi.fn(dispose);
  const at = (baseUrl: string) => engine({ baseUrl, dispose, storage: { get: async () => ({ data: new Blob(['data']) }), set } });
  const a = 'https://shop.test/app';
  const b = 'https://other.test/app';

  it('keeps service storage and replays stable across ports while isolating other apps', async () => {
    const service = (port: number, name = 'frontend') => ({ ...at(`http://localhost:${port}`), appIdentity: `service:${name}` });
    await using source = await launch(service(3000));
    const storage = await source.storage.get();
    await using restored = await launch(service(4000), { storage });
    expect(await restored.storage.get()).toBeInstanceOf(Blob);
    await expect(launch(service(3000, 'admin'), { storage })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    const target = { name: 'test', platform: 'test', engine: service(3000), environment: 'test' } as const;
    expect(replayIdentity(target, undefined, normalizeBaseUrl(a))).toEqual(replayIdentity(target, undefined, normalizeBaseUrl(b)));
    expect(replayIdentity({ ...target, identity: 'explicit' })).toEqual(replayIdentity({ ...target, identity: 'explicit', engine: service(4000, 'admin') }));
  });

  it('binds blobs and replays to the normalized origin and path', async () => {
    set.mockClear();
    await using source = await launch(at(a));
    const storage = await source.storage.get();
    const target = { name: 'test', platform: 'test', engine: at(a), environment: 'test' } as const;
    const replay = (url: string) => replayIdentity(target, undefined, normalizeBaseUrl(url));
    for (const url of [b, a + '/other']) {
      expect(replay(url)).not.toEqual(replay(a));
      await expect(launch(at(url), { storage })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
      await using other = await launch(at(url));
      await expect(other.storage.set(storage)).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    }
    expect(set).not.toHaveBeenCalled();
    await using restored = await launch(at('https://SHOP.test:443/app'), { storage });
    expect(await restored.storage.get()).toBeInstanceOf(Blob);
    expect(set).toHaveBeenCalledOnce();
  });

  it('shares explicit identities only within the same environment', async () => {
    const identity = 'shop';
    await using source = await launch(at(a), { identity });
    const storage = await source.storage.get();
    await using restored = await launch(at(b), { identity, storage });
    expect(await restored.storage.get()).toBeInstanceOf(Blob);
    await expect(launch(at(b), { identity, storage, environment: 'production' })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
  });
});

it('passes the same service values to provisioning and startup', async () => {
  const services = { frontend: { url: 'http://localhost:3000' } };
  const seen: unknown[] = [];
  const driver: Engine = {
    ...engine({ dispose }), service: 'frontend',
    provision: async (options) => { seen.push(options.services); return {}; },
    start: async (options) => { seen.push(options.services); return { launch: async () => ({ dispose }), dispose }; },
  };
  const agents = resolveAgents(undefined, undefined);
  const host = await startHost({
    services, signal, headed: false,
    target: { name: 'test', platform: 'test', environment: 'test', engine: driver },
    config: {
      ...resolveSecrets({}, {}), ...agents, limits: runLimits(agents.agents.values()),
      projectRoot: tmpdir(), ci: false, cache: { mode: 'off', dir: tmpdir(), store: undefined, strict: false },
      timeout: 1_000, cleanupTimeout: 1_000, launchTimeout: 1_000, actionTimeout: 1_000, assertionTimeout: 1_000,
    },
  });
  try {
    expect(seen).toEqual([services, services]);
  } finally {
    await host.close();
  }
});
