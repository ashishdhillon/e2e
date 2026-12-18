import { describe, expect, it } from 'vitest';
import { AppError } from 'agent-device';
import { EngineError, TestError } from '@e2e-dev/core/engine';
import { isAppNotInstalled, isRunnerFailure, isSnapshotPresentationFailure, staleOr, translateError } from '../../src/errors.ts';
import { SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, operation, openHandle, IOS_TARGET, OWNER } from '../helpers/harness.ts';
import { walk } from '../helpers/engine.ts';

describe('error translation', () => {
  it('passes classified errors through untouched', () => {
    const engine = new EngineError('NOT_ACTIONABLE', 'no', { retryable: false });
    expect(translateError(engine, 'perform')).toBe(engine);
    const runner = new TestError('POLICY_DENIED', 'no');
    expect(staleOr(runner, 'perform')).toBe(runner);
  });

  it('maps a missing session to INVALID_STATE and unsupported operations to UNSUPPORTED_CAPABILITY', () => {
    expect(translateError(new AppError('SESSION_NOT_FOUND', 'session gone'), 'snapshot')).toMatchObject({
      code: 'INVALID_STATE',
      retryable: false,
    });
    // What `appstate` says once `close` ended the session; the harness reports it as APP_NOT_OPEN.
    expect(
      translateError(
        new AppError('INVALID_ARGS', 'appstate requires an active session or an explicit device selector (e.g. --platform ios).', {
          reason: 'session_or_device_selector_required',
          dispatched: 'no',
        }),
        'context.foregroundApp',
      ),
    ).toMatchObject({ code: 'INVALID_STATE', retryable: false });
    // Keyed on the code and reason, never the text: a message that only reads like a missing session stays an engine failure.
    expect(translateError(new AppError('INVALID_ARGS', 'appstate requires an active session'), 'context.foregroundApp')).toMatchObject({
      code: 'ENGINE_FAILURE',
    });
    expect(translateError(new AppError('UNSUPPORTED_OPERATION', 'hover is macOS only'), 'perform hover')).toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(
      translateError(
        new AppError('COMMAND_FAILED', 'Android shell clipboard write is not supported on this device.'),
        'context.setClipboard',
      ),
    ).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    // An agent-device 0.21.42 daemon, as a provider may pin, has no lock-screen runtime and says so as COMMAND_FAILED.
    expect(
      translateError(
        new AppError('COMMAND_FAILED', 'lock-screen has no runtime execution on the generic route', { reason: 'generic-route-runtime-missing' }),
        'context.lock',
      ),
    ).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('lock-screen has no runtime execution') });
  });

  it('keeps a timeout the device reports under ENGINE_FAILURE with its text and hint, never OPERATION_TIMEOUT', () => {
    const hint = 'Retry simulator boot and inspect simctl bootstatus logs; in CI reduce parallel jobs or use a larger runner.';
    const bootTimeout = translateError(
      new AppError('IOS_BOOT_TIMEOUT', 'Timed out waiting for iPhone 17 Pro to boot', { hint }),
      'boot',
    );
    expect(bootTimeout).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    expect(bootTimeout.message).toBe(`boot failed: Timed out waiting for iPhone 17 Pro to boot Hint: ${hint}`);
    expect(translateError(new Error('snapshot timed out after 30000ms'), 'snapshot')).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'snapshot failed: snapshot timed out after 30000ms',
    });
  });

  // Each refusal as agent-device 0.21.21 sends it: the typed reason, and the message the reason replaces.
  it.each([
    ['ref_not_found', 'Ref @e12 not found', 'no'],
    // After Android blocking-dialog recovery, a drag refuses its stale ref before the gesture but reports it as `unknown`.
    ['ref_frame_expired', 'Ref @e12 belongs to an expired ref frame, a device action since the snapshot invalidated it', 'unknown'],
  ] as const)('maps the stale-ref refusal %s (dispatched: %s) to retryable NODE_STALE', (reason, text, dispatched) => {
    const refused = new AppError('COMMAND_FAILED', text, { reason, dispatched });
    expect(staleOr(refused, 'perform tap')).toMatchObject({ code: 'NODE_STALE', retryable: true, message: `perform tap: ${text}` });
    // Outside an action path the same refusal stays an engine failure.
    expect(translateError(refused, 'observe')).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it.each(['no', 'unknown', undefined] as const)('retries a moving target only when no input was dispatched (%s)', (dispatched) => {
    const cause = new AppError('COMMAND_FAILED', 'Target position was not confirmed', {
      reason: 'target_still_moving',
      ...(dispatched === undefined ? {} : { dispatched }),
    });
    expect(staleOr(cause, 'perform tap')).toMatchObject({
      code: dispatched === 'no' ? 'NODE_STALE' : 'ENGINE_FAILURE',
      retryable: dispatched === 'no',
      cause,
    });
  });

  it.each([
    ['target_not_hittable', '@e12 cannot receive a tap', 'Scroll the target into view.'],
    ['target_receiver_unconfirmed', 'Could not confirm the receiver of a tap on @e12', 'Take a fresh snapshot and retry.'],
    [
      'target_covered',
      '@e12 is covered by another visible element and cannot be tapped safely',
      'Covered by Toolbar "Back Next". Dismiss or close that element, scroll the target clear of it, or inspect with snapshot/screenshot before retrying.',
    ],
  ] as const)('fails a tap agent-device refused as %s with NOT_ACTIONABLE and its hint', (reason, text, hint) => {
    const refused = new AppError('COMMAND_FAILED', text, { reason, hint, dispatched: 'no' });
    const failure = staleOr(refused, 'perform tap');
    expect(failure).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false, cause: refused });
    expect(failure.message).toBe(`perform tap failed: ${text} Hint: ${hint}`);
    // A refusal that may have sent input is not the test's to fix.
    expect(staleOr(new AppError('COMMAND_FAILED', text, { reason, hint, dispatched: 'unknown' }), 'perform tap')).toMatchObject({
      code: 'ENGINE_FAILURE',
    });
  });

  // As agent-device 0.21.37 sends it for a ref aimed from a capture without the window's screen origin.
  it('fails an action agent-device refused as window-origin-unknown with NOT_ACTIONABLE, the offset bounds, and the tapAt move', () => {
    const text = 'Ref @e2 has no established screen-coordinate origin';
    const hint = 'Take a fresh snapshot after the accessibility channel recovers, or use screenshot to choose screen coordinates.';
    const refused = new AppError('COMMAND_FAILED', text, { reason: 'window-origin-unknown', hint, dispatched: 'no' });
    const failure = staleOr(refused, 'perform tap');
    expect(failure).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false, cause: refused });
    // agent-device's hint names its CLI; the failure names the test's move instead.
    expect(failure.message).toBe(
      `perform tap failed: ${text} Hint: Nothing was sent. The app's window has no known position on the screen, so node bounds, boundingBox() included, may be offset from screen coordinates. For a tap, tap a screen point with screen.tapAt(), not one taken from those bounds.`,
    );
  });

  it('keeps a ref named in a message without a stale reason under ENGINE_FAILURE', () => {
    expect(staleOr(new Error('ref @e12 not found in the current snapshot'), 'perform tap')).toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
    });
  });

  it("drops agent-device's generic CLI advice and the per-code default hint, which name agent-device's CLI", () => {
    const advised = new AppError('COMMAND_FAILED', 'permission setting requires an active app in session', {
      hint: 'Check command arguments and run --help for usage examples.',
    });
    expect(translateError(advised, 'context.setPermission').message).toBe('context.setPermission failed: permission setting requires an active app in session');
    const missing = new AppError('APP_NOT_INSTALLED', 'No app found matching "e2eBenchmark"', {
      hint: 'Run apps to discover the exact installed package or bundle id, or install the app before open.',
    });
    const translated = translateError(missing, 'open e2eBenchmark');
    expect(translated.message).toBe('open e2eBenchmark failed: No app found matching "e2eBenchmark"');
    expect(isAppNotInstalled(translated)).toBe(true);
    expect(isAppNotInstalled(translateError(new AppError('COMMAND_FAILED', 'plain'), 'open x'))).toBe(false);
  });

  it('turns an AbortError into CANCELLED', () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(translateError(abort, 'snapshot')).toMatchObject({ code: 'CANCELLED' });
  });
});

