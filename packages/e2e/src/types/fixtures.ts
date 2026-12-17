/**
 * The fixture types of `test.extend()`: worker fixtures, fixture
 * definitions and overrides, and the per-target fixtures a config's engines
 * add. The ones `test.extend()` takes are re-exported from the package entry.
 */

import type { Engine as CoreEngine } from '@e2e-dev/core/lib/engine/index';
import type { targetAnnotation } from './project.ts';
import type { LaunchFixture, TestContext, TestLaunchOptions } from './context.ts';
import type { Agent, APIRequest, App, Screen } from '@e2e-dev/core/lib/types';
import type { ContextBase, EngineContextOf, EngineOverridesOf, EnginePlatformOf, SupportsMultipleContexts } from '@e2e-dev/core';
import type { ServiceValues } from './services.ts';

/**
 * Never set. Each member of `ConfigFixtures` holds its target's name under
 * this key, in the worker half too, so a test's worker fixtures pair only
 * with the test fixtures of their own target. Its type is a string literal,
 * not a `unique symbol`: a project's emitted `.d.ts` for its fixtures must
 * name the key, and it cannot name a symbol this package doesn't export.
 * `VisibleFixtures` drops it from what a test, hook, or fixture receives.
 */
declare const configTarget: 'e2e.config.target.v1';

/**
 * `Fixtures` as a test, hook, or fixture function receives them from a
 * `test` whose worker fixtures are `Worker`: each member without the key
 * that names its target when a config types them. It checks `Worker` alone,
 * so it resolves for a helper's type parameter, such as `Fixtures` in
 * `TestAPI<Fixtures>`, and keeps that parameter as it is.
 */
export type VisibleFixtures<Fixtures, Worker> = [Worker] extends [{ readonly [configTarget]: unknown }] ? OmitEach<Fixtures, typeof configTarget> : Fixtures;

/**
 * How long one fixture instance lives. `test`, the default, is one instance
 * per test attempt that names it, shared by its `beforeEach` hooks, its
 * body, and its `afterEach` hooks. `worker` is one instance per worker and
 * target, set up the first time a test or suite hook names it and torn down
 * when the worker ends.
 */
export type FixtureScope = 'test' | 'worker';

export interface SetupSession {
  /** Saves state under a setup-declared name. */
  save(name: string): Promise<void>;
}

export interface TestFixtures {
  /** Agent steps. Acquiring the built-in agent without a configured model is `MODEL_UNAVAILABLE`. */
  readonly agent: Agent;
  /** The app under test: `app.open()` and `app.close()`; `context.app` is the same object. */
  readonly app: App;
  /** Semantic queries and the actions on their matches, on the first screen of the test's context for the whole test. */
  readonly screen: Screen;
  /** The test's own context: its `app`, `screen`, and `agent`, and on an engine with tabs or windows, its other screens. */
  readonly context: TestContext;
  /** Opens another client, closed automatically at the end of the test. */
  readonly launch: LaunchFixture;
  /** The target's platform label: `web`, `ios`, `android`, or an engine's own string. */
  readonly platform: string;
  /** HTTP calls, each one a step; a path resolves against the app URL. */
  readonly request: APIRequest;
  /**
   * Values yielded by the config's `services`, keyed by name. Each worker and
   * each `e2e mcp` session receives a copy of the data. Each function becomes
   * an async
   * function called in the process that started the services.
   */
  readonly services: Readonly<Record<string, unknown>>;
}

/**
 * The fixtures that outlive a test: what `beforeAll`, `afterAll`, and a
 * worker-scoped `test.extend()` fixture receive. `app`, `screen`, and
 * `context` are test fixtures on every engine: each test opens its own handle.
 */
export interface WorkerFixtures {
  /** The target's platform label: `web`, `ios`, `android`, or an engine's own string. */
  readonly platform: string;
  /**
   * Values yielded by the config's `services`, keyed by name. Each worker and
   * each `e2e mcp` session receives a copy of the data. Each function becomes
   * an async
   * function called in the process that started the services.
   */
  readonly services: Readonly<Record<string, unknown>>;
}

/** @deprecated `beforeAll` and `afterAll` receive the worker fixtures: use `WorkerFixtures`. */
export type SuiteFixtures = WorkerFixtures;

