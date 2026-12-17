/**
 * The `web()` engine for e2e: a browser body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine` and adds
 * the browser's members flat on `context`, and `locator` and `frameLocator` on each screen.
 */

import type { BrowserContext, Page } from 'playwright-core';
import { ConfigurationError, rejectUnknownKeys, type Engine } from '@e2e-dev/core/engine';
import { chromiumEngine } from './chromium/engine.ts';
import { defineWebEngine, validateWebApp, type ValidatedWebApp } from './definition.ts';
import type { WebExtension } from './fixtures.ts';
import { isPlainObject, validateContextOptions, validatePixelSize, type WebLaunchOptions, type WebOptions } from './options.ts';
import { asBrowserProvider, type BrowserProvider, type WebResource } from './provider.ts';
import { PLAYWRIGHT_SURFACE, PlaywrightSurface } from './surface.ts';
import { validateInitScripts } from './init-scripts.ts';
import { MEDIA_KEYS, mediaProblem } from './media.ts';
import { FIELD_VALUE_CONTROL, headerProblem, originProblem } from './protected-app.ts';
import { BROWSER_NAMES, isBrowserName } from './browser-connection.ts';
import { WebWorker, webSettings, type WebSettings } from './worker.ts';

/**
 * The live browser objects behind a `web()` context, for code that drives
 * the page with its own Playwright tooling. Both accessors read the context
 * when they are called: the page exists from the first `screen.navigate()` or
 * `app.open()`. Either throws `INVALID_STATE` when the context has closed.
 * The harness remains the notary for what it witnesses; a caller here acts
 * out of band.
 */
export interface PlaywrightLiveSurface {
  readonly page: () => Page;
  readonly context: () => BrowserContext;
}

/**
 * The live Playwright surface bound to a `web()` context or an open web
 * handle. Passing the engine itself is an error. Other unbound values
 * return `undefined`.
 */
export function surfaceOf(context: unknown): PlaywrightLiveSurface | undefined {
  const surface = boundSurface(context);
  if (surface) return { page: () => surface.requirePage(), context: () => surface.requireContext() };
  if (isPlainObject(context) && 'name' in context && context.name === 'web'
    && 'platform' in context && context.platform === 'web' && 'start' in context && typeof context.start === 'function') {
    throw new ConfigurationError('INVALID_CONFIG', 'Use surfaceOf(context) instead of surfaceOf(engine). One web() engine can serve multiple contexts.');
  }
  return undefined;
}

/** Resolves the `PlaywrightSurface` explicitly bound to `value`, never looking up another open handle. */
function boundSurface(value: unknown): PlaywrightSurface | undefined {
  if (value instanceof PlaywrightSurface) return value;
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, PLAYWRIGHT_SURFACE)) return undefined;
  const surface = (value as { readonly [PLAYWRIGHT_SURFACE]?: unknown })[PLAYWRIGHT_SURFACE];
  return surface instanceof PlaywrightSurface ? surface : undefined;
}

/**
 * The handle `web()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface WebEngine extends Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {}
/** A `web()` engine configured with `app: { service }`: `service` is required so `defineConfig` distinguishes it from a broadly-typed `WebEngine`. */
export interface WebServedEngine<ServiceName extends string = string> extends WebEngine {
  readonly service: ServiceName;
}

/**
 * Creates a browser engine with a fresh browser context per launch:
 * Chromium driven over the DevTools protocol, Firefox and WebKit through
 * Playwright.
 */
export function web<const Options extends WebOptions<string>>(
  options: Options,
): [Options['app']] extends [{ readonly service: infer ServiceName extends string }]
  ? WebServedEngine<ServiceName>
  : WebEngine;
export function web(options: WebOptions<string>): WebEngine {
  const settings = resolveWebSettings(options);
  const app = validateWebApp(options, settings);
  switch (settings.browserName) {
    case 'chromium':
      return chromiumEngine(settings, app);
    case 'firefox':
    case 'webkit':
      return playwrightEngine(settings, app);
  }
}

/** The Playwright engine for resolved settings, which drives Firefox and WebKit. */
function playwrightEngine(settings: WebSettings, app: ValidatedWebApp): WebEngine {
  return defineWebEngine(settings, app, (startOptions, resolved) => WebWorker.start(settings, startOptions, resolved));
}

