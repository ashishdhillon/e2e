/** Run orchestration: config, collection, selection, execution, reporting. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { isCiMode, type CliOverrides, type ResolvedTarget } from '../config/project.ts';
import { resolveConfig, type ResolvedRunConfig, type RunCliOverrides } from '../config/resolve-run.ts';
import { collect, collectInMemory, collectSetups, type Collection } from '../collect/collect.ts';
import type { ModuleRegistration } from '../collect/registry.ts';
import {
  consumesSession,
  repeatEach,
  select,
  selectTargets,
  type Selection,
  type SelectionFilters,
  type Shard,
  type TagMode,
  type TestTargetPair,
} from '../collect/select.ts';
import {
  classifyError,
  combineExitCodes,
  ConfigurationError,
  InfrastructureError,
  E2EError,
  errorMessage,
  exitCodeForCategory,
  serializeError,
  type ErrorPhase,
} from '@e2e-dev/core/lib/internal/errors';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { AiTraceCollector, AiTraceRecorder, registerAiTraceRecorder } from '@e2e-dev/core/lib/internal/ai-trace';
import { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { resultId, timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import type { ExploreProgress } from '../explore/progress.ts';
import { statusOf, buildReport, projectSource, type Report1Document, type ReportChanges, type ReportExplore, type ReportFilter, type ReportSystemLoad } from '../report/build.ts';
import { agentStepTable } from '../report/debug-steps.ts';
import { writeTracePages, type TracePages } from '../report/traces.ts';
import { builtinReporter } from '../report/builtin.ts';
import { builtinId } from '../report/builtin-id.ts';
import { bounded, failureLine } from '../report/format.ts';
import { foldLastRun } from '../report/fold.ts';
import { writeJsonReport } from '../report/write.ts';
import { toEventAttempt, toEventResult, type CollectedTestInfo, type RunEventSink, type RunExitCode, type RunStatus, type RunEventFact, type SetupOutcome, type SetupStep } from './events.ts';
import { allocateAppPorts } from './app-ports.ts';
import { cleanupErrorsOf, someSkippedAfterFailure, tracedResultIds, type ResultRecord, type RunError, type SerialGroupRecord } from './records.ts';
import { runUnits, type TargetFailure } from './scheduler.ts';
import { applyLoadWarning, ranUnstable, startSystemLoadMonitor } from './system-load.ts';
import { pauseEvents, type BeforeStep } from './step-hold.ts';
import { hostReporters } from './reporter-host.ts';
import { buildWorkPlans, nonRunResult, orderWorkPlans, plannedSlots, withWorkerCap, type TargetWorkPlan, type TimeLimit, type WorkOrder } from './units.ts';
import { SessionStore } from './sessions.ts';
import { outputLayout } from './output.ts';
import type { RunnerOutput } from './process-output.ts';
import { refuseBun } from './public-ownership.ts';
import { processSecrets, redactProviderKeys, registerProviderKeys, registerStaticSecrets, staticOutputLedger } from '@e2e-dev/core/lib/run/secrecy';
import { warnOfNodeDebug } from './node-debug.ts';
import { nextRerunDir, pruneArtifacts } from './result-paths.ts';
import { failedSkipIds, recordSinceLastRun, type SinceLastRun } from './since-last-run.ts';
import { cachedResults, openResultCache, primeEntry, recordResultCache, withoutCached, type ResultCache } from './result-cache.ts';
import { RUNTIME_READS_SENTINEL } from './runtime-reads.ts';
import { isResultCacheFramework, RESULT_CACHE_FRAMEWORKS, type ResultCacheFramework } from './dependencies/index.ts';
import { carryForward, fileDurationKey, lastFailedIds, readLastRun, readWithReruns, reportArtifactPaths, retainCollectedHistory, type RerunCollection } from './last-run.ts';
import { loadTimings, writeTimings } from './timings.ts';
import { childProcessSpawner } from './worker/handle.ts';
import { copyServiceValues, neededServices, NO_SERVICES, pickServices, startServices, type RunServices } from './services.ts';
import { setSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { RecordingMode } from '../types/project.ts';
import type { BuiltinReporter, E2EConfig, Reporter } from '../run-types.ts';
import { checkAgentTools, modelLabel } from '@e2e-dev/core/lib/config/agent';
import { boundedInt, describeValue, positiveInt, timerMs } from '@e2e-dev/core/lib/config/validate';
import { detectGit, redactGit, type GitInfo } from '../internal/git-info.ts';
import { detectCi, redactCi, type CiInfo } from '../internal/ci.ts';
import { machineInfo, runnerInfo } from '../report/run-context.ts';
import type { AppProcesses } from './managed-process.ts';
import { recordingNotices } from './recording-notices.ts';
import { provisionResources, type TargetAllocation } from './resources.ts';
import { startDeclaredProcesses } from './app-processes.ts';
import { HostReservations } from '@e2e-dev/core/lib/run/reservations';
import { EngineResources, type ProvisionScope } from '@e2e-dev/core/lib/run/provision';
import { changeBase, filterSelection, rankingNotice } from './test-filters.ts';

/** The services one target sees, with a copy of their values for its `env` function and the agent tool check. */
type ServiceView = Pick<RunServices, 'wire' | 'call'> & { readonly values: Readonly<Record<string, unknown>> };

/** Options for holding a run at steps and pauses. */
type RunHold = {
  /**
   * This function is called at every pause, and before every step when
   * `steps` is set. The test waits until the promise it returns is settled.
   *
   * - If it resolves, the test continues.
   * - If it rejects at a pause, the test fails.
   * - If it rejects before a step, the run stops with that error.
   *
   * Pauses wait on every attempt, including setup tests. The test's timeout
   * and the run's time limit don't count the time spent waiting.
   *
   * With `CI` set, the test fails with `PAUSE_UNAVAILABLE` and `ask` isn't called.
   */
  readonly ask: BeforeStep;
  /**
   * Set `steps` to hold every top-level step in `beforeEach` and the test
   * body on the first attempt (`e2e run --step`). Setup tests and retries
   * aren't held.
   */
  readonly steps: boolean;
  /**
   * Set when a person at a terminal answers the holds. Without one, later
   * commands do, each printing the run's output since the one before (`e2e
   * run --step` without a terminal), so stepping refuses the json reporter:
   * its document would land among the steps.
   */
  readonly keyboard?: true;
};

