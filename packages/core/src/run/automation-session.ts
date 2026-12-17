/** One session on a running host, with its own client, deadline, and cleanup. */
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { AgentContext } from '../agent/invocation.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { TargetSession } from '../engine/surface.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { AttemptBudget } from './budget.ts';
import type { EngineHost, SessionPlan } from './engine-host.ts';
import { createClient, preloadAgentIfNeeded, type ArtifactSink, type Client, type ClientEnvironment } from './client.ts';
import { routeDownloads } from './downloads.ts';
import { processSecrets, redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepRecorderOptions } from './steps.ts';
import { ModelAdapters } from './model-adapters.ts';

/** Files owned by the caller. Only their owner supplies a finalizer. */
interface SessionOutput {
  readonly sink: ArtifactSink;
  settle?(): Promise<void>;
}

export interface SessionOutputOptions {
  readonly id: string;
  readonly steps: StepRecorder;
  readonly ledger: () => SecretLedger | undefined;
}

interface SessionOptions {
  readonly overrides?: object | undefined;
  readonly parentBudget?: AttemptBudget;
  readonly signal: AbortSignal;
  /** Session deadline from launch, positive and finite; omit for an unlimited session. */
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: StepRecorderOptions['onProgress'];
  readonly test?: Pick<ExecutorAttempt, 'testId' | 'index' | 'titlePath'>;
  steps?(own: Required<Pick<StepRecorderOptions, 'redact' | 'redactCut' | 'signal'>>): StepRecorder;
  output(options: SessionOutputOptions): SessionOutput;
  readonly models?: ModelAdapters;
  /** Bind replay only after the engine has accepted the launch. */
  createCache?(session: TargetSession): ClientEnvironment['cache'];
  readonly agentContext?: string | undefined;
  /** An opened handle can leave a video even if client construction fails. */
  onSessionOpen?(): void;
  /**
   * Makes closing the way the session's owner cancels what runs on it.
   * Absent, a step still running at close was not awaited and fails the
   * attempt as `STEP_NOT_AWAITED`.
   */
  readonly cancelsOnClose?: {
    /** What an operation started after the close fails with. */
    readonly closed: () => E2EError;
    /** What a step still running at the close fails with; `call` is its api and, when it has one, its quoted label. */
    readonly cut: (call: string) => E2EError;
  };
  /** Classifies and redacts the errors the session's operations throw; see `StepRecorderOptions.redactThrown`. */
  readonly redactThrown?: boolean;
  /** A state an earlier session captured, or a deferred loader resolved after the handle opens. */
  readonly state?: SessionPlan['session'];
  /** The video this session records; absent records none. Kept always: a session's close records it as passed. */
  readonly video?: SessionPlan['video'] | undefined;
}

export interface AutomationSession {
  readonly runId: string;
  readonly attemptId: string;
  readonly client: Client;
  readonly environment: ClientEnvironment;
  readonly agentRuntime: AgentContext;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: ArtifactSink;
  /** The host's, the caller's, and the attempt's own cancellation together. */
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  /** Cuts the calls running on the session and refuses new ones, as `close()` does first; nothing else of the close. */
  cancel(): void;
  /** Surface failures from asynchronous engine work before continuing. */
  settle(): Promise<void>;
  close(): Promise<readonly SerializedError[]>;
}

export interface SessionHost extends Pick<SessionPlan, 'onEvent' | 'holdSecrets'> {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly engine: EngineHost;
  readonly services: Readonly<Record<string, unknown>>;
  onLaunchCleanup(error: SerializedError): void;
  /** Aborts when the host closes or its caller cancels it. */
  readonly signal: AbortSignal;
}

