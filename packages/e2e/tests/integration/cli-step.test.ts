/**
 * `e2e run --step` without a terminal, through the built CLI on the fake
 * engine: the run goes on in a background process, and later commands from
 * the same directory drive it, each answering with how the steps since the
 * last one ended, then the held step and the screen it waits on.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Report } from '../../src/run-types.ts';
import { stepAddress } from '../../src/run/step-socket.ts';
import { printedPauseId } from '../helpers/pause-id.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, workerFakeConfigSource, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const projects: FixtureProject[] = [];
const POLL = { timeout: 30_000, interval: 20 };

const WAIT_FOR_RELEASE = `import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

async function waitForRelease() {
  const release = new URL('../release', import.meta.url);
  while (!existsSync(release)) await sleep(20);
}
`;

const SUITE = `import { test } from 'e2e';

test('opens three pages', async ({ screen }) => {
  await screen.navigate('/one');
  await screen.navigate('/two');
  await screen.navigate('/three');
});
`;

/** A project whose one test has three steps, or the given suite and config; stopped and removed after the test. */
function project(suite = SUITE, config = workerFakeConfigSource(1)): FixtureProject {
  const created = createProject({ 'e2e.config.ts': config, 'tests/pages.e2e.ts': suite });
  projects.push(created);
  return created;
}

/** One CLI command in `dir`, with no terminal on any end. */
function e2e(dir: string, args: readonly string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, CI: '', NO_COLOR: '1' },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Waits until the log of the stepped run going in `dir` shows `text`: a command acted, whatever the machine's load. */
async function logShows(dir: string, text: string): Promise<void> {
  // The log is `<id>-<pid>.log`, one per starting command.
  const { log } = stepAddress(dir);
  const folder = path.dirname(log);
  const id = path.basename(log).replace(/-\d+\.log$/, '');
  await expect.poll(() => {
    const logs = fs.readdirSync(folder).filter((name) => name.startsWith(`${id}-`) && name.endsWith('.log'));
    return logs.some((name) => fs.readFileSync(path.join(folder, name), 'utf8').includes(text));
  }, POLL).toBe(true);
}

