/** Named clients share the test's report and cleanup. Their steps, artifacts and replays retain the client name. */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { encodeSync } from '@swc/anyfiles-image';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { RunOutcome } from '../../src/run/runner.ts';
import { defineService } from '../../src/index.ts';
import { TestError } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineBehavior, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { gate } from '../helpers/gate.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';

const SETUP = `import { test } from 'e2e';

test.setup('signs the author in', { sessions: ['author'] }, async ({ app, session }) => {
  await app.open();
  await session.save('author');
});

test.setup('signs the reviewer in', { sessions: ['reviewer'] }, async ({ app, session }) => {
  await app.open();
  await session.save('reviewer');
});

test.setup('signs a stranger in', { sessions: ['stranger'] }, async ({ app, session }) => {
  await app.open();
  await session.save('stranger');
});
`;

const SUITE = `import { test, expect, describe } from 'e2e';

const refusal = async (making) => {
  try {
    await making;
  } catch (cause) {
    return cause.code + ': ' + cause.message;
  }
  return 'made';
};

test('two users drive the app', { session: 'author', sessions: ['reviewer'] }, async ({ app, screen, context, launch }) => {
  const reviewer = await launch({ name: 'reviewer', session: 'reviewer' });
  globalThis.contextCreateFacts = { name: reviewer.name, target: reviewer.target, own: context.name };
  await app.open();
  await reviewer.screen.navigate('/review');
  await screen.getByRole('button', 'Increment').tap();
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('0');
  await reviewer.screen.getByRole('button', 'Increment').tap();
  await reviewer.screen.getByRole('button', 'Increment').tap();
  await expect(screen.getByRole('status', 'Count')).toHaveText('1');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('2');
});

test('closes a context early and reserves the name', async ({ app, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/first');
  const disposing = guest.dispose();
  expect(guest.dispose()).toBe(disposing);
  await disposing;
  expect(guest.dispose()).toBe(disposing);
  const after = await refusal(guest.screen.navigate('/after-close'));
  const duplicate = await refusal(launch({ name: 'GUEST' }));
  expect(duplicate).toContain('already used');
  globalThis.contextCreateClosed = { after };
});

test('opens two peers', async ({ app, launch }) => {
  await app.open();
  const second = await launch({ name: 'second' });
  const third = await launch({ name: 'third' });
  await third.screen.navigate('/third');
  await second.screen.navigate('/second');
});

test('refuses invalid launches', { sessions: ['reviewer'] }, async ({ app, context, launch }) => {
  await app.open();
  const open = await launch({ name: 'open' });
  globalThis.contextCreateRefused = {
    named: (await launch({ name: 'Context-1' })).name,
    unnamed: await refusal(launch({})),
    missing: await refusal(launch()),
    blank: await refusal(launch({ name: '' })),
    path: await refusal(launch({ name: '../up' })),
    own: await refusal(launch({ name: 'default' })),
    ownCase: await refusal(launch({ name: 'Default' })),
    twice: await refusal(launch({ name: 'open' })),
    otherCase: await refusal(launch({ name: 'OPEN' })),
    video: await refusal(launch({ name: 'Video' })),
    part: await refusal(launch({ name: 'guest-part2' })),
    extra: await refusal(launch({ name: 'typo', sesion: 'reviewer' })),
    both: await refusal(launch({ name: 'both', session: 'reviewer', storage: new Blob() })),
    badOverrides: await refusal(launch({ name: 'bad-overrides', overrides: 42 })),
    badStorage: await refusal(launch({ name: 'storage', storage: 'wrong' })),
    badSignal: await refusal(launch({ name: 'signal', signal: {} })),
    cancelled: await refusal(launch({ name: 'aborted', signal: AbortSignal.abort() })),
    unlisted: await refusal(launch({ name: 'other', session: 'stranger' })),
    closeOwn: await refusal(context.dispose()),
    fromMade: typeof open.create,
  };
});

test('both users ask the agent the same thing', async ({ app, agent, screen, launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await app.open();
  await reviewer.screen.navigate('/');
  await agent.act('increment the counter');
  await reviewer.agent.act('increment the counter');
  await reviewer.agent.act('increment the counter');
  await expect(screen.getByRole('status', 'Count')).toHaveText('1');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('2');
});

test('fails on the made context', async ({ app, launch }) => {
  await app.open();
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.screen.getByRole('button', 'Never there').tap();
});

test('never awaits the context it makes', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
});

describe('a hook', () => {
  test.beforeEach(async ({ launch }) => {
    globalThis.contextCreateFromHook = await launch({ name: 'from-hook' });
  });

  test('uses the context its hook made', async ({ app }) => {
    await app.open();
    await globalThis.contextCreateFromHook.screen.navigate('/from-the-hook');
  });
});
`;

const UNSUPPORTED = `import { test } from 'e2e';

test('asks an engine that hosts one context', async ({ app, launch }) => {
  await app.open();
  try {
    await launch({ name: 'reviewer' });
  } catch (cause) {
    globalThis.contextCreateUnsupported = cause.code + ': ' + cause.message;
    throw cause;
  }
});
`;

const scene: NonNullable<FakeEngineBehavior['scene']> = () => {
  const counter = { id: 'counter', role: 'status' as const, name: 'Count', text: '0' };
  return [
    counter,
    {
      id: 'increment', role: 'button' as const, name: 'Increment',
      on(action) {
        if (action.kind === 'tap') counter.text = String(Number(counter.text) + 1);
      },
    },
  ];
};

/** Taps Increment once, unless a replay already did. */
function incrementExecutor(calls: { count: number }): StepExecutor {
  return {
    name: 'increment-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      calls.count += 1;
      if ((context.replayedPrefix?.replayedActions.length ?? 0) === 0) {
        const observation = await context.observe();
        await context.actions.tap({ id: nodeIdFor(observation.text, /button "Increment"/) });
      }
      return { status: 'passed' as const, summary: 'incremented' };
    },
  };
}

