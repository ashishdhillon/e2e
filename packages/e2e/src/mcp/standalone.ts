/** MCP owns standalone sessions. Attaching to a worker never starts or stops these resources. */
import path from 'node:path';
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import { classifyError, errorMessage, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { ResolvedTarget } from '../config/project.ts';
import { targetServiceNames, type ResolvedRunConfig } from '../config/resolve-run.ts';
import { createAttemptArtifacts } from '../run/artifacts.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import { outputLayout } from '../run/output.ts';
import { copyServiceValues, mergeServices, NO_SERVICES, pickServices, seenServices, servicesToStart, startServices, type ResolvedService } from '../run/services.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';
import type { PooledService, ServicePool } from './service-pool.ts';

interface SessionOptions {
  readonly config: ResolvedRunConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly services?: { file: string; pool: ServicePool };
  readonly notice?: StandaloneHostOptions['notice'];
  readonly test?: StandaloneTest | undefined;
}

export interface StandaloneSession {
  readonly automation: AutomationSession;
  readonly test: StandaloneTestRun | undefined;
  close(): Promise<readonly SerializedError[]>;
}

/** Failed opens and normal closes release the same resources in reverse order. */
export async function openStandaloneSession(options: SessionOptions): Promise<StandaloneSession> {
  const { config, target, test, signal, headed, notice } = options;
  let releaseRegistry: (() => void) | undefined;
  let services = NO_SERVICES;
  let host: StandaloneHost | undefined;
  let automation: AutomationSession | undefined;
  let guests: AttemptGuestSessions | undefined;
  let testRun: StandaloneTestRun | undefined;
  const errors: SerializedError[] = [];
  const failure = (cause: unknown) => errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  const finish = async () => {
    // Hooks can still drive the app. Guest secrets must cover the last primary download.
    try { if (testRun) errors.push(...await testRun.teardown()); } catch (cause) { failure(cause); }
    try { if (guests) for (const cause of await guests.settle('passed')) failure(cause); } catch (cause) { failure(cause); }
    try { if (automation) errors.push(...await automation.close()); } catch (cause) { failure(cause); }
    try { if (host) errors.push(...await host.close()); } catch (cause) { failure(cause); }
    try { await services.stop(failure); } catch (cause) { failure(cause); }
    guests?.[Symbol.dispose]();
    releaseRegistry?.();
    return errors;
  };
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = () => closing ??= finish();
  try {
    // Start or join the services the target sees before the engine starts: the
    // services that start on their own, the ones the target's engine or `needs`
    // require, and the ones those need, in the order a run starts them. A
    // service another session on this config file started is joined as it runs,
    // even when the config was edited since. Each service a session starts only
    // joins services the session already holds, so two sessions never wait on
    // each other's starts.
    const shared = options.services;
    const neededNames = targetServiceNames(target);
    const seen = seenServices(config.services, neededNames);
    const cleanupFailed = (cause: unknown) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning');
    // Holds are released in reverse of the order their services started,
    // whichever session started each, as a run stops its services.
    const release = async (holds: PooledService[], onFailure: (cause: unknown) => void) => {
      for (const held of holds.splice(0).toSorted((first, second) => second.order - first.order)) {
        try {
          await held.stop(onFailure);
        } catch (cause) {
          onFailure(cause);
        }
      }
    };
    // A service holds the services it needs, each through a hold of its own,
    // until it has stopped. So a needed service keeps running while any service
    // that needs it runs, whichever session started either.
    const hold = (service: ResolvedService, holdSignal: AbortSignal): Promise<PooledService> => {
      if (shared === undefined) {
        return Promise.resolve({ ...NO_SERVICES, order: 0, onExit: () => () => undefined });
      }

      return shared.pool.acquire(
        JSON.stringify([shared.file, service.name]),
        async (scope, exited) => {
          const needed: PooledService[] = [];
          const unsubs: (() => void)[] = [];
          const unsubscribeAll = (): void => {
            for (const unsub of unsubs.splice(0)) unsub();
          };

          try {
            for (const need of config.services.filter(({ name }) => service.needs.includes(name))) {
              const heldNeed = await hold(need, scope);
              needed.push(heldNeed);
              // Evict this dependent service from the pool if a service it depends on exits unexpectedly.
              unsubs.push(heldNeed.onExit(exited));
            }

            const order = shared.pool.nextOrder();

            // The `force` signal never aborts. The server handles one Ctrl+C or
            // SIGTERM and stops every session. A second signal ends the process,
            // so there's no later signal to pass on.
            const started = await startServices(
              [service],
              scope,
              NEVER_ABORTS,
              {
                starting: () => undefined,
                ready: (name, ms) => notice?.('service', `"${name}" started in ${ms} ms`),
                stopFailed: cleanupFailed,
              },
              {
                registry: config,
                needed: mergeServices(needed),
                runtime: {
                  projectRoot: config.projectRoot,
                  ci: config.ci,
                  env: options.env,
                  notice: (message) => notice?.('service', processSecrets.redact(message)),
                  onUnexpectedExit: (_service, cause) => {
                    // The pool lets go first, so a session opened on hearing of the exit starts the server afresh.
                    exited();
                    notice?.('service', processSecrets.redact(cause.message), 'warning');
                  },
                },
              },
            );

            // The pool stops a service that exits on its own, and again when
            // its last session closes, possibly while the first stop still
            // runs. Each call waits for the one stop and gets its failures.
            const failures: unknown[] = [];
            const record = (cause: unknown) => failures.push(cause);
            const stopAll = async () => {
              unsubscribeAll();
              try {
                await started.stop(record);
              } finally {
                await release(needed, record);
              }
            };
            let stopping: Promise<void> | undefined;

            return {
              ...started,
              order,
              stop: async (onFailure) => {
                stopping ??= stopAll();
                await stopping;

                for (const cause of failures) {
                  onFailure(cause);
                }
              },
            };
          } catch (cause) {
            unsubscribeAll();
            await release(needed, cleanupFailed);

            throw cause;
          }
        },
        holdSignal,
      );
    };
    const held: PooledService[] = [];

    try {
      for (const service of servicesToStart(config.services, neededNames)) {
        held.push(await hold(service, signal));
      }
    } finally {
      // A failed start releases the services already held when the open fails.
      services = mergeServices(held.toSorted((first, second) => first.order - second.order));
    }

    const seenNames = new Set(seen.map(({ name }) => name));
    const hiddenNames = config.services.flatMap(({ name }) => (seenNames.has(name) ? [] : [name]));
    const visible = pickServices(services, [...seenNames]);
    const values = copyServiceValues({ ...visible.wire, hiddenNames }, visible.call);
    checkAgentTools(config.agents, values);
    releaseRegistry = holdSecretRegistry(config);
    host = await startHost({
      config, target, headed, signal, services: values,
      ...(notice && { notice }),
    });
    const testId = test?.pair.test.id ?? `session:${target.name}`;
    const { runId } = host;
    automation = await launchSession(host, {
      signal, timeoutMs: options.timeoutMs, agent: test?.pair.agent,
      test: { testId, titlePath: [], index: 0 },
      output: ({ id: attemptId, steps, ledger }) => {
        const artifactsRoot = outputLayout(config.output).results;
        const segments = ['mcp', `${target.name}-${attemptId}`];
        if (!test && !config.artifactStore) return localArtifacts(path.join(artifactsRoot, ...segments), attemptId, ledger);
        const artifacts = createAttemptArtifacts({
          artifactsRoot, segments,
          attemptId, identity: { runId, testId }, currentStepId: () => steps.currentStepId, ledger,
          ...(config.artifactStore && { store: config.artifactStore }),
        });
        if (test) guests = new AttemptGuestSessions(steps, artifacts, { keep: undefined, trace: undefined, filePrefix: '', cleanupTimeout: config.cleanupTimeout });
        return artifacts;
      },
    });
    if (test && guests) {
      testRun = createStandaloneTestRun(automation, test, {
        config, target, headed, engine: host.engine, guests,
        onLaunchCleanup: (error) => errors.push(error),
        notice: (message) => notice?.(target.name, message),
      });
    }
    return { automation, test: testRun, close };
  } catch (cause) {
    for (const error of await close()) notice?.(target.name, error.message, 'warning');
    throw cause;
  }
}
