/**
 * What every `web()` engine shares whichever browser drives it: app
 * validation, the replay profile, provisioning, doctor checks, and the
 * package version. Each engine adds only how its workers start.
 */

import {
  ConfigurationError,
  defineEngine,
  rejectUnknownKeys,
  type Engine,
  type EngineAppDeclaration,
  type EngineStartOptions,
  type EngineValidateOptions,
  type EngineRuntime,
} from '@e2e-dev/core/engine';
import { createRequire } from 'node:module';
import type { WebExtension } from './fixtures.ts';
import { contextSettings, persistentMode, type WebLaunchOptions } from './options.ts';
import type { WebResource } from './provider.ts';
import { validatePermissions } from './permissions.ts';
import { DEFAULT_VIEWPORT } from './support.ts';
import { doctorWeb, prepareWeb, type WebSettings } from './worker.ts';

/** App fields only a device target reads. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const;

/** Every app field a web() target reads: core's own, and the permissions its contexts are granted. */
const WEB_APP_KEYS = ['url', 'basicAuth', 'identity', 'environment', 'permissions'] as const;

/**
 * Defines a `web()` engine for `settings`, whose workers `start` starts.
 * Validation, provisioning and doctor checks are the same for every browser.
 */
export function defineWebEngine(
  settings: WebSettings,
  start: (options: EngineStartOptions<WebResource>) => Promise<EngineRuntime<WebExtension, WebLaunchOptions>>,
): Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {
  // A per-attempt lease rides the same persistent context as `reconnectEndpoint`, with the same limits.
  const mode = persistentMode(settings);
  return defineEngine<WebResource, 'web', WebExtension, WebLaunchOptions>({
    name: 'web',
    version: ownVersion(),
    platform: 'web',
    validate: (app, validateOptions) => {
      contextSettings(settings, validateOptions.overrides);
      validateApp(app, validateOptions, settings, mode);
    },
    replayProfile: (overrides) => {
      const { viewport, locale, timezoneId } = contextSettings(settings, overrides);
      const defaultSize = viewport?.width === DEFAULT_VIEWPORT.width && viewport.height === DEFAULT_VIEWPORT.height;
      if (defaultSize && locale === undefined && timezoneId === undefined && settings.browserName === 'chromium' && !settings.touchscreen) return undefined;
      return {
        browser: settings.browserName,
        viewport,
        locale,
        timezoneId,
        ...(settings.touchscreen ? { touchscreen: true } : {}),
      };
    },
    provision: (prepareOptions) => prepareWeb(settings, prepareOptions),
    doctor: (doctorOptions) => doctorWeb(settings, doctorOptions),
    start,
  });
}

/**
 * A browser target opens a URL: without `app.url` there is nothing for
 * `app.open()` to open, and the fields that describe an installed device app
 * have nothing to act on here. `permissions` must be ones `browser` grants.
 * `persistent` names the persistent context the options ride, which takes
 * no credentials: they are set when a context is created.
 */
function validateApp(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions, settings: WebSettings, persistent: string | undefined): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a web() target opens app.url`);
    }
  }
  rejectUnknownKeys('app', app, WEB_APP_KEYS);
  if (app.url === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', "needs app.url: web() opens the app at a URL, such as app: { url: 'http://localhost:3000' }");
  }
  if (fileApp === true) validateFileApp(settings);
  if (settings.credentialOrigins !== undefined && settings.headers === undefined && app.basicAuth === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', "web({ credentialOrigins }) requires web({ headers }) or the app's basicAuth: it lists more origins that receive them");
  }
  if (persistent !== undefined && app.basicAuth !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${persistent} uses a persistent context; app.basicAuth requires a newly created context`);
  }
  validatePermissions(settings.browserName, app['permissions']);
}

/**
 * A file app is read by the browser, off the disk of the machine it runs on,
 * and the harness checks every file navigation against its own disk. So the
 * browser has to be one this engine launches here: a provider's runs
 * elsewhere, and `connect` attaches to one that may. A file has no origin
 * either, and `headers` always go to the app's.
 */
function validateFileApp(settings: WebSettings): void {
  const where = 'opens a file app.url';
  if (settings.provider !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, which browser provider "${settings.provider.name}" cannot read: its browsers run on another machine; serve the app over http(s), or launch the browser locally`,
    );
  }
  if (settings.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and web({ connect }) attaches to a browser that may run on another machine, with another disk; serve the app over http(s), or let the engine launch the browser`,
    );
  }
  if (settings.headers !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and web({ headers }) always goes to the app's origin, which a file does not have; remove the option, or serve the app over http(s)`,
    );
  }
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
