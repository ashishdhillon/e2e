/** Real CDP transport drops preserve only the dedicated persistent context, never a replacement. */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { FIRST_SCREEN, type EngineCall, type EngineEvent } from '@e2e-dev/core/engine';
import { web, type WebConnectOptions, type WebEngine, type WebOptions } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { decodePng } from '../helpers/png.ts';
import { appAt, driverOf, call, openHandle, startWorker, testStep, type Driver, type AnySurface, chromiumOf, testPage, drive, focusOpened } from '../helpers/harness.ts';

/** One operation's budget, independent of model calls or the runner's test timeout. */
function operation(timeoutMs = 10_000, signal = new AbortController().signal): EngineCall {
  return call({ timeoutMs, signal });
}

/** Cleanup owns transports; the test host owns terminating Chrome. */
function cleanup() {
  return { signal: AbortSignal.timeout(10_000) };
}

const heading = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } } as const;

/** A context on a host-provisioned browser, and the engine that drives it. */
interface Started {
  readonly engine: WebEngine;
  readonly handle: AnySurface;
  /** Every event the handle reported but `error`, in order. */
  readonly events: EngineEvent[];
}

describe('CDP session recovery', () => {
  let app: FixtureApp;
  const activeHandles = new Set<AnySurface>();
  const activeHosts = new Set<RemoteChrome>();

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(async () => {
    await Promise.all([...activeHandles].map((handle) => handle.worker.dispose(cleanup())));
    await Promise.all([...activeHosts].map(closeRemoteChrome));
    activeHandles.clear();
    activeHosts.clear();
  });

  /** Registers the host before the context opens, so a failed setup cannot leak Chrome. */
  async function host(extraArgs: readonly string[] = []): Promise<RemoteChrome> {
    const remote = await launchRemoteChrome(extraArgs);
    activeHosts.add(remote);
    return remote;
  }

  /** The browser with the same operation budget as its caller. */
  function fixtureOf(handle: AnySurface, timeoutMs = 10_000): Driver {
    return driverOf(handle, [], { action: timeoutMs, assertion: timeoutMs, test: timeoutMs });
  }

  /** The transport for the current binding, before or after a reconnect. */
  const connectionOf = (handle: AnySurface) => chromiumOf(handle).target(undefined).page.connection;

  /** Starts a worker against a host-provisioned browser and opens one context on the app's login page. */
  async function start(connect: WebConnectOptions, options: Omit<WebOptions, 'connect'> = {}): Promise<Started> {
    const { engine, worker } = await startWorker(web({ ...options, connect }), { app: appAt(app.url) });
    let handle: AnySurface;
    let events: EngineEvent[];
    try {
      ({ handle, events } = await openHandle(worker));
    } catch (cause) {
      await worker.dispose(cleanup());
      throw cause;
    }
    activeHandles.add(handle);
    await handle.navigate({ url: `${app.url}/login` }, operation());
    return { engine, handle, events };
  }

  it('keeps the exact page, document state, storage, viewport, routes, and dialog handlers', async () => {
    const remote = await host();
    let provisioned = 0;
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => { provisioned += 1; return remote.endpoint; },
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    try {
      const original = await testPage(handle);
      const originalTarget = chromiumOf(handle).target(undefined).page;
      await fixtureOf(handle).setViewport({ width: 800, height: 600 });
      await original.evaluate(() => {
        sessionStorage.setItem('attempt', 'kept');
        localStorage.setItem('login', 'kept');
        document.cookie = 'session=kept';
        (document.querySelector('input[name=user]') as HTMLInputElement).value = 'unsaved';
      });
      const stale = (await handle.locate(heading, operation()))[0]!;
      const observation = await handle.observe({}, operation());
      // Another tab at the same URL makes URL-based selection ambiguous.
      const { id } = await handle.screens.open!(operation());
      await handle.navigate({ url: original.url() }, call({ screenId: id }));
      await drive(handle, testStep([], {}, id)).shown.evaluate(() => { document.querySelector('h1')!.textContent = 'Wrong tab'; return null; });

      const fixture = fixtureOf(handle);
      await fixture.route('**/kept-route', (route) => route.fulfill({ body: 'route kept' }));
      await fixture.onDialog('accept');
      connectionOf(handle).close();

      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      const recovered = await testPage(handle);
      const replacement = chromiumOf(handle).target(undefined).page;
      expect(replacement).not.toBe(originalTarget);
      expect(replacement.targetId).toBe(originalTarget.targetId);
      expect(await recovered.evaluate(() => document.querySelector<HTMLInputElement>('input[name=user]')!.value)).toBe('unsaved');
      expect(await recovered.evaluate(() => [sessionStorage.getItem('attempt'), localStorage.getItem('login'), document.cookie]))
        .toEqual(['kept', 'kept', 'session=kept']);
      expect(await recovered.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 800, height: 600 });
      expect(await recovered.evaluate(async () => (await fetch('/kept-route')).text())).toBe('route kept');
      expect(await recovered.evaluate(() => confirm('Handler survived?'))).toBe(true);
      await expect(handle.perform(stale.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.perform(observation.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation()))
        .rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await handle.observe({}, operation());
      await handle.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation());
      expect(provisioned).toBe(1);
      expect(reconnected).toBe(1);
    } finally {
      const browser = connectionOf(handle);
      await handle.worker.dispose(cleanup());
      expect(browser.isClosed()).toBe(true);
      expect(remote.proc.exitCode).toBeNull();
      expect(remote.proc.signalCode).toBeNull();
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('refuses a second live handle while reconnectEndpoint is configured, and opens one again once the first closed', async () => {
    // Each attempt provisions a fresh browser, as the persistent mode requires.
    let current = await host();
    let provisions = 0;
    const cdpEndpoint = async (): Promise<string> => {
      if (provisions++ > 0) current = await host();
      return current.endpoint;
    };
    const { handle } = await start({ cdpEndpoint, reconnectEndpoint: () => current.endpoint });
    const { worker } = handle;
    // Two at once, as two calls to `launch()` ask: `reconnectEndpoint(signal)` could not tell which browser dropped.
    await expect(openHandle(worker)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('reconnectEndpoint') });
    await handle.dispose(cleanup());
    activeHandles.delete(handle);
    const again = await openHandle(worker);
    activeHandles.add(again.handle);
    await again.close();
    activeHandles.delete(again.handle);
    await worker.dispose(cleanup());
  }, 60_000);

  it('identifies the persistent browser by its own endpoint, after reconnect too', async () => {
    const remote = await host();
    const { port } = new URL(remote.endpoint);
    const reported = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { Browser: string };
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    // One fixture, as a test body keeps it across the reconnect.
    const metadata = handle.extend(testStep()).metadata!;
    const identity = () => ({ name: metadata.browser, version: metadata.version });
    try {
      expect(identity()).toEqual({ name: 'chromium', version: reported.Browser.split('/')[1] });
      const dropped = connectionOf(handle);
      dropped.close();
      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      // Both connections reach the same Chrome, so the value cannot tell them apart: the replacement has to be the one asked.
      const replacement = connectionOf(handle);
      expect(replacement).not.toBe(dropped);
      using asked = vi.spyOn(chromiumOf(handle), 'browserIdentity');
      expect(identity()).toEqual({ name: 'chromium', version: reported.Browser.split('/')[1] });
      expect(asked).toHaveBeenCalledTimes(2);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('emulates the configured and requested media on the persistent page, after reconnect too', async () => {
    const remote = await host();
    const { handle } = await start(
      { cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint },
      { colorScheme: 'dark' },
    );
    const mediaPage = await testPage(handle);
    const media = () => mediaPage.evaluate(() => ({
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
    }));
    try {
      await fixtureOf(handle).emulateMedia({ reducedMotion: 'reduce' });
      expect(await media()).toEqual({ dark: true, reduce: true });
      const popup = await focusOpened(handle, async () => {
        await fixtureOf(handle).shown.evaluate(() => { window.open('/'); return null; });
      });
      const popupReduced = () => drive(handle, testStep([], {}, popup)).shown.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
      expect(await popupReduced()).toBe(true);
      await handle.screens.focus({ id: FIRST_SCREEN }, operation());
      connectionOf(handle).close();
      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      expect(await media()).toEqual({ dark: true, reduce: true });
      // The app's own tab outlives the transport, and the new one emulates on it again.
      expect((await handle.screens.list(operation())).screens.find(({ id }) => id === popup)?.location).toBe(`${app.url}/`);
      expect(await popupReduced()).toBe(true);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('keeps the browser offline after reconnect, and puts it back online when the test does', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const answered = () => fetch('/form', { cache: 'no-store' }).then((response) => response.ok, () => false);
    const browser = fixtureOf(handle);
    await browser.setNetwork('offline');
    expect(await browser.shown.evaluate(answered)).toBe(false);
    connectionOf(handle).close();
    expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
    expect(await browser.shown.evaluate(answered)).toBe(false);
    await browser.setNetwork('online');
    expect(await browser.shown.evaluate(answered)).toBe(true);
    // The host's browser outlives an attempt that ended offline, and is online again without it.
    await browser.setNetwork('offline');
    await handle.worker.dispose(cleanup());
    const direct = await chromium.connectOverCDP(remote.endpoint);
    try {
      const page = direct.contexts()[0]?.pages().find((open) => open.url().endsWith('/login'));
      expect(page).toBeDefined();
      expect(await page!.evaluate(answered)).toBe(true);
    } finally {
      await direct.close();
    }
  }, 60_000);

  it('runs configured and test init scripts once per document, after reconnect too', async () => {
    const remote = await host();
    const { handle } = await start(
      { cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint },
      { initScripts: ["(window.trail ??= []).push('config');"] },
    );
    const trail = async () => (await testPage(handle)).evaluate(() => (window as { trail?: string[] }).trail ?? null);
    try {
      expect(await trail()).toEqual(['config']);
      const fixture = fixtureOf(handle);
      await fixture.addInitScript(() => { ((window as { trail?: string[] }).trail ??= []).push('test'); });
      await handle.navigate({ url: `${app.url}/login` }, operation());
      expect(await trail()).toEqual(['config', 'test']);

      connectionOf(handle).close();
      await handle.navigate({ url: `${app.url}/login` }, operation());
      expect(await trail()).toEqual(['config', 'test']);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('reports each console message and error once across a reconnect, from the same screen', async () => {
    const remote = await host();
    const { handle, events } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    // Chrome's own notices about `/login`'s form are `verbose` console messages, which the engine reports as `debug`.
    const reported = () =>
      events.filter((event): event is Extract<EngineEvent, { type: 'console' | 'pageError' }> => (event.type === 'console' && event.level !== 'debug') || event.type === 'pageError');
    const texts = () => reported().map((event) => (event.type === 'pageError' ? event.error?.message : event.text)).toSorted();
    try {
      const fixture = fixtureOf(handle);
      await handle.navigate({ url: `${app.url}/page-errors` }, operation());
      await fixture.shown.evaluate(() => {
        console.log('before');
        return null;
      });
      await expect.poll(texts).toEqual(['before', 'rejected', 'thrown']);

      connectionOf(handle).close();
      await fixture.shown.evaluate(() => {
        console.log('after');
        return null;
      });

      // Chrome replays the document's earlier entries to the new CDP client, before the one logged after it.
      await expect.poll(texts).toEqual(['after', 'before', 'rejected', 'thrown']);
      const [first] = reported();
      expect(first?.screenId).toMatch(/^tab-\d+$/);
      expect(reported().map((event) => [event.screenId, event.firstScreen])).toEqual(reported().map(() => [first?.screenId, true]));
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('fails an uncertain click without reconnecting or dispatching it twice', async () => {
    const remote = await host();
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    try {
      const page = await testPage(handle);
      await page.evaluate(() => {
        sessionStorage.setItem('clicks', '0');
        const button = document.createElement('button');
        button.textContent = 'Purchase';
        button.addEventListener('click', () => {
          sessionStorage.setItem('clicks', String(Number(sessionStorage.getItem('clicks')) + 1));
          // Pause after the mutation so the transport disappears before click completion.
          // oxlint-disable-next-line no-debugger -- a real CDP pause makes the disconnect deterministic
          debugger;
        });
        document.body.append(button);
      });
      const debuggerSession = chromiumOf(handle).target(undefined).page.session;
      await debuggerSession.send('Debugger.enable');
      debuggerSession.on('Debugger.paused', () => connectionOf(handle).close());
      const [button] = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Purchase', exact: true } } }, operation());
      await expect(handle.perform(button!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ retryable: false });
      expect(reconnected).toBe(0);
      await handle.observe({}, operation());
      expect(await (await testPage(handle)).evaluate(() => sessionStorage.getItem('clicks'))).toBe('1');
      expect(reconnected).toBe(1);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('rejects a different browser and never falls back to the provisioning resolver', async () => {
    const remote = await host();
    const replacement = await host();
    let provisioned = 0;
    const { handle } = await start({
      cdpEndpoint: () => { provisioned += 1; return remote.endpoint; },
      reconnectEndpoint: () => replacement.endpoint,
    });
    try {
      connectionOf(handle).close();
      await expect(handle.observe({}, operation())).rejects.toThrow(/different browser/);
      await expect(handle.observe({}, operation())).rejects.toThrow(/different browser/);
      expect(provisioned).toBe(1);
      expect(replacement.proc.exitCode).toBeNull();
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
      await closeRemoteChrome(replacement);
    }
  }, 60_000);

  it('rejects a missing active target even when another tab has the same URL', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    try {
      const { targetId, connection } = chromiumOf(handle).target(undefined).page;
      connection.close();
      const control = await chromium.connectOverCDP(remote.endpoint);
      try {
        const context = control.contexts()[0]!;
        const original = context.pages()[0]!;
        const other = await context.newPage();
        await other.goto(original.url());
        const browser = await control.newBrowserCDPSession();
        await browser.send('Target.closeTarget', { targetId });
        await expect.poll(() => original.isClosed()).toBe(true);
      } finally {
        await control.close();
      }
      await expect(handle.observe({}, operation())).rejects.toThrow(/original page no longer exists/);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('keeps a tab the app opened in the background across a reconnect', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const browser = fixtureOf(handle);
    const listed = async () => {
      const { screens, activeId } = await handle.screens.list(operation());
      return screens.map(({ id }) => ({ id, focused: id === activeId }));
    };
    await browser.shown.evaluate(`void window.open(${JSON.stringify(`${app.url}/login`)}, '_blank')`);
    await expect.poll(async () => (await listed()).length).toBe(2);
    const before = await listed();
    expect(before.map(({ focused }) => focused)).toEqual([true, false]);
    connectionOf(handle).close();
    await handle.observe({}, operation());
    expect(await listed()).toEqual(before);
    await handle.screens.focus({ id: before[1]!.id }, operation());
    expect(await browser.shown.url()).toBe(`${app.url}/login`);
  }, 60_000);

  it('keeps each screen, its id, and the first one across a reconnect, and asks each tab for new evidence', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const browser = fixtureOf(handle);
    const on = (screenId: string): EngineCall => call({ screenId });
    await browser.shown.evaluate(`void window.open(${JSON.stringify(`${app.url}/login`)}, '_blank')`);
    await expect.poll(async () => (await handle.screens.list(operation())).screens.length).toBe(2);
    const blank = await handle.screens.open!(operation());
    const before = await handle.screens.list(operation());
    expect(before.screens).toHaveLength(3);
    expect(before.primaryId).toBe(before.screens[0]!.id);
    expect(before.activeId).toBe(before.primaryId);
    const popup = before.screens[1]!;
    const [onFirst] = await handle.locate(heading, on(FIRST_SCREEN));
    const [onPopup] = await handle.locate(heading, on(popup.id));
    await handle.observe({}, on(popup.id));

    connectionOf(handle).close();
    expect(await handle.screens.list(operation())).toEqual(before);
    // A fresh read on either page must not revive references from the dropped connection.
    expect((await handle.locate(heading, on(FIRST_SCREEN)))[0]?.name).toBe('Login');
    expect((await handle.locate(heading, on(popup.id)))[0]?.name).toBe('Login');
    await expect(handle.perform(onFirst!.ref, { kind: 'tap' }, on(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(handle.perform(onPopup!.ref, { kind: 'tap' }, on(popup.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
    // Evidence is each tab's own: observing the first tab says nothing of the popup.
    await handle.observe({}, on(FIRST_SCREEN));
    await handle.keyboard.press({ key: 'Tab' }, on(FIRST_SCREEN));
    await expect(handle.keyboard.press({ key: 'Tab' }, on(popup.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, on(popup.id));
    await handle.keyboard.press({ key: 'Tab' }, on(popup.id));
    expect((await handle.locate(heading, on(popup.id))).length).toBeGreaterThan(0);
    expect((await handle.observe({}, on(blank.id))).location).toBe('about:blank');
    expect((await handle.screens.list(operation())).activeId).toBe(before.primaryId);
  }, 60_000);

  it('bounds a hung reconnect resolver and propagates cancellation to it', async () => {
    const remote = await host();
    let signal: AbortSignal | undefined;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: (abort) => { signal = abort; return new Promise<string>(() => undefined); },
    });
    try {
      connectionOf(handle).close();
      await expect(handle.observe({}, operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(signal?.aborted).toBe(true);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('provisions a fresh browser for each context and refuses accidental reuse', async () => {
    const hosts: RemoteChrome[] = [];
    let provisioned = 0;
    let reuse = false;
    const { handle } = await start({
      cdpEndpoint: async () => {
        provisioned += 1;
        if (!reuse) hosts.push(await host());
        return hosts.at(-1)!.endpoint;
      },
      reconnectEndpoint: () => hosts.at(-1)!.endpoint,
    });
    const { worker } = handle;
    try {
      await (await testPage(handle)).evaluate(() => { localStorage.setItem('attempt', 'a1'); });
      await handle.dispose(cleanup());
      const { handle: next } = await openHandle(worker);
      await next.navigate({ url: `${app.url}/login` }, operation());
      expect(await (await testPage(next)).evaluate(() => localStorage.getItem('attempt'))).toBeNull();
      expect(provisioned).toBe(2);
      await next.dispose(cleanup());
      reuse = true;
      await expect(openHandle(worker)).rejects.toThrow(/reused a browser/);
    } finally {
      await worker.dispose(cleanup());
      await Promise.all(hosts.map(closeRemoteChrome));
    }
  }, 60_000);

  it('shares recovery between concurrent operations while a cancelled waiter dispatches nothing', async () => {
    const remote = await host();
    let resolveEndpoint!: (endpoint: string) => void;
    let notifyRequested!: () => void;
    const endpoint = new Promise<string>((resolve) => { resolveEndpoint = resolve; });
    const requested = new Promise<void>((resolve) => { notifyRequested = resolve; });
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => {
        reconnected += 1;
        notifyRequested();
        return endpoint;
      },
    });
    connectionOf(handle).close();
    const first = handle.locate(heading, operation());
    await requested;
    const controller = new AbortController();
    const cancelled = handle.navigate({ url: `${app.url}/form` }, operation(10_000, controller.signal));
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
    resolveEndpoint(remote.endpoint);
    expect((await first)[0]?.name).toBe('Login');
    expect((await testPage(handle)).url()).toBe(`${app.url}/login`);
    expect(reconnected).toBe(1);
  });

  it('counts reconnect time against the operation budget', async () => {
    const remote = await host();
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return remote.endpoint;
      },
    });
    connectionOf(handle).close();
    await expect(fixtureOf(handle, 1_000).shown.evaluate(async () => {
      document.body.dataset['started'] = 'true';
      await new Promise((resolve) => setTimeout(resolve, 800));
      return 'too late';
    })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(await (await testPage(handle)).evaluate(() => document.body.getAttribute('data-started'))).toBe('true');
  });

  it('resumes video recording on the recovered page', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await handle.artifacts.startVideo!(operation());
    await handle.artifacts.screenshot({}, operation());
    connectionOf(handle).close();
    await handle.observe({}, operation());
    const page = await testPage(handle);
    await page.evaluate(() => { document.body.style.background = 'blue'; });
    await handle.artifacts.screenshot({}, operation());
    // The first segment may be lost during disconnect; the new segment must finalize.
    await handle.artifacts.stopVideo!(operation()).catch((cause: unknown) => {
      expect(cause).toMatchObject({ code: 'ENGINE_FAILURE' });
    });
    const video = path.join(handle.dir, 'video-part2.webm');
    expect(existsSync(video)).toBe(true);
    expect(statSync(video).size).toBeGreaterThan(0);
  }, 60_000);

  it('recovers before arming a download waiter and runs its trigger once', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await (await testPage(handle)).evaluate(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['download kept']));
      link.download = 'kept.txt';
      link.id = 'download';
      link.textContent = 'Download';
      document.body.append(link);
    });
    connectionOf(handle).close();
    let triggered = 0;
    const download = await fixtureOf(handle).waitForDownload(async () => {
      triggered += 1;
      await (await testPage(handle)).evaluate(() => document.getElementById('download')!.click());
    });
    expect(triggered).toBe(1);
    expect(readFileSync(download.path, 'utf8')).toBe('download kept');
    const failure = new Error('test trigger failed');
    await expect(fixtureOf(handle).waitForDownload(async () => { throw failure; })).rejects.toBe(failure);
  });

  it('allows direct test-code mouse input using current geometry while observation-derived taps stay stale', async () => {
    const remote = await host();
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    const original = await testPage(handle);
    await original.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'pointer-target';
      button.textContent = 'Count';
      button.style.cssText = 'position:fixed;left:20px;top:200px;width:120px;height:50px';
      button.addEventListener('click', () => {
        document.body.dataset['clicks'] = String(Number(document.body.dataset['clicks'] ?? 0) + 1);
      });
      document.addEventListener('wheel', (event) => {
        document.body.dataset['wheel'] = String(event.deltaY);
        event.preventDefault();
      }, { passive: false });
      document.body.append(button);
    });
    await handle.observe({}, operation());
    await original.evaluate(() => { document.getElementById('pointer-target')!.style.left = '260px'; });
    connectionOf(handle).close();

    const fixture = fixtureOf(handle);
    const point = await fixture.shown.evaluate(() => {
      const bounds = document.querySelector('#pointer-target')!.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    });
    expect(point.x).toBe(320);
    expect(reconnected).toBe(1);
    await fixture.shown.mouse.move(point.x, point.y);
    await fixture.shown.mouse.down();
    await fixture.shown.mouse.up();
    await fixture.shown.mouse.wheel(0, 25);
    await expect.poll(() => fixture.shown.evaluate(() => document.body.dataset['wheel'] ?? null)).toBe('25');
    expect(await fixture.shown.evaluate(() => document.body.dataset['clicks'] ?? null)).toBe('1');

    await expect(handle.performAt(point, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, operation());
    await handle.performAt(point, { kind: 'tap' }, operation());
    expect(await fixture.shown.evaluate(() => document.body.dataset['clicks'] ?? null)).toBe('2');
  });

  it('requires new evidence for focused engine keyboard input after recovery while direct test input remains available', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const page = await testPage(handle);
    await page.evaluate(() => {
      const field = document.createElement('input');
      field.id = 'keyboard-target';
      field.value = 'original';
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') document.body.dataset['enters'] = String(Number(document.body.dataset['enters'] ?? 0) + 1);
      });
      document.body.append(field);
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });
    await handle.observe({}, operation());
    connectionOf(handle).close();
    await expect(handle.keyboard.type({ text: 'replacement', replace: true }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(handle.keyboard.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    const fixture = fixtureOf(handle);
    const value = () => fixture.shown.evaluate(() => (document.querySelector('#keyboard-target') as HTMLInputElement).value);
    expect(await value()).toBe('original');
    expect(await fixture.shown.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('0');
    await fixture.shown.keyboard.type(' direct');
    await fixture.shown.keyboard.press('Enter');
    expect(await value()).toBe('original direct');
    expect(await fixture.shown.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('1');
    await expect(handle.keyboard.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, operation());
    await handle.keyboard.type({ text: 'replacement', replace: true }, operation());
    await handle.keyboard.press({ key: 'Enter' }, operation());
    expect(await value()).toBe('replacement');
    expect(await fixture.shown.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('2');
  });

  it('rejects an observation that finishes during recovery and still requires new evidence', async () => {
    const remote = await host();
    let resumePixels!: () => void;
    let cleanupStarted!: () => void;
    let pixelsStarted!: () => void;
    let pixelsFailed!: (cause: unknown) => void;
    let resolveEndpoint!: (endpoint: string) => void;
    let requested!: () => void;
    const pixelsPaused = new Promise<void>((resolve) => { resumePixels = resolve; });
    const cleanupReached = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    const pixelsReached = new Promise<void>((resolve, reject) => { pixelsStarted = resolve; pixelsFailed = reject; });
    const endpoint = new Promise<string>((resolve) => { resolveEndpoint = resolve; });
    const reconnectRequested = new Promise<void>((resolve) => { requested = resolve; });
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { requested(); return endpoint; },
    });
    const { page } = chromiumOf(handle).target(undefined);
    const release = page.releaseGroup.bind(page);
    const cleanupSpy = vi.spyOn(page, 'releaseGroup').mockImplementation((...args) => {
      release(...args);
      cleanupStarted();
    });
    const { connection } = page;
    const send = connection.send.bind(connection);
    const pixelSpy = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
      if (method !== 'Page.captureScreenshot') return send(method, params, session);
      const pixels = await send(method, params, session).catch((cause: unknown) => { pixelsFailed(cause); throw cause; });
      pixelsStarted();
      await pixelsPaused;
      return pixels;
    });
    try {
      const oldObservation = handle.observe({ pixels: true }, operation()).catch((cause: unknown) => cause);
      await Promise.all([cleanupReached, pixelsReached]);
      connectionOf(handle).close();
      const recovery = handle.locate(heading, operation());
      await reconnectRequested;
      resumePixels();
      expect(await oldObservation).toMatchObject({ code: 'NODE_STALE' });
      resolveEndpoint(remote.endpoint);
      await recovery;
      await expect(handle.performAt({ x: 20, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await handle.observe({}, operation());
      await handle.performAt({ x: 20, y: 20 }, { kind: 'tap' }, operation());
    } finally {
      resumePixels();
      resolveEndpoint(remote.endpoint);
      cleanupSpy.mockRestore();
      pixelSpy.mockRestore();
    }
  });

  it('masks password fields in light and closed shadow DOM before and after reconnect', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await (await testPage(handle)).evaluate(() => {
      // A polyfill that replaces the global must not hide the record the init script made.
      Reflect.set(globalThis, 'WeakMap', Map);
      document.body.innerHTML = '';
      document.body.style.background = 'blue';
      const field = document.createElement('input');
      field.type = 'password';
      field.value = 'private';
      field.style.cssText = 'position:fixed;left:20px;top:20px;width:180px;height:40px';
      document.body.append(field);
      const shadowHost = document.createElement('div');
      document.body.append(shadowHost);
      const root = shadowHost.attachShadow({ mode: 'closed' });
      const hiddenField = field.cloneNode(true) as HTMLInputElement;
      hiddenField.style.top = '80px';
      root.append(hiddenField);
    });
    for (const reconnect of [false, true]) {
      if (reconnect) connectionOf(handle).close();
      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.maskedRegionCount).toBe(2);
      expect(snapshot.pixels).toBeDefined();
      const image = decodePng(snapshot.pixels!.data);
      expect(image.pixelAt(40, 40)).toEqual([0, 0, 0, 255]);
      expect(image.pixelAt(40, 100)).toEqual([0, 0, 0, 255]);
      expect(image.pixelAt(300, 160)).toEqual([0, 0, 255, 255]);
    }
  });

  it('refuses recovery when disconnected navigation lost the closed-root tracking hook', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    connectionOf(handle).close();
    const hostControl = await chromium.connectOverCDP(remote.endpoint);
    try {
      const page = hostControl.contexts()[0]!.pages().find((candidate) => candidate.url().endsWith('/login'))!;
      await page.goto(`${app.url}/form`);
      const tracked = await page.evaluate(() => {
        const shadowHost = document.createElement('div');
        document.body.append(shadowHost);
        const root = shadowHost.attachShadow({ mode: 'closed' });
        root.innerHTML = '<input type="password" value="private">';
        return Object.prototype.hasOwnProperty.call(globalThis, Symbol.for('e2e.closedShadowRoots'));
      });
      expect(tracked).toBe(false);
      expect(await page.locator('body').count()).toBe(1);
    } finally {
      await hostControl.close();
    }
    await expect(handle.observe({ pixels: true }, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('reports a transport drop racing an in-flight call as ENGINE_FAILURE rather than a closed tab', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const conn = connectionOf(handle);
    const send = conn.send.bind(conn);
    vi.spyOn(conn, 'send').mockImplementationOnce(async (method, params, sessionId) => {
      const pending = send(method, params, sessionId);
      conn.close();
      return pending;
    });
    await expect(handle.locate(heading, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('CDP transport disconnected'),
    });
    const recovered = await handle.locate(heading, operation());
    expect(recovered.length).toBeGreaterThan(0);
  });

  it('settles existing out-of-process iframe sessions on reconnect so the first screenshot succeeds', async () => {
    const remote = await host(['--site-per-process']);
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const crossOrigin = app.url.replace('127.0.0.1', 'localhost');
    const page = await testPage(handle);
    await page.setContent(`<main><h1>Frame host</h1><iframe src="${crossOrigin}/form" style="width:200px;height:120px"></iframe></main>`);
    await expect.poll(() => {
      const cdpPage = chromiumOf(handle).target(undefined).page;
      return cdpPage.frames().find((frame) => frame.url.endsWith('/form') && frame.mainWorldId !== undefined && frame.session.sessionId !== cdpPage.session.sessionId) !== undefined;
    }).toBe(true);
    for (let round = 0; round < 3; round += 1) {
      connectionOf(handle).close();
      const shot = await handle.artifacts.screenshot({}, operation());
      expect(shot.size).toBeGreaterThan(0);
    }
  });

  it('reports a transport drop racing a screenshot as ENGINE_FAILURE rather than POLICY_DENIED', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const conn = connectionOf(handle);
    const send = conn.send.bind(conn);
    let dropped = false;
    const spy = vi.spyOn(conn, 'send').mockImplementation(async (method, params, sessionId) => {
      const pending = send(method, params, sessionId);
      if (!dropped && method === 'DOMSnapshot.captureSnapshot') {
        dropped = true;
        conn.close();
      }
      return pending;
    });
    try {
      await expect(handle.artifacts.screenshot({}, operation())).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('CDP transport disconnected'),
      });
      expect(dropped).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const recovered = await handle.artifacts.screenshot({}, operation());
    expect(recovered.size).toBeGreaterThan(0);
  });

  it('reports a transport drop racing a WebMCP call as ENGINE_FAILURE rather than a closed tab', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const browser = driverOf(handle);
    const conn = connectionOf(handle);
    const send = conn.send.bind(conn);
    vi.spyOn(conn, 'send').mockImplementationOnce(async (method, params, sessionId) => {
      const pending = send(method, params, sessionId);
      conn.close();
      return pending;
    });
    await expect(browser.shown.webMcp.listTools()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('CDP transport disconnected'),
    });
    expect(await browser.shown.url()).toContain('/login');
  });

});
