/**
 * `app.logs` and `app.errors` through the runner: each retry, serial group
 * member, and named client reads only its own entries,
 * while the report's app log keeps the trace's.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEngine, type Engine } from '@e2e-dev/core/lib/engine/index';
import type { RunOutcome } from '../../src/run/runner.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject } from '../helpers/run-project.ts';
import { snapshot } from '../helpers/snapshot.ts';

const SUITE = `import { test } from 'e2e';

const facts = (globalThis.appLogFacts ??= {});
const read = async (app) => ({
  logs: (await app.logs.snapshot()).map((entry) => entry.level + ' ' + entry.text),
  errors: (await app.errors.snapshot()).map((error) => error.name + ': ' + error.message),
});

test('starts each retry with none', { retries: 1 }, async ({ app, screen }) => {
  globalThis.appLogTries = (globalThis.appLogTries ?? 0) + 1;
  await screen.navigate('/try-' + globalThis.appLogTries);
  (facts.retries ??= []).push(await read(app));
  if (globalThis.appLogTries === 1) throw new Error('the first try fails');
});

test.describe('members', { serial: true }, () => {
  test('first member', async ({ app, screen }) => {
    await screen.navigate('/one');
    facts.first = await read(app);
  });

  test('second member', async ({ app, screen }) => {
    await screen.navigate('/two');
    facts.second = await read(app);
  });
});

test('reads its own context only', async ({ app, screen, launch }) => {
  await screen.navigate('/own');
  const made = await launch({ name: 'made' });
  await made.screen.navigate('/made');
  facts.own = await read(app);
  facts.made = await read(made.app);
});
`;

/** An engine whose every handle logs as it opens and on every navigation; a made context opens a handle of its own. */
function loggingEngine(): Engine {
  return defineEngine({
    name: 'logging',
    version: '1.0.0',
    platform: 'custom',
    start: async () => ({
      launch: async ({ onEvent }) => {
        onEvent?.({ type: 'console', level: 'debug', text: 'started' });
        onEvent?.({ type: 'system', level: 'warning', text: '[engine] handle ready' });
        return {
          baseUrl: 'http://127.0.0.1:4599',
          logs: true,
          errors: true,
          observe: async () => snapshot([]),
          navigate: async ({ url }) => {
            const { pathname } = new URL(url, 'http://127.0.0.1:4599');
            onEvent?.({ type: 'console', level: 'warning', text: `opened ${pathname}` });
            onEvent?.({ type: 'pageError', text: `failed ${pathname}`, error: { name: 'RangeError', message: `failed ${pathname}`, stack: '' } });
          },
          dispose: async () => undefined,
        };
      },
      dispose: async () => undefined,
    }),
  });
}

interface Read {
  readonly logs: readonly string[];
  readonly errors: readonly string[];
}

interface Globals {
  appLogFacts?: { retries?: Read[]; first?: Read; second?: Read; own?: Read; made?: Read };
  appLogTries?: number;
}
const globals = globalThis as Globals;

describe('app.logs and app.errors in a run', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    delete globals.appLogFacts;
    delete globals.appLogTries;
    project = createProject({ 'tests/logs.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      config: { targets: [{ name: 'logging', engine: loggingEngine() }], cache: 'off' },
    });
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('starts each retry with none of the attempt before', () => {
    expect(resultByTitle(outcome, 'starts each retry with none').status).toBe('flaky');
    expect(globals.appLogFacts?.retries).toEqual([
      { logs: ['debug started', 'warning opened /try-1'], errors: ['RangeError: failed /try-1'] },
      { logs: ['debug started', 'warning opened /try-2'], errors: ['RangeError: failed /try-2'] },
    ]);
  });

  it('gives each serial group member what the app did while that member ran', () => {
    expect(globals.appLogFacts?.first).toEqual({ logs: ['debug started', 'warning opened /one'], errors: ['RangeError: failed /one'] });
    expect(globals.appLogFacts?.second).toEqual({ logs: ['warning opened /two'], errors: ['RangeError: failed /two'] });
  });

  it('keeps a made context\'s entries apart from the test\'s own', () => {
    expect(resultByTitle(outcome, 'reads its own context only').status).toBe('passed');
    expect(globals.appLogFacts?.own).toEqual({ logs: ['debug started', 'warning opened /own'], errors: ['RangeError: failed /own'] });
    expect(globals.appLogFacts?.made).toEqual({ logs: ['debug started', 'warning opened /made'], errors: ['RangeError: failed /made'] });
  });

  it('keeps the trace\'s app log as before: system lines in, debug entries out', () => {
    const attempt = resultByTitle(outcome, 'reads its own context only').attempts[0]!;
    expect(attempt.appLog?.map(({ source, level, text }) => `${source} ${level} ${text}`)).toEqual([
      'system warning [engine] handle ready',
      'console warning opened /own',
      'error error failed /own',
    ]);
    expect(attempt.steps.filter((step) => step.api.endsWith('.snapshot')).map((step) => [step.actor, step.kind, step.api])).toEqual([
      [undefined, 'resource', 'app.logs.snapshot'],
      [undefined, 'resource', 'app.errors.snapshot'],
      ['made', 'resource', 'app.logs.snapshot'],
      ['made', 'resource', 'app.errors.snapshot'],
    ]);
    assertValidReport(outcome.report);
  });
});
