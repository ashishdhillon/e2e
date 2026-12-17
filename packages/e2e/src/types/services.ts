/**
 * Types for configured services, including the input to `defineService` and
 * `server()`, and the values tests and `env` functions receive. Re-exported
 * from the package entry.
 */

/** Context passed to a service's `start` function. `Needs` is the service's `needs`. */
export type ServiceStartContext<Needs = {}> = {
  /**
   * Aborts in these cases:
   *
   * - Startup is cancelled, or the service doesn't yield within
   *   `startupTimeout` (60 seconds by default).
   * - When the services are no longer needed, the code after `yield` doesn't
   *   finish within `shutdownTimeout` (10 seconds by default).
   * - Ctrl+C is pressed a second time in `e2e run` or `e2e explore`, either
   *   during the tests or while services are stopping.
   */
  readonly signal: AbortSignal;
  /**
   * The values of the services in `needs`, keyed by name. They're copies,
   * as tests get them: each function becomes an async function that runs in
   * the process that started the services.
   */
  readonly services: ServiceValues<Needs, Needs>;
};

/**
 * A dependency of the app under test (like a dev server, an email API, an
 * OAuth provider, or a database) started before the engines and stopped at the
 * end of the run. One instance is shared across all workers and targets.
 * `needs` is required when `Needs` always holds a service, so a copy of the
 * service, like `{ ...seed }`, keeps it.
 */
export type Service<Value extends object = object, AutoStart extends boolean = true, Needs extends ServiceNeeds = {}> = {
  /**
   * Whether the service starts in every run and `e2e mcp` session (default
   * `true`). With `false`, it starts only when a target that runs tests names
   * it in its engine's `app: { service }` or `needs`, or a service that starts
   * needs it. Only the targets that require it see its value. Other targets
   * read `undefined`.
   */
  autoStart?: AutoStart;
  /**
   * Milliseconds the service gets to yield (default 60000). When the timeout
   * passes, the service's signal aborts and startup fails with
   * `SERVICE_START_FAILED`.
   */
  startupTimeout?: number;
  /**
   * Milliseconds the code after `yield` gets to finish (default 10000). When
   * the timeout passes, the signal aborts and the runner stops waiting.
   */
  shutdownTimeout?: number;
  /**
   * Starts the dependency and stops it when it's no longer needed. This async
   * generator yields the service value once, and the config and tests receive
   * it.
   */
  start(context: ServiceStartContext<Needs>): AsyncGenerator<Value, void, undefined>;
} & ({} extends Needs ? NeedsProperty<Needs> : Required<NeedsProperty<Needs>>);

/** The `needs` of a `Service`. */
type NeedsProperty<Needs> = {
  // `Needs` defaults to `{}`, which a string fits, so a `Needs` with no
  // names takes an object of services instead. A `Needs` with names stays
  // as it is, since `defineConfig` checks each of its names.
  /**
   * The services this service uses, keyed by the names they have in
   * `services`. They start before this service, even with
   * `autoStart: false`, and stop after it. `start` gets their values.
   */
  needs?: [Needs extends unknown ? keyof Needs : never] extends [never] ? ServiceNeeds : Needs;
};

/** Configured services, keyed by name. An `undefined` entry starts nothing. */
export type ServiceMap = Readonly<Record<string, Service<object, boolean, ServiceNeeds> | undefined>>;

/**
 * The services a target or a service needs, keyed by the names they have in
 * the config's `services`. Each value is the same object `services` has.
 */
export type ServiceNeeds = { readonly [name: string]: Service<object, boolean, ServiceNeeds> | undefined };

/** Built-in classes that keep their type when copied with `v8.serialize`. */
type CopiedValue = Date | RegExp | ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | ArrayBuffer | ArrayBufferView | Error;

/** Values with no copy to give tests. */
type RefusedValue = SharedArrayBuffer | Promise<unknown> | WeakMap<object, unknown> | WeakSet<object> | symbol;

