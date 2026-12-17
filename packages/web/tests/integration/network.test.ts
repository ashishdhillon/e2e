/**
 * `context.setNetwork` in a real browser: offline fails the page's requests
 * and navigations the way a lost connection does, reaches the page's service
 * worker, so a cached document still loads, and holds for the rest of the
 * handle, through `app.open({ restart: true })` and `context.storage.clear()`, until the test
 * goes back online. The next handle starts online. Driven through the engine
 * and the context, as core drives them.
 * Firefox and WebKit run where Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BrowserName } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { testPage, appAt, driverOf, call, openHandle, startWorker, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

const browsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

describe.each(browsers)('context.setNetwork in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let worker: AnyWorker;
  let handle: AnySurface;

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    ({ worker } = await startWorker({ browser: name }, { app: appAt(`${app.url}/`) }));
  });

  afterAll(async () => {
    if (!installed) return;
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    await app.close();
  });

  /** Runs `body` on a handle of its own on the worker's one browser, as the runner runs each test. */
  async function attempt(body: (browser: Driver) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    handle = opened.handle;
    try {
      await body(driverOf(handle, [], { action: 30_000, test: 30_000 }));
    } finally {
      await opened.close();
    }
  }

  /**
   * What the open page sees of the network: `navigator.onLine`, and whether a
   * request to the app is answered. The request skips the HTTP cache, which
   * answers offline in some browsers.
   */
  async function reading(): Promise<{ onLine: boolean; answered: boolean }> {
    return (await testPage(handle)).evaluate(async () => ({
      onLine: navigator.onLine,
      answered: await fetch('/form', { cache: 'no-store' }).then((response) => response.ok, () => false),
    }));
  }

  const ONLINE = { onLine: true, answered: true };
  const OFFLINE = { onLine: false, answered: false };

  it.skipIf(!installed)('fails requests and navigations offline, on the open page at once, and restores them online', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
      const page = await testPage(handle);
      await page.evaluate(() => {
        const heard: string[] = [];
        Object.assign(window, { heard });
        for (const type of ['offline', 'online']) addEventListener(type, () => { heard.push(type); });
      });
      await browser.setNetwork('offline');
      expect(await reading()).toEqual(OFFLINE);
      expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual(['offline']);
      // Whether a route still fulfills a request offline is the browser's own: Firefox fails it.
      await browser.route('**/mocked', (route) => route.fulfill({ body: 'mocked' }));
      const mocked = await page.evaluate(() => fetch('/mocked').then((response) => response.text(), () => 'failed'));
      expect(mocked).toBe(name === 'firefox' ? 'failed' : 'mocked');
      await expect(browser.shown.navigate('/form')).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining("navigation failed: the browser is offline (context.setNetwork('offline'))"),
      });
      await browser.setNetwork('online');
      await browser.shown.navigate('/form');
      expect(await browser.shown.title()).toBe('Fixture Form');
      expect(await reading()).toEqual(ONLINE);
    });
  });

  it.skipIf(!installed)('leaves the HTTP cache to the browser: Chromium answers from a fresh entry, Firefox from any, WebKit from none', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      const page = await testPage(handle);
      const answered = (url: string) => page.evaluate((target) => fetch(target).then((response) => response.ok, () => false), url);
      expect(await answered('/fresh')).toBe(true);
      await browser.setNetwork('offline');
      expect({ fresh: await answered('/fresh'), stored: await answered('/') }).toEqual({
        fresh: name !== 'webkit',
        stored: name === 'firefox',
      });
    });
  });

  it.skipIf(!installed)('leaves a connection that is already open alone: an event stream keeps delivering', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      const page = await testPage(handle);
      await page.evaluate(() => new Promise<void>((resolve) => {
        const ticks = { count: 0 };
        Object.assign(window, { ticks });
        new EventSource('/events').addEventListener('message', () => { ticks.count += 1; resolve(); });
      }));
      await browser.setNetwork('offline');
      const before = await page.evaluate(() => (window as unknown as { ticks: { count: number } }).ticks.count);
      await expect.poll(() => page.evaluate(() => (window as unknown as { ticks: { count: number } }).ticks.count)).toBeGreaterThan(before + 2);
      expect(await reading()).toEqual(OFFLINE);
    });
  });

  it.skipIf(!installed)('loads a document its service worker cached, where the worker\'s own request fails too', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/pwa');
      await (await testPage(handle)).evaluate(() => (window as unknown as { controlled: Promise<boolean> }).controlled);
      await browser.setNetwork('offline');
      await browser.shown.reload();
      expect(await browser.shown.title()).toBe('Fixture PWA');
      expect(await reading()).toEqual(OFFLINE);
    });
  });

  it.skipIf(!installed)('holds through a restart, a context reset, and on a tab opened after, for the rest of the handle', async () => {
    await attempt(async (browser) => {
      // Before the first page: the page that opens next is offline from its first request.
      await browser.setNetwork('offline');
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect(handle.openApp({ restart: true }, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await handle.reset(operation());
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await browser.shown.navigate('about:blank');
      await handle.screens.focus(await handle.screens.open!(operation()), operation());
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await browser.setNetwork('online');
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
      await browser.setNetwork('offline');
    });
    // The handle above closed offline; the next one starts online.
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
    });
  });

  it.skipIf(!installed)('refuses a state other than online and offline, changing nothing', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      for (const state of ['slow-3g', true, undefined]) {
        await expect(browser.setNetwork(state as 'offline')).rejects.toThrow(expect.objectContaining({
          code: 'INVALID_ARGUMENT',
          message: `context.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`,
        }));
      }
      expect(await reading()).toEqual(ONLINE);
    });
  });
});
