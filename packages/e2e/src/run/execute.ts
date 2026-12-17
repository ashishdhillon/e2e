/** Test-target execution engine. */

import path from 'node:path';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { classifyError, ConfigurationError, E2EError, recordedText, serializeError, TestError, TestTimeoutError, withHint, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { attemptStep, isRuntimeSkip, type CaughtRuntimeSkip } from '../internal/skip.ts';
import { lateExpectedFailureError } from '../internal/expected-failure.ts';
import { settleExpectedFailure } from './expected-failure.ts';
import type { ExecutorAttempt } from '@e2e-dev/core/lib/agent/executor';
import { isModelUnreachable } from '@e2e-dev/core/lib/agent/error';
import { withAiTraceScope } from '@e2e-dev/core/lib/internal/ai-trace';
import { resultId, timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { abortError, cancelledError, Deadline, waitAtMost, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { storedRecordingsFor, type StoredRecordings } from '@e2e-dev/core/lib/cache/rekeyed';
import { inLoadOf } from '../collect/collect-file.ts';
import type { ModuleRegistration, RegisteredTest } from '../collect/registry.ts';
import { consumedSessions, pairRecordings, type TestTargetPair } from '../collect/select.ts';
import type { ArtifactStore } from '../types/artifacts.ts';
import { createAttemptArtifacts, writeAppLogFile } from './artifacts.ts';
import { attemptSegments, resultSegment } from './result-paths.ts';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { AttemptTimeout } from './attempt-timeout.ts';
import { planAttemptFixtures, WorkerFixturePool } from './fixture-pool.ts';
import { captureFailureEvidence } from './failure-evidence.ts';
import { createFixtures } from './fixtures.ts';
import { routeDownloads } from '@e2e-dev/core/lib/run/downloads';
import { createLaunch } from './test-launch.ts';
import { testArtifacts, WrittenScreenshots } from './screenshots.ts';
import { failsOnAppError, requireAppErrors, uncaughtAppErrorFailure } from './app-errors.ts';
import { insideAttempt, publishAttempt } from '../expect/attempt.ts';
import { PollScope, runInPollScope } from '../expect/poll-scope.ts';
import { SoftFailures } from '../expect/soft.ts';
import { preloadVitestExpectIfNeeded } from '../expect/vitest-expect.ts';
import { preloadAgentIfNeeded } from '@e2e-dev/core/lib/run/client';
import { findRegistered, RealmManager, runHook, type FileRef, type Realm } from './realm.ts';
import { SuiteHooks, type SuiteHooksContext } from './suite-hooks.ts';
import type {
  AttemptRecord,
  ResultRecord,
  RunError,
  SerialGroupRecord,
  SerialMemberRecord,
} from './records.ts';
import { isFailedStatus, keepsTrace, type SerialAttemptRecord } from './records.ts';
import { traceScreen } from '@e2e-dev/core/lib/run/step-screens';
import { runWithRetries } from './retry.ts';
import { ContextRecordings } from './context-recordings.ts';
import { AttemptGuestSessions } from './guests.ts';
import { runSerialUnit, type SerialAttemptStart, type SerialHost, type SharedSerialSession } from './serial.ts';
import { interruptedInPhase, interruptedSkip, pairKey, unitResult, unstartedResult } from './units.ts';
import { carriedSecrets, processSecrets, redactForSession, sessionLedger, staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { replayIdentity, targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { SessionStaging, type SessionStore } from './sessions.ts';
import { isOwnStep, StepRecorder, type StepHoldRequest } from '@e2e-dev/core/lib/run/steps';
import { reportProgress, type StepProgress } from './records.ts';
import { holdAttemptSteps, readHeldScreen, type AttemptHolds, type HoldReads, type StepHold } from './step-hold.ts';
import type { HeldTestTools } from './worker/held-test-tools.ts';
import { ModelAdapters } from '@e2e-dev/core/lib/run/model-adapters';
import { videoDisposition, type AttemptRecordings, type RecordingSource } from './recording-modes.ts';
import { EngineHost, type EngineHostOptions } from '@e2e-dev/core/lib/run/engine-host';
import { numberedAppLogLines } from '../report/failure-text.ts';

export interface ExecutionEvents {
  onResult?(result: ResultRecord): void;
  onSerialGroup?(group: SerialGroupRecord): void;
  /** An attempt of an ordinary or setup pair begins, its realm and `beforeAll` hooks included. */
  onAttemptStart?(pair: TestTargetPair, attemptIndex: number): void;
  /** One finished attempt of an ordinary or setup pair, ahead of the pair's result. */
  onAttempt?(pair: TestTargetPair, attempt: AttemptRecord): void;
  /** One member that finished in a serial group attempt, ahead of the group. */
  onSerialMember?(groupId: string, attempt: SerialAttemptStart, member: SerialMemberRecord): void;
  /** One finished serial group attempt, ahead of the group. */
  onSerialAttempt?(groupId: string, attempt: SerialAttemptRecord): void;
  /** Fires before a runnable pair starts; a serial unit announces each member as it begins. */
  onPairStart?(pair: TestTargetPair): void;
  /** Live step progress of one running attempt, for reporters. */
  onProgress?(pair: TestTargetPair, progress: StepProgress): void;
  /**
   * An attempt's test timeout (`timeoutMs`, the test's own or what
   * `test.setTimeout` changed it to) started, as its `beforeEach` hooks and
   * body begin; again with `remainingMs` each time its test clock runs again
   * after `e2e run --step` held a step, and each time `test.setTimeout` moves it.
   */
  onAttemptDeadline?(
    pair: TestTargetPair,
    attempt: { readonly index: number; readonly id: string; readonly startedAt: string; readonly timeoutMs: number; readonly remainingMs?: number },
  ): void;
  /** The attempt `onAttemptDeadline` announced has ended, or one that never got that far has. */
  onAttemptEnd?(): void;
  /**
   * A run-level configuration failure met mid-run, such as an unusable model
   * on the first `agent` acquisition. The run should stop; the error is
   * recorded once for the run, not against the test that met it.
   */
  onRunAbort?(error: RunError): void;
  /** Report a failed worker fixture before another teardown can stall shutdown. */
  onWorkerFixtureError?(error: RunError): void | Promise<void>;
}

/** Options for holding an attempt at steps and pauses. */
type ExecutorHold = {
  /**
   * Asks the runner at each pause, and before each step when `steps` is set.
   * The runner can call `readScreen` to read the screen during the wait.
   * The attempt's app log is available through `readLogs` during the wait.
   */
  readonly ask: (
    step: StepHold,
    signal: AbortSignal,
    reads: HoldReads,
    tools: HeldTestTools,
  ) => Promise<void>;
  /**
   * Set `steps` to wait at `ask` before each top-level step of a test's
   * first attempt (`e2e run --step`). Setup tests and retries aren't held.
   */
  readonly steps: boolean;
};

export interface TargetExecutorOptions extends EngineHostOptions {
  readonly onTargetNotice?: (message: string) => void;
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly sessionStore: SessionStore;
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  /** Started services visible to another target, for cross-target `launch({ target })`. */
  readonly servicesForTarget?: ((targetName: string) => Readonly<Record<string, unknown>>) | undefined;
  readonly noticeLabel?: string;
  readonly artifactsRoot: string;
  /**
   * The directory under `artifactsRoot` a `--last-failed` rerun's attempts
   * write in (`claimRerunDir`), beside the evidence of the run it reruns;
   * undefined when the attempts fill the root themselves.
   */
  readonly rerunDir?: string | undefined;
  /**
   * Whether this executor runs in a process of its own that ends with its
   * work. Only then can an interrupted test body be abandoned mid-flight:
   * the process takes it down. In the runner's own process (a `rawConfig`
   * run) the body would keep executing after the run resolved, so there the
   * interrupt waits for it to reach a harness call or its timeout.
   */
  readonly isolated: boolean;
  /**
   * Set `hold` to wait at held steps and pauses. Without it, a pause returns
   * right away.
   */
  readonly hold?: ExecutorHold | undefined;
  /** Awaited before each pair starts, before the interrupt check. */
  readonly beforePair?: (() => Promise<void>) | undefined;
  readonly events?: ExecutionEvents;
  /** The virtual file of tests registered in memory, and the agents they run as; see `InMemoryAttempts`. */
  readonly inMemory?: InMemoryAttempts | undefined;
}

/**
 * How the attempts of tests registered in memory (`e2e explore`) differ from
 * the rest of the run: they run as `agents` in place of the config's, when
 * given, and with the trace cache off, since nothing replays a test that has
 * no source. The setup tests they need run with the config's own.
 */
export interface InMemoryAttempts {
  readonly file: string;
  readonly agents?: ResolvedConfig['agents'] | undefined;
}

type AttemptPhase = 'launch' | 'beforeEach' | 'body' | 'afterEach';

/** How one attempt acquires its session and session-staging hooks. */
export type AttemptContext =
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'setup'; readonly staging: SessionStaging }
  /** `memberId` is the member's id in the report, which its artifact ids are minted from. */
  | { readonly kind: 'serial'; readonly shared: SharedSerialSession; readonly memberId: string };

/**
 * The status of a failed attempt. An interrupt outranks everything except a
 * timeout that had already fired: the attempt then timed out, whatever
 * arrived after.
 */
export function classifyAttemptStatus(
  failure: { readonly code: string },
  timedOut: boolean,
  interrupted: boolean,
): 'failed' | 'timed-out' | 'interrupted' {
  if (interrupted && !timedOut) return 'interrupted';
  if (timedOut || failure.code === 'TEST_TIMEOUT') {
    return 'timed-out';
  }
  return 'failed';
}

/** Suite and worker fixtures exist only when a host runs tests. */
export function createTestScopes(options: Omit<SuiteHooksContext, 'workerFixtures'> & Pick<EngineHostOptions, 'debug'>) {
  const { config, target, runErrors, debug } = options;
  const workerFixtures = new WorkerFixturePool(target, options.services);
  const suiteHooks = new SuiteHooks({ ...options, workerFixtures });
  const realms = new RealmManager({
    targetName: target.name,
    suiteHooks,
    timeout: config.timeout,
    cleanupTimeout: config.cleanupTimeout,
    runErrors,
    redactTitle: staticSecretLedger(config.allSecrets).redact,
    activeConfig: config,
    ...(debug === undefined ? {} : { debug }),
  });
  return { workerFixtures, suiteHooks, realms };
}

/** Executes every selected pair for one target sequentially. */
export class TargetExecutor implements SerialHost {
  engine: EngineHost;
  readonly target: ResolvedTarget;
  readonly interruptSignal: AbortSignal;
  readonly runId: string;
  readonly runErrors: RunError[] = [];
  private readonly config: ResolvedConfig;
  private readonly services: Readonly<Record<string, unknown>>;

  get artifactStore(): ArtifactStore | undefined {
    return this.config.artifactStore;
  }
  readonly artifactsRoot: string;
  readonly rerunDir: string | undefined;
  readonly realms: RealmManager;
  /** The worker-scoped `test.extend()` fixtures, torn down before the engine is disposed. */
  readonly workerFixtures: WorkerFixturePool;
  /** What suite hooks and worker fixture teardowns run on. */
  private readonly suiteHooks: SuiteHooks;
  private activeGuests: AttemptGuestSessions | undefined;

  /** Fails the attempt in flight from outside it, while one is; see `strayRejection`. */
  private strayFailure: ((cause: unknown) => void) | undefined;
  /** The last test whose attempt ended here: the likely source of a rejection that surfaces between attempts. */
  private lastAttemptTestId: string | undefined;
  private readonly models: ModelAdapters;
  /** The file store's listing under `cache.strict`, read once for every attempt here. */
  private readonly storedRecordings: StoredRecordings | undefined;
  /** The stored screenshots the run wrote, so no comparison passes against one nobody reviewed. */
  private readonly writtenScreenshots: WrittenScreenshots;

  constructor(private readonly options: TargetExecutorOptions) {
    this.config = options.config;
    this.target = options.target;
    this.runId = options.runId;
    this.interruptSignal = options.interruptSignal;
    this.services = options.services ?? {};
    this.engine = this.createEngineHost();
    this.artifactsRoot = options.artifactsRoot;
    this.writtenScreenshots = new WrittenScreenshots(options.artifactsRoot);
    this.rerunDir = options.rerunDir;
    this.models = new ModelAdapters((error) => {
      options.events?.onRunAbort?.({ error: serializeError(error) });
    });
    const scopes = createTestScopes({
      config: this.config, target: this.target, services: this.services, interruptSignal: this.interruptSignal,
      debug: this.engine.debug, runErrors: this.runErrors,
    });
    this.realms = scopes.realms;
    this.suiteHooks = scopes.suiteHooks;
    this.workerFixtures = scopes.workerFixtures;
    this.storedRecordings = storedRecordingsFor(options.config.cache);
  }

  private createEngineHost(): EngineHost {
    const { options } = this;
    return new EngineHost({
      ...options,
      onEvent: (event) => options.onEvent?.(event.type === 'notice' && options.noticeLabel !== undefined
        ? { type: 'notice', message: `${options.noticeLabel}: ${event.message}` }
        : event),
    });
  }

  /** A forced shutdown can reach here while the attempt still owns guest runtimes. */
  async dispose(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    await Promise.all([
      this.activeGuests && waitAtMost(this.activeGuests.closeAll(), this.config.cleanupTimeout),
      this.suiteHooks.tearDownWorkerFixtures(this.options.events?.onWorkerFixtureError).then(() => this.disposeEngine(options)),
    ]);
  }

  private async disposeEngine(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    try {
      await this.engine.dispose(options);
    } catch (cause) {
      this.runErrors.push({ error: serializeError(classifyError(cause), { phase: 'cleanup' }) });
    }
  }

  private videoSkipNoticed = false;

  private videoUnavailable(source?: RecordingSource): void {
    const { name, engine } = this.target;
    if (source === 'target' || source === 'test') {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${name}" (engine ${engine.name}) cannot record video: the handle it opened declares no artifacts.startVideo, and the ${source} sets video`);
    }
    if (source !== 'run' || this.videoSkipNoticed) return;
    this.videoSkipNoticed = true;
    const message = `video records only on targets whose engine can record it; target "${name}" (engine ${engine.name}) records no video`;
    if (this.options.onTargetNotice) this.options.onTargetNotice(message);
    else this.options.onEvent?.({ type: 'notice', message });
  }

  /** Load a named setup session only once the handle is ready to restore it. */
  async launchSession(plan: { attemptId: string; recordings: AttemptRecordings; session: string | undefined }, artifactsDir: string, signal: AbortSignal, record: Pick<AttemptRecord, 'cleanup' | 'secondaryErrors'>): Promise<TargetSession> {
    // Additional contexts use the current host directly. Only an independent attempt can replace it.
    if (this.engine.needsReplacement) {
      await this.disposeEngine();
      this.engine = this.createEngineHost();
    }
    const { session } = plan;
    return this.engine.launchSession({
      attemptId: plan.attemptId,
      traced: plan.recordings.trace !== undefined,
      video: plan.recordings.video?.policy,
      onVideoUnavailable: () => this.videoUnavailable(plan.recordings.video?.source),
      session: session === undefined ? undefined : (opened) => this.options.sessionStore.load(session, targetIdentity(this.target, opened.baseUrl)),
    }, artifactsDir, signal, (cause) => {
      record.cleanup = 'failed';
      record.secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: this.config.projectRoot, redact: processSecrets.redact }));
    });
  }

  /** Emits one final result record (SerialHost). Records are not retained. */
  emit(result: ResultRecord): void {
    this.options.events?.onResult?.(result);
  }

  /** Announces one pair about to execute (SerialHost). */
  pairStarted(pair: TestTargetPair): void {
    this.options.events?.onPairStart?.(pair);
  }

  /** Emits one finished serial group, ahead of its members' results (SerialHost). */
  emitSerialGroup(group: SerialGroupRecord): void {
    this.options.events?.onSerialGroup?.(group);
  }

  /** Streams one member finished in a serial group attempt (SerialHost). */
  serialMemberFinished(groupId: string, attempt: SerialAttemptStart, member: SerialMemberRecord): void {
    this.options.events?.onSerialMember?.(groupId, attempt, member);
  }

  /** Streams one finished serial group attempt (SerialHost). */
  serialAttemptFinished(groupId: string, attempt: SerialAttemptRecord): void {
    this.options.events?.onSerialAttempt?.(groupId, attempt);
  }

  /**
   * Takes a rejection nobody in this process caught: a promise a test started
   * and never awaited. Node cannot say which test created it, so it is
   * charged to the attempt in flight: a running body is cut short the way a
   * timeout cuts it, a body that already returned has it recorded against the
   * phase it landed in. Between attempts it becomes a run error naming the
   * last test that finished here, the likely source. False before any test
   * has finished, when nothing can be named and the rejection is the
   * process's own.
   */
  strayRejection(cause: unknown): boolean {
    const fail = this.strayFailure;
    if (fail !== undefined) {
      fail(cause);
      return true;
    }
    const testId = this.lastAttemptTestId;
    if (testId === undefined) return false;
    const error = new TestError(
      'UNHANDLED_REJECTION',
      `a promise rejected between tests, most likely left by "${testId}", the last test to finish in this worker: ${classifyError(cause).message}`,
      { cause },
    );
    this.runErrors.push({
      error: serializeError(error, { projectRoot: this.config.projectRoot, redact: (text) => processSecrets.redact(text) }),
    });
    return true;
  }


  /**
   * Runs one file-target unit: runnable pairs of a single file, in declaration
   * order, sharing a realm between passing non-serial tests. Dispatch-time gating (selection dispositions and
   * setup-failure dependencies) belongs to the scheduler, so every pair
   * reaching here is runnable.
   */
  async runFileUnit(
    file: FileRef,
    filePairs: readonly TestTargetPair[],
    freshRegistration: ModuleRegistration | undefined,
    keepRealm: boolean,
  ): Promise<void> {
    await preloadVitestExpectIfNeeded();
    const executedSerialUnits = new Set<string>();
    const ordered = filePairs.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
    let realm: Realm | null =
      freshRegistration === undefined ? null : this.realms.adopt(freshRegistration, file);
    // What the file's next unit on this worker may run in: the last realm ordinary tests shared, while nothing failed.
    let reusable = realm;
    let failed = false;
    const runErrorsBefore = this.runErrors.length;
    for (const [index, pair] of ordered.entries()) {
      // One serial unit per agent the group runs as: its members are the
      // group's pairs under that agent, in declaration order. The unit
      // reports every member when it runs, however it ended, so a later
      // member is done here before the interrupt is consulted; an interrupt
      // that landed during the group would otherwise report it twice.
      const serialUnitKey =
        pair.test.serialId === undefined ? undefined : pairKey(pair.test.serialId, pair.agent, pair.repeat);
      if (serialUnitKey !== undefined && executedSerialUnits.has(serialUnitKey)) continue;
      await this.options.beforePair?.();
      if (this.interruptSignal.aborted) {
        this.emit(unstartedResult(pair, interruptedSkip(this.interruptSignal)));
        continue;
      }
      if (serialUnitKey !== undefined) {
        executedSerialUnits.add(serialUnitKey);
        const members = ordered.filter(
          (member) => member.test.serialId === pair.test.serialId && member.agent === pair.agent && member.repeat === pair.repeat,
        );
        // A serial group owns its realm; whatever realm ordinary tests were
        // sharing ends here, afterAll included.
        if (realm !== null) await this.realms.leave(realm);
        realm = null;
        const group = await runSerialUnit(this, members, file);
        if (group.status !== 'passed') failed = true;
        continue;
      }
      this.pairStarted(pair);
      realm = await this.runOrdinaryPair(pair, file, realm);
      // A pair leaves no realm when an attempt of it failed.
      if (realm === null) failed = true;
      else reusable = realm;
      // A scope's afterAll runs as soon as its last test in this realm is
      // done, so a describe's teardown never lands after a sibling's tests.
      if (realm !== null) {
        const teardownFailure = await this.realms.leaveFinished(realm, ordered.slice(index + 1));
        if (teardownFailure !== undefined) {
          // An afterAll failure discards the suite
          // instance. Later tests start in a fresh realm rather than on
          // module state a failed teardown left behind; every scope whose
          // beforeAll started still tears down first.
          await this.realms.leave(realm);
          realm = null;
        }
      }
    }
    if (realm !== null) await this.realms.leave(realm);
    // A suite hook that failed is a run error.
    if (keepRealm && !failed && reusable !== null && this.runErrors.length === runErrorsBefore) this.realms.keep(reusable);
  }

  /** Records a deterministic-registration violation as a run-level error. */
  recordDisappeared(message: string): void {
    this.runErrors.push({
      error: serializeError(new ConfigurationError('COLLECTION_ERROR', message), {
        phase: 'collection',
      }),
    });
  }

  // --- ordinary tests ---

  private async runOrdinaryPair(
    pair: TestTargetPair,
    file: FileRef,
    incomingRealm: Realm | null,
  ): Promise<Realm | null> {
    const attempts: AttemptRecord[] = [];
    let realm = incomingRealm;
    let hookFailure: SerializedError | undefined;

    const finalStatus = await runWithRetries(
      pair.options.retries + 1,
      this.interruptSignal,
      async (attemptIndex) => {
        this.options.events?.onAttemptStart?.(pair, attemptIndex);
        if (realm === null) realm = await this.realms.create(file);
        const registered = findRegistered(realm, pair.test);
        if (registered === undefined) {
          this.recordDisappeared(
            `test ${pair.test.id} disappeared on re-import; registration must be deterministic`,
          );
          return undefined;
        }
        hookFailure = await this.realms.enterScopes(realm, registered);
        if (hookFailure !== undefined) return undefined;
        const attempt = await this.runAttempt(pair, registered, realm, attemptIndex, {
          kind: 'ordinary',
        });
        attempts.push(attempt);
        this.options.events?.onAttempt?.(pair, attempt);
        if (isFailedStatus(attempt.status) || attempt.expectedFailure?.error !== undefined) {
          // A failed realm is never reused, but afterAll still runs for every
          // scope whose beforeAll started in it. A body that skipped itself
          // left the suite instance as it found it, so the next test keeps it;
          // one that failed as expected still failed.
          await this.realms.leave(realm);
          realm = null;
        }
        return attempt;
      },
      () => !this.engine.startupFailed,
    );

    this.emit(unitResult(pair, finalStatus, attempts, hookFailure));
    return realm;
  }

  // --- setup tests ---

  /** Runs one setup pair to completion, persisting staged sessions on success. */
  async runSetupUnit(pair: TestTargetPair, freshRegistration?: ModuleRegistration): Promise<void> {
    await preloadVitestExpectIfNeeded();
    this.pairStarted(pair);
    const file: FileRef = { file: pair.test.file, absolutePath: path.resolve(this.config.projectRoot, pair.test.file) };
    const attempts: AttemptRecord[] = [];
    let hookFailure: SerializedError | undefined;

    const finalStatus = await runWithRetries(
      pair.options.retries + 1,
      this.interruptSignal,
      async (attemptIndex) => {
        this.options.events?.onAttemptStart?.(pair, attemptIndex);
        const realm =
          attemptIndex === 0 && freshRegistration !== undefined
            ? this.realms.adopt(freshRegistration, file)
            : await this.realms.create(file);
        const registered = findRegistered(realm, pair.test);
        if (registered === undefined) {
          this.recordDisappeared(`setup ${pair.test.id} disappeared on re-import`);
          return undefined;
        }
        hookFailure = await this.realms.enterScopes(realm, registered);
        if (hookFailure !== undefined) {
          await this.realms.leave(realm);
          return undefined;
        }
        const staging = new SessionStaging(pair.test.sessions);
        const attempt = await this.runAttempt(pair, registered, realm, attemptIndex, {
          kind: 'setup',
          staging,
        });
        attempts.push(attempt);
        // Sent before teardown and the session saves, as in runOrdinaryPair:
        // a crash in either then lands on this attempt instead of erasing it.
        this.options.events?.onAttempt?.(pair, attempt);
        await this.realms.leave(realm);
        if (attempt.status === 'passed') {
          for (const [name, saved] of staging.entries()) {
            await this.options.sessionStore.save(name, saved.identity, saved);
          }
        }
        return attempt;
      },
      () => !this.engine.startupFailed,
    );

    this.emit(unitResult(pair, finalStatus, attempts, hookFailure));
  }


  /** Runs one attempt to completion (SerialHost). */
  /**
   * Runs one attempt under its AI trace scope, so every model call the
   * attempt makes is attributed to this test, target, and attempt.
   */
  runAttempt(
    pair: TestTargetPair,
    registered: RegisteredTest,
    realm: Realm,
    attemptIndex: number,
    context: AttemptContext,
  ): Promise<AttemptRecord> {
    return withAiTraceScope(
      {
        test: pair.test.titlePath.join(' › '),
        testId: pair.test.id,
        target: this.target.name,
        agent: pair.agent,
        attempt: attemptIndex,
      },
      async () => {
        try {
          // The test sees the attempt published for it even where the suite was started by code `outsideAttempt` runs.
          return await inLoadOf(realm.registration, () => insideAttempt(() => this.executeAttempt(pair, registered, realm, attemptIndex, context)));
        } finally {
          this.options.events?.onAttemptEnd?.();
        }
      },
    );
  }

  private async executeAttempt(
    pair: TestTargetPair,
    registered: RegisteredTest,
    realm: Realm,
    attemptIndex: number,
    context: AttemptContext,
  ): Promise<AttemptRecord> {
    const attemptId = uuidv7();
    const recordings = pairRecordings(pair, attemptIndex);
    const { trace, video } = recordings;
    const startedAt = timestamp();
    const startedMs = Date.now();
    // Serial members borrow the group's shared session, open state, artifact
    // directory, and prior-step context; every other attempt owns its own.
    const shared = context.kind === 'serial' ? context.shared : undefined;
    const onProgress = this.options.events?.onProgress;
    let openSession: TargetSession | null = null;
    // Secret values the session has seen never enter an error record or a
    // step label; the ledger is live, so a value resolved mid-attempt is
    // covered too. Before a session opens, the static values still are.
    const redact = (text: string): string => redactForSession(openSession ?? undefined, this.config.allSecrets, text);
    const redactCut = (text: string): string => (openSession === null ? processSecrets : sessionLedger(openSession, this.config.allSecrets)).redactCut(text);
    // Set once the test clock exists, before the first step that could wait.
    let holds: AttemptHolds | undefined;
    let heldTools: HeldTestTools | undefined;
    const hold = this.options.hold;
    const steps = new StepRecorder(attemptId, {
      ...(hold === undefined
        ? {}
        : {
            hold: {
              ask: (request: StepHoldRequest, signal: AbortSignal) => {
                if (request.kind === 'pause' && this.config.ci) {
                  throw new TestError(
                    'PAUSE_UNAVAILABLE',
                    withHint(
                      "a test can't be paused while CI is set, since there isn't anyone to resume it",
                      'remove the screen.pause() call before you commit',
                    ),
                  );
                }

                return holds?.hold(request, signal) ?? Promise.resolve();
              },
              steps: hold.steps && context.kind !== 'setup' && attemptIndex === 0,
            },
          }),
      maxEventsPerStep: this.config.limits.maxEventsPerStep,
      projectRoot: this.config.projectRoot,
      redact,
      redactCut,
      ...(onProgress === undefined
        ? {}
        : { onProgress: reportProgress(attemptId, attemptIndex, (progress) => onProgress(pair, progress), shared?.attemptId) }),
    });
    // Agent prompts quote completed steps as prior context. Serial-group
    // members prepend the steps earlier members already contributed.
    const priorSteps =
      shared === undefined
        ? () => steps.completed()
        : () => [...shared.priorSteps, ...steps.completed()];
    const secondaryErrors: SerializedError[] = [];
    const attemptAbort = new AbortController();
    const onInterrupt = () => attemptAbort.abort();
    this.interruptSignal.addEventListener('abort', onInterrupt, { once: true });
    // Aborted in `finally`, so it fires once the attempt has ended on any path
    // and an executor holding per-attempt state has one signal to release it
    // on. Its own controller rather than `attemptAbort`, which only fires on
    // interrupt and timeout, and which the session still reads during
    // teardown. Serial members share the group's executor memory the way they
    // share its ledger.
    const attemptEnd = new AbortController();
    const attempt: ExecutorAttempt = {
      testId: pair.test.id,
      attemptId,
      titlePath: pair.test.titlePath,
      index: attemptIndex,
      signal: attemptEnd.signal,
      memory: shared?.memory ?? new Map<string, unknown>(),
    };

    const artifacts = createAttemptArtifacts({
      artifactsRoot: this.artifactsRoot,
      // Serial members share the group's session, and therefore its artifact
      // directory; registering under their own would not resolve on disk.
      segments:
        shared?.artifactSegments ??
        attemptSegments(
          this.rerunDir,
          resultSegment({ id: resultId(pair.test.id, this.target.name, pair.agent, pair.repeat), file: pair.test.file, titlePath: pair.test.titlePath }),
          attemptIndex,
        ),
      // A serial member's artifacts land on the group attempt, so their ids name the member they are the part of.
      // The report reads `<member id>:artifact:<n>` back to find which member wrote an app log file (`ownersOf`).
      attemptId: context.kind === 'serial' ? context.memberId : attemptId,
      currentStepId: () => steps.currentStepId,
      ...(this.config.artifactStore === undefined ? {} : { store: this.config.artifactStore }),
      ledger: () => (openSession === null ? undefined : sessionLedger(openSession, this.config.allSecrets)),
      // A serial member's artifacts are filed under the group attempt in the
      // report, so that is the attempt a store must see for them.
      identity: { runId: this.runId, testId: pair.test.id, attemptId: shared?.attemptId ?? attemptId },
    });

    // Serial members share one artifact directory, so the files each names after a context start with its own id.
    const filePrefix = shared === undefined ? '' : `${attemptId}-`;
    /** The contexts the test makes beside its own with `launch()`. */
    using guests = new AttemptGuestSessions(steps, artifacts, { keep: video?.keep, trace, filePrefix, cleanupTimeout: this.config.cleanupTimeout });
    this.activeGuests = guests;

    const record: AttemptRecord = {
      id: attemptId,
      index: attemptIndex,
      status: 'passed',
      startedAt,
      durationMs: 0,
      steps: [],
      artifacts: artifacts.records,
      secondaryErrors,
      trace,
      cleanup: 'complete',
    };

    let failure: E2EError | undefined;
    let failurePhase: AttemptPhase | undefined;
    /** The line the step that threw `failure` reported, read off what was thrown: classifying a string keeps no trace of it. */
    let failureSource: SerializedError['source'];
    /** Set when the body (or a beforeEach) skipped the test with `test.skip(...)` or `test.fixme(...)`. */
    let skipped: CaughtRuntimeSkip | undefined;
    /** Why the attempt is expected to fail: the `fail` option, else the first `test.fail(...)` that marked it. */
    let expectedFailure = pair.options.expectedFailure;
    let phase: AttemptPhase = 'launch';
    /** Moves the attempt to `next`, and the steps it records into the hook they run in (none for the body). */
    const enter = (next: AttemptPhase): void => {
      phase = next;
      steps.phase = next === 'beforeEach' || next === 'afterEach' ? next : undefined;
      steps.holdable = next === 'beforeEach' || next === 'body';
    };
    let timedOut = false;
    // The polls the fixtures, the beforeEach hooks, and the body start.
    const bodyPolls = new PollScope('the test body');
    // Captured the moment the primary failure lands: steps that pass later —
    // afterEach cleanup, teardown — must not confirm traces the failure
    // implicated (a cleanup assertion says nothing about the failed flow).
    let lastVerifiedAtFailure = -1;
    // What had been verified when the body ended with an uncaught app error:
    // an afterEach assertion that passes later says nothing about the flow
    // that threw, whether the verdict is the app error or a teardown failure,
    // and the app error implicates what the body replayed in either case.
    let verifiedAtAppError: number | undefined;
    // Whether any failure, primary or later, says something about the app:
    // one where no model answered does not, but an afterEach assertion
    // failing after it still implicates the flows nothing confirmed.
    let implicatesUnconfirmed = false;
    // The first failure is the verdict; whatever lands after it, a teardown
    // that also threw or a rejection surfacing late, is kept beside it.
    const recordFailure = (cause: unknown, atPhase: AttemptPhase): void => {
      const classified = classifyError(cause);
      const stepSource = steps.sourceOf(cause);
      if (!isModelUnreachable(classified)) implicatesUnconfirmed = true;
      if (failure !== undefined) {
        secondaryErrors.push(
          serializeError(classified, { phase: atPhase, projectRoot: this.config.projectRoot, redact, stepSource }),
        );
        return;
      }
      lastVerifiedAtFailure = verifiedAtAppError ?? steps.lastVerifiedStepIndex;
      failure = classified;
      failurePhase = atPhase;
      failureSource = stepSource;
    };
    // One more look at the app the moment the failure lands: what the screen
    // held then is the evidence the message lacks. Taken before teardown, so
    // an `afterEach` that navigates away or resets state cannot replace it.
    // Once per attempt: a screen that yielded nothing within the budget is
    // not asked again, so a hung app costs the budget once.
    let evidenceTried = false;
    const captureEvidence = async (error = failure): Promise<void> => {
      if (error === undefined || evidenceTried || openSession === null || this.interruptSignal.aborted) return;
      // An exploration refused before its first step would capture an unrelated screen.
      if (inMemory !== undefined && error.code === 'UNSUPPORTED_CAPABILITY' && steps.all().length === 0) return;
      evidenceTried = true;
      const evidence = await captureFailureEvidence({
        session: openSession,
        error,
        ownStep: isOwnStep(steps.all().findLast((step) => step.status !== 'passed') ?? {}),
        ledger: sessionLedger(openSession, this.config.allSecrets),
        config: this.config,
        artifacts: artifacts.sink,
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: this.interruptSignal,
      }).catch(() => undefined);
      if (evidence !== undefined) record.failure = evidence;
    };
    const inMemory = this.options.inMemory?.file === pair.test.file ? this.options.inMemory : undefined;
    let contextRecordings: ContextRecordings | undefined;

    // A rejection nobody caught, handed in by the process while this attempt
    // is in flight. Set while the body's race is pending, so the rejection
    // ends the body like a timeout; at any other point it is recorded against
    // the phase it landed in, beside a failure already there.
    let cutBody: ((cause: unknown) => void) | undefined;
    let endBudget: (() => void) | undefined;
    this.strayFailure = (cause) => {
      if (cutBody !== undefined) {
        attemptAbort.abort();
        cutBody(cause);
        return;
      }
      recordFailure(cause, phase);
    };

    try {
      // Before the session launches: a fixture rule the test breaks fails the
      // attempt with nothing set up. What the body and these hooks name
      // decides which fixtures of the test's own chain the attempt sets up.
      const fixturePlan = planAttemptFixtures(this.target, registered, {
        beforeEach: this.realms.hooksFor(realm, registered, 'beforeEach'),
        afterEach: this.realms.hooksFor(realm, registered, 'afterEach'),
      });
      const session =
        shared?.session ??
        (await this.launchSession({ attemptId, session: pair.options.session, recordings }, artifacts.dir, attemptAbort.signal, record));
      openSession = session;
      // Whether the session reports errors is known once its handle opens: a test that fails on them needs one that does.
      requireAppErrors(pair, this.target, session);
      // Replays key on the URL the handle opened unless the target names its identity.
      if (inMemory === undefined && this.config.cache.mode !== 'off') {
        contextRecordings = new ContextRecordings({
          cache: this.config.cache,
          projectRoot: this.config.projectRoot,
          projectId: this.config.projectId,
          testId: pair.test.id,
          target: replayIdentity(this.target, undefined, session.baseUrl),
          replay: attemptIndex === 0,
          recordings: this.storedRecordings,
        });
      }
      const cache = contextRecordings?.cache();
      // A serial group's session serves one member at a time; what the app
      // logs from here is this attempt's.
      session.appLog.route((event, at) => {
        if (heldTools?.runningCall !== true) {
          steps.recordAppEvent(event, at);
          return;
        }

        // While `e2e mcp` runs a call on the held test, the trace leaves the app's lines out; `app.logs` keeps them, since the call's code reads the test's.
        if (event.kind === 'log') {
          steps.appLogs.push(event.entry, at);
        }
      });
      // A download is the attempt's whoever triggered it: a held test's tool call included.
      routeDownloads(session, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(session, this.config.allSecrets));
      session.screens.route((observation) => {
        if (heldTools?.runningCall === true) {
          return;
        }

        steps.recordScreen(() =>
          traceScreen(observation, {
            ledger: sessionLedger(session, this.config.allSecrets),
            maxBytes: this.config.limits.maxObservationBytes,
            appOrigin: session.baseUrl?.origin,
            appBase: session.baseUrl,
          }),
        );
      });

      // The runner's watchdog keeps the test deadline too: it hears each move and what is left.
      const announce = (remainingMs?: number): void =>
        this.options.events?.onAttemptDeadline?.(pair, { index: attemptIndex, id: attemptId, startedAt, timeoutMs: timeout.timeoutMs, ...(remainingMs === undefined ? {} : { remainingMs }) });
      const budget = new AttemptBudget(attemptAbort.signal, new Deadline(pair.options.timeout));
      endBudget = () => budget.end();
      const timeout = new AttemptTimeout(budget, pair.options.timeout, steps, announce);
      announce();
      const saveSession =
        context.kind !== 'setup'
          ? undefined
          : async (name: string): Promise<void> => {
              if (session.captureState === undefined) {
                throw new ConfigurationError(
                  'UNSUPPORTED_CAPABILITY',
                  `target "${this.target.name}" has no engine storage capability for session.save()`,
                );
              }
              const signal = budget.signal;
              const state = await session.captureState({ signal, timeoutMs: this.config.actionTimeout, origin: 'test' });
              if (signal.aborted) throw abortError(signal, cancelledError);
              context.staging.stage(
                name,
                state,
                carriedSecrets(sessionLedger(session, this.config.allSecrets), this.config.allSecrets),
                targetIdentity(this.target, session.baseUrl),
              );
            };
      const onEvent = this.options.onEvent;
      const notice = onEvent === undefined ? undefined : (message: string): void => onEvent({ type: 'notice', message });
      const environment = {
        config: inMemory?.agents === undefined ? this.config : { ...this.config, agents: inMemory.agents },
        target: this.target,
        session,
        steps,
        budget,
        runId: this.runId,
        attemptId,
        attempt,
        artifacts: testArtifacts(this.config, pair, this.writtenScreenshots, artifacts.sink),
        priorSteps,
        agentContext: pair.options.agentContext,
        agent: pair.agent,
        saveSession,
        ...(cache === undefined ? {} : { cache }),
        debug: this.engine.debug,
        models: this.models,
        services: this.services,
      };
      await preloadAgentIfNeeded();
      const engine = this.engine;
      const { fixtures: builtIns, agentRuntime } = createFixtures({
        ...environment,
        launch: createLaunch(environment, {
          config: this.config, headed: this.options.headed, reserveHost: this.options.reserveHost,
          guests,
          onLaunchCleanup: (error) => {
            record.cleanup = 'failed';
            secondaryErrors.push(error);
          },
          sessions: consumedSessions(pair.options),
          restore: (name, guestSession) => this.options.sessionStore.load(name, targetIdentity(this.target, guestSession.baseUrl)),
          recordings: contextRecordings,
          engine,
          failOnAppError: failsOnAppError(pair, this.target),
          servicesForTarget: this.options.servicesForTarget,
          ...(notice === undefined ? {} : { notice }),
        }),
      });
      if (hold !== undefined) {
        const loadTools = async (): Promise<HeldTestTools> => {
          const { HeldTestTools } = await import('./worker/held-test-tools.ts');
          return heldTools ??= new HeldTestTools({
            output: this.config.output,
            runtime: { ...agentRuntime, artifacts: artifacts.sink },
            runId: this.runId,
            target: this.target,
            headed: this.options.headed,
            runRecordsVideo: video !== undefined,
            notice,
            services: this.services,
          });
        };
        // Stepped runs must send the hold before a body that omitted await can cancel it.
        if (hold.steps) await loadTools();
        const screens = {
          ledger: sessionLedger(session, this.config.allSecrets),
          maxBytes: this.config.limits.maxObservationBytes,
          appOrigin: session.baseUrl?.origin,
          appBase: session.baseUrl,
        };

        holds = holdAttemptSteps({
          timeout,
          signal: attemptAbort.signal,
          attempt: {
            target: this.target.name,
            testId: pair.test.id,
            agent: pair.agent,
            repeat: pair.repeat,
            title: pair.test.titlePath.join(' › '),
          },
          ask: async (step, signal, readScreen) => hold.ask(
            step,
            signal,
            {
              readScreen,
              readLogs: () => Promise.resolve(numberedAppLogLines(steps.all(), steps.appLog(), 'text').map(({ line }) => line)),
            },
            heldTools ?? await loadTools(),
          ),
          readScreen: (signal: AbortSignal) => readHeldScreen(session, { signal, timeoutMs: this.config.actionTimeout, origin: 'test' }, screens),
        });
      }
      // `expect.poll` and `expect.soft` take no fixture, so the attempt they
      // run on is published here and cleared when `attemptEnd` fires in `finally`.
      const soft = new SoftFailures();
      publishAttempt(
        {
          attemptId,
          step: attemptStep(steps, budget),
          testKind: pair.test.kind,
          assertionTimeout: this.config.assertionTimeout,
          toPass: this.config.toPass,
          recordSecondaryError: (error) => {
            secondaryErrors.push(serializeError(error, { phase, projectRoot: this.config.projectRoot, redact, stepSource: steps.sourceOf(error) }));
          },
          budget,
          soft,
          ...(context.kind === 'ordinary'
            ? {
                expectFailure: (reason: string) => {
                  if (phase === 'afterEach') throw lateExpectedFailureError();
                  expectedFailure ??= reason;
                },
              }
            : {}),
          setTimeout: (update) => {
            if (phase !== 'beforeEach' && phase !== 'body') return 'teardown';
            return timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended';
          },
        },
        attemptEnd.signal,
      );

      const fixtures = fixturePlan.open({ builtIns, pool: this.workerFixtures, signal: attemptAbort.signal });

      /**
       * Steps and polls the body left running when it settled were not
       * awaited. A step is recorded as failed at its call, cancelled through
       * the attempt signal the way a timeout cancels the body, and waited for
       * within one cleanup budget, so teardown starts on a quiet session.
       * Left alone, such a step would fail once the session closed with
       * nobody to catch it and take the worker down. A poll is cancelled
       * alone; left alone, its timeout would fail whatever ran then. Pauses
       * are refused after this point, so a later call from code the test
       * didn't await fails the attempt right away.
       * Returns their errors, steps first.
       */
      const abandonNotAwaited = async (): Promise<TestError[]> => {
        if (attemptEnd.signal.aborted) return [];
        const pollsNotAwaited = bodyPolls.close();
        // Both fail their steps now; the sessions' close is waited for below, after the test's own steps are cut.
        const guestsAbandoned = guests.abandonRunning();
        const stepsNotAwaited = steps.abandonRunning();
        steps.holdable = false;
        if (stepsNotAwaited !== undefined) {
          attemptAbort.abort();
          await withTimeout(
            steps.settleAbandoned(),
            this.config.cleanupTimeout,
            () => new Error('abandoned steps did not settle'),
          ).catch(() => undefined);
        }
        return [stepsNotAwaited, ...(await guestsAbandoned), pollsNotAwaited].filter((error) => error !== undefined);
      };
      const mainWork = async (): Promise<void> => {
        try {
          await fixtures.run((next, owner) => {
            timeout.checkSetup();
            enter(next);
            steps.owner = owner;
          }, attemptAbort.signal);
        } catch (cause) {
          // The body's own failure stays the verdict; the step it abandoned
          // and the soft failures it kept are noted beside it. A skip leaves
          // its soft failures to be settled after the race, and a step or
          // poll it left running is not one.
          const notAwaited = await abandonNotAwaited();
          if (isRuntimeSkip(cause)) throw cause;
          for (const secondary of [...notAwaited, soft.close(redact)]) {
            if (secondary !== undefined) {
              secondaryErrors.push(serializeError(secondary, { phase: 'body', projectRoot: this.config.projectRoot, redact }));
            }
          }
          throw cause;
        }
        const [notAwaited, ...moreNotAwaited] = await abandonNotAwaited();
        for (const secondary of moreNotAwaited) {
          secondaryErrors.push(serializeError(secondary, { phase: 'body', projectRoot: this.config.projectRoot, redact }));
        }
        if (notAwaited !== undefined) throw notAwaited;
        // Soft failures fail the attempt once the body has settled, before
        // `afterEach`; a soft matcher in a hook finds collection closed and throws.
        const softFailure = soft.close(redact);
        if (softFailure !== undefined) throw softFailure;
      };

      // The interrupt is raced here, not only threaded through the fixtures:
      // a body that is not touching the harness at that moment (a plain
      // sleep, a third-party call) would otherwise hold the attempt until its
      // own timeout — minutes, on a device target. The abandoned body goes
      // down with the worker process; the attempt records the interrupt and
      // moves to cleanup.
      const work = this.options.isolated
        ? withAbort(
            runInPollScope(bodyPolls, mainWork),
            this.interruptSignal,
            () => new E2EError('interrupted', 'INTERRUPTED', interruptedInPhase(this.interruptSignal, phase)),
          )
        : runInPollScope(bodyPolls, mainWork);
      const body = Promise.race([
        work,
        new Promise<never>((_, reject) => {
          cutBody = reject;
        }),
      ]);
      try {
        const onTimeout = (): Error => {
          timedOut = true;
          attemptAbort.abort();
          return new TestTimeoutError(`test timed out after ${timeout.timeoutMs} ms in phase ${phase}`);
        };
        const bodyWork = this.engine.debug.time('test.body', () => timeout.race(body, onTimeout));

        await bodyWork.finally(() => {
          heldTools?.end(new ConfigurationError(
            'NO_SESSION',
            this.interruptSignal.aborted ? 'the run was interrupted' : 'the test attempt ended',
          ));
        });
      } catch (cause) {
        // The race has settled: a rejection surfacing while the evidence is
        // captured is recorded, not aimed at it.
        cutBody = undefined;
        // A body cut short may have been awaiting its polls; they end with it.
        bodyPolls.close();
        // `skipRunningTest` has already refused the cases that may not skip.
        if (isRuntimeSkip(cause)) skipped = cause;
        else {
          recordFailure(cause, phase);
          await captureEvidence();
        }
      }
      cutBody = undefined;
      await guests.quiesce();
      // A promise the body rejected and never awaited reaches the process
      // once the microtasks drain, which is after the body settled but before
      // the next turn of the event loop; waiting that turn out lands it on
      // this attempt instead of between two.
      await new Promise<void>((resolve) => setImmediate(resolve));
      // A body that skipped itself, timed out, or was interrupted never
      // closed its soft failures; they are settled here so teardown starts
      // with the collection closed either way, and a soft matcher in a hook
      // throws. A soft failure is sticky: it fails an attempt that then
      // skipped, and sits beside a timeout or interrupt that came first.
      const lateSoft = soft.close(redact);
      if (lateSoft !== undefined) {
        recordFailure(lateSoft, 'body');
        await captureEvidence();
      }
      // A callback the surface ran for the body (a request interceptor, a
      // dialog handler) fails on a path no step awaits; one that failed after
      // the last step is collected here, so it is the verdict instead of the
      // next attempt's surprise. Evidence is taken now, before a teardown
      // navigates away from the page the callback saw.
      for (const cause of await guests.settlePhase(this.engine.settleAttempt(session))) {
        recordFailure(cause, 'body');
        await captureEvidence();
      }
      // An error the app threw during the body fails the test only once
      // teardown is over, since one thrown there counts too and a teardown
      // failure comes first. The screen it threw on is the one to look at,
      // so the evidence is taken now, before a teardown navigates away.
      if (failure === undefined && skipped === undefined && failsOnAppError(pair, this.target)) {
        const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
        if (appErrors !== undefined) {
          verifiedAtAppError = steps.lastVerifiedStepIndex;
          implicatesUnconfirmed = true;
          await captureEvidence(appErrors);
        }
      }

      enter('afterEach');
      // Each teardown gets its own cleanup budget: a body that timed out or
      // was cancelled must not leave the hook with dead fixtures, and a hook
      // that overruns has its own operations cancelled, not the next hook's.
      // Only a run interrupt still cuts cleanup short. Fixture teardowns
      // follow the hooks, last set up first, and fail the attempt like them.
      const teardowns = fixtures.cleanup();
      for (const teardown of teardowns) {
        const hookAbort = budget.enter(this.interruptSignal, this.config.cleanupTimeout);
        try {
          await runHook(teardown.label, teardown.run, new AttemptTimeout(budget, this.config.cleanupTimeout, steps), () =>
            hookAbort.abort(),
          );
        } catch (cause) {
          recordFailure(cause, 'afterEach');
        }
      }
      // Flush callbacks twice even with no teardown. Only user code between the flushes calls for another environment read.
      const settled = this.engine.settleAttempt(session, { refreshFacts: teardowns.length > 0 });
      for (const cause of await guests.settlePhase(settled)) recordFailure(cause, 'afterEach');

      // Read once every hook and teardown settled, so an error the app threw
      // during an `afterEach` counts too. The failure that came first, a
      // skip, or an interrupt stays the verdict. The clients the test
      // launched and left open close first, so an error one reports while it
      // closes counts as it would have had the test disposed of it.
      if (failure === undefined && skipped === undefined && !this.interruptSignal.aborted && failsOnAppError(pair, this.target)) {
        await guests.closeAll();
        const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
        if (appErrors !== undefined) {
          recordFailure(appErrors, verifiedAtAppError === undefined ? 'afterEach' : 'body');
        }
      }
    } catch (cause) {
      recordFailure(cause, phase);
    } finally {
      bodyPolls.close();
      this.strayFailure = undefined;
      this.lastAttemptTestId = pair.test.id;
      attemptEnd.abort();
      endBudget?.();
      this.interruptSignal.removeEventListener('abort', onInterrupt);
      // The verdict is reached before the session closes: nothing after this
      // point changes it, and the close reads it to decide what the attempt's
      // recording is worth.
      if (failure === undefined && skipped !== undefined) {
        record.status = 'skipped';
        record.skip = { cause: skipped.cause, reason: recordedText(skipped.reason, redact, 8192) };
      } else if (failure === undefined) {
        record.status = 'passed';
      } else {
        record.status = classifyAttemptStatus(failure, timedOut, this.interruptSignal.aborted);
        record.error = serializeError(failure, { phase: failurePhase ?? phase, projectRoot: this.config.projectRoot, redact, stepSource: failureSource });
        // A failure outranks the skip; the reason stays beside it.
        if (skipped !== undefined) record.skip = { cause: skipped.cause, reason: recordedText(skipped.reason, redact, 8192) };
        // A failure that first landed in teardown has had no look yet.
        await captureEvidence();
      }
      // The cache below still settles on what the attempt did, read off `failure`.
      settleExpectedFailure(record, expectedFailure, {
        serialize: (error) => serializeError(error, { phase: 'body', projectRoot: this.config.projectRoot, redact }),
        redact,
      });
      const missing = context.kind === 'setup' && record.status === 'passed' ? context.staging.missing() : [];
      if (missing.length > 0) {
        record.status = 'failed';
        record.error = serializeError(
          new E2EError('test', 'SESSION_CONTRACT', `setup must save each declared session exactly once; missing: [${missing.join(', ')}]`),
          { phase: 'body' },
        );
      }
      const cleanupFailure = (cause: unknown) => {
        record.cleanup = 'failed';
        secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: this.config.projectRoot, redact }));
      };
      for (const cause of await heldTools?.settleRecordings() ?? []) cleanupFailure(cause);

      // A serial member's recording ends with the member, not the group.
      if (openSession !== null && shared !== undefined) {
        await this.engine.stopRunningRecording(openSession, artifacts.sink, cleanupFailure);
      }
      if (openSession !== null && shared === undefined) {
        await this.engine.closeSession(openSession, { video: videoDisposition(video, record.status), holdSecrets: guests.holdSecrets }, artifacts.sink, cleanupFailure);
      }
      if (openSession !== null) {
        const environment = openSession.environment.read(redact);
        if (environment !== undefined) record.environment = environment;
      }
      for (const cause of await guests.settle(record.status)) cleanupFailure(cause);
      this.activeGuests = undefined;
      // What a shared session's app logs from here waits for the next member,
      // as the trace's alone: that member's `app.logs` starts empty.
      openSession?.appLog.route(undefined, { traceOnly: true });
      openSession?.downloads.route(undefined);
      openSession?.screens.route(undefined);
      steps.appLogs.close();
      // Read with the ledger as the attempt ends, before the contexts stop sharing their secrets with it.
      if (keepsTrace(record)) {
        try {
          await writeAppLogFile(artifacts.sink, `${filePrefix}default`, steps.appLogs.lines());
        } catch (cause) {
          cleanupFailure(cause);
        }
      }
    }

    // Size and digest land asynchronously; the record is read right after.
    await artifacts.settle();
    record.durationMs = Date.now() - startedMs;
    record.steps = [...steps.all()];
    const appLog = steps.appLog();
    if (appLog.length > 0) record.appLog = [...appLog];

    // Settled only after the status is classified. An interrupted attempt
    // implicates nothing: it writes nothing and evicts nothing, so Ctrl-C can
    // never evict a good entry. On a failure, confirmation stops at what had
    // been verified when the failure landed; later teardown steps prove
    // nothing about the flow. An attempt whose every failure is that no model
    // answered implicates nothing unconfirmed, so a provider outage evicts no
    // entry.
    if (contextRecordings) {
      const settlement =
        record.status === 'interrupted'
          ? undefined
          : {
              lastVerifiedStepIndex: failure === undefined ? steps.lastVerifiedStepIndex : lastVerifiedAtFailure,
              implicatesUnconfirmed: failure === undefined || implicatesUnconfirmed,
            };
      const writes = await contextRecordings.settle(settlement);
      for (const step of record.steps) {
        const write = writes.get(step.index);
        if (step.cache !== undefined && write !== undefined) step.cache.write = write;
      }
    }
    return record;
  }
}