export interface RunOptions {
  cwd?: string | undefined;
  configPath?: string | undefined;
  files?: readonly string[] | undefined;
  tags?: readonly string[] | undefined;
  tagMode?: TagMode | undefined;
  /** Tests carrying any of these tags are left out, whatever else selects them (`--exclude-tag`). */
  excludeTags?: readonly string[] | undefined;
  /**
   * Only tests whose title matches one of the patterns (`--grep`): the
   * describe titles and the test title joined by one space.
   */
  grep?: readonly RegExp[] | undefined;
  /** Tests whose title matches one of the patterns are left out (`--grep-invert`). */
  grepInvert?: readonly RegExp[] | undefined;
  /**
   * Only the tests the previous run did not pass (`--last-failed`), read
   * from the `report.json` this run will overwrite. No report is
   * `NO_LAST_RUN`; a run with nothing failed selects nothing.
   */
  lastFailed?: boolean | undefined;
  /**
   * Evaluates the project's own files afresh for this run, not only the
   * config and the test files: the helpers they import too, one copy shared
   * by the whole run. For a loop that runs again in one process after a
   * save (`--watch`); each such run keeps its copy for the life of the
   * process.
   */
  freshGraph?: boolean | undefined;
  /** One shard of the selection, cut once every other flag applied and before the test filters judge it (`--shard 2/3`). */
  shard?: Shard | undefined;
  /**
   * Runs the configured `filters` on the change since this git ref
   * (`--changed-since`): the files that differ from the merge base of it and
   * HEAD. Without it no filter runs; a ref git cannot measure from is
   * `INVALID_CHANGED_SINCE`.
   */
  changedSince?: string | undefined;
  /**
   * Leaves out every test that has passed against the working tree as it
   * is (`--since-last-run`), read from the `since-last-run.json` this run
   * will overwrite: after any file change every test runs again. No
   * configured filter is called. Not with `changedSince`. A project outside
   * a git repository is `SINCE_LAST_RUN_UNAVAILABLE`.
   */
  sinceLastRun?: boolean | undefined;
  /**
   * Reuses a test's whole passing result while nothing it depends on has
   * changed (`--result-cache nextjs` or `nextjs-build`), apart from the
   * trace cache. Not with `sinceLastRun`, `repeatEach` above 1,
   * `strictCache`, or `updateSnapshots`.
   */
  resultCache?: ResultCacheFramework | undefined;
  /**
   * Says, as one notice per test, why the result cache reuses its pass or
   * runs it: why it is not eligible, what the record lacks, or which files
   * it depends on changed; and why a test that ran is not kept
   * (`--explain`). Only with `resultCache`.
   */
  explain?: boolean | undefined;
  targetIds?: readonly string[] | undefined;
  headed?: boolean | undefined;
  retries?: number | undefined;
  workers?: number | undefined;
  /** Runs the tests of one file in parallel on every target (`--fully-parallel`), over the config's `fullyParallel`. */
  fullyParallel?: boolean | undefined;
  /**
   * The budget of every engine operation (`--action-timeout`), over the
   * config's `actionTimeout`; a call's own `timeout` still wins.
   */
  actionTimeout?: number | undefined;
  /**
   * The default `expect` deadline (`--assertion-timeout`), over the config's
   * `assertionTimeout`; a matcher's own `timeout` still wins.
   */
  assertionTimeout?: number | undefined;
  /**
   * Stops the run once this many tests have failed (`--max-failures`): the
   * tests running end as interrupted, the rest are skipped with cause
   * `failure-limit`, and the exit code is the failures' own.
   */
  maxFailures?: number | undefined;
  /**
   * Stops the run once it has spent this many milliseconds running tests
   * (`--max-duration`), over the config's `maxDuration`: the tests running
   * end as interrupted, the rest are skipped with cause `time-limit`, the
   * run records a `RUN_TIMEOUT` error, and the exit code is 1.
   */
  maxDuration?: number | undefined;
  /**
   * Runs every selected test this many times (`--repeat-each`), each run a
   * result of its own with `repeat` 0 through `n - 1`. Setup tests run once.
   * With the trace cache on, the first run records and the later ones
   * replay; pair it with `noCache` to exercise the model each time.
   */
  repeatEach?: number | undefined;
  reporters?: readonly BuiltinReporter[] | undefined;
  /**
   * The results directory for this run (`--output`), relative to the project
   * root, over the config's `output`: the report, the other reporter files,
   * the AI trace, `artifacts/`, and `sessions/` go under it, and
   * `lastFailed` reads the `report.json` there.
   */
  output?: string | undefined;
  passWithNoTests?: boolean | undefined;
  /** Runs with the trace cache off (`--no-cache`), overriding the config. */
  noCache?: boolean | undefined;
  /**
   * The replay cache directory for this run (`--cache-dir`), relative to the
   * project root, over `E2E_CACHE_DIR` and the config's `cache.dir`.
   */
  cacheDir?: string | undefined;
  /** Every `toHaveScreenshot` passes without comparing (`--ignore-snapshots`), over the config's `ignoreSnapshots`. */
  ignoreSnapshots?: boolean | undefined;
  /** Turns `cache.strict` on (`--strict-cache`): an `agent.act` replays its recording or fails, and never calls a model. */
  strictCache?: boolean | undefined;
  /** Rewrites the stored screenshots `toHaveScreenshot` finds different (`--update-snapshots`). */
  updateSnapshots?: boolean | undefined;
  /**
   * The configured agents unpinned tests run as (`--agent`), instead of
   * `agents.default`. Several names run every such test once per agent.
   */
  agent?: string | readonly string[] | undefined;
  /** Prints aggregated phase timings to stderr after the run. */
  debug?: boolean | undefined;
  /**
   * The timings history file for this run (`--timings`), relative to the
   * project root, over `<output>/timings.json`: read to start the longest
   * files first and rewritten when the run ends. A missing or invalid file
   * is no history, never an error.
   */
  timings?: string | undefined;
  /** Records every model call to `<output>/ai-trace.json` (`--ai-trace`). */
  aiTrace?: boolean | undefined;
  /**
   * Which attempts keep a trace (`--trace [mode]`), over the config's and
   * every target's `trace`; a test's own `trace` still wins.
   */
  trace?: RecordingMode | undefined;
  /**
   * Which attempts record a video (`--video [mode]`), on the same terms as
   * `trace`. Applies to the targets whose engine can record video; the run
   * names the others in a notice.
   */
  video?: RecordingMode | undefined;
  /**
   * A config value instead of a discovered file, for the test harness. May
   * hold live values (executors, engine handles, model instances, cache
   * stores, secret providers), which cannot cross a process boundary, so the
   * run executes in-process on one worker.
   */
  rawConfig?: E2EConfig | undefined;
  /**
   * Tests registered in memory instead of discovered from files: one virtual
   * file name and the registration its module would have produced. This is
   * how `e2e explore` runs its goal as a test without a test file. Test
   * bodies are closures, which cannot cross a process boundary, so the run
   * executes in-process on one worker, exactly like a `rawConfig` run.
   */
  tests?: InMemoryTests | undefined;
  /** The environment the run resolves against, instead of `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Suppresses the list reporter. */
  quiet?: boolean | undefined;
  /** Cancellation: the running test ends, its teardown runs, the run finishes as `interrupted`. */
  interruptSignal?: AbortSignal | undefined;
  /**
   * Forced cancellation: every worker disposes its engine at once instead
   * of finishing its test, and is killed after the cleanup budget. Counts as
   * an interrupt on its own. The runner never handles process signals itself;
   * the CLI's Ctrl-C ladder (`cli/signals.ts`) feeds these two.
   */
  forceSignal?: AbortSignal | undefined;
  /**
   * Set `hold` to wait at held steps and pauses. Without it, a pause returns
   * right away.
   */
  hold?: RunHold | undefined;
  /** A second sink on the run's event spine, beside the list reporter. */
  onEvent?: RunEventSink | undefined;
  /** Budget for each reporter's `onRunFinished`, in ms. Only the test harness sets it; there is no flag. */
  reporterTimeout?: number | undefined;
  /** Budget for each test filter's call, in ms; 5 minutes unless set. Only the test harness sets it; there is no flag. */
  filterTimeout?: number | undefined;
  /**
   * The process's stdout and stderr, when the caller claimed them (the CLI):
   * what user code in this process prints is held while the config loads
   * and shown through the list reporter while the run reports, and the list
   * reporter writes to the terminal past it.
   */
  processOutput?: RunnerOutput | undefined;
}

/**
 * A registration supplied in memory, under the virtual file name the report
 * shows for it. When one of its tests consumes a session, the config's test
 * files are collected too, none of them selected, so the setup test that
 * produces the session runs first, exactly as it would for `e2e run`.
 */
export interface InMemoryTests {
  readonly file: string;
  readonly registration: ModuleRegistration;
  /**
   * The agents the in-memory tests run as, in place of the config's: the
   * explorer. Setup tests they need run as the config's own agents, with the
   * config's cache and retries; the in-memory tests run with the trace cache off.
   */
  readonly agents?: ResolvedRunConfig['agents'] | undefined;
  /**
   * The exploration behind `e2e explore`: its progress becomes `explore` run
   * events, and its record is read once the run is over, as `run.explore`.
   */
  readonly explore?: InMemoryExplore | undefined;
  /**
   * Notices decided before the run started, such as the target an
   * exploration chose: the run emits them as `run` notices once it has
   * started, for a caller with no terminal of its own to print them on.
   */
  readonly notices?: readonly string[] | undefined;
}

/** What the runner needs from an exploration: its moments as they happen, and its record at the end. */
export interface InMemoryExplore {
  snapshot(): ReportExplore;
  subscribe(listener: (progress: ExploreProgress) => void): void;
}

/** How long a reporter's `onRunFinished` may take before the run stops waiting for it. */
const REPORTER_TIMEOUT_MS = 60_000;

/**
 * What `list` selects on. `config` is a path or a config value (omit it to
 * discover `e2e.config.ts`); `targets` are target names. The rest are the
 * selection flags `run` takes, under the same names.
 */
export interface ListOptions
  extends Pick<
    RunOptions,
    | 'cwd'
    | 'files'
    | 'tags'
    | 'tagMode'
    | 'excludeTags'
    | 'grep'
    | 'grepInvert'
    | 'lastFailed'
    | 'shard'
    | 'changedSince'
    | 'sinceLastRun'
    | 'passWithNoTests'
    | 'output'
    | 'env'
  >
{
  /**
   * A config file path, or a config value in place of a discovered file.
   * Omit it to discover `e2e.config.ts` from `cwd`.
   */
  config?: string | E2EConfig | undefined;
  /** Target names (`--target`). An unknown name is `UNKNOWN_TARGET`. */
  targets?: readonly string[] | undefined;
}

/**
 * One test, target, and agent the selection produced, filtered pairs
 * included. `id` is the result id `report.json` stores for repeat 0.
 * `source`, `session`, and `serialId` are present and `undefined` when the
 * test has none; `reason` is omitted unless the pair is skipped or filtered.
 */
export interface ListedPair {
  readonly id: string;
  readonly file: string;
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly kind: 'test' | 'setup';
  /** The tags the test declares; `[]` when none. */
  readonly tags: readonly string[];
  /** The declaration, project-relative. `undefined` when the test recorded none. */
  readonly source: { readonly file: string; readonly line: number; readonly column: number } | undefined;
  /** The session the test consumes, from the test or its describe chain. */
  readonly session: string | undefined;
  /** Session names a setup produces; `[]` on an ordinary test. */
  readonly sessions: readonly string[];
  /** Set when the test belongs to a serial group. */
  readonly serialId: string | undefined;
  readonly target: string;
  /** The configured agent this pair runs as. */
  readonly agent: string;
  readonly disposition: 'run' | 'skip' | 'filtered';
  /** Why the pair is skipped or filtered; omitted when it runs. */
  readonly reason?: string;
  /** The name of the test filter that left the pair out; omitted otherwise. */
  readonly filter?: string;
}

/** The selection `list` returns. */
export interface ListResult {
  /** One pair per test, target, and agent, in selection order, filtered pairs included. */
  readonly pairs: readonly ListedPair[];
  /** Positional arguments, as written, that selected no discovered file. */
  readonly unmatched: readonly string[];
  /** Selected target names, in config order. */
  readonly targets: readonly string[];
}

/**
 * Collects and selects like `e2e list` and stops there: no app process, no
 * engine prepare, no worker. Every pair is returned, filtered ones included,
 * in selection order, one per test, target, and agent; repeats are not
 * expanded. `unmatched` is the positional arguments that selected no file,
 * `targets` the selected target names in config order. An empty selection
 * throws `NO_TESTS` unless `passWithNoTests`. Config, collection, and
 * selection failures throw the same classified error `run` records; the
 * public `list` on `e2e/runner` redacts it and drops its cause. Each
 * call imports the test files again, so a later call sees an edit. With
 * `changedSince`, the configured test filters then judge the selection,
 * which may call a model; with `sinceLastRun`, the tests that passed
 * against the working tree as it is are left out: a pair one left out is `filtered`, with its
 * `filter` and `reason`, and a selection they leave empty resolves.
 */
export async function list(options: ListOptions = {}): Promise<ListResult> {
  refuseBun();
  return listSelection(options, () => undefined);
}

/**
 * `list`, handing each line about the test filters, what they judge and
 * what each decided, to `notice`: what `e2e list` prints on stderr. With
 * `processOutput`, what the config prints while it loads is held until its
 * secrets are known, as `run` does, since the filters run in this process.
 */
export async function listSelection(options: ListOptions, notice: (message: string) => void, processOutput?: RunnerOutput): Promise<ListResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  // As `run` does: a key only this environment holds is redacted from a failure that quotes it.
  registerProviderKeys(env);
  const runOptions = toSelectionRunOptions(options);
  const loadConfig = async (): Promise<ResolvedRunConfig> => {
    const loaded = await loadRunConfig(runOptions, cwd, env, runOptions.output === undefined ? {} : { output: runOptions.output });
    registerStaticSecrets(loaded.allSecrets);
    return loaded;
  };
  const config = await (processOutput === undefined ? loadConfig() : processOutput.withholdDuring(loadConfig));
  const collection = await collect(config, runOptions.files);
  const inputs = await selectionInputs(runOptions, config);
  const first = select(collection, config, inputs.filters, runOptions.passWithNoTests !== undefined ? { passWithNoTests: runOptions.passWithNoTests } : {});
  // With `sinceLastRun`, `list` reads the last run's record and writes none: only a run settles a test.
  const since = changeBase(runOptions);
  const selection =
    since === undefined ? first : (await filterSelection(first, { config, collection, selectionFilters: inputs.filters, since, signal: new AbortController().signal, notice })).selection;
  return {
    pairs: selection.pairs.map((pair) => toListedPair(config.projectRoot, pair)),
    unmatched: collection.unmatchedPositionals,
    targets: selection.perTarget.map((entry) => entry.target.name),
  };
}

