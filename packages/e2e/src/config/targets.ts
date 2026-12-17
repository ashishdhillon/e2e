/**
 * Target resolution: each target's name, engine, recordings, identity,
 * environment, and the services it needs, resolved once.
 */

import { engineProblem } from '@e2e-dev/core/lib/engine/results';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isRecord, obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { targetName, TARGET_NAME_PATTERN, type ResolvedTarget as AutomationTarget } from '@e2e-dev/core/lib/config/targets';
import type { ResolvedRecording } from '../run/recording-modes.ts';
import type { Target } from '../types/project.ts';

export interface ResolvedTarget extends AutomationTarget {
  readonly index: number;
  /** Names of the configured services the target requires besides its engine's `app: { service }`, the keys of its `needs`; empty when unset. */
  readonly needs: readonly string[];
  /** Which attempts on the target record a trace: `--trace`, else the target's `trace`, else the config's, else `on` (`on-first-retry` in CI). A test's own `trace` wins over it. */
  readonly trace: ResolvedRecording;
  /** Which attempts on the target record a video: `--video`, else the target's `video`, else the config's, else `off`. A test's own `video` wins over it. */
  readonly video: ResolvedRecording;
  /** Whether tests in one file run in parallel on this target: `--fully-parallel`, else the target's, else the config's, else `false`. */
  readonly fullyParallel: boolean;
  /** Whether a test on the target fails when the app threw an error nothing caught: the target's `failOnAppError`, else the config's, else false. A test's own wins over it. */
  readonly failOnAppError: boolean;
}

export const TARGET_KEYS: ReadonlySet<string> = new Set(['name', 'engine', 'identity', 'environment', 'needs', 'trace', 'video', 'fullyParallel', 'failOnAppError']);

/** What replaced a target's app command. */
const SERVICES_INSTEAD =
  "Declare the process in services with server({ executable, args }) from e2e, then open it with web({ app: { service: 'frontend' } }) or list it in the target's needs";

/** Keys a target took before, each with what to do instead. */
const REMOVED_TARGET_KEYS: ReadonlyMap<string, string> = new Map([
  ['platform', 'A target gets its platform from the engine, so delete platform here or declare it on the engine'],
  [
    'app',
    'The engine factory takes the app under test: web({ app: { url } }), mobile({ platform, app: { bundleId } }), desktop({ app: { bundleId } }). Move app.identity and app.environment onto the target itself, and app.command into services',
  ],
  ['command', SERVICES_INSTEAD],
  ['readyUrl', `${SERVICES_INSTEAD}; server() polls its own URL, or readyPath and readyUrl on it`],
]);

/** Why a key is not a target's: removed, with what to do instead, or unknown, with the nearest one when it reads like a typo. */
function unknownTargetKey(where: string, key: string): ConfigurationError {
  const removed = REMOVED_TARGET_KEYS.get(key);
  if (removed !== undefined) return new ConfigurationError('INVALID_CONFIG', `${where} sets ${key}, which targets no longer accept. ${removed}`);
  return new ConfigurationError(
    'INVALID_CONFIG',
    `${where} has unknown key "${key}"; a target is { name?, engine, identity?, environment?, needs?, trace?, video?, fullyParallel?, failOnAppError? }${didYouMean(key, [...TARGET_KEYS])}`,
  );
}

const ENVIRONMENTS: ReadonlySet<unknown> = new Set(['test', 'staging', 'production']);

/**
 * Checks a target's `needs`, an object of services keyed by name, and returns
 * its names. Whether each is the configured service of its name is checked by
 * the runner, which resolves `services`.
 */
