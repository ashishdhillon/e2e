/**
 * Translation of agent-device failures onto the engine error contract.
 *
 * | agent-device failure                                        | Code                         |
 * | ----------------------------------------------------------- | ---------------------------- |
 * | already an EngineError / runner error                       | passed through untouched     |
 * | AbortError                                                  | CANCELLED                    |
 * | SESSION_NOT_FOUND, or a session-or-device-selector refusal  | INVALID_STATE                |
 * | UNSUPPORTED_OPERATION, NOT_IMPLEMENTED, UNSUPPORTED_PLATFORM | UNSUPPORTED_CAPABILITY      |
 * | "not supported on this device" under any code                | UNSUPPORTED_CAPABILITY       |
 * | a daemon with no runtime for the command (`details.reason`)  | UNSUPPORTED_CAPABILITY       |
 * | a stale-ref refusal by `details.reason` (action paths only)  | NODE_STALE (retryable)        |
 * | target_still_moving with `details.dispatched: no`            | NODE_STALE (retryable)        |
 * | a covered or keyboard-occluded target, `dispatched: no`      | NOT_ACTIONABLE, with the hint |
 * | a target with no screen origin to aim at, `dispatched: no`   | NOT_ACTIONABLE, with the hint |
 * | screen.swipe({ from, to }) off agent-device's viewport       | NOT_ACTIONABLE, with the hint |
 * | APP_NOT_INSTALLED on an open, clear-state, or app-targeted permission | TEST_SETUP_FAILED, naming the app |
 * | the iOS runner busy, wedged, or past its watchdog           | ENGINE_FAILURE, naming the   |
 * | a snapshot the iOS runner acquired but could not present    |   runner and the recovery    |
 * | anything else, agent-device's own timeouts included         | ENGINE_FAILURE with the text |
 *
 * `OPERATION_TIMEOUT` is never produced here. In the contract it means the
 * operation budget expired: `InputBudget` (support.ts) reports it for an input
 * the budget ran out before, and `ACTION_MAY_HAVE_COMMITTED` for one sent that
 * did not answer in time. Core replaces the timeout's message with a bare
 * `operation timed out`. A timeout
 * agent-device itself reports (a simulator boot, the runner connecting, an
 * app launch) is a device-side fault whose text is the diagnosis, so it
 * stays `ENGINE_FAILURE` and keeps its message and hint.
 */

import { isAgentDeviceError, normalizeAgentDeviceError } from 'agent-device';
import { defaultHintForCode } from 'agent-device/contracts';
import { EngineError, ConfigurationError, InfrastructureError, TestError, raceAbort, type ViewportSize } from '@e2e-dev/core/engine';
import { cancelled } from './support.ts';

/**
 * True for an error that already carries its classification: an `EngineError`
 * from any module copy, or a runner error. Those cross the boundary untouched;
 * re-wrapping one would turn a `POLICY_DENIED` into an infrastructure failure.
 */
function isClassified(cause: unknown): cause is Error {
  if (cause instanceof EngineError || cause instanceof TestError) return true;
  if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) return true;
  return cause instanceof Error && cause.name === 'EngineError';
}

/** A failure's message in agent-device's normalized form. */
export function message(cause: unknown): string {
  return normalizeAgentDeviceError(cause).message;
}

/** The details bag the failure itself declared; the normalizer lifts some keys off it, so it is read raw. */
function details(cause: unknown): Record<string, unknown> {
  return isAgentDeviceError(cause) ? (cause.details ?? {}) : {};
}

/**
 * The normalized message followed by the hint the failure itself declared.
 * That hint is the recovery path (press return, tap the app's own Done
 * control) and the model only ever sees the error text, so dropping it leaves
 * the agent retrying the same refused action. The per-code default hint is
 * CLI advice (`Run apps to discover...`) and stays out, also when the daemon
 * carries it over in `details.hint`.
 */
