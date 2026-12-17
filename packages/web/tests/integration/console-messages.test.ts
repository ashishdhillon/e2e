/**
 * Tests the console messages and uncaught errors the web engine reports to
 * core as `console` and `pageError` events in a real browser, which
 * `app.logs`, `app.errors`, and each screen's `logs` and `errors` read.
 *
 * Each event has its level, its text, where it was logged from (1-based),
 * the parts of an error, and the tab it came from, frames and dedicated
 * workers included. On a persistent browser's first tab, events from
 * before the handle opened are not reported. Firefox and WebKit run where
 * Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Page } from 'playwright-core';
import type { EngineCall, EngineEvent } from '@e2e-dev/core/engine';
import type { BrowserName, WebOptions } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { call, driverOf, openHandle, startWorker, type Driver, type AnySurface, chromiumOf } from '../helpers/harness.ts';

type LogEvent = Extract<EngineEvent, { type: 'console' | 'pageError' }>;

const TIMEOUTS = { action: 30_000, assertion: 5_000, test: 30_000 };

/** A call on the tab shown. */
function operation(): EngineCall {
  return call({ timeoutMs: 30_000 });
}

const extraBrowsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

/** The console messages and uncaught errors among what a handle reported. */
function logsOf(events: readonly EngineEvent[]): LogEvent[] {
  return events.filter((event): event is LogEvent => event.type === 'console' || event.type === 'pageError');
}

/** The console messages among `entries`. */
function consoleOf(entries: readonly LogEvent[]): Extract<LogEvent, { type: 'console' }>[] {
  return entries.filter((entry): entry is Extract<LogEvent, { type: 'console' }> => entry.type === 'console');
}

/** The uncaught errors among `entries`. */
function errorsOf(entries: readonly LogEvent[]): Extract<LogEvent, { type: 'pageError' }>[] {
  return entries.filter((entry): entry is Extract<LogEvent, { type: 'pageError' }> => entry.type === 'pageError');
}

/** The text of each console message among `entries`, sorted. */
function texts(entries: readonly LogEvent[]): string[] {
  return consoleOf(entries).map((entry) => entry.text).toSorted();
}

/** The message of each uncaught error among `entries`, sorted. */
function messages(entries: readonly LogEvent[]): string[] {
  return errorsOf(entries).map((entry) => entry.error?.message ?? '').toSorted();
}

