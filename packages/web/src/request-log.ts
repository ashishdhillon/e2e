/**
 * Every URL a context's pages request or show, as `request` events, for a
 * handle launched with `trackRequests`: a run that reuses results reads
 * from them which pages and endpoints a test depended on.
 */

import type { BrowserContext, Page, Request } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';

/** Requests whose response the page reads as data; every other kind but a document is an asset. */
const DATA_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'eventsource', 'websocket']);

/**
 * Reports each request of every page of `context` with its kind, each
 * frame navigation, and each web socket. A worker, whose requests
 * Playwright reports on no page, is `untracked`. Only Chromium reports
 * service workers, so only a Chromium handle declares `requests`.
 */
export function installRequestLog(context: BrowserContext, emit: (event: EngineEvent) => void): void {
  const untracked = (): void => emit({ type: 'request', kind: 'untracked' });
  context.on('request', (request) => {
    const type = request.resourceType();
    const kind = type === 'document' ? 'document' : DATA_TYPES.has(type) ? 'data' : 'asset';
    const redirectedFrom = request.redirectedFrom()?.url();

    emit({
      type: 'request',
      kind,
      url: request.url(),
      ...(isPrefetch(request) ? { prefetch: true } : {}),
      ...(redirectedFrom === undefined ? {} : { redirectedFrom }),
    });
  });

  context.on('serviceworker', untracked);

  if (context.serviceWorkers().length > 0) {
    untracked();
  }

  const watch = (page: Page): void => {
    page.on('framenavigated', (frame) => emit({ type: 'request', kind: 'navigation', url: frame.url() }));
    page.on('websocket', (socket) => emit({ type: 'request', kind: 'data', url: socket.url() }));
    page.on('worker', untracked);

    if (page.workers().length > 0) {
      untracked();
    }
  };

  for (const page of context.pages()) {
    watch(page);
  }

  context.on('page', watch);
}

/**
 * Whether the page asked for `request` ahead of use: a browser prefetch
 * (`Sec-Purpose: prefetch`, which page scripts cannot set), not a
 * prerender, whose page may be shown as it is, or a Next.js router
 * prefetch (`RSC: 1` with `Next-Router-Prefetch: 1`). Other values of that
 * header mark runtime stages, one of them a navigation's, so they count.
 * So does a Next.js full prefetch, which sends the same request as a
 * navigation: a request that may be either is kept as needed.
 *
 * A request a redirect led to always counts, whatever headers it kept from
 * the request before it: a click may later show where a prefetch was
 * redirected to with no request of its own.
 */
function isPrefetch(request: Request): boolean {
  if (request.redirectedFrom() !== null) {
    return false;
  }

  const headers = request.headers();
  const [purpose, ...purposeParams] = (headers['sec-purpose'] ?? '').split(';').map((item) => item.trim());

  if (purpose === 'prefetch' && !purposeParams.includes('prerender')) {
    return true;
  }

  return headers['rsc'] === '1' && headers['next-router-prefetch'] === '1';
}
