/**
 * The local devices one target drives: one simulator, emulator, or phone per
 * worker, each under an agent-device session named after the run and the
 * worker slot (`e2e-<runId>-<slot>`). A named `device` is a pool of one and a
 * list a pool of many; with no `device` the pool is every booted device of
 * the platform no other session holds, discovered in `provision`; `E2E_DEVICE`
 * (`e2e run --device`) narrows the pool to one device. A `DeviceProvider`
 * leases hosted devices instead (`leased.ts`); the pool then only names the
 * sessions and finds the provider's recorder.
 *
 * Every run and every `launch()` has a run id of its own, so its sessions are
 * its own too: a device another run, a nested `launch()`, or a sibling
 * handle drives is claimed by a session of another name, which agent-device
 * lists (`claimedBy`) and refuses to hand over. `prepareLocal` binds one
 * device per worker, skips or moves off a device another session holds,
 * warms each once per run before any worker exists, and hands each worker
 * its `MobileResource`. What it returns closes the sessions it warmed. A
 * worker that opens a second handle takes another free device with `acquire`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import { ConfigurationError, EngineError, rejectUnknownOptions, TestError, type EngineDisposeOptions, type EngineProvisionResult } from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import {
  deviceKey,
  deviceLabel,
  deviceSelection,
  readsAsDeviceId,
  reservationId,
  type MobileResource,
  type PoolPrepareInfo,
  type SlotBinding,
} from './bindings.ts';
import { deviceHolder, isDaemonNotRunning, isShortLivedClaim, runCommand } from './errors.ts';
import type { AgentDeviceClient, MobileOptions, MobilePlatform, ClientFactory } from './options.ts';
import { asDeviceProvider, type DeviceProvider, type RecordingDeviceProvider } from './provider.ts';
import { bootRequest, rollback, unclosedSessions, warmSession, WarmedSessions } from './warm.ts';

/** The environment variable `e2e run --device` sets: the one local device a run drives. */
const DEVICE_VARIABLE = 'E2E_DEVICE';
/** agent-device's own variable for the session its commands run in: a run inside one attaches to it. */
const SESSION_VARIABLE = 'AGENT_DEVICE_SESSION';
/** How the held-device errors point at attaching, for a device a session the user opened holds. */
const ATTACH_HINT = 'run inside a holding session with `AGENT_DEVICE_SESSION=<name>`';
/** Where the claims on attached sessions live: one set per process, whichever copy of this package reads it. */
const ATTACHED_CLAIMS = Symbol.for('e2e.mobile.attachedSessions');

/** The attached sessions targets and workers in this process drive, by daemon scope and address. */
function attachedClaims(): Set<string> {
  const store = globalThis as { [ATTACHED_CLAIMS]?: Set<string> };
  return (store[ATTACHED_CLAIMS] ??= new Set());
}

/** Which daemon a session address belongs to, canonicalized from agent-device's env vars. */
function daemonScope(): string {
  const url = nonBlank(process.env['AGENT_DEVICE_DAEMON_BASE_URL']);
  if (url !== undefined) return url.replace(/\/+$/, '');
  const stateDir = nonBlank(process.env['AGENT_DEVICE_STATE_DIR']);
  return stateDir === undefined ? 'local' : path.resolve(stateDir);
}

/** An open agent-device session, resolved to the address `--session` must carry. */
interface OpenSession {
  readonly name: string;
  readonly address: string;
  readonly platform: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly kind: string | undefined;
}

/** An open session resolved and checked for a target to attach to. */
export interface AttachedSession extends OpenSession {
  /** What the user named it by. */
  readonly requested: string;
}

/** What else of the run an attached session is checked against. */
interface AttachContext {
  /** The device a launch names for itself. */
  readonly device?: string | undefined;
  /** Devices other targets of the run hold. */
  readonly reservedDevices?: ReadonlySet<string> | undefined;
  readonly targetName?: string | undefined;
}

/** The sessions the daemon `client` reaches has open, each with its device. */
async function listSessions(client: AgentDeviceClient, signal: AbortSignal): Promise<OpenSession[]> {
  const listed: unknown = await runCommand('session list', () => client.sessions.list(), signal);
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((entry: unknown): OpenSession[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { name, address, device } = entry as { name?: unknown; address?: unknown; device?: unknown };
    if (typeof name !== 'string' || typeof device !== 'object' || device === null) return [];
    const { id, name: deviceName, platform, kind } = device as { id?: unknown; name?: unknown; platform?: unknown; kind?: unknown };
    if (typeof id !== 'string' || typeof platform !== 'string') return [];
    return [{
      name,
      address: typeof address === 'string' && address !== '' ? address : name,
      platform,
      deviceId: id,
      deviceName: typeof deviceName === 'string' && deviceName !== '' ? deviceName : id,
      kind: typeof kind === 'string' ? kind : undefined,
    }];
  });
}

/** `"<address>" (<device>)`: how an error lists an open session. */
function listedSession(session: OpenSession): string {
  return `"${session.address}" (${session.deviceName})`;
}

/** The open session `requested` addresses exactly, else the one of that name; `undefined` for none, `ENGINE_FAILURE` for several of that name. */
function matchSession(requested: string, open: readonly OpenSession[]): OpenSession | undefined {
  const byAddress = open.find((entry) => entry.address === requested);
  if (byAddress !== undefined) return byAddress;
  const byName = open.filter((entry) => entry.name === requested);
  if (byName.length > 1) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `${byName.length} open agent-device sessions are named "${requested}" (${byName.map(listedSession).join(', ')}); pass one by its address`,
      { retryable: false },
    );
  }
  return byName[0];
}