/**
 * Defines one fixture: everything before `await use(value)` is its setup,
 * everything after is its teardown. The fixtures it destructures in its
 * first parameter are the ones it depends on, set up before it; one that
 * needs none writes `async ({}, use) => {}`. The body, its hooks, and the
 * fixtures that name it run while `use` is pending; it resolves once they
 * are done, whether or not the body failed.
 */
export type FixtureFn<Fixtures, Value> = (
  fixtures: Fixtures,
  use: (value: Value) => Promise<void>,
) => Promise<void>;
/**
 * A test fixture: its function, or the function and its options. With
 * `auto: true` it is set up for every test of its chain, whether or not
 * anything names it.
 */
export type TestFixtureDefinition<Fixtures, Value> =
  | FixtureFn<Fixtures, Value>
  | readonly [FixtureFn<Fixtures, Value>, { readonly scope?: 'test'; readonly auto?: boolean }];
/**
 * A worker fixture: its function and `{ scope: 'worker' }`. It sees worker
 * fixtures only. With `auto: true` it is set up once per worker, before the
 * first test or suite hook of its chain, whether or not anything names it.
 */
export type WorkerFixtureDefinition<Worker, Value> = readonly [
  FixtureFn<Worker, Value>,
  { readonly scope: 'worker'; readonly auto?: boolean },
];
/**
 * One definition per fixture `test.extend()` adds: `Extra` holds the test
 * fixtures, `ExtraWorker` the worker fixtures. A definition sees the fixtures
 * of the `test` it extends and the ones declared beside it, in any order: it
 * is set up after the ones it names. A test fixture sees every fixture a
 * test sees; a worker fixture sees worker fixtures only, since it outlives
 * every test fixture.
 *
 * A name the base already has is not a new fixture, so declaring it in
 * `Extra` or `ExtraWorker` is a type error. Defined beside them, it extends
 * that fixture, a built-in one included: inside its function its own name is
 * the fixture it extends, and it keeps that fixture's type. The override of
 * a worker fixture is declared with `scope: 'worker'` here, since the
 * fixtures this call returns keep it a worker fixture:
 *
 *   base.extend({ app: async ({ app }, use) => { await app.open(); await use(app); } })
 */
export type FixtureDefinitions<Base, Extra, Worker = {}, ExtraWorker = {}> = {
  readonly [K in keyof Extra]: K extends keyof Base
    ? never
    : TestFixtureDefinition<VisibleFixtures<Base & NoInfer<Extra> & NoInfer<ExtraWorker>, Worker>, Extra[K]>;
} & {
  // Not inferred: an `extend({ ... })` without type arguments infers its test
  // fixtures from the definitions, as before worker fixtures; a worker
  // fixture is declared through the second type argument.
  readonly [K in keyof NoInfer<ExtraWorker>]: K extends keyof Base | keyof Extra
    ? never
    : WorkerFixtureDefinition<VisibleFixtures<Worker & NoInfer<ExtraWorker>, Worker>, NoInfer<ExtraWorker>[K]>;
} & {
  readonly [K in Exclude<Extract<keyof Base, PropertyKey>, typeof configTarget>]?: K extends keyof Worker
    ? WorkerFixtureDefinition<VisibleFixtures<Worker & NoInfer<ExtraWorker>, Worker>, Base[K]>
    : TestFixtureDefinition<VisibleFixtures<Base & NoInfer<Extra> & NoInfer<ExtraWorker>, Worker>, Base[K]>;
};
/**
 * Fixtures that extend ones the base already has, each optional. `Sees` and
 * `WorkerSees` are what an override's function receives: the base's
 * fixtures, and the ones declared beside it.
 */
export type FixtureOverrides<Sees, WorkerSees, Base = Sees, Worker = WorkerSees> = {
  // Map over keys shared by all members of a union `Base`, such as
  // `ConfigFixtures`. Mapping directly over `keyof Base` would map each
  // member separately. Each override type would then be a union of fixture
  // functions, and the parameter types could not be inferred.
  readonly [K in Exclude<Extract<keyof Base, PropertyKey>, typeof configTarget>]?: FixtureOverride<Base, Worker, K, Sees, WorkerSees>;
};
/**
 * A fixture that extends `K`, one the base already has: it hands over the
 * same type. Its scope is the one it declares, else `test`, and only the
 * override of a worker fixture can be a worker fixture.
 *
 * The override of a worker fixture with options receives worker fixtures
 * (`WorkerSees`) only, whatever its scope: TypeScript can't type the
 * function of a tuple by the `scope` beside it. A function without options
 * is a test fixture, so it receives every fixture (`Sees`).
 */
