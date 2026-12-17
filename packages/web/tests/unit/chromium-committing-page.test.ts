/**
 * Retrying top-level Chromium `Page.*` commands across the brief RenderDocument
 * commit gap (`-32000: Not attached to an active page`).
 */

import { describe, expect, it } from 'vitest';
import { Connection, type Transport } from '../../src/chromium/cdp/connection.ts';
import { CdpPage } from '../../src/chromium/page.ts';

type Reply = { readonly result: object } | { readonly error: { readonly code: number; readonly message: string } };

interface Command {
  readonly id: number;
  readonly sessionId?: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

const COMMITTING_ERROR = { error: { code: -32000, message: 'Not attached to an active page' } } as const;

/** Attaches a `CdpPage` to a fake flat CDP transport whose handler scripts replies and events. */
async function attachScriptedPage(
  reply: (command: Command, count: number, emit: (message: object) => void) => Reply | 'defer' | undefined,
) {
  let receive: (raw: string) => void = () => undefined;
  const counts = new Map<string, number>();
  const emit = (message: object): void => receive(JSON.stringify(message));
  const transport: Transport = {
    send(raw) {
      const command = JSON.parse(raw) as Command;
      const count = (counts.get(command.method) ?? 0) + 1;
      counts.set(command.method, count);
      const custom = reply(command, count, emit);
      if (custom === 'defer') return;
      if (custom !== undefined) {
        queueMicrotask(() => emit({ id: command.id, ...custom }));
        return;
      }
      let result: object = {};
      if (command.method === 'Browser.getVersion') result = { userAgent: 'Chrome/145' };
      else if (command.method === 'Target.attachToTarget') result = { sessionId: 'S1' };
      else if (command.method === 'Page.getFrameTree') {
        result = {
          frameTree: {
            frame: {
              id: 'F1',
              loaderId: 'L1',
              url: 'http://127.0.0.1/b',
              securityOrigin: 'http://127.0.0.1',
              mimeType: 'text/html',
            },
          },
        };
      } else if (command.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: '1' };
      else if (command.method === 'Runtime.evaluate') result = { result: { value: 'complete' } };
      queueMicrotask(() => emit({ id: command.id, result }));
    },
    onMessage(handler) {
      receive = handler;
    },
    onClose() {},
    close() {},
  };
  const connection = new Connection(transport);
  const page = await CdpPage.attach({ connection, targetId: 'T1', sessionId: 'S1' });
  return { page, counts, connection };
}

describe('CdpPage history and reload during RenderDocument commit', () => {
  it('retries Page.getNavigationHistory and Page.navigateToHistoryEntry on -32000', async () => {
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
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
      if (command.method === 'Page.navigateToHistoryEntry') {
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/a' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 2 },
          });
        });
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.back({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.getNavigationHistory')).toBe(3);
      expect(counts.get('Page.navigateToHistoryEntry')).toBe(2);
    } finally {
      connection.close();
    }
  });

  it('re-reads history when Page.navigateToHistoryEntry is refused after a new entry committed', async () => {
    const requestedEntryIds: unknown[] = [];
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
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
      if (command.method === 'Page.navigateToHistoryEntry') {
        requestedEntryIds.push(command.params['entryId']);
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/b' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 2 },
          });
        });
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.back({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.getNavigationHistory')).toBe(2);
      expect(requestedEntryIds).toEqual([1, 2]);
    } finally {
      connection.close();
    }
  });

  it('retries Page.reload on -32000 and fails immediately on unrelated protocol errors', async () => {
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.reload') {
        if (count === 1) return COMMITTING_ERROR;
        if (count === 2) {
          queueMicrotask(() => {
            emit({
              sessionId: 'S1',
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/b' } },
            });
            emit({
              sessionId: 'S1',
              method: 'Page.lifecycleEvent',
              params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 3 },
            });
          });
          return { result: {} };
        }
        return { error: { code: -32000, message: 'Internal error' } };
      }
      return undefined;
    });
    try {
      await page.reload({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.reload')).toBe(2);

      await expect(page.reload({ waitUntil: 'load', timeoutMs: 1_000 })).rejects.toThrow('Internal error');
      expect(counts.get('Page.reload')).toBe(3);
    } finally {
      connection.close();
    }
  });

  it('fails with OPERATION_TIMEOUT when the budget expires while the page keeps reporting -32000', async () => {
    const { page, counts, connection } = await attachScriptedPage((command) => {
      if (command.method === 'Page.getNavigationHistory') return COMMITTING_ERROR;
      return undefined;
    });
    try {
      await expect(page.back({ waitUntil: 'load', timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(counts.get('Page.getNavigationHistory')).toBeGreaterThanOrEqual(2);
    } finally {
      connection.close();
    }
  });

  it('does not let a pre-retry navigation finishing during the retry wait satisfy reload()', async () => {
    let reloadedCommitted = false;
    const { page, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.reload') {
        if (count === 1) {
          // Earlier navigation commits and loads while the retry is sleeping.
          queueMicrotask(() => {
            emit({
              sessionId: 'S1',
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', loaderId: 'L-prev', url: 'http://127.0.0.1/b' } },
            });
            emit({
              sessionId: 'S1',
              method: 'Page.lifecycleEvent',
              params: { frameId: 'F1', loaderId: 'L-prev', name: 'load', timestamp: 2 },
            });
          });
          return COMMITTING_ERROR;
        }
        setTimeout(() => {
          reloadedCommitted = true;
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L-reload', url: 'http://127.0.0.1/b' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L-reload', name: 'load', timestamp: 3 },
          });
        }, 20);
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.reload({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(reloadedCommitted).toBe(true);
    } finally {
      connection.close();
    }
  });

  it('does not send Page.navigateToHistoryEntry when Page.getNavigationHistory answers after timeout', async () => {
    let answerHistory: (() => void) | undefined;
    const { page, counts, connection } = await attachScriptedPage((command, _count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
        answerHistory = () =>
          emit({
            id: command.id,
            result: {
              currentIndex: 1,
              entries: [
                { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
                { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              ],
            },
          });
        return 'defer';
      }
      return undefined;
    });
    try {
      await expect(page.back({ waitUntil: 'load', timeoutMs: 25 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      answerHistory?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(counts.get('Page.navigateToHistoryEntry')).toBeUndefined();
    } finally {
      connection.close();
    }
  });
});
