/**
 * The types of `test` and `describe`: their options, bodies, hooks, and
 * `test.extend()`. Re-exported from the package entry.
 */

import type { testCaseBrand } from '@e2e-dev/core/lib/internal/brands';
import type { TestContext, TestLaunchOptions } from './context.ts';
import type { RecordingMode } from './project.ts';
import type { SetupSession, TestFixtures } from './fixtures.ts';
import type { ConfigBase, ConfigFixtures, FixtureDefinitions, FixtureOverrides, InferredConfig, OmitEach, PickEach, SelectedFixtures, TestOverrides, VisibleFixtures, WorkerFixtures } from './fixtures.ts';

// Engine-specific launch signatures replace the generic one. Check built-ins
// independently of the base so a generic TestAPI can still add new fixtures.
type Refinements<Extra> = {
  [K in keyof Extra]: K extends 'launch'
    ? (options: TestLaunchOptions & { target: string }) => Promise<TestContext>
    : K extends Exclude<keyof TestFixtures, 'services'> ? TestFixtures[K] : unknown;
};

export interface SetupFixtures extends TestFixtures {
  /** Saves the sessions the setup test declared. */
  readonly session: SetupSession;
}

export interface TestOptions {
  /** Attempt deadline in milliseconds; defaults to `config.timeout`. Innermost wins. */
  timeout?: number;
  /** Retries, 0 through 10; defaults to `config.retries`. Inside a serial group the group's value applies. */
  retries?: number;
  /** Tags for `--tag`: distinct names, none blank, with no comma and no leading or trailing whitespace; every layer's tags are unioned. */
  tags?: readonly string[];
  /** Skips the test; a string is the reason. Any truthy layer skips. */
  skip?: boolean | string;
  /**
   * Expects the test to fail; a string is the reason. A test failure then
   * passes it, and a pass fails it with `UNEXPECTED_PASS`. A layer with `true`
   * or any string marks; the innermost reason wins. Not allowed on, inside, or
   * around a serial group.
   */
  fail?: boolean | string;
  /**
   * Focuses the test locally; on a group, focuses every test in it, skipped
   * ones included, unless a test or group inside it is focused too, which
   * narrows the focus to that one. CI rejects it with `ONLY_IN_CI`. Not
   * allowed inside a serial group; a serial group itself can be focused.
   */
  only?: boolean;
  /** Platforms the test runs on; other targets skip it. Innermost wins. */
  platforms?: readonly string[];
  /** Names of the config's targets the test runs on; other targets skip it. A name the config does not declare is a `COLLECTION_ERROR`. Innermost wins. */
  targets?: readonly string[];
  /** Session a setup test saved, restored before the body runs. */
  session?: string;
  /**
   * Sessions setup tests saved that the test starts more contexts from, with
   * `launch({ name, session })`. Their setup tests run first, as the
   * one of `session` does. Innermost wins.
   */
  sessions?: readonly string[];
  /** Extra context for agent steps; layers are concatenated outermost first. */
  agentContext?: string;
  /**
   * The configured agent (`agents.<name>`) this test or group runs with, in
   * place of the run's agents. A list runs the test once per agent named, as
   * one result each. Innermost wins; a call's own `agent` option wins over
   * it. `--agent` narrows a list to the names both name and never overrides
   * a pin the flag does not name.
   */
  agent?: string | readonly string[];
  /**
   * Which of the test's attempts keep a trace, in place of the run's: the
   * same modes as the config's `trace`. Innermost wins, over `--trace` too;
   * inside a serial group the group's value applies, since the group runs as
   * one unit.
   */
  trace?: RecordingMode;
  /**
   * Which of the test's attempts record a video, in place of the run's:
   * the same modes as the config's `video`. Innermost wins, over `--video`
   * too; inside a serial group the group's value applies, since the group
   * records as one unit. A mode set here is required of the target's engine.
   */
  video?: RecordingMode;
  /**
   * Fails the test when the app threw an error nothing caught during it, in
   * place of the run's: the same as the config's `failOnAppError`. Innermost
   * wins; each member of a serial group keeps its own.
   */
  failOnAppError?: boolean;
}

