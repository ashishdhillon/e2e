/**
 * Attaching to an agent-device session the user opened, with no option of
 * its own: `AGENT_DEVICE_SESSION` names one and fails closed, and the
 * `session` option attaches when a session of that name is open, else stays
 * the prefix of the run's own sessions. How the session is resolved, what
 * `provision` and a worker do on it, that nothing the engine does ends it or
 * touches its daemon, and that one process drives it once at a time.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { AppError } from 'agent-device';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { attachTarget } from '../../src/attach.ts';
import type { MobileResource } from '../../src/bindings.ts';
import { mobile } from '../../src/engine.ts';
import { surfaceOf } from '../../src/handle.ts';
import type { DeviceProvider } from '../../src/provider.ts';
import { cleanup, contextOn, disposeHarnesses, harness, HOST_TAG, IOS_TARGET, openHandle, operation, OWNER, type Harness, type HarnessOptions } from '../helpers/harness.ts';

beforeEach(() => {
  // The claim key and device pin read these; a developer's shell must not change them.
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', '');
  vi.stubEnv('AGENT_DEVICE_STATE_DIR', '');
  vi.stubEnv('AGENT_DEVICE_SESSION', '');
  vi.stubEnv('E2E_DEVICE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const UDID = '0F5D8E2A-6B7C-4D3E-9A1B-2C3D4E5F6A7B';
const CLAIMS = Symbol.for('e2e.mobile.attachedSessions');

/** An open session as agent-device's `session list` reports it; pass `null` for `address` to simulate an older daemon. */
const open = (name: string, device: { id?: string; name?: string; platform?: string; kind?: string } = {}, address: string | null = name) => ({
  name,
  ...(address === null ? {} : { address }),
  createdAt: 0,
  device: { platform: 'ios', id: UDID, name: 'iPhone 17', kind: 'simulator', ...device },
  identifiers: {},
});

const daemonNotRunning = (): AppError => new AppError('COMMAND_FAILED', 'daemon not running', { reason: 'daemon-not-running' });

/** A harness attached through `AGENT_DEVICE_SESSION=mine`, whose daemon has `sessions` open. */
function attached(sessions: readonly unknown[], options: HarnessOptions = {}): Harness {
  vi.stubEnv('AGENT_DEVICE_SESSION', 'mine');
  const h = harness(options);
  h.fake.respond('sessions.list', () => sessions);
  return h;
}

/** A harness with `session: 'mine'`, whose daemon has `sessions` open. */
function named(sessions: readonly unknown[], options: HarnessOptions = {}): Harness {
  const h = harness({ session: 'mine', ...options });
  h.fake.respond('sessions.list', () => sessions);
  return h;
}

const count = (h: Harness, method: string): number => h.fake.methods().filter((called) => called === method).length;
const daemonStarts = (h: Harness): MockInstance => vi.spyOn(h.runtime, 'ensureDaemon');

/** Nothing the engine did changed the attached session or its daemon. */
function untouched(h: Harness, starts: MockInstance): void {
  expect(starts).not.toHaveBeenCalled();
  for (const method of ['devices.boot', 'command.prepare', 'sessions.close', 'apps.close']) expect(count(h, method), method).toBe(0);
}

/** The error `pending` rejects with; fails the test when it resolves. */
async function rejection(pending: Promise<unknown>): Promise<Error> {
  try {
    await pending;
  } catch (cause) {
    return cause as Error;
  }
  throw new Error('expected a rejection');
}

const farm = {
  name: 'farm',
  acquire: async () => ({ id: 'lease-1', daemon: { baseUrl: 'http://10.0.0.7:4700' } }),
  release: async () => undefined,
} satisfies DeviceProvider;

describe('naming the session', () => {
  const bound = async (h: Harness): Promise<string | undefined> => (await h.prepare()).resources?.[0]?.binding.deviceId;

  it('takes a trimmed AGENT_DEVICE_SESSION over the `session` option', async () => {
    vi.stubEnv('AGENT_DEVICE_SESSION', '  from-env  ');
    const h = harness({ session: 'from-option' });
    h.fake.respond('sessions.list', () => [open('from-env', { id: 'ENV' }), open('from-option', { id: 'OPTION' })]);
    expect(await bound(h)).toBe('ENV');
  });

  it('ignores a blank AGENT_DEVICE_SESSION', async () => {
    vi.stubEnv('AGENT_DEVICE_SESSION', '   ');
    const h = named([open('mine')]);
    expect(await bound(h)).toBe(UDID);
    await disposeHarnesses();

    const own = harness({ device: 'iPhone 17' });
    const starts = daemonStarts(own);
    await own.prepare();
    expect(own.fake.methods()).not.toContain('sessions.list');
    expect(starts).toHaveBeenCalledOnce();
  });

  it('ignores AGENT_DEVICE_SESSION and `session` on a device provider\'s target, as it ignores E2E_DEVICE', async () => {
    vi.stubEnv('AGENT_DEVICE_SESSION', 'mine');
    const h = harness({ device: farm, session: 'mine' });
    expect(await attachTarget(h.runtime, new AbortController().signal)).toBeUndefined();
    expect(h.fake.methods()).not.toContain('sessions.list');
  });

  it('adds no option of its own', () => {
    expect(() => mobile({ platform: 'ios', attachSession: 'mine' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('attachSession') }));
  });
});

