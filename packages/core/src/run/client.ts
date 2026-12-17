/** Connect one engine session to the app, screens and agent that drive it. */

import { createRequire } from 'node:module';
import { BUILT_IN_AGENT, BUILT_IN_CAPABILITIES } from '../agent/agent-brand.ts';
import { prepareObservation, type NodeRedaction } from '../agent/observation.ts';
import type { AgentContext, AgentSelection } from '../agent/invocation.ts';
import type { ExecutorAttempt, StepExecutor } from '../agent/executor.ts';
import type { AgentCacheContext } from '../cache/context.ts';
import type { ModelAdapters } from './model-adapters.ts';
import type { EngineExtension, EngineStepFactory } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { didYouMean } from '../internal/suggest.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { resolveSecretValue, sessionLedger } from './secrecy.ts';
import { appLifecycle, createApp, type AppLifecycle } from './app.ts';
import { engineStepFactory } from './engine-steps.ts';
import { lazily, pinnedEngine } from './screen-lifecycle.ts';
import { createSessionContext, ownScreen, type OwnerlessContext, type ScreenExtender } from './context.ts';
import type { AttemptBudget } from './budget.ts';
import { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext, type SecretResolver } from '../locator/screen.ts';
import { resolveAgentTools, resolveTools } from '../config/agent.ts';
import type { ResolvedAgentConfig, ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { AgentTool, App, Agent, Screen } from '../types.ts';
import type { StepRecord, StepRecorder } from './steps.ts';

export interface ArtifactSink {
  /** Absolute attempt artifact directory, for runner-written artifacts. */
  readonly dir: string;
  /** Queued downloads must stop before the attempt releases its shared secrets. */
  readonly downloadSignal?: AbortSignal;
  /** Registers a produced artifact and returns its report artifact ID. */
  register(
    kind: 'screenshot' | 'video' | 'download' | 'log',
    relativePath: string,
    options?: ArtifactRegistration,
  ): string;
  /** Registers a video a hosted service keeps, by URL, and returns its report artifact ID; nothing is read or stored. */
  link(url: string, options: ArtifactLink): string;
}

/** What a video a hosted service keeps is, beside its URL. */
export interface ArtifactLink {
  readonly mediaType: string;
  readonly startedAt: string;
  /** The session that produced it when it is not the test's own; see `StepRecord.actor`. */
  readonly actor?: string | undefined;
  /** The step that produced it, when not the recorder's currently running own step. */
  readonly stepId?: string | undefined;
  /** A video `screen.startRecording` recorded: kept whatever the attempt's `video` rule says of its own. */
  readonly recording?: boolean;
}

/** Facts about a produced artifact its file does not carry. */
export interface ArtifactRegistration {
  /** When a time-based artifact (a video segment) began recording. */
  readonly startedAt?: string;
  /** The session that produced it when it is not the test's own; see `StepRecord.actor`. */
  readonly actor?: string;
  /** The step that produced it, when not the recorder's currently running own step. */
  readonly stepId?: string;
  /** A video `screen.startRecording` recorded: kept whatever the attempt's `video` rule says of its own. */
  readonly recording?: boolean;
  /**
   * A file that could not be kept: listed without a path and never measured,
   * so a later file written under the same name is never taken for it.
   */
  readonly missing?: boolean;
  /**
   * A download its producer scanned for secrets before writing it, and the
   * label the scan earned. The sink keeps the label and does not read the
   * file again.
   */
  readonly redaction?: 'complete' | 'incomplete';
}

export interface ClientEnvironment {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  /** The running phase's signal and deadline; read at call time, never captured. */
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  /** The attempt as executors see it: identity, end-of-attempt signal, scratch memory. */
  readonly attempt: ExecutorAttempt;
  readonly artifacts: ArtifactSink;
  /** Completed steps agent prompts quote as prior context; serial members see the whole group. */
  readonly priorSteps: () => readonly StepRecord[];
  /** Trusted test/group agent context appended after the agent's own `context`. */
  readonly agentContext: string | undefined;
  /** The configured agent the pair runs as; undefined falls back to the run's first agent. */
  readonly agent?: string | undefined;
  /** The attempt's trace cache context, or undefined when caching is off. */
  readonly cache?: AgentCacheContext;
  /** `--debug` phase timings; absent when the caller collects none. */
  readonly debug?: DebugTrace;
  /** Model adapters, checked once on the first `agent` acquisition. */
  readonly models: ModelAdapters;
  /** Service values supplied by the caller. Empty when omitted. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
}

export interface Client {
  readonly context: OwnerlessContext;
  readonly app: App;
  readonly screen: Screen;
  readonly services: Readonly<Record<string, unknown>>;
  readonly agent: Agent;
  readonly agentRuntime: AgentContext;
  readonly actionTimeout: () => number;
}

interface ScreenWiring {
  /** The engine session the screen drives. */
  readonly session: TargetSession;
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  readonly config: ResolvedConfig;
  readonly steps: StepRecorder;
  readonly secrets: SecretResolver;
  readonly artifacts: ArtifactSink;
  /** The session's secret ledger, which `screen.tree()` passes its text through. */
  readonly redaction: NodeRedaction;
}

/**
 * The locator engine and screen context over one engine session, wired to the
 * attempt's budget, step recorder, timeouts, and secret resolver. The test
 * fixtures use it, and so does `e2e mcp`'s `run_code` with a session whose
 * reads pass the secret ledger.
 */
export function createScreenContext(wiring: ScreenWiring): ScreenContext {
  const { config, steps } = wiring;
  const engine = LocatorEngine.create({
    session: wiring.session,
    budget: wiring.budget,
    runId: wiring.runId,
    attemptId: wiring.attemptId,
    actionTimeout: config.actionTimeout,
    assertionTimeout: config.assertionTimeout,
    recordEvent: (event) => steps.recordEvent(event),
    redact: (text) => steps.redactText(text),
  });
  return {
    engine,
    steps,
    secrets: wiring.secrets,
    artifacts: wiring.artifacts,
    projectRoot: config.projectRoot,
    appBase: wiring.session.baseUrl?.href,
    renderTree: (observation) =>
      prepareObservation(observation, {
        redact: wiring.redaction.redact,
        redactCut: wiring.redaction.redactCut,
        maxBytes: config.limits.maxObservationBytes,
        appOrigin: wiring.session.baseUrl?.origin,
      }).text,
  };
}

/**
 * `context` with every operation naming the first screen, where the engine
 * addresses screens; else `context` itself. A test's `screen` and MCP
 * `run_code`'s both read through it, so code the one runs and the test it
 * becomes act on one window, even after a popup took focus.
 */
export function pinnedScreenContext(context: ScreenContext): ScreenContext {
  return context.engine.session.windows.addressable ? { ...context, engine: pinnedEngine(context.engine) } : context;
}


/** Build the same lazy context for a client and for code attached to an existing session. */
function clientSurface(environment: EngineMemberEnvironment) {
  const ledger = sessionLedger(environment.session, environment.config.allSecrets);
  const secrets: SecretResolver = {
    resolve: (secret) => resolveSecretValue(secret, environment.config, ledger),
  };

  const screenContext = createScreenContext({
    session: environment.session,
    budget: environment.budget,
    runId: environment.runId,
    attemptId: environment.attemptId,
    config: environment.config,
    steps: environment.steps,
    secrets,
    artifacts: environment.artifacts,
    redaction: ledger,
  });
  const { engine } = screenContext;
  /** What the engine adds over the session (`Engine.extend`), built on first read, with its steps in this attempt. */
  const extension = lazily(() => environment.session.extend(engineStepFactory(environment, engine), createScreen(screenContext)));

  // A test's `screen` and `app` stay on the first screen; the agent and the engine's context members go to the focused one.
  const pinned = pinnedScreenContext(screenContext);
  const screenExtension = engineScreenExtender(extension, (over) => engineStepFactory(environment, over), environment.target);
  const lifecycleOf = (over: LocatorEngine): AppLifecycle => appLifecycle(environment, over);
  const screen = lazily(() => ownScreen(pinned, screenExtension, lifecycleOf));
  const app = lazily(() => createApp(lifecycleOf(pinned.engine), extension()?.app));
  const context = lazily(() => createSessionContext({
    platform: environment.target.platform,
    screen: screen(),
    app,
    base: screenContext,
    lifecycle: lifecycleOf,
    members: () => extension()?.context ?? {},
    metadata: () => extension()?.metadata,
    screenExtension,
  }));
  return { ledger, secrets, engine, extension, screen, app, context };
}

let agentFixtureFactory: (typeof import('../agent/index.ts'))['createAgentFixture'] | undefined;

/** Preloads the agent fixture through an ESM import when Node disables synchronous `require(esm)`. */
export async function preloadAgentIfNeeded(): Promise<void> {
  if (agentFixtureFactory === undefined && process.features.require_module === false) {
    ({ createAgentFixture: agentFixtureFactory } = await import('../agent/index.ts'));
  }
}

function loadAgentFixture(): (typeof import('../agent/index.ts'))['createAgentFixture'] {
  agentFixtureFactory ??= (createRequire(import.meta.url)('@e2e-dev/core/lib/agent/index') as typeof import('../agent/index.ts')).createAgentFixture;
  return agentFixtureFactory;
}

/** Bind lazily so inspecting the app never selects a model or opens a screen. */
export function createClient(environment: ClientEnvironment): Client {
  const { ledger, secrets, engine, extension, screen, app, context } = clientSurface(environment);
  /**
   * The agents this attempt can run with, resolved once each: the test's pin
   * (else the run's agent) when a call names none, or any configured agent a
   * call names. Each is preflighted on first use, so a second agent's missing
   * credential surfaces where it is first needed, as one run-level failure.
   */
  const { config } = environment;
  const attemptAgentName = environment.agent ?? config.agentNames[0]!;
  const selections = new Map<string, AgentSelection>();
  const select = (requested: string | undefined): AgentSelection => {
    if (requested !== undefined && (typeof requested !== 'string' || requested === '')) {
      throw new TestError('INVALID_ARGUMENT', 'agent must be the name of a configured agent');
    }
    const name = requested ?? attemptAgentName;
    const cached = selections.get(name);
    if (cached !== undefined) return cached;
    const resolved = config.agents.get(name);
    if (resolved === undefined) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `unknown agent "${name}"; configured: ${[...config.agents.keys()].join(', ')}${didYouMean(name, [...config.agents.keys()])}`,
      );
    }
    environment.models.preflight(resolved, name);
    // One object for both, so `resolveAgentTools` resolves the tools once for the model loop and replay.
    const services = environment.services ?? {};
    const tools = () => agentRuntime.withEngineTools(resolveAgentTools(resolved.tools, services, `agents.${name}`), `agents.${name}`);
    const selection: AgentSelection = {
      name,
      config: resolved,
      executor: resolved.executor ?? lazyBuiltInAgent(resolved, tools),
      // The built-in agent's assertions go to the judgment tier, so a
      // configured `judge` judges them. Only a custom executor judges its
      // own assertions through `runStep`.
      customExecutor: resolved.executor !== undefined,
      // Built on first use: a run whose `agent.act()` steps go to a custom
      // executor may have no model at all and must not fail on a
      // MODEL_UNAVAILABLE it would never hit; a judgment still fails with it
      // on its first call, unless the executor answers judgments itself.
      judge: lazily(() => environment.models.judge(resolved, name, environment.attempt)),
      agentContext: joinAgentContext(resolved.context, environment.agentContext),
      ...(resolved.executor === undefined ? { tools } : {}),
    };
    selections.set(name, selection);
    return selection;
  };

  const agentRuntime: AgentContext = {
    engine,
    steps: environment.steps,
    select,
    reportUnservedModel: environment.models.unservedModel,
    config: environment.config,
    target: {
      name: environment.target.name,
      platform: environment.target.platform,
      verbs: environment.session.verbs,
      tapModifiers: environment.session.tapModifiers,
    },
    attempt: environment.attempt,
    priorSteps: environment.priorSteps,
    secrets,
    redact: ledger.redact,
    redactCut: ledger.redactCut,
    artifacts: environment.artifacts,
    ...(environment.cache !== undefined ? { cache: environment.cache } : {}),
    ...(environment.debug !== undefined ? { debug: environment.debug } : {}),
    withEngineTools: (project, label) => withEngineTools(project, extension()?.agentTools, environment.target.engine.name, label),
  };

  const agent = lazily(() => {
    // A step must open before the method returns, even if the caller forgets to await it.
    return loadAgentFixture()(agentRuntime);
  });
  return {
    agentRuntime,
    get agent() { return agent(); },
    get app() { return app(); },
    get screen() { return screen().screen; },
    get context() { return context(); },
    services: environment.services ?? {},
    actionTimeout: () => engine.actionTimeout,
  };
}