function withHint(cause: unknown, text: string): string {
  const hint = details(cause).hint;
  if (typeof hint !== 'string' || hint.trim() === '' || CLI_ADVICE.test(hint)) return text;
  if (hint === defaultHintForCode(normalizeAgentDeviceError(cause).code)) return text;
  return `${text} Hint: ${hint.trim()}`;
}

/** agent-device's generic hint (`Check command arguments and run --help`) is CLI advice, and stays out too. */
const CLI_ADVICE = /--help|command arguments/i;

const UNSUPPORTED_CODES = new Set(['UNSUPPORTED_OPERATION', 'NOT_IMPLEMENTED', 'UNSUPPORTED_PLATFORM']);
const UNSUPPORTED_PATTERN = /\b(?:is )?not supported\b|\bunsupported\b/i;

/**
 * The `details.reason` agent-device refuses a command with when it has no
 * session and no device selector to fall back on (0.21.21).
 */
const NO_SESSION_REASON = 'session_or_device_selector_required';

/**
 * The `details.reason` an agent-device daemon fails a command with when it
 * has no runtime for it: a daemon older than the command, such as one a
 * device provider pinned to an earlier version. The daemon reports it as
 * `COMMAND_FAILED`, but nothing was sent and the backend cannot do it.
 */
const RUNTIME_MISSING_REASON = 'generic-route-runtime-missing';

/**
 * Why agent-device refused a command in density-independent pixels on
 * Android, before sending any input: the device reported no display density
 * to convert with. Its own hint names client settings e2e sets for the user,
 * so the message names the `mobile()` option instead.
 */
const DENSITY_UNKNOWN_REASON = 'coordinate_unit_density_unknown';

/**
 * Why the agent-device client refused a command in density-independent
 * pixels without sending it: the daemon is older than 0.21.47 and doesn't
 * convert. It refuses every command the same way, a close included, so the
 * daemon never opens a session.
 */
const DP_UNSUPPORTED_REASON = 'dp_coordinates_unsupported';

/**
 * The `details.reason` values agent-device refuses an `@ref` with: the ref
 * names no node of the session's tree, or belongs to a capture the session
 * has since moved past (a newer snapshot, or an action that expired its refs).
 * agent-device raises each one while resolving or admitting the ref, before
 * the action reaches the device.
 */
const STALE_REF_REASONS: ReadonlySet<string> = new Set([
  'ref_not_found',
  'ref_frame_expired',
  'ref_generation_mismatch',
  'plain_ref_requires_complete_frame',
  'ref_not_issued',
]);

/**
 * The snapshot warning agent-device 0.21.37 adds, word for word, when a
 * capture could not place its window on the screen. It refuses its own ref
 * actions on that capture with `window-origin-unknown`, but takes points a
 * caller sends, so a gesture aimed from the capture's rects is checked here.
 */
export const ORIGIN_WARNING =
  'This snapshot cannot establish the window origin on screen. Coordinate-derived element interactions are unavailable until a capture measures the viewport.';

/** What that capture means for a caller, after "The " or "the ": the one wording a refused tap and a refused node swipe share. */
export const ORIGIN_UNKNOWN_BOUNDS =
  "app's window has no known position on the screen, so node bounds, boundingBox() included, may be offset from screen coordinates.";

/**
 * The `details.reason` values agent-device refuses an action with, nothing
 * sent, on a healthy device, each with the hint the failure carries:
 * `undefined` keeps agent-device's own, and a string replaces it.
 *
 * - `target_covered`, `tap_keyboard_occludes_target`: an overlay its
 *   occlusion scan found over the target (`coveredBy` names it), or the soft
 *   keyboard over the target's touch point. The test has to move the cover
 *   or the target first, and agent-device's hint says how.
 * - `window-origin-unknown` (0.21.37): the capture the ref came from could not
 *   place its window on the screen, so its bounds may be offset from screen
 *   coordinates by the window's position (a placed iPad window). agent-device's
 *   hint names its CLI (`snapshot`, `screenshot`); a point tap is not aimed
 *   from the capture, and agent-device takes it, but a point read from
 *   `boundingBox()` carries the same offset.
 */