/** A value from the environment, trimmed; `undefined` when unset or blank. */
function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/** A device as agent-device's inventory lists it, with the agent-device session that holds it, when one does. */
interface ListedDevice {
  readonly id: string;
  readonly name: string;
  readonly booted: boolean;
  readonly claimedBy?: string | undefined;
}

/** Lists the platform's devices, booted or not, in agent-device's inventory order. */
type DeviceInventory = (signal: AbortSignal) => Promise<ListedDevice[]>;

/** The devices of `platform` agent-device's inventory lists through `client`, in its order. */
export async function listDevices(client: AgentDeviceClient, platform: MobilePlatform, signal: AbortSignal): Promise<ListedDevice[]> {
  const inventory: unknown = await runCommand('devices', () => client.devices.list({ platform }), signal);
  if (!Array.isArray(inventory)) return [];
  return inventory
    .filter(
      (device): device is { id: string; name?: unknown; booted?: unknown; claimedBy?: { session?: unknown } } =>
        typeof device === 'object' &&
        device !== null &&
        (device as { platform?: unknown }).platform === platform &&
        typeof (device as { id?: unknown }).id === 'string',
    )
    .map((device) => {
      const claimedBy = device.claimedBy?.session;
      return obj({
        id: device.id,
        name: typeof device.name === 'string' ? device.name : device.id,
        booted: device.booted === true,
        claimedBy: typeof claimedBy === 'string' ? claimedBy : undefined,
      });
    });
}

/**
 * The bindings for device strings from the config, in order. agent-device
 * matches a `device` name against device names only, so an entry equal to a
 * listed device's id (case aside) binds as that id: a physical iPhone's
 * hardware UDID or an Android phone's adb serial, which tells apart two
 * phones of the same model and name. Every other entry stays a name. A
 * shut-down Android AVD is listed under its AVD name, so its id is no serial
 * and it stays a name that agent-device boots. Entries that already read as
 * a simulator UDID or an emulator serial need no listing, so `list` is not
 * called for them.
 */
export async function bindConfiguredDevices(
  devices: readonly string[],
  platform: MobilePlatform,
  list: () => Promise<readonly ListedDevice[]>,
): Promise<SlotBinding[]> {
  if (devices.every(readsAsDeviceId)) return devices.map((device) => ({ device }));
  const ids = new Map(
    (await list())
      .filter((device) => device.booted || platform !== 'android')
      .map((device) => [device.id.toLowerCase(), device.id]),
  );
  return devices.map((device) => {
    const id = ids.get(device.toLowerCase());
    return id === undefined ? { device } : { deviceId: id };
  });
}

/**
 * `binding` selecting the device by `deviceId` instead of its name. The key
 * is dropped because a device binding must survive JSON serialization.
 */
function byId(binding: SlotBinding, deviceId: string): SlotBinding {
  const { device: _name, ...rest } = binding;
  return { ...rest, deviceId };
}

/** Whether the `device` option names a pool of devices rather than one device or a provider. */
export function isDeviceList(device: unknown): device is readonly string[] {
  return Array.isArray(device);
}

/** A device name from the `device` option; a blank one would select no device, and the daemon would refuse several booted ones as ambiguous. */
function namedDevice(device: unknown): string {
  if (typeof device !== 'string' || device.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names a simulator, emulator, or phone by name, UDID, or serial, and must not be blank; omit it to use every booted one');
  }
  return device;
}

/** Whether a binding selects, by id, a device another session holds. */
function isHeld(binding: SlotBinding, held: ReadonlySet<string>): boolean {
  return binding.deviceId !== undefined && held.has(binding.deviceId);
}

/** Whether a binding drives a device on this machine's own daemon, rather than a provider's lease. */
export function isLocal(binding: SlotBinding): boolean {
  return binding.daemon === undefined && binding.client === undefined && binding.leaseId === undefined;
}

/** Where a local pool's devices come from: a configured list, or the booted devices. */
interface LocalSource {
  /** Devices the source holds at most, when known before `provision`. */
  readonly size?: number | undefined;
  /** One binding per worker slot the run will use, `info.slots` at most and never none. */
  bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]>;
  /** Every device the source may drive, in preference order, but those `taken` names. */
  candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]>;
}

/** Names the session slot `slot` of run `runId` drives on target `targetName`; see `DevicePool.sessionFor`. */
type SessionNamer = (runId: string, slot: number, targetName: string) => string;

/** How `DevicePool.acquire` picks: for the worker's own device (`primary`), and through `reserve` beside other acquires. */
interface AcquireOptions {
  readonly primary?: boolean;
  readonly device?: string | undefined;
  readonly reserve?: (device: string) => boolean;
}

/**
 * The devices named in the config, bound in order, as many as the run has
 * slots, each a name or the id `bindConfiguredDevices` resolves it to. A
 * failed listing fails `provision`, as discovery does. A device another session
 * holds is replaced by a later entry the run did not bind.
 */
class ConfiguredDevices implements LocalSource {
  readonly size: number;

  constructor(
    private readonly devices: readonly string[],
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
  ) {
    this.size = devices.length;
  }

  async bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]> {
    return bindConfiguredDevices(this.devices.slice(0, Math.min(info.slots, this.size)), this.platform, () => this.inventory(info.signal));
  }

  async candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]> {
    const bindings = await bindConfiguredDevices(this.devices, this.platform, () => this.inventory(signal));
    return bindings.filter((binding) => !taken.has(deviceKey(binding) ?? ''));
  }
}