/** Checks every `web()` option at config load and resolves the settings each engine runs with. */
function resolveWebSettings(options: WebOptions<string>): WebSettings {
  if (!isRecord(options)) throw new ConfigurationError('INVALID_CONFIG', 'web() needs app.url or app.service');
  if ('allowedOrigins' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'web({ allowedOrigins }) is gone: navigation and secret fills are not gated by origin; remove the option',
    );
  }
  if ('video' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "web({ video }) was renamed web({ screencast }): it takes { size?, quality? } for the page screencast; which attempts record is the video mode on the config or a target",
    );
  }
  if ('basicAuth' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "use web({ app: { url, basicAuth: { username, password } } })",
    );
  }
  rejectUnknownKeys('web()', options, WEB_OPTION_KEYS);
  const provider = resolveBrowser(options.browser);
  if (provider !== undefined && options.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ browser, connect }) names two browser sources; browser provider "${provider.name}" leases its own browsers, so remove connect`,
    );
  }
  if (options.connect !== undefined) validateConnect(options.connect);
  if (options.connect !== undefined && typeof options.browser === 'string' && options.browser !== 'chromium') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ connect }) requires the chromium browser; CDP attach is chromium-only, got "${options.browser}"`,
    );
  }
  if (options.headers !== undefined) validateHeaders(options.headers);
  if (options.credentialOrigins !== undefined) validateCredentialOrigins(options.credentialOrigins);
  if (options.testIdAttribute !== undefined) validateTestIdAttribute(options.testIdAttribute);
  if (options.chromiumSandbox !== undefined) validateChromiumSandbox(options.chromiumSandbox);
  if (options.userAgent !== undefined) validateUserAgent(options.userAgent, options.headers);
  validateMedia(options);
  if (options.initScripts !== undefined) validateInitScripts(options.initScripts);
  if (options.deviceScaleFactor !== undefined) validateDeviceScaleFactor(options);
  if (options.screencast !== undefined) validateScreencast(options.screencast);
  if (options.webMcp !== undefined) validateWebMcp(options, provider);
  const settings = webSettings(options, provider);
  validateContextOptions(settings);
  return settings;
}

/** Every option `web()` takes, kept equal to `WebOptions` by the compiler. */
const WEB_OPTION_KEYS: readonly string[] = Object.keys({
  app: true,
  browser: true,
  dedicatedProcess: true,
  chromiumSandbox: true,
  viewport: true,
  deviceScaleFactor: true,
  screencast: true,
  connect: true,
  headers: true,
  credentialOrigins: true,
  testIdAttribute: true,
  userAgent: true,
  locale: true,
  timezoneId: true,
  colorScheme: true,
  reducedMotion: true,
  initScripts: true,
  webMcp: true,
} satisfies Record<keyof WebOptions, true>);

/** True for a plain object; the shape both options take. Config runs as JavaScript, so the types alone are no guard. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Names a value's kind for a config error without echoing it: a CDP URL can carry a session token. */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return type === 'object' ? 'an object' : `a ${type}`;
}

/**
 * `cdpEndpoint` is the one resolver every connect mode needs: the shared
 * browser's source at init, and the fresh browser each persistent attempt
 * provisions. Without it the attach would call an undefined resolver, so a
 * config missing it fails here, at load, instead of at worker init or on
 * every attempt with `ENGINE_FAILURE: ... resolve is not a function`.
 */
function validateConnect(connect: unknown): void {
  if (!isRecord(connect)) {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect }) must be a plain object: { cdpEndpoint, reconnectEndpoint? }, got ${kindOf(connect)}`);
  }
  rejectUnknownKeys('web({ connect })', connect, ['cdpEndpoint', 'reconnectEndpoint']);
  const { cdpEndpoint, reconnectEndpoint } = connect;
  if (cdpEndpoint === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ connect }) requires cdpEndpoint, the resolver that provisions the browser: (signal) => url${
        reconnectEndpoint === undefined ? '' : '; reconnectEndpoint only reconnects to the browser cdpEndpoint provisioned'
      }`,
    );
  }
  if (typeof cdpEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect: { cdpEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(cdpEndpoint)}`);
  }
  if (reconnectEndpoint !== undefined && typeof reconnectEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect: { reconnectEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(reconnectEndpoint)}`);
  }
}

/**
 * Refuses a header the browser could not send, at config load rather than at
 * the first request: a name outside the token grammar, a value carrying a
 * control character (a line break is a header-injection vector), or a value
 * that is not a string at all.
 */
function validateHeaders(headers: unknown): void {
  if (!isRecord(headers)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ headers }) must be an object of header name to value');
  }
  for (const [name, value] of Object.entries(headers)) {
    const problem = headerProblem(name, value);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `web({ headers }) ${problem}`);
  }
}

/**
 * Refuses a list of credential origins that is not an array, and any entry
 * that is not an exact `http:` or `https:` origin, naming the entry. Whether
 * there is anything to send them is the app's to say (`validateWebApp`).
 */
function validateCredentialOrigins(credentialOrigins: unknown): void {
  if (!Array.isArray(credentialOrigins)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ credentialOrigins }) must be an array of origins such as "https://preview.example.com"');
  }
  for (const [index, origin] of credentialOrigins.entries()) {
    const problem = originProblem(origin);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `web({ credentialOrigins })[${index}] ${problem}`);
  }
}

