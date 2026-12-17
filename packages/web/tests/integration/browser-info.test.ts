/**
 * `context.metadata.browser` and `context.metadata.version` against real browsers: the name is
 * the engine the target drives, and the version is the one the running
 * browser reports, checked against what its own page says, for a launched
 * browser and for one attached over CDP. Firefox and WebKit run where
 * Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserName, WebEngine, WebOptions } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { driverOf, call, openHandle, startWorker, testStep, type OpenedHandle, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

/** What the page itself knows of its browser's version: the full one on Chromium, the user agent's elsewhere. */
function pageVersion(browser: Driver): Promise<string> {
  return browser.shown.evaluate(async () => {
    const data = (navigator as Navigator & {
      userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ fullVersionList: { brand: string; version: string }[] }> };
    }).userAgentData;
    if (data === undefined) return navigator.userAgent;
    const { fullVersionList } = await data.getHighEntropyValues(['fullVersionList']);
    return fullVersionList.map((entry) => `${entry.brand}/${entry.version}`).join(' ');
  });
}

let app: FixtureApp;

beforeAll(async () => {
  app = await startFixtureApp();
});

afterAll(async () => {
  await app.close();
});

/** One worker of an engine built from some options, and the handle a test runs on. */
interface Running {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly opened: OpenedHandle;
}

/** The web operations and metadata for `handle`. */
function fixtureOf(handle: AnySurface): Driver {
  return driverOf(handle, [], { action: 30_000, test: 30_000 });
}

/** Runs `body` on one handle of a worker of an engine built from `options`, then disposes the worker. */
async function withBrowser(options: Omit<WebOptions, 'app'>, body: (browser: Driver, running: Running) => Promise<void>): Promise<void> {
  const { engine, worker } = await startWorker({ app: { url: `${app.url}/` }, ...options });
  try {
    const opened = await openHandle(worker);
    try {
      await body(fixtureOf(opened.handle), { engine, worker, opened });
    } finally {
      await opened.close();
    }
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }
}

const browsers: readonly { name: BrowserName; installed: boolean; inPage: (version: string) => string }[] = [
  { name: 'chromium', installed: true, inPage: (version) => `/${version}` },
  { name: 'firefox', installed: existsSync(firefox.executablePath()), inPage: (version) => `Firefox/${version.split('.')[0]}.` },
  { name: 'webkit', installed: existsSync(webkit.executablePath()), inPage: (version) => `Version/${version}` },
];

describe.each(browsers)('browser identity in $name', ({ name, installed, inPage }) => {
  it.skipIf(!installed)('names the engine and reports the version the page itself reports', async () => {
    await withBrowser({ browser: name }, async (browser) => {
      // Before any page opens: a test skips on the browser first.
      expect(browser.metadata.browser).toBe(name);
      expect(browser.metadata.version).toMatch(/^\d+(\.\d+)+$/);
      await browser.shown.navigate('/');
      expect(await pageVersion(browser)).toContain(inPage(browser.metadata.version));
    });
  }, 60_000);

  it.skipIf(!installed)('keeps the real version when the target overrides the user agent', async () => {
    let real = '';
    await withBrowser({ browser: name }, async (browser) => { real = browser.metadata.version; });
    await withBrowser({ browser: name, userAgent: 'Custom/1.0' }, async (browser, { opened }) => {
      await browser.shown.navigate('/');
      expect(await browser.shown.evaluate(() => navigator.userAgent)).toBe('Custom/1.0');
      expect(browser.metadata.version).toBe(real);
      expect(browser.metadata.browser).toBe(name);
      await expect(opened.handle.info(call())).resolves.toEqual({ browser: `${name} ${real}`, 'user agent': 'Custom/1.0' });
    });
  }, 60_000);
});

describe('browser identity over CDP', () => {
  let chrome: RemoteChrome;

  beforeAll(async () => {
    chrome = await launchRemoteChrome();
  }, 60_000);

  afterAll(async () => {
    if (chrome !== undefined) await closeRemoteChrome(chrome);
  });

  it('reports the attached browser by what its own DevTools endpoint reports', async () => {
    const { port } = new URL(chrome.endpoint);
    const reported = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { Browser: string };
    await withBrowser({ connect: { cdpEndpoint: () => chrome.endpoint } }, async (browser) => {
      expect(browser.metadata.browser).toBe('chromium');
      expect(reported.Browser.split('/')[1]).toBe(browser.metadata.version);
    });
  }, 60_000);
});

describe('what a handle adds to context', () => {
  it('puts the browser members on context flat, names the browser in metadata', async () => {
    await withBrowser({}, async (browser, { opened }) => {
      const extension = opened.handle.extend(testStep());
      expect(extension).not.toHaveProperty('aliases');
      const members: Record<string, unknown> = { ...extension.context };
      expect(typeof members['cookies']).toBe('function');
      for (const member of ['goto', 'reload', 'back', 'forward', 'keyboard', 'mouse']) expect(members).not.toHaveProperty(member);
      expect(members).not.toHaveProperty('name');
      expect(members).not.toHaveProperty('version');
      expect({ ...extension.metadata }).toEqual({ browser: browser.metadata.browser, version: browser.metadata.version });
      expect(typeof opened.handle.screens.url).toBe('function');
      expect(typeof opened.handle.screens.title).toBe('function');
      expect(opened.handle).not.toHaveProperty('page');
    });
  }, 60_000);
});

describe('browser identity outside its handle', () => {
  it('is INVALID_STATE once the handle closed, not a stale answer', async () => {
    await withBrowser({}, async (browser, { opened }) => {
      expect(browser.metadata.version).not.toBe('');
      await opened.close();
      expect(() => browser.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => browser.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    });
  }, 60_000);

  it('stays INVALID_STATE on a fixture kept while the next handle runs, whose browser is not its own', async () => {
    await withBrowser({}, async (browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        expect(() => browser.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => browser.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(fixtureOf(next.handle).metadata.version).toMatch(/^\d+(\.\d+)+$/);
      } finally {
        await next.close();
      }
    });
  }, 60_000);

  it('is INVALID_STATE on a fixture first made after its handle closed, while the next one runs', async () => {
    await withBrowser({}, async (_browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        const late = fixtureOf(opened.handle);
        expect(() => late.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => late.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      } finally {
        await next.close();
      }
    });
  }, 60_000);
});
