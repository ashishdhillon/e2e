/** Compile-time assertions for the handle `web()` returns: named by this package, accepted wherever an engine handle is. */
import type { Engine } from '@e2e-dev/core/engine';
import { createTest, defineConfig, test as baseTest } from 'e2e';
import { test, web, type WebEngine, type WebExtension, type WebLaunchOptions, type WebServedEngine } from '../../src/index.ts';
import type { WebEngine as EntryWebEngine } from '../../src/engine-entry.ts';
import type { WebResource } from '../../src/provider.ts';

void (web({ app: { url: 'https://app.example' } }) satisfies WebEngine);
void (web({ app: { url: 'https://app.example' } }) satisfies Engine);
void (web({ app: { url: 'https://app.example' } }) satisfies Engine<WebResource, 'web', WebExtension, WebLaunchOptions>);
declare const handle: Engine<WebResource, 'web', WebExtension, WebLaunchOptions>;
void (handle satisfies WebEngine);
void (handle satisfies EntryWebEngine);
void (web({ app: { url: 'https://app.example' } }).platform satisfies 'web');

const frontend = web({ app: { service: 'frontend' } });
void (frontend satisfies WebServedEngine<'frontend'>);
void (frontend satisfies Engine);
void (frontend.service satisfies 'frontend');
// @ts-expect-error the literal service name survives the factory
void (frontend satisfies WebServedEngine<'backend'>);
// @ts-expect-error the browser needs a destination
web();
// @ts-expect-error app is required
web({});
// @ts-expect-error app needs a URL or service
web({ app: {} });
// @ts-expect-error a service and a fixed URL are mutually exclusive
web({ app: { service: 'frontend', url: 'https://app.example' } });

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
test.beforeAll(({ platform }) => void platform);
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const webConfig = { targets: [{ engine: web({ app: { url: 'https://app.example' } }) }] } as const;
const webConfigTest = baseTest.extend<{}, {}, typeof webConfig>();
webConfigTest('reads the web context', async ({ context }) => { await context.newScreen(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
webConfigTest.beforeAll(({ context }) => void context);

// createTest preserves the web context type on launch().
const createdWebTest = createTest(defineConfig({ targets: [{ engine: web({ app: { url: 'https://app.example' } }) }] }));
createdWebTest('preserves web context on launch()', async ({ launch }) => {
  const second = await launch({ name: 'second' });
  await second.cookies();
  await second.newScreen();
  await second.dispose();
});
