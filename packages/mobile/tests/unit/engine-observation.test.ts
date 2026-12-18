/** Observation, location, an unreadable screen, and the trace, through the engine contract over a scripted client. */

import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { decodePng, encodePng } from '../helpers/png.ts';
import type { EngineSnapshot, EngineCall } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from '../../src/errors.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, harness, openHandle, keyboardOn, operation, testCall, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('observation', () => {
  it('projects the snapshot under one stable screen root with a viewport, and a fresh id generation each time', async () => {
    const h = harness();
    await openHandle(h);
    const first = await h.handle.observe!({}, operation());
    expect(first.viewport).toEqual({ width: 390, height: 844 });
    expect(first.location).toBe('com.apple.Preferences / General');
    // The device's application node sits under a root the engine mints: same id every time, the viewport as its box.
    expect(first.root).toMatchObject({ ref: { id: 'root' }, role: 'screen', rect: { x: 0, y: 0, width: 390, height: 844 } });
    expect(first.root.children).toHaveLength(1);
    expect(first.root.children![0]!.role).toBe('application');
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });
    const about = named(first.root, 'About');

    const second = await h.handle.observe!({}, operation());
    expect(second.root.ref.id).toBe(first.root.ref.id);
    const aboutAgain = named(second.root, 'About');
    expect(aboutAgain.ref.id).not.toBe(about.ref.id);
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });

    const interactive = harness({ snapshot: 'interactive' });
    await openHandle(interactive);
    await interactive.handle.observe!({}, operation());
    expect(interactive.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: true });
  });

  it('retries sparse snapshots and flags trees agent-device cut or left sparse as truncated', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).truncated).toBeUndefined();

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
    expect((await h.handle.observe!({}, operation())).truncated).toBe(true);

    vi.useFakeTimers();
    try {
      let calls = 0;
      h.fake.respond('capture.snapshot', () => {
        calls += 1;
        return calls < 2 ? { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } } : SETTINGS_SNAPSHOT;
      });
      const recovered = h.handle.observe!({}, operation());
      await vi.advanceTimersByTimeAsync(1_200);
      const snapshot = await recovered;
      expect(calls).toBe(2);
      expect([...walk(snapshot.root)]).toHaveLength(11);
      expect(snapshot.truncated).toBeUndefined();

      // One application node after every retry: the screen holds more than the listing shows.
      calls = 0;
      h.fake.respond('capture.snapshot', () => {
        calls += 1;
        return { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };
      });
      const pending = h.handle.observe!({}, operation());
      await vi.advanceTimersByTimeAsync(4_200);
      const sparse = await pending;
      expect(calls).toBe(3);
      expect([...walk(sparse.root)]).toHaveLength(1);
      expect(sparse.truncated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves viewport from published size or tree, keeps it for a shrunk app, and follows rotation and resize', async () => {
    const published = harness();
    // The application node reads 390x844; a published viewport outranks it without probing a screenshot.
    published.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 402, height: 874 } }));
    await openHandle(published);
    expect((await published.handle.observe!({}, operation())).viewport).toEqual({ width: 402, height: 874 });
    expect(published.fake.methods()).not.toContain('capture.screenshot');

    const screen = { logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 };
    // Calendar behind Notification Center, read live on an iOS 26 simulator: its tree, healthy, clipped to a third of the screen.
    const shrunk = { ...SETTINGS_SNAPSHOT, viewport: { width: 130, height: 281.33 }, snapshotQuality: { state: 'healthy' } };
    const h = harness();
    h.fake.respond('capture.screenshot', () => screen);
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 390, height: 844 });
    expect(h.fake.methods()).not.toContain('capture.screenshot');
    h.fake.respond('capture.snapshot', () => shrunk);
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 390, height: 844 });
    expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    // A rotation is the known size transposed: taken as it comes, without asking the device.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 844, height: 390 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 844, height: 390 });
    expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    // Any other size replaces the known one when the device's screen agrees.
    h.fake.respond('capture.screenshot', () => ({ logicalWidth: 402, logicalHeight: 874 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 402, height: 874 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 402, height: 874 });
    // A real device's screenshot reports no logical size: the tree's size stands.
    h.fake.respond('capture.screenshot', () => ({ width: 1125, height: 2001 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 375, height: 667 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 375, height: 667 });
  });

  it('reports the keyboard state the capture measured, and nothing when it measured none', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBeUndefined();

    const frame = { x: 0, y: 583, width: 390, height: 261 };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(true);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(false);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBeUndefined();
  });

  it('reports a closed app before launch and handles missing sessions after launch', async () => {
    const free = harness({}, false);
    free.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    // No tree means no geometry: the viewport comes from the device's screenshot metadata, once.
    free.fake.respond('capture.screenshot', () => ({ logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 }));
    await openHandle(free);
    await expect(free.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    free.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await free.surface.openApp('Settings', {}, operation().signal);
    free.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    const empty = await free.handle.observe!({}, operation());
    expect(empty).toEqual({
      location: 'com.apple.Preferences',
      root: { ref: { id: 'root', revision: '' }, role: 'screen', rect: { x: 0, y: 0, width: 390, height: 844 } },
      viewport: { width: 390, height: 844 },
    });
    await free.handle.observe!({}, operation());
    expect(free.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    // A device that reports no geometry at all cannot be observed: an invented viewport would misplace every tap.
    const blind = harness({}, false);
    blind.fake.respond('capture.snapshot', () => ({ nodes: [] }));
    blind.fake.respond('capture.screenshot', () => ({}));
    await openHandle(blind);
    await blind.surface.openApp('Settings', {}, operation().signal);
    await expect(blind.handle.observe!({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('viewport is unknown'),
    });

    const pinned = harness();
    await openHandle(pinned);
    pinned.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    await expect(pinned.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('captures pixels on request, masks every secure node, normalizes status bar only for comparable shots, and degrades to tree-only on failure', async () => {
    const h = harness();
    // 390x844 viewport at half scale: a small white RGBA image keeps the encode cheap and still proves the bounds are scaled.
    const image = { width: 195, height: 422, channels: 4 as const, pixels: new Uint8Array(195 * 422 * 4).fill(255) };
    const png = encodePng(image);
    const normalizeArgs: unknown[] = [];
    h.fake.respond('capture.screenshot', (args) => {
      normalizeArgs.push((args as { normalizeStatusBar?: boolean }).normalizeStatusBar);
      writeFileSync((args as { path: string }).path, png);
      return { path: (args as { path: string }).path };
    });
    await openHandle(h);
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toEqual({ mediaType: 'image/png', data: expect.any(Uint8Array) });
    // One secure node on the Settings fixture: the Password field at y=270, 44 tall.
    expect(snapshot.maskedRegionCount).toBe(1);
    const decoded = decodePng(snapshot.pixels!.data);
    expect([decoded.width, decoded.height]).toEqual([195, 422]);
    const at = (x: number, y: number) => [...decoded.pixels.subarray((y * 195 + x) * 4, (y * 195 + x) * 4 + 3)];
    expect(at(100, 290 / 2)).toEqual([0, 0, 0]);
    expect(at(100, 240 / 2)).toEqual([255, 255, 255]);

    await h.handle.observe!({ pixels: true, comparable: true }, operation());
    expect(normalizeArgs).toEqual([undefined, true]);

    // Android flags a password EditText by attribute, not by class; it is painted over the same way.
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', value: 'hunter2', password: true, rect: { x: 0, y: 270, width: 390, height: 44 } },
      ],
    }));
    const android = await h.handle.observe!({ pixels: true }, operation());
    expect(android.maskedRegionCount).toBe(1);
    expect(named(android.root, 'Password')).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(named(android.root, 'Password').value).toBeUndefined();
    const androidPixels = decodePng(android.pixels!.data);
    const androidAt = (x: number, y: number) => [...androidPixels.pixels.subarray((y * 195 + x) * 4, (y * 195 + x) * 4 + 3)];
    expect(androidAt(100, 290 / 2)).toEqual([0, 0, 0]);
    expect(androidAt(100, 240 / 2)).toEqual([255, 255, 255]);

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    h.fake.respond('capture.screenshot', () => {
      throw new AppError('COMMAND_FAILED', 'screenshot failed');
    });
    const treeOnly = await h.handle.observe!({ pixels: true }, operation());
    expect(treeOnly.pixels).toBeUndefined();
    // No screenshot was taken, so none was withheld.
    expect(treeOnly.maskedRegionCount).toBeUndefined();
    expect(treeOnly.root.children).toHaveLength(1);
  });

  it('withholds the pixels of a screen with a secure field when the image cannot be read or decoded, or when a secure field has no bounds', async () => {
    const h = harness();
    // A PNG signature and header naming the size, with no image data behind them: the size reads, the decode fails.
    const headerOnly = encodePng({ width: 195, height: 422, channels: 4, pixels: new Uint8Array(195 * 422 * 4) }).subarray(0, 33);
    let shot: Uint8Array = new Uint8Array([1, 2, 3]);
    h.fake.respond('capture.screenshot', (args) => {
      writeFileSync((args as { path: string }).path, shot);
      return { path: (args as { path: string }).path };
    });
    await openHandle(h);
    for (const bytes of [new Uint8Array([1, 2, 3]), headerOnly]) {
      shot = bytes;
      const observation = await h.handle.observe!({ pixels: true }, operation());
      expect(observation.pixels).toBeUndefined();
      // No usable image was taken, so none was withheld, and the matcher waits for the next one.
      expect(observation.maskedRegionCount).toBeUndefined();
      expect(observation.root.children).toHaveLength(1);
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    // A secure field without bounds is unmaskable whatever the device would capture, so no screenshot is taken.
    h.fake.respond('capture.screenshot', () => {
      throw new Error('screenshot failed');
    });
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'application', label: 'Bank', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'SecureTextField', label: 'PIN' },
      ],
    }));
    const screenshots = h.fake.methods().filter((method) => method === 'capture.screenshot').length;
    const unbounded = await h.handle.observe!({ pixels: true }, operation());
    expect(unbounded.pixels).toBeUndefined();
    expect(unbounded.maskedRegionCount).toBe(0);
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
    expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(screenshots);
  });

  // Representative input paths under their budget: press, swipe, and navigate's lifecycle queue bridge.
  const INPUTS: ReadonlyArray<readonly [string, string, (h: Harness, op: EngineCall) => Promise<unknown>]> = [
    ['tap', 'interactions.press', async (h, op) => h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, op)],
    ['screen swipe', 'interactions.pan', async (h, op) => h.handle.perform!((await h.handle.observe!({}, operation())).root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op)],
    ['open link', 'apps.open', (h, op) => h.handle.navigate!({ url: 'https://example.com/orders/42' }, op)],
  ];

  it.each(INPUTS)('ends %s, hung on %s, at its budget as possibly committed', async (_entry, method, call) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    vi.useFakeTimers();
    try {
      h.fake.respond(method, () => new Promise(() => undefined));
      const hung = call(h, { ...operation(), origin: 'test', timeoutMs: 2_000 });
      const outcome = expect(hung).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(10_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing once a settling target spent the budget, and no keystroke once a focus tap used it up', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    autoAdvanceTimers();
    // About moves with the tap, so the next tap relocates it first; a slow relocation spends the whole budget.
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => (node.label === 'About' && node.type === 'cell' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 44 } } : node)),
    }));
    const moved = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
    const presses = (): number => h.fake.methods().filter((method) => method === 'interactions.press').length;
    const before = presses();
    await expect(h.handle.perform!(moved.ref, { kind: 'tap' }, { ...operation(), origin: 'test', timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(presses()).toBe(before);

    // A key on an unfocused field taps it, then types. The tap answers within its grace but past the budget, so the keystroke is not sent.
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const field = await observed(h, 'Search');
    h.fake.respond('interactions.press', () => new Promise((resolve) => setTimeout(() => resolve({}), 200)));
    await expect(h.handle.perform!(field.ref, { kind: 'press', key: 'a' }, { ...operation(), timeoutMs: 100 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
    expect(h.fake.methods()).not.toContain('interactions.type');
  });

  it('refuses a long press that holds longer than its timeout leaves, before sending it', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const op = { ...operation(), origin: 'test' as const, timeoutMs: 2_000 };
    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    await expect(h.handle.performAt!({ x: 10, y: 10 }, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(h.fake.methods()).not.toContain('interactions.longPress');
  });

  it('keeps a timed-out input in flight: the next attempt waits for the device command to settle', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    autoAdvanceTimers();
    let settled = false;
    h.fake.respond('interactions.press', () => new Promise((resolve) => setTimeout(() => {
      settled = true;
      resolve({});
    }, 5_000)));
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(settled).toBe(false);
    await h.handle.dispose(cleanup());
    await h.open();
    expect(settled).toBe(true);
  });

  it('bounds snapshot and screenshot reads by the operation budget while allowing slow reads that fit', async () => {
    const h = harness();
    await openHandle(h);
    const about = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
    vi.useFakeTimers();
    try {
      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 5_000)));
      const timedOut = h.handle.locate!(about, { ...operation(), timeoutMs: 1_000 });
      const timedOutCheck = expect(timedOut).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await timedOutCheck;

      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
      const fits = h.handle.locate!(about, { ...operation(), timeoutMs: 3_500 });
      const fitsCheck = expect(fits).resolves.toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      await fitsCheck;

      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      h.fake.respond('capture.screenshot', () => new Promise((resolve) => setTimeout(() => resolve({ path: '' }), 5_000)));
      const shot = h.handle.artifacts!.screenshot({}, { ...operation(), timeoutMs: 1_000 });
      const shotCheck = expect(shot).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await shotCheck;
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a sparse capture when the budget cannot fit a retry, instead of timing out', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      let snapshots = 0;
      h.fake.respond('capture.snapshot', () => {
        snapshots += 1;
        return Promise.resolve({ nodes: [], snapshotQuality: { state: 'sparse' } });
      });
      const read = h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } }, { ...operation(), timeoutMs: 500 });
      const assertion = expect(read).resolves.toEqual([]);
      await vi.advanceTimersByTimeAsync(1_500);
      await assertion;
      expect(snapshots).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one budget across observe steps so screenshot cannot take a fresh budget', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      // The snapshot carries its geometry, so the only screenshot is the observation's pixels.
      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 } }), 1_500)));
      let screenshots = 0;
      h.fake.respond('capture.screenshot', () => {
        screenshots += 1;
        return new Promise(() => undefined);
      });
      const started = Date.now();
      const obs = h.handle.observe!({ pixels: true }, { ...operation(), timeoutMs: 2_000 });
      const assertion = expect(obs).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;
      expect(screenshots).toBe(1);
      expect(Date.now() - started).toBe(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the snapshots of a keyboard dismissal by its budget, and reports one cut off after the drag as possibly committed', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('command.keyboard', () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'Unable to dismiss the iOS keyboard: the keyboard exposes no dismiss key');
      });
      const keyboardUp = { ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } } };
      let snapshots = 0;
      h.fake.respond('capture.snapshot', () => (snapshots++ === 0 ? keyboardUp : new Promise(() => undefined)));
      const dismiss = h.handle.keyboard!.dismiss!({ ...operation(), timeoutMs: 1_000 });
      const assertion = expect(dismiss).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes no second snapshot for a capture the budget abandoned', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      let snapshots = 0;
      const presentationFailure = () =>
        new AppError('COMMAND_FAILED', 'regular iOS snapshot presentation requires a valid viewport', { reason: 'invalid-viewport' });
      h.fake.respond('capture.snapshot', () => {
        snapshots += 1;
        return new Promise((_, reject) => setTimeout(() => reject(presentationFailure()), 1_500));
      });
      const about = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
      const read = h.handle.locate!(about, { ...operation(), timeoutMs: 1_000 });
      const assertion = expect(read).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(3_000);
      await assertion;
      expect(snapshots).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a snapshot when the operation aborts', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = h.handle.observe!({}, operation(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('location', () => {
  it('locates against a fresh snapshot and keeps observation ids valid', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const [back] = await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(back?.name).toBe('Back');
    await h.handle.perform!(back!.ref, { kind: 'tap' }, operation());
    await h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e3', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
    ]);
  });

  it('answers whether a located node is on the screen, never the share agent-device clipped away', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Unplaced' },
        { ref: '@e12', index: 12, parentIndex: 0, depth: 1, type: 'button', label: 'Lower', rect: { x: 10, y: 600, width: 100, height: 40 } },
      ],
    }));
    await openHandle(h);
    const measure = async (label: string) => {
      const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: label, exact: true } } }, operation());
      const issued = h.fake.calls.length;
      // Read off the capture the locate took: no second snapshot, no device command.
      return h.handle.measureViewportIntersection!(node!.ref, operation()).finally(() => expect(h.fake.calls).toHaveLength(issued));
    };
    expect(await measure('About')).toEqual({ intersects: true });
    // Below y 390 on the 390x844 screen: the height is measured against the height, not the width.
    expect(await measure('Lower')).toEqual({ intersects: true });
    expect(await measure('Password')).toEqual({ intersects: true });
    // Below the 844-point screen.
    expect(await measure('Hidden')).toEqual({ intersects: false });
    await expect(measure('Unplaced')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    // Refuses when the window has no known screen origin.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] }));
    const [hidden] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Hidden', exact: true } } }, operation());
    await expect(h.handle.measureViewportIntersection!(hidden!.ref, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(ORIGIN_UNKNOWN_BOUNDS),
    });
  });

  it('measures against a resized screen once the device confirms it, without waiting for an observe', async () => {
    const h = harness();
    await openHandle(h);
    const below = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Below', rect: { x: 10, y: 850, width: 100, height: 20 } };
    const locateBelow = async () => {
      const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Below', exact: true } } }, operation());
      return h.handle.measureViewportIntersection!(node!.ref, operation());
    };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, below] }));
    expect(await locateBelow()).toEqual({ intersects: false });

    // A foldable unfolds: the tree grows to 402x874, and the device's screen agrees.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, below], viewport: { width: 402, height: 874 } }));
    h.fake.respond('capture.screenshot', () => ({ logicalWidth: 402, logicalHeight: 874 }));
    expect(await locateBelow()).toEqual({ intersects: true });
  });

  it('reports a located field empty while its hint shows, and a container by the text below it', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ANDROID_ID_SNAPSHOT);
    const [name] = await h.handle.locate!(testIdQuery('name'), operation());
    const [form] = await h.handle.locate!(testIdQuery('form'), operation());
    expect(name?.states?.empty).toBe(true);
    expect(form?.states?.empty).toBe(false);
  });
});

