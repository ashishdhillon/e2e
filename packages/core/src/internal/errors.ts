/** Runner-owned error taxonomy and exit-code mapping. */

import { stripVTControlCharacters } from 'node:util';
import { ConfigurationError, E2E_ERROR_MARKER, E2EError, type E2EErrorOptions, type ErrorCategory, type ErrorDetails } from './error-classes.ts';
import { realmSlot } from './realm-slot.ts';
import { sourceLocation, type SourceLocation } from './source.ts';
import {
  ENGINE_ERROR_CODES,
  EngineError,
  RETRYABLE_ENGINE_ERROR_CODES,
  type EngineErrorCode,
} from '../engine/contract.ts';

export { ConfigurationError, E2EError, type E2EErrorOptions, type ErrorCategory, type ErrorDetails } from './error-classes.ts';

/** Message of an arbitrary thrown value, for diagnostics that must not throw. */
export function errorMessage(cause: unknown): string {
  try {
    return cause instanceof Error ? String(cause.message) : String(cause);
  } catch {
    // An object without a prototype, or one whose `toString` throws.
    return 'a value that cannot be shown as text';
  }
}

/** The redactor `serializeError` falls back to, on `globalThis` so a project's copy of e2e shares it. */
const redactorSlot = realmSlot<(text: string) => string>('e2e.error-redactor.v1');

/** Installs the process-wide redactor `serializeError` uses when none is given; `undefined` clears it. */
export function setErrorRedactor(redact: ((text: string) => string) | undefined): void {
  if (redact === undefined) redactorSlot.delete(globalThis);
  else redactorSlot.set(globalThis, redact);
}

/** The process-wide redactor, or text unchanged when none is installed: for diagnostics built with no session at hand. */
export function redactDiagnostic(text: string): string {
  return redactorSlot.get(globalThis)?.(text) ?? text;
}

/** Installs `redact` as that redactor unless one is installed already. */
export function ensureErrorRedactor(redact: (text: string) => string): void {
  if (redactorSlot.get(globalThis) === undefined) redactorSlot.set(globalThis, redact);
}

/** Response body bytes `providerFailureMessage` quotes. */
const MAX_PROVIDER_BODY_BYTES = 1024;

/**
 * The message of a failed model call; for a spent retry chain, that of its
 * last attempt. When a provider's error body does not match the AI SDK's
 * error schema, the SDK leaves it unparsed and keeps only the HTTP status
 * text, empty over HTTP/2, as the message. The status and the body,
 * secret-redacted and cut short, then say what went wrong.
 */
export function providerFailureMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return errorMessage(cause);
  const failure = cause as Error & { reason?: unknown; lastError?: unknown };
  if (failure.name === 'AI_RetryError' && failure.reason !== 'abort' && failure.lastError !== undefined) {
    return providerFailureMessage(failure.lastError);
  }
  if (failure.name !== 'AI_APICallError') return failure.message;
  const { statusCode, responseBody, data } = failure as { statusCode?: unknown; responseBody?: unknown; data?: unknown };
  if (typeof statusCode !== 'number' || statusCode < 400 || typeof responseBody !== 'string' || data !== undefined) {
    return failure.message;
  }
  const status = `HTTP ${String(statusCode)}${failure.message === '' ? '' : ` ${failure.message}`}`;
  const body = responseBody.trim();
  if (body === '') return status;
  const redact = redactorSlot.get(globalThis) ?? ((text: string): string => text);
  const redacted = redact(body);
  const quoted = truncateUtf8(redacted, MAX_PROVIDER_BODY_BYTES);
  return `${status}: ${quoted}${quoted.length < redacted.length ? '…' : ''}`;
}

/**
 * The message of a thrown value led by its code when it is an e2e error, as
 * the CLI prints one: `POLICY_DENIED: forbidden URL scheme: file:`. Any
 * other value is its message alone.
 */
export function codedMessage(cause: unknown): string {
  const code = isE2EError(cause) ? `${cause.code}: ` : '';
  return `${code}${errorMessage(cause)}`;
}

/**
 * Appends a remedy to a message: as a clause after a one-line message, on its
 * own line after a multi-line one (a provider's paragraph, Node's own `Did you
 * mean` line), so the hint never dangles off a sentence that already ended.
 */
export function withHint(message: string, hint: string): string {
  if (hint === '') return message;
  const base = message.trimEnd();
  return `${base}${base.includes('\n') ? '\n' : '; '}${hint}`;
}

/** How deep a `cause` chain is walked for a code or a message. */
const MAX_CAUSE_CHAIN = 8;

