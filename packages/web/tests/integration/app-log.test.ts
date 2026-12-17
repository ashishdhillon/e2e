/**
 * The app log: what a page does on its own while a handle is open reaches
 * core as one event each, from a real browser: console output, exceptions
 * nothing caught, requests that failed, responses with an error status, and
 * where the page went. A console line and an exception name the tab they
 * came from. A console echo of a failed load, a request the page
 * abandoned, and a navigation the engine made itself are left out, so each
 * event is one line. A traced handle reports the screen each action and
 * navigation left, and `info` says which browser it runs on.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineEvent, EngineSnapshot } from '@e2e-dev/core/engine';
import { driverOf, call, openHandle, startWorker } from '../helpers/harness.ts';

const PAGE = `<!doctype html><html><body><h1>Todos</h1><script>
  console.log('ready');
  console.warn('deprecated prop');
  console.error('failed to load todos');
  fetch('/api/todos');
  fetch('/api/missing');
  fetch('/api/reset').catch(() => undefined);
  setTimeout(() => { throw new RangeError('render loop exceeded'); }, 0);
</script></body></html>`;

const MOVING = `<!doctype html><html><body><h1>Moving</h1><button onclick="this.textContent = 'Counted'">Count</button><script>
  const frame = document.createElement('iframe');
  frame.name = 'pay';
  frame.src = '/embed';
  document.body.append(frame);
  setTimeout(() => { location.href = '/next'; }, 1000);
</script></body></html>`;

/** The pages a navigation lands on, each naming its own path; served from here, never from the request. */
const LANDINGS: Readonly<Record<string, string>> = Object.fromEntries(
  ['/next', '/tab', '/embed'].map((landing) => [
    landing,
    `<!doctype html><h1>${landing}</h1>${landing === '/next' ? `<button onclick="window.open('/tab', '_blank')">Help</button>` : ''}`,
  ]),
);

const operation = () => call({ timeoutMs: 30_000 });

/** The app log's events among everything a handle reported: console, page errors, and network. */
function logOf(events: readonly EngineEvent[]): EngineEvent[] {
  return events.filter((event) => event.type === 'console' || event.type === 'pageError' || event.type === 'network');
}

describe('app log', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(PAGE);
      } else if (request.url === '/moving') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(MOVING);
      } else if (request.url !== undefined && Object.hasOwn(LANDINGS, request.url)) {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(LANDINGS[request.url]);
      } else if (request.url === '/api/reset') {
        request.socket.destroy();
      } else if (request.url === '/api/todos') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{}');
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports console output, uncaught exceptions, and error responses, one event each', async () => {
    const { worker } = await startWorker({ app: { url: `${url}/` } });
    try {
      const opened = await openHandle(worker);
      try {
        const browser = driverOf(opened.handle, [], { action: 30_000, test: 30_000 });
        await browser.shown.navigate('/');
        await expect.poll(() => logOf(opened.events).length, { timeout: 5_000 }).toBeGreaterThanOrEqual(7);
        const entries = logOf(opened.events);
        const page = { screenId: 'tab-1', firstScreen: true };
        expect(entries).toEqual(expect.arrayContaining([
          { type: 'console', level: 'info', text: 'ready', ...page, location: { url: `${url}/`, line: 2, column: 11 } },
          { type: 'console', level: 'warning', text: 'deprecated prop', ...page, location: { url: `${url}/`, line: 3, column: 11 } },
          { type: 'console', level: 'error', text: 'failed to load todos', ...page, location: { url: `${url}/`, line: 4, column: 11 } },
          { type: 'network', method: 'GET', url: `${url}/api/todos`, status: 500, statusText: 'Internal Server Error' },
          { type: 'network', method: 'GET', url: `${url}/api/missing`, status: 404, statusText: 'Not Found' },
          { type: 'pageError', error: { name: 'RangeError', message: 'render loop exceeded', stack: expect.stringContaining('RangeError: render loop exceeded') }, ...page },
          { type: 'network', method: 'GET', url: `${url}/api/reset`, error: expect.stringMatching(/^net::ERR_/) },
        ]));
        expect(entries).toHaveLength(7);
        expect(entries.some((entry) => 'text' in entry && entry.text?.startsWith('Failed to load resource') === true)).toBe(false);
      } finally {
        await opened.close();
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('tells where the page went, apart from its own navigations, the screen each action left, and the browser', async () => {
    const { worker } = await startWorker({ app: { url: `${url}/` } });
    try {
      const opened = await openHandle(worker, { traced: true });
      const surface = opened.handle;
      const went = () => opened.events.flatMap((event) => event.type === 'navigation' ? [event.line] : []);
      const screens = (): EngineSnapshot[] => opened.events.flatMap((event) => event.type === 'snapshot' ? [event.snapshot] : []);
      try {
        await surface.navigate({ url: `${url}/moving` }, operation());
        expect(screens()).toHaveLength(1);
        expect(screens()[0]!.location).toBe(`${url}/moving`);
        // The screen is the trace's, never published: a ref from the observation acts after it, twice.
        const observed = await surface.observe({}, operation());
        const count = observed.root.children?.find((node) => node.role === 'button');
        await surface.perform(count!.ref, { kind: 'tap' }, operation());
        await surface.perform(count!.ref, { kind: 'tap' }, operation());
        expect(screens()).toHaveLength(3);
        await expect.poll(went, { timeout: 5_000 }).toContain(`navigated to ${url}/next`);
        const help = (await surface.observe({}, operation())).root.children?.find((node) => node.role === 'button');
        await surface.perform(help!.ref, { kind: 'tap' }, operation());
        await expect.poll(went, { timeout: 5_000 }).toContain(`the app opened a new tab at ${url}/tab`);
        expect(went()).toContain(`frame "pay" loaded ${url}/embed`);
        expect(went().some((text) => text.includes('/moving'))).toBe(false);
        // The tab's first document is told by its opening.
        expect(went().some((text) => text.includes('navigated to') && text.endsWith('/tab'))).toBe(false);
        await expect(surface.info(operation())).resolves.toEqual({
          browser: expect.stringMatching(/^chromium \d+\./),
          'user agent': expect.stringContaining('Chrome/'),
        });
      } finally {
        await opened.close();
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});
