/**
 * Retrying top-level `Page.*` commands across Chromium's brief RenderDocument
 * commit gap (`-32000: Not attached to an active page`), while still failing
 * immediately on other protocol errors or when the call's budget expires.
 */

import { describe, expect, it, vi } from 'vitest';
import { Connection } from '../../src/cdp/connection.ts';
import { PageTarget } from '../../src/page.ts';
import { call, testSurface } from './helpers/surface.ts';

/** Creates a test surface whose app reports itself running so `back()` reaches the fake window session. */
function runningSurface() {
  const surface = testSurface();
  vi.spyOn(surface['app'], 'running', 'get').mockReturnValue(true);
  return surface;
}

type Reply = { readonly result: object } | { readonly error: { readonly code: number; readonly message: string } };

/** Builds a fake CDP session whose handler returns either a result or a CDP protocol error per command. */
function scriptedSession(reply: (method: string, count: number, params: Record<string, unknown>) => Reply) {
  let receive: (message: string) => void = () => undefined;
  const counts = new Map<string, number>();
  const connection = new Connection({
    send: (raw) => {
      const { id, method, params = {} }: { readonly id: number; readonly method: string; readonly params?: Record<string, unknown> } = JSON.parse(raw);
      const count = (counts.get(method) ?? 0) + 1;
      counts.set(method, count);
      const response = reply(method, count, params);
      queueMicrotask(() => receive(JSON.stringify({ id, ...response })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  return { session: connection.session('S1'), counts };
}

const COMMITTING_ERROR = { error: { code: -32000, message: 'Not attached to an active page' } } as const;

describe('Electron history and reload during RenderDocument commit', () => {
  it('retries Page.getNavigationHistory on -32000 Not attached to an active page and completes back()', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method === 'Page.getNavigationHistory') {
        if (count === 1) return COMMITTING_ERROR;
        return {
          result: {
            currentIndex: 1,
            entries: [
              { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
              { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
            ],
          },
        };
      }
      if (method === 'Page.navigateToHistoryEntry') {
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
        return { result: {} };
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/b');
    windows.add(page);

    await surface.back(call(1_000));
    expect(counts.get('Page.getNavigationHistory')).toBe(2);
    expect(counts.get('Page.navigateToHistoryEntry')).toBe(1);
  });

  it('retries Page.navigateToHistoryEntry on -32000 and withdraws the commit mark if budget expires', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    const { session, counts } = scriptedSession((method) => {
      if (method === 'Page.getNavigationHistory') {
        return {
          result: {
            currentIndex: 1,
            entries: [
              { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
              { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
            ],
          },
        };
      }
      if (method === 'Page.navigateToHistoryEntry') return COMMITTING_ERROR;
      return { result: {} };
    });
    windows.add(new PageTarget('1', session, 'http://127.0.0.1/b'));

    await expect(surface.back(call(150))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(counts.get('Page.navigateToHistoryEntry')).toBeGreaterThanOrEqual(2);
  });

  it('does not retry unrelated protocol errors during back()', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    const { session, counts } = scriptedSession((method) => {
      if (method === 'Page.getNavigationHistory') return { error: { code: -32000, message: 'Internal error' } };
      return { result: {} };
    });
    windows.add(new PageTarget('1', session, 'http://127.0.0.1/b'));

    await expect(surface.back(call(500))).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(counts.get('Page.getNavigationHistory')).toBe(1);
  });

  it('retries Page.reload on -32000 Not attached to an active page and waits for load', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method === 'Page.reload') {
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    expect(counts.get('Page.reload')).toBe(2);
  });

  it('does not let a pre-retry navigation finishing during the retry wait satisfy reload()', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    let reloadedDocCommitted = false;
    const { session } = scriptedSession((method, count) => {
      if (method === 'Page.reload') {
        if (count === 1) {
          // Simulate the earlier navigation committing and loading during the 10ms retry wait.
          queueMicrotask(() => {
            page.documentChanged();
            page.markLoaded();
          });
          return COMMITTING_ERROR;
        }
        setTimeout(() => {
          reloadedDocCommitted = true;
          page.documentChanged();
          page.markLoaded();
        }, 20);
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    expect(reloadedDocCommitted).toBe(true);
  });

  it('re-reads history when Page.navigateToHistoryEntry is refused after a new entry committed', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const requestedEntryIds: unknown[] = [];
    const { session, counts } = scriptedSession((method, count, params) => {
      if (method === 'Page.getNavigationHistory') {
        if (count === 1) {
          return {
            result: {
              currentIndex: 1,
              entries: [
                { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
                { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              ],
            },
          };
        }
        return {
          result: {
            currentIndex: 2,
            entries: [
              { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
              { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              { id: 3, url: 'http://127.0.0.1/c', userTypedURL: 'http://127.0.0.1/c', title: 'C', transitionType: 'link' },
            ],
          },
        };
      }
      if (method === 'Page.navigateToHistoryEntry') {
        requestedEntryIds.push(params['entryId']);
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
        return { result: {} };
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/b');
    windows.add(page);

    await surface.back(call(1_000));
    expect(counts.get('Page.getNavigationHistory')).toBe(2);
    expect(requestedEntryIds).toEqual([1, 2]);
  });
});
