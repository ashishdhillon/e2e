/** Zero-turn replay: typed dispatch, relocation backoff, divergence. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { replayTrace, verifyEndState, type ReplayHost } from '@e2e-dev/core/lib/agent/replay';
import { deltaMismatch } from '@e2e-dev/core/lib/cache/anchors';
import type { RecordedAction, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import type { JsonValue } from '@e2e-dev/core/lib/types';
import { email, makeHost, screen, trace, upgrade, VIEWPORT, type TestHost } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

const tapUpgrade: RecordedAction = {
  name: 'tap',
  summary: 'tap button "Upgrade"',
  target: { role: 'button', name: 'Upgrade' },
};

const typeEmail: RecordedAction = { name: 'type', summary: 'type "x"', target: { role: 'textbox', name: 'Email' }, value: 'x' };

describe('verifyEndState', () => {
  const saved: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'status', name: 'Marker', text: 'saved' };
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const verifyAnchors = (host: ReplayHost, endAnchors: readonly TraceTargetDescriptor[], waitMs?: number) =>
    verifyEndState(host, (live) => deltaMismatch({ endAnchors }, live.nodes, new Map()) === undefined, waitMs === undefined ? {} : { waitMs });

  /** A host with `remainingMs` on the step clock whose screen shows the saved marker from `afterMs` on. */
  const savedAfter = (afterMs: number, remainingMs: number): TestHost => {
    const from = Date.now() + afterMs;
    const host = makeHost({ remainingMs });
    host.capture = async () => screen(Date.now() >= from ? [upgrade, saved] : [upgrade]);
    return host;
  };

  it('passes immediately when anchors hold (including ambiguous matches) and returns false when budget leaves no room to retry', async () => {
    const twin: SemanticNode = { ...saved, ref: { id: 'm2', revision: 'r1' } };
    await expect(verifyAnchors(makeHost({ nodes: [upgrade, saved, twin] }), [savedAnchor, { role: 'button', name: 'Upgrade' }])).resolves.toBe(true);
    await expect(verifyAnchors(makeHost({ nodes: [upgrade, email], remainingMs: 50 }), [{ role: 'button', name: 'Upgrade' }, savedAnchor])).resolves.toBe(false);
  });

  it('returns false on observation errors and rethrows runtime hard stops', async () => {
    const failing = makeHost({});
    failing.capture = async () => { throw new Error('no surface to observe'); };
    await expect(verifyAnchors(failing, [savedAnchor])).resolves.toBe(false);

    const timedOut = makeHost({});
    timedOut.capture = async () => { throw new AgentError('STEP_TIMEOUT', 'out of time'); };
    await expect(verifyAnchors(timedOut, [savedAnchor])).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
  });

  it('waits out a slow effect during settling backoff before giving up', async () => {
    let shown = false;
    const host = makeHost({});
    host.capture = async () => {
      host.observations += 1;
      const list = host.observations >= 3 ? [upgrade, saved] : [upgrade];
      shown = host.observations >= 3;
      return screen(list);
    };
    await expect(verifyAnchors(host, [savedAnchor])).resolves.toBe(true);
    expect(shown).toBe(true);
  });

  it('waits past the settling backoff up to waitMs while keeping the step clock reserve', async () => {
    const startedMs = Date.now();
    await expect(verifyAnchors(savedAfter(20_000, 120_000), [savedAnchor], 30_000)).resolves.toBe(true);
    expect(Date.now() - startedMs).toBe(20_000);
    await expect(verifyAnchors(savedAfter(20_000, 25_000), [savedAnchor], 30_000)).resolves.toBe(false);
  });

  it('gives up the long end wait when waitMs expires, or immediately when the surface turns to pixels', async () => {
    const startedMs = Date.now();
    await expect(verifyAnchors(savedAfter(Infinity, 120_000), [savedAnchor], 30_000)).resolves.toBe(false);
    expect(Date.now() - startedMs).toBe(30_000);
    const pixelsFrom = Date.now() + 16_000;
    const blind = makeHost({ remainingMs: 120_000 });
    blind.capture = async () => (Date.now() >= pixelsFrom ? { kind: 'pixels', viewport: VIEWPORT } : screen([upgrade]));
    await expect(verifyEndState(blind, () => Date.now() >= pixelsFrom, { waitMs: 30_000 })).resolves.toBe(false);
    expect(Date.now()).toBe(pixelsFrom);
  });
});