export interface RunOutcome {
  exitCode: RunExitCode;
  /** The same status `report.run.status` and the `run-finished` event carry. */
  status: RunStatus;
  report: Report1Document;
  reportPath: string | undefined;
  /** Where the AI trace was written; undefined unless `aiTrace` was requested. */
  aiTracePath: string | undefined;
  results: readonly ResultRecord[];
  /** The config the run resolved; undefined when it failed to load. */
  config: ResolvedRunConfig | undefined;
}

/**
 * Added to the cleanup budget before a force-terminated worker is killed: its
 * own disposal is bounded by that budget, and the margin lets a worker that
 * used all of it still report and exit before the kill lands.
 */
const FORCE_KILL_MARGIN_MS = 1_000;

/** Executes one complete run and returns the outcome without exiting. */
export async function run(options: RunOptions = {}): Promise<RunOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  // The workers start with this environment, so a key only it holds is redacted here too, before the config loads.
  registerProviderKeys(env);
  warnOfNodeDebug();
  const runId = uuidv7();
  /** The fresh module graph this run's config and test files load in, when `freshGraph` asks for one. */
  const graph = options.freshGraph === true ? `run-${runId}` : undefined;
  /**
   * When the run began executing: taken again right before `collected`, once
   * collection and provisioning are done, so a first-run download is never
   * part of the reported span. A run that fails before then keeps its launch
   * time, and the span is the time it took to fail.
   */
  let startedAt = timestamp();
  let heldMs = 0;
  let systemLoad: ReportSystemLoad | undefined;
  const debug = new DebugTrace(options.debug === true);
  const aiTrace = options.aiTrace === true ? new AiTraceCollector() : undefined;
  /** The in-process recorder; child-process workers own their own. */
  let aiTraceRecorder: AiTraceRecorder | undefined;
  const interruptController = new AbortController();
  const externalInterruptController = new AbortController();
  const forceController = new AbortController();
  const runErrors: RunError[] = [];
  const results: ResultRecord[] = [];
  const serialGroups: SerialGroupRecord[] = [];
  /** The app commands the targets declare, once started. */
  let processes: AppProcesses | undefined;
  /** The config's services, once started. */
  let services: RunServices = NO_SERVICES;
  let sessionStore: SessionStore | undefined;
  const engines = new EngineResources();
  const allocations = new Map<string, TargetAllocation>();
  const notice = (target: string, message: string): void => emit({ type: 'notice', target, message });

  // Hoisted: workers re-resolve the same project config and need these
  // overrides, or a flag would apply in the runner and be dropped in every
  // worker. `--reporter` is the runner's alone, so it joins only `runCli`.
  const cli: CliOverrides = {};
  if (options.retries !== undefined) cli.retries = options.retries;
  if (options.workers !== undefined) cli.workers = options.workers;
  if (options.fullyParallel !== undefined) cli.fullyParallel = options.fullyParallel;
  if (options.actionTimeout !== undefined) cli.actionTimeout = options.actionTimeout;
  if (options.assertionTimeout !== undefined) cli.assertionTimeout = options.assertionTimeout;
  if (options.ignoreSnapshots === true) cli.ignoreSnapshots = true;
  if (options.noCache === true) cli.cache = 'off';
  if (options.strictCache === true) cli.cacheStrict = true;
  if (options.updateSnapshots === true) cli.updateSnapshots = true;
  if (options.output !== undefined) cli.output = options.output;
  if (options.cacheDir !== undefined) cli.cacheDir = options.cacheDir;
  if (options.trace !== undefined) cli.trace = options.trace;
  if (options.video !== undefined) cli.video = options.video;
  if (options.agent !== undefined) cli.agents = typeof options.agent === 'string' ? [options.agent] : options.agent;
  const runCli: RunCliOverrides = options.reporters === undefined ? cli : { ...cli, reporters: options.reporters };

  // Config resolves before anything is emitted, and its failure is kept rather
  // than thrown: the reporter set is config truth (CLI overrides merge during
  // resolution), so the emitter below is built exactly once from the set
  // actually in force. When config itself failed, the CLI's own value is the
  // best available, and the failure still renders through it.
  //
  // Free ports for URLs declared with port 0 are chosen here, once: workers
  // re-resolve the config and get the assignments in their bootstrap.
  //
  // The config's secrets are known to the process before what its top-level
  // code printed is released, so that output is redacted like any other.
  const processOutput = options.processOutput;
  // What the runner prints itself goes to stderr: stdout is never the
  // runner's, so it holds only what a reporter prints there. A quiet run is
  // embedded in a program that owns both streams, so output keeps its own.
  if (options.quiet !== true) processOutput?.leaveStdout();
  /** The json reporter's document is alone on stdout, in an embedded run too. */
  const reserveStdoutFor = (reporters: readonly Reporter[]): void => {
    if (reporters.some((reporter) => builtinId(reporter) === 'json')) processOutput?.reserveStdout();
  };
  let gitPending: Promise<GitInfo | undefined> | undefined;
  const loadConfig = async (): Promise<ResolvedRunConfig> => {
    const config = await loadRunConfig(options, cwd, env, runCli, graph);
    // Start after config evaluation finishes (in case the config modifies tracked files),
    // overlapping with port allocation, CI detection, and reporter setup.
    gitPending = detectGit(config.projectRoot, env);
    // Before what the config printed while it loaded is released.
    reserveStdoutFor(config.reporters);
    registerStaticSecrets(config.allSecrets);
    return allocateAppPorts(config);
  };
  const loaded = await debug
    .time('config.load', () => (processOutput === undefined ? loadConfig() : processOutput.withholdDuring(loadConfig)))
    .then(
      (config) => ({ config, error: undefined }),
      (cause: unknown) => ({ config: undefined, error: classifyError(cause) }),
    );

  // Every reporter, built-in or configured, is one `Reporter` on one spine,
  // and the runner treats them alike: each gets the hooks it has. A config
  // failure still leaves the built-ins the CLI asked for, so the failure
  // renders through them. A quiet run, embedded in another program, runs no
  // interactive reporter: none that shows the run on the terminal, as
  // `list`, `dot`, and `line` do.
  // The fallback runs a repeated id once, as config resolution does, and
  // the first of `list`, `dot`, and `line`, which it would reject together.
  const fallbackIds = [...new Set(options.reporters ?? ['list' as const])];
  const configured =
    loaded.config?.reporters ??
    fallbackIds
      .map((id) => builtinReporter(id, fallbackIds.includes('json') ? 'stderr' : 'stdout'))
      .filter((reporter, index, all) => reporter.interactive !== true || all.findIndex((other) => other.interactive === true) === index);
  const activeReporters = configured.filter((reporter) => options.quiet !== true || reporter.interactive !== true);
  reserveStdoutFor(activeReporters);
  const host = hostReporters(activeReporters, {
    processOutput,
    quiet: options.quiet === true,
    redact: redactStaticSecrets(loaded.config?.allSecrets),
    onEvent: options.onEvent,
    timeoutMs: options.reporterTimeout ?? REPORTER_TIMEOUT_MS,
    force: forceController.signal,
  });
  const { emit } = host;
  // `--explain` is for whoever reads the run: a notice, which an
  // interactive reporter prints and `onEvent` gets, and stderr without such
  // a reporter, so a document on stdout, such as the json reporter's, stays
  // whole. The line names project files and test titles, so it is redacted.
  const redactExplanation = redactStaticSecrets(loaded.config?.allSecrets);
  const explainCache = options.explain === true && options.resultCache !== undefined
    ? (line: string): void => {
        const text = bounded(redactExplanation(line));
        notice('run', text);
        if (host.showsRun() || options.quiet === true) return;
        // Printed straight to stderr, not through `processOutput.showThrough`, so the line is no `output` event as well.
        if (processOutput === undefined) process.stderr.write(`${text}\n`);
        else processOutput.print('stderr', `${text}\n`);
      }
    : undefined;
  // Until the run is over, what user code prints in this process is an
  // `output` event like a test's, with no target.
  processOutput?.showThrough({
    show: (stream, text) => emit({ type: 'output', stream, text }),
    showHanded: (stream, text) => emit({ type: 'output', stream, text }, 'viewers'),
    end: () => undefined,
  });
  /** Each collected test's title path by its id, once the run has collected. */
  const titlePaths = new Map<string, readonly string[]>();
  const pauses = pauseEvents(emit, (testId) => titlePaths.get(testId));

  /** Records one run-level error once: into the report and onto the stream. */
  const recordRunError = (runError: RunError): void => {
    runErrors.push(runError);
    emit({ type: 'run-error', error: runError.error });
  };

  /** Records a failure of the run itself, outside any test. */
  const recordFailure = (cause: unknown, phase?: ErrorPhase): void => {
    recordRunError({ error: serializeError(classifyError(cause), phase === undefined ? {} : { phase }) });
  };

  /** Records one result: into the report and onto the stream. */
  const recordResult = (result: ResultRecord): void => {
    results.push(result);
    pauses.testEnded({ testId: result.test.id, agent: result.agent, repeat: result.repeat, target: result.target.name });
    emit({ type: 'test-finished', result: toEventResult(result) });
  };

  /**
   * A worker's run-level configuration failure stops the run through the
   * interrupt signal, recorded once: workers that meet the same failure in
   * parallel report the one already on the way out. The work it cuts short is
   * interrupted, but the run is not: its exit code is the error's, not 130.
   */
  let runAborted = false;
  const abortRun = (runError: RunError): void => {
    if (runAborted) return;
    runAborted = true;
    recordRunError(runError);
    interruptController.abort();
  };

  /**
   * The failure or time limit was reached: the scheduler has stopped
   * dispatching and interrupted its workers on its own. What it cut short is
   * interrupted, but the run is not: the exit code is the failures' or
   * `RUN_TIMEOUT`'s, never 130.
   */
  let stoppedEarly = false;
  let appExitTargets: ReadonlySet<string> = new Set();
  const stopEarly = (failures: number, limit: number): void => {
    stoppedEarly = true;
    emit({ type: 'run-stopped', failures, limit });
  };

  /**
   * The exit code is a fold over run state — every result and serial group, every run error,
   * the interrupt — never threaded through by hand. A run error recorded
   * anywhere, including during teardown or the report write, reaches the exit
   * code the same way.
   */
  const currentExitCode = (): RunExitCode =>
    combineExitCodes(
      [
        ...verdictExitCodes(results, serialGroups, appExitTargets),
        ...(loaded.config?.failOnSkippedFailure === true && someSkippedAfterFailure(results, serialGroups) ? [1] : []),
        ...runErrors.map((runError) => exitCodeForCategory(runError.error.category)),
        ...(interruptController.signal.aborted ? [130] : []),
      ].filter((code) => code !== 130 || !(runAborted || stoppedEarly)),
    );

  // The checkout is detected once the config names the project root, so a
  // report written before that (a config failure) has none. The CI run needs
  // only the environment, so even that report names it. Both carry text a
  // person wrote, so both are redacted like the rest of what the run writes.
  let git: GitInfo | undefined;
  const ci: CiInfo | undefined = redactCi(await detectCi(env), redactStaticSecrets(loaded.config?.allSecrets));
  // The report `--last-failed` selected from, once collection has read it;
  // reporters get it beside this run's report to fold the rerun into it, and
  // this run's report carries what it owed that this run left out.
  let lastRun: Report1Document | undefined;
  // The runs before this rerun folded into one: `report-with-reruns.json` when
  // the last run was a rerun that wrote it, else the last run's report. The
  // reporters fold this run into it, and it names the evidence to keep.
  let lastRuns: Report1Document | undefined;
  // The ids of every test collection found, a setup no selected test needed
  // among them, and the files it could not collect: what a rerun can still
  // carry when the report lists no row.
  let rerunCollection: RerunCollection = { testIds: new Set(), uncollectedFiles: new Set() };
  // What `--since-last-run` measured, once it selected: the
  // run's results then settle the record the next such run measures from.
  let sinceLastRun: SinceLastRun | undefined;
  // The result cache as the run opened it, once it selected: the run's
  // results then settle the record the next such run reuses from.
  let resultCache: ResultCache | undefined;
  // The private directory the app commands of a run with the result cache
  // note the project files they use into, outside the project.
  let appReads: string | undefined;
  // What each test filter decided, once they ran, and the change they judged.
  let filterReport: readonly ReportFilter[] = [];
  let changesReport: ReportChanges | undefined;
  // The results of the pairs that never run (skipped, filtered by a flag, or
  // left out by a filter), from selection until the scheduler starts and
  // records them with the rest. A run that stops in between records them
  // once it has stopped, so the report, the events, and the outcome still
  // show every test the selection held.
  let pendingNonRun: readonly ResultRecord[] = [];
  // The pairs the filters left selected, once they decided: what says which
  // setup saves the session a test starts from, for the `--since-last-run`
  // record.
  let selectedPairs: readonly TestTargetPair[] = [];
  const buildRunReport = (exitCode: RunExitCode): Report1Document => {
    const document = buildReport({
      runId,
      config: loaded.config,
      git,
      ci,
      startedAt,
      heldMs,
      status: statusOf(exitCode),
      exitCode,
      results,
      serialGroups,
      runErrors,
      changes: changesReport,
      filters: filterReport,
      explore: options.tests?.explore?.snapshot(),
      // Only a shard the config load validated is recorded.
      shard: loaded.config === undefined ? undefined : options.shard,
      systemLoad,
    });
    const carried = lastRun === undefined ? undefined : carryForward(lastRun, document, rerunCollection);
    return carried === undefined ? document : { ...document, run: { ...document.run, carried } };
  };

  /**
   * Writes the canonical report and returns its path only once the file
   * exists: a host must never be handed a path to a report that was not
   * written. A lost canonical report is an infrastructure run error, not a
   * footnote: recorded like any other, it reaches the exit code, and the
   * returned in-memory document becomes the only complete record. The file
   * is not retried — the destination just failed.
   */
  const writeCanonicalReport = async (config: ResolvedRunConfig, document: Report1Document): Promise<string | undefined> => {
    const target = outputLayout(config.output).report;
    try {
      await writeJsonReport(target, document);
      return target;
    } catch (cause) {
      recordFailure(
        new E2EError(
          'infrastructure',
          'REPORT_WRITE_FAILED',
          `the canonical report could not be written: ${errorMessage(cause)}`,
          { cause },
        ),
        'report',
      );
      return undefined;
    }
  };


  /** The timings file: `--timings` against the project root, else the one in the output directory. */
  const timingsPath = (config: ResolvedRunConfig): string =>
    options.timings === undefined ? outputLayout(config.output).timings : path.resolve(config.projectRoot, options.timings);

  /**
   * Folds the run's file durations into the timings history. Advisory like
   * the history itself: a write that fails is a line on stderr, never a run
   * error.
   */
  const writeTimingsHistory = async (config: ResolvedRunConfig, document: Report1Document, history: ReadonlyMap<string, number>): Promise<void> => {
    try {
      await writeTimings(document, {
        timingsPath: timingsPath(config),
        history,
        projectRoot: config.projectRoot,
        targets: new Set(config.targets.map((target) => target.name)),
      });
    } catch (cause) {
      process.stderr.write(`e2e: the timings history could not be written: ${errorMessage(cause)}\n`);
    }
  };

  /**
   * Writes the AI trace next to the report, on the same terms: the path is
   * returned only once the file exists, and a lost trace is a recorded run
   * error. The in-process recorder is drained here; child-process workers
   * already shipped theirs over the worker channel.
   */
  const writeAiTrace = async (config: ResolvedRunConfig): Promise<string | undefined> => {
    if (aiTrace === undefined) return undefined;
    if (aiTraceRecorder !== undefined) {
      aiTrace.merge(aiTraceRecorder.drain({ all: true }));
      aiTraceRecorder.dispose();
      aiTraceRecorder = undefined;
    }
    const target = outputLayout(config.output).aiTrace;
    try {
      await writeJsonReport(target, aiTrace.document());
      return target;
    } catch (cause) {
      recordFailure(
        new E2EError(
          'infrastructure',
          'REPORT_WRITE_FAILED',
          `the AI trace could not be written: ${errorMessage(cause)}`,
          { cause },
        ),
        'report',
      );
      return undefined;
    }
  };

  /**
   * Writes the whole run beside a `--last-failed` rerun's report: this run
   * folded into the runs before it, so a reader of the output directory
   * alone (a merge of shard outputs, a later reporter) sees the first
   * run's passes the rerun left out. A run that is not a rerun removes the
   * file, which would otherwise describe a run its report no longer is.
   * Like the trace pages it adds nothing the reports lack, so a failure is
   * a line on stderr.
   */
  const writeWithReruns = async (config: ResolvedRunConfig, document: Report1Document): Promise<void> => {
    const target = outputLayout(config.output).withReruns;
    try {
      if (lastRuns === undefined) await rm(target, { force: true });
      else await writeJsonReport(target, foldLastRun(document, lastRuns));
    } catch (cause) {
      process.stderr.write(`e2e: ${path.basename(target)} could not be written: ${errorMessage(cause)}\n`);
    }
  };

  /**
   * Writes the trace pages beside the report. Like `junit.xml` and
   * `summary.md`, they read the report and add to it nothing it lacks, so a
   * page that could not be written is a line on stderr, never a run error
   * that would disagree with the report already on disk.
   */
  const writeTraces = async (config: ResolvedRunConfig, document: Report1Document): Promise<TracePages> => {
    try {
      return await writeTracePages(document, tracedResultIds(results, serialGroups), {
        projectRoot: config.projectRoot,
        resultsRoot: outputLayout(config.output).results,
        cacheDir: config.cache.store === undefined ? config.cache.dir : undefined,
      });
    } catch (cause) {
      process.stderr.write(`e2e: the trace pages could not be written: ${errorMessage(cause)}\n`);
      return new Map();
    }
  };

  /** Read the previous report, if needed, before either write can replace it. */
  const writeReports = async (config: ResolvedRunConfig, document: Report1Document): Promise<string | undefined> => {
    const report = outputLayout(config.output).report;
    const timings = timingsPath(config);
    const history = await loadTimings(timings, report);
    if (timings !== report) await writeTimingsHistory(config, document, history);
    const reportPath = await writeCanonicalReport(config, document);
    if (reportPath !== undefined) await writeWithReruns(config, document);
    return reportPath;
  };

  /**
   * Whether the run got as far as its tests. Only such a run writes into the
   * output directory: one that stopped before leaves the previous run's
   * report, AI trace, and artifacts where they are.
   */
  let testsStarted = false;

  const finish = async (): Promise<RunOutcome> => {
    const written = testsStarted ? loaded.config : undefined;
    const aiTracePath = written === undefined ? undefined : await writeAiTrace(written);
    // One document: what is written is what the reporters and the outcome
    // see, so a reporter uploading `report` ships the file byte for byte.
    // Only a failed write, itself a run error, forces a rebuild that records it.
    const document = buildRunReport(currentExitCode());
    const recorded = runErrors.length;
    const [reportPath, traces] = written === undefined
      ? [undefined, new Map<string, string>()] as const
      : await Promise.all([writeReports(written, document), writeTraces(written, document)]);
    const exitCode = currentExitCode();
    const report = runErrors.length === recorded ? document : buildRunReport(exitCode);
    // Whether or not a test started: a run the filters left empty has still
    // judged the change, and one that stopped before its tests owes them a
    // run. From the final report, so a write that just failed counts.
    if (loaded.config !== undefined) {
      const failedSkips = loaded.config.failOnSkippedFailure ? failedSkipIds(results, serialGroups) : new Set<string>();
      await recordSinceLastRun(outputLayout(loaded.config.output).sinceLastRun, sinceLastRun, report, rerunCollection.testIds, { pairs: selectedPairs, failedSkips });
      if (testsStarted) await recordResultCache(outputLayout(loaded.config.output).resultCache, resultCache, results, report, rerunCollection.testIds, { pairs: selectedPairs, failedSkips }, appReads, explainCache);
    }
    // Read back from the report rather than recomputed: the report derives
    // `blocked` from the results, and the outcome and the event must agree
    // with the file a host reads afterwards.
    const status = report.run.status;
    setSecretRegistry(undefined);
    pauses.end();
    emit({
      type: 'run-finished',
      status,
      exitCode,
      durationMs: report.run.durationMs,
      ...(reportPath === undefined ? {} : { reportPath }),
      ...(aiTracePath === undefined ? {} : { aiTracePath }),
      ...(traces.size === 0 ? {} : { traces: Object.fromEntries(traces) }),
      ...(systemLoad === undefined ? {} : { systemLoad }),
    });
    // The reporters showing the run have printed their summary; a line
    // another reporter left unfinished on `run-finished` reaches them too.
    processOutput?.showThrough(undefined);
    // An interactive reporter prints run errors, and a run that stopped
    // before its tests writes no file to read them in, so otherwise they go
    // to stderr.
    if (!host.showsRun() && options.quiet !== true) {
      for (const error of report.run.errors) process.stderr.write(failureLine(error));
    }
    if (debug.enabled) {
      process.stderr.write(debug.summary());
      process.stderr.write(agentStepTable(results, serialGroups));
      // The report is for scripts, so the summary leaves it out; a reader after the raw record finds it here.
      if (written !== undefined && reportPath !== undefined) process.stderr.write(`[e2e debug] report ${path.relative(written.projectRoot, reportPath) || reportPath}\n`);
    }
    // The reporters finish last, after everything the terminal shows, so
    // nothing reading it waits on a slow one; the rows they resolve with
    // print under the summary. A config that never loaded still has the
    // built-in reporters, resolved against the working directory.
    const outputDir = loaded.config?.output ?? path.resolve(cwd, options.output ?? '.e2e');
    await host.finish({
      report,
      status,
      exitCode,
      projectRoot: loaded.config?.projectRoot ?? cwd,
      reportPath,
      outputDir,
      artifactsRoot: outputLayout(outputDir).results,
      aiTracePath,
      traces,
      ...(lastRuns === undefined ? {} : { lastRun: lastRuns }),
      redact: redactStaticSecrets(loaded.config?.allSecrets),
    });
    return { exitCode, status, report, reportPath, aiTracePath, results, config: loaded.config };
  };

  if (loaded.config === undefined) {
    recordFailure(loaded.error, 'config');
    return finish();
  }
  if (options.hold?.steps === true && options.hold.keyboard !== true && activeReporters.some((reporter) => builtinId(reporter) === 'json')) {
    recordFailure(
      new ConfigurationError('INVALID_CONFIG', '--step cannot run with the reporter "json" without a terminal: the commands that step the run would print the report among the steps'),
      'config',
    );
    return finish();
  }
  const config = loaded.config;
  git = redactGit(await (gitPending ?? detectGit(config.projectRoot, env)), redactStaticSecrets(config.allSecrets));

  setSecretRegistry(config);
  // Several run agents have no one model to name; each step names its own.
  // The judge is named only when it is a model of its own.
  const runAgent = config.agentNames.length === 1 ? config.agent : undefined;
  const runJudge = runAgent?.judge?.model === runAgent?.model?.model ? undefined : runAgent?.judge;
  // Settled once, before the header: the header names what --target
  // selected, and an unknown --target fails the run once it begins.
  const selected = selectRunTargets(config.targets, options.targetIds);
  emit({
    type: 'run-started',
    runId,
    projectId: config.projectId,
    projectRoot: config.projectRoot,
    artifactsRoot: outputLayout(config.output).results,
    runner: runnerInfo(),
    environment: machineInfo(),
    ...(git === undefined ? {} : { git }),
    ...(ci === undefined ? {} : { ci }),
    ...(options.shard === undefined ? {} : { shard: { index: options.shard.index, total: options.shard.total } }),
    targets: (selected.targets ?? config.targets).map((target) => target.name),
    ...(config.agentNames.length === 1 && config.agentNames[0] === 'default' ? {} : { agents: config.agentNames }),
    // Redacted for every subscriber: a key given as a model id would otherwise head the terminal output.
    // This config's secrets and the provider keys known now: not the process ledger, which keeps an earlier run's secrets.
    ...(runAgent?.model === undefined ? {} : { model: staticOutputLedger(config.allSecrets).redact(modelLabel(runAgent.model)) }),
    ...(runJudge === undefined ? {} : { judge: staticOutputLedger(config.allSecrets).redact(modelLabel(runJudge)) }),
    ...(options.hold?.steps === true ? { stepping: true } : {}),
  });

  const executeRun = async (): Promise<void> => {
    const interrupted = interruptController.signal;
    // A run cancelled before it began collects nothing: the interrupt alone
    // decides the outcome.
    if (interrupted.aborted) return;

    // An unknown --target is a collection failure, before anything is
    // collected, downloaded, or started.
    if ('error' in selected) {
      recordFailure(selected.error, 'collection');
      return;
    }
    const { targets } = selected;

    /**
     * Narrates and times one setup step on the event spine, its `finished`
     * carrying the outcome `outcomeOf` reads off the result. A step that
     * throws ends as a run error, and a step the interrupt cut short reports
     * nothing more; either way no `finished` follows.
     */
    const setupStep = async <T>(step: SetupStep, work: () => Promise<T>, outcomeOf: (result: T) => SetupOutcome | undefined = () => undefined): Promise<T> => {
      emit({ type: 'setup', step, state: 'started' });
      const startedMs = Date.now();
      const result = await work();
      const outcome = outcomeOf(result);
      if (!interrupted.aborted) emit({ type: 'setup', step, state: 'finished', durationMs: Date.now() - startedMs, ...(outcome === undefined ? {} : { outcome }) });
      return result;
    };

    // Collection comes first and starts no process: a collection failure or
    // NO_TESTS is reported before any dev server boots or browser downloads.
    let planned: { collection: Collection; filters: SelectionFilters; selection: Selection };
    try {
      planned = await setupStep({ kind: 'collect' }, () =>
        debug.time('collect', async () => {
          const collection =
            options.tests === undefined
              ? await collect(config, options.files, graph)
              : collectInMemory(
                  config.projectRoot,
                  options.tests.file,
                  options.tests.registration,
                  consumesSession(options.tests.registration) ? await collectSetups(config) : undefined,
                );
          const inputs = await selectionInputs(options, config);
          lastRun = inputs.lastRun;
          rerunCollection = {
            testIds: new Set(collection.tests.map((test) => test.id)),
            uncollectedFiles: new Set(collection.uncollected.map((skipped) => skipped.file)),
          };
          if (lastRun !== undefined) {
            const history = (await readWithReruns(outputLayout(config.output).withReruns, lastRun)) ?? lastRun;
            lastRuns = retainCollectedHistory(history, rerunCollection);
          }
          const flags = options.passWithNoTests !== undefined ? { passWithNoTests: options.passWithNoTests } : {};
          // Pass 1, what any test filter judges. The run's own flag still
          // decides an empty one, so a mistyped --tag fails before any
          // filter calls a model.
          return { collection, filters: inputs.filters, selection: select(collection, config, inputs.filters, flags) };
        }),
      );
    } catch (cause) {
      recordFailure(cause, 'collection');
      return;
    }
    const { collection } = planned;
    let selection = planned.selection;
    if (!interrupted.aborted) {
      for (const skipped of collection.uncollected) {
        const why = options.tests === undefined ? 'which no positional selected' : 'collected only for its setup tests';
        notice('collect', `skipped ${skipped.file}, ${why} and which failed to collect: ${skipped.reason}`);
      }
    }

    // The filters decide before any engine prepares or app starts, so a run
    // they leave empty boots nothing. An interrupt records nothing: the run
    // ends interrupted, like one cut short in `provision`.
    let relevance: ReadonlyMap<string, number> = new Map();
    const since = changeBase(options);
    if (since !== undefined) {
      try {
        const filtered = await filterSelection(selection, {
          config,
          collection,
          selectionFilters: planned.filters,
          since,
          signal: interrupted,
          notice: (message) => notice('filter', message),
          step: (name, work) => setupStep({ kind: 'filter', name }, () => debug.time('filter', work), (call) => (call.outcome === 'answered' ? undefined : call.outcome)),
          timeoutMs: options.filterTimeout,
        });
        selection = filtered.selection;
        relevance = filtered.relevance;
        filterReport = filtered.records;
        changesReport = filtered.changes;
        sinceLastRun = filtered.sinceLastRun;
        const ranking = rankingNotice(selection, relevance);
        if (ranking !== undefined) notice('filter', ranking);
      } catch (cause) {
        if (!interrupted.aborted) recordFailure(cause, 'filter');
        return;
      }
    }
    selection = repeatEach(selection, options.repeatEach ?? 1);
    selectedPairs = selection.pairs;
    pendingNonRun = selection.pairs.filter((pair) => pair.test.kind !== 'setup' && pair.disposition !== 'run').map(nonRunResult);

    // Before any engine prepares or app starts, so a run whose every test
    // the cache reuses boots nothing. The analysis reads the files as they
    // are now, which is what a pass of this run is fingerprinted against.
    // A cache that cannot open is a notice, and every test runs; with
    // `--explain` it is said where the explanations are.
    const framework = options.resultCache;
    let cached: ReadonlyMap<string, ResultRecord> = new Map();
    const cacheNotice = explainCache ?? ((message: string): void => notice('run', message));
    const cacheOff = framework === undefined ? undefined : resultCacheOff(options, config);
    if (cacheOff !== undefined) cacheNotice(`the result cache is off for this run: ${cacheOff}`);
    else if (framework !== undefined) {
      try {
        // Made before the cache opens, as the run writes into it: the analysis then finds the project's root as it leaves it.
        await mkdir(config.output, { recursive: true });
        const cache = await debug.time('result-cache.open', () => openResultCache(config, framework, options.headed === true, collection, selection, redactStaticSecrets(config.allSecrets)));
        resultCache = cache;
        appReads = await mkdtemp(path.join(tmpdir(), 'e2e-runtime-reads-'));
        // Before any app command starts: one that fails to note a path removes it.
        await writeFile(path.join(appReads, RUNTIME_READS_SENTINEL), '');
        cached = await debug.time('result-cache.lookup', () => cachedResults(selection, cache, redactStaticSecrets(config.allSecrets), explainCache));
      } catch (cause) {
        await resultCache?.close();
        resultCache = undefined;
        cacheNotice(`the result cache is off for this run: ${errorMessage(cause)}`);
      }
      if (interrupted.aborted) return;
    }

    for (const message of options.tests?.notices ?? []) notice('run', message);
    for (const message of recordingNotices(selection.perTarget, { explore: options.tests?.explore !== undefined })) notice('run', message);

    // Workers re-load the config module themselves, so a file-backed config
    // runs across processes. A supplied `rawConfig` cannot cross a process
    // boundary (it may hold live engine handles), and neither can the bodies
    // of tests registered in memory, so either runs in-process against one
    // worker: `workerConfigPath` is the file a child process would load, and
    // there is none in either case.
    const workerConfigPath = options.rawConfig === undefined && options.tests === undefined ? config.configPath : undefined;
    const inProcess = workerConfigPath === undefined;
    const runWorkers = inProcess ? 1 : config.workers;
    // The work units, built once: the same plans tell each engine's `provision`
    // how many worker slots to provision and the scheduler what to dispatch.
    let plans = buildWorkPlans(withoutCached(selection, cached), collection, config.projectRoot, runWorkers, options.tests?.file);
    // A run with nothing to run (the filters left nothing, or
    // --pass-with-no-tests on an empty selection) still reports, but
    // prepares no engine and starts no app.
    const hasWork = plans.some((plan) => plan.setupUnits.length + plan.fileUnits.length > 0);
    // Starting long files early only pays when other workers take the rest, so only such a run reads the timings history.
    const previous = runWorkers > 1 ? await loadTimings(timingsPath(config), outputLayout(config.output).report) : undefined;
    const order: WorkOrder = {
      relevanceOf: (testId) => relevance.get(testId) ?? 0,
      durationOf: (targetName, file) => previous?.get(fileDurationKey(targetName, file)),
    };
    plans = orderWorkPlans(plans, order);
    const timeLimit: TimeLimit | undefined =
      options.maxDuration !== undefined
        ? { ms: options.maxDuration, source: '--max-duration' }
        : config.maxDuration === undefined
          ? undefined
          : { ms: config.maxDuration, source: 'maxDuration' };

    // Provisioning: an engine that must fetch something onto this machine (a
    // first-run browser download) does it here, once per target, before the
    // app starts and before the run's clock starts. Only an interrupt cuts it
    // short. Each target is one setup step, and the engine's progress lines
    // stream as `notice` events under it, so the reporter prints them instead
    // of a worker's stderr fighting the live status block.
    if (hasWork) {
      try {
        plans = await debug.time('engine.provision', () =>
          provisionEngines(
            plans,
            runWorkers,
            engines,
            allocations,
            { runId, projectRoot: config.projectRoot, signal: interrupted, headed: options.headed ?? false, notice },
            emit,
          ),
        );
        // A target `provision` gave fewer workers had its files cut again; the order is theirs to take anew.
        plans = orderWorkPlans(plans, order);
      } catch (cause) {
        if (!interrupted.aborted) recordFailure(cause, 'launch');
        return;
      }
    }
    if (interrupted.aborted) return;

    // The run's clock starts here, once collection and provisioning are done.
    // `collected` marks the moment and the report's `startedAt` agrees with it, so
    // everything a run pays for every time (the app, the tests, the report)
    // is on the clock and a one-off download is not.
    const tests = collectedTests(config.projectRoot, selection);
    for (const test of tests) titlePaths.set(test.testId, test.titlePath);
    const files = plannedFiles(selection);
    startedAt = timestamp();
    emit({ type: 'plan', total: selection.pairs.length, files });
    emit({
      type: 'collected',
      total: selection.pairs.length,
      files,
      repeatEach: options.repeatEach ?? 1,
      tests,
    });
    options.tests?.explore?.subscribe((progress) => emit({ type: 'explore', progress }));

    // Each selected target declares the app it drives and the command that
    // starts it. Nothing spawns once the run was interrupted. Each command is
    // one setup step, named with the URL it answers on; a reused process or
    // an ignored `reuseExisting` narrates as a run notice.
    const appStep = (label: string, url: string | undefined) => ({ kind: 'app' as const, label, ...(url === undefined ? {} : { url: printableUrl(url) }) });
    const pendingAppFailures: TargetFailure[] = [];
    let receiveAppFailure = (failure: TargetFailure): void => { pendingAppFailures.push(failure); };
    const processHooks = {
      ci: isCiMode(env),
      env,
      runtimeReads: resultCache === undefined ? undefined : appReads,
      notice: (message: string) => emit({ type: 'notice', target: 'app', message }),
      commandExited: (targetNames: readonly string[], cause: InfrastructureError) => {
        receiveAppFailure({ targetNames, error: serializeError(cause) });
      },
      starting: (label: string, url: string | undefined) => emit({ type: 'setup', step: appStep(label, url), state: 'started' }),
      ready: (label: string, url: string | undefined, durationMs: number, reused: boolean) =>
        emit({
          type: 'setup',
          step: appStep(label, url),
          state: 'finished',
          durationMs,
          ...(reused ? { outcome: 'reused' as const } : {}),
        }),
    };

    // Start configured services before app commands, each as a setup step,
    // because a command's `env` function can read their values. Only a
    // target with tests to run starts the services it needs.
    const serviceStep = (name: string) => ({ kind: 'service' as const, label: `service "${name}"` });
    // A target whose tests the cache reused counts as it would without the
    // cache, since its app may serve another target's tests: a run with any
    // test left starts every app command and the services they need.
    const activeNames = new Set([...plans.filter((plan) => plan.setupUnits.length + plan.fileUnits.length > 0).map((plan) => plan.target.name), ...[...cached.values()].map((result) => result.target.name)]);
    const activeTargets = targets.filter((target) => activeNames.has(target.name));
    const started = new Set(neededServices(config.services, activeTargets).map(([name]) => name));

    if (hasWork) {
      services = await debug.time('services.start', () =>
        startServices(
          config.services.filter(([name]) => started.has(name)),
          interrupted,
          forceController.signal,
          {
            starting: (name) => emit({ type: 'setup', step: serviceStep(name), state: 'started' }),
            ready: (name, durationMs) => emit({ type: 'setup', step: serviceStep(name), state: 'finished', durationMs }),
            stopFailed: (cause) => recordFailure(cause, 'cleanup'),
          },
        ),
      );
    }

    if (interrupted.aborted) {
      return;
    }

    // Each target sees the services that start on their own and the ones it
    // needs, never a service only another target needs. Targets that see the
    // same services share one copy of their values. A target with no test to
    // run still starts its app command, and its `env` function doesn't see
    // the `autoStart: false` services it needs, since none started for it.
    const views = new Map<string, ServiceView>();
    const serviceView = (target: ResolvedTarget): ServiceView => {
      const names = neededServices(config.services, [target]).map(([name]) => name).filter((name) => started.has(name));
      const key = JSON.stringify(names);
      const known = views.get(key);

      if (known !== undefined) {
        return known;
      }

      const picked = pickServices(services, names);
      const wire = { ...picked.wire, hiddenNames: config.services.map(([name]) => name).filter((name) => !names.includes(name)) };
      const view = { ...picked, wire, values: copyServiceValues(wire, picked.call) };

      views.set(key, view);

      return view;
    };
    const targetViews = new Map(activeTargets.map((target) => [target.name, serviceView(target)]));
    const servicesFor = (targetName: string): Pick<RunServices, 'wire' | 'call'> => targetViews.get(targetName) ?? NO_SERVICES;

    if (hasWork) {
      // The in-memory tests' agents replace the config's of the same name, as `explore` replaces the one it explores as.
      const agents = options.tests?.agents === undefined ? config.agents : new Map([...config.agents, ...options.tests.agents]);

      // A worker builds an agent's tools from its target's services, so each set of services a target sees is checked.
      for (const view of views.values()) {
        checkAgentTools(agents, view.values);
      }

      processes = await startDeclaredProcesses(targets, config.projectRoot, processHooks, interrupted, debug, { services: (target) => serviceView(target).values });
    }

    // A run cancelled while the app was starting runs no test: the interrupt
    // alone decides the outcome.
    if (interrupted.aborted) return;
    const layout = outputLayout(config.output);

    // Tests are about to start, and only now is the previous run's evidence
    // given up: the results tree (each test's trace page and artifacts) is
    // emptied, so what is there once this run ends is its own and nothing a
    // report no longer names, and this run's report replaces the last. A
    // `--last-failed` rerun keeps the artifacts the report it reruns names
    // instead, since that report's results fold into the rerun's and its
    // carried tests do not run again, and files its own attempts in a fresh
    // `rerun-<n>` directory inside each test's, so no attempt overwrites an
    // earlier one's files. The trace pages are written again at the end. A run that stopped before here (no
    // test selected, a collection error, a target that cannot record what it
    // asks, an app that failed to start, an interrupt) leaves both, and
    // `--last-failed` still reads the run that executed. A wipe that fails
    // part way has already given up the old evidence, so this run's report
    // records the failure.
    testsStarted = true;
    let rerunDir: string | undefined;
    try {
      if (lastRun === undefined) {
        await rm(layout.results, { recursive: true, force: true });
      } else {
        await pruneArtifacts(layout.results, new Set([...reportArtifactPaths(lastRun), ...reportArtifactPaths(lastRuns ?? lastRun)]));
        rerunDir = await nextRerunDir(layout.results);
      }
    } catch (cause) {
      recordFailure(cause, 'launch');
      return;
    }

    const artifactsRoot = layout.results;
    const store = SessionStore.create(runId, layout.sessions);
    sessionStore = store;

    // Both transports are reached through `SpawnUnitRunner`: the scheduler is
    // the only engine either way.
    if (aiTrace !== undefined && inProcess) {
      // In-process execution shares this process with the runner, so the
      // recorder lives here and is drained straight into the collector.
      aiTraceRecorder = new AiTraceRecorder(processSecrets.redact);
      await registerAiTraceRecorder(aiTraceRecorder, loadAiSdk);
    }
    // A replacement inherits the slot's resource. Other targets and dedicated clients cannot take it.
    const reservations = new HostReservations((engine, target) => {
      const allocation = allocations.get(target);
      return { reservedResources: engines.reservedResources(engine), count: allocation?.workers ?? 0, limit: allocation?.limit };
    });
    const workerOptions = {
      runId, artifactsRoot, rerunDir, headed: options.headed ?? false, holdSteps: options.hold?.steps === true,
      collectVisitedPaths: resultCache !== undefined,
      reserveHost: reservations.reserve,
      resourceFor: (target: string, slot: number) => allocations.get(target)?.resources?.[slot],
    };
    const spawn =
      workerConfigPath === undefined
        ? (await import('./in-process.ts')).inProcessSpawner({
            ...workerOptions, config, selection, inMemory: options.tests, sessionStore: store, debug, servicesFor,
          })
        : childProcessSpawner({
            ...workerOptions,
            configPath: workerConfigPath,
            projectRoot: config.projectRoot,
            configDigest: config.configDigest,
            cli,
            ports: config.ports,
            sessionsRoot: layout.sessions,
            sessionKeyBase64: store.exportKeyForWorker(),
            debug: debug.enabled,
            aiTrace: aiTrace !== undefined,
            servicesFor,
            env,
          });

    const hold = options.hold;
    for (const result of cached.values()) recordResult(result);
    pendingNonRun = [];
    // Sampled around the scheduler alone, so setup and app startup do not count as test load.
    const loadMonitor = startSystemLoadMonitor();
    appExitTargets = await debug.time('scheduler', () =>
      runUnits({
        plans,
        workers: runWorkers,
        ...(options.maxFailures === undefined ? {} : { maxFailures: options.maxFailures }),
        ...(timeLimit === undefined ? {} : { timeLimit }),
        spawn,
        ...(hold === undefined ? {} : { beforeStep: (step, context) => hold.ask(step, { ...context, show: pauses.show }) }),
        interruptGraceMs: config.timeout + config.cleanupTimeout,
        interruptSignal: interrupted,
        externalInterruptSignal: externalInterruptController.signal,
        forceSignal: forceController.signal,
        forceGraceMs: config.cleanupTimeout + FORCE_KILL_MARGIN_MS,
        subscribeTargetFailures: (receive) => {
          receiveAppFailure = receive;
          for (const failure of pendingAppFailures.splice(0)) receive(failure);
          return () => { receiveAppFailure = () => undefined; };
        },
        events: {
          onResult: (result) => {
            primeEntry(resultCache, result);
            recordResult(result);
          },
          onSerialGroup: (group) => {
            serialGroups.push(group);
            emit({ type: 'serial-group', group });
          },
          onRunError: recordRunError,
          onRunAbort: abortRun,
          onFailureLimit: stopEarly,
          onTimeLimit: () => {
            stoppedEarly = true;
          },
          onHoldChange: (total, heldSince) => {
            heldMs = total;
            loadMonitor.setHeld(heldSince !== null);
            emit({ type: 'run-hold', heldMs, heldSince });
          },
          onActiveWorkers: (active) => loadMonitor.observeWorkers(active),
          onTestStart: (start, targetName) =>
            emit({ type: 'test-started', ...start, target: targetName }),
          onAttemptStarted: (pair, index, targetName) =>
            emit({ type: 'attempt-started', ...pair, target: targetName, index }),
          onAttemptFinished: (pair, attempt, targetName) =>
            emit({ type: 'attempt-finished', ...pair, target: targetName, attempt: toEventAttempt(attempt) }),
          onProgress: (pair, targetName, progress) =>
            emit({ type: 'step', testId: pair.testId, agent: pair.agent, repeat: pair.repeat, target: targetName, progress }),
          onOutput: (output, targetName) => emit({ type: 'output', target: targetName, ...output }),
          onNotice: (message, targetName) => notice(targetName, message),
          onDebug: (snapshot) => debug.merge(snapshot),
          onAiTrace: (snapshot) => aiTrace?.merge(snapshot),
        },
      }),
    ).finally(() => {
      const measured = loadMonitor.stop();
      systemLoad =
        measured === undefined
          ? undefined
          : applyLoadWarning(
              measured,
              ranUnstable(
                [...results, ...serialGroups],
                runErrors.map(({ error }) => error),
              ),
            );
    });
  };

  // The interrupt bridge is armed for the whole body — app startup, collection,
  // scheduling, teardown, the report — so a host's cancellation lands wherever
  // the run is, not only once the scheduler happens to be running. From here
  // the run owns external resources. Failures anywhere are recorded, never
  // thrown — the outcome must survive its own execution and its own cleanup —
  // and teardown always runs before the terminal `run-finished`, so that
  // event means the app process, its services, and the session store are
  // gone. A forced interrupt is also an interrupt; that is enforced here,
  // once, so the scheduler can take it for granted.
  const interrupt = (mode: 'graceful' | 'forced'): void => {
    if (mode === 'forced') interrupt('graceful');
    if (mode === 'graceful' && !externalInterruptController.signal.aborted) externalInterruptController.abort();
    const controller = mode === 'graceful' ? interruptController : forceController;
    if (controller.signal.aborted) return;
    controller.abort();
    emit({ type: 'run-interrupted', mode });
  };
  const bridges = (
    [
      [options.interruptSignal, 'graceful'],
      [options.forceSignal, 'forced'],
    ] as const
  ).map(([signal, mode]) => {
    const onAbort = (): void => interrupt(mode);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return () => signal?.removeEventListener('abort', onAbort);
  });
  try {
    try {
      await executeRun();
    } catch (cause) {
      recordFailure(cause);
    }
    for (const result of pendingNonRun) recordResult(result);
    // Engines finish first: every worker is gone, and what `provision` leased
    // (a cloud device billed by the minute) should not wait on the app's
    // shutdown. Services go down after the apps that depended on them; a
    // service that fails to stop is a cleanup error of the run, not a
    // crash.
    for (const teardown of [
      () => engines.close({ timeoutMs: config.cleanupTimeout, onFailure: (cause) => recordFailure(cause, 'cleanup') }),
      () => sessionStore?.cleanup(),
      () => processes?.stop((cause) => recordFailure(cause, 'cleanup')),
      () => services.stop((cause) => recordFailure(cause, 'cleanup')),
    ]) {
      try {
        await teardown();
      } catch (cause) {
        recordFailure(cause);
      }
    }
    return await finish();
  } finally {
    for (const release of bridges) release();
    await resultCache?.close();
    // Like the record itself, the logs are advisory: one left behind fails nothing.
    if (appReads !== undefined) await rm(appReads, { recursive: true, force: true }).catch((cause: unknown) => process.stderr.write(`e2e: ${appReads} could not be removed: ${errorMessage(cause)}\n`));
  }
}

