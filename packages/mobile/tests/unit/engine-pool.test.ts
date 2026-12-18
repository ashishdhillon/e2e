/**
 * The device pool behind `prepare` over a scripted client: which devices a
 * run binds, the session each runs under, the warm-up, and what the prepared
 * run gives back.
 */

import { AppError } from 'agent-device';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateJsonEntries } from '@e2e-dev/core/lib/internal/json-value';
import { withScopedBudget } from '@e2e-dev/core/lib/internal/time';
import type { MobileResource } from '../../src/bindings.ts';
import { deferred } from '../helpers/engine.ts';
import { disposeHarnesses, harness, operation, type Harness, IOS_TARGET, OWNER, HOST_TAG } from '../helpers/harness.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A booted device as agent-device's inventory lists it. */
const booted = (id: string, name = id, platform = 'ios') => ({ platform, id, name, booted: true });

/** What each worker drives: its device id, else the name it was configured by, else nothing in particular. */
const driven = (resources: readonly MobileResource[] | undefined): (string | undefined)[] =>
  (resources ?? []).map(({ binding }) => binding.deviceId ?? binding.device);

const boots = (h: Harness): unknown[] => h.fake.calls.filter((call) => call.method === 'devices.boot').map((call) => call.args);

describe('prepare', () => {
  it('binds one device per slot the run uses from a configured pool, by the id the inventory lists, and warms each: boot and runner, never the app', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro', 'iPhone Air'] });
    h.fake.respond('devices.list', () => [booted('U-17', 'iPhone 17'), booted('U-17P', 'iPhone 17 Pro'), booted('U-AIR', 'iPhone Air')]);
    const lines: string[] = [];
    const { resources } = await h.prepare({ demand: 2, onEvent: (event) => lines.push(event.message) });
    expect(resources).toEqual([
      { binding: { deviceId: 'U-17', session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0`, runId: 'run-1', targetName: 'ios' },
      { binding: { deviceId: 'U-17P', session: `e2e-${OWNER}-run_1-${IOS_TARGET}-1` }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-1`, runId: 'run-1', targetName: 'ios' },
    ]);
    // The inventory is read under a session of its own, to bind the pool and to match each name to its id.
    expect(h.sessions).toEqual(['e2e-inventory', 'e2e-inventory', `e2e-${OWNER}-run_1-${IOS_TARGET}-0`, 'e2e-inventory', `e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(h.fake.methods()).toEqual([
      'devices.list', 'devices.list', 'devices.boot', 'command.prepare', 'devices.list', 'devices.boot', 'command.prepare',
    ]);
    expect(h.fake.calls[2]!.args).toEqual({ platform: 'ios', udid: 'U-17' });
    expect(h.fake.calls[3]!.args).toEqual({ action: 'ios-runner', platform: 'ios', udid: 'U-17' });
    // One line of step times per slot, after its `booting` line.
    expect(lines).toEqual([
      'booting U-17 (1 of 2)',
      expect.stringMatching(/^U-17: boot \d+\.\ds, iOS runner \d+\.\ds$/),
      'booting U-17P (2 of 2)',
      expect.stringMatching(/^U-17P: boot \d+\.\ds, iOS runner \d+\.\ds$/),
    ]);
  });

  it('boots a configured name the inventory lists no booted device for once to learn its id', async () => {
    const h = harness({ device: 'iPhone 16e' });
    h.fake.respond('devices.boot', (args) => ((args as { device?: string }).device === 'iPhone 16e' ? { id: 'U-16E', device: 'iPhone 16e' } : {}));
    const lines: string[] = [];
    const { resources } = await h.prepare({ onEvent: (event) => lines.push(event.message) });
    expect(driven(resources)).toEqual(['U-16E']);
    expect(h.sessions).toEqual(['e2e-inventory', 'e2e-inventory', expect.stringMatching(new RegExp(`^e2e-${OWNER}-boot-[0-9a-f]{8}$`)), `e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(h.fake.methods()).toEqual(['devices.list', 'devices.list', 'devices.boot', 'sessions.close', 'devices.boot', 'command.prepare']);
    expect(boots(h)).toEqual([{ platform: 'ios', device: 'iPhone 16e' }, { platform: 'ios', udid: 'U-16E' }]);
    expect(lines[0]).toBe('booting iPhone 16e to learn its id');

    // A daemon that names no id leaves the device as configured.
    const unnamed = harness({ device: 'iPhone 16e' });
    expect((await unnamed.prepare()).resources?.map((worker) => worker.binding)).toEqual([{ device: 'iPhone 16e', session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` }]);
  });

  it('names each slot\'s session after the run, the target, and the slot, or after the `session` option', async () => {
    const { pool } = harness().runtime;
    expect(pool.sessionFor('0193a5b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b', 1, 'ios')).toBe(`e2e-${OWNER}-0193a5b2_7c4d_7e8f_9a0b_1c2d3e4f5a6b-${IOS_TARGET}-1`);
    // A run id with characters a session name cannot carry, `-` among them, is sanitized.
    expect(pool.sessionFor('run:1/a', 0, 'ios')).toBe(`e2e-${OWNER}-run_1_a-${IOS_TARGET}-0`);
    // Two mobile targets of one run never share a session.
    expect(pool.sessionFor('run-1', 0, 'ios')).not.toBe(pool.sessionFor('run-1', 0, 'android'));
    expect(pool.sessionFor('run-1', 0, 'android')).toMatch(new RegExp(`^e2e-${OWNER}-run_1-t[0-9a-f]{8}-0$`));
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'], session: 'qa' });
    const { resources } = await h.prepare({ demand: 2 });
    expect(resources?.map(({ session }) => session)).toEqual([`qa-${OWNER}-run_1-${IOS_TARGET}-0`, `qa-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone 17 Pro' });
  });

  it('boots and starts the runner without opening the app, whether one is pinned, none is, or the suite installs the build', async () => {
    const warmOnly = ['devices.list', 'devices.list', 'devices.boot', 'sessions.close', 'devices.boot', 'command.prepare'];
    for (const [app, pinned] of [[{}, true], [{}, false], [{ appPath: 'build/App.app' }, false], [{ appPath: 'build/App.app' }, true]] as const) {
      const h = harness({ device: 'iPhone 16e', ...app }, pinned);
      const lines: string[] = [];
      await h.prepare({ onEvent: (event) => lines.push(event.message) });
      expect(h.fake.methods()).toEqual(warmOnly);
      expect(lines.at(-1)).toMatch(/^iPhone 16e: boot \d+\.\ds, iOS runner \d+\.\ds$/);
      // Each prepare drives the same device, which the one before holds until its run ends.
      await disposeHarnesses();
    }
  });

  it('warms only the requested device for a dedicated launch and excludes it from later targets', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 17');
    const h = harness();
    h.fake.respond('devices.list', () => [booted('U-17', 'iPhone 17'), booted('U-17P', 'iPhone 17 Pro')]);
    const overrides = { device: 'iPhone 17 Pro' };
    const { resources, reservedResources } = await h.prepare({ overrides });
    expect(reservedResources).toEqual(['U-17P']);
    await h.start({ resource: resources![0]! });
    await h.open({ overrides });
    expect(h.surface.selection()).toEqual({ platform: 'ios', udid: 'U-17P' });
    await expect(h.prepare({ targetName: 'other', overrides, reservedResources: reservedResources! })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(boots(h)).toHaveLength(2);
  });

  it('binds the one device E2E_DEVICE names over a configured pool or the booted devices', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 17 Pro');
    for (const configured of [['iPhone 16e', 'iPad Pro 11-inch'], undefined]) {
      const h = harness(configured === undefined ? {} : { device: configured });
      h.fake.respond('devices.list', () => [booted('U-16E', 'iPhone 16e'), booted('U-17P', 'iPhone 17 Pro')]);
      const { resources } = await h.prepare({ demand: 2 });
      // One named device is one worker, whatever the run planned.
      expect(driven(resources)).toEqual(['U-17P']);
      expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', udid: 'U-17P' });
      await disposeHarnesses();
    }
    // A blank one names nothing.
    vi.stubEnv('E2E_DEVICE', ' ');
    const blank = harness({ device: 'iPhone 16e' });
    blank.fake.respond('devices.list', () => [booted('U-16E', 'iPhone 16e')]);
    expect(driven((await blank.prepare()).resources)).toEqual(['U-16E']);
  });

  it('leaves the app to the worker\'s first fresh launch, which carries the launch arguments and permissions', async () => {
    const h = harness({ device: 'iPhone 16e', launchArguments: ['-e2e', 'YES'], permissions: { camera: 'grant' } });
    const { resources } = await h.prepare();
    expect(h.fake.methods()).not.toContain('apps.open');
    expect(resources?.[0]?.binding).toEqual({ device: 'iPhone 16e', session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` });

    // The worker's first fresh launch presets the permissions on the app by name, with no open first.
    await h.start({ resource: resources![0]! });
    await h.open();
    const before = h.fake.calls.length;
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'grant', platform: 'ios', device: 'iPhone 16e', app: 'Settings' }],
      ['apps.open', { snapshot: false, app: 'Settings', platform: 'ios', device: 'iPhone 16e', relaunch: true, launchArgs: ['-e2e', 'YES'] }],
      ['capture.snapshot', { interactiveOnly: true }],
    ]);
  });

  it('starts the iOS runner in prepare, leaves one that does not start to the first test, and ends the run on a wedged one', async () => {
    const h = harness({ device: 'iPhone 16e' });
    h.fake.respond('command.prepare', () => {
      throw new Error('runner still building');
    });
    const lines: string[] = [];
    const prepared = await h.prepare({ onEvent: (event) => lines.push(event.message) });
    expect(lines[2]).toMatch(/runner not prepared.*runner still building/);
    await prepared.dispose!({ signal: new AbortController().signal });

    h.fake.respond('command.prepare', () => {
      throw new AppError('RUNNER_BUSY', 'the runner is still finishing a command');
    });
    await expect(h.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the iOS automation runner') });

    // Android has no XCTest runner to start, and an emulator serial needs no inventory.
    const android = harness({ device: 'emulator-5556', platform: 'android' });
    const androidLines: string[] = [];
    await android.prepare({ targetName: 'android', onEvent: (event) => androidLines.push(event.message) });
    expect(android.fake.methods()).toEqual(['devices.boot']);
    expect(androidLines[1]).toMatch(/^emulator-5556: boot \d+\.\ds$/);
  });

  it('fails an Android prepare on a daemon without dp coordinates as a configuration error, and sends no close for the session it never opened', async () => {
    const h = harness({ device: 'emulator-5556', platform: 'android' });
    const refusal = () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'the daemon does not support dp coordinates', { reason: 'dp_coordinates_unsupported' });
    };
    h.fake.respond('devices.boot', refusal);
    h.fake.respond('sessions.close', refusal);
    const lines: string[] = [];

    await expect(h.prepare({ targetName: 'android', onEvent: (event) => lines.push(event.message) })).rejects.toMatchObject({
      category: 'configuration',
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('Upgrade the daemon to agent-device 0.21.47 or newer'),
    });
    expect(lines.filter((line) => line.includes('did not close'))).toEqual([]);
  });

  it('discovers every booted device of the platform when no device is named, and binds as many as the run has slots', async () => {
    const inventory = [
      { platform: 'android', id: 'Pixel_9', name: 'Pixel 9', booted: true },
      booted('2BBF3F07-AF66-4F95-82AB-BF442506FC89', 'iPhone 16e'),
      booted('8A2DC8D6-7B20-44FA-ADBB-47D3EAE6E8F3', 'iPhone 17'),
      { platform: 'ios', id: 'CAB49ABB-4A25-48B3-99C9-949153F95902', name: 'iPhone 17 Pro Max', booted: false },
      // A paired phone whose CoreDevice tunnel is unavailable, as agent-device 0.21.37 lists it (#1528).
      { platform: 'ios', id: '00008110-001A2B3C4D5E6F70', name: 'iPhone 15', kind: 'device', booted: false },
    ];
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => inventory);
    const lines: string[] = [];
    const { resources } = await h.prepare({ demand: 4, onEvent: (event) => lines.push(event.message) });
    expect(h.fake.lastArgs('devices.list')).toEqual({ platform: 'ios' });
    // Both booted iPhones, by UDID, each under its slot's session; the Android device, the shut-down iPhone, and the unreachable phone are not the pool's.
    expect(driven(resources)).toEqual(['2BBF3F07-AF66-4F95-82AB-BF442506FC89', '8A2DC8D6-7B20-44FA-ADBB-47D3EAE6E8F3']);
    expect(boots(h)).toEqual([
      { platform: 'ios', udid: '2BBF3F07-AF66-4F95-82AB-BF442506FC89' },
      { platform: 'ios', udid: '8A2DC8D6-7B20-44FA-ADBB-47D3EAE6E8F3' },
    ]);
    expect(h.sessions).toEqual(['e2e-inventory', `e2e-${OWNER}-run_1-${IOS_TARGET}-0`, `e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(lines[0]).toBe(
      '2 booted ios device(s); driving 2: iPhone 16e (2BBF3F07-AF66-4F95-82AB-BF442506FC89), iPhone 17 (8A2DC8D6-7B20-44FA-ADBB-47D3EAE6E8F3)',
    );

    // The prepared resource identifies the device even in a process without an inventory.
    const worker = harness({ device: undefined });
    await worker.start({ resource: resources![1]! });
    expect(worker.fake.methods()).toEqual(['devices.boot']);
    expect(worker.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', udid: '8A2DC8D6-7B20-44FA-ADBB-47D3EAE6E8F3' });
    expect(worker.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
  });

  it('with fewer slots than booted devices drives only that many; with none booted, one slot boots a shut-down device agent-device picks', async () => {
    vi.stubEnv('CI', '');
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const first = await h.prepare();
    expect(driven(first.resources)).toEqual(['A']);
    expect(boots(h)).toEqual([{ platform: 'ios', udid: 'A' }]);
    await first.dispose!({ signal: new AbortController().signal });
    // The same engine prepared again, for another target, discovers afresh.
    h.fake.respond('devices.list', () => [booted('C')]);
    const second = await h.prepare({ targetName: 'ios.a' });
    expect(h.fake.methods().filter((method) => method === 'devices.list')).toHaveLength(2);
    expect(second.resources?.[0]).toMatchObject({ binding: { deviceId: 'C' }, targetName: 'ios.a' });

    const cold = harness({ device: undefined });
    cold.fake.respond('devices.list', () => []);
    const { resources } = await cold.prepare();
    // Several shut-down simulators tie on a stock Xcode install; `pick` breaks the tie instead of failing with AMBIGUOUS_MATCH.
    expect(cold.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', pick: 'newest' });
    // One slot bound to no device in particular: agent-device picks.
    expect(resources?.[0]?.binding).toEqual({ session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` });
  });

  it('locally logs selected device ids and lists other free booted devices when more are booted than slots', async () => {
    for (const ci of ['', '0', 'false', 'False'] as const) {
      vi.stubEnv('CI', ci);
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
      const lines: string[] = [];
      const { resources } = await h.prepare({ demand: 1, onEvent: (event) => lines.push(event.message) });
      expect(driven(resources), `CI=${JSON.stringify(ci)}`).toEqual(['U-17E']);
      expect(lines[0], `CI=${JSON.stringify(ci)}`).toBe(
        '2 booted ios device(s); driving 1: iPhone 17e (U-17E) (other free booted device(s): iPhone 17 Pro (U-17P); set `device` or pass `--device` to choose one)',
      );
      await disposeHarnesses();
    }

    vi.stubEnv('CI', '');
    const both = harness({ device: undefined });
    both.fake.respond('devices.list', () => [booted('U-16E', 'iPhone 16e'), booted('U-17', 'iPhone 17')]);
    const bothLines: string[] = [];
    const { resources } = await both.prepare({ demand: 2, onEvent: (event) => bothLines.push(event.message) });
    expect(driven(resources)).toEqual(['U-16E', 'U-17']);
    expect(bothLines[0]).toBe('2 booted ios device(s); driving 2: iPhone 16e (U-16E), iPhone 17 (U-17)');
  });

  it('in CI fails with INVALID_CONFIG when more free booted devices match than slots, unless device or E2E_DEVICE chooses one', async () => {
    vi.stubEnv('CI', 'true');
    const ambiguous = harness({ device: undefined });
    ambiguous.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
    await expect(ambiguous.prepare({ demand: 1 })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message:
        '2 free booted ios device(s) match, but this run only needs 1 worker slot(s) (iPhone 17e (U-17E), iPhone 17 Pro (U-17P)); in CI, set `device` on the target or pass `--device` (`E2E_DEVICE`) to choose one (fewer runnable work units reduce slots below `workers`)',
    });
    expect(ambiguous.fake.methods()).not.toContain('devices.boot');

    // Only one free device matches when another session holds the second: no arbitrary choice.
    const oneFree = harness({ device: undefined });
    oneFree.fake.respond('devices.list', () => [
      { ...booted('U-17E', 'iPhone 17e'), claimedBy: { session: 't3-holder' } },
      booted('U-17P', 'iPhone 17 Pro'),
    ]);
    expect(driven((await oneFree.prepare({ demand: 1 })).resources)).toEqual(['U-17P']);
    await disposeHarnesses();

    // All free devices are used when slots match their count: no arbitrary choice.
    const allSlots = harness({ device: undefined });
    allSlots.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
    expect(driven((await allSlots.prepare({ demand: 2 })).resources)).toEqual(['U-17E', 'U-17P']);
    await disposeHarnesses();

    // Reserved devices are excluded from the CI ambiguity count and selection notice, so one eligible device still provisions cleanly.
    const oneReserved = harness({ device: undefined });
    oneReserved.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
    const oneReservedLines: string[] = [];
    expect(
      driven(
        (await oneReserved.prepare({ demand: 1, reservedResources: ['U-17E'], onEvent: (event) => oneReservedLines.push(event.message) })).resources,
      ),
    ).toEqual(['U-17P']);
    expect(oneReservedLines[0]).toBe('2 booted ios device(s); driving 1: iPhone 17 Pro (U-17P)');
    await disposeHarnesses();

    // If every free booted device is reserved, keep the refusal instead of cold-booting a shut-down device, without logging a misleading "driving" notice.
    const allReserved = harness({ device: undefined });
    allReserved.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
    const allReservedLines: string[] = [];
    await expect(
      allReserved.prepare({ demand: 1, reservedResources: ['U-17E', 'U-17P'], onEvent: (event) => allReservedLines.push(event.message) }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(allReservedLines.some((line) => line.includes('driving'))).toBe(false);
    expect(allReserved.fake.methods()).not.toContain('devices.boot');
    await disposeHarnesses();

    // E2E_DEVICE (`--device`) pins the target to one device in CI.
    vi.stubEnv('E2E_DEVICE', 'iPhone 17 Pro');
    const pinned = harness({ device: undefined });
    pinned.fake.respond('devices.list', () => [booted('U-17E', 'iPhone 17e'), booted('U-17P', 'iPhone 17 Pro')]);
    expect(driven((await pinned.prepare({ demand: 1 })).resources)).toEqual(['U-17P']);
  });

  it('skips a booted device another session holds, keeps one a slot session of the run holds, and fails when every booted one is held', async () => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [
      { ...booted('A'), claimedBy: { session: 't3-holder', workspace: '/elsewhere' } },
      booted('B'),
      { ...booted('C'), claimedBy: { session: `e2e-${OWNER}-run_1-${IOS_TARGET}-1`, workspace: '/project' } },
      { ...booted('D'), claimedBy: { session: `e2e-${OWNER}-run-0-0`, workspace: '/project' } },
    ]);
    const lines: string[] = [];
    const { resources } = await h.prepare({ demand: 3, onEvent: (event) => lines.push(event.message) });
    // Another run's session is as foreign as another tool's.
    expect(driven(resources)).toEqual(['B', 'C']);
    expect(lines[0]).toBe(
      `4 booted ios device(s), skipping 2 held by another agent-device session (A by session "t3-holder", D by session "e2e-${OWNER}-run-0-0"); driving 2: B, C`,
    );

    // A killed process's orphaned e2e session is closed and its device reclaimed automatically.
    const reclaimed = harness({ device: undefined });
    const deadSession = `e2e-h${HOST_TAG}-p2000000000-dead_run-${IOS_TARGET}-0`;
    reclaimed.fake.respond('devices.list', () => [{ ...booted('F'), claimedBy: { session: deadSession } }]);
    expect(driven((await reclaimed.prepare()).resources)).toEqual(['F']);
    expect(reclaimed.sessions).toContain(deadSession);
    expect(reclaimed.fake.methods()).toContain('sessions.close');

    // On a remote daemon the owner pid is a process on another machine: its session is left alone.
    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://daemon.example');
    const remote = harness({ device: undefined });
    remote.fake.respond('devices.list', () => [{ ...booted('F'), claimedBy: { session: deadSession } }, booted('G')]);
    expect(driven((await remote.prepare()).resources)).toEqual(['G']);
    expect(remote.sessions).not.toContain(deadSession);
    vi.unstubAllEnvs();

    // A context session left by a dead worker is reclaimed too.
    const deadContext = harness({ device: undefined });
    const deadContextSession = `e2e-h${HOST_TAG}-p2000000000-run_1-${IOS_TARGET}-0-ctx-0123abcd`;
    deadContext.fake.respond('devices.list', () => [{ ...booted('F'), claimedBy: { session: deadContextSession } }]);
    expect(driven((await deadContext.prepare()).resources)).toEqual(['F']);
    expect(deadContext.sessions).toContain(deadContextSession);

    // So is the session a killed process booted a device under to learn its id.
    const deadBoot = harness({ device: undefined });
    const deadBootSession = `e2e-h${HOST_TAG}-p2000000000-boot-0123abcd`;
    deadBoot.fake.respond('devices.list', () => [{ ...booted('F'), claimedBy: { session: deadBootSession } }]);
    expect(driven((await deadBoot.prepare()).resources)).toEqual(['F']);
    expect(deadBoot.sessions).toContain(deadBootSession);

    // Only a name in the whole generated shape is e2e's: a dead pid inside another prefix, with a live owner, or a loose shape is left alone.
    // So is a session another machine sharing this daemon named, whose pid says nothing here, and one with no host tag.
    const elsewhere = HOST_TAG === 'abcdef' ? '123456' : 'abcdef';
    for (const [session, option] of [
      [`e2e-h${elsewhere}-p2000000000-dead_run-${IOS_TARGET}-0`, undefined],
      [`e2e-h${elsewhere}-p2000000000-run_1-${IOS_TARGET}-0-ctx-0123abcd`, undefined],
      [`e2e-h${elsewhere}-p2000000000-boot-0123abcd`, undefined],
      [`e2e-p2000000000-dead_run-${IOS_TARGET}-0`, undefined],
      [`team-h${HOST_TAG}-p2000000000-x-${OWNER}-other_run-${IOS_TARGET}-0`, `team-h${HOST_TAG}-p2000000000-x`],
      [`e2e-h${HOST_TAG}-p2000000000-x-${OWNER}-other_run-${IOS_TARGET}-0`, undefined],
      [`e2e-h${HOST_TAG}-p2000000000-dead-run-0`, undefined],
      [`e2e-h${HOST_TAG}-p2000000000-run_1-${IOS_TARGET}-0-extra`, undefined],
      [`e2e-h${HOST_TAG}-p2000000000-boot-0123abcd-extra`, undefined],
      [`e2e-${OWNER}-boot-0123abcd`, undefined],
    ] as const) {
      const live = harness({ device: undefined, ...(option === undefined ? {} : { session: option }) });
      live.fake.respond('devices.list', () => [{ ...booted('F'), claimedBy: { session } }, booted('G')]);
      expect(driven((await live.prepare()).resources), session).toEqual(['G']);
      expect(live.sessions, session).not.toContain(session);
    }

    // Under the `session` option, each run still carries its own run id so nested launches never collide.
    const optioned = harness({ device: undefined, session: 'mine' });
    optioned.fake.respond('devices.list', () => [{ ...booted('E'), claimedBy: { session: `mine-${OWNER}-other-run-0` } }, booted('G')]);
    expect(driven((await optioned.prepare()).resources)).toEqual(['G']);

    const held = harness({ device: undefined });
    held.fake.respond('devices.list', () => [{ ...booted('A'), claimedBy: { session: 't3-holder', workspace: '/elsewhere' } }]);
    await expect(held.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringMatching(/every booted ios device is held by another agent-device session \(A by session "t3-holder"\)/),
    });
    expect(held.fake.methods()).not.toContain('devices.boot');
  });

  it('drives a discovered Android emulator by its serial, and reads a configured serial, UDID, or name as agent-device does', async () => {
    const h = harness({ device: undefined, platform: 'android' });
    h.fake.respond('devices.list', () => [booted('emulator-5554', 'test', 'android')]);
    const lines: string[] = [];
    const { resources } = await h.prepare({ targetName: 'android', onEvent: (event) => lines.push(event.message) });
    // The inventory names the device; the boot selects it by the id agent-device lists it under, an adb serial.
    expect(lines[0]).toBe('1 booted android device(s); driving 1: test (emulator-5554)');
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', serial: 'emulator-5554' });
    expect(driven(resources)).toEqual(['emulator-5554']);
    const worker = harness({ device: undefined, platform: 'android' });
    await worker.start({ resource: resources![0]! });
    expect(worker.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', serial: 'emulator-5554' });

    const bySerial = harness({ device: 'emulator-5556', platform: 'android' });
    await bySerial.start();
    expect(bySerial.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', serial: 'emulator-5556' });
    const byName = harness({ device: 'Pixel_9', platform: 'android' });
    await byName.start();
    expect(byName.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', device: 'Pixel_9' });
    const byUdid = harness({ device: '2BBF3F07-AF66-4F95-82AB-BF442506FC89' });
    await byUdid.start();
    expect(byUdid.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', udid: '2BBF3F07-AF66-4F95-82AB-BF442506FC89' });
  });

  it('binds a configured name that is a listed device id as that id on both platforms, case aside, and keeps every other entry a name', async () => {
    const listed = [
      booted('R58M12ABCDE', 'Pixel 8', 'android'),
      booted('1A2B3C4D', 'Pixel 8', 'android'),
      booted('Pixel_9', 'not android'),
    ];
    const h = harness({ device: ['R58M12ABCDE', '1A2B3C4D', 'Pixel_9'], platform: 'android' });
    h.fake.respond('devices.list', () => listed);
    const { resources } = await h.prepare({ targetName: 'android', demand: 3 });
    expect(h.fake.lastArgs('devices.list')).toEqual({ platform: 'android' });
    expect(driven(resources)).toEqual(['R58M12ABCDE', '1A2B3C4D', 'Pixel_9']);
    // Pixel_9 is no Android device's id, so it boots by name, once to learn the id it never reports.
    expect(boots(h)).toEqual([
      { platform: 'android', serial: 'R58M12ABCDE' },
      { platform: 'android', serial: '1A2B3C4D' },
      { platform: 'android', device: 'Pixel_9' },
      { platform: 'android', device: 'Pixel_9' },
    ]);

    // E2E_DEVICE takes a serial the same way.
    await disposeHarnesses();
    vi.stubEnv('E2E_DEVICE', '1A2B3C4D');
    const flag = harness({ platform: 'android' });
    flag.fake.respond('devices.list', () => listed);
    await flag.prepare({ targetName: 'android' });
    expect(flag.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', serial: '1A2B3C4D' });
    vi.unstubAllEnvs();

    // agent-device lists a shut-down AVD under its AVD name, which is no serial: it boots by name.
    const avd = harness({ device: 'Pixel_8_Pro', platform: 'android' });
    avd.fake.respond('devices.list', () => [...listed, { platform: 'android', id: 'Pixel_8_Pro', name: 'Pixel_8_Pro', kind: 'emulator', booted: false }]);
    await avd.prepare({ targetName: 'android' });
    expect(avd.fake.lastArgs('devices.boot')).toEqual({ platform: 'android', device: 'Pixel_8_Pro' });

    // A physical iPhone is listed under its hardware UDID, in the current or the pre-2018 form, matched case aside.
    const physical = harness({ device: ['00008030-001a2b3c0e12802e', 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345678', 'iPhone'] });
    physical.fake.respond('devices.list', () => [
      { ...booted('00008030-001A2B3C0E12802E', 'iPhone'), kind: 'device' },
      { ...booted('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'iPhone'), kind: 'device' },
    ]);
    await physical.prepare({ demand: 3 });
    expect(boots(physical).filter((args) => (args as { device?: string }).device === undefined)).toEqual([
      { platform: 'ios', udid: '00008030-001A2B3C0E12802E' },
      { platform: 'ios', udid: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' },
    ]);
    expect(physical.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone' });

    // A simulator UDID or an emulator serial needs no listing; a failed listing fails prepare, as discovery does.
    for (const [device, platform] of [['emulator-5556', 'android'], ['2BBF3F07-AF66-4F95-82AB-BF442506FC89', 'ios']] as const) {
      const direct = harness({ device, platform });
      await direct.prepare({ targetName: platform });
      expect(direct.fake.methods()).not.toContain('devices.list');
    }
    const offline = harness({ device: 'R58M12ABCDE', platform: 'android' });
    offline.fake.respond('devices.list', () => {
      throw new AppError('COMMAND_FAILED', 'adb is missing');
    });
    await expect(offline.prepare({ targetName: 'android' })).rejects.toThrow(/adb is missing/);
    expect(offline.fake.methods()).not.toContain('devices.boot');
  });

  it('reports every warmed session that the daemon refuses to close', async () => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const prepared = await h.prepare({ demand: 2 });
    h.fake.respond('sessions.close', () => {
      throw new AppError('COMMAND_FAILED', 'daemon refused');
    });
    const held = prepared.resources!.map(({ session }) => `"${session}" (daemon refused)`).join(', ');
    await expect(prepared.dispose!({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining(held),
    });
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(2);
  });

  it('accepts a session its worker already closed and logs a failed close with a custom session prefix', async () => {
    const gone = harness({ device: undefined });
    gone.fake.respond('devices.list', () => [booted('A')]);
    const goneLines: string[] = [];
    const gonePrepared = await gone.prepare({ onEvent: (event) => goneLines.push(event.message) });
    gone.fake.respond('sessions.close', () => {
      throw new AppError('SESSION_NOT_FOUND', 'no such session');
    });
    await gonePrepared.dispose!({ signal: new AbortController().signal });
    expect(goneLines.some((line) => line.includes('did not close'))).toBe(false);

    const custom = harness({ device: 'A', session: 'mine' });
    const lines: string[] = [];
    const prepared = await custom.prepare({ onEvent: (event) => lines.push(event.message) });
    custom.fake.respond('sessions.close', () => { throw new AppError('COMMAND_FAILED', 'daemon refused'); });
    await prepared.dispose!({ signal: new AbortController().signal });
    expect(lines).toContain('a warmed session did not close: daemon refused');
  });

  it('logs a timed-out close with a custom session prefix and reports each refusal only once', async () => {
    const h = harness({ session: 'mine' });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const lines: string[] = [];
    const prepared = await h.prepare({ demand: 2, onEvent: (event) => lines.push(event.message) });
    const beforeDispose = lines.length;
    h.fake.respond('sessions.close', vi.fn()
      .mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'daemon refused'))
      .mockImplementationOnce(() => new Promise(() => undefined)));
    await prepared.dispose!({ signal: new AbortController().signal, timeoutMs: 50 });
    expect(lines.slice(beforeDispose)).toEqual([
      'a warmed session did not close: daemon refused',
      `agent-device close timed out for session "${prepared.resources![1]!.session}"`,
    ]);
  });

  it.each(['mine', undefined])('names each session still closing at the 30 second rollback deadline once (session prefix: %s)', async (session) => {
    const h = harness({ device: undefined, session });
    h.fake.respond('devices.list', () => [booted('A'), booted('B'), booted('C')]);
    h.fake.respond('devices.boot', (args) => {
      if ((args as { udid?: string }).udid === 'C') throw new AppError('COMMAND_FAILED', 'simctl boot failed');
      return {};
    });
    // The two slots warmed first never close; the failed one's close goes through.
    h.fake.respond('sessions.close', vi.fn().mockImplementationOnce(() => new Promise(() => undefined)).mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValue({}));
    const prefix = `${session ?? 'e2e'}-${OWNER}-run_1-${IOS_TARGET}`;
    const pending = [0, 1].map((slot) => `"${prefix}-${slot}" (the close did not finish in time)`).join(', ');
    const recovery = session === undefined ? '. Release each held device with `npx agent-device close --session <name>`' : '';
    const detail = `agent-device could not close session ${pending}${recovery}`;
    const lines: string[] = [];
    vi.useFakeTimers();
    try {
      const preparing = h.prepare({ demand: 3, onEvent: (event) => lines.push(event.message) }).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await preparing).toHaveProperty('message', expect.stringMatching(new RegExp(`simctl boot failed\\n${detail.replace(/[().`<>]/g, '\\$&')}$`)));
      expect(lines.filter((line) => line.includes(`${prefix}-0`))).toEqual([`cleanup after failed prepare: ${detail}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a failed warm\'s hung close to the 30 second rollback deadline and names it', async () => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A')]);
    h.fake.respond('devices.boot', () => { throw new AppError('COMMAND_FAILED', 'simctl boot failed'); });
    h.fake.respond('sessions.close', () => new Promise(() => undefined));
    const session = `e2e-${OWNER}-run_1-${IOS_TARGET}-0`;
    vi.useFakeTimers();
    try {
      const preparing = h.prepare().catch((cause: unknown) => cause);
      let settled = false;
      void preparing.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await preparing).toHaveProperty('message', expect.stringContaining(`simctl boot failed\nagent-device could not close session "${session}" (the close did not finish in time)`));
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes what a prepare that fails part-way warmed', async () => {
    const failing = harness({ device: undefined });
    failing.fake.respond('devices.list', () => [booted('E'), booted('F')]);
    failing.fake.respond('devices.boot', (args) => {
      if ((args as { udid?: string }).udid === 'F') throw new AppError('COMMAND_FAILED', 'simctl boot failed');
      return {};
    });
    failing.fake.respond('sessions.close', () => { throw new AppError('COMMAND_FAILED', 'daemon refused'); });
    await expect(failing.prepare({ demand: 2 })).rejects.toThrow(/simctl boot failed/);
    expect(failing.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(2);
  });

  it.each([undefined, 0, 50])('names the pending local close on abort or deadline (timeoutMs: %s)', async (timeoutMs) => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A')]);
    const prepared = await h.prepare();
    h.fake.respond('sessions.close', () => new Promise(() => undefined));
    const budget = new AbortController();
    const disposing = timeoutMs === undefined
      ? prepared.dispose!({ signal: budget.signal })
      : withScopedBudget(
          timeoutMs,
          budget.signal,
          () => new Error('outer cleanup timeout'),
          (signal) => prepared.dispose!({ signal, timeoutMs }),
        );
    if (timeoutMs === undefined) budget.abort();
    await expect(disposing).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(`"${prepared.resources![0]!.session}" (the close did not finish in time)`),
    });
    await expect(disposing).rejects.toThrow('npx agent-device close --session <name>');
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(1);
  });

  it.each([
    [false, 'closed'],
    [false, 'refused'],
    [true, 'closed'],
    [true, 'gone'],
  ] as const)('uses the post-boot close when prepare was cancelled (early refusal: %s, post-boot: %s)', async (earlyRefusal, postBoot) => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A')]);
    const boot = deferred<object>();
    let landed = false;
    h.fake.respond('devices.boot', () => boot.promise.then((value) => {
      landed = true;
      return value;
    }));
    const closedAfterBoot: boolean[] = [];
    h.fake.respond('sessions.close', () => {
      closedAfterBoot.push(landed);
      if (!landed && earlyRefusal) throw new AppError('COMMAND_FAILED', 'early close refused');
      if (landed && postBoot === 'refused') throw new AppError('COMMAND_FAILED', 'late close refused');
      if (landed && postBoot === 'gone') throw new AppError('SESSION_NOT_FOUND', 'no such session');
      return {};
    });
    const cancel = new AbortController();
    const lines: string[] = [];
    const preparing = h.prepare({ signal: cancel.signal, onEvent: (event) => lines.push(event.message) });
    await vi.waitFor(() => expect(h.fake.methods()).toContain('devices.boot'));
    cancel.abort(new Error('cancelled'));
    await vi.waitFor(() => expect(closedAfterBoot).toEqual([false]));
    boot.resolve({});
    await expect(preparing).rejects.toThrow(/cancelled/);
    expect(closedAfterBoot).toEqual([false, true]);
    expect(lines).not.toContain('a warmed session did not close: early close refused');
    const rollback = lines.filter((line) => line.startsWith('cleanup after failed prepare:'));
    expect(rollback).toEqual(postBoot === 'refused' ? [expect.stringContaining(`"e2e-${OWNER}-run_1-${IOS_TARGET}-0" (late close refused)`)] : []);
  });

  it('closes the session of a boot that lands after its start was cancelled, so the device is not left claimed under this process', async () => {
    const h = harness({ device: 'A' });
    const boot = deferred<object>();
    let landed = false;
    h.fake.respond('devices.boot', () => boot.promise.then((value) => {
      landed = true;
      return value;
    }));
    const closedAfterBoot: boolean[] = [];
    h.fake.respond('sessions.close', () => {
      closedAfterBoot.push(landed);
      return {};
    });
    const cancel = new AbortController();
    const starting = h.start({ signal: cancel.signal });
    await vi.waitFor(() => expect(h.fake.methods()).toContain('devices.boot'));
    cancel.abort(new Error('cancelled'));
    await expect(starting).rejects.toThrow();
    // The start's own dispose closes the session before the boot lands; the boot that lands later is closed again.
    expect(closedAfterBoot).toEqual([false]);
    boot.resolve({});
    await vi.waitFor(() => expect(closedAfterBoot).toEqual([false, true]));
  });

  it('closes the session of a boot that fails after its start was cancelled, since it may have claimed the device first', async () => {
    const h = harness({ device: 'A' });
    const boot = deferred<object>();
    let failed = false;
    h.fake.respond('devices.boot', () => boot.promise.then(() => {
      failed = true;
      throw new Error('boot failed late');
    }));
    const closedAfterBoot: boolean[] = [];
    h.fake.respond('sessions.close', () => {
      closedAfterBoot.push(failed);
      return {};
    });
    const cancel = new AbortController();
    const starting = h.start({ signal: cancel.signal });
    await vi.waitFor(() => expect(h.fake.methods()).toContain('devices.boot'));
    cancel.abort(new Error('cancelled'));
    await expect(starting).rejects.toThrow();
    expect(closedAfterBoot).toEqual([false]);
    boot.resolve({});
    await vi.waitFor(() => expect(closedAfterBoot).toEqual([false, true]));
  });

  it('returns JSON resources for devices selected by UDID, name or discovery', async () => {
    const entries = (resources: readonly MobileResource[] | undefined) => {
      expect(resources?.length).toBeGreaterThan(0);
      validateJsonEntries(resources!, (index) => `prepare() resource ${index}`);
    };
    // A UDID `E2E_DEVICE` names, as CI's `--device` does: bound by name, then selected by id.
    vi.stubEnv('E2E_DEVICE', '6F1C7E2A-8D4B-4F3A-9C1E-2B7D5A9E0F13');
    const udid = harness({ device: 'iPhone 16e' });
    const fromUdid = await udid.prepare();
    expect(fromUdid.resources?.[0]?.binding).toStrictEqual({ deviceId: '6F1C7E2A-8D4B-4F3A-9C1E-2B7D5A9E0F13', session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` });
    entries(fromUdid.resources);
    await disposeHarnesses();
    vi.unstubAllEnvs();
    // A name a booted device lists, a name a boot resolves, and discovery.
    const listed = harness({ device: ['iPhone 17'] });
    listed.fake.respond('devices.list', () => [booted('U-17', 'iPhone 17')]);
    entries((await listed.prepare()).resources);
    await disposeHarnesses();
    const resolved = harness({ device: 'iPhone 16e' });
    resolved.fake.respond('devices.boot', (args) => ((args as { device?: string }).device === 'iPhone 16e' ? { id: 'U-16E', device: 'iPhone 16e' } : {}));
    entries((await resolved.prepare()).resources);
    await disposeHarnesses();
    const discovered = harness({ device: undefined });
    discovered.fake.respond('devices.list', () => [booted('U-A'), booted('U-B')]);
    entries((await discovered.prepare({ demand: 2 })).resources);
  });
});