export type FixtureOverride<Base, Worker, K extends keyof Base, Sees, WorkerSees> = K extends keyof Worker
  ? FixtureFn<VisibleFixtures<Sees, Worker>, Base[K]> | readonly [FixtureFn<VisibleFixtures<WorkerSees, Worker>, Base[K]>, { readonly scope?: FixtureScope; readonly auto?: boolean }]
  : TestFixtureDefinition<VisibleFixtures<Sees, Worker>, Base[K]>;

/** The names in `Overrides` that are test fixtures: every override not declared with `scope: 'worker'`. */
export type TestOverrides<Overrides> = {
  [K in keyof Overrides]-?: Overrides[K] extends readonly [unknown, { readonly scope: 'worker' }] ? never : K;
}[keyof Overrides];

/**
 * `Worker` without the fixtures in `Names`, one target at a time, so the
 * union of `ConfigFixtures` keeps a member per target.
 */
export type OmitEach<Worker, Names extends PropertyKey> = Worker extends unknown ? Omit<Worker, Names> : never;

/**
 * The fixtures in `Names` that `Worker` has, one target at a time. `platform`
 * and the target's name are kept, so a member pairs only with the test
 * fixtures of its own target.
 */
export type PickEach<Worker, Names extends PropertyKey> = Worker extends unknown ? Pick<Worker, Extract<Names | 'platform' | typeof configTarget, keyof Worker>> : never;

/** Project an automation context onto the runner fixtures. */
export type ContextFixtures<C extends ContextBase, Multiple extends boolean = true, Overrides extends object = never> = {
  readonly app: C['app'];
  readonly screen: C['screen'];
  readonly context: C & TestContext;
  readonly launch: LaunchFixture<Multiple extends false ? never : C & TestContext, Overrides>;
};

type NamedTargets<Config> = Config extends { readonly targets: readonly (infer Entry)[] }
  ? Entry extends { readonly engine: infer Engine }
    ? { name: ConfigTargetName<Entry, Engine>; engine: Engine; needs: TargetNeeds<Entry> }
    : never
  : never;

type EngineByName<Entry, Name> = Entry extends { name: infer Target; engine: infer Engine } ? Name extends Target ? Engine : never : never;
type LaunchEngine<Config, Engine, Name> = Name extends string ? EngineByName<NamedTargets<Config>, Name> : Engine;

type LaunchRequest<Config, Engine, Name> = Name extends string
  ? { target: Name } & TestLaunchOptions<EngineOverridesOf<LaunchEngine<Config, Engine, Name>>>
  : SupportsMultipleContexts<Engine> extends false ? never : { target?: never } & TestLaunchOptions<EngineOverridesOf<Engine>>;

type KnownKeys<Options, Shape> = Record<Exclude<keyof Options, keyof Shape>, never>;

// The config's launch signatures intersect at a call. Check the inferred
// options against each request without expanding every combination of unions.
type CheckedLaunch<Options extends TestLaunchOptions, Request extends TestLaunchOptions> = Options
  & KnownKeys<Options, Request>
  & { overrides?: KnownKeys<NonNullable<Options['overrides']>, NonNullable<Request['overrides']>> | undefined }
  & ([Options] extends [Request] ? {} : never);

/** A target name selects the engine. A union name is safe without engine-specific overrides. */
export interface ConfigLaunch<Config, Engine, Self extends string = NamedTargets<Config>['name']> {
  <
    Name extends NamedTargets<Config>['name'] | undefined = undefined,
    const Options extends TestLaunchOptions = LaunchRequest<Config, Engine, Name>,
  >(
    options: { target?: Name; session?: [Name] extends [Self | undefined] ? string : never }
      & (SupportsMultipleContexts<Engine> extends false ? { target: Exclude<Name, Self> } : {})
      & CheckedLaunch<Options,
        | LaunchRequest<Config, Engine, Name>
        | ({ target: Name & string; session?: never } & TestLaunchOptions<never>)
      >,
  ): Promise<EngineContextOf<LaunchEngine<Config, Engine, Name>> & TestContext>;
}

/**
 * Test or worker fixture types for each target in `Config`, the third type
 * argument of `test.extend`. Each union member is one target, or one engine
 * of a target whose engine may be one of several, its `context` with the
 * target's `platform` and the members and `metadata` that target's engine
 * adds (`EngineExtension`), so checking `context.platform` narrows
 * to one engine's members.
 *
 * `app`, `screen`, `context`, and `launch` are test fixtures on every target.
 * `platform` and the target's name are in both halves, so an intersection of
 * members of different targets reduces to `never`. The `services` fixture
 * lives in the worker half and gets its type from the config's `services`
 * and the target's `needs`.
 */
