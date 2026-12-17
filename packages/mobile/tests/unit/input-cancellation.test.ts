import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentDeviceClient } from 'agent-device';
import { expect, it } from 'vitest';
import type { EngineCall } from '@e2e-dev/core/engine';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import type { AgentDeviceClient, MobileOptions } from '../../src/options.ts';
import type { MobileHandle } from '../../src/handle.ts';
import { SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { contextOn, PROJECT_ROOT, stepFactory } from '../helpers/harness.ts';

/** A worker on the one scripted device, its handle open, and a way to end both. */
async function opened(options: Omit<MobileOptions, 'app'>, client: AgentDeviceClient, bundleId: string): Promise<{ handle: MobileHandle; dispose(): Promise<void> }> {
  const engine = buildEngine(mobileRuntime({ ...options, app: { bundleId } }, () => client));
  const worker = await engine.start!({
    projectRoot: PROJECT_ROOT,
    resource: { binding: {}, session: 'input-cancel', runId: 'run', targetName: options.platform },
    headed: false,
    signal: new AbortController().signal,
    onEvent: () => undefined,
  });
  const handle = await worker.launch({ signal: new AbortController().signal });
  return { handle, dispose: () => worker.dispose({ signal: AbortSignal.timeout(1_000) }) };
}

it.each(['caller abort', 'input deadline', 'keyboard dismiss abort'] as const)('cancels a pending press at the SDK boundary after %s', async (reason) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'e2e-input-cancel-'));
  let releaseRequest!: () => void;
  let markStarted!: () => void;
  let markFinished!: () => void;
  const pendingRequest = new Promise<void>((resolve) => { releaseRequest = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const finished = new Promise<void>((resolve) => { markFinished = resolve; });
  const controller = new AbortController();
  let delivered = 0;
  const snapshot = reason === 'keyboard dismiss abort'
    ? {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_SNAPSHOT.nodes,
        { ref: '@e30', index: 10, parentIndex: 0, depth: 1, type: 'static-text', label: 'Speed up your typing by sliding your finger across the letters to compose a word.', rect: { x: 20, y: 600, width: 350, height: 60 } },
        { ref: '@e31', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Continue', rect: { x: 95, y: 700, width: 200, height: 44 } },
      ],
      keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } },
    }
    : SETTINGS_SNAPSHOT;
  const client = createAgentDeviceClient({ session: 'input-cancel', stateDir }, {
    transport: async (request, context) => {
      if (request.command === 'snapshot') return { ok: true, data: snapshot };
      if (request.command === 'open') return { ok: true, data: { appName: 'Settings', appBundleId: 'com.apple.Preferences' } };
      if (request.command === 'keyboard') return { ok: false, error: { code: 'UNSUPPORTED_OPERATION', message: 'The keyboard has no dismiss key' } };
      if (request.command === 'press') {
        markStarted();
        await pendingRequest;
        if (context?.signal?.aborted !== true) delivered += 1;
        markFinished();
      }
      return { ok: true, data: {} };
    },
  });
  const operation: EngineCall = { signal: controller.signal, timeoutMs: reason === 'input deadline' ? 100 : 30000, origin: 'test' };
  const { handle, dispose } = await opened({ platform: 'ios', transition: 0, settle: false }, client, 'Settings');
  try {
    await handle.openApp!({ restart: true }, operation);
    let pressing: Promise<void>;
    if (reason === 'keyboard dismiss abort') {
      pressing = handle.keyboard!.dismiss!(operation);
    } else {
      const [target] = await handle.locate!({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'ABOUT', exact: true } } }, operation);
      expect(target).toBeDefined();
      pressing = handle.perform!(target!.ref, { kind: 'tap' }, operation);
    }
    const rejected = expect(pressing).rejects.toMatchObject({ code: reason === 'input deadline' ? 'ACTION_MAY_HAVE_COMMITTED' : 'CANCELLED' });
    await started;
    if (reason !== 'input deadline') controller.abort();
    await rejected;
    // The external request resumes after the operation has already ended.
    releaseRequest();
    await finished;
    expect(delivered).toBe(0);
  } finally {
    releaseRequest();
    await dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

it('cancels a hardware button press still pending when the input budget runs out', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'e2e-input-cancel-'));
  let releaseRequest!: () => void;
  let markStarted!: () => void;
  let markFinished!: () => void;
  const pendingRequest = new Promise<void>((resolve) => { releaseRequest = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const finished = new Promise<void>((resolve) => { markFinished = resolve; });
  let delivered = 0;
  const client = createAgentDeviceClient({ session: 'input-cancel', stateDir }, {
    transport: async (request, context) => {
      if (request.command === 'snapshot') return { ok: true, data: SETTINGS_SNAPSHOT };
      if (request.command === 'open') return { ok: true, data: { appName: 'Settings', appBundleId: 'com.apple.Preferences' } };
      if (request.command === 'hardware-button') {
        markStarted();
        await pendingRequest;
        if (context?.signal?.aborted !== true) delivered += 1;
        markFinished();
      }
      return { ok: true, data: {} };
    },
  });
  const operation: EngineCall = { signal: new AbortController().signal, timeoutMs: 30000, origin: 'test' };
  const { handle, dispose } = await opened({ platform: 'android', transition: 0, settle: false }, client, 'com.android.settings');
  try {
    await handle.openApp!({ restart: true }, operation);
    const device = contextOn(handle, stepFactory(new AbortController().signal, 100));
    const rejected = expect(device.pressButton('power')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await started;
    await rejected;
    // The external request resumes after the input budget ran out.
    releaseRequest();
    await finished;
    expect(delivered).toBe(0);
  } finally {
    releaseRequest();
    await dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