/** `RUNNER_BUSY` as the client receives it: folded under `COMMAND_FAILED`, the wire code in the details. */
function runnerBusy(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The iOS runner is still finishing a previous command that exceeded its execution watchdog (usually an accessibility capture on a heavy or animating screen).',
    {
      runnerErrorCode: 'RUNNER_BUSY',
      retriable: true,
      hint: 'Wait a few seconds and retry. If snapshots keep failing on this screen, use screenshot as visual truth and interact by coordinates, or navigate to another screen.',
    },
  );
}

/** The presentation failure as the client receives it: `COMMAND_FAILED` with the failed check in `reason`. */
function invalidViewport(): AppError {
  return new AppError('COMMAND_FAILED', 'regular iOS snapshot presentation requires a valid viewport', {
    reason: 'invalid-viewport',
    field: 'viewport',
    hint: 'Use snapshot --raw to inspect the acquired iOS tree; regular presentation requires valid viewport evidence.',
  });
}

const RECOVERY =
  'If the next run meets it again, stop the daemon (`npx agent-device daemon stop`) and reboot the simulator (`xcrun simctl shutdown <udid>`, then `boot`).';

describe('automation runner failures', () => {
  it('names a busy runner, the session and device, and the recovery under ENGINE_FAILURE, without the model-facing hint', () => {
    const translated = translateError(runnerBusy(), 'snapshot', 'session e2e-run-1-0 on iPhone 17 Pro');
    expect(translated).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    expect(translated.message).toContain(
      'snapshot failed: the iOS automation runner is still finishing a command that overran its watchdog (session e2e-run-1-0 on iPhone 17 Pro): ',
    );
    expect(translated.message).toContain(RECOVERY);
    expect(translated.message).not.toContain('Hint:');
    expect(isRunnerFailure(translated)).toBe(true);
    expect(isSnapshotPresentationFailure(translated)).toBe(false);
  });

  it('names a wedged runner by its top-level code', () => {
    const wedged = translateError(
      new AppError('RUNNER_WEDGED', 'The iOS runner main thread has been stuck in abandoned work for 120 seconds and cannot recover on its own.'),
      'perform tap',
    );
    expect(wedged).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(wedged.message).toContain('perform tap failed: the iOS automation runner is wedged: its main thread is stuck in abandoned work: ');
    expect(wedged.message).toContain(RECOVERY);
    expect(isRunnerFailure(wedged)).toBe(true);
    expect(isRunnerFailure(translateError(new AppError('COMMAND_FAILED', 'xcrun exploded'), 'boot'))).toBe(false);
  });

  it('names a snapshot the runner could not present, by the failed check or the upstream code', () => {
    const byReason = translateError(invalidViewport(), 'snapshot', 'session e2e-run-1-0 on iPhone 17 Pro');
    expect(byReason).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    expect(byReason.message).toContain(
      'snapshot failed: the iOS automation runner could not present the accessibility snapshot (session e2e-run-1-0 on iPhone 17 Pro): ',
    );
    expect(byReason.message).toContain(RECOVERY);
    expect(isSnapshotPresentationFailure(byReason)).toBe(true);
    expect(isRunnerFailure(byReason)).toBe(false);
    const byCode = translateError(
      new AppError('IOS_SNAPSHOT_ENGINE_FAILED', 'iOS snapshot graph contains an invalid node depth'),
      'snapshot',
    );
    expect(byCode.message).toContain('could not present the accessibility snapshot: iOS snapshot graph contains an invalid node depth');
    expect(isSnapshotPresentationFailure(byCode)).toBe(true);
    // A reason the presenter does not raise is not a presentation failure: agent-device tags a cancelled capture with one too.
    const cancelledCapture = translateError(new AppError('COMMAND_FAILED', 'snapshot cancelled', { reason: 'request_canceled' }), 'snapshot');
    expect(cancelledCapture.message).toBe('snapshot failed: snapshot cancelled');
    expect(isSnapshotPresentationFailure(cancelledCapture)).toBe(false);
  });
});

