/**
 * The live sessions shared by `e2e mcp` and `e2e session`. A session is a
 * standalone attempt or a connection to a held test.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import { openInteractiveSession } from '../agent/interactive-session.ts';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { isAgentError } from '@e2e-dev/core/lib/agent/error';
import { classifyError, ConfigurationError, E2EError, errorMessage, InfrastructureError, type ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';
import { resolveAgentTools } from '@e2e-dev/core/lib/config/agent';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import { hasResidualSensitiveUrl, navigationLabel, redactUrlsInText } from '@e2e-dev/core/lib/internal/urls';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { allocateTargetPorts } from '../run/app-ports.ts';
import { NO_HELD_TEST, type HeldTestAttachment } from '../run/step-attachment-wire.ts';
import { SharedProcesses } from '../run/process-pool.ts';
import { outputLayout } from '../run/output.ts';
import { processSecrets, registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { openStandaloneSession, type StandaloneSession } from './standalone.ts';
import { ServicePool } from './service-pool.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { selectStandaloneTest, testLocation } from '../run/standalone-test.ts';
import { createSessionCatalog, isGrammarVerb, type SessionCatalog } from '../session-tools/catalog.ts';
import { sessionFills, sessionSecretLines, sessionSecretParams } from '../session-tools/secrets.ts';
import { appLines } from './app-lines.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import type { EngineSession, LoadedConfig } from './config.ts';
import { SessionRecorder } from '../session-tools/recording.ts';
import { sessionHints, type SessionGateway, type SessionHints } from '../session-tools/surface.ts';
import { SessionRegistry } from './registry.ts';
import { describeTestOutcome } from './test-outcome.ts';
import { SessionUsage, type McpSessionSummary, type SessionEndedBy } from './usage.ts';
import {
  attachedCatalogInfo,
  standaloneCatalogInfo,
  type CallResultWithMeta,
  type CatalogInfo,
  type OpenSessionResult,
  type SessionClose,
  type SessionInfo,
} from './info.ts';
import { runCodeApi } from '../session-tools/run-code.ts';
import { actionResult, catalogLine, catalogTool, toolSignature, errorResult, firstScreenLine, invokeTool, redactResult, sessionScreen, unavailableSessionTool, type McpToolCallExtra } from '../session-tools/tools.ts';
import { validateOpenSessionOptions, type OpenSessionOptions } from './open-options.ts';

/** How long one session may live, whatever happens. */
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
/** A session nobody has touched for this long is closed, so no browser is left behind. */
const SESSION_IDLE_MS = 30 * 60 * 1000;
/** Time for cleanup after the session deadline. */
const CLOSE_GRACE_MS = 60 * 1000;
/** What a close says when no session was open. */
const NOTHING_OPEN = 'No session is open.';

interface CallFailureRecord {
  readonly code: string;
  readonly category: ErrorCategory;
}

/**
 * One call's failure, so grammar and `run_code` callbacks never share mutable
 * state across calls. A callback and the call's own result may both report
 * it, in either order; usage counts it once.
 */
interface CallFailure {
  current?: CallFailureRecord;
  counted: boolean;
}

const callFailureScope = new AsyncLocalStorage<CallFailure>();

function countCallFailure(usage: SessionUsage, call: CallFailure | undefined, code: string | undefined): void {
  if (call?.counted === true) return;
  if (call !== undefined) call.counted = true;
  usage.failed(code);
}

/** Records a failure a catalog callback reported, for the call running now when there is one. */
function reportCallFailure(usage: SessionUsage, failure: CallFailureRecord): void {
  const call = callFailureScope.getStore();
  if (call !== undefined) call.current = failure;
  countCallFailure(usage, call, failure.code);
}

interface LiveSession {
  readonly id: string;
  readonly kind: 'standalone';
  readonly target: ResolvedTarget;
  /** Where the session's config came from, as the opening summary says it. */
  readonly origin: string;
  readonly headed: boolean;
  readonly outputDir: string;
  readonly openedAt: string;
  lastActivityAt: string;
  readonly owner: StandaloneSession;
  readonly commands: ReturnType<typeof openInteractiveSession>;
  readonly screen: ScreenPresenter;
  readonly catalog: SessionCatalog;
  /** The session's recordings, when the engine records video. */
  readonly recorder: SessionRecorder | undefined;
  /** What the engine logged while the session opened its pinned app, such as that it attached to a copy already running. */
  readonly opened: readonly string[];
  /** Whether the session opened a pinned app via app.open() on startup. */
  openedApp: boolean;
  idleTimer: NodeJS.Timeout | undefined;
  actions: number;
  readonly telemetryAllowed: boolean;
  readonly usage: SessionUsage;
}

