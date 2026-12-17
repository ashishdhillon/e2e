/**
 * The tabs core reports on an observation, driven through core's session
 * over a real browser: the engine says them in its snapshot's `screens`, so
 * core never lists the screens after an observation. A listing would read
 * every tab's title and take the failure a dialog left for the next step.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIRST_SCREEN, type EngineCall, type EngineSessionHandle, type EngineRuntime } from '@e2e-dev/core/engine';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { testPage, appAt, call, startWorker, type AnySurface, type AnyWorker } from '../helpers/harness.ts';
import type { WebEngine } from '../../src/engine.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/home': '<!doctype html><title>Home</title><h1>Home</h1>',
  '/other': '<!doctype html><title>Other</title><h1>Other</h1>',
  // Its page stops answering once it has loaded, so it never says its title.
  '/busy': '<!doctype html><title>Busy</title><h1>Busy</h1><script>addEventListener("load", () => setTimeout(() => { for (;;); }, 0))</script>',
};

const at = (screenId?: string): EngineCall => call({ timeoutMs: 10_000, ...(screenId === undefined ? {} : { screenId }) });

interface Opened {
  readonly session: TargetSession;
  readonly handle: AnySurface;
  /** How many times core listed the screens. */
  readonly listed: () => number;
  /** Runs once after each observation the engine answers, before core gets it. */
  afterObserve(hook: () => Promise<void>): void;
}

describe('observation tabs', () => {
  let server: Server;
  let url: string;
  let engine: WebEngine;
  let worker: AnyWorker;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const page = PAGES[request.url ?? ''];
      response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(page ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ({ engine, worker } = await startWorker({}, { app: appAt(`${url}/`) }));
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Runs `body` on core's session over one web handle at `/home`, its observations and listings watched. */
  async function withSession(body: (opened: Opened) => Promise<void>): Promise<void> {
    let listed = 0;
    let hook: (() => Promise<void>) | undefined;
    let opened: AnySurface | undefined;
    const watched: EngineRuntime = {
      launch: async (options) => {
        const handle = await worker.launch(options);
        opened = handle;
        const screens = handle.screens;
        return new Proxy(handle, {
          get(target, key) {
            if (key === 'observe') {
              return async (...args: Parameters<NonNullable<EngineSessionHandle['observe']>>) => {
                const snapshot = await (target as EngineSessionHandle).observe!(...args);
                await hook?.();
                return snapshot;
              };
            }
            if (key === 'screens') return { ...screens, list: (listCall: EngineCall) => (listed += 1, screens.list(listCall)) };
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as EngineSessionHandle;
      },
      dispose: async () => undefined,
    };
    const { session, open } = createHandleSession({ engine, targetName: 'web', artifactsDir: tmpdir() });
    await open(watched, { signal: new AbortController().signal });
    try {
      await session.app.navigate(`${url}/home`, at());
      await body({
        session,
        handle: opened!,
        listed: () => listed,
        afterObserve: (next) => {
          hook = next;
        },
      });
    } finally {
      await session.close(at()).catch(() => undefined);
    }
  }

  it('fails the attempt with a dialog nothing answered that arrived while the page was observed', async () => {
    await withSession(async ({ session, handle, afterObserve }) => {
      afterObserve(async () => {
        afterObserve(async () => undefined);
        // The engine dismisses the alert and latches its failure for the next call; evaluate returns once it is dismissed.
        await (await testPage(handle)).evaluate(() => alert('nobody answers'));
      });
      await session.observe(at());
      await expect(session.settle(at())).rejects.toThrow(/unhandled alert dialog: nobody answers/);
    });
  });

  it('reports the place of the tab a call names, the first one included, not of the focused tab, and no tabs for one alone', async () => {
    await withSession(async ({ session, handle, listed }) => {
      expect((await session.observe(at())).tabs).toBeUndefined();
      const other = await handle.screens.open!(at());
      await session.app.navigate(`${url}/other`, at(other.id));
      expect((await session.observe(at())).tabs).toEqual({ count: 2, active: 0 });
      expect((await session.observe(at(other.id))).tabs).toEqual({ count: 2, active: 1 });
      await handle.screens.focus({ id: other.id }, at());
      expect((await session.observe(at())).tabs).toEqual({ count: 2, active: 1 });
      expect((await session.observe(at(FIRST_SCREEN))).tabs).toEqual({ count: 2, active: 0 });
      expect(listed()).toBe(0);
    });
  });

  it('observes the shown tab without asking a busy background tab its title', async () => {
    await withSession(async ({ session, handle, listed }) => {
      const busy = await handle.screens.open!(at());
      await session.app.navigate(`${url}/busy`, at(busy.id));
      const observation = await session.observe(at());
      expect(observation.location).toBe(`${url}/home`);
      expect(observation.tabs).toEqual({ count: 2, active: 0 });
      // A listing would wait up to a second for the busy tab's title.
      expect(listed()).toBe(0);
    });
  });
});
