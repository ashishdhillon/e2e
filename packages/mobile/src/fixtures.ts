/** Mobile app, screen, and context types. */

import type { ActionOptions, App, AppOpenOptions, Keyboard, LaunchArguments, Locator, Screen } from '@e2e-dev/core';
import type { ContextBase, ViewportSize } from '@e2e-dev/core/engine';
import type { MobileContextMembers, MobileMetadata } from './device.ts';
import type { InstallAppOptions, InstalledApp } from './surface.ts';
import type { LaunchPermissions, MobilePlatform } from './options.ts';

/** The keyboard of a phone's screen: the on-screen one can be put away, and read. */
export interface MobileKeyboard extends Keyboard {
  /** Hides the on-screen keyboard. Does nothing when none is shown. */
  dismiss(options?: ActionOptions): Promise<void>;
  /**
   * Whether the soft keyboard is on screen, from a capture (taken again,
   * within the action timeout, while the keyboard is still moving): what
   * agent-device reported for it (a visibility probe, a measured or derived
   * keyboard frame, or proof that there is none), else the keyboard or a key
   * drawn on screen in the accessibility tree (the suggestion strip alone,
   * as with a hardware keyboard, is not one). Only agent-device's proof
   * answers `false`. Fails when the capture cannot answer: `ENGINE_FAILURE`
   * while the keyboard is moving or the tree is still incomplete,
   * `UNSUPPORTED_CAPABILITY` when agent-device did not prove the keyboard
   * absent and the tree lists none. It reads the screen as it is now, so
   * right after an action that opens or closes the keyboard, poll it with
   * `expect.poll`. A poll reads again after any error: an `ENGINE_FAILURE`
   * clears once the keyboard settles, while an `UNSUPPORTED_CAPABILITY`
   * that lasts (a provider that cannot read the keyboard at all) makes the
   * poll wait out its whole timeout before it fails.
   * Changes nothing on the device.
   */
  isShown(): Promise<boolean>;
}

/**
 * What `app.open()` takes on a device. A fresh launch of the pinned app carries the engine's
 * `app.launchArguments` and `app.permissions` unless these replace them. A
 * running app comes forward as it is and refuses both without `restart`.
 */
export interface MobileAppOpenOptions extends AppOpenOptions {
  /** Open this installed app by bundle id, package or display name for this call only. */
  readonly app?: string;
  /** Arguments a fresh launch hands the app: its process arguments on iOS, `am start` arguments on Android. */
  readonly launchArguments?: LaunchArguments;
  /** Permissions the app holds before a fresh launch, each granted, denied, or reset, or `'all'`. */
  readonly permissions?: LaunchPermissions;
}

/**
 * The app of a mobile target: the pinned app on the context's device.
 * `open()` launches it unless it runs, else brings it forward; `{ restart:
 * true }` relaunches it keeping its data. `close()` terminates it.
 */
export interface MobileApp extends App<MobileAppOpenOptions> {
  /**
   * Installs a build on the device: `appPath`, or the engine's
   * `app.appPath`. `reinstall: true` removes the app first so it starts with
   * no data. Resolves to the identity it installed as, which `open()`
   * launches when no `app.bundleId` is pinned.
   */
  install(appPath?: string, options?: InstallAppOptions): Promise<InstalledApp>;
  /** Removes an app, by bundle id or package, from the device; without one, the pinned app. Resolves to whether it was installed. */
  uninstall(app?: string): Promise<boolean>;
  /** Whether an app, by bundle id or package, is on the device; without one, the pinned app. */
  isInstalled(app?: string): Promise<boolean>;
}

/** What `screen.navigate()` takes on a device. */
export interface MobileNavigateOptions extends ActionOptions {
  /** The app the link opens into; default the pinned app. On Android without one, the OS routes the link. */
  readonly app?: string;
}

/** What a mobile target adds to `screen`: agent-device selectors, links into any app, and `keyboard.isShown`. */
export interface MobileScreenMembers {
  /** Reads the screen size in the coordinate space of screen taps. */
  viewport(): Promise<ViewportSize>;
  /**
   * Opens a link into the app: a path joined to `app.linkBase`, an http(s)
   * link, or a deep link of any scheme but `file:`, `data:`,
   * `javascript:`, `view-source:`, `blob:`, `filesystem:`, `intent:`, and
   * `content:`. The pinned app starts fresh first when this context has not
   * launched it yet.
   */
  navigate(url: string, options?: MobileNavigateOptions): Promise<void>;
  /** Navigates back once, as the system back gesture or button does, within the action timeout. */
  back(options?: ActionOptions): Promise<void>;
  /**
   * A locator from an agent-device selector (`'id=SW_VERSION_SPECIFIER'`,
   * `'role=text label="26.2"'`), for nodes the closed `screen` query
   * vocabulary cannot name. Same polling and strictness as any locator.
   */
  locator(selector: string): Locator;
  readonly keyboard: MobileKeyboard;
}

/** `screen` on a mobile target: the app on the device. */
export interface MobileScreen extends Screen, MobileScreenMembers {
  readonly keyboard: MobileKeyboard;
  navigate(url: string, options?: MobileNavigateOptions): Promise<void>;
}

/**
 * `context` on a mobile target: the app on one device, with its one screen
 * and deterministic device management on that device flat on it:
 * `context.setLocale()`, `app.install()`. `metadata` names the
 * device.
 */
export interface MobileContext<Platform extends MobilePlatform = MobilePlatform> extends ContextBase<Platform, MobileMetadata>, MobileContextMembers {
  readonly screen: MobileScreen;
  readonly app: MobileApp;
}
