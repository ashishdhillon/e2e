/**
 * The routes a session hands what its handle reports on: the app log, the
 * downloads, and the facts the handle runs on. Each holds what arrives
 * before a sink takes it, within a bound.
 */

import { navigationLabel } from '../internal/urls.ts';
import { timestamp } from '../internal/ids.ts';
import { bound } from '../internal/text.ts';
import { FIRST_SCREEN } from './contract.ts';
import type { LogLocation } from '../types.ts';
import type { EngineEvent, EngineLogOrigin } from './index.ts';
import type { AppEvent, AppLogEntry, AppLogRoute, AppRequest, DownloadRoute, EnvironmentFacts, RequestRoute } from './surface.ts';

/**
 * App log entries one attempt's trace keeps: errors and warnings, and `info`
 * apart so chatter never crowds out an error. The step recorder enforces them.
 */
export const APP_LOG_LIMITS = { errorsAndWarnings: 200, info: 100 } as const;
/**
 * What the session holds while no step recorder takes it, the launch's own,
 * each kind in a buffer of its own that drops its oldest first. Uncaught
 * errors and the two kinds of console line hold as many as `app.errors`
 * and `app.logs` keep, and the other lines, such as failed requests and
 * the engine's own `traceOnly` lines, wait apart, so none of them push out
 * what those read.
 */
const WAITING_LIMITS = { errors: 500, consoleErrorsAndWarnings: 500, consoleInfoAndDebug: 500, traceOnly: 500, other: 500, navigation: 50 } as const;
/** Characters an app log entry's text field holds at most, its cut marker included. */
const MAX_APP_LOG_FIELD_CHARS = 65_536;
/** Downloads held while no sink takes them. */
const MAX_WAITING_DOWNLOADS = 50;
/** Requests held while no sink takes them: a page loading before the runner listens makes dozens. */
const MAX_WAITING_REQUESTS = 2_000;
const TRACKED_KINDS: ReadonlySet<unknown> = new Set(['document', 'data', 'asset', 'navigation']);
const APP_LOG_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info']);
const CONSOLE_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info', 'debug']);

/** The session's app log route; see `AppLogRoute`. */
export function createAppLogRoute(): AppLogRoute {
  let sink: ((event: AppEvent, at: string) => void) | undefined;
  let traceOnly = false;
  let sequence = 0;
  const waiting: Record<keyof typeof WAITING_LIMITS, { event: AppEvent; at: string; sequence: number }[]> = {
    errors: [],
    consoleErrorsAndWarnings: [],
    consoleInfoAndDebug: [],
    traceOnly: [],
    other: [],
    navigation: [],
  };
  const pass = (event: AppEvent): void => {
    if (sink !== undefined) {
      sink(event, timestamp());
      return;
    }
    const kind =
      event.kind === 'navigation' ? 'navigation'
      : event.entry.traceOnly === true ? 'traceOnly'
      : event.entry.source === 'error' ? 'errors'
      : event.entry.source !== 'console' ? 'other'
      : event.entry.level === 'info' || event.entry.level === 'debug' ? 'consoleInfoAndDebug'
      : 'consoleErrorsAndWarnings';
    const held = waiting[kind];
    sequence += 1;
    held.push({ event: traceOnly && event.kind === 'log' ? { kind: 'log', entry: { ...event.entry, traceOnly: true } } : event, at: timestamp(), sequence });
    if (held.length > WAITING_LIMITS[kind]) held.shift();
  };
  return {
    push(entry) {
      pass({ kind: 'log', entry: cutEntry(entry) });
    },
    navigated(line) {
      if (typeof line === 'string' && line.trim() !== '') pass({ kind: 'navigation', line });
    },
    route(next, options) {
      sink = next;
      traceOnly = next === undefined && options?.traceOnly === true;
      if (sink === undefined) return;
      const held = Object.values(waiting).flatMap((each) => each.splice(0));
      for (const { event, at } of held.toSorted((a, b) => a.sequence - b.sequence)) sink(event, at);
    },
  };
}

