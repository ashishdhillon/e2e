import { ConfigurationError, E2EError, InfrastructureError, TestError, withHint, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { validateEngineOverrides } from '@e2e-dev/core/lib/engine/results';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import type { ClientEnvironment } from '@e2e-dev/core/lib/run/client';
import { checkContextName, checkOverrides, checkSignal, checkStorage } from '@e2e-dev/core/lib/run/context-options';
import type { EngineHost, RestoredState } from '@e2e-dev/core/lib/run/engine-host';
import { throwClosingErrors } from '@e2e-dev/core/lib/run/host-lifecycle';
import { redactOpeningError } from '@e2e-dev/core/lib/run/redact-opening';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { ReserveHost } from '@e2e-dev/core/lib/run/reservations';
import { startHost, type StandaloneHost } from '@e2e-dev/core/lib/run/standalone';
import { restoredStorage } from '@e2e-dev/core/lib/run/storage-blob';
import type { ResolvedConfig } from '../config/project.ts';
import { targetServiceNames } from '../config/resolve-run.ts';
import type { LaunchFixture, TestContext } from '../types/context.ts';
import type { ContextRecordings } from './context-recordings.ts';
import type { AttemptGuestSessions, GuestName } from './guests.ts';
import type { TestArtifacts } from './screenshots.ts';
import { testContext } from './test-context.ts';

interface Hosting {
  readonly config: ResolvedConfig;
  readonly headed: boolean;
  readonly reserveHost?: ReserveHost | undefined;
  readonly guests: AttemptGuestSessions;
  readonly sessions?: readonly string[];
  restore?(session: string, guestSession: TargetSession): Promise<RestoredState>;
  readonly recordings: ContextRecordings | undefined;
  readonly engine: EngineHost;
  /** Whether the test fails on the app's uncaught errors, so a client whose session reports none is refused. */
  readonly failOnAppError: boolean;
  /** The started services visible to a destination target, for cross-target `launch({ target })`. */
  readonly servicesForTarget?: ((targetName: string) => Readonly<Record<string, unknown>>) | undefined;
  onLaunchCleanup(error: SerializedError): void;
  notice?(message: string): void;
}

/** Resolve once so storage, replay and the handle all use the same destination. */
function checkOptions(input: unknown, environment: ClientEnvironment, hosting: Hosting) {
  if (!isRecord(input)) throw new TestError('INVALID_ARGUMENT', 'launch() takes an options object with a name');
  rejectUnknownOptions('launch', input, ['name', 'session', 'storage', 'signal', 'overrides', 'target']);
  const { name, session, signal, target: requested } = input;
  checkContextName(name, 'launch()');
  if (processSecrets.redact(name) !== name) throw new TestError('INVALID_ARGUMENT', 'launch() name must not contain a secret');
  if (/^(default|video)$/i.test(name)) throw new TestError('INVALID_ARGUMENT', `launch() cannot use the reserved name "${name}"`);
  checkSignal('launch()', signal);
  if (signal?.aborted) throw new InfrastructureError('CANCELLED', 'launch() was cancelled before it started');
  const storage = checkStorage('launch()', input['storage']);
  const overrides = checkOverrides('launch', input['overrides']);
  const shared = requested === undefined || requested === environment.target.name;
  const destination = shared ? undefined : hosting.config.targets.find((item) => item.name === requested);
  if (!shared && !destination) throw new ConfigurationError('UNKNOWN_TARGET', `launch() needs a configured target name, got ${JSON.stringify(requested)}`);
  const destinationServices = destination === undefined
    ? (environment.services ?? {})
    : (hosting.servicesForTarget?.(destination.name) ?? environment.services ?? {});
  const unstarted = destination === undefined ? undefined : targetServiceNames(destination).find((service) => destinationServices[service] === undefined);
  if (destination !== undefined && unstarted !== undefined) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `launch() cannot open target "${destination.name}": it needs service "${unstarted}", which this run didn't start. Select that target in the run too, or drop autoStart: false from the service`,
    );
  }
  const effectiveTarget = destination ?? environment.target;
  if (overrides !== undefined) {
    try {
      validateEngineOverrides(effectiveTarget.engine, overrides);
    } catch (cause) {
      throw redactOpeningError(cause);
    }
  }
  if (session !== undefined) {
    if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'launch() takes either storage or session, never both');
    if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'launch() session must be the name of a session a setup test saves');
    if (destination) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot restore session "${session}" on "${destination.name}": setup sessions run on the test's own target`);
    if (!hosting.sessions?.includes(session)) {
      throw new ConfigurationError('INVALID_CONFIG', withHint(
        `launch({ name: "${name}", session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
        `add sessions: ["${session}"] to the test's options`,
      ));
    }
  }
  return { name, session, signal, storage, overrides, destination };
}