/**
 * Refuses a user agent the browser could not send (not a string, empty, or
 * carrying a control character) and one a `user-agent` header would override
 * on the app's origin while `navigator.userAgent` kept reporting it.
 */
function validateUserAgent(userAgent: unknown, headers: Readonly<Record<string, string>> | undefined): void {
  if (typeof userAgent !== 'string' || userAgent === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) must be a non-empty string');
  }
  if (FIELD_VALUE_CONTROL.test(userAgent)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) must not contain a control character');
  }
  if (headers !== undefined && Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) and a user-agent header in web({ headers }) conflict; set userAgent only');
  }
}

/**
 * `webMcp` changes how the browser is launched, so it needs a browser the
 * engine launches, and one that has WebMCP: WebKit does not.
 */
function validateWebMcp(options: WebOptions<string>, provider: BrowserProvider | undefined): void {
  if (typeof options.webMcp !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ webMcp }) must be true or false, got ${JSON.stringify(options.webMcp)}`);
  }
  if (!options.webMcp) return;
  const elsewhere = provider !== undefined ? `browser provider "${provider.name}"` : options.connect !== undefined ? 'connect' : undefined;
  if (elsewhere !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ webMcp }) is a launch setting, and with ${elsewhere} the engine does not launch the browser; start that browser with --enable-features=WebMCP and remove webMcp`,
    );
  }
  if (options.browser === 'webkit') {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ webMcp }) requires the chromium or firefox browser; WebKit does not implement WebMCP');
  }
}

/**
 * Refuses a media feature value the browser does not emulate, at config load
 * rather than at the first page. A persistent context takes these too: they
 * are set on each page, not only on a context the engine creates.
 */
function validateMedia(options: WebOptions<string>): void {
  for (const key of MEDIA_KEYS) {
    const problem = mediaProblem((name) => `web({ ${name} })`, key, options[key]);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  }
}

/**
 * An attribute name the document grammar accepts (XML `Name`, ASCII): a value
 * outside it could never be on an element, so `getByTestId` would match nothing
 * and every `testId` query would fail silently.
 */
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/;

/** `web({ browser })`: undefined for a name the engine launches or no browser, the checked provider for an object, and a refusal for anything else. `browserType` reads any other string as Chromium. */
function resolveBrowser(browser: unknown): BrowserProvider | undefined {
  if (browser === undefined || (typeof browser === 'string' && isBrowserName(browser))) return undefined;
  if (isRecord(browser)) return asBrowserProvider(browser);
  throw new ConfigurationError(
    'INVALID_CONFIG',
    `web({ browser }) must be one of ${BROWSER_NAMES.join(', ')}, or a browser provider, got ${typeof browser === 'string' ? JSON.stringify(browser) : kindOf(browser)}`,
  );
}

/** `web({ deviceScaleFactor })`: a number above 0, beside a viewport size the browser can scale. */
function validateDeviceScaleFactor(options: WebOptions<string>): void {
  const factor: unknown = options.deviceScaleFactor;
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ deviceScaleFactor }) must be a number above 0');
  }
}

/** `web({ screencast })`: a whole-pixel frame size and a 0-100 JPEG quality, each optional. */
function validateScreencast(screencast: unknown): void {
  if (!isPlainObject(screencast)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ screencast }) must be a plain object: { size?, quality? }');
  }
  for (const key of Object.keys(screencast as object)) {
    if (key !== 'size' && key !== 'quality') {
      throw new ConfigurationError('INVALID_CONFIG', `web({ screencast }) has unknown key "${key}"; it is { size?, quality? }, and which attempts record is the config's video`);
    }
  }
  const { size, quality } = screencast as { size?: unknown; quality?: unknown };
  if (size !== undefined) validatePixelSize('web({ screencast: { size } })', size);
  if (quality !== undefined && (!Number.isInteger(quality) || (quality as number) < 0 || (quality as number) > 100)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ screencast: { quality } }) must be an integer from 0 through 100');
  }
}

/** Refuses a test-id attribute no element could carry, at config load. */
function validateTestIdAttribute(attribute: unknown): void {
  if (typeof attribute !== 'string' || !ATTRIBUTE_NAME.test(attribute)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ testIdAttribute }) must be an attribute name such as "data-testid", got ${JSON.stringify(attribute)}`,
    );
  }
}

/** Refuses a sandbox opt-out that is not a boolean, at config load. */
function validateChromiumSandbox(chromiumSandbox: unknown): void {
  if (typeof chromiumSandbox !== 'boolean') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ chromiumSandbox }) must be a boolean, got ${JSON.stringify(chromiumSandbox)}`,
    );
  }
}