const NOT_ACTIONABLE_REASONS: ReadonlyMap<string, string | undefined> = new Map([
  ['target_covered', undefined],
  ['tap_keyboard_occludes_target', undefined],
  [
    'window-origin-unknown',
    `Nothing was sent. The ${ORIGIN_UNKNOWN_BOUNDS} For a tap, tap a screen point with screen.tapAt(), not one taken from those bounds.`,
  ],
]);

/**
 * What the iOS automation runner reported about itself, by the code
 * agent-device emits for it: `RUNNER_WEDGED` at the top level, `RUNNER_BUSY`
 * and `MAIN_THREAD_TIMEOUT` in `details.runnerErrorCode` under
 * `COMMAND_FAILED`, the shape the daemon folds runner wire codes into. Each
 * value is the headline and the first move; the app is fine in every case.
 */
const RUNNER_STATE: ReadonlyMap<string, { readonly headline: string; readonly firstMove: string }> = new Map([
  [
    'RUNNER_BUSY',
    {
      headline: 'the iOS automation runner is still finishing a command that overran its watchdog',
      firstMove: 'Wait a few seconds and rerun.',
    },
  ],
  [
    'MAIN_THREAD_TIMEOUT',
    {
      headline: "the iOS automation runner's main thread overran its watchdog on this command",
      firstMove: 'Rerun once it has drained.',
    },
  ],
  [
    'RUNNER_WEDGED',
    {
      headline: 'the iOS automation runner is wedged: its main thread is stuck in abandoned work',
      firstMove: 'agent-device restarts the runner; rerun.',
    },
  ],
]);

/**
 * A snapshot the iOS runner acquired but could not present. Upstream raises
 * it as `IOS_SNAPSHOT_ENGINE_FAILED` and rethrows it to the client as
 * `COMMAND_FAILED` with the check that failed in `details.reason`: a
 * per-capture presentation check, not a property of the app or the screen.
 * The reasons are agent-device's (`ios-snapshot-runtime`,
 * `runner-presentation`): the viewport checks, a malformed graph, which the
 * presenter rewraps as `invalid-presented-payload` on the presented tree and
 * `invalid-quality-payload` on the quality tree, and the payload checks it
 * raises as `invalid-presented-payload` directly (a parent outside the
 * payload, a disabled or off-viewport node marked actionable).
 */
const PRESENTATION_CODE = 'IOS_SNAPSHOT_ENGINE_FAILED';
const PRESENTATION_REASONS = new Set([
  'invalid-viewport',
  'missing-viewport',
  'malformed-graph',
  'invalid-presented-payload',
  'invalid-quality-payload',
]);
const PRESENTATION = {
  headline: 'the iOS automation runner could not present the accessibility snapshot',
  firstMove: 'Rerun.',
};

const RUNNER_RECOVERY =
  'If the next run meets it again, stop the daemon (`npx agent-device daemon stop`) and reboot the simulator (`xcrun simctl shutdown <udid>`, then `boot`).';

/** The runner-state entry for a failure, by top-level code or the folded runner wire code. */
function runnerState(cause: unknown): { readonly headline: string; readonly firstMove: string } | undefined {
  const normalized = normalizeAgentDeviceError(cause);
  const wire = details(cause).runnerErrorCode;
  return RUNNER_STATE.get(normalized.code) ?? (typeof wire === 'string' ? RUNNER_STATE.get(wire) : undefined);
}

/** True when the iOS runner acquired a snapshot and failed its own presentation check on it. */
function isPresentationFailure(cause: unknown): boolean {
  if (normalizeAgentDeviceError(cause).code === PRESENTATION_CODE) return true;
  const reason = details(cause).reason;
  return typeof reason === 'string' && PRESENTATION_REASONS.has(reason);
}