/** Values that are copied as they are, with nothing inside to check. */
type CopiedLeaf = string | number | boolean | bigint | null | undefined | Date | RegExp | ArrayBuffer | ArrayBufferView | Error;

/**
 * The type a function argument or result must have to be copied between a test
 * and the runner. Functions and values that can't be copied (`URL`,
 * `URLSearchParams`, `Promise`, `SharedArrayBuffer`, `WeakMap`, `WeakSet`, and
 * symbols) map to `never`. Maps, sets, plain objects, and arrays are checked
 * recursively.
 */
type CopiedData<Value> = Value extends URL | URLSearchParams
  ? never
  : Value extends ReadonlyMap<infer Key, infer Item>
    ? ReadonlyMap<CopiedData<Key>, CopiedData<Item>>
    : Value extends ReadonlySet<infer Item>
      ? ReadonlySet<CopiedData<Item>>
      : Value extends RefusedValue
        ? never
        : Value extends CopiedLeaf
          ? Value
          : Value extends (...args: never) => unknown
            ? never
            : Value extends object
              ? { [Key in keyof Value]: CopiedData<Value[Key]> }
              : Value;

/**
 * The type a value nested inside a yielded service value must have. Plain
 * objects and arrays can hold functions whose arguments and results are
 * `CopiedData`. Maps and sets can hold only `CopiedData`. `URL`,
 * `URLSearchParams`, `Promise`, `SharedArrayBuffer`, `WeakMap`, `WeakSet`, and
 * symbols map to `never`.
 */
type CopyableValue<Value> = Value extends URL | URLSearchParams
  ? never
  : Value extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
    ? CopiedData<Value>
    : Value extends RefusedValue
      ? never
      : Value extends CopiedLeaf
        ? Value
        : Value extends (...args: infer Args) => infer Result
          ? Args extends CopiedData<Args>
            ? (...args: Args) => CopiedData<Awaited<Result>> | Promise<CopiedData<Awaited<Result>>>
            : never
          : Value extends object
            ? { [Key in keyof Value]: CopyableValue<Value[Key]> }
            : Value;

/**
 * The type a yielded service value must have. A yielded value is a plain object
 * whose values are `CopyableValue`. An array, a map, a set, a function, or a
 * built-in like `Date` maps to `never` at the top level, because only a plain
 * object is accepted by the runner there. In `defineService`, the yielded type
 * is compared with this type.
 */
export type CopyableServiceValue<Value> = Value extends readonly unknown[] | ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | CopiedLeaf | ((...args: never) => unknown)
  ? never
  : CopyableValue<Value>;

/**
 * A yielded service value as seen in tests. Plain objects and arrays keep
 * their shape, and every function becomes an async function called in the
 * runner process. `SharedArrayBuffer` can't be copied, so it maps to `never`.
 */
export type ServiceValue<Value> = Value extends (...args: infer Args) => infer Result
  ? (...args: Args) => Promise<Awaited<Result>>
  : Value extends SharedArrayBuffer
    ? never
    : Value extends CopiedValue
      ? Value
      : Value extends object
        ? { [Key in keyof Value]: ServiceValue<Value[Key]> }
        : Value;

/**
 * Service values from `Services`, keyed by name, as tests and `env` functions
 * receive them. `Needs` is a target's or service's `needs`: a service with
 * `autoStart: false` is `undefined` unless `Needs` always has it under its
 * name.
 */
export type ServiceValues<Services, Needs = {}> = {
  readonly [Name in keyof Services]: ConfiguredServiceValue<Services[Name], Name extends NeededName<Needs> ? true : false>;
};

/**
 * The names `Needs` has whatever value it has at run time: none for a type
 * with an index signature, and none that are optional or missing from a
 * member of a union.
 */
type NeededName<Needs> = string extends keyof Needs ? never : RequiredName<Needs, keyof Needs>;

/** Each of `Name` that isn't optional in `Needs`. */
type RequiredName<Needs, Name> = Name extends keyof Needs ? ({} extends Pick<Needs, Name> ? never : Name) : never;

