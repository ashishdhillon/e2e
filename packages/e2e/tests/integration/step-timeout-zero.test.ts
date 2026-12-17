/** A step with timeout: 0 still respects the test phase and Node's longest timer. */

import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { MAX_TIMER_MS } from '@e2e-dev/core/lib/internal/time';
import { web } from '@e2e-dev/web';
import { createFakeEngine, type RecordedOperation } from '../helpers/fake-engine.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { resultByTitle, runProject, runProjectWithConfigFile, workerConfigSource } from '../helpers/run-project.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

function counter(): ScriptedNode[] {
  const count: ScriptedNode = { id: 'count', role: 'status', name: 'Count', text: '0' };
  return [
    { id: 'increment', role: 'button', name: 'Increment', on: () => { count.text = String(Number(count.text) + 1); } },
    count,
  ];
}

/** Every budget the engine got is finite, and the `timeout: 0` tap's locate got the longest timer Node keeps. */
function expectFiniteBudgets(operations: readonly RecordedOperation[]): void {
  const budgets = operations.filter((operation) => operation.method === 'locate').map((operation) => operation.timeoutMs);
  for (const budget of budgets) {
    expect(Number.isFinite(budget)).toBe(true);
    expect(budget).toBeLessThanOrEqual(MAX_TIMER_MS);
  }
  expect(budgets).toContain(MAX_TIMER_MS);
}

const MADE_CONTEXT = `import { test, expect } from 'e2e';

test('taps with timeout 0 in a made context', async ({ app, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/');
  await guest.screen.getByRole('button', 'Increment').tap({ timeout: 0 });
  await expect(guest.screen.getByRole('status', 'Count')).toHaveText('1');
});
`;

describe('timeout: 0 for standalone and test clients', { timeout: 120_000 }, () => {
  let dir = '';
  let app: FixtureApp;

  beforeAll(async () => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'timeout-zero-'));
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('sends the fake engine a finite budget from an @e2e-dev/core context', async () => {
    const fake = createFakeEngine({ scene: counter });
    await using context = await launch(fake.engine, { cwd: dir });
    await context.screen.navigate('/');
    await context.screen.getByRole('button', 'Increment').tap({ timeout: 0 });
    expect(await context.screen.getByRole('status', 'Count').textContent()).toBe('1');
    expectFiniteBudgets(fake.operations);
  });

  it('bounds the named client by the test deadline', async () => {
    const fake = createFakeEngine({ scene: counter });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': MADE_CONTEXT }, { config: engineConfig(fake.engine, { timeout: 10_000 }) });
    try {
      expect(resultByTitle(outcome, 'taps with timeout 0 in a made context').status).toBe('passed');
      const locate = fake.operations.find((operation) => operation.handle === 1 && operation.method === 'locate');
      expect(locate?.timeoutMs).toBeGreaterThan(0);
      expect(locate?.timeoutMs).toBeLessThanOrEqual(10_000);
    } finally {
      project.cleanup();
    }
  });

  it('taps in a real browser from an @e2e-dev/core context', async () => {
    await using context = await launch(web({ app: { url: app.url } }), { cwd: dir });
    await context.screen.navigate('/');
    await context.screen.getByRole('button', 'Increment').tap({ timeout: 0 });
    expect(await context.screen.getByRole('status', 'Counter').textContent()).toBe('1');
  });

  it('taps in a real browser from a named client in e2e run', async () => {
    const { outcome, project } = await runProjectWithConfigFile(
      { 'tests/one.e2e.ts': MADE_CONTEXT.replace("getByRole('status', 'Count')", "getByRole('status', 'Counter')") },
      { appUrl: app.url, configSource: workerConfigSource(1, "\n  cache: 'off',\n  timeout: 60_000,") },
    );
    try {
      const result = resultByTitle(outcome, 'taps with timeout 0 in a made context');
      expect(result.attempts[0]?.error).toBeUndefined();
      expect(result.status).toBe('passed');
    } finally {
      project.cleanup();
    }
  });
});
