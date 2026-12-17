/** Config validation, defaults, and resolution. */

import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { canonicalDigest, sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import type { ScreenshotDefaults } from '@e2e-dev/core/lib/config/screenshot-tolerance';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import { isRecordingMode, legacyTraceSpelling, RECORDING_MODES, type RecordingKind, type ResolvedRecording } from '../run/recording-modes.ts';
import { compileGlob, compileGlobList, literalPrefix } from '@e2e-dev/core/lib/internal/globs';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { boundedInt, describeValue, optionalBoolean, timerMs } from '@e2e-dev/core/lib/config/validate';
import type { ArtifactStore, ArtifactsConfig } from '../types/artifacts.ts';
import type { CacheMode, ModelInstance, PassOptions } from '@e2e-dev/core/lib/types';
import type { ProjectConfig, RecordingMode } from '../types/project.ts';
import { resolveSnapshotPathTemplate } from './snapshot-path.ts';
import { isModelInstance, runLimits } from '@e2e-dev/core/lib/config/agent';
import { isCiMode, resolveAgents, resolveCacheConfig, resolveSecrets, withProjectSecrets, type CacheDirSource, type ResolvedConfig as AutomationConfig } from '@e2e-dev/core/lib/config/resolve';
import { resolveExpectConfig } from './expect-group.ts';
import { configEngines, digestTargets, resolveTargets, type ResolvedTarget } from './targets.ts';
import { registerEngineRedactions } from '@e2e-dev/core/lib/run/secrecy';
import { digestServer, serverSpec } from './server.ts';

export { isCiMode, resolveAvailableSecrets, type ResolvedCredential, type ResolvedLimits } from '@e2e-dev/core/lib/config/resolve';
export type { ResolvedTarget } from './targets.ts';

export interface ResolvedConfig extends AutomationConfig {
  /** Host store every produced artifact is handed to; undefined keeps files local only. */
  readonly artifactStore: ArtifactStore | undefined;
  /** Absolute directory the run writes its results to: `--output`, else the config's `output`, else `<projectRoot>/.e2e`. */
  readonly output: string;
  readonly projectId: string;
  readonly configPath: string | undefined;
  readonly targets: readonly ResolvedTarget[];
  readonly tests: readonly string[];
  readonly toPass: Readonly<Required<PassOptions>>;
  /** The tolerance and scale a `toHaveScreenshot` call starts from: the config's `expect.toHaveScreenshot` over the defaults. */
  readonly toHaveScreenshot: ScreenshotDefaults;
  readonly retries: number;
  readonly failOnSkippedFailure: boolean;
  /** Milliseconds the run may spend running tests before it stops; undefined for no limit. */
  readonly maxDuration: number | undefined;
  readonly workers: number;
  /** Where `toHaveScreenshot` keeps a stored screenshot, from the project root: the config's `snapshotPathTemplate`, else beside the test file. */
  readonly snapshotPathTemplate: string;
  /** `--update-snapshots`: `toHaveScreenshot` rewrites a stored screenshot that differs. */
  readonly updateSnapshots: boolean;
  /** `toHaveScreenshot` passes without reading the screen: `--ignore-snapshots`, else the config's `ignoreSnapshots`. */
  readonly ignoreSnapshots: boolean;
  readonly configDigest: string;
}

/**
 * Flags that replace config keys, so workers re-resolving the config file
 * apply them too. `--headed` is a run option, not a config
 * override, and travels separately.
 */
export interface CliOverrides {
  retries?: number;
  workers?: number;
  /** `--fully-parallel`: every target runs the tests of one file in parallel, over the config's and every target's `fullyParallel`. */
  fullyParallel?: boolean;
  /** `--action-timeout <ms>`: the budget of every engine operation, over the config's `actionTimeout`. */
  actionTimeout?: number;
  /** `--assertion-timeout <ms>`: the default `expect` deadline, over the config's `expect.timeout`. */
  assertionTimeout?: number;
  /** Replay cache mode override; `--no-cache` maps to `'off'`. */
  cache?: CacheMode;
  /** `--strict-cache`: turns `cache.strict` on for the run. */
  cacheStrict?: boolean;
  /** `--update-snapshots`: `toHaveScreenshot` rewrites a stored screenshot that differs. */
  updateSnapshots?: boolean;
  /** `--output <dir>`: the results directory for this run, over the config's `output`. */
  output?: string;
  /** `--cache-dir <dir>`: the replay cache directory for this run, over `E2E_CACHE_DIR` and `cache.dir`. */
  cacheDir?: string;
  /** `--ignore-snapshots`: `toHaveScreenshot` passes without reading the screen, over the config's `ignoreSnapshots`. */
  ignoreSnapshots?: boolean;
  /** `--trace [mode]`: which attempts record a trace, over the config's and every target's `trace`. */
  trace?: RecordingMode;
  /** `--video [mode]`: which attempts record a video, over the config's and every target's `video`. */
  video?: RecordingMode;
  /** `--agent`: the configured agents unpinned tests run as, instead of `default` alone. */
  agents?: readonly string[];
}

const TOP_LEVEL_KEYS = new Set([
  'projectId',
  'targets',
  'tests',
  'timeout',
  'launchTimeout',
  'actionTimeout',
  'assertionTimeout',
  'toPass',
  'expect',
  'cleanupTimeout',
  'retries',
  'failOnSkippedFailure',
  'failOnAppError',
  'maxDuration',
  'workers',
  'fullyParallel',
  'artifacts',
  'output',
  'snapshotPathTemplate',
  'trace',
  'video',
  'reporters',
  'agents',
  'filters',
  'services',
  'cache',
  'ignoreSnapshots',
  'credentials',
  'secrets',
  'telemetry',
]);

const APP_BELONGS_TO_TARGET =
  "the engine takes the app under test: targets: [{ engine: web({ app: { url } }) }] for a browser, targets: [{ engine: mobile({ platform, app: { bundleId } }) }] for a device";

/** Keys this runner used to accept, each mapped to what replaces it. */
const REMOVED_TOP_LEVEL_KEYS: ReadonlyMap<string, string> = new Map([
  ['specVersion', 'delete it; the runner version is the format version'],
  [
    'limits',
    'set maxInputTokens (it was limits.maxModelTokensPerCall) and maxContextBytes (it was limits.maxAgentContextBytes) on each agent; the runner fixes maxLedgerBytes and maxEventsPerStep',
  ],
]);

/** Keys from other runners' configs, each mapped to where that fact lives here. */
const FOREIGN_TOP_LEVEL_KEYS: Readonly<Record<string, string>> = {
  testDir: 'test files are selected by tests, a glob such as "tests/**/*.e2e.ts"',
  testMatch: 'test files are selected by tests, a glob such as "tests/**/*.e2e.ts"',
  app: APP_BELONGS_TO_TARGET,
  url: APP_BELONGS_TO_TARGET,
  baseURL: APP_BELONGS_TO_TARGET,
  baseUrl: APP_BELONGS_TO_TARGET,
  webServer: "the runner starts the app as a service: services: { frontend: server({ executable, args: ({ port }) => [...] }) }, targets: [{ engine: web({ app: { service: 'frontend' } }) }]",
  use: 'browser options are engine options, and so is the app under test: engine: web({ app: { url }, ... })',
  projects: 'one target per browser or device: targets: [{ engine }]',
  agent: 'agents are named: agents: { default: <what agent held> }; e2e run --agent <name> runs with another',
  screen: 'the test-id attribute is an engine option: engine: web({ testIdAttribute })',
};

/** `; did you mean "targets"?` or a pointer to where a foreign key's fact lives. */
function unknownTopLevelKeyHint(key: string): string {
  const foreign = FOREIGN_TOP_LEVEL_KEYS[key];
  return foreign === undefined ? didYouMean(key, [...TOP_LEVEL_KEYS]) : `; ${foreign}`;
}

/** Resolves a raw config object plus environment into an immutable resolved config. */
export function resolveProjectConfig(raw: ProjectConfig, options: ConfigOptions): ResolvedConfig {
  const env = options.env ?? process.env;
  return resolveConfig(withProjectSecrets(raw, env), options);
}

interface ConfigOptions {
  projectRoot: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  cli?: CliOverrides;
}

/** Validates the common configuration with the secret values selected by its caller. */
function resolveConfig(raw: ProjectConfig, options: ConfigOptions): ResolvedConfig {
  const env = options.env ?? process.env;
  const cli = options.cli ?? {};
  const ci = isCiMode(env);

  // Register raw engine redactions before validation so config errors never echo credentials such as basicAuth.password.
  registerEngineRedactions(configEngines(raw));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigurationError('INVALID_CONFIG', 'config must be an object');
  }
  for (const key of Object.keys(raw)) {
    const removed = REMOVED_TOP_LEVEL_KEYS.get(key);
    if (removed !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `${key} was removed: ${removed}`);
    }
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `unknown config key "${key}"${unknownTopLevelKeyHint(key)}`,
      );
    }
  }

  const recordings = runRecordings(raw, cli);
  const fullyParallel = optionalBoolean(raw.fullyParallel, 'fullyParallel');
  const failOnAppError = optionalBoolean(raw.failOnAppError, 'failOnAppError');
  const targets = resolveTargets(raw.targets, (target, where) => {
    // Read before the flag is consulted, so a broken value fails with or without it.
    const own = optionalBoolean(target.fullyParallel, `${where} fullyParallel`);
    return {
      trace: targetRecording(recordings.trace, target.trace, `${where} trace`, 'trace'),
      video: targetRecording(recordings.video, target.video, `${where} video`, 'video'),
      fullyParallel: cli.fullyParallel ?? own ?? fullyParallel ?? false,
      failOnAppError: optionalBoolean(target.failOnAppError, `${where} failOnAppError`) ?? failOnAppError ?? false,
    };
  });
  const tests = normalizeTests(raw.tests, options.projectRoot);

  const timeout = timerMs(raw.timeout, 'timeout') ?? 120_000;
  const launchTimeout = timerMs(raw.launchTimeout, 'launchTimeout') ?? 60_000;
  const configActionTimeout = timerMs(raw.actionTimeout, 'actionTimeout');
  const { timeout: configAssertionTimeout, toPass, toHaveScreenshot } = resolveExpectConfig(raw);
  const cleanupTimeout = timerMs(raw.cleanupTimeout, 'cleanupTimeout') ?? 30_000;
  const maxDuration = timerMs(raw.maxDuration, 'maxDuration');

  // CLI overrides obey the same bounds as the config keys they replace: a
  // `--workers 0` would otherwise plan work no worker can ever take. A
  // timeout flag still leaves the config value checked, so a broken value
  // fails with or without the flag, and it stops at what a timer can wait,
  // as `--max-duration` does: a longer one fires at once.
  const actionTimeout = timerMs(cli.actionTimeout, '--action-timeout') ?? configActionTimeout ?? 30_000;
  const assertionTimeout = timerMs(cli.assertionTimeout, '--assertion-timeout') ?? configAssertionTimeout ?? 5_000;
  const retries =
    boundedInt(cli.retries, '--retries', 0, 10) ??
    boundedInt(raw.retries, 'retries', 0, 10) ??
    (ci ? 1 : 0);
  const workers =
    boundedInt(cli.workers, '--workers', 1, 1024) ??
    boundedInt(raw.workers, 'workers', 1, 1024) ??
    (ci ? 1 : Math.max(1, Math.floor(os.availableParallelism() / 2)));

  const failOnSkippedFailure = raw.failOnSkippedFailure === undefined ? false : raw.failOnSkippedFailure;
  if (typeof failOnSkippedFailure !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', 'failOnSkippedFailure must be a boolean');
  }

  // Read before the flag is consulted, so a broken value fails with or without it.
  const configIgnoreSnapshots = optionalBoolean(raw.ignoreSnapshots, 'ignoreSnapshots');
  const artifactStore = resolveArtifactStore(raw);

  const projectId = resolveProjectId(raw.projectId, options.projectRoot);
  const { credentials, secrets, allSecrets } = resolveSecrets(raw, env);
  const { agents, agentNames, agent } = resolveAgents(raw.agents, cli.agents);
  const limits = runLimits(agents.values());
  const { cache, source: cacheSource } = resolveCacheConfig(raw.cache, ci, options.projectRoot, cli, env);
  const output = resolveOutput(raw.output, cli.output, options.projectRoot, cache.dir, cacheSource, tests);

  // Seed the resolved config's static redaction ledger with every target's engine redactions so runner and worker test IDs agree.
  registerEngineRedactions(targets.map((target) => target.engine), allSecrets);
  const resolved: ResolvedConfig = {
    projectId,
    projectRoot: options.projectRoot,
    configPath: options.configPath,
    ci,
    targets,
    tests,
    timeout,
    launchTimeout,
    actionTimeout,
    assertionTimeout,
    toPass,
    toHaveScreenshot,
    cleanupTimeout,
    retries,
    failOnSkippedFailure,
    maxDuration,
    workers,
    artifactStore,
    output,
    snapshotPathTemplate: resolveSnapshotPathTemplate(raw.snapshotPathTemplate),
    agentNames,
    agent,
    agents,
    cache,
    updateSnapshots: cli.updateSnapshots === true,
    limits,
    ignoreSnapshots: cli.ignoreSnapshots === true || configIgnoreSnapshots === true,
    credentials,
    secrets,
    allSecrets,
    configDigest: computeConfigDigest(raw, projectId, targets),
  };
  return resolved;
}

