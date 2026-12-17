/** Shared engine startup, isolated session handles, storage, and recording cleanup. */

import type { EngineStorageData, EngineRuntime } from '../engine/index.ts';
import { diagnosticCall, type TargetSession, type EngineCall, type SessionVideoSegment } from '../engine/surface.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { ConfigurationError, InfrastructureError, translateEngineError } from '../internal/errors.ts';
import { DebugTrace } from '../internal/debug.ts';
import { engineApp } from '../config/app.ts';
import { abortError, cancelledError, NEVER_ABORTS, waitAtMost, withAbort, withScopedBudget } from '../internal/time.ts';
import { createHandleSession, type SessionEvent } from '../engine/session.ts';
import type { ArtifactSink } from './client.ts';
import { adoptSecrets, registerDerivedSecrets, releaseSessionLedger, resolveSecretValue, sessionLedger, type SavedSecrets } from './secrecy.ts';
import { EngineError } from '../engine/contract.ts';
import { hostedVideoUrl } from '../internal/urls.ts';
import { availability, type ReserveHost } from './reservations.ts';
import { sessionRecordings } from './recordings.ts';

/** Settings shared by all clients of one engine runtime. */
export interface EngineHostOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  /** Optional engine-owned resource to start the runtime with. */
  readonly resource?: unknown;
  readonly overrides?: object | undefined;
  readonly reserveHost: ReserveHost;
  /** A dedicated host must keep its slot while engine work outlives its deadline. */
  readonly track?: (work: Promise<unknown>) => void;
  readonly interruptSignal: AbortSignal;
  readonly debug?: DebugTrace;
  /**
   * Where the engine's notices go, as the engine wrote them: the listener
   * names the target, as the runner and `e2e mcp` do, and
   * a program's own ear on each handle (`launch({ onEvent })`).
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
}

type VideoPolicy = 'required' | 'best-effort';

export interface SessionPlan {
  readonly onEvent?: EngineHostOptions['onEvent'];
  readonly holdSecrets?: SessionClose['holdSecrets'];
  readonly overrides?: object | undefined;
  /** Opaque identity passed through to the engine. */
  readonly attemptId: string;
  /** Resolve saved state after opening the handle and checking its storage support. */
  readonly session: RestoredState | (() => Promise<RestoredState>) | undefined;
  readonly traced: boolean;
  /** See `HandleSessionOptions.trackRequests`. */
  readonly trackRequests?: boolean;
  readonly video: VideoPolicy | undefined;
  readonly onVideoUnavailable?: () => void;
}

/** A captured state handed back to a launch, and the secret values the capturing session had learned. */
export interface RestoredState {
  readonly state: EngineStorageData;
  readonly secrets: SavedSecrets;
  /** Refuses the state once it can no longer be restored, such as storage past its expiry; called right before it is. */
  readonly check?: () => void;
}

/** The caller decides whether to keep a recording before closing the handle. */
export interface SessionClose {
  /** The caller may need a closed session's redactions until its other clients close. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
  readonly video: { readonly policy: VideoPolicy; readonly keep: boolean } | undefined;
}

/** Starts one runtime, opens isolated sessions, and closes their recordings and handles. */
export class EngineHost {
  readonly target: ResolvedTarget;
  readonly interruptSignal: AbortSignal;
  readonly debug: DebugTrace;
  /** The runtime is started once, including when startup fails. */
  private runtime: Promise<EngineRuntime> | undefined;
  /** Keep the actual acquisition available to close even if the launch deadline wins. */
  private acquisition?: Promise<EngineRuntime>;
  private failure?: 'startup' | 'isolation';
  private closing: Promise<void> | undefined;

  constructor(private readonly options: EngineHostOptions) {
    this.target = options.target;
    this.interruptSignal = options.interruptSignal;
    this.debug = options.debug ?? new DebugTrace(false);
  }

  private get config(): ResolvedConfig {
    return this.options.config;
  }

  /** Builds one engine call. */
  private op(timeoutMs: number, signal: AbortSignal): EngineCall {
    return { signal, timeoutMs, origin: 'test' };
  }

