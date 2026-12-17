/** Actions and session operations through the engine contract over a scripted client: the command each one issues. */

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { decodePng, encodePng } from '../helpers/png.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { named, observed } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('perform', () => {
  it('maps every supported action onto one agent-device command', async () => {
    const h = harness();
    await openHandle(h);
    const op = operation();
    const { root } = await h.handle.observe!({}, op);
    const [about, toggle, search, scroller, back] = ['About', 'Airplane Mode', 'Search', 'Scroller', 'Back'].map((name) =>
      named(root, name),
    );
    const before = h.fake.calls.length;
    await h.handle.perform!(about!.ref, { kind: 'tap' }, op);
    await h.handle.perform!(about!.ref, { kind: 'doubleTap' }, op);
    await h.handle.perform!(about!.ref, { kind: 'multiTap', count: 3 }, op);
    await h.handle.perform!(about!.ref, { kind: 'longPress', durationMs: 900 }, op);
    await h.handle.perform!(about!.ref, { kind: 'longPress' }, op);
    await h.handle.perform!(search!.ref, { kind: 'focus' }, op);
    await h.handle.perform!(about!.ref, { kind: 'hover' }, op);
    await h.handle.perform!(search!.ref, { kind: 'fill', value: 'blue', sensitive: false }, op);
    await h.handle.perform!(search!.ref, { kind: 'clear' }, op);
    await h.handle.perform!(toggle!.ref, { kind: 'uncheck' }, op);
    await h.handle.perform!(toggle!.ref, { kind: 'check' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'Enter' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'a' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'Space' }, op);
    await h.handle.perform!(scroller!.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'up', distance: 0.65, durationMs: 150 }, op);
    await h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, op);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e4', settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e4', count: 2, settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e4', count: 3, settle: true, settleQuietMs: 150 }],
      ['interactions.longPress', { ref: '@e4', settle: true, settleQuietMs: 150, durationMs: 900 }],
      // No duration named: the engine's one-second hold, past a Pressable's delayLongPress.
      ['interactions.longPress', { ref: '@e4', settle: true, settleQuietMs: 150, durationMs: 1000 }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.hover', { ref: '@e4' }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: '@e7', text: 'blue', settle: true, settleQuietMs: 150 }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: '@e7', text: '', settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e6', settle: true, settleQuietMs: 150 }],
      // Enter reaches the field through the soft keyboard, so the unfocused field is tapped first.
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['command.keyboard', { action: 'enter' }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: 'a' }],
      // Space is typed like a character, the unfocused field tapped first.
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: ' ' }],
      // The node swipe re-reads the screen for the keyboard-aware region.
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.pan', { x: 195, y: 620, dx: 0, dy: -200, durationMs: 400, settle: true, settleQuietMs: 150 }],
      // The root swipe drags the screen, since no scroll container sits under its center, settled like a tap.
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.pan', { x: 195, y: 211, dx: 0, dy: 548.6, durationMs: 150, settle: true, settleQuietMs: 150 }],
      ['interactions.drag', { source: '@e4', destination: '@e3' }],
    ]);
    const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
    expect(presses).not.toHaveLength(0);
    expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('refuses a multiTap above agent-device\'s 200 presses before any wait or device call, and sends 200', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const before = h.fake.calls.length;
    // A test step waits for the node to settle and steady before it presses;
    // the refusal comes before those waits, so no snapshot and no press.
    await expect(h.handle.perform!(about.ref, { kind: 'multiTap', count: 201 }, { ...operation(), origin: 'test' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('at most 200'),
    });
    expect(h.fake.calls.slice(before)).toEqual([]);
    await h.handle.perform!(about.ref, { kind: 'multiTap', count: 200 }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e4', count: 200, settle: true, settleQuietMs: 150 },
    ]);
  });

  it.each(['Enter', 'a'])('sends %s to a focused field without tapping it first', async (key) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => (node.label === 'Search' ? { ...node, focused: true } : node)),
    }));
    await openHandle(h);
    const search = await observed(h, 'Search');
    const before = h.fake.calls.length;
    await h.handle.perform!(search.ref, { kind: 'press', key }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([key === 'Enter' ? 'command.keyboard' : 'interactions.type']);
  });

  it('presses Backspace on a field as the delete key agent-device types for \\b, tapping an unfocused field first', async () => {
    const h = harness();
    await openHandle(h);
    const search = await observed(h, 'Search');
    const before = h.fake.calls.length;
    await h.handle.perform!(search.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: '\b' }],
    ]);
  });

  it('refuses Backspace on a control that is not a text field, so it cannot delete from the field that kept focus', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Button', label: 'Done' },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(done.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('only press Backspace on an enabled, editable field'),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).not.toContain('interactions.type');
  });

  it.each([
    ['a disabled textbox', { type: 'TextField', enabled: false }],
    ['a read-only textbox', { type: 'android.widget.EditText', editable: false }],
  ] as const)('refuses Backspace on %s, which a tap cannot focus', async (name, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, label: 'Code', value: '42', ...field },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(code.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(`is ${name}`),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it.each([
    ['a searchbox', { type: 'searchbox', editable: true }],
    ['an editable combobox', { type: 'android.widget.Spinner', editable: true }],
  ] as const)('taps %s before Backspace, as it does a textbox', async (_name, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, label: 'Find', value: 'abc', ...field },
      ],
    }));
    await openHandle(h);
    const find = await observed(h, 'Find');
    const before = h.fake.calls.length;
    await h.handle.perform!(find.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'interactions.type']);
  });

  it.each([
    ['filled', { value: 'Grace' }, []],
    ['empty, over its placeholder', {}, [{ ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'StaticText', label: 'Ada Lovelace' }]],
  ] as const)('taps an unclassified iOS element that fill takes, %s, before Enter, and refuses Backspace on it', async (_name, field, inside) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'Other', label: 'Account', ...field },
        ...inside,
      ],
    }));
    await openHandle(h);
    const account = await observed(h, 'Account');
    let before = h.fake.calls.length;
    await h.handle.perform!(account.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'command.keyboard']);
    // It may be a container of text, where a tap leaves focus in another field.
    before = h.fake.calls.length;
    await expect(h.handle.perform!(account.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('use fill() or clear()'),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it('refuses Backspace on an unclassified iOS element that fill refuses, without tapping it', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'Other', label: 'Account' },
      ],
    }));
    await openHandle(h);
    const account = await observed(h, 'Account');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(account.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it('presses Enter on a picker combobox where focus already is, without tapping it open', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Spinner', label: 'Country', value: 'Poland' },
      ],
    }));
    await openHandle(h);
    const country = await observed(h, 'Country');
    const before = h.fake.calls.length;
    await h.handle.perform!(country.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.keyboard']);
  });

  it('refuses Backspace on a picker combobox, which takes no text, without tapping it', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Spinner', label: 'Country', value: 'Poland' },
      ],
    }));
    await openHandle(h);
    const country = await observed(h, 'Country');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(country.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it.each([
    ['iOS', { type: 'TextField', enabled: false }],
    ['Android', { type: 'android.widget.EditText', enabled: false }],
    ['unclassified iOS', { type: 'Other', value: 'Grace', enabled: false }],
  ] as const)('refuses a character, Space, and Enter on a disabled %s field without focus, so none reaches the field that kept focus', async (_platform, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, label: 'Code', value: '42', ...field },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    for (const key of ['a', 'Enter', 'Space']) {
      await expect(h.handle.perform!(code.ref, { kind: 'press', key }, operation())).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining(', which a tap does not focus'),
      });
    }
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it('sends Enter on a disabled button to the focused field, as before, since it is no field', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Button', label: 'Done', enabled: false },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await h.handle.perform!(done.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.keyboard']);
  });

  it('taps a read-only Android field before Enter, since the tap may focus it', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Code', value: '42', editable: false },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'command.keyboard']);
  });

  it('sends Enter to a disabled field that already holds focus, as before', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Code', value: '42', enabled: false, focused: true },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.keyboard']);
  });


  it.each([
    ['Enter', 'command.keyboard', { action: 'enter' }],
    ['Backspace', 'interactions.type', { text: '\b' }],
    ['Space', 'interactions.type', { text: ' ' }],
    ['a', 'interactions.type', { text: 'a' }],
  ] as const)('presses %s on the focused field through %s', async (key, method, args) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.keyboard!.press({ key: key }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([[method, args]]);
  });

  it.each(['Tab', 'Escape', 'Delete', 'ArrowLeft', 'Shift+Backspace'])('refuses %s on the focused field before any device call', async (key) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(h.handle.keyboard!.press({ key: key }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it.each(['e2', ''])('presses the innermost control even when the row ref is %j', async (rowRef) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: rowRef, index: 1, parentIndex: 0, depth: 1, type: 'Switch', label: 'Haptic Feedback', value: '1' },
        { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'Button', label: 'Haptic Feedback' },
        { ref: 'e4', index: 3, parentIndex: 1, depth: 2, type: 'Switch', value: '1' },
        { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'Switch', label: 'Sound', value: '0' },
      ],
    }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const haptic = named(root, 'Haptic Feedback');
    const sound = named(root, 'Sound');
    const before = h.fake.calls.length;
    await h.handle.perform!(haptic.ref, { kind: 'uncheck' }, operation());
    await h.handle.perform!(haptic.ref, { kind: 'tap' }, operation());
    await h.handle.perform!(sound.ref, { kind: 'check' }, operation());
    await h.handle.perform!(haptic.ref, { kind: 'check' }, operation());
    // Through the location tier too: a located switch still knows its control.
    const [located] = await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'switch', exact: true }, name: { kind: 'string', value: 'Haptic Feedback', exact: true } } }, operation());
    await h.handle.perform!(located!.ref, { kind: 'uncheck' }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e4', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
      { ref: '@e5', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
    ]);
  });

  it('refuses what a device surface cannot express, and reports daemon ref misses as retryable', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    for (const action of [
      { kind: 'selectOption', value: 'x' },
      { kind: 'setInputFiles', paths: ['/tmp/x'] },
      { kind: 'setInputFilePayloads', files: [{ name: 'x', mimeType: 'text/plain', buffer: new Uint8Array([120]) }] },
      // Named keys other than Enter, Space, and Backspace, and every modifier, have no soft-keyboard equivalent.
      { kind: 'press', key: 'Escape' },
      { kind: 'press', key: 'Tab' },
      { kind: 'press', key: 'Delete' },
      { kind: 'press', key: 'Control+a' },
      { kind: 'press', key: 'Shift+Enter' },
      // A tap would activate the row; focus is for editable fields only.
      { kind: 'focus' },
      // The row-level cell exposes no checked state; a blind flip could undo a correct one.
      { kind: 'check' },
    ] as const) {
      await expect(h.handle.perform!(about.ref, action, operation())).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
      });
    }
    // The root takes swipe only.
    await expect(h.handle.perform!({ id: 'root', revision: '' }, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
    });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
    h.fake.respond('interactions.press', () => {
      throw new AppError('COMMAND_FAILED', 'Ref @e4 not found', { reason: 'ref_not_found', dispatched: 'no' });
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    h.fake.respond('interactions.press', () => {
      throw new AppError('COMMAND_FAILED', 'XCTest lost the runner');
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
    });
  });
});