/**
 * The message for a fault of the automation runner itself: what the runner
 * is doing, where (the session and device when the caller knows them),
 * agent-device's own text, then the recovery. The harness reports an engine
 * fault under the agent as `APP_UNREACHABLE`, so the message has to say the
 * app is not the part that failed.
 */
function runnerMessage(
  operation: string,
  where: string | undefined,
  state: { readonly headline: string; readonly firstMove: string },
  cause: unknown,
): string {
  const location = where === undefined ? '' : ` (${where})`;
  return `${operation} failed: ${state.headline}${location}: ${message(cause)} The app is fine. ${state.firstMove} ${RUNNER_RECOVERY}`;
}

/** Whether agent-device refused a command because its session does not exist: closed already, or never opened. */
export function isNoSession(cause: unknown): boolean {
  return normalizeAgentDeviceError(cause).code === 'SESSION_NOT_FOUND' || details(cause).reason === NO_SESSION_REASON;
}

/** Whether agent-device refused a command because no compatible daemon is running to attach to. */
export function isDaemonUnavailable(error: unknown): boolean {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const reason = details(cause).reason;
  return reason === 'daemon-not-running' || reason === 'daemon-incompatible';
}

/**
 * The `UNSUPPORTED_CAPABILITY` of an Android device with no display density
 * under dp, told apart by its class from the others a screenshot can fail
 * with, such as a backend that takes none (see `isDensityUnknown`).
 */
class DensityUnknownError extends EngineError {}

/** Fails `operation` on an Android device that reports no display density to convert its coordinates to dp with, naming `coordinates: 'px'`. */
export function densityUnknown(operation: string, cause?: unknown): EngineError {
  return new DensityUnknownError(
    'UNSUPPORTED_CAPABILITY',
    `${operation} failed: this Android device reports no display density, so its coordinates can't be converted to density-independent pixels (dp). Use physical pixels on it with mobile({ platform: 'android', coordinates: 'px' })`,
    { retryable: false, cause },
  );
}

/** Whether `error` is the refusal `densityUnknown` builds. */
export function isDensityUnknown(error: unknown): boolean {
  return error instanceof DensityUnknownError;
}

/** Whether the agent-device client refused a command, unsent, because the daemon doesn't convert Android coordinates to dp. */
export function isDpUnsupported(cause: unknown): boolean {
  return details(cause).reason === DP_UNSUPPORTED_REASON;
}

/**
 * Translates an unexpected agent-device error at the contract boundary.
 * `where` names the session and device the command ran under, for the
 * messages whose recovery is per device.
 */
export function translateError(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  if (cause instanceof Error && cause.name === 'AbortError') return cancelled(`${operation} cancelled`);
  const normalized = normalizeAgentDeviceError(cause);
  const text = `${operation} failed: ${withHint(cause, normalized.message)}`;
  const options = { retryable: false, cause };
  if (isNoSession(cause)) {
    return new EngineError('INVALID_STATE', text, options);
  }
  if (details(cause).reason === DENSITY_UNKNOWN_REASON) return densityUnknown(operation, cause);
  if (isDpUnsupported(cause)) {
    return new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `${operation} failed: the agent-device daemon doesn't convert Android coordinates to density-independent pixels (dp). Upgrade the daemon to agent-device 0.21.47 or newer, or use physical pixels with mobile({ platform: 'android', coordinates: 'px' })`,
      { cause },
    );
  }
  if (UNSUPPORTED_CODES.has(normalized.code) || UNSUPPORTED_PATTERN.test(normalized.message) || details(cause).reason === RUNTIME_MISSING_REASON) {
    return new EngineError('UNSUPPORTED_CAPABILITY', text, options);
  }
  const state = runnerState(cause);
  if (state !== undefined) return new EngineError('ENGINE_FAILURE', runnerMessage(operation, where, state, cause), options);
  if (isPresentationFailure(cause)) {
    return new EngineError('ENGINE_FAILURE', runnerMessage(operation, where, PRESENTATION, cause), options);
  }
  return new EngineError('ENGINE_FAILURE', text, options);
}

