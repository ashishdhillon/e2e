/** One fixture pool: what a piece of code names is planned, a chain's test fixtures set up per attempt, its worker fixtures per worker, and what each function receives. */

import { describe, expect, it, vi } from 'vitest';
import { checkDeclaredFixtures, planAttempt, planSuiteHook, type FixturePlan } from '../../src/collect/fixture-plan.ts';
import type { FixtureDefinition, SuiteHook, TestBody, TestHook } from '../../src/collect/registry.ts';
import { attemptBuiltIns, attemptlessBuiltIns, bindFixtures, WorkerFixturePool, type BoundFixtures } from '../../src/run/fixture-pool.ts';
import type { BuiltInTarget } from '../../src/collect/built-ins.ts';
import type { FixtureScope } from '../../src/types/fixtures.ts';

/** A target on an engine called `toy`: every engine's targets have the same built-ins. */
function toyTarget(): BuiltInTarget {
  return { name: 'toy', platform: 'toy' };
}

type Fixtures = Record<string, unknown>;
type Use = (value: unknown) => Promise<void>;

interface FixtureOptions {
  /** The scope it declares; `undefined`, spelled out, for a plain function, which declares none. */
  readonly scope?: FixtureScope | undefined;
  /** Whether it declares `auto`; `undefined`, spelled out, for one that does not say. */
  readonly auto?: boolean | undefined;
  /** The `test.extend()` call that declares it, from 0. */
  readonly layer?: number;
  /** The fixtures its function names. */
  readonly uses?: readonly string[];
}

function fixture(name: string, run: (fixtures: Fixtures, use: Use) => Promise<void>, options: FixtureOptions = {}): FixtureDefinition {
  return {
    name,
    scope: 'scope' in options ? options.scope : 'test',
    auto: 'auto' in options ? options.auto : false,
    layer: options.layer ?? 0,
    fn: (fixtures, use) => run(fixtures as Fixtures, use),
    names: options.uses ?? [],
    source: { file: '/repo/tests/support.ts', line: 7, column: 1 },
  };
}

/** A fixture that logs its setup, hands `value` over, and logs its teardown. */
function logged(log: string[], name: string, value: unknown, options: FixtureOptions = {}): FixtureDefinition {
  return fixture(
    name,
    async (_fixtures, use) => {
      log.push(`setup:${name}`);
      await use(value);
      log.push(`teardown:${name}`);
    },
    options,
  );
}

/** A test whose body names `names`, registered through `chain`. */
/** What each test body or hook built here was handed when the pool called it. */
const received = new WeakMap<TestBody, Fixtures>();

/** A body that keeps what it is handed, reading every fixture the way destructuring them all would. */
function receiving(): TestBody {
  const fn: TestBody = (fixtures) => void received.set(fn, { ...(fixtures as Fixtures) });
  return fn;
}

function testNaming(chain: readonly FixtureDefinition[], names: readonly string[]) {
  return { kind: 'test' as const, titlePath: ['suite', 'case'], fn: receiving(), names, source: { file: '/repo/tests/a.e2e.ts', line: 3, column: 1 }, fixtures: chain };
}

function hookNaming<Kind extends 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll'>(kind: Kind, chain: readonly FixtureDefinition[], names: readonly string[]) {
  return { kind, fn: receiving(), names, fixtures: chain, group: undefined, declarationIndex: 0, source: { file: '/repo/tests/a.e2e.ts', line: 9, column: 1 } };
}

/** Has the pool call `user`, and returns the fixtures it was handed. */
async function call(bound: BoundFixtures, user: Parameters<BoundFixtures['call']>[0]): Promise<Fixtures> {
  await bound.call(user);
  return received.get(user.fn)!;
}

const plannedNames = (plan: FixturePlan): string[] => plan.order.map(({ definition }) => definition.name);
const plannedScope = (plan: FixturePlan, definition: FixtureDefinition): FixtureScope | undefined => plan.order.find((planned) => planned.definition === definition)?.scope;

interface AttemptOptions {
  readonly pool?: WorkerFixturePool;
  readonly signal?: AbortSignal;
  readonly target?: BuiltInTarget;
  readonly builtIns?: object;
  readonly hooks?: readonly TestHook[];
}

/**
 * Binds `chain` for one attempt of a test that names `names`, with `builtIns`
 * standing in for the attempt's own fixtures. `body()` has the pool call the
 * test body and returns what it was handed.
 */
function attempt(chain: readonly FixtureDefinition[], names: readonly string[], options: AttemptOptions = {}) {
  const target = options.target ?? toyTarget();
  const test = testNaming(chain, names);
  const bound = bindFixtures({
    plan: planAttempt(target, test, options.hooks ?? []),
    builtIns: attemptBuiltIns(options.builtIns ?? { platform: 'toy' }),
    pool: options.pool ?? new WorkerFixturePool(target),
    signal: options.signal,
  });
  return { ...bound, body: () => call(bound, test) };
}

function suiteHook(chain: readonly FixtureDefinition[], names: readonly string[]): SuiteHook {
  return hookNaming('beforeAll', chain, names);
}

const planError = (message: string) => expect.objectContaining({ code: 'COLLECTION_ERROR', message: expect.stringContaining(message) });