/** Validates session opening options before reserving the host's slot. */
function checkStandaloneOptions(host: Pick<SessionHost, 'signal'>, options: SessionOptions): void {
  if (host.signal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
}

/** A failed open cleans up its own handle. The host retires a runtime when that cleanup fails. */
export async function launchSession(
  host: SessionHost,
  options: SessionOptions,
): Promise<AutomationSession> {
  checkStandaloneOptions(host, options);
  const { config, target, engine, runId } = host;
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([host.signal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const redactCut = (text: string): string => (session === undefined ? processSecrets : sessionLedger(session, config.allSecrets)).redactCut(text);
  const steps = options.steps?.({ redact, redactCut, signal: attemptSignal }) ?? new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, redactCut, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
  });
  steps.owner = 'the session';
  const ledger = () => session === undefined ? undefined : sessionLedger(session, config.allSecrets);
  const output = options.output({ id: attemptId, steps, ledger });
  const artifacts = output.sink;
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const video = options.video;
  const failed = (cause: unknown): never => {
    for (const error of attemptErrors) host.onLaunchCleanup(error);
    throw cause;
  };
  try {
    await preloadAgentIfNeeded();
    session = await engine.launchSession(
      { attemptId, overrides: options.overrides, session: options.state, traced: false, video, onEvent: host.onEvent, holdSecrets: host.holdSecrets }, artifacts.dir, attemptSignal,
      (cause) => recordFailure(cause, 'cleanup'),
    );
  } catch (cause) { return failed(cause); }
  options.onSessionOpen?.();
  const opened = session;
  const closeOpened = () => engine.closeSession(opened, {
    video: video && { policy: video, keep: true },
    holdSecrets: host.holdSecrets,
  }, artifacts, (cause) => recordFailure(cause, 'cleanup'));
  if (attemptSignal.aborted) {
    await closeOpened();
    return failed(new InfrastructureError('CANCELLED', 'opening the session was cancelled'));
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts, () => steps.captureAttachment(), ledger);
  // A bounded session's deadline starts after the engine opens the handle.
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline, options.parentBudget);
  const { testId, titlePath, index } = options.test ?? { testId: `core:${attemptId}`, titlePath: [], index: 0 };
  const attempt: ExecutorAttempt = { testId, attemptId, titlePath, index, signal: end.signal, memory: new Map() };
  let environment: ClientEnvironment;
  let acquired: Client;
  try {
    const cache = options.createCache?.(opened);
    environment = {
      config, target, session: opened, steps, runId, attemptId, attempt, artifacts,
      priorSteps: () => steps.completed(), agent: options.agent, budget, agentContext: options.agentContext,
      models: options.models ?? new ModelAdapters((error) => recordFailure(error, 'body')), debug: engine.debug, services: host.services,
      ...(cache && { cache }),
    };
    acquired = createClient(environment);
  } catch (cause) {
    end.abort();
    await closeOpened();
    return failed(cause);
  }
  let timedOut = false;
  /** Fails a bounded session as timed out, once, and cuts whatever is still in flight. */
  const expire = (): void => {
    if (timedOut) return;
    timedOut = true;
    const timeout = new TestTimeoutError(`session timed out after ${timeoutMs} ms`);
    recordFailure(timeout, 'body');
    end.abort(timeout);
  };
  // An engine that ignores its operation's timeout, or a model call, must not
  // outlive a bounded session's deadline. One tick after it, so an operation
  // that honors the deadline reports its own failure first. A session with no
  // deadline sets no timer.
  const remaining = deadline.remaining() + 1;
  const expiry = remaining <= MAX_TIMER_MS ? setTimeout(expire, remaining) : undefined;
  expiry?.unref();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(expiry);
    // The deadline decides the outcome, not whether the timer ran before close.
    if (deadline.expired()) expire();
    let reason: E2EError | undefined;
    let abandonedStep: E2EError | undefined;
    if (options.cancelsOnClose === undefined) {
      abandonedStep = steps.abandonRunning();
    } else {
      reason = options.cancelsOnClose.closed();
      steps.nameRunning(reason, options.cancelsOnClose.cut);
    }
    end.abort(reason);
    if (abandonedStep !== undefined) recordFailure(abandonedStep, 'body');
  };
  const settle = (): Promise<void> => engine.settleAttempt(opened);
  let ending: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    ending ??= (async () => {
      cancel();
      try {
        await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'abandoned session steps did not settle'));
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      try {
        // Settling runs under the host's signal; an interrupted host still ends its attempt below.
        if (!host.signal.aborted) await settle();
      } catch (cause) { recordFailure(cause, 'body'); }
      try {
        await closeOpened();
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      // What the engine reports from here belongs to no attempt: a download routed past the settle registers into a closed record.
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      steps.appLogs.close();
      try { await output.settle?.(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      return attemptErrors;
    })();
    return ending;
  };
  return {
    runId, attemptId, client: acquired, environment, agentRuntime: acquired.agentRuntime,
    session: opened, steps, budget, artifacts, signal: attemptSignal, redact, cancel, settle, close,
  };
}
