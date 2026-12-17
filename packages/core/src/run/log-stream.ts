/**
 * `app.logs` and `app.errors`, and a window screen's: the app's console
 * entries and the errors it did not catch, as the engine reported them
 * during one attempt. Redacted when they arrive and again each time they
 * are read or delivered: the first catches a secret of a session beside
 * this one, which that session takes back when it closes, and the second a
 * secret the attempt learns after an entry arrived. A field is cut past
 * 65,536 characters once it is redacted on arrival, so an app that logs
 * megabytes in a loop holds no more than the cap times the entries kept.
 * A cut field is redacted again as text cut short, so a secret learned
 * later that the cut stops partway through leaves no head behind.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry, AppLogField, TargetSession } from '../engine/surface.ts';
import { CUT_MARKER, cutField, redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** Uncaught errors kept from the first, whatever the cap drops: the ones a `failOnAppError` failure quotes. */
export const FIRST_UNCAUGHT = 3;

/** Every view `streams` made, so a caller can tell a log read from a call that looks like one. */
const logStreams = new WeakSet<object>();

/**
 * One entry as the store keeps it, with its place in the one sequence both
 * kinds share, the screen it came from, as the engine said, and the fields
 * cut at their limit, by the session's app log route or by the store.
 */
interface Kept<T> {
  readonly index: number;
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
  readonly cut: ReadonlySet<AppLogField>;
}

/** One line of an attempt's app log file: a console entry or an uncaught error, told apart by `kind`. */
export type AppLogLine = ({ readonly kind: 'log' } & LogEntry) | ({ readonly kind: 'error' } & AppError);

/** One kind the store keeps: its buffers, each capped on its own, and the subscriptions that take each new entry. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  readonly listeners: Set<(kept: Kept<T>) => void>;
  /** Redacts an entry with what the attempt knows by now, each field in `cut` as text cut short. */
  readonly redact: (value: T, cut: ReadonlySet<AppLogField>) => T;
}

/** What the views of one owner read: `app`'s, or one window screen's. */
export interface LogViewParts {
  /** Names the views in errors and steps: `app.logs`, `screen.errors`. */
  readonly owner: 'app' | 'screen';
  /** The screen whose entries the views hold: an engine id, or `FIRST_SCREEN`; undefined for every screen. */
  readonly screen?: string | undefined;
  /** Records `snapshot` as a step. */
  readonly steps: Pick<StepRecorder, 'run'>;
  readonly session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>;
}

/**
 * What one attempt keeps of the app's console and errors: a test's, a
 * retry's, a serial group member's, a context's. Each entry takes the next
 * index of one sequence shared by both kinds, from 1.
 */
export class AppLogStore {
  private readonly errorsAndWarnings: Kept<LogEntry>[] = [];
  private readonly infoAndDebug: Kept<LogEntry>[] = [];
  private readonly uncaught: Kept<AppError>[] = [];
  private readonly logs: Kind<LogEntry> = {
    name: 'logs',
    buffers: [this.errorsAndWarnings, this.infoAndDebug],
    listeners: new Set(),
    redact: (entry, cut) => redactLogEntry(entry, (text, part) => this.redactField(text, cut.has(part))),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    listeners: new Set(),
    // A cut name has lost its end, so no secret spans it and the message, but one
    // can still start at the `: ` after it: the message is redacted with that before it,
    // and is the whole result when the secret took it. The `name: message` header ends
    // where the message ends, so it is cut when the message is.
    redact: (error, cut) => {
      if (!cut.has('name')) {
        return redactErrorParts(error, (text, part) => this.redactField(text, cut.has(part === 'header' ? 'message' : part)));
      }

      const message = this.redactField(`: ${error.message}`, cut.has('message'));
      return { ...error, name: this.redactField(error.name, true), message: message.startsWith(': ') ? message.slice(2) : message, stack: this.redactField(error.stack, cut.has('stack')) };
    },
  };
  /** Aborts once the attempt's entries end, which ends every subscription. */
  private readonly ended = new AbortController();
  private last = 0;
  /** Calls to listeners not made yet, in the order the entries came, and whether they are being made now. */
  private readonly deliveries: (() => void)[] = [];
  private delivering = false;
  /** How many errors nothing caught arrived, the ones the cap dropped among them. */
  private uncaughtCount = 0;
  private readonly firstUncaught: Pick<Kept<AppError>, 'value' | 'cut'>[] = [];

