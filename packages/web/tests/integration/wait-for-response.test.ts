import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTimeout, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { PageResponse, WebRequest } from '../../src/browser.ts';
import { urlResolver } from '../../src/page-members.ts';
import { call, testPage, type TestPage, drive, appAt, openHandle, startWorker, type OpenedHandle, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

/**
 * One origin with a body for every outcome `waitForResponse` reports: a full
 * JSON body, a genuinely empty body under 200 and 204, a redirect whose body
 * the browser drops, and a body cut short by a connection reset before the
 * declared `Content-Length` was sent, one whose body follows its headers
 * 800ms later, and one that never finishes. The fragment is flushed before the
 * reset so the browser has seen the headers and reports the response rather
 * than an empty reply.
 */
function startBodyServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    switch (request.url) {
      case '/api/held':
        // No headers until the test calls `releaseHeld`.
        held.push(response);
        return;
      case '/':
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<!doctype html><title>Bodies</title><h1>Bodies</h1>');
        return;
      case '/pwa':
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(PWA);
        return;
      case '/sw.js':
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.end(PASSTHROUGH_WORKER);
        return;
      case '/api/full':
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      case '/api/orders':
        response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method }));
        return;
      case '/api/empty':
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '0' });
        response.end();
        return;
      case '/api/no-content':
        response.writeHead(204);
        response.end();
        return;
      case '/api/redirect':
        response.writeHead(302, { location: '/api/full', 'content-type': 'text/plain' });
        response.end('moved');
        return;
      case '/api/slow':
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.flushHeaders();
        setTimeout(() => response.end('slow-body'), 800);
        return;
      case '/api/endless':
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.write('a first chunk and never the rest');
        return;
      case '/api/cut':
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        response.write('{"partial":', () => {
          setTimeout(() => response.socket?.destroy(), 50);
        });
        return;
      default:
        response.writeHead(404);
        response.end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

/** A page that resolves `controlled` once the passthrough worker controls it. */
const PWA = `<!doctype html><title>PWA</title><h1>PWA</h1><script>
  window.controlled = navigator.serviceWorker.register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => navigator.serviceWorker.controller ?? new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    }))
    .then(() => true);
</script>`;

/**
 * Answers every request of its page with the network's answer, under a
 * header of its own: the response the page gets has `x-via`, and the one the
 * worker fetched for it has not.
 */