/** The directories under the output a run clears or owns, which nothing else may live in. */
const OUTPUT_OWNED_DIRS = ['results', 'sessions', 'videos'] as const;

/**
 * Whether `inner` is `outer` or a path below it. A name that merely starts
 * with `..` (`..reports`, `..cache`) is an entry inside, not a way out.
 */
function isWithin(inner: string, outer: string): boolean {
  return path.relative(outer, inner) === '' || isStrictlyInside(outer, inner);
}

/** The nearest of `target` and its ancestors that exists, or undefined when none does. */
function nearestExisting(target: string): string | undefined {
  for (let current = target; ; current = path.dirname(current)) {
    if (existsSync(current)) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

const DEFAULT_OUTPUT_DIR = '.e2e';

/**
 * Resolves the results directory (`--output` over the config's `output`,
 * defaulting to `.e2e`) from `projectRoot` without validating the rest of
 * the project config.
 */
export function resolveOutputDir(
  configured: unknown,
  flag: string | undefined,
  projectRoot: string,
): string {
  const where = flag === undefined ? 'output' : '--output';
  const value: unknown = flag ?? configured;
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} must be a non-empty path relative to the project root, got ${describeValue(value)}`);
  }
  return path.resolve(projectRoot, (value as string | undefined) ?? DEFAULT_OUTPUT_DIR);
}

/**
 * Resolves the results directory, `--output` over the config's `output`,
 * from the project root. A run clears `<output>/results` and writes over
 * its reports, so the directory must be one it can own: a directory (or a
 * path that does not exist yet) inside the project root and not the root
 * itself, not holding the directory a test glob scans, not the cache
 * directory or inside it, and not wrapping the cache in a directory the run
 * clears or owns. Every path is compared through the filesystem, with the
 * symlinks of its nearest existing ancestor resolved and a dangling one
 * followed to where it points, so one directory spelled through a symlink
 * (`/tmp` and `/private/tmp` on macOS) is the same directory on both sides.
 */
function resolveOutput(
  configured: unknown,
  flag: string | undefined,
  projectRoot: string,
  cacheDir: string,
  cacheSource: CacheDirSource,
  tests: readonly string[],
): string {
  const where = flag === undefined ? 'output' : '--output';
  const value: unknown = flag ?? configured;
  const output = resolveOutputDir(configured, flag, projectRoot);
  const named = value === undefined ? `${where} "${DEFAULT_OUTPUT_DIR}" (the default)` : `${where} ${JSON.stringify(value)}`;
  const refuse = (reason: string): never => {
    throw new ConfigurationError('INVALID_CONFIG', `${named} ${reason}`);
  };
  const root = realpathOfExisting(projectRoot);
  const real = realpathOfExisting(output);
  const cache = realpathOfExisting(cacheDir);
  if (real === root) refuse("is the project root; the run clears <output>/results, so name a directory of its own, such as '.e2e'");
  if (!isWithin(real, root)) refuse(`is outside the project root ${projectRoot}; name a directory inside it`);
  const existing = nearestExisting(output);
  if (existing !== undefined && !statSync(existing).isDirectory()) {
    refuse(
      existing === output
        ? 'is a file; name a directory, which the run creates when it is missing'
        : `is under the file ${path.relative(root, realpathOfExisting(existing))}; name a directory, which the run creates when it is missing`,
    );
  }
  if (isWithin(real, cache)) refuse(`is the cache directory ${path.relative(root, cache)} or inside it; keep results and the replay cache apart`);
  for (const owned of OUTPUT_OWNED_DIRS) {
    if (isWithin(cache, realpathOfExisting(path.join(output, owned)))) {
      refuse(`would hold ${cacheSource} ${path.relative(root, cache)} under ${owned}/, which the run owns; move ${cacheSource} or the output`);
    }
  }
  for (const pattern of tests) {
    if (pattern.startsWith('!')) continue;
    const glob = compileGlob(pattern);
    const names = literalPrefix(glob);
    const scanned = path.join(projectRoot, ...(names.length === glob.segments.length ? names.slice(0, -1) : names));
    if (isWithin(realpathOfExisting(scanned), real)) {
      refuse(`holds ${path.relative(projectRoot, scanned) || '.'}, where the tests glob ${JSON.stringify(pattern)} finds test files; name a directory outside it`);
    }
  }
  return output;
}

const ARTIFACTS_KEYS = new Set(['store']);

/** Where a video fact lives now, for a config that still says it the old way. */
const VIDEO_MOVED =
  "video is its own option: video: 'on' in the config or on a target, video: 'retain-on-failure' to keep only failed attempts' recordings, or --video [mode] for one run";

/** The modes, as a sentence fragment every message that names one reads. */
const MODES_LIST = RECORDING_MODES.join(', ');

/**
 * What replaces the removed recording facts of `artifacts`, read together:
 * the kinds list (bare or as `kinds`, absent when the config had none) and
 * the `trace` block. A list holding `trace` beside `trace: { record:
 * 'retries' }` meant retries only, so the two name one mode between them,
 * and a list without `trace` recorded none whatever the block said. Then the
 * video option for a `video` kind, and the failure screenshot a list without
 * `screenshot` used to turn off.
 */
function removedRecordingReplacement(kinds: readonly unknown[] | undefined, trace: unknown): string {
  const traced = kinds === undefined || kinds.includes('trace');
  const mode = traced ? (legacyTraceSpelling(trace)?.mode ?? 'on') : 'off';
  const parts = [`write trace: '${mode}' at the config root instead (the modes are ${MODES_LIST})`];
  if (kinds?.includes('video') === true) parts.push(VIDEO_MOVED);
  if (kinds !== undefined && !kinds.includes('screenshot')) parts.push('failure screenshots are always captured now');
  return parts.join('; ');
}

/**
 * Resolves the `artifacts` key, `{ store }`: the host seam every produced
 * artifact is handed to, a live value validated structurally like
 * `cache.store`. What is recorded is not an artifacts fact: the old kinds
 * list (bare or as `kinds`) and the `trace` block are refused with the
 * `trace` mode they meant, and `video` with the option that replaced it.
 */
function resolveArtifactStore(raw: ProjectConfig): ArtifactStore | undefined {
  const value: unknown = raw.artifacts;
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `artifacts no longer lists kinds: ${removedRecordingReplacement(value, undefined)}`);
  }
  if (typeof value !== 'object' || value === null) {
    throw new ConfigurationError('INVALID_CONFIG', 'artifacts must be { store }');
  }
  const block = value as Record<string, unknown>;
  const removed = (['kinds', 'trace'] as const).filter((key) => key in block);
  if (removed.length > 0) {
    const kinds = Array.isArray(block['kinds']) ? (block['kinds'] as readonly unknown[]) : 'kinds' in block ? [] : undefined;
    const keys = removed.map((key) => `artifacts.${key}`).join(' and ');
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${keys} ${removed.length === 1 ? 'was' : 'were'} removed: ${removedRecordingReplacement(kinds, block['trace'])}`,
    );
  }
  for (const key of Object.keys(block)) {
    if (key === 'video') throw new ConfigurationError('INVALID_CONFIG', `artifacts.video was removed: ${VIDEO_MOVED}`);
    if (!ARTIFACTS_KEYS.has(key)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `unknown artifacts config key "${key}"${didYouMean(key, [...ARTIFACTS_KEYS])}`,
      );
    }
  }
  const store = (value as ArtifactsConfig).store;
  if (store !== undefined && !isArtifactStore(store)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'artifacts.store must implement ArtifactStore: { put(artifact), putLink?(link) }',
    );
  }
  return store;
}

