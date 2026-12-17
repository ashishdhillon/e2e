/** Compile-time assertions for the handle `desktop()` returns. */
import { launch, type WindowScreen } from '@e2e-dev/core';
import { createTest, defineConfig, expect, test as e2eTest, type E2EConfig } from 'e2e';
import { desktop, test, type DesktopFixtures } from '../../src/index.ts';

void (desktop({ app: { bundleId: 'com.example.app' } }).platform satisfies 'macos' | 'windows' | undefined);

declare const fixtures: DesktopFixtures;
void (fixtures.context.screens() satisfies Promise<readonly WindowScreen[]>);
void (fixtures.context.waitForScreen({ title: 'Settings' }) satisfies Promise<WindowScreen>);
void (fixtures.app.open({ timeout: 30_000 }) satisfies Promise<void>);
void (fixtures.app.open({ restart: true }) satisfies Promise<void>);
void (fixtures.context.app.close() satisfies Promise<void>);
// @ts-expect-error `app.open()` replaces it
void fixtures.context.launch();
// @ts-expect-error `app.close()` replaces it
void fixtures.context.closeApp();
void (fixtures.context.platform satisfies 'macos' | 'windows');
void (fixtures.context.metadata.driverVersion satisfies string);
// @ts-expect-error the members are flat: there is no `context.desktop`
void fixtures.context.desktop;
// @ts-expect-error Windows are screens.
void fixtures.context.windows();
// @ts-expect-error the platform is `context.platform`, not metadata
void fixtures.context.metadata.platform;
// @ts-expect-error a desktop worker cannot launch a second client on its own target
void fixtures.launch({ name: 'second' });
// @ts-expect-error Desktop has no engine-specific fixture alias
void fixtures.desktop;
test('a desktop test can launch a client on another target', async ({ context, screen, launch: launchClient }) => {
  await screen.keyboard.press('Enter');
  await expect(screen).toHaveTitle('Notes');
  await expect(screen).not.toHaveTitle('Settings');
  // @ts-expect-error desktop windows have no URL
  await expect(screen).toHaveURL('/');
  // @ts-expect-error the keyboard is `screen.keyboard`
  void context.keyboard;
  const buyer = await launchClient({ name: 'buyer', target: 'ios' });
  void (buyer.target satisfies string);
});
// launch() and a config's test.extend read the windows off the engine's type.
const launched = await launch(desktop({ app: { bundleId: 'com.example.app' } }));
void ((await launched.screens()) satisfies readonly WindowScreen[]);
void ((await launched.waitForScreen({ title: 'Settings' })) satisfies WindowScreen);
void (launched.screen satisfies WindowScreen);
// @ts-expect-error the app opens its windows: a desktop context opens none of its own
void launched.newScreen();
const config = { targets: [{ engine: desktop({ app: { bundleId: 'com.apple.TextEdit' } }) }] } satisfies E2EConfig;
e2eTest.extend<{}, {}, typeof config>()('reads the windows', async ({ context, screen }) => {
  void ((await context.screens()) satisfies readonly WindowScreen[]);
  void (screen satisfies WindowScreen);
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
// @ts-expect-error context is a test fixture: a suite hook does not get it
e2eTest.extend<{}, {}, typeof config>().beforeAll(({ context }) => void context);

const createdDesktopTest = createTest(defineConfig({ targets: [{ engine: desktop({ app: { bundleId: 'com.apple.TextEdit' } }) }] }));
createdDesktopTest('requires an explicit launch target on desktop', async ({ context, launch: launchClient }) => {
  await context.app.close();
  // @ts-expect-error desktop requires a target
  await launchClient({ name: 'second' });
});