/** A listed device's display name, with its id in parentheses when they differ. */
function formatListedDevice(device: Pick<ListedDevice, 'id' | 'name'>): string {
  return device.name === device.id ? device.name : `${device.name} (${device.id})`;
}

/** True when `CI` is set and not blank, `0`, or `false`. */
function isCi(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env['CI']?.trim().toLowerCase();
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/**
 * Every booted device of the platform no other agent-device session holds, as
 * many as the run has slots; with none booted, one slot that boots a shut-down
 * simulator or emulator agent-device picks. A device held by one of the
 * run's own slot sessions stays in the pool: that is the session it resumes.
 */
class BootedDevices implements LocalSource {
  constructor(
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
    private readonly session: SessionNamer,
  ) {}

  async bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(info.signal);
    const own = new Set(Array.from({ length: info.slots }, (_, slot) => this.session(info.runId, slot, info.targetName)));
    const held = booted.filter((device) => device.claimedBy !== undefined && !own.has(device.claimedBy));
    const free = booted.filter((device) => !held.includes(device));
    const heldBy = held.map((device) => `${formatListedDevice(device)} by session "${device.claimedBy}"`).join(', ');
    if (free.length === 0 && held.length > 0) {
      const ways = ['boot another one', 'close a holding session', 'name the device in the target\'s `device` option'];
      if (held.some((device) => isUserSession(device.claimedBy!))) ways.push(ATTACH_HINT);
      throw new EngineError(
        'ENGINE_FAILURE',
        `every booted ${this.platform} device is held by another agent-device session (${heldBy}); ${ways.slice(0, -1).join(', ')}, or ${ways.at(-1)!}`,
        { retryable: false },
      );
    }
    if (free.length === 0) {
      info.log(`no booted ${this.platform} device; agent-device boots a shut-down one (iPhone over iPad over Apple TV on iOS, phone or tablet over TV on Android, then newest OS, then name)`);
      return [{}];
    }
    const eligible = free.filter((device) => !info.reservedDevices?.has(reservationId(this.platform, device.id)));
    if (isCi(info.env) && eligible.length > info.slots) {
      const devices = eligible.map(formatListedDevice).join(', ');
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${eligible.length} free booted ${this.platform} device(s) match, but this run only needs ${info.slots} worker slot(s) (${devices}); in CI, set \`device\` on the target or pass \`--device\` (\`E2E_DEVICE\`) to choose one (fewer runnable work units reduce slots below \`workers\`)`,
      );
    }
    // Keep `free` when every free booted device is reserved so `place()` refuses rather than cold-booting another device.
    if (eligible.length === 0) {
      return free.slice(0, info.slots).map((device) => ({ deviceId: device.id }));
    }
    const chosen = eligible.slice(0, info.slots);
    const skipped = held.length === 0 ? '' : `, skipping ${held.length} held by another agent-device session (${heldBy})`;
    const others = eligible.slice(chosen.length);
    const extra = others.length === 0
      ? ''
      : ` (other free booted device(s): ${others.map(formatListedDevice).join(', ')}; set \`device\` or pass \`--device\` to choose one)`;
    info.log(`${booted.length} booted ${this.platform} device(s)${skipped}; driving ${chosen.length}: ${chosen.map(formatListedDevice).join(', ')}${extra}`);
    return chosen.map((device) => ({ deviceId: device.id }));
  }

  async candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(signal);
    // With none booted, one device agent-device boots, as `bind` takes; the caller boots it to learn its id.
    if (booted.length === 0) return taken.size === 0 ? [{}] : [];
    return booted.filter((device) => !taken.has(device.id)).map((device) => ({ deviceId: device.id }));
  }

  /** Every booted device of the platform, in agent-device's inventory order. */
  private async booted(signal: AbortSignal): Promise<ListedDevice[]> {
    return (await this.inventory(signal)).filter((device) => device.booted);
  }
}

/**
 * A device another live agent-device session claimed between the inventory
 * and the warm-up: another run's, a nested `launch()`'s, or a sibling
 * handle's. `provision` moves that slot to the next free device, or drops it
 * when none is free and other slots remain.
 */
class TakenDevice extends Error {
  /** The resource of a slot that keeps its device when none other is free (`passing`). */
  kept: MobileResource | undefined;

  constructor(
    readonly deviceId: string,
    readonly holder: string,
    readonly refusal: Error,
    /** Refused at the runner start or the open by a short-lived command: the slot may keep its device when none is free. */
    readonly passing: boolean,
    /** The agent-device session that holds the device, when another session does. */
    readonly holderSession?: string,
  ) {
    super(`device ${deviceId} is held by ${holder}`, { cause: refusal });
  }
}

/**
 * Closes every session a local `provision` warmed. Under the default prefix a
 * session left open holds its device from the next run, so one that did not
 * close fails the dispose and names the recovery. Under a custom prefix the
 * user owns the sessions and a close that timed out is logged, unless this
 * is the rollback of a failed `provision`, which reports all it could not undo.
 */
async function closeWarmed(
  sessions: WarmedSessions,
  { signal, timeoutMs }: EngineDisposeOptions,
  report: { readonly heldDevices: boolean; readonly rollback: boolean; readonly log: (line: string) => void },
): Promise<void> {
  const closes = await sessions.close(signal, timeoutMs);
  const unclosed = unclosedSessions(closes);
  if (unclosed !== undefined && report.heldDevices) {
    throw new EngineError('ENGINE_FAILURE', `${unclosed}. Release each held device with \`npx agent-device close --session <name>\``, { retryable: false });
  }
  if (unclosed !== undefined && report.rollback) throw new EngineError('ENGINE_FAILURE', unclosed, { retryable: false });
  for (const { session, reason } of closes) {
    if (reason === null) report.log(`agent-device close timed out for session "${session}"`);
  }
}

