/**
 * What the device engine is given: its options, and the agent-device client
 * it drives them through. Shared by the surface (one session per worker) and
 * the pool (the target's devices, one per worker slot).
 */

import type { createAgentDeviceClient } from 'agent-device';
import type { DeviceConnection } from './bindings.ts';
import type { DeviceProvider } from './provider.ts';

export type AgentDeviceClient = ReturnType<typeof createAgentDeviceClient>;

/**
 * Mints the agent-device client for one session, with the daemon and client
 * configuration a lease supplied when a provider leased the device, else
 * against the local daemon; the seam unit tests script.
 */
export type ClientFactory = (session: string, connection?: DeviceConnection) => AgentDeviceClient;

export type MobilePlatform = 'ios' | 'android';

/** Every permission agent-device can grant, deny, or reset on an app: what a target's `app.permissions` and `app.open` may name. */
export const DEVICE_PERMISSIONS = [
  'camera',
  'microphone',
  'photos',
  'contacts',
  'notifications',
  'calendar',
  'location',
  'reminders',
  'motion',
  'siri',
  'media-library',
] as const;

/** Permissions agent-device can grant, deny, or reset on an app. */
export type DevicePermission = (typeof DEVICE_PERMISSIONS)[number];

/** A permission's state: held, refused, or not asked for yet, so the OS asks again. */
export type PermissionState = 'grant' | 'deny' | 'reset';

/**
 * Permissions an app holds when it launches, by name, or `'all'` to grant
 * every one the platform can. On Android that is each runtime permission the
 * app declares; the rest are skipped. On an iOS simulator it is each privacy
 * service the runtime can set, location `always` included. The simulator
 * refuses to set notifications.
 */
export type LaunchPermissions = Readonly<Partial<Record<DevicePermission, PermissionState>>> | 'all';

/**
 * Options of the device engine: which devices it drives and how. The app
 * under test is the target's `app` (`bundleId`, `appPath`,
 * `launchArguments`, `permissions`). Every optional value also accepts
 * `undefined`, so values read straight from `process.env` need no
 * conditional spread.
 */
export interface MobileOptions<Platform extends MobilePlatform = MobilePlatform> {
  /** Platform the target's device runs. */
  readonly platform: Platform;
  /**
   * Device to use: a simulator or emulator by name, simulator UDID, or
   * emulator serial (`emulator-5554`), or a connected phone by name, by its
   * UDID on iOS or its adb serial on Android, the id
   * `agent-device devices --platform <platform>` lists it under. A list
   * is a pool: `provision` hands the run at most one worker per entry, so
   * `workers` at or above the pool size runs the target's files across every
   * device at once. `E2E_DEVICE` in the environment (`e2e run --device`)
   * names one local device in place of this option. Omitted, the pool is every booted device
   * of the platform at `provision` that no other agent-device session holds, as
   * many as the run has slots. In CI (`CI=true`), `provision` fails with
   * `INVALID_CONFIG` listing the booted devices when more free booted devices
   * match than this run's slots (`min(workers, runnable work units)` — fewer
   * runnable work units, such as a single-unit run, `--last-failed` retry, or
   * standalone `launch()`, need fewer slots than `workers`). A paired iPhone or iPad that is reachable (USB or network) counts as booted and
   * joins the pool. With none booted, agent-device boots a shut-down one: on
   * iOS an iPhone over an iPad over an Apple TV, on Android a phone or tablet
   * over a TV, then the newest OS, then name order (a stopped Android emulator
   * reports no OS version, so the name decides). With every booted one held,
   * `provision` fails. A `DeviceProvider` leases hosted devices
   * instead: one per worker slot at `provision`, each driven through the daemon
   * and client configuration the lease names. A replacement worker resumes a
   * healthy agent-device session on the same lease. Forced worker shutdown
   * can close the session. `app.close()` ends the agent-device session,
   * allowing another session to take the device. If agent-device has not
   * confirmed a recording stop, the engine resets the recording before the
   * next attempt. This reset also ends the session. The provider lease stays
   * held until run end. At run end, the engine closes its sessions and the
   * provider releases its leases.
   */
  readonly device?: string | readonly string[] | DeviceProvider | undefined;
  /**
   * agent-device session name prefix: worker `n` drives its device under
   * `<session>-h<host>-p<pid>-<run id>-t<target hash>-<n>` (`e2e-` by
   * default), and a second context beside it under the worker's session
   * with `-ctx-<id>` added, owned by the worker's own pid. Every run and
   * nested `launch()` has its own run id, and a later run on the same
   * machine closes sessions left by a killed pid. When an agent-device
   * session of exactly this name or address is already open, the target
   * attaches to it instead: one worker on its device, nothing booted, and the
   * session left open. `AGENT_DEVICE_SESSION` in the environment attaches to
   * the session it names, and fails when it is not open. `app.close()` is
   * refused on an attached session. Neither applies to a `DeviceProvider`.
   */
  readonly session?: string | undefined;
  /**
   * What an observation captures. `full` (default) includes static text, so
   * judgments can read values; `interactive` keeps only actionable nodes and
   * is cheaper on screens with long lists.
   */
  readonly snapshot?: 'full' | 'interactive' | undefined;
  /**
   * The unit of element boxes, the viewport, and points on Android. `dp`
   * (default) uses density-independent pixels, like points on iOS. `px`
   * keeps the screen's physical pixels, for a device that reports no display
   * density, an agent-device daemon older than 0.21.47, or a suite written
   * in physical pixels. Android only: iOS always uses points, and an iOS
   * target that sets it fails with `INVALID_CONFIG`.
   */
  readonly coordinates?: (Platform extends 'android' ? 'dp' | 'px' : never) | undefined;
  /**
   * How long the UI must hold still after a tap, fill, screen scroll, or
   * back before the agent observes again, in milliseconds; `false` skips the
   * wait. The wait keeps that observation off a transition frame; the runner's
   * own polling (`expect`, actions waiting for their node) covers the rest,
   * so a short window suffices. Default 150.
   * Every frame of a running animation changes the tree, so a 150 ms
   * window still catches a transition in flight; raise it for slow devices
   * or apps that settle in stages, or lower it to 0 to keep only the first
   * re-observation. A test's steps do not settle, except `context.back()`:
   * `expect` verifies their outcome, and `transition` covers a control that is
   * still arriving.
   */
  readonly settle?: number | false | undefined;
  /**
   * How long a control that appeared or moved with the last action is given
   * to finish arriving before a test acts on it, in milliseconds. Default
   * 500, the length of a modal or screen transition. Accessibility frames
   * report a control's final position from the first frame of a transition,
   * so this budget is the only thing that keeps a test from tapping a point
   * the control has not reached. Unmoved controls are acted on immediately
   * only when keyboard visibility is unchanged. Opening or closing the
   * keyboard and swiping the screen also use the remaining budget. Within
   * one `screen.scrollUntilVisible()` call, only the first swipe uses the
   * full budget. Repeat swipes cap it at 500 ms.
   */
  readonly transition?: number | undefined;
  /**
   * Whether a video the engine records through agent-device draws its touch
   * indicator where a test tapped. Default `false`, which records the plain
   * screen. `true` adds a pass that draws the indicator while the recording
   * stops, for every attempt recorded this way, including one whose video
   * `retain-on-failure` then discards. That pass counts against the attempt's
   * `cleanupTimeout` and can outlast it on a slow host. A device provider's
   * own recording ignores this option.
   */
  readonly videoTouches?: boolean | undefined;
}
