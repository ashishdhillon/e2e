/** Reference lifetime, snapshot generations, and video, through the engine contract over a scripted client. */

import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, formatPinnedRef } from 'agent-device';
import type { EngineCall, SemanticNode } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, testIdQuery } from '../helpers/engine.ts';

let elsewhereDir: string;

beforeEach(() => {
  elsewhereDir = mkdtempSync(path.join(tmpdir(), 'e2e-agent-device-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(elsewhereDir, { recursive: true, force: true });
});

describe('reference lifetime and cancellation', () => {
  it('bounds located bindings while preserving current observation ids', async () => {
    const h = harness();
    await openHandle(h);
    const observation = await observed(h, 'About');
    const expression = { kind: 'custom', type: 'selector', value: 'id=ABOUT' } as const;
    const [oldest] = await h.handle.locate!(expression, operation());
    let newest = oldest!;
    for (let i = 0; i < 2050; i += 1) {
      [newest] = (await h.handle.locate!(expression, operation())) as [SemanticNode];
    }
    await expect(h.handle.perform!(oldest!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(h.handle.perform!(newest.ref, { kind: 'tap' }, operation())).resolves.toBeUndefined();
    await expect(h.handle.perform!(observation.ref, { kind: 'tap' }, operation())).resolves.toBeUndefined();
  });

  it('reads the observation location off the same snapshot as the tree', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const snapshot = await h.handle.observe!({}, operation());
    expect(snapshot.location).toBe('com.apple.Preferences / General');
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(before + 1);
  });

  it('never dispatches a command or action when its signal is already aborted', async () => {
    const h = harness();
    await openHandle(h);
    const node = await observed(h, 'About');
    const before = h.fake.calls.length;
    const signal = AbortSignal.abort();
    await expect(h.surface.command('home', (client) => client.command.home({}), signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h.handle.perform!(node.ref, { kind: 'tap' }, operation(signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.calls).toHaveLength(before);
  });
});

describe('snapshot generations', () => {
  /**
   * agent-device's ref admission: every capture starts a new generation, and
   * a pinned ref is refused unless it names the newest capture. The installed
   * SDK owns the pin grammar; the fake must not accept an adapter's old spelling.
   */
  function generations(h: Harness, nodes: () => readonly RawNode[] = () => SETTINGS_NODES): void {
    let generation = 6;
    h.fake.respond('capture.snapshot', () => {
      generation += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: nodes(), refsGeneration: generation };
    });
    const admit = (ref: string): void => {
      const current = new Set(nodes().map((node) => formatPinnedRef(node.ref!, generation)));
      if (!current.has(ref)) {
        throw new AppError('COMMAND_FAILED', `Ref ${ref} was minted from a superseded snapshot generation`, { reason: 'ref_generation_mismatch', dispatched: 'no' });
      }
    };
    h.fake.respond('interactions.press', (args) => admit((args as { ref: string }).ref));
    h.fake.respond('interactions.fill', (args) => admit((args as { ref: string }).ref));
    h.fake.respond('interactions.drag', (args) => {
      const { source, destination } = args as { source: string; destination: string };
      admit(source);
      admit(destination);
    });
  }

  it('pins every ref action to the capture that issued its ref', async () => {
    const h = harness();
    await openHandle(h);
    generations(h);
    const op = operation();
    const { root } = await h.handle.observe!({}, op);
    const [about, toggle, back] = ['About', 'Airplane Mode', 'Back'].map((name) => named(root, name));
    const before = h.fake.calls.length;
    await h.handle.perform!(about!.ref, { kind: 'tap' }, op);
    await h.handle.perform!(toggle!.ref, { kind: 'check' }, op);
    await h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, op);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: formatPinnedRef('@e4', 7), settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: formatPinnedRef('@e6', 7), settle: true, settleQuietMs: 150 }],
      ['interactions.drag', { source: formatPinnedRef('@e4', 7), destination: formatPinnedRef('@e3', 7) }],
    ]);
  });

  it('refuses a ref from a superseded capture as stale instead of acting on the newer one', async () => {
    const h = harness();
    await openHandle(h);
    generations(h);
    const about = await observed(h, 'About');
    await h.handle.locate!(testIdQuery('BackButton'), operation());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: formatPinnedRef('@e4', 7) });
  });

  it('drags between nodes located in separate captures from the newest one', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    generations(h);
    const step: EngineCall = { ...operation(), origin: 'test' };
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), step);
    const [back] = await h.handle.locate!(testIdQuery('BackButton'), step);
    await h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, step);
    expect(h.fake.lastArgs('interactions.drag')).toEqual({ source: formatPinnedRef('@e4', 8), destination: formatPinnedRef('@e3', 8) });
  });

  it('pins a control found again after a transition to the capture it was found in', async () => {
    autoAdvanceTimers();
    const h = harness();
    await openHandle(h);
    generations(h);
    const step: EngineCall = { ...operation(), origin: 'test' };
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, step);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: formatPinnedRef('@e4', 8) });
  });

  it('drags from a source found again after a transition to a target located before it', async () => {
    autoAdvanceTimers();
    const h = harness();
    await openHandle(h);
    generations(h);
    const step: EngineCall = { ...operation(), origin: 'test' };
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), step);
    const [back] = await h.handle.locate!(testIdQuery('BackButton'), step);
    await h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, step);
    // The launch leaves the source in transition, so it is found again in a third capture.
    expect(h.fake.lastArgs('interactions.drag')).toEqual({ source: formatPinnedRef('@e4', 9), destination: formatPinnedRef('@e3', 9) });
  });

  it('refuses a drag whose source a newer capture lists nowhere it was, before sending it', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const twin: RawNode = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'cell', label: 'About', identifier: 'ABOUT', rect: { x: 0, y: 600, width: 390, height: 44 } };
    let nodes: readonly RawNode[] = [...SETTINGS_NODES, twin];
    generations(h, () => nodes);
    const step: EngineCall = { ...operation(), origin: 'test' };
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), step);
    nodes = [...SETTINGS_NODES.filter((node) => node.label !== 'About'), twin];
    const [back] = await h.handle.locate!(testIdQuery('BackButton'), step);
    await expect(h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, step)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.drag');
  });
});

