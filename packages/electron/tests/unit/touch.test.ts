import { describe, expect, it } from 'vitest';
import type { EngineCall, PointerAction } from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, swipeWindow, type ActionContext } from '../../src/actions.ts';
import type { Box } from '../../src/actionability.ts';
import { withBudget } from '../../src/budget.ts';
import { Connection, type Session } from '../../src/cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, Touchscreen } from '../../src/cdp/input.ts';
import { followOtherRenderers, touchEmulationError, type DevTools } from '../../src/devtools.ts';
import { nextFrame, scrollExtent, viewportSize } from '../../src/in-page/node-ops.ts';
import { PageTarget } from '../../src/page.ts';
import type { AppWindow } from '../../src/windows.ts';

const VIEWPORT = { width: 400, height: 300 };

type Sent = { readonly method: string; readonly type?: string; readonly key?: string; readonly touchPoints?: readonly { readonly x: number; readonly y: number }[] };

type WindowOptions = {
  /** Fails the send of this touch event type, as a renderer that rejects it. */
  readonly failAt?: string;
  /** Fails the send of a touch event this picks, as a renderer that rejects it. */
  readonly failWhen?: (event: Sent) => boolean;
  /** Drops the connection once the send of this touch event type was answered: the window closes with no target destroyed. */
  readonly dropAfter?: string;
  /** Takes the window to another document once the send of this touch event type was answered. */
  readonly navigateAfter?: string;
  /** Answers the send of this touch event type only after 500ms, as a renderer busy with a long task. */
  readonly slowAt?: string;
  /** Holds `nextFrame` indefinitely, as a blocking alert dialog or stalled hidden window does. */
  readonly stallFrame?: boolean;
  /** The content box of every node, read again on each call. */
  readonly box?: () => Box;
};

/** A 400x300 window that records the input it is sent. */
function windowOf(options: WindowOptions = {}): { readonly window: AppWindow; readonly sent: Sent[]; close(): void } {
  const sent: Sent[] = [];
  let closed = false;
  let generation = 0;
  const session = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (closed) throw new Error('Target closed');
      sent.push({ method, ...params });
      const type = params['type'] ?? 'none';
      if (type === options.failAt || options.failWhen?.({ method, ...params }) === true) throw new Error('Input.dispatchTouchEvent: Internal error');
      if (type === options.dropAfter) closed = true;
      if (type === options.navigateAfter) generation += 1;
      if (type === options.slowAt) await new Promise((resolve) => setTimeout(resolve, 500));
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: VIEWPORT.width, clientHeight: VIEWPORT.height } };
      if (method === 'Accessibility.getPartialAXTree') return { nodes: [] };
      if (method === 'DOM.getContentQuads' && options.box !== undefined) {
        const { x, y, width, height } = options.box();
        return { quads: [[x, y, x + width, y, x + width, y + height, x, y + height]] };
      }
      return {};
    },
  } as unknown as Session;
  const target = { session };
  const held = new HeldInput();
  const keyboard = new Keyboard(target, held);
  const page = {
    session,
    keyboard,
    mouse: new Mouse(target, keyboard, held),
    touchscreen: new Touchscreen(target, keyboard),
    isClosed: () => closed,
    get generation() {
      return generation;
    },
    evaluate: (fn: unknown, direction?: string) => {
      if (closed) return Promise.reject(new Error('Target closed'));
      if (fn === nextFrame && options.stallFrame) return new Promise<void>(() => undefined);
      if (fn === viewportSize) return Promise.resolve(VIEWPORT);
      // No container scrolls in the window, so a swipe of the window measures the window.
      if (fn === scrollExtent) return Promise.resolve({ extent: direction === 'left' || direction === 'right' ? VIEWPORT.width : VIEWPORT.height });
      return Promise.resolve(undefined);
    },
  };
  return {
    window: { page } as unknown as AppWindow,
    sent,
    close: () => {
      closed = true;
    },
  };
}

