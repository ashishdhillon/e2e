import { describe, expect, it } from 'vitest';
import { redactNode } from '../../src/agent/observation.ts';
import { deltaMismatch, describeDelta } from '../../src/cache/anchors.ts';
import { sameRoute } from '../../src/cache/route.ts';
import { MAX_TRACE_ANCHORS } from '../../src/cache/trace.ts';
import type { SemanticNode } from '../../src/engine/surface.ts';

/** A screen in observation order with no registered secrets. */
function screen(...nodes: Omit<SemanticNode, 'ref'>[]) {
  return new Map(nodes.map((node, index) => {
    const id = String(index);
    return [id, redactNode({ ...node, ref: { id, revision: 'r1' } }, { redact: (text) => text, redactCut: (text) => text })];
  }));
}

describe('mobile cache routes', () => {
  it.each([
    ['Order #4821', 'Order #4822'],
    ['Order #1', 'Order #2'],
    ['Receipt 4821', 'Receipt 9052'],
    ['View INV-2041', 'View INV-87'],
    ['Order-1024-Edit', 'Order-1025-Edit'],
    ['Project 3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'Project 8374a7a7-a64a-422d-9183-4350756c7f07'],
    ['Order 12345678-1234-4234-8234-123456789012', 'Order 87654321-4321-4321-8321-210987654321'],
    ['INV-12345678-1234-4234-8234-123456789012', 'INV-8374a7a7-a64a-422d-9183-4350756c7f07'],
    ['order_12345678-1234-4234-8234-123456789012_view', 'order_87654321-4321-4321-8321-210987654321_view'],
    ['Key omk_7Qx9Lm2Pz4Rt8Wv1', 'Key omk_1Ab2Cd3Ef4Gh5Ij'],
  ])('matches %s and %s in one app', (first, next) => {
    expect(sameRoute(`com.acme.app / ${first}`, `com.acme.app / ${next}`)).toBe(true);
  });

  it.each([
    ['com.acme4821.app / Order #1', 'com.acme4822.app / Order #1'],
    ['com.acme.app / Order #1', 'com.acme.app / Invoice #2'],
    ['com.acme.app / INV-42', 'com.acme.app / REF-42'],
    ['com.acme.app / INV-2026-001', 'com.acme.app / REF-2026-001'],
    ['com.acme.app / Order-1024-Edit', 'com.acme.app / Order-1024-View'],
    ['com.acme.app / Order #1 / Edit', 'com.acme.app / Order #2 / View'],
    ['com.acme.app / Step 1', 'com.acme.app / Step 2'],
    ['com.acme.app / Step 100', 'com.acme.app / Step 101'],
    ['com.acme.app / Step #100', 'com.acme.app / Step #101'],
    ['com.acme.app / STEP-100', 'com.acme.app / STEP-101'],
    ['com.acme.app / CheckoutStep100', 'com.acme.app / CheckoutStep101'],
    ['com.acme.app / #CheckoutStep100', 'com.acme.app / #CheckoutStep101'],
    ['com.acme.app / Checkout_v2_page100', 'com.acme.app / Checkout_v2_page101'],
    ['com.acme.app / FeedFace', 'com.acme.app / DeadBeef'],
    ['com.acme.app / Key omk_7Qx9Lm2Pz4Rt8Wv1', 'com.acme.app / Key abc_7Qx9Lm2Pz4Rt8Wv1'],
    ['com.acme.app / Order #1 / Page #3', 'com.acme.app / Order #2 / Page #4'],
    ['com.acme.app / Page-100', 'com.acme.app / Page-101'],
    ['com.acme.app / 404', 'com.acme.app / 500'],
    ['com.acme.app / Settings', 'com.acme.app / General'],
    ['Order #4821', 'Order #4822'],
    ['about:page4821', 'about:page4822'],
  ])('distinguishes %s from %s', (first, next) => {
    expect(sameRoute(first, next)).toBe(false);
  });
});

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

  it.each(['#7', 'Invoice INV-42', 'Total €1.200,50', '19,99 £', 'Discount 7.5 %', '7.5% discount', '100% off', '100% (off)', '¥500'])('skips %s beside a stable heading', (text) => {
    expect(describeDelta(screen(), screen({ text }, receipt), true).appeared).toEqual([receipt]);
  });

  it('keeps the only evidence and distinguishes other numbers and labels', () => {
    expect(describeDelta(screen(), screen({ text: '$19.99' }), false).appeared).toEqual([{ text: '$19.99' }]);
    const labels = ['v1.2.3', 'Step 2', 'Page-2', '100 points', 'Price in $'].map((text) => ({ text }));
    expect(describeDelta(screen(), screen(...labels, receipt), true).appeared).toEqual([receipt, ...labels]);
  });

  it('requires the recorded wizard stage even when the next button is present', () => {
    const next = { role: 'button', name: 'Next' };
    const heading = { role: 'heading', name: 'Step #100' };
    const { appeared } = describeDelta(screen(), screen(heading, next), true);
    const wrong = screen({ ...heading, name: 'Step #101' }, next);
    expect(deltaMismatch({ endAnchors: appeared }, wrong, screen())?.missing).toEqual([heading]);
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
    const rows = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => ({ text: `Customer ${i}` }));
    const end = screen(...rows, { ...receipt, testId: 'new' }, { text: 'Thank you' });
    const previous = [{ ...receipt, testId: 'old' }, { text: 'Thank you' }, { text: 'Alice' }];
    expect(describeDelta(start, end, true, previous)).toEqual({
      appeared: [{ ...receipt, testId: 'new' }, { text: 'Thank you' }],
      gone: [{ role: 'button', name: 'Pay' }],
    });
  });

  it('preserves new alerts and control state when another anchor recurs', () => {
    const alert = { role: 'alert', text: 'Refund $10' };
    const toggle = { role: 'switch', name: 'Send copy' };
    const end = screen(receipt, alert, { ...toggle, states: { checked: true } }, { text: 'Bob' });
    const { appeared } = describeDelta(screen(), end, false, [receipt, { text: 'Alice' }]);
    expect(appeared).toEqual([alert, receipt, { ...toggle, states: ['checked'] }, { text: 'Bob' }]);
    const changed = screen(receipt, { ...alert, text: 'Refund $100' }, toggle, { text: 'Bob' });
    expect(deltaMismatch({ endAnchors: appeared }, changed, screen())?.missing).toEqual([alert, { ...toggle, states: ['checked'] }]);
  });

  it('matches a recurring alert by its shape before dropping changing names', () => {
    const alert = { role: 'alert', text: 'Saved 3 seconds ago' };
    const live = { ...alert, text: 'Saved 5 seconds ago' };
    const amount = { text: '$14.99' };
    const end = screen(live, { role: 'listitem', text: 'Bob' }, amount);
    expect(describeDelta(screen(), end, false).appeared).toEqual([live, { role: 'listitem', text: 'Bob' }, amount]);
    const { appeared } = describeDelta(screen(), end, false, [alert, { role: 'listitem', text: 'Alice' }]);
    expect(appeared).toEqual([live, amount]);
    expect(deltaMismatch({ endAnchors: appeared }, screen(alert, { role: 'listitem', text: 'Carol' }, amount), screen())).toBeUndefined();
    expect(deltaMismatch({ endAnchors: appeared }, screen({ ...alert, text: 'Save failed' }, amount), screen())?.missing).toEqual([live]);
  });

  it.each(['Saved $10', '$10', 'Saved for Bob'])('requires the save result %s even when typing succeeds', (text) => {
    const amount = { role: 'textbox', name: 'Amount' };
    const filled = { ...amount, value: '$10' };
    const start = screen(amount);
    const end = screen(filled, { text });
    for (const previous of [undefined, [filled, { text: 'Saved for Alice' }]]) {
      const { appeared, gone } = describeDelta(start, end, false, previous);
      expect(deltaMismatch({ endAnchors: appeared, goneAnchors: gone }, screen(filled), start)?.missing).toEqual([{ text }]);
    }
  });

  it.each(['100% complete', '100% finished', 'Import finished', '42% imported', '100%', '(100%)'])('requires the import result %s alongside a heading', (text) => {
    const heading = { role: 'heading', name: 'Import' };
    const result = { text };
    for (const moved of [false, true]) {
      for (const previous of [undefined, [heading, { text: 'Import complete' }]]) {
        const { appeared } = describeDelta(screen(), screen(heading, result), moved, previous);
        expect(deltaMismatch({ endAnchors: appeared }, screen(heading, { text: '20% finished' }), screen())?.missing).toEqual([result]);
      }
    }
  });

  it.each(['100% complete', 'All records are ready', 'Your files are in the library'])('keeps "%s" alongside a full screen of controls', (text) => {
    const controls = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => ({ role: 'button', name: `Action ${i}` }));
    const result = { text };
    const end = screen(result, ...controls);
    for (const previous of [undefined, [...controls.slice(1), { text: 'Import finished' }]]) {
      const { appeared } = describeDelta(screen(), end, true, previous);
      expect(deltaMismatch({ endAnchors: appeared }, screen({ text: '20% complete' }, ...controls), screen())?.missing).toEqual([result]);
    }
  });

  it('keeps a selected tab and makes room for the result by replacing a different control', () => {
    const buttons = Array.from({ length: MAX_TRACE_ANCHORS - 1 }, (_, i) => ({ role: 'button', name: `Action ${i}` }));
    const tab = { role: 'tab', name: 'Files', states: { selected: true } };
    const result = { text: 'Your files are in the library' };
    const intro = { text: 'Manage your files' };
    const { appeared } = describeDelta(screen(), screen(intro, result, ...buttons, tab), true);
    expect(appeared).toHaveLength(MAX_TRACE_ANCHORS);
    expect(deltaMismatch({ endAnchors: appeared }, screen(intro, { text: 'Importing files' }, ...buttons, tab), screen())?.missing).toEqual([result]);
    expect(deltaMismatch({ endAnchors: appeared }, screen(intro, result, ...buttons), screen())?.missing).toEqual([{ ...tab, states: ['selected'] }]);
  });

  it.each(['All records are ready', 'Your files are in the library'])('keeps "%s" when only the import heading recurs', (text) => {
    const heading = { role: 'heading', name: 'Import' };
    const result = { text };
    const previous = [heading, { text: 'All records are available' }];
    const { appeared } = describeDelta(screen(), screen(heading, result), true, previous);
    expect(deltaMismatch({ endAnchors: appeared }, screen(heading), screen())?.missing).toEqual([result]);
  });

  it('still drops changing list entries with multiple words', () => {
    const heading = { role: 'heading', name: 'Customers' };
    const previous = [heading, { role: 'listitem', text: 'First customer Alice' }];
    const end = screen(heading, { role: 'listitem', text: 'First customer Bob' });
    expect(describeDelta(screen(), end, true, previous).appeared).toEqual([heading]);
  });

  it.each(['Balance $20', 'Saved'])('requires %s alongside a recurring acknowledgment', (text) => {
    const status = { role: 'status', text: 'Request received' };
    const result = { text };
    const start = screen({ text: 'Balance $10' });
    for (const previous of [undefined, [status, { text: text === 'Saved' ? 'Success' : 'Balance $15' }]]) {
      const { appeared } = describeDelta(start, screen(status, result), false, previous);
      expect(deltaMismatch({ endAnchors: appeared }, screen(status), start)?.missing).toEqual([result]);
    }
  });

  it('checks both sides of a changed control even with prices in its name and value', () => {
    const box = { role: 'checkbox', name: 'Include $10 donation' };
    const amount = { role: 'textbox', name: 'Amount' };
    const saved = { role: 'status', text: 'Saved' };
    const start = screen(box, amount);
    const end = screen({ ...box, states: { checked: true } }, { ...amount, value: '$10' }, saved);
    const { appeared, gone } = describeDelta(start, end, false, [saved]);
    expect(appeared).toEqual([saved, { ...box, states: ['checked'] }, { ...amount, value: '$10' }]);
    expect(gone).toEqual([box, amount]);
    const broken = screen(box, { ...amount, value: '$1' }, saved);
    expect(deltaMismatch({ endAnchors: appeared, goneAnchors: gone }, broken, start)?.missing).toHaveLength(2);
  });

  it('rejects a stale count even if the import control disappears and a status appears', () => {
    const empty = { text: '0 records imported' };
    const start = screen({ role: 'button', name: 'Import' }, empty);
    const saved = { role: 'status', text: 'Saved' };
    const result = { text: '3 records imported' };
    const { appeared, gone } = describeDelta(start, screen(saved, result), false);
    expect(deltaMismatch({ endAnchors: appeared, goneAnchors: gone }, screen(saved, empty), start)?.missing).toEqual([result]);
  });

  it.each(['4 records imported', '4 records imported (100%)'])('checks a same-screen result after confirmation: %s', (text) => {
    const heading = { role: 'heading', name: 'Results' };
    const start = screen({ role: 'button', name: 'Import' });
    const end = screen(heading, { text });
    const { appeared } = describeDelta(start, end, false, [heading, { text: '3 records imported' }]);
    const broken = screen(heading, { text: '0 records imported' });
    expect(deltaMismatch({ endAnchors: appeared }, broken, start)?.missing).toEqual([{ text }]);
  });
});