/**
 * True when `cause`, or any error on its `cause` chain, satisfies `test`.
 * The harness wraps what an engine throws in its own error (an
 * `ACTION_FAILED` over a `NOT_ACTIONABLE`), so a code is looked for along
 * the chain rather than on the outermost error alone.
 */
export function hasCause(
  cause: unknown,
  test: (error: { readonly code?: unknown; readonly message?: unknown }) => boolean,
): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN && typeof current === 'object' && current !== null; depth += 1) {
    if (test(current as { code?: unknown; message?: unknown })) return true;
    current = reportedCause(current);
  }
  return false;
}

// A test and the runner can load different copies of this module.
const CALLER_CAUSE = Symbol.for('e2e.caller-cause.v1');

/**
 * Expose the caller's exact reason without making it part of the report.
 * An accessor also keeps generic inspection and assertion diffs, which
 * display an Error's own data properties, from printing the reason.
 */
export function withCallerCause<T extends Error>(error: T, reason: unknown): T {
  Object.defineProperties(error, {
    [CALLER_CAUSE]: { value: true },
    cause: { get: () => reason },
  });
  return error;
}

/** Skip caller-owned reasons when following a cause chain for reporting or redaction. */
export function reportedCause(error: object): unknown {
  return CALLER_CAUSE in error || !('cause' in error) ? undefined : error.cause;
}

/** How deep a `cause` chain is followed when an error is described. */
const MAX_CAUSE_DEPTH = 3;

/**
 * An error's message followed by its causes, innermost last: `fetch failed:
 * connect ECONNREFUSED 127.0.0.1:3000`. Node and most libraries put the
 * actionable detail in `cause`, which a bare `message` hides. An aggregate
 * lists each member once, a cause with an empty message contributes its
 * `code`, and a message already present is not repeated.
 */
export function messageWithCauses(error: Error): string {
  const parts = [error.message];
  let current: unknown = reportedCause(error);
  for (let depth = 0; current !== undefined && depth < MAX_CAUSE_DEPTH; depth += 1) {
    const text = describeCause(current);
    if (text !== '' && !parts.includes(text)) parts.push(text);
    current = current instanceof Error ? reportedCause(current) : undefined;
  }
  return parts.join(': ');
}

function describeCause(cause: unknown): string {
  if (cause instanceof AggregateError) {
    const members = [...new Set(cause.errors.map(describeCause).filter((text) => text !== ''))];
    if (members.length > 0) return members.join('; ');
  }
  if (cause instanceof Error) {
    if (cause.message !== '') return cause.message;
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : '';
  }
  return String(cause);
}

export type ErrorPhase =
  | 'config'
  | 'collection'
  | 'filter'
  | 'launch'
  | 'beforeAll'
  | 'beforeEach'
  | 'body'
  | 'afterEach'
  | 'afterAll'
  | 'cleanup'
  | 'report';

/** Where a suite hook ran, in the terms its tests' results use. */
export interface HookScope {
  /** The test file, project-relative. */
  readonly file: string;
  readonly targetId: string;
  /** The describe titles the hook is declared in, outermost first; empty for a file-level hook. */
  readonly titlePath: readonly string[];
}

export interface SerializedError {
  category: ErrorCategory;
  code: string;
  message: string;
  retryable: boolean;
  phase?: ErrorPhase;
  scopeId?: string;
  /** A suite hook failure's scope: the tests it leaves unverified, which `--last-failed` runs again. */
  scope?: HookScope;
  details?: ErrorDetails;
  /** The line in the test file the failure unwound through, when the stack named one. */
  source?: SourceLocation;
  stack?: string;
}

/**
 * Normalizes an engine failure, including one thrown by another copy of the
 * engine module.
 *
 * An engine imported by a config file is loaded through a different module
 * registry than the runner, so its `EngineError` is a different class and
 * `instanceof` misses it. Detection is therefore structural, keyed on the
 * closed code set: without this, every out-of-tree engine's typed failures
 * silently degrade to a generic error and lose their taxonomy. A foreign
 * instance is held to the same retryability rule as the local class.
 */
export function asEngineError(
  value: unknown,
): { code: EngineErrorCode; message: string; retryable: boolean } | undefined {
  if (value instanceof EngineError) return value;
  if (!(value instanceof Error) || value.name !== 'EngineError') return undefined;
  const code = 'code' in value ? value.code : undefined;
  if (!isEngineErrorCode(code)) return undefined;
  const retryable = 'retryable' in value && value.retryable === true;
  if (retryable && !RETRYABLE_ENGINE_ERROR_CODES.has(code)) {
    return { code: 'ENGINE_FAILURE', message: value.message, retryable: false };
  }
  return { code, message: value.message, retryable };
}

