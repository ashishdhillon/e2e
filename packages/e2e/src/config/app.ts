import { checkTargetApp as checkApp, isFileApp, nonEmptyString, resolveApp, type TargetAppDeclaration as AppDeclaration, type ResolvedApp as AutomationApp } from '@e2e-dev/core/lib/config/app';
import { describeValue, httpUrl } from '@e2e-dev/core/lib/config/validate';
import type { Engine } from '@e2e-dev/core/engine';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { obj, isRecord } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import { portOf } from '@e2e-dev/core/lib/internal/urls';
import type { CommandConfig } from '../types/project.ts';
import { checkLog, digestCommand, envVariables, normalizeCommand } from './command.ts';

interface AppProcess {
  readonly command: CommandConfig | undefined;
  readonly readyUrl: string | undefined;
}

export interface TargetAppDeclaration extends AppDeclaration, AppProcess {}
export interface ResolvedApp extends AutomationApp, AppProcess {}

/** Validate the process separately so the engine receives only the app. */
export function checkTargetApp(name: string, engine: Engine, declared: unknown): TargetAppDeclaration {
  if (declared !== undefined && !isRecord(declared)) throw new ConfigurationError('INVALID_CONFIG', `target "${name}" app must be an object`);
  const { command, readyUrl, ...app } = declared ?? {};
  const where = `target "${name}" app`;
  return {
    ...checkApp(name, engine, app),
    command: command === undefined ? undefined : normalizeCommand(command as CommandConfig, `${where}.command`),
    readyUrl: nonEmptyString(readyUrl, `${where}.readyUrl`),
  };
}

/** Keys a target itself takes; anything else is refused, naming where it belongs. */
export const TARGET_KEYS: ReadonlySet<string> = new Set(['name', 'engine', 'app', 'needs', 'trace', 'video', 'fullyParallel', 'failOnAppError']);

/** Keys a target took before, each with what to do instead. */
const REMOVED_TARGET_KEYS: ReadonlyMap<string, string> = new Map([
  ['platform', 'A target gets its platform from the engine, so delete platform here or declare it on the engine'],
]);

/** Why a key is not a target's: removed, with what to do instead, or unknown, with the nearest one when it reads like a typo. */
export function unknownTargetKey(where: string, key: string): ConfigurationError {
  const removed = REMOVED_TARGET_KEYS.get(key);
  if (removed !== undefined) return new ConfigurationError('INVALID_CONFIG', `${where} sets ${key}, which targets no longer accept. ${removed}`);
  return new ConfigurationError(
    'INVALID_CONFIG',
    `${where} has unknown key "${key}"; a target is { name?, engine, app?, needs?, trace?, video?, fullyParallel?, failOnAppError? }${didYouMean(key, [...TARGET_KEYS])}`,
  );
}

/** The token a command or a readiness URL writes where the app's port goes. */
const PORT_TOKEN = '{port}';

/**
 * Substitutes `{port}` in one configured string. A target without a URL has
 * no port to offer, so the token there is a config error naming the field.
 */
function expandPort(value: string, port: number | undefined, label: string): string {
  if (!value.includes(PORT_TOKEN)) return value;
  if (port === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} uses ${PORT_TOKEN}, but the target declares no url to take the port from`);
  }
  return value.replaceAll(PORT_TOKEN, String(port));
}

/**
 * Expands `{port}` in every `args` entry and `env` value of `command`.
 * An `env` function is kept as is for the run to call, and `returnedEnv`
 * expands the values it returns.
 */
function expandCommandPort(command: CommandConfig, label: string, port: number | undefined): CommandConfig {
  const { args, env } = command;

  return obj({
    ...command,
    args: args?.map((arg) => expandPort(arg, port, `${label}.args`)),
    env: env === undefined || typeof env === 'function' ? env : expandEnvPort(env, label, port),
  });
}

/** Expands `{port}` in every value of `env`. */
function expandEnvPort(env: Readonly<Record<string, string>>, label: string, port: number | undefined): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expandPort(value, port, `${label}.env.${key}`)]));
}

/**
 * Validates the object returned by an `app.command.env` function the same
 * way as an `env` object at config load, and expands `{port}` to the
 * target URL's `port`. `label` names the command in errors
 * (`target "web" app.command`).
 */
export function returnedEnv(returned: unknown, label: string, port: number | undefined): Readonly<Record<string, string>> {
  if (!isPlainObject(returned)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.env must return an object of variable names to strings, like { PORT: '3000' }, got ${typeof returned === 'string' ? 'a string' : describeValue(returned)}`);
  }

  return expandEnvPort(envVariables(returned, `${label}.env`), label, port);
}

