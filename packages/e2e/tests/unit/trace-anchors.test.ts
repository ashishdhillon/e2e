/** Anchors: the step's delta as relocatable descriptors, both what appeared and what vanished. */

import { describe, expect, it } from 'vitest';
import { deltaEvidenced, deltaMismatch, describeDelta } from '@e2e-dev/core/lib/cache/anchors';
import { MAX_TRACE_ANCHORS } from '@e2e-dev/core/lib/cache/trace';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { createRedactor } from '@e2e-dev/core/lib/internal/redact';
import { redactedNodes } from '../helpers/redacted.ts';

function nodes(list: SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

function node(id: string, fields: Omit<SemanticNode, 'ref'>): SemanticNode {
  return { ref: { id, revision: 'r' }, ...fields };
}

const appeared = (start: ReadonlyMap<string, RedactedNode>, end: ReadonlyMap<string, RedactedNode>) => describeDelta(start, end, false).appeared;
const none = nodes([]);

const heading = node('h', { role: 'heading', name: 'Playbooks' });
const emptyMarker = node('m0', { role: 'status', name: 'Marker', text: 'empty' });
const savedMarker = node('m1', { role: 'status', name: 'Marker', text: 'saved' });
const row = node('r', { role: 'link', name: 'PB-Twin-Alpha', selector: 'a[href="/pb/1"]' });
const toast = node('t', { text: 'Playbook saved' });
// A flow editor's node: a box only a test id minted per node identifies.
const mintedA = 'rf__node-3f9c2a1b-7d4e-4c1a-9b2e-0a1b2c3d4e5f';
const mintedB = 'rf__node-8e21d0c4-5b6a-4f3e-8d2c-1a0b9c8d7e6f';
const canvasNode = (id: string, testId: string) => node(id, { role: 'box', testId });

describe('describeDelta', () => {
  it('keeps what appeared and what vanished, compared by descriptor rather than by id, and is empty when unchanged', () => {
    const start = nodes([heading, emptyMarker]);
    const end = nodes([
      // Same heading, freshly minted id: not a delta.
      node('h2', { role: 'heading', name: 'Playbooks' }),
      savedMarker,
      row,
      toast,
    ]);
    expect(describeDelta(start, end, false)).toEqual({
      appeared: [
        { role: 'status', name: 'Marker', text: 'saved' },
        { role: 'link', name: 'PB-Twin-Alpha' },
        { text: 'Playbook saved' },
      ],
      gone: [{ role: 'status', name: 'Marker', text: 'empty' }],
    });
    expect(describeDelta(start, start, false)).toEqual({ appeared: [], gone: [] });
  });

  it('checks all candidates sharing a field, accepts extra fields, and survives a changed test id', () => {
    const start = nodes([
      node('a', { role: 'button', name: 'Open', testId: 'old' }),
      node('b', { role: 'textbox', name: 'City', value: 'Paris' }),
      node('q', { role: 'textbox', name: 'Quantity', value: '0', testId: 'qty-old' }),
    ]);
    const end = nodes([
      node('c', { role: 'link', name: 'Open' }),
      node('d', { role: 'button', name: 'Open', text: 'Open details', testId: 'new' }),
      node('e', { role: 'textbox', name: 'Country', value: 'Paris' }),
      node('p', { role: 'textbox', name: 'Price', value: '0' }),
      node('q2', { role: 'button', name: 'Quantity', value: '0' }),
      node('q3', { role: 'textbox', name: 'Quantity', value: '0', testId: 'qty-new', text: 'Units' }),
    ]);
    expect(describeDelta(start, end, false).gone).toEqual([{ role: 'textbox', name: 'City', value: 'Paris' }]);
  });

  it('records the states a step set on a control it left on screen, ignoring focus', () => {
    const off = node('s1', { role: 'switch', name: 'Email notifications', states: { checked: false, focused: false } });
    const on = node('s2', { role: 'switch', name: 'Email notifications', states: { checked: true, focused: true } });
    expect(describeDelta(nodes([heading, off]), nodes([heading, on]), false)).toEqual({
      appeared: [{ role: 'switch', name: 'Email notifications', states: ['checked'] }],
      gone: [{ role: 'switch', name: 'Email notifications' }],
    });
  });

  it('strips structural selectors and drops nodes nothing could relocate', () => {
    const end = nodes([
      row,
      node('icon', { role: 'button', selector: 'tr:nth-child(3) button' }),
      node('blank', { role: 'generic' }),
    ]);
    const anchors = appeared(none, end);
    expect(anchors).toEqual([{ role: 'link', name: 'PB-Twin-Alpha' }]);
    expect(JSON.stringify(anchors)).not.toContain('selector');
  });

  it('deduplicates repeated descriptors and caps each side at the anchor limit in document order', () => {
    const list = Array.from({ length: MAX_TRACE_ANCHORS + 4 }, (_, index) => node(`n${index}`, { role: 'listitem', text: `Row ${index}` }));
    const end = nodes([...list, node('dup', { role: 'listitem', text: 'Row 0' })]);
    const delta = describeDelta(none, end, false);
    expect(delta.appeared).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta.appeared[0]).toEqual({ role: 'listitem', text: 'Row 0' });
    expect(delta.appeared.at(-1)).toEqual({ role: 'listitem', text: `Row ${MAX_TRACE_ANCHORS - 1}` });
    expect(describeDelta(end, none, false).gone).toEqual(delta.appeared);
  });

  it('records typed field values redacted, and never carries a secure value or secret plaintext', () => {
    const redact = createRedactor(new Map([['token', 'tok_9f8e7d6c5b4a3210'], ['password', 'hunter2']]));
    const empty = node('e0', { role: 'textbox', name: 'Email' });
    const end = redactedNodes(
      [
        node('e1', { role: 'textbox', name: 'Email', value: 'ada@example.test' }),
        node('k1', { role: 'textbox', name: 'Key', value: 'tok_9f8e7d6c5b4a3210' }),
        node('pw', { role: 'textbox', name: 'Password', value: 'hunter2', states: { secure: true } }),
        node('echo', { text: 'you typed hunter2' }),
      ],
      { redact, redactCut: redact },
    );
    const delta = describeDelta(nodes([empty]), end, false);
    expect(delta).toEqual({
      appeared: [
        { role: 'textbox', name: 'Email', value: 'ada@example.test' },
        { role: 'textbox', name: 'Key', value: '<secret:token>' },
        { role: 'textbox', name: 'Password' },
        { text: 'you typed <secret:password>' },
      ],
      gone: [{ role: 'textbox', name: 'Email' }],
    });
    const serialized = JSON.stringify(delta);
    expect(serialized).not.toContain('tok_9f8e7d6c5b4a3210');
    expect(serialized).not.toContain('hunter2');
  });

  it('puts announcements first, then leaves, then containers, which only repeat their children', () => {
    const flattened: SemanticNode[] = [];
    for (let index = 0; index < 10; index += 1) {
      const label = node(`t${index}`, { text: `Todo ${index}` });
      flattened.push(node(`li${index}`, { role: 'listitem', name: `Todo ${index}Delete Todo ${index}`, children: [label] }), label);
    }
    flattened.push(node('status', { role: 'status', text: 'Report ready' }));
    const anchors = appeared(none, nodes(flattened));
    expect(anchors).toHaveLength(MAX_TRACE_ANCHORS);
    expect(anchors[0]).toEqual({ role: 'status', text: 'Report ready' });
    expect(anchors.slice(1)).toEqual(Array.from({ length: MAX_TRACE_ANCHORS - 1 }, (_, index) => ({ text: `Todo ${index}` })));
  });

  it('does not mistake a re-minted test id for a new node, while keeping test-id-only nodes', () => {
    const before = node('t1', { role: 'button', name: 'Start sync', testId: 'toggle-r1-2' });
    const after = node('t2', { role: 'button', name: 'Start sync', testId: 'toggle-r2-2' });
    const effect = node('e', { text: 'Activate plan is on' });
    expect(appeared(nodes([before]), nodes([after, effect]))).toEqual([{ text: 'Activate plan is on' }]);
    const idOnly = node('x', { role: 'generic', testId: 'spinner' });
    expect(appeared(none, nodes([idOnly]))).toEqual([{ role: 'generic', testId: 'spinner' }]);
  });

  describe('a node only a minted test id identifies', () => {
    const added = node('s', { role: 'status', name: 'Node added' });

    it('is skipped while stable anchors exist, kept when alone, and deduplicated across re-renders by shape', () => {
      for (const testId of [mintedA, 'rf__node-cjld2cjxh0000qzrmn831i7rn', 'rf__node-652f1c3e9b1e8a0012345678', 'rf__node-1697040000000']) {
        expect(appeared(nodes([heading]), nodes([heading, canvasNode('n', testId), added]))).toEqual([{ role: 'status', name: 'Node added' }]);
      }
      expect(appeared(nodes([heading]), nodes([heading, canvasNode('n', mintedA)]))).toEqual([{ role: 'box', testId: mintedA }]);
      expect(describeDelta(nodes([heading, canvasNode('a', mintedA)]), nodes([heading, canvasNode('b', mintedB), added]), false)).toEqual({
        appeared: [{ role: 'status', name: 'Node added' }],
        gone: [],
      });
      expect(describeDelta(nodes([heading, canvasNode('a', mintedA)]), nodes([heading, canvasNode('a', mintedA), canvasNode('b', mintedB)]), false)).toEqual({
        appeared: [],
        gone: [],
      });
    });

    it('leaves numbered test ids and named nodes as stable anchors', () => {
      const numbered = ['todo-item-12', 'rf__node-dndnode_0', 'product-trail-mix-1000', 'otp-input-5'].map((testId, index) => canvasNode(`i${String(index)}`, testId));
      const named = node('d', { role: 'button', name: 'Delete', testId: mintedA });
      expect(appeared(nodes([heading]), nodes([heading, ...numbered, named, added]))).toHaveLength(6);
    });
  });

  it('skips volatile text while a stable anchor remains, and keeps non-volatile text', () => {
    const volatile = nodes([
      heading,
      node('k', { text: 'sk_b1bccf4e03c5_...' }),
      node('c', { text: '6 days 23 hours remaining' }),
      node('d', { text: 'Added Sep 8, 2026' }),
      node('o', { text: 'Due October 26th' }),
      node('i', { text: '2026-09-08' }),
      node('w', { text: '17:42' }),
      node('p1', { text: 'Last saved 5:42pm' }),
      node('p2', { text: 'Last saved 5:42:07am' }),
      node('p3', { text: 'Last saved 5:42p.m.' }),
      node('q', { text: 'Done in 321ms' }),
      node('s', { text: '11' }),
      node('n', { text: 'Release pipeline' }),
    ]);
    expect(appeared(nodes([heading]), volatile)).toEqual([{ text: 'Release pipeline' }]);

    const stable = nodes([
      heading,
      node('a', { text: '3 / 30 steps' }),
      node('b', { text: 'v2.2.1' }),
      node('c', { text: 'E2E workspace 00d8365e' }),
      node('d', { role: 'status', name: 'Counter', text: '1' }),
      node('e', { text: 'Marketing 12' }),
      node('f', { text: 'Ratio 16:10amp' }),
      node('g', { text: 'Build 5:42pmx' }),
      node('h', { text: '12 Marketing' }),
    ]);
    expect(appeared(nodes([heading]), stable)).toHaveLength(8);
  });

  it('keeps alerts regardless of volatile text, and deduplicates alerts whose countdown ticked', () => {
    const withAlert = nodes([heading, node('a', { role: 'alert', text: 'Session expires at 17:42' }), node('n', { text: 'Release pipeline' })]);
    expect(appeared(nodes([heading]), withAlert)).toEqual([{ role: 'alert', text: 'Session expires at 17:42' }, { text: 'Release pipeline' }]);

    const banner = (id: string, minutes: number) => node(id, { role: 'alert', text: `Session expires in ${String(minutes)} minutes` });
    expect(describeDelta(nodes([heading, banner('a', 5)]), nodes([heading, banner('b', 4), toast]), false)).toEqual({
      appeared: [{ text: 'Playbook saved' }],
      gone: [],
    });
  });

  it('keeps a count the step made appear, and skips one that only moved or came with another route', () => {
    const imported = nodes([heading, node('i', { role: 'status', text: '3 records imported' }), node('p', { text: 'Showing 1 to 9 of 9 results' })]);
    expect(appeared(nodes([heading]), imported)).toEqual([{ role: 'status', text: '3 records imported' }, { text: 'Showing 1 to 9 of 9 results' }]);
    expect(describeDelta(nodes([heading]), nodes([...imported.values(), node('n', { text: 'Imported records' })]), true).appeared).toEqual([
      { text: 'Imported records' },
    ]);
    const before = nodes([heading, node('c0', { text: '41 items done' })]);
    const after = nodes([heading, node('c1', { text: '42 items done' }), node('n', { text: 'Item added' })]);
    expect(describeDelta(before, after, false)).toEqual({ appeared: [{ text: 'Item added' }], gone: [{ text: '41 items done' }] });
  });

  it('treats CJK counts across counters, particles, copulas, and nouns as counts', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['41件', '42件'],
      ['41 件', '42 件'],
      ['41個', '42個'],
      ['41項目', '42項目'],
      ['共 41 条记录', '共 42 条记录'],
      ['41筆記錄', '42筆記錄'],
      ['41行', '42行'],
      ['41件の結果', '42件の結果'],
      ['41件を表示', '42件を表示'],
      ['41件です', '42件です'],
      ['41件でした', '42件でした'],
      ['총 41건', '총 42건'],
      ['41개의 결과', '42개의 결과'],
      ['41건을 처리했습니다', '42건을 처리했습니다'],
      ['총 41건입니다', '총 42건입니다'],
      ['41건이에요', '42건이에요'],
      ['41개예요', '42개예요'],
    ];
    for (const [from, to] of pairs) {
      const before = nodes([heading, node('c0', { text: from })]);
      const after = nodes([heading, node('c1', { text: to }), node('n', { text: 'Item added' })]);
      expect(describeDelta(before, after, false), `${from} -> ${to}`).toEqual({ appeared: [{ text: 'Item added' }], gone: [{ text: from }] });
    }
    const listed = nodes([heading, node('p', { text: '全9件中 1〜9件を表示' }), node('n', { text: 'インポートしたレコード' })]);
    expect(describeDelta(nodes([heading]), listed, true).appeared).toEqual([{ text: 'インポートしたレコード' }]);
  });

  it('keeps CJK strings whose digits are not counts on a navigated screen', () => {
    const nonCounts = [
      'ThinkPad X1笔记本电脑',
      'X13个',
      '3个月会员已开通',
      '3개월 무료 체험이 시작되었습니다',
      '第3条 個人情報の取扱い',
      '2024 개발자 컨퍼런스',
      '2024 개도국 지원',
      '3件目の注文',
      '3行で書く',
      '3行ですべて書く',
      '2行でしたためる',
      '15 個体',
    ];
    for (const text of nonCounts) {
      const opened = nodes([heading, node('p', { text }), node('n', { text: 'インポートしたレコード' })]);
      expect(describeDelta(nodes([heading]), opened, true).appeared, text).toEqual([{ text }, { text: 'インポートしたレコード' }]);
    }
  });

  describe('volatile anchors across both sides of the delta', () => {
    const record = node('row', { role: 'row', name: 'Example record' });

    it('drops volatile anchors when either side has a stable result, and keeps them when neither side does', () => {
      expect(describeDelta(nodes([heading, record, node('clock', { text: '10:00' })]), nodes([heading, node('clock', { text: '09:59' })]), false)).toEqual({
        appeared: [],
        gone: [{ role: 'row', name: 'Example record' }],
      });
      expect(describeDelta(nodes([heading, node('clock', { text: '10:00' })]), nodes([heading, node('done', { role: 'status', text: 'Record created' }), node('clock', { text: '10:01' })]), false)).toEqual({
        appeared: [{ role: 'status', text: 'Record created' }],
        gone: [],
      });
      expect(describeDelta(nodes([heading, record]), nodes([heading, canvasNode('n', mintedA)]), false)).toEqual({
        appeared: [],
        gone: [{ role: 'row', name: 'Example record' }],
      });
      expect(describeDelta(nodes([heading, node('clock', { text: '10:00' })]), nodes([heading, node('clock', { text: '09:59' })]), false)).toEqual({
        appeared: [{ text: '09:59' }],
        gone: [{ text: '10:00' }],
      });
    });

    it('keeps a count result and alerts beside volatile text when the opposite side is stable', () => {
      const before = nodes([heading, node('dialog', { role: 'dialog', name: 'Import CSV' }), node('result', { role: 'status', text: '0 records imported' })]);
      const after = nodes([heading, node('result', { role: 'status', text: '3 records imported' })]);
      const delta = describeDelta(before, after, false);
      expect(delta).toEqual({
        appeared: [{ role: 'status', text: '3 records imported' }],
        gone: [{ role: 'dialog', name: 'Import CSV' }],
      });
      const brokenReplay = nodes([heading, node('result', { role: 'status', text: '0 records imported' })]);
      expect(deltaMismatch({ endAnchors: delta.appeared, goneAnchors: delta.gone }, brokenReplay, before)).toEqual({
        missing: [{ role: 'status', text: '3 records imported' }],
        present: [],
        unrecordedAlerts: [],
      });

      expect(
        describeDelta(
          nodes([heading, record, node('clock', { text: '10:00' })]),
          nodes([heading, node('alert', { role: 'alert', text: 'Delete failed' }), node('clock', { text: '09:59' })]),
          false,
        ),
      ).toEqual({
        appeared: [{ role: 'alert', text: 'Delete failed' }],
        gone: [{ role: 'row', name: 'Example record' }],
      });
    });
  });

  it('drops vanished labels still matched by another node on screen, so a radio pick holds on replay and fails if radios remain', () => {
    const radio = (id: string, name: string) => node(id, { role: 'radio', name });
    const label = (id: string, text: string) => node(id, { text });
    const deliveryState = (text: string) => node(`state-${text}`, { role: 'status', name: 'Delivery state', text });
    const picker = [radio('r1', 'Standard'), label('l1', 'Standard'), radio('r2', 'Express'), label('l2', 'Express')];
    const start = nodes([heading, ...picker, deliveryState('unset')]);
    const summary = [node('summary', { text: 'Express delivery selected' }), node('change', { role: 'button', name: 'Change delivery' })];
    const end = nodes([heading, ...summary, deliveryState('Express')]);
    const delta = describeDelta(start, end, false);
    const recorded = { endAnchors: delta.appeared, goneAnchors: delta.gone };

    expect(deltaMismatch(recorded, end, start)).toBeUndefined();
    // Status reads "Express" too, so the vanished label cannot be recorded by text alone.
    expect(delta.gone).not.toContainEqual({ text: 'Express' });
    expect(delta.gone).toContainEqual({ role: 'radio', name: 'Express' });
    expect(delta.gone).toContainEqual({ text: 'Standard' });
    expect(deltaMismatch(recorded, start, start)).toBeDefined();
    expect(deltaMismatch(recorded, nodes([heading, ...picker, ...summary, deliveryState('Express')]), start)).toBeDefined();
  });
});

