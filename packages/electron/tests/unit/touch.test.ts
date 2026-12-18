import { describe, expect, it } from 'vitest';
import type { EngineCall, PointerAction } from '@e2e-dev/core/engine';
import { performAtPoint, type ActionContext } from '../../src/actions.ts';
import { withBudget } from '../../src/budget.ts';
import { Connection, type Session } from '../../src/cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, Touchscreen } from '../../src/cdp/input.ts';
import { followOtherRenderers, touchEmulationError } from '../../src/devtools.ts';
import { PageTarget } from '../../src/page.ts';
import type { AppWindow } from '../../src/windows.ts';

type Sent = { readonly method: string; readonly type?: string; readonly key?: string; readonly touchPoints?: readonly { readonly x: number; readonly y: number }[] };

type WindowOptions = {
  /** Drops the connection once the send of this touch event type was answered: the window closes with no target destroyed. */
  readonly dropAfter?: string;
  /** Answers the send of this touch event type only after 500ms, as a renderer busy with a long task. */
  readonly slowAt?: string;
};

/** A window that records the input it is sent. */
function windowOf(options: WindowOptions = {}): { readonly window: AppWindow; readonly sent: Sent[]; close(): void } {
  const sent: Sent[] = [];
  let closed = false;
  const session = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (closed) throw new Error('Target closed');
      sent.push({ method, ...params });
      const type = params['type'] ?? 'none';
      if (type === options.dropAfter) closed = true;
      if (type === options.slowAt) await new Promise((resolve) => setTimeout(resolve, 500));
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
    evaluate: () => (closed ? Promise.reject(new Error('Target closed')) : Promise.resolve(undefined)),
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

function context(touchscreen: boolean): ActionContext {
  return { touchscreen } as ActionContext;
}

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

  it('fails a tap whose window closed before the finger went down, and sends nothing', async () => {
    const { window, sent, close } = windowOf();
    close();
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(sent).toEqual([]);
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
