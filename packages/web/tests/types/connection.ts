/** Compile-time assertions for endpoint provisioning, transport recovery, and the browser provider seam. */
import { launch, prepare } from '@e2e-dev/core';
import { secrets } from 'e2e';
import { web } from '../../src/engine.ts';
import type { WebFixtures, BrowserLease, BrowserProvider, CdpTarget, WebConnectOptions, WebInitScript, WebOptions } from '../../src/index.ts';

declare const launchClient: WebFixtures['launch'];
void launchClient({ name: 'bob', overrides: { locale: 'pl-PL', dedicatedProcess: true } });
// @ts-expect-error a sibling cannot change the browser type
void launchClient({ name: 'bob', overrides: { browser: 'firefox' } });

void launch(web({ app: { url: 'https://app.example' } }), { overrides: { viewport: null, locale: 'de-DE', timezoneId: 'Europe/Berlin' } });
void launch(prepare(web({ app: { url: 'https://app.example' } })), { name: 'bob', overrides: { viewport: { width: 390, height: 844 } } });
// @ts-expect-error the shared browser is fixed by web()
void launch(prepare(web({ app: { url: 'https://app.example' } })), { overrides: { browser: 'webkit' } });
// @ts-expect-error per-context viewport must include both dimensions
void launch(web({ app: { url: 'https://app.example' } }), { overrides: { viewport: { width: 390 } } });

({ cdpEndpoint: () => 'ws://localhost:9222', reconnectEndpoint: async (signal) => {
  signal.throwIfAborted();
  return 'ws://localhost:9222';
} }) satisfies WebConnectOptions;

// @ts-expect-error recovery cannot omit the fresh-attempt provisioner.
({ reconnectEndpoint: () => 'ws://localhost:9222' }) satisfies WebConnectOptions;
// @ts-expect-error a recovery resolver must return an endpoint, never a page or a success flag.
({ cdpEndpoint: () => 'ws://localhost:9222', reconnectEndpoint: async () => true }) satisfies WebConnectOptions;

({ name: 'hosted', scope: 'attempt', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined }) satisfies BrowserProvider;
({ id: 's', cdpEndpoint: 'ws://localhost:9222', reconnectEndpoint: undefined }) satisfies BrowserLease;

({ name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined, cdpHeaders: async (_lease, context) => ({ Authorization: context.env.TOKEN ?? '' }) }) satisfies BrowserProvider;
// @ts-expect-error CDP headers do not travel in lease JSON.
({ id: 's', cdpEndpoint: 'ws://localhost:9222', cdpHeaders: {} }) satisfies BrowserLease;
// @ts-expect-error CDP handshake headers carry string values.
({ name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined, cdpHeaders: async () => ({ Authorization: 42 }) }) satisfies BrowserProvider;

({ app: { url: 'https://app.example' }, browser: { name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined } }) satisfies WebOptions;