/**
 * The value of one `services` entry: `undefined` for an entry that starts
 * nothing, and possibly `undefined` for one that may not start on its own
 * and that the target doesn't need.
 */
type ConfiguredServiceValue<Entry, Needed extends boolean> = Entry extends Service<infer Value, boolean>
  ? Needed extends true
    ? ServiceValue<Value>
    : MayNotStart<Entry> extends true
      ? ServiceValue<Value> | undefined
      : ServiceValue<Value>
  : Entry extends undefined
    ? undefined
    : never;

/**
 * Whether a service entry can have `autoStart: false`. An entry without the
 * property, or one typed `undefined`, starts on its own.
 */
type MayNotStart<Entry> = 'autoStart' extends keyof Entry
  ? Entry extends { readonly autoStart?: infer AutoStart }
    ? false extends AutoStart
      ? true
      : false
    : false
  : false;

/** The value a `server()` service yields. */
export type ServerValue = {
  /** `http://<host>:<port>`, with an IPv6 host in brackets. */
  readonly url: string;
  readonly port: number;
};

/** Variables a `server()` process gets, an `undefined` value dropped. */
type ServerEnv = Readonly<Record<string, string | undefined>>;

/**
 * What a `server()` `env` function receives: the port the server listens on,
 * and the values of the services in its `needs`, keyed by name.
 */
export interface ServerEnvContext<Needs = {}> {
  readonly port: number;
  readonly services: ServiceValues<Needs, Needs>;
}

/**
 * Options of `server()`: a process the runner spawns, structured and never
 * shell-interpreted, and the URL it polls until the process is ready.
 */
export interface ServerOptions<AutoStart extends boolean = true, Needs extends ServiceNeeds = {}> {
  /** Resolved with `PATH`; never shell-interpreted. */
  executable: string;
  /** Passed verbatim, or built from the port the server listens on. */
  args?: readonly string[] | ((context: { readonly port: number }) => readonly string[]);
  /** Working directory, resolved from the project root. */
  cwd?: string;
  /**
   * Added to the inherited set. A function is called once per run, after the
   * services in `needs` started, with the port and their values. An
   * `undefined` value is dropped. The child otherwise inherits only `PATH`,
   * `HOME`, the temp-directory variables, and `inheritEnv`.
   */
  env?: ServerEnv | ((context: ServerEnvContext<Needs>) => ServerEnv | Promise<ServerEnv>);
  /**
   * Variables copied from the runner's environment when set: exact names, or
   * prefixes ending in `*` (`'STRIPE_*'`). `env` wins. A bare `'*'` is
   * `INVALID_CONFIG`.
   */
  inheritEnv?: readonly string[];
  /** Fixed port, 1 through 65535. Omitted, each run picks a free port on `host`, so runs of one config never collide. */
  port?: number;
  /** The loopback or interface the server listens on; default `127.0.0.1`. */
  host?: string;
  /** Path polled on the server's URL until it answers 200 through 499; default `/`. */
  readyPath?: string;
  /** Full readiness URL in place of `readyPath`, or a function of the port and the server's URL. */
  readyUrl?: string | ((context: { readonly port: number; readonly url: string }) => string);
  /** Milliseconds the `env` function gets to return, and then the readiness probe gets; default 60000 each. */
  startupTimeout?: number;
  /** Grace period before the process group is force-killed, in milliseconds; default 10000. */
  shutdownTimeout?: number;
  /** File inside the project root that receives the process's stdout and stderr, appended. Omitted discards output. */
  log?: string;
  /**
   * Use a process already answering on the readiness URL instead of spawning
   * one; nothing is started or stopped. Needs a fixed `port`. Off by
   * default, and ignored in CI.
   */
  reuseExisting?: boolean;
  /** Whether every run starts the server; default `true`. See `Service.autoStart`. */
  autoStart?: AutoStart;
  /**
   * The services this server uses, keyed by the names they have in `services`.
   * They start before this server, even with `autoStart: false`, and stop
   * after it. `env` gets their values.
   */
  needs?: Needs;
}
