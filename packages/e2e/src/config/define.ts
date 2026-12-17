/**
 * Config file helpers. `defineConfig` keeps the config's inferred type and
 * types options that depend on other options in the config. `defineService`
 * defines a single service.
 */

import type { AgentTool } from '@e2e-dev/core/lib/types';
import type { Target } from '../types/project.ts';
import type { CopyableServiceValue, Service, ServiceMap, ServiceNeeds, ServiceStartContext, ServiceValues } from '../types/services.ts';
import type { AgentsConfig } from '@e2e-dev/core';
import type { E2EConfig } from '../run-types.ts';

/**
 * Returns `config` unchanged with its inferred type, so `typeof config` can
 * be a type argument of `test.extend`. Use it in place of
 * `satisfies E2EConfig` so options that depend on other options in the
 * config are typed.
 *
 * `Needs` holds what each target lists in `needs`, inferred one target at a
 * time. `Config` is inferred without its targets, which are typed through
 * `Needs` alone. A target is never intersected with its own inferred type
 * either, so a wrong value is reported on its line, not as `never` on every
 * other line of the target. A `Config` given as a type argument leaves `Needs`
 * at its default, and then its targets are checked too.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  Services extends ServiceMap = {},
  const Needs extends readonly unknown[] = readonly unknown[],
  ServiceName extends string = Extract<keyof Services, string>,
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? (readonly unknown[] extends Needs ? Config[Key] : unknown) : Config[Key] } &
    // TypeScript types the parameters of a `start` written in `services`
    // while `Services` is still its default, `{}`, so `ServiceMap` types
    // them: `services` holds any service, each possibly `undefined`.
    // `defineService` types them from the service's `needs`. When a target
    // lists `needs`, TypeScript then fixes `Services` at `{}`, so
    // `ServiceName`, which it infers from the keys alone, holds the names
    // that target may need. It sits in a member of its own, since in the
    // same one it keeps one branch of `ci ? { backend } : {}`.
    { readonly services?: Services & NoInfer<CheckedServices<Services>> & ServiceMap } &
    { readonly services?: { readonly [Name in ServiceName]?: ServiceMap[string] } } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: { readonly [Index in keyof Needs]: CheckedTarget<Needs[Index], Services, ServiceName> } } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services, Needs[number]>>> } &
    UnknownTargetKeys<Config> &
    UnknownEngineServices<Config, Services, ServiceName>,
): Config;
/**
 * A config whose `targets` TypeScript can't type one target at a time, such
 * as `ci ? [shop, blog] : [shop]`: it makes one tuple of the two lists, and
 * one of them doesn't fit it. The tool factories see a service with
 * `autoStart: false` as possibly `undefined`, and `needs` is checked as
 * above, with `NeededName` holding the keys of every target's `needs` and
 * `ServiceName` the names in `services`. `NeededName` has no default, and a
 * services map isn't a string, so a `Config` given as a type argument, with
 * `Services` or without, skips this signature, which doesn't check targets
 * against it.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  NeededName extends string,
  Services extends ServiceMap = {},
  ServiceName extends string = Extract<keyof Services, string>,
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? unknown : Config[Key] } &
    { readonly services?: Services & NoInfer<CheckedServices<Services>> & ServiceMap } &
    { readonly services?: { readonly [Name in ServiceName]?: ServiceMap[string] } } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: readonly CheckedTarget<{ readonly [Name in NeededName]?: Service<object, boolean> }, Services, ServiceName>[] } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services>>> } &
    UnknownTargetKeys<Config> &
    UnknownEngineServices<Config, Services, ServiceName>,
): Config;
export function defineConfig(config: object): object {
  return config;
}

/**
 * A key named after each key a target has that `Target` doesn't, such as
 * `platform`, so `defineConfig` refuses the config, as `satisfies E2EConfig`
 * does, for a target in a variable too.
 */
type UnknownTargetKeys<Config> = { readonly [Key in UnknownTargetKey<Config> as `a target has no ${Key & string}`]: never };

/** The keys any target in `Config` has that `Target` doesn't. */
type UnknownTargetKey<Config> = Config extends { readonly targets: readonly (infer Each)[] } ? (Each extends unknown ? Exclude<keyof Each, keyof Target> : never) : never;

/** The service a target's engine requires, `never` when it opens a fixed app or uses a broadly-typed `Engine`/`WebEngine`/`Target`. */
type EngineService<Entry> = Entry extends { readonly engine: { readonly service: infer Name } } ? Name : never;