export type ConfigFixtures<Config, Half extends FixtureScope, Entry = NamedTargets<Config>> = {} extends Config
  ? {}
  : Entry extends { name: infer Self extends string; engine: infer Engine; needs: infer Needs }
    ? Engine extends unknown
      ? { readonly platform: EnginePlatformOf<Engine>; readonly [configTarget]: Self }
        & (Half extends 'worker' ? { readonly services: ConfigServices<Config, Needs> } : {})
        & (Half extends 'test'
          ? Omit<ContextFixtures<EngineContextOf<Engine> & { readonly target: Self }>, 'launch'> & { readonly launch: ConfigLaunch<Config, Engine, Self> }
          : {})
      : never
    : never;

/**
 * `Base` without the fixtures that `ConfigFixtures` types per target. Without
 * this, a fixture typed on the base `test` would keep that type on every
 * target, whatever the target's engine adds.
 */
export type ConfigBase<Base, Config> = {} extends Config ? Base : Omit<Base, 'app' | 'screen' | 'context' | 'launch' | 'services' | typeof configTarget>;

/**
 * Mapped service values from `Config` as a target that lists `Needs` in
 * `needs` sees them, keyed by name. Empty when the config doesn't declare
 * any services.
 */
type ConfigServices<Config, Needs> = Config extends { readonly services?: infer Services } ? ServiceValues<NonNullable<Services>, Needs> : {};

/** A target's `needs` plus its engine's required `service`, so tests see both as defined. */
type TargetNeeds<Target> = (Target extends { readonly needs: infer Needs } ? Needs : {}) &
  (Target extends { readonly engine: { readonly service: infer Name extends string } }
    ? string extends Name ? {} : Name extends string ? { readonly [Key in Name]: unknown } : never
    : {});

/**
 * A target's name: its own, else its engine's platform, as the runner names
 * it. A name that may be missing gives both.
 */
type ConfigTargetName<Target, Engine> = 'name' extends keyof Target
  ? Extract<Target['name' & keyof Target], string> | (undefined extends Target['name' & keyof Target] ? EnginePlatformOf<Engine> : never)
  : EnginePlatformOf<Engine>;

/**
 * `Config` with `targets` replaced by an error message when the targets
 * weren't inferred. It's the constraint for `test.extend`'s third type
 * argument, so an annotated config fails to compile instead of leaving
 * fixtures typed wrong.
 */
export type InferredConfig<Config> = {
  readonly [Key in keyof Config]: Key extends 'targets' ? InferredTargets<Config[Key]> : Config[Key];
};

/** `Targets` when the target types were inferred, or the error message. */
type InferredTargets<Targets> = Targets extends readonly (infer Each)[]
  ? [UninferredTarget<Each>] extends [never]
    ? Targets
    : "The config's targets don't have inferred types because of a type annotation. Write the config with `as const satisfies E2EConfig` or `defineConfig` instead."
  : Targets;

/**
 * Targets typed by an annotation, or `never`: they carry the key only the
 * `Target` type declares, and their engine is still the `Engine` it
 * declares. A target spread from an annotated one that sets an inferred
 * engine of its own keeps the key but has engine types again.
 */
type UninferredTarget<Each> = Each extends unknown
  ? typeof targetAnnotation extends keyof Each
    ? Each extends { readonly engine: infer Engine }
      ? [CoreEngine] extends [Engine]
        ? Each
        : never
      : Each
    : never
  : never;

type FixtureTarget<Fixtures> = Fixtures extends { readonly context: { readonly target: infer Name } } ? Name : string;

// An optional filter may be absent when the test runs.
type FilterValues<Options, Key extends string> = Options extends Record<Key, readonly (infer Name)[]> ? Name : string;

/** Keep each target that can match both filters, including names inferred as `string`. */
export type SelectedFixtures<Fixtures, Options> = Fixtures extends { readonly platform: infer Own }
  ? [Own & FilterValues<Options, 'platforms'>] extends [never] ? never
    : [FixtureTarget<Fixtures> & FilterValues<Options, 'targets'>] extends [never] ? never
    : Fixtures
  : Fixtures;