/**
 * Runs each target's `provision` hook in turn, before `collected` is emitted and the
 * run's clock starts, each as one `setup` step with the hook's progress lines
 * streaming as `notice` events under it. Sequential on purpose: two engines
 * provisioning the same toolchain would race, and the notices of one download
 * read better than two interleaved.
 */
async function provisionEngines(
  plans: readonly TargetWorkPlan[],
  runWorkers: number,
  engines: EngineResources,
  allocations: Map<string, TargetAllocation>,
  scope: ProvisionScope,
  emit: (fact: RunEventFact) => void,
): Promise<TargetWorkPlan[]> {
  const prepared: TargetWorkPlan[] = [];
  for (const plan of plans) {
    const { target } = plan;
    const engine = target.engine;
    if (engine.provision === undefined || scope.signal.aborted) {
      prepared.push(plan);
      continue;
    }
    const step: SetupStep = { kind: 'prepare', target: target.name, engine: engine.name };
    emit({ type: 'setup', step, state: 'started' });
    const startedMs = Date.now();
    const slots = plannedSlots(plan, runWorkers);
    const allocation = await provisionResources(engines, target, slots, scope);
    if (allocation.workers > 0) allocations.set(target.name, allocation);
    const { workers } = allocation;
    const capped = workers < slots ? withWorkerCap(plan, workers) : plan;
    prepared.push(allocation.resources === undefined ? capped : { ...capped, workers });
    if (!scope.signal.aborted) {
      emit({ type: 'setup', step, state: 'finished', durationMs: Date.now() - startedMs });
    }
  }
  return prepared;
}