  /**
   * Starts the engine once, before the first
   * session. Boot work (simulators, device leases) is bounded by the launch
   * timeout but never charged against a step budget.
   */
  start(): Promise<EngineRuntime> {
    if (this.runtime) return this.runtime;
    const engine = this.target.engine;
    // Startup belongs to the host and outlives a single client's deadline.
    this.runtime = this.debug.time('engine.start', () =>
      this.lifecycle(
        `starting engine ${engine.name}`,
        this.config.launchTimeout,
        'LAUNCH_TIMEOUT',
        this.interruptSignal,
        async (signal) => {
          // Keep the acquisition even if validation fails so teardown can release it.
          this.acquisition = this.startRuntime(signal);
          const runtime = await this.acquisition;
          if (typeof runtime !== 'object' || runtime === null || typeof runtime.launch !== 'function' || typeof runtime.dispose !== 'function') {
            throw new EngineError('ENGINE_FAILURE', `engine ${engine.name}: start() must return { launch, dispose }. Replace worker.open() with runtime.launch()`, { retryable: false });
          }
          return runtime;
        },
      ),
    );
    this.runtime.catch(() => {
      this.failure = 'startup';
    });
    return this.runtime;
  }

  private async startRuntime(signal: AbortSignal): Promise<EngineRuntime> {
    const { engine } = this.target;
    if (!engine.start) return { launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined };
    return engine.start({
      app: engineApp(this.target.app),
      projectRoot: this.config.projectRoot,
      ...(this.options.overrides === undefined ? {} : { overrides: this.options.overrides }),
      getReservedResources: async (launchSignal) => {
        const reservation = this.options.reserveHost(engine.name, this.target.name);
        try {
          return (await availability(reservation, engine.name, launchSignal)).reservedResources;
        } finally {
          reservation.release();
        }
      },
      ...(this.options.resource === undefined ? {} : { resource: this.options.resource }),
      headed: this.options.headed,
      signal,
      onEvent: (event) => this.options.onEvent?.(event),
    });
  }

  get startupFailed(): boolean {
    return this.failure === 'startup';
  }

  /** A failed startup stays memoized. Only a previously live runtime can be replaced. */
  get needsReplacement(): boolean {
    return this.failure === 'isolation';
  }

  /** An incomplete teardown makes every subsequent launch on this runtime unsafe. */
  retire(): void {
    this.failure ??= 'isolation';
  }

  private checkAvailable(): void {
    if (this.needsReplacement) throw new InfrastructureError('ENGINE_FAILURE', 'cannot open another context on this runtime after an unfinished launch or failed cleanup');
  }

  /**
   * Runs one lifecycle call on the engine seam within the given budget. The
   * signal handed to `run` follows `parent` and is aborted the moment the call
   * fails, timeout included, so a hook that outlived its budget is told to
   * stop instead of running on into the retry. Synchronous throws are caught,
   * and every failure is translated onto the runner taxonomy: an engine
   * failing outside its contract is infrastructure, never a test error.
   */
  private async lifecycle<T>(
    label: string,
    timeoutMs: number,
    code: 'LAUNCH_TIMEOUT' | 'CLEANUP_TIMEOUT',
    parent: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await withScopedBudget(timeoutMs, parent, () => new InfrastructureError(code, `${label} timed out`), async (signal) => {
        if (code === 'LAUNCH_TIMEOUT' && signal.aborted) throw abortError(signal, cancelledError);
        const work = run(signal);
        this.options.track?.(work);
        if (code === 'CLEANUP_TIMEOUT') return work;
        try {
          return await withAbort(work, signal, cancelledError);
        } catch (cause) {
          // An interrupted open can still return a handle. Let it settle before releasing its parent.
          if (parent.aborted) await waitAtMost(work.catch(() => undefined), this.config.cleanupTimeout);
          throw cause;
        }
      });
    } catch (cause) {
      throw translateEngineError(cause, ` while ${label}`);
    }
  }

  /** Dispose the runtime after its clients have closed. */
  dispose(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    return this.closing ??= this.disposeRuntime(options);
  }

  private async disposeRuntime(options: { readonly reuseSignal?: AbortSignal }): Promise<void> {
    const started = this.runtime;
    if (started === undefined) return;
    await started.catch(() => undefined);
    const acquisition = this.acquisition;
    if (!acquisition) return;
    await this.lifecycle(
      'disposing the engine runtime',
      this.config.cleanupTimeout,
      'CLEANUP_TIMEOUT',
      NEVER_ABORTS,
      async (signal) => {
        const runtime = await acquisition.catch(() => undefined);
        if (typeof runtime !== 'object' || runtime === null) return;
        const timeoutMs = this.config.cleanupTimeout;
        if (typeof runtime.dispose === 'function') {
          await runtime.dispose({ signal, timeoutMs, ...(this.failure !== undefined || options.reuseSignal === undefined ? {} : { reuseSignal: options.reuseSignal }) });
        }
      },
    );
  }

