/**
 * What every `web()` engine shares whichever browser drives it: app
 * validation, service resolution, Basic Auth redactions, replay profile,
 * provisioning, doctor checks, and the package version. Each engine adds only
 * how its workers start.
 */

import {
  ConfigurationError,
  defineEngine,
  isSecret,
  MIN_SECRET_LENGTH,
  rejectUnknownKeys,
  secretLength,
  type Engine,
  type EngineStartOptions,
  type EngineRuntime,
} from '@e2e-dev/core/engine';
import { browserApp, type BrowserApp } from '@e2e-dev/dom';
import { createRequire } from 'node:module';
import type { WebExtension } from './fixtures.ts';
import { contextSettings, isPlainObject, persistentMode, type WebAppBaseOptions, type WebLaunchOptions, type WebOptions } from './options.ts';
import type { WebResource } from './provider.ts';
import { validatePermissions } from './permissions.ts';
import { DEFAULT_VIEWPORT } from './support.ts';
import { doctorWeb, prepareWeb, type WebSettings } from './worker.ts';

/** App fields only a device target reads. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const;

/** The destination and permissions of a browser context. */
const WEB_APP_KEYS = ['url', 'service', 'basicAuth', 'permissions'] as const;

/** Validated `web({ app })` destination, credentials, and permissions. */
export interface ValidatedWebApp extends WebAppBaseOptions {
  readonly destination: BrowserApp | string;
}

/** Resolved `web()` app handed to a Chromium or Playwright worker at start. */
export type ResolvedWebApp = BrowserApp & WebAppBaseOptions;

/**
 * Defines a `web()` engine for `settings` and `app`, whose workers `start`
 * starts. Validation, service URL resolution, redactions, provisioning, and
 * doctor checks are the same for every browser.
 */
export function defineWebEngine(
  settings: WebSettings,
  app: ValidatedWebApp,
  start: (options: EngineStartOptions<WebResource>, resolved: ResolvedWebApp) => Promise<EngineRuntime<WebExtension, WebLaunchOptions>>,
): Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {
  const { destination, basicAuth, permissions } = app;
  const resolve = (services: Readonly<Record<string, unknown>> | undefined): BrowserApp =>
    typeof destination === 'string' ? serviceApp(destination, services) : destination;
  const redactionEntries = basicAuth === undefined ? undefined : authRedactions(basicAuth);
  return defineEngine({
    name: 'web',
    version: ownVersion(),
    platform: 'web',
    ...(typeof destination === 'string'
      ? { service: destination, appIdentity: `service:${destination}` }
      : destination.file
        ? {}
        : { appIdentity: destination.base.origin + destination.base.basePath }),
    // Enumerable method: survives `{ ...web(...) }` object spread while JSON dumps omit functions.
    ...(redactionEntries === undefined ? {} : { redactions: () => redactionEntries }),
    validateOverrides: (overrides) => { contextSettings(settings, overrides); },
    replayProfile: (overrides) => {
      const { viewport, locale, timezoneId } = contextSettings(settings, overrides);
      const defaultSize = viewport?.width === DEFAULT_VIEWPORT.width && viewport.height === DEFAULT_VIEWPORT.height;
      if (defaultSize && locale === undefined && timezoneId === undefined && settings.browserName === 'chromium') return undefined;
      return { browser: settings.browserName, viewport, locale, timezoneId };
    },
    provision: async (prepareOptions) => {
      resolve(prepareOptions.services);
      return prepareWeb(settings, prepareOptions);
    },
    doctor: (doctorOptions) => doctorWeb(settings, doctorOptions),
    start: async (startOptions) => start(startOptions, { ...resolve(startOptions.services), basicAuth, permissions }),
  });
}

/** Snapshot credentials and parse a fixed URL before provisioning any browser. */
export function validateWebApp(options: WebOptions<string>, settings: WebSettings): ValidatedWebApp {
  const { app } = options;
  if (!isPlainObject(app)) throw new ConfigurationError('INVALID_CONFIG', 'web() needs app.url or app.service');
  for (const key of NATIVE_APP_KEYS) {
    if (Reflect.get(app, key) !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a web() target opens app.url`);
    }
  }
  rejectUnknownKeys('app', app, WEB_APP_KEYS);
  if (('url' in app) === ('service' in app)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web() needs exactly one of app.url or app.service');
  }
  const { service, basicAuth, permissions } = app;
  if ('service' in app && (typeof service !== 'string' || service.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.service must be a non-empty string');
  }
  const destination: BrowserApp | string = service ?? browserApp(app.url);
  const file = typeof destination !== 'string' && destination.file;
  if (file) validateFileApp(settings);
  let credentials: WebAppBaseOptions['basicAuth'];
  if (basicAuth !== undefined) {
    if (!isPlainObject(basicAuth)) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth must contain a username and password');
    rejectUnknownKeys('app.basicAuth', basicAuth, ['username', 'password']);
    const { username, password } = basicAuth;
    if (typeof username !== 'string' || username.trim() === '' || username.includes(':')) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.username must be a non-empty string without a colon');
    }
    if (isSecret(password)) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.password takes a plain string, not secrets.get(...). Pass the string value directly (it is redacted automatically)');
    }
    if (typeof password !== 'string' || secretLength(password) < MIN_SECRET_LENGTH) {
      throw new ConfigurationError('INVALID_CONFIG', `app.basicAuth.password must be a string of at least ${MIN_SECRET_LENGTH} characters (code points)`);
    }
    if (file) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth requires an HTTP origin');
    credentials = { username, password };
  }
  if (settings.credentialOrigins !== undefined && settings.headers === undefined && basicAuth === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', "web({ credentialOrigins }) requires web({ headers }) or the app's basicAuth: it lists more origins that receive them");
  }
  const persistent = persistentMode(settings);
  if (persistent !== undefined && basicAuth !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${persistent} uses a persistent context; app.basicAuth requires a newly created context`);
  }
  validatePermissions(settings.browserName, permissions);
  return { destination, basicAuth: credentials, permissions: structuredClone(permissions) };
}

/** Cover both spellings of the HTTP Basic token, including the one without padding. */
function authRedactions({ username, password }: NonNullable<WebAppBaseOptions['basicAuth']>): ReturnType<NonNullable<Engine['redactions']>> {
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return [{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }];
}

/** Resolve each run's URL before a browser is leased or started. */
function serviceApp(name: string, services: Readonly<Record<string, unknown>> | undefined): BrowserApp {
  const service = services && Object.hasOwn(services, name) ? services[name] : undefined;
  const url = isPlainObject(service) ? (service as Record<string, unknown>)['url'] : undefined;
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `web() needs service "${name}" to return an object with a non-empty string url`);
  }
  let app: BrowserApp;
  try {
    app = browserApp(url);
  } catch (cause) {
    if (!(cause instanceof ConfigurationError)) throw cause;
    throw new ConfigurationError('INVALID_CONFIG', `service "${name}" returned an invalid url. ${cause.message}`);
  }
  if (app.file) throw new ConfigurationError('INVALID_CONFIG', `service "${name}" must return an HTTP(S) url. A file URL cannot identify a running service`);
  return app;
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