/**
 * One target's devices as every process of a run sees them: the local pool
 * when the `device` option names local devices (or none), the provider when
 * it names one, and in both cases the session names.
 */
export class DevicePool {
  /** The local devices the target drives; `undefined` when a provider leases them. */
  private readonly local: LocalSource | undefined;
  /** The provider that leases the target's devices; `undefined` for a local pool. */
  readonly provider: DeviceProvider | undefined;
  /** The platform's device inventory, shared by the configured and the discovered pool. */
  private readonly inventory: DeviceInventory;

  constructor(
    private readonly options: MobileOptions,
    private readonly createClient: ClientFactory,
  ) {
    this.inventory = async (signal) => {
      const devices = await listDevices(this.createClient(this.options.session ?? 'e2e-inventory'), options.platform, signal);
      return this.reclaimDeadSessions(devices);
    };
    const { device } = options;
    const local = device === undefined || typeof device === 'string' || isDeviceList(device);
    this.provider = local ? undefined : asDeviceProvider(device);
    this.local = local ? this.localSource(device) : undefined;
  }

  /**
   * The open agent-device session the target attaches to, resolved and
   * checked, or `undefined` when the run opens sessions of its own. A
   * non-blank `AGENT_DEVICE_SESSION` names one explicitly and fails closed
   * when it is not open. Without it, the `session` option attaches only when
   * an open session of that name on the target's platform exists; when none
   * does, or no daemon is running, the option stays the prefix of the run's
   * own sessions. Read-only: nothing here starts a daemon.
   */
  async attachTarget(signal: AbortSignal, context: AttachContext = {}): Promise<AttachedSession | undefined> {
    if (this.local === undefined) return undefined;
    const explicit = nonBlank(process.env[SESSION_VARIABLE]);
    const requested = explicit ?? nonBlank(this.options.session);
    if (requested === undefined) return undefined;
    let open: OpenSession[];
    try {
      const listing = requested === 'e2e-inventory' ? 'e2e-session-list' : 'e2e-inventory';
      open = await listSessions(this.createClient(listing), signal);
    } catch (cause) {
      if (explicit === undefined && !signal.aborted && isDaemonNotRunning(cause)) return undefined;
      throw cause;
    }
    const matched = matchSession(requested, open);
    if (matched === undefined) {
      if (explicit === undefined) return undefined;
      const { platform } = this.options;
      const candidates = open.filter((entry) => entry.platform === platform && !isOwnedShape(entry.address));
      const listed = candidates.length === 0 ? `no ${platform} session is open` : `open ${platform} sessions: ${candidates.map(listedSession).join(', ')}`;
      throw new EngineError(
        'ENGINE_FAILURE',
        `agent-device session "${requested}" (AGENT_DEVICE_SESSION) is not open (${listed}); open it first (\`npx agent-device open <app> --session ${requested}\`), or unset AGENT_DEVICE_SESSION`,
        { retryable: false },
      );
    }
    // Under the `session` option, a same-named session on the other platform is not ours: keep using `session` as a prefix.
    if (explicit === undefined && matched.platform !== this.options.platform) return undefined;
    return this.checkAttached(requested, matched, context);
  }