/** Whether a target's engine is a browser engine (`platform: 'web'`), whose service must yield `{ url: string }`. */
type IsWebEngine<Entry> = Entry extends { readonly engine: { readonly platform: 'web' } } ? true : false;

/** Every service name that `Services` always defines, falling back to `ServiceName` when `Services` is still `{}`. */
type AlwaysDefinedServiceName<Services, ServiceName> = [keyof Services] extends [never]
  ? ServiceName
  : keyof AlwaysDefined<Services>;

/** True when a configured service yields `{ readonly url: string }`, as `web({ app: { service } })` requires. */
type ServiceYieldsUrl<Entry> = Entry extends Service<infer Value, boolean, ServiceNeeds>
  ? Value extends { readonly url: string }
    ? true
    : false
  : false;

/** Error message key for each invalid service name required by a target engine. */
type InvalidEngineServiceKey<Name extends string, RequiresUrl extends boolean, Services, ServiceName> =
  string extends Name
    ? 'a target engine app.service must be a literal service name in services'
    : Name extends AlwaysDefinedServiceName<Services, ServiceName>
      ? RequiresUrl extends true
        ? Name extends keyof Services
          ? ServiceYieldsUrl<Services[Name]> extends true
            ? never
            : `service "${Name}" required by a target engine must yield { url: string }`
          : never
        : never
      : `service "${Name}" required by a target engine is not always defined in services`;

/** Every error message key produced by targets whose engines require a service. */
type EngineServiceErrorKeys<Config, Services, ServiceName> = Config extends { readonly targets: readonly (infer Each)[] }
  ? Each extends unknown
    ? EngineService<Each> extends infer Name extends string
      ? [Name] extends [never]
        ? never
        : InvalidEngineServiceKey<Name, IsWebEngine<Each>, Services, ServiceName>
      : never
    : never
  : never;

/**
 * Checks each target whose engine requires a service (`app: { service }`)
 * against `Services`. Rejects plain `string`, any name that isn't always
 * defined in `Services`, and any service whose yielded value has no string `url`.
 */
type UnknownEngineServices<Config, Services, ServiceName = never> = {
  readonly [Key in EngineServiceErrorKeys<Config, Services, ServiceName>]: never;
};

/**
 * A target that lists `Needs` in `needs`. Each key of `needs` must be a
 * service the config always defines, and its value must fit that service. That
 * the value is the same object `services` has is checked when the runner loads
 * the config. TypeScript infers `Needs` as `unknown` for a target in a list a
 * condition picks, like `ci ? [shop] : [blog]`, so that target's `needs` is
 * checked against the services the config always defines, or as an object of
 * services when it always defines none.
 */
type CheckedTarget<Needs, Services, ServiceName = never> = Omit<Target, 'needs'> & {
  readonly needs?: unknown extends Needs
    ? ([keyof AlwaysDefined<Services>] extends [never] ? ServiceNeeds : AlwaysDefined<Services>)
    : Needs & ServiceNeeds & NoInfer<DefinedNeeds<Needs, Services, ServiceName>>;
};

/** The services `Services` always defines, each one a target may need. */
type AlwaysDefined<Services> = { readonly [Name in keyof Services as undefined extends Services[Name] ? never : Name]?: Services[Name] };

/**
 * Each service's `needs`, checked as a target's is, in each services map a
 * condition can give, like `ci ? { backend, seed } : {}`. Services that need
 * each other in a cycle are refused when the runner loads the config.
 */
type CheckedServices<Services> = Services extends unknown ? { readonly [Name in keyof Services]: CheckedService<Services[Name], Services> } : never;

/**
 * One entry of `services`, each member of a union like `ci ? seed : undefined`
 * checked on its own. Its `start` is checked one way against its `needs`, as
 * `defineService` checks it, so an entry written in `services` whose `start`
 * reads a service its `needs` doesn't list is refused too. An optional
 * `needs`, as a spread like `...(ci ? { needs } : {})` gives, may be missing.
 */
type CheckedService<Entry, Services> = Entry extends { readonly start: unknown; readonly needs?: infer Needs }
  ? {
    readonly needs?: DefinedNeeds<Needs, Services>;
    readonly start: (context: ServiceStartContext<Entry extends { readonly needs: infer Present } ? NeedsOf<Present> : unknown extends Needs ? {} : NeedsOf<Needs> | {}>) => unknown;
  }
  : Entry;

