/**
 * Route decisions against a server that counts what reaches it: `continue`
 * goes to the network past every other route and carries the configured
 * headers itself (to the app's origin and the one `credentialOrigins` lists,
 * not another port on the same host), `fallback` hands the request to the
 * route before it, the overrides each decision implements reach the wire,
 * and an option it does not implement goes out as the handle's error event,
 * which fails the next step, instead of being dropped. Method-narrowed patterns (`{ method, url }`) match one method and
 * step aside for older routes otherwise, on `route` and `waitForResponse`.
 * Also the one call beside routing that takes a URL the same way: a relative
 * cookie URL.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError, TestError, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { WebRoute } from '../../src/browser.ts';
import { urlResolver } from '../../src/page-members.ts';
import { drive, appAt, driverOf, call, openHandle, chromiumOf, startWorker, testPage, testStep, type OpenedHandle, type RecordedStep, type Driver, type AnySurface, type AnyWorker, type TestPage } from '../helpers/harness.ts';

interface Echo {
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Every byte value once, which no text decoding keeps intact. */
const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, index) => index);

/**
 * `/echo` answers with what it received; `/api/*` answers `network:<path>`;
 * `/binary` answers `ALL_BYTES`. Every request is counted by path.
 */
function startCountingServer(hits: Map<string, number>): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://host').pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    if (pathname === '/redirect') {
      response.writeHead(302, { location: '/echo' });
      response.end();
      return;
    }
    if (pathname === '/binary') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(ALL_BYTES);
      return;
    }
    if (pathname === '/stream-download') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="stream.bin"',
        'content-length': '4096',
      });
      response.write(Buffer.alloc(1024, 'x'));
      return;
    }
    if (pathname === '/stalled-nav') {
      response.writeHead(200, { 'content-type': 'text/html' });
      return;
    }
    if (pathname === '/echo') {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ path: pathname, method: request.method, headers: request.headers, body }));
      });
      return;
    }
    if (pathname.startsWith('/api/')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`network:${pathname}`);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Routes</title><h1>Routes</h1>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