  /**
   * The open session `matched` checked before anything boots: not one an e2e
   * run opened for itself, on the target's platform, on the device
   * `E2E_DEVICE` or a launch names (when either does), and not on a device
   * another target of the run holds.
   */
  private checkAttached(requested: string, matched: OpenSession, context: AttachContext): AttachedSession {
    const { platform } = this.options;
    if ([matched.address, matched.name].some(isOwnedShape)) {
      throw new ConfigurationError('INVALID_CONFIG', `cannot attach to "${matched.address}" because it is a session an e2e run opened for itself; name a session you opened`);
    }
    if (matched.platform !== platform) {
      const target = context.targetName === undefined ? `this ${platform} target` : `target "${context.targetName}" (${platform})`;
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `agent-device session "${requested}" runs on ${matched.deviceName}, an ${matched.platform} device, but ${target} drives ${platform}; pick an ${matched.platform} target with --target, or attach an ${platform} session`,
      );
    }
    const pinned = context.device ?? nonBlank(process.env[DEVICE_VARIABLE]);
    if (pinned !== undefined && pinned.toLowerCase() !== matched.deviceId.toLowerCase() && pinned.toLowerCase() !== matched.deviceName.toLowerCase()) {
      const source = context.device === undefined ? 'E2E_DEVICE (e2e run --device) names' : 'the launch names';
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `agent-device session "${requested}" runs on ${matched.deviceName} (${matched.deviceId}), but ${source} device "${pinned}"; drop one of the two`,
      );
    }
    if (context.reservedDevices?.has(reservationId(platform, matched.deviceId))) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `agent-device session "${requested}" runs on ${matched.deviceName}, which already runs another target in this run; run one target with --target`,
      );
    }
    return { ...matched, requested };
  }

  /** Whether an attached session at `address` is already claimed in this process. */
  isClaimed(address: string): boolean {
    return attachedClaims().has(`${daemonScope()}\0${address}`);
  }

  /**
   * Claims an attached session for one target or worker in this process;
   * `UNSUPPORTED_CAPABILITY` when another already drives it. The claim lives
   * on `globalThis`, so every copy of this package loaded in the process
   * shares it. The returned release only drops the claim: the session stays
   * open.
   */
  claimAttached(address: string, label = address): () => void {
    const claims = attachedClaims();
    const key = `${daemonScope()}\0${address}`;
    if (claims.has(key)) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `agent-device session "${label}" is already driven by another active mobile target or session in this process`,
      );
    }
    claims.add(key);
    let held = true;
    return () => {
      if (held) claims.delete(key);
      held = false;
    };
  }

  /**
   * The resource of the one worker that drives an attached session: its
   * device by id and name, the session by the address it resolved to, and
   * `attached`, so no surface boots under it or closes it.
   */
  attachedResource(found: AttachedSession, info: { readonly runId: string; readonly targetName?: string | undefined; readonly device?: string | undefined }): MobileResource {
    const binding = obj({ deviceId: found.deviceId, device: info.device ?? found.deviceName, session: found.address, attached: true as const });
    return { binding, session: found.address, runId: info.runId, targetName: info.targetName ?? 'unprepared' };
  }

  /**
   * One worker on an attached session's device, whatever the run asked for.
   * Nothing boots, no runner is prepared, and nothing in the session changes:
   * it is the user's before the run and after. `dispose` only drops the
   * in-process claim, so the run's end leaves the session open.
   */
  prepareAttached(found: AttachedSession, info: PoolPrepareInfo): EngineProvisionResult<MobileResource> {
    info.log(`running inside agent-device session "${found.requested}" on ${found.deviceName}: one worker${info.slots > 1 ? ` (${info.slots} asked)` : ''}, and the session stays open when the run ends`);
    const release = this.claimAttached(found.address, found.requested);
    return {
      resources: [this.attachedResource(found, info)],
      reservedResources: [...this.reservations([found.deviceId])],
      limit: 1,
      dispose: async () => release(),
    };
  }

  /** Whether the pool drives devices on this machine's own daemon, rather than a provider's leases. */
  get drivesLocalDevices(): boolean {
    return this.local !== undefined;
  }

  /** Local device ids reserved across all targets, even while workers restart. */
  reservations(ids: readonly string[] = []): ReadonlySet<string> {
    return new Set(ids.map((id) => reservationId(this.options.platform, id)));
  }

  /** Validate the same selector before a dedicated launch provisions or a shared runtime acquires a device. */
  launchDevice(overrides: object | undefined): string | undefined {
    if (overrides === undefined) return undefined;
    rejectUnknownOptions('mobile launch', overrides, ['device']);
    if (!('device' in overrides) || typeof overrides.device !== 'string' || overrides.device.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'mobile launch needs a non-empty device name or id');
    }
    if (!this.drivesLocalDevices) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'cannot select a local device on a leased target');
    return overrides.device;
  }

  /** The source a local `device` option names: a configured pool, or the booted devices. */
  private localSource(device: string | readonly string[] | undefined): LocalSource {
    const { platform } = this.options;
    if (device === undefined) return new BootedDevices(platform, this.inventory, (runId, slot, targetName) => this.sessionFor(runId, slot, targetName));
    if (typeof device === 'string') return new ConfiguredDevices([namedDevice(device)], platform, this.inventory);
    if (device.length === 0) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
      );
    }
    return new ConfiguredDevices(device.map(namedDevice), platform, this.inventory);
  }

  /**
   * An explicit launch selects one local device, even when `E2E_DEVICE`
   * pins the test to a different one.
   */
  private runSource(named = process.env[DEVICE_VARIABLE]): LocalSource | undefined {
    if (named === undefined || named.trim() === '' || this.local === undefined) return this.local;
    return new ConfiguredDevices([named], this.options.platform, this.inventory);
  }

  /**
   * The device provider when its service records the devices it leases,
   * in every process: the pool is built from the options in the runner and
   * in each worker alike. `undefined` for a local pool, or a provider
   * without `record`.
   */
  get recorder(): RecordingDeviceProvider | undefined {
    return this.provider?.record === undefined ? undefined : (this.provider as RecordingDeviceProvider);
  }

  /**
   * The agent-device session worker slot `slot` of run `runId` drives on
   * target `targetName`: `<prefix>-h<host>-p<pid>-<runId>-t<target hash>-<slot>`,
   * where `<prefix>` is `session` or `e2e`. Every run and nested `launch()`
   * has a run id of its own (even with the `session` option set), two mobile
   * targets of one run differ by the hash of their names, and the owner
   * machine and pid let a later run on that machine close sessions a killed
   * process left behind.
   */
  sessionFor(runId: string, slot: number, targetName: string): string {
    return `${this.prefix}-${OWNER}${ownedTail(runId, slot, targetName)}`;
  }

  /**
   * The session a context opened beside worker session `session` drives:
   * the worker's name with a `-ctx-<id>` suffix, owned by this process, so a
   * worker that dies while the run's process lives (`--watch`, `e2e mcp`)
   * leaves a session the next run reclaims. Beside a session e2e did not
   * name (an attached one), it is `<prefix>-h<host>-p<pid>-ctx-<id>`: still
   * this process's, never the user's.
   */
  contextSessionFor(session: string): string {
    const owned = ownedSession(session, this.prefix);
    const context = `-ctx-${randomUUID().slice(0, 8)}`;
    return `${this.prefix}-${OWNER}${owned?.tail ?? ''}${context}`;
  }

  private get prefix(): string {
    return nonBlank(this.options.session) ?? 'e2e';
  }

  /**
   * Closes orphaned sessions `sessionFor` named for a process of this
   * machine that is gone, so their devices return to the pool. Only on the
   * daemon of this machine, and only a session this machine's host tag
   * names: a runner elsewhere that shares this daemon, or a leased or remote
   * daemon, names a process `process.kill` here cannot see.
   */
  private async reclaimDeadSessions(devices: ListedDevice[]): Promise<ListedDevice[]> {
    if (this.local === undefined || !ambientDaemonIsLocal()) return devices;
    const stale = new Set<string>();
    for (const device of devices) {
      if (device.claimedBy !== undefined && isDeadOwnedSession(device.claimedBy, this.prefix)) stale.add(device.claimedBy);
    }
    if (stale.size === 0) return devices;
    const freed = new Set<string>();
    await Promise.all(
      [...stale].map(async (session) => {
        try {
          await this.createClient(session).sessions.close();
          freed.add(session);
        } catch {
          // Leave as claimed if closing failed.
        }
      }),
    );
    if (freed.size === 0) return devices;
    return devices.map((device) => (device.claimedBy !== undefined && freed.has(device.claimedBy) ? { id: device.id, name: device.name, booted: device.booted } : device));
  }

  /**
   * Binds a local device to every worker the run will use, at most
   * `info.slots`, and warms each, once per run and outside every launch
   * budget, so `prepare` finds a booted device. A device another
   * live session holds is swapped for the next free one, or its slot dropped
   * while others remain. A target nothing runs on binds nothing. A `provision`
   * that fails part-way closes what it warmed, within 30 seconds, before it
   * rethrows.
   */
  async prepareLocal(info: PoolPrepareInfo): Promise<EngineProvisionResult<MobileResource>> {
    const source = this.runSource(info.device);
    if (source === undefined) throw new EngineError('ENGINE_FAILURE', 'a device provider\'s target prepares through its leases, not the local pool', { retryable: false });
    const slots = Math.min(info.slots, source.size ?? info.slots);
    if (slots <= 0) return {};
    const sessions = new WarmedSessions(info.log);
    const report = { heldDevices: this.options.session === undefined, log: info.log };
    try {
      const resources = await this.placeAll(sessions, source, { ...info, slots });
      const ids = resources.map(({ binding }) => deviceKey(binding)).filter((id): id is string => id !== undefined);
      return {
        resources,
        reservedResources: [...this.reservations(ids)],
        dispose: (options) => closeWarmed(sessions, options, { ...report, rollback: false }),
      };
    } catch (cause) {
      throw await rollback(cause, (options) => closeWarmed(sessions, options, { ...report, rollback: true }), info.log);
    }
  }

  /** Places and warms every slot in order, moving a slot whose device another session holds. */
  private async placeAll(sessions: WarmedSessions, source: LocalSource, info: PoolPrepareInfo): Promise<MobileResource[]> {
    const bindings = [...(await source.bind(info))];
    const own = new Set(bindings.map((_, slot) => this.sessionFor(info.runId, slot, info.targetName)));
    const taken = new Set<string>();
    const resources: MobileResource[] = [];
    let slot = 0;
    // Each refusal adds a device `candidates` never returns, so a slot runs out of devices rather than looping.
    while (slot < bindings.length) {
      // A configured name resolves to its id only in `place`; both mark the refused device.
      const configured = deviceKey(bindings[slot]!);
      try {
        resources[slot] = await this.place(sessions, slot, bindings, info);
        slot++;
      } catch (cause) {
        if (!(cause instanceof TakenDevice)) throw cause;
        if (info.device !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', cause.refusal.message, { cause: cause.refusal });
        taken.add(cause.deviceId);
        if (configured !== undefined) taken.add(configured);
        info.log(`${cause.deviceId} is held by ${cause.holder}; trying the next free device`);
        const driven = new Set(bindings.filter((_, other) => other !== slot).map((binding) => deviceKey(binding) ?? ''));
        const held = await this.heldDevices(info.signal, own);
        const next = (await source.candidates(info.signal, taken)).find((binding) => {
          const key = deviceKey(binding) ?? '';
          return (
            !driven.has(key) &&
            !isHeld(binding, held) &&
            !(key !== '' && info.reservedDevices?.has(reservationId(this.options.platform, key)) === true)
          );
        });
        if (next !== undefined) {
          // A short-lived refusal kept the slot's session in case the slot stayed; it moves, so that session goes.
          if (cause.kept !== undefined) await sessions.abandon(cause.kept.session, info.signal);
          info.log(`slot ${slot} drives ${deviceLabel(next)} instead`);
          bindings[slot] = next;
        } else if (cause.passing && cause.kept !== undefined) {
          info.log(`slot ${slot} keeps ${cause.deviceId}: no other device is free, and the claim ends with its command, so the worker's start tries it again`);
          resources[slot] = cause.kept;
          slot++;
        } else if (bindings.length > 1) {
          bindings.splice(slot, 1);
          info.log(`no other device is free for slot ${slot}; the run goes on with ${bindings.length} worker(s)`);
        } else {
          if (cause.refusal instanceof ConfigurationError) throw cause.refusal;
          const ways = cause.holderSession !== undefined && isUserSession(cause.holderSession) ? `boot another one, name a free device, or ${ATTACH_HINT}` : 'boot another one, or name a free device';
          throw new EngineError(
            'ENGINE_FAILURE',
            `${cause.refusal.message.replace(/\.$/, '')}; no other ${this.options.platform} device in the pool is free for worker slot ${slot}: ${ways}`,
            { retryable: false, cause: cause.refusal },
          );
        }
      }
    }
    return resources;
  }

  /**
   * One slot: its device identified, its session named after the run and
   * the slot, then the device warmed. A local device another agent-device
   * session refuses is a `TakenDevice`.
   */
  private async place(sessions: WarmedSessions, slot: number, bindings: SlotBinding[], info: PoolPrepareInfo): Promise<MobileResource> {
    let binding = bindings[slot]!;
    if (binding.deviceId === undefined) {
      binding = await this.identify(binding, info.signal, info.log);
      bindings[slot] = binding;
    }
    const key = deviceKey(binding);
    if (key !== undefined && info.reservedDevices?.has(reservationId(this.options.platform, key))) {
      const refusal = new ConfigurationError('UNSUPPORTED_CAPABILITY', `device ${key} is reserved for a worker in this run`);
      throw new TakenDevice(key, 'a worker in this run', refusal, false);
    }
    const session = this.sessionFor(info.runId, slot, info.targetName);
    // Keep the requested name beside the resolved id so launch can reuse the warmed device.
    const resource: MobileResource = { binding: obj({ ...binding, device: info.device ?? binding.device, session }), session, runId: info.runId, targetName: info.targetName };
    try {
      await this.warm(sessions, slot, bindings.length, binding, session, info);
    } catch (cause) {
      if (cause instanceof TakenDevice) {
        // Only a refused slot moves; any other failure leaves its session to the bounded rollback.
        if (cause.passing) cause.kept = resource;
        else await sessions.abandon(session, info.signal);
      }
      throw cause;
    }
    return resource;
  }

  /**
   * The ids of the devices a session outside `own` holds, by agent-device's
   * inventory: such a device would only refuse the session that tries it.
   */
  private async heldDevices(signal: AbortSignal, own: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    return new Set((await this.inventory(signal)).filter((device) => device.claimedBy !== undefined && !own.has(device.claimedBy)).map((device) => device.id));
  }

  /**
   * The device a local binding without an id drives, by id: the one booted
   * device of that name when the inventory lists exactly one, else the one
   * agent-device boots for the selection (a shut-down simulator, an AVD by
   * name, or the newest when nothing is named) under a session of its own,
   * closed right after, so the device's own session can be named after it.
   */
  private async identify(binding: SlotBinding, signal: AbortSignal, log: (line: string) => void): Promise<SlotBinding> {
    if (binding.device !== undefined && readsAsDeviceId(binding.device)) return byId(binding, binding.device);
    if (binding.device !== undefined) {
      const name = binding.device.toLowerCase();
      const booted = (await this.inventory(signal)).filter((device) => device.booted && device.name.toLowerCase() === name);
      if (booted.length === 1) return byId(binding, booted[0]!.id);
    }
    // Owned by this process, so a run after one killed mid-boot reclaims the device it claimed.
    const client = this.createClient(`${this.prefix}-${OWNER}-boot-${randomUUID().slice(0, 8)}`, binding);
    const label = deviceLabel(binding) ?? `a ${this.options.platform} device`;
    log(`booting ${label} to learn its id`);
    let boot: Promise<{ readonly id?: unknown }> | undefined;
    const close = async (): Promise<void> => {
      await client.sessions.close().catch(() => undefined);
    };
    try {
      const booted = await runCommand('boot', () => (boot = client.devices.boot(bootRequest(deviceSelection(this.options.platform, binding)))), signal);
      // A daemon that names no id leaves the device as configured.
      return typeof booted.id === 'string' && booted.id !== '' ? byId(binding, booted.id) : binding;
    } finally {
      await close();
      // A boot cancelled before it landed opens its session when it does; that session is closed then.
      if (signal.aborted && boot !== undefined) void boot.then(close, close);
    }
  }

  /**
   * Another free local device to drive under `session`: the first the pool
   * may drive that is not in `skip` (the devices the worker drives already,
   * and those that refused it) and no other session holds. `undefined` for a
   * leased pool, or when none is free. A worker started without `provision`
   * acquires its own device (`primary`), and only it follows `E2E_DEVICE`:
   * the device it names is the run's, which the worker drives already, so a
   * handle opened beside it takes from the configured pool. `reserve`
   * claims a device for the caller, by its configured name before a boot
   * resolves it and by its id after, and refuses one an acquire beside it
   * holds: two at once never boot the same device. What it reserved is the
   * caller's to release.
   */
  async acquire(session: string, skip: ReadonlySet<string>, signal: AbortSignal, log: (line: string) => void, { primary = false, device, reserve }: AcquireOptions = {}): Promise<SlotBinding | undefined> {
    if (device !== undefined && skip.has(reservationId(this.options.platform, device))) return undefined;
    const source = primary || device !== undefined ? this.runSource(device) : this.local;
    if (source === undefined) return undefined;
    const held = await this.heldDevices(signal, new Set([session]));
    const reserved = (id: string | undefined): boolean => id === undefined || reserve === undefined || reserve(id);
    for (const candidate of await source.candidates(signal, skip)) {
      if (isHeld(candidate, held)) continue;
      const named = deviceKey(candidate);
      if (!reserved(named)) continue;
      const binding = candidate.deviceId === undefined ? await this.identify(candidate, signal, log) : candidate;
      // A name resolves to its id only here, and may be a device the worker drives already or another session holds.
      const id = deviceKey(binding);
      if (id !== undefined && (skip.has(id) || skip.has(reservationId(this.options.platform, id)))) continue;
      if (isHeld(binding, held)) continue;
      if (id !== named && !reserved(id)) continue;
      return obj({ ...binding, session });
    }
    return undefined;
  }

  /**
   * Warms one slot (`warmSession`). `prepareLocal` warms one slot after
   * another, on purpose: workers booting at once contend for the host and the
   * daemon, and one cold boot pushes the others past `launchTimeout`. A device
   * that cannot boot ends the run, unless another session refused a device
   * known by its id: that is a `TakenDevice`, which `placeAll` swaps for the
   * next free one. With none free, it keeps the device when the refusal was a
   * short-lived command's, else drops the slot while other slots remain.
   */
  private async warm(sessions: WarmedSessions, slot: number, slots: number, binding: SlotBinding, session: string, info: PoolPrepareInfo): Promise<void> {
    const movable = binding.deviceId !== undefined;
    const progress = { booted: false };
    try {
      await warmSession(sessions, this.createClient(session, binding), { platform: this.options.platform, binding, session, slot, slots, movable }, info, progress);
    } catch (cause) {
      const holder = movable ? deviceHolder(cause) : undefined;
      if (holder === undefined || binding.deviceId === undefined || !(cause instanceof Error)) throw cause;
      // A short-lived command's claim after the boot ends with that command, so the worker's start may try the device again.
      throw new TakenDevice(binding.deviceId, `agent-device session "${holder}"`, cause, progress.booted && isShortLivedClaim(cause), holder);
    }
  }
}