/** The selection filters the options ask for, and the report `--last-failed` read them from. */
interface SelectionInputs {
  readonly filters: SelectionFilters;
  readonly lastRun: Report1Document | undefined;
}

/**
 * What `loadRunConfig`, `selectionInputs`, and `validateRunOptions` read.
 * `run` passes `RunOptions`; `list` translates the public bag into these
 * (`config` string to `configPath`, object to `rawConfig`, `targets` to `targetIds`).
 */
type SelectionRunOptions = Pick<
  RunOptions,
  | 'configPath'
  | 'rawConfig'
  | 'files'
  | 'tags'
  | 'tagMode'
  | 'excludeTags'
  | 'grep'
  | 'grepInvert'
  | 'lastFailed'
  | 'freshGraph'
  | 'shard'
  | 'changedSince'
  | 'sinceLastRun'
  | 'resultCache'
  | 'explain'
  | 'targetIds'
  | 'passWithNoTests'
  | 'output'
  | 'maxFailures'
  | 'maxDuration'
  | 'repeatEach'
  | 'strictCache'
  | 'updateSnapshots'
>;

/**
 * The public `list` and `run` bag as the options config loading and
 * selection already take. Copies only the selection keys, so an untyped
 * caller's extra key never reaches the run; `unlisted` stops a new
 * `ListOptions` key from type-checking until it is copied here too.
 */
