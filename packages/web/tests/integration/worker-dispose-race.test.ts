/** A worker disposed while a handle opens never hands that handle out. */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { openHandle, startWorker } from '../helpers/harness.ts';

let app: FixtureApp;

beforeAll(async () => {
  app = await startFixtureApp();
});

afterAll(async () => {
  await app?.close();
});

it('fails an open that a dispose overtook instead of returning a handle on a closed browser', async () => {
  const { worker } = await startWorker({ app: { url: app.url } });
  // Settled into a value at once: the open fails while the dispose is still awaited.
  const opening = openHandle(worker).then(
    () => 'opened',
    (error: unknown) => error,
  );
  await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  expect(await opening).toMatchObject({ name: 'EngineError' });
  // Nothing opens on it afterwards either.
  await expect(openHandle(worker)).rejects.toMatchObject({ code: 'INVALID_STATE' });
}, 60_000);
