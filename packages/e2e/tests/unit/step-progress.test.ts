/** StepRecorder's live progress beyond the records: what a reporter hears while a step runs. */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { reportProgress, type StepProgress } from '../../src/run/records.ts';
import { AgentError } from '@e2e-dev/core/lib/agent/error';

function recorder(): { steps: StepRecorder; heard: StepProgress[] } {
  const heard: StepProgress[] = [];
  return { steps: new StepRecorder('attempt', { onProgress: reportProgress('attempt', 0, (progress) => heard.push(progress)) }), heard };
}

describe('StepRecorder.replaying', () => {
  it('tells reporters the cache took the step and handed it to the model, recording nothing', async () => {
    const { steps, heard } = recorder();
    await steps.run('agent', 'agent.act', 'pay', async () => {
      steps.replaying(true);
      steps.replaying(false);
    });
    expect(heard).toMatchObject([
      { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' },
      { phase: 'replay', api: 'agent.act', active: true },
      { phase: 'replay', api: 'agent.act', active: false },
      expect.objectContaining({ phase: 'end', api: 'agent.act', modelCalls: 0 }),
    ]);
    expect(steps.all()[0]?.events).toEqual([]);
  });

  it('says nothing outside a running step', async () => {
    const { steps, heard } = recorder();
    steps.replaying(true);
    let late: (() => void) | undefined;
    await expect(
      steps.run('agent', 'agent.act', 'pay', async () => {
        late = () => steps.replaying(false);
        throw new Error('step timed out');
      }),
    ).rejects.toThrow('step timed out');
    late?.();
    expect(heard.map((progress) => progress.phase)).toEqual(['start', 'end']);
  });
});

/** The frame a stack keeps when a timer rejected the work: none in the project. */
const TIMER_FRAME = '    at listOnTimeout (node:internal/timers:644:9)';

describe('StepRecorder step source', () => {
  it('names the test line the step was called from when it knows the project root, and nothing otherwise', async () => {
    // The tests directory stands in for a project root: the runner's own frames lie outside it, as they do in a real project.
    const located = new StepRecorder('attempt', { projectRoot: path.join(process.cwd(), 'tests') });
    await located.run('locator', 'locator.tap', 'tap', async () => undefined);
    expect(located.all()[0]?.source?.file).toBe('unit/step-progress.test.ts');
    const { steps } = recorder();
    await steps.run('locator', 'locator.tap', 'tap', async () => undefined);
    expect(steps.all()[0]?.source).toBeUndefined();
  });

  it('gives its call line to a failure whose stack names no project line, on the step and on the attempt that fails with it', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    for (const thrown of [new TestError('ASSERTION_FAILED', 'wrong text'), new Error('boom')]) {
      thrown.stack = `${thrown.name}: ${thrown.message}\n${TIMER_FRAME}`;
      await steps.run('assertion', 'expect.toHaveText', 'status', async () => { throw thrown; }).catch(() => undefined);
      const step = steps.all().at(-1);
      expect(step?.error?.source).toMatchObject({ file: 'unit/step-progress.test.ts', line: step?.source?.line });
      // The attempt classifies what the step threw again: a plain error gets a new wrapper there, with another stack.
      expect(steps.sourceOf(thrown)).toEqual(step?.error?.source);
    }
  });

  it('carries the line of a step that rejected with a string or another primitive to the attempt, and throws the value on as it was', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    for (const thrown of ['out of stock', 404, undefined]) {
      const caught: unknown = await steps.group('Check out', () => { throw thrown; }).catch((error: unknown) => error);
      expect(caught).toBe(thrown);
      const step = steps.all().at(-1);
      expect(step?.error).toMatchObject({ code: 'ERROR', source: { file: 'unit/step-progress.test.ts', line: step?.source?.line } });
      expect(steps.sourceOf(thrown)).toEqual(step?.error?.source);
    }
    expect(steps.sourceOf('never thrown')).toBeUndefined();
  });

  it('names the step that failed last when one error fails two steps in turn', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const shared = new TestError('ASSERTION_FAILED', 'wrong text');
    shared.stack = `TestError: wrong text\n${TIMER_FRAME}`;
    const rejected = Promise.reject(shared);
    await steps.group('caught', () => rejected).catch(() => undefined);
    await steps.group('thrown on', () => rejected).catch(() => undefined);
    const [first, second] = steps.all();
    expect(first?.error?.source).toEqual(first?.source);
    expect(second?.error?.source).toEqual(second?.source);
    expect(second?.source?.line).not.toBe(first?.source?.line);
    expect(steps.sourceOf(shared)).toEqual(second?.source);
  });

  it('keeps the line of the innermost failed step for the steps around it and for an error that wraps what it threw', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const inner = new TestError('ASSERTION_FAILED', 'wrong text');
    inner.stack = `TestError: wrong text\n${TIMER_FRAME}`;
    const wrapper = new TestError('ASSERTION_FAILED', 'never passed', { cause: inner });
    wrapper.stack = `TestError: never passed\n${TIMER_FRAME}`;
    await steps
      .group('outer', async () => {
        await steps.run('assertion', 'expect.toHaveText', 'status', async () => { throw inner; }).catch(() => undefined);
        throw wrapper;
      })
      .catch(() => undefined);
    const [outer, assertion] = steps.all();
    expect(assertion?.error?.source).toEqual(assertion?.source);
    expect(assertion?.source?.line).not.toBe(outer?.source?.line);
    expect(outer?.error?.source).toEqual(assertion?.source);
    expect(steps.sourceOf(wrapper)).toEqual(assertion?.source);
    // A later step that fails with the same wrapper did not run that assertion: the line is its own.
    await steps.group('later', () => { throw wrapper; }).catch(() => undefined);
    const later = steps.all().at(-1);
    expect(later?.error?.source).toEqual(later?.source);
    expect(steps.sourceOf(wrapper)).toEqual(later?.source);
  });

  it('reports the line of a step that failed inside another call, such as a hook of it, on that call too', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const thrown = new TestError('ASSERTION_FAILED', 'wrong text');
    thrown.stack = `TestError: wrong text\n${TIMER_FRAME}`;
    await steps
      .run('locator', 'locator.tap', 'button', async () => {
        await steps.run('assertion', 'expect.toHaveText', 'status', async () => { throw thrown; });
      })
      .catch(() => undefined);
    const [tap, assertion] = steps.all();
    expect(assertion?.source?.line).not.toBe(tap?.source?.line);
    expect(tap?.error?.source).toEqual(assertion?.source);
    expect(steps.sourceOf(thrown)).toEqual(assertion?.source);
  });

  it('keeps the innermost assertion line across nested test.step > toPass > test.step rethrows', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const inner = new TestError('ASSERTION_FAILED', 'wrong text');
    inner.stack = `TestError: wrong text\n${TIMER_FRAME}`;
    const wrapper = new TestError('ASSERTION_FAILED', 'never passed', { cause: inner });
    wrapper.stack = `TestError: never passed\n${TIMER_FRAME}`;
    await steps
      .group('outer', async () => {
        // toPass is no step: it fails with an error of its own that wraps what its last try threw.
        await steps
          .group('inner', async () => {
            await steps.run('assertion', 'expect.toHaveText', 'status', async () => { throw inner; });
          })
          .catch(() => { throw wrapper; });
      })
      .catch(() => undefined);
    const [outer, , assertion] = steps.all();
    expect(assertion?.error?.source).toEqual(assertion?.source);
    expect(assertion?.source?.line).not.toBe(outer?.source?.line);
    expect(outer?.error?.source).toEqual(assertion?.source);
    expect(steps.sourceOf(wrapper)).toEqual(assertion?.source);
  });

  it('reports the line of a made context\'s call that failed inside a call of the test\'s own on that call and on the attempt', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const guest = steps.forContext('guest', {});
    const thrown = new TestError('ASSERTION_FAILED', 'wrong text');
    thrown.stack = `TestError: wrong text\n${TIMER_FRAME}`;
    await steps
      .run('agent', 'agent.act', 'check out', async () => {
        await guest.run('assertion', 'expect.toHaveText', 'status', async () => { throw thrown; });
      })
      .catch(() => undefined);
    const [act, assertion] = steps.all();
    expect(assertion).toMatchObject({ actor: 'guest', api: 'expect.toHaveText' });
    expect(assertion?.error?.source).toEqual(assertion?.source);
    expect(assertion?.source?.line).not.toBe(act?.source?.line);
    expect(act?.error?.source).toEqual(assertion?.source);
    expect(steps.sourceOf(thrown)).toEqual(assertion?.source);
  });

  it('gives an error made with a string as its cause its own line, not that of a step that rejected with the same string', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    let unrelated: Error | undefined;
    await steps
      .group('outer', async () => {
        await steps.group('caught', () => { throw 'oops'; }).catch(() => undefined);
        unrelated = new Error('later', { cause: 'oops' });
        throw unrelated;
      })
      .catch(() => undefined);
    const [outer, caught] = steps.all();
    expect(caught?.error?.source).toEqual(caught?.source);
    expect(steps.sourceOf('oops')).toEqual(caught?.source);
    // The error was made on the line after the caught step's, which its own stack names: the string names no failure of its own.
    expect(outer?.error?.source).toMatchObject({ file: 'unit/step-progress.test.ts', line: (caught?.source?.line ?? 0) + 1 });
    expect(steps.sourceOf(unrelated)).toEqual(outer?.error?.source);
    // Thrown where no step runs, it carries no step's line: the attempt reads its stack.
    expect(steps.sourceOf(new Error('elsewhere', { cause: 'oops' }))).toBeUndefined();
    for (const cause of [404, undefined]) {
      await steps.group('caught', () => { throw cause; }).catch(() => undefined);
      expect(steps.sourceOf(new Error('elsewhere', { cause }))).toBeUndefined();
    }
  });

  it('leaves a step that was cut without a line: the timeout that cut it failed, not the step', async () => {
    const projectRoot = path.join(process.cwd(), 'tests');
    const steps = new StepRecorder('attempt', { projectRoot });
    const cancelled = new TestError('CANCELLED', 'test timed out');
    cancelled.stack = `TestError: test timed out\n${TIMER_FRAME}`;
    await steps.run('locator', 'locator.tap', 'tap', async () => { throw cancelled; }).catch(() => undefined);
    const [step] = steps.all();
    expect(step).toMatchObject({ status: 'cancelled' });
    expect(step?.error?.source).toBeUndefined();
    expect(steps.sourceOf(cancelled)).toBeUndefined();
  });
});