/**
 * This machine's tag in the sessions it names: a session on a daemon this
 * machine hosts may belong to a runner elsewhere that shares it, whose pid
 * says nothing here.
 */
const HOST = createHash('sha256').update(hostname()).digest('hex').slice(0, 6);

/** `h<host>-p<pid>`: the machine and the process that own a session this process names. */
const OWNER = `h${HOST}-p${process.pid}`;

/** What follows `<prefix>` in a session `sessionFor` named: `-h<host>-p<pid>`, the run, the target's hash, the slot, and a context's suffix. */
const OWNED_TAIL = /^-h([0-9a-f]{6})-p([1-9]\d*)(-[A-Za-z0-9._]+-t[0-9a-f]{8}-\d+)(?:-ctx-[0-9a-f]{8})?$/;

/** `-<run>-t<target hash>-<slot>`. The run id keeps no `-`, so no run id reads as another session's prefix and pid. */
function ownedTail(runId: string, slot: number, targetName: string): string {
  const target = createHash('sha256').update(targetName).digest('hex').slice(0, 8);
  return `-${runId.replaceAll(/[^A-Za-z0-9._]/g, '_')}-t${target}-${String(slot)}`;
}

/** The machine and process that own a session. */
interface SessionOwner {
  readonly host: string;
  readonly pid: number;
}