/**
 * True for a translated failure of the iOS automation runner itself: busy,
 * wedged, or past its watchdog. The runner, not the app, is what needs
 * attention, so a caller that tolerates a runner that did not start (warm-up)
 * must not tolerate this.
 */
export function isRunnerFailure(error: unknown): boolean {
  return error instanceof Error && runnerState(error.cause) !== undefined;
}

/**
 * True for a translated snapshot the iOS runner acquired but could not
 * present. The check is per capture and the capture is a read, so one retry
 * is safe and usually enough.
 */
export function isSnapshotPresentationFailure(error: unknown): boolean {
  return error instanceof Error && isPresentationFailure(error.cause);
}

/**
 * True for a translated snapshot agent-device took on Android but found too
 * little foreground content in to read. The screen is still arriving, so a
 * caller that polls may read it as nothing there yet.
 */
export function isUnreadableCapture(error: unknown): boolean {
  return error instanceof Error && UNREADABLE_CAPTURE_REASONS.has(details(error.cause).androidSnapshotHelperFailureReason);
}

/** The `androidSnapshotHelperFailureReason` values agent-device reports for a capture with too little content to read. */
const UNREADABLE_CAPTURE_REASONS: ReadonlySet<unknown> = new Set(['empty-helper-output', 'system-window-only', 'content-poor-app-window']);

/**
 * True for a translated read the iOS runner refused because XCTest sees the
 * app as not running. A physical device answers `devicectl` launch before
 * that state catches up, so this follows an `open` or `restart` for a
 * moment; any other time the app has exited.
 */
export function isAppNotRunning(error: unknown): boolean {
  return error instanceof Error && details(error.cause).runnerErrorCode === 'APP_NOT_RUNNING';
}

/**
 * The `DEVICE_IN_USE` reasons that mean another live session holds the
 * device: a claim agent-device verified, a workspace session, or a session of
 * the same daemon, which carries no reason. A dead owner awaiting recovery, a
 * claim it cannot verify, and a device under human control or provider
 * release are left out: each comes with its own advice.
 */
const LIVE_HOLDER_REASONS: ReadonlySet<unknown> = new Set([undefined, 'DEVICE_CLAIM_LIVE_OWNER', 'WORKSPACE_SESSION_SCOPE_CONFLICT']);

/**
 * How agent-device names the claim one command (boot, prepare, install, push)
 * takes for its own length: `transient:<command>`. It ends with the command.
 */
const TRANSIENT_HOLDER = 'transient:';

/**
 * The session holding the device, for a translated command agent-device
 * refused because another live session holds that device, as its claim
 * (`owner.session`) or its daemon (`session`) names it, a short-lived
 * command's claim included; `undefined` for any other failure.
 */
export function deviceHolder(error: unknown): string | undefined {
  if (!(error instanceof Error) || !isAgentDeviceError(error.cause) || normalizeAgentDeviceError(error.cause).code !== 'DEVICE_IN_USE') return undefined;
  const { reason, owner, session } = details(error.cause);
  if (!LIVE_HOLDER_REASONS.has(reason)) return undefined;
  const holder = typeof owner === 'object' && owner !== null ? (owner as { session?: unknown }).session : session;
  return typeof holder === 'string' ? holder : undefined;
}

/**
 * True when `deviceHolder` reads a short-lived command's claim: agent-device
 * writes `transient:<command>` only as a claim refusal's `owner.session`, and
 * the claim ends with the command. A session of the same daemon or a
 * workspace session is a live holder whatever its name.
 */