/**
 * `entry` with each text field cut by `cutField`, so a held entry is no
 * larger than the one `app.logs` keeps. It arrives redacted, and a field
 * is cut after that: a secret cut first would leave its head behind.
 */
function cutEntry(entry: AppLogEntry): AppLogEntry {
  const { location, error } = entry;
  return {
    ...entry,
    text: cutField(entry.text),
    ...(location === undefined ? {} : { location: { ...location, url: cutField(location.url) } }),
    ...(error === undefined ? {} : { error: { name: cutField(error.name), message: cutField(error.message), stack: cutField(error.stack) } }),
  };
}

/**
 * `text` cut to at most `MAX_APP_LOG_FIELD_CHARS` with a marker saying how
 * much it left out, never inside a surrogate pair, so cutting it again
 * leaves it as it is. The kept part is copied: a slice of a string keeps
 * the whole string it came from in memory.
 */
export function cutField(text: string): string {
  if (text.length <= MAX_APP_LOG_FIELD_CHARS) {
    return text;
  }

  // The marker for the whole length is at least as long as the one written, so the result fits.
  let end = MAX_APP_LOG_FIELD_CHARS - marker(text.length).length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }

  const kept = Buffer.from(text.slice(0, end), 'utf16le').toString('utf16le');
  return `${kept}${marker(text.length - end)}`;
}

/** The marker a cut field ends with, for `count` characters left out. */
function marker(count: number): string {
  return `…[cut: ${count} more characters]`;
}

/** The session's request route; see `RequestRoute`. `push` takes a `request` event as the engine sent it, and one not well formed is `untracked`. */
export function createRequestRoute(): RequestRoute & { push(event: Extract<EngineEvent, { readonly type: 'request' }>): void } {
  let sink: ((request: AppRequest) => void) | undefined;
  let dropped = false;
  const waiting: AppRequest[] = [];

  return {
    push(event) {
      // Engines may be plain JavaScript, so the event's own fields are checked.
      const request: AppRequest = event.kind !== 'untracked' && TRACKED_KINDS.has(event.kind) && typeof event.url === 'string' && (event.redirectedFrom === undefined || typeof event.redirectedFrom === 'string')
        ? { kind: event.kind, url: event.url, prefetch: event.prefetch === true, redirectedFrom: event.redirectedFrom }
        : { kind: 'untracked' };

      if (sink !== undefined) {
        sink(request);
      } else if (waiting.length < MAX_WAITING_REQUESTS) {
        waiting.push(request);
      } else {
        dropped = true;
      }
    },
    route(next) {
      sink = next;

      if (sink === undefined) {
        return;
      }

      if (dropped) {
        dropped = false;
        sink({ kind: 'untracked' });
      }

      for (const request of waiting.splice(0)) {
        sink(request);
      }
    },
  };
}

/**
 * The session's download route; see `DownloadRoute`. A sink's writes run
 * one at a time, so downloads keep their order on disk; `onFailure` takes
 * each one that failed.
 */
export function createDownloadRoute(onFailure: (cause: unknown) => void): DownloadRoute {
  type Download = Parameters<DownloadRoute['push']>[0];
  type Sink = Parameters<DownloadRoute['route']>[0] & {};
  let sink: Sink | undefined;
  const waiting: Download[] = [];
  let writes: Promise<void> = Promise.resolve();
  const hand = (to: Sink, download: Download): void => {
    let task: ReturnType<Sink>;
    try {
      task = to(download);
    } catch (cause) {
      writes = writes.then(() => {
        onFailure(cause);
      });
      return;
    }
    writes = writes.then(() => (typeof task === 'function' ? task() : task)).catch(onFailure);
  };
  return {
    push(download) {
      if (sink !== undefined) hand(sink, download);
      else if (waiting.length < MAX_WAITING_DOWNLOADS) waiting.push(download);
    },
    route(next) {
      sink = next;
      if (next !== undefined) for (const download of waiting.splice(0)) hand(next, download);
    },
    async settled() {
      for (let current = writes; ; current = writes) {
        await current;
        if (current === writes) return;
      }
    },
  };
}