function resolveNeeds(needs: unknown, where: string): readonly string[] {
  if (needs === undefined) {
    return [];
  }

  if (!isPlainObject(needs)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} needs must be an object of services, like needs: { email }, got ${describeValue(needs)}`);
  }

  return Object.freeze(Object.keys(needs));
}

/** The target's identity, environment, the services it needs, and the hint an unreachable app reports. */
function targetApp(target: Partial<Target>, where: string, needsWhere: string) {
  const { identity, environment = 'test' } = target;
  if (identity !== undefined && (typeof identity !== 'string' || identity.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} identity must be a non-empty string`);
  }
  if (!ENVIRONMENTS.has(environment)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} environment must be one of test, staging, production, got ${describeValue(environment)}`);
  }
  const unreachableHint = target.engine?.service === undefined
    ? "start the app there, point the engine's app at where it runs, or serve it from a server() service so the runner starts it"
    : `check that service "${target.engine.service}" still serves the app. Set log on its server() to keep its output; with reuseExisting the runner may use a process it did not start`;
  return {
    ...(identity === undefined ? {} : { identity }),
    environment: environment as 'test' | 'staging' | 'production',
    needs: resolveNeeds(target.needs, needsWhere),
    unreachableHint,
  };
}

/**
 * Resolves `targets`: each target's name, platform, engine, recordings,
 * `fullyParallel`, `failOnAppError`, identity, environment, and needs.
 */
export function resolveTargets(
  declared: unknown,
  settings: (target: Pick<Target, 'trace' | 'video' | 'fullyParallel' | 'failOnAppError'>, where: string) => Pick<ResolvedTarget, 'trace' | 'video' | 'fullyParallel' | 'failOnAppError'>,
): readonly ResolvedTarget[] {
  if (declared === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'targets is required: declare at least one target and the engine that drives it, e.g. targets: [{ engine }]',
    );
  }
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'targets must be a non-empty array');
  }
  const seen = new Set<string>();
  const defaulted = new Set<string>();
  return (declared as readonly unknown[]).map((entry, index): ResolvedTarget => {
    if (!isRecord(entry)) throw new ConfigurationError('INVALID_CONFIG', `targets[${index}] must be an object, got ${describeValue(entry)}`);
    const target = entry as Partial<Target>;
    // Errors raised before the name settles point at the entry itself.
    const where = typeof target.name === 'string' ? `target "${target.name}"` : `targets[${index}]`;
    // What `e2e init --engine none` wrote, `{ platform }` and no engine: one error that says where the platform goes.
    if ('platform' in entry && target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine, and the engine sets the platform. For tests that do not drive a UI, use engine: defineEngine({ name: 'empty', version: '1.0.0', platform: ${describeValue(entry['platform'])} }) from e2e/engine`,
      );
    }
    for (const key of Object.keys(target)) {
      if (!TARGET_KEYS.has(key)) throw unknownTargetKey(where, key);
    }
    if (target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine: name the one that drives it, such as web() from @e2e-dev/web, mobile({ platform }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    if (typeof target.engine !== 'object' || target.engine === null) {
      const got = typeof target.engine === 'string' ? `the string ${JSON.stringify(target.engine)}` : target.engine === null ? 'null' : `a ${typeof target.engine}`;
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} engine must be an engine, got ${got}; call the engine's factory: web() from @e2e-dev/web, mobile({ platform }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    const problem = engineProblem(target.engine);
    if (problem !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `${where} ${problem}`);
    }
    const { platform } = target.engine;
    const name = targetName(target, platform);
    if (typeof name !== 'string' || !TARGET_NAME_PATTERN.test(name)) {
      const source = target.name === undefined ? " (defaulted from the engine's platform)" : '';
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `invalid target name ${JSON.stringify(name)}${source}; target names are limited to ASCII letters, numbers, "_", "-", and ".", and cannot be only dots`,
      );
    }
    if (seen.has(name)) {
      const hint =
        target.name === undefined || defaulted.has(name)
          ? "; a target without a name is named after its engine's platform, so name one of them"
          : '';
      throw new ConfigurationError('INVALID_CONFIG', `duplicate target name "${name}"${hint}`);
    }
    seen.add(name);
    if (target.name === undefined) defaulted.add(name);
    const { engine } = target;
    return {
      name,
      index,
      platform,
      engine,
      ...targetApp(target, `target "${name}"`, where),
      ...settings(target, where),
    };
  });
}

/**
 * The targets as they enter the config digest. An engine handle holds live
 * functions; its digest identity is the declaration - name, version, and
 * the platform it drives (a named target inherits it, so
 * two workers whose engines declare different platforms must not agree on
 * the digest), the app it opens, and the service that serves it.
 */
export function digestTargets(targets: readonly ResolvedTarget[]) {
  return targets.map(({ name, platform, engine, identity, environment }) => obj({
    name,
    platform,
    identity,
    environment,
    engine: obj({
      name: engine.name,
      version: engine.version,
      platform: engine.platform,
      appIdentity: engine.appIdentity,
      service: engine.service,
    }),
  }));
}

/**
 * The engines of an unresolved config's targets, for a command that reads
 * the config without resolving it but must still redact engine credentials.
 */
export function configEngines(raw: unknown): readonly Pick<AutomationTarget['engine'], 'redactions'>[] {
  const targets = isRecord(raw) ? raw['targets'] : undefined;
  if (!Array.isArray(targets)) return [];
  return targets.flatMap((target: unknown) => (isRecord(target) && isRecord(target['engine']) ? [target['engine'] as Pick<AutomationTarget['engine'], 'redactions'>] : []));
}
