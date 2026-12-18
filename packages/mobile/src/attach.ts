/**
 * Attaching a local mobile target to an already-open agent-device session
 * (`AGENT_DEVICE_SESSION`, or `mobile({ session })` when a session of that
 * name is open on the target's platform): read-only discovery via
 * `sessions.list()`, validation before touching any device, in-process
 * exclusivity, and `prepareAttached` beside `prepareLeased` and
 * `prepareLocal`. Nothing here starts a daemon, boots a device, or closes
 * the user's session.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ConfigurationError, EngineError, type EngineProvisionResult } from '@e2e-dev/core/engine';
import { reservationId, type MobileResource, type PoolPrepareInfo } from './bindings.ts';
import { isDaemonUnavailable, runCommand } from './errors.ts';
import { obj } from './objects.ts';
import type { AgentDeviceClient } from './options.ts';
import { isOwnedShape } from './pool.ts';
import type { MobileRuntime } from './worker.ts';

/** The environment variable `e2e run --device` sets: checked against the attached session's device. */
const DEVICE_VARIABLE = 'E2E_DEVICE';
/** agent-device's own variable for the session its commands run in: a run inside one attaches to it. */
const SESSION_VARIABLE = 'AGENT_DEVICE_SESSION';
/** Where the claims on attached sessions live: one set per process, whichever copy of this package reads it. */
const ATTACHED_CLAIMS = Symbol.for('e2e.mobile.attachedSessions');

/** An active claim on one attached session: owner (`runId\0targetName`), total holds (provision + worker), and whether a worker is driving or draining it. */
interface ClaimEntry {
  readonly owner: string;
  refs: number;
  busy: boolean;
}

/** The attached sessions targets and workers in this process drive, by daemon scope and address. */
function attachedClaims(): Map<string, ClaimEntry> {
  const store = globalThis as { [ATTACHED_CLAIMS]?: Map<string, ClaimEntry> };
  return (store[ATTACHED_CLAIMS] ??= new Map());
}

/** A value from the environment or options, trimmed; `undefined` when unset or blank. */
function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/** Which daemon a session address belongs to, canonicalized from agent-device's env vars. */
function daemonScope(): string {
  const url = nonBlank(process.env['AGENT_DEVICE_DAEMON_BASE_URL']);
  if (url !== undefined) return url.replace(/\/+$/, '');
  const stateDir = nonBlank(process.env['AGENT_DEVICE_STATE_DIR']);
  const home = nonBlank(process.env['HOME']) ?? homedir();
  const raw = stateDir === undefined
    ? path.join(home, '.agent-device')
    : stateDir === '~' || stateDir.startsWith('~/')
      ? path.join(home, stateDir.slice(1))
      : stateDir;
  const resolved = path.resolve(raw);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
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

/**
 * The open agent-device session the target attaches to, resolved and
 * checked, or `undefined` when the run opens sessions of its own. A
 * non-blank `AGENT_DEVICE_SESSION` names one explicitly and fails closed
 * when it is not open. Without it, the `session` option attaches only when
 * an open session of that name on the target's platform exists; when none
 * does, or no daemon is running, the option stays the prefix of the run's
 * own sessions. Read-only: nothing here starts a daemon.
 */
export async function attachTarget(runtime: MobileRuntime, signal: AbortSignal, context: AttachContext = {}): Promise<AttachedSession | undefined> {
  if (!runtime.pool.drivesLocalDevices) return undefined;
  const explicit = nonBlank(process.env[SESSION_VARIABLE]);
  const requested = explicit ?? nonBlank(runtime.options.session);
  if (requested === undefined) return undefined;
  let open: OpenSession[];
  try {
    const listing = requested === 'e2e-inventory' ? 'e2e-session-list' : 'e2e-inventory';
    open = await listSessions(runtime.createClient(listing), signal);
  } catch (cause) {
    if (explicit === undefined && !signal.aborted && isDaemonUnavailable(cause)) return undefined;
    throw cause;
  }
  const { platform } = runtime.options;
  // Under the `session` option, sessions on the other platform are not ours: ignore them before checking ambiguity.
  const eligible = explicit === undefined ? open.filter((entry) => entry.platform === platform) : open;
  const matched = matchSession(requested, eligible);
  if (matched === undefined) {
    if (explicit === undefined) return undefined;
    const candidates = open.filter((entry) => entry.platform === platform && !isOwnedShape(entry.address));
    const listed = candidates.length === 0 ? `no ${platform} session is open` : `open ${platform} sessions: ${candidates.map(listedSession).join(', ')}`;
    throw new EngineError(
      'ENGINE_FAILURE',
      `agent-device session "${requested}" (AGENT_DEVICE_SESSION) is not open (${listed}); open it first (\`npx agent-device open <app> --session ${requested}\`), or unset AGENT_DEVICE_SESSION`,
      { retryable: false },
    );
  }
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
/**
 * Claims an attached session for one target or worker in this process;
 * `UNSUPPORTED_CAPABILITY` when another owner or an active/draining worker
 * already drives it. A worker starting on `provision`'s resource shares the
 * same owner and holds its own reference until all in-flight commands settle,
 * so neither `provision`'s dispose nor a replacement worker can collide with
 * pending device work. The returned release only drops this caller's hold.
 */
export function claimAttached(
  address: string,
  owner: string,
  kind: 'provision' | 'worker',
  label = address,
): () => void {
  const claims = attachedClaims();
  const key = `${daemonScope()}\0${address}`;
  const existing = claims.get(key);
  let entry: ClaimEntry;
  if (existing === undefined) {
    entry = { owner, refs: 1, busy: kind === 'worker' };
    claims.set(key, entry);
  } else if (kind === 'worker' && existing.owner === owner && !existing.busy) {
    existing.refs += 1;
    existing.busy = true;
    entry = existing;
  } else {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `agent-device session "${label}" is already driven by another active mobile target or session in this process`,
    );
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (kind === 'worker') entry.busy = false;
    entry.refs -= 1;
    if (entry.refs <= 0 && claims.get(key) === entry) claims.delete(key);
  };
}

/**
 * The resource of the one worker that drives an attached session: its
 * device by id and name, the session by the address it resolved to, and
 * `attached`, so no surface boots under it or closes it.
 */
export function attachedResource(found: AttachedSession, info: { readonly runId: string; readonly targetName?: string | undefined; readonly device?: string | undefined }): MobileResource {
  const binding = obj({ deviceId: found.deviceId, device: info.device ?? found.deviceName, session: found.address, attached: true as const });
  return { binding, session: found.address, runId: info.runId, targetName: info.targetName ?? 'unprepared' };
}

/**
 * One worker on an attached session's device, whatever the run asked for.
 * Nothing boots, no runner is prepared, and nothing in the session changes:
 * it is the user's before the run and after. `dispose` only drops the
 * in-process claim, so the run's end leaves the session open.
 */
export function prepareAttached(runtime: MobileRuntime, found: AttachedSession, info: PoolPrepareInfo): EngineProvisionResult<MobileResource> {
  info.log(`running inside agent-device session "${found.requested}" on ${found.deviceName}: one worker${info.slots > 1 ? ` (${info.slots} asked)` : ''}, and the session stays open when the run ends`);
  const release = claimAttached(found.address, `${info.runId}\0${info.targetName}`, 'provision', found.requested);
  return {
    resources: [attachedResource(found, info)],
    reservedResources: [...runtime.pool.reservations([found.deviceId])],
    limit: 1,
    dispose: async () => release(),
  };
}