interface Globals {
  contextCreateFacts?: { name: string; target: string; own: string };
  contextCreateClosed?: { after: string };
  contextCreateRefused?: Record<string, string>;
  contextCreateUnsupported?: string;
}
const globals = globalThis as Globals;

describe('launch() inside a test', { timeout: 120_000 }, () => {
  let outcome: RunOutcome;
  let replayed: RunOutcome;
  let project: FixtureProject;
  let fake: FakeEngineHandle;
  let statsOfFirstRun: ReturnType<FakeEngineHandle['stats']>;
  /** The handles the first run restored a saved session on. */
  let restoredOnFirstRun: readonly number[];
  const calls = { count: 0 };
  let callsOfFirstRun = 0;
  let videosOnDisk: readonly string[] = [];

  beforeAll(async () => {
    fake = createFakeEngine({ video: true, storage: true, scene });
    project = createProject({ 'tests/auth.setup.e2e.ts': SETUP, 'tests/contexts.e2e.ts': SUITE });
    const config = engineConfig(fake.engine, {
      video: 'on', actionTimeout: 300, assertionTimeout: 300, cleanupTimeout: 2_000,
      agents: { default: { executor: incrementExecutor(calls) } }, cache: 'read-write',
    });
    outcome = await runExisting(project, { config });
    statsOfFirstRun = fake.stats();
    restoredOnFirstRun = fake.operations.filter((operation) => operation.method === 'storage.set').map((operation) => operation.handle);
    callsOfFirstRun = calls.count;
    // Read before the second run replaces the results directory.
    videosOnDisk = attemptOf('two users drive the app').artifacts.flatMap((artifact) => (artifact.kind === 'video' && artifact.path !== undefined && existsSync(path.join(results(), artifact.path)) ? [artifact.path] : []));
    replayed = await runExisting(project, { config, runOptions: { grep: [/both users ask the agent/] } });
  }, 120_000);

  afterAll(() => project?.cleanup());

  const attemptOf = (title: string, of: RunOutcome = outcome) => resultByTitle(of, title).attempts[0]!;
  const results = () => path.join(project.dir, '.e2e', 'results');

  it('records the made context\'s steps in the test\'s record, under its name and in the order they began', () => {
    const attempt = attemptOf('two users drive the app');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.api, step.status])).toEqual([
      [undefined, 'app.open', 'passed'],
      ['reviewer', 'screen.navigate', 'passed'],
      [undefined, 'locator.tap', 'passed'],
      ['reviewer', 'expect.toHaveText', 'passed'],
      ['reviewer', 'locator.tap', 'passed'],
      ['reviewer', 'locator.tap', 'passed'],
      [undefined, 'expect.toHaveText', 'passed'],
      ['reviewer', 'expect.toHaveText', 'passed'],
    ]);
    expect(attempt.steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(attempt.steps[1]!.source?.file).toBe('tests/contexts.e2e.ts');
    assertValidReport(outcome.report);
  });

  it('names the made context, on the test\'s target, beside the default one', () => {
    expect(globals.contextCreateFacts).toEqual({ name: 'reviewer', target: 'fake', own: 'default' });
  });

  it('runs the setup tests of the sessions the test lists, and no other', () => {
    expect(resultByTitle(outcome, 'signs the author in').status).toBe('passed');
    expect(resultByTitle(outcome, 'signs the reviewer in').status).toBe('passed');
    expect(outcome.results.find((result) => result.test.title === 'signs a stranger in')?.status).not.toBe('passed');
  });

  it('starts the made context from its saved session, on a handle of its own', () => {
    // The test's own context restores the author, the made one the reviewer: two handles, one restore each.
    expect(restoredOnFirstRun).toHaveLength(2);
    expect(new Set(restoredOnFirstRun).size).toBe(2);
    expect(fake.restoredStates).toHaveLength(2);
  });

  it('opens each handle under an attempt id: the test\'s own its attempt\'s, a made context\'s one of its own', () => {
    const ids = fake.opens.map((open) => open.id);
    expect(ids).toEqual(ids.map(() => expect.any(String)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(attemptOf('two users drive the app').id);
  });

  it('keeps the made context\'s video among the test\'s artifacts, under its name', () => {
    const videos = attemptOf('two users drive the app').artifacts.filter((artifact) => artifact.kind === 'video');
    expect(videos.map((video) => video.actor)).toEqual([undefined, 'reviewer']);
    expect(videos[1]!.path).toMatch(/video\/reviewer\.webm$/);
    expect(videosOnDisk).toContain(videos[1]!.path);
  });

  it('closes every context a test made, whether the test closed it or not', () => {
    expect(statsOfFirstRun.closes).toBe(statsOfFirstRun.opens);
    expect(statsOfFirstRun.disposes).toBe(statsOfFirstRun.starts);
  });

  it('keeps a closed context name reserved for the attempt', () => {
    const attempt = attemptOf('closes a context early and reserves the name');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(globals.contextCreateClosed?.after).toMatch(/^CANCELLED: .*context "guest" is closed/);
    expect(attempt.steps.filter((step) => step.actor === 'guest').map((step) => [step.label, step.status])).toEqual([['/first', 'passed'], ['/after-close', 'cancelled']]);
    const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video' && artifact.actor === 'guest');
    expect(videos.map((video) => path.basename(video.path!))).toEqual(['guest.webm']);
  });

  it('reports the steps of two peers in order', () => {
    const attempt = attemptOf('opens two peers');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, ''], ['third', '/third'], ['second', '/second']]);
  });

  it('refuses a bad name, a name taken, a session the test does not list, and closing the default context', () => {
    expect(attemptOf('refuses invalid launches').status, JSON.stringify(attemptOf('refuses invalid launches').error)).toBe('passed');
    const refused = globals.contextCreateRefused!;
    expect(refused['named']).toBe('Context-1');
    expect(refused['missing']).toMatch(/^INVALID_ARGUMENT:/);
    for (const key of ['blank', 'path', 'unnamed']) expect(refused[key], key).toMatch(/^INVALID_ARGUMENT: launch\(\) needs a name/);
    for (const key of ['own', 'ownCase', 'video']) expect(refused[key], key).toMatch(/^INVALID_ARGUMENT: .*reserved name/);
    expect(refused['twice']).toMatch(/^INVALID_ARGUMENT: .*already used the name "open"/);
    expect(refused['otherCase']).toMatch(/^INVALID_ARGUMENT: .*already used the name "OPEN"/);
    // A later part of a video is `<key>~part<n>`, which no name can be.
    expect(refused['part']).toBe('made');
    expect(refused['fromMade']).toBe('undefined');
    expect(refused['extra']).toMatch(/^INVALID_ARGUMENT: .*sesion/);
    for (const key of ['both', 'badOverrides', 'badStorage', 'badSignal']) expect(refused[key], key).toMatch(/^INVALID_ARGUMENT:/);
    expect(refused['cancelled']).toMatch(/^CANCELLED:/);
    expect(refused['unlisted']).toMatch(/^INVALID_CONFIG: .*session: "stranger".*does not list.*add sessions: \["stranger"\] to the test's options/s);
    expect(refused['closeOwn']).toMatch(/^INVALID_ARGUMENT: context\.dispose\(\) releases a context that launch\(\) made/);
  });

  it('fails the test with the made context\'s failure, under its name', () => {
    const attempt = attemptOf('fails on the made context');
    expect(attempt.status).toBe('failed');
    expect(attempt.steps.at(-1)).toMatchObject({ actor: 'reviewer', api: 'locator.tap', status: 'failed' });
  });

  it('fails a test that never awaited launch(), and leaves nothing open', () => {
    const attempt = attemptOf('never awaits the context it makes');
    expect(attempt.status).toBe('failed');
    expect(attempt.error).toMatchObject({ code: 'STEP_NOT_AWAITED' });
    expect(attempt.error?.message).toContain('launch()');
  });

  it('gives a test the context its beforeEach made', () => {
    const attempt = attemptOf('uses the context its hook made');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, ''], ['from-hook', '/from-the-hook']]);
  });

  it('runs the made context\'s agent with the test\'s agent, and records each context\'s steps apart', () => {
    const attempt = attemptOf('both users ask the agent the same thing');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    const acts = attempt.steps.filter((step) => step.api === 'agent.act');
    expect(acts.map((step) => [step.actor, step.agent, step.cache?.mode, step.cache?.write])).toEqual([
      [undefined, 'default', 'missed', 'saved'],
      ['reviewer', 'default', 'missed', 'saved'],
      ['reviewer', 'default', 'missed', 'saved'],
    ]);
    expect(callsOfFirstRun).toBe(3);
    const recorded = readEntries(project).map(({ entry }) => entry.payload.recordedFor);
    expect(recorded.map((step) => [step?.actor, step?.callIndex]).toSorted()).toEqual([['reviewer', 0], ['reviewer', 1], [undefined, 0]].toSorted());
  });

  it('replays each context\'s recordings on the next run, with no executor call', () => {
    const attempt = attemptOf('both users ask the agent the same thing', replayed);
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    const acts = attempt.steps.filter((step) => step.api === 'agent.act');
    expect(acts.map((step) => [step.actor, step.cache?.mode])).toEqual([[undefined, 'self-finalized'], ['reviewer', 'self-finalized'], ['reviewer', 'self-finalized']]);
    expect(calls.count).toBe(callsOfFirstRun);
  });
});

