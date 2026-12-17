/** Two observations at once take turns: neither supersedes the other's capture mid-flight. */

import { expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { testPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

/** Every node of a tree, including nested documents. */
function nodes(node: SemanticNode): SemanticNode[] {
  return [node, ...(node.children ?? []).flatMap(nodes)];
}

it('captures both of two concurrent observations, and the refs of the last stay actionable', async () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker | undefined;
  let opened: OpenedHandle | undefined;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  try {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    const page = await testPage(handle);
    await page.setContent('<button onclick="document.body.dataset.clicked = \'yes\'">Press</button>');
    const [first, second] = await Promise.all([
      handle.observe({ pixels: true }, operation),
      handle.observe({ pixels: true }, operation),
    ]);
    expect(first.pixels).toBeDefined();
    expect(second.pixels).toBeDefined();
    const button = nodes(second.root).find((node) => node.role === 'button');
    expect(button).toBeDefined();
    await handle.perform(button!.ref, { kind: 'tap' }, operation);
    expect(await page.evaluate(() => document.body.dataset.clicked)).toBe('yes');
  } finally {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  }
});
