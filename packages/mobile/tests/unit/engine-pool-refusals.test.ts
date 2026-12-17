/**
 * A device agent-device refuses because another session holds it, over a
 * scripted client: in `prepare`, a local slot moves to the next free device,
 * keeps its device when the refusal ends with its command, or is dropped; a
 * lease and a slot no device was found for are never moved. A second
 * context skips a device the same way.
 */

import { AppError } from 'agent-device';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineProvisionResult } from '@e2e-dev/core/engine';
import type { MobileResource } from '../../src/bindings.ts';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import { createFakeClient, type FakeClient } from '../helpers/fake-client.ts';
import { disposeHarnesses, harness, PROJECT_ROOT, IOS_TARGET, OWNER } from '../helpers/harness.ts';

beforeEach(() => {
  // Refusal tests exercise local auto-discovery pools where more devices are booted than slots.
  vi.stubEnv('CI', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await disposeHarnesses();
});

const device = (id: string, booted = true) => ({ platform: 'ios', id, name: id, booted });
const free = [device('A'), device('B'), device('C')];
const opened = (session = 's') => ({ session, appName: 'Settings', appBundleId: 'com.apple.Preferences', identifiers: {} });

/** The devices a run's workers drive, by id, as JSON. */
const ids = (...devices: readonly string[]): string => JSON.stringify(devices);

/** A prepare's outcome as a value: the devices bound, or `rejected: <message>`. */
const bound = (prepared: Promise<EngineProvisionResult<MobileResource>>): Promise<string> =>
  prepared.then(
    (result) => ids(...(result.resources ?? []).map(({ binding }) => binding.deviceId ?? binding.device ?? '')),
    (error: unknown) => `rejected: ${(error as Error).message}`,
  );

/** One scripted client per session, as agent-device gives each its own, so a dispose is read by the sessions it closed. */
function pool(script: (fake: FakeClient, session: string) => void) {
  const clients: [string, FakeClient][] = [];
  const engine = buildEngine(
    mobileRuntime({ platform: 'ios' }, (session) => {
      const fake = createFakeClient({ 'apps.open': () => opened(session) });
      script(fake, session);
      clients.push([session, fake]);
      return fake.client;
    }),
  );
  const prepared = (demand: number, onNotice: (line: string) => void) =>
    engine.provision!({ runId: 'run-1', targetName: 'ios', app: { declared: { bundleId: 'Settings' } }, projectRoot: PROJECT_ROOT, headed: false, demand, signal: new AbortController().signal, onEvent: (event) => onNotice(event.message) });
  let last: EngineProvisionResult<MobileResource> | undefined;
  return {
    clients,
    prepare: (demand: number, onNotice: (line: string) => void = () => undefined) => bound(prepared(demand, onNotice).then((result) => (last = result))),
    closed: async (): Promise<string[]> => {
      await last?.dispose?.({ signal: new AbortController().signal });
      return clients.flatMap(([session, fake]) => fake.methods().filter((method) => method === 'sessions.close').map(() => session)).toSorted();
    },
  };
}

const refuse = (refusal: (id: string) => AppError, refused: readonly string[], answer: unknown = {}) => (args: unknown) => {
  const id = (args as { udid?: string }).udid ?? '?';
  if (refused.includes(id)) throw refusal(id);
  return answer;
};

const NONE_FREE = 'no other ios device in the pool is free for worker slot 0: boot another one, or name a free device';
/** The same, for a device a session the user opened holds, which a run can attach to. */
const NONE_FREE_ATTACH = 'no other ios device in the pool is free for worker slot 0: boot another one, name a free device, or run inside a holding session with `AGENT_DEVICE_SESSION=<name>`';

// agent-device refuses a device another live session holds in three shapes: a claim names the holder in
// `owner.session`, a session of the same daemon in `session`, and a workspace session in `session`.
const claimed = (id: string, session = 'e2e-other'): AppError =>
  new AppError('DEVICE_IN_USE', `ios device ${id} is owned by session "${session}" in workspace "/w".`, {
    reason: 'DEVICE_CLAIM_LIVE_OWNER',
    owner: { session, workspace: '/w' },
    dispatched: 'no',
  });
const inSession = (id: string): AppError => new AppError('DEVICE_IN_USE', 'Device is already in use by session "e2e-other".', { session: 'e2e-other', deviceId: id, dispatched: 'no' });
const inWorkspace = (id: string): AppError =>
  new AppError('DEVICE_IN_USE', 'Device is already in use by workspace session "e2e-other".', { reason: 'WORKSPACE_SESSION_SCOPE_CONFLICT', session: 'e2e-other', deviceId: id, dispatched: 'no' });
// One command's own claim (`transient:<command>`), which ends with the command.
const transient = (id: string): AppError =>
  new AppError('DEVICE_IN_USE', `ios device ${id} is owned by session "transient:prepare" in workspace "/elsewhere".`, {
    reason: 'DEVICE_CLAIM_LIVE_OWNER',
    owner: { session: 'transient:prepare', workspace: '/elsewhere' },
    dispatched: 'no',
  });

describe('a device another agent-device session holds', () => {
  it('moves a local slot refused at the boot or the runner start to a free device, and closes every session it warmed', async () => {
    for (const [method, refusal] of [['devices.boot', claimed], ['command.prepare', inSession], ['command.prepare', inWorkspace]] as const) {
      const h = pool((fake) => {
        // B is claimed by another session, so the slot passes over it to C without trying it.
        fake.respond('devices.list', () => [device('A'), { ...device('B'), claimedBy: { session: 'e2e-elsewhere-0' } }, device('C')]);
        fake.respond(method, refuse(refusal, ['A']));
      });
      const lines: string[] = [];
      expect(await h.prepare(1, (line) => lines.push(line)), method).toBe(ids('C'));
      expect(lines, method).toContain('A is held by agent-device session "e2e-other"; trying the next free device');
      expect(lines, method).toContain('slot 0 drives C instead');
      // The slot's session is named after the run and the slot, on A and then on C; each warm-up is closed.
      expect(await h.closed(), method).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`, `e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    }

    // A configured pool moves to its next entry too, a device no other slot drives.
    const configured = harness({ device: ['A', 'B', 'C'] });
    configured.fake.respond('devices.list', () => free);
    configured.fake.respond('devices.boot', refuse(claimed, ['B']));
    expect(await bound(configured.prepare({ demand: 2 }))).toBe(ids('A', 'C'));
  });

  it('reports a refused close for a local slot that prepare dropped', async () => {
    const h = harness();
    h.fake.respond('devices.list', () => [device('A'), device('B')]);
    h.fake.respond('devices.boot', refuse(claimed, ['B']));
    h.fake.respond('sessions.close', () => { throw new AppError('COMMAND_FAILED', 'close refused'); });
    const prepared = await h.prepare({ demand: 2 });
    expect(prepared.resources).toHaveLength(1);
    h.fake.respond('sessions.close', () => ({}));
    await expect(prepared.dispose!({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(`"e2e-${OWNER}-run_1-${IOS_TARGET}-1" (close refused)`),
    });
  });

  it('keeps a close refusal when the same session name moves to another device', async () => {
    const h = pool((fake) => {
      fake.respond('devices.list', () => free);
      fake.respond('devices.boot', refuse(claimed, ['A']));
      fake.respond('sessions.close', () => {
        if ((fake.lastArgs('devices.boot') as { udid: string }).udid === 'A') throw new AppError('COMMAND_FAILED', 'A close refused');
        return {};
      });
    });
    expect(await h.prepare(1)).toBe(ids('B'));
    await expect(h.closed()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(`"e2e-${OWNER}-run_1-${IOS_TARGET}-0" (A close refused)`),
    });
  });

  it('keeps a device a short-lived command refused after the boot when none other is free, and drops a slot whose boot was refused', async () => {
    for (const [method, devices, demand, expected] of [
      ['command.prepare', [device('A')], 1, ids('A')],
      ['command.prepare', [device('A'), device('B')], 1, ids('B')],
      ['command.prepare', [device('A'), device('B')], 2, ids('A', 'B')],
      ['devices.boot', [device('A'), device('B')], 1, ids('B')],
      ['devices.boot', [device('A'), device('B')], 2, ids('B')],
      ['devices.boot', [device('A'), device('Z', false)], 1, `rejected: boot failed: ios device A is owned by session "transient:prepare" in workspace "/elsewhere"; ${NONE_FREE}`],
    ] as const) {
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => devices);
      h.fake.respond(method, refuse(transient, ['A']));
      const prepared = h.prepare({ demand });
      const label = `${method} on ${devices.map((listed) => listed.id).join()} with ${demand} slot(s)`;
      expect(await bound(prepared), label).toBe(expected);
      // The worker starts on the device its slot kept or moved to.
      const resources = await prepared.then((result) => result.resources ?? [], () => []);
      if (resources.length === 1) {
        await h.start({ resource: resources[0]! });
        expect(h.fake.lastArgs('devices.boot'), label).toMatchObject({ udid: resources[0]!.binding.deviceId });
      }
      await disposeHarnesses();
    }

    // A short-lived refusal skips a free device reserved by another target and keeps the slot's own device.
    const reserved = harness({ device: undefined });
    reserved.fake.respond('devices.list', () => [device('A'), device('B')]);
    reserved.fake.respond('command.prepare', refuse(transient, ['A']));
    const kept = await reserved.prepare({ demand: 1, reservedResources: ['B'] });
    expect(ids(...(kept.resources ?? []).map(({ binding }) => binding.deviceId ?? binding.device ?? ''))).toBe(ids('A'));
    await reserved.start({ resource: kept.resources![0]! });
    expect(reserved.fake.lastArgs('devices.boot')).toMatchObject({ udid: 'A' });
    await disposeHarnesses();
  });

  it('never moves a leased device or a slot no device was found for, nor on a failure that is no live claim', async () => {
    const lease = {
      name: 'toy-cloud',
      acquire: async (request: { slot: number }) => ({ id: `lease-${request.slot}`, daemon: { baseUrl: 'https://0.example' }, deviceId: 'A' }),
      release: async () => undefined,
    };
    const leased = harness({ device: lease });
    leased.fake.respond('devices.boot', () => {
      throw claimed('A');
    });
    expect(await bound(leased.prepare())).toMatch(/^rejected: boot failed: ios device A is owned by session/);
    await disposeHarnesses();

    // No inventory to learn an id from: a refused runner start is left to the first test.
    const unlisted = harness({ device: 'A' });
    unlisted.fake.respond('devices.list', () => []);
    unlisted.fake.respond('command.prepare', () => {
      throw inSession('A');
    });
    const lines: string[] = [];
    expect(await bound(unlisted.prepare({ onEvent: (event) => lines.push(event.message) }))).toBe(ids('A'));
    expect(lines.some((line) => /automation runner not prepared \(.*Device is already in use/.test(line)), lines.join(' | ')).toBe(true);
    await disposeHarnesses();

    // A claim awaiting recovery or one agent-device cannot verify, and any other boot failure, keep their own error.
    for (const failure of [
      new AppError('DEVICE_IN_USE', 'ios device A is owned by session "e2e-gone" in workspace "/w".', { reason: 'DEVICE_CLAIM_RECOVERY_PENDING', owner: { session: 'e2e-gone' }, dispatched: 'no' }),
      new AppError('DEVICE_IN_USE', 'ios device A is owned by session "e2e-gone" in workspace "/w".', { reason: 'DEVICE_CLAIM_OWNER_UNCERTAIN', owner: { session: 'e2e-gone' }, dispatched: 'no' }),
      new AppError('COMMAND_FAILED', 'simctl boot failed'),
    ]) {
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => free);
      h.fake.respond('devices.boot', () => {
        throw failure;
      });
      expect(await bound(h.prepare())).toBe(`rejected: boot failed: ${failure.message}`);
      expect(h.fake.methods().filter((method) => method === 'devices.list')).toHaveLength(1);
      await disposeHarnesses();
    }
  });

  it('fails with the last refusal when no device is left, and never reads a failed inventory as nothing free', async () => {
    let inventories = 0;
    const blind = pool((fake) => {
      fake.respond('devices.list', () => {
        if (++inventories > 1) throw new AppError('COMMAND_FAILED', 'simctl list failed');
        return [device('A'), device('B')];
      });
      fake.respond('command.prepare', refuse(inSession, ['A']));
    });
    expect(await blind.prepare(2)).toMatch(/^rejected: .*simctl list failed/);

    // E2E_DEVICE pins one device: refused, there is nowhere to move, so the refusal is the error.
    vi.stubEnv('E2E_DEVICE', 'A');
    const pinned = harness({ device: undefined });
    pinned.fake.respond('devices.list', () => free);
    pinned.fake.respond('command.prepare', refuse(inSession, ['A']));
    expect(await bound(pinned.prepare())).toBe(`rejected: prepare ios-runner failed: Device is already in use by session "e2e-other"; ${NONE_FREE_ATTACH}`);
    vi.unstubAllEnvs();
    vi.stubEnv('CI', '');
    await disposeHarnesses();

    for (const after of [free, []]) {
      let lists = 0;
      const taken = harness({ device: undefined });
      taken.fake.respond('devices.list', () => (++lists === 1 ? free : after));
      taken.fake.respond('devices.boot', (args) => {
        throw claimed((args as { udid?: string }).udid ?? '?');
      });
      const last = after.length === 0 ? 'A' : 'C';
      await expect(taken.prepare()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringMatching(new RegExp(`^boot failed: ios device ${last} is owned by session "e2e-other" in workspace "/w"; ${NONE_FREE_ATTACH}$`)),
        cause: expect.objectContaining({ message: expect.stringMatching(new RegExp(`^boot failed: ios device ${last} is owned by`)) }),
      });
      await disposeHarnesses();
    }
  });

  it('names a session the rollback could not close once, beside the boot refusal, with the recovery', async () => {
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [device('A')]);
    h.fake.respond('devices.boot', refuse(claimed, ['A']));
    h.fake.respond('sessions.close', () => { throw new AppError('COMMAND_FAILED', 'close refused'); });
    const session = `e2e-${OWNER}-run_1-${IOS_TARGET}-0`;
    const failure = await h.prepare().catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE' });
    const text = (failure as Error).message;
    expect(text).toMatch(/^boot failed: ios device A is owned by session/);
    expect(text).toContain(`\nagent-device could not close session "${session}" (close refused). Release each held device with \`npx agent-device close --session <name>\``);
    expect(text.split(session)).toHaveLength(2);
  });

  it('opens a second context on the next device another session does not hold', async () => {
    const h = harness({ device: ['A', 'B', 'C'] });
    h.fake.respond('devices.list', () => free);
    h.fake.respond('devices.boot', (args) => {
      if ((args as { udid?: string }).udid === 'B') throw claimed('B');
      return { id: (args as { udid?: string }).udid, device: 'iPhone' };
    });
    const lines: string[] = [];
    await h.start({ resource: { binding: { deviceId: 'A' }, session: 'e2e-run-1-0', runId: 'run-1', targetName: 'ios' }, onEvent: (event) => lines.push(event.message) });
    await h.open();
    const second = await h.open();
    const message = 'B is held by agent-device session "e2e-other"; trying the next free device';
    expect(h.events).toContainEqual({ type: 'notice', message });
    expect(lines).not.toContain(message);
    expect(h.fake.lastArgs('devices.boot')).toMatchObject({ udid: 'C' });
    // Beside a session e2e did not name, the context's session is still this process's own.
    expect(h.sessions.at(-1)).toMatch(new RegExp(`^e2e-${OWNER}-ctx-[0-9a-f]{8}$`));
    await second.dispose({ signal: new AbortController().signal });
  });
});