export interface DescribeOptions extends TestOptions {
  /** Runs the group as one ordered retry unit with shared app state. Nesting one serial group in another is a `COLLECTION_ERROR`. */
  serial?: boolean;
  /**
   * `true` lets the group's tests run at the same time on separate workers
   * instead of in order on one. `false` keeps a group inside a parallel
   * scope in order on one worker. Unset, the group runs as the scope around
   * it does. A `COLLECTION_ERROR` on a serial group, and for `true` inside
   * a serial group or inside a group or file with `parallel: false`.
   */
  parallel?: boolean;
}

/** What `test.describe.configure()` sets on the scope it is called in. */
export interface DescribeConfigureOptions {
  /** The scope's `parallel`, as the `describe` option of that name; at the top of a file it applies to the whole file. */
  parallel?: boolean;
}

export interface SetupOptions extends Omit<TestOptions, 'session' | 'sessions' | 'only' | 'skip' | 'fail' | 'agent'> {
  /** Session names this setup test MUST save. */
  sessions: readonly string[];
  /** A setup test runs once per target, so it pins at most one agent. */
  agent?: string;
}

/**
 * A test body. It names the fixtures it uses by destructuring its first
 * parameter (`async ({ app, screen }) => {}`), and the runner sets up only
 * those; a body that takes the whole object (`async (fixtures) => {}`) or a
 * rest property is a `COLLECTION_ERROR`. The same holds for a hook and for
 * the first parameter of a `test.extend()` fixture.
 */
export type TestFn<Fixtures = TestFixtures> = (fixtures: Fixtures) => void | Promise<void>;
/** A setup test body; `session.save` is the extra fixture. */
export type SetupFn<Fixtures = TestFixtures> = (
  fixtures: Fixtures & Omit<SetupFixtures, keyof Fixtures>,
) => void | Promise<void>;
/** A hook body: `beforeEach` and `afterEach` get the test's fixtures, `beforeAll` and `afterAll` its worker fixtures. */
export type TestHookFn<Fixtures = TestFixtures> = (fixtures: Fixtures) => void | Promise<void>;
/** @deprecated use `TestHookFn<WorkerFixtures>`. */
export type SuiteHookFn = TestHookFn<WorkerFixtures>;
/** A `describe` body. An async body is a type error. */
export type SynchronousBody<Result> = Extract<Result, PromiseLike<unknown>> extends never
  ? () => Result
  : never;

/** A `test.skipIf` or `test.runIf` condition. A Promise is a type error. */
export type SynchronousCondition<Condition> = Extract<Condition, PromiseLike<unknown>> extends never
  ? Condition
  : never;

/** Opaque handle of a registered test. */
export interface TestCase {
  readonly [testCaseBrand]: true;
}

/** The two call forms of `describe`. */
export interface DescribeRegistrar<Options = DescribeOptions> {
  /** Declares a group synchronously. */
  <Result>(title: string, body: SynchronousBody<Result>): void;
  /** Declares a configured group synchronously. */
  <Result>(title: string, options: Options, body: SynchronousBody<Result>): void;
}

export interface DescribeAPI extends DescribeRegistrar {
  /** Declares a group whose tests are expected to fail, as if it had `fail: true`; a reason goes in the `fail` option of `describe`. */
  fail: DescribeRegistrar<Omit<DescribeOptions, 'fail'>>;
  /**
   * Configures the scope it is called in: the enclosing `describe`, or the
   * whole file at the top level. `{ parallel: true }` lets the scope's tests
   * run at the same time on separate workers.
   */
  configure(options: DescribeConfigureOptions): void;
  /** Declares a focused group, as if it had `only: true`: its tests are focused the way `test.only` focuses one. CI rejects it with `ONLY_IN_CI`. */
  only: DescribeRegistrar<Omit<DescribeOptions, 'only'>>;
}