/** Checks one `trace` or `video` value: a mode, or undefined when the key is unset. */
function recordingMode(value: unknown, where: string, kind: RecordingKind): RecordingMode | undefined {
  if (value === undefined) return undefined;
  if (!isRecordingMode(value)) {
    const legacy = kind === 'trace' ? legacyTraceSpelling(value) : undefined;
    if (legacy !== undefined) {
      const spelled = where.startsWith('--') ? `${where} ${legacy.mode}` : `trace: '${legacy.mode}'`;
      throw new ConfigurationError('INVALID_CONFIG', `${where} ${legacy.was} is the old spelling of ${spelled}; the modes are ${MODES_LIST}`);
    }
    throw new ConfigurationError('INVALID_CONFIG', `${where} must be one of ${MODES_LIST}, got ${describeValue(value)}`);
  }
  return value;
}

/** One kind's modes before any target speaks: the flag, the config root, and the default under both. */
interface RunRecording {
  readonly cli: RecordingMode | undefined;
  readonly config: RecordingMode | undefined;
  readonly fallback: RecordingMode;
}

/**
 * The run's `trace` and `video` modes before any target speaks. A failed
 * attempt keeps its trace by default, locally and in CI alike: the trace is
 * the runner's own text, cheap to write and worth reading on every failure.
 */
