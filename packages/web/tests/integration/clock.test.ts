/**
 * `context.clock` in a real browser: the page clock on the attempt's
 * context, through navigation, `app.open({ restart: true })`, `context.storage.clear()`, and tabs
 * the app opens, and the engine's own page-side waits under a paused clock.
 * Driven through the engine hooks and the context, as the attempt
 * executor drives them.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall } from '@e2e-dev/core/engine';
import { type BrowserClock, type WebEngine } from '../../src/index.ts';
import { selectorNode } from '../../src/locators.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { focusOpened, testPage, appAt, driverOf, call, openHandle, startWorker, type Driver, type AnySurface } from '../helpers/harness.ts';

const T0 = Date.parse('2024-02-02T08:00:00Z');
const HOUR = 3_600_000;

function operation(timeoutMs = 30_000): EngineCall {
  return call({ timeoutMs });
}

describe('context.clock', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Runs `body` on one handle of a fresh worker, with no page open yet. */
  async function inAttempt(
    body: (engine: WebEngine, handle: AnySurface, clock: BrowserClock, browser: Driver) => Promise<void>,
    timeoutMs = 30_000,
  ): Promise<void> {
    const { engine, worker } = await startWorker({}, { app: appAt(`${app.url}/`) });
    const opened = await openHandle(worker);
    const browser = driverOf(opened.handle, [], { action: timeoutMs, test: timeoutMs });
    try {
      await body(engine, opened.handle, browser.clock, browser);
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  }

  async function open(engine: WebEngine, handle: AnySurface): Promise<void> {
    await handle.navigate({ url: `${app.url}/clock` }, operation());
  }

  /** What the clock page shows: the instant it loaded, the page's time now, and whether its one-second timer fired. */
  async function read(handle: AnySurface): Promise<{ loaded: string; now: number; timer: string }> {
    return (await testPage(handle)).evaluate(() => ({
      loaded: document.getElementById('loaded')!.textContent!,
      now: Date.now(),
      timer: document.getElementById('timer')!.textContent!,
    }));
  }

  const iso = (ms: number) => new Date(ms).toISOString();

  it('pauses at a time, and fires a timer only as runFor reaches it, through a navigation', async () => {
    await inAttempt(async (engine, handle, clock) => {
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await open(engine, handle);
      expect(await read(handle)).toEqual({ loaded: iso(T0 + HOUR), now: T0 + HOUR, timer: 'waiting' });
      await clock.runFor(999);
      expect(await read(handle)).toMatchObject({ now: T0 + HOUR + 999, timer: 'waiting' });
      await clock.runFor('00:01');
      expect(await read(handle)).toMatchObject({ now: T0 + HOUR + 1999, timer: 'fired' });
      await open(engine, handle);
      expect(await read(handle)).toEqual({ loaded: iso(T0 + HOUR + 1999), now: T0 + HOUR + 1999, timer: 'waiting' });
    });
  });

  it('moves the wall time without firing a timer on setSystemTime, and fires it once on fastForward', async () => {
    await inAttempt(async (engine, handle, clock) => {
      await clock.install({ time: new Date(T0) });
      await clock.pauseAt(iso(T0 + HOUR));
      await open(engine, handle);
      await clock.setSystemTime(T0 + 2 * HOUR);
      expect(await read(handle)).toMatchObject({ now: T0 + 2 * HOUR, timer: 'waiting' });
      await clock.fastForward(5000);
      expect(await read(handle)).toMatchObject({ now: T0 + 2 * HOUR + 5000, timer: 'fired' });
    });
  });

  it('holds Date at a fixed time while timers keep running, and lets a paused clock resume', async () => {
    await inAttempt(async (engine, handle, clock) => {
      await clock.setFixedTime(T0);
      await open(engine, handle);
      const page = await testPage(handle);
      await expect.poll(() => page.evaluate(() => document.getElementById('timer')!.textContent), { timeout: 5_000 }).toBe('fired');
      expect(await read(handle)).toEqual({ loaded: iso(T0), now: T0, timer: 'fired' });

      await clock.pauseAt(T0 + HOUR);
      await open(engine, handle);
      await clock.resume();
      await expect.poll(() => page.evaluate(() => document.getElementById('timer')!.textContent), { timeout: 5_000 }).toBe('fired');
      expect((await read(handle)).now).toBeGreaterThan(T0 + HOUR);
    });
  });

  it('keeps the clock through app.open({ restart: true }), context.storage.clear(), and in a tab the app opens', async () => {
    await inAttempt(async (engine, handle, clock) => {
      // No time: the clock starts at the runner's now, which the replay keeps.
      const paused = Date.now() + 24 * HOUR;
      await clock.install();
      await clock.pauseAt(paused);
      await clock.runFor(500);
      const expected = { loaded: iso(paused + 500), now: paused + 500, timer: 'waiting' };
      await open(engine, handle);
      expect(await read(handle)).toEqual(expected);
      await handle.openApp({ restart: true }, operation());
      await open(engine, handle);
      expect(await read(handle)).toEqual(expected);
      await handle.reset(operation());
      await open(engine, handle);
      expect(await read(handle)).toEqual(expected);

      const opener = await testPage(handle);
      await focusOpened(handle, () => opener.evaluate(() => { window.open('/clock'); }));
      const popup = await testPage(handle);
      expect(await popup.evaluate(() => Date.now())).toBe(paused + 500);
    });
  });

  it('reaches a page already open and its frames, and keeps its place among init scripts through context.storage.clear()', async () => {
    await inAttempt(async (engine, handle, clock, browser) => {
      // Before the clock: this script reads the native Date. After it: the clock's.
      await browser.addInitScript(() => { Reflect.set(window, 'before', Date.now()); });
      await open(engine, handle);
      const page = await testPage(handle);
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<p>framed</p>';
        document.body.append(frame);
        return new Promise((resolve) => { frame.addEventListener('load', resolve, { once: true }); });
      });
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await browser.addInitScript(() => { Reflect.set(window, 'after', Date.now()); });
      expect((await read(handle)).now).toBe(T0 + HOUR);
      expect(await page.evaluate(() => (window.frames[0] as Window & typeof globalThis).Date.now())).toBe(T0 + HOUR);

      // A reset closes the page, so each read takes the current one.
      const scripts = async () => (await testPage(handle)).evaluate(() => ({ before: Reflect.get(window, 'before') as number, after: Reflect.get(window, 'after') as number }));
      for (const replace of [false, true]) {
        if (replace) await handle.reset(operation());
        await open(engine, handle);
        const { before, after } = await scripts();
        expect(Math.abs(before - Date.now())).toBeLessThan(HOUR);
        expect(after).toBe(T0 + HOUR);
      }
    });
  });

  it('scrolls, observes, and reads the viewport while the page clock is paused', async () => {
    // A wait on the page's own timers would hold a step until this budget ends.
    await inAttempt(async (engine, handle, clock) => {
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await open(engine, handle);
      const op = operation(5_000);
      const snapshot = await handle.observe({}, op);
      await handle.perform(snapshot.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op);
      expect(await (await testPage(handle)).evaluate(() => window.scrollY)).toBeGreaterThan(0);
      const [footer] = await handle.locate(selectorNode('#footer'), op);
      // The engine's own reads queue nothing in the page's clock: a pending timer would change its requestIdleCallback.
      const timers = async () => (await testPage(handle)).evaluate(() => (Reflect.get(window, '__pwClock') as { controller: { countTimers(): number } }).controller.countTimers());
      const before = await timers();
      expect(await handle.measureViewportIntersection(footer!.ref, op)).toEqual({ intersects: false, ratio: 0 });
      expect(await timers()).toBe(before);
      expect(await read(handle)).toMatchObject({ now: T0 + HOUR, timer: 'waiting' });
    }, 5_000);
  });

  it('refuses an argument Playwright would misread or reject, changing nothing', async () => {
    await inAttempt(async (engine, handle, clock) => {
      const refused = (message: string) => expect.objectContaining({ code: 'INVALID_ARGUMENT', message });
      await expect(clock.install('2024-02-02' as unknown as { time: number })).rejects.toThrow(refused('context.clock.install options must be a plain object'));
      await expect(clock.install({ time: T0, at: 1 } as unknown as { time: number })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(clock.pauseAt('')).rejects.toThrow(refused('context.clock.pauseAt takes epoch milliseconds, a date string, or a valid Date, got ""'));
      await expect(clock.setFixedTime(new Date(Number.NaN))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(clock.setSystemTime('soon')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(clock.runFor(-1)).rejects.toThrow(refused("context.clock.runFor takes milliseconds of zero or more, or 'ss', 'mm:ss', or 'hh:mm:ss', got -1"));
      await expect(clock.fastForward('01:60')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(clock.runFor('1:2:3:4')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await open(engine, handle);
      expect((await read(handle)).timer).toBe('waiting');
      expect(Math.abs((await read(handle)).now - Date.now())).toBeLessThan(HOUR);

      // Back in time is the test's argument too, though only the page knows its clock.
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await expect(clock.pauseAt(T0)).rejects.toThrow(refused("context.clock.pauseAt: the time is before the clock's current time"));
    });
  });

  it('keeps a failed or refused call\'s effect the same in the page, the next document, and after context.storage.clear()', async () => {
    await inAttempt(async (engine, handle, clock) => {
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await open(engine, handle);
      await (await testPage(handle)).evaluate(() => { setTimeout(() => { throw new Error('boom'); }, 10); });
      // The engine logs a call for the next document before it runs it, so a failed one counts there too.
      await expect(clock.runFor(100)).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
      // A refused one must not reach that log.
      await expect(clock.pauseAt(T0)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect((await read(handle)).now).toBe(T0 + HOUR + 100);
      await open(engine, handle);
      expect((await read(handle)).now).toBe(T0 + HOUR + 100);
      await handle.reset(operation());
      await open(engine, handle);
      expect((await read(handle)).now).toBe(T0 + HOUR + 100);
    });
  });

  it('fails a call whose page timer throws as the page\'s, and bounds a timer loop that never ends', async () => {
    await inAttempt(async (engine, handle, clock) => {
      await clock.install({ time: T0 });
      await clock.pauseAt(T0 + HOUR);
      await open(engine, handle);
      const page = await testPage(handle);
      await page.evaluate(() => { setTimeout(() => { throw new Error('boom'); }, 10); });
      await expect(clock.runFor(100)).rejects.toThrow(expect.objectContaining({ code: 'EVALUATE_FAILED', message: 'context.clock.runFor: a page timer threw: Error: boom' }));

      await page.evaluate(() => { setInterval(() => undefined, 1); });
      await expect(clock.runFor(10 * HOUR)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    }, 2_000);
  });
});