  /**
   * `redact` replaces the secrets the attempt knows: when an entry arrives,
   * and again each time it is read or delivered. `redactCut` does that for
   * a field cut at its limit; see `SecretLedger.redactCut`.
   */
  constructor(
    private readonly redact: (text: string) => string,
    private readonly redactCut: (text: string) => string,
  ) {}

  /**
   * Keeps a `console` entry as a log and an `error` entry as an error. A
   * `traceOnly` entry, any other source, and anything after `close` are
   * the trace's alone.
   */
  push(entry: AppLogEntry, at: string): void {
    if (this.ended.signal.aborted || entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    const cut = new Set(entry.cut);
    const origin = { screenId: entry.screenId, firstScreen: entry.firstScreen === true, cut };
    const cutText = (part: AppLogField, text: string): string => {
      const result = cutField(text);
      if (result !== text) {
        cut.add(part);
      }

      return result;
    };

    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const redacted = this.logs.redact({ at, level, text: entry.text, ...(location === undefined ? {} : { location }) }, cut);
      this.keep(this.logs, buffer, { index: this.last, ...origin, value: { ...redacted, text: cutText('text', redacted.text), ...(redacted.location === undefined ? {} : { location: { ...redacted.location, url: cutText('url', redacted.location.url) } }) } });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text, stack: '' };
    if (entry.error === undefined && cut.delete('text')) {
      cut.add('message');
    }

    const redacted = this.errors.redact({ at, name, message, stack }, cut);
    const error = { ...redacted, name: cutText('name', redacted.name), message: cutText('message', redacted.message), stack: cutText('stack', redacted.stack) };
    this.uncaughtCount += 1;
    if (this.firstUncaught.length < FIRST_UNCAUGHT) {
      this.firstUncaught.push({ value: error, cut });
    }

    this.keep(this.errors, this.uncaught, { index: this.last, ...origin, value: error });
  }

  /** How many errors nothing caught arrived before `close`, and the first few, redacted with what the attempt knows now. */
  uncaughtErrors(): { readonly count: number; readonly first: readonly AppError[] } {
    // A test may set a provider key after the error arrived, as before a step.
    registerProviderKeys(process.env);
    return { count: this.uncaughtCount, first: this.firstUncaught.map(({ value, cut }) => this.errors.redact(value, cut)) };
  }

  /** Ends the attempt's entries: nothing more is kept, and every subscription ends. What is kept stays readable. */
  close(): void {
    this.ended.abort();
  }

  /** Every entry kept, console entries and errors, oldest first, redacted with what the attempt knows by now. */
  lines(): readonly AppLogLine[] {
    registerProviderKeys(process.env);
    return [
      ...this.logs.buffers.flat().map((kept) => ({ index: kept.index, line: { kind: 'log', ...this.logs.redact(kept.value, kept.cut) } satisfies AppLogLine })),
      ...this.uncaught.map((kept) => ({ index: kept.index, line: { kind: 'error', ...this.errors.redact(kept.value, kept.cut) } satisfies AppLogLine })),
    ]
      .toSorted((a, b) => a.index - b.index)
      .map(({ line }) => line);
  }