function runRecordings(raw: ProjectConfig, cli: CliOverrides): Readonly<Record<RecordingKind, RunRecording>> {
  return {
    trace: { cli: recordingMode(cli.trace, '--trace', 'trace'), config: recordingMode(raw.trace, 'trace', 'trace'), fallback: 'retain-on-failure' },
    video: { cli: recordingMode(cli.video, '--video', 'video'), config: recordingMode(raw.video, 'video', 'video'), fallback: 'off' },
  };
}

/**
 * A target's effective mode of one kind, with where it came from: the flag,
 * else the target's own, else the config root's, else the default. The
 * target's own is checked whether or not the flag wins over it, so a flag
 * never hides a config mistake.
 */
function targetRecording(run: RunRecording, own: unknown, where: string, kind: RecordingKind): ResolvedRecording {
  const target = recordingMode(own, where, kind);
  if (run.cli !== undefined) return { mode: run.cli, source: 'run' };
  if (target !== undefined) return { mode: target, source: 'target' };
  if (run.config !== undefined) return { mode: run.config, source: 'run' };
  return { mode: run.fallback, source: 'default' };
}


function isArtifactStore(value: unknown): value is ArtifactStore {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { put?: unknown }).put === 'function' &&
    ['undefined', 'function'].includes(typeof (value as { putLink?: unknown }).putLink)
  );
}

