/**
 * A read the page's own navigation cuts off, such as a WebMCP listing right
 * after a tool that answered and then reloaded the page, is read again on the
 * new document instead of failing on the document being torn down. The
 * screenshot tests in `screenshot-navigation.test.ts` cover the retry itself:
 * a late navigation event, a race with no new document, and a page that
 * replaces its document during every read. These cover what a caller can
 * choose, what the read throws, and cancellation. The last covers
 * `throughNavigation`, which shares the rule for a replaced document.
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webkit, type Page } from 'playwright-core';
import { EngineError } from '@e2e-dev/core/engine';
import { missingBrowserLibraries } from '../../src/install.ts';
import { readThroughNavigation, throughNavigation } from '../../src/navigation-reads.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle, type AnyWorker, playwrightOf } from '../helpers/harness.ts';

let hasWebKit = existsSync(webkit.executablePath());
if (hasWebKit && process.platform === 'linux') {
  // WebKit can use a wrapper script, which ldd cannot inspect.
  const missing = await missingBrowserLibraries('webkit', process.env, false);
  const browser = missing.length === 0 ? await webkit.launch({ timeout: 10_000 }).catch(() => undefined) : undefined;
  hasWebKit = browser !== undefined;
  await browser?.close();
}

/** The race Playwright reports when the document a read runs in is replaced. */
const RACE = 'page.evaluate: Execution context was destroyed, most likely because of a navigation';

/** How long `/slow-image` takes, which holds back the `load` of `/late-load`. */
const SLOW_IMAGE_MS = 300;

/**
 * `/page?name=<name>` is titled `<name>`. `/late-load` is titled `loading`
 * until its `load` event, which a slow image holds back. `/hung-load` never
 * fires `load`: its image never answers. `/framed` holds a frame.
 */
function startServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://host');
    if (url.pathname === '/slow-image') {
      setTimeout(() => response.writeHead(204).end(), SLOW_IMAGE_MS);
      return;
    }
    if (url.pathname === '/hung-image') return;
    response.writeHead(200, { 'content-type': 'text/html' });
    if (url.pathname === '/late-load') {
      response.end(`<!doctype html><title>loading</title><img src="/slow-image">
        <script>addEventListener('load', () => { document.title = 'loaded'; });</script>`);
    } else if (url.pathname === '/hung-load') {
      response.end('<!doctype html><title>hung</title><img src="/hung-image">');
    } else if (url.pathname === '/framed') {
      response.end('<!doctype html><title>framed</title><iframe srcdoc="<p>frame</p>"></iframe>');
    } else {
      response.end(`<!doctype html><title>${url.searchParams.get('name') ?? 'page'}</title>`);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

describe.runIf(hasWebKit)('readThroughNavigation', () => {
  const operation = (timeoutMs = 10_000) => call({ timeoutMs });
  let server: Server;
  let origin: string;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let page: Page;

  /** Sends the page to `pathname` from inside it and returns once the new document has committed, before it loads. */
  const leaveTo = async (pathname: string): Promise<void> => {
    await page.evaluate((target) => { location.href = target; }, pathname);
    await page.waitForURL(`${origin}${pathname}`, { waitUntil: 'commit' });
  };

  /** A read that fails with `failure` after the page left for `pathname` the first time, and reads the title after that. */
  const cutOffOnce = (pathname: string, failure: Error) => {
    const read = vi.fn(async () => {
      if (read.mock.calls.length > 1) return page.title();
      await leaveTo(pathname);
      throw failure;
    });
    return read;
  };

  beforeAll(async () => {
    ({ server, origin } = await startServer());
    ({ worker } = await startWorker({ browser: 'webkit', viewport: { width: 320, height: 200 } }, { app: appAt(`${origin}/`) }));
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    page = await playwrightOf(opened.handle).ensurePage();
    await page.goto(`${origin}/page?name=first`);
  });

  afterEach(async () => {
    await opened?.close();
  });

  afterAll(async () => {
    await worker?.dispose({ signal: AbortSignal.timeout(10_000) });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reads the new document once it has loaded, with waitForMainFrameLoad', async () => {
    const read = cutOffOnce('/late-load', new Error(RACE));
    await expect(readThroughNavigation(page, operation(), 'read', read, { waitForMainFrameLoad: true })).resolves.toBe('loaded');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads the new document at once without waitForMainFrameLoad', async () => {
    const read = cutOffOnce('/late-load', new Error(RACE));
    await expect(readThroughNavigation(page, operation(), 'read', read)).resolves.toBe('loading');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('counts no frame inside the page as a new document with waitForMainFrameLoad, read once', async () => {
    await page.goto(`${origin}/framed`);
    const read = vi.fn(async () => {
      await page.evaluate(() => { document.querySelector('iframe')?.remove(); });
      throw new Error(RACE);
    });
    await expect(readThroughNavigation(page, operation(), 'read', read, { waitForMainFrameLoad: true })).rejects.toThrow(RACE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('times out when the new document never finishes loading, read once', async () => {
    const read = cutOffOnce('/hung-load', new Error(RACE));
    await expect(readThroughNavigation(page, operation(1_000), 'read', read, { waitForMainFrameLoad: true })).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
      retryable: false,
      message: 'read timed out after 1000ms while the page replaced its document',
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads again after any failure while the page replaced its document', async () => {
    const read = cutOffOnce('/page?name=second', new Error('Protocol error: Cannot find context with specified id'));
    await expect(readThroughNavigation(page, operation(), 'read', read)).resolves.toBe('second');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('throws a classified failure as it is, even when the page replaced its document, read once', async () => {
    const failure = new EngineError('UNSUPPORTED_CAPABILITY', RACE, { retryable: false });
    const read = cutOffOnce('/page?name=second', failure);
    await expect(readThroughNavigation(page, operation(), 'read', read)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads no more once the operation is aborted while it waits for the navigation event', async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => {
      // As in the screenshot tests: on a timer, so the event lands while the catch waits for it.
      setTimeout(() => {
        controller.abort();
        (page as unknown as EventEmitter).emit('framenavigated', page.mainFrame());
      }, 0);
      throw new Error(RACE);
    });
    await expect(readThroughNavigation(page, { ...operation(), signal: controller.signal }, 'read', read)).rejects.toThrow(RACE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads no more once the operation is aborted while the new document loads', async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => {
      if (read.mock.calls.length > 1) return page.title();
      await leaveTo('/late-load');
      setTimeout(() => controller.abort(), SLOW_IMAGE_MS / 3);
      throw new Error(RACE);
    });
    await expect(readThroughNavigation(page, { ...operation(), signal: controller.signal }, 'read', read, { waitForMainFrameLoad: true })).rejects.toThrow(RACE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('throughNavigation throws a classified failure without waiting for the new document to load', async () => {
    const failure = new EngineError('UNSUPPORTED_CAPABILITY', RACE, { retryable: false });
    const started = Date.now();
    await expect(throughNavigation(page, operation(5_000), async () => {
      await leaveTo('/hung-load');
      throw failure;
    })).rejects.toBe(failure);
    // A wait for `/hung-load` to load would last the whole 5s budget.
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