describe('dynamic screen anchors', () => {
  const receipt = { role: 'heading', name: 'Receipt' };
  const screen = (...fields: Omit<SemanticNode, 'ref'>[]) => nodes(fields.map((value, index) => node(String(index), value)));

  it('keeps the only evidence and distinguishes other numbers and labels', () => {
    expect(describeDelta(screen(), screen({ text: '$19.99' }), false).appeared).toEqual([{ text: '$19.99' }]);
    const labels = ['v1.2.3', 'Step 2', 'Page-2', '100 points', 'Price in $'].map((text) => ({ text }));
    expect(describeDelta(screen(), screen(...labels, receipt), true).appeared).toEqual([receipt, ...labels]);
  });

  it('requires the recorded wizard stage even when the next button is present', () => {
    const next = { role: 'button', name: 'Next' };
    const title = { role: 'heading', name: 'Step #100' };
    const { appeared: endAnchors } = describeDelta(screen(), screen(title, next), true);
    const wrong = screen({ ...title, name: 'Step #101' }, next);
    expect(deltaMismatch({ endAnchors }, wrong, screen())?.missing).toEqual([title]);
  });

  it('ranks destination controls ahead of list text without displacing announcements or reordering same-screen effects', () => {
    const rows = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => ({ text: `Customer ${i}` }));
    const controls = [receipt, { role: 'button', name: 'Back' }, { role: 'tab', name: 'Orders' }, { testId: 'receipt-panel' }];
    const status = { role: 'status', text: 'Paid' };
    const end = screen(...rows, ...controls, status);
    expect(describeDelta(screen(), end, true).appeared).toEqual([status, ...controls, ...rows].slice(0, MAX_TRACE_ANCHORS));
    expect(describeDelta(screen(), end, false).appeared).toEqual([status, ...rows].slice(0, MAX_TRACE_ANCHORS));
  });

  it('finds recurring anchors before the cap and records fresh test IDs and removals', () => {
    const start = screen({ role: 'button', name: 'Pay' });
    const rows = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => ({ role: 'listitem', text: `Customer ${i}` }));
    const end = screen(...rows, { ...receipt, testId: 'new' }, { text: 'Thank you' });
    const previous = [{ ...receipt, testId: 'old' }, { text: 'Thank you' }, { role: 'listitem', text: 'Alice' }];
    expect(describeDelta(start, end, true, previous)).toEqual({
      appeared: [{ ...receipt, testId: 'new' }, { text: 'Thank you' }],
      gone: [{ role: 'button', name: 'Pay' }],
    });
  });

  it('preserves new alerts and control state when another anchor recurs', () => {
    const alert = { role: 'alert', text: 'Refund $10' };
    const toggle = { role: 'switch', name: 'Send copy' };
    const end = screen(receipt, alert, { ...toggle, states: { checked: true } }, { text: 'Bob' });
    const { appeared: endAnchors } = describeDelta(screen(), end, false, [receipt, { text: 'Alice' }]);
    expect(endAnchors).toEqual([alert, receipt, { ...toggle, states: ['checked'] }, { text: 'Bob' }]);
    const changed = screen(receipt, { ...alert, text: 'Refund $100' }, toggle, { text: 'Bob' });
    expect(deltaMismatch({ endAnchors }, changed, screen())?.missing).toEqual([alert, { ...toggle, states: ['checked'] }]);
  });

  it('matches a recurring alert by its shape before dropping changing names', () => {
    const alert = { role: 'alert', text: 'Saved 3 seconds ago' };
    const live = { ...alert, text: 'Saved 5 seconds ago' };
    const amount = { text: '$14.99' };
    const end = screen(live, { role: 'listitem', text: 'Bob' }, amount);
    expect(describeDelta(screen(), end, false).appeared).toEqual([live, { role: 'listitem', text: 'Bob' }, amount]);
    const { appeared: endAnchors } = describeDelta(screen(), end, false, [alert, { role: 'listitem', text: 'Alice' }]);
    expect(endAnchors).toEqual([live, amount]);
    expect(deltaMismatch({ endAnchors }, screen(alert, { role: 'listitem', text: 'Carol' }, amount), screen())).toBeUndefined();
    expect(deltaMismatch({ endAnchors }, screen({ ...alert, text: 'Save failed' }, amount), screen())?.missing).toEqual([live]);
  });

  it.each(['Saved $10', '$10', 'Saved for Bob'])('requires the save result %s even when typing succeeds', (text) => {
    const amount = { role: 'textbox', name: 'Amount' };
    const filled = { ...amount, value: '$10' };
    const start = screen(amount);
    const end = screen(filled, { text });
    for (const previous of [undefined, [filled, { text: 'Saved for Alice' }]]) {
      const { appeared: endAnchors, gone: goneAnchors } = describeDelta(start, end, false, previous);
      expect(deltaMismatch({ endAnchors, goneAnchors }, screen(filled), start)?.missing).toEqual([{ text }]);
    }
  });

  it.each(['100% finished', '42% imported', '(100%)'])('requires the import result %s alongside a heading', (text) => {
    const title = { role: 'heading', name: 'Import' };
    const result = { text };
    for (const moved of [false, true]) {
      for (const previous of [undefined, [title, { text: 'Import complete' }]]) {
        const { appeared: endAnchors } = describeDelta(screen(), screen(title, result), moved, previous);
        expect(deltaMismatch({ endAnchors }, screen(title, { text: '20% finished' }), screen())?.missing).toEqual([result]);
      }
    }
  });

  it.each(['100% complete', 'Your files are in the library'])('keeps "%s" alongside a full screen of controls', (text) => {
    const controls = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => ({ role: 'button', name: `Action ${i}` }));
    const result = { text };
    const end = screen(result, ...controls);
    for (const previous of [undefined, [...controls.slice(1), { text: 'Import finished' }]]) {
      const { appeared: endAnchors } = describeDelta(screen(), end, true, previous);
      expect(deltaMismatch({ endAnchors }, screen({ text: '20% complete' }, ...controls), screen())?.missing).toEqual([result]);
    }
  });

  it('keeps the heading and selected tab when making room for the result', () => {
    const buttons = Array.from({ length: MAX_TRACE_ANCHORS - 2 }, (_, i) => ({ role: 'button', name: `Action ${i}` }));
    const title = { role: 'heading', name: 'Import' };
    const tab = { role: 'tab', name: 'Files', states: { selected: true } };
    const result = { text: 'Your files are in the library' };
    const intro = { text: 'Manage your files' };
    const { appeared: endAnchors } = describeDelta(screen(), screen(intro, result, ...buttons, tab, title), true);
    expect(endAnchors).toHaveLength(MAX_TRACE_ANCHORS);
    const wrong = screen(intro, result, ...buttons, tab, { ...title, name: 'Export' });
    expect(deltaMismatch({ endAnchors }, wrong, screen())?.missing).toEqual([title]);
    expect(deltaMismatch({ endAnchors }, screen(intro, { text: 'Importing files' }, ...buttons, tab, title), screen())?.missing).toEqual([result]);
    expect(deltaMismatch({ endAnchors }, screen(intro, result, ...buttons, title), screen())?.missing).toEqual([{ ...tab, states: ['selected'] }]);
  });

  it.each([
    ['Import', 'All records are available', 'Your files are in the library'],
    ['Import', 'Imported', 'All rows are in'],
    ['Customers', 'Customer Created', 'Customer Added'],
  ])('keeps the result on %s when "%s" changes to "%s"', (name, old, text) => {
    const title = { role: 'heading', name };
    const result = { text };
    const previous = [title, { text: old }];
    const { appeared: endAnchors } = describeDelta(screen(), screen(title, result), true, previous);
    expect(deltaMismatch({ endAnchors }, screen(title), screen())?.missing).toEqual([result]);
  });

  it('still drops changing list entries with multiple words', () => {
    const title = { role: 'heading', name: 'Customers' };
    const previous = [title, { role: 'listitem', text: 'First customer Alice' }];
    const end = screen(title, { role: 'listitem', text: 'First customer Bob' });
    expect(describeDelta(screen(), end, true, previous).appeared).toEqual([title]);
  });

  it.each([['Balance $20', 'Balance $15'], ['Saved', 'Success']])('requires %s alongside a recurring acknowledgment', (text, old) => {
    const status = { role: 'status', text: 'Request received' };
    const result = { text };
    const start = screen({ text: 'Balance $10' });
    for (const previous of [undefined, [status, { text: old }]]) {
      const { appeared: endAnchors } = describeDelta(start, screen(status, result), false, previous);
      expect(deltaMismatch({ endAnchors }, screen(status), start)?.missing).toEqual([result]);
    }
  });

  it('checks both sides of a changed control even with prices in its name and value', () => {
    const box = { role: 'checkbox', name: 'Include $10 donation' };
    const amount = { role: 'textbox', name: 'Amount' };
    const saved = { role: 'status', text: 'Saved' };
    const start = screen(box, amount);
    const end = screen({ ...box, states: { checked: true } }, { ...amount, value: '$10' }, saved);
    const { appeared: endAnchors, gone: goneAnchors } = describeDelta(start, end, false, [saved]);
    expect(endAnchors).toEqual([saved, { ...box, states: ['checked'] }, { ...amount, value: '$10' }]);
    expect(goneAnchors).toEqual([box, amount]);
    const broken = screen(box, { ...amount, value: '$1' }, saved);
    expect(deltaMismatch({ endAnchors, goneAnchors }, broken, start)?.missing).toHaveLength(2);
  });

  it('rejects a stale count even if the import control disappears and a status appears', () => {
    const empty = { text: '0 records imported' };
    const start = screen({ role: 'button', name: 'Import' }, empty);
    const saved = { role: 'status', text: 'Saved' };
    const result = { text: '3 records imported' };
    const { appeared: endAnchors, gone: goneAnchors } = describeDelta(start, screen(saved, result), false);
    expect(deltaMismatch({ endAnchors, goneAnchors }, screen(saved, empty), start)?.missing).toEqual([result]);
  });

  it.each(['4 records imported', '4 records imported (100%)'])('checks a same-screen result after confirmation: %s', (text) => {
    const title = { role: 'heading', name: 'Results' };
    const start = screen({ role: 'button', name: 'Import' });
    const end = screen(title, { text });
    const { appeared: endAnchors } = describeDelta(start, end, false, [title, { text: '3 records imported' }]);
    const broken = screen(title, { text: '0 records imported' });
    expect(deltaMismatch({ endAnchors }, broken, start)?.missing).toEqual([{ text }]);
  });
});