describe('planning', () => {
  it('sets up only the fixtures the test names, and nothing when none are named', async () => {
    const log: string[] = [];
    const bound = attempt([logged(log, 'a', 'A'), logged(log, 'b', 'B'), logged(log, 'c', 'C')], ['b']);
    await bound.setUp();
    expect(log).toEqual(['setup:b']);
    // The body is handed the fixtures it names, and nothing else.
    expect(await bound.body()).toEqual({ b: 'B' });

    log.length = 0;
    const empty = attempt([logged(log, 'a', 'A'), logged(log, 'database', 'D', { scope: 'worker' })], []);
    await empty.setUp();
    expect(log).toEqual([]);
    expect(empty.teardowns()).toEqual([]);
  });

  it('hands a function a built-in when it destructures it, not before', async () => {
    const reads: string[] = [];
    const builtIns = {
      get app() {
        reads.push('app');
        return 'the app';
      },
      platform: 'toy',
    };
    const chain = [logged([], 'a', 'A')];
    const test = { ...testNaming(chain, ['app', 'a']), fn: (() => undefined) as TestBody };
    const bound = bindFixtures({ plan: planAttempt(toyTarget(), test, []), builtIns: attemptBuiltIns(builtIns), pool: new WorkerFixturePool(toyTarget()) });
    await bound.setUp();
    await bound.call(test);
    expect(reads).toEqual([]);
    const reader = { ...test, fn: (({ app, a }: Fixtures) => void reads.push(`body:${String(app)}:${String(a)}`)) as TestBody };
    const again = bindFixtures({ plan: planAttempt(toyTarget(), reader, []), builtIns: attemptBuiltIns(builtIns), pool: new WorkerFixturePool(toyTarget()) });
    await again.setUp();
    await again.call(reader);
    expect(reads).toEqual(['app', 'body:the app:A']);
  });

  it('sets up what a fixture names before it, through every fixture in between', async () => {
    const log: string[] = [];
    const seen: unknown[] = [];
    const chain = [
      logged(log, 'unused', 'U'),
      logged(log, 'server', 'S', { scope: 'worker' }),
      logged(log, 'client', 'C', { layer: 1, uses: ['server'] }),
      fixture('page', async ({ client, platform }, use) => {
        log.push('setup:page');
        seen.push(client, platform);
        await use('P');
      }, { layer: 2, uses: ['client', 'platform'] }),
    ];
    const bound = attempt(chain, ['page']);
    await bound.setUp();
    expect(log).toEqual(['setup:server', 'setup:client', 'setup:page']);
    expect(seen).toEqual(['C', 'toy']);
    // The worker's `server` is the pool's to tear down.
    expect(bound.teardowns().map((teardown) => teardown.name)).toEqual(['page', 'client']);
  });

  it('orders sibling fixtures within one extend() call by dependencies, including after built-ins', async () => {
    const log: string[] = [];
    const seen: unknown[] = [];
    const reading = (name: string, uses: readonly string[], options: FixtureOptions = {}) =>
      fixture(name, async (fixtures, use) => {
        log.push(`setup:${name}`);
        seen.push(fixtures.owner);
        await use(name);
      }, { ...options, uses });
    const chain = [
      reading('member', ['owner']),
      reading('afterBuiltIn', ['app', 'owner']),
      reading('afterContext', ['context', 'owner']),
      reading('afterBuiltInUser', ['afterBuiltIn', 'late']),
      logged(log, 'owner', 'O'),
      logged(log, 'late', 'L'),
      logged(log, 'other', 'X'),
    ];
    const names = ['member', 'afterBuiltIn', 'afterContext', 'afterBuiltInUser', 'other'];
    const plan = planAttempt(toyTarget(), testNaming(chain, names), []);
    expect(plannedNames(plan)).toEqual(['owner', 'member', 'afterBuiltIn', 'afterContext', 'late', 'afterBuiltInUser', 'other']);
    await attempt(chain, names, { builtIns: { app: {}, context: {}, platform: 'toy' } }).setUp();
    expect(log).toEqual(['setup:owner', 'setup:member', 'setup:afterBuiltIn', 'setup:afterContext', 'setup:late', 'setup:afterBuiltInUser', 'setup:other']);
    expect(seen).toEqual(['O', 'O', 'O', undefined]);
  });

  it('resolves the attempt as one unit: what its beforeEach and afterEach hooks name is set up with what the body names', async () => {
    const log: string[] = [];
    const chain = [logged(log, 'a', 'A'), logged(log, 'b', 'B'), logged(log, 'c', 'C'), logged(log, 'd', 'D')];
    const bound = attempt(chain, ['b'], { hooks: [hookNaming('beforeEach', chain, ['a']), hookNaming('afterEach', chain, ['c'])] });
    await bound.setUp();
    expect(log).toEqual(['setup:a', 'setup:b', 'setup:c']);
  });

  it('sets an auto fixture up for every test, and its worker-scoped kind once per worker', async () => {
    const log: string[] = [];
    const target = toyTarget();
    const pool = new WorkerFixturePool(target);
    const chain = [
      logged(log, 'install', undefined, { scope: 'worker', auto: true }),
      logged(log, 'needed', 'N'),
      logged(log, 'watch', undefined, { auto: true, layer: 1, uses: ['needed'] }),
      logged(log, 'idle', 'I', { layer: 1 }),
    ];
    for (const _ of [1, 2]) {
      const bound = attempt(chain, [], { pool, target });
      await bound.setUp();
      for (const teardown of bound.teardowns()) await teardown.run();
    }
    expect(log).toEqual([
      'setup:install', 'setup:needed', 'setup:watch', 'teardown:watch', 'teardown:needed',
      'setup:needed', 'setup:watch', 'teardown:watch', 'teardown:needed',
    ]);
  });

  it('names the cycle when fixtures need each other', () => {
    const chain = [logged([], 'a', 'A', { uses: ['b'] }), logged([], 'b', 'B', { uses: ['c'] }), logged([], 'c', 'C', { uses: ['a'] }), logged([], 'd', 'D', { uses: ['d'] })];
    expect(() => planAttempt(toyTarget(), testNaming(chain, ['b']), [])).toThrow(planError('fixtures depend on each other in a cycle: "b" -> "c" -> "a" -> "b"'));
    // A fixture that names itself extends the one before it, and here there is none.
    expect(() => planAttempt(toyTarget(), testNaming(chain, ['d']), [])).toThrow(planError('fixture "d" names "d": target "toy" has no "d" fixture; available: a, agent, app, b, c, context, launch, platform, request, screen, services, session; did you mean "a"?'));
    // Found where the fixtures are declared too, before any target is known.
    expect(() => checkDeclaredFixtures(chain, chain)).toThrow(planError('cycle: "a" -> "b" -> "c" -> "a"'));
    // A cycle nothing names is not this test's.
    expect(plannedNames(planAttempt(toyTarget(), testNaming([...chain, logged([], 'e', 'E', { layer: 1 })], ['e']), []))).toEqual(['e']);
  });

  it("hands the test's own context the overrides it holds, and sets them up for code that names only context", async () => {
    const log: string[] = [];
    const chain = [logged(log, 'agent', 'the agent override', { uses: ['agent'] }), logged(log, 'screen', 'the screen override', { uses: ['screen'] })];
    const builtIns = { context: { name: 'default', screen: 'built-in screen', agent: 'built-in agent' }, platform: 'toy' };
    const hook = hookNaming('beforeEach', chain, ['context', 'screen']);
    const bound = attempt(chain, ['context'], { builtIns, hooks: [hook] });
    await bound.setUp();
    expect(log).toEqual(['setup:agent', 'setup:screen']);
    const { context } = await bound.body();
    expect(context).toEqual({ name: 'default', screen: 'the screen override', agent: 'the agent override' });
    // Every function handed the same overrides gets the same context.
    expect((await call(bound, hook))['context']).toBe(context);
    // With no override, the context is the built-in one.
    const plain = attempt([], ['context'], { builtIns });
    await plain.setUp();
    expect((await plain.body())['context']).toBe(builtIns.context);
  });

  it('still runs an afterEach that names only context when an override it holds never set up', async () => {
    const boom = fixture('boom', async () => {
      throw new Error('boom');
    });
    const chain = [boom, logged([], 'screen', 'the screen override', { uses: ['screen'] })];
    const builtIns = { context: { name: 'default', screen: 'built-in screen' }, platform: 'toy' };
    const after = hookNaming('afterEach', chain, ['context']);
    const bound = attempt(chain, ['boom', 'context'], { builtIns, hooks: [after] });
    await expect(bound.setUp()).rejects.toThrow('boom');
    // The hook names no fixture that failed, so it runs, as it did before context held overrides; the override never ran, so its context holds the built-in screen.
    expect(bound.ready(after)).toBe(true);
    expect((await call(bound, after))['context']).toBe(builtIns.context);
  });

  it('keeps a worker fixture that finishes after its attempt was abandoned out of that attempt', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const late = fixture('late', async (_fixtures, use) => {
      await gate;
      await use('the late value');
    }, { scope: 'worker' });
    const target = toyTarget();
    const pool = new WorkerFixturePool(target);
    const cleanup = hookNaming('afterEach', [late], ['late']);
    const controller = new AbortController();
    const bound = attempt([late], ['late'], { hooks: [cleanup], target, pool, signal: controller.signal });
    const setUp = bound.setUp();
    controller.abort();
    expect(bound.ready(cleanup)).toBe(false);
    release();
    await expect(setUp).rejects.toThrow('abandoned');
    // The attempt that gave up on it never takes the late value, as for a test fixture, so its cleanup hooks see the same state whenever it finished.
    expect(bound.ready(cleanup)).toBe(false);
    // The pool still keeps the fixture for the attempts after it.
    const next = attempt([late], ['late'], { target, pool });
    await next.setUp();
    expect((await next.body())['late']).toBe('the late value');
  });

  it('hands an override that names context a context holding only the overrides it names itself', async () => {
    const seen: unknown[] = [];
    const screenOverride = logged([], 'screen', 'the screen override', { uses: ['screen'] });
    const agentOverride = fixture(
      'agent',
      async ({ context }, use) => {
        seen.push(context);
        await use('the agent override');
      },
      { uses: ['agent', 'screen', 'context'] },
    );
    const chain = [screenOverride, agentOverride];
    const builtIns = { context: { name: 'default', screen: 'built-in screen', agent: 'built-in agent' }, platform: 'toy' };
    const bound = attempt(chain, ['context'], { builtIns });
    await bound.setUp();
    // It names screen, so its context.screen is the override it got; its own context.agent is the built-in it extends.
    expect(seen).toEqual([{ name: 'default', screen: 'the screen override', agent: 'built-in agent' }]);
    expect((await bound.body())['context']).toEqual({ name: 'default', screen: 'the screen override', agent: 'the agent override' });
  });

  it('hands a fixture that names context no override that needs it, so wrapping an engine member closes no cycle', async () => {
    const seen: unknown[] = [];
    const gadget = fixture(
      'gadget',
      async ({ context }, use) => {
        seen.push(context);
        await use('the gadget');
      },
      { uses: ['context'] },
    );
    const screenOverride = logged([], 'screen', 'the screen override', { uses: ['screen', 'gadget'] });
    const chain = [gadget, screenOverride];
    expect(plannedNames(planAttempt(toyTarget(), testNaming(chain, ['gadget']), []))).toEqual(['gadget']);
    expect(plannedNames(planAttempt(toyTarget(), testNaming(chain, ['context']), []))).toEqual(['gadget', 'screen']);
    const builtIns = { context: { name: 'default', screen: 'built-in screen' }, platform: 'toy' };
    const bound = attempt(chain, ['gadget', 'context'], { builtIns });
    await bound.setUp();
    // The screen override needs the gadget, so the gadget's context holds the built-in screen; the test's own holds the override.
    expect(seen).toEqual([builtIns.context]);
    expect(((await bound.body())['context'] as { screen: unknown }).screen).toBe('the screen override');
    // A cycle the fixtures name themselves is still one.
    const named = [logged([], 'a', 'A', { uses: ['context', 'screen'] }), logged([], 'screen', 'SCREEN', { uses: ['screen', 'a'] })];
    expect(() => planAttempt(toyTarget(), testNaming(named, ['a']), [])).toThrow(
      planError('fixtures depend on each other in a cycle: "a" -> "screen" -> "a". A fixture cannot name one that needs it'),
    );
    // An override that names context gets the context of the fixture it extends: no cycle.
    const extending = [logged([], 'screen', 'SCREEN', { uses: ['screen', 'context'] })];
    expect(plannedNames(planAttempt(toyTarget(), testNaming(extending, ['context']), []))).toEqual(['screen']);
    // Nor does it get the other overrides, so an agent override that names screen closes no cycle through it.
    const paired = [logged([], 'screen', 'SCREEN', { uses: ['screen', 'context'] }), logged([], 'agent', 'AGENT', { uses: ['agent', 'screen'] })];
    expect(plannedNames(planAttempt(toyTarget(), testNaming(paired, ['screen']), []))).toEqual(['screen']);
    expect(plannedNames(planAttempt(toyTarget(), testNaming(paired, ['context']), [])).toSorted()).toEqual(['agent', 'screen']);
  });

  it('refuses unknown and removed fixture names across tests, hooks, and fixtures with suggestions', () => {
    const workerChain = [logged([], 'workspace', 'W', { scope: 'worker' })];
    expect(() => planSuiteHook(toyTarget(), suiteHook(workerChain, ['workspce']))).toThrow(
      planError('beforeAll hook names "workspce": target "toy" has no "workspce" fixture; available: agent, app, context, launch, platform, request, screen, services, session, workspace; did you mean "workspace"?'),
    );
    expect(() => planSuiteHook(toyTarget(), suiteHook(workerChain, ['page']))).toThrow(planError('there is no Playwright page: open the app with app.open()'));
    expect(() => planSuiteHook(toyTarget(), suiteHook([logged([], 'a', 'A', { scope: 'worker', uses: ['nope'] })], ['a']))).toThrow(planError('worker fixture "a" names "nope": target "toy" has no "nope" fixture'));

    for (const removed of ['browser', 'device', 'desktop', 'electron']) {
      expect(() => planAttempt(toyTarget(), testNaming([], [removed]), [])).toThrow(planError('use app for lifecycle, screen for actions and context for platform methods'));
    }

    const testChain = [logged([], 'workspace', 'W'), logged([], 'a', 'A', { uses: ['gadget'] })];
    expect(() => planAttempt(toyTarget(), testNaming(testChain, ['workspce']), [])).toThrow(
      planError('test "suite > case" names "workspce": target "toy" has no "workspce" fixture; available: '),
    );
    expect(() => planAttempt(toyTarget(), testNaming(testChain, ['workspce']), [])).toThrow(planError('did you mean "workspace"?'));
    expect(() => planAttempt(toyTarget(), testNaming([], []), [hookNaming('beforeEach', testChain, ['gadget'])])).toThrow(planError('beforeEach hook names "gadget": target "toy" has no "gadget" fixture'));
    expect(() => planAttempt(toyTarget(), testNaming(testChain, ['a']), [])).toThrow(planError('fixture "a" names "gadget": target "toy" has no "gadget" fixture'));
  });

  it('refuses a fixture that names one a later extend() declares', () => {
    const chain = [logged([], 'early', 'E', { uses: ['late'] }), logged([], 'late', 'L', { layer: 1 })];
    expect(() => planAttempt(toyTarget(), testNaming(chain, ['early']), [])).toThrow(planError('fixture "early" names "late", which a later test.extend() declares'));
  });

  it('refuses a worker fixture that names a test fixture, where it is declared when the scope is known by then', () => {
    const page = logged([], 'page', 'P');
    const cache = logged([], 'cache', 'C', { scope: 'worker', layer: 1, uses: ['page'] });
    expect(() => checkDeclaredFixtures([page, cache], [cache])).toThrow(planError('worker fixture "cache" names "page", a test fixture: beforeAll, afterAll, and worker fixtures see worker fixtures only'));
    const session = logged([], 'token', 'T', { scope: 'worker', uses: ['agent'] });
    expect(() => checkDeclaredFixtures([session], [session])).toThrow(planError('worker fixture "token" names "agent", a test fixture'));
    // `app` is a test fixture on every engine, so it is refused where it is declared as well as on a target.
    const opener = logged([], 'opener', 'O', { scope: 'worker', uses: ['app'] });
    expect(() => checkDeclaredFixtures([opener], [opener])).toThrow(planError('worker fixture "opener" names "app", a test fixture'));
    expect(() => planAttempt(toyTarget(), testNaming([opener], ['opener']), [])).toThrow(planError('worker fixture "opener" names "app", a test fixture on target "toy"'));
  });

  it('carries where the offending code was declared', () => {
    const chain = [logged([], 'a', 'A', { scope: 'worker', uses: ['nope'] })];
    const declaredAt = (plan: () => unknown): unknown => {
      try {
        plan();
      } catch (cause) {
        return (cause as { declaredAt?: unknown }).declaredAt;
      }
      return undefined;
    };
    expect(declaredAt(() => planAttempt(toyTarget(), testNaming(chain, ['a']), []))).toEqual({ file: '/repo/tests/support.ts', line: 7, column: 1 });
    expect(declaredAt(() => planSuiteHook(toyTarget(), suiteHook(chain, ['app'])))).toEqual({ file: '/repo/tests/a.e2e.ts', line: 9, column: 1 });
  });
});

