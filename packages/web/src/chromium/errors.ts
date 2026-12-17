/** The engine errors the Chromium engine raises, and the translation of a DevTools protocol failure into them. */

import { ConfigurationError, EngineError, InfrastructureError, isE2EError, TestError, translateCallFailure, type LocatorAction } from '@e2e-dev/core/engine';
import { ProtocolError } from './cdp/connection.ts';

/** A node that left its document, or a ref no read listed: the harness locates it again. */
export function stale(reason: string, cause?: unknown): EngineError {
  return new EngineError('NODE_STALE', reason, { retryable: true, ...(cause === undefined ? {} : { cause }) });
}

/** A node that cannot take the action, for a reason waiting does not change. */
export function notActionable(message: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', message, { retryable: false });
}

/** Something the engine cannot do at all. */
export function unsupported(message: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false });
}

/** Typed text would reach another element than the one the action named. */
export function lostFocus(): EngineError {
  return notActionable('the element did not keep keyboard focus (the app moved it), so the input would reach another element');
}

/** Error text thrown inside the page when a node detached before a mutating op started. */
export const PRE_MUTATION_DETACHED = 'Node is detached before action: it is no longer in the document';

/** Whether `cause` proves a node detached before any page mutation ran. */
export function isPreMutationDetached(cause: unknown): boolean {
  return cause instanceof PageScriptError && cause.message.includes(PRE_MUTATION_DETACHED);
}

/** A page function threw: what it threw, as the protocol reports it. */
export class PageScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageScriptError';
  }
}

/** Protocol and page texts that mean the node, or the document it was in, is gone. */
const GONE = /No node found|Could not find node|Node is detached|no longer in the document|No node with given id|Cannot find object with id|Could not find object with given id|Node is not an element|does not belong to the document|frame was detached|Node with given id does not belong/i;

/** Protocol texts that mean the document a call ran in went away under it: a navigation, or a frame removed. */
const NAVIGATION_RACE = /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Cannot find default execution context|Frame with the given id was not found|No frame for given id found|frame was detached|uniqueContextId not found/i;

/** Texts that mean the tab, its session, or the whole browser went away. */
const CLOSED = /session detached|connection closed|Target closed|No target with given id|Session with given id not found|No session with given id|Target crashed|the tab closed/i;

/** The text of any failure. */
function textOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Whether a failure says the node, or its document, is no longer there (or an engine `NODE_STALE`). */
export function isStaleProtocolError(cause: unknown): boolean {
  if (cause instanceof EngineError) return cause.code === 'NODE_STALE';
  return GONE.test(textOf(cause)) || NAVIGATION_RACE.test(textOf(cause));
}

/** Whether a page call failed because its document went away under it, as a navigation does. */
export function isNavigationRaceError(cause: unknown): boolean {
  return !(cause instanceof EngineError) && NAVIGATION_RACE.test(textOf(cause));
}

/** Whether a failure means the tab's session, or the connection to the browser, is gone. */
export function isDisconnectedError(cause: unknown): boolean {
  if (cause instanceof ProtocolError) return CLOSED.test(cause.message);
  return !(cause instanceof EngineError) && !isE2EError(cause) && CLOSED.test(textOf(cause));
}

/**
 * Translates a failure into the engine error taxonomy. `committed` says
 * input may already have reached the app: then a timeout or a vanished node
 * is `ACTION_MAY_HAVE_COMMITTED`, never something the harness retries.
 */
export function translateCdpError(cause: unknown, label: string, committed = false): Error {
  if (cause instanceof EngineError || isE2EError(cause)) return translateCallFailure(cause, label, committed);
  if (isDisconnectedError(cause)) {
    // A tab that closes because of the input (a "Close" button) is a committed action, as a node that goes away is.
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the tab closed while the input was sent`, { retryable: false, cause });
    return new EngineError('INVALID_STATE', `${label}: the tab closed (${textOf(cause).split('\n')[0]})`, { retryable: false, cause });
  }
  if (isStaleProtocolError(cause)) {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the page changed while the input was sent`, { retryable: false, cause });
    return stale(`${label}: the node is no longer in the page`, cause);
  }
  return translateCallFailure(cause, label, committed);
}

/**
 * Translates the failure of a read that runs engine code in the page's own
 * world: a throw from that code means the page deleted or replaced a
 * built-in it needs (`window.Map = 1`), which is the page's doing, not the
 * engine's.
 */
export function translateReadError(cause: unknown, label: string): Error {
  if (cause instanceof PageScriptError) {
    return new TestError('EVALUATE_FAILED', `${label} failed: the page deleted or replaced a JavaScript built-in that in-page automation code needs: ${cause.message}`, { cause });
  }
  return translateCdpError(cause, label);
}

/** A fill whose value must never leave the engine, in a message or a cause. */
function isSensitive(action: LocatorAction): action is Extract<LocatorAction, { kind: 'fill' }> & { sensitive: true } {
  return action.kind === 'fill' && action.sensitive;
}

/**
 * A sensitive fill's failure rebuilt with no cause, since a cause chain can
 * carry the value wherever it was quoted, and with the value scrubbed from
 * the message, raw and as a JSON string literal would quote it.
 */
function redacted(error: Error, action: LocatorAction): Error {
  if (!isSensitive(action)) return error;
  let text = error.message;
  if (action.value.length > 0) {
    for (const form of [action.value, JSON.stringify(action.value).slice(1, -1)]) text = text.replaceAll(form, '[redacted]');
  }
  if (error instanceof EngineError) return new EngineError(error.code, text, { retryable: error.retryable });
  if (isE2EError(error)) {
    if (error.category === 'configuration') return new ConfigurationError(error.code, text);
    if (error.category === 'infrastructure') return new InfrastructureError(error.code, text);
    return new TestError(error.code, text, { retryable: error.retryable });
  }
  return new EngineError('ENGINE_FAILURE', text, { retryable: false });
}

/**
 * Classifies a failed locator action: stale, not actionable, possibly
 * committed, or an engine fault, as `translateCdpError` does with the
 * action's kind as its label. A `scrollTo` keeps its own budget error,
 * since a scroll toward an edge is safe to repeat. A sensitive fill's value
 * is scrubbed from whatever leaves.
 */
export function classifyCdpActionError(cause: unknown, action: LocatorAction, committed: boolean): Error {
  if (action.kind === 'scrollTo' && cause instanceof EngineError) return cause;
  const translated = translateCdpError(cause, action.kind, committed);
  return redacted(translated, action);
}

/** Translates the failure of input with no element behind it: a pointer action at a point, or a keystroke. */
export function classifyCdpInputError(cause: unknown, label: string, committed: boolean): Error {
  return translateCdpError(cause, label, committed);
}