/**
 * `Needs` with each value a service of the same name in `Services`, or
 * `never` for a name `Services` may not define. The names come from every
 * member of a union, like `ci ? { payments, sms } : { payments }`, so each
 * member is checked for all of them. A `needs` typed with an index
 * signature, such as the one of a target typed by an annotation, is checked
 * when the runner loads the config. A name in `ServiceName` passes with any
 * service when `Services` has no names, as `defineConfig` explains, and the
 * runner checks it when it loads the config.
 */
type DefinedNeeds<Needs, Services, ServiceName = never> = PresentNeeds<Needs> & (string extends NeedName<Needs>
  ? unknown
  : {
    readonly [Name in NeedName<Needs>]?: Name extends keyof Services
      ? (undefined extends Services[Name] ? never : Services[Name])
      : Name extends ServiceName ? ([NeedName<Services>] extends [never] ? ServiceMap[string] : never) : never;
  });

/**
 * `Needs` with `never` for each name a member lists without `?` whose value
 * may be `undefined`, like `needs: { backend: undefined }`, which needs a
 * service that starts nothing. `ServiceNeeds` allows `undefined` values, so
 * `ci ? { backend } : {}` fits it without `exactOptionalPropertyTypes`, where
 * TypeScript types the `{}` as `{ backend?: undefined }`.
 */
type PresentNeeds<Needs> = Needs extends unknown ? { readonly [Name in keyof Needs]: {} extends Pick<Needs, Name> ? Needs[Name] : Exclude<Needs[Name], undefined> } : never;

/** The names any member of `Needs` has. */
type NeedName<Needs> = Needs extends unknown ? keyof Needs : never;

/**
 * The config's agents, with a tool factory declared as a function rather
 * than as `AgentToolFactory`'s method. TypeScript compares a method's
 * parameter both ways, so a factory that reads a service the config doesn't
 * start would still be an `E2EConfig`. A function's parameter is compared
 * one way, so `Values` must be assignable to what the factory reads.
 */
type CheckedAgents<Values> = AgentsConfig<AgentTool | ((context: { readonly services: Values }) => AgentTool)>;

/**
 * Returns `service` unchanged, preserving the inferred type that `start`
 * yields for both the config and tests, whether it starts on its own, and
 * the services it needs, whose values `start` receives. A yielded value
 * that can't be copied to tests is a type error.
 */
export function defineService<Value extends object, AutoStart extends boolean | undefined = true, Needs extends ServiceNeeds | undefined = {}>(
  service: Service<Value, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>> &
    // Inferred from here, where `undefined` is allowed: without
    // `exactOptionalPropertyTypes`, `autoStart: undefined` would otherwise
    // infer `boolean`, the constraint, since `undefined` isn't a boolean, and
    // `needs: undefined` would infer `ServiceNeeds`, typing every name as a
    // service `start` reads. `ServiceNeeds` refuses a `needs` that isn't an
    // object of services when `Needs` is given as a type argument. `Needs`
    // is inferred apart from the checks, which would otherwise keep only one
    // member of a union like `ci ? { x } : { y }` from a copy of a service.
    { readonly autoStart?: AutoStart } &
    { readonly needs?: Needs } &
    { readonly needs?: ServiceNeeds & NoInfer<PresentNeeds<Needs>> } &
    // A function rather than `Service`'s method, so its parameter is
    // compared one way: a `start` that reads a service `needs` doesn't list,
    // such as another service's `start`, is refused.
    { start: (context: ServiceStartContext<NoInfer<NeedsOf<Needs>>>) => AsyncGenerator<NoInfer<CopyableServiceValue<Value>>, void, undefined> },
  // `NoInfer` keeps a contextual type, like an entry of `services` or
  // `satisfies ServiceMap`, from inferring `AutoStart` as `boolean` from the
  // return type. That would type a service without `autoStart` as possibly
  // `undefined`.
): Service<Value, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>>;
export function defineService(service: object): object {
  return service;
}

/** The services a service needs: none for `needs: undefined`. */
type NeedsOf<Needs> = Needs extends undefined ? {} : Needs;

/** The `autoStart` a service has: `undefined` starts it on its own, like `true`. */
type AutoStartOf<AutoStart> = Exclude<AutoStart, undefined> | (undefined extends AutoStart ? true : never);
