/**
 * An agent action on a node the engine reports stale: re-found and retried
 * only when the engine says the action may be retried (`retryable`), never
 * when it says the action must not repeat.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

interface StaleTapOptions {
  readonly observe: (gen: number, performs: number) => readonly SemanticNode[];
  readonly targetId: (gen: number) => string;
  readonly retryable?: boolean;
  readonly staleCount?: number;
}

/** Runs one agent step that observes and taps `targetId`, throwing `NODE_STALE` on the first `staleCount` performs. */
async function runStaleTap(options: StaleTapOptions) {
  const counts = { observe: 0, perform: 0 };
  const performedIds: string[] = [];
  const staleCount = options.staleCount ?? 1;
  const retryable = options.retryable ?? true;
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        counts.observe += 1;
        return snapshot(options.observe(counts.observe, counts.perform));
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        counts.perform += 1;
        performedIds.push(ref.id);
        if (counts.perform <= staleCount) {
          throw new EngineError('NODE_STALE', 'the node remounted', { retryable });
        }
      },
    }),
  });
  let failure: unknown;
  let tappedId = '';
  const executor: StepExecutor = {
    name: 'test',
    async runStep(context) {
      await context.observe();
      tappedId = options.targetId(counts.observe);
      await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
        failure = cause;
      });
      return { status: 'passed', summary: 'tapped' };
    },
  };
  const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
  await fixtures.agent.act('tap control');
  return { failure, tappedId, counts, performedIds };
}