/**
 * The `tests` globs, checked and compiled when the config resolves. A wrong
 * type used to be a raw TypeError reported as a test failure (at config load
 * for `tests: 5`, at collection for `tests: [1]`), and a malformed glob was
 * `INVALID_GLOB` only once a run or `e2e list` collected, so `explore`,
 * `mcp`, and `cache` accepted a config no run could use.
 */
function normalizeTests(tests: unknown, projectRoot: string): readonly string[] {
  const list = tests === undefined ? ['tests/**/*.e2e.ts'] : typeof tests === 'string' ? [tests] : tests;
  if (!Array.isArray(list)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `tests must be a glob or a list of globs relative to the project root, got ${describeValue(list)}`,
    );
  }
  if (list.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'tests must not be empty');
  }
  for (const glob of list) {
    if (typeof glob !== 'string' || glob === '') {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `tests must be a glob or a list of globs relative to the project root, got ${describeValue(glob)} in the list`,
      );
    }
  }
  if (compileGlobList(list).include.length === 0) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `tests has only "!" exclusions, which select nothing; add a glob that selects files, such as ["tests/**/*.e2e.ts", ${list.map((glob) => JSON.stringify(glob)).join(', ')}]`,
    );
  }
  for (const entry of list as readonly string[]) rejectDirectoryEntry(entry, projectRoot);
  return [...new Set(list)];
}