/** Whether `value` is absent, or a whole line or column number from 1. */
function isPosition(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1);
}

/** The `location` of a `console` event with its fields only, null when it is malformed. */
function locationOf(value: unknown): LogLocation | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return null;
  const { url, line, column } = value as Partial<Record<keyof LogLocation, unknown>>;
  if (typeof url !== 'string' || !isPosition(line) || !isPosition(column)) return null;
  return { url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

/** The `error` parts of a `pageError` event with their fields only, null when they are malformed. */
function errorPartsOf(value: unknown): ErrorParts | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return null;
  const { name, message, stack } = value as Partial<Record<keyof ErrorParts, unknown>>;
  if (typeof name !== 'string' || typeof message !== 'string' || typeof stack !== 'string') return null;
  return { name, message, stack };
}

/** The origin fields of a `console` or `pageError` event with their fields only, null when they are malformed. */
function originOf(event: EngineLogOrigin): EngineLogOrigin | null {
  const screenId: unknown = event.screenId;
  const firstScreen: unknown = event.firstScreen;
  const traceOnly: unknown = event.traceOnly;
  if (screenId !== undefined && (typeof screenId !== 'string' || screenId === '' || screenId === FIRST_SCREEN)) return null;
  if (firstScreen !== undefined && typeof firstScreen !== 'boolean') return null;
  if (firstScreen === true && screenId === undefined) return null;
  if (traceOnly !== undefined && typeof traceOnly !== 'boolean') return null;
  return {
    ...(screenId === undefined ? {} : { screenId }),
    ...(firstScreen === true ? { firstScreen: true } : {}),
    ...(traceOnly === true ? { traceOnly: true } : {}),
  };
}

