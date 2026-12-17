/**
 * `server()`: a service the runner spawns as a process and polls until it
 * answers. The checked options ride on the service under a registered symbol,
 * so a config that imports another copy of `e2e` still starts it the same way.
 */

import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isRecord, obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject, rejectUnknownKeys } from '@e2e-dev/core/lib/internal/options';
import { describeValue, timerMs } from '@e2e-dev/core/lib/config/validate';
import type { ServerOptions, ServerValue, Service, ServiceNeeds } from '../types/services.ts';
import { commandString, envVariables, inheritPattern } from './command.ts';

/** Where a `server()` service keeps its checked options. */
const SERVER_SPEC: unique symbol = Symbol.for('e2e.server.v1');

/** Default `startupTimeout` and `shutdownTimeout` of a server, in milliseconds. */
const DEFAULT_STARTUP_MS = 60_000;
const DEFAULT_SHUTDOWN_MS = 10_000;
/** Room past the process's own budgets, so its clearer failure lands before the service's. */
const SERVICE_MARGIN_MS = 5_000;
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The checked options of one `server()`. */
export type ServerSpec = Readonly<Omit<ServerOptions<boolean, ServiceNeeds>, 'autoStart' | 'needs' | 'env' | 'args'>> & {
  readonly args?: ServerOptions['args'];
  readonly env?: ServerOptions<boolean, ServiceNeeds>['env'];
  readonly host: string;
  readonly readyPath: string;
};

/** The keys `server()` takes, kept equal to `ServerOptions` by the compiler. */
const SERVER_KEYS: readonly string[] = Object.keys({
  executable: true,
  args: true,
  cwd: true,
  env: true,
  inheritEnv: true,
  port: true,
  host: true,
  readyPath: true,
  readyUrl: true,
  startupTimeout: true,
  shutdownTimeout: true,
  log: true,
  reuseExisting: true,
  autoStart: true,
  needs: true,
} satisfies Record<keyof ServerOptions, true>);

/** The services a server needs: none for `needs: undefined`. */
type NeedsOf<Needs> = Needs extends undefined ? {} : Needs;

/** The `autoStart` a server has: `undefined` starts it on its own, like `true`. */
type AutoStartOf<AutoStart> = Exclude<AutoStart, undefined> | (undefined extends AutoStart ? true : never);

/** Rejects `needs: { backend: undefined }` while allowing conditional spreads. */
type PresentNeeds<Needs> = Needs extends unknown ? { readonly [Name in keyof Needs]: {} extends Pick<Needs, Name> ? Needs[Name] : Exclude<Needs[Name], undefined> } : never;

/**
 * A service that spawns `executable` on a port, waits until its readiness URL
 * answers 200 through 499, and yields `{ url, port }`. Without `port`, each run
 * picks a free one, so two runs of one config never share a server while the
 * targets of one run do. The process group stops after the engines that use
 * it, and an unexpected exit fails the targets that depend on it.
 */
export function server<
  AutoStart extends boolean | undefined = true,
  Needs extends ServiceNeeds | undefined = {},
>(
  options: ServerOptions<NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>> &
    { readonly autoStart?: AutoStart } &
    { readonly needs?: Needs } &
    { readonly needs?: ServiceNeeds & NoInfer<PresentNeeds<Needs>> },
): Service<ServerValue, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>>;
export function server(options: ServerOptions<boolean, ServiceNeeds>): Service<ServerValue, boolean, ServiceNeeds> {
  const spec = checkServer(options);
  const service: Service<ServerValue, boolean, ServiceNeeds> = {
    ...(options.autoStart === undefined ? {} : { autoStart: options.autoStart }),
    ...(options.needs === undefined ? {} : { needs: options.needs }),
    startupTimeout: Math.min((spec.startupTimeout ?? DEFAULT_STARTUP_MS) * 2 + SERVICE_MARGIN_MS, MAX_TIMER_MS),
    shutdownTimeout: Math.min((spec.shutdownTimeout ?? DEFAULT_SHUTDOWN_MS) + SERVICE_MARGIN_MS, MAX_TIMER_MS),
    // oxlint-disable-next-line require-yield -- the runner starts a server through its spec, never through this.
    async *start(): AsyncGenerator<ServerValue, void, undefined> {
      throw new ConfigurationError('INVALID_CONFIG', 'a server() service starts only in e2e run, e2e explore, or e2e mcp');
    },
  };
  // Enumerable symbol survives `{ ...server(options), autoStart: false }` while staying out of Object.keys and JSON.
  Object.defineProperty(service, SERVER_SPEC, { value: spec, enumerable: true });
  return service;
}

/** The checked options of a `server()` service, or undefined for any other service. */
export function serverSpec(service: object): ServerSpec | undefined {
  const spec: unknown = Reflect.get(service, SERVER_SPEC);
  return isRecord(spec) ? (spec as ServerSpec) : undefined;
}