/** The owner and the worker's tail of a session named, start to end, in the shape `sessionFor` and `contextSessionFor` give under `prefix`. */
function ownedSession(session: string, prefix: string): (SessionOwner & { readonly tail: string }) | undefined {
  if (!session.startsWith(`${prefix}-h`)) return undefined;
  const match = OWNED_TAIL.exec(session.slice(prefix.length));
  return match === null ? undefined : { host: match[1]!, pid: Number(match[2]), tail: match[3]! };
}

/**
 * `-h<host>-p<pid>-boot-<id>`: the session `identify` boots a device under to
 * learn its id; `-ctx-<id>` in place of `-boot-<id>`: a context opened beside
 * a session e2e did not name.
 */
const SCRATCH_TAIL = /^-h([0-9a-f]{6})-p([1-9]\d*)-(?:boot|ctx)-[0-9a-f]{8}$/;

/** The owner of a session `sessionFor`, `contextSessionFor`, or `identify` named under `prefix`. */
function sessionOwner(session: string, prefix: string): SessionOwner | undefined {
  const owned = ownedSession(session, prefix);
  if (owned !== undefined) return owned;
  if (!session.startsWith(`${prefix}-h`)) return undefined;
  const scratch = SCRATCH_TAIL.exec(session.slice(prefix.length));
  return scratch === null ? undefined : { host: scratch[1]!, pid: Number(scratch[2]) };
}

