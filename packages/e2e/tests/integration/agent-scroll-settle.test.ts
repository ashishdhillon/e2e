/** Scrolling to text settles each page once, including on a zero-turn replay. */

import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const SUITE = `import { test, expect } from 'e2e';
test('reaches and taps the row', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('reach and tap the final row');
  await expect(screen.getByRole('status', { name: 'Result' })).toHaveText('tapped');
});`;

describe('the look after scrolling to text', () => {
  it.each([0, 2])('keeps the stability check without another change wait after %i pages', async (pages) => {
    let observations = 0;
    let afterScroll = 0;
    let executorCalls = 0;
    let observationsAtLastSwipe = 0;
    const beforeTap: number[] = [];
    const fake = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      observe: () => { observations += 1; },
      perform: (_ref, action) => {
        if (action.kind === 'swipe') observationsAtLastSwipe = observations;
        if (action.kind === 'tap') beforeTap.push(observations - observationsAtLastSwipe);
      },
      scene: () => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: pages,
          rect: { x: 0, y: 20, width: 100, height: 40 },
          on: (action) => { if (action.kind === 'tap') result.text = 'tapped'; },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-settle', version: '1',
      async runStep(context) {
        executorCalls += 1;
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const started = observations;
        const screen = await context.observe();
        afterScroll = observations - started;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    const options = {
      appUrl: FAKE_APP_URL,
      config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'device', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } }, cache: 'read-write' as const },
    };
    try {
      const recorded = await runExisting(project, options);
      const replayed = await runExisting(project, options);
      expect(recorded.exitCode, JSON.stringify(recorded.report.run.errors)).toBe(0);
      expect(replayed.exitCode).toBe(0);
      expect(executorCalls).toBe(1);
      const replay = resultByTitle(replayed, 'reaches and taps the row').attempts[0]!.steps.find((step) => step.api === 'agent.act');
      expect(replay?.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 2 });
      expect(afterScroll).toBe(2);
      if (pages > 0) expect(beforeTap).toEqual([4, 4]);
    } finally {
      project.cleanup();
    }
  });

  it('still waits for the final scrollIntoView operation to change the screen', async () => {
    let afterScroll: string | undefined;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['tap', 'swipe', 'scrollIntoView'],
      scene: (stage) => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row',
          rect: { x: 0, y: 900, width: 100, height: 40 },
          on: (action, row) => {
            // The browser scrolls the row in at once; the page reacts to it later.
            if (action.kind === 'scrollIntoView') {
              row.rect = { x: 0, y: 20, width: 100, height: 40 };
              stage.after(250, () => { result.text = 'in view'; });
            }
            if (action.kind === 'tap') result.text = 'tapped';
          },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-into-view',
      async runStep(context) {
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const screen = await context.observe();
        afterScroll = screen.text;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(afterScroll).toContain('in view');
    } finally {
      project.cleanup();
    }
  });

  /**
   * Runs one step that scrolls to "Final row" on `engine` and returns the
   * code of the error the scroll threw and the code the report gives the
   * step, each undefined when there was none. With `stepTimeout`, the step
   * has that timeout. `interrupt` interrupts the run when it aborts.
   */
  async function scrollToFinalRow(
    engine: ReturnType<typeof createFakeEngine>['engine'],
    options: { readonly actionTimeout?: number; readonly stepTimeout?: number; readonly interrupt?: AbortSignal } = {},
  ): Promise<{ thrown: string | undefined; reported: string | undefined }> {
    let thrown: string | undefined;
    const executor: StepExecutor = {
      name: 'scroll-to-row',
      async runStep(context) {
        await context.observe();
        try {
          await context.actions.scrollUntil('Final row', 'down');
        } catch (cause) {
          if (isE2EError(cause)) thrown = cause.code;
          throw cause;
        }
        return { status: 'passed', summary: 'scrolled' };
      },
    };
    const suite = SUITE.replace(/\n  await expect[^\n]*/u, '');
    const project = createProject({
      'tests/scroll.e2e.ts': options.stepTimeout === undefined ? suite : suite.replace("'reach and tap the final row'", `'reach and tap the final row', { timeout: ${String(options.stepTimeout)} }`),
    });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: {
          tests: 'tests/**/*.e2e.ts',
          targets: [{ name: 'surface', engine, app: FAKE_APP }],
          agents: { default: { executor } },
          ...(options.actionTimeout === undefined ? {} : { actionTimeout: options.actionTimeout }),
        },
        ...(options.interrupt === undefined ? {} : { runOptions: { interruptSignal: options.interrupt } }),
      });
      const steps = resultByTitle(outcome, 'reaches and taps the row').attempts.at(-1)?.steps ?? [];
      return { thrown, reported: steps.find((step) => step.api === 'agent.act')?.error?.code };
    } finally {
      project.cleanup();
    }
  }

  it('reads the row again when a windowed list remounted it between the look and the scroll into view', async () => {
    let intoView = 0;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind !== 'scrollIntoView') return;
        intoView += 1;
        if (intoView === 1) throw engineFailure('NODE_STALE', 'the row was remounted', true);
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine)).toEqual({ thrown: undefined, reported: undefined });
    expect(intoView).toBe(2);
  });

  it('gives the scroll into view at most 10 seconds, and finds a row in view whose scroll runs out of time', async () => {
    const timeouts: number[] = [];
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action, call) => {
        if (action.kind !== 'scrollIntoView') return;
        timeouts.push(call.timeoutMs);
        throw engineFailure('OPERATION_TIMEOUT', 'the element was still moving when the time ran out');
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine, { actionTimeout: 30_000 })).toEqual({ thrown: undefined, reported: undefined });
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeLessThanOrEqual(10_000);
  });

  it('fails with the step timeout when the step runs out of time during the scroll into view', async () => {
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: async (_ref, action, call) => {
        if (action.kind !== 'scrollIntoView') return;
        await new Promise((resolve) => setTimeout(resolve, call.timeoutMs));
        throw engineFailure('OPERATION_TIMEOUT', 'the element was still moving when the time ran out');
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine, { stepTimeout: 1_500 })).toEqual({ thrown: 'STEP_TIMEOUT', reported: 'STEP_TIMEOUT' });
  });

  it('does not accept a row hidden while the engine fails to scroll it into view', async () => {
    let swipes = 0;
    const row: ScriptedNode = { id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } };
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind === 'swipe') {
          swipes += 1;
          return;
        }
        row.states = { hidden: true };
        throw engineFailure('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving');
      },
      scene: () => [row],
    });
    expect(await scrollToFinalRow(fake.engine)).toEqual({ thrown: 'LOCATOR_NOT_FOUND', reported: 'LOCATOR_NOT_FOUND' });
    expect(swipes).toBeGreaterThan(0);
  });

  it('fails as cancelled when the run is interrupted while the engine scrolls a row into view', async () => {
    const interrupt = new AbortController();
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind !== 'scrollIntoView') return;
        interrupt.abort();
        throw engineFailure('OPERATION_TIMEOUT', 'the scroll was cut short');
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect((await scrollToFinalRow(fake.engine, { interrupt: interrupt.signal })).thrown).toBe('CANCELLED');
  });

  it('scrolls a moving row into view only once while paging toward it from below the viewport', async () => {
    let intoView = 0;
    let swipes = 0;
    const row: ScriptedNode = { id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 1_200, width: 100, height: 40 } };
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind === 'scrollIntoView') {
          intoView += 1;
          throw engineFailure('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving');
        }
        swipes += 1;
        row.rect = { x: 0, y: swipes >= 2 ? 20 : 900, width: 100, height: 40 };
      },
      scene: () => [row],
    });
    expect(await scrollToFinalRow(fake.engine)).toEqual({ thrown: undefined, reported: undefined });
    expect(intoView).toBe(1);
    expect(swipes).toBe(2);
  });

  it('finds a row in view that keeps moving, when the engine refuses to scroll it into view', async () => {
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind === 'scrollIntoView') throw engineFailure('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving', false);
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine)).toEqual({ thrown: undefined, reported: undefined });
  });

  it('pages once more when the scroll into view leaves a row past the edge, as a device does for a row outside any scroll container', async () => {
    let swipes = 0;
    const row: ScriptedNode = { id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: 1, rect: { x: 0, y: 900, width: 100, height: 40 } };
    const fake = createFakeEngine({
      platform: 'ios',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind !== 'swipe') return;
        swipes += 1;
        if (swipes === 2) row.rect = { x: 0, y: 20, width: 100, height: 40 };
      },
      scene: () => [row],
    });
    expect(await scrollToFinalRow(fake.engine)).toEqual({ thrown: undefined, reported: undefined });
    expect(swipes).toBe(2);
  });
});