describe('fixtures that extend a built-in', () => {
  /** A fixture named `name` that names itself, wraps what it received as `{ wraps, by }`, and logs. */
  function wrapping(log: string[], name: string, by: string, options: FixtureOptions = { scope: undefined }): FixtureDefinition {
    return fixture(name, async (fixtures, use) => {
      log.push(`setup:${by}`);
      await use({ wraps: fixtures[name], by });
      log.push(`teardown:${by}`);
    }, { ...options, uses: [name, ...(options.uses ?? [])] });
  }

  it('hands the built-in to the override under its own name, and the override to everyone else', async () => {
    const log: string[] = [];
    const original = { id: 'original app' };
    const seen: unknown[] = [];
    const chain = [
      fixture('reader', async ({ app }, use) => {
        seen.push(app);
        await use('R');
      }, { uses: ['app'] }),
      wrapping(log, 'app', 'override', { scope: undefined, layer: 1 }),
    ];
    const builtIns = { app: original, platform: 'toy' };
    const plan = planAttempt(toyTarget(), testNaming(chain, ['app', 'reader']), []);
    expect(plannedNames(plan)).toEqual(['app', 'reader']);
    expect(plannedScope(plan, chain[1]!)).toBe('test');
    const bound = attempt(chain, ['app', 'reader'], { builtIns });
    await bound.setUp();
    const wrapped = { wraps: original, by: 'override' };
    expect(await bound.body()).toEqual({ app: wrapped, reader: 'R' });
    // A fixture of an earlier extend() that names the built-in gets the override too.
    expect(seen).toEqual([wrapped]);
    // The attempt's own built-ins, which the runner reads, are untouched.
    expect(builtIns.app).toBe(original);
    for (const teardown of bound.teardowns()) await teardown.run();
    expect(log).toEqual(['setup:override', 'teardown:override']);
  });

  it('sets up a built-in override only on demand, and lets an override replace a built-in without naming it', async () => {
    const log: string[] = [];
    const unused = attempt([wrapping(log, 'app', 'override')], ['platform'], { builtIns: { app: 'original', platform: 'toy' } });
    await unused.setUp();
    expect(log).toEqual([]);
    expect(await unused.body()).toEqual({ platform: 'toy' });

    const replacing = attempt([fixture('app', async (_fixtures, use) => use('mine'), { scope: undefined })], ['app'], { builtIns: { app: 'original', platform: 'toy' } });
    await replacing.setUp();
    expect(await replacing.body()).toEqual({ app: 'mine' });
  });

  it('chains overrides: each receives the one before it', async () => {
    const log: string[] = [];
    const chain = [wrapping(log, 'app', 'first'), wrapping(log, 'app', 'second', { scope: undefined, layer: 1 }), wrapping(log, 'app', 'third', { scope: 'test', layer: 2 })];
    const bound = attempt(chain, ['app'], { builtIns: { app: 'original', platform: 'toy' } });
    await bound.setUp();
    expect(await bound.body()).toEqual({ app: { by: 'third', wraps: { by: 'second', wraps: { by: 'first', wraps: 'original' } } } });
    for (const teardown of bound.teardowns()) await teardown.run();
    expect(log).toEqual(['setup:first', 'setup:second', 'setup:third', 'teardown:third', 'teardown:second', 'teardown:first']);
  });

  it("runs an override of a worker built-in declared with scope 'worker' once per worker", async () => {
    const log: string[] = [];
    const target = toyTarget();
    const pool = new WorkerFixturePool(target);
    const chain = [wrapping(log, 'platform', 'override', { scope: 'worker' })];

    const hook = suiteHook(chain, ['platform']);
    const hookPlan = planSuiteHook(target, hook);
    expect(plannedScope(hookPlan, chain[0]!)).toBe('worker');
    const boundHook = bindFixtures({ plan: hookPlan, builtIns: attemptlessBuiltIns(target, {}, (name) => new Error(name)), pool });
    await boundHook.setUp();
    const fromHook = await call(boundHook, hook);
    expect(fromHook['platform']).toEqual({ wraps: 'toy', by: 'override' });

    // One instance for the worker: the next attempt gets the one the hook set up.
    const bound = attempt(chain, ['platform'], { pool, target });
    await bound.setUp();
    const fromBody = await bound.body();
    expect(fromBody['platform']).toBe(fromHook['platform']);
    expect(bound.teardowns()).toEqual([]);
    expect(log).toEqual(['setup:override']);
    expect(pool.close().map(({ name }) => name)).toEqual(['platform']);
  });

  it('makes an override a test fixture unless it declares a scope, even where the built-in is a worker fixture', async () => {
    const log: string[] = [];
    const chain = [wrapping(log, 'platform', 'override')];
    const target = toyTarget();
    expect(plannedScope(planAttempt(target, testNaming(chain, ['platform']), []), chain[0]!)).toBe('test');
    expect(() => planSuiteHook(target, suiteHook(chain, ['platform']))).toThrow(planError('beforeAll hook names "platform", a test fixture on target "toy"'));
    const test = [wrapping(log, 'platform', 'override', { scope: 'test' })];
    expect(plannedScope(planAttempt(target, testNaming(test, ['platform']), []), test[0]!)).toBe('test');
    // An override of an earlier fixture of the chain takes no scope from it either.
    const chained = [wrapping([], 'app', 'first', { scope: 'test' }), wrapping([], 'app', 'second', { scope: 'worker', layer: 1 })];
    expect(() => checkDeclaredFixtures(chained, [chained[1]!])).toThrow(planError('worker fixture "app" names "app", a test fixture'));

    const bound = attempt(chain, ['platform'], { target, builtIns: { platform: 'toy' } });
    await bound.setUp();
    expect(await bound.body()).toEqual({ platform: { wraps: 'toy', by: 'override' } });
    for (const teardown of bound.teardowns()) await teardown.run();
    expect(log).toEqual(['setup:override', 'teardown:override']);
  });

  it('refuses a worker fixture that names app, through an override of either scope', () => {
    const chain = [
      wrapping([], 'app', 'first', { scope: 'worker' }),
      logged([], 'seeded', 'S', { scope: 'worker', layer: 1, uses: ['app'] }),
    ];
    expect(() => checkDeclaredFixtures(chain, chain)).toThrow(planError('worker fixture "app" names "app", a test fixture'));
    expect(() => planAttempt(toyTarget(), testNaming(chain, ['seeded']), [])).toThrow(planError('worker fixture "app" names "app", a test fixture on target "toy"'));
    const testScoped = [wrapping([], 'app', 'first'), logged([], 'seeded', 'S', { scope: 'worker', layer: 1, uses: ['app'] })];
    expect(() => planAttempt(toyTarget(), testNaming(testScoped, ['seeded']), [])).toThrow(planError('worker fixture "seeded" names "app", a test fixture on target "toy"'));
  });

  it('runs auto only when the effective override declares auto, skipping replaced auto bases', async () => {
    const log: string[] = [];
    const nonAutoOverride = [logged(log, 'seed', 'base', { scope: undefined, auto: true }), wrapping(log, 'seed', 'override', { scope: undefined, auto: undefined, layer: 1 })];
    expect(planAttempt(toyTarget(), testNaming(nonAutoOverride, []), []).order).toEqual([]);

    const wrappingAuto = [logged(log, 'seed', 'base', { scope: undefined, auto: true }), wrapping(log, 'seed', 'override', { scope: undefined, auto: true, layer: 1 })];
    const bound = attempt(wrappingAuto, []);
    await bound.setUp();
    expect(log).toEqual(['setup:seed', 'setup:override']);
    for (const teardown of bound.teardowns()) await teardown.run();
    expect(log).toEqual(['setup:seed', 'setup:override', 'teardown:override', 'teardown:seed']);

    log.length = 0;
    const replacingAuto = [logged(log, 'seed', 'base', { scope: undefined, auto: true }), logged(log, 'seed', 'replacement', { scope: undefined, auto: true, layer: 1 })];
    await attempt(replacingAuto, []).setUp();
    expect(log).toEqual(['setup:seed']);
    expect(planAttempt(toyTarget(), testNaming(replacingAuto, []), []).order.map((planned) => planned.definition)).toEqual([replacingAuto[1]]);

    const eagerBuiltIn = [wrapping([], 'app', 'override', { scope: undefined, auto: true })];
    expect(() => checkDeclaredFixtures(eagerBuiltIn, eagerBuiltIn)).not.toThrow();
    expect(planAttempt(toyTarget(), testNaming(eagerBuiltIn, []), []).order.map((planned) => planned.definition)).toEqual(eagerBuiltIn);
  });
});

