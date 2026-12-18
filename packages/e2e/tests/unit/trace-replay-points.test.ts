/** Zero-turn replay of actions recorded at a bare point: taps, hovers, scrolls, and drags. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replayTrace } from '@e2e-dev/core/lib/agent/replay';
import type { RecordedAction, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { email, makeHost, screen, trace, VIEWPORT } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('replayTrace: bare-point taps and hovers', () => {
  const pin: RecordedAction = {
    name: 'tapAt',
    summary: 'tap the point (300, 60)',
    point: { x: 300, y: 60 },
    viewport: VIEWPORT,
  };

  it('replays a bare point on a matching viewport (tapAt and hoverAt) and hands off viewport-changed on resize', async () => {
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void ((name === 'tapAt' || name === 'hoverAt') && points.push([name, detail])) });
    expect(await replayTrace(host, trace([pin, { ...pin, name: 'hoverAt', summary: 'hover (300, 60)' }]))).toMatchObject({ completed: true, executed: 2 });
    expect(points).toEqual([['tapAt', { x: 300, y: 60 }], ['hoverAt', { x: 300, y: 60 }]]);

    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([pin]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(resized.calls).toEqual([]);
  });

  it('follows the node the point was placed in, and hands off when it is gone or has no box', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const points: unknown[] = [];
    const host = makeHost({ nodes: [map, email], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.75, fy: 0.3 };
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 400, y: 260 }]);

    const missingCases: SemanticNode[][] = [[email], [{ ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' }]];
    for (const nodes of missingCases) {
      const missing = makeHost({ nodes });
      expect(await replayTrace(missing, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(missing.calls).toEqual([]);
    }
  });

  it('waits while a target node is hidden, then taps when shown or hands off if it stays hidden', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const shown: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const covered: SemanticNode = { ...shown, rect: { x: 600, y: 0, width: 200, height: 200 }, states: { hidden: true } };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    host.capture = async () => screen(host.looks.length < 3 ? [covered] : [shown]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const stuck = makeHost({ nodes: [covered] });
    expect(await replayTrace(stuck, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(stuck.calls).toEqual([]);
    expect(stuck.looks.length).toBeGreaterThan(2);
  });

  it('waits for an offscreen node, allows a straddling node, and rejects nodes past any viewport edge or after resize', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const map = (x: number, y = 0): SemanticNode => ({ ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y, width: 200, height: 200 } });
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    host.capture = async () => screen([map(host.looks.length < 3 ? 1300 : 200)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const straddling = makeHost({ nodes: [map(1150)], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    expect(await replayTrace(straddling, trace([{ ...pin, within: { ...within, fx: 0.9 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }, { x: 1330, y: 100 }]);

    for (const [x, y, viewport] of [
      [1300, 0, VIEWPORT],
      [-300, 0, VIEWPORT],
      [0, -300, VIEWPORT],
      [0, 800, VIEWPORT],
      [500, 0, { width: 390, height: 844 }],
    ] as const) {
      const away = makeHost({ nodes: [map(x, y)], viewport });
      expect(await replayTrace(away, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(away.calls).toEqual([]);
    }
  });

  it('waits when pixel rounding would land outside the box, and accepts fx=1 when the rounded pixel stays inside', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.99, fy: 0.5 };
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    host.capture = async () => screen([{ ...map, rect: { x: 200, y: 0, width: host.looks.length === 1 ? 20 : 100, height: 100 } }]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 299, y: 50 }]);

    const roundedEdge: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200.015625, height: 100 } };
    const edgeHost = makeHost({ nodes: [roundedEdge] });
    expect(await replayTrace(edgeHost, trace([{ ...pin, point: { x: 400, y: 50 }, within: { target: { role: 'img', name: 'Map' }, fx: 1, fy: 0.5 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(edgeHost.calls).toContain('tapAt');
  });

  it('keeps waiting when a positioned target found hidden turns ambiguous, and stops immediately for an unpositioned one', async () => {
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 120 } });
    const positioned = makeHost({});
    positioned.capture = async () => screen(positioned.looks.length === 1
      ? [{ ...map('original', 200), states: { hidden: true } }, map('twin', 500)]
      : [map('new', 200), map('original', 800), map('twin', 500)]);
    const positionedAction = { ...pin, within: { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(positioned, trace([positionedAction]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(positioned.calls).not.toContain('tapAt');
    expect(positioned.looks.length).toBeGreaterThan(2);

    const boxless: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const unpositioned = makeHost({});
    unpositioned.capture = async () => screen(unpositioned.looks.length === 1 ? [boxless] : [boxless, map('other', 200)]);
    expect(await replayTrace(unpositioned, trace([{ ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(unpositioned.calls).not.toContain('tapAt');
  });

  it('keeps looking for a hidden test-id target beside twins without one even as more twins appear', async () => {
    const main: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', testId: 'map-main', rect: { x: 200, y: 0, width: 200, height: 120 } };
    const gone: SemanticNode = { ...main, states: { hidden: true } };
    const twin: SemanticNode = { ref: { id: 'twin', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 500, y: 0, width: 200, height: 120 } };
    const second: SemanticNode = { ...twin, ref: { id: 'second', revision: 'r1' }, rect: { x: 800, y: 0, width: 200, height: 120 } };
    const within = { target: { role: 'img', name: 'Map', testId: 'map-main', twinsWithoutTestId: true as const }, fx: 0.5, fy: 0.5 };
    const looks = [[gone, twin], [twin], [twin, second], [main, twin, second]];
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
    expect(host.looks).toHaveLength(looks.length);
  });

  describe('a target found by test id without a place, beside a same-named control without one', () => {
    const main: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', testId: 'map-main', rect: { x: 200, y: 0, width: 200, height: 120 } };
    const { rect: _rect, ...boxless } = main;
    const other: SemanticNode = { ref: { id: 'o', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 800, y: 0, width: 200, height: 120 } };
    const { rect: _otherRect, ...unboxedOther } = other;
    const within = { target: { role: 'img', name: 'Map', testId: 'map-main' }, fx: 0.5, fy: 0.5 };
    const play = async (looks: readonly (readonly SemanticNode[])[]) => {
      const points: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
      host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);
      return { outcome: await replayTrace(host, trace([{ ...pin, within }])), points, host };
    };

    it('holds to the test id once seen (even after an earlier look saw only the other control), and taps when it returns', async () => {
      const gone = await play([[boxless, other], [other]]);
      expect(gone.outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(gone.points).toEqual([]);
      expect(gone.host.looks.length).toBeGreaterThan(3);

      const upgraded = await play([[unboxedOther], [unboxedOther, boxless], [other]]);
      expect(upgraded.outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(upgraded.points).toEqual([]);
      expect(upgraded.host.looks.length).toBeGreaterThan(3);

      const second: SemanticNode = { ...other, ref: { id: 's', revision: 'r1' }, rect: { x: 500, y: 0, width: 200, height: 120 } };
      const recovered = await play([[boxless, other, second], [other, second], [main, other, second]]);
      expect(recovered.outcome).toMatchObject({ completed: true, executed: 1 });
      expect(recovered.points).toEqual([{ x: 300, y: 60 }]);
      expect(recovered.host.looks).toHaveLength(3);
    });

    it('still taps a same-named control when no look ever showed the test id beside it', async () => {
      const { outcome, points } = await play([[unboxedOther], [other]]);
      expect(outcome).toMatchObject({ completed: true, executed: 1 });
      expect(points).toEqual([{ x: 900, y: 60 }]);
    });
  });

  it('never places the point from an earlier look once the node turns up hidden', async () => {
    const within = { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 };
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 200 } });
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [map('a', 200), map('b', 500), map('c', 800)] : [{ ...map('a', 200), states: { hidden: true } }, map('b', 500)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
  });

  it('uses the recorded point to pick among look-alikes (ignoring hidden ones) and taps directly when nested', async () => {
    const left: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 0, y: 0, width: 200, height: 200 } };
    const right: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const hiddenTwin: SemanticNode = { ...right, ref: { id: 'h', revision: 'r1' }, states: { hidden: true } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const points: unknown[] = [];
    const pickHost = makeHost({ nodes: [left, right, hiddenTwin], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    expect(await replayTrace(pickHost, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const outer: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'group', name: 'Form', rect: { x: 0, y: 0, width: 400, height: 200 } };
    const inner: SemanticNode = { ref: { id: 'i', revision: 'r1' }, role: 'group', name: 'Form', rect: { x: 10, y: 10, width: 380, height: 180 } };
    const nestedHost = makeHost({ nodes: [outer, inner], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    expect(await replayTrace(nestedHost, trace([{ ...pin, within: { target: { role: 'group', name: 'Form' }, fx: 0.75, fy: 0.3 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }, { x: 300, y: 60 }]);
  });

  it('hands off immediately when look-alikes overlap, the placed pixel hits a sibling, the box is too narrow, the point misses, or viewport changed', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const map = (id: string, x: number, y: number, width: number, height: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y, width, height } });

    // Non-nested overlap under the recorded point.
    const overlapping = makeHost({ nodes: [map('a', 0, 0, 320, 200), map('b', 280, 0, 200, 200)] });
    expect(await replayTrace(overlapping, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(overlapping.calls).toEqual([]);

    // Placed pixel inside picked look-alike also falls inside a sibling (overlapping or nested inside).
    const siblingOverlap = makeHost({ nodes: [map('a', 120, 0, 280, 200), map('b', 240, 0, 200, 50)] });
    expect(await replayTrace(siblingOverlap, trace([{ ...pin, within: { ...within, fy: 0.1 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    const innerSibling = makeHost({ nodes: [map('a', 120, 0, 280, 200), map('b', 200, 80, 80, 40)] });
    expect(await replayTrace(innerSibling, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });

    // Picked look-alike is too narrow for the rounded pixel: stops on look 1 without waiting.
    const narrow = makeHost({});
    narrow.capture = async () => screen(narrow.looks.length > 1 ? [map('a', 170, 0, 100, 100), map('b', 400, 0, 200, 100)] : [map('a', 170, 0, 20, 100), map('b', 400, 0, 200, 100)]);
    expect(await replayTrace(narrow, trace([{ ...pin, point: { x: 185, y: 50 }, within: { ...within, fx: 0.99 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(narrow.looks).toHaveLength(1);

    // Point outside both boxes or viewport resized.
    const pair = [map('a', 0, 0, 200, 200), map('b', 200, 0, 200, 200)];
    expect(await replayTrace(makeHost({ nodes: pair }), trace([{ ...pin, point: { x: 600, y: 60 }, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(await replayTrace(makeHost({ nodes: pair, viewport: { width: 390, height: 844 } }), trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
  });

  it('pages scrollUntil on viewport, re-found list, or lost full-screen list, and hands off for a lost small list', async () => {
    const calls: unknown[] = [];
    const list: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'list', name: 'Ledger', rect: { x: 0, y: 0, width: 1280, height: 200 } };
    const host = makeHost({ nodes: [list], onAction: (name, detail) => void (name === 'scrollUntil' && calls.push(detail)) });
    expect(await replayTrace(host, trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down' }]))).toMatchObject({ completed: true, executed: 1 });
    expect(await replayTrace(host, trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.3 }]))).toMatchObject({ completed: true, executed: 1 });
    expect(calls).toEqual([
      { text: 'Row 333', direction: 'down', list: undefined },
      { text: 'Row 333', direction: 'down', list: { id: 'l' } },
    ]);
    expect(await replayTrace(makeHost({ nodes: [] }), trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.9 }]))).toMatchObject({ completed: true, executed: 1 });
    expect(await replayTrace(makeHost({ nodes: [] }), trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.3 }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
  });

  it('repeats folded viewport scrolls with settled looks between repeats, and falls back once for a lost full-screen list', async () => {
    const viewportHost = makeHost({});
    expect(await replayTrace(viewportHost, trace([{ name: 'scroll', summary: 'scroll down x4', direction: 'down', times: 4 }]))).toMatchObject({ completed: true, executed: 1 });
    expect(viewportHost.calls).toEqual(['scroll', 'scroll', 'scroll', 'scroll']);
    expect(viewportHost.looks).toEqual(['held-still', 'held-still', 'held-still']);

    const targets: unknown[] = [];
    const fallbackHost = makeHost({ nodes: [email], onAction: (name, detail) => void (name === 'scroll' && targets.push(detail)) });
    const startedMs = Date.now();
    expect(
      await replayTrace(
        fallbackHost,
        trace([{ name: 'scroll', summary: 'scroll down x4', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 4, spans: 0.92 }]),
      ),
    ).toMatchObject({ completed: true, executed: 1 });
    expect(targets).toEqual(Array.from({ length: 4 }, () => ({ direction: 'down', t: undefined })));
    expect(Date.now() - startedMs).toBe(15_000);
    expect(fallbackHost.looks).toEqual(['held-still', ...Array.from({ length: 32 }, () => 'raw'), 'held-still', 'held-still', 'held-still']);
  });

  it('reports completed repeats when a folded small-list scroll loses its list, and hands off when a small or unspanned region is missing', async () => {
    const list: SemanticNode = { ref: { id: 'g1', revision: 'r1' }, role: 'group', name: 'Rows 1 to 12', rect: { x: 0, y: 0, width: 390, height: 300 } };
    const partial = makeHost({ nodes: [list, email] });
    partial.capture = async () => {
      partial.observations += 1;
      return screen(partial.calls.includes('scroll') ? [email] : [list, email]);
    };
    const outcome = await replayTrace(partial, trace([{ name: 'scroll', summary: 'scroll down x3', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 3, spans: 0.3 }]));
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'target-not-found', summaries: ['scroll down x3 (1 of 3 repeats)'] });
    expect(partial.calls).toEqual(['scroll']);

    const carousel = { role: 'group', name: 'Recommended' };
    for (const action of [
      { name: 'scroll' as const, summary: 'scroll right', direction: 'right' as const, target: carousel, spans: 0.18 },
      { name: 'scroll' as const, summary: 'scroll right', direction: 'right' as const, target: carousel },
    ]) {
      const missing = makeHost({ nodes: [email] });
      expect(await replayTrace(missing, trace([action]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(missing.calls).toEqual([]);
    }
  });
});

describe('replayTrace: bare-point drags', () => {
  it('replays a bare-point drag as recorded on a matching viewport, and hands off viewport-changed on resize', async () => {
    const shape: RecordedAction = {
      name: 'dragAt',
      summary: 'drag from (100, 100) to (300, 100)',
      from: { point: { x: 100, y: 100 } },
      to: { point: { x: 300, y: 100 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    expect(await replayTrace(host, trace([shape]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 100, y: 100 }, to: { x: 300, y: 100 } }]);
    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([shape]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(resized.calls).toEqual([]);
  });

  it('places each end of a bare-point drag inside its live box, and hands off when either end is gone', async () => {
    const board: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Board', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const moved: RecordedAction = {
      name: 'dragAt',
      summary: 'drag on Board',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.25, fy: 0.25 } },
      to: { point: { x: 300, y: 150 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.75, fy: 0.75 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ nodes: [board, email], onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    expect(await replayTrace(host, trace([moved]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 200, y: 250 }, to: { x: 400, y: 350 } }]);

    const gone = makeHost({ nodes: [board, email] });
    expect(await replayTrace(gone, trace([{ ...moved, to: { point: { x: 300, y: 150 }, within: { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 } } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(gone.calls).not.toContain('dragAt');
  });

  it('replays a bare-point swipe keeping its relative path from its placed start', async () => {
    const row: SemanticNode = { ref: { id: 'r', revision: 'r1' }, role: 'button', name: 'Invoice 7', rect: { x: 0, y: 300, width: 400, height: 100 } };
    const swipe: RecordedAction = {
      name: 'swipeAt',
      summary: 'swipe Invoice 7',
      from: { point: { x: 300, y: 50 }, within: { target: { role: 'button', name: 'Invoice 7' }, fx: 0.75, fy: 0.5 } },
      to: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    const swipes: unknown[] = [];
    const host = makeHost({ nodes: [row, email], onAction: (name, detail) => void (name === 'swipeAt' && swipes.push(detail)) });
    expect(await replayTrace(host, trace([swipe]))).toMatchObject({ completed: true, executed: 1 });
    expect(swipes).toEqual([{ from: { x: 300, y: 350 }, to: { x: 100, y: 350 } }]);
    expect(host.calls).not.toContain('dragAt');

    expect(await replayTrace(makeHost({ nodes: [email] }), trace([swipe]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    const bare: RecordedAction = { ...swipe, from: { point: { x: 300, y: 50 } }, to: { point: { x: 100, y: 50 } } };
    expect(await replayTrace(makeHost({ viewport: { width: 390, height: 844 } }), trace([bare]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
  });

  it('places both drag ends on the same look when one end waits and the other moves', async () => {
    const card = (y: number): SemanticNode => ({ ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y, width: 200, height: 100 } });
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 400, y: 0, width: 200, height: 400 } };
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag Card to Done',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card' }, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 500, y: 200 }, within: { target: { role: 'region', name: 'Done' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    for (const waits of ['destination', 'source'] as const) {
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? (waits === 'destination' ? [card(0)] : [lane]) : [card(300), lane]);
      };
      expect(await replayTrace(host, trace([drag])), waits).toMatchObject({ completed: true, executed: 1 });
      expect(drags, waits).toEqual([{ from: { x: 100, y: 350 }, to: { x: 500, y: 200 } }]);
    }
  });

  it('uses the current observation when both drag points already identify a control', async () => {
    const node = (id: string, role: string, name: string, x: number): SemanticNode => ({
      ref: { id, revision: 'r1' }, role, name, rect: { x, y: 0, width: 150, height: 100 },
    });
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag Card to Done',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card' }, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 500, y: 50 }, within: { target: { role: 'region', name: 'Done', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    const card = node('card', 'button', 'Card', 25);
    const twin = node('twin', 'button', 'Card', 225);
    const lane = node('lane', 'region', 'Done', 425);
    const other = node('other', 'region', 'Done', 645);
    const extra = node('extra', 'region', 'Done', 865);
    host.capture = async () => host.looks.length === 1
      ? screen([card, twin, lane, other, extra])
      : screen([card, twin, other, extra]);

    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 100, y: 50 }, to: { x: 500, y: 50 } }]);
  });

  describe('a drag between points whose destination is late', () => {
    const card: SemanticNode = { ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y: 0, width: 200, height: 100 } };
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 450, y: 0, width: 200, height: 100 } };
    const as = (node: SemanticNode, id: string): SemanticNode => ({ ...node, ref: { id, revision: 'r1' } });
    const at = (node: SemanticNode, x: number): SemanticNode => ({ ...node, rect: { x, y: 0, width: 200, height: 100 } });
    const hidden = (node: SemanticNode): SemanticNode => ({ ...node, states: { hidden: true } });
    const withTestId = (node: SemanticNode, testId: string): SemanticNode => ({ ...node, testId });
    const twin = at(as(card, 'twin'), 220);
    const third = at(as(card, 'third'), 700);
    const moved = at(card, 25);
    const twinInPlace = as(card, 'twin');
    const firstOfTwo = { position: { index: 0, of: 2 } };
    const primary = { testId: 'card-primary' };

    interface WaitCase {
      readonly label: string;
      readonly source?: Pick<TraceTargetDescriptor, 'position' | 'testId' | 'twinsWithoutTestId'>;
      readonly destination?: Pick<TraceTargetDescriptor, 'testId' | 'twinsWithoutTestId'>;
      readonly looks: readonly (readonly SemanticNode[])[];
      readonly dragsFrom?: { readonly x: number; readonly y: number };
      readonly stops?: 'target-ambiguous' | 'target-not-found';
      readonly waitsOut?: true;
      readonly laterLook?: readonly SemanticNode[];
    }

    it.each<WaitCase>([
      {
        label: 'waits for the destination when the source point resolves same-named candidates',
        looks: [[card, twin], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'stops when same-named sources overlap at the recorded point',
        looks: [[card, at(twin, 25)]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source group shrinks while waiting for the destination',
        looks: [[card, twin], [twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source group grows while waiting for the destination',
        looks: [[card, twin], [card, twin, third]],
        stops: 'target-ambiguous',
      },
      {
        label: 'drags a positioned source once its group settles to the recorded count',
        source: firstOfTwo,
        looks: [[card, twin, third], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'keeps waiting for a positioned source when its destination is already visible',
        source: firstOfTwo,
        looks: [[card, twin, third, lane], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a positioned source to recover after being found hidden',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twin, third, lane], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'refuses a look-alike under the point while a positioned source found hidden stays ambiguous',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twinInPlace, third, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'stops when the dispatched pixel lands where a sibling look-alike overlaps the picked source',
        looks: [[card, twin], [at(card, 60), at(twin, 150), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops on the look a unique source gains a look-alike, before the destination loads',
        looks: [[card], [at(card, 700), twinInPlace]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a unique drop target gains a look-alike while the source loads',
        looks: [[hidden(card), lane], [card, at(lane, 900), as(lane, 'other')]],
        stops: 'target-ambiguous',
      },
      {
        label: 'keeps waiting for a unique source that leaves for a look while the destination loads',
        looks: [[card], [], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps waiting for a unique drop target that leaves for a look while the source loads',
        looks: [[hidden(card), lane], [hidden(card)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops when a twin stays listed but goes hidden',
        looks: [[card, twin], [moved, hidden(twin), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'drags the control under the recorded point when the source and its twin swap places',
        looks: [[card, twin], [at(as(card, 'twin'), 0), at(as(card, 'c'), 220), lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'uses a recovered test ID when the same source group remains',
        source: primary,
        looks: [[card, twin], [withTestId(moved, 'card-primary'), twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'stops when the source no longer shares the originally matched test ID',
        source: primary,
        looks: [
          [withTestId(card, 'card-primary'), withTestId(twin, 'card-primary')],
          [withTestId(moved, 'updated-card-id'), withTestId(twin, 'card-primary'), lane],
        ],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses a recovered test ID on a hidden source',
        source: primary,
        looks: [[card, twin], [card, twin, hidden(withTestId(third, 'card-primary')), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'waits for a hidden destination and a hidden source to become visible',
        looks: [[card, twin], [moved, twin, hidden(lane)], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a source that is listed but hidden',
        looks: [[hidden(at(card, 300)), lane], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a destination that lies outside the viewport',
        looks: [[card, at(lane, 1300)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps dragging the visible source when an offscreen twin unmounts',
        looks: [[card, twin, at(third, 1400)], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'refuses a twin under the source point after the original scrolls out of view',
        looks: [[card, twin], [at(card, 1300), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses the surviving drop target while the source gains a box',
        looks: [[hidden(card), lane, at(as(lane, 'other'), 750)], [card, at(as(lane, 'other'), 750)]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a hidden drop target gains a twin while the source is absent',
        looks: [[hidden(lane)], [hidden(lane), as(lane, 'other')]],
        laterLook: [card, as(lane, 'other')],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops without a drag when the destination stays outside the viewport',
        looks: [[card, twin, at(lane, 1300)]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'stops without a drag when the source stays hidden',
        looks: [[hidden(card), lane]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'stops when a hidden source gains a visible twin under the point',
        looks: [[hidden(card), lane], [hidden(card), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'keeps looking for a hidden source recorded by test ID after it leaves beside twins without one',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[hidden(withTestId(card, 'card-primary')), twin], [twin, lane], [twin, third, lane], [withTestId(card, 'card-primary'), twin, third, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'never drags from the twin under the point when that hidden source stays away',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[hidden(withTestId(card, 'card-primary')), twin], [twinInPlace, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'keeps looking for a source recorded by test ID found alone, after it leaves beside a twin without one',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[withTestId(card, 'card-primary'), twin], [twin], [withTestId(card, 'card-primary'), twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops when a listed source without a place waits on overlapping drop look-alikes',
        looks: [[hidden(card), lane, at(as(lane, 'other'), 500)]],
        laterLook: [card, at(as(lane, 'other'), 900)],
        stops: 'target-ambiguous',
      },
      {
        label: 'still waits for an unlisted source whatever the drop targets show',
        looks: [[lane, at(as(lane, 'other'), 500)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'never drags from a control that replaced a source found by test ID while the drop target loads',
        source: primary,
        looks: [[withTestId(card, 'card-primary'), hidden(lane)], [twinInPlace, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'never drops on a look-alike once a drop target found by test ID without a place leaves',
        destination: { testId: 'lane-done' },
        looks: [[card, hidden(withTestId(lane, 'lane-done')), at(as(lane, 'other'), 800)], [card, at(as(lane, 'other'), 800)]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'refuses three same-named sources without the test ID that replace a positioned source found by it',
        source: { ...primary, ...firstOfTwo },
        looks: [[withTestId(card, 'card-primary'), withTestId(twin, 'card-primary')], [card, twin, third, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'refuses a source without the test ID once a later look showed the test ID',
        source: primary,
        looks: [[hidden(card)], [hidden(card), hidden(withTestId(as(card, 'recorded'), 'card-primary'))], [card, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'keeps looking for a hidden drop target recorded by test ID after it leaves beside a twin without one',
        destination: { testId: 'lane-done', twinsWithoutTestId: true },
        looks: [[card, hidden(withTestId(lane, 'lane-done')), at(as(lane, 'other'), 800)], [card, at(as(lane, 'other'), 800)], [card, withTestId(lane, 'lane-done'), at(as(lane, 'other'), 800)]],
        dragsFrom: { x: 100, y: 50 },
      },
    ])('$label', async ({ source, destination, looks, dragsFrom, stops, waitsOut, laterLook }) => {
      const drag: RecordedAction = {
        name: 'dragAt',
        summary: 'drag Card to Done',
        from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card', ...source }, fx: 0.5, fy: 0.5 } },
        to: { point: { x: 550, y: 50 }, within: { target: { role: 'region', name: 'Done', ...destination }, fx: 0.5, fy: 0.5 } },
        viewport: VIEWPORT,
      };
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
      host.capture = async () => screen(host.looks.length > looks.length && laterLook !== undefined ? laterLook : looks[Math.min(host.looks.length, looks.length) - 1]!);

      const outcome = await replayTrace(host, trace([drag]));
      if (stops === undefined) {
        expect(outcome).toMatchObject({ completed: true, executed: 1 });
        expect(drags).toEqual([{ from: dragsFrom, to: { x: 550, y: 50 } }]);
      } else {
        expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: stops });
        expect(drags).toEqual([]);
      }
      if (waitsOut === true) expect(host.looks.length).toBeGreaterThan(looks.length + 1);
      else expect(host.looks).toEqual(['held-still', ...looks.slice(1).map(() => 'raw')]);
    });
  });
});