it('uses the resolved overrides for replay', async () => {
  const project = createProject({ 'tests/profile.e2e.ts': `import { test, expect } from 'e2e';
    test('profile', async ({ launch }) => {
      const guest = await launch({ name: 'reviewer', overrides: { language: 'local' } });
      await guest.screen.navigate('/');
      await guest.agent.act('increment the counter');
      await expect(guest.screen.getByRole('status', 'Count')).toHaveText('1');
    });` });
  const fake = createFakeEngine({ scene });
  const calls = { count: 0 };
  try {
    for (const [locale, count] of [['en-US', 1], ['pl-PL', 2], ['pl-PL', 2]] as const) {
      const engine = {
        ...fake.engine,
        replayProfile: (overrides?: object) => overrides && { ...overrides, locale },
      };
      const config = engineConfig(engine, { agents: { default: { executor: incrementExecutor(calls) } }, cache: 'read-write' });
      const outcome = await runExisting(project, { config });
      const attempt = resultByTitle(outcome, 'profile').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(calls.count).toBe(count);
      expect(fake.opens.at(-1)?.overrides).toEqual({ language: 'local' });
    }
    expect(fake.stats()).toMatchObject({ starts: 3, opens: 6 });
  } finally {
    project.cleanup();
  }
});

it('replays a named client on its own target even when an earlier launch is skipped', async () => {
  const site = createFakeEngine({ platform: 'web', scene });
  const phone = createFakeEngine({ platform: 'ios', device: true, scene, preparedWorkers: 1 });
  const calls = { count: 0 };
  const config = {
    targets: [
      { name: 'shop', engine: site.engine },
      { name: 'admin', engine: site.engine },
      { name: 'phone', engine: phone.engine, identity: 'com.example.app' },
    ],
    agents: { default: { executor: incrementExecutor(calls) } },
    cache: 'read-write' as const,
  };
  const project = createProject({ 'tests/cross.e2e.ts': `import { test, expect } from 'e2e';
test('approve on phone', async ({ launch }) => {
  if (globalThis.includeVisitor) await launch({ name: 'visitor' });
  const buyer = await launch({ name: 'buyer', target: 'phone', overrides: { device: 'chosen' } });
  expect(buyer.target).toBe('phone');
  expect(buyer.platform).toBe('ios');
  await buyer.app.open();
  await buyer.agent.act('increment the counter');
  await expect(buyer.screen.getByRole('status', 'Count')).toHaveText('1');
});` });
  const flags = globalThis as { includeVisitor?: boolean };
  try {
    for (const strictCache of [false, true]) {
      flags.includeVisitor = !strictCache;
      if (strictCache) config.targets[0]!.engine = { ...site.engine, version: '2.0.0' };
      for (const parent of ['shop', 'admin']) {
        const result = await runExisting(project, { config, runOptions: { targetIds: [parent], strictCache } });
        const attempt = resultByTitle(result, 'approve on phone').attempts[0]!;
        expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
        expect(attempt.steps.find((step) => step.api === 'agent.act')?.actor).toBe('buyer');
        expect(phone.opens.at(-1)?.overrides).toEqual({ device: 'chosen' });
      }
      expect(calls.count).toBe(2);
    }
    expect(readEntries(project).map(({ entry }) => entry.payload.recordedFor)).toEqual([
      expect.objectContaining({ actor: 'buyer', targetId: 'phone' }),
      expect.objectContaining({ actor: 'buyer', targetId: 'phone' }),
    ]);
    expect(phone.stats()).toMatchObject({ starts: 4, opens: 4, closes: 4, disposes: 4 });
    expect(phone.events.at(-1)).toBe('prepare.dispose');
    expect(site.stats()).toMatchObject({ starts: 4, opens: 6, closes: 6 });
  } finally {
    delete flags.includeVisitor;
    project.cleanup();
  }
}, 60_000);