describe('test fixtures', () => {
  it('retains cleanup when the attempt aborts immediately after use provides a value', async () => {
    const abort = new AbortController();
    const log: string[] = [];
    const bound = attempt([
      fixture('ready', async (_fixtures, use) => {
        const released = use('ready');
        abort.abort();
        await released;
        log.push('teardown:ready');
      }),
      logged(log, 'later', 'later'),
    ], ['ready', 'later'], { signal: abort.signal });
    await expect(bound.setUp()).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED' });
    const teardowns = bound.teardowns();
    expect(teardowns.map((teardown) => teardown.name)).toEqual(['ready']);
    await teardowns[0]!.run();
    expect(log).toEqual(['teardown:ready']);
  });

  it('abandons setup on abort before teardown is taken, while keeping a provided fixture for cleanup', async () => {
    const abort = new AbortController();
    let finishSetup!: () => void;
    const waiting = new Promise<void>((resolve) => { finishSetup = resolve; });
    const log: string[] = [];
    const bound = attempt([
      logged(log, 'ready', 'ready'),
      fixture('slow', async (_fixtures, use) => {
        log.push('setup:slow');
        await waiting;
        await use('slow');
        log.push('teardown:slow');
      }),
      logged(log, 'later', 'later'),
    ], ['ready', 'slow', 'later'], { signal: abort.signal });
    const continuation = bound.setUp().then(() => { log.push('body'); });
    const stopped = expect(continuation).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED' });
    await vi.waitFor(() => expect(log).toEqual(['setup:ready', 'setup:slow']));
    abort.abort();
    finishSetup();
    await stopped;
    expect(log).toEqual(['setup:ready', 'setup:slow', 'teardown:slow']);
    const teardowns = bound.teardowns();
    expect(teardowns.map((teardown) => teardown.name)).toEqual(['ready']);
    await teardowns[0]!.run();
    expect(log.at(-1)).toBe('teardown:ready');
  });

  it('stops abandoned setup before later fixtures or the body, while releasing the late fixture', async () => {
    const log: string[] = [];
    let finishSetup!: () => void;
    const waiting = new Promise<void>((resolve) => { finishSetup = resolve; });
    const bound = attempt([
      fixture('slow', async (_fixtures, use) => {
        log.push('setup:slow');
        await waiting;
        await use('slow');
        log.push('teardown:slow');
      }),
      logged(log, 'later', 'later'),
    ], ['slow', 'later']);
    const continuation = bound.setUp().then(() => { log.push('body'); });
    const stopped = expect(continuation).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED' });
    await Promise.resolve();
    expect(bound.teardowns()).toEqual([]);
    finishSetup();
    await stopped;
    expect(log).toEqual(['setup:slow', 'teardown:slow']);
  });

  it('tears down the fixtures set up before a later one throws, last first, and says which hooks can still run', async () => {
    const log: string[] = [];
    const chain = [
      logged(log, 'a', 'A'),
      logged(log, 'b', 'B'),
      fixture('c', async () => {
        log.push('setup:c');
        throw new Error('c failed');
      }),
      logged(log, 'd', 'D'),
    ];
    const [setUp, failed, neverReached] = [['a', 'platform'], ['a', 'c'], ['d']].map((names) => hookNaming('afterEach', chain, names));
    const bound = attempt(chain, ['a', 'b', 'c', 'd'], { hooks: [setUp!, failed!, neverReached!] });
    await expect(bound.setUp()).rejects.toThrow('c failed');
    const teardowns = bound.teardowns();
    expect(teardowns.map((teardown) => teardown.name)).toEqual(['b', 'a']);
    for (const teardown of teardowns) await teardown.run();
    expect(log).toEqual(['setup:a', 'setup:b', 'setup:c', 'teardown:b', 'teardown:a']);
    // An afterEach hook that names a fixture whose setup failed, or was never reached, is skipped.
    expect([setUp!, failed!, neverReached!].map((hook) => bound.ready(hook))).toEqual([true, false, false]);
    expect(await call(bound, setUp!)).toEqual({ a: 'A', platform: 'toy' });
  });
});