describe('deltaMismatch', () => {
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const holds = (endAnchors: object[], live: SemanticNode[], start: SemanticNode[] = [], goneAnchors: object[] = []) =>
    deltaMismatch({ endAnchors, goneAnchors }, nodes(live), nodes(start)) === undefined;

  it('checks exact fields, presence-not-uniqueness, every appeared anchor, and every vanished anchor', () => {
    const twin = node('m2', { role: 'status', name: 'Marker', text: 'saved' });
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    const itemA = node('a', { role: 'listitem', name: 'Item A' });

    expect(holds([savedAnchor], [heading, emptyMarker])).toBe(false);
    expect(holds([savedAnchor], [heading, savedMarker])).toBe(true);
    expect(holds([savedAnchor], [savedMarker, twin])).toBe(true);
    expect(holds([savedAnchor, rowAnchor], [savedMarker, row])).toBe(true);
    expect(holds([savedAnchor, rowAnchor], [savedMarker])).toBe(false);
    expect(holds([], [heading], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(true);
    expect(holds([], [heading, itemA], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(false);
  });

  it('requires exact recorded states in both directions', () => {
    const on = { role: 'switch', name: 'Email notifications', states: ['checked'] };
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(true);
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: false } })])).toBe(false);
    expect(holds([{ role: 'switch', name: 'Email notifications' }], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(false);
  });

  it('fails on unrecorded alerts raised during replay, but allows pre-existing or recorded alerts', () => {
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(holds([savedAnchor], [savedMarker, declined])).toBe(false);
    expect(holds([savedAnchor], [savedMarker, declined], [declined])).toBe(true);
    expect(holds([savedAnchor, { role: 'alert', text: 'Card declined' }], [savedMarker, declined])).toBe(true);
  });

  it('masks volatile clock times, ISO instants, and ordinal dates as placeholders when comparing alerts', () => {
    const alert = (id: string, text: string) => node(id, { role: 'alert', text });
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [alert('a', 'Session expires at 17:45')])).toBe(true);
    expect(holds([savedAnchor], [savedMarker, alert('a', 'Session expires at 17:45')], [alert('b', 'Session expires at 17:44')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Session expires at 5:42pm' }], [alert('a', 'Session expires at 5:45pm')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [alert('x', 'Session expired')])).toBe(false);

    const iso = [{ role: 'alert', text: 'Saved at 2026-10-24T15:41:27.955Z' }];
    expect(holds(iso, [alert('a', 'Saved at 2026-10-24T15:45:03.120Z')])).toBe(true);
    expect(holds(iso, [alert('a', 'Saved at 2026-10-24T15:30:00Z')])).toBe(true);
    expect(holds(iso, [alert('a', 'Saved at 2026-10-24T15:30+02:00')])).toBe(true);
    expect(holds(iso, [alert('x', 'Save failed')])).toBe(false);

    expect(holds([{ role: 'alert', text: 'Due October 26th' }], [alert('a', 'Due October 3rd')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due October 3rd, 2026' }], [alert('a', 'Due October 4th, 2027')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due 3rd October' }], [alert('a', 'Due 22nd October')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due October 26th' }], [alert('x', 'Overdue')])).toBe(false);
  });

  it('forgives a churned test id when other fields identify the node, and matches minted-id-only anchors by shape for appeared only', () => {
    const anchor = { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-1a2b' };
    const rerendered = node('r2', { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-9f8e' });
    expect(holds([anchor], [rerendered])).toBe(true);
    expect(holds([{ role: 'listitem', testId: 'row-1a2b' }], [rerendered])).toBe(false);

    const mintedAnchor = { role: 'box', testId: mintedA };
    expect(holds([mintedAnchor], [canvasNode('b', mintedB)])).toBe(true);
    expect(holds([mintedAnchor], [canvasNode('b', 'rf__edge-8e21d0c4-5b6a-4f3e-8d2c-1a0b9c8d7e6f')])).toBe(false);
    expect(holds([mintedAnchor], [node('b', { role: 'button', name: 'Delete', testId: mintedB })])).toBe(false);
    // Vanished anchors stay exact rather than matching by shape.
    expect(holds([], [heading, canvasNode('b', mintedB)], [heading, canvasNode('a', mintedA)], [mintedAnchor])).toBe(true);
    expect(holds([], [heading, canvasNode('a', mintedA)], [heading, canvasNode('a', mintedA)], [mintedAnchor])).toBe(false);
  });

  it('names each failed anchor by failure kind', () => {
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    const itemA = node('a', { role: 'listitem', name: 'Item A' });
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(
      deltaMismatch(
        { endAnchors: [savedAnchor, rowAnchor], goneAnchors: [{ role: 'listitem', name: 'Item A' }] },
        nodes([heading, row, itemA, declined]),
        nodes([heading, itemA]),
      ),
    ).toEqual({
      missing: [savedAnchor],
      present: [{ role: 'listitem', name: 'Item A' }],
      unrecordedAlerts: [{ role: 'alert', text: 'Card declined' }],
    });
  });
});

describe('deltaEvidenced', () => {
  const submitted = node('s', { role: 'status', text: 'Submitted' });
  const draft = node('d', { role: 'status', text: 'Draft' });
  const delta = { endAnchors: [{ role: 'status', text: 'Submitted' }], goneAnchors: [{ role: 'status', text: 'Draft' }] };

  it('holds only when some recorded change was not already present before the replay acted', () => {
    expect(deltaEvidenced(delta, nodes([heading, draft]), [])).toBe(true);
    expect(deltaEvidenced({ endAnchors: [{ role: 'status', text: 'Submitted' }] }, nodes([heading]), [])).toBe(true);
    expect(deltaEvidenced(delta, nodes([heading, submitted]), [])).toBe(false);
  });

  it('counts a minted-id-only anchor only when no node of that shape existed before', () => {
    const added = { endAnchors: [{ role: 'box', testId: mintedA }] };
    expect(deltaEvidenced(added, nodes([heading]), [])).toBe(true);
    expect(deltaEvidenced(added, nodes([heading, canvasNode('b', mintedB)]), [])).toBe(false);
  });

  it('fails for an empty delta unless the route moved and left no baseline on the end route', () => {
    expect(deltaEvidenced({}, nodes([heading]), [])).toBe(false);
    expect(deltaEvidenced({}, undefined, [])).toBe(true);
  });

  it('counts an echoed input value only when the step changed nothing else', () => {
    const email = { role: 'textbox', name: 'Email' };
    const typed = { ...email, value: 'ada@example.test' };
    const subscribed = node('ok', { role: 'status', text: "You're subscribed" });
    const form = { endAnchors: [typed, { role: 'status', text: "You're subscribed" }], goneAnchors: [email] };
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email }), subscribed]), [email])).toBe(false);
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
    expect(deltaEvidenced({ endAnchors: [typed], goneAnchors: [email] }, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
  });
});
