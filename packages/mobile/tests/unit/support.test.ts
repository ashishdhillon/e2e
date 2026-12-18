import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentDeviceClient } from 'agent-device';
import { describe, expect, it, vi } from 'vitest';
import { centringDrags, InputBudget, sanitizeFilename, screenLocation, swipeDrags } from '../../src/support.ts';

describe('support helpers', () => {
  it('sends an input with what is left of its budget, and reports one cut off as possibly committed', async () => {
    const hung = () => new Promise<never>(() => undefined);
    vi.useFakeTimers();
    try {
      const cut = new InputBudget('tap', 300, (pending) => pending, new AbortController().signal).send(hung);
      const committed = expect(cut).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(300);
      await committed;

      // Sent with almost nothing left, a tap still gets time to answer.
      const late = new InputBudget('tap', 10, (pending) => pending, new AbortController().signal).send(() => new Promise((resolve) => setTimeout(() => resolve('tapped'), 200)));
      await vi.advanceTimersByTimeAsync(200);
      await expect(late).resolves.toBe('tapped');

      // A spent budget sends nothing; after an input went out, the next one is refused as possibly committed.
      const spent = new InputBudget('tap', 100, (pending) => pending, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      let dispatched = false;
      await expect(spent.send(async () => (dispatched = true))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'tap timed out before it was sent' });
      expect(dispatched).toBe(false);
      const twoStep = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      await twoStep.send(async () => undefined);
      await vi.advanceTimersByTimeAsync(100);
      await expect(twoStep.send(async () => undefined)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

      // A command that throws before it is sent does not count as sent.
      const refused = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      expect(() => refused.send(() => {
        throw new Error('no target');
      })).toThrow('no target');
      await vi.advanceTimersByTimeAsync(100);
      await expect(refused.send(async () => undefined)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

      // A hold the budget cannot cover is refused unsent, with the reason.
      let held = false;
      await expect(new InputBudget('longPress', 2_000, (pending) => pending, new AbortController().signal).send(async () => (held = true), 3_000)).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringMatching(/^longPress needs more than 3000 ms, but only 2000 ms of its timeout are left/),
      });
      expect(held).toBe(false);

    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a read with what is left of its budget, and reports one cut off after an input as possibly committed', async () => {
    const hung = () => new Promise<never>(() => undefined);
    vi.useFakeTimers();
    try {
      await expect(new InputBudget('snapshot', 300, (pending) => pending, new AbortController().signal).read(async () => 'tree')).resolves.toBe('tree');

      const cut = new InputBudget('snapshot', 200, (pending) => pending, new AbortController().signal).read(hung);
      const timedOut = expect(cut).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'snapshot timed out before the device answered' });
      await vi.advanceTimersByTimeAsync(200);
      await timedOut;

      const spent = new InputBudget('snapshot', 100, (pending) => pending, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      await expect(spent.read(async () => 'late')).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'snapshot timed out before it was sent' });

      // After a swipe went out, a read that does not answer must not let a replay send the swipe again.
      const dismissal = new InputBudget('keyboard dismiss', 300, (pending) => pending, new AbortController().signal);
      await dismissal.send(async () => undefined);
      const after = dismissal.read(hung);
      const committed = expect(after).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(300);
      await committed;
      await expect(dismissal.read(async () => 'late')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the app and the screen title as a location that is not a URL', () => {
    expect(screenLocation('com.apple.Preferences', 'General')).toBe('com.apple.Preferences / General');
    expect(screenLocation('com.apple.Preferences', undefined)).toBe('com.apple.Preferences');
    expect(screenLocation(undefined, 'General')).toBe('General');
    expect(screenLocation(undefined, undefined)).toBeUndefined();
    expect(screenLocation('My App', ' Wi-Fi  Settings ')).toBe('My App / Wi-Fi Settings');
    // Two apps with a screen of the same name never share a location.
    expect(screenLocation('com.apple.Preferences', 'General')).not.toBe(screenLocation('com.example.other', 'General'));
    // The harness applies its origin policy to anything that parses as a URL; a device location must not.
    expect(URL.canParse(screenLocation('com.apple.Preferences', 'General')!)).toBe(false);
  });

  it('starts each swipe drag a quarter in from the edge the content comes from, centred on the other axis', () => {
    const box = { x: 0, y: 100, width: 200, height: 400 };
    expect(swipeDrags(box, 'down', 0.5)).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
    expect(swipeDrags(box, 'up', 0.5)).toEqual([{ x: 100, y: 200, dx: 0, dy: 200 }]);
    expect(swipeDrags(box, 'right', 0.5)).toEqual([{ x: 150, y: 300, dx: -100, dy: 0 }]);
    expect(swipeDrags(box, 'left', 0.5)).toEqual([{ x: 50, y: 300, dx: 100, dy: 0 }]);
  });

  it('drags 0.65 of the box at most, ending a tenth from the far edge, and splits a longer distance into equal drags', () => {
    const box = { x: 0, y: 100, width: 200, height: 400 };
    expect(swipeDrags(box, 'down', 0.65)).toEqual([{ x: 100, y: 400, dx: 0, dy: -260 }]);
    expect(swipeDrags(box, 'down', 1)).toEqual([
      { x: 100, y: 400, dx: 0, dy: -200 },
      { x: 100, y: 400, dx: 0, dy: -200 },
    ]);
  });

  describe('bringing a node into view in its scroll container', () => {
    const list = { x: 0, y: 100, width: 200, height: 400, hiddenAbove: true, hiddenBelow: true };

    it('leaves a node inside its container where it is, however far from the middle', () => {
      expect(centringDrags({ x: 0, y: 120, width: 200, height: 40 }, list, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 280, width: 200, height: 40 }, list, 'points')).toEqual([]);
    });

    it('drags a node cut off at an edge to the middle', () => {
      expect(centringDrags({ x: 0, y: 480, width: 200, height: 40 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
      expect(centringDrags({ x: 0, y: 80, width: 200, height: 40 }, list, 'points')).toEqual([{ x: 100, y: 200, dx: 0, dy: 200 }]);
    });

    it('counts a row flush with an edge that has content past it as cut off, and one at a list end as inside', () => {
      expect(centringDrags({ x: 0, y: 460, width: 200, height: 40 }, list, 'points')).toHaveLength(1);
      expect(centringDrags({ x: 0, y: 460, width: 200, height: 40 }, { ...list, hiddenBelow: false }, 'points')).toEqual([]);
    });

    it('leaves a row a fraction of a pixel past the top of a list at its top where it is, so the list is not pulled to refresh', () => {
      const atTop = { ...list, hiddenAbove: false };
      expect(centringDrags({ x: 0, y: 99.99, width: 200, height: 40 }, atTop, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 460.01, width: 200, height: 40 }, { ...list, hiddenBelow: false }, 'points')).toEqual([]);
    });

    it('moves a node taller than its container only to fill the container, the shorter way', () => {
      // Its top shows at y 300, so the content scrolls 200 to bring the top to the container's.
      expect(centringDrags({ x: 0, y: 300, width: 200, height: 900 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
      // Its bottom shows at y 400, so the content scrolls 100 the other way.
      expect(centringDrags({ x: 0, y: -500, width: 200, height: 900 }, list, 'points')).toEqual([{ x: 100, y: 200, dx: 0, dy: 100 }]);
      // It already fills the container.
      expect(centringDrags({ x: 0, y: 0, width: 200, height: 900 }, list, 'points')).toEqual([]);
    });

    it('never scrolls more than the container in one move', () => {
      expect(centringDrags({ x: 0, y: 1400, width: 200, height: 40 }, list, 'points')).toEqual([
        { x: 100, y: 400, dx: 0, dy: -200 },
        { x: 100, y: 400, dx: 0, dy: -200 },
      ]);
    });

    it('sends nothing for a move shorter than the touch slop, in iOS points, Android dp, or Android pixels', () => {
      // A node taller than its container, its top 15 points below the container's.
      expect(centringDrags({ x: 0, y: 115, width: 200, height: 420 }, list, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 116, width: 200, height: 420 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -16 }]);
      expect(centringDrags({ x: 0, y: 111, width: 200, height: 420 }, list, 'dp')).toEqual([]);
      expect(centringDrags({ x: 0, y: 112, width: 200, height: 420 }, list, 'dp')).toEqual([{ x: 100, y: 400, dx: 0, dy: -12 }]);
      expect(centringDrags({ x: 0, y: 131, width: 200, height: 420 }, list, 'px')).toEqual([]);
      expect(centringDrags({ x: 0, y: 132, width: 200, height: 420 }, list, 'px')).toEqual([{ x: 100, y: 400, dx: 0, dy: -32 }]);
    });
  });

  it('constrains labels to safe filenames', () => {
    expect(sanitizeFilename('after checkout/1')).toBe('after_checkout_1');
    expect(sanitizeFilename('')).toBe('artifact');
    expect(sanitizeFilename('..')).toBe('artifact');
    expect(sanitizeFilename('x'.repeat(100))).toHaveLength(64);
  });

  it.each(['press', 'type'] as const)('preserves the acknowledgement allowance for %s at the SDK boundary', async (command) => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'e2e-input-ack-'));
    let delivered = 0;
    const client = createAgentDeviceClient({ session: 'input-ack', stateDir }, {
      transport: async (request) => {
        delivered += 1;
        await new Promise((resolve) => setTimeout(resolve, 180));
        return request.command === 'type'
          ? { ok: false, error: { code: 'UNSUPPORTED_OPERATION', message: 'Typing is unavailable' } }
          : { ok: true, data: {} };
      },
    });
    const budget = new InputBudget(command, 100, (pending) => pending, new AbortController().signal);
    try {
      if (command === 'press') {
        await expect(budget.press(client, { x: 20, y: 20 })).resolves.toBeDefined();
      } else {
        await expect(budget.send((signal) => client.interactions.type({ text: 'hello', signal }))).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION', message: 'Typing is unavailable' });
      }
      expect(delivered).toBe(1);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('keeps caller cancellation on later inputs from the same operation', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'e2e-input-operation-cancel-'));
    const controller = new AbortController();
    let release!: () => void;
    let markStarted!: () => void;
    let markFinished!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const finished = new Promise<void>((resolve) => { markFinished = resolve; });
    let requests = 0;
    let delivered = 0;
    const client = createAgentDeviceClient({ session: 'operation-cancel', stateDir }, {
      transport: async (_request, context) => {
        requests += 1;
        if (requests === 2) {
          markStarted();
          await held;
        }
        if (context?.signal?.aborted !== true) delivered += 1;
        if (requests === 2) markFinished();
        return { ok: true, data: {} };
      },
    });
    const budget = new InputBudget('tap', 30000, (pending) => pending, controller.signal);
    try {
      await budget.press(client, { x: 20, y: 20 });
      const second = budget.press(client, { x: 30, y: 30 });
      const canceled = expect(second).rejects.toMatchObject({ details: { reason: 'request_canceled' } });
      await started;
      controller.abort();
      await canceled;
      release();
      await finished;
      expect(delivered).toBe(1);
    } finally {
      release();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
