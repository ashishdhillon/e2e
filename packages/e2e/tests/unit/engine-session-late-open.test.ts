import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineLaunchOptions, type EngineSessionHandle } from '@e2e-dev/core/lib/engine/index';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';

const call = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' } as const;

/** A session over an engine whose `open` waits for `release`, and a log of the budget each handle's dispose got. */
async function heldOpen() {
  const budgets: (number | undefined)[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const engine = defineEngine({
    name: 'held',
    version: '1.0.0',
    platform: 'fake',
    async start() {
      return {
        async launch(_options: EngineLaunchOptions): Promise<EngineSessionHandle> {
          await released;
          return { dispose: async ({ timeoutMs }) => void budgets.push(timeoutMs) };
        },
        async dispose() {},
      };
    },
  });
  const worker = await engine.start!({ projectRoot: process.cwd(), headed: false, signal: call.signal, onEvent: () => undefined });
  const { session, open } = createHandleSession({ engine, targetName: 'web', artifactsDir: tmpdir() });
  return { session, open: (signal: AbortSignal) => open(worker, { signal }), budgets, release };
}

describe('a handle that opens late', () => {
  it('is disposed by the open itself after its session closed, and kept for the close when only its signal aborted', async () => {
    const closed = await heldOpen();
    const opening = closed.open(new AbortController().signal).then(() => 'opened', (cause: unknown) => cause);
    await closed.session.close(call);
    expect(closed.budgets).toEqual([]);
    closed.release();
    expect(await opening).toMatchObject({ code: 'INVALID_STATE', message: 'the session on target "web" closed while its handle was opening' });
    // No one else holds it, so the open disposes it, with a budget of its own given to the engine as its timeout.
    expect(closed.budgets).toEqual([10_000]);
    await closed.session.close(call);
    expect(closed.budgets).toEqual([10_000]);

    const aborted = await heldOpen();
    const controller = new AbortController();
    const kept = aborted.open(controller.signal);
    controller.abort();
    aborted.release();
    await kept;
    expect(aborted.budgets).toEqual([]);
    await aborted.session.close(call);
    // A close gives the engine its call's budget as the dispose's timeout.
    expect(aborted.budgets).toEqual([call.timeoutMs]);
  });
});