export function toSelectionRunOptions(options: ListOptions): SelectionRunOptions & Pick<RunOptions, 'cwd' | 'env'> {
  const {
    config, targets, cwd, files, tags, tagMode, excludeTags, grep, grepInvert, lastFailed, shard, changedSince, sinceLastRun,
    passWithNoTests, output, env, ...unlisted
  } = options;
  unlisted satisfies Record<string, never>;
  return {
    cwd, files, tags, tagMode, excludeTags, grep, grepInvert, lastFailed, shard, changedSince, sinceLastRun, passWithNoTests, output, env,
    ...(typeof config === 'string' ? { configPath: config } : {}),
    ...(config !== undefined && typeof config !== 'string' ? { rawConfig: config } : {}),
    ...(targets !== undefined ? { targetIds: targets } : {}),
  };
}

/** One collected pair as `list` reports it: the report's result id at repeat 0, project-relative source. */
function toListedPair(projectRoot: string, pair: TestTargetPair): ListedPair {
  return {
    id: resultId(pair.test.id, pair.target.name, pair.agent),
    file: pair.test.file,
    title: pair.test.title,
    titlePath: pair.test.titlePath,
    kind: pair.test.kind,
    tags: pair.test.tags,
    source: projectSource(projectRoot, pair.test.source, pair.test.file),
    session: pair.options.session,
    sessions: pair.test.sessions,
    serialId: pair.test.serialId,
    target: pair.target.name,
    agent: pair.agent,
    disposition: pair.disposition,
    ...(pair.skip === undefined ? {} : { reason: pair.skip.reason }),
    ...(pair.skip?.filter === undefined ? {} : { filter: pair.skip.filter }),
  };
}

