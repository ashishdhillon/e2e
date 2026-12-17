import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { assertLaunchArgumentsFor, checkLaunchArguments, type ResolvedLaunchArguments } from './launch-arguments.ts';
import { checkLinkBase, isLink } from './links.ts';
import type { LaunchPermissions, MobileAppOptions, MobilePlatform, PermissionState } from './options.ts';
import { assertPermissions } from './permissions.ts';

/** The fields of its `app` this engine reads, as declared. */
export interface MobileAppDeclaration {
  /** The bundle id, package, or display name `app.open()` launches. */
  readonly bundleId?: string | undefined;
  /** The build the suite installs with `app.install()`, relative to the project root. */
  readonly appPath?: string | undefined;
  /** Arguments a relaunch of the pinned app hands it. */
  readonly launchArguments?: ResolvedLaunchArguments | undefined;
  /** Permissions the pinned app holds before a relaunch. */
  readonly permissions?: LaunchPermissions | undefined;
  /** The link base a path `navigate` opens joins: `screen.navigate('/orders/42')` opens `shopapp://orders/42` under `shopapp://`. */
  readonly linkBase?: string | undefined;
}

/** What reaching this machine from the device will take once a device target can open a URL. */
const LOOPBACK_NOTES: Readonly<Record<MobilePlatform, string>> = {
  ios: "a simulator shares this machine's loopback, and a hosted device cannot reach it at all",
  android: "127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2), and a hosted device cannot reach this machine's loopback at all",
};

const APP_KEYS = Object.keys({ bundleId: true, appPath: true, launchArguments: true, permissions: true, linkBase: true } satisfies Record<keyof MobileAppOptions, true>);

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A field the factory requires to be a non-blank string when declared. */
function nonBlank(declared: MobileAppOptions, field: keyof MobileAppDeclaration): void {
  const value = declared[field];
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `app.${field} must be a non-empty string`);
  }
}

/** Drop unset permissions and arguments before passing them to the device. */
export function mobileApp(declared: MobileAppOptions): MobileAppDeclaration {
  const { permissions } = declared;
  return {
    bundleId: optionalString(declared['bundleId']),
    appPath: optionalString(declared['appPath']),
    linkBase: optionalString(declared['linkBase']),
    launchArguments: checkLaunchArguments('app.launchArguments', declared['launchArguments']),
    permissions:
      permissions === 'all'
        ? 'all'
        : typeof permissions === 'object' && permissions !== null
          ? Object.fromEntries(Object.entries(permissions).filter((entry): entry is [string, PermissionState] => entry[1] !== undefined))
          : undefined,
  };
}

/** Check the installed app or build before leasing a device. */
export function validateApp(declared: MobileAppOptions, platform: MobilePlatform): void {
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) throw new ConfigurationError('INVALID_CONFIG', 'mobile() needs an app object');
  const url = 'url' in declared ? declared.url : undefined;
  if (typeof url === 'string' && url.startsWith('file:')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.url names a file on this machine, and a mobile() target drives an installed app, not a local file; test the app with app.bundleId or app.appPath",
    );
  }
  if (url !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `app.url is declared, but a mobile() target cannot open a website in the device's browser yet; test the installed app with app.bundleId or app.appPath. When it lands, note that ${LOOPBACK_NOTES[platform]}`,
    );
  }
  rejectUnknownKeys('app', declared, APP_KEYS);
  nonBlank(declared, 'bundleId');
  nonBlank(declared, 'appPath');
  const app = mobileApp(declared);
  if (app.bundleId === undefined && app.appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "mobile() needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' }",
    );
  }
  if (app.bundleId !== undefined && isLink(app.bundleId)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.bundleId names an app by bundle id, package, or display name, not a link; a test opens a deep link or web link with screen.navigate',
    );
  }
  checkLinkBase(declared['linkBase']);
  assertLaunchArgumentsFor(platform, 'app.launchArguments', app.launchArguments);
  // The declared value, not the read one: a value of the wrong shape reads as absent.
  if (declared.permissions !== undefined) assertPermissions('app.permissions', declared.permissions, 'INVALID_CONFIG');
}