/** Whether `value` is a line of text with something in it. */
function isLine(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** An error's `name: message` and the top frame of its stack, as one line. */
function errorLine({ name, message, stack }: ErrorParts): string {
  const head = [name, message].filter(Boolean).join(': ') || 'Uncaught error';
  const top = stack.split('\n').find((frame) => frame.trim().startsWith('at '))?.trim();
  return top === undefined ? head : `${head} ${top}`;
}

/** The parts of an error the app did not catch. */
type ErrorParts = NonNullable<Extract<EngineEvent, { type: 'pageError' }>['error']>;

/**
 * A `console` or `pageError` event as the session takes it: the
 * contract's fields only, so nothing else an engine put on it travels
 * further, and a `pageError`'s text, when the engine gave none, its
 * error's `name: message` and the top frame of its stack.
 */
export type LogEvent =
  | Extract<EngineEvent, { readonly type: 'console' }>
  | (Extract<EngineEvent, { readonly type: 'pageError' }> & { readonly text: string });

/**
 * A `console` or `pageError` event as a `LogEvent`, checked once for
 * both the app log and `onEvent`; undefined when it is malformed.
 */
export function acceptLogEvent(event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): LogEvent | undefined {
  const origin = originOf(event);
  if (origin === null) return undefined;
  if (event.type === 'console') {
    const location = locationOf(event.location);
    if (!CONSOLE_LEVELS.has(event.level) || !isLine(event.text) || location === null) return undefined;
    return { type: 'console', level: event.level, text: event.text, ...(location === undefined ? {} : { location }), ...origin };
  }

  const error = errorPartsOf(event.error);
  if (error === null) return undefined;
  const text = isLine(event.text) ? event.text : event.text === undefined && error !== undefined ? errorLine(error) : undefined;
  if (text === undefined) return undefined;
  return { type: 'pageError', text, ...(error === undefined ? {} : { error }), ...origin };
}

/** An accepted `console` or `pageError` event as an app log entry. */
export function logEventEntry(event: LogEvent): AppLogEntry {
  const origin = {
    ...(event.screenId === undefined ? {} : { screenId: event.screenId }),
    ...(event.firstScreen === true ? { firstScreen: true } : {}),
    ...(event.traceOnly === true ? { traceOnly: true } : {}),
  };
  if (event.type === 'console') {
    return { source: 'console', level: event.level, text: event.text, ...(event.location === undefined ? {} : { location: event.location }), ...origin };
  }

  return { source: 'error', level: 'error', text: event.text, ...(event.error === undefined ? {} : { error: event.error }), ...origin };
}

/**
 * A `system` or `network` event as an app log entry; undefined when it is
 * malformed. A request is one line, method, URL, and status or error; an
 * error status is a warning from 400 and an error from 500, and a request
 * that failed is an error.
 */
export function appLogEntry(event: Extract<EngineEvent, { type: 'network' | 'system' }>): AppLogEntry | undefined {
  switch (event.type) {
    case 'system':
      if (!APP_LOG_LEVELS.has(event.level) || !isLine(event.text)) return undefined;
      return { source: 'system', level: event.level, text: event.text };
    case 'network': {
      if (typeof event.method !== 'string' || typeof event.url !== 'string') return undefined;
      const reason = typeof event.statusText === 'string' && event.statusText !== '' ? ` ${event.statusText}` : '';
      const outcome = typeof event.error === 'string' ? event.error : typeof event.status === 'number' ? `${event.status}${reason}` : '';
      const level = typeof event.error === 'string' || (event.status ?? 0) >= 500 ? 'error' : (event.status ?? 0) >= 400 ? 'warning' : 'info';
      // A secret redacted in the host leaves a URL no parser takes, which reads up to its query as the label would.
      const url = navigationLabel(event.url) || event.url.replace(/[?#].*$/s, '');
      return { source: 'network', level, text: `${event.method} ${url}${outcome === '' ? '' : ` ${outcome}`}` };
    }
  }
}

/** Facts `environment` keeps, and the characters of each key and value once redacted. */
const MAX_ENVIRONMENT_FACTS = 8;
const MAX_ENVIRONMENT_KEY_CHARS = 40;
const MAX_ENVIRONMENT_VALUE_CHARS = 200;

/** The session's environment facts; see `EnvironmentFacts`. */
export function createEnvironmentFacts(): EnvironmentFacts {
  const facts = new Map<string, string>();
  return {
    push(next) {
      if (typeof next !== 'object' || next === null) return;
      for (const [key, value] of Object.entries(next)) {
        if (typeof value !== 'string' || key.trim() === '' || value.trim() === '') continue;
        // Held whole, however long: a cut before redaction could leave a secret's head behind.
        const name = key.trim();
        if (!facts.has(name) && facts.size >= MAX_ENVIRONMENT_FACTS) continue;
        facts.set(name, value.replace(/\s+/g, ' ').trim());
      }
    },
    // Redacted before it is clipped, so no clip leaves the head of a secret behind.
    read: (redact) =>
      facts.size === 0
        ? undefined
        : Object.fromEntries([...facts].map(([name, value]) => [bound(redact(name), MAX_ENVIRONMENT_KEY_CHARS), bound(redact(value), MAX_ENVIRONMENT_VALUE_CHARS)])),
  };
}

/** The events a program's `onEvent` hears; see `SessionEvent`. */
type HeardEvent = Extract<EngineEvent, { readonly type: 'notice' | 'network' | 'system' | 'navigation' | 'error' }> | LogEvent;

/**
 * One event as a program hears it, every text in it redacted: the app can
 * print a password it was handed (`app.basicAuth`, a filled secret) to its
 * console, a URL, or an error.
 */
export function redactHeardEvent<T extends HeardEvent>(event: T, redact: (text: string) => string): T {
  const text = (value: unknown): unknown => (typeof value === 'string' ? redact(value) : value);
  switch (event.type) {
    case 'notice':
      return { ...event, message: redact(String(event.message)) };
    case 'console':
      return { ...event, text: redact(event.text), ...(event.location === undefined ? {} : { location: { ...event.location, url: redact(event.location.url) } }) };
    case 'pageError':
      return { ...event, text: redact(event.text), ...(event.error === undefined ? {} : { error: redactErrorParts(event.error, redact) }) };
    case 'system':
      return { ...event, text: text(event.text) };
    case 'network':
      return {
        ...event,
        url: text(event.url),
        ...(event.statusText === undefined ? {} : { statusText: text(event.statusText) }),
        ...(event.error === undefined ? {} : { error: text(event.error) }),
      };
    case 'navigation':
      return { ...event, line: text(event.line) };
    case 'error':
      return { ...event, error: redactedError(event.error, redact) };
  }
  return event;
}

/**
 * An error's parts with each redacted, and its name and message also as
 * the `name: message` header an error prints as: a secret that spans the
 * two is found only there. The message is then what follows the name in
 * the redacted header, or the whole header, with no name, when the secret
 * took the name's end or the `: ` after it.
 */
export function redactErrorParts<T extends { readonly name: string; readonly message: string; readonly stack: string }>(error: T, redact: (text: string) => string): T {
  const name = redact(error.name);
  const message = redact(error.message);
  const stack = redact(error.stack);
  if (error.name === '' || error.message === '') return { ...error, name, message, stack };
  const header = redact(`${error.name}: ${error.message}`);
  if (header === `${name}: ${message}`) return { ...error, name, message, stack };
  if (header.startsWith(`${name}: `)) return { ...error, name, message: header.slice(name.length + 2), stack };
  return { ...error, name: '', message: header, stack };
}

/**
 * A failure as a program hears it: an error's own class and fields, its
 * message, stack, and every string its fields hold (`details` among them)
 * redacted, and its cause dropped; anything else as redacted text.
 */
function redactedError(error: unknown, redact: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (!(error instanceof Error)) return redact(typeof error === 'string' ? error : String(error));
  seen.add(error);
  const copy = Object.create(Object.getPrototypeOf(error) as object) as Error;
  for (const [key, value] of Object.entries(error)) {
    if (key === 'cause') continue;
    const field = redactedField(value, redact, seen);
    if (field !== undefined) Object.defineProperty(copy, key, { value: field, enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(copy, 'message', { value: redact(error.message), writable: true, configurable: true });
  if (error.stack !== undefined) Object.defineProperty(copy, 'stack', { value: redact(error.stack), writable: true, configurable: true });
  return copy;
}

/**
 * One field of a failure with every string in it redacted, through arrays
 * and plain objects. Any other object, and a cycle, is left out: what it
 * holds cannot be read to redact.
 */
function redactedField(value: unknown, redact: (text: string) => string, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value !== 'object' || value === null) return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (seen.has(value)) return undefined;
  if (value instanceof Error) return redactedError(value, redact, seen);
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactedField(item, redact, seen));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const fields = Object.entries(value).flatMap(([key, item]) => {
    const field = redactedField(item, redact, seen);
    return field === undefined ? [] : [[key, field] as const];
  });
  return Object.fromEntries(fields);
}

/**
 * Calls a program's listener, whose failure, thrown or as a rejected
 * promise, must never fail the engine call that reported to it nor surface
 * as an unhandled rejection.
 */
export function tell<T>(listener: ((value: T) => unknown) | undefined, value: T): void {
  try {
    const result = listener?.(value);
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') Promise.resolve(result).catch(() => undefined);
  } catch {
    // A listener's own failure is the program's, not the session's.
  }
}
