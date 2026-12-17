/**
 * The CDP-attach seam end to end: a real Chrome is launched out-of-band with
 * remote debugging, the engine attaches to it through `connect.cdpEndpoint`
 * instead of launching its own, drives a context over that connection,
 * and on dispose detaches without killing the remote the host owns. This is
 * the exact shape a hosted-browser engine (a per-run cloud session) uses.
 */

import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineDisposeOptions } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { driverOf, call, openHandle, startWorker } from '../helpers/harness.ts';

function cleanup(): EngineDisposeOptions {
  return { signal: AbortSignal.timeout(30_000) };
}

const operation = () => call({ timeoutMs: 30_000 });

describe('web engine over CDP', () => {
  let app: FixtureApp;
  let chrome: RemoteChrome;

  beforeAll(async () => {
    app = await startFixtureApp();
    chrome = await launchRemoteChrome();
  }, 60_000);

  afterAll(async () => {
    // beforeAll may have failed part-way; tear down only what exists.
    await app?.close();
    if (chrome !== undefined) await closeRemoteChrome(chrome);
  });

  it('attaches to the remote, drives a context, and detaches on dispose without killing it', async () => {
    let resolved = 0;
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          return chrome.endpoint;
        },
      },
    });

    const { worker } = await startWorker(engine);
    expect(resolved).toBe(1);

    try {
      const { handle, close } = await openHandle(worker);
      await handle.navigate({ url: `${app.url}/` }, operation());
      const headings = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
        operation(),
      );
      // Proof the context ran over the attached remote, not a local launch.
      expect(headings[0]?.name).toBe('Home');
      expect((await handle.observe({}, operation())).location).toBe(`${app.url}/`);
      await close();
    } finally {
      await worker.dispose(cleanup());
    }

    // Dispose detaches the CDP session; the remote the host owns is still alive.
    expect(chrome.proc.exitCode).toBeNull();
  }, 60_000);

  it('moves through history on the attached remote, and refuses a forward with no page after the current one', async () => {
    const { worker } = await startWorker({ app: { url: app.url }, connect: { cdpEndpoint: () => chrome.endpoint } });
    try {
      const { handle, close } = await openHandle(worker);
      const browser = driverOf(handle, [], { action: 30_000, test: 30_000 });
      await browser.shown.navigate('/');
      await browser.shown.evaluate(() => {
        history.pushState({}, '', '/next');
        return null;
      });
      await handle.back(operation());
      expect(await browser.shown.url()).toBe(`${app.url}/`);
      await browser.shown.forward();
      expect(await browser.shown.url()).toBe(`${app.url}/next`);
      await expect(browser.shown.forward()).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: 'the tab has no page to go forward to' });
      expect(await browser.shown.url()).toBe(`${app.url}/next`);
      await close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 60_000);

  it('reacquires a dropped remote at the next context by resolving the endpoint again', async () => {
    let current = chrome;
    let resolved = 0;
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          return current.endpoint;
        },
      },
    });
    const { worker } = await startWorker(engine);
    try {
      const first = await openHandle(worker);
      await first.handle.navigate({ url: `${app.url}/` }, operation());
      await first.close();
      expect(resolved).toBe(1);

      // The host's session goes away: kill the remote and stand up a fresh one
      // at a new endpoint, the way a per-run cloud session is re-provisioned.
      await closeRemoteChrome(chrome);
      expect(existsSync(chrome.userDataDir)).toBe(false);
      const replacement = await launchRemoteChrome();
      current = replacement;
      chrome = replacement;

      // The next context must not fail on the dead browser: it reacquires,
      // running the resolver again, and works over the new session.
      const second = await openHandle(worker);
      expect(resolved).toBe(2);
      await second.handle.navigate({ url: `${app.url}/` }, operation());
      const headings = await second.handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
        operation(),
      );
      expect(headings[0]?.name).toBe('Home');
      await second.close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 90_000);

  it('never caches a browser that connects after the start was cancelled', async () => {
    let resolved = 0;
    const controller = new AbortController();
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          // Cancel right after the endpoint is handed back, so the attach
          // completes into an already-aborted start.
          queueMicrotask(() => controller.abort());
          return chrome.endpoint;
        },
      },
    });
    await expect(startWorker(engine, { signal: controller.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(resolved).toBe(1);

    // A fresh start must provision again. Were the late browser cached, the pool
    // would hand it back without consulting the resolver.
    const { worker } = await startWorker(engine);
    try {
      expect(resolved).toBe(2);
    } finally {
      await worker.dispose(cleanup());
    }
    // And the remote the host owns was detached, not killed.
    expect(chrome.proc.exitCode).toBeNull();
  }, 60_000);
});
