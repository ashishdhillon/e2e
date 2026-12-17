import { expect, it } from 'vitest';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

it('retires the shared runtime if a second context fails to close', async () => {
  const fake = createFakeEngine({
    onClose: (index) => { if (index === 1) throw new Error('disposal refused'); },
  });
  const suite = `import { test, expect } from 'e2e';
    test('reuse', async ({ launch }) => {
      const bob = await launch({ name: 'bob' });
      await expect(bob.dispose()).rejects.toThrow('disposal refused');
      await expect(launch({ name: 'carol' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'reuse').attempts[0]!;
    expect(attempt.error).toBeUndefined();
    expect(attempt.cleanup).toBe('failed');
    expect(attempt.secondaryErrors.map((error) => error.message)).toEqual([expect.stringContaining('disposal refused')]);
    expect(fake.stats()).toMatchObject({ opens: 2, disposes: 1 });
  } finally {
    project.cleanup();
  }
});

it('replaces the runtime when a guest is still flushing at the cleanup deadline', async () => {
  const fake = createFakeEngine({ onFlush: (index) => index === 1 ? new Promise<void>(() => {}) : undefined });
  const { outcome, project } = await runProject({
    'tests/reuse.e2e.ts': `import { test } from 'e2e';
      test('first', async ({ launch }) => { await launch({ name: 'guest' }); });
      test('next', async () => {});`,
  }, { config: engineConfig(fake.engine, { cleanupTimeout: 200 }) });
  try {
    expect(resultByTitle(outcome, 'first').attempts[0]?.secondaryErrors).toContainEqual(expect.objectContaining({ code: 'CLEANUP_TIMEOUT' }));
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(fake.stats().starts).toBe(2);
  } finally {
    project.cleanup();
  }
});

/** The next test must reuse the healthy site runtime even if the phone never responds. */
async function crossTargetAttempt(behavior: FakeEngineBehavior, body: string, next = '') {
  const site = createFakeEngine();
  const phone = createFakeEngine({ preparedWorkers: 1, ...behavior });
  const singlePhone: typeof phone.engine = {
    ...phone.engine,
    provision: async (options) => ({ ...await phone.engine.provision!(options), limit: 1 }),
  };
  const { outcome, project } = await runProject({
    'tests/reuse.e2e.ts': `import { test, expect } from 'e2e';
      test('first', async ({ launch }) => { ${body} });
      test('next', { timeout: 3000 }, async ({ launch }) => { ${next} });`,
  }, {
    runOptions: { targetIds: ['site'] },
    config: { cleanupTimeout: 200, targets: [
      { name: 'site', engine: site.engine },
      { name: 'phone', engine: singlePhone },
    ] },
  });
  try {
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(site.stats().starts).toBe(1);
    return resultByTitle(outcome, 'first').attempts[0]!;
  } finally {
    project.cleanup();
  }
}

it.each(['slow', 'stuck'])('gives each %s cross-target cleanup phase its own timeout and keeps the primary runtime', async (mode) => {
  const cleanup = () => new Promise<void>((resolve) => {
    if (mode === 'slow') setTimeout(resolve, 100);
  });
  const first = await crossTargetAttempt({ onClose: cleanup, onDispose: cleanup, onPrepareDispose: cleanup },
    "await launch({ name: 'buyer', target: 'phone' });",
    mode === 'stuck' ? "await expect(launch({ name: 'another', target: 'phone' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: true });" : '');
  expect(first.error).toBeUndefined();
  expect(first.cleanup).toBe(mode === 'slow' ? 'complete' : 'failed');
  expect(first.secondaryErrors).toMatchObject(mode === 'slow' ? [] : [
    { code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('context "buyer": disposing the handle') },
    { code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('context "buyer": disposing the engine runtime') },
    { code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('context "buyer": releasing what engine fake prepared') },
  ]);
});

it('keeps the primary runtime when provisioning a guest ignores cancellation', async () => {
  const first = await crossTargetAttempt({ onPrepare: () => new Promise<void>(() => {}) },
    "launch({ name: 'buyer', target: 'phone' }); await new Promise(setImmediate);",
    "await expect(launch({ name: 'buyer', target: 'phone' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: true });");
  expect(first.error?.code).toBe('STEP_NOT_AWAITED');
  expect(first.secondaryErrors).toMatchObject([{ code: 'CLEANUP_TIMEOUT' }]);
});

it('remembers a failed startup for all independent tests on this worker', async () => {
  const fake = createFakeEngine({ onStart: () => { throw new Error('startup refused'); } });
  const suite = `import { test } from 'e2e';
    for (const name of ['one', 'two', 'three']) test(name, async () => {});`;
  const { outcome, project } = await runProject({ 'tests/boot.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    for (const name of ['one', 'two', 'three']) {
      expect(resultByTitle(outcome, name).attempts[0]?.error?.message).toContain('startup refused');
    }
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 0 });
  } finally {
    project.cleanup();
  }
});

it('retries a timed-out launch on a fresh runtime', async () => {
  const fake = createFakeEngine({
    onOpen: ({ signal }, index) => {
      if (index === 0) return new Promise<void>((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 5)));
    },
  });
  const { outcome, project } = await runProject({
    'tests/retry.e2e.ts': "import { test } from 'e2e'; test('launch', async () => {});",
  }, { config: engineConfig(fake.engine, { retries: 1, launchTimeout: 200 }) });
  try {
    const result = resultByTitle(outcome, 'launch');
    expect(result.attempts[0]?.error?.code).toBe('LAUNCH_TIMEOUT');
    expect(result.status).toBe('flaky');
    expect(fake.stats().starts).toBe(2);
  } finally {
    project.cleanup();
  }
});

it('reports a failed runtime close once and replaces it before the next test', async () => {
  const fake = createFakeEngine({
    storage: true,
    onClose: (index) => { if (index === 0) throw new Error('first disposal failed'); },
    onDispose: () => { if (fake.stats().disposes === 1) throw new Error('runtime close failed'); },
  });
  const suite = `import { test } from 'e2e';
    test('first', async ({ context }) => { await context.storage.get(); });
    test('next', async ({ context }) => { await context.storage.get(); });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    expect(resultByTitle(outcome, 'first').attempts[0]?.cleanup).toBe('failed');
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(outcome.report.run.errors).toMatchObject([{ phase: 'cleanup', message: expect.stringContaining('runtime close failed') }]);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, disposes: 2 });
  } finally {
    project.cleanup();
  }
});
