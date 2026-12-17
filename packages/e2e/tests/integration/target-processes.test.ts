/**
 * Which services a run starts for the targets `--target` selects: every
 * service without `autoStart: false`, plus each one a selected target's
 * engine opens or lists in `needs`, once however many targets name it. A run
 * that fails before its tests start, or never begins, starts none.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineService, server } from '../../src/index.ts';
import type { E2EConfig } from '../../src/run-types.ts';
import type { RunEvent } from '../../src/run/events.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { createProject, runExisting } from '../helpers/run-project.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { STARTUP_SCRIPTS } from '../helpers/startup-scripts.ts';

const FILES = {
  'tests/selected.e2e.ts': `import { test } from 'e2e';
test('selected test', async () => {});
`,
  ...STARTUP_SCRIPTS,
};

/**
 * Satya's config: two browsers on the `frontend` server, a staging target on
 * a fixed URL, and an iOS target that needs the `backend` server. `mailbox`
 * starts in every run. Each service logs its name to `startup.log`.
 */
function config(dir: string): Pick<E2EConfig, 'services' | 'targets'> {
  /** A server that logs `name` and serves `ready` on the port the run picks. */
  const logging = (name: string) => server({
    executable: process.execPath,
    args: ({ port }) => ['-e', `require('node:fs').appendFileSync('startup.log', '${name}\\n'); require('node:http').createServer((_q, r) => r.end('ready')).listen(${port}, '127.0.0.1');`],
    autoStart: false,
  });
  const backend = logging('backend');
  return {
    services: {
      frontend: logging('frontend'),
      backend,
      unused: logging('unused'),
      mailbox: defineService({
        async *start() {
          const { appendFileSync } = await import('node:fs');
          appendFileSync(path.join(dir, 'startup.log'), 'mailbox\n');
          yield { address: 'inbox@example.test' };
        },
      }),
    },
    targets: [
      { name: 'chromium', engine: createFakeEngine({ app: { service: 'frontend' } }).engine },
      { name: 'firefox', engine: createFakeEngine({ app: { service: 'frontend' } }).engine },
      { name: 'staging', engine: createFakeEngine({ app: { url: 'https://staging.example.com' } }).engine },
      { name: 'ios', engine: createFakeEngine({ platform: 'ios', app: {} }).engine, needs: { backend } },
    ],
  };
}

/** The target names `run-started` carried, which the list reporter prints in its header. */
function startedTargets(events: readonly RunEvent[]): readonly string[] | undefined {
  const started = events.find((event) => event.type === 'run-started');
  return started?.type === 'run-started' ? started.targets : undefined;
}

/** What started, in order. */
const startupLines = (dir: string): string[] => existsSync(path.join(dir, 'startup.log')) ? readFileSync(path.join(dir, 'startup.log'), 'utf8').trim().split('\n') : [];

describe('service selection by target', () => {
  it.each([
    { selected: ['staging'], started: ['mailbox'] },
    { selected: ['ios'], started: ['backend', 'mailbox'] },
    { selected: ['firefox', 'chromium', 'firefox'], started: ['frontend', 'mailbox'] },
    { selected: ['chromium', 'ios'], started: ['frontend', 'backend', 'mailbox'] },
  ])('starts $started for --target $selected', async ({ selected, started }) => {
    const project = createProject(FILES);
    const events: RunEvent[] = [];
    try {
      const outcome = await runExisting(project, {
        config: config(project.dir),
        runOptions: { targetIds: selected, onEvent: (event) => { events.push(event); } },
      });
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.results.map((result) => result.target.name)).toEqual(['chromium', 'firefox', 'staging', 'ios'].filter((name) => selected.includes(name)));
      expect(startupLines(project.dir)).toEqual(started);
      expect(startedTargets(events)).toEqual(['chromium', 'firefox', 'staging', 'ios'].filter((name) => selected.includes(name)));
      expect(outcome.report.run.targets.map((target) => [target.id, target.appIdentity])).toEqual([
        ['chromium', 'service:frontend'],
        ['firefox', 'service:frontend'],
        ['staging', undefined],
        ['ios', undefined],
      ]);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('hands one frontend URL to both browsers of a run', async () => {
    const project = createProject(FILES);
    try {
      const { engine: chromium, starts: chromiumStarts } = createFakeEngine({ app: { service: 'frontend' } });
      const { engine: firefox, starts: firefoxStarts } = createFakeEngine({ app: { service: 'frontend' } });
      const base = config(project.dir);
      const outcome = await runExisting(project, {
        config: { ...base, targets: [{ name: 'chromium', engine: chromium }, { name: 'firefox', engine: firefox }] },
      });
      expect(outcome.report.run.errors).toEqual([]);
      const url = (starts: typeof chromiumStarts) => (starts[0]?.services?.['frontend'] as { url?: string } | undefined)?.url;
      expect(url(chromiumStarts)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(url(firefoxStarts)).toBe(url(chromiumStarts));
      expect(startupLines(project.dir)).toEqual(['frontend', 'mailbox']);
    } finally {
      project.cleanup();
    }
  });

  it('copies inheritEnv variables from the environment the run is given', async () => {
    const project = createProject(FILES);
    const script = `require('node:fs').writeFileSync('inherited.txt', String(process.env.E2E_TEST_RUN_VALUE));
require('node:http').createServer((_request, response) => response.end('ready')).listen(Number(process.argv[1]), '127.0.0.1');`;
    try {
      const outcome = await runExisting(project, {
        config: {
          services: { app: server({ executable: process.execPath, args: ({ port }) => ['-e', script, String(port)], inheritEnv: ['E2E_TEST_RUN_VALUE'] }) },
          targets: [{ name: 'fake', engine: createFakeEngine({ app: { service: 'app' } }).engine }],
        },
        runOptions: { env: { ...process.env, CI: '', E2E_TEST_RUN_VALUE: 'per-run' } },
      });
      expect(outcome.report.run.errors).toEqual([]);
      expect(readFileSync(path.join(project.dir, 'inherited.txt'), 'utf8')).toBe('per-run');
    } finally {
      project.cleanup();
    }
  });

  it('rejects an unknown target with its suggestion before starting any service', async () => {
    const project = createProject(FILES);
    const events: RunEvent[] = [];
    try {
      const outcome = await runExisting(project, {
        config: config(project.dir),
        runOptions: { targetIds: ['chromium', 'stagng'], onEvent: (event) => { events.push(event); } },
      });
      expect(outcome.exitCode).toBe(2);
      expect(startedTargets(events)).toEqual(['chromium', 'firefox', 'staging', 'ios']);
      expect(outcome.results).toEqual([]);
      expect(outcome.report.run.errors).toEqual([
        expect.objectContaining({
          code: 'UNKNOWN_TARGET',
          phase: 'collection',
          message: 'unknown target ID "stagng"; the config declares "chromium", "firefox", "staging", "ios"; did you mean "staging"?',
        }),
      ]);
      expect(startupLines(project.dir)).toEqual([]);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('preserves an initial interrupt before validating target IDs or starting services', async () => {
    const project = createProject(FILES);
    try {
      const outcome = await runExisting(project, {
        config: config(project.dir),
        runOptions: { targetIds: ['unknown'], interruptSignal: AbortSignal.abort() },
      });
      expect(outcome.status).toBe('interrupted');
      expect(outcome.results).toEqual([]);
      expect(outcome.report.run.errors).toEqual([]);
      expect(startupLines(project.dir)).toEqual([]);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});
