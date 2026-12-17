/**
 * Warming a worker slot's device in `provision`, the same for a local device
 * and a leased one: boot it and start the iOS automation runner under the
 * session its worker resumes, close every session warmed this way when the
 * run is done with it, and undo it all when `provision` fails part-way.
 */

import type { DeviceBootOptions } from 'agent-device';
import { ConfigurationError, EngineError, isE2EError, withinCleanupBudget, type EngineDisposeOptions } from '@e2e-dev/core/engine';
import { deviceLabel, deviceSelection, type DeviceSelection, type PoolPrepareInfo, type SlotBinding } from './bindings.ts';
import { isDpUnsupported, isNoSession, isRunnerFailure, deviceHolder, message, runCommand } from './errors.ts';
import type { AgentDeviceClient, MobilePlatform } from './options.ts';

/**
 * The request `boot` takes for a selection. One that names no device asks
 * agent-device to pick among several shut-down matches (mobile over TV, newest
 * OS, then name order) instead of failing with `AMBIGUOUS_MATCH`; several
 * booted matches still fail.
 */
export function bootRequest(selection: DeviceSelection): DeviceSelection & Pick<DeviceBootOptions, 'pick'> {
  const named = selection.device ?? selection.udid ?? selection.serial;
  return named === undefined ? { ...selection, pick: 'newest' } : selection;
}

/** Resolves when `promise` settles or `signal` aborts, whichever is first; never rejects. */
export function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const settle = (): void => {
      signal.removeEventListener('abort', settle);
      resolve();
    };
    signal.addEventListener('abort', settle, { once: true });
    promise.then(settle, settle);
  });
}

/** One warmed session's close. */
export interface SessionClose {
  readonly session: string;
  /** Null while pending, undefined once closed, or the daemon's refusal. */
  reason: string | undefined | null;
}

interface TrackedClose extends SessionClose {
  readonly done: Promise<void>;
}

async function closeSession(client: AgentDeviceClient): Promise<string | undefined> {
  try {
    await client.sessions.close();
  } catch (cause) {
    if (!isNoSession(cause)) return message(cause);
  }
}

/**
 * The sessions one run's `provision` warmed, by name, and one close outcome per
 * warm-up, an abandoned slot whose name was reused included. A refused close
 * is logged as it settles.
 */
export class WarmedSessions {
  private readonly open = new Map<string, AgentDeviceClient>();
  private readonly closes: TrackedClose[] = [];

  constructor(private readonly log: (line: string) => void) {}

  /** Holds a session before its first command: a boot that fails still opened it. */
  hold(session: string, client: AgentDeviceClient): void {
    this.open.set(session, client);
  }

  /** Forgets a session the daemon never opened, so no close is sent for it. */
  forget(session: string): void {
    this.open.delete(session);
  }

  /** Gives up a slot's device: closes its session, so the device is free for another session. */
  async abandon(session: string, signal: AbortSignal): Promise<void> {
    const client = this.open.get(session);
    this.open.delete(session);
    if (client === undefined) return;
    await untilAborted(this.track(session, closeSession(client)), signal);
  }

  /**
   * Abandons a cancelled boot at once. The boot can still claim the device,
   * so only the close on this client after the boot settles counts.
   */
  abandonBoot(boot: Promise<unknown>, client: AgentDeviceClient, session: string): void {
    this.open.delete(session);
    const close = () => closeSession(client);
    void close();
    this.track(session, boot.then(close, close));
  }

  /**
   * Closes every session still open and resolves with every close outcome
   * once all settled, `signal` aborted, or `timeoutMs` (less a reserve to
   * report in) ran out. A session that is gone was closed by its worker first.
   */
  async close(signal: AbortSignal, timeoutMs: number | undefined): Promise<readonly SessionClose[]> {
    for (const [session, client] of this.open) this.track(session, closeSession(client));
    this.open.clear();
    const closes = this.closes.splice(0);
    await waitForCloses(Promise.all(closes.map((close) => close.done)), signal, timeoutMs);
    return closes;
  }

  private track(session: string, closing: Promise<string | undefined>): Promise<void> {
    const close: TrackedClose = {
      session,
      reason: null,
      done: closing.then((reason) => {
        close.reason = reason;
        if (reason !== undefined) this.log(`a warmed session did not close: ${reason}`);
      }),
    };
    this.closes.push(close);
    return close.done;
  }
}

/** `agent-device could not close session "<name>" (<reason>), ...`, or undefined when every close went through. */
export function unclosedSessions(closes: readonly SessionClose[]): string | undefined {
  const open = closes
    .filter((close) => close.reason !== undefined)
    .map(({ session, reason }) => `"${session}" (${reason ?? 'the close did not finish in time'})`)
    .join(', ');
  return open === '' ? undefined : `agent-device could not close session ${open}`;
}

/** Leave time to report unconfirmed closes before the runner's cleanup timer fires. */
function waitForCloses(closes: Promise<unknown>, signal: AbortSignal, timeoutMs: number | undefined): Promise<void> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return untilAborted(closes, signal);
  if (timeoutMs <= 1) return Promise.resolve();
  const reserveMs = Math.min(250, Math.ceil(timeoutMs / 4));
  return withinCleanupBudget(closes, { signal, timeoutMs: timeoutMs - reserveMs });
}