/** Starts `e2e run --step next` in `dir` and kills it once step `/two` has run, while it waits. */
async function nextKilledAfterTwo(dir: string): Promise<void> {
  const killed = spawn(process.execPath, [CLI, 'run', '--step', 'next'], { cwd: dir, env: { ...process.env, CI: '', NO_COLOR: '1' }, stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => killed.once('close', () => resolve()));
  try {
    await logShows(dir, '✓ screen.navigate "/two"');
  } finally {
    killed.kill('SIGKILL');
    await exited;
  }
  fs.writeFileSync(path.join(dir, 'release'), '');
}

afterEach(() => {
  for (const created of projects.splice(0)) {
    const { socket } = stepAddress(created.dir);
    if (process.platform === 'win32' || fs.existsSync(socket)) e2e(created.dir, ['run', '--step', 'stop']);
    created.cleanup();
    expect(fs.existsSync(socket), `the socket file of ${created.dir}`).toBe(false);
  }
});

describe('e2e run --step without a terminal', () => {
  it('pauses in the background, answers each command with the next held step and its screen, and runs the rest', () => {
    const { dir } = project();
    const started = e2e(dir, ['run', '--step', '--', 'tests/pages.e2e.ts']);
    expect(started.exitCode).toBe(0);
    const id = printedPauseId(started.stdout);
    expect(started.stdout).toMatch(/✓ screen\.navigate "\/one" \d+ms\nPaused \([a-hjkmnp-z2-9]{4}\) before step 2 of opens three pages \[fake\]:/);
    expect(started.stdout).toContain('screen.navigate "/two" (tests/pages.e2e.ts:5)');
    expect(started.stdout).toContain('button "Submit"');

    const next = e2e(dir, ['run', '--step', 'next']);
    expect(next.exitCode).toBe(0);
    expect(next.stdout).toContain('✓ screen.navigate "/two"');
    expect(next.stdout).toContain(`Paused (${id}) before step 3 of opens three pages [fake]:`);
    expect(next.stdout).toContain('screen.navigate "/three"');

    const last = e2e(dir, ['run', '--step', 'rest']);
    expect(last.exitCode).toBe(0);
    expect(last.stdout).toContain('✓ screen.navigate "/three"');
    expect(last.stdout).toContain('1 passed (1)');
    expect(last.stdout).toMatch(/The stepped run has ended\.\n$/);

    const gone = e2e(dir, ['run', '--step', 'next']);
    expect(gone.exitCode).toBe(2);
    expect(gone.stderr).toContain('no run in this directory can be controlled with e2e run --step');
  });

  it('prints why a run that cannot start ended', () => {
    const { dir } = project();
    const started = e2e(dir, ['run', 'tests/missing.e2e.ts', '--step']);
    expect(started.exitCode).toBe(2);
    expect(started.stdout).toContain('NO_TESTS');
    expect(started.stdout).not.toContain('was not applied');
    expect(started.stdout).toMatch(/The stepped run has ended\.\n$/);
  });

  it('excludes time spent waiting for a command from the report duration', async () => {
    const { dir } = project();
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);

    const waitingAt = Date.now();
    await sleep(200);
    const waitedMs = Date.now() - waitingAt;
    expect(e2e(dir, ['run', '--step', 'rest']).exitCode).toBe(0);

    const report: Report = JSON.parse(fs.readFileSync(path.join(dir, '.e2e', 'report.json'), 'utf8'));
    assertValidReport(report);
    const { startedAt, finishedAt, durationMs } = report.run;
    expect(durationMs).toEqual(expect.any(Number));
    expect(durationMs).toBeLessThanOrEqual(Date.parse(finishedAt) - Date.parse(startedAt) - waitedMs);
  });

  it('refuses to start over a claim lock a killed run left, and names it', () => {
    const { dir } = project();
    const { lock } = stepAddress(dir);
    fs.writeFileSync(lock, '');
    const minuteAgo = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, minuteAgo, minuteAgo);
    try {
      const started = e2e(dir, ['run', '--step']);
      expect(started.exitCode).toBe(2);
      expect(started.stdout).toContain(`RUNNER_BUSY: ${lock} was left by a run killed while it took control of this directory`);
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  it('refuses a second run and a command with files, and ends the run on stop', () => {
    const { dir } = project();
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);

    const second = e2e(dir, ['run', '--step']);
    expect(second.exitCode).toBe(2);
    expect(second.stderr).toContain('RUNNER_BUSY: another run in this directory is already controlled with e2e run --step: continue it with e2e run --step next or rest, or end it with e2e run --step stop');

    const withFiles = e2e(dir, ['run', '--step', 'next', 'tests/pages.e2e.ts']);
    expect(withFiles.exitCode).toBe(2);
    expect(withFiles.stderr).toContain('--step next takes no files or other flags');

    const stopped = e2e(dir, ['run', '--step', 'stop']);
    expect(stopped.exitCode).toBe(130);
    expect(stopped.stdout).toContain('1 interrupted');
    expect(e2e(dir, ['run', '--step', 'next']).exitCode).toBe(2);
  });

  it('removes the socket file when a third interrupt forces the run to exit', async () => {
    const { dir } = project(
      `import { test } from 'e2e';

test.afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});

test('holds before a slow teardown', async ({ screen }) => {
  await screen.navigate('/one');
  await screen.navigate('/two');
});
`,
      workerFakeConfigSource(1, '\n  cleanupTimeout: 30_000,'),
    );

    // The background run a starting command spawns, started here so this test can interrupt it.
    const log = path.join(dir, 'step.log');
    const output = fs.openSync(log, 'w');

    const run = spawn(process.execPath, [CLI, 'run', '--step', '--step-serve', log], {
      cwd: dir,
      env: { ...process.env, CI: '', NO_COLOR: '1' },
      stdio: ['ignore', output, output],
    });

    fs.closeSync(output);

    const exited = new Promise<number | null>((resolve) => run.once('exit', resolve));

    const contents = () => fs.readFileSync(log, 'utf8');
    await expect.poll(contents, POLL).toContain('✓ screen.navigate "/one"');
    expect(fs.existsSync(stepAddress(dir).socket)).toBe(true);

    // One at a time: signals sent together reach the run as one.
    run.kill('SIGINT');
    await expect.poll(contents, POLL).toContain('interrupt again to force');
    run.kill('SIGINT');
    await expect.poll(contents, POLL).toContain('interrupted again: tearing every worker down now');
    expect(run.kill('SIGINT')).toBe(true);
    expect(await exited).toBe(130);
    expect(fs.existsSync(stepAddress(dir).socket)).toBe(false);
  }, 60_000);

  it('prints the step a killed command missed, without running it, and says the action was not applied', async () => {
    const config = workerFakeConfigSource(1, `
  reporters: ['list', { name: 'record held step', onEvent(event) {
    if (event.type === 'paused' && event.steps.some((step) => step.number === 3)) {
      console.log('The third step is held.');
    }
  } }],`);
    const { dir } = project(`${WAIT_FOR_RELEASE}
import { test } from 'e2e';

test('waits between pages', async ({ screen }) => {
  await screen.navigate('/one');
  await screen.navigate('/two');
  await waitForRelease();
  await screen.navigate('/three');
});
`, config);
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);

    // Runs step 2, then dies while the test waits before step 3.
    await nextKilledAfterTwo(dir);
    await logShows(dir, 'The third step is held.');

    const missed = e2e(dir, ['run', '--step', 'next']);
    expect(missed.exitCode).toBe(0);
    expect(missed.stdout).toContain('e2e run --step next was not applied: the step below was held while no command waited');
    expect(missed.stdout).toContain(`Paused (${printedPauseId(missed.stdout)}) before step 3`);
    expect(missed.stdout).not.toContain('✓ screen.navigate "/three"');

    const last = e2e(dir, ['run', '--step', 'next']);
    expect(last.stdout).toContain('✓ screen.navigate "/three"');
    expect(last.stdout).toContain('1 passed (1)');
  });

  it('delivers a long answer before a stopped run exits', async () => {
    const { dir } = project(`${WAIT_FOR_RELEASE}
import { test } from 'e2e';

async function printWhileHeld() {
  await waitForRelease();
  for (let line = 0; line < 500; line += 1) console.log(line, 'x'.repeat(1_000));
}

test('prints a lot while held', async ({ screen }) => {
  await screen.navigate('/one');
  const printed = printWhileHeld();
  await screen.navigate('/two');
  await printed;
});
`);
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);
    // The output lands while step 2 is held, after the start's answer.
    fs.writeFileSync(path.join(dir, 'release'), '');
    await logShows(dir, `499 ${'x'.repeat(1_000)}`);
    const stopped = e2e(dir, ['run', '--step', 'stop']);
    expect(stopped.exitCode).toBe(130);
    expect(stopped.stdout).toContain(`499 ${'x'.repeat(1_000)}`);
    expect(stopped.stdout).toMatch(/The stepped run has ended\.\n$/);
  });

  it('prints an agent step once', () => {
    const { dir } = project(
      `import { test } from 'e2e';

test('acts', async ({ screen, agent }) => {
  await screen.navigate('/one');
  await agent.act('press the button');
});
`,
      workerFakeConfigSource(1, "\n  agents: { default: { executor: { name: 'own', runStep: async () => ({ status: 'passed', summary: 'done' }) } } },"),
    );
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);
    const ran = e2e(dir, ['run', '--step', 'next']);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.split('agent.act "press the button"').length - 1).toBe(1);
  });

  it('keeps the end of a run that ended with no command waiting for the next command', async () => {
    // The summary prints before the reporters finish, and the run ends after the last onSummary.
    const config = workerFakeConfigSource(1, `
  reporters: ['list', { name: 'record end', onSummary() {
    console.log('The reporters have finished.');
  } }],`);
    const { dir } = project(`${WAIT_FOR_RELEASE}
import { test } from 'e2e';

test('waits after the last page', async ({ screen }) => {
  await screen.navigate('/one');
  await screen.navigate('/two');
  await waitForRelease();
});
`, config);
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);
    // Runs the last step, then dies while the test finishes.
    await nextKilledAfterTwo(dir);
    await logShows(dir, 'The reporters have finished.');

    const end = e2e(dir, ['run', '--step', 'next']);
    expect(end.exitCode).toBe(0);
    expect(end.stdout).toContain('e2e run --step next was not applied: the run had ended.');
    expect(end.stdout).toContain('1 passed (1)');
    expect(end.stdout).toMatch(/The stepped run has ended\.\n$/);
  });

  it('prints a failed step\'s message without a raw carriage return', () => {
    const { dir } = project(
      `import { test } from 'e2e';

test('taps', async ({ screen }) => {
  await screen.navigate('/one');
  await screen.getByRole('button', 'Submit').tap();
});
`,
      `import type { E2EConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

const engine = createFakeEngine({ perform: () => { throw new Error('line one\\r\\nline two'); } }).engine;

export default {
  targets: [{ name: 'fake', engine }],
  workers: 1,
} satisfies E2EConfig;
`,
    );
    expect(e2e(dir, ['run', '--step']).exitCode).toBe(0);
    const failed = e2e(dir, ['run', '--step', 'next']);
    expect(failed.stdout).toContain('  ENGINE_FAILURE: actions failed: line one\uFFFD\n  line two\n');
    expect(failed.stdout).not.toContain('\r');
  });

  it('shows a secret on a held screen as its placeholder', () => {
    const { dir } = project(
      SUITE,
      `import type { E2EConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

const tree = { ref: { id: 'root', revision: '' }, role: 'root', name: '', children: [{ ref: { id: 'label', revision: '' }, role: 'text', name: 'Token held-token-42' }] };

export default {
  targets: [{ name: 'fake', engine: createFakeEngine({ tree }).engine }],
  workers: 1,
  secrets: { apiToken: 'held-token-42' },
} satisfies E2EConfig;
`,
    );
    const started = e2e(dir, ['run', '--step']);
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain('Token <secret:apiToken>');
    expect(started.stdout).not.toContain('held-token-42');
  });
});
