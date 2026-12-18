/**
 * `screen.back()`, `screen.forward()`, and the handle's `back` in a real browser:
 * a move to an entry the tab has lands there, whatever kind of entry it is,
 * and a move with no entry to go to fails with the direction and leaves the
 * tab where it was, on Chromium also while the page navigates itself.
 * Firefox and WebKit run where Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserName } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, driverOf, call, focusOpened, openHandle, startWorker, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

const NO_PAGE_BEFORE = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go back to' };
const NO_PAGE_AFTER = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go forward to' };

const browsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

describe.each(browsers)('history moves in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let worker: AnyWorker;

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    ({ worker } = await startWorker({ browser: name }, { app: appAt(`${app.url}/`) }));
  });

  afterAll(async () => {
    // beforeAll may have failed part-way; tear down only what exists.
    try {
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      await app?.close();
    }
  });

  /** Runs `body` on a handle of its own on the worker's one browser, as the runner runs each test. */
  async function attempt(body: (browser: Driver, handle: AnySurface) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await body(driverOf(opened.handle, [], { action: 30_000, test: 30_000 }), opened.handle);
    } finally {
      await opened.close();
    }
  }

  /** Runs `script` in the page, for a page that changes its own history. */
  async function inPage(browser: Driver, script: string): Promise<void> {
    await browser.shown.evaluate(`(() => { ${script}; return null; })()`);
  }

  /**
   * Opens the app and goes back to the tab's first entry: Chromium and
   * WebKit keep the `about:blank` the engine's tab opens on as an entry
   * before the app's.
   */
  async function atFirstEntry(browser: Driver): Promise<string> {
    await browser.shown.navigate('/');
    if ((await browser.shown.evaluate(() => history.length)) > 1) await browser.shown.back();
    return browser.shown.url();
  }

  /**
   * Has the page call `replaceState` on its current entry, at the same URL,
   * on a 16 ms interval from now on. A 1 ms interval starves Firefox when the
   * machine is busy, so it loses a move or never finishes loading the page,
   * and WebKit ignores the calls past 100 in 10 seconds.
   */
  async function keepReplacingState(browser: Driver): Promise<void> {
    await inPage(browser, "setInterval(() => history.replaceState(history.state, ''), 16)");
  }

  describe('with no page to go to', () => {
    it.skipIf(!installed)('back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        const first = await atFirstEntry(browser);
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(first);
      });
    });

    it.skipIf(!installed)('screen.back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        const first = await atFirstEntry(browser);
        await expect(handle.back(operation())).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(first);
      });
    });

    it.skipIf(!installed)('forward at the end of history after goto fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('forward after pushState fails and leaves the pushed URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.shown.url()).toBe(`${app.url}/next`);
      });
    });

    it.skipIf(!installed)('back in a tab a target="_blank" link opened fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await focusOpened(handle, () => inPage(browser, "Object.assign(document.body.appendChild(document.createElement('a')), { href: '/form', target: '_blank' }).click()"));
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back in a tab window.open(url) opened fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await focusOpened(handle, () => inPage(browser, "window.open('/form')"));
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(name !== 'chromium')('on Chromium, forward fails every time while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await keepReplacingState(browser);
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(name !== 'chromium')('on Chromium, forward fails every time while the page keeps calling pushState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "let count = 0; setInterval(() => history.pushState({}, '', `/pushed-${count += 1}`), 1)");
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
      });
    });
  });

  describe('to a page the tab has', () => {
    it.skipIf(name === 'firefox' || !installed)('back from the first page a fresh tab loads goes to the about:blank it started on', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe('about:blank');
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on the previous and next document', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
        await handle.back(operation());
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on entries pushState added', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/next`);
      });
    });

    it.skipIf(!installed)('back and forward land on an entry pushState added at the same URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({ copy: true }, '', location.href)");
        await browser.shown.back();
        expect(await browser.shown.evaluate(() => history.state)).toBe(null);
        await browser.shown.forward();
        expect(await browser.shown.evaluate(() => history.state)).toEqual({ copy: true });
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on fragment entries', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "location.hash = 'section'");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/#section`);
      });
    });

    it.skipIf(!installed)('back lands on the page a redirect led to', async () => {
      await attempt(async (browser) => {
        app.redirects.set('/moved', '/form');
        await browser.shown.navigate('/moved');
        await browser.shown.navigate('/');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back to an entry whose popstate handler redirects passes and ends on the redirect', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next'); addEventListener('popstate', () => location.replace('/form'))");
        await browser.shown.back();
        await expect.poll(() => browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back and forward between entries of one document pass every time while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await keepReplacingState(browser);
        // FIXME: Firefox's Playwright can answer a move between entries of one
        // document before the entry commits while the page replaces its own,
        // as raw `page.goBack()` does, so the URL is polled. The move still
        // happens: this test is about the call not failing.
        for (let round = 0; round < 10; round += 1) {
          await browser.shown.back();
          await expect.poll(() => browser.shown.url()).toBe(`${app.url}/`);
          await browser.shown.forward();
          await expect.poll(() => browser.shown.url()).toBe(`${app.url}/next`);
        }
      });
    });

    it.skipIf(!installed)('back to another document that answers slowly passes while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.route('**/form', async (route) => {
          await setTimeout(80);
          await route.fulfill({ contentType: 'text/html', body: '<title>Slow form</title>' });
        });
        await browser.shown.navigate('/form');
        await browser.shown.navigate('/');
        await keepReplacingState(browser);
        // FIXME: Playwright ends its wait for the move at the page's own
        // `replaceState`, a navigation of the main frame, before the slow
        // document commits, on main too, so the title is polled. This test
        // is about the call not failing.
        await browser.shown.back();
        await expect.poll(() => browser.shown.title()).toBe('Slow form');
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('forward supersedes a pending slow navigation', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await browser.shown.back();
        await inPage(browser, "location.href = '/slow'");
        // Playwright reports the superseded navigation as an error even when the history move succeeds.
        if (name === 'chromium') await browser.shown.forward();
        else await expect(browser.shown.forward()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
        await expect.poll(() => browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back with a budget too small to finish fails with OPERATION_TIMEOUT', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        // Whether the tab moves later is not checked: a move sent with time
        // left lands after the timeout, as before, and no public call holds
        // Chromium's history read until the budget is spent.
        await expect(browser.shown.back({ timeout: 1 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      });
    });

    it.skipIf(!installed)('back reaches a pushState entry after an iframe navigation shifted joint history', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(
          browser,
          `return new Promise((resolve) => {
            const frame = document.createElement('iframe');
            frame.src = '/form';
            frame.addEventListener('load', () => {
              frame.addEventListener('load', () => resolve(true), { once: true });
              setTimeout(() => frame.contentWindow.location.assign('/login'), 0);
            }, { once: true });
            document.body.append(frame);
          })`,
        );
        await inPage(browser, "history.pushState(null, '', '#step-1'); history.pushState(null, '', '#step-2');");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/#step-1`);
      });
    });
  });
});