type AttachedSession = {
  readonly id: string;
  readonly kind: 'attached';
  readonly target: Pick<ResolvedTarget, 'name'>;
  readonly platform: string;
  readonly engine: { readonly name: string; readonly version: string };
  readonly headed: boolean;
  readonly openedAt: string;
  lastActivityAt: string;
  actions: number;
  readonly attachment: HeldTestAttachment;
  readonly telemetryAllowed: boolean;
  readonly usage: SessionUsage;
};

type Session = LiveSession | AttachedSession;

/** Where a session's config comes from: the project's file, or the engine package the call names. */
type ConfigSource = { readonly file: string } | { readonly engine: EngineSession };

/** What sessions opened with `engine` claim as their config: they hold no secrets, so they share it whatever the engine. */
const ENGINE_DEFAULTS = 'engine defaults, with no config file';

export interface SessionHostOptions {
  /** Supply a connector to enable attachments from the caller's working directory. */
  readonly connectAttachment?: (id: string, sessionId: string, signal: AbortSignal, cwd?: string) => Promise<HeldTestAttachment>;
  /** The absolute path of the config a session loads, without evaluating it; `configPath` overrides the server's default. */
  readonly locateConfig: (configPath: string | undefined) => string;
  /**
   * Loads the config at an absolute path fresh for each session, so an edited
   * config applies without a restart, with the project files it imports
   * loaded in `graph`, where the session's test files load too.
   */
  readonly loadConfig: (configPath: string, graph: string) => Promise<LoadedConfig>;
  /** Builds the config of a session opened with `engine`; throws where the project has a config file. */
  readonly loadEngineConfig: (session: EngineSession) => Promise<ResolvedRunConfig>;
  /** Holds what the process prints while `load` evaluates a config and registers its secrets; by default nothing is held. */
  readonly withholdOutput?: (<T>(load: () => Promise<T>) => Promise<T>) | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Whether a session shows its UI when `open_session` does not say, from `--headed`. */
  readonly headed: boolean;
  /** The target every session opens on, from `--target`; a call may still name one. */
  readonly defaultTarget?: string | undefined;
  readonly log: (level: 'info' | 'warning' | 'error', message: string) => void;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  /** How many sessions may be open at once, from `--max-sessions`; default `SESSION_BOUNDS.default`. */
  readonly maxSessions?: number | undefined;
  /** Which gateway serves the sessions, for the phrasing of replies and errors. */
  readonly gateway?: SessionGateway | undefined;
  /** Told once per `open_session`, when its session closes or its open fails. */
  readonly onSessionEnd?: ((summary: McpSessionSummary) => void) | undefined;
  /** Told whenever the set of live sessions changes. */
  readonly onSessionsChanged?: (() => void) | undefined;
  /** Told after a session finishes closing when no sessions remain admitted. */
  readonly onEmpty?: (() => void) | undefined;
}