  /**
   * Opens one handle on the runtime, restores the planned session, and starts
   * the planned video. A launch that fails ends what it opened;
   * `onCleanupFailure` hears when that fails too, and the launch's own error
   * is still the one thrown.
   */
  async launchSession(
    plan: SessionPlan,
    artifactsDir: string,
    signal: AbortSignal,
    onCleanupFailure: (cause: unknown) => void,
  ): Promise<TargetSession> {
    const runtime = await this.start();
    this.checkAvailable();
    const engine = this.target.engine;
    const restore = plan.session;
    const { video } = plan;
    const { session, open } = createHandleSession({
      engine,
      targetName: this.target.name,
      artifactsDir,
      traced: plan.traced,
      ...(plan.trackRequests === true ? { trackRequests: true } : {}),
      ...(this.debug.enabled ? { onTiming: this.debug.record.bind(this.debug) } : {}),
      onEvent: plan.onEvent ?? this.options.onEvent,
      redact: (text) => sessionLedger(session, this.config.allSecrets).redact(text),
    });
    const launch = <T>(label: string, run: (launchSignal: AbortSignal) => Promise<T>) =>
      this.lifecycle(label, this.config.launchTimeout, 'LAUNCH_TIMEOUT', signal, run);
    const launchOp = (launchSignal: AbortSignal) => this.op(this.config.launchTimeout, launchSignal);
    let opening = false;
    try {
      // A password provider is user code: bounded like the open it feeds, by the launch budget and the attempt's signal.
      const basicAuth = this.target.app.basicAuth === undefined
        ? undefined
        : await launch('resolving app.basicAuth', (launchSignal) => withAbort(this.resolveBasicAuth(session), launchSignal, cancelledError));
      await this.debug.time('session.launch', () =>
        launch(`opening a handle on engine ${engine.name}`, async (launchSignal) => {
          this.checkAvailable();
          opening = true;
          try {
            await open(runtime, {
              id: plan.attemptId, signal: launchSignal,
              ...(plan.overrides === undefined ? {} : { overrides: plan.overrides }),
              ...(basicAuth === undefined ? {} : { basicAuth }),
            });
          } finally {
            opening = false;
          }
        }),
      );
      if (restore !== undefined) {
        // Session restore rides the storage the handle declared; the handle
        // is open by now, so the catch below disposes it.
        const { restoreState } = session;
        if (restoreState === undefined) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${this.target.name}" has no engine storage capability for session restore: the handle engine ${engine.name} opened declares no storage`);
        }
        const saved = typeof restore === 'function' ? await restore() : restore;
        saved.check?.();
        // The values the saving session learned come back with its state, so
        // a stored value the app echoes is redacted here too.
        adoptSecrets(sessionLedger(session, this.config.allSecrets), saved.secrets);
        await launch('restoring the session', (launchSignal) => restoreState(saved.state, diagnosticCall(launchOp(launchSignal))));
      }
      if (video !== undefined && session.artifacts.startVideo === undefined) plan.onVideoUnavailable?.();
      // A required video's failure fails the launch; a default one's is swallowed.
      if (video !== undefined && session.artifacts.startVideo !== undefined) {
        const recordings = sessionRecordings(session, this.target.name);
        const starting = launch('starting the video', (launchSignal) => recordings.startAttemptVideo(launchOp(launchSignal)));
        if (video === 'required') await starting;
        else await starting.catch(() => undefined);
      }
    } catch (cause) {
      // A timed-out open can still claim a slot after its session has closed.
      if (opening) this.retire();
      await this.endAttempt(session, plan.holdSecrets).catch(onCleanupFailure);
      throw cause;
    }
    return session;
  }

  /**
   * The target's `app.basicAuth` with its password's plaintext, registered
   * for the session's and the process's redaction before the engine sees
   * it, with the base64 `username:password` an `Authorization` header
   * carries (padded and unpadded) under the same name, so its text and text
   * downloads are redacted of them. Its pixels stay as they are, since
   * nothing was typed.
   */
  private async resolveBasicAuth(session: TargetSession): Promise<{ username: string; password: string } | undefined> {
    const declared = this.target.app.basicAuth;
    if (declared === undefined) return undefined;
    const ledger = sessionLedger(session, this.config.allSecrets);
    const { username } = declared;
    const name = typeof declared.password === 'string' ? `${this.target.name}.basicAuth.password` : declared.password.name;
    const password =
      typeof declared.password === 'string' ? declared.password : await resolveSecretValue(declared.password, this.config, ledger);
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    registerDerivedSecrets(name, [password, encoded, encoded.replace(/=+$/, '')], ledger);
    return { username, password };
  }

  /**
   * Collects a failure the engine holds from a path no step awaited, within
   * the cleanup budget; the interrupt is the one thing that cuts it short.
   * The error is the test's, thrown as it was so `classifyError` keeps its
   * code: `lifecycle` would name every non-engine error an engine failure.
   */
  settleAttempt(session: TargetSession, options?: { readonly refreshFacts: boolean }): Promise<void> {
    return withScopedBudget(
      this.config.cleanupTimeout,
      this.interruptSignal,
      () => new InfrastructureError('CLEANUP_TIMEOUT', 'settling the attempt timed out'),
      (signal) => session.settle(this.op(this.config.cleanupTimeout, signal), options),
    );
  }

  /** Disposes one session's handle within the cleanup budget; the session's secrets are its own again from here. */
  private endAttempt(session: TargetSession, holdSecrets: SessionClose['holdSecrets']): Promise<void> {
    return this.lifecycle(
      'disposing the handle',
      this.config.cleanupTimeout,
      'CLEANUP_TIMEOUT',
      NEVER_ABORTS,
      (signal) => session.close(this.op(this.config.cleanupTimeout, signal)),
    ).catch((cause: unknown) => {
      this.retire();
      throw cause;
    }).finally(() => {
      const release = (): void => releaseSessionLedger(session);
      if (holdSecrets === undefined) release();
      else holdSecrets(release);
    });
  }

  /** Finish recordings before disposing the handle, even when a recording fails. */
  async closeSession(
    session: TargetSession,
    close: SessionClose,
    artifactSink: ArtifactSink,
    failure: (cause: unknown) => void,
  ): Promise<void> {
    const { video } = close;
    await this.stopRunningRecording(session, artifactSink, failure);
    if (session.artifacts.stopVideo !== undefined && video !== undefined) {
      const recordings = sessionRecordings(session, this.target.name);
      await this.stopVideo(video.policy, failure, async (operation) => {
        const segments = await recordings.stopAttemptVideo(operation, { discard: !video.keep });
        if (video.keep) registerVideos(artifactSink, segments);
      });
    }
    try {
      await this.debug.time('session.close', () => this.endAttempt(session, close.holdSecrets));
    } catch (cause) {
      failure(cause);
    }
  }

  /**
   * Stops a recording the test started with `screen.startRecording` and left
   * running, within the cleanup budget, and keeps it as the attempt's
   * artifact. One that cannot be finalized is a cleanup failure.
   */
  async stopRunningRecording(
    session: TargetSession,
    artifactSink: ArtifactSink,
    failure: (cause: unknown) => void,
  ): Promise<void> {
    const recordings = sessionRecordings(session, this.target.name);
    if (!recordings.spanRunning) return;
    try {
      await this.lifecycle(
        'stopping the recording',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => recordings.stopSpan(this.op(this.config.cleanupTimeout, signal), artifactSink),
      );
    } catch (cause) {
      failure(cause);
    }
  }

  /**
   * Stops the video the attempt started, within the cleanup budget. A
   * required video that cannot be finalized is a cleanup failure the report
   * must show; a best-effort one fails quietly.
   */
  private async stopVideo(
    policy: VideoPolicy,
    failure: (cause: unknown) => void,
    stop: (operation: EngineCall) => Promise<void>,
  ): Promise<void> {
    try {
      await this.lifecycle(
        'stopping the video',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => stop(this.op(this.config.cleanupTimeout, signal)),
      );
    } catch (cause) {
      if (policy !== 'required') return;
      failure(cause);
    }
  }

}

/**
 * Registers an attempt's kept recordings, in order: a file under its path, a
 * link by URL. An engine's own link is held to what a provider's is, an
 * http(s) URL; one that is not fails the cleanup once every other recording
 * is registered, so it costs no other video.
 */
function registerVideos(sink: ArtifactSink, segments: readonly SessionVideoSegment[]): void {
  const rejected: string[] = [];
  for (const segment of segments) {
    if ('path' in segment) {
      sink.register('video', segment.path, { startedAt: segment.startedAt });
      continue;
    }
    const url = hostedVideoUrl(segment.url);
    if (url === undefined) rejected.push(JSON.stringify(segment.url));
    else sink.link(url, { mediaType: segment.mediaType, startedAt: segment.startedAt });
  }
  if (rejected.length > 0) {
    throw new EngineError('ENGINE_FAILURE', `the engine returned a video link that is not an http(s) URL: ${rejected.join(', ')}`, { retryable: false });
  }
}