/** The two call forms of `test`, shared with what `test.skipIf` and `test.runIf` return. */
export interface TestRegistrar<Fixtures = TestFixtures & WorkerFixtures> {
  /** Registers one test synchronously during module evaluation. */
  (title: string, fn: TestFn<Fixtures>): TestCase;
  /**
   * Registers one configured test synchronously during module evaluation.
   * Its fixtures are typed for the targets its `platforms` and `targets` options keep.
   */
  <const Options extends TestOptions>(
    title: string,
    options: Options & (string extends keyof Options ? TestOptions : Record<Exclude<keyof Options, keyof TestOptions>, never>),
    fn: TestFn<SelectedFixtures<Fixtures, Options>>,
  ): TestCase;
  /**
   * Registers one configured test with options of a type TypeScript can't
   * check key by key, such as a type parameter a helper forwards. Its
   * fixtures are typed for every target.
   */
  (title: string, options: TestOptions, fn: TestFn<Fixtures>): TestCase;
}

/**
 * The `test.each` body arguments for the rows' type: array rows spread, then
 * the fixtures. Rows that are not all arrays are passed whole. Not
 * distributive, so a mixed table is decided once, as at run time. An
 * `unknown` row may be either at run time, so only the fixtures, last, are known.
 */
export type EachArgs<Row, Fixtures> = [Row] extends [readonly unknown[]]
  ? [...Row, Fixtures]
  : unknown extends Row
    ? [...unknown[], Fixtures]
    : [Row, Fixtures];

/** A `test.each` or `test.for` body: the row's arguments, then the fixtures. */
export type EachFn<Args extends readonly unknown[]> = (...args: Args) => void | Promise<void>;

/**
 * The two call forms of `test` for `test.each` and `test.for`: one test per
 * row, each titled from the row. `Args` are the body's arguments, the
 * fixtures last.
 */
export interface EachRegistrar<Args extends readonly unknown[]> {
  /** Registers one test per row synchronously during module evaluation. */
  (title: string, fn: EachFn<SelectedArgs<Args, {}>>): readonly TestCase[];
  /**
   * Registers one configured test per row synchronously during module
   * evaluation. Its fixtures are typed for the targets its `platforms` and
   * `targets` options keep.
   */
  <const Options extends TestOptions>(
    title: string,
    options: Options & UnknownOptions<Options, TestOptions>,
    fn: EachFn<SelectedArgs<Args, Options>>,
  ): readonly TestCase[];
  /**
   * Registers one configured test per row with options of a type TypeScript
   * can't check key by key, such as a type parameter a helper forwards. Its
   * fixtures are typed for every target.
   */
  (title: string, options: TestOptions, fn: EachFn<SelectedArgs<Args, {}>>): readonly TestCase[];
}

/**
 * A `never` key for each key of `Options` that `Allowed` doesn't have, so a
 * misspelled option is an error, as it is for an object literal. A type
 * parameter skips that check. Options with a computed key, which TypeScript
 * types with an index signature, aren't checked, as for an object literal.
 */
type UnknownOptions<Options, Allowed> = string extends keyof Options ? {} : { readonly [Key in Exclude<keyof Options, keyof Allowed>]: never };

/** `Args` with the fixtures, last, typed for the targets that `Options` keep. */
type SelectedArgs<Args extends readonly unknown[], Options> = Args extends readonly [...infer Row, infer Fixtures]
  ? [...Row, SelectedFixtures<Fixtures, Options>]
  : Args;

/**
 * The `test` function and its members. `Fixtures` are what a test attempt
 * sets up for itself; `Worker` the fixtures that outlive a test, which the
 * test, its hooks, and the suite hooks all see.
 */