function isEngineErrorCode(value: unknown): value is EngineErrorCode {
  return typeof value === 'string' && (ENGINE_ERROR_CODES as readonly string[]).includes(value);
}

/** Every error category, for checking one read off the wire. */
export const ERROR_CATEGORIES: ReadonlySet<unknown> = new Set<ErrorCategory>([
  'test',
  'configuration',
  'infrastructure',
  'internal',
  'interrupted',
]);

/**
 * True for an E2EError from this module copy or another. An engine imported by
 * a config file loads its own copy of the runner, so its errors fail
 * `instanceof E2EError` and every subclass check; test for runner errors with
 * this, and read the subclass off `category` and `code`.
 */
export function isE2EError(value: unknown): value is Error & {
  category: ErrorCategory;
  code: string;
  retryable: boolean;
  details?: ErrorDetails | undefined;
} {
  return (
    value instanceof Error &&
    E2E_ERROR_MARKER in value &&
    value[E2E_ERROR_MARKER] === true &&
    'category' in value &&
    ERROR_CATEGORIES.has(value.category) &&
    'code' in value &&
    typeof value.code === 'string'
  );
}

export class CollectionError extends ConfigurationError {
  constructor(message: string, options: Omit<E2EErrorOptions, 'retryable'> = {}) {
    super('COLLECTION_ERROR', message, options);
    this.name = 'CollectionError';
  }
}

export class InfrastructureError extends E2EError {
  constructor(code: string, message: string, options: Omit<E2EErrorOptions, 'retryable'> = {}) {
    super('infrastructure', code, message, options);
    this.name = 'InfrastructureError';
  }
}

export class TestError extends E2EError {
  constructor(code: string, message: string, options: E2EErrorOptions = {}) {
    super('test', code, message, options);
    this.name = 'TestError';
  }
}

export class TestTimeoutError extends TestError {
  constructor(message: string) {
    super('TEST_TIMEOUT', message);
    this.name = 'TestTimeoutError';
  }
}

/** Maps a category to its process exit code. */
export function exitCodeForCategory(category: ErrorCategory): 0 | 1 | 2 | 3 | 4 | 130 {
  switch (category) {
    case 'test':
      return 1;
    case 'configuration':
      return 2;
    case 'infrastructure':
      return 3;
    case 'internal':
      return 4;
    case 'interrupted':
      return 130;
  }
}

/** Combines exit codes for mixed outcomes using precedence 130 > 4 > 3 > 2 > 1 > 0. */
export function combineExitCodes(codes: readonly number[]): 0 | 1 | 2 | 3 | 4 | 130 {
  const precedence: readonly (0 | 1 | 2 | 3 | 4 | 130)[] = [130, 4, 3, 2, 1, 0];
  for (const candidate of precedence) {
    if (codes.includes(candidate)) return candidate;
  }
  return 0;
}

/**
 * Canonical EngineError -> runner taxonomy mapping.
 * Applies to every engine surface: lifecycle, app, screen, artifacts,
 * state capture/restore, and observation. Non-EngineError causes become
 * non-retryable infrastructure ENGINE_FAILURE.
 */
export function translateEngineError(cause: unknown, suffix = ''): E2EError {
  if (isE2EError(cause)) return classifyError(cause);
  const engineError = asEngineError(cause);
  if (engineError !== undefined) {
    switch (engineError.code) {
      case 'NODE_STALE':
        return new TestError('LOCATOR_NOT_FOUND', `node became stale${suffix}`, { cause });
      case 'FRAME_NOT_FOUND':
        return new TestError('LOCATOR_NOT_FOUND', `${engineError.message}${suffix}`, { cause });
      case 'FRAME_AMBIGUOUS':
        return new TestError('LOCATOR_AMBIGUOUS', `${engineError.message}${suffix}`, { cause });
      case 'NOT_ACTIONABLE':
        return new TestError('ACTION_FAILED', `${engineError.message}${suffix}`, { cause });
      case 'ACTION_MAY_HAVE_COMMITTED':
        return new TestError('ACTION_FAILED', `${engineError.message}${suffix}`, { cause });
      case 'OPERATION_TIMEOUT':
        return new TestError('ACTION_FAILED', `operation timed out${suffix}`, { cause });
      case 'CANCELLED':
        return new E2EError('infrastructure', 'CANCELLED', 'operation cancelled', { cause });
      case 'UNSUPPORTED_CAPABILITY':
        return new E2EError('configuration', 'UNSUPPORTED_CAPABILITY', engineError.message, { cause });
      case 'INVALID_STATE':
        return new TestError('APP_NOT_OPEN', engineError.message, { cause });
      case 'APP_UNREACHABLE':
        return new InfrastructureError('APP_UNREACHABLE', engineError.message, { cause });
      case 'ENGINE_FAILURE':
        return new E2EError('infrastructure', 'ENGINE_FAILURE', engineError.message, { cause });
    }
  }
  return new E2EError('infrastructure', 'ENGINE_FAILURE', errorMessage(cause), { cause });
}

