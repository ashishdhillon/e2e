/**
 * Runner<->engine contract tests (`e2e/engine`). Drives the real
 * runner with an instrumented in-memory engine so the guarantees out-of-tree
 * engines rely on - lifecycle order, operation contexts, error mapping,
 * capability gating - can never silently regress.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP, FAKE_APP_URL, FAKE_STORAGE, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { installFakeModel, judgment } from '../helpers/fake-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { freePort } from '../helpers/free-port.ts';
import { contentsUnder, resultByTitle, runProject } from '../helpers/run-project.ts';
import type { E2EConfig } from '../../src/index.ts';
import { TestError, type EngineLaunchOptions } from '@e2e-dev/core/lib/engine/index';
import { secrets } from '@e2e-dev/core/lib/secrets';

const APP_URL = FAKE_APP_URL;

const PASSING_TEST = `import { test } from 'e2e';

test('taps a node', async ({ screen }) => {
  await screen.navigate('/');
  await screen.getByRole('button', { name: 'Submit' }).tap();
});
`;

const OBSERVE_TEST = `import { test } from 'e2e';

test('asserts a node', async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.assert('the Submit button is visible');
});
`;

const WAIT_TEST = `import { test } from 'e2e';

test('waits for a condition', async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.waitFor('the Submit button is enabled', { interval: 100, timeout: 1500 });
});
`;

describe('runner <-> engine contract', () => {
  it(
    'hands start the harness-resolved facts and opens a handle for every attempt',
    async () => {
      const fake = createFakeEngine();
      const { outcome, project } = await runProject(
        { 'tests/contract.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      expect(resultByTitle(outcome, 'taps a node').status).toBe('passed');
      expect(fake.starts).toHaveLength(1);
      const info = fake.starts[0]!;
      expect(info.app.site).toBe('127.0.0.1');
      expect(info.app.origin).toBe(new URL(APP_URL).origin);
      expect((info.app as { baseUrl?: unknown }).baseUrl).toBeUndefined();
      expect((info as { testIdAttribute?: unknown }).testIdAttribute).toBeUndefined();
      expect(info.headed).toBe(false);
      // An engine without prepare hands its workers nothing.
      expect(info.resource).toBeUndefined();

      expect(fake.opens).toHaveLength(1);
      expect(fake.opens[0]!.basicAuth).toBeUndefined();

      const target = outcome.report.run.targets.find((entry) => entry.id === 'fake');
      expect(target?.engine).toEqual({ name: 'fake', version: '1.0.0' });
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'starts the worker once, before the first handle, and disposes it once after the last',
    async () => {
      const fake = createFakeEngine();
      const files = {
        'tests/one.e2e.ts': PASSING_TEST,
        'tests/two.e2e.ts': `import { test } from 'e2e';

test('second test', async ({ screen }) => {
  await screen.navigate('/');
});

test('third test', async ({ screen }) => {
  await screen.navigate('/');
});
`,
      };
      const { outcome, project } = await runProject(files, {
        appUrl: APP_URL,
        config: engineConfig(fake.engine),
      });
      expect(outcome.exitCode).toBe(0);
      const stats = fake.stats();
      expect(stats.starts).toBe(1);
      expect(stats.disposes).toBe(1);
      expect(stats.maxConcurrentHandles).toBe(1);
      expect(stats.opens).toBe(3);
      expect(stats.closes).toBe(3);
      expect(fake.events[0]).toBe('start');
      expect(fake.events.at(-1)).toBe('dispose');
      expect(fake.events.slice(1, -1)).toEqual(['open:0', 'close:0', 'open:1', 'close:1', 'open:2', 'close:2']);
      project.cleanup();
    },
    60_000,
  );

  it(
    'classifies a start failure as infrastructure and never opens a handle',
    async () => {
      const fake = createFakeEngine({
        onStart: () => {
          throw new Error('no device for you');
        },
      });
      // The boot failure is memoized for the worker, so a retry could only record it again.
      const { outcome, project } = await runProject(
        { 'tests/init-fails.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { retries: 2 }) },
      );
      expect(outcome.exitCode).toBe(3);
      expect(fake.stats().opens).toBe(0);
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0]!.error?.category).toBe('infrastructure');
      expect(result.attempts[0]!.error?.message).toContain('no device for you');
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'threads a live EngineCall through every engine call, all on the attempt\'s one handle',
    async () => {
      const fake = createFakeEngine();
      const { outcome, project } = await runProject(
        { 'tests/ops.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      expect(outcome.exitCode).toBe(0);
      expect(fake.operations.length).toBeGreaterThan(2);
      for (const operation of fake.operations) {
        expect(operation.handle, operation.method).toBe(0);
        expect(operation.timeoutMs, operation.method).toBeGreaterThanOrEqual(1);
        expect(operation.abortedAtCall, operation.method).toBe(false);
      }
      project.cleanup();
    },
    60_000,
  );

  it(
    'ends the attempt after a failure and starts a fresh one for the retry',
    async () => {
      const fake = createFakeEngine();
      // Attempts run in fresh module realms, so first-attempt state lives on disk.
      const file = `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

test('flaky against engine', { retries: 1 }, async ({ screen }) => {
  await screen.navigate('/');
  const marker = process.env.ENGINE_CONTRACT_MARKER!;
  if (!existsSync(marker)) {
    writeFileSync(marker, 'attempted');
    throw new Error('first attempt fails');
  }
});
`;
      const marker = `/tmp/e2e-engine-contract-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      process.env['ENGINE_CONTRACT_MARKER'] = marker;
      const { outcome, project } = await runProject(
        { 'tests/retry.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      delete process.env['ENGINE_CONTRACT_MARKER'];
      rmSync(marker, { force: true });
      const result = resultByTitle(outcome, 'flaky against engine');
      expect(result.status).toBe('flaky');
      expect(fake.events.filter((event) => /^(open|close):/.test(event))).toEqual(['open:0', 'close:0', 'open:1', 'close:1']);
      expect(fake.stats().maxConcurrentHandles).toBe(1);
      // Each open names the attempt the report records, so a provider's lease and recording are found by it.
      expect(fake.opens.map((open) => open.id)).toEqual(result.attempts.map((attempt) => attempt.id));
      expect(new Set(fake.opens.map((open) => open.id)).size).toBe(2);
      project.cleanup();
    },
    60_000,
  );

  it(
    'classifies an open EngineError as infrastructure and retries it',
    async () => {
      const fake = createFakeEngine({
        onOpen() {
          throw engineFailure('ENGINE_FAILURE', 'engine exploded');
        },
      });
      const file = PASSING_TEST.replace(
        "test('taps a node',",
        "test('taps a node', { retries: 2 },",
      );
      const { outcome, project } = await runProject(
        { 'tests/launch-fail.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('failed');
      const error = result.attempts[0]!.error;
      expect(error?.phase).toBe('launch');
      expect(error?.category).toBe('infrastructure');
      expect(error?.code).toBe('ENGINE_FAILURE');
      expect(error?.message).toContain('engine exploded');
      expect(result.attempts).toHaveLength(3);
      expect(outcome.exitCode).toBe(3);
      // The fake disposes what each failed open half-opened; the worker survives every retry.
      expect(fake.stats().closes).toBe(3);
      expect(fake.stats().disposes).toBe(1);
      project.cleanup();
    },
    60_000,
  );

  it(
    'reports a test flaky when it passes after an infrastructure failure',
    async () => {
      const fake = createFakeEngine({
        onNavigate(_url, attemptIndex) {
          if (attemptIndex === 0) throw engineFailure('ENGINE_FAILURE', 'daemon request timed out');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/infra-flaky.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { retries: 1 }) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('flaky');
      expect(result.attempts.map((attempt) => [attempt.status, attempt.error?.category])).toEqual([
        ['failed', 'infrastructure'],
        ['passed', undefined],
      ]);
      expect(outcome.exitCode).toBe(0);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'runs a serial group and a setup test once when start fails, whatever their retries',
    async () => {
      const fake = createFakeEngine({
        storage: true,
        onStart: () => {
          throw new Error('no device for you');
        },
      });
      const { outcome, project } = await runProject(
        {
          'tests/auth.setup.e2e.ts': `import { test } from 'e2e';

test.setup('capture session', { sessions: ['acct'] }, async ({ screen, session }) => {
  await screen.navigate('/');
  await session.save('acct');
});
`,
          'tests/uses-session.e2e.ts': `import { test } from 'e2e';

test('consumes session', { session: 'acct' }, async () => {});
`,
          'tests/serial-init-fails.e2e.ts': `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  test('step 1', async () => {});
  test('step 2', async () => {});
});
`,
        },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { retries: 2 }) },
      );
      expect(outcome.exitCode).toBe(3);
      expect(fake.stats().opens).toBe(0);
      const setup = resultByTitle(outcome, 'capture session');
      expect(setup.attempts.map((attempt) => attempt.error?.category)).toEqual(['infrastructure']);
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.attempts.map((attempt) => attempt.error?.category)).toEqual(['infrastructure']);
      project.cleanup();
    },
    60_000,
  );

  it(
    'fails the run as infrastructure when a serial group open throws',
    async () => {
      const fake = createFakeEngine({
        onOpen() {
          throw engineFailure('ENGINE_FAILURE', 'engine exploded');
        },
      });
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true, retries: 2 }, () => {
  test('step 1', async () => {});
  test('step 2', async () => {});
});
`;
      const { outcome, project } = await runProject(
        { 'tests/serial-launch-fail.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      // The first member fails with the launch error, as an ordinary test would; the rest skip behind it.
      expect(resultByTitle(outcome, 'step 1').status).toBe('failed');
      expect(resultByTitle(outcome, 'step 2').skip?.cause).toBe('serial-predecessor-failed');
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.status).toBe('failed');
      expect(group.attempts).toHaveLength(3);
      expect(fake.opens.map((open) => open.id)).toEqual(group.attempts.map((attempt) => attempt.id));
      const attempt = group.attempts[0]!;
      expect(attempt.error?.phase).toBe('launch');
      expect(attempt.error?.category).toBe('infrastructure');
      expect(attempt.members.map((member) => [member.status, member.error?.code])).toEqual([
        ['failed', 'ENGINE_FAILURE'],
        ['skipped', undefined],
      ]);
      expect(outcome.report.run.summary.failed).toBe(1);
      expect(outcome.exitCode).toBe(3);
      expect(outcome.status).toBe('error');
      expect(outcome.report.run.status).toBe('error');
      expect(outcome.report.run.exitCode).toBe(3);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'exits 3 when a serial member fails on an infrastructure error',
    async () => {
      const fake = createFakeEngine({
        onNavigate() {
          throw engineFailure('ENGINE_FAILURE', 'renderer crashed');
        },
      });
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  test('step 1', async ({ screen }) => {
    await screen.navigate('/');
  });
  test('step 2', async () => {});
});
`;
      const { outcome, project } = await runProject(
        { 'tests/serial-member-infra.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      expect(resultByTitle(outcome, 'step 1').status).toBe('failed');
      expect(resultByTitle(outcome, 'step 2').skip?.cause).toBe('serial-predecessor-failed');
      expect(outcome.report.run.serialGroups[0]!.attempts[0]!.error?.category).toBe('infrastructure');
      expect(outcome.exitCode).toBe(3);
      expect(outcome.report.run.status).toBe('error');
      project.cleanup();
    },
    60_000,
  );

  it(
    'skips a serial group whose launch the run interrupted instead of failing it',
    async () => {
      const controller = new AbortController();
      const fake = createFakeEngine({
        onOpen() {
          controller.abort();
          throw engineFailure('ENGINE_FAILURE', 'launch cancelled');
        },
      });
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  test('step 1', async () => {});
  test('step 2', async () => {});
});
`;
      const { outcome, project } = await runProject(
        { 'tests/serial-launch-interrupted.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine), runOptions: { interruptSignal: controller.signal } },
      );
      expect(resultByTitle(outcome, 'step 1').status).toBe('skipped');
      expect(resultByTitle(outcome, 'step 2').status).toBe('skipped');
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.status).toBe('interrupted');
      expect(group.attempts[0]!.members.map((member) => member.status)).toEqual(['skipped', 'skipped']);
      expect(outcome.report.run.summary.failed).toBe(0);
      expect(outcome.exitCode).toBe(130);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'keeps the members verdicts of the attempt before a serial retry whose launch failed',
    async () => {
      const fake = createFakeEngine({
        onOpen(_context, index) {
          if (index === 1) throw engineFailure('ENGINE_FAILURE', 'device lost on retry');
        },
      });
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true, retries: 1 }, () => {
  test('step 1', async () => {});
  test('step 2', async () => {
    throw new Error('step 2 assertion');
  });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/serial-retry-launch-fail.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.status).toBe('failed');
      expect(group.attempts.map((attempt) => attempt.error?.code)).toEqual(['ERROR', 'ENGINE_FAILURE']);
      expect(resultByTitle(outcome, 'step 1').status).toBe('passed');
      expect(resultByTitle(outcome, 'step 2').status).toBe('failed');
      expect(outcome.exitCode).toBe(3);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'classifies EngineErrors from fixture surfaces (app.open) with the canonical mapping, and a plain Error as ENGINE_FAILURE',
    async () => {
      const failure = createFakeEngine({
        onNavigate() {
          throw engineFailure('ENGINE_FAILURE', 'renderer crashed');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/open-fail.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(failure.engine) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]!.error?.category).toBe('infrastructure');
      expect(result.attempts[0]!.error?.code).toBe('ENGINE_FAILURE');
      expect(outcome.exitCode).toBe(3);
      expect(failure.stats().closes).toBe(1);
      project.cleanup();

      const unsupported = createFakeEngine({
        onNavigate() {
          throw engineFailure('UNSUPPORTED_CAPABILITY', 'deep links unsupported');
        },
      });
      const second = await runProject(
        { 'tests/open-unsupported.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(unsupported.engine) },
      );
      const secondResult = resultByTitle(second.outcome, 'taps a node');
      expect(secondResult.attempts[0]!.error?.category).toBe('configuration');
      expect(secondResult.attempts[0]!.error?.code).toBe('UNSUPPORTED_CAPABILITY');
      expect(second.outcome.exitCode).toBe(2);
      second.project.cleanup();

      const plain = createFakeEngine({
        onNavigate() {
          throw new TypeError('renderer gone');
        },
      });
      const third = await runProject(
        { 'tests/plain-error.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(plain.engine) },
      );
      const thirdResult = resultByTitle(third.outcome, 'taps a node');
      expect(thirdResult.status).toBe('failed');
      expect(thirdResult.attempts[0]!.error?.category).toBe('infrastructure');
      expect(thirdResult.attempts[0]!.error?.code).toBe('ENGINE_FAILURE');
      expect(thirdResult.attempts[0]!.error?.message).toContain('renderer gone');
      expect(third.outcome.exitCode).toBe(3);
      third.project.cleanup();
    },
    60_000,
  );

  it(
    'names APP_UNREACHABLE, with the URL, when the network refused the navigation',
    async () => {
      const refused = createFakeEngine({
        onNavigate() {
          throw engineFailure('APP_UNREACHABLE', 'ERR_CONNECTION_REFUSED');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/open-refused.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(refused.engine) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]!.error).toMatchObject({
        category: 'infrastructure',
        code: 'APP_UNREACHABLE',
        message: expect.stringMatching(
          /^nothing answered at http:\/\/\S+ \(ERR_CONNECTION_REFUSED\); start the app there, point the target's app.url at where it runs, or give the target an app.command so the runner starts it$/,
        ),
      });
      expect(outcome.exitCode).toBe(3);
      project.cleanup();
    },
    60_000,
  );

  it.each([
    {
      name: 'the configured command',
      reuseExisting: false,
      says: ["check the target's app.command output and app.url", 'Set app.command.log if output is not captured'],
    },
    {
      name: 'a process it may not have started under reuseExisting',
      reuseExisting: true,
      says: ['With reuseExisting the runner may use a process it did not start', 'app.command.log captures only a command the runner started'],
    },
  ])('points at $name when a managed app navigation is refused', async ({ reuseExisting, says }) => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const refused = createFakeEngine({
      onNavigate() {
        throw engineFailure('APP_UNREACHABLE', 'NS_ERROR_CONNECTION_REFUSED');
      },
    });
    const { outcome, project } = await runProject({ 'tests/refused.e2e.ts': PASSING_TEST }, {
      appUrl: url,
      config: engineConfig(refused.engine, {
        targets: [{ name: 'managed', engine: refused.engine,
          app: { url, command: {
            executable: process.execPath,
            args: ['-e', `require('node:http').createServer((_request, response) => response.end('ready')).listen(${port}, '127.0.0.1');`],
            shutdownTimeout: 1000,
            ...(reuseExisting ? { reuseExisting } : {}),
          } },
        }],
      }),
    });
    try {
      const error = resultByTitle(outcome, 'taps a node').attempts[0]?.error;
      expect(error?.code).toBe('APP_UNREACHABLE');
      for (const text of says) expect(error?.message).toContain(text);
      expect(error?.message).not.toContain('give the target an app.command');
    } finally {
      project.cleanup();
    }
  }, 60_000);

  it(
    'maps a hung open to an infrastructure LAUNCH_TIMEOUT',
    async () => {
      const fake = createFakeEngine({
        onOpen: () => new Promise<never>(() => {}),
      });
      const { outcome, project } = await runProject(
        { 'tests/launch-hang.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { launchTimeout: 1_000 }) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]!.error?.code).toBe('LAUNCH_TIMEOUT');
      expect(result.attempts[0]!.error?.category).toBe('infrastructure');
      // The open that outlived its budget was told to stop, so nothing of it can race a retry.
      expect(fake.opens[0]!.signal.aborted).toBe(true);
      project.cleanup();
    },
    60_000,
  );

  it(
    'a failing handle dispose marks cleanup failed with a secondary error and exits 3 even though the test passed',
    async () => {
      const fake = createFakeEngine({
        onClose() {
          throw new Error('close exploded');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/close-fail.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('passed');
      const attempt = result.attempts[0]!;
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors.some((error) => error.phase === 'cleanup')).toBe(true);
      expect(outcome.exitCode).toBe(3);
      project.cleanup();
    },
    60_000,
  );

  it(
    'a failure the handle reports by flush after the body is the verdict, with its own code',
    async () => {
      const fake = createFakeEngine({
        onFlush(_index, open) {
          open.onEvent?.({ type: 'error', error: new TestError('ASSERTION_FAILED', 'a callback the body left running failed') });
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/settle-fail.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('failed');
      const attempt = result.attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', phase: 'body' });
      expect(attempt.cleanup).toBe('complete');
      expect(outcome.exitCode).toBe(1);
      // Flushed while the handle is still open, so a handler it waits for still has its page.
      expect(fake.events.indexOf('flush:0')).toBeGreaterThan(fake.events.indexOf('open:0'));
      expect(fake.events.indexOf('flush:0')).toBeLessThan(fake.events.indexOf('close:0'));
      project.cleanup();
    },
    60_000,
  );

  it(
    'fails the attempt with an error event the handle reported while the body ran, on an engine without flush',
    async () => {
      const opens: EngineLaunchOptions[] = [];
      const fake = createFakeEngine({
        onOpen(options) {
          opens.push(options);
        },
        perform() {
          opens[0]!.onEvent?.({ type: 'error', error: new TestError('ASSERTION_FAILED', 'a dialog handler the body set failed') });
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/background-fail.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const attempt = resultByTitle(outcome, 'taps a node').attempts[0]!;
      expect(attempt.status).toBe('failed');
      expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('a dialog handler the body set failed') });
      // Reported, never thrown into the step that happened to be running.
      expect(attempt.steps.find((step) => step.api === 'locator.tap')?.status).toBe('passed');
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    60_000,
  );

  it(
    'opens each handle with the app\'s basicAuth resolved from a provider, and redacts the password and its encoding from what the run writes',
    async () => {
      const password = 'gate-provider-pass-7Qx';
      const encoded = Buffer.from(`ada:${password}`, 'utf8').toString('base64');
      const fake = createFakeEngine({
        onNavigate() {
          throw engineFailure('ENGINE_FAILURE', `the gate refused ${password} sent as Basic ${encoded}`);
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/gated.e2e.ts': PASSING_TEST },
        {
          appUrl: APP_URL,
          config: {
            targets: [{ name: 'fake', engine: fake.engine, app: { ...FAKE_APP, basicAuth: { username: 'ada', password: secrets.get('gate') } } }],
            secrets: { gate: () => password },
          },
        },
      );
      try {
        expect(fake.opens.map((open) => open.basicAuth)).toEqual([{ username: 'ada', password }]);
        const attempt = resultByTitle(outcome, 'taps a node').attempts[0]!;
        expect(attempt.error?.message).toContain('the gate refused <secret:gate>');
        expect(JSON.stringify(outcome.report)).not.toContain(password);
        expect(JSON.stringify(outcome.report)).not.toContain(encoded.replace(/=+$/, ''));
        for (const [file, content] of contentsUnder(path.join(project.dir, '.e2e'))) {
          expect(content, file).not.toContain(password);
          expect(content, file).not.toContain(encoded.replace(/=+$/, ''));
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'a failing dispose is a cleanup run error and fails the run',
    async () => {
      const fake = createFakeEngine({
        onDispose() {
          throw new Error('device lease release exploded');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/dispose-fail.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      expect(resultByTitle(outcome, 'taps a node').status).toBe('passed');
      // Disposal happens after the last unit reported, so its error rides the
      // worker's final message; it must still reach the report and exit code.
      const disposal = outcome.report.run.errors.find((entry) =>
        entry.message.includes('device lease release exploded'),
      );
      expect(disposal?.phase).toBe('cleanup');
      expect(disposal?.category).toBe('infrastructure');
      expect(outcome.exitCode).toBe(3);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'boots the same handle again after dispose when an in-process worker is retired for another target',
    async () => {
      const fake = createFakeEngine({ platform: 'web' });
      const { outcome, project } = await runProject(
        { 'tests/two-targets.e2e.ts': PASSING_TEST },
        {
          appUrl: APP_URL,
          config: engineConfig(fake.engine, {
            targets: [
              { name: 'first', engine: fake.engine, app: FAKE_APP },
              { name: 'second', engine: fake.engine, app: FAKE_APP },
            ],
          }),
        },
      );
      expect(outcome.exitCode).toBe(0);
      // One in-process worker at a time: the first target's worker is disposed
      // before the second boots, on the very same config-held handle.
      const lifecycle = fake.events.filter((event) => event === 'start' || event === 'dispose');
      expect(lifecycle).toEqual(['start', 'dispose', 'start', 'dispose']);
      project.cleanup();
    },
    60_000,
  );

  it(
    'rejects an undeclared browser fixture at collection',
    async () => {
      const fake = createFakeEngine();
      const file = `import { test } from 'e2e';

test('reads browser', async ({ browser }) => { void browser; });
`;
      const { outcome, project } = await runProject(
        { 'tests/no-browser.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      expect(outcome.report.run.errors).toMatchObject([
        { code: 'COLLECTION_ERROR', message: expect.stringContaining('has no "browser" fixture') },
      ]);
      project.cleanup();
    },
    60_000,
  );

  it(
    'adds the engine\'s members to context on its own target only, so one test runs on every target',
    async () => {
      const plain = createFakeEngine({ platform: 'plain' });
      const gadgets = createFakeEngine({ gadget: true, platform: 'gadgets' });
      const file = `import { test } from 'e2e';

test('pokes the gadget where there is one', async ({ screen, platform, context }) => {
  await screen.navigate('/');
  const { gadget } = context as { gadget?: { poke(what: string): Promise<string> } };
  if (platform === 'plain') {
    if (gadget !== undefined) throw new Error('expected no gadget on the plain target');
    return;
  }
  await gadget!.poke('once');
});
`;
      const { outcome, project } = await runProject(
        { 'tests/across.e2e.ts': file },
        {
          appUrl: APP_URL,
          config: {
            targets: [
              { name: 'plain', engine: plain.engine, app: FAKE_APP },
              { name: 'gadgets', engine: gadgets.engine, app: FAKE_APP },
            ],
          },
        },
      );
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.results.map((result) => `${result.target.name}: ${result.test.title}: ${result.status}`).toSorted()).toEqual([
        'gadgets: pokes the gadget where there is one: passed',
        'plain: pokes the gadget where there is one: passed',
      ]);
      expect(gadgets.extensionCalls).toEqual(['poke:once']);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'gives an engine member on context alone, and refuses at collection a fixture name only an engine member has',
    async () => {
      const gadgets = createFakeEngine({ gadget: true, platform: 'gadgets' });
      const reads = `import { test } from 'e2e';

type Gadget = { poke(what: string): Promise<string> };

test('reads the member on context', async ({ context }: { context: { gadget: Gadget } }) => {
  await context.gadget.poke('context');
});
`;
      const read = await runProject({ 'tests/context.e2e.ts': reads }, { appUrl: APP_URL, config: engineConfig(gadgets.engine) });
      expect(read.outcome.report.run.errors).toEqual([]);
      expect(resultByTitle(read.outcome, 'reads the member on context').status).toBe('passed');
      expect(gadgets.extensionCalls).toEqual(['poke:context']);
      assertValidReport(read.outcome.report);
      read.project.cleanup();

      // An engine member is never a fixture of its own name, only a deprecated alias the engine keeps is; any other is a typo before anything opens.
      const named = createFakeEngine({ gadget: true, platform: 'gadgets' });
      const fixture = `import { test } from 'e2e';

test('names the member as a fixture', async ({ gadget }: { gadget: unknown }) => void gadget);
`;
      const refused = await runProject({ 'tests/fixture.e2e.ts': fixture }, { appUrl: APP_URL, config: engineConfig(named.engine) });
      expect(refused.outcome.report.run.errors).toEqual([
        expect.objectContaining({ code: 'COLLECTION_ERROR', message: expect.stringContaining('test "names the member as a fixture" names "gadget"') }),
      ]);
      expect(named.opens).toEqual([]);
      refused.project.cleanup();
    },
    60_000,
  );

  it(
    'a session saved on a handle without storage fails its setup test, and the test that consumes it is skipped',
    async () => {
      const fake = createFakeEngine({ storage: false });
      // Setup tests only run when a selected test depends on their session.
      const files = {
        'tests/no-state.setup.e2e.ts': `import { test } from 'e2e';

test.setup('capture session', { sessions: ['acct'] }, async ({ screen, session }) => {
  await screen.navigate('/');
  await session.save('acct');
});
`,
        'tests/wants-session.e2e.ts': `import { test } from 'e2e';

test('wants session', { session: 'acct' }, async ({ screen }) => {
  await screen.navigate('/');
});
`,
      };
      const { outcome, project } = await runProject(files, {
        appUrl: APP_URL,
        config: engineConfig(fake.engine),
      });
      // Storage is the opened handle's, so the setup test learns it has none where it saves.
      expect(outcome.report.run.errors).toEqual([]);
      expect(resultByTitle(outcome, 'capture session').attempts[0]!.error).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'target "fake" has no engine storage capability for session.save()',
      });
      expect(resultByTitle(outcome, 'wants session').status).toBe('skipped');
      expect(outcome.exitCode).toBe(2);
      project.cleanup();
    },
    60_000,
  );

  it(
    'round-trips captured storage into the dependent attempt via storage.set',
    async () => {
      const fake = createFakeEngine({ storage: true });
      const files = {
        'tests/auth.setup.e2e.ts': `import { test } from 'e2e';

test.setup('capture session', { sessions: ['acct'] }, async ({ screen, session }) => {
  await screen.navigate('/');
  await session.save('acct');
});
`,
        'tests/uses-session.e2e.ts': `import { test } from 'e2e';

test('consumes session', { session: 'acct' }, async ({ screen }) => {
  await screen.navigate('/');
});
`,
      };
      const { outcome, project } = await runProject(files, {
        appUrl: APP_URL,
        config: engineConfig(fake.engine),
      });
      expect(resultByTitle(outcome, 'capture session').status).toBe('passed');
      expect(resultByTitle(outcome, 'consumes session').status).toBe('passed');
      expect(fake.capturedStates).toHaveLength(1);
      expect(fake.restoredStates).toHaveLength(1);
      expect(new Uint8Array(await fake.restoredStates[0]!.data.arrayBuffer())).toEqual(FAKE_STORAGE);
      project.cleanup();
    },
    60_000,
  );

  it(
    're-observes when an engine reports a retryable observation failure',
    async () => {
      let observeCalls = 0;
      const fake = createFakeEngine({
        observe() {
          observeCalls += 1;
          if (observeCalls === 1) {
            throw engineFailure('NODE_STALE', 'execution context was destroyed', true);
          }
        },
      });
      const model = installFakeModel(() => judgment(true, 'the Submit button is visible'));
      const { outcome, project } = await runProject(
        { 'tests/observe-race.e2e.ts': OBSERVE_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { agents: { default: { model } } }) },
      );
      expect(resultByTitle(outcome, 'asserts a node').status).toBe('passed');
      expect(observeCalls).toBe(2);
      project.cleanup();
    },
    60_000,
  );

  it(
    'fails an agent call when a non-retryable observation failure repeats',
    async () => {
      const fake = createFakeEngine({
        observe() {
          throw engineFailure('ENGINE_FAILURE', 'observation is broken');
        },
      });
      const model = installFakeModel(() => judgment(true, 'unreachable'));
      const { outcome, project } = await runProject(
        { 'tests/observe-broken.e2e.ts': OBSERVE_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { agents: { default: { model } } }) },
      );
      const result = resultByTitle(outcome, 'asserts a node');
      expect(result.status).toBe('failed');
      expect(result.attempts.at(-1)!.error?.code).toBe('APP_UNREACHABLE');
      project.cleanup();
    },
    60_000,
  );

  it(
    'leaves vision out of an inconclusive judgment on an engine that declares no screenshot capture',
    async () => {
      const fake = createFakeEngine();
      const model = installFakeModel(() => judgment('inconclusive', 'the tree lists no state for the Submit button'));
      const { outcome, project } = await runProject(
        { 'tests/observe-inconclusive.e2e.ts': OBSERVE_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { agents: { default: { model } } }) },
      );
      const result = resultByTitle(outcome, 'asserts a node');
      expect(result.status).toBe('failed');
      const error = result.attempts.at(-1)!.error!;
      expect(error.code).toBe('ASSERTION_INCONCLUSIVE');
      // A retry with vision: true could only record UNSUPPORTED_CAPABILITY here.
      expect(error.message).toBe('the tree lists no state for the Submit button');
      project.cleanup();
    },
    60_000,
  );

  it(
    'leaves vision out of an inconclusive judgment once a pixel request of the attempt was degraded',
    async () => {
      // The engine declares screenshots and returns no pixels: the first
      // judgment asked for them, got the tree, and recorded the degradation.
      // Asking again could only degrade again, so the hint would send the
      // user down a path this attempt has already seen fail.
      const fake = createFakeEngine({ artifacts: true });
      const model = installFakeModel((call) =>
        call.instruction === 'the Submit button is visible'
          ? judgment(true, 'the Submit button is listed')
          : judgment('inconclusive', 'the tree lists no state for the Submit button'),
      );
      const { outcome, project } = await runProject(
        {
          'tests/observe-degraded.e2e.ts': `import { test } from 'e2e';

test('asserts after a degraded pixel request', async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.assert('the Submit button is visible', { vision: true });
  await agent.assert('the Submit button is enabled');
});
`,
        },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { agents: { default: { model } } }) },
      );
      const attempt = resultByTitle(outcome, 'asserts after a degraded pixel request').attempts.at(-1)!;
      const [first, second] = attempt.steps.filter((step) => step.api === 'agent.assert');
      expect(first!.visionDegraded).toBe('UNSUPPORTED_CAPABILITY');
      expect(first!.visionInput).toBeUndefined();
      expect(second!.status).toBe('failed');
      expect(attempt.error!.code).toBe('ASSERTION_INCONCLUSIVE');
      expect(attempt.error!.message).toBe('the tree lists no state for the Submit button');
      project.cleanup();
    },
    60_000,
  );

  it(
    'reports the step timeout when an observation outlives the deadline that bounded it',
    async () => {
      // An observation is handed whatever remains of the invocation deadline,
      // so one starting near the end cannot finish. The engine failure that
      // follows describes a truncated budget, not a broken app. Only the
      // second poll stalls, so the failure evidence after it observes at once.
      let observeCalls = 0;
      const fake = createFakeEngine({
        async observe(operation) {
          observeCalls += 1;
          if (observeCalls !== 2) return;
          await new Promise((resolve) => setTimeout(resolve, operation.timeoutMs + 50));
          throw engineFailure('ENGINE_FAILURE', 'observation ran out of budget');
        },
      });
      const model = installFakeModel(() => judgment(false, 'the Submit button is disabled'));
      const { outcome, project } = await runProject(
        { 'tests/observe-deadline.e2e.ts': WAIT_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { agents: { default: { model } } }) },
      );
      const result = resultByTitle(outcome, 'waits for a condition');
      expect(result.status).toBe('failed');
      expect(result.attempts.at(-1)!.error?.code).toBe('STEP_TIMEOUT');
      expect(result.attempts.at(-1)!.error?.message).toContain('the Submit button is disabled');
      project.cleanup();
    },
    60_000,
  );

  it(
    'refuses a video the target sets once the handle it opened shows it cannot record',
    async () => {
      const fake = createFakeEngine();
      const { outcome, project } = await runProject(
        { 'tests/artifact.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine, video: 'on' }] } },
      );
      expect(outcome.status).toBe('error');
      expect(fake.stats().opens).toBe(1);
      expect(resultByTitle(outcome, 'taps a node').attempts[0]!.error).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'target "fake" (engine fake) cannot record video: the handle it opened declares no artifacts.startVideo, and the target sets video',
      });
      project.cleanup();
    },
    60_000,
  );

  it(
    'ends the attempt when session restore fails after it started',
    async () => {
      const fake = createFakeEngine({
        storage: true,
        onRestore() {
          throw engineFailure('ENGINE_FAILURE', 'cannot seed storage');
        },
      });
      const files = {
        'tests/auth.setup.e2e.ts': `import { test } from 'e2e';

test.setup('capture session', { sessions: ['acct'] }, async ({ screen, session }) => {
  await screen.navigate('/');
  await session.save('acct');
});
`,
        'tests/uses-session.e2e.ts': `import { test } from 'e2e';

test('consumes session', { session: 'acct' }, async ({ screen }) => {
  await screen.navigate('/');
});
`,
      };
      const { outcome, project } = await runProject(files, {
        appUrl: APP_URL,
        config: engineConfig(fake.engine),
      });
      const result = resultByTitle(outcome, 'consumes session');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]!.error?.code).toBe('ENGINE_FAILURE');
      expect(fake.stats().closes).toBe(fake.stats().opens);
      expect(fake.stats().maxConcurrentHandles).toBe(1);
      project.cleanup();
    },
    60_000,
  );

  it(
    'runs an engine context member with harness discipline: steps, namespaces, accessors, bounds, matchers',
    async () => {
      const fake = createFakeEngine({ gadget: true });
      const file = `import { test, expect } from 'e2e';

test('drives the gadget', async ({ context }) => {
  const { gadget } = context;
  await gadget.poke('once');
  await gadget.knobs.turn('volume');
  if (gadget.describe() !== 'gadget on handle 0') throw new Error('accessor was wrapped');
  let thrown: unknown;
  try {
    gadget.broken();
  } catch (cause) {
    thrown = cause;
  }
  if (!(thrown instanceof Error) || thrown.message !== 'accessor broke') {
    throw new Error('a synchronous throw must stay a synchronous throw');
  }
  await gadget.slow({ timeout: 20 });
  await gadget.checkPoked(1);
});

test('bounds a hanging member call', async ({ context }) => {
  await context.gadget.hang({ timeout: 200 });
});

test('waits for the test deadline with timeout 0', { timeout: 3_000 }, async ({ context }) => {
  await context.gadget.hang({ timeout: 0 });
});

test('refuses a negative timeout', async ({ context }) => {
  await context.gadget.hang({ timeout: -1 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/gadget.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { actionTimeout: 2_000 }) },
      );
      const drives = resultByTitle(outcome, 'drives the gadget');
      expect(drives.status, JSON.stringify(drives.attempts[0]?.error)).toBe('passed');
      const steps = drives.attempts[0]!.steps;
      const apis = steps.map((step) => step.api);
      expect(apis).toEqual(
        expect.arrayContaining(['gadget.poke', 'gadget.knobs.turn', 'gadget.slow', 'gadget.checkPoked']),
      );
      // Undeclared synchronous accessors keep their identity and are never steps.
      expect(apis).not.toContain('gadget.describe');
      expect(apis).not.toContain('gadget.broken');
      expect(steps.find((step) => step.api === 'gadget.poke')?.label).toBe('once');
      expect(steps.find((step) => step.api === 'gadget.poke')?.kind).toBe('resource');
      expect(steps.find((step) => step.api === 'gadget.checkPoked')?.kind).toBe('assertion');
      expect(fake.extensionCalls).toEqual(['poke:once', 'turn:volume', 'slow']);

      const hangs = resultByTitle(outcome, 'bounds a hanging member call');
      expect(hangs.status).toBe('failed');
      expect(hangs.attempts[0]!.error?.code).toBe('ACTION_FAILED');
      expect(hangs.attempts[0]!.error?.message).toContain('gadget.hang exceeded its timeout of 200ms');
      const unbounded = resultByTitle(outcome, 'waits for the test deadline with timeout 0');
      expect(unbounded.attempts[0]!.error?.code).toBe('TEST_TIMEOUT');
      const negative = resultByTitle(outcome, 'refuses a negative timeout');
      expect(negative.attempts[0]!.error?.code).toBe('INVALID_ARGUMENT');
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'registers an engine screenshot as an attempt artifact',
    async () => {
      const fake = createFakeEngine({ artifacts: true });
      const file = `import { test } from 'e2e';

test('takes evidence', async ({ screen }) => {
  await screen.navigate('/');
  await screen.screenshot('after-open');
});
`;
      const { outcome, project } = await runProject(
        { 'tests/evidence.e2e.ts': file },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const evidence = resultByTitle(outcome, 'takes evidence');
      expect(evidence.status).toBe('passed');
      const screenshot = evidence.attempts[0]!.artifacts.find((artifact) => artifact.kind === 'screenshot');
      expect(fake.operations.some((op) => op.method === 'artifacts.screenshot')).toBe(true);
      // Core writes the bytes the engine returned, unchanged, into the attempt's directory.
      const written = readFileSync(path.join(project.dir, '.e2e', 'results', screenshot!.path!));
      expect(written.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(written.subarray(8).toString('utf8')).toBe('handle-0');
      project.cleanup();
    },
    60_000,
  );

  it(
    'hands click modifiers only to an engine that declares actions.modifiers, and refuses them before perform otherwise',
    async () => {
      const file = `import { test } from 'e2e';

test('shift-clicks', async ({ screen }) => {
  await screen.navigate('/');
  await screen.getByRole('button', { name: 'Submit' }).click({ modifiers: ['Shift'] });
});
`;
      const run = async (fake: FakeEngineHandle) => {
        const { outcome, project } = await runProject(
          { 'tests/modifiers.e2e.ts': file },
          { appUrl: APP_URL, config: engineConfig(fake.engine) },
        );
        project.cleanup();
        const result = resultByTitle(outcome, 'shift-clicks');
        // The test's one attempt ran on the fake's first handle.
        return { result, performs: fake.callsOf(0, 'perform').map((call) => call.action) };
      };

      const declaring = await run(createFakeEngine({ modifiers: true }));
      expect(declaring.result.status).toBe('passed');
      expect(declaring.performs).toEqual([{ kind: 'tap', pointer: 'mouse', modifiers: ['Shift'] }]);

      const predating = await run(createFakeEngine());
      expect(predating.result.status).toBe('failed');
      expect(predating.result.attempts[0]!.error).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        category: 'configuration',
        message: expect.stringContaining('modifiers on the "tap" action'),
      });
      expect(predating.performs).toEqual([]);
    },
    60_000,
  );
});

describe('video artifacts', () => {
  const FAILING_TEST = `import { test } from 'e2e';

test('fails on purpose', async ({ screen }) => {
  await screen.navigate('/');
  throw new Error('nope');
});
`;

  /** The video artifacts of one attempt of a result, the first by default. */
  const videosOf = (outcome: Awaited<ReturnType<typeof runProject>>['outcome'], title: string, attempt = 0) =>
    resultByTitle(outcome, title).attempts[attempt]!.artifacts.filter((artifact) => artifact.kind === 'video');

  /** A config that sets no recording, so `--video` is the only one asking. */
  const plainConfig = (fake: FakeEngineHandle): Partial<E2EConfig> => ({
    targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }],
  });

  it(
    'applies --video best-effort: a handle that cannot record runs without one, and the run says so once',
    async () => {
      const fake = createFakeEngine({ artifacts: true });
      const notices: { target: string; message: string }[] = [];
      const { outcome, project } = await runProject(
        { 'tests/video.e2e.ts': PASSING_TEST },
        {
          appUrl: APP_URL,
          config: plainConfig(fake),
          runOptions: { video: 'on', onEvent: (event) => { if (event.type === 'notice') notices.push({ target: event.target, message: event.message }); } },
        },
      );
      expect(outcome.status).toBe('passed');
      expect(videosOf(outcome, 'taps a node')).toEqual([]);
      expect(notices).toEqual([
        { target: 'fake', message: 'video records only on targets whose engine can record it; target "fake" (engine fake) records no video' },
      ]);
      project.cleanup();
    },
    60_000,
  );

  it(
    'records every attempt for --video: the segment is an artifact with its start time, marked unredacted',
    async () => {
      const fake = createFakeEngine({ video: true });
      const { outcome, project } = await runProject(
        { 'tests/video.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: plainConfig(fake), runOptions: { video: 'on' } },
      );
      expect(outcome.status).toBe('passed');
      assertValidReport(outcome.report);
      const videos = videosOf(outcome, 'taps a node');
      expect(videos).toHaveLength(1);
      const video = videos[0]!;
      expect(video).toMatchObject({ mediaType: 'video/webm', redaction: 'incomplete', producer: { kind: 'attempt' } });
      expect(video.path).toMatch(/\/attempt-1\/video\/001\.webm$/);
      expect(video.size).toBe(8);
      expect(Number.isNaN(Date.parse(video.startedAt!))).toBe(false);
      expect(existsSync(path.join(project.dir, '.e2e', 'results', video.path!))).toBe(true);
      expect(fake.operations.map((op) => op.method)).toEqual(
        expect.arrayContaining(['artifacts.startVideo', 'artifacts.stopVideo']),
      );
      project.cleanup();
    },
    60_000,
  );

  it(
    'a required video that fails to stop fails cleanup and exits 3 even though the test passed (#1231)',
    async () => {
      const fake = createFakeEngine({
        video: true,
        onStopVideo() {
          throw new Error('video finalization exploded');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/video.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: plainConfig(fake), runOptions: { video: 'on' } },
      );
      const result = resultByTitle(outcome, 'taps a node');
      expect(result.status).toBe('passed');
      const attempt = result.attempts[0]!;
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors.some((error) => error.phase === 'cleanup')).toBe(true);
      expect(attempt.secondaryErrors.find((error) => error.phase === 'cleanup')?.message).toContain(
        'video finalization exploded',
      );
      expect(outcome.exitCode).toBe(3);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );

  it(
    'keeps only failed attempts with retain-on-failure',
    async () => {
      const fake = createFakeEngine({ video: true });
      const { outcome, project } = await runProject(
        { 'tests/pass.e2e.ts': PASSING_TEST, 'tests/fail.e2e.ts': FAILING_TEST },
        {
          appUrl: APP_URL,
          config: engineConfig(fake.engine, { video: 'retain-on-failure' }),
        },
      );
      expect(outcome.status).toBe('failed');
      expect(videosOf(outcome, 'taps a node')).toEqual([]);
      const passedDir = path.join(project.dir, '.e2e', 'results');
      expect(readdirSync(passedDir).some((entry) => entry.includes('pass'))).toBe(true);
      const kept = videosOf(outcome, 'fails on purpose');
      expect(kept).toHaveLength(1);
      expect(existsSync(path.join(project.dir, '.e2e', 'results', kept[0]!.path!))).toBe(true);
      // The passing attempt's recording was written, then removed with its verdict.
      const passedVideos = readdirSync(passedDir, { recursive: true })
        .map(String)
        .filter((entry) => entry.endsWith('.webm') && entry.includes('pass'));
      expect(passedVideos).toEqual([]);
      project.cleanup();
    },
    60_000,
  );

  it(
    'fails the cleanup on an engine link that is not http(s), and still keeps its other recordings',
    async () => {
      const fake = createFakeEngine({ video: true, videoLinks: ['file:///tmp/r.mp4', 'https://recordings.example/r.mp4'] });
      const { outcome, project } = await runProject(
        { 'tests/video.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { video: 'on' }) },
      );
      assertValidReport(outcome.report);
      const attempt = resultByTitle(outcome, 'taps a node').attempts[0]!;
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors).toEqual([expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('"file:///tmp/r.mp4"') })]);
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => video.url ?? video.path)).toEqual([
        'https://recordings.example/r.mp4',
        expect.stringMatching(/\/attempt-1\/video\/001\.webm$/),
      ]);
      project.cleanup();
    },
    60_000,
  );

  it(
    'records only the first retry with on-first-retry, and nothing for a test that passes first time',
    async () => {
      const fake = createFakeEngine({ video: true });
      const { outcome, project } = await runProject(
        { 'tests/pass.e2e.ts': PASSING_TEST, 'tests/fail.e2e.ts': FAILING_TEST },
        { appUrl: APP_URL, config: engineConfig(fake.engine, { video: 'on-first-retry', retries: 1 }) },
      );
      expect(outcome.status).toBe('failed');
      expect(videosOf(outcome, 'taps a node')).toEqual([]);
      expect(videosOf(outcome, 'fails on purpose', 0)).toEqual([]);
      expect(videosOf(outcome, 'fails on purpose', 1)).toHaveLength(1);
      project.cleanup();
    },
    60_000,
  );

  it(
    "lets a test's own video win over --video, and a target's win over the config",
    async () => {
      const fake = createFakeEngine({ video: true });
      const tests = `import { test } from 'e2e';

test('keeps quiet', { video: 'off' }, async ({ screen }) => {
  await screen.navigate('/');
});

test('follows the run', async ({ screen }) => {
  await screen.navigate('/');
});
`;
      const flagged = await runProject({ 'tests/video.e2e.ts': tests }, { appUrl: APP_URL, config: engineConfig(fake.engine), runOptions: { video: 'on' } });
      expect(videosOf(flagged.outcome, 'keeps quiet')).toEqual([]);
      expect(videosOf(flagged.outcome, 'follows the run')).toHaveLength(1);
      flagged.project.cleanup();

      const targeted = createFakeEngine({ video: true });
      const byTarget = await runProject(
        { 'tests/video.e2e.ts': PASSING_TEST },
        { appUrl: APP_URL, config: { targets: [{ name: 'fake', engine: targeted.engine, video: 'off' }], video: 'on' } },
      );
      expect(videosOf(byTarget.outcome, 'taps a node')).toEqual([]);
      byTarget.project.cleanup();
    },
    60_000,
  );

  it(
    'refuses a video a test sets on a handle that cannot record, and asks nothing of one no attempt records on',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('checkout', () => {
  test('records', { video: 'on' }, async ({ screen }) => {
    await screen.navigate('/');
  });
});
`;
      const fake = createFakeEngine({ artifacts: true });
      const refused = await runProject({ 'tests/video.e2e.ts': file }, { appUrl: APP_URL, config: engineConfig(fake.engine) });
      expect(refused.outcome.status).toBe('error');
      expect(resultByTitle(refused.outcome, 'records').attempts[0]!.error).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'target "fake" (engine fake) cannot record video: the handle it opened declares no artifacts.startVideo, and the test sets video',
      });
      refused.project.cleanup();

      // on-first-retry with no retries never records, and a --video run whose tests all opt out asks nothing.
      for (const [config, runOptions, body] of [
        [{ video: 'on-first-retry' as const, retries: 0 }, {}, PASSING_TEST],
        [{}, { video: 'on' as const }, PASSING_TEST.replace("test('taps a node', async", "test('taps a node', { video: 'off' }, async")],
      ] as const) {
        const quiet = createFakeEngine({ artifacts: true });
        const run = await runProject({ 'tests/video.e2e.ts': body }, { appUrl: APP_URL, config: engineConfig(quiet.engine, config), runOptions });
        expect(run.outcome.status).toBe('passed');
        run.project.cleanup();
      }
    },
    60_000,
  );
});

describe('video capability and plan notices', () => {
  /** Runs `files` on `fake` with `config` and returns the outcome with the run's notices. */
  const runWithNotices = async (fake: FakeEngineHandle, files: Record<string, string>, config: Partial<E2EConfig> = {}) => {
    const notices: string[] = [];
    const { outcome, project } = await runProject(files, {
      appUrl: APP_URL,
      config: engineConfig(fake.engine, config),
      runOptions: { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } },
    });
    project.cleanup();
    return { outcome, notices };
  };

  it(
    'applies a config video best-effort with a notice, and the default quietly',
    async () => {
      const set = await runWithNotices(createFakeEngine({ artifacts: true }), { 'tests/a.e2e.ts': PASSING_TEST }, { video: 'on' });
      expect(set.outcome.status).toBe('passed');
      expect(set.notices).toEqual(['video records only on targets whose engine can record it; target "fake" (engine fake) records no video']);
      const fallback = await runWithNotices(createFakeEngine({ artifacts: true }), { 'tests/a.e2e.ts': PASSING_TEST });
      expect(fallback.outcome.status).toBe('passed');
      expect(fallback.notices).toEqual([]);
    },
    60_000,
  );

  it(
    'warns at plan time that a retry mode with no retries records no videos',
    async () => {
      const fake = createFakeEngine({ video: true });
      const { outcome, notices } = await runWithNotices(fake, { 'tests/a.e2e.ts': PASSING_TEST }, { video: 'on-all-retries', retries: 0 });
      expect(outcome.status).toBe('passed');
      expect(notices).toEqual([
        "video: 'on-all-retries' records retries only, and 1 test runs with retries: 0, so no videos will be recorded for it; set retries, or video: 'on'",
      ]);
      expect(fake.operations.some((operation) => operation.method === 'artifacts.startVideo')).toBe(false);
    },
    60_000,
  );
});

describe('artifact directories', () => {
  /** A describe long enough that the two tests below share every word their artifact directories keep. */
  const LONG_DESCRIBE =
    'a returning customer with a saved card and an expired coupon on file who reloads the checkout page twice before paying';
  const SHARED_PREFIX_FILE = `import { test } from 'e2e';

test.describe(${JSON.stringify(LONG_DESCRIBE)}, () => {
  test('keeps the coupon after a reload', async ({ screen }) => {
    await screen.navigate('/');
    throw new Error('first');
  });

  test('drops the coupon after sign-out', async ({ screen }) => {
    await screen.navigate('/');
    throw new Error('second');
  });
});
`;

  it(
    'two failing tests whose titles share their first words keep their evidence apart, on disk and in the report',
    async () => {
      const fake = createFakeEngine({ artifacts: true });
      const { outcome, project } = await runProject(
        { 'tests/checkouts.e2e.ts': SHARED_PREFIX_FILE },
        { appUrl: APP_URL, config: engineConfig(fake.engine) },
      );
      const first = resultByTitle(outcome, 'keeps the coupon after a reload');
      const second = resultByTitle(outcome, 'drops the coupon after sign-out');
      expect(first.test.id.slice(0, 120)).toBe(second.test.id.slice(0, 120));
      expect([first.status, second.status]).toEqual(['failed', 'failed']);

      const screenshotOf = (result: typeof first) =>
        result.attempts[0]!.artifacts.find((artifact) => artifact.kind === 'screenshot')!;
      const [a, b] = [screenshotOf(first), screenshotOf(second)];
      expect(a.path).not.toBe(b.path);
      expect(a.sha256).not.toBe(b.sha256);
      for (const artifact of [a, b]) {
        const absolute = path.join(project.dir, '.e2e', 'results', artifact.path!);
        expect(existsSync(absolute)).toBe(true);
        expect(createHash('sha256').update(readFileSync(absolute)).digest('hex')).toBe(artifact.sha256);
      }
      // One directory per test, the same words and another id, not one written twice.
      const dirs = readdirSync(path.join(project.dir, '.e2e', 'results'));
      expect(dirs).toHaveLength(2);
      expect(dirs.map((dir) => dir.slice(0, -16))).toEqual(['checkouts-a-returning-customer-with-a-', 'checkouts-a-returning-customer-with-a-']);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    60_000,
  );
});
