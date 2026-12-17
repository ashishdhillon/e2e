/**
 * What a handle's screen policy keeps from automation, through the runner:
 * a handle that declares `allowPixels: false` gets no pixel to a model or
 * into a failure's evidence, even pixels its engine captured unasked, and an
 * observation that sets `withheld` is refused to the agent and kept out of
 * the trace and the failure's evidence, while the test's own locators still
 * read it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineBehavior } from '../helpers/fake-engine.ts';
import { resultByTitle, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { PNG_1X1 } from '../helpers/snapshot.ts';

const WITHHELD = 'the app hides this screen from automation';

const SUITE = `import { test, expect } from 'e2e';

test('a locator reads the screen', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button', 'Submit')).toBeVisible();
  await screen.getByRole('button', 'Submit').tap();
});

test('the agent acts', async ({ app, agent }) => {
  await app.open();
  await agent.act('Tap Submit');
});

test('a failure', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', 'Submit').tap();
  throw new Error('failed on purpose');
});
`;

const pixels = { data: PNG_1X1, mediaType: 'image/png', scale: 1 } as const;

/** Runs the suite on a fake web engine with `behavior`, tracing every attempt, the agent scripted to look and then finish. */
async function runOn(behavior: FakeEngineBehavior): Promise<{ outcome: RunOutcome; project: FixtureProject }> {
  const model = installFakeLoopModel((call) =>
    call.turn === 1
      ? [{ toolName: 'screenshot', input: {} }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'tapped Submit' } }],
  );
  const fake = createFakeEngine({ platform: 'web', artifacts: true, pixels: () => ({ pixels }), ...behavior });
  return runProject(
    { 'tests/policy.e2e.ts': SUITE },
    { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }], trace: 'on', agents: { default: { model } } } },
  );
}

function screenshots(outcome: RunOutcome) {
  return outcome.results.flatMap((result) => result.attempts.flatMap((attempt) => attempt.artifacts)).filter((artifact) => artifact.kind === 'screenshot');
}

describe('a handle that allows pixels', () => {
  let outcome: RunOutcome;
  let project: FixtureProject;
  let imageParts: readonly number[];

  beforeAll(async () => {
    ({ outcome, project } = await runOn({}));
    imageParts = loopCalls.map((call) => call.imageParts);
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('sends the model the screenshot it asked for, keeps a screenshot of the failure, and traces the screen', () => {
    expect(resultByTitle(outcome, 'the agent acts').status).toBe('passed');
    expect(imageParts.some((count) => count > 0)).toBe(true);
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.failure).toMatchObject({ screen: expect.anything(), screenshot: expect.anything() });
    expect(resultByTitle(outcome, 'the agent acts').attempts[0]!.steps.some((step) => step.screen !== undefined)).toBe(true);
  });
});

describe('a handle that refuses automated pixels', () => {
  let outcome: RunOutcome;
  let project: FixtureProject;
  let imageParts: readonly number[];

  beforeAll(async () => {
    ({ outcome, project } = await runOn({ allowPixels: false, unaskedPixels: true }));
    imageParts = loopCalls.map((call) => call.imageParts);
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('sends the model no pixels, asked for or captured unasked', () => {
    const result = resultByTitle(outcome, 'the agent acts');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
    expect(imageParts.length).toBeGreaterThan(0);
    expect(imageParts.every((count) => count === 0)).toBe(true);
  });

  it('keeps the screen text of a failure and no screenshot', () => {
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.error?.message).toContain('failed on purpose');
    expect(failed.failure).toMatchObject({ screen: expect.anything() });
    expect(failed.failure).not.toHaveProperty('screenshot');
    expect(screenshots(outcome)).toEqual([]);
  });

  it('still lets locators read and act', () => {
    expect(resultByTitle(outcome, 'a locator reads the screen').status).toBe('passed');
  });
});

describe('a handle that withholds its screen', () => {
  let outcome: RunOutcome;
  let project: FixtureProject;
  let modelCalls: number;

  beforeAll(async () => {
    ({ outcome, project } = await runOn({ withheld: () => WITHHELD }));
    modelCalls = loopCalls.length;
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('lets the test locators read and act on it', () => {
    const result = resultByTitle(outcome, 'a locator reads the screen');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
  });

  it('refuses the agent before any model call', () => {
    const error = resultByTitle(outcome, 'the agent acts').attempts[0]!.error;
    expect(error).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining(WITHHELD) });
    expect(modelCalls).toBe(0);
  });

  it('keeps the screen out of the trace and the failure evidence', () => {
    for (const result of outcome.results) {
      for (const attempt of result.attempts) {
        expect(attempt.steps.filter((step) => step.screen !== undefined), JSON.stringify(result.test)).toEqual([]);
      }
    }
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.error?.message).toContain('failed on purpose');
    expect(failed.failure ?? {}).not.toHaveProperty('screen');
    expect(failed.failure ?? {}).not.toHaveProperty('nodes');
  });
});

it('skips failure screenshots when an observable handle throws UNSUPPORTED_CAPABILITY from observe()', async () => {
  const { ConfigurationError } = await import('@e2e-dev/core/engine');
  const { outcome, project } = await runOn({
    observe: () => { throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'observation refused'); },
  });
  try {
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.error?.message).toContain('failed on purpose');
    expect(failed.failure ?? {}).not.toHaveProperty('screenshot');
    expect(failed.failure ?? {}).not.toHaveProperty('screen');
  } finally {
    project.cleanup();
  }
});