describe('replayTrace', () => {
  it('looks at the screen before a free action that follows another one only while the caller asks', async () => {
    const free = trace([
      { name: 'navigate', summary: 'navigate to "/newsletter"', url: '/newsletter' },
      { name: 'typeText', summary: 'type "a@b.c" into the focused field', value: 'a@b.c', replace: false },
      { name: 'pressKey', summary: 'press "Enter" on the focused field', key: 'Enter' },
    ]);
    const asking = makeHost({});
    let asked = 0;
    await replayTrace(asking, free, { looksBeforeFree: () => (asked += 1) === 1 });
    expect(asking.calls).toEqual(['navigate', 'typeText', 'pressKey']);
    expect(asking.looks).toHaveLength(1);
    expect(asked).toBe(2);
    const silent = makeHost({});
    await replayTrace(silent, free);
    expect(silent.looks).toEqual([]);
  });

  it('reads the start capture for the first look instead of observing the same screen again', async () => {
    const host = makeHost({});
    const outcome = await replayTrace(host, trace([tapUpgrade]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['tap']);
    expect(host.observations).toBe(0);
  });

  it("settles each look as far as the previous action's policy asks: held still after a tap, after the change after a fill", async () => {
    const host = makeHost({});
    const outcome = await replayTrace(
      host,
      trace([
        tapUpgrade,
        typeEmail,
        tapUpgrade,
        { name: 'typeText', summary: 'type "y"', value: 'y', replace: false },
        tapUpgrade,
        { name: 'typeSecret', summary: 'fill secret', target: { role: 'textbox', name: 'Email' }, secret: 'password' },
        tapUpgrade,
        { name: 'select', summary: 'select "Pro"', target: { role: 'textbox', name: 'Email' }, value: 'Pro' },
        tapUpgrade,
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 9 });
    expect(host.looks).toEqual([
      'held-still',
      'held-still',
      'after-change',
      'after-change',
      'held-still',
      'held-still',
      'held-still',
      'held-still',
    ]);
  });

  it('takes one look per repeat of a folded scroll on a list', async () => {
    const list: SemanticNode = { ref: { id: 'g1', revision: 'r1' }, role: 'group', name: 'Rows 1 to 12', rect: { x: 0, y: 0, width: 390, height: 300 } };
    const host = makeHost({ nodes: [list, email] });
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down x3', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 3, spans: 0.3 }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['scroll', 'scroll', 'scroll']);
    expect(host.observations).toBe(3);
    expect(host.looks).toEqual(['held-still', 'held-still', 'held-still']);
  });

  it('ends the prefix at a gap without executing it, preserving derived reasons when present', async () => {
    const host = makeHost({});
    const plain = await replayTrace(host, trace([tapUpgrade, { name: 'tool', summary: 'tool seed_cart' }, tapUpgrade]));
    expect(plain).toMatchObject({ completed: false, executed: 1, stopReason: 'gap' });
    expect(plain.derived).toBeUndefined();
    expect(host.calls).toEqual(['tap']);

    const derived = await replayTrace(
      makeHost({}),
      trace([tapUpgrade, { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' }, typeEmail]),
    );
    expect(derived).toMatchObject({ completed: false, executed: 1, stopReason: 'gap', derived: 'minted-token' });
  });

  describe('project tool calls', () => {
    const recordedCall = (tool: string, recorded: JsonValue): RecordedAction => ({
      name: 'callTool',
      summary: `tool ${tool}`,
      tool,
      input: {},
      outputDigest: canonicalDigest(recorded),
    });

    it("finds the next action's target on the screen as it is after a tool ran", async () => {
      const host: ReplayHost = { ...makeHost({ nodes: [] }), callTool: async () => ({ status: 'ok', output: { ok: true } }) };
      const outcome = await replayTrace(host, trace([recordedCall('read_inbox', { ok: true }), tapUpgrade]), { initial: screen([upgrade]) });
      expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'target-not-found' });
    });

    it('hands the step back without running a tool when the screen before it cannot be read or loses semantics', async () => {
      const failing: ReplayHost = {
        ...makeHost({}),
        settle: async () => { throw new Error('no surface'); },
        callTool: async () => ({ status: 'ok', output: { ok: true } }),
      };
      expect(await replayTrace(failing, trace([tapUpgrade, recordedCall('read_inbox', { ok: true })]))).toMatchObject({ executed: 1, stopReason: 'action-failed' });

      let eligible = true;
      const calls: string[] = [];
      const losing: ReplayHost = {
        ...makeHost({}),
        get traceEligible() { return eligible; },
        settle: async () => { eligible = false; },
        callTool: async () => {
          calls.push('read_inbox');
          return { status: 'ok', output: { ok: true } };
        },
      };
      expect(await replayTrace(losing, trace([tapUpgrade, recordedCall('read_inbox', { ok: true })]))).toMatchObject({ executed: 1, stopReason: 'action-failed' });
      expect(calls).toEqual([]);
    });

    it('runs a tool only once the screen the action before it changed has settled', async () => {
      const base = makeHost({});
      let looksAtTap = 0;
      const host: ReplayHost = {
        ...base,
        actions: { ...base.actions, tap: async () => { looksAtTap = base.looks.length; } },
        callTool: async () => ({ status: 'ok', output: { mailed: base.looks.length > looksAtTap } }),
      };
      const outcome = await replayTrace(host, trace([tapUpgrade, recordedCall('read_inbox', { mailed: true })]));
      expect(outcome).toMatchObject({ completed: true, executed: 2 });
    });
  });

  it('hands off with action-failed when the look before the second action throws, leaving the first action done', async () => {
    const host = makeHost({});
    host.capture = async () => { throw new Error('the surface went away'); };
    const outcome = await replayTrace(host, trace([tapUpgrade, typeEmail]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });
    expect(outcome.summaries).toEqual(['tap button "Upgrade"']);
    expect(host.calls).toEqual(['tap']);
    expect(host.looks).toEqual(['held-still']);
  });

  it('replays every node verb through its own grammar call, with the recorded state, files, and 1-based tabs', async () => {
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    const target = { role: 'button', name: 'Upgrade' };
    const outcome = await replayTrace(
      host,
      trace([
        { name: 'hover', summary: 'hover', target },
        { name: 'doubleTap', summary: 'double', target },
        { name: 'longPress', summary: 'long', target },
        { name: 'secondaryTap', summary: 'secondary', target },
        { name: 'scrollTo', summary: 'scroll to', target },
        { name: 'check', summary: 'uncheck', target, checked: false },
        { name: 'upload', summary: 'upload', target, paths: ['fixtures/a.txt'] },
        { name: 'back', summary: 'back' },
        { name: 'resize', summary: 'resize', size: { width: 390, height: 844 } },
        { name: 'switchTab', summary: 'switch to tab 2', tab: 1 },
        { name: 'closeTab', summary: 'close tab 2', tab: 1 },
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 11, total: 11 });
    expect(host.calls).toEqual(['hover', 'doubleTap', 'longPress', 'secondaryTap', 'scrollTo', 'check', 'upload', 'back', 'resize', 'switchTab', 'closeTab']);
    expect(details[5]).toEqual({ t: { id: 'n1' }, checked: false });
    expect(details[6]).toEqual({ t: { id: 'n1' }, paths: ['fixtures/a.txt'] });
    expect(details[8]).toEqual({ width: 390, height: 844 });
    // Trace stores 0-based tab indices; grammar expects 1-based.
    expect(details[9]).toBe(2);
    expect(details[10]).toBe(2);
  });

  it('re-finds both ends of a drag on one screen before dragging, and hands off when either end is missing', async () => {
    const dragAction: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'button', name: 'Upgrade' }, destination: { role: 'textbox', name: 'Email' } };
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    expect(await replayTrace(host, trace([dragAction]))).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['drag']);
    expect(details[0]).toEqual({ source: { id: 'n1' }, destination: { id: 'n2' } });

    const missingDest = makeHost({ nodes: [upgrade] });
    expect(await replayTrace(missingDest, trace([dragAction]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(missingDest.calls).toEqual([]);
  });

  it('diverges with target-not-found after the 15s relocation backoff when relocation never matches', async () => {
    const host = makeHost({ nodes: [email] });
    const outcome = await replayTrace(host, trace([tapUpgrade]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.observations).toBe(33);
  });

  it('keeps looking while a positioned target is ambiguous, and diverges at once on ambiguity without a recorded position', async () => {
    const unnamed = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'textbox' });
    const row = (fields: SemanticNode[]): SemanticNode[] => [{ ref: { id: 'row', revision: 'r1' }, role: 'listitem', name: 'Shipping', children: fields }, ...fields];
    const positioned = makeHost({ nodes: row([unnamed('a')]) });
    let captures = 0;
    positioned.capture = async () => {
      captures += 1;
      return screen(captures < 3 ? row([unnamed('a')]) : row([unnamed('a'), unnamed('b')]));
    };
    const ok = await replayTrace(positioned, trace([{ name: 'type', summary: 'type "x" into textbox in "Shipping" (2 of 2)', target: { role: 'textbox', within: 'Shipping', position: { index: 1, of: 2 } }, value: 'x' }]));
    expect(ok).toMatchObject({ completed: true, executed: 1 });
    expect(positioned.calls).toEqual(['type']);
    expect(positioned.looks).toEqual(['held-still', 'raw', 'raw']);

    const twin: SemanticNode = { ref: { id: 'n9', revision: 'r1' }, role: 'button', name: 'Upgrade' };
    const unpositioned = makeHost({ nodes: [upgrade, twin, email] });
    expect(await replayTrace(unpositioned, trace([tapUpgrade]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(unpositioned.calls).toEqual([]);
    expect(unpositioned.observations).toBeLessThan(3);
  });

  it('relocates by semantic identity when a recorded test id churned', async () => {
    const churned: SemanticNode = { ref: { id: 'n5', revision: 'r1' }, role: 'button', name: 'Activate plan', testId: 'toggle-zz9-r4-0' };
    const host = makeHost({ nodes: [churned, email] });
    const outcome = await replayTrace(
      host,
      trace([{ name: 'tap', summary: 'tap button "Activate plan"', target: { role: 'button', name: 'Activate plan', testId: 'toggle-aa1-r0-0' } }]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['tap']);
  });

  it('classifies action errors into action-failed, action-uncertain, and rethrown runtime hard stops', async () => {
    const navThenTap = trace([{ name: 'navigate', summary: 'navigate', url: '/' }, tapUpgrade]);

    const failed = makeHost({
      onAction: (name) => {
        if (name === 'tap') throw new AgentError('ACTION_FAILED', 'element detached');
      },
    });
    expect(await replayTrace(failed, navThenTap)).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });

    const uncertain = makeHost({
      onAction: (name) => {
        if (name === 'tap') {
          const cause = Object.assign(new Error('input may have reached the app'), { code: 'ACTION_MAY_HAVE_COMMITTED' });
          throw new Error('action failed', { cause });
        }
      },
    });
    expect(await replayTrace(uncertain, navThenTap)).toMatchObject({
      completed: false,
      executed: 1,
      stopReason: 'action-uncertain',
      uncertainAction: 'tap button "Upgrade"',
    });

    const hardStop = makeHost({
      onAction: () => { throw new AgentError('STEP_BUDGET_EXHAUSTED', 'out of actions'); },
    });
    await expect(replayTrace(hardStop, trace([tapUpgrade]))).rejects.toMatchObject({ code: 'STEP_BUDGET_EXHAUSTED' });
  });
});

describe('replayTrace: the recorded control is gone and a twin is left', () => {
  const setUp = (id: string, rect?: SemanticNode['rect'], testId?: string): SemanticNode => ({
    ref: { id, revision: 'r1' },
    role: 'button',
    name: 'Set up',
    ...(rect === undefined ? {} : { rect }),
    ...(testId === undefined ? {} : { testId }),
  });
  const placed = { role: 'button', name: 'Set up', position: { index: 0, of: 2 } };
  const flagged = { role: 'button', name: 'Set up', testId: 'setup-primary', twinsWithoutTestId: true as const };

  it('hands off a point tap the twin sits under, while still tapping an unnamed look-alike under the point', async () => {
    const pin: RecordedAction = { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    for (const [target, twin] of [
      [placed, setUp('b', { x: 200, y: 0, width: 200, height: 200 })],
      [flagged, setUp('b', { x: 200, y: 0, width: 200, height: 200 }, 'setup-secondary')],
    ] as const) {
      const host = makeHost({ nodes: [twin] });
      expect(await replayTrace(host, trace([{ ...pin, within: { target, fx: 0.5, fy: 0.3 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(host.calls).toEqual([]);
    }

    const icon: SemanticNode = { ref: { id: 'i2', revision: 'r1' }, role: 'button', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const group: SemanticNode[] = [{ ref: { id: 'g', revision: 'r1' }, role: 'group', name: 'Tools', children: [icon] }, icon];
    const points: unknown[] = [];
    const unnamedHost = makeHost({ nodes: group, onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const unnamedTarget = { role: 'button', within: 'Tools', position: { index: 0, of: 2 } };
    expect(await replayTrace(unnamedHost, trace([{ ...pin, within: { target: unnamedTarget, fx: 0.5, fy: 0.3 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
  });

  it('hands off a main-list scroll when one twin is left, but still falls back to viewport scroll on ordinary ambiguity', async () => {
    const list: SemanticNode = { ref: { id: 'l2', revision: 'r1' }, role: 'list', name: 'Ledger', rect: { x: 0, y: 0, width: 1280, height: 500 } };
    const twinHost = makeHost({ nodes: [list] });
    expect(await replayTrace(twinHost, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target: { role: 'list', name: 'Ledger', position: { index: 0, of: 2 } }, spans: 0.6 }]))).toMatchObject({
      completed: false,
      executed: 0,
      stopReason: 'target-ambiguous',
    });
    expect(twinHost.calls).toEqual([]);

    const lists: SemanticNode[] = [
      { ref: { id: 'l1', revision: 'r1' }, role: 'list', name: 'Results', rect: { x: 0, y: 0, width: 1280, height: 600 } },
      { ref: { id: 'l2', revision: 'r1' }, role: 'list', name: 'Results', rect: { x: 0, y: 600, width: 1280, height: 100 } },
    ];
    const targets: unknown[] = [];
    const fallbackHost = makeHost({ nodes: lists, onAction: (name, detail) => void (name === 'scroll' && targets.push(detail)) });
    expect(await replayTrace(fallbackHost, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target: { role: 'list', name: 'Results' }, spans: 0.8 }]))).toMatchObject({ completed: true, executed: 1 });
    expect(targets).toEqual([{ direction: 'down', t: undefined }]);
  });

  it('waits for the count when one of two recorded twins without test ids is left, and hands off if it stays alone', async () => {
    for (const index of [0, 1]) {
      const taps: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('a')] : [setUp('a'), setUp('b')]);
      };
      expect(await replayTrace(host, trace([{ name: 'tap', summary: 'tap button "Set up"', target: { ...placed, position: { index, of: 2 } } }])), `index ${index}`).toMatchObject({ completed: true, executed: 1 });
      expect(taps, `index ${index}`).toEqual([{ id: index === 0 ? 'a' : 'b' }]);
    }

    const alone = makeHost({ nodes: [setUp('a')] });
    expect(await replayTrace(alone, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(alone.calls).toEqual([]);
    expect(alone.observations).toBe(33);

    // A twin that renders ahead of the recorded button takes its recorded order index.
    const taps: unknown[] = [];
    const ahead = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    let captures = 0;
    ahead.capture = async () => {
      captures += 1;
      return screen(captures < 2 ? [setUp('a')] : [setUp('b'), setUp('a')]);
    };
    expect(await replayTrace(ahead, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'b' }]);
  });

  it('keeps a drag end refused while waiting for the test id even when a second look-alike appears', async () => {
    for (const end of ['source', 'destination'] as const) {
      const drops: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        const twins = [setUp('b', undefined, 'setup-secondary'), ...(captures < 2 ? [] : [setUp('c', undefined, 'setup-tertiary')])];
        return screen([...twins, ...(captures < 3 ? [] : [setUp('a', undefined, 'setup-primary')]), email]);
      };
      const other = { role: 'textbox', name: 'Email' };
      const drag: RecordedAction = end === 'source'
        ? { name: 'drag', summary: 'drag', target: flagged, destination: other }
        : { name: 'drag', summary: 'drag', target: other, destination: flagged };
      expect(await replayTrace(host, trace([drag])), end).toMatchObject({ completed: true, executed: 1 });
      expect(drops, end).toEqual([end === 'source' ? { source: { id: 'a' }, destination: { id: 'n2' } } : { source: { id: 'n2' }, destination: { id: 'a' } }]);
    }
  });

  it('waits for a drag source still loading, whatever the destination shows on that look', async () => {
    const done = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'button', name: 'Done' });
    const handle: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'button', name: 'Handle' };
    const drops: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      return screen(captures < 2 ? [done('old'), done('new')] : [handle, done('new')]);
    };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'button', name: 'Handle' }, destination: { role: 'button', name: 'Done' } };
    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'h' }, destination: { id: 'new' } }]);
  });

  it('stops a drag with target-ambiguous while an end refused as a twin is still missing, and with target-not-found once it is back', async () => {
    const other = { role: 'textbox', name: 'Email' };
    for (const end of ['source', 'destination'] as const) {
      const drag: RecordedAction = end === 'source'
        ? { name: 'drag', summary: 'drag', target: flagged, destination: other }
        : { name: 'drag', summary: 'drag', target: other, destination: flagged };
      const empty = makeHost({});
      let captures = 0;
      empty.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('b', undefined, 'setup-secondary'), email] : []);
      };
      expect(await replayTrace(empty, trace([drag])), end).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(empty.calls, end).toEqual([]);

      const back = makeHost({});
      let looks = 0;
      back.capture = async () => {
        looks += 1;
        return screen(looks < 2 ? [setUp('b', undefined, 'setup-secondary'), email] : [setUp('a', undefined, 'setup-primary')]);
      };
      expect(await replayTrace(back, trace([drag])), end).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(back.calls, end).toEqual([]);
    }
  });

  it('holds either drag end to its test id once a look found it, waiting through look-alikes until it returns or times out', async () => {
    const primary = { role: 'button', name: 'Set up', testId: 'setup-primary' };
    const other = { role: 'textbox', name: 'Email' };
    const lookAlikes = [setUp('b'), setUp('c')];

    for (const end of ['source', 'destination'] as const) {
      const drag: RecordedAction = end === 'source'
        ? { name: 'drag', summary: 'drag', target: primary, destination: other }
        : { name: 'drag', summary: 'drag', target: other, destination: primary };

      const gone = makeHost({});
      gone.capture = async () => screen(gone.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [...lookAlikes, email]);
      expect(await replayTrace(gone, trace([drag])), `${end} gone`).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(gone.calls).toEqual([]);
      expect(gone.looks.length).toBeGreaterThan(3);

      const drops: unknown[] = [];
      const back = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
      back.capture = async () =>
        screen(back.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : back.looks.length === 2 ? [...lookAlikes, email] : [...lookAlikes, setUp('a', undefined, 'setup-primary'), email]);
      expect(await replayTrace(back, trace([drag])), `${end} back`).toMatchObject({ completed: true, executed: 1 });
      expect(drops, `${end} back`).toEqual([end === 'source' ? { source: { id: 'a' }, destination: { id: 'n2' } } : { source: { id: 'n2' }, destination: { id: 'a' } }]);
    }
  });

  it('holds a positioned tap or drag source to the test id a look showed among too few controls', async () => {
    const target = { role: 'button', name: 'Set up', testId: 'setup-primary', position: { index: 0, of: 2 } };
    const tapHost = makeHost({});
    tapHost.capture = async () => screen(tapHost.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [setUp('b'), setUp('c')]);
    expect(await replayTrace(tapHost, trace([{ name: 'tap', summary: 'tap button "Set up"', target }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(tapHost.calls).toEqual([]);
    expect(tapHost.looks.length).toBeGreaterThan(2);

    const dragHost = makeHost({});
    dragHost.capture = async () => screen(dragHost.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [setUp('b'), setUp('c'), email]);
    expect(await replayTrace(dragHost, trace([{ name: 'drag', summary: 'drag', target, destination: { role: 'textbox', name: 'Email' } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(dragHost.calls).toEqual([]);
    expect(dragHost.looks.length).toBeGreaterThan(2);
  });

  it('upgrades a nameless drag source from its semantic tier to its strict test-id tier once seen', async () => {
    // The strict tier ignores text while the semantic tier compares it, so neither tier contains the other.
    const source = { role: 'button', testId: 'card', text: 'Ready' };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: source, destination: { role: 'textbox', name: 'Email' } };
    const card = (id: string, text: string, testId?: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'button', text, ...(testId === undefined ? {} : { testId }) });

    const ambiguous = makeHost({});
    ambiguous.capture = async () =>
      screen(ambiguous.looks.length === 1 ? [card('other', 'Ready')] : ambiguous.looks.length === 2 ? [card('a', 'Loading', 'card'), card('b', 'Loading', 'card')] : [card('other', 'Ready'), email]);
    expect(await replayTrace(ambiguous, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(ambiguous.calls).toEqual([]);

    const drops: unknown[] = [];
    const found = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    found.capture = async () => screen(found.looks.length === 1 ? [card('other', 'Ready')] : [card('a', 'Loading', 'card'), email]);
    expect(await replayTrace(found, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('hands off immediately when two twins of a test-id target are on screen, and waits across an empty look after one twin', async () => {
    const twoTwins = makeHost({ nodes: [setUp('b', undefined, 'setup-secondary'), setUp('c', undefined, 'setup-tertiary')] });
    expect(await replayTrace(twoTwins, trace([{ name: 'tap', summary: 'tap button "Set up"', target: flagged }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(twoTwins.calls).toEqual([]);
    expect(twoTwins.observations).toBeLessThan(3);

    const taps: unknown[] = [];
    const returning = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    let captures = 0;
    returning.capture = async () => {
      captures += 1;
      if (captures === 1) return screen([setUp('b', undefined, 'setup-secondary')]);
      if (captures === 2) return screen([]);
      return screen([setUp('b', undefined, 'setup-secondary'), setUp('a', undefined, 'setup-primary')]);
    };
    expect(await replayTrace(returning, trace([{ name: 'tap', summary: 'tap button "Set up"', target: flagged }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'a' }]);
  });

  it('waits for the count when one is left of two controls that shared the recorded test id, for a tap and a drag', async () => {
    const shared = { role: 'button', name: 'Set up', testId: 'setup', position: { index: 0, of: 2 }, twinsWithoutTestId: true as const };
    const sequence = (host: ReturnType<typeof makeHost>) => {
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('a', undefined, 'setup'), email] : [setUp('a', undefined, 'setup'), setUp('b', undefined, 'setup'), email]);
      };
    };
    const taps: unknown[] = [];
    const tapHost = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    sequence(tapHost);
    expect(await replayTrace(tapHost, trace([{ name: 'tap', summary: 'tap button "Set up" (1 of 2)', target: shared }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'a' }]);

    const drops: unknown[] = [];
    const dragHost = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    sequence(dragHost);
    expect(await replayTrace(dragHost, trace([{ name: 'drag', summary: 'drag', target: shared, destination: { role: 'textbox', name: 'Email' } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('keeps a twin refusal active while looking for the test id across point taps and list scrolls', async () => {
    const pin: RecordedAction = { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    const pointHost = makeHost({});
    let pointLooks = 0;
    pointHost.capture = async () => {
      pointLooks += 1;
      const left = setUp('b', { x: 0, y: 0, width: 200, height: 200 }, 'setup-secondary');
      return screen(pointLooks < 2 ? [left] : [left, setUp('c', { x: 200, y: 0, width: 200, height: 200 }, 'setup-tertiary')]);
    };
    expect(await replayTrace(pointHost, trace([{ ...pin, within: { target: flagged, fx: 0.5, fy: 0.3 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(pointHost.calls).toEqual([]);

    const ledger = { role: 'list', name: 'Ledger', testId: 'ledger-main', twinsWithoutTestId: true as const };
    const list = (id: string, testId: string, y: number, height: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'list', name: 'Ledger', testId, rect: { x: 0, y, width: 1280, height } });
    for (const nextLook of ['another list appears', 'the twin disappears'] as const) {
      const scrollHost = makeHost({});
      let captures = 0;
      scrollHost.capture = async () => {
        captures += 1;
        const twin = list('l2', 'ledger-side', 0, 600);
        if (captures === 1) return screen([twin]);
        return screen(nextLook === 'the twin disappears' ? [] : [twin, list('l3', 'ledger-mini', 600, 100)]);
      };
      expect(await replayTrace(scrollHost, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target: ledger, spans: 0.8 }])), nextLook).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(scrollHost.calls, nextLook).toEqual([]);
    }
  });
});