/**
 * Refuses a `tests` entry with no wildcard that names an existing directory,
 * with the `INVALID_GLOB` a trailing `/` gets. A glob names files, so `tests/wip` matches a file called `wip` and nothing
 * under the directory: as an exclusion it would take out nothing, and as an
 * inclusion select nothing, each without a word.
 */
function rejectDirectoryEntry(entry: string, projectRoot: string): void {
  const excluding = entry.startsWith('!');
  const glob = compileGlob(excluding ? entry.slice(1) : entry);
  const names = literalPrefix(glob);
  if (names.length !== glob.segments.length) return;
  if (statSync(path.join(projectRoot, ...names), { throwIfNoEntry: false })?.isDirectory() !== true) return;
  const dir = names.join('/');
  throw new ConfigurationError(
    'INVALID_GLOB',
    excluding
      ? `tests entry ${JSON.stringify(entry)} names a directory, and a glob names files, so it excludes nothing; write "!${dir}/**" to exclude everything under it`
      : `tests entry ${JSON.stringify(entry)} names a directory, and a glob names files, so it selects nothing; write "${dir}/**/*.e2e.ts" to select the test files under it`,
  );
}

function resolveProjectId(explicit: string | undefined, projectRoot: string): string {
  if (explicit !== undefined) {
    if (explicit.length === 0 || explicit.length > 256) {
      throw new ConfigurationError('INVALID_CONFIG', 'projectId must be 1 through 256 characters');
    }
    return explicit;
  }
  const packageJsonPath = path.join(projectRoot, 'package.json');
  if (existsSync(packageJsonPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
      const name = isRecord(parsed) ? parsed['name'] : undefined;
      if (typeof name === 'string' && name.length > 0) return name;
    } catch {
      // fall through to hashed identity
    }
  }
  return `unportable-${sha256Hex(projectRoot).slice(0, 32)}`;
}