export function isShortLivedClaim(error: unknown): boolean {
  if (deviceHolder(error) === undefined || !(error instanceof Error)) return false;
  const { owner } = details(error.cause);
  const session = typeof owner === 'object' && owner !== null ? (owner as { session?: unknown }).session : undefined;
  return typeof session === 'string' && session.startsWith(TRANSIENT_HOLDER);
}

/** Whether agent-device refused a command (an `open`, or the `settings.update` of a permission or clear-state wrap) because no installed app matches: `APP_NOT_INSTALLED`. */
function notInstalledCause(cause: unknown): boolean {
  return isAgentDeviceError(cause) && normalizeAgentDeviceError(cause).code === 'APP_NOT_INSTALLED';
}

/** True for a translated failure agent-device refused as `APP_NOT_INSTALLED`, or the `TEST_SETUP_FAILED` that `appNotInstalled` builds from one (it keeps that error as `cause`). */
export function isAppNotInstalled(error: unknown): error is Error {
  return error instanceof Error && notInstalledCause(error.cause);
}

/**
 * Reports a missing app as a setup failure with e2e install instructions.
 * Keeps the original cause and passes other failures through unchanged.
 */
export function appNotInstalled(error: unknown, app: string, where: string | undefined, operation = 'open'): unknown {
  if (!isAppNotInstalled(error)) return error;
  const location = where === undefined ? '' : ` (${where})`;
  return new ConfigurationError(
    'TEST_SETUP_FAILED',
    `${operation} ${app} failed: ${app} is not installed on the device${location}. Check the bundle id or package name. Install the build with app.install(path), or set the target's app.appPath and call app.install().`,
    { cause: error.cause },
  );
}

/**
 * Runs one agent-device command under an abort signal and translates its
 * failure onto the engine taxonomy: the one boundary every command crosses.
 */
export async function runCommand<T>(label: string, work: () => Promise<T>, signal: AbortSignal, where?: string): Promise<T> {
  try {
    return await raceAbort(work, signal, label);
  } catch (cause) {
    throw translateError(cause, label, where);
  }
}

/**
 * The `details.reason` agent-device refuses a gesture with, before anything is
 * sent, when a point of its path leaves the viewport it checks against: the
 * rect in `details.viewport`, the refused point in `details.sample.point`.
 * On iOS that rect stops at the open soft keyboard's top edge for a swipe and
 * keeps the screen's full width, while since agent-device 0.21.42 a timed
 * pan's rect keeps the keyboard in it.
 */
const OUT_OF_BOUNDS_REASON = 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS';

/** A number as agent-device writes it in a refusal: to two decimal places. */
function hundredths(value: number): number {
  return Math.round(value * 100) / 100;
}

function rectIn(value: unknown): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  return typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' ? { x, y, width, height } : undefined;
}

/**
 * A `screen.swipe({ from, to })` agent-device refused for a path outside its
 * viewport: `NOT_ACTIONABLE`, since nothing was sent and the device is fine.
 * The keyboard hint shows only when the keyboard is what refused it. A test
 * is told to pass `duration`; the agent, whose swipe takes none, is told to
 * dismiss the keyboard or end the swipe above it. The keyboard refused it for an
 * untimed swipe whose refused point lies inside the screen (`screen`, read
 * fresh, with agent-device's 1-point inset) but below the viewport's cut
 * bottom edge, the only point a timed pan would take. Any other refusal keeps
 * agent-device's own hint (an edge point, screenshot pixels), and an error
 * with another reason is returned unchanged.
 *
 * Under dp on Android, agent-device converts the refusal's viewport and
 * point to dp, but its message keeps the physical pixels it checked and its
 * hint names its own `coordinateUnit` setting, so the message is written
 * again from the dp values. The agent aims in screenshot pixels, so its
 * hint names those instead of dp. `screen` reports whole dp there, so the
 * widths only have to agree to within one.
 */