describe('resolving the session', () => {
  const resolved = async (h: Harness): Promise<MobileResource> => (await h.prepare()).resources![0]!;

  it('matches the address first, then the name, and drives the session by its address', async () => {
    vi.stubEnv('AGENT_DEVICE_SESSION', 'cwd:abc:default');
    const byAddress = harness();
    byAddress.fake.respond('sessions.list', () => [open('default', {}, 'cwd:abc:default')]);
    expect((await resolved(byAddress)).session).toBe('cwd:abc:default');
    await disposeHarnesses();

    vi.stubEnv('AGENT_DEVICE_SESSION', 'default');
    const byName = harness();
    byName.fake.respond('sessions.list', () => [open('default', {}, 'cwd:abc:default')]);
    expect(await resolved(byName)).toEqual({
      binding: { deviceId: UDID, device: 'iPhone 17', session: 'cwd:abc:default', attached: true },
      session: 'cwd:abc:default',
      runId: 'run-1',
      targetName: 'ios',
    });
    await disposeHarnesses();

    // An exact address wins over another session's name.
    vi.stubEnv('AGENT_DEVICE_SESSION', 'x');
    const both = harness();
    both.fake.respond('sessions.list', () => [open('x', { id: 'A' }, 'cwd:1:x'), open('y', { id: 'B' }, 'x')]);
    expect((await resolved(both)).binding.deviceId).toBe('B');
    await disposeHarnesses();

    // A daemon older than `address` addresses a session by its name; the list is read under e2e's own session.
    const old = attached([open('mine', {}, null)]);
    expect((await resolved(old)).session).toBe('mine');
    expect(old.sessions).toEqual(['e2e-inventory']);
    await disposeHarnesses();

    // Nor under the `session` option, whichever names the session.
    const prefixed = attached([open('mine')], { session: 'qa' });
    await prefixed.prepare();
    expect(prefixed.sessions).toEqual(['e2e-inventory']);
    await disposeHarnesses();
    vi.stubEnv('AGENT_DEVICE_SESSION', '');
    const option = named([open('mine')]);
    await option.prepare();
    expect(option.sessions).toEqual(['e2e-inventory']);
  });

  it('refuses a name two open sessions share, listing each by address, through either way of naming it', async () => {
    const mixed = [open('mine', { name: 'iPhone 17' }, 'cwd:a:mine'), open('mine', { name: 'Pixel 9', platform: 'android' }, 'cwd:b:mine')];
    const viaEnv = attached(mixed);
    const starts = daemonStarts(viaEnv);
    await expect(viaEnv.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: '2 open agent-device sessions are named "mine" ("cwd:a:mine" (iPhone 17), "cwd:b:mine" (Pixel 9)); pass one by its address',
    });
    untouched(viaEnv, starts);
    vi.stubEnv('AGENT_DEVICE_SESSION', '');
    const samePlatform = [open('mine', { name: 'iPhone 17' }, 'cwd:a:mine'), open('mine', { name: 'iPhone 16e' }, 'cwd:b:mine')];
    const viaOption = named(samePlatform);
    const optionStarts = daemonStarts(viaOption);
    await expect(viaOption.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: '2 open agent-device sessions are named "mine" ("cwd:a:mine" (iPhone 17), "cwd:b:mine" (iPhone 16e)); pass one by its address',
    });
    untouched(viaOption, optionStarts);
  });

  it('refuses an AGENT_DEVICE_SESSION that is not open, listing the open ones a user could attach to, without starting a daemon', async () => {
    const h = attached([
      open('other', { name: 'iPhone 16e' }),
      open('droid', { platform: 'android', name: 'Pixel 9' }),
      open(`e2e-${OWNER}-run_9-${IOS_TARGET}-0`),
    ]);
    const starts = daemonStarts(h);
    await expect(h.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: 'agent-device session "mine" (AGENT_DEVICE_SESSION) is not open (open ios sessions: "other" (iPhone 16e)); open it first (`npx agent-device open <app> --session mine`), or unset AGENT_DEVICE_SESSION',
    });
    untouched(h, starts);
    const none = attached([]);
    await expect(none.prepare()).rejects.toMatchObject({ message: expect.stringContaining('is not open (no ios session is open)') });
  });

  it('fails cleanly when the daemon holding AGENT_DEVICE_SESSION does not answer, and never starts one', async () => {
    const h = attached([]);
    h.fake.respond('sessions.list', () => {
      throw new AppError('COMMAND_FAILED', 'daemon not running');
    });
    const starts = daemonStarts(h);
    await expect(h.prepare()).rejects.toMatchObject({ message: expect.stringContaining('daemon not running') });
    await expect(h.start({ resource: null })).rejects.toMatchObject({ message: expect.stringContaining('daemon not running') });
    untouched(h, starts);
  });

  it('refuses a session an e2e run opened for itself', async () => {
    for (const session of [`e2e-${OWNER}-run_9-${IOS_TARGET}-0`, `e2e-h${HOST_TAG}-p2000000000-ctx-0123abcd`, `e2e-${OWNER}-boot-0123abcd`, `qa-${OWNER}-run_9-${IOS_TARGET}-0`]) {
      vi.stubEnv('AGENT_DEVICE_SESSION', session);
      const h = harness();
      h.fake.respond('sessions.list', () => [open(session)]);
      await expect(h.prepare(), session).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message: `cannot attach to "${session}" because it is a session an e2e run opened for itself; name a session you opened`,
      });
    }
    vi.stubEnv('AGENT_DEVICE_SESSION', '');
    const owned = `e2e-${OWNER}-run_9-${IOS_TARGET}-0`;
    const viaOption = harness({ session: owned });
    viaOption.fake.respond('sessions.list', () => [open(owned)]);
    await expect(viaOption.prepare()).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });

  it('refuses AGENT_DEVICE_SESSION on another platform, naming its device and the target', async () => {
    const droid = open('mine', { platform: 'android', name: 'Pixel 9', id: 'emulator-5554' });
    const message = 'agent-device session "mine" runs on Pixel 9, an android device, but target "ios" (ios) drives ios; pick an android target with --target, or attach an ios session';
    const h = attached([droid]);
    await expect(h.prepare()).rejects.toMatchObject({ code: 'INVALID_CONFIG', message });
    expect(count(h, 'devices.boot')).toBe(0);
  });

  it('refuses E2E_DEVICE naming another device, and takes it when it names the session\'s device by id or name', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 16e');
    await expect(attached([open('mine')]).prepare()).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: `agent-device session "mine" runs on iPhone 17 (${UDID}), but E2E_DEVICE (e2e run --device) names device "iPhone 16e"; drop one of the two`,
    });
    vi.stubEnv('AGENT_DEVICE_SESSION', '');
    await expect(named([open('mine')]).prepare()).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('E2E_DEVICE') });
    for (const device of [UDID.toLowerCase(), 'iphone 17']) {
      vi.stubEnv('E2E_DEVICE', device);
      const h = attached([open('mine')]);
      expect((await h.prepare()).resources?.map((resource) => resource.binding.deviceId), device).toEqual([UDID]);
      await disposeHarnesses();
    }
    // Physical iPhone hardware UDIDs and Android serials also compare case-insensitively.
    vi.stubEnv('E2E_DEVICE', '00008030-001a12345678901e');
    const iphone = attached([open('mine', { id: '00008030-001A12345678901E', name: 'Oskar iPhone' })]);
    expect((await iphone.prepare()).resources?.map((resource) => resource.binding.deviceId)).toEqual(['00008030-001A12345678901E']);
    await disposeHarnesses();
    vi.stubEnv('E2E_DEVICE', 'r58m123abc');
    const pixel = attached([open('mine', { platform: 'android', id: 'R58M123ABC', name: 'Pixel 9' })], { platform: 'android' });
    expect((await pixel.prepare()).resources?.map((resource) => resource.binding.deviceId)).toEqual(['R58M123ABC']);
    await disposeHarnesses();
    // A launch that names its own device is held to the session's device the same way.
    vi.stubEnv('E2E_DEVICE', '');
    const launch = attached([open('mine')]);
    await expect(launch.prepare({ overrides: { device: 'iPhone 16e' } })).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('but the launch names device "iPhone 16e"') });
  });

  it('drives the session\'s device over a configured `device`, which stays the pool for further contexts', async () => {
    const h = attached([open('mine')], { device: ['iPhone 16e', 'iPad Pro'] });
    const { resources } = await h.prepare();
    expect(resources?.map((resource) => resource.binding)).toEqual([{ deviceId: UDID, device: 'iPhone 17', session: 'mine', attached: true }]);
    expect(count(h, 'devices.boot')).toBe(0);
  });

  it('refuses a device another target of the run already drives', async () => {
    const h = attached([open('mine')]);
    await expect(h.prepare({ reservedResources: [UDID] })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'agent-device session "mine" runs on iPhone 17, which already runs another target in this run; run one target with --target',
    });
  });
});