it('rejects duplicate names and unsupported destinations before provisioning', async () => {
  const site = createFakeEngine({ storage: true });
  const other = createFakeEngine({ preparedWorkers: 1 });
  const suite = `import { test, expect } from 'e2e';
test('invalid destinations', { sessions: ['author'] }, async ({ launch }) => {
  const first = launch({ name: 'Alice' });
  await expect(launch({ name: 'alice', target: 'other' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await first;
  await expect(launch({ name: 'buyer', target: 'missing' })).rejects.toMatchObject({ code: 'UNKNOWN_TARGET' });
  await expect(launch({ name: 'foreign', target: 'other', session: 'author' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  await expect(launch({ name: 'server', target: 'managed' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
});`;
  const backend = defineService({ autoStart: false, async *start() { yield {}; } });
  const { outcome, project } = await runProject({ 'tests/cross.e2e.ts': suite, 'tests/auth.setup.e2e.ts': SETUP }, {
    config: {
      services: { backend },
      targets: [
        { name: 'site', engine: site.engine },
        { name: 'other', engine: other.engine },
        { name: 'managed', engine: other.engine, needs: { backend } },
      ],
    },
    runOptions: { targetIds: ['site'] },
  });
  try {
    const attempt = resultByTitle(outcome, 'invalid destinations').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(other.events).toEqual([]);
  } finally {
    project.cleanup();
  }
});

it('allows cross-target launch() when the destination target is active with an autoStart: false service, and passes only the destination services', async () => {
  const site = createFakeEngine();
  let seenByAdmin: Readonly<Record<string, unknown>> | undefined;
  const admin = createFakeEngine();
  const adminEngine = {
    ...admin.engine,
    start: async (options: Parameters<NonNullable<typeof admin.engine.start>>[0]) => {
      seenByAdmin = options.services;
      return admin.engine.start!(options);
    },
  };
  const siteOnly = defineService({ autoStart: false, async *start() { yield { label: 'site-only' }; } });
  const adminOnly = defineService({ autoStart: false, async *start() { yield { label: 'admin-only' }; } });
  const suite = `import { test, expect } from 'e2e';
test('launches active admin target', { targets: ['site'] }, async ({ launch }) => {
  const guest = await launch({ name: 'admin-guest', target: 'admin' });
  await guest.app.open();
  expect(guest.platform).toBe('fake');
});
test('keeps admin active in the run', { targets: ['admin'] }, async ({ app }) => {
  await app.open();
});`;
  const { outcome, project } = await runProject({ 'tests/cross-services.e2e.ts': suite }, {
    config: {
      services: { siteOnly, adminOnly },
      targets: [
        { name: 'site', engine: site.engine, needs: { siteOnly } },
        { name: 'admin', engine: adminEngine, needs: { adminOnly } },
      ],
    },
  });
  try {
    const result = outcome.results.find((entry) => entry.test.title === 'launches active admin target' && entry.target.name === 'site');
    const attempt = result?.attempts[0];
    expect(attempt?.status, JSON.stringify({ runErrors: outcome.report.run.errors, attempt })).toBe('passed');
    expect(seenByAdmin).toEqual({ adminOnly: { label: 'admin-only' } });
    expect(Object.hasOwn(seenByAdmin ?? {}, 'siteOnly')).toBe(false);
  } finally {
    project.cleanup();
  }
});

