/** What a mobile handle adds to `context`, over a scripted client: input, the viewport, the raw session, and the keyboard. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch, secrets } from '@e2e-dev/core';
import { AppError } from 'agent-device';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, keyboardOn, harness, openHandle, operation, recordedExtensions, stepFactory, testCall, UNREAD_SCREEN, type Harness, IOS_TARGET, OWNER } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, remoteTool, screenRootOf, sleep } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('context device members', () => {
  const { steps, labelOf, contextFor, screenFor } = recordedExtensions();

  it('adds the device members to context flat, names the device in metadata', async () => {
    const h = harness();
    await openHandle(h);
    const extension = h.handle.extend!(stepFactory(), UNREAD_SCREEN);
    expect(typeof extension.context?.setLocale).toBe('function');
    expect(Object.hasOwn(extension.context!, 'locator')).toBe(false);
    const raw = extension.context!.unstable_raw;
    expect({ ...extension.metadata }).toEqual({ deviceId: raw.deviceId, deviceName: raw.deviceName, session: raw.session });
  });

  it.each([
    ['up', 'up'],
    ['fast-forward', 'media-fast-forward'],
  ] as const)('context.pressRemote(%j) presses the agent-device tv-remote button %s', async (key, button) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).pressRemote(key);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([['command.tvRemote', { platform: 'ios', button }]]);
  });

  it('screen.keyboard types and presses into the focused field', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;
    await screen.keyboard.type('hello');
    await screen.keyboard.press('Backspace');
    await screen.keyboard.press('Enter');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.type', { text: 'hello' }],
      ['interactions.type', { text: '\b' }],
      ['command.keyboard', { action: 'enter' }],
    ]);
  });

  it('screen.keyboard refuses a bad argument before it reaches the device', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    await expect(screen.keyboard.press(secrets.get('PIN') as never)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('screen.keyboard.press') });
    await expect(screen.keyboard.type(42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.keyboard.press('Backspace2')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.methods()).not.toContain('interactions.type');
  });

  it.each([
    ['Tab', 'UNSUPPORTED_CAPABILITY'],
    ['Control+a', 'UNSUPPORTED_CAPABILITY'],
    ['Backspace2', 'INVALID_ARGUMENT'],
    ['', 'INVALID_ARGUMENT'],
    [8, 'INVALID_ARGUMENT'],
    [8n, 'INVALID_ARGUMENT'],
    [null, 'INVALID_ARGUMENT'],
  ] as const)('screen.keyboard.press(%s) fails with %s before any device call', async (key, code) => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;
    await expect(screen.keyboard.press(key as never)).rejects.toMatchObject({ code });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('screen.keyboard.press names a string that is no key by its length only, since it may be typed input', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const refused = screen.keyboard.press('hunter2');
    await expect(refused).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('7 chars') });
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining('hunter2') });
  });

  it('screen.keyboard.type refuses anything but a string, such as a Secret, before any device call', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;
    await expect(screen.keyboard.type({ name: 'PASSWORD' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it.each(['toString', '', 3])('context.pressRemote refuses %j, a name outside the list, before any device call', async (key) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(contextFor(h).pressRemote(key as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('not a remote key; press one of up, down, left, right, select, back, menu, home, play') });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('fails a remote key the device has no button for with UNSUPPORTED_CAPABILITY', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('command.tvRemote', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'tv-remote is not supported on this device');
    });
    await expect(contextFor(h).pressRemote('menu')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.methods()).toContain('command.tvRemote');
  });

  it.each(['volume-up', 'volume-down', 'power'] as const)('context.pressButton(%j) presses that agent-device hardware button on the selected device', async (button) => {
    const h = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(contextFor(h).pressButton(button)).resolves.toBeUndefined();
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([['command.hardwareButton', { platform: 'android', serial: 'emulator-5554', button }]]);
  });

  it.each(['toString', '', 3])('context.pressButton refuses %j, a name outside the list, before any device call', async (button) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(contextFor(h).pressButton(button as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('not a hardware button; press one of volume-up, volume-down, power') });
    expect(h.fake.calls).toHaveLength(before);
    // The recorder labels the step before the method runs, and redacts the label as text.
    expect(labelOf('context.pressButton', button as never)).toBe(String(button));
  });

  it('maps agent-device\'s refusal of a simulator\'s hardware button to UNSUPPORTED_CAPABILITY with its hint', async () => {
    const h = harness();
    await openHandle(h);
    // agent-device 0.21.42's own refusal on an iOS simulator, as an iPhone 18 Pro simulator returned it.
    const hint = 'hardware-button volume is supported on physical iPhone and iPad; iOS Simulators refuse because XCUIDevice exposes no volume press there.';
    h.fake.respond('command.hardwareButton', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'hardware-button is not supported on this device', { reason: 'unsupported-device-kind', hint });
    });
    await expect(contextFor(h).pressButton('volume-up')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(hint) });
    expect(h.fake.methods()).toContain('command.hardwareButton');
  });

  describe('viewport', () => {
    it.each(['ios', 'android'] as const)('reads the %s viewport as a recorded resource without capturing pixels', async (platform) => {
      const h = harness({ platform });
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 402, height: 874 } }));
      await openHandle(h);
      const screen = screenFor(h);
      const before = h.fake.calls.length;

      expect(await screen.viewport()).toEqual({ width: 402, height: 874 });
      expect(steps.get('screen.viewport')).toEqual({ name: 'screen.viewport' });
      expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot']);
    });

    it('keeps its learned size isolated from the returned object and reads a new orientation', async () => {
      const h = harness();
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 } }));
      await openHandle(h);
      const screen = screenFor(h);
      const portrait = await screen.viewport();
      expect(portrait).toEqual({ width: 390, height: 844 });
      Object.assign(portrait, { width: 1, height: 1 });
      const screenshotsBeforeRotation = h.fake.methods().filter((method) => method === 'capture.screenshot').length;
      await contextFor(h).setOrientation('landscape-left');
      h.fake.respond('capture.snapshot', () => ({ nodes: [] }));
      expect(await screen.viewport()).toEqual({ width: 390, height: 844 });

      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 844, height: 390 } }));
      expect(await screen.viewport()).toEqual({ width: 844, height: 390 });
      expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(screenshotsBeforeRotation);
    });

    it('returns a fractional iOS viewport in points as the device reports it, unrounded', async () => {
      const h = harness();
      // An iPad app window resized in Stage Manager can measure a fraction of a point.
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 507.5, height: 694.5 } }));
      await openHandle(h);

      expect(await screenFor(h).viewport()).toEqual({ width: 507.5, height: 694.5 });
    });

    it('returns the Android viewport in whole dp', async () => {
      const h = harness({ platform: 'android' });
      h.fake.respond('capture.snapshot', () => ({
        nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080 / 2.625, height: 2400 / 2.625 } }],
        viewport: { width: 1080 / 2.625, height: 2400 / 2.625 },
        coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
      }));
      await openHandle(h);

      expect(await screenFor(h).viewport()).toEqual({ width: 411, height: 914 });
    });

    it('adopts a rotated Android window that leaves out a system bar, which the whole-display screenshot does not match', async () => {
      const h = harness({ platform: 'android' });
      const window = (width: number, height: number) => ({
        nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width, height } }],
        viewport: { width, height },
        coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
      });
      h.fake.respond('capture.snapshot', () => window(411, 890));
      // Under dp the screenshot reports the whole display, the navigation bar included.
      h.fake.respond('capture.screenshot', () => ({ logicalWidth: 411, logicalHeight: 914 }));
      await openHandle(h);
      const screen = screenFor(h);
      expect(await screen.viewport()).toEqual({ width: 411, height: 890 });
      h.fake.respond('capture.snapshot', () => window(914, 387));

      expect(await screen.viewport()).toEqual({ width: 914, height: 387 });
    });

    it.each([
      { logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 },
      { width: 1170, height: 2532, pixelDensity: 3 },
    ])('reuses logical screenshot dimensions when landscape snapshots have no bounds: %j', async (screenshot) => {
      const h = harness({}, false);
      h.fake.respond('capture.snapshot', () => ({ nodes: [] }));
      h.fake.respond('capture.screenshot', () => screenshot);
      await openHandle(h);
      const screen = screenFor(h);
      await contextFor(h).setOrientation('landscape-left');

      expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
      expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
      expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);
    });

    it('preserves the existing failure when neither the snapshot nor screenshot establishes the viewport', async () => {
      const h = harness({}, false);
      h.fake.respond('capture.snapshot', () => ({ nodes: [] }));
      h.fake.respond('capture.screenshot', () => ({ width: 1170, height: 2532 }));
      await openHandle(h);

      await expect(screenFor(h).viewport()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('viewport is unknown') });
    });

    it('shares one action budget between snapshot and screenshot, reading the current budget per call', async () => {
      vi.useFakeTimers();
      const h = harness({}, false);
      await openHandle(h);
      h.fake.respond('capture.snapshot', async () => {
        await sleep(60);
        return { nodes: [] };
      });
      h.fake.respond('capture.screenshot', async () => {
        await sleep(60);
        return { logicalWidth: 390, logicalHeight: 844 };
      });
      let timeoutMs = 100;
      const screen = screenFor(h, () => testCall(undefined, timeoutMs));
      const timedOut = expect(screen.viewport()).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('screen.viewport') });
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      await vi.advanceTimersByTimeAsync(20);

      timeoutMs = 200;
      const next = screen.viewport();
      await vi.advanceTimersByTimeAsync(120);
      expect(await next).toEqual({ width: 390, height: 844 });
    });

    it('cancels a pending read and follows the same fixture into a fresh teardown signal', async () => {
      const h = harness();
      await openHandle(h);
      let controller = new AbortController();
      let release!: () => void;
      let captured!: () => void;
      const pendingCapture = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { captured = resolve; });
      h.fake.respond('capture.snapshot', async () => {
        captured();
        await pendingCapture;
        return SETTINGS_SNAPSHOT;
      });
      const screen = screenFor(h, () => testCall(controller.signal, 5_000));
      const cancelled = expect(screen.viewport()).rejects.toMatchObject({ code: 'CANCELLED' });
      await started;
      controller.abort();
      await cancelled;
      release();
      const before = h.fake.calls.length;
      await expect(screen.viewport()).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(h.fake.calls).toHaveLength(before);

      controller = new AbortController();
      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
    });

    it('does not start a new transition wait for controls that appear after the read', async () => {
      autoAdvanceTimers();
      const h = harness({ transition: 120 });
      await openHandle(h);
      await observed(h, 'Back');
      await sleep(150);
      const startedAt = Date.now();
      await screenFor(h).viewport();
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...SETTINGS_NODES, { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } }],
      }));
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());

      expect(Date.now() - startedAt).toBeLessThan(120);
    });
  });

  describe('unstable_raw', () => {
    const BOOTED = { platform: 'ios', id: '5A1C0DE5-0000-4000-8000-000000000001', device: 'iPhone 17 Pro', booted: true };

    it('names the session, the device agent-device booted, and hands out the session client, outside any step', async () => {
      const h = harness({ device: 'iPhone 17 Pro' });
      h.fake.respond('devices.boot', () => BOOTED);
      await openHandle(h);
      const device = contextFor(h);
      expect(device.unstable_raw).toEqual({
        platform: 'ios',
        session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0`,
        deviceId: BOOTED.id,
        deviceName: 'iPhone 17 Pro',
        selection: { platform: 'ios', device: 'iPhone 17 Pro' },
        client: h.fake.client,
      });
      expect(steps.has('context.unstable_raw')).toBe(false);
      const before = h.fake.calls.length;
      await device.unstable_raw.client.apps.list(device.unstable_raw.selection);
      expect(h.fake.calls.slice(before)).toEqual([{ method: 'apps.list', args: { platform: 'ios', device: 'iPhone 17 Pro' } }]);
    });

    it('follows the session option and selects a configured UDID by id', async () => {
      const h = harness({ device: BOOTED.id, session: 'host' });
      h.fake.respond('devices.boot', () => BOOTED);
      await openHandle(h);
      const { session, selection } = contextFor(h).unstable_raw;
      // The `session` option prefixes every slot's session with the owner pid, run id, and slot.
      expect(session).toBe(`host-${OWNER}-run_1-${IOS_TARGET}-0`);
      expect(selection).toEqual({ platform: 'ios', udid: BOOTED.id });
    });

    it('is INVALID_STATE once the worker disposed the session', async () => {
      const h = harness();
      h.fake.respond('devices.boot', () => BOOTED);
      await openHandle(h);
      const device = contextFor(h);
      const handle = device.unstable_raw;
      await h.handle.dispose(cleanup());
      await h.worker.dispose(cleanup());
      expect(() => device.unstable_raw).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => handle.client).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    });
  });

  describe('dismissing a keyboard agent-device refuses', () => {
    const NO_DISMISS_KEY = () => {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The Apple runner cannot dismiss this keyboard automatically',
      );
    };
    const KEYBOARD_FRAME = { x: 0, y: 583, width: 390, height: 261 };
    /** A form in a scroll view with a checkbox row across the centre of the screen, where a drag from the centre would toggle it. */
    const FORM_NODES = [
      { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 100, width: 390, height: 744 } },
      { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 150, width: 350, height: 44 } },
      { ref: '@e4', index: 3, parentIndex: 1, depth: 2, type: 'other', value: 'checkbox, unchecked', label: 'Cheese', rect: { x: 20, y: 400, width: 350, height: 44 } },
    ];
    const KEYBOARD_UP = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'visible', frame: KEYBOARD_FRAME } };
    const KEYBOARD_GONE = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'absent' } };
    /** Answers the captures the dismissal takes, in order, then the last one forever. */
    const captures = (h: Harness, snapshots: readonly unknown[]) => {
      let taken = 0;
      h.fake.respond('capture.snapshot', () => snapshots[Math.min(taken++, snapshots.length - 1)]);
    };

    it('reports a field under the measured keyboard as hidden, and the same field as visible once the keyboard is gone', async () => {
      const h = harness();
      await openHandle(h);
      const below = [...FORM_NODES, { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Brand', rect: { x: 20, y: 650, width: 350, height: 44 } }];
      const brand = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true }, name: { kind: 'string', value: 'Brand', exact: true } } } as const;
      const brandByText = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Brand', exact: true } } } as const;
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_UP, nodes: below }));
      // A role query never matches a hidden node; a text query still finds it, hidden.
      expect(await h.handle.locate!(brand, operation())).toEqual([]);
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_GONE, nodes: below }));
      expect((await h.handle.locate!(brand, operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('reads the keyboard band off the keyboard element when the capture measured no frame, and not once the producer saw it gone', async () => {
      const h = harness();
      await openHandle(h);
      const keyboard = { ref: '@e9', index: 8, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 600, width: 390, height: 216 } };
      const below = [...FORM_NODES, { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Brand', rect: { x: 20, y: 820, width: 350, height: 20 } }, keyboard];
      const brand = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Brand', exact: true } } } as const;
      // Brand's centre is under the dock below the keys, which the band reaches down to the bottom of the screen.
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: below }));
      expect((await h.handle.locate!(brand, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_GONE, viewport: { width: 390, height: 844 }, nodes: below }));
      expect((await h.handle.locate!(brand, operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('counts the suggestion strip XCTest lists beside the keyboard as the keyboard, and keeps its own buttons', async () => {
      const h = harness();
      await openHandle(h);
      const nodes = [
        ...FORM_NODES,
        { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Phone', rect: { x: 20, y: 560, width: 350, height: 30 } },
        { ref: '@e6', index: 5, parentIndex: 0, depth: 1, type: 'other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 546, width: 390, height: 44 } },
        { ref: '@e7', index: 6, parentIndex: 5, depth: 2, type: 'button', label: 'Suggestion', rect: { x: 0, y: 546, width: 130, height: 44 } },
        { ref: '@e8', index: 7, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 590, width: 390, height: 216 } },
      ];
      const byText = (value: string) => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }) as const;
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes }));
      expect((await h.handle.locate!(byText('Phone'), operation()))[0]?.states?.hidden).toBe(true);
      expect((await h.handle.locate!(byText('Suggestion'), operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('drags from the point nearest the centre that no control covers, and stops once the keyboard is gone', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP, KEYBOARD_GONE]);
      const before = h.fake.calls.length;
      await keys.dismiss();
      expect(h.fake.methods().slice(before)).toEqual([
        'command.keyboard',
        'capture.snapshot',
        'interactions.swipe',
        'capture.snapshot',
      ]);
      // The centre (195, 422) is on the checkbox, so the drag starts on the nearest row of the grid clear of it, and runs 3 percent of the width.
      expect(h.fake.lastArgs('interactions.swipe')).toEqual({
        from: { x: 195, y: 383 },
        to: { x: expect.closeTo(183.3, 2), y: 383 },
      });
    });

    // A pad of controls covers the centre down to the strip, so the only point clear of controls and above
    // the strip is above the pad. Under the strip's top but over the keys' top would be on the strip.
    const PAD = { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'other', label: 'Pad', rect: { x: 0, y: 200, width: 390, height: 250 } };
    const STRIP = { ref: '@e6', index: 5, parentIndex: 0, depth: 1, type: 'other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 460, width: 390, height: 44 } };
    // A strip holding only text is no control, so nothing but the keyboard's top keeps the drag off it.
    const STRIP_WORDS = { ref: '@e7', index: 6, parentIndex: 5, depth: 2, type: 'StaticText', label: 'Hello', rect: { x: 0, y: 460, width: 130, height: 44 } };

    it('starts the drag above the suggestion strip, over the keys or over a frame derived from them', async () => {
      const keyboardNode = { ref: '@e8', index: 7, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 504, width: 390, height: 216 } };
      const derived = { kind: 'derived', derivation: 'docked-tree', frame: keyboardNode.rect };
      const layouts = [
        { name: 'keys in the tree', nodes: [STRIP, STRIP_WORDS, keyboardNode] },
        { name: 'a frame from the keys', nodes: [STRIP, STRIP_WORDS], keyboard: derived },
      ];
      for (const layout of layouts) {
        const h = harness();
        await openHandle(h);
        await observed(h, 'Back');
        const keys = keyboardOn(h.handle);
        h.fake.respond('command.keyboard', NO_DISMISS_KEY);
        const up = { ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: [...FORM_NODES, PAD, ...layout.nodes], ...(layout.keyboard === undefined ? {} : { keyboard: layout.keyboard }) };
        captures(h, [up, KEYBOARD_GONE]);
        await keys.dismiss();
        const { from } = h.fake.lastArgs('interactions.swipe') as { from: { y: number } };
        expect(from.y, layout.name).toBeLessThan(200);
      }
    });

    it('does not take the suggestion strip alone for the soft keyboard', async () => {
      // With a hardware keyboard, XCTest lists the strip and no keys.
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [{ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: [...FORM_NODES, PAD, STRIP, STRIP_WORDS] }]);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });

    it('keeps each look at the keyboard inside the budget when captures are slow', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      const slow = (snapshots: readonly unknown[], ms: number) => {
        let taken = 0;
        h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(snapshots[Math.min(taken++, snapshots.length - 1)]), ms)));
      };
      // After the drag the keyboard slides out: a rejected frame and no key, while each capture takes 800 ms of the 5 s budget.
      slow([KEYBOARD_UP, moving], 800);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
      // A read that never settles fails as still moving, not as a timeout.
      slow([moving], 1_000);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Read it again') });
    });

    it('drags at the centre of a screen rotated since the last observation', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const landscape = [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 844, height: 390 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 60, width: 844, height: 330 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 80, width: 804, height: 44 } },
      ];
      captures(h, [
        { ...KEYBOARD_UP, viewport: { width: 844, height: 390 }, nodes: landscape, keyboard: { kind: 'visible', frame: { x: 0, y: 230, width: 844, height: 160 } } },
        KEYBOARD_GONE,
      ]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.swipe')).toEqual({
        from: { x: 422, y: 195 },
        to: { x: expect.closeTo(396.68, 2), y: 195 },
      });
    });

    it('refuses to drag a keyboard that is up but has no bounds, rather than guess where it is', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      // A probe that says visible, with no frame and no keyboard element in the tree: the bottom of the
      // screen is no bound, and the centre of this landscape screen may be on the keyboard.
      const landscape = [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 844, height: 390 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 60, width: 844, height: 330 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 80, width: 804, height: 44 } },
      ];
      captures(h, [{ ...SETTINGS_SNAPSHOT, viewport: { width: 844, height: 390 }, nodes: landscape, keyboard: { kind: 'visibility-only', visible: true } }]);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringContaining('without a frame or any keyboard element on screen'),
      });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });

    it('tries a vertical drag when the horizontal one left the keyboard up', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      const swipes = h.fake.calls.filter((call) => call.method === 'interactions.swipe').map((call) => call.args);
      expect(swipes).toEqual([
        { from: { x: 195, y: 383 }, to: { x: expect.closeTo(183.3, 2), y: 383 } },
        { from: { x: 195, y: 383 }, to: { x: 195, y: expect.closeTo(357.68, 2) } },
      ]);
    });

    it.each(['Toolbar', 'NavigationBar'])('drags down across the keyboard in a scroll view behind a full-screen %s', async (type) => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const screen = {
        ...KEYBOARD_UP,
        nodes: [
          ...FORM_NODES.slice(0, 3),
          { index: 3, parentIndex: 0, type, rect: { x: 0, y: 0, width: 390, height: 844 } },
        ],
      };
      const moved = {
        ...screen,
        nodes: [...screen.nodes, { index: 4, parentIndex: 3, type: 'Button', rect: { x: 20, y: 400, width: 350, height: 44 } }],
      };
      captures(h, [screen, screen, moved, KEYBOARD_GONE]);
      await keyboardOn(h.handle).dismiss();
      expect(h.fake.methods().filter((method) => method.startsWith('interactions.'))).toEqual([
        'interactions.swipe', 'interactions.swipe', 'interactions.pan',
      ]);
      // The last capture puts a toolbar button over the centre. Start above it and end halfway down the keyboard.
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 383, dx: 0, dy: 330.5, durationMs: 300 });
    });

    it('avoids a regular toolbar and skips the downward pan outside scroll views', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const bar = { index: 1, parentIndex: 0, type: 'Toolbar', rect: { x: 0, y: 400, width: 390, height: 44 } };
      captures(h, [{ ...KEYBOARD_UP, nodes: [FORM_NODES[0], bar] }]);
      await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: 383 } });
      expect(h.fake.methods()).not.toContain('interactions.pan');
    });

    it.each(['CollectionView', 'Table', 'ScrollView'])('uses only a downward pan between fields in a dense %s', async (type) => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const rows = Array.from({ length: 10 }, (_, i) => {
        const index = 2 + i * 2;
        const y = 100 + i * 52;
        return [
          { index, parentIndex: 1, type: 'Cell', rect: { x: 16, y, width: 358, height: 52 } },
          { index: index + 1, parentIndex: index, type: 'TextField', rect: { x: 36, y: y + 15, width: 318, height: 22 } },
        ];
      }).flat();
      const form = { ...KEYBOARD_UP, nodes: [FORM_NODES[0], { ...FORM_NODES[1], type }, ...rows] };
      captures(h, [form, KEYBOARD_GONE]);
      await keyboardOn(h.handle).dismiss();
      expect(h.fake.methods()).not.toContain('interactions.swipe');
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 412.25, dx: 0, dy: 301.25, durationMs: 300 });
    });

    it('starts only inside a scroll view when the screen has one', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const header = {
        ...KEYBOARD_UP,
        nodes: [
          FORM_NODES[0],
          { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 100, width: 390, height: 200 } },
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 150, width: 350, height: 44 } },
        ],
      };
      captures(h, [header, KEYBOARD_GONE]);
      await keys.dismiss();
      // The centre is clear but outside the scroll view, which ends at y 300: the drag starts on its lowest row of the grid instead.
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: expect.closeTo(295.25, 2) } });
    });

    it('starts on plain text, which a touch does nothing to', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const paragraphs = {
        ...KEYBOARD_UP,
        nodes: [
          ...FORM_NODES.slice(0, 2),
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'static-text', label: 'Terms', rect: { x: 16, y: 120, width: 370, height: 460 } },
        ],
      };
      captures(h, [paragraphs, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: 422 } });
    });

    it('drags at the centre of a flattened tree, which shows no control to steer clear of', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const flattened = {
        ...KEYBOARD_UP,
        nodes: [
          ...FORM_NODES.slice(0, 2),
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'other', rect: { x: 0, y: 100, width: 390, height: 744 } },
        ],
      };
      captures(h, [flattened, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: 422 } });
    });

    it('waits for a keyboard still sliding in before it decides there is nothing to drag', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      captures(h, [moving, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    });

    it.each(['button', 'text-field', 'cell'])('refuses to drag when a standalone %s covers every point above the keyboard', async (type) => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const covered = {
        ...KEYBOARD_UP,
        nodes: [
          FORM_NODES[0],
          { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type, label: 'Canvas', rect: { x: 0, y: 0, width: 390, height: 583 } },
        ],
      };
      captures(h, [covered]);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringMatching(/every point above the keyboard .*is on a control.*Done or close control/s),
      });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
      expect(h.fake.methods()).not.toContain('interactions.pan');
    });

    it('fails naming the alternatives when the keyboard stays up after the downward pan', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP]);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringMatching(/stayed up after dragging.*Done or close control.*Enter/s),
      });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(2);
      expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);
    });

    it('reads the keyboard off its own elements when the capture carries no keyboard fact', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const withKeys = {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e20', index: 10, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 583, width: 390, height: 261 } },
          { ref: '@e21', index: 11, parentIndex: 10, depth: 2, type: 'Key', label: 'q', rect: { x: 2, y: 600, width: 36, height: 44 } },
        ],
      };
      captures(h, [withKeys, SETTINGS_SNAPSHOT]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    });

    it('reads an XCUIElementTypeKeyboard from a WebDriver session as a shown keyboard', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const withKeys = {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e20', index: 10, parentIndex: 0, depth: 1, type: 'XCUIElementTypeKeyboard', rect: { x: 0, y: 583, width: 390, height: 261 } },
        ],
      };
      captures(h, [withKeys, SETTINGS_SNAPSHOT]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    });

    it('retries a sparse capture instead of reading it as a dismissed keyboard', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const sparse = { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };
      captures(h, [KEYBOARD_UP, sparse, KEYBOARD_UP, KEYBOARD_GONE]);
      const before = h.fake.calls.length;
      await keys.dismiss();
      // The sparse tree after the first drag is retried, not trusted: the keyboard it hid is still up, so the second drag follows.
      expect(h.fake.methods().slice(before)).toEqual([
        'command.keyboard',
        'capture.snapshot',
        'interactions.swipe',
        'capture.snapshot',
        'capture.snapshot',
        'interactions.swipe',
        'capture.snapshot',
      ]);
    });

    it('presses Continue on the simulator typing tip before it drags', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const withTip = {
        ...KEYBOARD_UP,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e30', index: 10, parentIndex: 0, depth: 1, type: 'static-text', label: 'Speed up your typing by sliding your finger across the letters to compose a word.', rect: { x: 20, y: 600, width: 350, height: 60 } },
          { ref: '@e31', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Continue', rect: { x: 95, y: 700, width: 200, height: 44 } },
        ],
      };
      captures(h, [withTip, KEYBOARD_GONE]);
      const before = h.fake.calls.length;
      await keys.dismiss();
      expect(h.fake.methods().slice(before)).toEqual(['command.keyboard', 'capture.snapshot', 'interactions.press', 'capture.snapshot']);
      expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 195, y: 722 });
      const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
      expect(presses).not.toHaveLength(0);
      expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
    });

    it('leaves any other refusal to the caller', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', () => {
        throw new AppError('COMMAND_FAILED', 'the runner is busy');
      });
      await expect(keys.dismiss()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });
  });

  describe('screen.keyboard.isShown', () => {
    const KEYBOARD_NODE = { ref: '@e20', index: 10, parentIndex: 0, depth: 1, type: 'XCUIElementTypeKeyboard', rect: { x: 0, y: 583, width: 390, height: 261 } };

    it('answers from the keyboard agent-device measured, with one capture and nothing sent to the device', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const before = h.fake.calls.length;
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: KEYBOARD_NODE.rect } }));
      expect(await keys.isShown()).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE], keyboard: { kind: 'absent' } }));
      // The measurement wins over a keyboard element the tree still lists.
      expect(await keys.isShown()).toBe(false);
      expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot', 'capture.snapshot']);
    });

    it('trusts a keyboard element in the tree when the capture measured nothing, and never reads its absence as no keyboard', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE] }));
      expect(await keys.isShown()).toBe(true);
      // An older agent-device that reports no keyboard reading: no keys in the tree proves nothing.
      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: expect.stringContaining('no keyboard reading') });
    });

    it('reads every keyboard fact agent-device reports the way the keyboard band does, whatever the tree still lists', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const frame = KEYBOARD_NODE.rect;
      const cases: ReadonlyArray<readonly [unknown, readonly unknown[], boolean]> = [
        [{ kind: 'derived', derivation: 'docked-tree', frame }, SETTINGS_NODES, true],
        [{ kind: 'visibility-only', visible: true }, SETTINGS_NODES, true],
        [{ kind: 'visibility-only', visible: false }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ kind: 'tree-rejected', derivation: 'docked-tree', visible: false }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ kind: 'tree-rejected', derivation: 'docked-tree', visible: true }, SETTINGS_NODES, true],
        // A keyboard still sliding in: agent-device lists its keys but rejects the frame.
        [{ kind: 'tree-rejected', derivation: 'docked-tree' }, [...SETTINGS_NODES, KEYBOARD_NODE], true],
        [{ kind: 'unmeasurable', reason: 'window-list-unavailable' }, [...SETTINGS_NODES, KEYBOARD_NODE], true],
      ];
      for (const [keyboard, nodes, shown] of cases) {
        h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
        expect([keyboard, await keys.isShown()]).toEqual([keyboard, shown]);
      }
    });

    it('drags the keyboard away only when screen.keyboard.isShown would say it is up', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'Unable to dismiss the iOS keyboard: the keyboard exposes no dismiss key');
      });
      // A probe that says hidden outranks keys the tree still lists, for both.
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE], keyboard: { kind: 'visibility-only', visible: false } }));
      expect(await keys.isShown()).toBe(false);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });

    it('fails rather than answer false from a tree that stays sparse', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      h.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } }));
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
      // A sparse capture that still carries the producer's reading answers from it.
      h.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' }, keyboard: { kind: 'absent' } }));
      expect(await keys.isShown()).toBe(false);
    });

    it('trusts the keys a cut tree lists, and fails only when a cut tree lists none', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true, nodes: [...SETTINGS_NODES, KEYBOARD_NODE] }));
      expect(await keys.isShown()).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('incomplete') });
    });

    it('captures again while a rejected frame says nothing and no key is drawn on screen, and fails if that lasts', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      let taken = 0;
      // A number pad sliding in lists no key until it lands.
      h.fake.respond('capture.snapshot', () => (taken++ < 2 ? moving : { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'derived', derivation: 'docked-tree', frame: KEYBOARD_NODE.rect } }));
      expect(await keys.isShown()).toBe(true);
      expect(taken).toBe(3);

      const offScreen = { ...KEYBOARD_NODE, rect: { ...KEYBOARD_NODE.rect, y: 900 } };
      // No key at all, and a keyboard left below the screen after it was dismissed.
      for (const nodes of [SETTINGS_NODES, [...SETTINGS_NODES, offScreen]]) {
        taken = 0;
        h.fake.respond('capture.snapshot', () => {
          taken += 1;
          return { ...moving, nodes };
        });
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('Read it again') });
        expect(taken).toBe(4);
      }
    });

    it('fails when agent-device did not prove the keyboard absent and the tree lists none', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const offScreen = { ...KEYBOARD_NODE, rect: { ...KEYBOARD_NODE.rect, y: 900 } };
      // A keyboard left below the screen after it was dismissed is no keyboard shown, with no reading or an unmeasurable one.
      for (const keyboard of [undefined, { kind: 'unmeasurable', reason: 'keyboard-not-observed' }]) {
        h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, offScreen], ...(keyboard === undefined ? {} : { keyboard }) }));
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      }
      // With no viewport and no window, nothing bounds the screen, so the keyboard cannot be placed on it.
      h.fake.respond('capture.snapshot', () => ({ nodes: [offScreen], keyboard: { kind: 'unmeasurable', reason: 'keyboard-viewport-unavailable' } }));
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      const reasons = ['window-root-unavailable', 'window-list-unavailable', 'keyboard-window-probe-failed', 'keyboard-not-observed', 'keyboard-visibility-probe-unsupported'];
      for (const reason of reasons) {
        h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'unmeasurable', reason } }));
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: expect.stringContaining(reason) });
      }
    });

    it('captures a sparse tree again instead of reading it as no keyboard', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const sparse = { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };
      let taken = 0;
      h.fake.respond('capture.snapshot', () => (taken++ === 0 ? sparse : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE] }));
      expect(await keys.isShown()).toBe(true);
      expect(taken).toBe(2);
    });
  });

  it('gives a screen swipe the remaining transition budget after an alert is dismissed', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await screenRootOf(h);
    await contextFor(h).alert('accept');
    const dismissedAt = Date.now();
    const screen = await screenRootOf(h);
    await sleep(30);

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, testCall());

    expect(Date.now() - dismissedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 633, dx: 0, dy: -422, durationMs: 400 });
  });

  it('counts a back, home, remote or hardware button press, shake, lock, unlock, alert, keyboard, rotation, fold, or locale change as an action, so a control that arrives with it waits out the transition budget', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await observed(h, 'Back');
    const device = contextFor(h);
    for (const change of [
      () => h.handle.back!(testCall()),
      () => device.home(),
      () => device.pressRemote('menu'),
      () => remoteTool(h, 'select'),
      () => device.pressButton('volume-up'),
      () => device.shake(),
      () => device.lock(),
      () => device.unlock(),
      () => device.alert('accept'),
      () => h.handle.keyboard!.dismiss!(testCall()),
      () => device.setOrientation('landscape-left'),
      () => device.fold('half-open'),
      () => device.setLocale('fr-FR'),
    ]) {
      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      await observed(h, 'Back');
      await change();
      // The next look shows a control that was not there before the change: the screen it revealed.
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
        ],
      }));
      const startedAt = Date.now();
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e11' });
    }
    // Reads leave the budget alone: clipboard and isLocked change no screen.
    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'unlocked', message: 'Screen is unlocked' }));
    await device.clipboard();
    expect(await device.isLocked()).toBe(false);
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'Submit')).ref, { kind: 'tap' }, testCall());
    expect(Date.now() - startedAt).toBeLessThan(100);
  });

  it('sets the device locale through agent-device and puts back the one it replaced when the handle closes', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    const previous = ['de-DE', 'fr-FR'];
    h.fake.respond('settings.update', (args) => {
      const { setting, state } = args as { setting: string; state: string };
      return setting === 'locale' ? { locale: state, previousLocale: previous.shift() ?? null } : {};
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-fr');
    await contextFor(h).setLocale('zh-hans-cn');
    expect(labelOf('context.setLocale', 'fr-FR')).toBe('fr-FR');
    // The recorder labels a step before the call validates its argument.
    expect(labelOf('context.setLocale', 42)).toBe('number');
    await h.handle.dispose(cleanup());
    // A later handle that changes nothing restores nothing.
    await h.open();
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'android', setting: 'locale', state: 'zh-Hans-CN' }],
      // The locale before the handle's first change, not the one before its last.
      ['settings.update', { platform: 'android', setting: 'locale', state: 'de-DE' }],
    ]);
  });

  it('resets the locale when agent-device reported none before, and retries a failed restore before the next handle opens', async () => {
    const h = harness();
    let refuse = true;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state === 'reset' && refuse) {
        refuse = false;
        throw new AppError('COMMAND_FAILED', 'simctl spawn failed');
      }
      return { locale: state, previousLocale: null };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('ja');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await h.open();
    // The retry went out before the second handle's test could run in Japanese.
    const opened = h.fake.calls.length;
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.length).toBe(opened);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'ja' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'reset' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'reset' }],
    ]);
  });

  it('puts back a locale whose change landed after its caller gave up', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    let land: (() => void) | undefined;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state !== 'fr-FR') return { locale: state, previousLocale: 'de-DE' };
      return new Promise((resolve) => {
        land = () => resolve({ locale: state, previousLocale: 'de-DE' });
      });
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    const abandon = new AbortController();
    const change = contextFor(h, () => testCall(abandon.signal, 5_000)).setLocale('fr-FR');
    await vi.waitFor(() => expect(land).toBeDefined());
    abandon.abort();
    await expect(change).rejects.toBeDefined();
    const closing = h.handle.dispose(cleanup());
    await sleep(10);
    // Nothing is restored while the change is still on its way.
    expect(h.fake.calls.length).toBe(before + 1);
    land!();
    await closing;
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'android', setting: 'locale', state: 'de-DE' }],
    ]);
  });

  it('tries a restore the handle could not make once more when the worker is disposed, before the session closes', async () => {
    const h = harness();
    let refusals = 1;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state === 'en-GB' && refusals-- > 0) throw new AppError('COMMAND_FAILED', 'simctl spawn failed');
      return { locale: state, previousLocale: 'en-GB' };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-FR');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    // An odd budget halves to a fraction, which AbortSignal.timeout refuses.
    await h.worker.dispose({ ...cleanup(), timeoutMs: 5_001 });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'en-GB' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'en-GB' }],
      ['sessions.close', undefined],
    ]);
  });

  it('refuses a locale that is not a language, script, and region tag before any device command', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    for (const locale of ['en_US', 'de-DE-u-co-phonebk', 'sl-rozaj', '', 'not a locale', 42, undefined]) {
      await expect(contextFor(h).setLocale(locale as string)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.length).toBe(before);
  });

  it('reads the harness signal per call, so teardown after a body timeout still drives the device', async () => {
    const h = harness();
    await openHandle(h);
    const timedOut = new AbortController();
    timedOut.abort();
    let current = timedOut.signal;
    const device = contextFor(h, () => testCall(current));
    // The body's signal is dead...
    await expect(device.home()).rejects.toMatchObject({ code: 'CANCELLED' });
    // ...and the same fixture instance follows the harness into the afterEach budget.
    current = new AbortController().signal;
    await expect(device.home()).resolves.toBeUndefined();
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(1);
  });
});