/**
 * Classifies a failure of an engine's `provision` hook. Provisioning runs before
 * any test exists, so nothing thrown there can be a test failure: a harness-
 * classified error keeps the category its author chose (a `ConfigurationError`
 * for an option the engine cannot honour), an engine cancellation stays a
 * cancellation, and everything else - an `EngineError` of any code, a plain
 * `Error` from an installer - is infrastructure.
 */
export function translateProvisioningError(cause: unknown, suffix = ''): E2EError {
  if (isE2EError(cause)) return classifyError(cause);
  const engineError = asEngineError(cause);
  // Its message, not `translateEngineError`'s generic one: an interrupted `provision` names there the leases its rollback could not release.
  if (engineError?.code === 'CANCELLED') return new InfrastructureError('CANCELLED', engineError.message || 'operation cancelled', { cause });
  return new InfrastructureError('ENGINE_FAILURE', `${errorMessage(cause)}${suffix}`, { cause });
}

/** Classifies an arbitrary thrown value into an E2EError; unknown values become test failures. */
export function classifyError(value: unknown): E2EError {
  if (value instanceof E2EError) return value;
  if (isE2EError(value)) {
    const details = (value as { details?: unknown }).details;
    return new E2EError(value.category, value.code, value.message, {
      retryable: value.retryable,
      cause: value,
      ...(isDetails(details) ? { details } : {}),
    });
  }
  if (asEngineError(value) !== undefined) {
    return translateEngineError(value);
  }
  if (value instanceof Error) {
    return new TestError('ERROR', messageWithCauses(value), { cause: value });
  }
  return new TestError('ERROR', String(value));
}

/** Every error a rejection carries: each one of an `AggregateError`, as closing a host or a session throws, else the one. */
export function classifyErrors(value: unknown): E2EError[] {
  return value instanceof AggregateError ? value.errors.map(classifyError) : [classifyError(value)];
}

const MAX_MESSAGE_BYTES = 8192;

/** Serializes an error into the bounded report-1 error shape. */
export function serializeError(
  error: E2EError,
  extras: {
    phase?: ErrorPhase;
    scopeId?: string;
    scope?: HookScope;
    projectRoot?: string | undefined;
    /**
     * Replaces secret values in the message, the details, and the stack: an
     * assertion that observed a secret on screen, or a message that quoted
     * one, must not carry it into the report. Defaults to `setErrorRedactor`'s.
     */
    redact?: ((text: string) => string) | undefined;
    /** The line a failed step already reported for this failure, reported as is so the step and the attempt agree. */
    stepSource?: SourceLocation | undefined;
    /** The line of the step call that failed, reported when neither stack names a project line. */
    callSite?: SourceLocation | undefined;
  } = {},
): SerializedError {
  const redact = extras.redact ?? redactorSlot.get(globalThis) ?? ((text: string): string => text);
  const serialized: SerializedError = {
    category: error.category,
    code: error.code,
    message: recordedText(error.message, redact, MAX_MESSAGE_BYTES),
    retryable: error.retryable,
  };
  if (extras.phase !== undefined) serialized.phase = extras.phase;
  if (extras.scopeId !== undefined) serialized.scopeId = extras.scopeId;
  if (extras.scope !== undefined) serialized.scope = extras.scope;
  if (error.details !== undefined) {
    const details = boundedDetails(error.details, redact);
    if (details !== undefined) serialized.details = details;
  }
  const cause = reportedCause(error);
  const causeStack = cause instanceof Error ? cause.stack : undefined;
  const stack = causeStack ?? error.stack;
  if (stack !== undefined) serialized.stack = recordedText(stack, redact, 65536);
  const root = extras.projectRoot;
  // The line its failed step reported comes first, so the attempt and the step agree. Else the cause's stack, then the
  // error's own: a cause the runner wrapped, such as the read an assertion's deadline cut off, unwinds through runner
  // code alone. Node keeps ten frames, so either stack can end before the test line: the step's call stands in.
  const source = root === undefined ? undefined : extras.stepSource ?? sourceLocation(causeStack, root) ?? sourceLocation(error.stack, root) ?? extras.callSite;
  if (source !== undefined) serialized.source = source;
  return serialized;
}