describe('StepRecorder.activity', () => {
  it('announces what the running step waits on, recording nothing', async () => {
    const { steps, heard } = recorder();
    await steps.run('agent', 'agent.act', 'pay', async () => {
      steps.activity('action');
      steps.activity('observe');
    });
    expect(heard).toMatchObject([
      { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' },
      { phase: 'activity', api: 'agent.act', activity: 'action' },
      { phase: 'activity', api: 'agent.act', activity: 'observe' },
      expect.objectContaining({ phase: 'end', api: 'agent.act', modelCalls: 0 }),
    ]);
    expect(steps.all()[0]?.events).toEqual([]);
  });
});

describe('StepRecorder progress identity', () => {
  it('keeps every nested phase attached to its report step and the shared retry attempt', async () => {
    const heard: StepProgress[] = [];
    const steps = new StepRecorder('member-attempt', {
      onProgress: reportProgress('member-attempt', 1, (progress) => heard.push(progress), 'group-attempt'),
    });
    await steps.run('agent', 'agent.act', 'outer', async () => {
      steps.replaying(true);
      await steps.run('agent', 'agent.act', 'inner', async () => {
        steps.activity('observe');
        steps.recordEvent({ kind: 'observation', startedAt: new Date().toISOString(), durationMs: 0, status: 'passed' });
      });
      steps.replaying(false);
    });
    expect(heard.map((progress) => progress.identity?.stepIndex)).toEqual([0, 0, 1, 1, 1, 1, 0, 0]);
    for (const progress of heard) {
      const record = steps.all().find((step) => step.id === progress.identity?.stepId);
      expect(record).toBeDefined();
      expect(progress.identity).toEqual({
        attemptId: 'group-attempt',
        attemptIndex: 1,
        stepId: record!.id,
        stepIndex: record!.index,
      });
    }
  });

  it('tells reporters how the cache took part as the step ends: its mode and reason, nothing else', async () => {
    const { steps, heard } = recorder();
    await steps.run('agent', 'agent.act', 'pay', async () => {
      steps.attachAgentDetails({ cache: { mode: 'missed', reason: 'truncated', replayedActions: 0, totalActions: 2, entry: 'abc' } });
    });
    await steps.run('agent', 'agent.act', 'leave', async () => undefined);
    const ends = heard.filter((progress) => progress.phase === 'end');
    expect(ends[0]).toHaveProperty('cache', { mode: 'missed', reason: 'truncated' });
    expect(ends[1]).not.toHaveProperty('cache');
  });

  it.each([
    { code: 'AUTH_CREDENTIAL_UNAVAILABLE', blocked: true, status: 'blocked' },
    { code: 'CANCELLED', blocked: false, status: 'cancelled' },
  ] as const)('publishes the redacted $status error as the step ends', async ({ code, blocked, status }) => {
    const heard: StepProgress[] = [];
    const steps = new StepRecorder('attempt', {
      onProgress: reportProgress('attempt', 0, (progress) => heard.push(progress)),
      redact: (text) => text.replaceAll('private-value', '[REDACTED]'),
    });
    await expect(steps.run('agent', 'agent.act', 'login', async () => {
      steps.attachAgentDetails({ explanation: 'private-value is unavailable' });
      throw new AgentError(code, 'private-value is unavailable', { blocked });
    })).rejects.toThrow(AgentError);
    expect(heard.at(-1)).toMatchObject({
      phase: 'end',
      identity: { attemptId: 'attempt', attemptIndex: 0, stepId: 'attempt:0', stepIndex: 0 },
      status,
      error: { code, message: '[REDACTED] is unavailable' },
      explanation: '[REDACTED] is unavailable',
    });
    expect(JSON.stringify(heard)).not.toContain('private-value');
    expect(heard.at(-1)).toHaveProperty('error', steps.all()[0]!.error);
  });

  it('records and publishes a label with a secret the test spelled into it redacted', async () => {
    const heard: StepProgress[] = [];
    const steps = new StepRecorder('attempt', {
      onProgress: reportProgress('attempt', 0, (progress) => heard.push(progress)),
      redact: (text) => text.replaceAll('private-value', '[REDACTED]'),
    });
    await steps.run('agent', 'agent.act', 'inspect private-value', async () => undefined);
    expect(steps.all()[0]?.label).toBe('inspect [REDACTED]');
    expect(heard).toMatchObject([
      { phase: 'start', label: 'inspect [REDACTED]' },
      { phase: 'end', label: 'inspect [REDACTED]' },
    ]);
  });
});
