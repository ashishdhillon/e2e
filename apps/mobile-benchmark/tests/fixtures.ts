/**
 * The suite's `test`: the one `@e2e-dev/mobile` exports, typed with the
 * engine's device members on `context`, plus the `build` fixture that puts the app on
 * the device. `expect` is `e2e`'s.
 */

import type { MobileContext } from '@e2e-dev/mobile';
import { test as base } from '@e2e-dev/mobile';
import { expect } from 'e2e';

export { expect } from 'e2e';

/** The build each platform's target runs against, when the run brings one; the config hands the same path to the engine as `app.appPath`. */
export const BUILDS: Readonly<Record<string, string | undefined>> = {
  ios: process.env.E2E_MOBILE_BENCHMARK_IOS_APP,
  android: process.env.E2E_MOBILE_BENCHMARK_ANDROID_APP,
};

/** The devices this worker has put the build on, by device id. */
const installed = new Set<string>();

/**
 * `build`: installs the platform's build on a device before the first test
 * that runs on it, and nothing when the run names none (the app is already
 * on the device). The device is the test's `context`, which a worker
 * fixture cannot reach, so this is a test fixture that installs once per
 * device, and `auto`, since no test names it: it is there for the install.
 * The engine installs nothing on its own, so this is where the suite says
 * it; the step shows in the first test's report.
 */
export const test = base.extend<{ build: undefined }>({
  build: [
    async ({ context, platform }, use) => {
      const build = BUILDS[platform];
      const { deviceId } = context.unstable_raw;
      if (build !== undefined && !installed.has(deviceId)) {
        await context.app.install(build);
        installed.add(deviceId);
      }
      await use(undefined);
    },
    { auto: true },
  ],
});

/**
 * Launches the app fresh, on its home list, and opens one scenario from it.
 * The list is two columns of compact rows with every scenario on screen
 * (`src/App.tsx`), so a scenario is one tap away and never scrolled to. A row is found by its label, "<name>. " and
 * the description: its test id is the name too, which the iOS navigation bar
 * takes as its identifier once the scenario is up. A scenario is up once its
 * row has left the tree (both platforms drop the list when a screen is
 * pushed; the home title stays on iOS as the back button's label) and its
 * own header shows the route name, on iOS in the navigation bar and on
 * Android in the toolbar; Bottom Tabs, the one route without a header, shows
 * its home tab instead. The tap gets one more try when the list swallowed it
 * or a neighbour opened, which is popped first. A sheet the scenario itself
 * presents on entry (Stripe's PaymentSheet, within the budget on a fast
 * runner) hides the header the same way; back dismisses it, and the scenario
 * is up once the header shows.
 */
export async function openScenario(
  context: MobileContext,
  name: string,
  launch: () => Promise<void> = async () => {
    await context.app.close();
    await context.app.open();
  },
): Promise<void> {
  const { screen } = context;
  await launch();
  const row = screen.getByLabel(`${name}. `, { exact: false });
  await expect(row).toBeVisible();
  const shown = name === 'Bottom Tabs' ? screen.getByTestId('home-tab-content') : screen.getByText(name);
  const opened = async (): Promise<boolean> => (await row.isHidden()) && (await shown.isVisible());
  await row.tap();
  // Ten seconds: a screen that boots a payment SDK takes a while to push on
  // a loaded CI Mac, and a pop in the middle of it leaves the list behind.
  try {
    await expect.poll(opened, { timeout: 10_000 }).toBe(true);
  } catch {
    if (await row.isHidden()) {
      await screen.back();
      await expect.poll(async () => (await row.isVisible()) || (await opened()), { timeout: 5_000 }).toBe(true);
      if (await opened()) return;
    }
    await row.tap();
    await expect.poll(opened, { timeout: 10_000 }).toBe(true);
  }
}