describe('Android coordinates', () => {
  /** A rect agent-device measured in physical pixels, as it reports it in dp at `density`. */
  const dp = (rect: { x: number; y: number; width: number; height: number }, density: number) => ({
    x: rect.x / density, y: rect.y / density, width: rect.width / density, height: rect.height / density,
  });
  /** A whole-screen capture of `width` by `height` physical pixels, in dp at `density`. */
  const screen = (width: number, height: number, density: number, nodes: readonly RawNode[]) => ({
    nodes: [
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: dp({ x: 0, y: 0, width, height }, density) },
      ...nodes,
    ],
    viewport: { width: width / density, height: height / density },
    coordinates: { unit: 'dp' as const, pixelDensity: density },
  });
  /** Answers every screenshot with a white PNG of this size. */
  const screenshotOf = (h: Harness, width: number, height: number, density?: number) =>
    h.fake.respond('capture.screenshot', (args) => {
      writeFileSync((args as { path: string }).path, encodePng({ width, height, channels: 3, pixels: new Uint8Array(width * height * 3).fill(255) }));
      return { path: (args as { path: string }).path, ...(density === undefined ? {} : { coordinates: { unit: 'dp' as const, pixelDensity: density } }) };
    });
  /** Answers every capture with a password field at `rect` physical pixels on that screen. */
  const passwordAt = (h: Harness, width: number, height: number, density: number, rect: { x: number; y: number; width: number; height: number }) =>
    h.fake.respond('capture.snapshot', () =>
      screen(width, height, density, [{ ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: dp(rect, density) }]),
    );
  /** The image pixels per viewport unit core reads off an observation's pixels: the engine's scale, else the image's width over the viewport's. */
  const resolvedScale = ({ pixels, viewport }: EngineSnapshot) => pixels!.scale ?? decodePng(pixels!.data).width / viewport.width;
  /** The RGB of the pixel at column `x`, row `y` of a decoded image. */
  const pixelAt = (image: ReturnType<typeof decodePng>, x: number, y: number) =>
    [...image.pixels.subarray((y * image.width + x) * image.channels, (y * image.width + x) * image.channels + 3)];

  /** Answers every capture with the mobile benchmark's 240 by 100 dp tap pad on a 1080x2400 screen at 420 dpi. */
  const tapPad = (h: Harness) =>
    h.fake.respond('capture.snapshot', () =>
      screen(1080, 2400, 2.625, [{ ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: dp({ x: 105, y: 1050, width: 630, height: 263 }, 2.625) }]),
    );
  const namesPixelsOption = expect.stringContaining("mobile({ platform: 'android', coordinates: 'px' })");

  it('reports element dp bounds, rounds screen viewport to whole dp, and sends swipe points unconverted', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    tapPad(h);

    const snapshot = await h.handle.observe!({}, operation());

    expect(named(snapshot.root, 'Pad').rect?.width).toBeCloseTo(240, 6);
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });

    await h.handle.performAt!({ x: 160, y: 450 }, { kind: 'swipeTo', target: { x: 40, y: 400 } }, operation());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 160, y: 450 }, to: { x: 40, y: 400 } });
  });

  it('keeps the known screen size for observations and screen scrolls when a later capture reports no screen bounds and shows only a dialog', async () => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    const snapshot = await h.handle.observe!({}, operation());
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });

    // agent-device 0.22.4 leaves the bounds out when the display changes during the dump.
    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', label: 'Dialog', rect: { x: 55, y: 357, width: 300, height: 200 } }],
      coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
    }));

    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 411, height: 914 });
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 411, height: 914 });

    await h.handle.perform!(snapshot.root.ref, { kind: 'scrollTo', edge: 'bottom' }, testCall());
    const { from, to } = h.fake.lastArgs('interactions.swipe') as { from: { x: number; y: number }; to: { x: number; y: number } };
    // Past the dialog's 557 dp bottom edge, inside the 914 dp screen.
    expect(Math.max(from.y, to.y)).toBeGreaterThan(557);
    expect(Math.max(from.y, to.y)).toBeLessThan(914);
  });

  it('adopts and traces rotated screen sizes for both unbounded and reported captures', async () => {
    const buttons = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } } as const;
    const viewportsOf = (h: Harness) => h.events.flatMap((event) => (event.type === 'snapshot' ? [event.snapshot.viewport] : []));

    // Captures with no screen bounds adopt their rotated node span.
    const unbounded = harness({ platform: 'android' });
    await unbounded.start();
    await unbounded.open({ traced: true });
    await unbounded.handle.openApp!(undefined, operation());
    const withoutBounds = (width: number, height: number) => () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width, height } }],
      coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
    });
    unbounded.fake.respond('capture.snapshot', withoutBounds(411, 914));
    await unbounded.handle.locate!(buttons, operation());
    unbounded.fake.respond('capture.snapshot', withoutBounds(914, 411));
    await unbounded.handle.locate!(buttons, operation());
    expect(viewportsOf(unbounded)).toEqual([{ width: 411, height: 914 }, { width: 914, height: 411 }]);
    expect((await unbounded.handle.observe!({}, operation())).viewport).toEqual({ width: 914, height: 411 });

    // Reported captures replace the viewport across asymmetric system bars (portrait bottom bar vs landscape side bar).
    const reported = harness({ platform: 'android' });
    await reported.start();
    await reported.open({ traced: true });
    await reported.handle.openApp!(undefined, operation());
    reported.fake.respond('capture.snapshot', () => screen(1080, 2274, 2.625, []));
    await reported.handle.locate!(buttons, operation());
    reported.fake.respond('capture.snapshot', () => screen(2274, 954, 2.625, []));
    await reported.handle.locate!(buttons, operation());
    expect(viewportsOf(reported)).toEqual([{ width: 411, height: 866 }, { width: 866, height: 363 }]);
  });

  it('masks a secure field at density scale on full-display, taller system-bar, and subsequent unbounded captures', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 1080, 2400, 2.625);
    await openHandle(h);
    passwordAt(h, 1080, 2400, 2.625, { x: 0, y: 2100, width: 1080, height: 150 });

    const full = await h.handle.observe!({ pixels: true }, operation());
    expect(full.maskedRegionCount).toBe(1);
    const decoded = decodePng(full.pixels!.data);
    expect(pixelAt(decoded, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2249)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2090)).toEqual([255, 255, 255]);
    expect(pixelAt(decoded, 540, 2260)).toEqual([255, 255, 255]);
    const scale = resolvedScale(full);
    expect(scale).toBe(2.625);
    expect({ width: Math.round(decoded.width / scale), height: Math.round(decoded.height / scale) }).toEqual({ width: 411, height: 914 });

    // A later capture with no screen bounds whose nodes are a pixel narrower still masks against the reported screen.
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: dp({ x: 0, y: 0, width: 1079, height: 2400 }, 2.625) },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: dp({ x: 0, y: 1500, width: 1079, height: 150 }, 2.625) },
      ],
      coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
    }));
    const unboundedShot = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    const unboundedObs = await h.handle.observe!({ pixels: true }, operation());
    expect(unboundedObs.maskedRegionCount).toBe(1);
    for (const image of [decodePng(unboundedObs.pixels!.data), unboundedShot]) {
      expect(pixelAt(image, 540, 1500)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 540, 1490)).toEqual([255, 255, 255]);
    }

    // The window leaves out the bottom navigation bar; the screenshot is the whole display.
    passwordAt(h, 1080, 2274, 2.625, { x: 0, y: 1500, width: 1080, height: 150 });
    const barObs = await h.handle.observe!({ pixels: true }, operation());
    const barShot = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    expect(barObs.maskedRegionCount).toBe(1);
    for (const image of [decodePng(barObs.pixels!.data), barShot]) {
      expect(pixelAt(image, 540, 1500)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 540, 1649)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 540, 1490)).toEqual([255, 255, 255]);
      expect(pixelAt(image, 540, 1660)).toEqual([255, 255, 255]);
    }
  });

  it('reads a landscape screenshot at the display density when the window beside a side navigation bar is narrower than the image', async () => {
    const h = harness({ platform: 'android' });
    // The 2400x1080 display in landscape, with a 126 pixel navigation bar on the right that the window leaves out.
    screenshotOf(h, 2400, 1080, 2.625);
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(2274, 1080, 2.625, []));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());

    expect(snapshot.viewport).toEqual({ width: 866, height: 411 });
    expect(resolvedScale(snapshot)).toBe(2.625);
  });

  it('withholds a screenshot with a secure field when image geometry does not match the screen', async () => {
    // dp with no reported screen bounds: screen is read off nodes, which cannot place the image.
    const unreported = harness({ platform: 'android' });
    screenshotOf(unreported, 1080, 2400, 2);
    await openHandle(unreported);
    unreported.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 0, y: 300, width: 400, height: 80 } },
        { ref: 'e2', index: 1, depth: 0, type: 'android.widget.Button', label: 'Sign in', rect: { x: 0, y: 400, width: 450, height: 50 } },
      ],
      coordinates: { unit: 'dp' as const, pixelDensity: 2 },
    }));
    await expect(unreported.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const unreportedObs = await unreported.handle.observe!({ pixels: true }, operation());
    expect(unreportedObs.pixels).toBeUndefined();
    expect(unreportedObs.maskedRegionCount).toBe(0);

    // dp on a landscape window narrower than the display because of a side navigation bar.
    const sideBar = harness({ platform: 'android' });
    screenshotOf(sideBar, 2400, 1080, 2.625);
    await openHandle(sideBar);
    passwordAt(sideBar, 2274, 1080, 2.625, { x: 600, y: 500, width: 800, height: 100 });
    await expect(sideBar.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/If the app window sits beside a side navigation bar, mobile\(\{ platform: 'android', coordinates: 'px' \}\) masks it$/),
    });
    const sideBarObs = await sideBar.handle.observe!({ pixels: true }, operation());
    expect(sideBarObs.pixels).toBeUndefined();
    expect(sideBarObs.maskedRegionCount).toBe(0);

    // px when the screenshot is smaller than the captured screen (e.g. orientation flip mid-capture).
    const undersized = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(undersized, 1080, 2400);
    await openHandle(undersized);
    undersized.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 2400, height: 1080 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 600, y: 500, width: 800, height: 100 } },
      ],
      viewport: { width: 2400, height: 1080 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));
    await expect(undersized.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const undersizedObs = await undersized.handle.observe!({ pixels: true }, operation());
    expect(undersizedObs.pixels).toBeUndefined();
    expect(undersizedObs.maskedRegionCount).toBe(0);
  });

  it('withholds a screenshot with a secure field when the display density changed between the capture and the screenshot', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 1080, 2400, 3);
    await openHandle(h);
    passwordAt(h, 1080, 2400, 2.625, { x: 0, y: 1500, width: 1080, height: 150 });

    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/display density changed/),
    });
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toBeUndefined();
    expect(snapshot.maskedRegionCount).toBe(0);
  });

  it('observes without pixels on a device whose backend takes no screenshot', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    h.fake.respond('capture.screenshot', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'screenshot is not supported by this backend');
    });

    const snapshot = await h.handle.observe!({ pixels: true }, operation());

    expect(snapshot.pixels).toBeUndefined();
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });
  });

  it('fails an observation, a locate, a screenshot, and an observation with pixels as UNSUPPORTED_CAPABILITY that names coordinates: px when agent-device reads no display density', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    // agent-device read no density for these requests, so it labels them px.
    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 } }],
      viewport: { width: 1080, height: 2400 },
      coordinates: { unit: 'px' as const },
    }));
    h.fake.respond('capture.screenshot', () => ({ coordinates: { unit: 'px' as const } }));
    const refused = { code: 'UNSUPPORTED_CAPABILITY', message: namesPixelsOption };

    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject(refused);
    await expect(h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation())).rejects.toMatchObject(refused);

    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));

    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject(refused);
    await expect(h.handle.observe!({ pixels: true }, operation())).rejects.toMatchObject(refused);
  });

  it('keeps physical pixel bounds and viewport with coordinates: px, sends points as given, and masks secure fields across full, side-bar, and unbounded captures', async () => {
    const h = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(h, 1080, 2400);
    await openHandle(h);
    // Full screen: with no unit asked for, agent-device answers in physical pixels and labels no unit.
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 0, y: 2100, width: 1080, height: 150 } },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: { x: 105, y: 1050, width: 630, height: 263 } },
      ],
      viewport: { width: 1080, height: 2400 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.viewport).toEqual({ width: 1080, height: 2400 });
    expect(named(snapshot.root, 'Pad').rect).toEqual({ x: 105, y: 1050, width: 630, height: 263 });
    expect(snapshot.maskedRegionCount).toBe(1);
    const decoded = decodePng(snapshot.pixels!.data);
    expect([decoded.width, decoded.height, resolvedScale(snapshot)]).toEqual([1080, 2400, 1]);
    expect(pixelAt(decoded, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2249)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2090)).toEqual([255, 255, 255]);
    expect(pixelAt(decoded, 540, 2260)).toEqual([255, 255, 255]);
    const written = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    expect(pixelAt(written, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(written, 540, 2090)).toEqual([255, 255, 255]);

    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ x: 420, y: 1181 });
    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'swipeTo', target: { x: 105, y: 1050 } }, testCall());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 420, y: 1181 }, to: { x: 105, y: 1050 } });

    // Landscape window beside a 126px left side navigation bar masks at pixel coordinates with scale 1.
    screenshotOf(h, 2400, 1080);
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 126, y: 0, width: 2274, height: 1080 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 600, y: 500, width: 800, height: 100 } },
      ],
      viewport: { width: 2274, height: 1080 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));
    const sideBar = await h.handle.observe!({ pixels: true }, operation());
    const sideBarShot = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    expect(sideBar.maskedRegionCount).toBe(1);
    expect(sideBar.pixels!.scale).toBe(1);
    for (const image of [decodePng(sideBar.pixels!.data), sideBarShot]) {
      expect(pixelAt(image, 600, 500)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 1399, 599)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 1000, 490)).toEqual([255, 255, 255]);
      expect(pixelAt(image, 1450, 550)).toEqual([255, 255, 255]);
    }

    // Dialog capture with no screen bounds masks at its own physical pixel coordinates.
    const dialog = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(dialog, 1080, 2400);
    await openHandle(dialog);
    dialog.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 100, y: 100, width: 900, height: 800 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 200, y: 300, width: 600, height: 100 } },
      ],
      appBundleId: ANDROID_APP_PACKAGE,
    }));
    const dialogObs = await dialog.handle.observe!({ pixels: true }, operation());
    expect(dialogObs.maskedRegionCount).toBe(1);
    expect(dialogObs.pixels!.scale).toBe(1);
    const dialogImage = decodePng(dialogObs.pixels!.data);
    expect(pixelAt(dialogImage, 200, 300)).toEqual([0, 0, 0]);
    expect(pixelAt(dialogImage, 799, 399)).toEqual([0, 0, 0]);
    expect(pixelAt(dialogImage, 500, 290)).toEqual([255, 255, 255]);
  });

  /**
   * agent-device's refusal of a path that ends below a 1080x2400 screen, at
   * (399, 2415), the (152, 920) dp a test sends: it checks the path in
   * physical pixels and words the refusal in them, then converts only the
   * details to dp at `density`. `top` is a bar above the area it checks.
   */
  const gestureHint = 'Use the coordinate units snapshot reports: points on Apple platforms, physical pixels on Android (dp under coordinateUnit dp), not screenshot pixels. Move the gesture away from the edge or reduce its translation, scale, or rotation.';
  const outOfBounds = (density: number, top = 0) => () => {
    throw new AppError('INVALID_ARGS', `Gesture point (399, 2415) is outside the usable area of the 1080x${2400 - top} viewport`, {
      reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
      viewport: { x: 0, y: top / density, width: 1080 / density, height: (2400 - top) / density },
      sample: { offsetMs: 100, point: { x: 399 / density, y: 2415 / density } },
      coordinates: { unit: 'dp', pixelDensity: density },
      hint: gestureHint,
    });
  };
  const testHint = 'Use the density-independent pixels (dp) the screen reports, not screenshot pixels, and move the gesture away from the edge.';
  /** agent-device's refusal of a request in dp on a device that answered no density read. */
  const densityUnknown = () => {
    throw new AppError('UNSUPPORTED_OPERATION', 'No display density could be read for this request, so its dp coordinates cannot be converted.', {
      reason: 'coordinate_unit_density_unknown',
      dispatched: 'no',
      coordinates: { unit: 'px' },
      hint: 'This device answered no density read. Send coordinateDensity with the pixelDensity of an earlier coordinates label, or send this request with coordinateUnit native and physical pixels.',
    });
  };

  it.each([
    {
      refusal: 'in dp, to a test',
      refuse: outOfBounds(2.625),
      call: testCall,
      message: `Gesture point (152, 920) is outside the usable area of the 411.43x914.29 dp viewport. Hint: Nothing was sent. ${testHint}`,
    },
    {
      refusal: 'in dp, to the agent',
      refuse: outOfBounds(2.625),
      call: operation,
      message: 'Gesture point (152, 920) is outside the usable area of the 411.43x914.29 dp viewport. Hint: Nothing was sent. Choose a point farther inside the screenshot, away from its edges.',
    },
    {
      refusal: 'in dp below a status bar, naming where its area starts',
      refuse: outOfBounds(2.625, 63),
      call: testCall,
      message: `Gesture point (152, 920) is outside the usable area of the 411.43x890.29 dp viewport at (0, 24). Hint: Nothing was sent. ${testHint}`,
    },
    {
      refusal: 'in dp below a viewport cut by the open keyboard',
      refuse: () => {
        throw new AppError('INVALID_ARGS', 'Gesture point (399, 1848) is outside the usable area of the 1080x1575 viewport', {
          reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
          viewport: { x: 0, y: 0, width: 1080 / 2.625, height: 600 },
          sample: { offsetMs: 100, point: { x: 152, y: 704 } },
          coordinates: { unit: 'dp', pixelDensity: 2.625 },
        });
      },
      call: testCall,
      message: 'Gesture point (152, 704) is outside the usable area of the 411.43x600 dp viewport. Hint: Nothing was sent. The open soft keyboard cuts the 914-dp screen to that viewport for a swipe with no duration; pass duration to send the path as given, across the keyboard.',
    },
  ])('words a swipe agent-device refused as out of bounds $refusal', async ({ refuse, call, message }) => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    await h.handle.observe!({}, operation());
    h.fake.respond('interactions.swipe', refuse);

    await expect(h.handle.performAt!({ x: 100, y: 200 }, { kind: 'swipeTo', target: { x: 152, y: 920 } }, call())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `swipeTo at point failed: ${message}`,
    });
  });

  it('fails pointer, locator, and keyboard-dismiss inputs as UNSUPPORTED_CAPABILITY naming coordinates: px when agent-device reads no density', async () => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    const pad = { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: dp({ x: 105, y: 1050, width: 630, height: 263 }, 2.625) };
    h.fake.respond('capture.snapshot', () => ({
      ...screen(1080, 2400, 2.625, [pad]),
      appBundleId: ANDROID_APP_PACKAGE,
      keyboard: { kind: 'visible', frame: dp({ x: 0, y: 1500, width: 1080, height: 900 }, 2.625) },
    }));
    const snapshot = await h.handle.observe!({}, operation());
    h.fake.respond('interactions.pan', densityUnknown);
    h.fake.respond('interactions.press', densityUnknown);
    h.fake.respond('interactions.swipe', densityUnknown);
    h.fake.respond('command.keyboard', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'The keyboard cannot be dismissed automatically');
    });

    const tapFailure = h.handle.performAt!({ x: 100, y: 200 }, { kind: 'tap' }, testCall());
    await expect(tapFailure).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: namesPixelsOption });
    await expect(tapFailure).rejects.not.toThrow(/coordinateDensity/);

    await expect(h.handle.perform!(named(snapshot.root, 'Pad').ref, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, testCall())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
    await expect(h.handle.perform!(snapshot.root.ref, { kind: 'scrollTo', edge: 'bottom' }, testCall())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
    await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
  });

  it('leaves out an edge-to-edge navigation bar at a fractional density, and keeps a wide popup that ends a pixel above the edge', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    // At density 2.625 the 96 pixel bar's bottom edge converts to
    // 914.2857142857142 dp, one floating-point step short of the screen.
    h.fake.respond('capture.snapshot', () => {
      const captured = screen(1080, 2400, 2.625, [
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pay', bundleId: ANDROID_APP_PACKAGE, rect: dp({ x: 100, y: 1000, width: 880, height: 150 }, 2.625) },
        { ref: 'e3', index: 2, depth: 0, type: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 2304, width: 1080, height: 96 }, 2.625) },
        { ref: 'e4', index: 3, parentIndex: 2, depth: 1, type: 'android.widget.Button', label: 'Back', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2304, width: 200, height: 96 }, 2.625) },
        { ref: 'e5', index: 4, depth: 0, type: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 1900, width: 1080, height: 499 }, 2.625) },
        { ref: 'e6', index: 5, parentIndex: 4, depth: 1, type: 'android.widget.Button', label: 'Reply', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2000, width: 300, height: 120 }, 2.625) },
      ]);
      return { ...captured, nodes: captured.nodes.map((node, index) => (index === 0 ? { ...node, bundleId: ANDROID_APP_PACKAGE } : node)) };
    });

    const snapshot = await h.handle.observe!({}, operation());

    const names = [...walk(snapshot.root)].map((node) => node.name).filter((name) => name !== undefined);
    expect(names).toContain('Pay');
    expect(names).toContain('Reply');
    expect(names).not.toContain('Back');
  });
});

