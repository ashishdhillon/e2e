/** A named client's secrets stay redacted through teardown. Standalone launches have their own lifetime. */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { gate } from '../helpers/gate.ts';
import { contentsUnder, resultByTitle, runProject } from '../helpers/run-project.ts';

const CODE_VALUE = 'one-time-code-558201';

const made = (target: string) => `import { test, expect, secrets } from 'e2e';

test('the test session shows a value only a context it closed resolved', async ({ app, screen, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest', target: '${target}' });
  await guest.screen.navigate('/');
  await guest.screen.getByLabel('Code').fill(secrets.get('CODE'));
  await guest.dispose();
  globalThis.madeContextSecretTree = await screen.tree();
  await expect(screen.getByText('never on the screen')).toBeVisible();
});
`;

describe('secrets in named launches', { timeout: 60_000 }, () => {
  it('rejects a secret in the client name or overrides before opening a handle', async () => {
    const fake = createFakeEngine();
    const { outcome, project } = await runProject({
      'tests/name.e2e.ts': `import { test, expect, secrets } from 'e2e';
test('invalid launches', async ({ launch }) => {
  await expect(launch({ name: 'client-${CODE_VALUE}' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(launch({ name: 'guest', overrides: { code: secrets.get('CODE') } })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
});`,
    }, { config: engineConfig(fake.engine, { secrets: { CODE: CODE_VALUE } }) });
    try {
      const attempt = resultByTitle(outcome, 'invalid launches').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(fake.opens).toHaveLength(1);
      expect(JSON.stringify(outcome)).not.toContain(CODE_VALUE);
    } finally {
      project.cleanup();
    }
  });

  it.each(['fake', 'other'])('keeps secrets redacted after a client on %s closes', async (target) => {
    const fake = createFakeEngine({
      scene: () => [
        { id: 'sms', role: 'paragraph', name: '', text: `your code is ${CODE_VALUE}` },
        { id: 'code', role: 'textbox', name: 'Code', value: '' },
      ],
    });
    const { outcome, project } = await runProject(
      { 'tests/made.e2e.ts': made(target) },
      {
        config: {
          targets: ['fake', 'other'].map((name) => ({ name, engine: fake.engine })),
          secrets: { CODE: () => CODE_VALUE }, trace: 'on', actionTimeout: 300, assertionTimeout: 200,
        },
        runOptions: { targetIds: ['fake'] },
      },
    );
    try {
      expect(resultByTitle(outcome, 'the test session shows a value only a context it closed resolved').attempts[0]?.error?.code).toBe('ASSERTION_FAILED');
      expect((globalThis as { madeContextSecretTree?: string }).madeContextSecretTree).toContain('your code is <secret:CODE>');
      expect(JSON.stringify(outcome)).not.toContain(CODE_VALUE);
      for (const [file, content] of contentsUnder(path.join(project.dir, '.e2e'))) expect(content, file).not.toContain(CODE_VALUE);
    } finally {
      delete (globalThis as { madeContextSecretTree?: string }).madeContextSecretTree;
      project.cleanup();
    }
  });
});

describe('launch() and a running e2e test', { timeout: 60_000 }, () => {
  it('leaves a launched context open for the caller and keeps its steps and video out of the report', async () => {
    const fake = createFakeEngine({ video: true });
    const { outcome, project } = await runProject(
      {
        'tests/launch.e2e.ts': `import { test } from 'e2e';
import { launch, type Context } from '@e2e-dev/core';
import { createFakeEngine } from '../../../helpers/fake-engine.ts';

let standalone: Context;

test('launch inside a test', async ({ screen }) => {
  await screen.navigate('/reported');
  standalone = await launch(createFakeEngine({ video: true }).engine);
  await standalone.screen.navigate('/standalone');
});

test.afterAll(async () => {
  await using context = standalone;
  await context.screen.navigate('/after-test');
});
`,
      },
      { config: engineConfig(fake.engine, { video: 'on' }) },
    );
    try {
      const attempt = resultByTitle(outcome, 'launch inside a test').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(outcome.report.run.errors).toEqual([]);
      expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, '/reported']]);
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => video.actor)).toEqual([undefined]);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a standalone worker fixture separate from a client named launch-1', async () => {
    const fake = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/allowed.e2e.ts': `import { test as base, expect } from 'e2e';
