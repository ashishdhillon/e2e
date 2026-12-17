import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { appleUserDefaults, checkLaunchArguments, type ResolvedLaunchArguments } from './launch-arguments.ts';
import type { DesktopAppOptions, DesktopPlatform } from './options.ts';

/** What the engine reads of its `app`. */
export interface DesktopApp {
  /** An installed app: a bundle id or an app name on macOS, an executable's name on Windows. */
  readonly bundleId?: string;
  /** A built `.app` bundle or `.exe`, relative to the project root. */
  readonly appPath?: string;
  readonly launchArguments?: ResolvedLaunchArguments;
}

/** Validate platform-specific launch arguments before a driver is loaded. */
export function validateDesktopApp(app: DesktopAppOptions, platform: DesktopPlatform): DesktopApp {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) throw new ConfigurationError('INVALID_CONFIG', 'desktop() needs app.bundleId or app.appPath');
  if ('url' in app && app.url !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url is declared, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  if ('linkBase' in app && app.linkBase !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase is declared, but a desktop() target opens no links; app.open() launches the app');
  }
  if ('permissions' in app && app.permissions !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.permissions is declared, which a desktop() target cannot set');
  }
  rejectUnknownKeys('app', app, ['bundleId', 'appPath', 'launchArguments']);
  const bundleId = nonEmpty(app.bundleId, 'app.bundleId');
  const appPath = nonEmpty(app.appPath, 'app.appPath');
  const launchArguments = checkLaunchArguments('app.launchArguments', app.launchArguments);
  if (bundleId === undefined && appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "a desktop() target needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' } or app: { appPath: 'build/Example.app' }",
    );
  }
  if (appPath !== undefined && !/\.app[/\\]?$/.test(appPath) && !/\.exe$/i.test(appPath)) {
    throw new ConfigurationError('INVALID_CONFIG', `app.appPath must name a macOS .app bundle or a Windows .exe, got ${JSON.stringify(appPath)}`);
  }
  if (platform === 'windows' && launchArguments !== undefined && !Array.isArray(launchArguments)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.launchArguments is an object, which only a macOS app reads, as user defaults; a Windows desktop() target takes a list of command-line arguments, such as ['--profile', 'test']",
    );
  }
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(appPath === undefined ? {} : { appPath }),
    ...(launchArguments === undefined ? {} : { launchArguments }),
  };
}

function nonEmpty(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a non-empty string`);
  return value;
}

/**
 * The target's launch arguments as process arguments: a list as written, and
 * on macOS an object spelled as user defaults, as `NSUserDefaults` reads
 * them. The factory refuses an object on Windows, which has no such reader.
 */
export function launchArgumentList(app: Pick<DesktopApp, 'launchArguments'>, platform: DesktopPlatform): readonly string[] {
  const { launchArguments } = app;
  if (launchArguments === undefined) return [];
  if (Array.isArray(launchArguments)) return launchArguments;
  if (platform !== 'macos') throw new ConfigurationError('INVALID_CONFIG', 'app.launchArguments is an object, which only a macOS app reads; a Windows desktop() target takes a list of command-line arguments');
  return appleUserDefaults(launchArguments);
}
