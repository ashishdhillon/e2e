/** What the worker reports when the browser does not come up: the missing system libraries on a launch, and the failure's own reason. */
import { EngineError } from '@e2e-dev/core/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import type { WebOptions } from '../../src/options.ts';
import { startWorker } from '../helpers/harness.ts';

const acquire = vi.hoisted(() => vi.fn());
const missingBrowserLibraries = vi.hoisted(() => vi.fn());
vi.mock('../../src/browser-connection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/browser-connection.ts')>()),
  BrowserConnection: class {
    acquire = acquire;
    dispose = async () => undefined;
  },
}));
// Chromium launches and attaches over CDP of its own, without the Playwright connection.
vi.mock('../../src/chromium/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/chromium/launch.ts')>()),
  launchChromium: () => acquire(),
  connectChromium: () => acquire(),
}));
vi.mock('../../src/install.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/install.ts')>()),
  missingBrowserLibraries,
}));

const LAUNCH_ERROR = 'browserType.launch: Cannot launch Firefox with relative home directory. Did you set HOME to a relative path?\nCall log:\n  - <launching> firefox';

/** The error `start` rejects with when the browser never comes up. */
async function initFailure(options: Omit<WebOptions, 'app'>, signal: AbortSignal = new AbortController().signal, headed = false): Promise<EngineError> {
  const failure: unknown = await startWorker(options, { signal, headed }).then(
    async ({ worker }) => {
      await worker.dispose({ signal: AbortSignal.timeout(1_000) });
      return undefined;
    },
    (cause: unknown) => cause,
  );
  if (!(failure instanceof EngineError)) throw new Error(`start did not fail with an engine error: ${String(failure)}`);
  return failure;
}

beforeEach(() => {
  acquire.mockReset();
  acquire.mockRejectedValue(new Error(LAUNCH_ERROR));
  missingBrowserLibraries.mockReset();
  missingBrowserLibraries.mockResolvedValue([]);
});

it('names the missing libraries and the install that adds them, then the reason the launch gave', async () => {
  missingBrowserLibraries.mockResolvedValue(['libnss3.so', 'libgbm.so.1']);
  const failure = await initFailure({ browser: 'firefox' });
  expect(failure.code).toBe('ENGINE_FAILURE');
  expect(failure.retryable).toBe(false);
  for (const part of ['libnss3.so', 'libgbm.so.1', 'npx @e2e-dev/web install firefox --with-deps', LAUNCH_ERROR]) {
    expect(failure.message).toContain(part);
  }
  expect(failure.cause).toMatchObject({ message: LAUNCH_ERROR });
});

it('keeps the whole launch error when every library resolves', async () => {
  expect((await initFailure({})).message).toBe(`browser launch failed: ${LAUNCH_ERROR}`);
});

it('probes the build the failed launch used, bounded by the start signal', async () => {
  const controller = new AbortController();
  await initFailure({ browser: 'firefox' }, controller.signal, true);
  expect(missingBrowserLibraries.mock.calls).toEqual([['firefox', process.env, true, { signal: controller.signal }]]);
});

it('does not probe this machine when the browser it could not reach runs elsewhere', async () => {
  missingBrowserLibraries.mockResolvedValue(['libnss3.so']);
  const failure = await initFailure({ connect: { cdpEndpoint: () => 'http://127.0.0.1:9222' } });
  expect(failure.message).toBe(`browser connect failed: ${LAUNCH_ERROR}`);
  expect(missingBrowserLibraries).not.toHaveBeenCalled();
});