import { launch as standalone } from '@e2e-dev/core';
import { createFakeEngine } from '../../../helpers/fake-engine.ts';

const test = base.extend<{}, { openStandalone: (path: string) => Promise<void> }>({
  openStandalone: [async ({}, use) => {
    const launched = await standalone(createFakeEngine().engine);
    try {
      await use(async (target) => { await launched.screen.navigate(target); });
    } finally {
      await launched.dispose();
    }
  }, { scope: 'worker' }],
});

test('allows a launch-1 context and a worker fixture launch', async ({ app, launch, openStandalone }) => {
  await app.open();
  await openStandalone('/standalone-1');
  const named = await launch({ name: 'launch-1' });
  await named.app.open();
  await named.dispose();
});

test('keeps the worker fixture launch open across tests without mirroring its steps', async ({ app, openStandalone }) => {
  await app.open();
  await openStandalone('/standalone-2');
});
`,
      },
      { config: engineConfig(fake.engine) },
    );
    try {
      const first = resultByTitle(outcome, 'allows a launch-1 context and a worker fixture launch');
      const second = resultByTitle(outcome, 'keeps the worker fixture launch open across tests without mirroring its steps');
      expect(first.status, JSON.stringify(first.attempts[0]?.error)).toBe('passed');
      expect(second.status, JSON.stringify(second.attempts[0]?.error)).toBe('passed');
      expect(first.attempts[0]!.steps.some((step) => step.actor === 'launch-1')).toBe(true);
      expect(first.attempts[0]!.steps.some((step) => step.label.includes('/standalone-1'))).toBe(false);
      expect(second.attempts[0]!.steps.some((step) => step.label.includes('/standalone-2'))).toBe(false);
    } finally {
      project.cleanup();
    }
  });
});

it.each(['normal', 'timed out'])('protects secrets in queued downloads when teardown is %s', async (teardown) => {
  const slow = teardown === 'timed out';
  const resume = gate();
  const closed = gate();
  const first = new Blob([CODE_VALUE], { type: 'text/plain' });
  const second = new Blob([CODE_VALUE], { type: 'text/plain' });
  if (slow) first.arrayBuffer = async () => { await resume.promise; return Blob.prototype.arrayBuffer.call(first); };
  const fake = createFakeEngine({
    scene: () => [{ id: 'code', role: 'textbox', name: 'Code', value: '' }],
    onClose(index) {
      if (index === 1) return closed.open();
      fake.emit(1, { type: 'download', data: first, suggestedFilename: 'invoice.txt' });
      fake.emit(1, { type: 'download', data: second, suggestedFilename: 'receipt.txt' });
    },
  });
  const suite = `import { test, secrets } from 'e2e';
    test('download', async ({ app, screen, launch }) => {
      await app.open();
      await screen.getByLabel('Code').fill(secrets.get('CODE'));
      const guest = await launch({ name: 'guest' });
      await guest.screen.navigate('/');
    });`;
  const { outcome, project } = await runProject({ 'tests/download.e2e.ts': suite }, {
    config: engineConfig(fake.engine, { cleanupTimeout: slow ? 200 : 5_000, secrets: { CODE: () => CODE_VALUE, API_KEY: 'unrelated-static-key' } }),
  });
  try {
    const attempt = resultByTitle(outcome, 'download').attempts[0]!;
    expect(attempt.status).toBe('passed');
    if (slow) {
      expect(attempt.secondaryErrors.map((error) => error.code)).toContain('CLEANUP_TIMEOUT');
      resume.open();
      await closed.promise;
      const files = contentsUnder(path.join(project.dir, '.e2e', 'results'));
      expect(files.filter(([file]) => file.includes(`${path.sep}downloads${path.sep}`))).toEqual([]);
      return;
    }
    const downloads = attempt.artifacts.filter(({ kind }) => kind === 'download');
    expect(downloads).toHaveLength(2);
    for (const download of downloads) {
      expect(download.actor).toBe('guest');
      expect(readFileSync(path.join(project.dir, '.e2e', 'results', download.path!), 'utf8')).toBe('<secret:CODE>');
    }
  } finally {
    project.cleanup();
  }
});
