/** Input freshness and deterministic actions through the engine contract over a scripted client. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import type { EngineCall, SemanticNode } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from '../../src/errors.ts';
import { swipeDrags } from '../../src/support.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, screenRootOf, sleep, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('input freshness', () => {
  beforeEach(autoAdvanceTimers);

  /** A uniquely identified field and its neighbor, after a slow accessibility capture. */
  function form(y = 237, changes: Partial<RawNode> = {}) {
    const field: RawNode = {
      ref: '@e20', index: 1, parentIndex: 0, depth: 1, type: 'secure-text-field',
      label: 'Account', identifier: 'account', rect: { x: 40, y, width: 322, height: 49 }, ...changes,
    };
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!, field,
        { ref: '@e21', index: 2, parentIndex: 0, depth: 1, type: 'text-field', label: 'Username', identifier: 'username', rect: { x: 40, y: 218, width: 322, height: 49 } },
      ],
    };
  }

  for (const origin of ['test', 'agent'] as const) {
    for (const kind of ['fill', 'clear'] as const) {
      it(`uses one fresh binding after a slow capture for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', async () => { await sleep(600); return form(); });
        const old = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        h.fake.respond('capture.snapshot', () => form(126, { ref: '@e42' }));
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: true } : { kind };
        await h.handle.perform!(old.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: kind === 'fill' ? 'example' : '' });
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
        expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(1);
      });

      it(`acts on a sliding input with one capture for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => form(2000));
        const sliding = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        h.fake.respond('capture.snapshot', () => form(126, { ref: '@e42' }));
        const startedAt = Date.now();
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await h.handle.perform!(sliding.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: kind === 'fill' ? 'example' : '' });
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
        if (origin === 'test') expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
      });

      it(`rejects an originally non-input target before waiting or capturing for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => form(237, { type: 'button' }));
        const button = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        const startedAt = Date.now();
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(button.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(Date.now()).toBe(startedAt);
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });

      // agent-device 0.21.33's simulator AX tree reads a Compose Multiplatform field as an unclassified `Other`:
      // an empty one over the placeholder it draws, a filled one with its text as the value.
      const unclassified = (field: Partial<RawNode>, inside?: RawNode) => {
        const snapshot = form(237, { type: 'Other', ...field });
        return inside === undefined ? snapshot : { ...snapshot, nodes: [...snapshot.nodes, inside] };
      };
      const child = (type: string, label: string): RawNode =>
        ({ ref: '@e22', index: 3, parentIndex: 1, depth: 2, type, label, rect: { x: 52, y: 252, width: 101, height: 18 } });

      it.each([
        ['empty, over its placeholder', () => unclassified({}, child('StaticText', 'Ada Lovelace'))],
        ['filled', () => unclassified({ value: 'Grace' })],
      ])(`acts on an unclassified iOS field, %s, for ${origin} ${kind}`, async (_name, snapshot) => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', snapshot);
        const field = await observed(h, 'Account');
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await h.handle.perform!(field.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e20', text: kind === 'fill' ? 'example' : '' });
      });

      it.each([
        ['childless and valueless, like a React Native Pressable', () => unclassified({})],
        ['holding a control', () => unclassified({}, child('Button', 'Clear'))],
      ])(`rejects an unclassified iOS element %s for ${origin} ${kind}`, async (_name, snapshot) => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', snapshot);
        const element = await observed(h, 'Account');
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(element.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });

      it(`rejects an unclassified iOS element that gained a control before typing for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => unclassified({}, child('StaticText', 'Loading')));
        const element = await observed(h, 'Account');
        h.fake.respond('capture.snapshot', () => unclassified({}, child('Button', 'Loading')));
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(element.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });
    }
  }

  it.each(['test', 'agent'] as const)('paces digits in one targeted iOS fill for a %s', async (origin) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field = { type: 'text-field', value: '(555) 123-4567' };
    h.fake.respond('capture.snapshot', () => form(237, field));
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(237, { ...field, ref: '@e42' }));
    const before = h.fake.calls.length;
    await h.handle.perform!(old.ref, { kind: 'fill', value: '9998887777', sensitive: false }, { ...operation(), origin });
    expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot', 'interactions.fill']);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({
      ref: '@e42', text: '9998887777', delayMs: 80,
      ...(origin === 'agent' ? { settle: true, settleQuietMs: 150 } : {}),
    });
  });

  it.each([
    ['android', 'Search', '123456', false],
    ['ios', 'Search', '123456', true],
    ['ios', 'Password', '123456', false],
    ['ios', 'Search', 'A123', false],
    ['ios', 'Search', '1', false],
  ] as const)('keeps the default pace on %s for %s filled with %s (sensitive: %s)', async (platform, name, value, sensitive) => {
    const h = harness({ platform, transition: 0 });
    await openHandle(h);
    const field = await observed(h, name);
    await h.handle.perform!(field.ref, { kind: 'fill', value, sensitive }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: name === 'Password' ? '@e8' : '@e7', text: value });
  });

  it.each(['browserstack', 'testmu', 'revyl'])('leaves the pace to %s on iOS', async (leaseProvider) => {
    const h = harness({ transition: 0 });
    await openHandle(h, {
      resource: { binding: { client: { leaseProvider } }, runId: 'run-1', targetName: 'ios', session: 'leased' },
    });
    const field = await observed(h, 'Search');
    await h.handle.perform!(field.ref, { kind: 'fill', value: '123456', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: '123456' });
  });

  it('leaves the prefilled value alone when the digit delays would exhaust the timeout', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field = await observed(h, 'Search');
    const action = { kind: 'fill', value: '50000', sensitive: false } as const;
    await expect(h.handle.perform!(field.ref, action, { ...operation(), timeoutMs: 320 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/fill needs more than 320 ms.*Raise the timeout/),
    });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('refreshes an unchanged input even when the transition shortcut skips the wait', async () => {
    const h = harness();
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.label === 'Search' ? { ...node, ref: '@e42' } : node) }));
    const startedAt = Date.now();
    await h.handle.perform!(search.ref, { kind: 'clear' }, { ...operation(), origin: 'test' });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e42', text: '' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
  });

  it.each([
    ['missing', () => ({ ...form(), nodes: [SETTINGS_NODES[0]!] })],
    ['renamed', () => form(237, { label: 'Other account' })],
    ['different identifier', () => form(237, { identifier: 'other' })],
    ['truncated', () => ({ ...form(), truncated: true })],
    ['non-editable', () => form(237, { type: 'button' })],
    ['no longer secure', () => form(237, { type: 'text-field' })],
    ['disabled', () => form(237, { enabled: false })],
    ['hidden', () => form(237, { visibleToUser: false })],
  ] as const)('rejects a %s target without dispatching or exposing the value', async (_name, snapshot) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', snapshot);
    const failure = h.handle.perform!(old.ref, { kind: 'fill', value: 'not-for-diagnostics', sensitive: true }, operation());
    await expect(failure).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(failure).rejects.not.toThrow('not-for-diagnostics');
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  for (const kind of ['fill', 'clear'] as const) {
    it.each([0, 1])(`can ${kind} identical OTP input %i with the existing nearest-node matching`, async (selected) => {
      const h = harness();
      await openHandle(h);
      const digits = (refs: readonly string[], shift: number) => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          SETTINGS_NODES[0]!,
          ...refs.map((ref, index) => ({ ref, index: index + 1, parentIndex: 0, depth: 1, type: 'text-field', label: 'Digit', rect: { x: 40, y: 100 + index * 100 + shift, width: 49, height: 49 } })),
        ],
      });
      h.fake.respond('capture.snapshot', () => digits(['@e20', '@e21'], 0));
      const snapshot = await h.handle.observe!({}, operation());
      const target = [...walk(snapshot.root)].filter((node) => node.name === 'Digit')[selected]!;
      h.fake.respond('capture.snapshot', () => digits(['@e41', '@e42'], 10));
      const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
      const action = kind === 'fill' ? { kind, value: '7', sensitive: false } : { kind };
      await h.handle.perform!(target.ref, action, { ...operation(), origin: 'test' });
      expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: selected === 0 ? '@e41' : '@e42' });
      expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
    });
  }

  it('recovers from a truncated capture after re-observation', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => ({ ...form(), truncated: true }));
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.fill');
    h.fake.respond('capture.snapshot', () => form());
    await h.handle.perform!((await observed(h, 'Account')).ref, { kind: 'clear' }, operation());
    expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(1);
  });

  it('uses the newest backend ref for an unchanged uniquely identified input without taking pixels', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(237, { ref: '@e42', focused: true }));
    await h.handle.perform!(old.ref, { kind: 'fill', value: 'example', sensitive: true }, operation());
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: 'example' });
    expect(h.fake.methods()).not.toContain('capture.screenshot');
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });
  });

  it('does not silently accept changed security facts during a transition', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(126, { enabled: false }));
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await expect(h.handle.perform!(old.ref, { kind: 'fill', value: 'example', sensitive: true }, { ...operation(), origin: 'test' })).rejects.toMatchObject({ code: 'NODE_STALE' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
  });

  it('does not send input if the preflight consumed the input budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', async () => { await sleep(600); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it.each(['fill', 'clear'] as const)('does not capture or send %s after its transition wait is cancelled', async (kind) => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const controller = new AbortController();
    const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
    const pending = h.handle.perform!(search.ref, action, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('does not dispatch when aborted during the preflight capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    const controller = new AbortController();
    h.fake.respond('capture.snapshot', async () => { controller.abort(); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });
});

describe('deterministic actions', () => {
  const test = (): EngineCall => ({ ...operation(), origin: 'test' });

  beforeEach(autoAdvanceTimers);

  it('reports mobile debug phases without device arguments, counting only actual waits and dispatches', async () => {
    const h = harness({ transition: 120 });
    const timings: [string, number][] = [];
    await h.start();
    await h.open({ onTiming: (phase, ms) => timings.push([phase, ms]) });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await sleep(2_000);
    const field = await observed(h, 'Search');
    await h.handle.perform!(field.ref, { kind: 'fill', value: 'private-value', sensitive: true }, test());

    expect(timings.filter(([phase]) => phase === 'mobile.wait.transition')).toEqual([['mobile.wait.transition', 120]]);
    expect(timings.filter(([phase]) => phase === 'mobile.snapshot')).toHaveLength(
      h.fake.methods().filter((method) => method === 'capture.snapshot').length,
    );
    expect(timings.filter(([phase]) => phase !== 'mobile.snapshot').map(([phase]) => phase))
      .toEqual(['mobile.launch', 'mobile.wait.transition', 'mobile.swipe', 'mobile.relocate', 'mobile.input']);
  });

  it('keeps device errors intact when the timing listener throws', async () => {
    const h = harness();
    await h.start();
    const listener = vi.fn(() => { throw new Error('diagnostic failure'); });
    await h.open({ onTiming: listener });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    h.fake.respond('interactions.pan', () => { throw new Error('scroll failed'); });
    await expect(h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toThrow('scroll failed');
    expect(listener).toHaveBeenCalledWith('mobile.swipe', expect.any(Number));
  });

  it('keeps agent-origin screen swipes immediate with driver settling', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, dy: expect.any(Number), durationMs: 400, settle: true, settleQuietMs: 150 });
  });

  it('counts captures between consecutive screen swipes toward the transition budget', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const screen = await screenRootOf(h);
    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    const firstSwipeAt = Date.now();
    h.fake.respond('capture.snapshot', async () => { await sleep(50); return SETTINGS_SNAPSHOT; });
    const nextScreen = await screenRootOf(h);

    await h.handle.perform!(nextScreen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    // The 50 ms read counts toward the 120 ms transition. The screen can
    // change during the rest of the wait, so the swipe reads it again.
    expect(Date.now() - firstSwipeAt).toBe(170);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(2);
  });

  it('shortens only repeat swipes, counting the read and preserving the next transition', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    const start = Date.now();
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(1_500);
    await sleep(200);
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(2_000);
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(3_500);
  });

  it.each([0, 120, 500])('never extends a %i ms transition for a repeat swipe', async (transition) => {
    const h = harness({ transition });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    const start = Date.now();
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(transition);
  });

  it('does not dispatch a repeat swipe when the remaining deadline cannot fit the interval', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    await expect(h.handle.perform!(screen.ref, { ...swipe, continuation: true }, { ...test(), timeoutMs: 200 }))
      .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods().filter((method) => method === 'interactions.pan')).toHaveLength(1);
  });

  it('does not dispatch a screen swipe whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('rejects an already cancelled screen swipe without starting its transition wait', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('ends a screen-swipe transition at its action budget without sending a gesture', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it.each([20, 20.5])('does not send a %s ms capped screen swipe when its timer wakes before the wall-clock deadline', async (timeoutMs) => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const timerNow = Date.now;
    const startedAt = timerNow();
    // The timer fires while the clock the budget reads still lags it by 1 ms.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => startedAt + Math.max(0, timerNow() - startedAt - 1));
    try {
      await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), timeoutMs })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs);
      expect(h.fake.methods()).not.toContain('interactions.pan');
    } finally {
      clock.mockRestore();
    }
  });

  it('sends a screen swipe when its action budget can accommodate the full transition', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 20 }, { ...test(), timeoutMs: 200 });

    expect(Date.now() - startedAt).toBe(160);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);
  });

  it('reports cancellation when the caller aborts a capped transition wait', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal, timeoutMs: 20 });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('ends an arriving control transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  /**
   * Taps under a stopped clock. The fake client records a dispatch the moment
   * it is called, so a press recorded before any timer could fire, with no
   * timer left pending, is one that neither settled nor waited out a
   * transition budget. An upper bound on wall-clock time says the same only
   * on an idle machine.
   */
  async function tapsAtOnce(h: Harness, node: SemanticNode, expected: unknown): Promise<void> {
    vi.setTimerTickMode('manual');
    try {
      const pending = h.handle.perform!(node.ref, { kind: 'tap' }, test());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
      expect(h.fake.lastArgs('interactions.press')).toEqual(expected);
      await pending;
    } finally {
      vi.setTimerTickMode('nextTimerAsync');
    }
  }

  it('acts at once and without settling on a control that was already on screen before the last action', async () => {
    const h = harness();
    await openHandle(h);
    // Two looks at the screen: the second is the one the action resolves from, the first stands for the screen before the launch.
    await observed(h, 'About');
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const looks = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    // The observation the tap resolves from is the only new look: nothing is waited out or found again.
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(looks + 1);
  });

  it('gives a control that came with the last action the transition budget before acting on it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // The next look shows a control that was not there before the tap: a sheet's button.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    const startedAt = Date.now();
    const submit = await observed(h, 'Submit');
    await h.handle.perform!(submit.ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e11' });
  });

  it('acts on a control that came with the last action where a fresh snapshot lists it once the budget has passed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // Android reports a sliding modal's frames in flight: the button is first
    // seen below the screen, and lands on it with a new ref by the time the
    // budget has passed.
    const submit = (y: number, ref: string) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref, index: 10, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Submit', identifier: 'submit', rect: { x: 0, y, width: 390, height: 44 } },
      ],
    });
    h.fake.respond('capture.snapshot', () => submit(2000, '@e11'));
    const inFlight = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    await h.handle.perform!(inFlight.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });

    // A missing control must be resolved again before any input is dispatched.
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    const landed = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(landed.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);
  });

  it('does not tap a recycled ref when a native button becomes a tab during relocation', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES, { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Chat' }],
    }));
    const chat = await observed(h, 'Chat');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e10', index: 10, parentIndex: 0, depth: 1, type: 'tab-bar' },
        { ref: '@e12', index: 11, parentIndex: 10, depth: 2, type: 'button', label: 'Chat' },
        { ref: '@e11', index: 12, parentIndex: 10, depth: 2, type: 'button', label: 'Orders' },
      ],
    }));
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(chat.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);

    await h.handle.perform!((await observed(h, 'Chat')).ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e12' });
  });

  it.each(
    (['tap', 'focus', 'fill', 'clear', 'type', 'press character', 'focused character'] as const).flatMap(action =>
      (['measured', 'tree'] as const).map(signal => [action, signal] as const)),
  )('reobserves after %s when %s keyboard state changes before the control moves', async (action, signal) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const visible = signal === 'measured'
      ? { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } }
      : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, { index: 11, ref: '@keyboard', type: 'Keyboard', rect: { x: 0, y: 580, width: 390, height: 264 } }] };
    const search = await observed(h, 'Search');
    if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
    else if (action === 'focused character') await h.handle.keyboard!.press({ key: 'a' }, test());
    else if (action === 'press character') await h.handle.perform!(search.ref, { kind: 'press', key: 'a' }, test());
    else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    else if (action === 'clear') await h.handle.perform!(search.ref, { kind: 'clear' }, test());
    else await h.handle.perform!(search.ref, { kind: action }, test());
    // The first stale layout already reports the keyboard, as in the live probe.
    h.fake.respond('capture.snapshot', () => visible);
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...visible,
      nodes: visible.nodes.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it.each(['Enter', 'focused Enter', 'dismiss'] as const)('reobserves after %s hides the keyboard before the control moves', async action => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } }));
    const search = await observed(h, 'Search');
    if (action === 'Enter') await h.handle.perform!(search.ref, { kind: 'press', key: 'Enter' }, test());
    else if (action === 'focused Enter') await h.handle.keyboard!.press({ key: 'Enter' }, test());
    else await h.surface.dismissKeyboard(test().signal, h.surface.inputBudget('keyboard dismiss', test()));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' },
      nodes: SETTINGS_NODES.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it.each(['type', 'fill', 'clear'] as const)('keeps unchanged controls immediate after %s when keyboard state is unchanged', async action => {
    for (const visible of [false, true]) {
      const h = harness({ transition: 120 });
      await openHandle(h);
      await sleep(150);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT,
        keyboard: visible ? { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } : { kind: 'absent' },
      }));
      const search = await observed(h, 'Search');
      if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
      else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
      else await h.handle.perform!(search.ref, { kind: 'clear' }, test());
      await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    }
  });

  it('acts on the duplicate nearest where the control was when a fresh snapshot lists several alike', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const add = (ref: string, y: number) => ({ ref, index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Add', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, add('@e11', 600)] }));
    const arriving = await observed(h, 'Add');
    // A list of rows that each carry an identical Add button: the row the test meant has settled 10 points lower.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES, add('@e20', 200), { ...add('@e21', 610), index: 11 }],
    }));
    await h.handle.perform!(arriving.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e21' });
  });

  it('gives a control that moved with the last action the budget too, and skips it once the budget has elapsed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) =>
        node.identifier === 'ABOUT' || node.label === 'About' ? { ...node, rect: { x: 0, y: 300, width: 390, height: 44 } } : node,
      ),
    }));
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    // Well after the last action, nothing waits.
    await sleep(150);
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('fills, goes back, and taps at a point without settling; the agent keeps the settle path', async () => {
    const h = harness();
    await openHandle(h);
    await sleep(0);
    const search = await observed(h, 'Search');
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: 'blue' });
    await h.handle.back!(test());
    expect(h.fake.lastArgs('command.back')).toEqual({});
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'doubleTap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20, count: 2 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress', durationMs: 700 }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 700 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress' }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 1000 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 } }, test());
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, postGestureStabilization: false });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 }, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 10, y: 20, dx: 0, dy: 280, durationMs: 400 });
    expect(h.handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });

    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'agent' });
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4', settle: true, settleQuietMs: 150 });
    const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
    expect(presses).not.toHaveLength(0);
    expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('sends a screen or node swipe as one timed drag for a test and for the agent', async () => {
    const h = harness({ settle: false });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    const step = test();
    const agent: EngineCall = { ...operation(), origin: 'agent' };

    const drag = { x: expect.any(Number), y: expect.any(Number), dx: 0, dy: expect.any(Number), durationMs: 400 };

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    expect(h.fake.methods()).not.toContain('interactions.scroll');
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('re-reads a control until it rests before a test acts on it after a gesture that skipped the stabilization wait', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    // Two reads while the control still moved, one more to see it rest.
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['capture.snapshot', 'interactions.press']);

    reads = 10;
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(10);
  });

  it('re-reads a control until it rests after a split swipe that failed once its first drag went out', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');

    // The first drag is acknowledged late, so too little of the budget is left for the second.
    h.fake.respond('interactions.pan', () => sleep(700));
    await expect(
      h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...test(), timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    // One read that sees the control moved, two more to see it rest.
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['capture.snapshot', 'interactions.press']);
  });

  it('keeps the input checks on every re-read, so a field that turned disabled after a gesture is never filled', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const search = await observed(h, 'Search');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const field = reads === 1 ? {} : { enabled: false };
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e7' ? { ...node, ...field, rect: { ...node.rect!, y: 220 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('stops re-reading a moving control once the action budget cannot fit another poll, and sends nothing', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y: 120 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('re-reads a control before a node swipe too, so the swipe starts from where the control rests', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e10' ? { ...node, rect: { ...node.rect!, y: 350 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    // The control moved from y 320 to 350 after the gesture, then rested; the
    // third read is the swipe's own read of the keyboard-aware region.
    expect(reads).toBe(3);
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 650, dx: 0, dy: -200, durationMs: 400 });
  });

  const ORIGIN_UNKNOWN_SNAPSHOT = { ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] };
  const ORIGIN_UNKNOWN_SWIPE = `perform swipe failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Swipe the screen with screen.swipe({ direction }), or between screen points with screen.swipe({ from, to }) not taken from those bounds.`;

  it('refuses a node swipe aimed from a capture that could not place its window on the screen, and sends nothing', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');

    const refused = { code: 'NOT_ACTIONABLE', retryable: false, message: ORIGIN_UNKNOWN_SWIPE };
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject(refused);
    // The swipe shape a locator-scoped scrollUntilVisible sends.
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.65, durationMs: 800 }, test())).rejects.toMatchObject(refused);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('fails a point swipe agent-device refuses as off its viewport as NOT_ACTIONABLE, naming duration only when the keyboard cut an untimed swipe', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    const refuse = (viewport: { width: number; height: number }, point: { x: number; y: number }) => (): never => {
      throw new AppError('INVALID_ARGS', `Gesture point (${point.x}, ${point.y}) is outside the usable area of the ${viewport.width}x${viewport.height} viewport`, {
        reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
        viewport: { x: 0, y: 0, ...viewport },
        sample: { offsetMs: 100, point },
        hint: 'Use the coordinate units snapshot reports: points on Apple platforms, not screenshot pixels.',
      });
    };
    const swipe = (durationMs?: number, context = test()) =>
      h.handle.performAt!({ x: 201, y: 261 }, { kind: 'swipeTo', target: { x: 201, y: 610 }, ...(durationMs === undefined ? {} : { durationMs }) }, context);
    const refusedWith = async (respond: () => never, durationMs: number | undefined, hint: RegExp) => {
      h.fake.respond('interactions.swipe', respond);
      h.fake.respond('interactions.pan', respond);
      const failure = swipe(durationMs);
      await expect(failure).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
      await expect(failure).rejects.toThrow(hint);
    };
    const keyboardHint = /Hint: Nothing was sent\. The open soft keyboard cuts the 844-point screen .*pass duration to send the path as given, across the keyboard\.$/;
    const ownHint = /viewport Hint: Use the coordinate units/;

    // No observation before the swipe: the screen is read when the refusal needs it.
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), undefined, keyboardHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), 100, ownHint);
    // The agent's swipe_at takes no duration, so its hint names what it can do.
    h.fake.respond('interactions.swipe', refuse({ width: 390, height: 500 }, { x: 201, y: 610 }));
    await expect(swipe(undefined, operation())).rejects.toThrow(/soft keyboard cuts the 844-point screen .*dismiss the keyboard first, or end the swipe above it\.$/);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 0, y: 400 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 603, y: 1800 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 844 }, { x: 201, y: 5000 }), undefined, ownHint);
    await refusedWith(refuse({ width: 844, height: 390 }, { x: 201, y: 610 }), undefined, ownHint);
    // A viewport under a point narrower than the screen is another screen in points.
    await refusedWith(refuse({ width: 389.5, height: 500 }, { x: 201, y: 610 }), undefined, ownHint);
  });

  it('refuses the agent node swipe on a capture without the window origin', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
    });
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('sends the same node swipe when the capture carries only part of the origin warning', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, warnings: ['This snapshot cannot establish the window origin on screen.'] }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ ...swipeDrags(scroller.rect!, 'down', 0.5)[0], durationMs: 400 });
  });

  it('refuses a node swipe when only the re-read that supplied its bounds lost the window origin', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: ORIGIN_UNKNOWN_SWIPE,
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);
  });

  it('swipes a node again once a later capture places the window', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const placed = await observed(h, 'Scroller');
    await h.handle.perform!(placed.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ ...swipeDrags(placed.rect!, 'down', 0.5)[0], durationMs: 400 });
  });

  describe('scroll containers', () => {
    // A list from y 100 to 700 that agent-device marks as a scroll container,
    // and a footer outside it, like the mobile benchmark's sticky chrome.
    const LIST_SNAPSHOT = {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'ScrollView', rect: { x: 0, y: 100, width: 390, height: 600 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Row 5', rect: { x: 0, y: 380, width: 390, height: 40 } },
        { ref: '@e4', index: 3, parentIndex: 1, depth: 2, type: 'button', label: 'Row 9', rect: { x: 0, y: 650, width: 390, height: 40 } },
        { ref: '@e5', index: 4, parentIndex: 0, depth: 1, type: 'button', label: 'Continue', rect: { x: 0, y: 760, width: 390, height: 60 } },
        // Rows flush with the list's top and bottom edges.
        { ref: '@e6', index: 5, parentIndex: 1, depth: 2, type: 'button', label: 'Row 12', rect: { x: 0, y: 680, width: 390, height: 20 } },
        { ref: '@e7', index: 6, parentIndex: 1, depth: 2, type: 'button', label: 'Row 1', rect: { x: 0, y: 100, width: 390, height: 40 } },
        // A row that reaches past the list's bottom edge.
        { ref: '@e8', index: 7, parentIndex: 1, depth: 2, type: 'button', label: 'Row 13', rect: { x: 0, y: 680, width: 390, height: 40 } },
        // A tall card that shows only its top 50.
        { ref: '@e9', index: 8, parentIndex: 1, depth: 2, type: 'button', label: 'Card', rect: { x: 0, y: 650, width: 390, height: 400 } },
      ],
    };

    /** The list with agent-device reporting content hidden past its top or bottom edge. */
    const hiddenPast = (above: boolean, below: boolean) => ({
      ...LIST_SNAPSHOT,
      nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, hiddenContentAbove: above, hiddenContentBelow: below } : node)),
    });

    /** The drag sent for a swipe down of half the list. It starts a quarter up from the list's bottom edge. */
    const LIST_DOWN = { x: 195, y: 550, dx: 0, dy: -300, durationMs: 400 };

    async function listHarness(snapshot: object = LIST_SNAPSHOT): Promise<Harness> {
      const h = harness({ settle: false, transition: 0 });
      h.fake.respond('capture.snapshot', () => snapshot);
      await openHandle(h);
      return h;
    }

    const pans = (h: Harness) => h.fake.calls.filter((call) => call.method === 'interactions.pan').map((call) => call.args);

    it('swipes the scroll container under the screen centre on a screen swipe', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);
    });

    it('swipes a node across its box, whether it is inside a scroll container or not', async () => {
      const h = await listHarness();
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      await h.handle.perform!((await observed(h, 'Row 5')).ref, swipe, operation());
      await h.handle.perform!((await observed(h, 'Continue')).ref, swipe, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 410, dx: 0, dy: -20, durationMs: 400 },
        { x: 195, y: 805, dx: 0, dy: -30, durationMs: 400 },
      ]);
    });

    it('reads the screen again for its containers when an action came after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation());
      // The tap opened a sheet with a shorter list, from y 400 to 800.
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('reads the screen again for its containers when the last read is more than half a second old', async () => {
      const h = await listHarness();
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      // The app moved the list to y 400 to 800 with no input, such as a banner sliding in above it.
      const moved = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      };

      const root = await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => moved);
      await sleep(500);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);

      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => moved);
      await sleep(501);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('swipes the visible scroll container under the centre, past a hidden one and one with no height', async () => {
      const h = await listHarness({
        ...LIST_SNAPSHOT,
        nodes: [
          ...LIST_SNAPSHOT.nodes,
          { ref: '@e10', index: 9, parentIndex: 1, depth: 2, type: 'ScrollView', visibleToUser: false, rect: { x: 0, y: 300, width: 390, height: 200 } },
          { ref: '@e11', index: 10, parentIndex: 1, depth: 2, type: 'ScrollView', rect: { x: 0, y: 422, width: 390, height: 0 } },
        ],
      });
      await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);
    });

    it('swipes a native list that fills part of the screen, and brings its rows into view within it', async () => {
      const h = await listHarness({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'RecyclerView', rect: { x: 0, y: 300, width: 390, height: 300 } },
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Row 8', rect: { x: 0, y: 580, width: 390, height: 40 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!((await observed(h, 'Row 8')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 525, dx: 0, dy: -150, durationMs: 400 },
        { x: 195, y: 525, dx: 0, dy: -150, durationMs: 800 },
      ]);
    });

    it('measures the screen after reading it again, so a rotated screen is swiped across its new size', async () => {
      const h = harness({ settle: false, transition: 0 });
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, operation());
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        viewport: { width: 844, height: 390 },
        nodes: [{ ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 844, height: 390 } }],
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 422, y: 292.5, dx: 0, dy: -195, durationMs: 400 });
    });

    it('sends no drag of a split swipe when its budget does not have room for every drag', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      // A distance of 1 is two drags of 400 ms, so 600 ms has room for only one.
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...operation(), timeoutMs: 600 }),
      ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      expect(pans(h)).toEqual([]);
    });

    it('reports a split swipe whose later drag no longer fits its budget as possibly committed, and reads the screen again after it', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      // The first drag is acknowledged late, so too little of the budget is left for the second.
      h.fake.respond('interactions.pan', () => sleep(700));
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...operation(), timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      expect(pans(h)).toHaveLength(1);

      h.fake.respond('interactions.pan', () => ({}));
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 });
    });

    it('does not drag a node inside its scroll container (a row flush with an edge included) or a node outside any container', async () => {
      const h = await listHarness();
      for (const name of ['Row 9', 'Row 5', 'Row 1', 'Row 12', 'Continue']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([]);
    });

    it("drags a node that reaches past its scroll container's edge to the middle", async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      // Row 13's centre is 300 below the list's middle.
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -300, durationMs: 800 }]);
    });

    it('drags every part of a move longer than one drag', async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Card')).ref, { kind: 'scrollIntoView' }, operation());
      // The card's centre is 450 below the list's middle, 0.75 of the list, so two drags of 225.
      expect(pans(h)).toEqual([
        { x: 195, y: 550, dx: 0, dy: -225, durationMs: 800 },
        { x: 195, y: 550, dx: 0, dy: -225, durationMs: 800 },
      ]);
    });

    it('drags a row flush with an edge that has content hidden past it, since a row is clipped to the screen', async () => {
      const h = await listHarness(hiddenPast(false, true));
      for (const name of ['Row 12', 'Row 1']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      // Row 12's centre is 290 below the list's middle. Nothing is hidden above Row 1.
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -290, durationMs: 800 }]);
    });

    it('does not drag a node inside its scroll container far from the middle, even with content hidden past that edge', async () => {
      const h = await listHarness(hiddenPast(true, true));
      for (const name of ['Row 9', 'Row 5']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      // Row 9's centre is 270 below the list's middle, but its box is inside the list.
      expect(pans(h)).toEqual([]);
    });

    it('swipes the vertical scroll container under the screen centre on a vertical screen swipe, past a horizontal one', async () => {
      const h = await listHarness({
        ...LIST_SNAPSHOT,
        nodes: [
          ...LIST_SNAPSHOT.nodes,
          { ref: '@e10', index: 9, parentIndex: 1, depth: 2, type: 'HorizontalScrollView', rect: { x: 0, y: 360, width: 390, height: 120 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 97.5, y: 420, dx: 195, dy: 0, durationMs: 400 }]);
    });

    it('sends no further drag of a split swipe once it is cancelled', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      const controller = new AbortController();
      h.fake.respond('interactions.pan', async () => {
        controller.abort();
        await sleep(10);
        return {};
      });
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, operation(controller.signal)),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
      await sleep(50);
      expect(pans(h)).toHaveLength(1);
    });

    it('drags a node behind the soft keyboard into the part of its scroll container above the keyboard', async () => {
      // The keyboard covers the screen from y 500, so the list shows y 100..500.
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 500, width: 390, height: 344 } } });
      await h.handle.perform!((await observed(h, 'Row 9')).ref, { kind: 'scrollIntoView' }, operation());
      // Row 9's centre is 370 below the middle of the part above the keyboard,
      // so two drags of 185 that start a quarter up from the keyboard.
      expect(pans(h)).toEqual([
        { x: 195, y: 400, dx: 0, dy: -185, durationMs: 800 },
        { x: 195, y: 400, dx: 0, dy: -185, durationMs: 800 },
      ]);
    });

    it('leaves a node where it is when the soft keyboard is up with unknown bounds', async () => {
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { kind: 'visibility-only', visible: true } });
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([]);
    });

    it('reads its scroll container from a full capture when snapshots keep interactive nodes only', async () => {
      const h = harness({ settle: false, transition: 0, snapshot: 'interactive' });
      const interactive = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.filter((node) => node.ref !== '@e2').map((node) => ({ ...node, parentIndex: node.index === 0 ? undefined : 0, depth: node.index === 0 ? 0 : 1 })),
      };
      h.fake.respond('capture.snapshot', (args) => ((args as { interactiveOnly?: boolean } | undefined)?.interactiveOnly === true ? interactive : LIST_SNAPSHOT));
      await openHandle(h);
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -300, durationMs: 800 }]);
    });

    it('reads the screen again for a screen swipe after an input that failed', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('interactions.press', () => {
        throw new Error('press failed');
      });
      await expect(h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation())).rejects.toThrow();
      // The tap may have opened a sheet with a shorter list, from y 400 to 800.
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('swipes above a soft keyboard that a keyboard check saw after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      // The keyboard came up from y 500 after the screen was read.
      h.fake.respond('capture.snapshot', () => ({ ...LIST_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 500, width: 390, height: 344 } } }));
      expect(await h.surface.keyboardShown(operation().signal, h.surface.inputBudget('keyboard check', operation()))).toBe(true);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      // The list shows y 100..500 above the keyboard.
      expect(pans(h)).toEqual([{ x: 195, y: 400, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('reads the screen again for a screen swipe after waiting out a transition', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      await h.handle.perform!(root.ref, swipe, test());
      await screenRootOf(h);
      // The list moves while the transition plays out, to y 400 to 800.
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, swipe, test());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('acts at once on a control that the screen showed right before a screen swipe', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, test());
      // The tap shows a Done button, and the transition has passed by the swipe.
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: [...LIST_SNAPSHOT.nodes, { ref: '@e10', index: 9, parentIndex: 0, depth: 1, type: 'button', label: 'Done', rect: { x: 0, y: 40, width: 390, height: 40 } }],
      }));
      await sleep(150);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      const done = await observed(h, 'Done');
      const startedAt = Date.now();
      await h.handle.perform!(done.ref, { kind: 'tap' }, test());
      expect(Date.now()).toBe(startedAt);
    });

    it('does not count a scrollIntoView that sends no drag as an action', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Row 5')).ref, { kind: 'scrollIntoView' }, test());
      const reads = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(reads);
      expect(pans(h)).toEqual([LIST_DOWN]);
    });
  });

  it('swipes a node inside the part of its box above the soft keyboard', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    // The keyboard covers the screen from y 583, while the Scroller runs y 320..720.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      viewport: { width: 390, height: 844 },
      keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } },
    }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    // The swipe runs in the box cut off at the keyboard, y 320..583: both
    // ends of the drag stay above it.
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 517.25, dx: 0, dy: -131.5, durationMs: 400 });
  });

  it.each([
    ['a keyboard that covers the whole node', { kind: 'visible', frame: { x: 0, y: 300, width: 390, height: 544 } }, /the soft keyboard covers node/],
    ['a keyboard that is up with no bounds', { kind: 'visibility-only', visible: true }, /keyboard is up and its bounds are unknown/],
  ])('refuses a node swipe with %s, and sends nothing', async (_name, keyboard, message) => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard }));
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(message),
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(0);
  });

  it('leaves a screen swipe and a ref tap on a capture without the window origin to agent-device', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, durationMs: 400 });
    await h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('does not re-read a control after a gesture when the agent made it', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    const agent: EngineCall = { ...operation(), origin: 'agent' };
    const before = h.fake.methods().filter((m) => m === 'capture.snapshot').length;
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    await h.handle.perform!(about.ref, { kind: 'tap' }, agent);
    expect(h.fake.methods().filter((m) => m === 'capture.snapshot')).toHaveLength(before);
  });

  it('does not dispatch an action whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const controller = new AbortController();
    const pending = h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
  });

  it('treats every control as arriving after a launch, even one the previous screen also had', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await observed(h, 'About');
    // A relaunch: the same About cell at the same place is on the new screen too.
    await h.handle.openApp!({ restart: true }, test());
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('does not count a toggle already in the wanted state as an action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    // Airplane Mode reads unchecked, so uncheck sends nothing.
    await h.handle.perform!((await observed(h, 'Airplane Mode')).ref, { kind: 'uncheck' }, test());
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Save', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    await tapsAtOnce(h, await observed(h, 'Save'), { ref: '@e11' });
  });
});
