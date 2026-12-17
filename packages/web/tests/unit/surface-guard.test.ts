/**
 * The surface's single operation entry, exercised without a browser:
 * cancellation is honoured before and during a call.
 */

import { describe, expect, it } from 'vitest';
import type { EngineCall, EngineLaunchOptions } from '@e2e-dev/core/engine';
import { PlaywrightSurface } from '../../src/surface.ts';
import { webSettings, type WebWorker } from '../../src/worker.ts';
import { call } from '../helpers/harness.ts';

function operation(signal = new AbortController().signal): EngineCall {
  return call({ signal, timeoutMs: 1_000 });
}

/** A handle with no session behind it: what `guard` runs before a browser context exists. */
function unopened(): PlaywrightSurface {
  const worker = { settings: webSettings({}, undefined), app: { base: { href: 'https://shop.test/' } }, configuredInitScripts: () => [] };
  const construct = PlaywrightSurface as unknown as new (worker: WebWorker, options: EngineLaunchOptions, dir: string) => PlaywrightSurface;
  return new construct(worker as unknown as WebWorker, { signal: new AbortController().signal }, '/nonexistent');
}

describe('PlaywrightSurface.guard', () => {
  it('refuses an already-cancelled operation as CANCELLED', async () => {
    const surface = unopened();
    const controller = new AbortController();
    controller.abort();
    await expect(surface.guard(operation(controller.signal), 'step', async () => 1)).rejects.toMatchObject({
      code: 'CANCELLED',
      retryable: false,
    });
  });

  it('stops waiting on a call once the operation aborts mid-flight', async () => {
    const surface = unopened();
    const controller = new AbortController();
    const pending = surface.guard(
      operation(controller.signal),
      'step',
      () => new Promise<never>(() => undefined),
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