/**
 * What the engine gives each screen (`EngineExtension`'s `keyboard` and
 * `screen`), each hook built with the step factory `stepOf` makes over the
 * screen's engine, so the screen's steps name it.
 */
export function engineScreenExtender(extension: () => EngineExtension | undefined, stepOf: (engine: LocatorEngine) => EngineStepFactory, target: Pick<ResolvedTarget, 'engine'>): ScreenExtender {
  const engineName = target.engine.name;
  const checked = <T>(value: T, hook: string, kind: 'object' | 'function', what: string): T => {
    if (typeof value !== kind || value === null) throw new ConfigurationError('INVALID_CONFIG', `engine ${engineName}: extend().${hook} must return ${what}`);
    return value;
  };
  return (own) => {
    const declared = extension();
    if (declared === undefined) return {};
    const step = stepOf(own.engine);
    const { keyboard, screen } = declared;
    return {
      keyboard: keyboard === undefined ? undefined : (core) => checked(keyboard(core, step), 'keyboard', 'object', 'an object of keys'),
      // A plain object, as `addMembers` copies own properties only.
      members: screen === undefined ? undefined : (built) => checked(screen(built, step), 'screen', 'object', 'an object of members'),
    };
  };
}

/**
 * An agent's project tools with the engine's (`EngineExtension.agentTools`)
 * beside them, each held to what a project tool is held to. A name both hold
 * is refused: which of the two the model would call is not the project's to
 * guess.
 */