export interface TestAPI<Fixtures = TestFixtures, Worker = WorkerFixtures> extends TestRegistrar<VisibleFixtures<Fixtures & Worker, Worker>> {
  /** Registers one skipped test. */
  skip(title: string, fn: TestFn<VisibleFixtures<Fixtures & Worker, Worker>>): TestCase;
  /**
   * Inside a running test: skips it when `condition` is true (or always,
   * with no condition) by throwing, so nothing after the call runs. The
   * attempt is reported `skipped` with `reason`; steps that already ran stay
   * in the report without deciding the status, and teardown still runs. A
   * setup test cannot skip: its sessions are owed.
   * Outside a test body this form is `COLLECTION_ERROR`; use the `skip`
   * option to skip at collection.
   */
  skip(condition: boolean, reason?: string): void;
  skip(reason?: string): void;
  /** Registers an unfinished test, reported as skipped with cause and reason `todo`. */
  todo(title: string): TestCase;
  /** Registers one skipped test marked fixme, reported with the skip cause and reason `fixme`. */
  fixme(title: string, fn: TestFn<VisibleFixtures<Fixtures & Worker, Worker>>): TestCase;
  /**
   * Inside a running test: skips it as fixme when `condition` is true (or
   * always, with no condition), as `test.skip` does. The skip cause is
   * `fixme`, and the reason `fixme`, or `fixme: <reason>` when `reason` is not
   * blank. A setup test cannot skip. Outside a test body this form is
   * `COLLECTION_ERROR`; use `test.fixme(title, fn)` to mark a test fixme at
   * collection.
   */
  fixme(condition: boolean, reason?: string): void;
  fixme(reason?: string): void;
  /**
   * Returns a function that registers one test, like `test(title, fn)`:
   * skipped when `condition` is truthy, as if it had the `skip` option. The
   * condition is read once, at this call, so it can only depend on what is
   * known while the file is collected (`process.platform`, `process.env.CI`):
   *
   *   test.skipIf(process.platform === 'win32')('file watcher', async () => {});
   *
   * A `skip` option skips the test whatever the condition. A serial group
   * rejects the call: set `skip` on the serial `describe` instead. A Promise
   * condition also fails the call: await it first.
   */
  skipIf<Condition>(condition: SynchronousCondition<Condition>): TestRegistrar<VisibleFixtures<Fixtures & Worker, Worker>>;
  /**
   * Returns a function that registers one test, like `test(title, fn)`:
   * skipped when `condition` is falsy, `test.skipIf(!condition)`.
   */
  runIf<Condition>(condition: SynchronousCondition<Condition>): TestRegistrar<VisibleFixtures<Fixtures & Worker, Worker>>;
  /**
   * Returns a function that registers one test per row, like `test(title,
   * fn)`, in row order. The title is formatted from the row: `$name` and
   * `$name.path` read an object row, and `%s`, `%d`, `%i`, `%f`, `%j`, `%o`
   * take an array row's items in order (any other row is the one item). `%#`
   * is the row index, `%$` the row number, `%%` a percent sign. When every
   * row is an array, each row is spread into the body's arguments; otherwise
   * every row is the first one. The fixtures come last:
   *
   *   test.each([{ user: 'Ada' }, { user: 'Grace' }])('signs in as $user', async ({ user }, { app }) => {});
   *   test.each([[1, 2, 3]])('%i + %i = %i', async (a, b, sum, { app }) => {});
   *
   * Rows must be a non-empty array. Two rows that format to the same title
   * fail as duplicate titles. As in a test body, destructure the fixtures
   * (`{ app }`): e2e sets up only the ones named there.
   */
  each<Row extends readonly unknown[] | [unknown]>(rows: readonly Row[]): EachRegistrar<[...Row, VisibleFixtures<Fixtures & Worker, Worker>]>;
  each<Row>(rows: readonly Row[]): EachRegistrar<EachArgs<Row, VisibleFixtures<Fixtures & Worker, Worker>>>;
  /**
   * `test.each` that never spreads: the body takes `(row, fixtures)` for
   * every row, an array row included. Titles format as in `test.each`.
   */
  for<Row extends readonly unknown[] | [unknown]>(rows: readonly Row[]): EachRegistrar<[Row, VisibleFixtures<Fixtures & Worker, Worker>]>;
  for<Row>(rows: readonly Row[]): EachRegistrar<[Row, VisibleFixtures<Fixtures & Worker, Worker>]>;
  /** Registers one test that is expected to fail. */
  fail(title: string, fn: TestFn<VisibleFixtures<Fixtures & Worker, Worker>>): TestCase;
  /**
   * Inside a running test: marks it expected to fail when `condition` is
   * true (or always, with no condition). The body keeps running. A test
   * failure then passes the test, keeping the error and `reason` in the
   * report; a pass fails it with `UNEXPECTED_PASS`. Infrastructure failures
   * and interrupts are not covered. A setup test or a serial group member
   * cannot be marked. Outside a test body this form is `COLLECTION_ERROR`;
   * use `test.fail(title, fn)` or the `fail` option to mark at collection.
   */
  fail(condition: boolean, reason?: string): void;
  fail(reason?: string): void;
  /**
   * Triples the running test's timeout in force when `condition` is true (or
   * always), as Playwright's `test.slow()` does: once per attempt, so a
   * second call does nothing. In a `beforeAll` hook it triples that hook's
   * timeout. Otherwise it follows `setTimeout`'s rules; `reason` is not
   * reported.
   */
  slow(condition: boolean, reason?: string): void;
  slow(reason?: string): void;
  /**
   * Inside a running test or a `beforeEach` hook: gives the test a timeout
   * of `timeout` ms, counted from the start of the attempt like the
   * `timeout` option, which it replaces for this attempt. A timeout shorter
   * than the time already spent times the test out at once. Inside a
   * `beforeAll` hook: gives that hook a timeout of `timeout` ms, counted from
   * its start. `afterEach` and `afterAll` hooks run on `cleanupTimeout` and
   * cannot change it. A timeout that is not a positive integer is
   * `INVALID_ARGUMENT`; outside a running test or hook the call is
   * `COLLECTION_ERROR`, so use the `timeout` option there.
   */
  setTimeout(timeout: number): void;
  /**
   * Inside a running test, hook, or fixture: runs `body` as one step named
   * `title` and returns what it returns. Reports show the title, with the
   * calls `body` makes nested under it; steps nest. The step fails when
   * `body` throws, and the error goes on to the test:
   *
   *   await test.step('Log in as test user', async () => {
   *     await screen.getByTestId('login_button').tap();
   *   });
   *
   * In a `beforeAll` or `afterAll` hook or a worker fixture, `body` just
   * runs, and no report gets a step for `title`. A call from work its phase
   * left running, such as a body or hook past its timeout, is `CANCELLED`.
   * Any other call outside a running test, hook, or fixture, such as one at
   * collection, is `COLLECTION_ERROR`.
   */
  step<T>(title: string, body: () => T | Promise<T>): Promise<T>;
  /** Registers one focused local test. CI rejects focused tests. */
  only(title: string, fn: TestFn<VisibleFixtures<Fixtures & Worker, Worker>>): TestCase;
  /**
   * Registers one setup test with statically declared session outputs. Its
   * fixtures are typed for the targets its `platforms` and `targets` options
   * keep.
   */
  setup<const Options extends SetupOptions>(
    title: string,
    options: Options & UnknownOptions<Options, SetupOptions>,
    fn: SetupFn<SelectedFixtures<VisibleFixtures<Fixtures & Worker, Worker>, Options>>,
  ): TestCase;
  /**
   * Registers one setup test with options of a type TypeScript can't check
   * key by key, such as a type parameter a helper forwards. Its fixtures are
   * typed for every target.
   */
  setup(title: string, options: SetupOptions, fn: SetupFn<VisibleFixtures<Fixtures & Worker, Worker>>): TestCase;
  /**
   * Returns the same runtime `test`, typed with an engine's contributed
   * fixtures. A pure type refinement, the fixtures still resolve from the
   * target's engine at runtime, so a project types its device/desktop/web
   * surface without a global `declare module` augmentation:
   *
   *   export const test = base.extend<WebFixtures>();
   */
  extend<Extra extends Refinements<Extra> = {}, ExtraWorker = {}, Config extends InferredConfig<Config> = {}>(): TestAPI<
    ConfigBase<OmitEach<Fixtures, Extract<keyof Extra, 'launch'>>, Config> & Extra & ConfigFixtures<Config, 'test'>,
    ConfigBase<Worker, Config> & ExtraWorker & ConfigFixtures<Config, 'worker'>
  >;
  /**
   * Returns a new `test` whose registrations extend fixtures it already
   * has, built-in ones included. Inside the function the fixture's own name
   * is the fixture it extends; the value it hands to `use` is what tests,
   * hooks, and other fixtures receive under that name. It keeps the type of
   * the fixture it extends. Its scope is the one it declares, else `test`:
   *
   *   export const test = base.extend({
   *     app: async ({ app }, use) => {
   *       await app.open();
   *       await use(app);
   *     },
   *   });
   */
  extend<const Overrides extends FixtureOverrides<Fixtures & Worker, Worker>>(
    overrides: Overrides,
  ): TestAPI<Fixtures & PickEach<Worker, TestOverrides<Overrides>>, OmitEach<Worker, TestOverrides<Overrides>>>;
  /**
   * Returns a new `test` whose registrations carry these fixture
   * definitions on top of the ones it already had. Each attempt sets up the
   * ones its body and its `beforeEach` and `afterEach` hooks name, and the
   * ones those fixtures name, in declaration order with each after the
   * fixtures it names; it runs the hooks and the body with them, and tears
   * them down in reverse order after `afterEach`. A fixture nothing names is
   * not set up:
   *
   *   export const test = base.extend<{ workspace: Workspace }>({
   *     workspace: async ({ app }, use) => {
   *       const workspace = await createWorkspace();
   *       await use(workspace);
   *       await workspace.cleanup();
   *     },
   *   });
   *
   * A worker fixture (the second type argument, `[fn, { scope: 'worker' }]`)
   * is set up once per worker and target, the first time a test or suite
   * hook of the chain names it, and torn down when the worker ends:
   *
   *   export const test = base.extend<{}, { database: Database }>({
   *     database: [async ({}, use) => {
   *       const database = await startDatabase();
   *       await use(database);
   *       await database.stop();
   *     }, { scope: 'worker' }],
   *   });
   *
   * `auto: true` sets a fixture up whether or not anything names it: for
   * every test (`[fn, { auto: true }]`), or once per worker
   * (`[fn, { scope: 'worker', auto: true }]`). A suite hook sets up the auto
   * worker fixtures of its chain, never a test fixture.
   */
  extend<Extra = {}, ExtraWorker = {}, Config extends InferredConfig<Config> = {}>(
    fixtures: FixtureDefinitions<
      ConfigBase<Fixtures, Config> & ConfigBase<Worker, Config> & ConfigFixtures<Config, 'test'> & ConfigFixtures<Config, 'worker'>,
      Extra,
      ConfigBase<Worker, Config> & ConfigFixtures<Config, 'worker'>,
      ExtraWorker
    >,
  ): TestAPI<
    ConfigBase<Fixtures, Config> & Extra & ConfigFixtures<Config, 'test'>,
    ConfigBase<Worker, Config> & ExtraWorker & ConfigFixtures<Config, 'worker'>
  >;
  /** Declares a group synchronously; `describe.fail` declares one whose tests are expected to fail, `describe.only` a focused one. */
  describe: DescribeAPI;
  /** Registers a test-attempt setup hook: it runs after the test's fixtures are set up. */
  beforeEach(fn: TestHookFn<VisibleFixtures<Fixtures & Worker, Worker>>): void;
  /** Registers a test-attempt teardown hook: it runs before the test's fixtures are torn down. */
  afterEach(fn: TestHookFn<VisibleFixtures<Fixtures & Worker, Worker>>): void;
  /** Registers a suite setup hook, run once per describe between attempts, with the worker fixtures. */
  beforeAll(fn: TestHookFn<VisibleFixtures<Worker, Worker>>): void;
  /** Registers a suite teardown hook, run once per describe between attempts, with the worker fixtures. */
  afterAll(fn: TestHookFn<VisibleFixtures<Worker, Worker>>): void;
}