/** How long a `provision` that failed part-way gives its cleanup: no dispose follows to give it a budget. */
const ROLLBACK_TIMEOUT_MS = 30_000;

/**
 * Runs `cleanup` after a `provision` failed part-way with `cause`, within 30
 * seconds, and resolves to the error to throw: `cause` itself when the
 * cleanup went through, else `withDetail` of it. `cleanup` settles once its
 * signal aborts. A timer, not `AbortSignal.timeout`, so the process stays
 * alive to report.
 */
export async function rollback(cause: unknown, cleanup: (options: EngineDisposeOptions) => Promise<void>, log: (line: string) => void): Promise<unknown> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ROLLBACK_TIMEOUT_MS);
  try {
    await cleanup({ signal: deadline.signal, timeoutMs: ROLLBACK_TIMEOUT_MS });
    return cause;
  } catch (failure) {
    // A cleanup that reported ahead of its deadline may leave a close or a release running: tell it to stop.
    deadline.abort();
    const detail = message(failure);
    log(`cleanup after failed prepare: ${detail}`);
    return withDetail(cause, detail);
  } finally {
    clearTimeout(timer);
  }
}

/** A new error of `cause`'s kind and code, `cause` its cause, with `detail` on a line after its message. */
export function withDetail(cause: unknown, detail: string): Error {
  if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, `${cause.message}\n${detail}`, { cause });
  if (cause instanceof EngineError) return new EngineError(cause.code, `${cause.message}\n${detail}`, { retryable: cause.retryable, cause });
  // `String`, not `message`: agent-device's normalizer reads a thrown string as `Unknown error`.
  return new EngineError('ENGINE_FAILURE', `${cause instanceof Error ? message(cause) : String(cause)}\n${detail}`, { retryable: false, cause });
}

/** One slot `warmSession` warms. */
export interface WarmSlot {
  readonly platform: MobilePlatform;
  readonly binding: SlotBinding;
  /** The session the slot's worker resumes. */
  readonly session: string;
  readonly slot: number;
  readonly slots: number;
  /** Whether another session's claim fails the runner step too, so the local pool can move the slot to another device. */
  readonly movable: boolean;
}

/**
 * Boots a slot's device and starts the iOS automation runner on it, under
 * the session its worker resumes, held in `sessions` from the start. The app
 * is left to the first test's `app.open()`, which launches it with the
 * target's launch arguments and permissions: an open here would only be
 * relaunched by it. A boot cancelled before it landed is abandoned; any
 * failure is thrown, with `progress.booted` telling a boot failure from a
 * runner one. Logs one line of how long the boot and the runner start took,
 * a failed step included.
 */
export async function warmSession(
  sessions: WarmedSessions,
  client: AgentDeviceClient,
  warm: WarmSlot,
  info: PoolPrepareInfo,
  progress: { booted: boolean } = { booted: false },
): Promise<void> {
  const { platform, binding, session } = warm;
  const label = deviceLabel(binding) ?? `a booted ${platform} device`;
  const where = deviceSelection(platform, binding);
  const at = `session ${session} on ${label}`;
  sessions.hold(session, client);
  info.log(`booting ${label} (${warm.slot + 1} of ${warm.slots})`);
  const took: string[] = [];
  let boot: Promise<unknown> | undefined;
  try {
    await timed(took, 'boot', () => runCommand('boot', () => (boot = client.devices.boot(bootRequest(where))), info.signal, at));
    progress.booted = true;
    if (platform === 'ios') await timed(took, 'iOS runner', () => prepareRunner(client, where, info, at, warm.movable));
  } catch (cause) {
    if (!progress.booted && boot !== undefined && info.signal.aborted) sessions.abandonBoot(boot, client, session);
    if (cause instanceof Error && isDpUnsupported(cause.cause)) sessions.forget(session);
    throw cause;
  } finally {
    info.log(`${label}: ${took.join(', ')}`);
  }
}

/**
 * Runs one warm-up step and appends `<name> <seconds>s` to `took`, also when
 * the step throws, so the line `warmSession` logs says where a slow or failed
 * prepare spent its time.
 */
async function timed<T>(took: string[], name: string, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    took.push(`${name} ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}

/**
 * Starts the slot's iOS automation runner under `prepare ios-runner`, whose
 * startup budget covers a cold simulator. Left to the first `open`, the
 * start runs inside that request's 90 s envelope, which a cold runner on a
 * loaded CI Mac outlasts. A runner that is busy or wedged ends the run
 * here: the first attempt could only meet the same runner and fail its first
 * observation with the app blamed. Any other failure is logged and left to
 * the first attempt.
 */
async function prepareRunner(client: AgentDeviceClient, where: DeviceSelection, info: PoolPrepareInfo, at: string, movable: boolean): Promise<void> {
  try {
    await runCommand('prepare ios-runner', () => client.command.prepare({ action: 'ios-runner', ...where }), info.signal, at);
  } catch (cause) {
    if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
    info.log(`${at}: automation runner not prepared (${message(cause)}); the first attempt starts it`);
  }
}
