/** Shared checks for the processes `server()` spawns. */

import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { insideProjectRoot } from '@e2e-dev/core/lib/internal/paths';
import { isSecret } from '@e2e-dev/core/lib/secrets';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';

/**
 * How a spawned process counts as ready: a URL that answers 200 through 499,
 * or the process itself exiting with code 0 (used by unit tests).
 */
export type Readiness = { readonly readyUrl: string } | { readonly waitForExit: true };

/** A command ready to spawn, with its `args` and `env` resolved to plain values. */
export interface SpawnedCommand {
  readonly executable: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly inheritEnv?: readonly string[] | undefined;
  readonly startupTimeout?: number | undefined;
  readonly shutdownTimeout?: number | undefined;
  readonly log?: string | undefined;
  readonly reuseExisting?: boolean | undefined;
}

/**
 * A config value that must be a string. A `secrets.get()` handle is named as
 * one: the process would receive `[object Object]`.
 */
export function commandString(value: unknown, label: string): string {
  if (typeof value === 'string') {
    if (value.includes('{port}')) {
      throw new ConfigurationError('INVALID_CONFIG', `${label} uses {port}, which is not a placeholder; build it with a function of { port }, like args: ({ port }) => ['dev', '--port', String(port)]`);
    }
    return value;
  }
  if (isSecret(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a string, got secrets.get(${JSON.stringify(value.name)}): a command takes the value itself, read from process.env`,
    );
  }
  throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
}

/**
 * One `inheritEnv` entry: a variable name, or a prefix ending in `*`. A `*`
 * anywhere else, an `=` or whitespace, and a bare `*` are `INVALID_CONFIG`;
 * a bare `*` would pass every variable, model keys included.
 */
export function inheritPattern(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
  if (value === '*') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} cannot be "*": it would pass every variable to the app, model keys included; list the names or prefixes it needs`,
    );
  }
  if (!/^[^*=\s]+\*?$/.test(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a variable name or a prefix ending in * (such as "STRIPE_*"), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Validates an `env` object and returns a frozen copy with every `undefined`
 * entry dropped. Every remaining value must be a string.
 */
export function envVariables(env: Readonly<Record<string, unknown>>, label: string): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(env)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, commandString(entry, `${label}.${key}`)]),
    ),
  );
}

/** A `log` must be a file inside the project root: a log outside it would let config write anywhere. */
export function checkLog(log: string | undefined, label: string, projectRoot: string): void {
  if (log !== undefined && !insideProjectRoot(projectRoot, path.resolve(projectRoot, log))) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a file inside the project root, got ${JSON.stringify(log)}`);
  }
}

/**
 * Validates the object returned by an `env` function the same way as an
 * `env` object at config load. `label` names the process in errors
 * (`service "frontend"`).
 */
export function returnedEnv(returned: unknown, label: string): Readonly<Record<string, string>> {
  if (!isPlainObject(returned)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} env must return an object of variable names to strings, like { PORT: '3000' }, got ${typeof returned === 'string' ? 'a string' : describeValue(returned)}`);
  }
  return envVariables(returned, `${label} env`);
}