export async function refusedSwipePath(
  cause: unknown,
  operation: string,
  swipe: { readonly timed: boolean; readonly origin: 'test' | 'agent' },
  screen: () => Promise<ViewportSize>,
): Promise<unknown> {
  const { timed, origin } = swipe;
  const { reason, viewport, sample, coordinates } = details(cause);
  if (reason !== OUT_OF_BOUNDS_REASON) return cause;
  const checked = rectIn(viewport);
  const point = typeof sample === 'object' && sample !== null ? (sample as Record<string, unknown>).point : undefined;
  const at = typeof point === 'object' && point !== null ? (point as Record<string, unknown>) : {};
  const { x, y } = at;
  const inDp = typeof coordinates === 'object' && coordinates !== null && (coordinates as Record<string, unknown>).unit === 'dp';
  let text = withHint(cause, message(cause));

  if (checked !== undefined && typeof x === 'number' && typeof y === 'number') {
    const belowCut = !timed && x >= checked.x + 1 && x <= checked.x + checked.width && y > checked.y + checked.height;
    const size = belowCut ? await screen().catch(() => undefined) : undefined;
    const offset = checked.x === 0 && checked.y === 0 ? '' : ` at (${hundredths(checked.x)}, ${hundredths(checked.y)})`;
    const refused = inDp
      ? `Gesture point (${hundredths(x)}, ${hundredths(y)}) is outside the usable area of the ${hundredths(checked.width)}x${hundredths(checked.height)} dp viewport${offset}.`
      : message(cause);

    const sameWidth = (width: number): boolean => (inDp ? Math.abs(checked.width - width) < 1 : checked.width === width);

    if (size !== undefined && sameWidth(size.width) && checked.height < size.height && y <= size.height - 1) {
      text = `${refused} Hint: Nothing was sent. The open soft keyboard cuts the ${size.height}-${inDp ? 'dp' : 'point'} screen to that viewport for a swipe with no duration; ${origin === 'agent' ? 'dismiss the keyboard first, or end the swipe above it' : 'pass duration to send the path as given, across the keyboard'}.`;
    } else if (inDp) {
      text = `${refused} Hint: Nothing was sent. ${origin === 'agent' ? 'Choose a point farther inside the screenshot, away from its edges.' : 'Use the density-independent pixels (dp) the screen reports, not screenshot pixels, and move the gesture away from the edge.'}`;
    }
  }

  return new EngineError('NOT_ACTIONABLE', `${operation} failed: ${text}`, { retryable: false, cause });
}

/**
 * Like translateError, but a ref agent-device refused as stale becomes
 * retryable `NODE_STALE`: nothing was dispatched, so the harness may
 * re-observe and re-resolve the node instead of failing the action. Existing
 * stale-ref reasons are sufficient on their own: Android dialog recovery can
 * mark a refused drag as `dispatched: unknown`. A `target_still_moving` refusal
 * additionally requires `dispatched: no`; missing or unknown dispatch is not retryable.
 * A target agent-device refused for a reason in `NOT_ACTIONABLE_REASONS` with
 * nothing dispatched is `NOT_ACTIONABLE`, with the move that gets past it: an
 * action failure on a healthy device, never an infrastructure one.
 */
export function staleOr(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  const { reason, dispatched } = details(cause);
  if ((typeof reason === 'string' && STALE_REF_REASONS.has(reason)) ||
      (reason === 'target_still_moving' && dispatched === 'no')) {
    return new EngineError('NODE_STALE', `${operation}: ${message(cause)}`, { retryable: true, cause });
  }
  if (typeof reason === 'string' && NOT_ACTIONABLE_REASONS.has(reason) && dispatched === 'no') {
    const hint = NOT_ACTIONABLE_REASONS.get(reason);
    const text = hint === undefined ? withHint(cause, message(cause)) : `${message(cause)} Hint: ${hint}`;
    return new EngineError('NOT_ACTIONABLE', `${operation} failed: ${text}`, { retryable: false, cause });
  }
  return translateError(cause, operation, where);
}
