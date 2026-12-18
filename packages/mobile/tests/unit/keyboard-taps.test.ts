import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, type CaptureSnapshotResult } from 'agent-device';
import { autoAdvanceTimers, observed, testIdQuery } from '../helpers/engine.ts';
import { harness, keyboardOn, openHandle, operation, testCall } from '../helpers/harness.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';

const onboarding = JSON.parse(readFileSync(new URL('../fixtures/snapshots/ios/sequential-onboarding.json', import.meta.url), 'utf8')) as CaptureSnapshotResult;
const keyboard = { kind: 'visible', frame: { x: 0, y: 583, width: 402, height: 233 } };
const moving = { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
const blocked = { code: 'NOT_ACTIONABLE', retryable: false, message: expect.stringContaining('screen.keyboard.dismiss()') };

describe('keyboard tap safety', () => {
  beforeEach(autoAdvanceTimers);
  afterEach(() => { vi.useRealTimers(); });

  it('blocks Continue below the XCTest keys but allows a key and the keyboard dock by ref', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard }));
    const [button] = await h.handle.locate!(testIdQuery('continue-button'), testCall());
    expect(button!.states?.hidden).toBe(true);
    expect(button!.hiddenReason).toContain('screen.keyboard.dismiss()');
    await expect(h.handle.perform!(button!.ref, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    for (const name of ['q', 'Next keyboard', 'Dictate']) {
      const key = await observed(h, name);
      expect(key.states?.hidden).toBeUndefined();
      await h.handle.perform!(key.ref, { kind: 'tap' }, operation());
    }
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(3);
  });

  it('refuses the covered centre of a visible container and allows an uncovered point on it', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { ref: 'e2', index: 1, parentIndex: 0, type: 'Cell', label: 'Row', rect: { x: 0, y: 500, width: 390, height: 200 } },
      { ref: 'e3', index: 2, parentIndex: 1, type: 'StaticText', label: 'Label', rect: { x: 20, y: 510, width: 50, height: 20 } },
      { ref: 'e4', index: 3, parentIndex: 0, type: 'Keyboard', rect: keyboard.frame },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...moving, nodes }));
    const row = await observed(h, 'Row');
    expect(row.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(row.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 40, y: 600 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.performAt!({ x: 40, y: 520 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 40, y: 520 });
  });

  it('guards an app button listed after the keyboard in the same window', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      { index: 0, type: 'Window', rect: { x: 0, y: 0, width: 402, height: 874 } },
      { index: 1, parentIndex: 0, type: 'Keyboard', rect: keyboard.frame },
      { index: 2, parentIndex: 0, ref: 'e3', type: 'Button', label: 'Submit', rect: { x: 20, y: 830, width: 362, height: 44 } },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard }));
    const button = await observed(h, 'Submit');
    expect(button.states?.hidden).toBe(true);
    await expect(h.handle.perform!(button.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('checks the inner switch that receives a toggle press, even when the row centre is clear', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { index: 1, parentIndex: 0, ref: 'e2', type: 'Switch', value: '0', label: 'Alerts', rect: { x: 10, y: 520, width: 370, height: 100 } },
      { index: 2, parentIndex: 1, ref: 'e3', type: 'Switch', value: '0', rect: { x: 320, y: 580, width: 50, height: 30 } },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard }));
    const row = await observed(h, 'Alerts');
    expect(row.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(row.ref, { kind: 'check' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.perform!(row.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('checks fresh coordinates over the keys, Globe and Dictate without sending any input', async () => {
    const h = harness();
    await openHandle(h);
    await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard }));
    await expect(h.handle.performAt!({ x: 40, y: 575 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 25, y: 620 }, { kind: 'longPress' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 40, y: 835 }, { kind: 'doubleTap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 350, y: 835 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    expect(h.fake.methods()).not.toContain('interactions.longPress');
  });

  it('refuses a point when iOS reports a visible keyboard without bounds', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visibility-only', visible: true } }));
    await expect(h.handle.performAt!({ x: 350, y: 835 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it.each([
    { truncated: true },
    { keyboard: { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' } },
    {},
  ])('requires keyboard evidence before tapping a point on iOS (%j)', async capture => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, ...capture }));
    await expect(h.handle.performAt!({ x: 30, y: 805 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('does not use a lone dock button in a cut tree to clear a point over the missing keys', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [SETTINGS_NODES[0], { ref: 'e2', index: 1, parentIndex: 0, type: 'Button', role: 'UIKeyboardDockItemButton', rect: { x: 320, y: 805, width: 64, height: 39 } }];
    const cut = { ...SETTINGS_SNAPSHOT, truncated: true, nodes };
    h.fake.respond('capture.snapshot', () => cut);
    await expect(h.handle.performAt!({ x: 40, y: 620 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    h.fake.respond('capture.snapshot', () => ({ ...cut, keyboard }));
    await h.handle.performAt!({ x: 40, y: 120 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 40, y: 120 });
  });

  it.each(['sparse', 'invalid viewport'])('never retries a %s capture after computing a tap point', async failure => {
    const h = harness();
    await openHandle(h);
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (++reads > 1) return SETTINGS_SNAPSHOT;
      if (failure === 'invalid viewport') throw new AppError('IOS_SNAPSHOT_ENGINE_FAILED', 'invalid viewport');
      return { nodes: [SETTINGS_NODES[0]], snapshotQuality: { state: 'sparse' }, keyboard: { kind: 'absent' } };
    });
    const at = { x: 10, y: about!.rect!.y + 5 };
    await expect(h.handle.performAt!(at, { kind: 'tap' }, testCall())).rejects.toMatchObject({
      code: failure === 'sparse' ? 'NOT_ACTIONABLE' : 'ENGINE_FAILURE',
      retryable: false,
    });
    expect(reads).toBe(1);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it.each(['locate', 'dispatch'])('refuses a fixed point when the keyboard moves at %s', async phase => {
    const h = harness();
    await openHandle(h);
    if (phase === 'locate') h.fake.respond('capture.snapshot', () => moving);
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    // The original point is still unsafe after the 500 ms capture reuse window.
    if (phase === 'locate') vi.advanceTimersByTime(1_000);
    const nodes = SETTINGS_NODES.map(node => node.label === 'About'
      ? { ...node, rect: { x: 0, y: 300, width: 390, height: 44 } } : node);
    let reads = 0;
    h.fake.respond('capture.snapshot', () => phase === 'dispatch' && ++reads === 1 ? moving : {
      ...SETTINGS_SNAPSHOT, nodes, keyboard: { kind: 'absent' },
    });
    const at = { x: 10, y: about!.rect!.y + 5 };
    await expect(h.handle.performAt!(at, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!(at, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    const moved = await observed(h, 'About');
    await h.handle.performAt!({ x: 10, y: moved.rect!.y + 5 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 305 });
  });

  it.each(['a viewport read', 'an unrelated locator', 'a second moving locator', 'an unrelated tap'])('keeps the original moving bounds after %s', async step => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    if (step === 'a second moving locator') await h.handle.locate!(testIdQuery('BackButton'), testCall());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    if (step === 'a viewport read') await h.handle.observe!({}, testCall());
    if (step === 'an unrelated locator') await h.handle.locate!(testIdQuery('BackButton'), testCall());
    if (step === 'an unrelated tap') await h.handle.performAt!({ x: 50, y: 40 }, { kind: 'tap' }, testCall());
    const at = { x: 195, y: 125 };
    const tap = () => h.handle.performAt!(at, { kind: 'tap' }, testCall());
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(h.fake.lastArgs('interactions.press')).not.toEqual(at);
    await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual(at);
  });

  it('keeps a refused bare point blocked until a locator refreshes that point', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    const at = { x: 195, y: 125 };
    const tap = () => h.handle.performAt!(at, { kind: 'tap' }, testCall());
    await expect(tap()).rejects.toMatchObject(blocked);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    await h.handle.locate!(testIdQuery('BackButton'), testCall());
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual(at);
  });

  it('keeps an agent point blocked until it observes the settled screen', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    const tap = () => h.handle.performAt!({ x: 10, y: 125 }, { kind: 'tap' }, operation());
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(await keyboardOn(h.handle).isShown()).toBe(false);
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await observed(h, 'About');
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ x: 10, y: 125 });
  });

  it.each(['observation', 'locator'])('lets an independent point through after an unrelated moving %s', async source => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    if (source === 'locator') await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    else await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    await h.handle.performAt!({ x: 50, y: 40 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 50, y: 40 });
  });

  it('leaves resolution to Core when only a lookalike remains after the keyboard settles', async () => {
    const h = harness();
    await openHandle(h);
    const first = { ref: '@e2', index: 1, parentIndex: 0, type: 'button', label: 'Delete', rect: { x: 10, y: 100, width: 80, height: 40 } };
    const second = { ...first, ref: '@e3', index: 2, rect: { ...first.rect, y: 200 } };
    h.fake.respond('capture.snapshot', () => ({ ...moving, nodes: [SETTINGS_NODES[0], first, second] }));
    const selected = await observed(h, 'Delete');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ++reads === 1 ? moving : {
      ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' }, nodes: [SETTINGS_NODES[0], second],
    });
    await expect(h.handle.perform!(selected.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(reads).toBe(2);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('sends Enter without a tap when the field gains focus while the keyboard settles', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    const search = await observed(h, 'Search');
    const nodes = SETTINGS_NODES.map(node => node.label === 'Search'
      ? { ...node, focused: true, rect: { x: 10, y: 600, width: 300, height: 40 } } : node);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
    const enter = { kind: 'press', key: 'Enter' } as const;
    await expect(h.handle.perform!(search.ref, enter, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('command.keyboard');
    const focused = await observed(h, 'Search');
    await h.handle.perform!(focused.ref, enter, operation());
    expect(h.fake.lastArgs('command.keyboard')).toEqual({ action: 'enter' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('skips a covered toggle that reached the requested state during a transition', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const nodes = SETTINGS_NODES.map(node => node.label === 'Airplane Mode'
      ? { ...node, value: '1', rect: { x: 10, y: 600, width: 300, height: 40 } } : node);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
    await h.handle.perform!(toggle.ref, { kind: 'check' }, testCall());
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('sends nothing when the keyboard does not settle or the platform hides the node', async () => {
    const h = harness();
    await openHandle(h);
    const hidden = await observed(h, 'Hidden');
    await expect(h.handle.perform!(hidden.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    h.fake.respond('capture.snapshot', () => moving);
    const about = await observed(h, 'About');
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 42, y: 810 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });
});