const PASSTHROUGH_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request).then((reply) => {
    const headers = new Headers(reply.headers);
    headers.set('x-via', 'worker');
    return new Response(reply.body, { status: reply.status, headers });
  }));
});
`;

/** Requests to `/api/held`, whose response has not started. */
const held: ServerResponse[] = [];

/** Answers every held request. */
function releaseHeld(): void {
  for (const response of held.splice(0)) response.end('released');
}

describe('context.waitForResponse and waitForRequest', () => {
  const signal = new AbortController().signal;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let surface: AnySurface;
  let server: Server;
  let origin: string;
  let page: TestPage;
  let browser: Driver;
  let operationBudgetMs: number;
  /** The signal each `browser` call's operation carries: the step's, which a test can abort. */
  let stepSignal: AbortSignal;

  beforeAll(async () => {
    ({ server, url: origin } = await startBodyServer());
    ({ worker } = await startWorker({}, { app: appAt(`${origin}/`) }));
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    surface = opened.handle;
    operationBudgetMs = 2_000;
    stepSignal = signal;
    // A step whose budget is the one a test names, else `operationBudgetMs`, and whose signal is `stepSignal`, which a test can abort.
    const step: EngineStepFactory = (options, run) => (...args) => {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      const timeoutMs = typeof declared === 'number' ? declared : operationBudgetMs;
      return Promise.resolve().then(() => run({ signal: stepSignal, timeoutMs, origin: 'test' }, ...args));
    };
    browser = drive(surface, step, urlResolver(surface.worker.app));
  });

  afterEach(async () => {
    releaseHeld();
    await opened.close();
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /**
   * Fires one page-side fetch that reads its body the way an app does and
   * returns the response `waitForResponse` observed for it.
   */
  async function observe(pathname: string, options?: { timeout: number }) {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    // The harness's step bound, as the fixture recorder applies it to every `browser` call.
    const bound = options?.timeout ?? 2_000;
    const [response] = await Promise.all([
      withTimeout(browser.waitForResponse(`**${pathname}`, options), bound, () => new Error(`step exceeded ${bound}ms`)),
      page.evaluate(
        (url) => { void fetch(url).then((reply) => reply.text()).catch(() => undefined); },
        `${origin}${pathname}`,
      ),
    ]);
    return response;
  }

  it('observes the first navigation before any page is open', async () => {
    const [response] = await Promise.all([
      browser.waitForResponse(`${origin}/`),
      browser.shown.navigate('/'),
    ]);
    expect(response.url).toBe(`${origin}/`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html');
    await expect(response.text()).resolves.toContain('<h1>Bodies</h1>');
    expect((await surface.screens.list(call())).screens).toHaveLength(1);
  });

  it('reads a full body as text and JSON', async () => {
    const response = await observe('/api/full');
    expect(response.status).toBe(200);
    expect([response.ok, response.statusText]).toEqual([true, 'OK']);
    await expect(response.text()).resolves.toBe('{"ok":true}');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it.each([
    ['/api/empty', 200],
    ['/api/no-content', 204],
  ])('resolves a genuinely empty body at %s to an empty string', async (pathname, status) => {
    const response = await observe(pathname);
    expect(response.status).toBe(status);
    await expect(response.text()).resolves.toBe('');
  });

  it('keeps the status of a body the connection cut short and rejects reading it', async () => {
    const response = await observe('/api/cut');
    expect(response.status).toBe(200);
    expect(response.url).toBe(`${origin}/api/cut`);
    expect(response.headers['content-length']).toBe('1000');
    await expect(response.text()).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'waitForResponse: response body could not be read: net::ERR_CONTENT_LENGTH_MISMATCH',
    });
    await expect(response.json()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('matches on headers before a slower body arrives and lets text() wait for it', async () => {
    const response = await observe('/api/slow', { timeout: 500 });
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('slow-body');
  });

  it('rejects reading a body that never finishes once its own read step\'s budget runs out', async () => {
    const response = await observe('/api/endless', { timeout: 2_000 });
    expect(response.status).toBe(200);
    // The read after the wait is a step on the action budget, a little short of it so the read names what it waited for.
    operationBudgetMs = 500;
    await expect(response.text()).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'waitForResponse: response body did not finish within 450ms',
    });
  });

  /** Opens the page, then runs `requests` in it without waiting on them, as an app's own fetches. */
  async function fire(requests: string): Promise<void> {
    await page.evaluate(`void (async () => { ${requests} })().catch(() => undefined)`);
  }

  it('returns the response a predicate accepts, the same object it saw, with its request', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    let seen: PageResponse | undefined;
    const [response] = await Promise.all([
      browser.waitForResponse((candidate) => {
        if (candidate.request.method !== 'POST') return false;
        seen = candidate;
        return true;
      }),
      fire(`await fetch('/api/orders'); await fetch('/api/orders', { method: 'POST', body: '{"sku":1}' });`),
    ]);
    expect(response).toBe(seen);
    expect(response.status).toBe(201);
    expect(response.request).toMatchObject({ url: `${origin}/api/orders`, method: 'POST', postData: '{"sku":1}' });
    await expect(response.json()).resolves.toEqual({ method: 'POST' });
  });

  it('takes an async predicate that reads bodies, bounded by the wait and not the action budget', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    operationBudgetMs = 300;
    const [response] = await Promise.all([
      browser.waitForResponse(async (candidate) => (await candidate.text()) === 'slow-body', { timeout: 2_000 }),
      fire(`await fetch('/api/full').then((r) => r.text()); await fetch('/api/slow').then((r) => r.text());`),
    ]);
    expect(response.url).toBe(`${origin}/api/slow`);
    await expect(response.text()).resolves.toBe('slow-body');
  });

  it('fails the wait with what a predicate throws, untouched', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const thrown = new Error('not this one');
    const [failure] = await Promise.all([
      browser.waitForResponse(() => { throw thrown; }).catch((caught: unknown) => caught),
      fire(`await fetch('/api/full');`),
    ]);
    expect(failure).toBe(thrown);
    expect(thrown.message).toBe('not this one');
    const [value] = await Promise.all([
      // oxlint-disable-next-line no-throw-literal -- a thrown non-Error is what the test checks
      browser.waitForRequest(async () => { throw 'a string'; }).catch((caught: unknown) => caught),
      fire(`await fetch('/api/full');`),
    ]);
    expect(value).toBe('a string');
  });

  it('cancels the body read of a response the wait passed over once it settles', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    let passedOver: unknown;
    const [response] = await Promise.all([
      browser.waitForResponse(async (candidate) => {
        if (candidate.url.endsWith('/api/endless')) {
          try {
            await candidate.text();
          } catch (cause) {
            passedOver = cause;
          }
          return false;
        }
        return candidate.url.endsWith('/api/full');
      }),
      fire(`void fetch('/api/endless').then((r) => r.text()); await new Promise((r) => setTimeout(r, 100)); await fetch('/api/full');`),
    ]);
    expect(response.url).toBe(`${origin}/api/full`);
    await vi.waitFor(() => expect(passedOver).toMatchObject({ code: 'CANCELLED' }));
  });

  it('reads the body of a response the wait passed over after it settles', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const seen: PageResponse[] = [];
    await Promise.all([
      browser.waitForResponse(async (candidate) => {
        seen.push(candidate);
        return candidate.url.includes('/api/') && (await candidate.json<{ method?: string }>()).method === 'POST';
      }),
      fire(`await fetch('/api/full').then((r) => r.text()); await fetch('/api/orders', { method: 'POST' }).then((r) => r.text());`),
    ]);
    const passedOver = seen.find((candidate) => candidate.url.endsWith('/api/full'));
    await expect(passedOver?.json()).resolves.toEqual({ ok: true });
  });

  it('keeps a read the predicate left pending on the response it returns', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    let pending: Promise<string> | undefined;
    const [response] = await Promise.all([
      browser.waitForResponse((candidate) => {
        if (!candidate.url.endsWith('/api/slow')) return false;
        pending = candidate.text();
        return true;
      }),
      fire(`await fetch('/api/slow').then((r) => r.text());`),
    ]);
    await expect(pending).resolves.toBe('slow-body');
    await expect(response.text()).resolves.toBe('slow-body');
  });

  it('keeps the timeout when a predicate throws after it', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const [failure] = await Promise.all([
      browser.waitForResponse(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        throw new Error('too late');
      }, { timeout: 200 }).catch((caught: unknown) => caught),
      fire(`await fetch('/api/full');`),
    ]);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // The late throw lands after the wait settled and must not surface anywhere.
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  it('stops listening once the step is aborted', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const step = new AbortController();
    stepSignal = step.signal;
    let calls = 0;
    const waits = [
      browser.waitForResponse(() => ++calls < 0).catch((caught: unknown) => caught),
      browser.waitForRequest(() => ++calls < 0).catch((caught: unknown) => caught),
    ];
    await page.evaluate(() => fetch('/api/full').then((reply) => reply.text()));
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    step.abort();
    for (const failure of await Promise.all(waits)) expect(failure).toMatchObject({ code: 'CANCELLED' });
    calls = 0;
    await page.evaluate(() => fetch('/api/full').then((reply) => reply.text()));
    expect(calls).toBe(0);
  });

  it('waits for a request before any page is open and returns the object its predicate saw', async () => {
    let seen: WebRequest | undefined;
    const [request] = await Promise.all([
      browser.waitForRequest((candidate) => {
        seen = candidate;
        // Truthy is enough, as in Playwright.
        return candidate.url as unknown as boolean;
      }),
      browser.shown.navigate('/'),
    ]);
    expect(request).toBe(seen);
    expect(request).toMatchObject({ url: `${origin}/`, method: 'GET' });
  });

  it('refuses an option it does not take', async () => {
    const options = { signal: new AbortController().signal } as unknown as { timeout: number };
    await expect(browser.waitForResponse('**/api/full', options)).rejects.toThrow('context.waitForResponse options has no key "signal"');
    await expect(browser.waitForRequest('**/api/full', options)).rejects.toThrow('context.waitForRequest options has no key "signal"');
  });

  it('resolves a request wait before the response starts', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const [request] = await Promise.all([
      browser.waitForRequest('**/api/held', { timeout: 2_000 }),
      fire(`void fetch('/api/held');`),
    ]);
    expect(request.url).toBe(`${origin}/api/held`);
    // The server still holds the response: a wait that needed it could only have timed out.
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(held[0]?.headersSent).toBe(false);
  });

  it('waits for a request by glob, method, and predicate', async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/`);
    const [byGlob, byMethod, byPredicate] = await Promise.all([
      browser.waitForRequest('**/api/endless'),
      browser.waitForRequest({ method: 'post', url: '**/api/orders' }),
      browser.waitForRequest((request) => request.postData === '{"sku":2}'),
      fire(`void fetch('/api/endless'); await fetch('/api/orders'); await fetch('/api/orders', { method: 'POST', body: '{"sku":2}' });`),
    ]);
    expect(byGlob).toMatchObject({ url: `${origin}/api/endless`, method: 'GET' });
    expect(byGlob.postData).toBeUndefined();
    expect(byMethod).toMatchObject({ method: 'POST', postData: '{"sku":2}' });
    expect(byPredicate).toMatchObject({ url: `${origin}/api/orders`, method: 'POST' });
    expect(byPredicate.headers['content-type']).toBe('text/plain;charset=UTF-8');
  });

  it("sees the requests and responses of a page a service worker controls, and not the worker's own fetches", async () => {
    page = await testPage(surface);
    await page.goto(`${origin}/pwa`);
    await page.evaluate('window.controlled');
    const requests: string[] = [];
    const responses: string[] = [];
    const last = (candidate: { readonly url: string }): boolean => candidate.url === `${origin}/api/empty`;
    const [byGlob] = await Promise.all([
      browser.waitForResponse('**/api/full'),
      browser.waitForRequest((request) => { requests.push(request.url); return last(request); }),
      browser.waitForResponse((response) => { responses.push(response.url); return last(response); }),
      fire(`await fetch('/api/full').then((r) => r.text()); await fetch('/api/empty');`),
    ]);
    // The page's response is the worker's; the one the worker got from the network came first and is not it.
    expect(byGlob.headers['x-via']).toBe('worker');
    await expect(byGlob.text()).resolves.toBe('{"ok":true}');
    expect(requests).toEqual([`${origin}/api/full`, `${origin}/api/empty`]);
    expect(responses).toEqual([`${origin}/api/full`, `${origin}/api/empty`]);
  });

  it('keeps the status of a redirect and rejects reading its body', async () => {
    const response = await observe('/api/redirect');
    expect(response.status).toBe(302);
    expect([response.ok, response.statusText]).toEqual([false, 'Found']);
    await expect(response.text()).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('Response body is unavailable for redirect responses'),
    });
  });
});