describe('console messages and uncaught errors', () => {
  let app: FixtureApp;
  let handle: AnySurface | undefined;
  let screen: Driver['shown'];
  let remote: RemoteChrome | undefined;
  let events: EngineEvent[] = [];
  /** The console messages and errors the open handle reported so far. */
  const entries = (): LogEvent[] => logsOf(events);

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Starts a worker of `web(options)`, opens a handle that keeps what it reports in `events`, and gets its screen. */
  async function start(options: Omit<WebOptions, 'app'> = {}): Promise<AnySurface> {
    const { worker } = await startWorker({ app: { url: app.url }, ...options });
    const opened = await openHandle(worker);
    handle = opened.handle;
    events = opened.events;
    screen = driverOf(opened.handle, [], TIMEOUTS).shown;
    return opened.handle;
  }

  /** Opens `url` on the screen `id` names, as `screen.navigate()` there does. */
  function navigateOn(opened: AnySurface, id: string, url: string): Promise<void> {
    return opened.navigate({ url }, { ...operation(), screenId: id });
  }

  /** Opens a handle on a remote Chrome whose own tab first ran `prepare`. */
  async function startPersistent(prepare: (tab: Page) => Promise<void>, options: Omit<WebOptions, 'app'> = {}): Promise<AnySurface> {
    const chrome = await launchRemoteChrome();
    remote = chrome;
    const host = await chromium.connectOverCDP(chrome.endpoint);
    await prepare(host.contexts()[0]!.pages()[0]!);
    await host.close();
    return await start({ ...options, connect: { cdpEndpoint: () => chrome.endpoint, reconnectEndpoint: () => chrome.endpoint } });
  }

  afterEach(async () => {
    const opened = handle;
    const chrome = remote;
    handle = undefined;
    remote = undefined;
    try {
      await opened?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    }
  });

  it('declares logs and errors', async () => {
    const started = await start();

    expect(started.logs).toBe(true);
    expect(started.errors).toBe(true);
  });

  it('reports each console message with its level, its text, and where it was logged from', async () => {
    const started = await start();
    await screen.navigate('/console');
    const { primaryId } = await started.screens.list(operation());
    const at = (line: number) => ({ url: `${app.url}/console`, line, column: 9 });

    await expect.poll(() => consoleOf(entries())).toHaveLength(7);
    expect(consoleOf(entries())).toEqual([
      { type: 'console', level: 'info', text: 'ready', screenId: primaryId, firstScreen: true, location: at(5) },
      { type: 'console', level: 'info', text: 'note', screenId: primaryId, firstScreen: true, location: at(6) },
      { type: 'console', level: 'warning', text: 'slow', screenId: primaryId, firstScreen: true, location: at(7) },
      { type: 'console', level: 'error', text: 'broken 42', screenId: primaryId, firstScreen: true, location: at(8) },
      { type: 'console', level: 'debug', text: 'details', screenId: primaryId, firstScreen: true, location: at(9) },
      { type: 'console', level: 'error', text: 'checked', screenId: primaryId, firstScreen: true, location: at(10) },
      { type: 'console', level: 'info', text: '[row]', screenId: primaryId, firstScreen: true, location: at(11) },
    ]);
  });

  it('reports thrown errors and unhandled rejections with their name, message, and stack', async () => {
    const started = await start();
    await screen.navigate('/page-errors');
    const { primaryId } = await started.screens.list(operation());

    await expect.poll(() => messages(entries())).toEqual(['rejected', 'thrown']);
    for (const entry of errorsOf(entries())) {
      const name = entry.error?.message === 'thrown' ? 'TypeError' : 'Error';
      expect(entry).toEqual({ type: 'pageError', screenId: primaryId, firstScreen: true, error: expect.anything() });
      expect(entry.error).toEqual({ name, message: entry.error?.message, stack: expect.stringContaining(`${name}: ${entry.error?.message}`) });
    }
  });

  it('reports thrown and rejected non-Error values as their whole text, with an empty stack in Chromium', async () => {
    await start();
    await screen.navigate('/thrown-values');

    await expect.poll(() => messages(entries())).toEqual(['7', ':ready', 'Request failed: 500', 'UI:', 'plain', 'token:hunter2']);
    expect(errorsOf(entries()).map((entry) => entry.error)).toEqual(expect.arrayContaining([
      { name: '', message: 'Request failed: 500', stack: '' },
      { name: '', message: '7', stack: '' },
      { name: '', message: 'plain', stack: '' },
      { name: '', message: 'token:hunter2', stack: '' },
      { name: '', message: ':ready', stack: '' },
      { name: '', message: 'UI:', stack: '' },
    ]));
  });

  it('reports an Error with no stack frames in Chromium at once', async () => {
    await start();
    await screen.navigate('/');
    await screen.evaluate(() => {
      setTimeout(() => {
        Error.stackTraceLimit = 0;
        throw new SyntaxError('no frames');
      });
      return null;
    });

    await expect.poll(() => errorsOf(entries()).map((entry) => entry.error), { timeout: 500 }).toEqual([{ name: 'SyntaxError', message: 'no frames', stack: '' }]);
  });

  it('reports the values a worker throws and rejects with in Chromium at once', async () => {
    await start();
    await screen.navigate('/worker-throws');

    await expect.poll(() => errorsOf(entries()).map((entry) => entry.error), { timeout: 500 }).toEqual(expect.arrayContaining([
      { name: '', message: 'plain', stack: '' },
      { name: '', message: 'Object', stack: '' },
    ]));
  });

  it('reports the values a frame in another process throws without splitting strings', async () => {
    // The remote Chrome puts each site in its own process, where the Chromium Playwright launches here does not.
    await startPersistent(async () => undefined);
    await screen.navigate('/');
    const burst = `${app.url.replace('127.0.0.1', 'localhost')}/thrown-burst`;
    await screen.evaluate((src) => {
      const frame = document.createElement('iframe');
      frame.src = src;
      document.body.append(frame);
      return null;
    }, burst);

    await expect.poll(() => errorsOf(entries()), { timeout: 500 }).toHaveLength(101);
    expect(errorsOf(entries())[1]?.error).toEqual({ name: '', message: 'burst:1', stack: '' });
  });


  it('reports an empty rejection with a line of its own and an app\'s own "Failed to load resource" message', async () => {
    await start();
    await screen.navigate('/');
    await screen.evaluate(() => {
      console.error('Failed to load resource: invoice');
      setTimeout(() => { void Promise.reject(''); });
      return null;
    });

    await expect.poll(() => errorsOf(entries())).toHaveLength(1);
    expect(errorsOf(entries())[0]).toMatchObject({ error: { name: '', message: '', stack: '' } });
    expect(texts(entries())).toEqual(['Failed to load resource: invoice']);
  });

  it('names the screen of the entries a page logs before it joins the tabs', async () => {
    const started = await start({ initScripts: ['console.log(`init ${location.protocol}`)'] });
    await screen.navigate('/');
    const { primaryId } = await started.screens.list(operation());
    await screen.evaluate(() => {
      window.open('/console', '_blank');
      return null;
    });

    await expect.poll(async () => (await started.screens.list(operation())).screens.length).toBe(2);
    const second = (await started.screens.list(operation())).screens[1]!;
    const from = (id: string) => entries().filter((entry) => entry.screenId === id);
    await expect.poll(() => texts(from(second.id))).toEqual(expect.arrayContaining(['[row]', 'broken 42', 'checked', 'details', 'note', 'ready', 'slow']));
    expect(texts(from(primaryId!))).toEqual(['init about:', 'init http:']);
    expect(from(primaryId!).every((entry) => entry.firstScreen === true)).toBe(true);
    expect(entries().filter((entry) => entry.screenId === undefined)).toEqual([]);
  });

  it('reports the messages and errors of the tab\'s frames and dedicated workers as the tab\'s', async () => {
    const started = await start();
    await screen.navigate('/nested-console');
    const { primaryId } = await started.screens.list(operation());

    await expect.poll(() => texts(entries())).toEqual(['from frame', 'from worker']);
    await expect.poll(() => messages(entries())).toEqual(['frame error', 'worker error']);
    expect(entries().map((entry) => [entry.screenId, entry.firstScreen])).toEqual(entries().map(() => [primaryId, true]));
  });

  it('names a background tab as the screen of its entries, never as the first', async () => {
    const started = await start();
    await screen.navigate('/');
    const { primaryId } = await started.screens.list(operation());
    const second = await started.screens.open!(operation());

    await navigateOn(started, second.id, '/console');
    await navigateOn(started, second.id, '/page-errors');
    await screen.navigate('/nested-console');

    await expect.poll(() => entries()).toHaveLength(13);
    const from = (id: string) => entries().filter((entry) => entry.screenId === id);
    expect(texts(from(second.id))).toEqual(['[row]', 'broken 42', 'checked', 'details', 'note', 'ready', 'slow']);
    expect(messages(from(second.id))).toEqual(['rejected', 'thrown']);
    expect(from(second.id).some((entry) => entry.firstScreen !== undefined)).toBe(false);
    expect(texts(from(primaryId!))).toEqual(['from frame', 'from worker']);
    expect(from(primaryId!).every((entry) => entry.firstScreen === true)).toBe(true);
    expect((await started.screens.list(operation())).activeId).toBe(primaryId);
  });

  it('reports nothing from before the attempt on a persistent browser while reporting init script entries', async () => {
    await startPersistent(async (tab) => {
      await tab.goto(`${app.url}/page-errors`);
      await tab.evaluate(() => console.log('before the attempt'));
      await expect.poll(() => tab.pageErrors({ filter: 'all' })).toHaveLength(2);
    }, { initScripts: ["if (location.protocol === 'http:') { console.log('from init script'); throw new Error('from init script'); }"] });
    await screen.navigate('/');
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after', 'from init script']);
    expect(messages(entries())).toEqual(['from init script']);
  });

  it('reports nothing the persistent tab\'s document logs or throws until it leaves', async () => {
    await startPersistent(async (tab) => {
      await tab.goto(`${app.url}/console-ticks`);
      await expect.poll(() => tab.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    });
    await screen.navigate('/');
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after']);
    expect(messages(entries())).toEqual([]);
  });

  /** Includes pages that belong to another CDP client. */
  async function paths(): Promise<string[]> {
    const { root } = chromiumOf(handle!).cookieJar();
    const { targetInfos } = await root.send('Target.getTargets');
    return targetInfos.filter((info) => info.type === 'page').map((info) => new URL(info.url).pathname).toSorted();
  }

  it('reports nothing from another tab the persistent browser had open, across a reconnect too', async () => {
    // Both tabs tick, since the browser does not say which of them it lists first, the one the attempt takes.
    await startPersistent(async (tab) => {
      const other = await tab.context().newPage();
      for (const each of [tab, other]) {
        await each.goto(`${app.url}/console-ticks`);
        await expect.poll(() => each.pageErrors({ filter: 'all' })).not.toHaveLength(0);
      }
    });
    await screen.navigate('/');
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });
    await expect.poll(() => texts(entries())).toEqual(['after']);

    chromiumOf(handle!).target(undefined).page.connection.close();
    await screen.evaluate(() => {
      console.log('reconnected');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after', 'reconnected']);
    expect(messages(entries())).toEqual([]);
    expect(await paths()).toEqual(['/', '/console-ticks']);
  });

  it('reports nothing from a tab another client opens in the persistent browser during the attempt', async () => {
    await startPersistent(async () => undefined);
    await screen.navigate('/');
    const host = await chromium.connectOverCDP(remote!.endpoint);
    try {
      const other = await host.contexts()[0]!.newPage();
      await other.goto(`${app.url}/console-ticks`);
      await expect.poll(() => other.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    } finally {
      await host.close();
    }
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after']);
    expect(messages(entries())).toEqual([]);
  });

  it('opens a new tab, and reports what it logs, when the persistent browser\'s own tab closed and another client opened one', async () => {
    await startPersistent(async () => undefined);
    const host = await chromium.connectOverCDP(remote!.endpoint);
    try {
      const context = host.contexts()[0]!;
      const [own] = context.pages();
      const other = await context.newPage();
      await other.goto(`${app.url}/console-ticks`);
      await own!.close();
      await expect.poll(() => other.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    } finally {
      await host.close();
    }
    await expect.poll(paths).toHaveLength(1);
    await screen.navigate('/');
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after']);
    expect(messages(entries())).toEqual([]);
    expect(await paths()).toEqual(['/', '/console-ticks']);
  });

  it('reports nothing from a tab another client opens in the persistent browser while the connection is down', async () => {
    await startPersistent(async () => undefined);
    await screen.navigate('/');
    chromiumOf(handle!).target(undefined).page.connection.close();
    const host = await chromium.connectOverCDP(remote!.endpoint);
    try {
      const other = await host.contexts()[0]!.newPage();
      await other.goto(`${app.url}/console-ticks`);
      await expect.poll(() => other.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    } finally {
      await host.close();
    }
    await screen.evaluate(() => {
      console.log('reconnected');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['reconnected']);
    expect(messages(entries())).toEqual([]);
  });

  it('reports nothing from a tab that a tab of another client opens in the persistent browser', async () => {
    await startPersistent(async () => undefined);
    await screen.navigate('/');
    const host = await chromium.connectOverCDP(remote!.endpoint);
    try {
      const context = host.contexts()[0]!;
      const other = await context.newPage();
      await other.goto(`${app.url}/`);
      const [popup] = await Promise.all([
        context.waitForEvent('page'),
        other.evaluate((url) => { window.open(url); }, `${app.url}/console-ticks`),
      ]);
      await expect.poll(() => popup.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    } finally {
      await host.close();
    }
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after']);
    expect(messages(entries())).toEqual([]);
  });

  it('names the tab\'s screen on every entry it logs while the engine reconnects', async () => {
    await startPersistent(async () => undefined);
    await screen.navigate('/console-ticks');
    const { primaryId } = await handle!.screens.list(operation());
    await expect.poll(() => entries().length).toBeGreaterThan(0);

    chromiumOf(handle!).target(undefined).page.connection.close();
    const reconnected = entries().length;
    await screen.evaluate(() => null);

    await expect.poll(() => entries().length).toBeGreaterThan(reconnected + 10);
    expect(entries().filter((entry) => entry.screenId !== primaryId || entry.firstScreen !== true)).toEqual([]);
  });
});

describe.each(extraBrowsers)('console messages and uncaught errors in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let handle: AnySurface;
  let screen: Driver['shown'];
  let events: EngineEvent[];

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    const { worker } = await startWorker({ app: { url: app.url }, browser: name });
    ({ handle, events } = await openHandle(worker));
    screen = driverOf(handle, [], TIMEOUTS).shown;
  });

  afterAll(async () => {
    if (!installed) return;
    try {
      await handle.worker.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      await app.close();
    }
  });

  it.skipIf(!installed)('reports each console message with its level and location, and each thrown error and rejection', async () => {
    await screen.navigate('/console');
    await screen.navigate('/page-errors');
    const { primaryId } = await handle.screens.list(operation());
    const entries = (): LogEvent[] => logsOf(events);

    await expect.poll(() => errorsOf(entries())).toHaveLength(2);
    expect(consoleOf(entries()).map((entry) => [entry.level, entry.text])).toEqual(expect.arrayContaining([
      ['info', 'ready'],
      ['warning', 'slow'],
      ['error', 'broken 42'],
      ['debug', 'details'],
    ]));
    expect(consoleOf(entries()).find((entry) => entry.text === 'ready')?.location).toMatchObject({ url: `${app.url}/console`, line: 5 });
    expect(errorsOf(entries()).map((entry) => [entry.error?.name, entry.error?.message]).toSorted()).toEqual(name === 'webkit'
      ? [['TypeError', 'thrown'], ['Unhandled Promise Rejection', 'Error: rejected']]
      : [['Error', 'rejected'], ['TypeError', 'thrown']]);
    expect(entries().every((entry) => entry.screenId === primaryId && entry.firstScreen === true)).toBe(true);
  });

  it.skipIf(!installed)('reports a thrown string with a colon as its whole text', async () => {
    await screen.navigate('/thrown-values');

    await expect.poll(() => messages(logsOf(events))).toContain('token:hunter2');
  });
});