function call(timeoutMs = 5_000, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

function context(touchscreen: boolean, devtools?: DevTools): ActionContext {
  return { touchscreen, devtools } as ActionContext;
}

/**
 * The page side of a node, whose hit test answers `hit` at each point it is
 * asked about, whose part in view is `shown`, and which runs `onCentre` when
 * the node is scrolled to the window's centre.
 */
function nodeOps(hit: (x: number, y: number) => { readonly ok: boolean; readonly reason?: string }, shown: () => Box | null, onCentre = () => undefined): DevTools {
  const callOn = (_page: unknown, _backendNodeId: number, name: string, ...args: number[]) => {
    if (name === 'checkEnabled' || name === 'checkStable') return Promise.resolve({ ok: true });
    if (name === 'hitTest') return Promise.resolve(hit(args[0] ?? 0, args[1] ?? 0));
    if (name === 'visibleBox') return Promise.resolve(shown());
    if (name === 'scrollIntoView') onCentre();
    return Promise.resolve(undefined);
  };
  return { callOn } as unknown as DevTools;
}

/** Swipes a node the way the engine does: within one operation's budget. */
function swipeOn(window: AppWindow, devtools: DevTools, operation = call()): Promise<void> {
  return withBudget(operation, 'swipe', (budget) => performOnNode(context(true, devtools), window, 7, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, budget));
}

/** When each event `sent` records from now on was sent, read by the event: NaN for one never sent. */
function timed(sent: Sent[]): (event: Sent | undefined) => number {
  const times = new Map<Sent, number>();
  const push = sent.push.bind(sent);
  sent.push = (...events: Sent[]) => {
    for (const event of events) times.set(event, performance.now());
    return push(...events);
  };
  return (event) => (event === undefined ? Number.NaN : (times.get(event) ?? Number.NaN));
}

const touchesOf = (sent: readonly Sent[]): Sent[] => sent.filter((event) => event.method === 'Input.dispatchTouchEvent');

/** Runs one pointer action at a point the way the engine does: within one operation's budget. */
function at(window: AppWindow, action: PointerAction, touchscreen = true, operation = call()): Promise<void> {
  return withBudget(operation, action.kind, (budget) => performAtPoint(context(touchscreen), window, { x: 100, y: 150 }, action, budget));
}

type Command = { readonly id: number; readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string };

/**
 * A page's session whose browser the test plays: the commands sent, and a way
 * to send an event or an answer back. A frame of another site attaches as `F1`.
 */
function frameHost(touchscreen: boolean): { readonly sent: Command[]; readonly failures: unknown[]; readonly frameSent: () => string[]; receive(message: object): void } {
  const sent: Command[] = [];
  const failures: unknown[] = [];
  let onMessage: (message: string) => void = () => undefined;
  const connection = new Connection({
    send: (message) => void sent.push(JSON.parse(message) as Command),
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  const page = { navigatedInChildFrame: () => undefined } as unknown as PageTarget;
  followOtherRenderers(page, connection.session('P1'), connection, touchscreen, (cause) => failures.push(cause));
  return {
    sent,
    failures,
    frameSent: () => sent.filter((command) => command.sessionId === 'F1').map((command) => command.method),
    receive: (message) => onMessage(JSON.stringify(message)),
  };
}

const ATTACHED_FRAME = {
  method: 'Target.attachedToTarget',
  sessionId: 'P1',
  params: { sessionId: 'F1', targetInfo: { targetId: 'T1', type: 'iframe', title: '', url: 'https://other.test/', attached: true, canAccessOpener: false }, waitingForDebugger: true },
};

const kinds = (sent: readonly Sent[]): string[] => sent.map((event) => `${event.method.replace('Input.dispatch', '')} ${event.type ?? ''}`.trim());

describe('a touchscreen', () => {
  it('taps with a finger, and never moves the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
    expect(sent[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
  });

  it('cancels a slow touchStart before the step ends and never cancels a later gesture', async () => {
    let releaseFirst: () => void = () => undefined;
    let starts = 0;
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        if (params['type'] === 'touchStart') {
          starts += 1;
          if (starts === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank');
    const window = { page, serial: 1 } as unknown as AppWindow;
    const inputKinds = (): string[] => kinds(sent.filter((event) => event.method.startsWith('Input.')));
    await expect(at(window, { kind: 'tap' }, true, call(200))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // The cancel went out before the step returned, so the finger is already up before the next gesture starts.
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
    await at(window, { kind: 'tap' });
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('fails closed when touchscreen emulation failed on a live window', async () => {
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank', undefined, undefined, true);
    page.failTouchEmulation(touchEmulationError('window', new Error('Emulation.setTouchEmulationEnabled: Method not found')));
    await expect(at({ page, serial: 1 } as unknown as AppWindow, { kind: 'tap' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('touchscreen emulation failed') });
    expect(sent).toEqual([]);
  });

  it('double-taps as two finger taps', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'doubleTap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('clicks with the mouse when the test asked for a click', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap', pointer: 'mouse' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('keeps hover and secondary taps on the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'hover' });
    await at(window, { kind: 'secondaryTap' });
    expect(sent.every((event) => event.method === 'Input.dispatchMouseEvent')).toBe(true);
  });

  it('sends mouse input for every tap when the target emulates no touchscreen', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' }, false);
    await at(window, { kind: 'doubleTap' }, false);
    expect(sent.some((event) => event.method === 'Input.dispatchTouchEvent')).toBe(false);
  });

  it('holds a long press with the finger and lifts it at the end', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'longPress', durationMs: 50 });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('cancels a long press the step timeout cuts short, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press that wakes up past the step timeout, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    // Blocks the event loop past the timeout while the finger is down, so the hold ends after the deadline.
    setTimeout(() => {
      const until = performance.now() + 400;
      while (performance.now() < until);
    }, 20);
    await expect(at(window, { kind: 'longPress', durationMs: 100 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press the test stops waiting for', async () => {
    const { window, sent } = windowOf();
    const cancel = new AbortController();
    const pressing = at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(5_000, cancel.signal));
    setTimeout(() => cancel.abort(), 50);
    await expect(pressing).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect.poll(() => kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('drags the finger to the target and lifts it there', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'dragTo', target: { x: 200, y: 150 } });
    expect(kinds(sent).at(0)).toBe('TouchEvent touchStart');
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchEnd');
    expect(sent.at(-2)?.touchPoints).toEqual([{ x: 200, y: 150 }]);
    expect(sent.some((event) => event.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('holds a drag on its source before the finger moves', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'dragTo', target: { x: 200, y: 150 } });
    const [start, move] = touchesOf(sent);
    expect(move?.type).toBe('touchMove');
    expect(time(move) - time(start)).toBeGreaterThanOrEqual(45);
  });

  it('cancels a drag the window failed under, and reports that the drag may have landed', async () => {
    const { window, sent } = windowOf({ failAt: 'touchMove' });
    await expect(at(window, { kind: 'dragTo', target: { x: 200, y: 150 } })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(kinds(sent).at(0)).toBe('TouchEvent touchStart');
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchCancel');
    expect(kinds(sent)).not.toContain('TouchEvent touchEnd');
  });

  it('swipes the content down by moving the finger up, and lifts it at the end of the path', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 });
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    const [start] = touches;
    const last = touches.at(-2);
    expect(start?.touchPoints?.[0]).toEqual({ x: 100, y: 150 });
    // The finger travels half the window's height and the slop, upward, as far as the window lets it.
    expect(last?.touchPoints?.[0]).toEqual({ x: 100, y: 1 });
    expect(touches.at(-1)?.type).toBe('touchEnd');
  });

  it('lifts a swipe while the finger still moves, so the page coasts on', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipe', direction: 'right', distance: 0.5, durationMs: 400 });
    const touches = touchesOf(sent);
    expect(touches.at(-1)?.type).toBe('touchEnd');
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 1, y: 150 });
    expect(touches.at(-3)?.touchPoints).not.toEqual(touches.at(-2)?.touchPoints);
    // A finger that rested before its last moves or its lift, 60 ms for Chromium to take it to have stopped, would end the coast.
    for (const index of [-3, -2, -1]) expect(time(touches.at(index)) - time(touches.at(index - 1))).toBeLessThan(50);
  });

  it('refuses a swipe with no room on screen before the finger goes down', async () => {
    const { window, sent } = windowOf();
    await expect(
      withBudget(call(), 'swipe', (budget) => performAtPoint(context(true), window, { x: 395, y: 150 }, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, budget)),
    ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('refuses a touch swipe between two points too close for a pan before the finger goes down', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'swipeTo', target: { x: 105, y: 155 } })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('too short') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('cancels a drag whose last move fails, and never lifts the finger', async () => {
    const { window, sent } = windowOf({ failWhen: (event) => event.type === 'touchMove' && event.touchPoints?.[0]?.x === 200 });
    await expect(at(window, { kind: 'dragTo', target: { x: 200, y: 150 } })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchCancel');
    expect(kinds(sent)).not.toContain('TouchEvent touchEnd');
  });

  it('paces a swipe between two points over its whole duration', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 32 });
    const touches = touchesOf(sent);
    expect(touches.map((event) => event.type)).toEqual(['touchStart', 'touchMove', 'touchMove', 'touchEnd']);
    expect(touches[2]?.touchPoints).toEqual([{ x: 100, y: 50 }]);
    expect(time(touches[2]) - time(touches[0])).toBeGreaterThanOrEqual(30);
  });

  it('refuses a touch swipe of 14px between two points before the finger goes down', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'swipeTo', target: { x: 100, y: 136 } })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('too short') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('swipes between two points with a finger', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 50 });
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 100, y: 50 }]);
    expect(touches.at(-1)?.type).toBe('touchEnd');
  });

  it('waits out an overlay over where a node swipe starts, and swipes from where the node is once it clears', async () => {
    let box: Box = { x: 0, y: 0, width: 400, height: 200 };
    let covered = true;
    const tested: { x: number; y: number }[] = [];
    const devtools = nodeOps(
      (x, y) => {
        tested.push({ x, y });
        if (!covered) return { ok: true };
        // The overlay goes, and the layout moves the node down meanwhile.
        covered = false;
        box = { x: 0, y: 100, width: 400, height: 200 };
        return { ok: false, reason: 'another element (div#toast) would receive the click' };
      },
      () => box,
    );
    const { window, sent } = windowOf({ box: () => box });
    await swipeOn(window, devtools);
    // A finger half the box's height and the slop, centred on the box as it is now.
    expect(tested).toEqual([
      { x: 200, y: 158 },
      { x: 200, y: 258 },
    ]);
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 200, y: 258 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 200, y: 143 }]);
  });

  it('scrolls a node whose start a fixed footer covers to the window centre, and swipes from where it lands', async () => {
    let box: Box = { x: 0, y: 100, width: 400, height: 200 };
    const devtools = nodeOps(
      (_x, y) => (y > 220 ? { ok: false, reason: 'another element (footer) would receive the click' } : { ok: true }),
      () => box,
      () => {
        box = { x: 0, y: 50, width: 400, height: 200 };
      },
    );
    const { window, sent } = windowOf({ box: () => box });
    await swipeOn(window, devtools);
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 200, y: 208 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 200, y: 93 }]);
  });

  it('starts a node swipe on the part of the node its clipping ancestors leave in view, and travels as far as a wheel swipe of the whole node', async () => {
    const devtools = nodeOps(
      () => ({ ok: true }),
      () => ({ x: 0, y: 100, width: 400, height: 100 }),
    );
    const { window, sent } = windowOf({ box: () => ({ x: 0, y: 100, width: 400, height: 600 }) });
    await swipeOn(window, devtools);
    const touches = touchesOf(sent);
    // Half of 600 and the slop is more than the part in view: the finger starts a pixel inside its far edge, and the window stops it.
    expect(touches[0]?.touchPoints).toEqual([{ x: 200, y: 199 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 200, y: 1 }]);
  });

  it('fails a node swipe whose start stays covered, and never puts the finger down', async () => {
    const devtools = nodeOps(
      () => ({ ok: false, reason: 'another element (div#toast) would receive the click' }),
      () => ({ x: 0, y: 0, width: 400, height: 200 }),
    );
    const { window, sent } = windowOf({ box: () => ({ x: 0, y: 0, width: 400, height: 200 }) });
    await expect(swipeOn(window, devtools, call(300))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('div#toast') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('swipes the window from its centre', async () => {
    const { window, sent } = windowOf();
    await withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 400 }, budget));
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    // Half the height and the slop, centred on the window's centre.
    expect(touches[0]?.touchPoints?.[0]).toEqual({ x: 200, y: 68 });
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 200, y: 233 });
  });

  it('reports a tap whose connection to the app dropped as the finger went down as one that may have landed', async () => {
    let dropped = (): void => undefined;
    const connection = new Connection({
      send: (message) => {
        if (message.includes('"touchStart"')) queueMicrotask(dropped);
      },
      onMessage: () => undefined,
      onClose: (handler) => {
        dropped = handler;
      },
      close: () => undefined,
    });
    const page = new PageTarget('T1', connection.session('S1'), 'about:blank');
    await expect(at({ page, serial: 1 }, { kind: 'tap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('reports a double tap whose connection to the app dropped between its taps as one that may have landed', async () => {
    const { window, sent } = windowOf({ dropAfter: 'touchEnd' });
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('reports a swipe whose connection to the app dropped once the finger lifted as one that may have landed', async () => {
    const { window } = windowOf({ dropAfter: 'touchEnd' });
    await expect(withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 400 }, budget))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('reports a swipe of two drags whose app quit between its drags as one that may have landed, and sends no second drag', async () => {
    const { window, sent } = windowOf({ dropAfter: 'touchEnd' });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(touchesOf(sent)).filter((kind) => kind === 'TouchEvent touchStart')).toHaveLength(1);
  });

  it('stops a swipe of two drags whose first drag took its window to another document, as done', async () => {
    const { window, sent } = windowOf({ navigateAfter: 'touchEnd' });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 })).resolves.toBeUndefined();
    expect(kinds(touchesOf(sent)).filter((kind) => kind === 'TouchEvent touchStart')).toHaveLength(1);
  });

  it('fails a tap whose window closed before the finger went down, and sends nothing', async () => {
    const { window, sent, close } = windowOf();
    close();
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(sent).toEqual([]);
  });

  it('stops a paced swipe at the first move the window fails, and cancels the finger', async () => {
    const { window, sent } = windowOf({ failAt: 'touchMove' });
    await expect(at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 300 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(touchesOf(sent))).toEqual(['TouchEvent touchStart', 'TouchEvent touchMove', 'TouchEvent touchCancel']);
  });

  it('refuses a drag whose source an overlay covers while the source comes to rest after its target was waited on', async () => {
    const box = { x: 10, y: 10, width: 100, height: 40 };
    const { window, sent } = windowOf({ box: () => box });
    let rests = 0;
    const callOn = (_page: unknown, backendNodeId: number, name: string) => {
      if (name === 'checkStable' && backendNodeId === 7) rests += 1;
      if (name === 'checkEnabled' || name === 'checkStable') return Promise.resolve({ ok: true });
      // The overlay is drawn in the frames the source's second wait to rest reads: the one after the target's.
      if (name === 'hitTest') return Promise.resolve(backendNodeId === 7 && rests > 1 ? { ok: false, reason: 'it is covered by an overlay' } : { ok: true });
      if (name === 'visibleBox') return Promise.resolve(box);
      return Promise.resolve(undefined);
    };
    const devtools = { callOn, backendNodeOf: () => Promise.resolve(8) } as unknown as DevTools;
    const dragContext = { touchscreen: true, devtools, windows: { bind: () => ({ node: {} }) } } as unknown as ActionContext;
    const drag = withBudget(call(), 'dragTo', (budget) => performOnNode(dragContext, window, 7, { kind: 'dragTo', target: { id: 'drop', revision: '1' } }, budget));
    await expect(drag).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('covered by an overlay') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('sends a paced swipe on its pace without waiting for each move to be answered', async () => {
    const { window, sent } = windowOf({ slowAt: 'touchMove' });
    const started = performance.now();
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 300 });
    // Nineteen moves answered half a second late each would take ten seconds one after another.
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchEnd');
  });

  it('bounds the final frame wait of a touch swipe when the page never paints a frame', async () => {
    const { window, sent } = windowOf({ stallFrame: true });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 100 }, true, call(400))).resolves.toBeUndefined();
    expect(kinds(touchesOf(sent)).at(-1)).toBe('TouchEvent touchEnd');
  });

  it('rests before lifting on an unpaced touch swipeTo when durationMs is omitted', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 } });
    const touches = touchesOf(sent);
    expect(touches.at(-1)?.type).toBe('touchEnd');
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 100, y: 50 }]);
    // Unpaced touch swipeTo rests TOUCH_REST_MS (60ms) before the final two moves so Chromium does not fling.
    expect(time(touches.at(-3)) - time(touches.at(-4))).toBeGreaterThanOrEqual(50);
  });

  it('stops sending queued moves of a touch drag once cancelled by abort', async () => {
    const { window, sent } = windowOf();
    const cancel = new AbortController();
    const dragging = at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 1_000 }, true, call(5_000, cancel.signal));
    setTimeout(() => cancel.abort(), 50);
    await expect(dragging).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const afterCancel = kinds(touchesOf(sent));
    const cancelIndex = afterCancel.indexOf('TouchEvent touchCancel');
    expect(cancelIndex).toBeGreaterThanOrEqual(1);
    expect(afterCancel.slice(cancelIndex + 1)).toEqual([]);
  });

  it('polls a label control that turns disabled during scroll until it re-enables for a touch check', async () => {
    const box = { x: 10, y: 10, width: 100, height: 40 };
    const { window, sent } = windowOf({ box: () => box });
    let controlChecks = 0;
    let checked = false;
    const callOn = (_page: unknown, backendNodeId: number, name: string) => {
      if (name === 'readChecked') return Promise.resolve(checked);
      if (name === 'checkControlEnabled') {
        controlChecks += 1;
        // Enabled before scroll, temporarily disabled after the first stability check, then re-enabled.
        return Promise.resolve(controlChecks === 2 ? { ok: false, reason: 'it is disabled' } : { ok: true });
      }
      if (name === 'checkEnabled' || name === 'checkStable' || name === 'hitTest') return Promise.resolve({ ok: true });
      if (name === 'visibleBox') return Promise.resolve(box);
      return Promise.resolve(undefined);
    };
    const origSend = window.page.session.send.bind(window.page.session) as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    window.page.session.send = (async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchTouchEvent' && params?.['type'] === 'touchEnd') checked = true;
      return origSend(method, params);
    }) as Session['send'];
    const devtools = { callOn, followLabel: () => Promise.resolve(8) } as unknown as DevTools;
    await withBudget(call(2_000), 'check', (budget) => performOnNode(context(true, devtools), window, 7, { kind: 'check' }, budget));
    expect(controlChecks).toBeGreaterThanOrEqual(3);
    expect(kinds(touchesOf(sent))).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });
});