describe('browser route and waitForResponse decisions', () => {
  let surface: AnySurface;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-routes-'));
  const hits = new Map<string, number>();
  /** The steps the browser ran, for step-label checks. */
  const steps: RecordedStep[] = [];
  /** The app's server, then the unlisted and listed ports. */
  let server: Server;
  let servers: Server[];
  let origin: string;
  let otherOrigin: string;
  /** Another port on the app's host: the same site, another origin, not listed. */
  let unlistedOrigin: string;
  /** A third port on the app's host, in `credentialOrigins`. */
  let listedOrigin: string;
  let page: TestPage;
  const root = () => chromiumOf(surface).cookieJar().root;
  let browser: Driver;

  beforeAll(async () => {
    const [started, unlisted, listed] = await Promise.all([startCountingServer(hits), startCountingServer(hits), startCountingServer(hits)]);
    server = started.server;
    servers = [server, unlisted.server, listed.server];
    origin = `http://127.0.0.1:${started.port}`;
    // The same server under another host name: another origin.
    otherOrigin = `http://localhost:${started.port}`;
    unlistedOrigin = `http://127.0.0.1:${unlisted.port}`;
    listedOrigin = `http://127.0.0.1:${listed.port}`;
    writeFileSync(path.join(projectRoot, 'quote.json'), '{"cents":4200}\n');
    ({ worker } = await startWorker({ headers: { 'X-Gate': 'open-sesame' }, credentialOrigins: [listedOrigin] }, { projectRoot, app: appAt(`${origin}/`) }));
  });

  beforeEach(async () => {
    hits.clear();
    steps.length = 0;
    opened = await openHandle(worker);
    surface = opened.handle;
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    browser = driverOf(surface, steps);
  });

  afterEach(async () => {
    await opened.close();
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    await Promise.all(servers.map((each) => new Promise<void>((resolve) => each.close(() => resolve()))));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  /** Fetches `url` from the page; a failed fetch reads as `failed`. */
  const fetchText = (url: string): Promise<string> =>
    page.evaluate((target) => fetch(target).then((reply) => reply.text(), () => 'failed'), url);

  /** Fetches `url` from the page and returns its response headers and body. */
  const fetchReply = (url: string): Promise<{ contentType: string | null; body: string }> =>
    page.evaluate(async (target) => {
      const reply = await fetch(target);
      return { contentType: reply.headers.get('content-type'), body: await reply.text() };
    }, url);

  /** Fetches `url` from the page and returns its body bytes. */
  const fetchBytes = async (url: string): Promise<number[]> =>
    page.evaluate((target) => fetch(target).then(async (reply) => [...new Uint8Array(await reply.arrayBuffer())]), url);

  /** Fetches `url` from the page and parses what `/echo` received. */
  const fetchEcho = async (url: string, init?: { method: string; body: string }): Promise<Echo> =>
    JSON.parse(
      await page.evaluate(([target, options]) => fetch(target!, options).then((reply) => reply.text()), [url, init] as const),
    ) as Echo;

  /** Calls a decision the way a JavaScript caller can: any argument, typed or not. */
  const untyped = <T,>(decide: (...args: never[]) => Promise<T>, ...args: unknown[]): Promise<T> =>
    (decide as (...rest: unknown[]) => Promise<T>)(...args);

  /** Waits for the latched route failure the next step reports. */
  /** The failure the route handler reported as the handle's error event, once the handlers ran. */
  const reportedFailure = async (): Promise<unknown> => {
    await surface.flush(call());
    expect(opened.errors).toHaveLength(1);
    return opened.errors[0];
  };

  it('fetches upstream once, keeps configured headers, then fulfills an amended response', async () => {
    await browser.route('**/echo', async route => {
      const upstream = await route.fetch();
      expect(upstream.status).toBe(200);
      expect([upstream.ok, upstream.statusText]).toEqual([true, 'OK']);
      expect(upstream.url).toBe(`${origin}/echo`);
      expect(upstream.headers['content-type']).toContain('application/json');
      const echo = await upstream.json<Echo>();
      expect(echo.headers['x-gate']).toBe('open-sesame');
      expect(JSON.parse(await upstream.text())).toEqual(echo);
      await route.fulfill({ json: { ...echo, amended: true } });
    });
    expect(await page.evaluate(async url => (await fetch(url)).json(), `${origin}/echo`)).toMatchObject({ amended: true });
    expect(hits.get('/echo')).toBe(1);
  });

  it('keeps upstream metadata when the native API response body is unavailable', async () => {
    const fetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await fetch(...args);
      await response.body?.cancel();
      return response;
    });
    try {
      await browser.route('**/echo', async route => {
        const upstream = await route.fetch();
        expect(upstream.status).toBe(200);
        expect(upstream.url).toBe(`${origin}/echo`);
        expect(upstream.headers['content-type']).toContain('application/json');
        await expect(upstream.text()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('route.fetch') });
        await expect(upstream.json()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
        await route.fulfill({ body: 'safe fallback' });
      });
      expect(await fetchText(`${origin}/echo`)).toBe('safe fallback');
      expect(hits.get('/echo')).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns an upstream redirect without following it', async () => {
    await browser.route('**/redirect', async route => {
      const upstream = await route.fetch();
      expect(upstream.status).toBe(302);
      expect([upstream.ok, upstream.statusText]).toEqual([false, 'Found']);
      expect(upstream.headers['location']).toBe('/echo');
      await route.fulfill({ body: 'inspected redirect' });
    });
    expect(await fetchText(`${origin}/redirect`)).toBe('inspected redirect');
    expect(hits.get('/redirect')).toBe(1);
    expect(hits.get('/echo')).toBeUndefined();
  });

  it('hands timeout 0 to the operation as a budget only the test deadline caps, and refuses a negative one', async () => {
    const asked: RecordedStep[] = [];
    const recording = drive(surface, testStep(asked), urlResolver(surface.worker.app));
    await recording.shown.navigate(`${origin}/`, { timeout: 0 });
    await recording.shown.waitForURL(`${origin}/`, { timeout: 0 });
    expect(asked.slice(0, 2).map((step) => step.timeoutMs)).toEqual([Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]);
    for (const attempt of [
      async () => recording.shown.navigate(`${origin}/`, { timeout: -1 }),
      async () => recording.shown.waitForURL(`${origin}/`, { timeout: Number.NaN }),
      async () => recording.waitForDownload(async () => undefined, { timeout: Number.POSITIVE_INFINITY }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('rejects an invalid download count before running the trigger', async () => {
    let calls = 0;
    await expect(browser.waitForDownloads(async () => { calls += 1; }, { count: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toBe(0);
  });

  it('removes a multi-download listener after an incomplete trigger times out', async () => {
    using off = vi.spyOn(root(), 'off');
    await expect(browser.waitForDownloads(async () => undefined, { count: 2, timeout: 30 })).rejects.toMatchObject({
      code: 'ACTION_FAILED', message: expect.stringContaining('0 of 2 downloads'),
    });
    expect(off).toHaveBeenCalledWith('Browser.downloadWillBegin', expect.any(Function));
  });

  it('reports the downloads it waited for when the call budget runs out before the wait does', async () => {
    // The call's own timer fires first, as it can under load; the wait still names the downloads, not a bare cancellation.
    const budget = new AbortController();
    const step: EngineStepFactory = (_options, run) => (...args) =>
      run({ signal: budget.signal, timeoutMs: 5_000, origin: 'test' }, ...args);
    const timing = drive(surface, step, urlResolver(surface.worker.app));
    const trigger = async (): Promise<void> => {
      budget.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 5000ms budget', { retryable: false }));
    };
    await expect(timing.waitForDownloads(trigger, { count: 2 })).rejects.toMatchObject({
      code: 'ACTION_FAILED', message: expect.stringContaining('0 of 2 downloads'),
    });
  });

  it.each(['waitForDownload', 'waitForDownloads'] as const)('%s bounds saving a download whose HTTP body never finishes', async (method) => {
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/stream-download';
      link.textContent = 'Stream';
      document.body.append(link);
    });
    using off = vi.spyOn(root(), 'off');
    let guid: string | undefined;
    const unsubscribe = root().on('Browser.downloadWillBegin', (value) => { guid = value.guid; });
    using sent = vi.spyOn(root(), 'send');
    const trigger = () => page.evaluate(() => document.querySelector<HTMLAnchorElement>('a')!.click());
    const work = method === 'waitForDownload'
      ? browser.waitForDownload(trigger, { timeout: 500 })
      : browser.waitForDownloads(trigger, { count: 1, timeout: 500 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        work.then(() => 'completed', (cause: unknown) => cause),
        new Promise((resolve) => { timer = setTimeout(() => resolve('still pending'), 1500); }),
      ]);
      expect(guid).toBeDefined();
      expect(sent).toHaveBeenCalledWith('Browser.cancelDownload', expect.objectContaining({ guid }));
      expect(result).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('did not finish') });
      expect(off).toHaveBeenCalledWith('Browser.downloadWillBegin', expect.any(Function));
    } finally {
      clearTimeout(timer);
      server.closeAllConnections();
      unsubscribe();
      await work.catch(() => undefined);
    }
  });

  it.each(['waitForDownload', 'waitForDownloads'] as const)('%s closes started downloads while its trigger is still pending', async (method) => {
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/stream-download';
      link.textContent = 'Pending';
      document.body.append(link);
    });
    using off = vi.spyOn(root(), 'off');
    let guid: string | undefined;
    const unsubscribe = root().on('Browser.downloadWillBegin', (value) => { guid = value.guid; });
    using sent = vi.spyOn(root(), 'send');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const trigger = async (): Promise<void> => {
      await page.evaluate(() => document.querySelector<HTMLAnchorElement>('a')!.click());
      await pending;
    };
    const work = method === 'waitForDownload'
      ? browser.waitForDownload(trigger, { timeout: 500 })
      : browser.waitForDownloads(trigger, { count: 1, timeout: 500 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        work.then(() => 'completed', (cause: unknown) => cause),
        new Promise((resolve) => { timer = setTimeout(() => resolve('still pending'), 1500); }),
      ]);
      expect(result).toMatchObject({ code: 'ACTION_FAILED' });
      expect(guid).toBeDefined();
      expect(sent).toHaveBeenCalledWith('Browser.cancelDownload', expect.objectContaining({ guid }));
      expect(off).toHaveBeenCalledWith('Browser.downloadWillBegin', expect.any(Function));
      release();
      await work.catch(() => undefined);
      expect(opened.events.filter((event) => event.type === 'download')).toEqual([]);
    } finally {
      clearTimeout(timer);
      release();
      server.closeAllConnections();
      unsubscribe();
      await work.catch(() => undefined);
    }
  });

  it('waitForDownload rejects an unfinished action navigation on timeout without running later trigger steps', async () => {
    await browser.shown.navigate('/');
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/stalled-nav';
      link.textContent = 'Stalled navigation';
      document.body.append(link);
    });
    const [link] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'link', exact: true }, name: { kind: 'string', value: 'Stalled navigation', exact: true } } }, call({ timeoutMs: 5_000 }));
    let continued = false;
    let innerError: unknown;
    try {
      await expect(browser.waitForDownload(async () => {
        try {
          await surface.perform(link!.ref, { kind: 'tap' }, call({ timeoutMs: 5_000 }));
          continued = true;
        } catch (cause) {
          innerError = cause;
          throw cause;
        }
      }, { timeout: 250 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('exceeded its timeout'),
      });
      expect(continued).toBe(false);
      expect(innerError).toBeDefined();
    } finally {
      server.closeAllConnections();
    }
  });

  it('waitForDownload aborts delayed trigger input so a timed-out trigger never clicks a late-mounted link', async () => {
    await browser.shown.navigate('/');
    await page.evaluate(() => {
      (window as unknown as { lateClicked: boolean }).lateClicked = false;
      setTimeout(() => {
        const btn = document.createElement('button');
        btn.textContent = 'Late download';
        btn.addEventListener('click', () => { (window as unknown as { lateClicked: boolean }).lateClicked = true; });
        document.body.append(btn);
      }, 300);
    });
    await expect(browser.waitForDownload(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      const [btn] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Late download', exact: true } } }, call({ timeoutMs: 2_000 }));
      if (btn !== undefined) await surface.perform(btn.ref, { kind: 'tap' }, call({ timeoutMs: 2_000 }));
    }, { timeout: 150 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('exceeded its timeout'),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await page.evaluate(() => (window as unknown as { lateClicked: boolean }).lateClicked)).toBe(false);
  });

  it('saves each server-chosen name as one plain, numbered file inside the handle\'s folder, and reports a copy', async () => {
    const hostile = ['../../escape.txt', '..', '/etc/cron.d/job', 'C:\\Windows\\win.ini', 'report.pdf:hidden-stream'];
    await page.evaluate((count) => {
      for (let index = 0; index < count; index += 1) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([`body ${index}`]));
        link.download = `file-${index}.txt`;
        link.id = `download-${index}`;
        link.textContent = 'Download';
        document.body.append(link);
      }
    }, hostile.length);
    // Browsers clean a name up themselves; this stands in for one that reports the server's as it was sent.
    const reportRaw = root().on('Browser.downloadWillBegin', (download) => {
      download.suggestedFilename = hostile[Number(/\d+/.exec(download.suggestedFilename)![0])]!;
    });
    try {
      const files = await browser.waitForDownloads(async () => {
        for (const index of hostile.keys()) await page.evaluate((id) => document.getElementById(id)!.click(), `download-${index}`);
      }, { count: hostile.length });
      expect(files.map((file) => file.suggestedFilename)).toEqual(hostile);
      const folder = path.dirname(files[0]!.path);
      expect(path.dirname(folder)).toBe(surface.dir);
      for (const [index, file] of files.entries()) {
        expect(path.dirname(file.path), file.suggestedFilename).toBe(folder);
        expect(path.basename(file.path), file.suggestedFilename).toMatch(new RegExp(`^${index + 1}-[A-Za-z0-9._-]{1,64}$`));
        expect(readFileSync(file.path, 'utf8')).toBe(`body ${index}`);
      }
      // The report reads copies of its own: a test that deletes its files right away leaves them readable.
      for (const file of files) rmSync(file.path);
      const reported = opened.events.flatMap((event) => event.type === 'download' ? [event] : []);
      expect(reported.map((event) => event.suggestedFilename)).toEqual(hostile);
      for (const [index, event] of reported.entries()) {
        expect(await event.data.text(), event.suggestedFilename).toBe(`body ${index}`);
      }
    } finally {
      reportRaw();
    }
  });

  it('keeps a trigger error and removes the multi-download listener immediately', async () => {
    using off = vi.spyOn(root(), 'off');
    const failure = new TestError('ASSERTION_FAILED', 'trigger assertion');
    await expect(browser.waitForDownloads(async () => { throw failure; }, { count: 2, timeout: 30 })).rejects.toBe(failure);
    expect(off).toHaveBeenCalledWith('Browser.downloadWillBegin', expect.any(Function));
  });

  it('clears every test route, keeps configured headers, and can register again', async () => {
    await browser.route('**/api/**', route => route.fulfill({ body: 'mock-api' }));
    await browser.route(/\/echo$/, route => route.fulfill({ json: { intercepted: true } }));
    expect(await fetchText(`${origin}/api/quote`)).toBe('mock-api');
    await browser.unrouteAll();
    expect(await fetchText(`${origin}/api/quote`)).toBe('network:/api/quote');
    expect((await fetchEcho(`${origin}/echo`)).headers['x-gate']).toBe('open-sesame');
    await browser.unrouteAll();
    await browser.route('**/api/quote', route => route.fulfill({ body: 'new-mock' }));
    expect(await fetchText(`${origin}/api/quote`)).toBe('new-mock');
    await browser.unroute('**/api/quote');
    expect(await fetchText(`${origin}/api/quote`)).toBe('network:/api/quote');
  });

  it('routes real native dialogs by kind even when their messages are identical', async () => {
    const kinds: string[] = [];
    const off = await browser.onDialog(async dialog => {
      kinds.push(dialog.type);
      if (dialog.type === 'prompt') await dialog.accept('typed answer');
      else if (dialog.type === 'confirm') await dialog.dismiss();
      else await dialog.accept();
    });
    const answers = await browser.shown.evaluate(() => {
      window.alert('same message');
      return { confirmed: window.confirm('same message'), prompt: window.prompt('same message') };
    });
    expect(kinds).toEqual(['alert', 'confirm', 'prompt']);
    expect(answers).toEqual({ confirmed: false, prompt: 'typed answer' });
    await off();
  });

  it('completes a click when a beforeunload dialog is dismissed', async () => {
    await browser.route('/draft', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <title>Draft</title>
        <input id="note" type="text">
        <a id="leave" href="${origin}/other">Leave</a>
        <script>
          window.addEventListener('beforeunload', (event) => {
            event.preventDefault();
            event.returnValue = '';
          });
        </script>`,
    }));
    await browser.shown.navigate('/draft');
    const seen: string[] = [];
    const off = await browser.onDialog(async (dialog) => {
      seen.push(dialog.type);
      await dialog.dismiss();
    });
    try {
      const [input] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } } }, call({ timeoutMs: 5_000 }));
      await surface.perform(input!.ref, { kind: 'fill', value: 'unsaved', sensitive: false }, call({ timeoutMs: 5_000 }));
      const [link] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'link', exact: true } } }, call({ timeoutMs: 5_000 }));
      await surface.perform(link!.ref, { kind: 'tap' }, call({ timeoutMs: 5_000 }));
      expect(seen).toEqual(['beforeunload']);
      expect(await browser.shown.url()).toBe(`${origin}/draft`);
      expect(await browser.shown.title()).toBe('Draft');
    } finally {
      await off();
    }
  });

  it('reports ACTION_FAILED when navigate is cancelled by a dismissed beforeunload dialog', async () => {
    await browser.route('/draft-nav', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <title>Draft Nav</title>
        <input id="note" type="text">
        <script>
          window.addEventListener('beforeunload', (event) => {
            event.preventDefault();
            event.returnValue = '';
          });
        </script>`,
    }));
    await browser.shown.navigate('/draft-nav');
    const seen: string[] = [];
    const off = await browser.onDialog(async (dialog) => {
      seen.push(dialog.type);
      await dialog.dismiss();
    });
    try {
      const [input] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } } }, call({ timeoutMs: 5_000 }));
      await surface.perform(input!.ref, { kind: 'fill', value: 'unsaved', sensitive: false }, call({ timeoutMs: 5_000 }));
      await expect(browser.shown.navigate('/other')).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('net::ERR_ABORTED'),
      });
      expect(seen).toEqual(['beforeunload']);
      await expect(browser.shown.reload()).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('net::ERR_ABORTED'),
      });
      // Chromium can abort a back-to-back reload directly without re-showing beforeunload; every shown dialog must still be beforeunload.
      expect(seen.every((type) => type === 'beforeunload')).toBe(true);
      expect(await browser.shown.url()).toBe(`${origin}/draft-nav`);
    } finally {
      await off();
    }
  });

  it('reports ACTION_FAILED when back() is cancelled by a dismissed beforeunload dialog even if beforeunload calls replaceState', async () => {
    await browser.route('/draft-back', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <title>Draft Back</title>
        <input id="note" type="text">
        <script>
          window.addEventListener('beforeunload', (event) => {
            history.replaceState(null, '', '/draft-back?dirty=1');
            event.preventDefault();
            event.returnValue = '';
          });
        </script>`,
    }));
    await browser.shown.navigate('/');
    await browser.shown.navigate('/draft-back');
    const seen: string[] = [];
    const off = await browser.onDialog(async (dialog) => {
      seen.push(dialog.type);
      await dialog.dismiss();
    });
    try {
      const [input] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } } }, call({ timeoutMs: 5_000 }));
      await surface.perform(input!.ref, { kind: 'fill', value: 'unsaved', sensitive: false }, call({ timeoutMs: 5_000 }));
      await expect(browser.shown.back()).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('net::ERR_ABORTED'),
      });
      expect(seen).toEqual(['beforeunload']);
      expect(await browser.shown.url()).toContain('/draft-back');
    } finally {
      await off();
    }
  });

  it('does not abort reload when a second navigation triggers a dismissed beforeunload after commit', async () => {
    let releaseImage!: () => void;
    const imageReady = new Promise<void>((resolve) => { releaseImage = resolve; });
    await browser.route('/reload-commit-then-beforeunload', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <title>Reload Committed</title>
        <input id="note" type="text">
        <img src="/slow-reload-pixel.png">
        <script>
          window.addEventListener('beforeunload', (event) => {
            event.preventDefault();
            event.returnValue = '';
          });
        </script>`,
    }));
    let slowCount = 0;
    await browser.route('**/slow-reload-pixel.png', async (route) => {
      slowCount += 1;
      if (slowCount === 2) await imageReady;
      await route.fulfill({ status: 200, contentType: 'image/png', body: '' });
    });
    await browser.shown.navigate('/reload-commit-then-beforeunload');
    const seen: string[] = [];
    const off = await browser.onDialog(async (dialog) => {
      seen.push(dialog.type);
      await dialog.dismiss();
    });
    try {
      const reloading = browser.shown.reload();
      await vi.waitFor(() => expect(slowCount).toBe(2));
      // Trigger a user gesture and a second navigation while the committed reload is still waiting for load.
      const [input] = await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } } }, call({ timeoutMs: 5_000 }));
      await surface.perform(input!.ref, { kind: 'fill', value: 'dirty', sensitive: false }, call({ timeoutMs: 5_000 }));
      await page.evaluate(() => { setTimeout(() => { location.href = '/other'; }, 0); });
      await vi.waitFor(() => expect(seen).toEqual(['beforeunload']));
      releaseImage();
      await reloading;
      expect(await browser.shown.title()).toBe('Reload Committed');
    } finally {
      releaseImage();
      await off();
    }
  });

  it('succeeds on reload when a route aborts only a subresource', async () => {
    await browser.route('/gallery', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>Gallery</title><img src="/pixel.png">',
    }));
    await browser.route('**/pixel.png', (route) => route.abort());
    await browser.shown.navigate('/gallery');
    await browser.shown.reload();
    expect(await browser.shown.title()).toBe('Gallery');
  });

  it('answers with the route registered last when two fulfill', async () => {
    await browser.route('**/api/**', (route) => route.fulfill({ body: 'earlier' }));
    await browser.route('**/api/quote', (route) => route.fulfill({ body: 'later' }));
    expect(await fetchText(`${origin}/api/quote`)).toBe('later');
    expect(hits.get('/api/quote')).toBeUndefined();
  });

  /**
   * One grammar: each row answers the same through `route` (a fetch from the
   * page reaches the handler), `unroute` (the next fetch reaches the
   * network), and `waitForURL`, `waitForRequest`, and `waitForResponse`,
   * relative patterns resolved against the app's URL.
   */
  const SHARED_PATTERNS: readonly (readonly [pattern: string, pathname: string, matches: boolean])[] = [
    ['**/api/quote', '/api/quote', true],
    ['/api/quote', '/api/quote', true],
    ['/api/*', '/api/quote', true],
    ['/api/*', '/api/a/b', false],
    ['/api/**', '/api/a/b', true],
    ['**/api/{quote,flags}', '/api/flags', true],
    ['**/api/{quote,flags}', '/api/other', false],
    ['**/api/quote?id=*', '/api/quote?id=7', true],
    ['**/api/quote?id=?', '/api/quote?id=7', false],
    ['**/api/q?ote', '/api/quote', false],
    ['**/api/my file*', '/api/my%20file.txt', true],
    ["/api/quote?name=O'Neil*", "/api/quote?name=O'Neil*", true],
    ['/api/a`b*', '/api/a`b*', true],
    ['/api/quote#a*/../flags', '/api/flags', false],
  ];

  /** A miss is that call's timeout; any other rejection fails the row instead of reading as `false`. */
  const missed = (timeoutCode: string) => (error: { readonly code?: string }): false => {
    if (error.code !== timeoutCode) throw error;
    return false;
  };

  it.each(SHARED_PATTERNS)('reads %s against %s the same through route and URL, request, and response waits', async (pattern, pathname, expected) => {
    await browser.shown.navigate(pathname);
    const waited = await browser.shown.waitForURL(pattern, { timeout: 200 }).then(() => true, missed('ASSERTION_FAILED'));
    expect(waited, 'waitForURL').toBe(expected);
    await browser.route(pattern, (route) => route.fulfill({ body: 'routed' }));
    expect((await fetchText(`${origin}${pathname}`)) === 'routed', 'route').toBe(expected);
    await browser.unroute(pattern);
    const [requested, responded, body] = await Promise.all([
      browser.waitForRequest(pattern, { timeout: 300 }).then(() => true, missed('OPERATION_TIMEOUT')),
      browser.waitForResponse(pattern, { timeout: 300 }).then(() => true, missed('OPERATION_TIMEOUT')),
      fetchText(`${origin}${pathname}`),
    ]);
    expect(requested, 'waitForRequest').toBe(expected);
    expect(responded, 'waitForResponse').toBe(expected);
    expect(body, 'unroute').toBe(`network:${new URL(pathname, origin).pathname}`);
  });

  /** The context on a target with no `app.url`, whose base URL throws as the harness's does. */
  const noAppUrlBrowser = () => drive(surface, testStep(), urlResolver(appAt(undefined, { site: '127.0.0.1' })));

  it.each([
    ['an absolute URL', (): string | RegExp => `${origin}/api/quote`],
    ['a ** glob', (): string | RegExp => '**/api/quote'],
    ['a RegExp', (): string | RegExp => /\/api\/quote$/],
  ])('routes and waits on %s on a target with no app URL', async (_name, patternFor) => {
    const noAppUrl = noAppUrlBrowser();
    const pattern = patternFor();
    await noAppUrl.route(pattern, (route) => route.fulfill({ body: 'routed' }));
    const [response, body] = await Promise.all([noAppUrl.waitForResponse(pattern), fetchText(`${origin}/api/quote`)]);
    expect(body).toBe('routed');
    expect(response.url).toBe(`${origin}/api/quote`);
    await noAppUrl.unrouteAll();
    await page.goto(`${origin}/api/quote`);
    await noAppUrl.shown.waitForURL(pattern, { timeout: 1_000 });
  });

  it('refuses a bad { that resolving would drop, and registers no route', async () => {
    await expect(browser.route('/{bad/../api/quote', (route) => route.fulfill({ body: 'routed' }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await fetchText(`${origin}/api/quote`)).toBe('network:/api/quote');
  });

  it('refuses a relative pattern on a target with no app URL', async () => {
    const noAppUrl = noAppUrlBrowser();
    await expect(noAppUrl.route('/api/quote', (route) => route.continue())).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    await expect((async () => noAppUrl.shown.waitForURL('/api/quote', { timeout: 200 }))()).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
  });

  it('matches one method and lets another reach the network', async () => {
    await browser.route({ method: 'post', url: '**/api/orders' }, (route) => route.fulfill({ status: 201, json: { ok: true } }));
    const posted = await page.evaluate(async (url) => {
      const reply = await fetch(url, { method: 'POST', body: 'payload' });
      return { status: reply.status, body: await reply.text() };
    }, `${origin}/api/orders`);
    expect(posted).toEqual({ status: 201, body: '{"ok":true}' });
    expect(await fetchText(`${origin}/api/orders`)).toBe('network:/api/orders');
    expect(hits.get('/api/orders')).toBe(1);
  });

  it('matches a method-narrowed RegExp url', async () => {
    await browser.route({ method: 'POST', url: /\/api\/orders$/ }, (route) => route.fulfill({ body: 'post' }));
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('post');
    expect(await fetchText(`${origin}/api/orders`)).toBe('network:/api/orders');
  });

  it('matches a lowercase custom method', async () => {
    await browser.route({ method: 'PATCH', url: '**/api/orders' }, (route) => route.fulfill({ body: 'patched' }));
    const patched = await page.evaluate(async (url) => (await fetch(url, { method: 'patch' })).text(), `${origin}/api/orders`);
    expect(patched).toBe('patched');
  });

  it('a method-narrowed route steps aside for an older route', async () => {
    await browser.route('**/api/orders', (route) => route.fulfill({ body: 'any method' }));
    await browser.route({ method: 'POST', url: '**/api/orders' }, (route) => route.fulfill({ body: 'post' }));
    expect(await fetchText(`${origin}/api/orders`)).toBe('any method');
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('post');
  });

  it('a method-narrowed route steps aside for an older method-narrowed route', async () => {
    await browser.route({ method: 'GET', url: '**/api/orders' }, (route) => route.fulfill({ body: 'get' }));
    await browser.route({ method: 'POST', url: '**/api/orders' }, (route) => route.fulfill({ body: 'post' }));
    expect(await fetchText(`${origin}/api/orders`)).toBe('get');
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('post');
    const deleted = await page.evaluate(async (url) => (await fetch(url, { method: 'DELETE' })).text(), `${origin}/api/orders`);
    expect(deleted).toBe('network:/api/orders');
  });

  it('a method fallback reaches an older route that continues', async () => {
    await browser.route('**/echo', (route) => route.continue());
    await browser.route({ method: 'POST', url: '**/echo' }, (route) => route.fulfill({ body: 'post' }));
    const echo = await fetchEcho(`${origin}/echo`);
    expect(echo.method).toBe('GET');
    expect(echo.headers['x-gate']).toBe('open-sesame');
  });

  it('a method fallback reaches an older route that aborts', async () => {
    await browser.route('**/api/quote', (route) => route.abort());
    await browser.route({ method: 'POST', url: '**/api/quote' }, (route) => route.fulfill({ body: 'post' }));
    expect(await fetchText(`${origin}/api/quote`)).toBe('failed');
    expect(hits.get('/api/quote')).toBeUndefined();
  });

  it('a method mismatch lets the configured headers reach the network', async () => {
    await browser.route({ method: 'POST', url: '**/echo' }, (route) => route.fulfill({ body: 'post' }));
    const echo = await fetchEcho(`${origin}/echo`);
    expect(echo.method).toBe('GET');
    expect(echo.headers['x-gate']).toBe('open-sesame');
  });

  it('keeps a method-narrowed route across a restart', async () => {
    await browser.route({ method: 'POST', url: '**/api/orders' }, (route) => route.fulfill({ body: 'post' }));
    await surface.openApp({ restart: true }, call());
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('post');
  });

  it('unroutes a method-narrowed route without touching a URL-only one', async () => {
    await browser.route('**/api/orders', (route) => route.fulfill({ body: 'any method' }));
    await browser.route({ method: 'POST', url: '**/api/orders' }, (route) => route.fulfill({ body: 'post' }));
    await browser.unroute({ method: 'post', url: '**/api/orders' });
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('any method');
  });

  it('unrouting a URL only leaves a method-narrowed route', async () => {
    await browser.route({ method: 'POST', url: '**/api/orders' }, (route) => route.fulfill({ body: 'post' }));
    await browser.unroute('**/api/orders');
    const posted = await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), `${origin}/api/orders`);
    expect(posted).toBe('post');
  });

  it('waits for a response of one method, ignoring another', async () => {
    const pending = browser.waitForResponse({ method: 'POST', url: '**/echo' });
    await fetchText(`${origin}/echo`);
    await page.evaluate(async (url) => {
      await fetch(url, { method: 'POST', body: 'other' });
    }, `${origin}/api/other`);
    const posted = page.evaluate(async (url) => {
      await fetch(url, { method: 'POST', body: 'payload' });
    }, `${origin}/echo`);
    const response = await pending;
    expect(response.url).toBe(`${origin}/echo`);
    expect(await response.json()).toMatchObject({ path: '/echo', method: 'POST', body: 'payload' });
    await posted;
  });

  it('labels a method-narrowed pattern with its method and URL', async () => {
    const cyclic: { method: string; url?: unknown } = { method: 'POST' };
    cyclic.url = cyclic;
    const patterns: unknown[] = [{ method: 'post', url: '**/api/orders' }, { method: 'POST', url: /orders$/ }, { method: 'POST', url: Object.create(null) }, cyclic];
    for (const pattern of patterns) {
      await Promise.resolve().then(() => untyped(browser.route, pattern, () => undefined)).catch(() => undefined);
    }
    expect(steps.filter((step) => step.name === 'context.route').map((step) => step.label)).toEqual([
      'POST "**/api/orders"',
      'POST /orders$/',
      'POST an object',
      'POST an object',
    ]);
  });

  const members = [
    ['context.route', (pattern: unknown) => untyped(browser.route, pattern, () => undefined)],
    ['context.unroute', (pattern: unknown) => untyped(browser.unroute, pattern)],
    ['context.waitForResponse', (pattern: unknown) => untyped(browser.waitForResponse, pattern)],
    ['context.waitForRequest', (pattern: unknown) => untyped(browser.waitForRequest, pattern)],
  ] as const;

  it.each(members)('%s rejects invalid method-narrowed patterns', async (api, register) => {
    const cases = [
      [{}, api.startsWith('context.waitFor')
        ? 'must be a string, RegExp, { method, url }, or a predicate function; got an object'
        : 'must be a string, RegExp, or { method, url }; got an object'],
      [{ method: 'POST' }, 'requires url'],
      [{ url: '**/api/orders' }, 'requires method'],
      [{ method: '', url: '**/api/orders' }, 'got ""'],
      [{ method: 'PO ST', url: '**/api/orders' }, 'got "PO ST"'],
      [{ method: 'POST', url: '**/api/orders', times: 1 }, 'has unknown key "times"'],
      [{ method: 'POST', url: 42 }, 'url must be a string or RegExp, got 42'],
    ] as const;
    for (const [pattern, message] of cases) {
      let caught: unknown;
      try {
        await register(pattern);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect((caught as Error).message).toContain(`${api} pattern`);
      expect((caught as Error).message).toContain(message);
    }
  });

  it('continue goes to the network past an earlier route', async () => {
    let earlier = 0;
    await browser.route('**/api/**', (route) => {
      earlier += 1;
      return route.fulfill({ body: 'earlier' });
    });
    await browser.route('**/api/quote', (route) => route.continue());
    expect(await fetchText(`${origin}/api/quote`)).toBe('network:/api/quote');
    expect(earlier).toBe(0);
    expect(hits.get('/api/quote')).toBe(1);
  });

  it('fallback hands the request to the route before it', async () => {
    await browser.route('**/api/**', (route) => route.fulfill({ body: 'earlier' }));
    await browser.route('**/api/quote', (route) => route.fallback());
    expect(await fetchText(`${origin}/api/quote`)).toBe('earlier');
    expect(hits.get('/api/quote')).toBeUndefined();
  });

  it.each([
    ['continue', (route: WebRoute) => route.continue()],
    ['fallback', (route: WebRoute) => route.fallback()],
  ])('keeps the configured header through %s', async (_name, decide) => {
    await browser.route('**/echo', decide);
    const echo = await fetchEcho(`${origin}/echo`);
    expect(echo.headers['x-gate']).toBe('open-sesame');
  });

  it('continue replaces the request headers and adds the configured header on top', async () => {
    await browser.route('**/echo', (route) =>
      route.continue({ headers: { ...route.request.headers, 'X-Added': 'yes', 'X-GATE': 'forged' } }));
    const echo = await fetchEcho(`${origin}/echo`);
    expect(echo.headers['x-added']).toBe('yes');
    expect(echo.headers['x-gate']).toBe('open-sesame');
  });

  it.each([
    ['the request', '/echo'],
    ['a redirect', '/redirect'],
  ])('continue drops a header set to undefined on %s', async (_name, target) => {
    await browser.route(`**${target}`, (route) =>
      route.continue({ headers: { ...route.request.headers, 'x-drop': undefined, 'x-keep': 'yes' } }));
    const echo = JSON.parse(await page.evaluate(
      (url) => fetch(url, { headers: { 'x-drop': 'a' } }).then((reply) => reply.text()),
      `${origin}${target}`,
    )) as Echo;
    expect(echo.path).toBe('/echo');
    expect(echo.headers['x-drop']).toBeUndefined();
    expect(echo.headers['x-keep']).toBe('yes');
    expect(echo.headers['x-gate']).toBe('open-sesame');
  });

  it('continue sends a rewritten url, method, and body without touching the original', async () => {
    await browser.route('**/api/quote', (route) =>
      route.continue({ url: '/echo', method: 'PUT', postData: 'payload' }));
    const echo = await fetchEcho(`${origin}/api/quote`, { method: 'POST', body: 'original' });
    expect([echo.path, echo.method, echo.body]).toEqual(['/echo', 'PUT', 'payload']);
    expect(echo.headers['x-gate']).toBe('open-sesame');
    expect(hits.get('/api/quote')).toBeUndefined();
    expect(hits.get('/echo')).toBe(1);
  });

  it('continue to another port on the same host leaves the configured header behind, and to a listed origin keeps it', async () => {
    await browser.route('**/api/unlisted', (route) => route.continue({ url: `${unlistedOrigin}/echo` }));
    await browser.route('**/api/listed', (route) => route.continue({ url: `${listedOrigin}/echo` }));
    expect((await fetchEcho(`${origin}/api/unlisted`)).headers['x-gate']).toBeUndefined();
    expect((await fetchEcho(`${origin}/api/listed`)).headers['x-gate']).toBe('open-sesame');
  });

  it('fetch sends the configured header to a listed origin, not another port on the same host', async () => {
    const sent = new Map<string, string | undefined>();
    await browser.route('**/echo', async (route) => {
      const echo = await (await route.fetch()).json<Echo>();
      sent.set(new URL(route.request.url).origin, echo.headers['x-gate']);
      await route.fulfill({ body: '' });
    });
    // Cross-origin from the page, so the fulfilled reply fails CORS; the route has already read the echo.
    for (const target of [unlistedOrigin, listedOrigin]) {
      await page.evaluate((url) => fetch(url).then(() => undefined, () => undefined), `${target}/echo`);
    }
    expect(Object.fromEntries(sent)).toEqual({ [unlistedOrigin]: undefined, [listedOrigin]: 'open-sesame' });
  });

  it('continue to another origin leaves the configured header behind', async () => {
    await browser.route('**/api/quote', (route) => route.continue({ url: `${otherOrigin}/echo` }));
    const echo = await fetchEcho(`${origin}/api/quote`);
    expect(echo.headers.host).toBe(`localhost:${new URL(origin).port}`);
    expect(echo.headers['x-gate']).toBeUndefined();
    expect(hits.get('/api/quote')).toBeUndefined();
  });

  it.each([
    ['a forbidden scheme', 'file:///etc/hosts', 'POLICY_DENIED', 'forbidden URL scheme: file:'],
    ['a wrapped scheme', 'view-source:file:///etc/hosts', 'POLICY_DENIED', 'forbidden URL scheme: view-source:'],
    ['about:blank', 'about:blank', 'INVALID_ARGUMENT', "route.continue url must keep the request's http: scheme; got about:"],
    ['another scheme', 'https://127.0.0.1/echo', 'INVALID_ARGUMENT', "route.continue url must keep the request's http: scheme; got https:"],
  ])('continue to %s aborts the request and reports the failure', async (_name, url, code, message) => {
    await browser.route('**/api/quote', (route) => route.continue({ url }));
    expect(await fetchText(`${origin}/api/quote`)).toBe('failed');
    expect(hits.get('/api/quote')).toBeUndefined();
    expect(await reportedFailure()).toMatchObject({ code, message });
  });

  it('fulfills a project file with its bytes and a type from its extension', async () => {
    await browser.route('**/api/quote', (route) => route.fulfill({ path: 'quote.json' }));
    expect(await fetchReply(`${origin}/api/quote`)).toEqual({ contentType: 'application/json', body: '{"cents":4200}\n' });
    expect(hits.get('/api/quote')).toBeUndefined();
  });

  it.each([
    ['a Buffer', Buffer.from(ALL_BYTES)],
    ['a Uint8Array view', new Uint8Array([0xff, ...ALL_BYTES, 0xff]).subarray(1, 257)],
  ])('fulfills %s body byte for byte', async (_name, body) => {
    await browser.route('**/api/quote', (route) => route.fulfill({ body }));
    expect(await fetchBytes(`${origin}/api/quote`)).toEqual([...ALL_BYTES]);
  });

  it('fetches upstream bytes and fulfills them unchanged', async () => {
    await browser.route('**/binary', async (route) => {
      const upstream = await route.fetch();
      await route.fulfill({ headers: upstream.headers, body: await upstream.body() });
    });
    expect(await fetchBytes(`${origin}/binary`)).toEqual([...ALL_BYTES]);
  });

  it('fulfills a newline-joined set-cookie as one cookie per line', async () => {
    await browser.route('**/api/quote', (route) =>
      route.fulfill({ headers: { 'Set-Cookie': 'a=b\nc=d; Path=/' }, body: '' }));
    await fetchText(`${origin}/api/quote`);
    expect((await browser.cookies()).map(({ name, value }) => `${name}=${value}`).toSorted()).toEqual(['a=b', 'c=d']);
  });

  it('fulfills under the given contentType or a content-type header', async () => {
    await browser.route('**/api/quote', (route) => route.fulfill({ json: { cents: 1 }, contentType: 'application/vnd.quote+json' }));
    expect(await fetchReply(`${origin}/api/quote`)).toEqual({ contentType: 'application/vnd.quote+json', body: '{"cents":1}' });
    await browser.route('**/api/quote', (route) => route.fulfill({ path: 'quote.json', headers: { 'Content-Type': 'text/plain' } }));
    expect(await fetchReply(`${origin}/api/quote`)).toEqual({ contentType: 'text/plain', body: '{"cents":4200}\n' });
  });

  it.each([
    ['an unknown fulfill key', (route: WebRoute) => untyped(route.fulfill, { bodyy: 'typo' }),
      'route.fulfill options has no key "bodyy"; it takes status, headers, contentType, json, body, path'],
    ['two fulfill sources', (route: WebRoute) => untyped(route.fulfill, { body: 'a', json: { b: 1 } }),
      'route.fulfill takes one of json, body, or path; got json and body'],
    ['a missing fulfill file', (route: WebRoute) => route.fulfill({ path: 'missing.json' }),
      `route.fulfill path is not a readable file: ${path.join(projectRoot, 'missing.json')}`],
    ['a fulfill status out of range', (route: WebRoute) => route.fulfill({ status: 42 }),
      'route.fulfill status must be an integer from 100 to 599'],
    ['an unknown continue key', (route: WebRoute) => untyped(route.continue, { urll: '/echo' }),
      'route.continue options has no key "urll"; it takes url, method, headers, postData'],
    ['non-string continue headers', (route: WebRoute) => untyped(route.continue, { headers: { 'x-n': 1 } }),
      'route.continue header "x-n" must be a string, got number'],
    ['a continue header name outside the token grammar', (route: WebRoute) => route.continue({ headers: { 'x a': 'b' } }),
      'route.continue has an invalid header name: "x a"'],
    ['a line break in a fulfill header value', (route: WebRoute) => route.fulfill({ headers: { 'x-a': 'b\r\nset-cookie: c=d' } }),
      'route.fulfill header "x-a" must not contain a control character'],
    ['a carriage return in a set-cookie line', (route: WebRoute) => route.fulfill({ headers: { 'set-cookie': 'a=b\r\nx-a: c' } }),
      'route.fulfill header "set-cookie" must not contain a control character'],
    ['an undefined fulfill header', (route: WebRoute) => untyped(route.fulfill, { headers: { 'x-a': undefined } }),
      'route.fulfill header "x-a" must be a string, got undefined'],
    ['a line break in a continue header value', (route: WebRoute) => route.continue({ headers: { 'set-cookie': 'a=b\nc=d' } }),
      'route.continue header "set-cookie" must not contain a control character'],
    ['a fulfill body that is neither text nor bytes', (route: WebRoute) => untyped(route.fulfill, { body: 42 }),
      'route.fulfill body must be a string, Buffer, or Uint8Array'],
    ['an abort error code', (route: WebRoute) => untyped(route.abort, 'failed'),
      'route.abort() takes no arguments'],
  ])('rejects %s before deciding, and aborts the request', async (_name, decide, message) => {
    await browser.route('**/api/quote', decide);
    expect(await fetchText(`${origin}/api/quote`)).toBe('failed');
    expect(hits.get('/api/quote')).toBeUndefined();
    expect(await reportedFailure()).toMatchObject({ code: 'INVALID_ARGUMENT', message });
  });

  it('aborts the request when the handler returns without deciding, and reports the failure', async () => {
    await browser.route('**/api/quote', () => undefined);
    expect(await fetchText(`${origin}/api/quote`)).toBe('failed');
    expect(hits.get('/api/quote')).toBeUndefined();
    expect(await reportedFailure()).toMatchObject({
      code: 'ACTION_FAILED',
      message: 'route handler returned without calling fulfill, continue, fallback, or abort',
    });
  });

  it('keeps the first decision when the handler decides twice, and reports the failure', async () => {
    await browser.route('**/api/quote', (route) => {
      void route.fulfill({ body: 'first' });
      return route.fulfill({ body: 'second' });
    });
    expect(await fetchText(`${origin}/api/quote`)).toBe('first');
    expect(await reportedFailure()).toMatchObject({
      code: 'ACTION_FAILED',
      message: 'route handler already decided; fulfill called twice',
    });
  });

  it('fails a navigation its route aborted as an action failure, not an engine fault', async () => {
    await browser.route('**/aborted', (route) => route.abort());
    await expect(browser.shown.navigate(`${origin}/aborted`)).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining(`navigation failed: a route aborted the request for ${origin}/aborted`),
    });
  });

  it('fails a navigation its route refused, and reports the route error that aborted it', async () => {
    await browser.route('**/refused', (route) => route.fulfill({ headers: { 'bad name': 'x' } }));
    await expect(browser.shown.navigate(`${origin}/refused`)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await reportedFailure()).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('invalid header name: "bad name"'),
    });
    await expect(browser.shown.url()).resolves.toBe(`${origin}/`);
  });

  it('takes the decision the moment fulfill is called, awaited or not', async () => {
    await browser.route('**/api/quote', (route) => { void route.fulfill({ path: 'quote.json' }); });
    expect(await fetchText(`${origin}/api/quote`)).toBe('{"cents":4200}\n');
    await expect(browser.shown.url()).resolves.toBe(`${origin}/`);
  });

  it('sets a cookie with a relative url on the base URL', async () => {
    await browser.setCookies([{ name: 'flavor', value: 'oatmeal', url: '/' }]);
    const cookies = await browser.cookies();
    expect(cookies.map(({ name, value, domain, path: cookiePath }) => ({ name, value, domain, path: cookiePath })))
      .toEqual([{ name: 'flavor', value: 'oatmeal', domain: '127.0.0.1', path: '/' }]);
  });
});
