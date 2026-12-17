/**
 * A secret the web engine's app.basicAuth holds. The engine takes the
 * credentials as plain strings and answers a basic-auth challenge with them;
 * the run knows them as secrets only because `config.secrets` declares them.
 * Declared, the password and the base64 credential the `Authorization`
 * header carries are redacted wherever the page echoes them: the failure
 * message, the screen, the report, the trace pages, every file the reporters
 * write, and text downloads. The protection is text only: screenshots and
 * the model's pixels are kept, as with no secret.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { web } from '@e2e-dev/web';
import type { E2EConfig } from '../../src/index.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { contentsUnder, createProject, resultByTitle, runExistingWithConfigFile, runProject, runProjectWithConfigFile, type FixtureProject } from '../helpers/run-project.ts';

const PASSWORD = 'basic-Pa55-7Qz';
/** What the `Authorization: Basic` header carries for ada and the password, which the page echoes. */
const CREDENTIAL = Buffer.from(`ada:${PASSWORD}`).toString('base64');

const CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

const password = ${JSON.stringify(PASSWORD)};

export default {
  targets: [
    {
      name: 'web',
      engine: web({ app: { url: process.env.APP_URL!, basicAuth: { username: 'ada', password } } }),
    },
  ],
  workers: 2,
  reporters: ['markdown', 'junit'],
  secrets: {
    stagingPassword: password,
    stagingCredential: Buffer.from(\`ada:\${password}\`).toString('base64'),
  },
} satisfies E2EConfig;
`;

const SUITE = `import { test, expect } from 'e2e';

test('signs in through basic auth', async ({ screen }) => {
  await screen.navigate('/basic-auth');
  await expect(screen.getByRole('heading', { name: 'Signed in as ada' })).toBeVisible();
});

test('fails on the echoed password', async ({ screen }) => {
  await screen.navigate('/basic-auth');
  await expect(screen.getByTestId('echo')).toHaveText('something else', { timeout: 500 });
});

test('fails on the echoed Authorization header', async ({ screen }) => {
  await screen.navigate('/basic-auth');
  await expect(screen.getByTestId('header')).toHaveText('something else', { timeout: 500 });
});

test('downloads the echoed headers', async ({ context, screen }) => {
  await screen.navigate('/basic-auth');
  await context.waitForDownload(() => screen.locator('a[download]').tap());
});

test('takes a screenshot of the page with an engine-held secret', async ({ screen }) => {
  await screen.navigate('/basic-auth');
  await screen.screenshot('echo');
});
`;

describe('a declared secret an engine option holds', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProjectWithConfigFile(
      { 'tests/basic-auth.e2e.ts': SUITE },
      { appUrl: app.url, configSource: CONFIG },
    ));
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('answers the challenge with the plain value', () => {
    expect(resultByTitle(outcome, 'signs in through basic auth').status, JSON.stringify(outcome.report.run.errors)).toBe('passed');
  });

  it('redacts the value the page echoes from the failure, the report, and the reporters\' files', () => {
    const error = resultByTitle(outcome, 'fails on the echoed password').attempts[0]!.error!;
    expect(error.message).toContain('<secret:stagingPassword>');
    expect(JSON.stringify(outcome.report)).not.toContain(PASSWORD);
    const contents = contentsUnder(`${project.dir}/.e2e`);
    for (const [file, text] of contents) expect(text, file).not.toContain(PASSWORD);
  });

  it('redacts the base64 credential of the echoed header everywhere: failure, screen, trace pages, download', () => {
    const error = resultByTitle(outcome, 'fails on the echoed Authorization header').attempts[0]!.error!;
    expect(error.message).toContain('Basic <secret:stagingCredential>');
    expect(JSON.stringify(outcome.report)).not.toContain(CREDENTIAL);
    const contents = contentsUnder(`${project.dir}/.e2e`);
    for (const written of ['/screen-at-failure.txt', '/trace.md', '/downloads/']) {
      expect(contents.some(([name]) => name.includes(written)), written).toBe(true);
    }
    for (const [file, text] of contents) expect(text, file).not.toContain(CREDENTIAL);
  });

  it('protects the secret as text only: screenshots are kept, the text download rewritten', () => {
    const shot = resultByTitle(outcome, 'takes a screenshot of the page with an engine-held secret');
    expect(shot.status, JSON.stringify(shot.attempts[0]?.error)).toBe('passed');
    const failure = resultByTitle(outcome, 'fails on the echoed Authorization header').attempts[0]!;
    expect(failure.artifacts.filter((artifact) => artifact.kind === 'screenshot')).toHaveLength(1);
    const download = resultByTitle(outcome, 'downloads the echoed headers').attempts[0]!.artifacts.find((artifact) => artifact.kind === 'download')!;
    expect(download.redaction).toBe('complete');
  });
});

describe('what the model sees of an engine-held secret', () => {
  it('reads the redacted tree, never the credential, with its pixels as with no secret', async () => {
    const app = await startFixtureApp();
    const model = installFakeModel(() => judgment(true, 'it does'));
    const { outcome, project } = await runProject(
      {
        'tests/judge.e2e.ts': `import { test } from 'e2e';

test('judges the echo with vision on', async ({ screen, agent }) => {
  await screen.navigate('/basic-auth');
  await agent.assert('the page shows a Basic credential', { vision: true });
});
`,
      },
      {
        appUrl: app.url,
        config: {
          targets: [
            {
              name: 'web',
              engine: web({ app: { url: app.url, basicAuth: { username: 'ada', password: PASSWORD } } }),
            },
          ],
          agents: { default: { model } },
          secrets: { stagingPassword: PASSWORD, stagingCredential: CREDENTIAL },
        },
      },
    );
    try {
      const result = resultByTitle(outcome, 'judges the echo with vision on');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      const judged = fakeCalls.find((call) => call.instruction === 'the page shows a Basic credential')!;
      expect(judged.observation).toContain('Basic <secret:stagingCredential>');
      expect(judged.prompt).not.toContain(CREDENTIAL);
      expect(judged.prompt).not.toContain(PASSWORD);
      expect(judged.images).toHaveLength(1);
      const step = result.attempts[0]!.steps.find((candidate) => candidate.api === 'agent.assert')!;
      expect(step.visionDegraded).toBeUndefined();
      expect(step.visionInput).toBe(true);
    } finally {
      project.cleanup();
      await app.close();
    }
  }, 120_000);
});

describe('re-evaluating e2e.config.ts during test collection', () => {
  it('allows fixtures/test.ts to import e2e.config.ts under both default and --config runs', async () => {
    const project = createProject({
      'e2e.config.ts': `import type { E2EConfig } from 'e2e';
import { secrets } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

const previewSecret = secrets.get('previewPassword');
const engine = createFakeEngine({
  scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }],
  onOpen: () => {
    if (previewSecret.name !== 'previewPassword') throw new Error('unexpected preview handle');
  },
}).engine;

export default {
  targets: [{ name: 'local', engine }],
  workers: 1,
  secrets: { previewPassword: 'preview-secret-99' },
  credentials: { admin: { username: 'admin@example.com', password: 'admin-password-99' } },
} satisfies E2EConfig;
`,
      'e2e.staging.ts': `import type { E2EConfig } from 'e2e';
import { secrets } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

const stagingSecret = secrets.get('stagingToken');
const engine = createFakeEngine({
  scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }],
  onOpen: () => {
    if (stagingSecret.name !== 'stagingToken') throw new Error('unexpected staging handle');
  },
}).engine;

export default {
  targets: [{ name: 'staging', engine }],
  workers: 1,
  secrets: { stagingToken: 'staging-secret-42' },
} satisfies E2EConfig;
`,
      'fixtures/test.ts': `import { test as base } from 'e2e';
import config from '../e2e.config.js';

export const test = base.extend<{ targetCount: number }>({
  targetCount: async ({}, use) => {
    await use(config.targets.length);
  },
});
`,
      'tests/reimport.e2e.ts': `import { expect, secrets } from 'e2e';
import { test } from '../fixtures/test.js';

test('fills the active config secret after importing e2e.config.ts', async ({ app, screen, targetCount }) => {
  expect(targetCount).toBe(1);
  await app.open();
  const activeSecret = process.env.ACTIVE_SECRET ?? 'previewPassword';
  await screen.getByLabel('Token').fill(secrets.get(activeSecret));
});
`,
    });
    const previousActive = process.env['ACTIVE_SECRET'];
    try {
      delete process.env['ACTIVE_SECRET'];
      const defaultRun = await runExistingWithConfigFile(project, {});
      expect(defaultRun.report.run.errors).toEqual([]);
      expect(resultByTitle(defaultRun, 'fills the active config secret after importing e2e.config.ts').status).toBe('passed');

      process.env['ACTIVE_SECRET'] = 'stagingToken';
      const stagingRun = await runExistingWithConfigFile(project, {
        runOptions: { configPath: 'e2e.staging.ts' },
      });
      expect(stagingRun.report.run.errors).toEqual([]);
      expect(resultByTitle(stagingRun, 'fills the active config secret after importing e2e.config.ts').status).toBe('passed');
    } finally {
      if (previousActive === undefined) delete process.env['ACTIVE_SECRET'];
      else process.env['ACTIVE_SECRET'] = previousActive;
      project.cleanup();
    }
  }, 60_000);

  it('reports SECRET_UNAVAILABLE at use time for unconfigured secrets and credential passwords in fill and agent params', async () => {
    const modelCalls: string[] = [];
    const model = installFakeModel((call) => {
      modelCalls.push(call.instruction);
      return judgment(true, 'should not run');
    });
    const fake = createFakeEngine({
      scene: () => [
        { id: 'token', role: 'textbox', name: 'Token', value: '' },
        { id: 'password', role: 'textbox', name: 'Password', value: '', inputPurpose: 'password', states: { secure: true } },
      ],
    });
    const { outcome, project } = await runProject(
      {
        'tests/missing-secrets.e2e.ts': `import { test, expect, secrets } from 'e2e';

test('secrets.get() returns a reference without throwing inside a test until used', async ({ app, screen }) => {
  await app.open();
  const missing = secrets.get('missing');
  const credPass = secrets.get('admin.password');
  expect(missing.name).toBe('missing');
  expect(credPass.name).toBe('admin.password');
  await expect(screen.getByLabel('Token').fill(missing)).rejects.toMatchObject({
    code: 'SECRET_UNAVAILABLE',
    message: expect.stringContaining('E2E_SECRET_MISSING'),
  });
  await expect(screen.getByLabel('Password').fill(credPass)).rejects.toMatchObject({
    code: 'SECRET_UNAVAILABLE',
    message: expect.stringContaining('credential "admin"\\'s password is credentials.user("admin").password'),
  });
});

test('agent.act with missing secret', async ({ app, agent }) => {
  await app.open();
  const missing = secrets.get('missing');
  await agent.act('fill the token', { params: { token: missing } });
});

test('agent.act with credential password via secrets.get', async ({ app, agent }) => {
  await app.open();
  const credPass = secrets.get('admin.password');
  await agent.act('sign in', { params: { password: credPass } });
});

test('agent.assert with missing secret', async ({ app, agent }) => {
  await app.open();
  const missing = secrets.get('missing');
  await agent.assert('shows the token', { params: { token: missing } });
});

test('agent.assert explore with missing secret', async ({ app, agent }) => {
  await app.open();
  const missing = secrets.get('missing');
  await agent.assert('shows the token', { explore: true, params: { token: missing } });
});

test('agent.waitFor with missing secret', async ({ app, agent }) => {
  await app.open();
  const missing = secrets.get('missing');
  await agent.waitFor('token is shown', { params: { token: missing } });
});
`,
      },
      {
        appUrl: FAKE_APP_URL,
        config: {
          targets: [{ name: 'fake', engine: fake.engine }],
          workers: 1,
          agents: { default: { model } },
          credentials: { admin: { username: 'ada', password: 'admin-password-99' } },
          secrets: { configured: 'configured-secret-99' },
        } as Partial<E2EConfig>,
      },
    );
    try {
      expect(modelCalls).toEqual([]);
      const useTime = resultByTitle(outcome, 'secrets.get() returns a reference without throwing inside a test until used');
      expect(useTime.status, JSON.stringify(useTime.attempts[0]?.error)).toBe('passed');
      expect(resultByTitle(outcome, 'agent.act with missing secret').attempts[0]!.error).toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('E2E_SECRET_MISSING'),
      });
      expect(resultByTitle(outcome, 'agent.act with credential password via secrets.get').attempts[0]!.error).toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('credential "admin"\'s password is credentials.user("admin").password'),
      });
      expect(resultByTitle(outcome, 'agent.assert with missing secret').attempts[0]!.error).toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('E2E_SECRET_MISSING'),
      });
      expect(resultByTitle(outcome, 'agent.assert explore with missing secret').attempts[0]!.error).toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('E2E_SECRET_MISSING'),
      });
      expect(resultByTitle(outcome, 'agent.waitFor with missing secret').attempts[0]!.error).toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('E2E_SECRET_MISSING'),
      });
    } finally {
      project.cleanup();
    }
  }, 60_000);
});
