/** When the engine starts this machine's agent-device daemon, and that an interrupt during the start settles at once. */

import { describe, expect, it, vi } from 'vitest';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import { createFakeClient } from '../helpers/fake-client.ts';
import { PROJECT_ROOT } from '../helpers/harness.ts';

const common = { projectRoot: PROJECT_ROOT, headed: false, onEvent: () => undefined };

function engine(startDaemon: () => Promise<void>) {
  return buildEngine(mobileRuntime({ app: { bundleId: 'Settings' }, platform: 'ios' }, () => createFakeClient().client, startDaemon));
}

describe('agent-device daemon start', () => {
  it('starts no daemon for a target with no workers', async () => {
    const startDaemon = vi.fn(async () => undefined);
    const prepared = await engine(startDaemon).provision!({ ...common, runId: 'run-1', targetName: 'ios', demand: 0, signal: new AbortController().signal });
    expect(prepared.resources ?? []).toEqual([]);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it('starts no local daemon when starting a provider-backed worker without prepared data', async () => {
    const startDaemon = vi.fn(async () => undefined);
    const provider = { name: 'toy-cloud', acquire: vi.fn(), release: vi.fn() };
    const handle = buildEngine(mobileRuntime({ app: { bundleId: 'Settings' }, platform: 'ios', device: provider }, () => createFakeClient().client, startDaemon));
    await expect(handle.start!({ ...common, signal: new AbortController().signal })).rejects.toThrow(/provider|prepare/i);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it.each(['provision', 'doctor', 'prepare'] as const)('%s settles as cancelled when interrupted during the daemon start', async (step) => {
    const startDaemon = vi.fn(() => new Promise<void>(() => undefined));
    const handle = engine(startDaemon);
    const controller = new AbortController();
    const { signal } = controller;
    const pending =
      step === 'provision' ? handle.provision!({ ...common, runId: 'run-1', targetName: 'ios', demand: 1, signal })
      : step === 'doctor' ? handle.doctor!({ ...common, signal })
      : handle.start!({ ...common, signal });
    await vi.waitFor(() => expect(startDaemon).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