  /** `logs` and `errors` of `app`, or of one window screen. */
  streams({ owner, screen, steps, session }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>): boolean => screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen);
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
      const inView = (kept: Kept<T>): boolean => kept.index > after && matches(kept);
      const held = (): Kept<T>[] => kind.buffers.flat().filter(inView).toSorted((a, b) => a.index - b.index);
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      const view: LogStream<T> = {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            return held().map((kept) => kind.redact(kept.value, kept.cut));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
        subscribe: (listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): (() => void) => {
          require();
          if (typeof listener !== 'function') {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() takes the function to call with each entry`);
          }

          rejectUnknownOptions(`${api}.subscribe`, options, ['signal']);
          const signal: unknown = options?.signal;
          if (signal !== undefined && !isAbortSignal(signal)) {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() options.signal must be an AbortSignal`);
          }

          let active = true;
          // Whether the replay has begun: an entry that arrives before it is in the replay, so not delivered live first.
          let replaying = false;
          // The last entry this listener had: a replay call and a live call may both carry one.
          let had = after;
          // What the view held when `subscribe` was called, and what came before the replay: a full buffer drops its
          // oldest as an entry arrives, so a replay that read the buffer later could miss one. Emptied once the replay
          // has them, as `call` keeps both alive for as long as the subscription lasts.
          const initial = held();
          const early: Kept<T>[] = [];
          const unsubscribe = (): void => {
            active = false;
            initial.length = 0;
            early.length = 0;
            kind.listeners.delete(call);
            signal?.removeEventListener('abort', unsubscribe);
            this.ended.signal.removeEventListener('abort', unsubscribe);
          };
          const call = (kept: Kept<T>): void => {
            if (!replaying) {
              early.push(kept);
              return;
            }

            if (!active || signal?.aborted === true || kept.index <= had || !inView(kept)) {
              return;
            }

            had = kept.index;
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            try {
              const result: unknown = listener(kind.redact(kept.value, kept.cut));
              if (typeof result === 'object' && result !== null && 'then' in result) {
                // Not awaited: a listener's promise that rejects must not reach the process as unhandled.
                Promise.resolve(result).catch(() => undefined);
              }
            } catch {
              // A listener runs inside the engine's notification: what it throws must not stop the entries after it, or the attempt.
            }
          };

          // Not through `AbortSignal.any`, which takes only signals of this realm.
          if (signal?.aborted !== true && !this.ended.signal.aborted) {
            signal?.addEventListener('abort', unsubscribe, { once: true });
            this.ended.signal.addEventListener('abort', unsubscribe, { once: true });
            kind.listeners.add(call);
          }

          // Replayed once `subscribe` has returned, so a listener may call what it returned from the start:
          // `const stop = app.logs.subscribe(() => stop())` would otherwise reach `stop` before it is set.
          queueMicrotask(() => {
            replaying = true;
            const replay = [...initial, ...early];
            initial.length = 0;
            early.length = 0;
            this.deliver(replay.map((kept) => () => call(kept)));
          });
          return unsubscribe;
        },
      };
      logStreams.add(view);
      return view;
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }

  /**
   * `text` redacted, or when `cutField` cut it, its kept part by `redactCut`
   * with the marker after it: a secret the attempt learned after the cut
   * leaves only its head before the marker, which no whole value matches.
   */
  private redactField(text: string, cut: boolean): string {
    const marker = cut ? CUT_MARKER.exec(text) : null;
    return marker === null ? this.redact(text) : `${this.redactCut(text.slice(0, marker.index))}${marker[0]}`;
  }

  /** Keeps `kept` in `buffer`, dropping its oldest past the limit, and hands it to each subscription of `kind`. */
  private keep<T>(kind: Kind<T>, buffer: Kept<T>[], kept: Kept<T>): void {
    buffer.push(kept);
    if (buffer.length > LOG_STREAM_LIMIT) {
      buffer.shift();
    }

    // A copy: a listener that subscribes again has had this entry from its replay already.
    this.deliver(Array.from(kind.listeners, (call) => () => call(kept)));
  }

  /**
   * Makes `calls` after the ones already waiting, one at a time. A listener
   * may log, or subscribe, while it runs: what that leads to waits its turn,
   * so every listener gets the entries in the order the store holds them.
   */
  private deliver(calls: readonly (() => void)[]): void {
    this.deliveries.push(...calls);
    if (this.delivering) {
      return;
    }

    this.delivering = true;
    try {
      for (let next = this.deliveries.shift(); next !== undefined; next = this.deliveries.shift()) {
        next();
      }
    } finally {
      this.delivering = false;
    }
  }
}

/** Whether `value` is one of the views `app.logs`, `app.errors`, a screen's, or a watch of them. */
export function isLogStream(value: unknown): boolean {
  return typeof value === 'object' && value !== null && logStreams.has(value);
}

/** Whether `value` works as an `AbortSignal`, whichever realm made it: `instanceof` holds only for this one's. */
function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof value.aborted === 'boolean' &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}

/** `entry` with its text and its location's URL redacted, `redact` told which it redacts. */
function redactLogEntry(entry: LogEntry, redact: (text: string, part: 'text' | 'url') => string): LogEntry {
  const { location } = entry;
  return {
    ...entry,
    text: redact(entry.text, 'text'),
    ...(location === undefined ? {} : { location: { ...location, url: redact(location.url, 'url') } }),
  };
}
