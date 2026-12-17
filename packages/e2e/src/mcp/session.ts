/**
 * The live sessions behind `e2e mcp`. A session is a standalone attempt or a
 * connection to a held test.
 *
 * Use `open_session` to start an attempt from a project config, pass an engine
 * in a project without a config, or attach to a held test. For a held test,
 * requests reach the worker through the step socket.
 *
 * Use `tools` to read the catalog, `call` to run a catalog tool, and
 * `close_session` to end the attempt or detach from the test. Several
 * sessions can be open up to the server's limit. Pass a session ID when
 * more than one session is open.
 */

import { z } from 'zod';
import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import { openInteractiveSession } from '../agent/interactive-session.ts';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { isAgentError } from '@e2e-dev/core/lib/agent/error';
import { classifyError, ConfigurationError, E2EError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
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
import type { FactoryRef } from './default-engine.ts';
import { SessionRecorder } from '../session-tools/recording.ts';
import { SessionRegistry } from './sessions.ts';
import { describeTestOutcome } from './test-outcome.ts';
import { SessionUsage, type McpSessionSummary, type SessionEndedBy } from './usage.ts';
import { runCodeApi } from '../session-tools/run-code.ts';
import { actionResult, catalogLine, catalogTool, toolSignature, defineMcpTool, describeToolDetail, errorResult, firstScreenLine, invokeTool, redacting, redactResult, sessionScreen, textResult, unavailableSessionTool, type McpToolCallExtra, type McpToolResult, type McpToolSpec } from '../session-tools/tools.ts';

/** How long one session may live, whatever happens. */
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
/** A session nobody has touched for this long is closed, so no browser is left behind. */
const SESSION_IDLE_MS = 30 * 60 * 1000;
/** Time for cleanup after the session deadline. */
const CLOSE_GRACE_MS = 60 * 1000;
/** The `session` argument of every tool that takes one. */
const SESSION_ARGUMENT = 'Session ID from open_session; optional while one session is open';
/** Where an agent reads how to write a test, said in the server's instructions and every session's opening. */
export const READ_WRITING_GUIDE = 'Before you write or edit a test, read the e2e skill: the resource e2e://guide, or .agents/skills/e2e/SKILL.md.';

interface LiveSession {
  readonly id: string;
  readonly kind: 'standalone';
  readonly target: ResolvedTarget;
  /** Where the session's config came from, as the opening summary says it. */
  readonly origin: string;
  readonly headed: boolean;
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
  readonly usage: SessionUsage;
}

type AttachedSession = {
  readonly id: string;
  readonly kind: 'attached';
  readonly target: Pick<ResolvedTarget, 'name'>;
  readonly attachment: HeldTestAttachment;
  readonly usage: SessionUsage;
};

type Session = LiveSession | AttachedSession;

export interface OpenSessionOptions {
  /** Set to the ID in a pause header to attach to that test. */
  readonly attach?: string | undefined;
  /** The target to open; otherwise the server's `--target`, else the config's only target. */
  readonly target?: string | undefined;
  /** A config file to load instead of the server's default, absolute or relative to the server's working directory. */
  readonly config?: string | undefined;
  /** Whether this session shows its UI; otherwise the server's `headed`. */
  readonly headed?: boolean | undefined;
  /** One test to run in the session before it is handed over, named as `e2e run` takes a positional (`tests/a.e2e.ts:12`). */
  readonly test?: string | undefined;
  /** Where on the app's URL the session opens instead of its root, as `screen.navigate(path)` takes it. Excludes `test`. */
  readonly path?: string | undefined;
  /**
   * The engine to open on where the project has no config file: a package
   * whose default export is its factory (`@e2e-dev/web`), or that factory
   * call as data (`FactoryRef`). Excludes `target`, `config`, and `test`.
   */
  readonly engine?: string | FactoryRef | undefined;
  /** The app of an `engine` session. */
  readonly app?: EngineSession['app'];
}

/** Where a session's config comes from: the project's file, or the engine package the call names. */
type ConfigSource = { readonly file: string } | { readonly engine: EngineSession };

/** What sessions opened with `engine` claim as their config: they hold no secrets, so they share it whatever the engine. */
const ENGINE_DEFAULTS = 'engine defaults, with no config file';

export interface SessionHostOptions {
  /** Supply a connector to enable attachments from the MCP server's working directory. */
  readonly connectAttachment?: (id: string, sessionId: string, signal: AbortSignal) => Promise<HeldTestAttachment>;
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
  /** Told once per `open_session`, when its session closes or its open fails. */
  readonly onSessionEnd?: ((summary: McpSessionSummary) => void) | undefined;
}

/** Owns the live sessions, up to the server's limit, and the fixed MCP tools that drive them. */
export class SessionHost {
  private readonly sessions: SessionRegistry<Session>;
  /** Sessions share app commands and keep their services until an abandoned app start has stopped. */
  private readonly apps = new SharedProcesses({ waitForAbandonedStart: true });
  /** The services sessions on the same config file share, and the order they started in. */
  private readonly services = new ServicePool();
  /** Aborts every open still running once the server shuts down, so none leaves a process behind. */
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SessionHostOptions) {
    this.sessions = new SessionRegistry(this.maxSessions);
  }

  get isOpen(): boolean {
    return this.sessions.hasLive;
  }

  private get maxSessions(): number {
    return this.options.maxSessions ?? SESSION_BOUNDS.default;
  }

  /** The server's tools: the same four whatever the project, the config, or the target, each redacting what it returns. */
  toolSpecs(): readonly McpToolSpec[] {
    return [this.openSpec(), this.catalogSpec(), this.callSpec(), this.closeSpec()].map(redacting);
  }

  /** Logs a line for the operator and the client, redacted with every secret value the process knows. */
  private log(level: 'info' | 'warning' | 'error', message: string): void {
    this.options.log(level, processSecrets.redact(message));
  }

  /**
   * Opens a session and returns its opening text: the summary, the catalog,
   * and the line that names the first screen. `signal` is the request's: a
   * client that cancels it, or disconnects, aborts the open and what it started.
   */
  open(options: OpenSessionOptions, signal?: AbortSignal): Promise<string> {
    const { attach, target, config, test, engine, app } = options;
    const headed = attach === undefined ? options.headed ?? this.options.headed : false;
    const usage = new SessionUsage(this.sessions.liveCount, headed, attach !== undefined);
    const clash = attach === undefined ? undefined : Object.entries({ target, config, test, engine, app, path: options.path, headed: options.headed })
      .find(([, value]) => value !== undefined)?.[0];

    const opening = clash === undefined
      ? this.sessions.admit((id) => attach === undefined
        ? this.openSession(id, options, headed, usage, signal)
        : this.openAttachment(id, attach, usage, signal))
      : Promise.reject(new ConfigurationError('INVALID_ARGUMENT', `open_session: attach cannot be combined with ${clash}`));

    return opening.catch((cause: unknown) => {
      this.options.onSessionEnd?.(usage.openFailed(classifyError(cause).code));
      throw cause;
    });
  }

  /** Closes one session, the only one when `session` is omitted, and returns what happened; a session already closing returns that close. */
  async close(reason: string, session?: string, endedBy: SessionEndedBy = 'agent'): Promise<string> {
    if (session === undefined && !this.sessions.hasLive) return 'No session is open.';
    return this.sessions.close(session, reason, (live) => this.teardown(live, reason, endedBy));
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
    if (live.kind === 'attached') {
      const recording = await live.attachment.detach().finally(() => this.options.onSessionEnd?.(live.usage.closed(endedBy)));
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
      cleanupErrors = await live.owner.close().finally(() => this.options.onSessionEnd?.(live.usage.closed(endedBy)));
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

  /** The session's catalog, or one tool's full contract. */
  catalog(session: string | undefined, tool: string | undefined): string | Promise<string> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      const { attachment, id, target } = live;

      if (tool !== undefined) {
        return attachment.detail(tool);
      }

      const { catalog } = attachment.opening;

      return [
        `Session ${id} on target "${target.name}": ${catalog.length} tools. ` +
          "Run one with call {tool, args}. Use tools {tool} to see a tool's arguments.",
        ...catalog,
      ].join('\n');
    }
    if (tool === undefined) {
      return [`Session ${live.id} on target "${live.target.name}": ${Object.keys(live.catalog.tools).length} tools. Run one with call {tool, args}; tools {tool} shows a tool's arguments.`, ...this.catalogLines(live)].join('\n');
    }
    const found = catalogTool(live.catalog, tool);
    if (found === undefined) throw unavailableSessionTool(live.target.name, live.catalog, tool);
    return describeToolDetail(tool, found, live.catalog.readOnly.has(tool));
  }

  /** Runs a tool and redacts its result or failure. */
  call(session: string | undefined, name: string, args: Record<string, unknown>, extra: McpToolCallExtra): Promise<McpToolResult> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      live.usage.called(name, live.attachment.opening.projectTools.includes(name));

      return live.attachment.call(name, args, extra.signal).then(
        ({ errorCode, ...result }) => {
          if (result.isError === true || errorCode !== undefined) {
            live.usage.failed(errorCode);
          }

          return result;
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
      const error = unavailableSessionTool(live.target.name, live.catalog, name);
      live.usage.failed(error.code);
      throw error;
    }
    const redact = live.owner.automation.agentRuntime.redact;
    return this.run(live, name, () => invokeTool(name, tool, args, extra)).then(
      (result) => {
        if (!isGrammarVerb(name)) {
          // A grammar action's failure, and run_code's, was counted with its code as it happened; a project tool's result carries none.
          if (result.isError === true && name !== 'run_code') live.usage.failed(undefined);
          return redactResult(result, redact);
        }
        return redactResult(actionResult(name, result), redact);
      },
      (cause: unknown) => {
        live.usage.failed(classifyError(cause).code);
        return redactResult(errorResult(cause), redact);
      },
    );
  }

  /** Opens an attachment and returns its summary, catalog, and the line that names its screen. */
  private async openAttachment(id: string, attach: string, usage: SessionUsage, request?: AbortSignal): Promise<string> {
    const opening = request === undefined ? this.shutdown.signal : AbortSignal.any([this.shutdown.signal, request]);
    const connect = this.options.connectAttachment;
    if (connect === undefined) {
      throw new ConfigurationError('NO_SESSION', NO_HELD_TEST);
    }

    const attachment = await connect(attach, id, opening);

    if (opening.aborted || attachment.signal.aborted) {
      await attachment.detach();
      throw abortError(opening.aborted ? opening : attachment.signal, cancelledError);
    }

    const { target, platform, engine, headed, summary, catalog, observation } = attachment.opening;
    usage.resolved(platform, engine, headed);

    const attachedSession: AttachedSession = {
      kind: 'attached',
      id,
      target: { name: target },
      attachment,
      usage,
    };
    this.sessions.activate(attachedSession);
    attachment.signal.addEventListener(
      'abort',
      () => this.endOnItsOwn(attachedSession, errorMessage(attachment.signal.reason), 'step'),
      { once: true },
    );

    return [
      `Session ${id} open on target "${target}". ${summary}`,
      'Use close_session to detach. The test stays held until you press Enter in its terminal ' +
        'or run npx e2e run --step next.',
      `Pass session "${id}" to tools, call, and close_session.`,
      'Run a tool with call {tool, args}. Use tools {tool} to see its arguments.',
      ...catalog,
      READ_WRITING_GUIDE,
      '',
      observation,
    ].join('\n');
  }

  private async openSession(
    id: string,
    options: OpenSessionOptions,
    headed: boolean,
    usage: SessionUsage,
    request: AbortSignal | undefined,
  ): Promise<string> {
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
    const graph = `mcp-${id}`;
    const loaded = await withhold(async () => {
      const fresh = 'file' in source ? await this.options.loadConfig(source.file, graph) : await this.options.loadEngineConfig(source.engine);
      // Known to the process before anything can fail with one, so an open
      // failure and what the config printed while it loaded are redacted
      // like any other text; a session registers them only once its engine
      // has launched.
      registerStaticSecrets(fresh.allSecrets);
      return fresh;
    });
    // A session is its own run: a URL declared with port 0 gets a port here,
    // for the opened target alone, so another target's URL cannot fail the open.
    // An engine session has one target, whatever `--target` names in a config.
    const named = 'file' in source ? (options.target ?? this.options.defaultTarget) : undefined;
    const { config, target } = await allocateTargetPorts(loaded, selectSessionTarget(loaded, named));
    usage.resolved(target.platform, target.engine);
    this.sessions.claimEngine(id, target.name, target.engine);
    // Selected before anything boots: a name that selects no test, or several, costs no engine.
    if (options.path !== undefined && options.test !== undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', 'open_session: test leaves the session on the screen where the test stopped, so path has nothing to open; pass one or the other');
    }
    const test = options.test === undefined ? undefined : await selectStandaloneTest(config, target, options.test, graph);
    const ttlMs = this.options.ttlMs ?? SESSION_TTL_MS;
    const abort = new AbortController();
    // Until the session is live, the request and the server's shutdown can abort the open.
    const opening = AbortSignal.any([this.shutdown.signal, ...(request === undefined ? [] : [request])]);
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
          throw new ConfigurationError('INVALID_ARGUMENT', `open_session: path opens a page by navigating, and target "${target.name}"'s engine has no navigate`);
        }
        openingApp = true;
        try {
          openedApp = await openInitialApp(attempt.client.app);
        } finally {
          openingApp = false;
        }
      }
      const ran = await owner.test?.run();
      commands = openInteractiveSession(attempt.agentRuntime, sessionSecretParams(config), ttlMs);
      const screen = sessionScreen();
      const recorder = this.recorder(id, config, attempt);
      const catalog = createSessionCatalog({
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
        onActionFailed: (cause) => usage.failed(classifyError(cause).code),
        onRunCodeFailed: (code) => usage.failed(code),
        // Another session's test or hook may have its turn while this code runs.
        runCode: { attempt: () => attempt, outsideAttempt: true },
      });
      const live: LiveSession = {
        kind: 'standalone',
        id,
        target,
        origin:
          'file' in source
            ? `config ${source.file}, read with the e2e mcp server's environment, not your shell's.`
            : `no config file: one target on ${source.engine.package}, every other setting at its default. e2e run and open_session {test} need an e2e.config.ts (npx e2e init writes one).`,
        headed,
        owner,
        commands,
        screen,
        catalog,
        recorder,
        opened,
        openedApp,
        idleTimer: undefined,
        actions: 0,
        usage,
      };
      // The code frame reads the test file as it is on disk, so the text passes the session's ledger like a tool result.
      const outcome = test === undefined || ran === undefined ? undefined : attempt.agentRuntime.redact(describeTestOutcome(test, ran, config.projectRoot));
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
      return text;
    } catch (cause) {
      opening.removeEventListener('abort', cancel);

      await commands?.close().catch((error: unknown) => this.log('warning', errorMessage(error)));
      for (const error of await owner?.close() ?? []) {
        this.log('warning', `cleanup after a failed open: ${error.code}: ${error.message}`);
      }

      throw cause;
    }
  }

  /**
   * The project's config file, or the engine the call names for a project
   * without one. Naming an engine excludes what only a config file gives: a
   * path to one, a target of it, a test it discovers.
   */
  private configSource(options: OpenSessionOptions): ConfigSource {
    const { engine, app } = options;
    if (engine === undefined) {
      if (app !== undefined) throw new ConfigurationError('INVALID_ARGUMENT', 'open_session: app describes the session engine opens; pass engine with it, or leave it out');
      return { file: this.options.locateConfig(options.config) };
    }
    const needsConfig = Object.entries({ config: options.config, target: options.target, test: options.test }).find(([, value]) => value !== undefined)?.[0];
    if (needsConfig !== undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', `open_session: ${needsConfig} names part of a config file, and engine opens a session without one; pass one or the other`);
    }
    return { engine: { ...(typeof engine === 'string' ? { package: engine } : engine), ...(app === undefined ? {} : { app }) } };
  }

  /** Closes a live session that ended without a close_session: its deadline expired, or it sat idle. */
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
        return firstScreenLine(live.screen, await live.commands.run('observe', () => live.catalog.context.observe()));
      } catch (cause) {
        return `No screen to show: ${errorMessage(cause)}`;
      }
    }
    const base = live.target.app.base?.href;
    if (path !== undefined) {
      if (!live.commands.context.target.verbs.has('navigate')) {
        throw new ConfigurationError('INVALID_ARGUMENT', `open_session: path opens a page by navigating, and target "${live.target.name}"'s engine has no navigate`);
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
    return firstScreenLine(live.screen, observation);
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
    lines.push(
      `Pass session "${live.id}" to tools, call, and close_session.`,
    );
    // The actions go by name and arguments alone: there are many, each says what it does, and `tools` holds the rest.
    const entries = Object.entries(live.catalog.tools);
    const isAction = (name: string): boolean => isGrammarVerb(name) && name !== 'observe';
    const actions = entries.filter(([name]) => isAction(name));
    lines.push(
      `Tools (run one with call {tool, args}; tools {tool} shows a tool's arguments):`,
      ...entries.filter(([name]) => !isAction(name) && name !== 'run_code').map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name))),
      ...(actions.length === 0 ? [] : [`- Single actions, each on a node id (target) or a point of the latest screenshot (x, y); tools lists what each does: ${actions.map(([name, tool]) => toolSignature(name, tool)).join('; ')}.`]),
    );
    const runCode = live.catalog.tools['run_code'];
    if (runCode !== undefined) {
      lines.push(`- ${toolSignature('run_code', runCode)}: JavaScript with loops, variables, and return values. Use it for most of the work: one call that reads, computes, acts, and asserts, in place of many single actions. A read's value shows in the result unless the code returns or logs. Its API:`, ...runCodeApi({ attempt: () => live.owner.automation }).map((line) => `  ${line}`));
    }
    lines.push(
      'Node ids ("n42") come from the newest observation; an older id works only when exactly one node on the newest screen reads like its node. Every action prints the test line that repeats it. Call close_session when you are done.',
      READ_WRITING_GUIDE,
    );
    return `${lines.join('\n')}\n\n${screen}`;
  }

  private catalogLines(live: LiveSession): string[] {
    return Object.entries(live.catalog.tools).map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name)));
  }

  private touch(live: LiveSession): void {
    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS;
    live.idleTimer = setTimeout(() => this.endOnItsOwn(live, `idle for ${Math.round(idleMs / 60_000)} minutes`, 'idle'), idleMs);
    live.idleTimer.unref();
  }

  /** Counts a tool request when received, including one cancelled before execution. */
  private run<T>(live: LiveSession, name: string, body: () => Promise<T>): Promise<T> {
    this.touch(live);
    live.actions += 1;
    return live.commands.run(name, body);
  }

  // --- the fixed tools ---

  private openSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'open_session',
      description: [
        'Open a live session on one target of an e2e project, or on an app with no project. The reply has the session ID and its tools.',
        "The target's config decides the engine, the app URL or pinned app, and any app command.",
        'In a project without an e2e config file, pass engine and app: {engine: "@e2e-dev/web", app: {url: "http://localhost:3000"}}, or, for a desktop app on this computer, {engine: "@e2e-dev/desktop", app: {bundleId: "<app>"}}.',
        'Pass test to run one test first; the session opens on the screen where it passed or failed, and a failure and its line lead the reply.',
        'To use a held test, pass only attach: {attach: "k3f9"}.',
      ].join(' '),
      inputSchema: z.object({
        attach: z.string().min(1).optional().describe('The ID from a pause header; excludes every other argument'),
        target: z.string().min(1).optional().describe('Target name from the config; required when the config declares several'),
        config: z.string().min(1).optional().describe("Path to an e2e config file, absolute or relative to the server's working directory; default: the nearest e2e.config.ts, .mts, .js, or .mjs"),
        headed: z
          .boolean()
          .optional()
          .describe('Show the browser or simulator; pass true when the user wants to watch. Default: headless, unless the server was started with --headed'),
        path: z
          .string()
          .min(1)
          .optional()
          .describe('The page to open instead of the app\'s root: "/settings/members", against the app URL, or on a device against its app.linkBase'),
        test: z
          .string()
          .min(1)
          .optional()
          .describe('One test to run first, named as npx e2e run takes it: tests/checkout.e2e.ts:12 (the line of its test( call, not a failing line inside it), or a file or name that selects one test. afterEach hooks and fixture teardown run at close_session. To rerun an edited test, close_session and open_session with test again'),
        engine: z
          .union([
            z.string().min(1),
            z
              .object({
                package: z.string().min(1).describe('The package, with a subpath when the factory lives on one: @e2e-dev/testmu/web'),
                export: z.string().min(1).optional().describe('The export to call; default: the default export'),
                options: z
                  .record(z.string(), z.unknown())
                  .optional()
                  .describe('What the factory is called with, as in an e2e.config.ts'),
              })
              .strict(),
          ])
          .optional()
          .describe(
            'Only where the project has no config file: the engine to open on. A package name calls its default export with no options: "@e2e-dev/web". An object passes options, and an option of this same shape is called first and replaced by its result, which is how an engine gets a device or browser provider: {package: "@e2e-dev/mobile", options: {platform: "ios", device: {package: "@e2e-dev/limrun", export: "limrun", options: {region: "eu"}}}}. Excludes target, config, and test',
          ),
        app: z
          .looseObject({
            url: z.string().min(1).optional().describe('The URL the session opens, and the base of relative navigation'),
            bundleId: z.string().min(1).optional().describe("An installed app to launch, as the engine names one: a bundle id, a package, an app's name, or an executable's name"),
            appPath: z.string().min(1).optional().describe("A build, relative to the server's working directory: a desktop .app or .exe the engine launches, or a mobile .app, .ipa, or .apk it installs and launches"),
          })
          .optional()
          .describe(
            "With engine: the app under test, with any key of a config target's app, such as launchArguments, permissions, or command. @e2e-dev/web needs url; @e2e-dev/mobile and @e2e-dev/desktop need bundleId or appPath",
          ),
      }).strict(),
      readOnly: false,
      openWorld: true,
      call: async (args, extra) => textResult(await this.open(args, extra.signal)),
    });
  }

  private catalogSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'tools',
      description: "List the tools a session runs through call, one line each. With tool, shows that tool's full description and the JSON Schema of its arguments.",
      inputSchema: z.object({
        tool: z.string().min(1).optional().describe('A catalog tool name, for its full contract'),
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).strict(),
      readOnly: true,
      openWorld: false,
      call: async (args) => textResult(await this.catalog(args.session, args.tool)),
    });
  }

  private callSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'call',
      description:
        'Run one tool of a session by name, with its arguments as an object: call {tool: "tap", args: {target: "n42"}, session: "<id>"}. The arguments may also sit beside tool: call {tool: "tap", target: "n42"}. open_session and tools name the tools and their arguments.',
      inputSchema: z.object({
        tool: z.string().min(1).describe('A tool of the session, e.g. "observe", "tap"'),
        args: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments; omit for a tool without any"),
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).catchall(z.unknown()),
      readOnly: false,
      openWorld: true,
      call: ({ tool, args, session, ...beside }, extra) => {
        // Agents often write the tool's arguments beside its name; the tool's own schema still refuses a key it does not declare.
        if (args !== undefined && Object.keys(beside).length > 0) {
          throw new ConfigurationError('INVALID_ARGUMENT', `call ${tool}: pass the tool's arguments in args or beside tool, not both (${Object.keys(beside).join(', ')})`);
        }
        return this.call(session, tool, args ?? beside, extra);
      },
    });
  }

  private closeSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'close_session',
      description: 'Close a session: saves a running recording and stops the engine and the app processes started for it. An attached session detaches and leaves its test held.',
      inputSchema: z.object({
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).strict(),
      readOnly: false,
      openWorld: true,
      call: async (args) => textResult(await this.close('closed by the agent', args.session)),
    });
  }
}

/** Selects the named target, or the only one the config declares. */
function selectSessionTarget(config: ResolvedConfig, name: string | undefined): ResolvedTarget {
  const names = config.targets.map((target) => `"${target.name}"`).join(', ');
  if (name !== undefined) {
    const target = config.targets.find((candidate) => candidate.name === name);
    if (target === undefined) throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${name}"; the config declares ${names}`);
    return target;
  }
  const [only] = config.targets;
  if (only === undefined) throw new ConfigurationError('INVALID_CONFIG', 'the config declares no targets');
  if (config.targets.length > 1) {
    throw new ConfigurationError('TARGET_REQUIRED', `the config declares several targets (${names}); pass target to open_session, or start e2e mcp --target <name>`);
  }
  return only;
}