it('reserves the target limit until a dedicated host closes and releases it after a failed start', async () => {
  let starts = 0;
  const desktop = createFakeEngine({ onStart: () => { if (++starts === 1) throw new Error('startup failed'); } });
  const engine = { ...desktop.engine, provision: async () => ({ limit: 1, reservedResources: ['desktop'] }) };
  const { outcome, project } = await runProject({
    'tests/guests.e2e.ts': `import { test, expect } from 'e2e';
test('guests', { targets: ['site'] }, async ({ launch }) => {
  const open = (name, target = 'desk') => launch({ name, target });
  await expect(open('failed')).rejects.toThrow('startup failed');
  const first = open('first');
  await expect(open('second')).rejects.toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE', retryable: true });
  await expect(open('other', 'alias')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  await (await first).dispose();
  await open('next');
});`,
  }, { runOptions: { targetIds: ['site'] }, config: { targets: [
    { name: 'site', engine: createFakeEngine().engine },
    { name: 'desk', engine },
    { name: 'alias', engine },
  ] } });
  try {
    const attempt = resultByTitle(outcome, 'guests').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(starts).toBe(3);
  } finally {
    project.cleanup();
  }
});

it('counts a scheduled runtime against the destination limit without requiring resource IDs', async () => {
  const engine = { ...createFakeEngine().engine, provision: async () => ({ limit: 1 }) };
  const { outcome, project } = await runProject({
    'tests/desks.e2e.ts': `import { test, expect } from 'e2e';
test('site', { targets: ['site'] }, async ({ launch }) => {
  await expect(launch({ name: 'other', target: 'desk' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
});
test('desk', { targets: ['desk'] }, async () => {});`,
  }, { config: { targets: [
    { name: 'site', engine: createFakeEngine().engine },
    { name: 'desk', engine },
  ] } });
  try {
    const selected = outcome.results.filter((result) => result.selected);
    expect(selected.map((result) => result.status), JSON.stringify(selected.map((result) => result.attempts[0]?.error))).toEqual(['passed', 'passed']);
  } finally {
    project.cleanup();
  }
});

it('keeps numeric client names separate from the main video segments', async () => {
  const fake = createFakeEngine({ video: true });
  const { outcome, project } = await runProject({
    'tests/numeric.e2e.ts': `import { test } from 'e2e';

test('numeric names', async ({ launch }) => {
  for (const name of ['001', '002', '1000', '01', 'a001', '001a']) {
    await using client = await launch({ name });
  }
});
`,
  }, { config: engineConfig(fake.engine, { video: 'on' }) });
  try {
    const result = resultByTitle(outcome, 'numeric names');
    expect(result.status).toBe('passed');
    const videos = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'video');
    expect(videos.map((video) => [video.actor, path.basename(video.path!)])).toEqual([
      [undefined, '001.webm'], ['001', '~001.webm'], ['002', '~002.webm'], ['1000', '~1000.webm'], ['01', '01.webm'],
      ['a001', 'a001.webm'], ['001a', '001a.webm'],
    ]);
    for (const video of videos) expect(existsSync(path.join(project.dir, '.e2e', 'results', video.path!))).toBe(true);
  } finally {
    project.cleanup();
  }
});

it('reports a failed release even if the test catches a startup failure on another target', async () => {
  const phone = createFakeEngine({
    preparedWorkers: 1,
    onStart: () => { throw new Error('startup failed'); },
    onPrepareDispose: () => { throw new Error('could not release device'); },
  });
  const { outcome, project } = await runProject({
    'tests/start.e2e.ts': `import { test, expect } from 'e2e';
test('caught startup', async ({ launch }) => {
  await expect(launch({ name: 'buyer', target: 'phone' })).rejects.toThrow('startup failed');
});`,
  }, { runOptions: { targetIds: ['site'] }, config: { targets: [
    { name: 'site', engine: createFakeEngine().engine },
    { name: 'phone', engine: phone.engine },
  ] } });
  try {
    const attempt = resultByTitle(outcome, 'caught startup').attempts[0]!;
    expect(attempt.error).toBeUndefined();
    expect(attempt.cleanup).toBe('failed');
    expect(attempt.secondaryErrors).toContainEqual(expect.objectContaining({ message: expect.stringContaining('could not release device') }));
  } finally {
    project.cleanup();
  }
});

const OWN_CHECKS = `import { test, expect } from 'e2e';

test('only the made context checks what its agent did', async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.agent.act('increment the counter');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('1');
});

test('nothing checks what the made context\\'s agent did', async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.agent.act('increment the counter');
});

test('opens two named clients in sequence', async ({ launch }) => {
  const first = await launch({ name: 'CON' });
  await first.screen.navigate('/');
  await first.agent.act('increment the counter');
  await expect(first.screen.getByRole('status', 'Count')).toHaveText('1');
  await first.dispose();
  const visitor = await launch({ name: 'visitor' });
  await visitor.screen.navigate('/');
  await visitor.agent.act('increment the counter');
  await expect(visitor.screen.getByRole('status', 'Count')).toHaveText('1');
});
`;

describe('the checks and recordings of named clients', { timeout: 60_000 }, () => {
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    const fake = createFakeEngine({ video: true, scene });
    project = createProject({ 'tests/own.e2e.ts': OWN_CHECKS });
    outcome = await runExisting(project, {
      config: engineConfig(fake.engine, { video: 'on', actionTimeout: 300, assertionTimeout: 300, agents: { default: { executor: incrementExecutor({ count: 0 }) } }, cache: 'read-write' }),
    });
  }, 60_000);

  afterAll(() => project?.cleanup());

  const actsOf = (title: string) => {
    const attempt = resultByTitle(outcome, title).attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    return attempt.steps.filter((step) => step.api === 'agent.act').map((step) => [step.actor, step.cache?.write]);
  };

  it('saves a recording that only a check of the made context confirmed, and none that nothing confirmed', () => {
    expect(actsOf('only the made context checks what its agent did')).toEqual([['reviewer', 'saved']]);
    expect(actsOf('nothing checks what the made context\'s agent did')).toEqual([['reviewer', 'unconfirmed']]);
  });

  it('keeps replay names when escaping Windows video paths', () => {
    const title = 'opens two named clients in sequence';
    expect(actsOf(title)).toEqual([['CON', 'saved'], ['visitor', 'saved']]);
    const recorded = readEntries(project).map(({ entry }) => entry.payload.recordedFor);
    expect(recorded.map((step) => [step?.actor, step?.callIndex]).toSorted()).toEqual([['CON', 0], ['visitor', 0], ['reviewer', 0]].toSorted());
    const videos = resultByTitle(outcome, title).attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'video' && artifact.actor !== undefined);
    expect(videos.map((video) => [video.actor, path.basename(video.path!)])).toEqual([['CON', '~CON.webm'], ['visitor', 'visitor.webm']]);
  });
});