/** Any session named in the shape an e2e run uses, under any non-empty prefix. */
const ANY_OWNED = /^.+-h[0-9a-f]{6}-p[1-9]\d*(?:-[A-Za-z0-9._]+-t[0-9a-f]{8}-\d+(?:-ctx-[0-9a-f]{8})?|-(?:boot|ctx)-[0-9a-f]{8})$/;

/** Whether `session` is named the way an e2e run names its own sessions, under any prefix. */
function isOwnedShape(session: string): boolean {
  return ANY_OWNED.test(session);
}

/** Whether a session holding a device is one a user opened, which a run could attach to: neither e2e's own nor a short-lived command's claim. */
function isUserSession(session: string): boolean {
  return !isOwnedShape(session) && !session.startsWith('transient:');
}

/** Whether a client without a connection of its own reaches this machine's daemon: agent-device takes a remote one from `AGENT_DEVICE_DAEMON_BASE_URL`. */
export function ambientDaemonIsLocal(): boolean {
  return (process.env['AGENT_DEVICE_DAEMON_BASE_URL'] ?? '').trim() === '';
}

/** True when `session` is an e2e-owned session of this machine, under `prefix` or the default one, whose owner process is gone (`ESRCH`). */
function isDeadOwnedSession(session: string, prefix: string): boolean {
  const owner = sessionOwner(session, prefix) ?? sessionOwner(session, 'e2e');
  if (owner === undefined || owner.host !== HOST) return false;
  const { pid } = owner;
  if (!Number.isSafeInteger(pid) || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
