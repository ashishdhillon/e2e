/**
 * An agent action on a node the engine reports stale: re-found and retried
 * only when the engine says the action may be retried (`retryable`), never
 * when it says the action must not repeat.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** An engine whose first tap is `NODE_STALE` with `retryable`, and whose second observation mounts a fresh node id. */
function staleOnce(retryable: boolean) {
  const counts = { observe: 0, perform: 0 };
  const performedIds: string[] = [];
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        counts.observe += 1;
        return snapshot([{ ref: { id: `save-${counts.observe}`, revision: '' }, role: 'button', name: 'Save' }]);
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        counts.perform += 1;
        performedIds.push(ref.id);
        if (counts.perform === 1) throw new EngineError('NODE_STALE', 'the row remounted', { retryable });
      },
    }),
  });
  return { engine, counts, performedIds };
}

/** Runs one agent step that observes and taps the current `save` node, keeping what the tap threw. */
async function tapSave(
  { engine, counts }: ReturnType<typeof staleOnce>,
): Promise<{ readonly failure: unknown; readonly tappedId: string }> {
  let failure: unknown;
  let tappedId = '';
  const executor: StepExecutor = {
    name: 'test',
    async runStep(context) {
      await context.observe();
      tappedId = `save-${counts.observe}`;
      await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
        failure = cause;
      });
      return { status: 'passed', summary: 'tapped' };
    },
  };
  const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
  await fixtures.agent.act('tap save');
  return { failure, tappedId };
}