/**
 * SHA-256/JCS digest of resolved config after replacing credential material
 * with `{ secretName }` and env values with `{ envName }`.
 * Live objects (engine handles, model instances) are replaced by their stable
 * identity before the JSON clone, so they never enter the digest and cannot
 * make it nondeterministic across processes.
 */
/** The digest-stable identity of a live model instance. */
function modelIdentity(model: ModelInstance): Record<string, string> {
  return {
    provider: model.provider,
    modelId: model.modelId,
    specificationVersion: model.specificationVersion,
  };
}

function computeConfigDigest(
  raw: ProjectConfig & { readonly reporters?: unknown; readonly filters?: unknown; readonly services?: unknown; readonly telemetry?: unknown },
  projectId: string,
  targets: readonly ResolvedTarget[],
): string {
  // Only plain data is JSON-cloned. Every live value is reduced to its
  // identity before any clone sees it, since its object graph may not
  // serialize at all (a recursive tool schema, a client inside a store) and
  // a model instance carries provider settings, possibly credentials, that
  // must never be digested: agents digest their tools by name, an executor
  // by its name, version, and models, and a model anywhere by its identity;
  // `cache.store` digests as whether it is writable; targets, credentials,
  // and secrets are reduced below.
  //
  // `artifacts` holds only a host store, a live value, so it never enters the
  // digest. Nor does `output`, where results land, nor `trace` and `video`, at the top or on a target: recording
  // a run must never invalidate the replays it would otherwise make. A
  // reporter object changes nothing about what a run records, so it never
  // enters the digest either; the built-in ids digest as they always have,
  // so adding a reporter to a config leaves its cache valid.
  // `failOnSkippedFailure` decides only the exit code, never what runs,
  // `failOnAppError`, at the top or on a target, only a verdict, and
  // `maxDuration` only when the run stops. `fullyParallel`, at the top or on
  // a target, decides which worker runs a test, never what the test does.
  // A test filter decides what runs before any worker starts and never
  // changes what a test does, so adding one leaves the replays valid, like
  // a reporter. Services digest in declaration order by name, whether they
  // start on their own, their `needs`, and for a `server()` how it spawns,
  // with env values reduced to their names: a target opening another server is
  // another app. `telemetry` decides only what the CLI sends about the run.
  // `targets` digest by declaration below and never enter the clone: an
  // engine handle holds live functions.
  const {
    expect: matchers,
    failOnSkippedFailure: _failOnSkippedFailure,
    failOnAppError: _failOnAppError,
    maxDuration: _maxDuration,
    fullyParallel: _fullyParallel,
    // Where a screenshot is stored never changes what a step records.
    snapshotPathTemplate: _snapshotPathTemplate,
    filters: _filters,
    services: _services,
    telemetry: _telemetry,
    // Skipping a comparison never changes what a step records.
    ignoreSnapshots: _ignoreSnapshots,
    artifacts: _artifacts,
    output: _output,
    trace: _trace,
    video: _video,
    targets: _targets,
    credentials: _credentials,
    secrets: _secrets,
    agents,
    cache,
    reporters,
    ...plain
  } = raw;
  const sanitized: Record<string, unknown> = {
    ...(structuredCloneJsonSafe(plain) as Record<string, unknown>),
    ...(reporters === undefined
      ? {}
      : { reporters: Array.isArray(reporters) ? reporters.filter((reporter) => typeof reporter === 'string') : structuredCloneJsonSafe(reporters) }),
    ...(agents === undefined ? {} : { agents: digestAgents(agents) }),
    ...(cache === undefined ? {} : { cache: digestCache(cache) }),
    // A default digests as its top-level spelling, so moving it under `expect`
    // keeps the recordings. How two images compare never changes what a step
    // records, so `expect.toHaveScreenshot` stays out.
    ...(matchers?.timeout === undefined ? {} : { assertionTimeout: matchers.timeout }),
    ...(matchers?.toPass === undefined ? {} : { toPass: structuredCloneJsonSafe(matchers.toPass) }),
    projectId,
  };
  if (raw.credentials !== undefined) {
    sanitized['credentials'] = Object.fromEntries(
      Object.entries(raw.credentials).map(([name, credential]) => [
        name,
        { username: credential?.username, password: { secretName: name } },
      ]),
    );
  }
  if (raw.secrets !== undefined) {
    sanitized['secrets'] = Object.fromEntries(
      Object.keys(raw.secrets).map((name) => [name, { secretName: name }]),
    );
  }
  // Targets enter as resolved: see `digestTargets`.
  sanitized['targets'] = digestTargets(targets);
  const services = digestServices(raw.services);
  if (services !== undefined) sanitized['services'] = services;
  return canonicalDigest(sanitized);
}

