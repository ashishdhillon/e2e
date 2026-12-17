/** The worker hands its launch the `chromiumSandbox` option, or the platform default without one. */
import { afterEach, expect, it, vi } from 'vitest';
import { defaultChromiumSandbox } from '../../src/browser-connection.ts';
import type { LaunchedChromium } from '../../src/chromium/launch.ts';
import type { WebOptions } from '../../src/options.ts';
import { startWorker, type AnyWorker } from '../helpers/harness.ts';

const acquire = vi.hoisted(() => vi.fn());
vi.mock('../../src/chromium/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/chromium/launch.ts')>()),
  launchChromium: acquire,
}));

let workers: AnyWorker[] = [];

async function launchedSandbox(options: Omit<WebOptions, 'app'>): Promise<unknown> {
  acquire.mockReset();
  acquire.mockResolvedValue({ close: async () => undefined } as unknown as LaunchedChromium);
  const { worker } = await startWorker(options);
  workers.push(worker);
  expect(acquire).toHaveBeenCalledOnce();
  return (acquire.mock.calls[0]![0] as { chromiumSandbox: unknown }).chromiumSandbox;
}

afterEach(async () => {
  for (const worker of workers) await worker.dispose({ signal: AbortSignal.timeout(1_000) });
  workers = [];
});

it('launches with the platform default when the option is omitted', async () => {
  await expect(launchedSandbox({})).resolves.toBe(defaultChromiumSandbox());
});

it('launches with what the option says', async () => {
  await expect(launchedSandbox({ chromiumSandbox: false })).resolves.toBe(false);
  await expect(launchedSandbox({ chromiumSandbox: true })).resolves.toBe(true);
});