describe('agent action on a stale node', () => {
  it('re-finds the node and retries when the engine says the action may be retried', async () => {
    const fake = staleOnce(true);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toBeUndefined();
    expect(fake.counts.perform).toBe(2);
    expect(fake.performedIds).toEqual([tappedId, `save-${fake.counts.observe}`]);
    expect(fake.performedIds[1]).not.toBe(fake.performedIds[0]);
  });

  it('neither re-finds the node nor retries when the engine says the action must not repeat', async () => {
    const fake = staleOnce(false);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', cause: { code: 'NODE_STALE', message: 'the row remounted' } });
    expect(fake.counts.perform).toBe(1);
    expect(fake.performedIds).toEqual([tappedId]);
    // No extra observation after the one that produced `tappedId`.
    expect(`save-${fake.counts.observe}`).toBe(tappedId);
  });

  it('re-finds a repeated control by its container when a layout shift makes the first tap stale', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, offer: string) => ({
      ref: { id: `row-${offer}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${offer}-${gen}`, revision: '' }, role: 'text', text: `Offer ${offer}` },
        { ref: { id: `btn-${offer}-${gen}`, revision: '' }, role: 'button', name: 'Reserve now' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          const shifted = counts.perform > 0;
          const rows = shifted ? [row(gen, 'C'), row(gen, 'B'), row(gen, 'A')] : [row(gen, 'A'), row(gen, 'B'), row(gen, 'C')];
          const extra = shifted ? [{ ref: { id: `chat-${gen}`, revision: '' }, role: 'text', text: 'Chat with us' }] : [];
          return snapshot([...extra, ...rows]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'shifted under pointer', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-B-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'reserved' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('reserve offer B');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(2);
    expect(performedIds).toEqual([tappedId, `btn-B-${counts.observe}`]);
    expect(performedIds[1]).not.toBe(performedIds[0]);
  });

  it('fails closed when a targeted row vanishes and another row shares the same container label', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, key: string, label: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Delete' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          const rows =
            counts.perform > 0
              ? [row(gen, 'p2', 'Pending'), row(gen, 'd1', 'Done')]
              : [row(gen, 'p1', 'Pending'), row(gen, 'p2', 'Pending'), row(gen, 'd1', 'Done')];
          return snapshot(rows);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'row vanished', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-p1-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'deleted' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('delete first pending row');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(1);
    expect(performedIds).toEqual([tappedId]);
  });

  it('follows a globally unique testId across reordered positional row labels, and fails closed if that testId disappears', async () => {
    const run = async (secondScreen: 'reordered' | 'replaced') => {
      const counts = { observe: 0, perform: 0 };
      const performedIds: string[] = [];
      const row = (gen: number, rank: string, item: string) => ({
        ref: { id: `row-${rank}-${gen}`, revision: '' },
        role: 'listitem',
        children: [
          { ref: { id: `rank-${rank}-${gen}`, revision: '' }, role: 'text', text: rank },
          { ref: { id: `btn-${item}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId: `item-${item}` },
        ],
      });
      const engine = defineEngine({
        name: 'fake',
        version: '1',
        platform: 'custom',
        start: startWith({
          observe: async () => {
            counts.observe += 1;
            const gen = counts.observe;
            if (counts.perform === 0) return snapshot([row(gen, '1', 'alpha'), row(gen, '2', 'beta')]);
            return snapshot(
              secondScreen === 'reordered' ? [row(gen, '1', 'beta'), row(gen, '2', 'alpha')] : [row(gen, '1', 'beta')],
            );
          },
          actions: { kinds: LOCATOR_ACTION_KINDS },
          perform: async (ref) => {
            counts.perform += 1;
            performedIds.push(ref.id);
            if (counts.perform === 1) throw new EngineError('NODE_STALE', 'rows reordered', { retryable: true });
          },
        }),
      });
      let failure: unknown;
      let tappedId = '';
      const executor: StepExecutor = {
        name: 'test',
        async runStep(context) {
          await context.observe();
          tappedId = `btn-alpha-${counts.observe}`;
          await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
            failure = cause;
          });
          return { status: 'passed', summary: 'opened' };
        },
      };
      const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
      await fixtures.agent.act('open alpha');
      return { failure, counts, performedIds, tappedId };
    };

    const reordered = await run('reordered');
    expect(reordered.failure).toBeUndefined();
    expect(reordered.counts.perform).toBe(2);
    expect(reordered.performedIds).toEqual([reordered.tappedId, `btn-alpha-${reordered.counts.observe}`]);

    const replaced = await run('replaced');
    expect(replaced.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(replaced.counts.perform).toBe(1);
    expect(replaced.performedIds).toEqual([replaced.tappedId]);
  });

  it('fails closed when two rows share a testId and the targeted row disappears', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, offer: string) => ({
      ref: { id: `row-${offer}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${offer}-${gen}`, revision: '' }, role: 'text', text: `Offer ${offer}` },
        { ref: { id: `btn-${offer}-${gen}`, revision: '' }, role: 'button', name: 'Reserve now', testId: 'reserve-btn' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot(counts.perform > 0 ? [row(gen, 'A')] : [row(gen, 'A'), row(gen, 'B')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'offer B disappeared', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-B-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'reserved' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('reserve offer B');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(1);
    expect(performedIds).toEqual([tappedId]);
  });

  it('preserves original twin evidence across two stale retries', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, item: string) => ({
      ref: { id: `row-${item}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${item}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${item}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId: `item-${item}` },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha'), row(gen, 'Archive', 'beta')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Inbox', 'alpha')]);
          return snapshot([row(gen, 'Inbox', 'beta'), row(gen, 'Archive', 'gamma')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('records twin evidence seen on an intermediate retry so a later retry does not fall back to that twin', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, item: string) => ({
      ref: { id: `row-${item}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${item}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${item}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId: `item-${item}` },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Inbox', 'alpha'), row(gen, 'Archive', 'beta')]);
          return snapshot([row(gen, 'Inbox', 'beta')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('rejects semantic fallback when newly appeared twins exist on the fresh observation', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string, testId: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha', 'item-alpha')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Archive', 'alpha', 'item-alpha')]);
          return snapshot([row(gen, 'Inbox', 'beta', 'item-beta'), row(gen, 'Archive', 'alpha', 'item-alpha-v2')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('preserves a unique testId acquired during an earlier stale retry when the control moves containers', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string, testId?: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open', ...(testId === undefined ? {} : { testId }) },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Inbox', 'alpha', 'item-alpha')]);
          return snapshot([row(gen, 'Inbox', 'beta', 'item-beta'), row(gen, 'Archive', 'alpha', 'item-alpha')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(3);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('remembers that a testId was shared across containers even after an intermediate retry shows only one row', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId: 'open-btn' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha'), row(gen, 'Archive', 'beta')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Inbox', 'alpha')]);
          return snapshot([row(gen, 'Archive', 'beta')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('does not let a newly acquired testId cross containers when another control previously held that testId', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string, testId?: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open', ...(testId === undefined ? {} : { testId }) },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) {
            return snapshot([
              row(gen, 'Inbox', 'alpha'),
              row(gen, 'Archive', 'beta', 'open-btn'),
              row(gen, 'Spam', 'charlie', 'open-btn'),
              row(gen, 'Drafts', 'delta', 'other'),
            ]);
          }
          if (counts.perform === 1) {
            return snapshot([row(gen, 'Inbox', 'alpha', 'open-btn'), row(gen, 'Drafts', 'delta', 'other')]);
          }
          return snapshot([row(gen, 'Archive', 'beta', 'open-btn'), row(gen, 'Drafts', 'delta', 'other')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('still relocates uncontained buttons with distinct names that share a testId', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot([
            { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save', testId: 'action' },
            { ref: { id: `cancel-${gen}`, revision: '' }, role: 'button', name: 'Cancel', testId: 'action' },
          ]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'buttons remounted', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `save-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'saved' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('tap save');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(2);
    expect(performedIds).toEqual([tappedId, `save-${counts.observe}`]);
    expect(performedIds[1]).not.toBe(performedIds[0]);
  });

  it('still relocates a globally unique control without a testId when its container label changes during re-render', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot([
            {
              ref: { id: `dialog-${gen}`, revision: '' },
              role: 'dialog',
              children: [
                { ref: { id: `title-${gen}`, revision: '' }, role: 'text', text: counts.perform > 0 ? 'Results' : 'Loading...' },
                { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' },
              ],
            },
          ]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'dialog re-rendered', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `save-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'saved' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('tap save');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(2);
    expect(performedIds).toEqual([tappedId, `save-${counts.observe}`]);
    expect(performedIds[1]).not.toBe(performedIds[0]);
  });

  it('does not fall back globally when a control without a testId had twins on an earlier observation', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          if (counts.perform === 0) return snapshot([row(gen, 'Inbox', 'alpha'), row(gen, 'Archive', 'beta')]);
          if (counts.perform === 1) return snapshot([row(gen, 'Inbox', 'alpha')]);
          return snapshot([row(gen, 'Archive', 'beta')]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform <= 2) throw new EngineError('NODE_STALE', 'screen changed', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        await context.actions.tap({ id: `btn-alpha-${counts.observe}` }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(2);
    expect(performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('rejects global strict ambiguity even when another differently-named control previously shared the raw testId', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, label: string, key: string, name: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name, testId: 'action' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot(
            counts.perform > 0
              ? [row(gen, 'Inbox', 'gamma', 'Open'), row(gen, 'Archive', 'alpha', 'Open')]
              : [row(gen, 'Inbox', 'alpha', 'Open'), row(gen, 'Archive', 'beta', 'Cancel')],
          );
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'duplicate appeared', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-alpha-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(1);
    expect(performedIds).toEqual([tappedId]);
  });

  it('rejects positional row labels (numbers, ordinals, Rank N) when controls have no unique testId', async () => {
    for (const [first, second] of [
      ['1', '2'],
      ['1st', '2nd'],
      ['Rank 1', 'Rank 2'],
    ] as const) {
      const counts = { observe: 0, perform: 0 };
      const performedIds: string[] = [];
      const row = (gen: number, rank: string, item: string) => ({
        ref: { id: `row-${rank}-${gen}`, revision: '' },
        role: 'listitem',
        children: [
          { ref: { id: `rank-${rank}-${gen}`, revision: '' }, role: 'text', text: rank },
          { ref: { id: `btn-${item}-${gen}`, revision: '' }, role: 'button', name: 'Open' },
        ],
      });
      const engine = defineEngine({
        name: 'fake',
        version: '1',
        platform: 'custom',
        start: startWith({
          observe: async () => {
            counts.observe += 1;
            const gen = counts.observe;
            return snapshot(
              counts.perform > 0
                ? [row(gen, first, 'beta'), row(gen, second, 'alpha')]
                : [row(gen, first, 'alpha'), row(gen, second, 'beta')],
            );
          },
          actions: { kinds: LOCATOR_ACTION_KINDS },
          perform: async (ref) => {
            counts.perform += 1;
            performedIds.push(ref.id);
            if (counts.perform === 1) throw new EngineError('NODE_STALE', 'rows swapped', { retryable: true });
          },
        }),
      });
      let failure: unknown;
      let tappedId = '';
      const executor: StepExecutor = {
        name: 'test',
        async runStep(context) {
          await context.observe();
          tappedId = `btn-alpha-${counts.observe}`;
          await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
            failure = cause;
          });
          return { status: 'passed', summary: 'opened' };
        },
      };
      const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
      await fixtures.agent.act(`open ${first} row`);
      expect(failure, first).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(counts.perform, first).toBe(1);
      expect(performedIds, first).toEqual([tappedId]);
    }
  });

  it('stops when a previously unique testId becomes globally ambiguous instead of falling back to another control in the old container', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, key: string, label: string, testId: string) => ({
      ref: { id: `row-${key}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
        { ref: { id: `btn-${key}-${gen}`, revision: '' }, role: 'button', name: 'Open', testId },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot(
            counts.perform > 0
              ? [row(gen, 'other', 'Offer A', 'item-other'), row(gen, 'dup1', 'Offer B', 'item-alpha'), row(gen, 'dup2', 'Offer C', 'item-alpha')]
              : [row(gen, 'alpha', 'Offer A', 'item-alpha')],
          );
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'duplicated testId', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-alpha-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'opened' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('open alpha');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(1);
    expect(performedIds).toEqual([tappedId]);
  });

  it('still relocates an exact testId match on unnamed buttons that share a minted ID shape', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot([
            { ref: { id: `del-1-${gen}`, revision: '' }, role: 'button', testId: 'delete-a1b2c3d4' },
            { ref: { id: `del-2-${gen}`, revision: '' }, role: 'button', testId: 'delete-d4c3b2a1' },
          ]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'button remounted', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `del-1-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'deleted' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('delete first item');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(2);
    expect(performedIds).toEqual([tappedId, `del-1-${counts.observe}`]);
    expect(performedIds[1]).not.toBe(performedIds[0]);
  });

  it('fails closed instead of guessing by position when uncontained identical twins go stale', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          return snapshot(
            Array.from({ length: 3 }, (_, index) => ({
              ref: { id: `add-${index}-${gen}`, revision: '' },
              role: 'button',
              name: 'Add',
            })),
          );
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'shifted under pointer', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `add-1-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'added' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('tap second add');
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(counts.perform).toBe(1);
    expect(performedIds).toEqual([tappedId]);
  });
});