describe('the `session` option', () => {
  it('attaches when a session of that name is open, without starting a daemon', async () => {
    const h = named([open('mine')]);
    const starts = daemonStarts(h);
    const prepared = await h.prepare();
    expect(prepared.resources?.map((resource) => resource.binding)).toEqual([{ deviceId: UDID, device: 'iPhone 17', session: 'mine', attached: true }]);
    expect(h.fake.methods()).toEqual(['sessions.list']);
    await openHandle(h, { resource: prepared.resources![0]! });
    await h.handle.dispose(cleanup());
    await h.worker.dispose(cleanup());
    await prepared.dispose!({ signal: new AbortController().signal });
    untouched(h, starts);
  });

  it('stays the prefix of the run\'s own sessions, with a daemon started, when no session of that name is open', async () => {
    const h = named([open('other')], { device: 'iPhone 17' });
    const starts = daemonStarts(h);
    const { resources } = await h.prepare();
    expect(starts).toHaveBeenCalledOnce();
    expect(resources?.[0]?.session.startsWith(`mine-${OWNER}-`)).toBe(true);
    expect(resources?.[0]?.binding.attached).toBeUndefined();
  });

  it('stays the prefix when no daemon is running or the daemon is incompatible, and rethrows other listing errors', async () => {
    const h = named([], { device: 'iPhone 17' });
    h.fake.respond('sessions.list', () => {
      throw daemonNotRunning();
    });
    const starts = daemonStarts(h);
    const { resources } = await h.prepare();
    expect(starts).toHaveBeenCalledOnce();
    expect(resources?.[0]?.session.startsWith(`mine-${OWNER}-`)).toBe(true);

    const worker = named([], { device: 'iPhone 17' });
    worker.fake.respond('sessions.list', () => {
      throw daemonNotRunning();
    });
    const workerStarts = daemonStarts(worker);
    await worker.start({ resource: null });
    expect(workerStarts).toHaveBeenCalledOnce();
    expect(worker.surface.boundDevice.session.startsWith(`mine-${OWNER}-`)).toBe(true);

    // An incompatible idle daemon also falls back under `session` so ensureDaemon can replace it;
    // explicit AGENT_DEVICE_SESSION still fails closed without touching the daemon.
    const incompatible = named([], { device: 'iPhone 17' });
    incompatible.fake.respond('sessions.list', () => {
      throw new AppError('COMMAND_FAILED', 'daemon version mismatch', { reason: 'daemon-incompatible' });
    });
    const incompatibleStarts = daemonStarts(incompatible);
    expect((await incompatible.prepare()).resources?.[0]?.session.startsWith(`mine-${OWNER}-`)).toBe(true);
    expect(incompatibleStarts).toHaveBeenCalledOnce();

    const explicitIncompatible = attached([]);
    explicitIncompatible.fake.respond('sessions.list', () => {
      throw new AppError('COMMAND_FAILED', 'daemon version mismatch', { reason: 'daemon-incompatible' });
    });
    const explicitStarts = daemonStarts(explicitIncompatible);
    await expect(explicitIncompatible.prepare()).rejects.toMatchObject({ message: expect.stringContaining('daemon version mismatch') });
    expect(explicitStarts).not.toHaveBeenCalled();

    // Non-daemon listing errors still rethrow instead of being swallowed.
    const denied = named([], { device: 'iPhone 17' });
    denied.fake.respond('sessions.list', () => {
      throw new AppError('UNAUTHORIZED', 'bad daemon token');
    });
    const deniedStarts = daemonStarts(denied);
    await expect(denied.prepare()).rejects.toMatchObject({ message: expect.stringContaining('bad daemon token') });
    expect(deniedStarts).not.toHaveBeenCalled();
  });

  it('stays the prefix when matching open sessions are only on the other platform, even if several share that name', async () => {
    const android = named([open('mine', { platform: 'ios', name: 'iPhone 17' })], { platform: 'android', device: 'emulator-5554' });
    const starts = daemonStarts(android);
    const { resources } = await android.prepare();
    expect(starts).toHaveBeenCalledOnce();
    expect(resources?.[0]?.session.startsWith(`mine-${OWNER}-`)).toBe(true);
    expect(resources?.[0]?.binding.attached).toBeUndefined();

    // Two Android sessions named "mine" do not make an iOS target with session: "mine" fail with ambiguity.
    const ios = named([
      open('mine', { platform: 'android', id: 'emulator-5554', name: 'Pixel 8' }, 'cwd:a:mine'),
      open('mine', { platform: 'android', id: 'emulator-5556', name: 'Pixel 9' }, 'cwd:b:mine'),
    ], { platform: 'ios', device: 'iPhone 17' });
    const iosStarts = daemonStarts(ios);
    expect((await ios.prepare()).resources?.[0]?.session.startsWith(`mine-${OWNER}-`)).toBe(true);
    expect(iosStarts).toHaveBeenCalledOnce();
  });

  it('stops on a cancelled listing instead of falling back', async () => {
    const h = named([]);
    const controller = new AbortController();
    h.fake.respond('sessions.list', () => {
      controller.abort();
      return new Promise(() => undefined);
    });
    const starts = daemonStarts(h);
    await expect(h.prepare({ signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(starts).not.toHaveBeenCalled();
  });

  it('attaches a worker started without provision', async () => {
    const h = named([open('mine')]);
    const starts = daemonStarts(h);
    await h.start({ resource: null });
    await h.open();
    expect(h.surface.boundDevice).toEqual({ session: 'mine', deviceId: UDID, deviceName: 'iPhone 17' });
    await h.handle.dispose(cleanup());
    await h.worker.dispose(cleanup());
    untouched(h, starts);
  });
});

describe('provision on an attached session', () => {
  it('runs one worker, reserves the device, and boots, prepares, and closes nothing', async () => {
    const h = attached([open('mine')]);
    const starts = daemonStarts(h);
    const lines: string[] = [];
    const prepared = await h.prepare({ demand: 3, onEvent: (event) => lines.push(event.message) });
    expect(prepared).toEqual({
      resources: [{ binding: { deviceId: UDID, device: 'iPhone 17', session: 'mine', attached: true }, session: 'mine', runId: 'run-1', targetName: 'ios' }],
      reservedResources: [UDID],
      limit: 1,
      dispose: expect.any(Function),
    });
    expect(lines).toEqual(['running inside agent-device session "mine" on iPhone 17: one worker (3 asked), and the session stays open when the run ends']);
    expect(h.fake.methods()).toEqual(['sessions.list']);
    expect(h.sessions).toEqual(['e2e-inventory']);
    // The run's end only drops the in-process claim.
    await prepared.dispose!({ signal: new AbortController().signal });
    expect(h.fake.methods()).toEqual(['sessions.list']);
    untouched(h, starts);

    const one = attached([open('mine')]);
    const single: string[] = [];
    await one.prepare({ onEvent: (event) => single.push(event.message) });
    expect(single).toEqual(['running inside agent-device session "mine" on iPhone 17: one worker, and the session stays open when the run ends']);
  });

  it('binds nothing and lists nothing for no demand, and binds an Android session the same way', async () => {
    const idle = attached([open('mine')]);
    expect(await idle.prepare({ demand: 0 })).toEqual({});
    expect(idle.fake.methods()).toEqual([]);

    const android = attached([open('mine', { platform: 'android', id: 'emulator-5554', name: 'Pixel 9' })], { platform: 'android' });
    expect((await android.prepare()).resources?.[0]?.binding).toEqual({ deviceId: 'emulator-5554', device: 'Pixel 9', session: 'mine', attached: true });
    expect(android.fake.methods()).toEqual(['sessions.list']);
  });
});

describe('one driver per attached session in a process', () => {
  const busy = 'agent-device session "mine" is already driven by another active mobile target or session in this process';
  const claims = (): ReadonlyMap<string, unknown> => (globalThis as { [CLAIMS]?: Map<string, unknown> })[CLAIMS] ?? new Map();
  const defaultScope = (): string => {
    const dir = path.join(process.env['HOME'] || homedir(), '.agent-device');
    try {
      return realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  const defaultKey = (session: string): string => `${defaultScope()}\0${session}`;

  it('refuses a second provision of the same session until the first run ends, and the end closes nothing', async () => {
    const first = attached([open('mine')]);
    const prepared = await first.prepare();
    expect(claims().has(defaultKey('mine'))).toBe(true);
    const second = attached([open('mine')]);
    await expect(second.prepare()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    // A launch beside the run is refused the same way.
    await expect(second.start({ resource: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    // The run's own worker, on provision's resource, does not claim again.
    await openHandle(first, { resource: prepared.resources![0]! });
    await first.worker.dispose(cleanup());
    expect(claims().has(defaultKey('mine'))).toBe(true);
    await prepared.dispose!({ signal: new AbortController().signal });
    expect(claims().has(defaultKey('mine'))).toBe(false);
    expect(count(first, 'sessions.close')).toBe(0);
    const third = attached([open('mine')]);
    expect((await third.prepare()).resources).toHaveLength(1);
  });

  it('refuses a second worker started without provision until the first is disposed', async () => {
    const first = named([open('mine')]);
    await first.start({ resource: null });
    const second = named([open('mine')]);
    await expect(second.start({ resource: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    await first.worker.dispose(cleanup());
    expect(count(first, 'sessions.close')).toBe(0);
    await second.start({ resource: null });
    expect(second.surface.boundDevice.session).toBe('mine');
  });

  it('claims an attached resource in a forked worker process where provision did not run, and releases on dispose', async () => {
    const forked = attached([open('mine')]);
    const resource: MobileResource = {
      binding: { deviceId: UDID, device: 'iPhone 17', session: 'mine', attached: true },
      session: 'mine',
      runId: 'run-1',
      targetName: 'ios',
    };
    await forked.start({ resource });
    expect(claims().has(defaultKey('mine'))).toBe(true);
    const nested = attached([open('mine')]);
    await expect(nested.start({ resource: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    await forked.worker.dispose(cleanup());
    expect(claims().has(defaultKey('mine'))).toBe(false);
    expect(count(forked, 'sessions.close')).toBe(0);
  });

  it('holds the claim across dispose until a timed-out in-flight device command settles', async () => {
    let finishOpen: (() => void) | undefined;
    const first = named([open('mine')]);
    first.fake.respond('apps.open', () => new Promise((resolve) => {
      finishOpen = () => resolve({ session: 'mine', appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    }));
    await first.start({ resource: null });
    await first.open();
    const cancel = new AbortController();
    const opening = first.handle.openApp!({}, operation(cancel.signal));
    await vi.waitFor(() => expect(finishOpen).toBeDefined());
    cancel.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });

    const expired = new AbortController();
    expired.abort();
    await first.worker.dispose({ signal: expired.signal });
    expect(claims().has(defaultKey('mine'))).toBe(true);
    await expect(named([open('mine')]).start({ resource: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });

    finishOpen!();
    await vi.waitFor(() => expect(claims().has(defaultKey('mine'))).toBe(false));
    // Same-process provision + worker: provision dispose releases its hold, but the claim stays held until the worker's
    // timed-out command settles, blocking both another run and a replacement worker.
    let finishProvisionedOpen: (() => void) | undefined;
    const hosted = attached([open('mine')]);
    hosted.fake.respond('apps.open', () => new Promise((resolve) => {
      finishProvisionedOpen = () => resolve({ session: 'mine', appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    }));
    const prepared = await hosted.prepare();
    await hosted.start({ resource: prepared.resources![0]! });
    await hosted.open();
    const hostedCancel = new AbortController();
    const hostedOpen = hosted.handle.openApp!({}, operation(hostedCancel.signal));
    await vi.waitFor(() => expect(finishProvisionedOpen).toBeDefined());
    hostedCancel.abort();
    await expect(hostedOpen).rejects.toMatchObject({ code: 'CANCELLED' });

    const hostedExpired = new AbortController();
    hostedExpired.abort();
    await hosted.worker.dispose({ signal: hostedExpired.signal });
    // Even if a replacement worker tries to start on the same resource before the stuck command settles, it is refused.
    await expect(hosted.start({ resource: prepared.resources![0]! })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    // And even after provision.dispose() runs, the claim stays held until the stuck command finishes.
    await prepared.dispose!({ signal: new AbortController().signal });
    expect(claims().has(defaultKey('mine'))).toBe(true);
    await expect(attached([open('mine')]).prepare()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    finishProvisionedOpen!();
    await vi.waitFor(() => expect(claims().has(defaultKey('mine'))).toBe(false));
  });

  it('maps unset AGENT_DEVICE_STATE_DIR and explicit ~/.agent-device to the same claim key, and separates other daemons', async () => {
    const first = attached([open('mine')]);
    await first.prepare();
    vi.stubEnv('AGENT_DEVICE_STATE_DIR', path.join(process.env['HOME'] || homedir(), '.agent-device'));
    await expect(attached([open('mine')]).prepare()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: busy });
    await disposeHarnesses();

    vi.stubEnv('AGENT_DEVICE_STATE_DIR', '');
    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://a.example');
    await attached([open('mine')]).prepare();
    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://b.example');
    expect((await attached([open('mine')]).prepare()).resources).toHaveLength(1);
    expect([...claims().keys()].toSorted()).toEqual(['http://a.example\0mine', 'http://b.example\0mine']);
  });
});

describe('a worker on an attached session', () => {
  /** A worker started on the resource `provision` gave, with a handle open on it. */
  async function worker(options: HarnessOptions = {}): Promise<Harness> {
    const h = attached([open('mine')], options);
    const { resources } = await h.prepare();
    await openHandle(h, { resource: resources![0]! });
    return h;
  }

  it('starts on the session\'s device without a boot or a daemon start, and launches the app in the session', async () => {
    const h = attached([open('mine')]);
    const starts = daemonStarts(h);
    const { resources } = await h.prepare();
    await openHandle(h, { resource: resources![0]! });
    expect(h.surface.boundDevice).toEqual({ session: 'mine', deviceId: UDID, deviceName: 'iPhone 17' });
    expect(h.surface.drives).toEqual({ session: 'mine', devices: [UDID] });
    expect(h.sessions).toContain('mine');
    // A relaunch works as on any session.
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'Settings', platform: 'ios', udid: UDID, relaunch: true });
    untouched(h, starts);
    await disposeHarnesses();

    // A launch override naming the attached device with different case still matches the primary surface.
    const cased = attached([open('mine')]);
    const prep = await cased.prepare({ overrides: { device: 'iphone 17' } });
    await cased.start({ resource: prep.resources![0]! });
    const handle = await cased.worker.launch({ overrides: { device: 'iphone 17' }, signal: new AbortController().signal });
    expect(surfaceOf(handle)!.boundDevice.session).toBe('mine');
    expect(count(cased, 'devices.boot')).toBe(0);
    await handle.dispose(cleanup());
    await cased.worker.dispose(cleanup());
    expect(count(cased, 'sessions.close')).toBe(0);
  });

  it('refuses app.close(), which would end the session, without a device command', async () => {
    const h = await worker();
    const before = h.fake.calls.length;
    await expect(h.handle.closeApp!(operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.close() would end agent-device session "mine", which this run attached to and does not own; relaunch with app.open({ restart: true }) instead'),
    });
    expect(h.fake.methods().slice(before)).not.toContain('apps.close');
    expect(count(h, 'sessions.close')).toBe(0);
  });

  it('never closes the session on dispose, with or without a replacement worker, and still puts back a changed locale', async () => {
    for (const reuse of [undefined, true, false]) {
      const h = await worker();
      await h.handle.dispose(cleanup());
      await h.worker.dispose(cleanup(reuse));
      expect(count(h, 'sessions.close'), String(reuse)).toBe(0);
      await disposeHarnesses();
    }
    const revoked = new AbortController();
    const h = await worker();
    await h.worker.dispose(cleanup(revoked.signal));
    revoked.abort();
    await Promise.resolve();
    expect(count(h, 'sessions.close')).toBe(0);
    await disposeHarnesses();

    const localized = await worker();
    localized.fake.respond('settings.update', () => ({ previousLocale: 'en-US' }));
    await contextOn(localized.handle).setLocale('fr-FR');
    await localized.worker.dispose(cleanup());
    expect(localized.fake.lastArgs('settings.update')).toMatchObject({ setting: 'locale', state: 'en-US' });
    expect(count(localized, 'sessions.close')).toBe(0);
  });

  it('stops a recording the last handle left with the recorder, never by closing the session, and fails the launch when it will not stop', async () => {
    const h = await worker();
    let refuse = true;
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      if (refuse) throw new AppError('COMMAND_FAILED', 'recorder busy');
      return { recording: 'stopped' };
    });
    await h.handle.artifacts!.startVideo!(operation());
    // Recording commands on an attached session omit device selectors so a missing session fails instead of creating a recordOnlySession.
    expect(h.fake.lastArgs('recording.record')).not.toHaveProperty('udid');
    expect(h.fake.lastArgs('recording.record')).not.toHaveProperty('platform');
    // The close's own stop fails, so the recording dangles into the next handle.
    await h.handle.dispose(cleanup());
    await expect(h.open()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('this run does not reset a session it attached to') });
    refuse = false;
    const stops = h.fake.calls.filter((call) => call.method === 'recording.record').length;
    await h.open();
    expect(h.fake.calls.filter((call) => call.method === 'recording.record').length).toBe(stops + 1);
    expect(h.fake.lastArgs('recording.record')).toEqual({ action: 'stop' });
    expect(count(h, 'sessions.close')).toBe(0);
    await disposeHarnesses();

    // Disposing the worker with a recording still dangling stops it without closing the session.
    const h2 = await worker();
    let failCloseStop = true;
    h2.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      if (failCloseStop) {
        failCloseStop = false;
        throw new AppError('COMMAND_FAILED', 'recorder busy');
      }
      return { recording: 'stopped' };
    });
    await h2.handle.artifacts!.startVideo!(operation());
    await h2.handle.dispose(cleanup());
    const stopsBeforeDispose = h2.fake.calls.filter((call) => call.method === 'recording.record').length;
    await h2.worker.dispose(cleanup());
    expect(h2.fake.calls.filter((call) => call.method === 'recording.record').length).toBe(stopsBeforeDispose + 1);
    expect(h2.fake.lastArgs('recording.record')).toEqual({ action: 'stop' });
    expect(count(h2, 'sessions.close')).toBe(0);
    await disposeHarnesses();

    // If stopping the dangling recording fails at dispose too, the failure is reported and the session still stays open.
    const h3 = await worker();
    h3.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      throw new AppError('COMMAND_FAILED', 'recorder wedged');
    });
    await h3.handle.artifacts!.startVideo!(operation());
    await h3.handle.dispose(cleanup());
    await expect(h3.worker.dispose(cleanup())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('could not stop video recording on attached session "mine" before worker dispose'),
    });
    expect(count(h3, 'sessions.close')).toBe(0);
  });

  it('never stops the owner\'s recording when startVideo is refused (already recording) or rejected late after abort', async () => {
    const h = await worker();
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') throw new AppError('INVALID_ARGS', 'recording already in progress');
      return { recording: 'stopped' };
    });
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ message: expect.stringContaining('recording already in progress') });
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([]);
    await h.handle.dispose(cleanup());
    await h.worker.dispose(cleanup());
    const stops = h.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop');
    expect(stops).toHaveLength(0);
    expect(count(h, 'sessions.close')).toBe(0);
    await disposeHarnesses();

    // Start cancelled before the daemon rejects late: cleanup still sends no `record stop`.
    const h2 = await worker();
    let rejectStart: ((cause: Error) => void) | undefined;
    h2.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') {
        return new Promise((_resolve, reject) => {
          rejectStart = reject;
        });
      }
      return { recording: 'stopped' };
    });
    const controller = new AbortController();
    const pending = h2.handle.artifacts!.startVideo!(operation(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    rejectStart!(new AppError('INVALID_ARGS', 'recording already in progress'));
    await h2.handle.dispose(cleanup());
    await h2.worker.dispose(cleanup());
    expect(h2.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop')).toHaveLength(0);
    await disposeHarnesses();

    // Start still pending when dispose's budget expires, then succeeds later: the captured client stops it.
    const h3 = await worker();
    let resolveStart: ((value: unknown) => void) | undefined;
    h3.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') {
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return { recording: 'stopped' };
    });
    const startCancel = new AbortController();
    const late = h3.handle.artifacts!.startVideo!(operation(startCancel.signal));
    await vi.waitFor(() => expect(resolveStart).toBeDefined());
    startCancel.abort();
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    const expired = new AbortController();
    expired.abort();
    await h3.worker.dispose({ signal: expired.signal });
    expect(h3.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop')).toHaveLength(0);
    resolveStart!({ recording: 'started' });
    await vi.waitFor(() => expect(h3.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop')).toHaveLength(1));
    expect(h3.fake.lastArgs('recording.record')).toEqual({ action: 'stop' });
    expect(count(h3, 'sessions.close')).toBe(0);
    await disposeHarnesses();

    // When a confirmed recording exists and a slow in-flight command exhausts the drain half-budget,
    // dispose still stops the recording using the remaining outer cleanup budget.
    const h4 = await worker();
    let finishRead: (() => void) | undefined;
    h4.fake.respond('recording.record', (args) => ((args as { action: string }).action === 'start' ? { recording: 'started' } : { recording: 'stopped' }));
    h4.fake.respond('apps.open', () => new Promise((resolve) => {
      finishRead = () => resolve({ session: 'mine', appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    }));
    await h4.handle.artifacts!.startVideo!(operation());
    const readCancel = new AbortController();
    const pendingOpen = h4.handle.openApp!({}, operation(readCancel.signal));
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    readCancel.abort();
    await expect(pendingOpen).rejects.toMatchObject({ code: 'CANCELLED' });
    await h4.worker.dispose({ signal: new AbortController().signal, timeoutMs: 20 });
    expect(h4.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop')).toHaveLength(1);
    finishRead!();
    await disposeHarnesses();
    await vi.waitFor(() => expect((globalThis as { [CLAIMS]?: Map<string, unknown> })[CLAIMS]?.size ?? 0).toBe(0));

    // If a late post-dispose stop rejects, a warning naming the session is written to stderr.
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const h5 = await worker();
      let resolveLate: ((value: unknown) => void) | undefined;
      h5.fake.respond('recording.record', (args) => {
        if ((args as { action: string }).action === 'start') {
          return new Promise((resolve) => {
            resolveLate = resolve;
          });
        }
        throw new AppError('COMMAND_FAILED', 'late stop wedged');
      });
      const c5 = new AbortController();
      const p5 = h5.handle.artifacts!.startVideo!(operation(c5.signal));
      await vi.waitFor(() => expect(resolveLate).toBeDefined());
      c5.abort();
      await expect(p5).rejects.toMatchObject({ code: 'CANCELLED' });
      const exp5 = new AbortController();
      exp5.abort();
      await h5.worker.dispose({ signal: exp5.signal });
      resolveLate!({ recording: 'started' });
      await vi.waitFor(() => expect(stderr).toHaveBeenCalledWith(expect.stringContaining('late video recording stop failed on attached session "mine"')));
    } finally {
      stderr.mockRestore();
    }
  });

  it('omits the app.close() hint when app.open() rejects new launchArguments on a running pinned app', async () => {
    const h = await worker();
    await h.handle.openApp!({}, operation());
    const failure = await rejection(h.handle.openApp!({ launchArguments: ['--fresh'] }, operation()));
    expect(failure.message).toBe('the app is already running; pass { restart: true }');
  });

  it('attaches a worker started without provision, checked as provision checks it, and never closes the session', async () => {
    const h = attached([open('mine')]);
    const starts = daemonStarts(h);
    const lines: string[] = [];
    await h.start({ resource: null, onEvent: (event) => lines.push(event.message) });
    expect(lines).toEqual(['running inside agent-device session "mine" on iPhone 17, which stays open when this worker ends']);
    await h.open();
    expect(h.surface.boundDevice).toEqual({ session: 'mine', deviceId: UDID, deviceName: 'iPhone 17' });
    await h.handle.dispose(cleanup());
    await h.worker.dispose(cleanup());
    untouched(h, starts);

    // A device another target of the run reserved, or E2E_DEVICE naming another, refuses the start.
    const reserved = attached([open('mine')]);
    await expect(reserved.start({ resource: null, getReservedResources: async () => [UDID] })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    vi.stubEnv('E2E_DEVICE', 'iPhone 16e');
    const pinned = attached([open('mine')]);
    await expect(pinned.start({ resource: null })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });

  it('opens a second context on another free device under a session of e2e\'s own, and closes only that one', async () => {
    const h = await worker({ device: ['iPhone 17', 'iPhone 16e'] });
    h.fake.respond('devices.list', () => [
      { platform: 'ios', id: UDID, name: 'iPhone 17', booted: true, claimedBy: { session: 'mine' } },
      { platform: 'ios', id: 'U-16E', name: 'iPhone 16e', booted: true },
    ]);
    h.fake.respond('devices.boot', (args) => ({ id: (args as { udid?: string }).udid, device: 'iPhone 16e' }));
    const second = await h.worker.launch({ signal: new AbortController().signal });
    const session = surfaceOf(second)!.boundDevice.session;
    expect(session).toMatch(new RegExp(`^e2e-${OWNER}-ctx-[0-9a-f]{8}$`));
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', udid: 'U-16E' });
    await second.dispose(cleanup());
    expect(count(h, 'sessions.close')).toBe(1);
    await h.worker.dispose(cleanup());
    expect(count(h, 'sessions.close')).toBe(1);
  });

  it('reclaims a context session a dead worker left beside an attached session', async () => {
    const h = harness({ device: undefined });
    const dead = `e2e-h${HOST_TAG}-p2000000000-ctx-0123abcd`;
    h.fake.respond('devices.list', () => [{ platform: 'ios', id: 'F', name: 'F', booted: true, claimedBy: { session: dead } }]);
    expect((await h.prepare()).resources?.map((resource) => resource.binding.deviceId)).toEqual(['F']);
    expect(h.sessions).toContain(dead);
  });
});

describe('held-device errors', () => {
  const held = (session: string) => ({ platform: 'ios', id: 'A', name: 'iPhone 17', booted: true, claimedBy: { session } });
  const ATTACH = '`AGENT_DEVICE_SESSION=<name>`';

  it('point at attaching when a session a user opened holds every booted device, and not when an e2e run does', async () => {
    const user = harness();
    user.fake.respond('devices.list', () => [held('mine')]);
    await expect(user.prepare()).rejects.toMatchObject({
      message: `every booted ios device is held by another agent-device session (iPhone 17 (A) by session "mine"); boot another one, close a holding session, name the device in the target's \`device\` option, or run inside a holding session with ${ATTACH}`,
    });

    const run = harness();
    run.fake.respond('devices.list', () => [held(`e2e-${OWNER}-run_9-${IOS_TARGET}-0`)]);
    const refusal = await rejection(run.prepare());
    expect(refusal.message).toMatch(/close a holding session, or name the device in the target's `device` option$/);
    expect(refusal.message).not.toContain('AGENT_DEVICE_SESSION');
  });

  it('point at attaching when a session a user opened refuses the one device left, and not when an e2e run does', async () => {
    const refusing = (session: string): Harness => {
      vi.stubEnv('E2E_DEVICE', 'A');
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => [{ platform: 'ios', id: 'A', name: 'A', booted: true }]);
      h.fake.respond('command.prepare', () => {
        throw new AppError('DEVICE_IN_USE', `Device is already in use by session "${session}".`, { session, deviceId: 'A', dispatched: 'no' });
      });
      return h;
    };
    await expect(refusing('mine').prepare()).rejects.toMatchObject({ message: expect.stringContaining(`name a free device, or run inside a holding session with ${ATTACH}`) });
    const own = await rejection(refusing(`e2e-${OWNER}-run_9-${IOS_TARGET}-0`).prepare());
    expect(own.message).toMatch(/boot another one, or name a free device$/);
  });

  it('point at attaching when a worker without provision finds no free device', async () => {
    const h = harness();
    h.fake.respond('devices.list', () => [held('mine')]);
    await expect(h.start({ resource: null })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining(ATTACH) });
  });
});