describe('a screen agent-device cannot read yet', () => {
  const ABOUT = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
  const insufficientContent = () =>
    new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
      androidSnapshotHelperFailureReason: 'content-poor-app-window',
    });
  const unreadable = () => {
    throw insufficientContent();
  };

  it('returns empty for locate while unreadable so polling waits, but fails observe and other snapshot errors', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', unreadable);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toEqual([]);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);

    h.fake.respond('capture.snapshot', () => {
      throw new AppError('COMMAND_FAILED', 'adb went away');
    });
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('fails a locate whose capture spent the budget with the reason, so the wait ends saying why', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('capture.snapshot', () => new Promise((_, reject) => setTimeout(() => reject(insufficientContent()), 600)));
      const located = h.handle.locate!(ABOUT, { ...operation(), timeoutMs: 1_000 });
      const settled = expect(located).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('insufficient foreground app content') });
      await vi.advanceTimersByTimeAsync(600);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats APP_NOT_RUNNING as empty only while launching after navigate, failing after a snapshot succeeds or after uninstall', async () => {
    const notRunning = () => {
      throw new AppError('COMMAND_FAILED', "app 'com.foo' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
    };
    const h = harness();
    await openHandle(h);
    await h.handle.navigate!({ url: 'myapp://orders/42' }, { ...operation(), origin: 'test' });
    h.fake.respond('capture.snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toEqual([]);
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);
    h.fake.respond('capture.snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const uninstalled = harness();
    await openHandle(uninstalled);
    uninstalled.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', appId: 'com.example.app', wasInstalled: true }));
    await uninstalled.surface.uninstallApp('com.example.app', new AbortController().signal);
    uninstalled.fake.respond('capture.snapshot', notRunning);
    await expect(uninstalled.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});

describe('the trace', () => {
  it('emits a snapshot event on locate only when traced, with no extra snapshot, and reports device info', async () => {
    const h = harness({ device: 'iPhone 16' });
    await h.start();
    await h.open({ traced: true });
    await h.handle.openApp!(undefined, operation());
    expect(await h.handle.info!(operation())).toEqual({ platform: 'ios', device: 'iPhone 16' });
    const screens = (): EngineSnapshot[] => h.events.flatMap((event) => (event.type === 'snapshot' ? [event.snapshot] : []));
    await h.handle.observe!({}, operation());
    const snapshots = h.fake.calls.filter((call) => call.method === 'capture.snapshot').length;
    await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'capture.snapshot')).toHaveLength(snapshots + 1);
    expect(screens()).toHaveLength(1);
    expect(named(screens()[0]!.root, 'Back').role).toBe('button');
    expect(screens()[0]!.location).toContain('com.apple.Preferences');

    const untraced = harness();
    await openHandle(untraced);
    await untraced.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(untraced.events).toEqual([]);
  });
});
