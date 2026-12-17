/**
 * An artifact screenshot taken while the page navigates captures the
 * document showing, masked, instead of failing because the document its
 * masks were resolved in went away.
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webkit, type Page } from 'playwright-core';
import { missingBrowserLibraries } from '../../src/install.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker, playwrightOf } from '../helpers/harness.ts';

let hasWebKit = existsSync(webkit.executablePath());
if (hasWebKit && process.platform === 'linux') {
  // WebKit can use a wrapper script, which ldd cannot inspect.
  const missing = await missingBrowserLibraries('webkit', process.env, false);
  const browser = missing.length === 0 ? await webkit.launch({ timeout: 10_000 }).catch(() => undefined) : undefined;
  hasWebKit = browser !== undefined;
  await browser?.close();
}

// Caret cleanup awaits a frame evaluate before a capture rejection reaches the
// caller, which lets a short timer fire before the retry decides. This file
// asserts masks, not the caret, so the capture rejection propagates at once.
vi.mock('../../src/screenshot-caret.ts', () => ({
  withHiddenCaret: <T,>(_page: unknown, capture: () => Promise<T>): Promise<T> => capture(),
}));

/** The race Playwright reports when the document a capture's masks were resolved in is replaced. */
const RACE = 'page.screenshot: Execution context was destroyed, most likely because of a navigation';

/** `/hop?n=<n>` holds a white password field on a white page and moves on to the next hop a moment after it loads, up to 40. */
function startHoppingServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const hop = Number(new URL(request.url ?? '/', 'http://host').searchParams.get('n') ?? '0');
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><title>Hop ${hop}</title>
      <style>body { margin: 0; background: #fff; } input { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; border: 0; background: #fff; color: #fff; }</style>
      <input type="password" value="hunter22">
      <script>if (${hop} < 40) setTimeout(() => { location.href = '/hop?n=${hop + 1}'; }, 1);</script>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

const operation = (timeoutMs = 10_000) => call({ timeoutMs });
const viewport = { width: 320, height: 200 };
let server: Server;
let origin: string;

beforeAll(async () => {
  ({ server, origin } = await startHoppingServer());
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Checks that the password field is black and the surrounding page stays white. */
async function expectMaskedShot(surface: AnySurface): Promise<void> {
  const image = decodePng(await blobBytes(surface.artifacts.screenshot({}, operation())));
  expect(image.pixelAt(80, 40)).toEqual([0, 0, 0, 255]);
  expect(image.pixelAt(200, 150)).toEqual([255, 255, 255, 255]);
}

it('captures each screenshot, masked, while the page hops between documents', async () => {
  const { worker } = await startWorker({ viewport }, { app: appAt(`${origin}/`) });
  try {
    const { handle } = await openHandle(worker);
    await handle.navigate({ url: `${origin}/hop?n=0` }, operation());
    for (let shot = 0; shot < 10; shot += 1) await expectMaskedShot(handle);
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
  }
});

describe.runIf(hasWebKit)('Playwright screenshot retries during navigation', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let surface: AnySurface;
  let page: Page;

  beforeAll(async () => {
    ({ worker } = await startWorker({ browser: 'webkit', viewport }, { app: appAt(`${origin}/`) }));
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    surface = opened.handle;
    page = await playwrightOf(surface).ensurePage();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await opened?.close();
  });

  afterAll(async () => {
    await worker?.dispose({ signal: AbortSignal.timeout(10_000) });
  });

  it('retries the capture when the navigation event arrives after the screenshot error', async () => {
    await page.goto(`${origin}/hop?n=40`);
    // The rejection reaches the catch as a microtask. Emitting on a timer is a
    // macrotask, so the event is not visible until the catch is waiting for it.
    const capture = vi.spyOn(page, 'screenshot').mockImplementationOnce(() => {
      setTimeout(() => {
        // The published Page type hides EventEmitter.emit. The object still emits.
        (page as unknown as EventEmitter).emit('framenavigated', page.mainFrame());
      }, 0);
      return Promise.reject(new Error(RACE));
    });
    await expectMaskedShot(surface);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it('takes the capture again, masked, of the document that replaced the one its masks were resolved in', async () => {
    await page.goto(`${origin}/hop?n=40`);
    const capture = vi.spyOn(page, 'screenshot').mockImplementationOnce(async () => {
      await page.goto(`${origin}/hop?n=40`);
      throw new Error(RACE);
    });
    await expectMaskedShot(surface);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it('fails with the race itself when no document was replaced, tried once', async () => {
    await page.goto(`${origin}/hop?n=40`);
    const capture = vi.spyOn(page, 'screenshot').mockRejectedValueOnce(new Error(RACE));
    await expect(surface.artifacts.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('times out when the page replaces its document during every capture until the step deadline', async () => {
    await page.goto(`${origin}/hop?n=40`);
    vi.spyOn(page, 'screenshot').mockImplementation(async () => {
      await page.goto(`${origin}/hop?n=40`);
      throw new Error(RACE);
    });
    await expect(surface.artifacts.screenshot({}, operation(1_000))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
  });

  it('keeps any other capture failure an engine failure, tried once', async () => {
    await page.goto(`${origin}/hop?n=40`);
    const capture = vi.spyOn(page, 'screenshot')
      .mockRejectedValueOnce(new Error('Target page, context or browser has been closed'));
    await expect(surface.artifacts.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