/** Checks the options of `server()` and returns a frozen copy with defaults filled in. */
function checkServer(options: ServerOptions<boolean, ServiceNeeds>): ServerSpec {
  const label = 'server()';
  if (!isRecord(options)) throw new ConfigurationError('INVALID_CONFIG', `${label} needs an options object, like server({ executable: 'pnpm', args: ['dev'] })`);
  rejectUnknownKeys(label, options, SERVER_KEYS);
  const { executable, args, cwd, env, inheritEnv, port, host = '127.0.0.1', readyPath = '/', readyUrl, startupTimeout, shutdownTimeout, log, reuseExisting, autoStart, needs } = options;
  if (typeof executable !== 'string' || executable.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.executable is required, like 'pnpm'`);
  }
  if (args !== undefined && typeof args !== 'function' && !Array.isArray(args)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.args must be an array of strings or a function of { port } that returns one`);
  }
  const fixedArgs = Array.isArray(args) ? Object.freeze(args.map((arg: unknown, index) => commandString(arg, `${label}.args[${index}]`))) : args;
  if (env !== undefined && typeof env !== 'function' && !isRecord(env)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.env must be an object of variable names to strings, or a function that returns one`);
  }
  const fixedEnv = env === undefined || typeof env === 'function' ? env : envVariables(env, `${label}.env`);
  if (inheritEnv !== undefined && !Array.isArray(inheritEnv)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.inheritEnv must be an array of variable names`);
  }
  const inherit = inheritEnv?.map((entry: unknown, index) => inheritPattern(entry, `${label}.inheritEnv[${index}]`));
  if (cwd !== undefined && typeof cwd !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label}.cwd must be a string`);
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535)) {
    const zero = port === 0 ? '; omit port to have each run pick a free one' : '';
    throw new ConfigurationError('INVALID_CONFIG', `${label}.port must be an integer from 1 through 65535, got ${describeValue(port)}${zero}`);
  }
  if (typeof host !== 'string' || host.trim() === '' || /[\s/?#@]/.test(host) || hasExplicitPort(host)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.host must be a host name or IP address without a port, like '127.0.0.1', got ${describeValue(host)}`);
  }
  if (typeof readyPath !== 'string' || !readyPath.startsWith('/') || readyPath.startsWith('//')) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.readyPath must be a path starting with a single /, got ${describeValue(readyPath)}`);
  }
  if (readyUrl !== undefined && typeof readyUrl !== 'string' && typeof readyUrl !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.readyUrl must be an http(s) URL or a function of { port, url } that returns one`);
  }
  if (typeof readyUrl === 'string') readinessUrl(readyUrl, `${label}.readyUrl`);
  timerMs(startupTimeout, `${label}.startupTimeout`);
  timerMs(shutdownTimeout, `${label}.shutdownTimeout`);
  if (log !== undefined && (typeof log !== 'string' || log.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a non-empty path`);
  }
  if (reuseExisting !== undefined && typeof reuseExisting !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.reuseExisting must be a boolean`);
  }
  if (reuseExisting === true && port === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.reuseExisting needs a fixed port: without one, each run picks a new port, where no process runs yet`);
  }
  if (autoStart !== undefined && typeof autoStart !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.autoStart must be a boolean`);
  }
  if (needs !== undefined && !isPlainObject(needs)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.needs must be an object of services, like needs: { backend }, got ${describeValue(needs)}`);
  }
  return Object.freeze(
    obj({
      executable,
      args: fixedArgs,
      cwd,
      env: fixedEnv,
      inheritEnv: inherit === undefined ? undefined : Object.freeze(inherit),
      port,
      host,
      readyPath,
      readyUrl,
      startupTimeout,
      shutdownTimeout,
      log,
      reuseExisting,
    }),
  ) as ServerSpec;
}

/** An http(s) URL to poll, checked; `label` names where it came from. */
export function readinessUrl(value: unknown, label: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an http(s) URL, got ${describeValue(value)}`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || typeof value !== 'string') {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an http(s) URL, got ${describeValue(value)}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must not contain userinfo`);
  }
  if (url.port === '0') throw new ConfigurationError('INVALID_CONFIG', `${label} cannot use port 0`);
  return url.href;
}

/** `http://<host>:<port>`, mapping wildcard bind hosts (`0.0.0.0`, `::`) to loopback and bracketing IPv6. */
export function serverUrl(host: string, port: number): string {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const target = bare === '0.0.0.0' ? '127.0.0.1' : bare === '::' ? '::1' : bare;
  const bracketed = target.includes(':') ? `[${target}]` : target;
  return `http://${bracketed}:${port}`;
}

/** True when `host` carries a port (e.g. `localhost:3000` or `[::1]:3000`), not a bare IPv6 address. */
function hasExplicitPort(host: string): boolean {
  if (host.startsWith('[')) return !host.endsWith(']');
  const first = host.indexOf(':');
  return first !== -1 && host.indexOf(':', first + 1) === -1;
}

/**
 * A server as it enters the config digest: how it spawns, with `env` reduced
 * to its names and a function reduced to the word `function`. Non-behavioral
 * knobs (`log`, timeouts, `reuseExisting`) stay out so editing them preserves
 * replay entries.
 */
export function digestServer(spec: ServerSpec): unknown {
  const { env, args, readyUrl, log: _log, startupTimeout: _startup, shutdownTimeout: _shutdown, reuseExisting: _reuse, ...rest } = spec;
  return obj({
    ...rest,
    args: typeof args === 'function' ? 'function' : args,
    readyUrl: typeof readyUrl === 'function' ? 'function' : readyUrl,
    env: env === undefined ? undefined : typeof env === 'function' ? 'function' : Object.keys(env).toSorted(),
  });
}
