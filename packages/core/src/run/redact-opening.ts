/** Redaction for errors a host or session throws directly to its caller. */

import { AgentError, isAgentError } from '../agent/error.ts';
import { classifyError, ConfigurationError, E2EError, serializeError } from '../internal/errors.ts';
import { redactError } from './secrecy.ts';

/** Opening errors go straight to the caller (another test runner, an `@e2e-dev/core` program), never through a report writer. */
export async function redactOpening<T>(open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (cause) {
    throw redactOpeningError(cause);
  }
}

/** Apply the same boundary to synchronous option resolution and asynchronous startup. */
export function redactOpeningError(cause: unknown): E2EError {
  // Reads the environment again: a config that loads its own keys and then fails has set them since the opening began.
  return redactedCopy(cause, redactError);
}

/** Rebuild from sanitized fields because an engine error can be frozen or carry secrets in arbitrary properties. */
export function redactedCopy(cause: unknown, redact: (text: string) => string): E2EError {
  const classified = classifyError(cause);
  const safe = serializeError(classified, { redact });
  const details = safe.details === undefined ? {} : { details: safe.details };
  let error: E2EError;
  // Another installed copy's agent error is classified as a plain one; its brand still names it.
  const agent = isAgentError(cause) ? cause : undefined;
  if (agent !== undefined) {
    error = new AgentError(agent.code, safe.message, {
      blocked: agent.blocked,
      ...(agent.screenshot === undefined ? {} : { screenshot: redact(agent.screenshot) }),
    });
  } else if (safe.category === 'configuration') {
    const code = redact(safe.code) === safe.code ? safe.code : 'INVALID_CONFIG';
    error = new ConfigurationError(code, safe.message, details);
  } else {
    const fallback = safe.category === 'infrastructure' ? 'ENGINE_FAILURE' : 'ERROR';
    const code = redact(safe.code) === safe.code ? safe.code : fallback;
    error = new E2EError(safe.category, code, safe.message, { retryable: safe.retryable, ...details });
  }
  error.name = redact((agent ?? classified).name);
  // The constructor captured a stack of its own that no redactor has seen, so a stackless source leaves the copy stackless.
  if (safe.stack === undefined) delete error.stack;
  else error.stack = safe.stack;
  return error;
}
