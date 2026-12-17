/**
 * The fixtures of one attempt over an in-memory engine: the real fixture
 * graph (`createFixtures`) with no runner process and no model provider, for
 * unit tests of what a test body receives.
 */

import type { AgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import { createFixtures } from '../../src/run/fixtures.ts';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { ModelAdapters } from '@e2e-dev/core/lib/run/model-adapters';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { E2EConfig } from '../../src/run-types.ts';
import { openEngineSession } from './engine-session.ts';

/** The target name every attempt of this helper runs on. */
export const ATTEMPT_TARGET = 'fake';

export interface AttemptFixturesOptions {
  /** Config beside the one target, such as `agents` or `credentials`. */
  readonly config?: Partial<E2EConfig>;
  /** The attempt's signal, for a test that ends the attempt itself. */
  readonly signal?: AbortSignal;
  /** The test's title path, as the act and judgment prompts open with it; default none. */
  readonly titlePath?: readonly string[];
  /** The test-level `agentContext`, joined to the agents entry's context. */
  readonly agentContext?: string;
  /** The attempt's budget in milliseconds; default 10 s. */
  readonly budgetMs?: number;
  /** Where the attempt keeps its artifacts, the session's videos included; default one that registers nothing under `/tmp`. */
  readonly artifacts?: ArtifactSink;
  /** The attempt's trace-cache context; omitted when caching is off. */
  readonly cache?: AgentCacheContext;
  /** Replaces secret values in what the attempt's steps and reads return. */
  readonly redact?: (text: string) => string;
}

export interface AttemptFixturesResult extends ReturnType<typeof createFixtures> {
  readonly steps: StepRecorder;
  readonly config: ReturnType<typeof resolveConfig>;
  /** The open session, for a test that releases what it registered on it. */
  readonly session: TargetSession;
}

/** The fixtures of one attempt on `engine`, its session's handle open. */
export async function attemptFixtures(
  engine: Engine,
  options: AttemptFixturesOptions = {},
): Promise<AttemptFixturesResult> {
  const target = { name: ATTEMPT_TARGET, engine };
  const config = resolveConfig({ targets: [target], cache: 'off', ...options.config }, { projectRoot: process.cwd(), env: {} });
  const signal = options.signal ?? new AbortController().signal;
  const steps = new StepRecorder('attempt', options.redact === undefined ? {} : { redact: options.redact });
  const artifacts: ArtifactSink = options.artifacts ?? { dir: '/tmp', register: () => 'artifact', link: () => 'artifact' };
  const session = await openEngineSession(engine, { targetName: ATTEMPT_TARGET, signal, artifactsDir: artifacts.dir });
  const client = createFixtures({
    config,
    target: config.targets[0]!,
    session,
    steps,
    budget: new AttemptBudget(signal, new Deadline(options.budgetMs ?? 10_000)),
    runId: 'run',
    attemptId: 'attempt',
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: options.titlePath ?? [], index: 0, signal, memory: new Map() },
    artifacts,
    priorSteps: () => steps.completed(),
    agentContext: options.agentContext,
    saveSession: undefined,
    models: new ModelAdapters(() => {}),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  });
  return { ...client, steps, config, session };
}