describe('video', () => {
  const recorder = (h: Harness, finalizeAt?: string) => {
    let requested: string | undefined;
    h.fake.respond('recording.record', (args) => {
      const options = args as { action: 'start' | 'stop'; path?: string };
      if (options.action === 'start') {
        requested = options.path;
        return { recording: 'started', outPath: finalizeAt ?? options.path, sessionStateDir: '/tmp', showTouches: true };
      }
      const written = finalizeAt ?? requested!;
      writeFileSync(written, 'mp4 bytes');
      return { recording: 'stopped', outPath: written, artifacts: [], durationMs: 1200, showTouches: true };
    });
  };
  const records = (h: Harness) => h.fake.methods().filter((method) => method === 'recording.record');
  /** The file the last recording start asked the device to write. */
  const requested = (h: Harness): string => (h.fake.calls.findLast((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'start')!.args as { path: string }).path;
  /** A recording file of the handle's own, outside any attempt directory: core streams it out of the segment's `Blob`. */
  const recordingFile = expect.stringMatching(/e2e-agent-device-video-[^\\/]+[\\/]video-[0-9a-f]{8}\.mp4$/);
  /** One segment read off a file the engine wrote. */
  const fileSegment = { data: expect.any(Blob), startedAt: expect.any(String) };

  it('starts and stops the device recorder into a file of the handle\'s own, returns it as a Blob, and removes it with the handle', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    // Nothing recording yet: nothing to stop, and no device command spent on it.
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([]);
    expect(records(h)).toHaveLength(0);
    await h.handle.artifacts!.startVideo!(operation());
    expect(h.fake.lastArgs('recording.record')).toEqual({
      platform: 'ios',
      action: 'start',
      path: recordingFile,
      quality: 'medium',
      recordingScope: 'device',
      hideTouches: true,
    });
    const segments = await h.handle.artifacts!.stopVideo!(operation());
    expect(h.fake.lastArgs('recording.record')).toEqual({ platform: 'ios', action: 'stop' });
    expect(segments).toEqual([fileSegment]);
    expect(Number.isNaN(Date.parse(segments[0]!.startedAt))).toBe(false);
    const { data } = segments[0] as { data: Blob };
    expect(data.type).toBe('video/mp4');
    expect(await data.text()).toBe('mp4 bytes');
    // The file stays for core to stream out until the handle closes, and goes with the handle's directory.
    expect(existsSync(requested(h))).toBe(true);
    await h.handle.dispose(cleanup());
    expect(records(h)).toHaveLength(2);
    expect(existsSync(path.dirname(requested(h)))).toBe(false);
  });

  const bootEnded = { recording: 'stopped', reason: 'boot-ended', recorder: 'confirmed', artifactStatus: 'unavailable', artifacts: [], warning: 'rebooted' };
  it.each([
    ['an exported stop', true, { recording: 'stopped', outPath: '/missing.mp4', artifacts: [], durationMs: 1, showTouches: true, recordOnlySession: true }, 'NODE_STALE'],
    ['a stop after a reboot', true, bootEnded, 'NODE_STALE'],
    ['a stop after a reboot in the test\'s own session', false, bootEnded, undefined],
  ])('after %s, refs are stale only when the start made a record-only session (%s)', async (_stop, recordOnlySession, stopped, code) => {
    const h = harness();
    h.fake.respond('recording.record', (args) => {
      const { action } = args as { action: 'start' | 'stop' };
      return action === 'start' ? { recording: 'started', outPath: '/missing.mp4', showTouches: true, recordOnlySession } : stopped;
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    await h.handle.artifacts!.startVideo!(operation());
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([]);
    const tap = h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    if (code === undefined) await expect(tap).resolves.toBeUndefined();
    else await expect(tap).rejects.toMatchObject({ code });
  });

  it('records again on the same handle into a file of its own', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    const files: string[] = [];
    for (let recording = 0; recording < 2; recording += 1) {
      await h.handle.artifacts!.startVideo!(operation());
      expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
      files.push(requested(h));
    }
    // Each recording gets a file of its own, in the handle's one directory.
    expect(new Set(files).size).toBe(2);
    expect(readdirSync(path.dirname(files[0]!)).toSorted()).toEqual(files.map((file) => path.basename(file)).toSorted());
    expect(records(h)).toHaveLength(4);
    // Nothing is left recording for the attempt's end to stop.
    await h.handle.dispose(cleanup());
    expect(records(h)).toHaveLength(4);
  });

  it('records and stops on the pinned device after closeApp ends the previous session', async () => {
    const h = harness({ platform: 'android', device: 'emulator-5554' });
    const selection = { platform: 'android', serial: 'emulator-5554' };
    recorder(h);
    await openHandle(h);
    await h.surface.closeApp(operation().signal);
    await h.handle.dispose(cleanup());
    await h.open({ signal: operation().signal });
    await h.handle.artifacts!.startVideo!(operation());
    expect(h.fake.lastArgs('recording.record')).toEqual({
      ...selection,
      action: 'start',
      path: recordingFile,
      quality: 'medium',
      recordingScope: 'device',
      hideTouches: true,
    });
    await h.handle.artifacts!.stopVideo!(operation());
    expect(h.fake.lastArgs('recording.record')).toEqual({ ...selection, action: 'stop' });
  });

  it('draws the touch indicator only when videoTouches is true', async () => {
    const h = harness({ videoTouches: true });
    recorder(h);
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    expect(h.fake.lastArgs('recording.record')).toEqual({
      platform: 'ios',
      action: 'start',
      path: recordingFile,
      quality: 'medium',
      recordingScope: 'device',
    });
  });

  it('moves a recording the device finalized elsewhere into place, and stops a dangling one when the handle closes', async () => {
    const h = harness();
    const elsewhere = path.join(elsewhereDir, 'elsewhere.mp4');
    recorder(h, elsewhere);
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const segments = await h.handle.artifacts!.stopVideo!(operation());
    expect(segments).toEqual([fileSegment]);
    expect(existsSync(requested(h))).toBe(true);
    expect(existsSync(elsewhere)).toBe(false);
    await h.handle.dispose(cleanup());
    // A recording still running when the handle closes is stopped, best-effort.
    await h.open();
    await h.handle.artifacts!.startVideo!(operation());
    const before = records(h).length;
    await h.handle.dispose(cleanup());
    expect(records(h)).toHaveLength(before + 1);
    expect(h.fake.lastArgs('recording.record')).toEqual({ platform: 'ios', action: 'stop' });
  });

  it('shares a pending recording stop with another caller and the handle\'s close after cancellation', async () => {
    const h = harness();
    let releaseStop: (() => void) | undefined;
    const finalizing = new Promise((resolve) => {
      releaseStop = () => {
        writeFileSync(requested(h), 'mp4 bytes');
        resolve({ recording: 'stopped', recordOnlySession: true });
      };
    });
    h.fake.respond('recording.record', (args) => {
      const { action } = args as { action: 'start' | 'stop' };
      return action === 'start' ? { recording: 'started' } : finalizing;
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const controller = new AbortController();
    const first = h.handle.artifacts!.stopVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(records(h)).toHaveLength(2));
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });

    const second = h.handle.artifacts!.stopVideo!(operation());
    const ending = h.handle.dispose(cleanup());
    releaseStop!();
    await expect(second).resolves.toEqual([fileSegment]);
    await ending;
    expect(records(h)).toHaveLength(2);

    const closes = h.fake.methods().filter((method) => method === 'sessions.close').length;
    await h.open({ signal: operation().signal });
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(closes);
    await h.handle.artifacts!.startVideo!(operation());
    await h.handle.dispose(cleanup());
  });

  it('removes the file of a stop every caller gave up on once it settles, after the handle closed', async () => {
    const h = harness();
    let releaseStop: (() => void) | undefined;
    h.fake.respond('recording.record', (args) => {
      const { action, path: file } = args as { action: 'start' | 'stop'; path?: string };
      // The recorder writes its file as it records, so the directory is not empty when the handle closes.
      if (action === 'start') {
        writeFileSync(file!, 'mp4 header');
        return { recording: 'started' };
      }
      return new Promise((resolve) => {
        releaseStop = () => {
          appendFileSync(requested(h), 'mp4 bytes');
          resolve({ recording: 'stopped' });
        };
      });
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const budget = new AbortController();
    const stopping = h.handle.artifacts!.stopVideo!(operation(budget.signal));
    await vi.waitFor(() => expect(releaseStop).toBeDefined());
    budget.abort();
    await expect(stopping).rejects.toMatchObject({ code: 'CANCELLED' });
    const exhausted = new AbortController();
    exhausted.abort();
    await h.handle.dispose({ signal: exhausted.signal });
    releaseStop!();
    await vi.waitFor(() => expect(existsSync(path.dirname(requested(h)))).toBe(false));
  });

  it('removes the file of a recording whose stop failed on the device once the handle\'s close stops it', async () => {
    const h = harness();
    let failNextStop = true;
    h.fake.respond('recording.record', (args) => {
      const { action, path: file } = args as { action: 'start' | 'stop'; path?: string };
      if (action === 'start') {
        writeFileSync(file!, 'mp4 header');
        return { recording: 'started' };
      }
      if (failNextStop) {
        failNextStop = false;
        throw new Error('recorder busy');
      }
      appendFileSync(requested(h), 'mp4 bytes');
      return { recording: 'stopped' };
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    // The call fails while its signal is still live: it takes no file.
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toThrow();
    await h.handle.dispose(cleanup());
    expect(records(h)).toHaveLength(3);
    expect(existsSync(path.dirname(requested(h)))).toBe(false);
  });

  it('closes the handle and leaves alone a file the device wrote outside the handle\'s directory', async () => {
    const h = harness();
    // The device names a directory of its own as the file it wrote.
    const unremovable = mkdtempSync(path.join(elsewhereDir, 'written-'));
    h.fake.respond('recording.record', (args) => {
      const { action } = args as { action: 'start' | 'stop' };
      return action === 'start' ? { recording: 'started' } : { recording: 'stopped', outPath: unremovable };
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    await expect(h.handle.dispose(cleanup())).resolves.toBeUndefined();
    expect(existsSync(unremovable)).toBe(true);
  });

  it.each([0, 2])('retries a stop that rejects %i promise turns before cleanup after its first caller cancels', async (turns) => {
    const h = harness();
    let failStop: ((cause: Error) => void) | undefined;
    let stops = 0;
    h.fake.respond('recording.record', (args) => {
      const { action } = args as { action: 'start' | 'stop' };
      if (action === 'start') return { recording: 'started' };
      stops += 1;
      if (stops === 1) {
        return new Promise((_resolve, reject) => { failStop = reject; });
      }
      writeFileSync(requested(h), 'mp4 bytes');
      return { recording: 'stopped', recordOnlySession: true };
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const controller = new AbortController();
    const first = h.handle.artifacts!.stopVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(stops).toBe(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });

    failStop!(new Error('recorder busy'));
    // Cleanup may start after the SDK rejects, before the adapter processes it.
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
    await h.handle.dispose(cleanup());
    expect(stops).toBe(2);

    const closes = h.fake.methods().filter((method) => method === 'sessions.close').length;
    await h.open({ signal: operation().signal });
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(closes);
    await h.handle.artifacts!.startVideo!(operation());
    await h.handle.dispose(cleanup());
  });

  it('does not send a new recording stop for a caller that was already cancelled', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const controller = new AbortController();
    controller.abort();
    await expect(h.handle.artifacts!.stopVideo!(operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(records(h)).toHaveLength(1);
    await expect(h.handle.artifacts!.stopVideo!(operation())).resolves.toHaveLength(1);
    expect(records(h)).toHaveLength(2);
  });

  it('stops a start that outlived its budget when the handle closes', async () => {
    const h = harness();
    let releaseStart: (() => void) | undefined;
    let stops = 0;
    h.fake.respond('recording.record', (args) => {
      const options = args as { action: 'start' | 'stop'; path?: string };
      if (options.action === 'start') {
        return new Promise((resolve) => {
          releaseStart = () =>
            resolve({ recording: 'started', outPath: options.path, sessionStateDir: '/tmp', showTouches: true });
        });
      }
      stops += 1;
      return { recording: 'stopped', artifacts: [], durationMs: 0, showTouches: true };
    });
    await openHandle(h);
    // The launch budget expires while the device is still starting the recorder;
    // the recorder comes up anyway, and closing the handle must stop it.
    const budget = new AbortController();
    const starting = h.handle.artifacts!.startVideo!(operation(budget.signal));
    budget.abort();
    await expect(starting).rejects.toThrow();
    releaseStart!();
    await h.handle.dispose(cleanup());
    expect(stops).toBe(1);
    expect(h.fake.lastArgs('recording.record')).toEqual({ platform: 'ios', action: 'stop' });
  });
});