/**
 * The selection filters the options ask for. `--last-failed` reads the
 * previous run's report here, before collection is judged, so a missing
 * report is a collection-phase failure like any other selection error; the
 * report itself reaches the reporters as `FinishedRun.lastRun`.
 */
async function selectionInputs(options: SelectionRunOptions, config: ResolvedRunConfig): Promise<SelectionInputs> {
  const lastRun =
    options.lastFailed === true ? await readLastRun(outputLayout(config.output).report) : undefined;
  const filters: SelectionFilters = {
    ...(lastRun !== undefined ? { lastFailed: lastFailedIds(lastRun) } : {}),
    ...(options.shard !== undefined ? { shard: options.shard } : {}),
    ...(options.tags !== undefined ? { tags: options.tags } : {}),
    ...(options.tagMode !== undefined ? { tagMode: options.tagMode } : {}),
    ...(options.excludeTags !== undefined ? { excludeTags: options.excludeTags } : {}),
    ...(options.grep !== undefined ? { grep: options.grep } : {}),
    ...(options.grepInvert !== undefined ? { grepInvert: options.grepInvert } : {}),
    ...(options.targetIds !== undefined ? { targetIds: options.targetIds } : {}),
  };
  return { filters, lastRun };
}

/**
 * The run options the CLI parser already bounds, checked again for the SDK
 * path so `run({ maxFailures: 0 })` or `run({ repeatEach: 0 })` is
 * `INVALID_CONFIG` rather than a run that stops at its first failure or
 * runs each test once. A `changedSince` that is not a string, is empty, or
 * reads as a git option is `INVALID_CHANGED_SINCE` whether or not a filter
 * would run.
 */