describe('a touchscreen in a frame of another site', () => {
  it('holds the frame until it reads as a touchscreen, then lets it run', async () => {
    const { sent, frameSent, receive } = frameHost(true);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', sessionId: 'P1', params: { waitForDebuggerOnStart: true } });
    receive(ATTACHED_FRAME);
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled']);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(frameSent).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled', 'Runtime.runIfWaitingForDebugger']);
  });

  it('lets a frame that closed run, and reports nothing', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32000, message: 'Target closed' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([]);
  });

  it('lets the frame run when it fails to read as a touchscreen, and reports the failure', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32601, message: 'Method not found' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([expect.objectContaining({ message: 'Emulation.setTouchEmulationEnabled: Method not found' })]);
  });

  it('reports a frame that fails to follow the frames of other sites inside it', async () => {
    const { sent, failures, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const follow = sent.find((command) => command.sessionId === 'F1' && command.method === 'Target.setAutoAttach');
    receive({ id: follow?.id, sessionId: 'F1', error: { code: -32601, message: 'Method not found' } });
    await expect.poll(() => failures).toEqual([expect.objectContaining({ message: 'Target.setAutoAttach: Method not found' })]);
  });

  it('holds no frame when the target emulates no touchscreen', () => {
    const { sent, frameSent, receive } = frameHost(false);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', params: { waitForDebuggerOnStart: false } });
    receive({ ...ATTACHED_FRAME, params: { ...ATTACHED_FRAME.params, waitingForDebugger: false } });
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable']);
  });
});