function withEngineTools(
  project: Readonly<Record<string, AgentTool>>,
  engineTools: Readonly<Record<string, AgentTool>> | undefined,
  engineName: string,
  label: string,
): Readonly<Record<string, AgentTool>> {
  if (engineTools === undefined) return project;
  const checked = resolveTools(engineTools, `engine ${engineName}'s extend().agentTools`, (message) => new ConfigurationError('INVALID_CONFIG', message));
  for (const name of Object.keys(checked)) {
    if (Object.hasOwn(project, name)) {
      throw new ConfigurationError('INVALID_CONFIG', `${label}.tools.${name}: engine ${engineName} offers the agent a tool of that name; rename it`);
    }
  }
  return { ...project, ...checked };
}

/** What an engine's context members are built from: the session, and the step recorder and budget their calls run under. */
type EngineMemberEnvironment = Pick<ClientEnvironment, 'config' | 'target' | 'session' | 'steps' | 'budget' | 'runId' | 'attemptId' | 'artifacts'>;

/** A context over one session, outside any attempt's fixtures. */
export interface EngineMembers {
  /** The shared defaults for each client operation. */
  readonly engine: LocatorEngine;
  /**
   * The session's context as a `launch()` session holds it: `platform`,
   * `metadata`, `app`, `screen`, the other screens where the engine has
   * them, and what the engine adds (`EngineExtension.context`).
   */
  readonly context: OwnerlessContext;
  /** The context's `app`. */
  readonly app: App;
}

