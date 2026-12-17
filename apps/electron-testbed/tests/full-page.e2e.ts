import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';

/** Where `toHaveScreenshot` in this file reads its stored screenshots. */
const SNAPSHOTS = path.join(import.meta.dirname, 'full-page.e2e.ts-snapshots');

/** The stored screenshot's name, of this run alone: a run beside this one stores its own reference. */
const NAME = `scrolled-masks-${randomUUID()}`;

/** Where `toHaveScreenshot(NAME)` reads its stored screenshot on the `electron` target. */
const STORED = path.join(SNAPSHOTS, `${NAME}-electron-${process.platform}.png`);

/**
 * A page taller than the window, with an element near its top and one far
 * below the window, in `near` and `far` colours. With `scrolled`, the page
 * scrolls 600 pixels down once it loads.
 */
function page({ title, near, far, scrolled }: { readonly title: string; readonly near: string; readonly far: string; readonly scrolled: boolean }): string {
  return `data:text/html,${encodeURIComponent(`<title>${title}</title><body style="margin: 0; background: white"${scrolled ? ' onload="scrollTo(0, 600)"' : ''}>
  <div style="height: 100px"></div>
  <div data-testid="near" style="margin-left: 20px; width: 120px; height: 40px; background: ${near}"></div>
  <div style="height: 1200px"></div>
  <div data-testid="far" style="margin-left: 60px; width: 120px; height: 40px; background: ${far}"></div>
  <div style="height: 600px"></div>
</body>`)}`;
}

// The folder stays: a run beside this one may still have its own screenshot in it. Git ignores it.
test.afterEach(() => {
  rmSync(STORED, { force: true });
});

test('paints masks at their elements\' positions on a scrolled page during a whole-page comparison', async ({ app, screen }) => {
  // One image pixel per CSS pixel, so the screenshot stored here has the size of the one the comparison takes.
  await app.open({ launchArguments: ['--force-device-scale-factor=1'] });
  const load = (url: string) => app.evaluate(({ BrowserWindow }, address) => BrowserWindow.getAllWindows()[0]?.loadURL(address), url);

  // The reference is the same page with each element in the mask's colour, at its top.
  await load(page({ title: 'Reference', near: '#ff00ff', far: '#ff00ff', scrolled: false }));
  await expect(screen).toHaveTitle('Reference');

  mkdirSync(SNAPSHOTS, { recursive: true });
  copyFileSync(await screen.screenshot({ fullPage: true }), STORED);

  await load(page({ title: 'Scrolled', near: 'rgb(0, 0, 255)', far: 'rgb(0, 128, 0)', scrolled: true }));
  await expect(screen).toHaveTitle('Scrolled');
  await expect(screen.getByTestId('near')).not.toBeInViewport();

  // Scrolled, each element's box is 600 pixels above its place in the page: a mask placed by that box alone misses.
  await expect(screen).toHaveScreenshot(NAME, {
    fullPage: true,
    mask: [screen.getByTestId('near'), screen.getByTestId('far')],
  });
  await expect(screen.getByTestId('near')).not.toBeInViewport();
});
