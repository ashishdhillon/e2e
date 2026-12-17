/** A matching end state cannot tell a tap on the wrong control from a cache hit. */

import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { EngineError } from 'e2e/engine';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const SUITE = `import { test, expect } from 'e2e';
test('move', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('move the card');
  await expect(screen.getByRole('status')).toHaveText('Moved');
});
`;

describe('cached action on a stale node', () => {
  it.each(['tap', 'scroll', 'drag', 'drag with reused destination id'])('keeps the test ID on retry for %s', async (action) => {
    const project = createProject({ 'tests/move.e2e.ts': SUITE });
    const target: ScriptedNode = { id: 'original', role: 'button', name: 'Move', testId: 'primary' };
    const status: ScriptedNode = { id: 'status', role: 'status', name: 'Result', text: 'Ready' };
    const attempts: string[] = [];
    const calls: string[][] = [];
    let remount: 'keep' | 'lose' | undefined;
    const fake = createFakeEngine({
      actions: ['tap', 'dragTo', 'swipe'],
      scene: () => [{ id: 'card', role: 'button', name: 'Card' }, target, status],
      perform(ref, operation) {
        attempts.push(operation.kind === 'dragTo' ? operation.target.id : ref.id);
        if (remount && attempts.length === 1) {
          if (action !== 'drag with reused destination id') target.id = 'replacement';
          if (remount === 'lose') delete target.testId;
          throw new EngineError('NODE_STALE', 'remounted', { retryable: true });
        }
        status.text = 'Moved';
      },
    });
    const executor: StepExecutor = {
      name: 'move',
      async runStep(context) {
        calls.push([...attempts]);
        if (remount === undefined) {
          await context.observe();
          const to = { id: target.id };
          if (action === 'tap') await context.actions.tap(to);
          else if (action === 'scroll') await context.actions.scroll('down', to);
          else await context.actions.drag({ id: 'card' }, to);
        } else {
          status.text = 'Moved';
        }
        return { status: 'passed', summary: 'moved' };
      },
    };
    const config = {
      targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }],
      agents: { default: { executor } },
      cache: 'read-write' as const,
    };
    /** Reset the screen for recording or one replay of that recording. */
    const run = async (change?: 'keep' | 'lose', strictCache = false) => {
      remount = change;
      target.id = 'original';
      target.testId = 'primary';
      status.text = 'Ready';
      attempts.length = 0;
      calls.length = 0;
      const outcome = await runExisting(project, { config, runOptions: { strictCache } });
      return resultByTitle(outcome, 'move').attempts[0]!.steps.find((step) => step.api === 'agent.act')!;
    };
    try {
      expect((await run()).cache?.write).toBe('saved');
      expect((await run('keep', true)).cache?.mode).toBe('self-finalized');
      expect(attempts).toEqual(['original', action === 'drag with reused destination id' ? 'original' : 'replacement']);
      expect(calls).toEqual([]);

      const strict = await run('lose', true);
      expect(attempts).toEqual(['original']);
      expect(strict.error?.code).toBe('REPLAY_STALE');
      expect(calls).toEqual([]);

      const normal = await run('lose');
      expect(calls).toEqual([['original']]);
      expect(attempts).toEqual(['original']);
      expect(normal.cache).toMatchObject({ mode: 'missed', replayedActions: 0 });
    } finally {
      project.cleanup();
    }
  }, 60_000);

  // The drag case retries through the drop target's lookup, which the stale source's relocation never checks.
  it.each(['tap', 'drag', 'drag with reused destination id'])('keeps a placeholder the recording did not capture on retry for %s', async (action) => {
    const project = createProject({ 'tests/move.e2e.ts': SUITE });
    const field: ScriptedNode = { id: 'original', role: 'textbox', name: 'Address' };
    const status: ScriptedNode = { id: 'status', role: 'status', name: 'Result', text: 'Ready' };
    const attempts: string[] = [];
    const calls: string[][] = [];
    const replacementId = action === 'drag with reused destination id' ? 'original' : 'replacement';
    let replacementPlaceholder: string | undefined;
    const fake = createFakeEngine({
      actions: ['tap', 'dragTo'],
      scene: () => [{ id: 'card', role: 'button', name: 'Card' }, field, status],
      perform(ref, operation) {
        attempts.push(operation.kind === 'dragTo' ? operation.target.id : ref.id);
        if (replacementPlaceholder !== undefined && attempts.length === 1) {
          field.id = replacementId;
          field.attributes = { placeholder: replacementPlaceholder };
          throw new EngineError('NODE_STALE', 'remounted', { retryable: true });
        }
        status.text = 'Moved';
      },
    });
    const executor: StepExecutor = {
      name: 'move',
      async runStep(context) {
        calls.push([...attempts]);
        if (replacementPlaceholder === undefined) {
          await context.observe();
          if (action === 'tap') await context.actions.tap({ id: field.id });
          else await context.actions.drag({ id: 'card' }, { id: field.id });
        } else {
          status.text = 'Moved';
        }
        return { status: 'passed', summary: 'moved' };
      },
    };
    const config = {
      targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }],
      agents: { default: { executor } },
      cache: 'read-write' as const,
    };
    const act = async (strictCache: boolean) => {
      const outcome = await runExisting(project, { config, runOptions: { strictCache } });
      return resultByTitle(outcome, 'move').attempts[0]!.steps.find((entry) => entry.api === 'agent.act')!;
    };
    const replay = async (placeholder: string, strictCache: boolean) => {
      replacementPlaceholder = placeholder;
      field.id = 'original';
      field.attributes = { placeholder: 'Billing address' };
      status.text = 'Ready';
      attempts.length = 0;
      calls.length = 0;
      return act(strictCache);
    };
    try {
      // Recorded before the app gave the field a placeholder.
      expect((await act(false)).cache?.write).toBe('saved');
      expect((await replay('Billing address', true)).cache?.mode).toBe('self-finalized');
      expect(attempts).toEqual(['original', replacementId]);
      expect(calls).toEqual([]);

      const step = await replay('Shipping address', true);
      expect(attempts).toEqual(['original']);
      expect(step.error?.code).toBe('REPLAY_STALE');
      expect(calls).toEqual([]);

      const normal = await replay('Shipping address', false);
      expect(attempts).toEqual(['original']);
      expect(calls).toEqual([['original']]);
      expect(normal.cache).toMatchObject({ mode: 'missed', replayedActions: 0 });
    } finally {
      project.cleanup();
    }
  }, 60_000);
});