describe('session hooks, viewport swipe, location, artifacts', () => {
  it('locates the observation on the foreground app and the screen title, and omits what it does not know', async () => {
    const h = harness();
    await openHandle(h);
    const location = async (harnessed: Harness) => (await harnessed.handle.observe!({}, operation())).location;
    expect(await location(h)).toBe('com.apple.Preferences / General');
    // No title bar: the app alone. The app identity is remembered from the launch when the snapshot omits it.
    h.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'button', label: 'Go' }] }));
    expect(await location(h)).toBe('com.apple.Preferences');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'other.app' }));
    expect(await location(h)).toBe('other.app / General');
    // An OS-routed link can open an app without reporting its identity.
    const cold = harness({ platform: 'android' }, false);
    await openHandle(cold);
    cold.fake.respond('apps.open', () => ({}));
    await cold.handle.navigate!({ url: 'https://example.test' }, operation());
    cold.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'button', rect: { x: 0, y: 0, width: 10, height: 10 } }] }));
    expect(await location(cold)).toBeUndefined();
  });

  it('returns screenshots as PNG bytes, masks secure fields in them, refuses a full page or a clip, and refuses an unmaskable one', async () => {
    const h = harness();
    // A third of the 390x844 viewport: the mask scales the Password field's bounds (y=270, 44 tall) to the image.
    const image = { width: 130, height: 282, channels: 3 as const, pixels: new Uint8Array(130 * 282 * 3).fill(200) };
    const temporaryFiles: string[] = [];
    h.fake.respond('capture.screenshot', (args) => {
      const file = (args as { path: string }).path;
      temporaryFiles.push(file);
      writeFileSync(file, encodePng(image));
      return { path: file };
    });
    await openHandle(h);
    const shot = await h.handle.artifacts!.screenshot({}, operation());
    expect(shot.type).toBe('image/png');
    const written = decodePng(new Uint8Array(await shot.arrayBuffer()));
    const at = (x: number, y: number) => [...written.pixels.subarray((y * written.width + x) * written.channels, (y * written.width + x) * written.channels + 3)];
    expect(at(33, 96)).toEqual([0, 0, 0]);
    expect(at(33, 80)).toEqual([200, 200, 200]);
    const captures = temporaryFiles.length;
    await expect(h.handle.artifacts!.screenshot({ fullPage: true }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(h.handle.artifacts!.screenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(temporaryFiles).toHaveLength(captures);

    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', type: 'SecureTextField', label: 'PIN', value: '1234' }],
    }));
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
    expect(new Set(temporaryFiles).size).toBe(temporaryFiles.length);
    for (const file of temporaryFiles) {
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.dirname(file))).toBe(false);
    }
  });

  it('removes temporary screenshots after a capture failure', async () => {
    const h = harness();
    let file: string | undefined;
    h.fake.respond('capture.screenshot', (args) => {
      file = (args as { path: string }).path;
      writeFileSync(file, new Uint8Array([1, 2, 3]));
      throw new AppError('COMMAND_FAILED', 'capture failed after writing');
    });
    await openHandle(h);
    try {
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(file).toBeDefined();
      expect(existsSync(file!)).toBe(false);
      expect(existsSync(path.dirname(file!))).toBe(false);
    } finally {
      if (file !== undefined) rmSync(file, { force: true });
    }
  });

  it('cleans up a screenshot that fails after cancellation', async () => {
    const h = harness();
    let finishCapture: (() => void) | undefined;
    const started = new Promise<string>((captureStarted) => {
      h.fake.respond('capture.screenshot', (args) => new Promise((_resolve, reject) => {
        const file = (args as { path: string }).path;
        finishCapture = () => {
          finishCapture = undefined;
          writeFileSync(file, new Uint8Array([1, 2, 3]));
          reject(new AppError('COMMAND_FAILED', 'late capture failure'));
        };
        captureStarted(file);
      }));
    });
    await openHandle(h);
    const controller = new AbortController();
    const pending = h.handle.artifacts!.screenshot({}, operation(controller.signal));
    const file = await started;
    try {
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(finishCapture).toBeTypeOf('function');
      await h.handle.dispose(cleanup());

      let opened = false;
      let temporaryFilesRemoved = false;
      h.fake.respond('apps.open', () => {
        opened = true;
        temporaryFilesRemoved = !existsSync(file) && !existsSync(path.dirname(file));
        return { appName: 'Settings', appBundleId: 'com.apple.Preferences' };
      });
      const next = h.open();
      await new Promise((resolve) => setImmediate(resolve));
      expect(opened).toBe(false);
      finishCapture!();
      await next;
      await h.handle.openApp!({ restart: true }, operation());
      expect(opened).toBe(true);
      expect(temporaryFilesRemoved).toBe(true);
    } finally {
      finishCapture?.();
      rmSync(file, { force: true });
    }
  });

  it('waits for an abandoned command to settle before the next attempt starts and its launch goes out', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    let settled = false;
    h.fake.respond('interactions.press', () => new Promise<void>((resolve) => {
      release = () => {
        settled = true;
        resolve();
      };
    }));
    let openedAfterSettle: boolean | undefined;
    h.fake.respond('apps.open', () => {
      openedAfterSettle = settled;
      return { appName: 'Settings', appBundleId: 'com.apple.Preferences' };
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const controller = new AbortController();
    const pending = h.handle.perform!(about.ref, { kind: 'tap' }, operation(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose(cleanup());

    const next = h.open();
    let nextDone = false;
    void next.then(() => {
      nextDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nextDone).toBe(false);
    release!();
    await next;
    await h.handle.openApp!({ restart: true }, operation());
    expect(openedAfterSettle).toBe(true);

    // A command that never settles fails the launch within its budget instead of racing it.
    h.fake.respond('interactions.press', () => new Promise<void>(() => undefined));
    const stuck = await observed(h, 'About');
    const abort = new AbortController();
    const hung = h.handle.perform!(stuck.ref, { kind: 'tap' }, operation(abort.signal));
    abort.abort();
    await expect(hung).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose(cleanup());
    const launch = new AbortController();
    const launching = h.open({ signal: launch.signal });
    launch.abort();
    await expect(launching).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
