/** Request and response waits hand their configured budget to the operation guard once. */

import { describe, expect, it } from 'vitest';
import { TestError, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import { createChromiumBrowser } from '../../src/chromium/browser.ts';
import type { DownloadWait } from '../../src/chromium/downloads.ts';
import type { ChromiumSurface } from '../../src/chromium/surface.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';

describe('context.waitForResponse and context.waitForRequest budget', () => {
  it('passes the configured timeout to the operation guard without subtracting the wait margin first', async () => {
    const budgets: number[] = [];
    const step: EngineStepFactory = (options, run) => (...args) => {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      return run({ signal: new AbortController().signal, timeoutMs: typeof declared === 'number' ? declared : 30_000, origin: 'test' }, ...args);
    };
    const surface = {
      handlers: {},
      guard: (call: EngineCall) => {
        budgets.push(call.timeoutMs);
        return Promise.reject(new TestError('ACTION_FAILED', 'stopped'));
      },
    } as unknown as PlaywrightSurface;
    const { members } = createBrowser(surface, step, () => 'http://localhost:3000/');

    await expect(members.waitForResponse('**/never', { timeout: 1_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(members.waitForRequest('**/never', { timeout: 1_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(budgets).toEqual([1_000, 1_000]);
  });

  it('preserves primitive throws like "Target closed" from Chromium user callbacks while translating transport disconnects', async () => {
    const step: EngineStepFactory = (options, run) => (...args) => {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      return run({ signal: new AbortController().signal, timeoutMs: typeof declared === 'number' ? declared : 30_000, origin: 'test' }, ...args);
    };
    const surface = {
      bindStep: () => undefined,
      guard: async <T>(call: EngineCall, label: string, fn: (c: EngineCall) => Promise<T>, translate?: (cause: unknown, label: string) => Error): Promise<T> => {
        try {
          return await fn(call);
        } catch (cause) {
          throw translate ? translate(cause, label) : cause;
        }
      },
      network: () => ({
        waitForRequest: async (pattern: unknown) => {
          if (typeof pattern === 'function') await (pattern as (req: unknown) => unknown)({});
          throw new Error('Target closed');
        },
        waitForResponse: async (pattern: unknown) => {
          if (typeof pattern === 'function') await (pattern as (res: unknown) => unknown)({});
          throw new Error('Target closed');
        },
      }),
      downloads: () => ({
        collectDownloads: async (trigger: () => Promise<void>, _count: number, _api: string, _call: EngineCall, _options: unknown, wait: DownloadWait) => {
          try {
            await trigger();
          } catch (cause) {
            wait.triggerFailure = { cause };
            throw cause;
          }
          return [];
        },
      }),
    } as unknown as ChromiumSurface;
    const { members } = createChromiumBrowser(surface, step, () => 'http://localhost:3000/');

    await expect(members.waitForRequest(() => { throw 'Target closed'; })).rejects.toBe('Target closed');
    await expect(members.waitForRequest(async () => Promise.reject('Target closed'))).rejects.toBe('Target closed');
    await expect(members.waitForResponse(() => { throw 'Target closed'; })).rejects.toBe('Target closed');
    await expect(members.waitForResponse(async () => Promise.reject('Target closed'))).rejects.toBe('Target closed');
    await expect(members.waitForDownload(async () => { throw 'Target closed'; })).rejects.toBe('Target closed');
    // A real CDP disconnect not originating in a user callback still translates to INVALID_STATE.
    await expect(members.waitForRequest('**/api')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(members.waitForResponse('**/api')).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});