/**
 * A context over one session, with what the engine adds to it and its calls recorded in `environment.steps` under
 * `environment.budget`. `e2e mcp` gives it to the code of a session
 * attached to a held test, whose calls are not the test's steps. What a
 * member changes lives in the session, so the held test sees it.
 */
export function createEngineMembers(environment: EngineMemberEnvironment): EngineMembers {
  const { engine, context, app } = clientSurface(environment);
  return { engine, context: context(), app: app() };
}

/**
 * The built-in agent, built from the entry's `system` and the project tools
 * `tools` resolves, behind a dynamic import, so the agent's loop loads only
 * if an `agent.act()` step actually runs. Deterministic suites and
 * custom-executor projects never pay for it.
 */
function lazyBuiltInAgent(config: ResolvedAgentConfig, tools: () => Readonly<Record<string, AgentTool>>): StepExecutor {
  let executor: StepExecutor | undefined;
  return {
    // Cache provenance and model policyVersion record this wrapper, not the
    // delegate it constructs, so both carry the one identity.
    ...BUILT_IN_AGENT,
    ...BUILT_IN_CAPABILITIES,
    async runStep(context) {
      if (executor === undefined) {
        const { createBuiltInAgent } = await import('../agent/default-agent.ts');
        executor = createBuiltInAgent({ system: config.system, tools: tools() });
      }
      return executor.runStep(context);
    },
  };
}

/** Trusted config context first, then test/group context. */
function joinAgentContext(
  configContext: string | undefined,
  testContext: string | undefined,
): string | undefined {
  const parts = [configContext, testContext].filter(
    (part): part is string => part !== undefined && part.trim() !== '',
  );
  return parts.length === 0 ? undefined : parts.join('\n');
}
