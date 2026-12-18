import { describe, expect, it } from 'vitest';
import { redactNode } from '../../src/agent/observation.ts';
import { deltaEvidenced, deltaMismatch, describeDelta } from '../../src/cache/anchors.ts';
import type { SemanticNode } from '../../src/engine/surface.ts';

/** A screen in observation order with no registered secrets. */
function screen(...nodes: Omit<SemanticNode, 'ref'>[]) {
  return new Map(nodes.map((node, index) => {
    const id = String(index);
    return [id, redactNode({ ...node, ref: { id, revision: 'r1' } }, { redact: (text) => text, redactCut: (text) => text })];
  }));
}

describe('dynamic screens', () => {
  const receipt = { role: 'heading', name: 'Receipt' };

  it('checks the receipt across changing prices, percentages and order IDs', () => {
    const start = screen({ role: 'button', name: 'Pay' });
    const recorded = screen(receipt, { text: '$14.99' }, { role: 'text', text: 'Order #4821' }, { name: '82%' });
    const { appeared, gone } = describeDelta(start, recorded, true);
    expect(appeared).toEqual([receipt]);
    const delta = { endAnchors: appeared, goneAnchors: gone };
    const live = screen(receipt, { text: '$19.99' }, { role: 'text', text: 'Order #4822' }, { name: '75%' });
    expect(deltaMismatch(delta, live, start)).toBeUndefined();
    expect(deltaMismatch(delta, screen({ text: '$19.99' }), start)?.missing).toEqual([receipt]);
    expect(deltaMismatch(delta, screen(receipt, { role: 'alert', text: 'Card declined' }), start)?.unrecordedAlerts).toHaveLength(1);
  });

  it('checks the refund decision while allowing the amount or record number to change', () => {
    const heading = { role: 'heading', name: 'Refund' };
    const message = { text: 'Refund approved: $10 for Order #4821' };
    const start = screen({ role: 'button', name: 'Request refund' });
    const { appeared } = describeDelta(start, screen(heading, message), true);
    const trace = { startPath: '/request', endPath: '/refund', endAnchors: appeared };
    const updated = screen(heading, { text: 'Refund approved: $19.99 for Order #4822' });
    expect(deltaMismatch(trace, updated, start)).toBeUndefined();
    expect(deltaEvidenced(trace, screen(heading), [])).toBe(true);
    expect(deltaEvidenced(trace, updated, [])).toBe(false);
    const denied = screen(heading, { text: 'Refund denied: $10 for Order #4821' });
    expect(deltaMismatch(trace, denied, start)?.missing).toEqual([message]);
    expect(deltaMismatch({ ...trace, startPath: '/refund' }, updated, start)?.missing).toEqual([message]);
  });

  it('allows changing amounts, percentages and labeled IDs beside a stable heading', () => {
    const start = screen();
    const labels = (amount: string, percent: string, id: string) => screen(receipt, { text: 'Total ' + amount }, { text: percent + ' discount' }, { text: 'Invoice INV-' + id });
    const { appeared } = describeDelta(start, labels('€1.200,50', '7.5%', '42'), true);
    const delta = { startPath: '/pay', endPath: '/receipt', endAnchors: appeared };
    expect(deltaMismatch(delta, labels('€19,99', '15%', '68'), start)).toBeUndefined();
    for (const text of ['#7', '19,99 £', '100% off', '100% (off)']) {
      expect(describeDelta(start, screen({ text }, receipt), true).appeared).toEqual([receipt]);
    }
  });
});
