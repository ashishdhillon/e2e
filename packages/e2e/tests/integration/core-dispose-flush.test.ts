/** Disposing of a context cuts its running calls before it waits on the agent cache, whose store may stall. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { launch, prepare, type LaunchOptions } from '@e2e-dev/core';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { scripted, shop } from '../helpers/core-shop.ts';
import { gate } from '../helpers/gate.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('dispose() with a stalled cache flush', { timeout: 60_000 }, () => {
  it.each(['context', 'runtime'])('cancels running calls before %s.close() waits on the flush', async (owner) => {
    const navigating = gate();
    const fake = createFakeEngine({
      scene: shop,
      onNavigate: (url) => {
        if (!url.endsWith('/slow')) return;
        navigating.open();
        return new Promise<void>(() => undefined);
      },
    });
    mkdirSync(PROJECTS, { recursive: true });
    const release = gate();
    let flushing = false;
    const options = {
      cwd: mkdtempSync(path.join(PROJECTS, 'dispose-flush-')),
      agents: { default: { executor: scripted() } },
      cache: { store: {
        writable: true,
        read: async () => ({ status: 'miss' }),
        write: async () => {
          flushing = true;
          await release.promise;
          return { bytes: 1 };
        },
      } },
    } satisfies LaunchOptions;
    const runtime = owner === 'runtime' ? prepare(fake.engine, options) : undefined;
    const context = runtime ? await launch(runtime) : await launch(fake.engine, options);
    await context.screen.navigate('/');
    await context.agent.act('checkout with the coupon');
    await context.screen.getByRole('status', 'Paid').waitFor();
    const running = context.screen.navigate('/slow').then(() => undefined, (cause: unknown) => cause);
    await navigating.promise;
    let settled = false;
    const disposed = (runtime ?? context).dispose().finally(() => {
      settled = true;
    });
    const timer = new Promise((resolve) => setTimeout(() => resolve('still running'), 5_000).unref());
    // A flush that ran first would leave the navigation running until the store answered.
    expect(await Promise.race([running, timer])).toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('screen.navigate') });
    await expect.poll(() => flushing).toBe(true);
    expect(settled).toBe(false);
    release.open();
    await disposed;
  });
});