function validateRunOptions(options: SelectionRunOptions): void {
  positiveInt(options.maxFailures, 'maxFailures');
  timerMs(options.maxDuration, 'maxDuration');
  positiveInt(options.repeatEach, 'repeatEach');
  if (options.shard !== undefined) {
    if (typeof options.shard !== 'object' || options.shard === null) {
      throw new ConfigurationError('INVALID_CONFIG', `shard must be { index, total }, got ${describeValue(options.shard)}`);
    }
    if (options.shard.total === undefined) {
      throw new ConfigurationError('INVALID_CONFIG', 'shard.total is required');
    }
    if (options.shard.index === undefined) {
      throw new ConfigurationError('INVALID_CONFIG', 'shard.index is required');
    }
    const total = positiveInt(options.shard.total, 'shard.total');
    boundedInt(options.shard.index, 'shard.index', 1, total!);
  }
  changeBase(options);
  validateResultCache(options);
}

/**
 * A `resultCache` that names no supported framework is `INVALID_CONFIG`, as is one with
 * an option that asks for every selected test to run again: a reused result
 * would hide what that option exists to exercise or rewrite. So is an
 * `explain` that is no boolean, or is true without a `resultCache`.
 */
function validateResultCache(options: SelectionRunOptions): void {
  if (options.explain !== undefined && typeof options.explain !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `explain must be a boolean, got ${describeValue(options.explain)}`);
  }

  if (options.resultCache === undefined) {
    if (options.explain === true) {
      throw new ConfigurationError('INVALID_CONFIG', '--explain says why the result cache reuses or runs each test, so it needs --result-cache (resultCache)');
    }

    return;
  }

  if (!isResultCacheFramework(options.resultCache)) {
    throw new ConfigurationError('INVALID_CONFIG', `resultCache must be one of ${RESULT_CACHE_FRAMEWORKS.map((name) => `'${name}'`).join(', ')}, got ${describeValue(options.resultCache)}`);
  }

  const conflict =
    options.sinceLastRun === true ? '--since-last-run'
    : options.repeatEach !== undefined && options.repeatEach > 1 ? '--repeat-each above 1'
    : options.strictCache === true ? '--strict-cache'
    : options.updateSnapshots === true ? '--update-snapshots'
    : undefined;

  if (conflict !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `--result-cache reuses passing results, so it cannot be combined with ${conflict}; pass one`);
  }
}

/** Resolves the run's config: a supplied value, or the discovered file. */
async function loadRunConfig(
  options: SelectionRunOptions,
  cwd: string,
  env: NodeJS.ProcessEnv,
  cli: RunCliOverrides,
  graph?: string,
): Promise<ResolvedRunConfig> {
  validateRunOptions(options);
  if (options.rawConfig !== undefined) {
    return resolveConfig(options.rawConfig, {
      projectRoot: cwd,
      ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
      env,
      cli,
    });
  }
  const discovered = discoverConfig(cwd, options.configPath);
  // A run with no config file has nothing to run against: `targets` is
  // required, so resolving an empty config would only report that symptom.
  if (discovered.configPath === undefined) throw missingConfigError(cwd);
  const raw = await loadConfigModule(discovered.configPath, { graph });
  return resolveConfig(raw, {
    projectRoot: discovered.projectRoot,
    configPath: discovered.configPath,
    env,
    cli,
  });
}

/**
 * The targets the run is for, as `--target` selected them in config order,
 * or the error an unknown target ID raised. The run records the error once
 * it begins, so `run-started` still comes first.
 */
function selectRunTargets(
  targets: readonly ResolvedTarget[],
  targetIds: readonly string[] | undefined,
): { readonly targets: readonly ResolvedTarget[] } | { readonly error: unknown; readonly targets?: undefined } {
  try {
    return { targets: selectTargets(targets, targetIds) };
  } catch (error) {
    return { error };
  }
}

/**
 * The plan's per-file breakdown: reportable pairs (run or explicitly skipped)
 * counted per test file and target, in selection order. Unselected pairs are
 * left out: the list reporter never shows them, so counting them would keep
 * a file's block waiting for results that never print.
 */
function plannedFiles(selection: Selection): { file: string; target: string; tests: number }[] {
  const files = new Map<string, { file: string; target: string; tests: number }>();
  for (const pair of selection.pairs) {
    if (pair.disposition === 'filtered') continue;
    const key = `${pair.target.name}\u0000${pair.test.file}`;
    const entry = files.get(key);
    if (entry === undefined) {
      files.set(key, { file: pair.test.file, target: pair.target.name, tests: 1 });
    } else {
      entry.tests += 1;
    }
  }
  return [...files.values()];
}

/**
 * The exit codes the verdicts imply: a failed test or serial group exits 1,
 * or its attempts' error category when that is worse. A serial group answers
 * for its members, whose results carry no attempts, and for a group attempt
 * that failed before any member ran (a launch), whose members are skipped.
 *
 * An attempt whose cleanup failed adds its cleanup errors' codes, even when the test passed.
 */
function verdictExitCodes(results: readonly ResultRecord[], serialGroups: readonly SerialGroupRecord[], appExitTargets: ReadonlySet<string>): number[] {
  const codes: number[] = [0];
  for (const verdict of [...results, ...serialGroups]) {
    switch (verdict.status) {
      case 'failed':
      case 'timed-out':
        codes.push(1);
        for (const attempt of verdict.attempts) {
          if (attempt.error !== undefined) codes.push(exitCodeForCategory(attempt.error.category));
        }
        break;
      case 'interrupted':
        if (!appExitTargets.has('target' in verdict ? verdict.target.name : verdict.targetId)) codes.push(130);
        break;
      default:
        break;
    }
    for (const cleanupError of cleanupErrorsOf(verdict.attempts)) {
      codes.push(exitCodeForCategory(cleanupError.category));
    }
  }
  return codes;
}

/**
 * Why a run that asks for the result cache runs every test anyway, or
 * undefined when it may reuse: a config passed as a value may hold live
 * values no file states, tests registered in memory (`e2e explore`) have
 * no file to analyze, a stepped run holds each step of a test that must
 * run, strict replay runs each test to prove its recordings replay,
 * `--last-failed` asks to run again the tests that did not pass, and a
 * secret from a provider has values only a worker learns, which no
 * redaction here could keep out of a path the app reads and the record
 * keeps.
 */
function resultCacheOff(options: Pick<RunOptions, 'rawConfig' | 'tests' | 'hold' | 'lastFailed'>, config: ResolvedRunConfig): string | undefined {
  if (options.rawConfig !== undefined) return 'a config passed as a value has no file to fingerprint';
  if (options.tests !== undefined) return 'tests registered in memory have no file to analyze';
  if (options.hold?.steps === true) return '--step runs every test it holds';
  if (config.cache.strict !== false) return 'strict replay (cache.strict) runs every test to prove its recordings';
  if (options.lastFailed === true) return '--last-failed runs again every test that did not pass';
  if ([...config.allSecrets.values()].some((secret) => typeof secret.value !== 'string')) return 'a secret from a provider has a value the runner cannot keep out of the paths the app reads';
  return undefined;
}

/** `FinishedRun.redact`: the config's fixed secret values and the provider keys; a config that never loaded declared no values. */
function redactStaticSecrets(secrets: ResolvedRunConfig['allSecrets'] | undefined): (text: string) => string {
  if (secrets === undefined) return (text) => redactProviderKeys(String(text));
  const { redactFragments } = staticOutputLedger(secrets);
  return (text) => redactFragments(String(text));
}

/** Every pair of the selection as `collected` lists it, the ones left out included. */
function collectedTests(projectRoot: string, selection: Selection): CollectedTestInfo[] {
  // The selection holds a pair per repeat; the list names each once.
  return selection.pairs.filter((pair) => pair.repeat === 0).map((pair) => {
    const source = projectSource(projectRoot, pair.test.source, pair.test.file);
    return {
      testId: pair.test.id,
      target: pair.target.name,
      agent: pair.agent,
      file: pair.test.file,
      kind: pair.test.kind,
      title: pair.test.title,
      // Copies: an event's arrays are never the collected test's own.
      titlePath: [...pair.test.titlePath],
      tags: [...pair.test.tags],
      ...(source === undefined ? {} : { source }),
      ...(pair.test.serialId === undefined ? {} : { serialId: pair.test.serialId }),
      disposition: pair.disposition,
      ...(pair.skip === undefined ? {} : { reason: pair.skip.reason }),
    };
  });
}