describe('worker fixtures', () => {
  it('sets one instance up for every attempt of the worker that names it and tears it down when the pool closes', async () => {
    const log: string[] = [];
    const target = toyTarget();
    const pool = new WorkerFixturePool(target);
    const chain = [logged(log, 'database', { rows: 1 }, { scope: 'worker' }), logged(log, 'unused', 'U', { scope: 'worker' }), logged(log, 'page', 'P')];
    for (const _ of [1, 2]) {
      const bound = attempt(chain, ['database', 'page'], { pool, target });
      await bound.setUp();
      expect(await bound.body()).toEqual({ database: { rows: 1 }, page: 'P' });
      for (const teardown of bound.teardowns()) await teardown.run();
    }
    expect(log).toEqual(['setup:database', 'setup:page', 'teardown:page', 'setup:page', 'teardown:page']);
    const teardowns = pool.close();
    expect(teardowns.map(({ name }) => name)).toEqual(['database']);
    for (const teardown of teardowns) await teardown.run();
    expect(log.at(-1)).toBe('teardown:database');
  });

  it('tries a failed setup again for the next attempt that needs it', async () => {
    const target = toyTarget();
    const pool = new WorkerFixturePool(target);
    let tries = 0;
    const flaky = fixture('flaky', async (_fixtures, use) => {
      tries += 1;
      if (tries === 1) throw new Error('first start failed');
      await use(tries);
    }, { scope: 'worker' });
    await expect(attempt([flaky], ['flaky'], { pool, target }).setUp()).rejects.toThrow('first start failed');
    const second = attempt([flaky], ['flaky'], { pool, target });
    await second.setUp();
    expect(await second.body()).toEqual({ flaky: 2 });
  });

  it('hands a worker fixture the worker fixtures it names', async () => {
    const target = toyTarget();
    const seen: string[] = [];
    const chain: FixtureDefinition[] = [
      logged([], 'page', 'P'),
      logged([], 'server', 'S', { scope: 'worker' }),
      fixture('client', async ({ server, platform }, use) => {
        seen.push(`${String(platform)}:${String(server)}`);
        await use('C');
      }, { scope: 'worker', layer: 1, uses: ['server', 'platform'] }),
    ];
    await attempt(chain, ['client'], { target }).setUp();
    expect(seen).toEqual(['toy:S']);
  });

  describe('when a later extend() overrides a worker fixture another one names', () => {
    /** A worker fixture that logs its setup and hands over what it was built from. */
    const derived = (log: string[], name: string, from: string, layer = 0): FixtureDefinition =>
      fixture(name, async (fixtures, use) => {
        log.push(`setup:${name}`);
        await use({ [from]: fixtures[from] });
      }, { scope: 'worker', layer, uses: [from] });

    /** Sets `chain` up for a test naming `names` on `pool`, and returns what the body was handed. */
    async function body(pool: WorkerFixturePool, chain: readonly FixtureDefinition[], names: readonly string[]): Promise<Fixtures> {
      const bound = attempt(chain, names, { pool, target: toyTarget() });
      await bound.setUp();
      return bound.body();
    }

    it('sets the fixture up again for the overriding chain, whichever chain runs first, and shares it within each', async () => {
      for (const adminFirst of [false, true]) {
        const log: string[] = [];
        const pool = new WorkerFixturePool(toyTarget());
        const base = [logged(log, 'account', 'customer', { scope: 'worker' }), derived(log, 'client', 'account')];
        const admin = [...base, logged(log, 'account', 'admin', { scope: 'worker', layer: 1 })];
        const runs = adminFirst ? [admin, base, admin, base] : [base, admin, base, admin];
        for (const chain of runs) {
          const { account, client } = await body(pool, chain, ['account', 'client']);
          expect(client).toEqual({ account });
        }
        expect(log.toSorted()).toEqual(['setup:account', 'setup:account', 'setup:client', 'setup:client']);
      }
    });

    it('reaches a fixture through the ones in between, and sets up the fixtures both chains share once', async () => {
      const log: string[] = [];
      const pool = new WorkerFixturePool(toyTarget());
      const base = [logged(log, 'region', 'eu', { scope: 'worker' }), logged(log, 'account', 'customer', { scope: 'worker' }), derived(log, 'link', 'account'), derived(log, 'client', 'link')];
      const admin = [...base, logged(log, 'account', 'admin', { scope: 'worker', layer: 1 })];
      expect((await body(pool, base, ['client', 'region'])).client).toEqual({ link: { account: 'customer' } });
      expect((await body(pool, admin, ['client', 'region'])).client).toEqual({ link: { account: 'admin' } });
      expect(log).toEqual(['setup:region', 'setup:account', 'setup:link', 'setup:client', 'setup:account', 'setup:link', 'setup:client']);
    });

    it('gives an override that hands over the very value it extends instances of its own', async () => {
      const log: string[] = [];
      const pool = new WorkerFixturePool(toyTarget());
      const shared = { id: 'customer' };
      const base = [logged(log, 'account', shared, { scope: 'worker' }), derived(log, 'client', 'account')];
      const passThrough = fixture('account', async ({ account }, use) => use(account), { scope: 'worker', layer: 1, uses: ['account'] });
      const first = await body(pool, base, ['client']);
      const second = await body(pool, [...base, passThrough], ['client']);
      expect(second.client).toEqual(first.client);
      expect(second.client).not.toBe(first.client);
      expect(log).toEqual(['setup:account', 'setup:client', 'setup:client']);
    });

    it("forgets only the failing chain when setup throws, keeping another chain's instance intact", async () => {
      const log: string[] = [];
      let adminClientTries = 0;
      const pool = new WorkerFixturePool(toyTarget());
      const client = fixture('client', async ({ account }, use) => {
        log.push(`setup:client:${String(account)}`);
        if (account === 'admin' && ++adminClientTries === 1) throw new Error('admin client not ready');
        await use({ account });
      }, { scope: 'worker', uses: ['account'] });
      const base = [logged(log, 'account', 'customer', { scope: 'worker' }), client];
      const admin = [...base, logged(log, 'account', 'admin', { scope: 'worker', layer: 1 })];

      const customerFirst = await body(pool, base, ['client']);
      await expect(body(pool, admin, ['client'])).rejects.toThrow('admin client not ready');
      const customerSecond = await body(pool, base, ['client']);
      const adminRetry = await body(pool, admin, ['client']);

      expect(customerSecond.client).toBe(customerFirst.client);
      expect(adminRetry.client).toEqual({ account: 'admin' });
      expect(log).toEqual(['setup:account', 'setup:client:customer', 'setup:account', 'setup:client:admin', 'setup:client:admin']);
    });
  });
});