/** The services as the digest records them, keeping declaration order; undefined when there are none to record. */
function digestServices(services: unknown): unknown {
  if (!isRecord(services)) return undefined;
  const entries = Object.entries(services).flatMap(([name, service]) => {
    if (!isRecord(service)) return [];
    const server = serverSpec(service);
    const needs = isRecord(service['needs']) ? Object.keys(service['needs']).toSorted() : [];
    return [[name, {
      autoStart: service['autoStart'] !== false,
      ...(needs.length === 0 ? {} : { needs }),
      ...(server === undefined ? {} : { server: digestServer(server) }),
    }] as const];
  });
  return entries.length === 0 ? undefined : entries;
}

/**
 * The agents as the digest records them. Each entry passed `resolveAgents`,
 * so it is a plain options object, or `undefined`, which is left out like an
 * `undefined` tool. Its plain options are cloned, its tools named, and its
 * executor reduced to what identifies it.
 */
function digestAgents(agents: NonNullable<ProjectConfig['agents']>): unknown {
  return Object.fromEntries(
    Object.entries(agents).flatMap(([name, entry]) => {
      if (entry === undefined) {
        return [];
      }

      const { tools, executor, ...options } = entry;
      const digest = {
        ...(structuredCloneJsonSafe(options) as Record<string, unknown>),
        ...(tools === undefined ? {} : { tools: Object.keys(tools).filter((tool) => tools[tool] !== undefined).toSorted() }),
        ...(executor === undefined
          ? {}
          : {
              executor: {
                name: executor.name,
                ...(executor.version === undefined ? {} : { version: executor.version }),
                ...(executor.cache === undefined ? {} : { cache: executor.cache }),
                ...(executor.model === undefined ? {} : { model: modelIdentity(executor.model) }),
                ...(executor.judge === undefined ? {} : { judge: modelIdentity(executor.judge) }),
              },
            }),
      };
      return [[name, digest]];
    }),
  );
}

/** `cache` as the digest records it: a mode string as is, an options object with its store reduced to whether it writes. */
function digestCache(cache: NonNullable<ProjectConfig['cache']>): unknown {
  if (typeof cache !== 'object' || cache === null) return cache;
  const { store, ...options } = cache;
  return { ...options, ...(store === undefined ? {} : { store: { writable: store.writable } }) };
}

/**
 * A JSON round trip that drops functions and reduces every AI SDK model
 * instance, at any depth, to its provider/id identity. The digest reads the
 * same whether a model sits in `agents.<name>.model`, in `judge`, or inside
 * a custom executor.
 */
function structuredCloneJsonSafe(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'function') return undefined;
      return isModelInstance(item) ? modelIdentity(item) : item;
    }) ?? 'null',
  );
}