function listRow(
  gen: number,
  key: string,
  label: string,
  button: { readonly name?: string; readonly testId?: string } = {},
): SemanticNode {
  return {
    ref: { id: `row-${key}-${gen}`, revision: '' },
    role: 'listitem',
    children: [
      { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
      {
        ref: { id: `btn-${key}-${gen}`, revision: '' },
        role: 'button',
        name: button.name ?? 'Open',
        ...(button.testId === undefined ? {} : { testId: button.testId }),
      },
    ],
  };
}

describe('agent action on a stale node', () => {
  it('re-finds the node and retries when the engine says the action may be retried', async () => {
    const result = await runStaleTap({
      observe: (gen) => [{ ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' }],
      targetId: (gen) => `save-${gen}`,
      retryable: true,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(2);
    expect(result.performedIds).toEqual([result.tappedId, `save-${result.counts.observe}`]);
    expect(result.performedIds[1]).not.toBe(result.performedIds[0]);
  });

  it('neither re-finds the node nor retries when the engine says the action must not repeat', async () => {
    const result = await runStaleTap({
      observe: (gen) => [{ ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' }],
      targetId: (gen) => `save-${gen}`,
      retryable: false,
    });
    expect(result.failure).toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      cause: { code: 'NODE_STALE', message: 'the node remounted' },
    });
    expect(result.counts.perform).toBe(1);
    expect(result.performedIds).toEqual([result.tappedId]);
    // No extra observation after the one that produced `tappedId`.
    expect(`save-${result.counts.observe}`).toBe(result.tappedId);
  });

  it('re-finds a repeated control by its container when a layout shift makes the first tap stale', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) => {
        const rows = performs > 0
          ? [listRow(gen, 'C', 'Offer C', { name: 'Reserve now' }), listRow(gen, 'B', 'Offer B', { name: 'Reserve now' }), listRow(gen, 'A', 'Offer A', { name: 'Reserve now' })]
          : [listRow(gen, 'A', 'Offer A', { name: 'Reserve now' }), listRow(gen, 'B', 'Offer B', { name: 'Reserve now' }), listRow(gen, 'C', 'Offer C', { name: 'Reserve now' })];
        const extra: SemanticNode[] = performs > 0 ? [{ ref: { id: `chat-${gen}`, revision: '' }, role: 'text', text: 'Chat with us' }] : [];
        return [...extra, ...rows];
      },
      targetId: (gen) => `btn-B-${gen}`,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(2);
    expect(result.performedIds).toEqual([result.tappedId, `btn-B-${result.counts.observe}`]);
    expect(result.performedIds[1]).not.toBe(result.performedIds[0]);
  });

  it('fails closed when twins cannot be uniquely identified, with duplicate container labels or uncontained', async () => {
    const duplicateContainer = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'p2', 'Pending', { name: 'Delete' }), listRow(gen, 'd1', 'Done', { name: 'Delete' })]
          : [listRow(gen, 'p1', 'Pending', { name: 'Delete' }), listRow(gen, 'p2', 'Pending', { name: 'Delete' }), listRow(gen, 'd1', 'Done', { name: 'Delete' })],
      targetId: (gen) => `btn-p1-${gen}`,
    });
    expect(duplicateContainer.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(duplicateContainer.counts.perform).toBe(1);
    expect(duplicateContainer.performedIds).toEqual([duplicateContainer.tappedId]);

    const uncontained = await runStaleTap({
      observe: (gen) =>
        Array.from({ length: 3 }, (_, index) => ({
          ref: { id: `add-${index}-${gen}`, revision: '' },
          role: 'button',
          name: 'Add',
        })),
      targetId: (gen) => `add-1-${gen}`,
    });
    expect(uncontained.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(uncontained.counts.perform).toBe(1);
    expect(uncontained.performedIds).toEqual([uncontained.tappedId]);
  });

  it('follows a globally unique testId across reordered positional row labels, and fails closed if it disappears', async () => {
    const reordered = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', '1', { testId: 'item-alpha' }), listRow(gen, 'beta', '2', { testId: 'item-beta' })]
          : [listRow(gen, 'beta', '1', { testId: 'item-beta' }), listRow(gen, 'alpha', '2', { testId: 'item-alpha' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(reordered.failure).toBeUndefined();
    expect(reordered.counts.perform).toBe(2);
    expect(reordered.performedIds).toEqual([reordered.tappedId, `btn-alpha-${reordered.counts.observe}`]);

    const replaced = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', '1', { testId: 'item-alpha' }), listRow(gen, 'beta', '2', { testId: 'item-beta' })]
          : [listRow(gen, 'beta', '1', { testId: 'item-beta' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(replaced.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(replaced.counts.perform).toBe(1);
    expect(replaced.performedIds).toEqual([replaced.tappedId]);
  });

  it('fails closed when two rows share a testId and the targeted row disappears', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'A', 'Offer A', { name: 'Reserve now', testId: 'reserve-btn' })]
          : [
              listRow(gen, 'A', 'Offer A', { name: 'Reserve now', testId: 'reserve-btn' }),
              listRow(gen, 'B', 'Offer B', { name: 'Reserve now', testId: 'reserve-btn' }),
            ],
      targetId: (gen) => `btn-B-${gen}`,
    });
    expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(result.counts.perform).toBe(1);
    expect(result.performedIds).toEqual([result.tappedId]);
  });

  it('prevents semantic fallback when twins existed on an earlier look or appear on the fresh observation', async () => {
    const screens: ReadonlyArray<(gen: number, performs: number) => readonly SemanticNode[]> = [
      // Original twin evidence preserved across two stale retries.
      (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' }), listRow(gen, 'beta', 'Archive', { testId: 'item-beta' })]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })]
            : [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'gamma', 'Archive', { testId: 'item-gamma' })],
      // Twin evidence seen on an intermediate retry blocks later fallback.
      (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' }), listRow(gen, 'beta', 'Archive', { testId: 'item-beta' })]
            : [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' })],
      // Newly appeared twins on the fresh observation block semantic fallback.
      (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha' })]
            : [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha-v2' })],
    ];
    for (const observe of screens) {
      const result = await runStaleTap({ observe, targetId: (gen) => `btn-alpha-${gen}`, staleCount: 2 });
      expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.counts.perform).toBe(2);
      expect(result.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
    }
  });

  it('preserves a unique testId acquired during an earlier stale retry when the control moves containers', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox')]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })]
            : [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha' })],
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(3);
    expect(result.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it("remembers another control's testId across retries so it cannot authorize a cross-container match", async () => {
    // Shared testId remembered even when an intermediate retry shows only the target row.
    const shared = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' }), listRow(gen, 'beta', 'Archive', { testId: 'open-btn' })]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' })]
            : [listRow(gen, 'beta', 'Archive', { testId: 'open-btn' })],
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(shared.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(shared.counts.perform).toBe(2);
    expect(shared.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);

    // Newly acquired testId cannot cross containers when another control previously held it.
    const acquired = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [
              listRow(gen, 'alpha', 'Inbox'),
              listRow(gen, 'beta', 'Archive', { testId: 'open-btn' }),
              listRow(gen, 'charlie', 'Spam', { testId: 'open-btn' }),
              listRow(gen, 'delta', 'Drafts', { testId: 'other' }),
            ]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' }), listRow(gen, 'delta', 'Drafts', { testId: 'other' })]
            : [listRow(gen, 'beta', 'Archive', { testId: 'open-btn' }), listRow(gen, 'delta', 'Drafts', { testId: 'other' })],
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(acquired.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(acquired.counts.perform).toBe(2);
    expect(acquired.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('still relocates uncontained buttons with distinct names sharing a testId or exact minted testIds', async () => {
    const distinctNames = await runStaleTap({
      observe: (gen) => [
        { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save', testId: 'action' },
        { ref: { id: `cancel-${gen}`, revision: '' }, role: 'button', name: 'Cancel', testId: 'action' },
      ],
      targetId: (gen) => `save-${gen}`,
    });
    expect(distinctNames.failure).toBeUndefined();
    expect(distinctNames.counts.perform).toBe(2);
    expect(distinctNames.performedIds).toEqual([distinctNames.tappedId, `save-${distinctNames.counts.observe}`]);

    const minted = await runStaleTap({
      observe: (gen) => [
        { ref: { id: `del-1-${gen}`, revision: '' }, role: 'button', testId: 'delete-a1b2c3d4' },
        { ref: { id: `del-2-${gen}`, revision: '' }, role: 'button', testId: 'delete-d4c3b2a1' },
      ],
      targetId: (gen) => `del-1-${gen}`,
    });
    expect(minted.failure).toBeUndefined();
    expect(minted.counts.perform).toBe(2);
    expect(minted.performedIds).toEqual([minted.tappedId, `del-1-${minted.counts.observe}`]);
  });

  it('falls back globally when a no-testId control changes container label only if it never had twins', async () => {
    const unique = await runStaleTap({
      observe: (gen, performs) => [
        {
          ref: { id: `dialog-${gen}`, revision: '' },
          role: 'dialog',
          children: [
            { ref: { id: `title-${gen}`, revision: '' }, role: 'text', text: performs > 0 ? 'Results' : 'Loading...' },
            { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' },
          ],
        },
      ],
      targetId: (gen) => `save-${gen}`,
    });
    expect(unique.failure).toBeUndefined();
    expect(unique.counts.perform).toBe(2);
    expect(unique.performedIds).toEqual([unique.tappedId, `save-${unique.counts.observe}`]);

    const previouslyTwinned = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', 'Inbox'), listRow(gen, 'beta', 'Archive')]
          : performs === 1
            ? [listRow(gen, 'alpha', 'Inbox')]
            : [listRow(gen, 'beta', 'Archive')],
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(previouslyTwinned.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(previouslyTwinned.counts.perform).toBe(2);
    expect(previouslyTwinned.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('stops when a previously unique testId becomes globally ambiguous instead of falling back to the old container', async () => {
    // Unique testId duplicated on retry while old container holds another control.
    const duplicated = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [
              listRow(gen, 'other', 'Offer A', { testId: 'item-other' }),
              listRow(gen, 'dup1', 'Offer B', { testId: 'item-alpha' }),
              listRow(gen, 'dup2', 'Offer C', { testId: 'item-alpha' }),
            ]
          : [listRow(gen, 'alpha', 'Offer A', { testId: 'item-alpha' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(duplicated.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(duplicated.counts.perform).toBe(1);
    expect(duplicated.performedIds).toEqual([duplicated.tappedId]);

    // Still stops even when another differently-named control previously shared the raw testId.
    const sharedRaw = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'gamma', 'Inbox', { name: 'Open', testId: 'action' }), listRow(gen, 'alpha', 'Archive', { name: 'Open', testId: 'action' })]
          : [listRow(gen, 'alpha', 'Inbox', { name: 'Open', testId: 'action' }), listRow(gen, 'beta', 'Archive', { name: 'Cancel', testId: 'action' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(sharedRaw.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(sharedRaw.counts.perform).toBe(1);
    expect(sharedRaw.performedIds).toEqual([sharedRaw.tappedId]);
  });

  it('rejects positional row labels (numbers, ordinals, Rank N) when controls have no unique testId', async () => {
    for (const [first, second] of [
      ['1', '2'],
      ['1st', '2nd'],
      ['Rank 1', 'Rank 2'],
    ] as const) {
      const result = await runStaleTap({
        observe: (gen, performs) =>
          performs > 0
            ? [listRow(gen, 'beta', first), listRow(gen, 'alpha', second)]
            : [listRow(gen, 'alpha', first), listRow(gen, 'beta', second)],
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure, first).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.counts.perform, first).toBe(1);
      expect(result.performedIds, first).toEqual([result.tappedId]);
    }
  });
});