describe('suite hook fixtures', () => {
  const noAttempt = (name: string): Error => new Error(`"${name}" has no attempt behind it`);

  /** Binds a `beforeAll` hook that names `names`; `builtIns` stands in for its attempt, and without one it has none. */
  function bindHook(target: BuiltInTarget, chain: readonly FixtureDefinition[], names: readonly string[], builtIns?: object) {
    const hook = suiteHook(chain, names);
    const bound = bindFixtures({
      plan: planSuiteHook(target, hook),
      builtIns: builtIns === undefined ? attemptlessBuiltIns(target, {}, noAttempt) : attemptBuiltIns(builtIns),
      pool: new WorkerFixturePool(target),
    });
    return { ...bound, hook: () => call(bound, hook) };
  }

  it('sets up the worker fixtures the hook names and the auto worker fixtures, and no test fixture', async () => {
    const log: string[] = [];
    const target = toyTarget();
    const chain = [
      logged(log, 'page', 'P'),
      logged(log, 'watch', undefined, { auto: true }),
      logged(log, 'install', undefined, { scope: 'worker', auto: true }),
      logged(log, 'database', 'D', { scope: 'worker' }),
      logged(log, 'unused', 'U', { scope: 'worker' }),
    ];
    const bound = bindHook(target, chain, ['database', 'platform']);
    await bound.setUp();
    expect(log).toEqual(['setup:install', 'setup:database']);
    // With no attempt behind it, `platform` is still there: the target alone decides it.
    expect(await bound.hook()).toEqual({ database: 'D', platform: 'toy' });
  });

  it('refuses a test fixture by scope before anything is set up', () => {
    const target = toyTarget();
    const chain = [logged([], 'page', 'P'), logged([], 'database', 'D', { scope: 'worker' })];
    for (const name of ['page', 'app', 'screen', 'context', 'agent', 'launch']) {
      expect(() => planSuiteHook(target, suiteHook(chain, ['database', name]))).toThrow(planError(`beforeAll hook names "${name}", a test fixture on target "toy": beforeAll, afterAll, and worker fixtures see worker fixtures only`));
    }
    expect(() => planSuiteHook(target, suiteHook(chain, ['nope']))).toThrow(planError('beforeAll hook names "nope": target "toy" has no "nope" fixture'));
  });
});