// @ts-expect-error a lease names its endpoint; a browser object or a page is not one.
({ id: 's', cdpEndpoint: 9222 }) satisfies BrowserLease;
// @ts-expect-error a lease scope is `worker` or `attempt`.
({ name: 'hosted', scope: 'run', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://x' }), release: async () => undefined }) satisfies BrowserProvider;
// @ts-expect-error a provider releases what it leased.
({ name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://x' }) }) satisfies BrowserProvider;

({
  name: 'hosted',
  acquire: async () => ({ id: 's', cdpEndpoint: 'ws://x' }),
  release: async () => undefined,
  downloads: { dir: '/downloads', read: async (lease, file, context) => new TextEncoder().encode(`${lease.id} ${file} ${context.runId}`) },
  sweep: async (context) => [context.runId],
}) satisfies BrowserProvider;

// @ts-expect-error: a download is its bytes, not a path.
({ name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://x' }), release: async () => undefined, downloads: { dir: '/d', read: async () => '/d/file' } }) satisfies BrowserProvider;

// @ts-expect-error: a sweep resolves to the ids it released.
({ name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://x' }), release: async () => undefined, sweep: async () => 2 }) satisfies BrowserProvider;

// Gates on the way to a protected app, the page size, the attribute that carries a test id, and the user agent.
({ app: { url: 'https://app.example' }, headers: { 'x-vercel-protection-bypass': 'token' }, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, testIdAttribute: 'data-qa', userAgent: 'Mozilla/5.0 playwright' }) satisfies WebOptions;
// @ts-expect-error the device scale factor is a number.
({ app: { url: 'https://app.example' }, deviceScaleFactor: '2' }) satisfies WebOptions;
// @ts-expect-error basic auth is the app's: app: { url, basicAuth }.
({ app: { url: 'https://app.example' }, basicAuth: { username: 'preview', password: secrets.get('previewPassword') } }) satisfies WebOptions;
// @ts-expect-error Basic authentication requires the plain password at config time.
web({ app: { url: 'https://app.example', basicAuth: { username: 'preview', password: secrets.get('previewPassword') } } });
// @ts-expect-error a header value is a string; nothing else is sent.
({ app: { url: 'https://app.example' }, headers: { 'x-vercel-protection-bypass': 1 } }) satisfies WebOptions;
// @ts-expect-error a viewport is a width and a height.
({ app: { url: 'https://app.example' }, viewport: { width: 1280 } }) satisfies WebOptions;
// `null` follows the window instead of emulating a size.
({ app: { url: 'https://app.example' }, viewport: null }) satisfies WebOptions;
// @ts-expect-error the test id attribute is one attribute name.
({ app: { url: 'https://app.example' }, testIdAttribute: ['data-qa', 'data-test'] }) satisfies WebOptions;
// @ts-expect-error a user agent is one string.
({ app: { url: 'https://app.example' }, userAgent: 3 }) satisfies WebOptions;
// The locale and time zone every context runs in.
({ app: { url: 'https://app.example' }, locale: 'de-DE', timezoneId: 'Europe/Berlin' }) satisfies WebOptions;
// @ts-expect-error a locale is one tag; Playwright takes no fallback list.
({ app: { url: 'https://app.example' }, locale: ['de-DE', 'en-US'] }) satisfies WebOptions;
// Init scripts: source, a file, or a function that takes no argument.
({ app: { url: 'https://app.example' }, initScripts: ['window.x = 1', { path: 'shim.js' }, () => undefined] }) satisfies WebOptions;
({ path: 'shim.js' }) satisfies WebInitScript;
// @ts-expect-error a configured script takes no argument; inline the value or use browser.addInitScript.
({ app: { url: 'https://app.example' }, initScripts: [(arg: { a: number }) => arg.a] }) satisfies WebOptions;
// @ts-expect-error Playwright's { content } is a plain string here.
({ app: { url: 'https://app.example' }, initScripts: [{ content: 'window.x = 1' }] }) satisfies WebOptions;
// The page screencast's frame size and quality; which attempts record is the config's video.
({ app: { url: 'https://app.example' }, screencast: { size: { width: 1280, height: 720 }, quality: 80 } }) satisfies WebOptions;
// @ts-expect-error web({ video }) was renamed web({ screencast }).
({ app: { url: 'https://app.example' }, video: { quality: 80 } }) satisfies WebOptions;

({ endpoint: 'wss://browser.example', headers: { Authorization: 'token' } }) satisfies CdpTarget;
({ cdpEndpoint: () => ({ endpoint: 'wss://browser.example', headers: { Authorization: 'token' } }), reconnectEndpoint: async () => ({ endpoint: 'wss://browser.example' }) }) satisfies WebConnectOptions;
// @ts-expect-error CDP headers must contain strings.
({ endpoint: 'wss://browser.example', headers: { Authorization: 42 } }) satisfies CdpTarget;
// @ts-expect-error a CDP target must name its endpoint.
({ cdpEndpoint: () => ({ headers: {} }) }) satisfies WebConnectOptions;
({ app: { url: 'https://app.example' }, chromiumSandbox: false }) satisfies WebOptions;
// @ts-expect-error chromiumSandbox is a boolean.
({ app: { url: 'https://app.example' }, chromiumSandbox: 'yes' }) satisfies WebOptions;