/** Names stay reserved after close because recordings and artifacts outlive their clients. */
export function createLaunch(environment: ClientEnvironment, hosting: Hosting): LaunchFixture {
  const names = new Set<string>();
  return async (input: unknown) => {
    const { signal: phase, deadline } = environment.budget;
    if (phase.aborted || deadline.expired()) throw new InfrastructureError('CANCELLED', 'launch() called after the test phase ended');
    const options = checkOptions(input, environment, hosting);
    const { name } = options;
    const lower = name.toLowerCase();
    if (names.has(lower)) throw new TestError('INVALID_ARGUMENT', `launch() already used the name "${name}" in this test: use a unique name even after dispose()`);
    names.add(lower);
    // Escape Windows device names and trailing dots only on disk. The replay actor is always the original name.
    const stem = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ? `~${name}` : name;
    const { screenshots }: TestArtifacts = environment.artifacts;
    const made = { name, screenshots, key: stem.endsWith('.') ? `${stem}~` : stem };
    const guest = hosting.guests.session(made, options.destination ? undefined : () => hosting.engine.retire());
    let sessionOpened = false;
    const opening = openClient(environment, hosting, made, guest, options, () => { sessionOpened = true; });
    guest.wait(opening);
    try {
      return await opening;
    } catch (cause) {
      if (!sessionOpened) names.delete(lower);
      guest.failed(cause);
      throw cause;
    }
  };
}

/** A client borrows the worker runtime on its own target and owns a host on another. */
async function openClient(
  environment: ClientEnvironment, hosting: Hosting, { name }: GuestName,
  guest: ReturnType<AttemptGuestSessions['session']>, options: ReturnType<typeof checkOptions>,
  onSessionOpen: () => void,
): Promise<TestContext> {
  const { session, storage, overrides, destination } = options;
  const target = destination ?? environment.target;
  const { config, runId } = environment;
  const notice = (message: string) => hosting.notice?.(processSecrets.redact(`context "${name}": ${message}`));
  const onCleanup = (error: SerializedError) => {
    if (guest.pending()) hosting.onLaunchCleanup(error);
  };
  const interrupt = hosting.engine.interruptSignal;
  const phase = environment.budget.signal;
  const opening = new AbortController();
  const cancel = () => opening.abort();
  phase.addEventListener('abort', cancel, { once: true });
  const signal = AbortSignal.any([guest.signal, opening.signal, interrupt, ...(options.signal ? [options.signal] : [])]);
  let dedicated: StandaloneHost | undefined;
  let opened: AutomationSession | undefined;
  let closing: Promise<readonly SerializedError[]> | undefined;
  const finish = async () => {
    const errors = await opened?.close() ?? [];
    if (dedicated) return [...errors, ...await dedicated.close()];
    // A pending app error can surface at close even when the handle released cleanly.
    if (errors.some((error) => error.phase === 'cleanup' || error.code === 'CLEANUP_TIMEOUT')) hosting.engine.retire();
    return errors;
  };
  let explicit: Promise<void> | undefined;
  const close = async (byTest: boolean) => {
    const errors = await (closing ??= finish());
    // The test already observed body failures when it explicitly closed the client.
    const remaining = !byTest && explicit ? errors.filter((error) => error.phase !== 'body') : errors;
    throwClosingErrors(remaining, `closing context "${name}"`, `context "${name}": `);
  };
  try {
    const state =
      storage !== undefined
        ? restoredStorage('launch()', storage, target)
        : session === undefined
          ? undefined
          : (guestSession: TargetSession) => hosting.restore!(session, guestSession);
    const clientServices = destination === undefined
      ? (environment.services ?? {})
      : (hosting.servicesForTarget?.(destination.name) ?? environment.services ?? {});
    if (destination) {
      dedicated = await startHost({
        config, target, headed: hosting.headed, signal: interrupt, services: clientServices,
        reserveHost: hosting.reserveHost, startupSignal: signal, overrides,
        notice: (_target, message) => notice(message), onStartupCleanup: onCleanup,
      });
    }
    const engine = dedicated?.engine ?? hosting.engine;
    opened = await launchSession({
      config, target, engine, runId,
      signal: interrupt, services: clientServices, holdSecrets: hosting.guests.holdSecrets, onLaunchCleanup: onCleanup,
      onEvent: (event) => { if (event.type === 'notice') notice(event.message); },
    }, {
      signal, parentBudget: environment.budget, overrides, onSessionOpen, state,
      test: environment.attempt, ...guest.report,
      agent: environment.agent, agentContext: environment.agentContext, models: environment.models,
      createCache: (guestSession) => hosting.recordings?.cache(name, target, overrides, guestSession.baseUrl),
      ...(hosting.guests.recordsVideo ? { video: 'best-effort' as const } : {}),
      cancelsOnClose: {
        closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
        cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
      },
    });
    if (hosting.failOnAppError && !opened.session.reportsErrors) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `launch() opened context "${name}" on target "${target.name}" (engine ${target.engine.name}), which reports no uncaught app errors: the handle it opened declares no errors, and failOnAppError is on for the test; turn it off for the test, or launch the context on a target whose engine reports errors`,
      );
    }
    const client = opened;
    const context = testContext(client.client, target.name, { name, dispose: () => explicit ??= close(true) });
    if (signal.aborted || !guest.take({
      busy: () => client.steps.busy, abandonRunning: () => client.steps.abandonRunning(),
      settle: async () => { if (!closing && !interrupt.aborted) await client.settle(); },
      close: () => close(false),
    })) throw new InfrastructureError('CANCELLED', `the test that made context "${name}" ended before it was open`);
    return context;
  } catch (cause) {
    for (const error of await finish()) onCleanup(error);
    throw cause;
  } finally {
    phase.removeEventListener('abort', cancel);
  }
}
