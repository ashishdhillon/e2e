import { AsyncLocalStorage } from 'node:async_hooks';
import { createActionSession } from '@e2e-dev/core/lib/agent/action-session';
import { resolveTimeout } from '@e2e-dev/core/lib/agent/call-options';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { abortError, cancelledError, withAbort } from '@e2e-dev/core/lib/internal/time';
import type { AgentParams } from '@e2e-dev/core/lib/types';

/** One observation history across calls. Each command owns its own recording scope and optional per-call signal. */
export function openInteractiveSession(
  runtime: AgentContext,
  params: AgentParams | undefined,
  timeout: number,
  reopenHint = 'open a new session',
) {
  if (runtime.cache !== undefined && runtime.cache.strict !== false) {
    throw new AgentError('REPLAY_MISSING', 'Interactive sessions run live commands and cannot run with cache.strict');
  }
  const timeoutMs = resolveTimeout(timeout, runtime.config.timeout);
  runtime.steps.limitHistory();
  const callSignal = new AsyncLocalStorage<AbortSignal>();
  const { context, accounting, feed } = createActionSession(runtime, {
    params,
    timeoutMs,
    callSignal: () => callSignal.getStore(),
  });
  const { signal, metrics } = accounting;
  const timer = setTimeout(() => {
    accounting.fatalize(new AgentError('STEP_TIMEOUT', `session exceeded its ${timeoutMs} ms timeout`));
  }, Math.max(1, accounting.remainingMs()));
  // A tool can run several actions and observations. Keep the entire command together.
  let idle = Promise.resolve();
  let closing: Promise<void> | undefined;
  const run = <T>(name: string, body: () => Promise<T>, requestSignal?: AbortSignal): Promise<T> => {
    if (closing !== undefined) {
      return Promise.reject(new ConfigurationError('NO_SESSION', `the session ended before this call ran; ${reopenHint}`));
    }
    if (requestSignal?.aborted === true) {
      return Promise.reject(abortError(requestSignal, cancelledError));
    }
    const activeSignal = requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal]);
    const command = idle.then(() => {
      if (closing !== undefined) throw new ConfigurationError('NO_SESSION', `the session ended before this call ran; ${reopenHint}`);
      if (requestSignal?.aborted === true) throw abortError(requestSignal, cancelledError);
      accounting.checkpoint();
      return runtime.steps.run('agent', 'session', name, async () => {
        const before = metrics.actionSteps;
        feed.resetReport();
        try {
          // Await the body to completion on a per-call cancel so the next call
          // never interleaves with its teardown, while still unwinding at once
          // when the session's own signal (TTL or shutdown) aborts.
          return await withAbort(() => callSignal.run(activeSignal, body), signal, cancelledError);
        } finally {
          runtime.steps.attachAgentDetails({
            metrics: { ...metrics, actionSteps: metrics.actionSteps - before },
            ...(feed.latest === undefined ? {} : { observationRevision: feed.latest.revision }),
            ...feed.reportDetails(),
          });
        }
      });
    });
    idle = command.then(() => undefined, () => undefined);
    // The caller hears of its cancellation immediately while `idle` still drains `command`.
    return withAbort(() => command, activeSignal, cancelledError);
  };
  return {
    context,
    signal,
    run,
    close(): Promise<void> {
      // A command in flight can finish until the session's original deadline.
      closing ??= idle.then(() => {
        clearTimeout(timer);
        accounting.close();
      });
      return closing;
    },
  };
}