it('restores a storage Blob on a test context and observes its cancellation signal', async () => {
  const fake = createFakeEngine({ storage: true, scene });
  const suite = `import { test } from 'e2e';

test('restores a blob', async ({ launch }) => {
  const controller = new AbortController();
  const other = await launch({ name: 'guest', storage: new Blob(['signed-in']), signal: controller.signal });
  await other.app.open();
  controller.abort();
  try {
    await other.screen.navigate('/after-abort');
  } catch (cause) {
    if (cause.code === 'CANCELLED') return;
    throw cause;
  }
  throw new Error('navigation still ran');
});
`;
  const { outcome, project } = await runProject({ 'tests/one.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'restores a blob').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(await fake.restoredStates[0]?.data.text()).toBe('signed-in');
  } finally {
    project.cleanup();
  }
}, 60_000);

const CANCELLED = `import { test } from 'e2e';

test('never awaits the context it makes', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
  // Long enough for the context's engine to have begun starting.
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test('runs next', async ({ app }) => {
  await app.open();
});
`;

describe('a launch() the test left in flight', { timeout: 60_000 }, () => {
  it('has closed what it opened before the next test starts', async () => {
    const fake = createFakeEngine({
      scene,
      // The made context's handle is still opening when the body ends, and ignores the cancellation, as a browser launch does.
      onOpen: async (_options, index) => {
        if (index === 1) await new Promise((resolve) => setTimeout(resolve, 400));
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': CANCELLED }, { config: engineConfig(fake.engine, { cleanupTimeout: 5_000 }) });
    try {
      const failed = resultByTitle(outcome, 'never awaits the context it makes').attempts[0]!;
      expect(failed.error).toMatchObject({ code: 'STEP_NOT_AWAITED' });
      expect(failed.cleanup).toBe('complete');
      expect(resultByTitle(outcome, 'runs next').status).toBe('passed');
      // The test's handle and the context's both open and close, and only then the next test opens its own.
      expect(fake.events.slice(0, 5).toSorted()).toEqual(['close:0', 'close:1', 'open:0', 'open:1', 'start']);
      expect(fake.events.indexOf('open:1')).toBeLessThan(fake.events.indexOf('close:1'));
      expect(fake.events.slice(5)).toEqual(['open:2', 'close:2', 'dispose']);
    } finally {
      project.cleanup();
    }
  });
});

it.each(['site', 'other'])('keeps notices and artifacts under the client name after it closes on %s', async (target) => {
  const notices: string[] = [];
  const fake = createFakeEngine({
    artifacts: true, video: true, scene,
    onOpen(open) { open.onEvent?.({ type: 'notice', message: 'browser ready' }); },
    onNavigate(_url, index) {
      fake.emit(index, { type: 'download', data: new Blob(['report body']), suggestedFilename: 'report.txt' });
    },
  });
  const { outcome, project } = await runProject({
    'tests/receipt.e2e.ts': `import { test } from 'e2e';
test('receipt', async ({ launch }) => {
  const buyer = await launch({ name: 'buyer', target: '${target}' });
  await buyer.screen.navigate('/');
  await buyer.screen.screenshot('receipt');
  await buyer.dispose();
});`,
  }, {
    config: { video: 'on', targets: ['site', 'other'].map((name) => ({ name, engine: fake.engine })) },
    runOptions: { targetIds: ['site'], onEvent(event) { if (event.type === 'notice') notices.push(event.message); } },
  });
  try {
    const attempt = resultByTitle(outcome, 'receipt').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(notices).toContainEqual(expect.stringMatching(/context "buyer": browser ready$/));
    const files = attempt.artifacts.filter(({ actor }) => actor === 'buyer').map(({ path: file }) => file!);
    expect(files.toSorted()).toEqual([
      expect.stringMatching(/\/contexts\/buyer\/downloads\/001\.txt$/),
      expect.stringMatching(/\/contexts\/buyer\/screenshots\/001-receipt\.png$/),
      expect.stringMatching(/\/video\/buyer\.webm$/),
    ]);
    const results = path.join(project.dir, '.e2e', 'results');
    for (const file of files) expect(existsSync(path.join(results, file))).toBe(true);
    expect(readFileSync(path.join(results, files.find((file) => file.endsWith('.txt'))!), 'utf8')).toBe('report body');
    assertValidReport(outcome.report);
  } finally {
    project.cleanup();
  }
}, 60_000);

describe('launch() on an engine with no room for another handle', { timeout: 60_000 }, () => {
  it('fails with the engine\'s own error, as the engine worded it', async () => {
    const fake = createFakeEngine({ scene, maxHandles: 1 });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': UNSUPPORTED }, { config: engineConfig(fake.engine) });
    try {
      expect(resultByTitle(outcome, 'asks an engine that hosts one context').status).toBe('failed');
      expect(globals.contextCreateUnsupported).toBe('UNSUPPORTED_CAPABILITY: the fake engine holds at most 1 handles at once');
    } finally {
      project.cleanup();
    }
  });
});

const RECORDED = `import { test } from 'e2e';

test('records a span in a made context', { video: 'off' }, async ({ app, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/guest');
  await guest.screen.startRecording({ name: 'checkout' });
  await guest.screen.stopRecording();
  await guest.dispose();
});
`;

describe('screen.startRecording in a made context', { timeout: 60_000 }, () => {
  it('keeps the recording among the test\'s artifacts after the context closed, with the test\'s video off', async () => {
    const fake = createFakeEngine({ video: true, scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RECORDED }, { config: engineConfig(fake.engine) });
    try {
      const attempt = resultByTitle(outcome, 'records a span in a made context').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => [video.actor, video.path?.split('/').slice(-4).join('/')])).toEqual([['guest', 'contexts/guest/recordings/001-checkout.webm']]);
      expect(existsSync(path.join(project.dir, '.e2e', 'results', videos[0]!.path!))).toBe(true);
      const stopped = attempt.steps.find((step) => step.api === 'screen.stopRecording');
      expect(stopped?.artifacts).toEqual([videos[0]!.id]);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a hosted segment of the recording as a link beside its file, with the test\'s video off', async () => {
    const fake = createFakeEngine({ video: true, videoLinks: ['https://videos.example.com/guest/1.mp4'], scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RECORDED }, { config: engineConfig(fake.engine) });
    try {
      const attempt = resultByTitle(outcome, 'records a span in a made context').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => [video.actor, video.url ?? video.path?.split('/').slice(-4).join('/')])).toEqual([
        ['guest', 'https://videos.example.com/guest/1.mp4'],
        ['guest', 'contexts/guest/recordings/001-checkout-part2.webm'],
      ]);
      const [link] = videos;
      expect(link).toMatchObject({ mediaType: 'video/mp4', redaction: 'incomplete' });
      expect(link!.startedAt).toBe(videos[1]!.startedAt);
      const stopped = attempt.steps.find((step) => step.api === 'screen.stopRecording');
      expect(stopped?.actor).toBe('guest');
      expect(stopped?.artifacts).toEqual(videos.map((video) => video.id));
      expect(link!.producer).toEqual({ kind: 'step', stepId: stopped!.id });
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});

const RETRIED = `import { test, expect } from 'e2e';

test('retries a failed opening with the same name', async ({ launch }) => {
  await expect(launch({ name: 'alice' })).rejects.toThrow('the browser did not start');
  const alice = await launch({ name: 'alice' });
  await alice.screen.navigate('/');
  await alice.agent.act('increment the counter');
  await expect(alice.screen.getByRole('status', 'Count')).toHaveText('1');
});
`;

describe('a retry after launch() failed', { timeout: 60_000 }, () => {
  it('reserves the name when the engine started recording before client setup failed', async () => {
    const fake = createFakeEngine({ video: true });
    const engine = {
      ...fake.engine,
      replayProfile(overrides?: object) {
        if (overrides) throw new Error('profile rejected');
        return undefined;
      },
    };
    const { outcome, project } = await runProject({
      'tests/one.e2e.ts': `import { test, expect } from 'e2e';
test('failed setup', async ({ launch }) => {
  await expect(launch({ name: 'alice', overrides: { locale: 'invalid' } })).rejects.toThrow('profile rejected');
  await expect(launch({ name: 'alice' })).rejects.toThrow('already used the name');
});`,
    }, { config: engineConfig(engine, { video: 'on', cache: 'read-write' }) });
    try {
      const attempt = resultByTitle(outcome, 'failed setup').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(attempt.artifacts.filter(({ actor, kind }) => actor === 'alice' && kind === 'video')).toHaveLength(1);
    } finally {
      project.cleanup();
    }
  });

  it('saves recordings and video only for the client that opened', async () => {
    const fake = createFakeEngine({
      video: true, scene,
      // The test's own handle opens, the first context's does not, the second's does.
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('the browser did not start');
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RETRIED }, {
      config: engineConfig(fake.engine, { video: 'on', actionTimeout: 300, assertionTimeout: 300, agents: { default: { executor: incrementExecutor({ count: 0 }) } }, cache: 'read-write' }),
    });
    try {
      const attempt = resultByTitle(outcome, 'retries a failed opening with the same name').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(readEntries(project).map(({ entry }) => entry.payload.recordedFor?.actor)).toEqual(['alice']);
      expect(attempt.artifacts.flatMap((artifact) => (artifact.kind === 'video' && artifact.actor !== undefined ? [path.basename(artifact.path!)] : []))).toEqual(['alice.webm']);
    } finally {
      project.cleanup();
    }
  });
});

it('includes late client failures in the verdict before deciding retries and video retention', async () => {
  let reported = false;
  const fake = createFakeEngine({
    video: true,
    onFlush(index, open) {
      if (index !== 1 || reported) return;
      reported = true;
      open.onEvent?.({ type: 'error', error: new TestError('ASSERTION_FAILED', 'late route failure') });
    },
  });
  const { outcome, project } = await runProject({
    'tests/late.e2e.ts': `import { test } from 'e2e';
test('late callback', async ({ launch }) => {
  const bob = await launch({ name: 'bob' });
  await bob.screen.navigate('/');
});`,
  }, { config: engineConfig(fake.engine, { retries: 1, video: 'retain-on-failure' }) });
  try {
    const { attempts } = resultByTitle(outcome, 'late callback');
    expect(attempts.map((attempt) => attempt.status)).toEqual(['failed', 'passed']);
    expect(attempts[0]).toMatchObject({ cleanup: 'complete', error: { phase: 'body', message: 'late route failure' } });
    expect(attempts[0]!.artifacts).toContainEqual(expect.objectContaining({ kind: 'video', actor: 'bob' }));
    expect(attempts[1]!.artifacts.some((artifact) => artifact.kind === 'video')).toBe(false);
  } finally {
    project.cleanup();
  }
});

const NEVER_AWAITED = `import { test } from 'e2e';

// Long enough for the opening to have failed while the body still runs.
const later = () => new Promise((resolve) => setTimeout(resolve, 300));

test('never awaits a context that fails to open', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
  await later();
});
`;

describe('an opening the test never awaited, which rejects while the test runs', { timeout: 60_000 }, () => {
  it('fails the test with what the opening rejected with', async () => {
    const fake = createFakeEngine({
      scene,
      // The first test's own handle opens, the context it made does not.
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('the context did not start');
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': NEVER_AWAITED }, { config: engineConfig(fake.engine, { cleanupTimeout: 5_000 }) });
    try {
      const failed = (title: string) => {
        const attempt = resultByTitle(outcome, title).attempts[0]!;
        return [attempt.status, attempt.error?.message];
      };
      expect(failed('never awaits a context that fails to open')).toEqual(['failed', expect.stringContaining('the context did not start')]);
    } finally {
      project.cleanup();
    }
  });
});

const FAILED_SETUP = `import { test } from 'e2e';

test.setup('signs the reviewer in', { sessions: ['reviewer'] }, async () => {
  throw new Error('the sign-in page is down');
});

test('needs the reviewer for a second context', { sessions: ['reviewer'] }, async ({ launch }) => {
  await launch({ name: 'reviewer', session: 'reviewer' });
});
`;

describe('a test that lists a session whose setup failed', { timeout: 60_000 }, () => {
  it('is skipped as one that starts from that session is', async () => {
    const fake = createFakeEngine({ storage: true, scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': FAILED_SETUP }, { config: engineConfig(fake.engine) });
    try {
      const result = resultByTitle(outcome, 'needs the reviewer for a second context');
      expect(result.status).toBe('skipped');
      expect(result.skip).toMatchObject({ cause: 'setup-failed', reason: 'setup for session "reviewer" failed' });
      // Nothing restored a session or made a context: no handle beyond the setup test's own.
      expect(fake.restoredStates).toHaveLength(0);
      expect(fake.stats().opens).toBeLessThanOrEqual(1);
    } finally {
      project.cleanup();
    }
  });
});

const SCREENSHOTS = `import { test, expect } from 'e2e';

test('Both users see the counter', async ({ screen, launch }) => {
  const reviewer = await launch({ name: 'Reviewer' });
  await screen.navigate('/');
  await reviewer.screen.navigate('/');
  await expect(screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot('reviewer-home.png', { timeout: 1000 });
  await reviewer.dispose();
  const visitor = await launch({ name: 'visitor' });
  await visitor.screen.navigate('/');
  await expect(visitor.screen).toHaveScreenshot({ timeout: 1000 });
});
`;

describe('toHaveScreenshot on a made context', { timeout: 60_000 }, () => {
  it('keeps its screenshots beside the test file, the unnamed ones under the context\'s name', async () => {
    const [width, height] = [1280, 720];
    const data = new Uint8Array(encodeSync({ width, height, data: new Uint8Array(width * height * 4).fill(255) }, { format: 'png' }));
    const fake = createFakeEngine({ platform: 'web', scene, pixels: () => ({ pixels: { data, mediaType: 'image/png', scale: 1 } }) });
    const { outcome, project } = await runProject(
      { 'tests/shots.e2e.ts': SCREENSHOTS },
      { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }] }, runOptions: { updateSnapshots: true } },
    );
    try {
      const attempt = resultByTitle(outcome, 'Both users see the counter').attempts[0]!;
      expect(attempt.error).toBeUndefined();
      expect(attempt.status).toBe('passed');
      const suffix = `-fake-${process.platform}.png`;
      expect(readdirSync(path.join(project.dir, 'tests', 'shots.e2e.ts-snapshots')).toSorted()).toEqual([
        `both-users-see-the-counter--reviewer-1${suffix}`,
        `both-users-see-the-counter--reviewer-2${suffix}`,
        `both-users-see-the-counter--visitor-1${suffix}`,
        `both-users-see-the-counter-1${suffix}`,
        `reviewer-home${suffix}`,
      ]);
      expect(attempt.steps.filter((step) => step.api === 'expect.toHaveScreenshot').map((step) => step.actor)).toEqual([undefined, 'Reviewer', 'Reviewer', 'Reviewer', 'visitor']);
    } finally {
      project.cleanup();
    }
  });
});

it('closing another context leaves unfinished uploads with the attempt', async () => {
  const primaryClosed = gate();
  const fake = createFakeEngine({
    artifacts: true,
    onClose: (index) => { if (index === 0) primaryClosed.open(); },
  });
  const store = {
    async put() {
      await primaryClosed.promise;
      return { ref: 'store://primary' };
    },
  };
  const suite = `import { test } from 'e2e';
    test('upload', async ({ app, launch, screen }) => {
      await app.open();
      await screen.screenshot('primary');
      const other = await launch({ name: 'other' });
      await other.dispose();
    });`;
  const { outcome, project } = await runProject({ 'tests/upload.e2e.ts': suite }, {
    config: engineConfig(fake.engine, { artifacts: { store }, timeout: 2_000, cleanupTimeout: 1_000 }),
  });
  try {
    const attempt = resultByTitle(outcome, 'upload').attempts[0]!;
    expect(attempt.status).toBe('passed');
    expect(attempt.cleanup).toBe('complete');
    expect(attempt.artifacts.find(({ kind }) => kind === 'screenshot')?.ref).toBe('store://primary');
  } finally {
    project.cleanup();
  }
});
