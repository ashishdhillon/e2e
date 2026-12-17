/**
 * A web context `launch()` opened: `launch({ timeout })` bounds a navigation
 * and a URL wait as it bounds an action, and `screen.keyboard` takes
 * Playwright's key names and a character no US key types.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { webkit } from 'playwright-core';
import { launch, prepare, secrets } from '@e2e-dev/core';
import { missingBrowserLibraries } from '../../src/install.ts';
import { ChromiumWorker } from '../../src/chromium/worker.ts';
import { surfaceOf, web } from '../../src/engine.ts';

let hasWebKit = existsSync(webkit.executablePath());
if (hasWebKit && process.platform === 'linux') {
  // WebKit can use a wrapper script, which ldd cannot inspect.
  const missing = await missingBrowserLibraries('webkit', process.env, false);
  const browser = missing.length === 0 ? await webkit.launch({ timeout: 10_000 }).catch(() => undefined) : undefined;
  hasWebKit = browser !== undefined;
  await browser?.close();
}

const TIMEOUT_MS = 1_500;

describe('a web context launch() opened', { timeout: 60_000 }, () => {
  let server: Server;
  let url = '';

  beforeAll(async () => {
    // A server that never answers `/hangs`, so a navigation that waits for `load` waits until its budget ends.
    let loaded = false;
    server = createServer((request, response) => {
      if (request.url === '/hangs') return;
      if (request.url === '/hangs-on-reload') {
        if (loaded) return;
        loaded = true;
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (request.url === '/stalled') {
        response.end('<title>Ready</title><img src="/hangs">');
        return;
      }
      response.end('<!doctype html><title>Form</title><input aria-label="Name">');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const open = (timeout?: number) => launch(web({ app: { url } }), { cwd: mkdtempSync(path.join(tmpdir(), 'e2e-web-launch-')), ...(timeout === undefined ? {} : { timeout }) });

  it('redacts the Basic password and both token spellings without making them fillable', async () => {
    const basicAuth = { username: 'ada', password: 'preview-key-1' };
    const encoded = Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64');
    expect(encoded).toMatch(/=$/);
    const echo = [basicAuth.password, encoded, encoded.replace(/=+$/, '')].join(' ');
    const masked = Array(3).fill('<secret:basicAuth.password>').join(' ');
    const logs: string[] = [];
    const errors: string[] = [];
    await using context = await launch(web({ app: { url, basicAuth } }), {
      onEvent: (event) => {
        if (event.type === 'console') logs.push(event.text);
        if (event.type === 'pageError') errors.push(event.error?.message ?? event.text);
      },
    });
    await context.app.open();
    await context.screen.evaluate((text) => {
      console.log(text);
      setTimeout(() => { throw new Error(text); }, 0);
      return null;
    }, echo);
    await expect.poll(() => logs).toContain(masked);
    await expect.poll(() => errors).toContain(masked);
    await expect(context.screen.getByRole('textbox', { name: 'Name' }).fill(secrets.get('basicAuth.password'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
    });
  });

  it('allows test reads after a local page escapes its directory but withholds the screen from agents', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-file-site-'));
    try {
      const index = path.join(root, 'site', 'index.html');
      mkdirSync(path.dirname(index));
      writeFileSync(index, '<a href="../outside.html">Open file</a>');
      writeFileSync(path.join(root, 'outside.html'), '<h1>Private file</h1>');
      const engine = web({ app: { url: pathToFileURL(index).href } });
      await using context = await launch(engine, {
        agents: { default: { executor: { name: 'reader', runStep: async (step) => {
          await step.observe();
          return { status: 'passed', summary: 'read' };
        } } } },
      });
      await context.app.open();
      expect(context.app.baseUrl).toBe(pathToFileURL(index).href);
      await context.screen.getByRole('link', { name: 'Open file' }).tap();
      await expect.poll(() => context.screen.tree()).toContain('Private file');
      await expect(context.agent.act('Read this screen')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shares a browser while keeping viewport, locale and time zone local to each launch', async () => {
    const defaults = { locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1024, height: 768 } };
    const options = { locale: 'pl-PL', timezoneId: 'Europe/Warsaw', viewport: { width: 390, height: 844 } };
    const engine = web({ ...defaults, app: { url } });
    await using prepared = prepare(engine);
    using acquire = vi.spyOn(ChromiumWorker.prototype, 'acquireBrowser');
    await using alice = await launch(prepared, { name: 'alice', overrides: options });
    const browser = await acquire.mock.results.at(-1)!.value;
    await expect(launch(prepared, { overrides: { locale: '!!' } })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('web launch overrides'),
    });
    await using bob = await launch(prepared, { name: 'bob' });
    expect(await acquire.mock.results.at(-1)!.value).toBe(browser);
    await Promise.all([alice.app.open(), bob.app.open()]);
    const profile = () => ({
      viewport: { width: innerWidth, height: innerHeight },
      locale: navigator.language,
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(await alice.screen.evaluate(profile)).toEqual(options);
    expect(() => surfaceOf(engine)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('surfaceOf(context)') }));
    expect(surfaceOf({ ...engine, name: 'mobile' })).toBeUndefined();
    expect(surfaceOf(prepared)).toBeUndefined();
    expect(surfaceOf(alice)).toBeUndefined();
    expect(surfaceOf(bob)).toBeUndefined();
    await alice.dispose();
    expect(await bob.screen.evaluate(profile)).toEqual(defaults);
  });

  it.runIf(hasWebKit)('exposes the live Playwright page and context until the client closes', async () => {
    await using client = await launch(web({ browser: 'webkit', app: { url } }));
    await client.app.open();
    const live = surfaceOf(client)!;
    expect(live.page().context()).toBe(live.context());
    expect(await live.page().title()).toBe('Form');
    await client.dispose();
    expect(() => live.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => live.page()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
  });

  it('redacts configured secrets in override validation errors', async () => {
    const token = 'not_a_locale_12345';
    const client = launch(web({ app: { url } }), { secrets: { TOKEN: token }, overrides: { locale: token } });
    await expect(client).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining(token) });
  });

  it.each([true, false])('closes only the dedicated browser with its client (dedicatedProcess default %s)', async (dedicatedProcess) => {
    await using prepared = prepare(web({ dedicatedProcess, app: { url } }));
    using acquire = vi.spyOn(ChromiumWorker.prototype, 'acquireBrowser');
    await using first = await launch(prepared);
    const firstBrowser = await acquire.mock.results.at(-1)!.value;
    await using second = await launch(prepared, { overrides: { dedicatedProcess: !dedicatedProcess } });
    const [privateClient, sharedClient] = dedicatedProcess ? [first, second] : [second, first];
    const secondBrowser = await acquire.mock.results.at(-1)!.value;
    const [browser, shared] = dedicatedProcess ? [firstBrowser, secondBrowser] : [secondBrowser, firstBrowser];
    expect(browser).not.toBe(shared);
    await privateClient.dispose();
    expect(browser.isConnected()).toBe(false);
    await sharedClient.dispose();
    expect(shared.isConnected()).toBe(true);
  });

  it('distinguishes a closed app from a closed popup when reading the title or URL', async () => {
    await using context = await open();
    await context.app.open();
    const popup = await context.newScreen();
    await context.app.close();
    await expect(popup.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await context.app.open();
    await expect(popup.title()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('retries the app URL after a failed first navigation and respects an explicit blank page', async () => {
    const context = await open();
    try {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await expect(context.app.open()).rejects.toMatchObject({ code: 'APP_UNREACHABLE' });
      await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect(await context.screens()).toHaveLength(0);
      await new Promise<void>((resolve) => server.listen(Number(new URL(url).port), '127.0.0.1', resolve));
      await context.app.open();
      expect(await context.screen.url()).toBe(`${url}/`);
      await context.app.close();
      await context.screen.navigate('about:blank');
      await context.app.open();
      expect(await context.screen.url()).toBe('about:blank');
    } finally {
      await context.dispose();
    }
  });

  it('opens and navigates past a stalled image and hides unrecognized key text', async () => {
    await using context = await launch(web({ app: { url: `${url}/stalled` } }));
    await context.app.open({ timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    await context.screen.navigate('/stalled', { timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    const failure = context.screen.keyboard.press('Hunter22');
    await expect(failure).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining('Hunter22') });
    await expect(failure).rejects.not.toHaveProperty('cause');
  });

  it('keeps the original screen extension pointed at the new first tab after restart', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/before');
    const [original] = await context.screens();
    expect(await screen.url()).toBe(`${url}/before`);
    await context.app.open({ restart: true });
    expect(await original!.isClosed()).toBe(true);
    expect(await screen.isClosed()).toBe(false);
    expect(await screen.url()).toBe(`${url}/`);
    expect(await screen.evaluate(() => location.pathname)).toBe('/');
  });

  it('waits for the requested load event and leaves the first screen on its own tab', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/stalled', { waitUntil: 'domcontentloaded' });
    await expect(screen.navigate('/stalled', { waitUntil: 'load', timeout: 500 })).rejects.toMatchObject({ category: 'test' });
    await screen.navigate('/', { waitUntil: 'networkidle' });
    const popup = await context.waitForScreen(async () => { await screen.evaluate(() => { window.open('/popup'); return null; }); });
    expect(await popup.isActive()).toBe(false);
    await popup.activate();
    expect(await popup.isActive()).toBe(true);
    expect(await screen.url()).toBe(`${url}/`);
    await popup.close();
    expect(await screen.isActive()).toBe(true);
    await expect(context.waitForScreen(async () => {}, { timeout: 100 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails screen.navigate() and the history steps at the launch timeout', async () => {
    const context = await open(TIMEOUT_MS);
    try {
      await context.screen.navigate('/other', { waitUntil: 'load' });
      await expect(context.screen.navigate('/other', { waitUntil: 'invalid' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      const started = Date.now();
      await expect(context.screen.navigate('/hangs')).rejects.toMatchObject({ category: 'test' });
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 2_000);

      await context.screen.navigate('/hangs-on-reload', { waitUntil: 'load' });
      const reloading = Date.now();
      await expect(context.screen.reload()).rejects.toBeInstanceOf(Error);
      expect(Date.now() - reloading).toBeLessThan(TIMEOUT_MS + 2_000);
    } finally {
      await context.dispose();
    }
  });

  it('fails screen.waitForURL() with no timeout of its own at the launch timeout', async () => {
    await using context = await open(TIMEOUT_MS);
    await context.screen.navigate('/');

    const started = Date.now();
    await expect(context.screen.waitForURL(/\/never$/)).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_000);
    expect(elapsed).toBeLessThan(TIMEOUT_MS + 2_000);
  });

  it('presses Playwright key names and a character off the US layout on screen.keyboard', async () => {
    const context = await open();
    try {
      await context.screen.navigate('/');
      await context.screen.getByRole('textbox', { name: 'Name' }).tap();
      await context.screen.keyboard.press('ł');
      await context.screen.keyboard.press('Digit5');
      await context.screen.keyboard.press('Shift+KeyA');
      expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('ł5A');
    } finally {
      await context.dispose();
    }
  });
});