/** Bytes one detail text keeps. */
const MAX_DETAIL_BYTES = 2048;
const DETAIL_TEXT_KEYS = ['locator', 'expected', 'observed', 'role', 'name', 'testId'] as const;
const DETAIL_NUMBER_KEYS = ['matches', 'waitedMs'] as const;

/** Structural check for details on an error from another module copy: the known keys, of the known types. */
function isDetails(value: unknown): value is ErrorDetails {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(record).every(
    ([key, entry]) =>
      ((DETAIL_TEXT_KEYS as readonly string[]).includes(key) && typeof entry === 'string') ||
      ((DETAIL_NUMBER_KEYS as readonly string[]).includes(key) && typeof entry === 'number'),
  );
}

/** `details` with each text field passed through `rewrite`, an empty result dropped; the counts as they were. */
function mapDetailText(details: ErrorDetails, rewrite: (text: string) => string): ErrorDetails {
  const mapped: { -readonly [Key in keyof ErrorDetails]: ErrorDetails[Key] } = {};
  for (const key of DETAIL_TEXT_KEYS) {
    const text = details[key] === undefined ? '' : rewrite(details[key]);
    if (text !== '') mapped[key] = text;
  }
  for (const key of DETAIL_NUMBER_KEYS) {
    const count = details[key];
    if (count !== undefined && Number.isFinite(count)) mapped[key] = count;
  }
  return mapped;
}

/** A serialized error with `redact` run over its message, details, and stack: what a record taken from another session's is put through. */
export function redactSerializedError(error: SerializedError, redact: (text: string) => string): SerializedError {
  return {
    ...error,
    message: redact(error.message),
    ...(error.details === undefined ? {} : { details: mapDetailText(error.details, redact) }),
    ...(error.stack === undefined ? {} : { stack: redact(error.stack) }),
  };
}

/** Details as the report carries them: text redacted, sanitized, and bounded, empty text dropped, nothing when nothing is left. */
function boundedDetails(details: ErrorDetails, redact: (text: string) => string): ErrorDetails | undefined {
  const bounded = mapDetailText(details, (text) => recordedText(text, redact, MAX_DETAIL_BYTES));
  return Object.keys(bounded).length === 0 ? undefined : bounded;
}

/** C0/C1 control characters except tab and newline. */
// oxlint-disable-next-line no-control-regex -- the control range is the point
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/**
 * Strips ANSI escape sequences, then C0/C1 control characters except tab and
 * newline. Libraries color their own messages; left in, the color codes reach
 * the report as literal text and the terminal as `\uFFFD[31m` noise.
 */
export function sanitizeText(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_PATTERN, '\uFFFD');
}

/** C0/C1 control characters except tab, newline, and a carriage return that starts a `\r\n`. */
// oxlint-disable-next-line no-control-regex -- the control range is the point
const RECORDED_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/g;

/**
 * `sanitizeText` that keeps `\r\n` line breaks, for text the run records:
 * serialized errors and skip reasons, which reach report files and reporter
 * events. A lone `\r` still becomes U+FFFD, since on
 * a terminal it rewinds the line and the text after it overwrites the text
 * before.
 */
export function sanitizeRecordedText(text: string): string {
  return stripVTControlCharacters(text).replace(RECORDED_CONTROL_PATTERN, '\uFFFD');
}

/**
 * Text the run records, in the one order that keeps a value out of it: redact,
 * strip terminal controls, redact again, then bound. Stripping can join the
 * halves of a value an escape split, so the second redaction is the one that
 * catches it; the first still catches a value the strip itself would mangle.
 * A caller that records raw text should go through here rather than spell the
 * order itself. A caller that re-records text already serialized through
 * `serializeError` has had the strip and needs only the redaction.
 */
export function recordedText(text: string, redact: (text: string) => string, maxBytes?: number): string {
  const recorded = redact(sanitizeRecordedText(redact(text)));
  return maxBytes === undefined ? recorded : truncateUtf8(recorded, maxBytes);
}

/** Truncates a string so its UTF-8 encoding fits maxBytes without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  // A UTF-16 code unit is 3 UTF-8 bytes at most, so most strings fit without being encoded.
  if (text.length * 3 <= maxBytes) return text;
  const bytes = UTF8.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  // Back up off any UTF-8 continuation bytes (10xxxxxx) so the cut lands on a
  // code point boundary; the lead byte at the cut is excluded with its tail.
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return UTF8_DECODER.decode(bytes.subarray(0, end));
}
