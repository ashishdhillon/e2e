/**
 * Target resolution: each target's name, platform, engine, and app, resolved
 * once without the run's ports; `bindTargets` puts a run's assigned ports in
 * afterwards, and nothing else.
 */

import { engineProblem } from '@e2e-dev/core/lib/engine/results';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { ResolvedRecording } from '../run/recording-modes.ts';
import type { Target } from '../types/project.ts';
import { checkTargetApp, digestTargetApp, resolveTargetApp, TARGET_KEYS, unknownTargetKey, type ResolvedApp, type TargetAppDeclaration } from './app.ts';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { targetName, TARGET_NAME_PATTERN, type ResolvedTarget as AutomationTarget } from '@e2e-dev/core/lib/config/targets';

/** The free port the run assigned to each target whose URL asked for one, by target name. */
export type PortAssignments = Readonly<Record<string, number>>;

export interface ResolvedTarget extends AutomationTarget {
  readonly app: ResolvedApp;
  readonly index: number;
  /** The app as declared and checked: what `bindTargets` resolves again on the run's port, and what the digest reads. */
  readonly declaredApp: TargetAppDeclaration;
  /** Names of the configured services the target requires, the keys of its `needs`; empty when unset. */
  readonly needs: readonly string[];
  /** Which attempts on the target record a trace: `--trace`, else the target's `trace`, else the config's, else `on` (`on-first-retry` in CI). A test's own `trace` wins over it. */
  readonly trace: ResolvedRecording;
  /** Which attempts on the target record a video: `--video`, else the target's `video`, else the config's, else `off`. A test's own `video` wins over it. */
  readonly video: ResolvedRecording;
  /** Whether the target runs the tests of one file in parallel: `--fully-parallel`, else the target's `fullyParallel`, else the config's, else false. */
  readonly fullyParallel: boolean;
  /** Whether a test on the target fails when the app threw an error nothing caught: the target's `failOnAppError`, else the config's, else false. A test's own wins over it. */
  readonly failOnAppError: boolean;
}

/**
 * Resolves `targets`: each target's name, platform, engine, recordings,
 * `fullyParallel`, `failOnAppError`, `needs`, and app, without the run's ports.
 */
export function resolveTargets(
  declared: unknown,
  projectRoot: string,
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
    const declaredApp = checkTargetApp(name, engine, target.app);
    return {
      name,
      index,
      platform,
      engine,
      app: resolveTargetApp(name, declaredApp, projectRoot),
      declaredApp,
      needs: resolveNeeds(target.needs, where),
      ...settings(target, where),
    };
  });
}

/**
 * Checks a target's `needs`, an object of services keyed by name, and
 * returns its names. Whether each is the configured service of its name is
 * checked by the runner, which resolves `services`.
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

/**
 * The targets on the run's `ports`: each target's app resolved again on the
 * port assigned to it. Identities, digests, and every check were settled
 * without them.
 */
export function bindTargets(targets: readonly ResolvedTarget[], projectRoot: string, ports: PortAssignments): readonly ResolvedTarget[] {
  return targets.map((target) => ({ ...target, app: resolveTargetApp(target.name, target.declaredApp, projectRoot, Object.hasOwn(ports, target.name) ? ports[target.name] : undefined) }));
}

/**
 * The targets as they enter the config digest. An engine handle holds live
 * functions; its digest identity is the declaration - name, version, and
 * the platform it drives (a named target inherits it, so
 * two workers whose engines declare different platforms must not agree on
 * the digest). The app enters as declared, env values
 * reduced to their names and the run's port never.
 */
export function digestTargets(targets: readonly ResolvedTarget[]) {
  return targets.map(({ name, platform, engine, declaredApp }) => ({
    name,
    platform,
    app: digestTargetApp(declaredApp),
    engine: {
      name: engine.name,
      ...(engine.version === undefined ? {} : { version: engine.version }),
      platform: engine.platform,
    },
  }));
}