/** Owns the live sessions, up to the server's limit, shared by `e2e mcp` and `e2e session`. */
export class SessionHost {
  private readonly sessions: SessionRegistry<Session>;
  private readonly hints: SessionHints;
  /** Sessions share app commands and keep their services until an abandoned app start has stopped. */
  private readonly apps = new SharedProcesses({ waitForAbandonedStart: true });
  /** The services sessions on the same config file share, and the order they started in. */
  private readonly services = new ServicePool();
  /** Aborts every open still running once the server shuts down, so none leaves a process behind. */
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SessionHostOptions) {
    this.hints = sessionHints(options.gateway ?? 'mcp');
    this.sessions = new SessionRegistry(this.maxSessions, this.hints.gateway);
  }

  get isOpen(): boolean {
    return this.sessions.hasLive;
  }

  /** Whether `id` names a currently live session. */
  isLive(id: string): boolean {
    return this.sessions.isLive(id);
  }

  /** Captures the session identity before a call that may outlive its attachment. */
  sessionIdentity(session: string | undefined): Pick<SessionInfo, 'id' | 'kind'> {
    const { id, kind } = this.sessions.resolve(session);
    return { id, kind };
  }

  /** True while any session is opening, live, or closing. */
  get hasAny(): boolean {
    return this.sessions.hasAny;
  }

  /** Snapshot of currently live sessions, in admission order. */
  list(): readonly SessionInfo[] {
    return this.sessions.list().map((live) => ({
      id: live.id,
      kind: live.kind,
      target: live.target.name,
      platform: live.kind === 'standalone' ? live.target.platform : live.platform,
      engine: live.kind === 'standalone' ? { name: live.target.engine.name, version: live.target.engine.version } : live.engine,
      headed: live.headed,
      actions: live.actions,
      openedAt: live.openedAt,
      lastActivityAt: live.lastActivityAt,
      ...(live.kind === 'standalone' ? { outputDir: live.outputDir } : {}),
    }));
  }

  private get maxSessions(): number {
    return this.options.maxSessions ?? SESSION_BOUNDS.default;
  }

  /** Logs a line for the operator and the client, redacted with every secret value the process knows. */
  private log(level: 'info' | 'warning' | 'error', message: string): void {
    this.options.log(level, processSecrets.redact(message));
  }

  /**
   * Opens a session and returns its metadata and opening text: the summary,
   * the catalog, and the line that names the first screen. `signal` is the
   * request's: a client that cancels it, or disconnects, aborts the open and
   * what it started.
   */
  open(options: OpenSessionOptions, signal?: AbortSignal): Promise<OpenSessionResult> {
    const { attach } = options;
    const telemetryAllowed = options.telemetry !== false;
    const headed = attach === undefined ? options.headed ?? this.options.headed : false;
    const usage = new SessionUsage(this.sessions.liveCount, headed, attach !== undefined);

    let opening: Promise<OpenSessionResult>;
    try {
      validateOpenSessionOptions(options, this.hints);
      opening = this.sessions.admit<OpenSessionResult>(async (id) => {
        const opened = attach === undefined
          ? await this.openSession(id, options, headed, telemetryAllowed, usage, signal)
          : await this.openAttachment(id, attach, options.cwd, telemetryAllowed, usage, signal);
        this.options.onSessionsChanged?.();
        return opened;
      });
    } catch (cause) {
      opening = Promise.reject(cause);
    }

    return opening.catch((cause: unknown) => {
      if (telemetryAllowed) this.options.onSessionEnd?.(usage.openFailed(classifyError(cause).code));
      if (!this.sessions.hasAny) this.options.onEmpty?.();
      throw cause;
    });
  }

  /** Closes one session, the only one when `session` is omitted, and returns what happened; a session already closing returns that close. */
  async close(reason: string, session?: string, endedBy: SessionEndedBy = 'agent'): Promise<SessionClose> {
    if (session === undefined && !this.sessions.hasLive) return { closed: false, text: NOTHING_OPEN };
    try {
      return { closed: true, text: await this.sessions.close(session, reason, (live) => this.teardown(live, reason, endedBy)) };
    } finally {
      this.options.onSessionsChanged?.();
      if (!this.sessions.hasAny) this.options.onEmpty?.();
    }
  }

  /** Closes every open session at the user's request, and keeps admitting new ones. */
  async closeOpenSessions(reason: string): Promise<SessionClose> {
    try {
      const summaries = await this.sessions.closeEvery(reason, (live) => this.teardown(live, reason, 'agent'));
      return summaries.length === 0 ? { closed: false, text: NOTHING_OPEN } : { closed: true, text: summaries.join('\n') };
    } finally {
      this.options.onSessionsChanged?.();
      if (!this.sessions.hasAny) this.options.onEmpty?.();
    }
  }

  /** Closes every session, for a server that is shutting down; undefined when none was open. */
  async closeAll(reason: string): Promise<string | undefined> {
    this.shutdown.abort();
    try {
      // One session that fails to close still leaves the others to close.
      const summaries = await this.sessions.closeAll(reason, (live) => this.teardown(live, reason, 'server').catch((cause: unknown) =>
        processSecrets.redact(`Session ${live.id} did not close cleanly (${reason}): ${errorMessage(cause)}`),
      ));
      return summaries.length === 0 ? undefined : summaries.join('\n');
    } finally {
      // An open the shutdown cancelled leaves its cleanup in the pools, and the
      // process must not exit before that cleanup stops what it started.
      await this.apps.drained();
      await this.services.drained();
    }
  }

  /** Detaches from the test or closes the standalone attempt. Returns a summary. */
  private async teardown(live: Session, reason: string, endedBy: SessionEndedBy): Promise<string> {
    const reportEnd = (): void => {
      if (live.telemetryAllowed) this.options.onSessionEnd?.(live.usage.closed(endedBy));
    };
    if (live.kind === 'attached') {
      const recording = await live.attachment.detach().finally(reportEnd);
      const summary = `Session ${live.id} closed (${reason}).`;

      return processSecrets.redact(recording === undefined ? summary : `${summary}\n${recording}`);
    }

    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);

    let saved: string | undefined;
    let ended: unknown;
    let cleanupErrors;
    try {
      await live.commands.close();
      // A recording may still be saving when the session deadline interrupts a call.
      saved = await live.recorder?.saveOnClose().catch((cause: unknown) =>
        `The running recording could not be saved: ${errorMessage(cause)}`,
      );
      ended = live.commands.signal.reason;
    } finally {
      cleanupErrors = await live.owner.close().finally(reportEnd);
    }
    const lines = [`Session ${live.id} closed (${reason}); ${live.actions} tool calls ran.`];
    if (saved !== undefined) lines.push(saved);
    if (ended !== undefined) lines.push(`The session ended with: ${errorMessage(ended)}`);
    for (const error of cleanupErrors) {
      // The teardown a test left (`afterEach`, `afterAll`) says where it failed.
      const hook = error.phase === 'afterEach' || error.phase === 'afterAll' ? ` (${error.phase})` : '';
      lines.push(`Cleanup${hook}: ${error.code}: ${error.message}`);
    }
    // Redacted here, not only at the tool boundary: closeAll writes it to stderr.
    return processSecrets.redact(lines.join('\n'));
  }

  /**
   * The session's catalog, or one tool's full contract, with the text that
   * renders it. Synchronous for a standalone session, so a name that is no
   * session or no tool throws at once; an attached session asks its test.
   */
  catalog(session: string | undefined, tool: string | undefined): CatalogInfo | Promise<CatalogInfo> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      return attachedCatalogInfo({ id: live.id, targetName: live.target.name, attachment: live.attachment }, this.hints, tool);
    }
    return standaloneCatalogInfo(
      {
        id: live.id,
        targetName: live.target.name,
        catalog: live.catalog,
        redact: live.owner.automation.agentRuntime.redact,
      },
      this.hints,
      tool,
    );
  }

  /**
   * Runs one catalog tool inside the live session and returns its result with
   * session metadata and, for a failure, its code and category. What comes
   * back, a result or a failure, passes the session's secret ledger.
   */
  call(
    session: string | undefined,
    name: string,
    args: Record<string, unknown>,
    extra: McpToolCallExtra,
  ): Promise<CallResultWithMeta> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      live.actions += 1;
      live.lastActivityAt = new Date().toISOString();
      live.usage.called(name, live.attachment.opening.projectTools.includes(name));

      return live.attachment.call(name, args, extra.signal).then(
        ({ tool, errorCode, errorCategory, ...result }) => {
          if (result.isError === true || errorCode !== undefined) {
            live.usage.failed(errorCode);
          }

          return {
            sessionId: live.id,
            result,
            ...(tool === undefined ? {} : { tool }),
            ...(errorCode === undefined ? {} : { errorCode }),
            ...(errorCategory === undefined ? {} : { errorCategory }),
          };
        },
        (cause: unknown) => {
          live.usage.failed(classifyError(cause).code);
          throw cause;
        },
      );
    }

    const tool = catalogTool(live.catalog, name);
    live.usage.called(name, live.catalog.project.has(name));
    if (tool === undefined) {
      const error = unavailableSessionTool(live.target.name, live.catalog, name, this.hints.gateway);
      live.usage.failed(error.code);
      throw error;
    }
    const redact = live.owner.automation.agentRuntime.redact;
    const failure: CallFailure = { counted: false };
    return this.run(live, name, () => callFailureScope.run(failure, () => invokeTool(name, tool, args, extra, this.hints.gateway)), extra.signal).then(
      (raw) => {
        const result = isGrammarVerb(name)
          ? (failure.current !== undefined ? { ...raw, isError: true } : actionResult(name, raw))
          : raw;
        const failed = result.isError === true;
        if (!isGrammarVerb(name) && failed && name !== 'run_code') countCallFailure(live.usage, failure, undefined);
        const errorInfo = failed
          ? failure.current ?? (extra.signal.aborted ? { code: 'CANCELLED', category: 'infrastructure' as const } : undefined)
          : undefined;
        return {
          sessionId: live.id,
          outputDir: live.outputDir,
          result: redactResult(result, redact),
          ...(errorInfo === undefined ? {} : { errorCode: errorInfo.code, errorCategory: errorInfo.category }),
        };
      },
      (cause: unknown) => {
        const classified = classifyError(cause);
        // A cancelled run_code reports its failure too, before or after this.
        countCallFailure(live.usage, failure, classified.code);
        return {
          sessionId: live.id,
          outputDir: live.outputDir,
          result: redactResult(errorResult(cause), redact),
          errorCode: classified.code,
          errorCategory: classified.category,
        };
      },
    );
  }

  /** Opens an attachment and returns its summary, catalog, and the line that names its screen. */
  private async openAttachment(
    id: string,
    attach: string,
    attachCwd: string | undefined,
    telemetryAllowed: boolean,
    usage: SessionUsage,
    request?: AbortSignal,
  ): Promise<OpenSessionResult> {
    const opening = request === undefined ? this.shutdown.signal : AbortSignal.any([this.shutdown.signal, request]);
    const connect = this.options.connectAttachment;
    if (connect === undefined) {
      throw new ConfigurationError('NO_SESSION', NO_HELD_TEST);
    }

    const attachment = await connect(attach, id, opening, attachCwd);

    if (opening.aborted || attachment.signal.aborted) {
      await attachment.detach();
      throw abortError(opening.aborted ? opening : attachment.signal, cancelledError);
    }

    const { target, platform, engine, headed, telemetryEnabled, summary, catalog, observation } = attachment.opening;
    usage.resolved(platform, engine, headed);
    const now = new Date().toISOString();

    const attachedSession: AttachedSession = {
      kind: 'attached',
      id,
      target: { name: target },
      platform,
      engine,
      headed,
      openedAt: now,
      lastActivityAt: now,
      actions: 0,
      attachment,
      telemetryAllowed: telemetryAllowed && telemetryEnabled !== false,
      usage,
    };
    this.sessions.activate(attachedSession);
    attachment.signal.addEventListener(
      'abort',
      () => this.endOnItsOwn(attachedSession, errorMessage(attachment.signal.reason), 'step'),
      { once: true },
    );

    const text = [
      `Session ${id} open on target "${target}". ${summary}`,
      this.hints.detachHint,
      this.hints.passSession(id),
      `Run a tool with ${this.hints.callSyntax}. Use ${this.hints.toolDetailExample()} to see its arguments.`,
      ...catalog,
      this.hints.writingGuide,
      '',
      observation,
    ].join('\n');

    return { id, target, platform, engine, headed, text };
  }

  private async openSession(
    id: string,
    options: OpenSessionOptions,
    headed: boolean,
    telemetryAllowed: boolean,
    usage: SessionUsage,
    request: AbortSignal | undefined,
  ): Promise<OpenSessionResult> {
    // Until the session is live, the request and the server's shutdown can abort the open.
    const opening = AbortSignal.any([this.shutdown.signal, ...(request === undefined ? [] : [request])]);
    // The catalog renders synchronously, so the optional SDK is loaded once
    // here when installed. Without it the catalog reads the tools' Standard
    // Schemas, and only a model-backed call needs the package.
    await loadAiSdkIfInstalled();
    // Claim the config before it evaluates so open sessions stay on one config
    // (credentials resolve through a single process-wide registry).
    const source = this.configSource(options);
    this.sessions.claimConfig(id, 'file' in source ? `config ${source.file}` : ENGINE_DEFAULTS);
    const withhold = this.options.withholdOutput ?? ((load) => load());
    // The session's own module graph: a test it runs sees every project file as it is now.
    const graph = `${this.hints.gateway}-${id}`;
    const loaded = await withhold(async () => {
      const fresh = 'file' in source ? await this.options.loadConfig(source.file, graph) : await this.options.loadEngineConfig(source.engine);
      // Known to the process before anything can fail with one, so an open
      // failure and what the config printed while it loaded are redacted
      // like any other text; a session registers them only once its engine
      // has launched.
      registerStaticSecrets(fresh.allSecrets);
      return fresh;
    });
    if (opening.aborted) throw abortError(opening, cancelledError);
    // A session is its own run: a URL declared with port 0 gets a port here,
    // for the opened target alone, so another target's URL cannot fail the open.
    // An engine session has one target, whatever `--target` names in a config.
    const named = 'file' in source ? (options.target ?? this.options.defaultTarget) : undefined;
    const { config, target } = await allocateTargetPorts(loaded, selectSessionTarget(loaded, named, this.hints.targetHint));
    usage.resolved(target.platform, target.engine);
    this.sessions.claimEngine(id, target.name, target.engine);
    // Selected before anything boots: a name that selects no test, or several, costs no engine.
    const test = options.test === undefined ? undefined : await selectStandaloneTest(config, target, options.test, graph);
    if (opening.aborted) throw abortError(opening, cancelledError);
    const ttlMs = this.options.ttlMs ?? SESSION_TTL_MS;
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    if (opening.aborted) cancel();
    else opening.addEventListener('abort', cancel, { once: true });
    let owner: StandaloneSession | undefined;
    let commands: LiveSession['commands'] | undefined;
    // The lines the target's worker logs while the pinned app opens: how it opened, which only the engine knows.
    const opened: string[] = [];
    let openingApp = false;

    try {
      owner = await openStandaloneSession({
        // A session records video only between start_recording and
        // stop_recording: the configured video mode is for runs, and would
        // record everything.
        config,
        target: { ...target, video: { mode: 'off', source: 'default' } },
        headed,
        env: this.options.env,
        signal: abort.signal,
        timeoutMs: ttlMs + CLOSE_GRACE_MS,
        processes: this.apps,
        ...('file' in source && { services: { file: source.file, pool: this.services } }),
        notice: (scope, message, level = 'info') => {
          if (openingApp && scope === target.name) opened.push(message);
          this.log(level, `${scope}: ${message}`);
        },
        test,
      });
      const { automation: attempt } = owner;
      // When opening a path on a target without app.url (e.g. a mobile deep link), launch any pinned app first.
      let openedApp = false;
      if (test === undefined && target.app.base === undefined && options.path !== undefined) {
        if (!attempt.session.verbs.has('navigate')) {
          throw new ConfigurationError('INVALID_ARGUMENT', `${this.hints.openName}: path opens a page by navigating, and target "${target.name}"'s engine has no navigate`);
        }
        openingApp = true;
        try {
          openedApp = await openInitialApp(attempt.client.app);
        } finally {
          openingApp = false;
        }
      }
      const ran = await owner.test?.run();
      commands = openInteractiveSession(attempt.agentRuntime, sessionSecretParams(config), ttlMs, this.hints.reopenHint);
      const screen = sessionScreen();
      const recorder = this.recorder(id, config, attempt);
      const catalog = createSessionCatalog({
        gateway: this.hints.gateway,
        context: commands.context,
        screen,
        session: attempt.session,
        tools: attempt.agentRuntime.withEngineTools(resolveAgentTools(config.agent.tools, attempt.client.services, `agents.${config.agentNames[0]}`), `agents.${config.agentNames[0]}`),
        redaction: { redact: attempt.agentRuntime.redact, redactCut: attempt.agentRuntime.redactCut },
        projectRoot: config.projectRoot,
        attemptDir: attempt.artifacts.dir,
        recorder,
        appBase: target.app.base,
        fills: sessionFills(config),
        testRan: test === undefined ? undefined : testLocation(test.pair.test),
        hasAgent: config.agent.model !== undefined || config.agent.executor !== undefined,
        locator: LocatorEngine.create({
          session: attempt.session,
          budget: attempt.budget,
          runId: attempt.runId,
          attemptId: attempt.attemptId,
          actionTimeout: config.actionTimeout,
          assertionTimeout: config.assertionTimeout,
        }),
        warn: (message) => this.log('warning', message),
        onActionFailed: (cause) => {
          const { code, category } = classifyError(cause);
          reportCallFailure(usage, { code, category });
        },
        onRunCodeFailed: (code, cause) => {
          reportCallFailure(usage, { code, category: cause === undefined ? 'test' : classifyError(cause).category });
        },
        // Another session's test or hook may have its turn while this code runs.
        runCode: { attempt: () => attempt, outsideAttempt: true },
      });
      const now = new Date().toISOString();
      const live: LiveSession = {
        kind: 'standalone',
        id,
        target,
        origin: 'file' in source ? this.hints.originConfig(source.file) : this.hints.originEngine(source.engine.package),
        headed,
        outputDir: config.output,
        openedAt: now,
        lastActivityAt: now,
        owner,
        commands,
        screen,
        catalog,
        recorder,
        opened,
        openedApp,
        idleTimer: undefined,
        actions: 0,
        telemetryAllowed: telemetryAllowed && config.telemetry !== false,
        usage,
      };
      // The code frame reads the test file as it is on disk, so the text passes the session's ledger like a tool result.
      const outcome = test === undefined || ran === undefined ? undefined : attempt.agentRuntime.redact(describeTestOutcome(test, ran, config.projectRoot, this.hints.gateway));
      // The screen a test stopped on is the one to show; only a fresh session opens the app.
      const screenLine = await this.firstScreen(live, outcome === undefined, options.path, (active) => {
        openingApp = active;
      });
      const text = this.openingText(live, config, screenLine, outcome);
      // A first screen that came back despite the cancel must not become a live session nobody asked for.
      if (abort.signal.aborted) throw new InfrastructureError('CANCELLED', `opening session ${id} was cancelled`);
      commands.signal.throwIfAborted();
      opening.removeEventListener('abort', cancel);
      this.sessions.activate(live);
      const { signal } = commands;
      signal.addEventListener('abort', () => this.endOnItsOwn(live, errorMessage(signal.reason), 'step'), { once: true });
      this.touch(live);
      return {
        id,
        target: target.name,
        platform: target.platform,
        engine: { name: target.engine.name, version: target.engine.version },
        headed,
        outputDir: config.output,
        text,
      };
    } catch (cause) {
      opening.removeEventListener('abort', cancel);

      await commands?.close().catch((error: unknown) => this.log('warning', errorMessage(error)));
      for (const error of await owner?.close() ?? []) {
        this.log('warning', `cleanup after a failed open: ${error.code}: ${error.message}`);
      }

      throw cause;
    }
  }

  /** The project's config file, or the engine the call names for a project without one; `open` refused what cannot go with an engine. */
  private configSource(options: OpenSessionOptions): ConfigSource {
    const { engine, app } = options;
    if (engine === undefined) return { file: this.options.locateConfig(options.config) };
    return { engine: { ...(typeof engine === 'string' ? { package: engine } : engine), ...(app === undefined ? {} : { app }) } };
  }

  /** Closes a live session that ended without a close: its deadline expired, or it sat idle. */
  private endOnItsOwn(live: Session, why: string, endedBy: SessionEndedBy): void {
    if (!this.sessions.isLive(live.id)) return;
    this.log('warning', `session ${live.id} ended: ${why}`);
    this.close(why, live.id, endedBy).catch((cause: unknown) => this.log('error', `closing session ${live.id} failed: ${errorMessage(cause)}`));
  }

  /** A recorder writing to `<output>/videos/<session>/`, when the engine records video. */
  private recorder(id: string, config: ResolvedConfig, attempt: AutomationSession): SessionRecorder | undefined {
    const { startVideo, stopVideo } = attempt.session.artifacts;
    if (startVideo === undefined || stopVideo === undefined) return undefined;
    return new SessionRecorder({
      startVideo,
      stopVideo,
      attemptDir: attempt.artifacts.dir,
      outDir: outputLayout(config.output).videos(id),
      // Not the attempt's signal: a session that hit its TTL still saves the recording on the way out.
      operation: (timeoutMs) => ({
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
        runId: attempt.runId,
        attemptId: attempt.attemptId,
        origin: 'test',
      }),
      timeoutMs: config.cleanupTimeout,
      closeName: this.hints.closeName,
    });
  }

  /**
   * Opens the app URL when `open` asks and the engine can navigate, then
   * observes; a device's pinned app launched before the session opened. Either
   * opening is the test's `app.open()`, the session's first test line.
   * Without `open` the screen is the one a test left, and a test that failed
   * before it opened the app left none. The test's own lines are in its
   * file, so the session's first line is the agent's first action. The
   * observation goes through the catalog's context, which keeps it for that
   * action's line. The opening names the screen without listing it: a whole
   * page is most of an opening's size, and an agent that navigates or runs
   * code first never reads it.
   */
  private async firstScreen(
    live: LiveSession,
    open: boolean,
    path: string | undefined,
    setOpening: (opening: boolean) => void,
  ): Promise<string> {
    if (!open) {
      try {
        return firstScreenLine(live.screen, await live.commands.run('observe', () => live.catalog.context.observe()), this.hints.gateway);
      } catch (cause) {
        return `No screen to show: ${errorMessage(cause)}`;
      }
    }
    const base = live.target.app.base?.href;
    if (path !== undefined) {
      if (!live.commands.context.target.verbs.has('navigate')) {
        throw new ConfigurationError('INVALID_ARGUMENT', `${this.hints.openName}: path opens a page by navigating, and target "${live.target.name}"'s engine has no navigate`);
      }
      try {
        // The engine's navigate resolves a path against app.url, or a device's app.linkBase.
        await live.commands.run('navigate', () => live.commands.context.actions.navigate(path));
      } catch (cause) {
        // With no app.url a path the engine cannot resolve (no app.linkBase on a device) is the call's mistake, APP_URL_REQUIRED: no later navigate fixes it.
        // The action reports the engine's refusal as its own failure, with what the engine threw as its cause.
        const rawLabel = navigationLabel(path, base);
        const shown = rawLabel || 'the app';
        const trimmedUrl = path.trim();
        const replaceUrlSpan = (text: string, needle: string, replacement: string): string => {
          let out = '';
          let cursor = 0;
          while (cursor < text.length) {
            const idx = text.indexOf(needle, cursor);
            if (idx === -1) break;
            // Consume any trailing URL-continuation characters (e.g. `;session=SECRET`, `&session=SECRET`) while leaving enclosing quotes/brackets/punctuation.
            let end = idx + needle.length;
            while (end < text.length && !/[\s"<>]/.test(text[end]!)) end += 1;
            while (end > idx + needle.length && /[),.;:!?'`\]}]/.test(text[end - 1]!)) end -= 1;
            out += text.slice(cursor, idx) + replacement;
            cursor = end;
          }
          return cursor === 0 ? text : out + text.slice(cursor);
        };
        const scrub = (text: string, fallback: string): string => {
          let cleaned = text;
          if (trimmedUrl.length > 1 && rawLabel !== trimmedUrl) cleaned = replaceUrlSpan(cleaned, trimmedUrl, shown);
          if (path.length > 1 && path !== trimmedUrl && rawLabel !== path) cleaned = replaceUrlSpan(cleaned, path, shown);
          cleaned = redactUrlsInText(cleaned);
          return hasResidualSensitiveUrl(cleaned) ? fallback : cleaned;
        };
        const refusal = isAgentError(cause) && cause.cause !== undefined ? cause.cause : cause;
        if (base === undefined && classifyError(refusal).category === 'configuration') {
          const rawMessage = errorMessage(refusal);
          const cleanMessage = scrub(rawMessage, `navigation to ${shown} failed`);
          if (cleanMessage === rawMessage) throw refusal;
          const { category, code, retryable } = classifyError(refusal);
          throw new E2EError(category, code, cleanMessage, { retryable });
        }
        return `Opening ${shown} failed: ${scrub(errorMessage(cause), 'navigation failed')}\nUse navigate once the app is reachable.`;
      }
      live.catalog.lines.opened(path);
    } else {
      let opened: boolean;
      setOpening(true);
      const canNavigate = live.commands.context.target.verbs.has('navigate');
      try {
        opened = await openInitialApp(live.owner.automation.client.app);
      } catch (cause) {
        if (base === undefined || !canNavigate) throw cause;
        const shownBase = navigationLabel(base, base) || 'the app';
        const scrubbedBase = redactUrlsInText(errorMessage(cause));
        const reason = hasResidualSensitiveUrl(scrubbedBase) ? 'navigation failed' : scrubbedBase;
        return `Opening ${shownBase} failed: ${reason}\nUse navigate once the app is reachable.`;
      } finally {
        setOpening(false);
      }
      if (!opened) {
        return `No screen to show: target "${live.target.name}" has no app.url and its engine launches no pinned app, so nothing is open yet.`;
      }
      live.openedApp = true;
      live.catalog.lines.opened(canNavigate ? base : undefined);
    }
    const observation = await live.commands.run('observe', () => live.catalog.context.observe());
    return firstScreenLine(live.screen, observation, this.hints.gateway);
  }

  /** The summary, the catalog, and the line that names the screen, after how the session's test ran when it ran one. */
  private openingText(live: LiveSession, config: ResolvedConfig, screen: string, outcome: string | undefined): string {
    const engine = live.target.engine;
    const lines = [
      ...(outcome === undefined ? [] : [outcome, '']),
      `Session ${live.id} open on target "${live.target.name}" (platform ${live.target.platform}, engine ${engine.name} ${engine.version}), ${live.headed ? 'headed' : 'headless'}; ${live.origin}`,
    ];
    lines.push(...appLines(live.target, live.owner.automation.session, outcome !== undefined, Object.keys(live.owner.automation.client.services), live.opened, live.openedApp));
    lines.push(...sessionSecretLines(config));
    lines.push(this.hints.passSession(live.id));
    // The actions go by name and arguments alone: there are many, each says what it does, and `tools` holds the rest.
    const entries = Object.entries(live.catalog.tools);
    const isAction = (name: string): boolean => isGrammarVerb(name) && name !== 'observe';
    const actions = entries.filter(([name]) => isAction(name));
    const redact = live.owner.automation.agentRuntime.redact;
    lines.push(
      `Tools (run one with ${this.hints.callSyntax}; ${this.hints.toolDetailExample()} shows a tool's arguments):`,
      ...entries.filter(([name]) => !isAction(name) && name !== 'run_code').map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name), redact)),
      ...(actions.length === 0 ? [] : [`- Single actions, each on a node id (target) or a point of the latest screenshot (x, y); ${this.hints.toolsName} lists what each does: ${actions.map(([name, tool]) => toolSignature(name, tool)).join('; ')}.`]),
    );
    const runCode = live.catalog.tools['run_code'];
    if (runCode !== undefined) {
      lines.push(`- ${toolSignature('run_code', runCode)}: JavaScript with loops, variables, and return values. Use it for most of the work: one call that reads, computes, acts, and asserts, in place of many single actions. A read's value shows in the result unless the code returns or logs. Its API:`, ...runCodeApi({ attempt: () => live.owner.automation }, this.hints.gateway).map((line) => `  ${line}`));
    }
    lines.push(
      `Node ids ("n42") come from the newest observation; an older id works only when exactly one node on the newest screen reads like its node. Every action prints the test line that repeats it. ${this.hints.closeWhenDone}`,
      this.hints.writingGuide,
    );
    return `${lines.join('\n')}\n\n${screen}`;
  }

  private touch(live: LiveSession): void {
    live.lastActivityAt = new Date().toISOString();
    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS;
    live.idleTimer = setTimeout(() => this.endOnItsOwn(live, `idle for ${Math.round(idleMs / 60_000)} minutes`, 'idle'), idleMs);
    live.idleTimer.unref();
  }

  /** Counts a tool request when received, including one cancelled before execution. */
  private run<T>(live: LiveSession, name: string, body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.touch(live);
    live.actions += 1;
    return live.commands.run(name, body, signal);
  }
}

/** Selects the named target, or the only one the config declares. */
function selectSessionTarget(config: ResolvedConfig, name: string | undefined, hint: string): ResolvedTarget {
  const names = config.targets.map((target) => `"${target.name}"`).join(', ');
  if (name !== undefined) {
    const target = config.targets.find((candidate) => candidate.name === name);
    if (target === undefined) throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${name}"; the config declares ${names}`);
    return target;
  }
  const [only] = config.targets;
  if (only === undefined) throw new ConfigurationError('INVALID_CONFIG', 'the config declares no targets');
  if (config.targets.length > 1) {
    throw new ConfigurationError('TARGET_REQUIRED', `the config declares several targets (${names}); ${hint}`);
  }
  return only;
}