describe('automation runner failures through the engine', () => {
  function prepareInfo(lines: string[]) {
    return { demand: 1, onEvent: ({ message }: { message: string }) => lines.push(message) };
  }

  it('fails prepare when the runner is busy at warm-up, naming the session and device, and tolerates any other runner failure', async () => {
    const h = harness({ device: 'iPhone 17 Pro' });
    h.fake.respond('command.prepare', () => {
      throw runnerBusy();
    });
    const lines: string[] = [];
    await expect(h.prepare(prepareInfo(lines))).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(
        `prepare ios-runner failed: the iOS automation runner is still finishing a command that overran its watchdog (session e2e-${OWNER}-run_1-${IOS_TARGET}-0 on iPhone 17 Pro)`,
      ),
    });

    h.fake.respond('command.prepare', () => {
      throw new Error('runner still installing');
    });
    await h.prepare(prepareInfo(lines));
    expect(lines).toContainEqual(expect.stringMatching(/automation runner not prepared.*runner still installing/));
  });

  it('closes every session a failed warm-up opened, and still releases the leases when a close fails', async () => {
    const released: string[] = [];
    const cloud = {
      name: 'toy-cloud',
      acquire: async (request: { slot: number }) => ({
        id: `lease-${request.slot}`,
        daemon: { baseUrl: `https://${request.slot}.example` },
        device: `sim-${request.slot}`,
      }),
      release: async (lease: { id: string }) => {
        released.push(lease.id);
      },
    };
    const h = harness({ device: cloud });
    h.fake.respond('command.prepare', (args) => {
      if ((args as { device?: string }).device === 'sim-1') throw runnerBusy();
      return {};
    });
    h.fake.respond('sessions.close', () => {
      throw new Error('daemon gone');
    });
    const closes = () => h.fake.methods().filter((method) => method === 'sessions.close').length;
    await expect(h.prepare({ ...prepareInfo([]), demand: 2 })).rejects.toMatchObject({
      message: expect.stringContaining(`(session e2e-${OWNER}-run_1-${IOS_TARGET}-1 on sim-1)`),
    });
    expect(h.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`, `e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
    // A prepare that fails gives back what it took before it rethrows.
    expect(closes()).toBe(2);
    expect(released).toEqual(['lease-0', 'lease-1']);
  });

  it('closes the sessions a failed local prepare warmed, a boot that failed included', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    h.fake.respond('devices.boot', (args) => {
      if ((args as { device?: string }).device === 'iPhone 17 Pro') throw new AppError('DEVICE_NOT_FOUND', 'no such device');
      return {};
    });
    await expect(h.prepare({ ...prepareInfo([]), demand: 2 })).rejects.toMatchObject({ message: expect.stringContaining('boot failed: no such device') });
    // Each name is booted once to learn its id, then under its session; the failed boot is the second device's first.
    expect(h.sessions.filter((session) => session !== 'e2e-inventory' && !session.startsWith(`e2e-${OWNER}-boot-`))).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(3);
  });

  it('takes a snapshot the runner could not present once more, and fails the observation on the second failure', async () => {
    const h = harness({ device: 'iPhone 17 Pro' });
    await openHandle(h);
    let failures = 1;
    h.fake.respond('capture.snapshot', () => {
      if (failures > 0) {
        failures -= 1;
        throw invalidViewport();
      }
      return SETTINGS_SNAPSHOT;
    });
    const before = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const snapshot = await h.handle.observe!({}, operation());
    expect(snapshot.root.children?.length).toBeGreaterThan(0);
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot').length - before).toBe(2);

    failures = 2;
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(
        `snapshot failed: the iOS automation runner could not present the accessibility snapshot (session e2e-${OWNER}-run_1-${IOS_TARGET}-0 on iPhone 17 Pro)`,
      ),
    });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot').length - before).toBe(4);
  });

  it('names the session and device when a node action or the screen scroll meets a busy runner', async () => {
    const h = harness({ device: 'iPhone 17 Pro' });
    await openHandle(h);
    const screen = await h.handle.observe!({}, operation());
    const about = [...walk(screen.root)].find((node) => node.name === 'About');
    if (about === undefined) throw new Error('no About node');
    h.fake.respond('interactions.press', () => {
      throw runnerBusy();
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining(
        `perform tap failed: the iOS automation runner is still finishing a command that overran its watchdog (session e2e-${OWNER}-run_1-${IOS_TARGET}-0 on iPhone 17 Pro)`,
      ),
    });
    h.fake.respond('interactions.pan', () => {
      throw runnerBusy();
    });
    await expect(h.handle.perform!(screen.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(
        `swipe failed: the iOS automation runner is still finishing a command that overran its watchdog (session e2e-${OWNER}-run_1-${IOS_TARGET}-0 on iPhone 17 Pro)`,
      ),
    });
  });

  it('does not retake a snapshot that failed for any other reason', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => {
      throw runnerBusy();
    });
    const before = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(`the iOS automation runner is still finishing a command that overran its watchdog (session e2e-${OWNER}-run_1-${IOS_TARGET}-0)`),
    });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot').length - before).toBe(1);
  });
});