/**
 * Resolves one target's app from its checked declaration. `port` is the free
 * port the run assigned to a URL declared with port 0: it replaces the 0 in
 * the base URL and the default readiness probe. The default identity keeps
 * the declared `:0`, so cache and session entries survive the port changing
 * every run. `{port}` in the command and its readiness URL expands to the
 * port the app is served on, assigned or fixed; while a requested port is
 * unassigned that is 0, so the config resolves the same way before and
 * after assignment. A free port nothing starts on, and `reuseExisting` on a
 * free port, are refused: what already answers cannot serve a port the run
 * assigns.
 */
export function resolveTargetApp(targetName: string, app: TargetAppDeclaration, projectRoot: string, port?: number): ResolvedApp {
  const where = `target "${targetName}"`;
  const resolved = resolveApp(app, port);
  const { base, portRequest } = resolved;
  const appPort = base === undefined ? undefined : portOf(base);
  const file = isFileApp(resolved);

  if (app.command === undefined && portRequest !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where} app.url asks for a free port (port 0), but nothing starts on it: add app.command to start the app there on {port}`,
    );
  }
  const command = app.command === undefined ? undefined : expandCommandPort(app.command, `${where} app.command`, appPort);
  if (command !== undefined) checkLog(command, `${where} app.command`, projectRoot);
  if (command?.reuseExisting === true && portRequest !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where} app.command.reuseExisting cannot find an app already running on a free port: port 0 is a new port every run; give the app a fixed port, or drop reuseExisting`,
    );
  }
  const readyUrl =
    httpUrl(app.readyUrl === undefined ? undefined : expandPort(app.readyUrl, appPort, `${where} app.readyUrl`), `${where} app.readyUrl`) ?? (file ? undefined : base?.href);
  if (command !== undefined && readyUrl === undefined) {
    throw new ConfigurationError(
      'APP_URL_REQUIRED',
      file
        ? `${where} declares app.command beside a file app.url, and a file answers no readiness poll: declare app.readyUrl, the http(s) URL the command serves once it is ready`
        : `${where} declares app.command without a URL to poll: declare app.url or app.readyUrl beside it`,
    );
  }

  if (!command && !base) return { ...resolved, command, readyUrl: undefined };
  const unreachableHint = command === undefined
    ? "start the app there, point the target's app.url at where it runs, or give the target an app.command so the runner starts it"
    : command.reuseExisting === true
      ? "check that the process serving the target's app.url still runs. With reuseExisting the runner may use a process it did not start, and app.command.log captures only a command the runner started"
      : "check the target's app.command output and app.url. Set app.command.log if output is not captured";
  return { ...resolved, command, readyUrl: command === undefined ? undefined : readyUrl, unreachableHint };
}

/**
 * A target's app as it enters the config digest: the declaration, with the
 * command's env values reduced to their names and a basic-auth password to
 * its secret's name. The run's port never enters it, so a worker handed the
 * port reads the same digest. `declared` holds the password, so it enters
 * without it.
 */
export function digestTargetApp(app: TargetAppDeclaration) {
  const { command, basicAuth, declared, ...facts } = app;
  const { basicAuth: _basicAuth, ...engineFields } = declared;
  return obj({
    ...facts,
    declared: engineFields,
    basicAuth:
      basicAuth === undefined
        ? undefined
        : { username: basicAuth.username, password: { secretName: typeof basicAuth.password === 'string' ? 'plain' : basicAuth.password.name } },
    command: command === undefined ? undefined : digestCommand(command),
  });
}
