/**
 * The session's `run_code`: JavaScript run against the live app, in the
 * server's own Node process, on the objects a test body gets. `screen`,
 * `app`, `request`, `expect`, `credentials`, `secrets`, `services`, and `context` with
 * its engine members are the real ones, so a line waits,
 * matches, and fails as it does in a test, and a line that passes here is
 * one a test can hold. `code-recorder.ts` stands between the code and those
 * objects only to write down the test line each call spells, for the result
 * and `test_lines`.
 *
 * The code has the authority of a test file: nothing confines it. A coding
 * agent that can write a test and run it has that authority already. What
 * comes back still passes the secret ledger, so a configured secret's exact
 * value is not in the result.
 */

import { Script } from 'node:vm';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import { z } from 'zod';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { asEngineError, classifyError, codedMessage, isE2EError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, withAbort } from '@e2e-dev/core/lib/internal/time';
import { contextMembers } from './engine-context.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { createRequest } from '../run/request.ts';
import { credentialIn, secrets } from '@e2e-dev/core/lib/secrets';
import type { Credentials } from '@e2e-dev/core/lib/types';
import { outsideAttempt } from '../expect/attempt.ts';
import { SoftFailures } from '../expect/soft.ts';
import { expect } from '../expect/index.ts';
import { KeptFailure, Recorder, type Outcome } from './code-recorder.ts';
import { asRunCodeCall, queueRunCodeMicrotask } from './code-strays.ts';
import { sessionHints, type SessionGateway } from './surface.ts';

/** How long one screen action or matcher may wait unless the call says otherwise, in milliseconds. */
const RUN_CODE_TIMEOUT_MS = 5_000;
/** The longest a call may let one line wait. */
const MAX_TIMEOUT_MS = 120_000;
/** The longest one call's code may run, waits on the app included. */
const PROGRAM_TIMEOUT_MS = 300_000;
/**
 * How far past `PROGRAM_TIMEOUT_MS` the deadline of the code's lines falls. It stays above the engine's wait
 * margin (250 ms), which gives up a wait that much before its line's deadline, so no wait gives up before the
 * limit; and below the recorder's `CUT_GRACE_MS`, so a line the limit cut off reaches its deadline while the
 * call still waits for it.
 */
const PROGRAM_DEADLINE_MARGIN_MS = 1_000;
/** The name a syntax error's position is reported against. */
const FILENAME = 'run_code';

/** The parts of the attempt the code's objects are built from. */
type RunCodeAttempt = Pick<AutomationSession, 'agentRuntime' | 'budget' | 'session'> & {
  readonly client: Pick<AutomationSession['client'], 'app' | 'services' | 'screen'> & {
    /** The session's context, as a test body's: `platform`, `metadata`, `app`, `screen`, and what the engine adds (`EngineSessionHandle.extend`). */
    readonly context?: object;
  };
};

/** What the session hands `run_code`. */
export interface RunCodeSession {
  /** The fixtures, runtime, and budget for this call on the session's attempt. */
  readonly attempt: (signal: AbortSignal | undefined) => RunCodeAttempt;
  /**
   * Runs the code outside the attempt and suite hook the process has
   * published (`outsideAttempt`): a standalone `e2e mcp` session's code
   * belongs to no test another session runs. A held test's code is that
   * test's, so it leaves this unset.
   */
  readonly outsideAttempt?: boolean | undefined;
}

interface RunCodeOptions extends RunCodeSession {
  /** Which gateway serves the session, for the names the API lines use. */
  readonly gateway?: SessionGateway | undefined;
  /** The session step, observed once the code ran. */
  readonly context: Pick<StepExecutorContext, 'observe'>;
  /** The session's presenter, so the screen comes back as changes since the one the agent holds. */
  readonly screen: Pick<ScreenPresenter, 'update'>;
  /** Told the source of every line that passed and is not a read, in the order they ran, for `test_lines`. */
  readonly record?: ((passed: readonly string[]) => void) | undefined;
  /** Told the code and cause a call failed with, for usage counting and error classification. */
  readonly onFailed?: ((code: string, cause: unknown) => void) | undefined;
}

interface RunCodeArgs {
  readonly code: string;
  readonly timeout?: number | undefined;
}

/** The rendered result, and whether the call failed. */
interface RunCodeResult {
  readonly text: string;
  readonly failed: boolean;
}

/** How the code ended: what it returned or the error that stopped it, and what it logged. */
interface Ended {
  readonly value: unknown;
  readonly error: { readonly code: string | undefined; readonly message: string } | undefined;
  readonly logs: readonly string[];
  /** What the call itself has to say about how the code ran, apart from what the code logged. */
  readonly notes: readonly string[];
}

/** What `run_code`'s code may call, as the session's opening and the tool's description both spell it. */
export function runCodeApi(session: RunCodeSession, gateway: SessionGateway = 'mcp'): readonly string[] {
  const hints = sessionHints(gateway);
  let context: object | undefined;
  let members: readonly string[] = [];
  let screen: readonly string[] = [];
  try {
    const attempt = session.attempt(undefined);
    context = attempt.client.context;
    members = contextMembers(context);
    // Core puts both navigation methods on every screen, even when the handle lacks the verb.
    screen = Object.entries(Object.getOwnPropertyDescriptors(attempt.client.screen))
      .filter(([name]) => (name !== 'navigate' && name !== 'back') || attempt.session.verbs.has(name))
      .map(([name, descriptor]) => SCREEN_HINTS.get(name) ?? (typeof descriptor.value === 'function' ? `${name}()` : name));
  } catch {
    // Members that cannot be built now fail where the code first calls one, with their own error.
  }
  const windows = ['screens', 'waitForScreen', 'newScreen'].filter((name) => context !== undefined && name in context).map((name) => `${name}()`);
  const core = ['platform', 'metadata', 'app', 'screen', 'storage', ...windows].join(', ');
  return [
    'These are the objects an e2e test body gets; there is no page.',
    ...(screen.length === 0 ? [] : [`screen: ${screen.join(', ')}. The getBy* queries return locators.`]),
    ...RUN_CODE_API,
    `Secrets: fill(credentials.user('name').password) and fill(secrets.get('name')) fill a configured value; credentials.user('name').username is the username. The names are the ones ${hints.openName} lists.`,
    `context: a test body's context: ${core}${members.length === 0 ? '' : `; what the engine adds: ${members.join(', ')}`}.`,
  ];
}

const SCREEN_HINTS = new Map([
  ['getByRole', 'getByRole(role, name?)'],
  ['getByLabel', 'getByLabel(text)'],
  ['getByText', 'getByText(text)'],
  ['getByPlaceholder', 'getByPlaceholder(text)'],
  ['getByTestId', 'getByTestId(id)'],
  ['getByDisplayValue', 'getByDisplayValue(value)'],
  ['scrollUntilVisible', 'scrollUntilVisible(locator)'],
  ['scrollTo', "scrollTo('bottom')"],
  ['swipe', "swipe({ direction: 'down' })"],
  ['tapAt', 'tapAt({ x, y })'],
  ['keyboard', 'keyboard.type(text), keyboard.press(key)'],
  ['screenshot', 'screenshot(label?)'],
  ['startRecording', 'startRecording(options?)'],
  ['navigate', 'navigate(url)'],
  ['waitForURL', 'waitForURL(url)'],
]);

const RUN_CODE_API: readonly string[] = [
  "locator: the same getBy* queries, filter({ has: locator }), or(locator), first(), last(), nth(i); actions tap(), click(), doubleTap(), longPress(), fill(text), pressSequentially(text), clear(), press(key), check(), uncheck(), selectOption(value), hover(), dragTo(locator), scrollIntoView(), swipe({ direction: 'down' }), scrollUntilVisible(locator), scrollTo('bottom'), waitFor(), screenshot(label?); reads textContent(), allTextContents(), count(), inputValue(), getAttribute(name), isVisible(), isHidden(), isEnabled(), isDisabled(), isChecked(), boundingBox().",
  'expect(locator): toBeVisible, toBeHidden, toBeEnabled, toBeDisabled, toBeEditable, toBeChecked, toHaveText, toContainText, toHaveValue, toHaveAttribute, toHaveClass, toHaveCount, toHaveAccessibleName, toHaveRole, with .not. expect(screen): toHaveTitle on windows and toHaveURL on browsers. expect(value): toBe, toEqual, toContain, toMatch, toHaveLength, toBeGreaterThan, toBeLessThan, toBeTruthy.',
  'app: open(), open({ restart: true }), close(); logs and errors, where the engine reports them: await app.logs.snapshot() and await app.errors.snapshot() return what the app wrote to its console and the errors it did not catch so far. context: storage.get(), storage.set(blob), storage.clear(); the last two leave the app closed until app.open().',
  "request: get, post, put, patch, delete, head(url, options?) and fetch(url, { method }) send an HTTP call from this process, a path against the app URL, with the options headers, params, json, body, timeout, redirect, and signal. It sends no cookie of the browser's. The response has status, ok, statusText, url, headers, and the reads json(), text(), body(): const created = await request.post('/api/orders', { json: { sku: 'A1' } }); expect(created).toBeOK(); return await created.json(). A call waits the config's actionTimeout, or its own timeout option.",
  "services: the config's services by name, the same as the services fixture. Their functions are async, so await them: await services.email.sent().",
];

function scopeNames(): string {
  return [...BUILT_IN, 'context'].join(', ') + ', and console';
}

/** The `run_code` catalog tool. */
export function runCodeTool(options: RunCodeOptions): ToolSet[string] {
  // Counted by the session, so the draft of two calls never declares one name twice.
  let handles = 0;
  const nextHandle = (): number => ++handles;
  return {
    description: [
      `Run JavaScript against the live session: the body of an async function with ${scopeNames()} in scope, the objects a test body gets.`,
      "await screen.getByLabel('Email').fill('ada@example.com'); await expect(screen.getByRole('status')).toHaveText('Saved');",
      'It is ordinary JavaScript in Node, so variables, loops, conditionals, try/catch, functions, and await import() of a Node built-in or a file by its absolute path work. Read values, compute on them, and act on what you find in one call:',
      "const rows = screen.getByRole('listitem'); const prices = (await rows.allTextContents()).map((text) => Number(text.match(/\\$([\\d.]+)/)[1])); return { prices, sorted: prices.every((price, i) => i === 0 || prices[i - 1] <= price) };",
      'return a JSON value to get it back; console.log lines come back too. The result lists each test line the code ran, then what changed on screen.',
      ...runCodeApi(options, options.gateway),
      `Actions, matchers, and navigations wait like a test: on screen each waits timeout ms by default, and a timeout in a line's own options replaces it, so a loop rarely needs a sleep. Without timeout each waits ${String(RUN_CODE_TIMEOUT_MS)} ms, or the config's timeout when that is shorter.`,
      'A line that fails throws the error a test gets, whose code is the runner code (LOCATOR_NOT_FOUND, ASSERTION_FAILED, ...); uncaught, it stops the code and the app stays where it is. Await each line: a failure nothing awaited fails the call.',
      "Lines that pass, except reads, join test_lines' draft in the order they ran.",
      'The result shows <secret:name> where a configured secret value is.',
    ].join(' '),
    inputSchema: z.object({
      code: z.string().min(1).describe(`JavaScript: the body of an async function; ${scopeNames()} are in scope`),
      timeout: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`How long each action, matcher, or navigation on screen waits by default, in milliseconds; ${String(RUN_CODE_TIMEOUT_MS)}, or the config's timeout when shorter, without it`),
    }).strict(),
    execute: (args: RunCodeArgs, call: ToolExecutionOptions<unknown>) => runCode(options, args, call.abortSignal, nextHandle),
    toModelOutput: ({ output }: { readonly output: RunCodeResult }) => ({ type: output.failed ? ('error-text' as const) : ('text' as const), value: output.text }),
  };
}

/** Runs the code on the session's objects and renders what happened. */
async function runCode(options: RunCodeOptions, args: RunCodeArgs, signal: AbortSignal | undefined, nextHandle: () => number): Promise<RunCodeResult> {
  const attempt = options.attempt(signal);
  const redact = attempt.agentRuntime.redact;
  // As the single actions draft a typed username: by the credential's name, so the test follows the environment's account.
  const usernames = new Map([...attempt.agentRuntime.config.credentials].map(([name, credential]) => [credential.username, `credentials.user('${name.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}').username`]));
  const recorder = new Recorder(redact, nextHandle, (text) => usernames.get(text));
  const logs: string[] = [];
  // Kept with its wrapper: a promise may reject with nothing at all.
  const stray: { readonly cause: unknown }[] = [];
  const soft = new SoftFailures();
  const plain = (value: unknown): unknown => redacted(value, redact, (item) => recorder.textOf(item));
  const scope = { ...objects(attempt, recorder, soft), console: logging(logs, plain), queueMicrotask: queueRunCodeMicrotask };
  // Aborted when the call ends the code itself, at its timeout or an error nothing caught; with the caller's cancel it is what ends the operation the code is in the middle of.
  const stop = new AbortController();
  const cut = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
  // An error nothing in the code caught ends the call there, as it ends a process: the code may never settle after it.
  let strayed = (_cause: unknown): void => undefined;
  const firstStray = new Promise<never>((_, reject) => void (strayed = reject));
  firstStray.catch(() => undefined);
  let value: unknown;
  let thrown: { readonly cause: unknown } | undefined;
  let end = (): void => undefined;
  // A promise the code left rejected in its last turn is reported once that turn is over.
  let draining: ReturnType<Recorder['end']> | undefined;
  const drain = (): ReturnType<Recorder['end']> =>
    (draining ??= new Promise((resolve) => setImmediate(resolve)).then(() => recorder.end(cut)));
  // The limit holds for the lines the code left running too, which the call waits for after the code returned.
  const deadline = setTimeout(() => stop.abort(new TestError('ACTION_FAILED', `run_code: the code did not finish within ${String(PROGRAM_TIMEOUT_MS)} ms`)), PROGRAM_TIMEOUT_MS);
  const { engine, config } = attempt.agentRuntime;
  const wait = (configured: number): number => args.timeout ?? Math.min(configured, RUN_CODE_TIMEOUT_MS);
  const restore = engine.setDefaultTimeouts({ action: wait(config.actionTimeout), assertion: wait(config.assertionTimeout), navigation: wait(config.timeout) });
  try {
    const body = compile(args.code, Object.keys(scope));
    // The code is left behind at a cancel, the timeout, or a stray error: it may never settle.
    const run = (): Promise<unknown> => {
      // Started under the cap, so a line before the code's first await gets the deadline the lines after it get.
      const call = asRunCodeCall(
        (cause) => {
          stray.push({ cause });
          strayed(cause);
        },
        () => (options.outsideAttempt === true ? outsideAttempt(() => body(scope)) : body(scope)),
      );
      end = call.end;
      return Promise.race([call.result, firstStray]);
    };
    // Keep the cap while unawaited lines drain. Its deadline falls after the call's limit
    // so the code cannot catch a step timeout and return as if it had finished.
    await attempt.budget.capped(
      PROGRAM_TIMEOUT_MS + PROGRAM_DEADLINE_MARGIN_MS,
      async () => {
        try {
          value = await withAbort(run, cut, cancelledError);
        } catch (cause) {
          thrown = { cause };
          if (stray.length > 0 && stray[0]?.cause === cause) stop.abort();
        }
        if (!cut.aborted) await withAbort(drain, cut, cancelledError);
      },
      cut,
    );
  } catch (cause) {
    thrown ??= { cause };
  } finally {
    restore();
  }
  const { unawaited, lost } = await drain();
  clearTimeout(deadline);
  end();
  const notes = unawaited === 0 ? [] : [`Note: ${String(unawaited)} call(s) on the app were not awaited when the code ended. Lines without await start together and do not run in order; await each one.`];
  const softFailure = soft.close(redact);
  // What the code threw first; then a failure it never waited on, which reached nothing in it.
  const failure = thrown ?? lost ?? stray[0] ?? (softFailure === undefined ? undefined : { cause: softFailure });
  const ended: Ended = { value: failure === undefined ? plain(value) : undefined, error: failure === undefined ? undefined : describe(failure.cause, Object.keys(scope)), logs, notes };
  const { outcomes } = recorder;
  if (ended.error !== undefined) options.onFailed?.(ended.error.code ?? 'ERROR', failure?.cause);
  options.record?.(outcomes.flatMap((outcome) => ('error' in outcome || outcome.read ? [] : [outcome.source])));
  let screen: string;
  try {
    screen = options.screen.update(await options.context.observe(), { expectChange: false });
  } catch (cause) {
    screen = `Observing the screen afterwards failed: ${codedMessage(cause)}`;
  }
  return { text: redact(render(ended, outcomes, screen, redact)), failed: ended.error !== undefined };
}

/**
 * The objects the code has in scope, each wrapped so its calls are recorded:
 * the same app, request, screen, services and context as the session's fixtures.
 */
function objects(attempt: RunCodeAttempt, recorder: Recorder, soft: SoftFailures): Record<string, unknown> {
  const { app, config, steps } = attempt.agentRuntime;
  // Credentials come from the session's own config, not the registry the process holds: with several sessions open that is the newest one's.
  // `secrets.get()` returns pure references that resolve against this session's config at fill time.
  const credentials: Credentials = { user: (name) => credentialIn(config, name) };
  // A soft failure is the call's, not the attempt's: on a held test the attempt's own would fail the test once it goes on.
  const softly = (actual: unknown, message?: string): unknown => softened(Reflect.apply(expect, undefined, [actual, message]) as object, soft);

  const real: Record<string, unknown> = {
    screen: attempt.client.screen,
    app: attempt.client.app,
    // The session temporarily shortens engine timeouts for screen actions. HTTP keeps the configured action timeout.
    request: createRequest({ environment: { steps, target: { app }, budget: attempt.budget }, actionTimeout: () => config.actionTimeout }),
    expect: Object.assign((actual: unknown, message?: string): unknown => Reflect.apply(expect, undefined, [actual, message]), expect, { soft: softly }),
    credentials,
    secrets,
    services: attempt.client.services,
  };

  if (attempt.client.context !== undefined) real['context'] = attempt.client.context;

  return Object.fromEntries(
    Object.entries(real).map(([name, value]) => {
      if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
        const reads = BUILT_IN.some((own) => own === name) && name !== 'app' && name !== 'services';

        return [name, recorder.wrap(value, name, reads)];
      }

      return [name, value];
    }),
  );
}

/**
 * `expectation` with each matcher's assertion failure kept in `soft` and not
 * thrown, as `expect.soft` does in a test. The matcher answers with the
 * failure it kept, so its line is written down as one that failed.
 */
function softened<E extends object>(expectation: E, soft: SoftFailures): E {
  return new Proxy(expectation, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key === 'not' && typeof value === 'object' && value !== null) return softened(value, soft);
      if (typeof value !== 'function') return value;
      const keep = (cause: unknown): KeptFailure => {
        const error = classifyError(cause);
        if (error.code !== 'ASSERTION_FAILED' || !soft.keep(error)) throw cause;
        return new KeptFailure(cause);
      };
      return (...args: unknown[]): unknown => {
        let result: unknown;
        try {
          result = Reflect.apply(value, target, args);
        } catch (cause) {
          keep(cause);
          return undefined;
        }
        return result instanceof Promise ? result.catch(keep) : result;
      };
    },
  });
}

/** The names the code always has. */
const BUILT_IN = ['screen', 'app', 'request', 'expect', 'credentials', 'secrets', 'services'] as const;

const AsyncFunction = (async () => undefined).constructor as new (...parameters: string[]) => (scope: Record<string, unknown>) => Promise<unknown>;
/** The lines ahead of the code in the function it is compiled into: the two the constructor writes, and the one below. */
const HEAD_LINES = 3;

/**
 * The code as an async function of its scope. Strict, so an assignment to a
 * name it never declared throws and leaves nothing on the server's globals.
 * Keep request outside the snippet's function so even a hoisted var can shadow it.
 */
function compile(code: string, names: readonly string[]): (scope: Record<string, unknown>) => Promise<unknown> {
  const inner = names.filter((name) => name !== 'request');
  const head = `'use strict'; const { request } = __scope; return (async (__scope) => { const { ${inner.join(', ')} } = __scope;`;
  const body = `${head}\n${code}\n})(__scope);`;
  try {
    return new AsyncFunction('__scope', body);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    // Only the names declared inside the snippet's function prevent a local declaration.
    const declared = /^Identifier '(.+)' has already been declared$/.exec(cause.message)?.[1];
    const hint = declared !== undefined && inner.includes(declared) ? `; ${declared} is in scope already, so pick another name` : '';
    throw new TestError('INVALID_ARGUMENT', `run_code: the code does not parse${syntaxLine(`async (__scope) => { ${body}\n}`)}: ${cause.message}${hint}`);
  }
}

/** ` at line N` of a syntax error: the function constructor does not say where, and a script compiled only to be read does. */
function syntaxLine(source: string): string {
  try {
    Reflect.construct(Script, [source, { filename: FILENAME, lineOffset: -1 }]);
    return '';
  } catch (cause) {
    const line = cause instanceof Error ? new RegExp(`^${FILENAME}:(\\d+)`).exec(cause.stack ?? '')?.[1] : undefined;
    return line === undefined ? '' : ` at line ${line}`;
  }
}

/** `console` for the code: the server's stdout is the MCP stream, so what it logs comes back in the result. */
function logging(logs: string[], plain: (value: unknown) => unknown): Pick<Console, 'log' | 'info' | 'debug' | 'warn' | 'error'> {
  const log = (...values: unknown[]): void => void logs.push(values.map((value) => (typeof value === 'string' ? value : show(plain(value)))).join(' '));
  return { log, info: log, debug: log, warn: log, error: log };
}

/** An error as the result names it: a runner error by its code, another by its name and where in the code it was thrown. */
function describe(cause: unknown, names: readonly string[]): NonNullable<Ended['error']> {
  // Node's own errors carry a code too, such as ENOENT, and read better by name and line.
  if (isE2EError(cause) || asEngineError(cause) !== undefined) {
    const { code, message } = classifyError(cause);
    return { code, message };
  }
  if (!(cause instanceof Error)) return { code: undefined, message: typeof cause === 'string' ? cause : show(cause) };
  const frame = /<anonymous>:(\d+):(\d+)/.exec(cause.stack ?? '');
  const where = frame === null ? '' : ` (line ${String(Number(frame[1]) - HEAD_LINES)}:${frame[2]!})`;
  // A name that is not there is most often another tool's object, such as a page.
  const has = cause instanceof ReferenceError ? `; the code has ${names.join(', ')}, and Node's globals` : '';
  return { code: undefined, message: `${cause.name}: ${cause.message}${where}${has}` };
}

/** A value with every string in it through the ledger, before it is written as JSON, where an escaped value would pass unseen. */
function redacted(value: unknown, redact: (text: string) => string, textOf: (value: unknown) => string | undefined = () => undefined, depth = 0): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value === 'bigint') return redact(String(value));
  // An error's message is not a property JSON writes.
  if (value instanceof Error) return redact(isE2EError(value) ? codedMessage(value) : `${value.name}: ${value.message}`);
  // A locator or a fixture the code holds reads as the test line that names it, not as the real object's insides.
  const text = textOf(value);
  if (text !== undefined) return redact(text);
  if (typeof value !== 'object' || value === null || depth > 50) return value;
  if (Array.isArray(value)) return value.map((item) => redacted(item, redact, textOf, depth + 1));
  const prototype: unknown = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redacted(item, redact, textOf, depth + 1)]));
}

/** The most lines the result spells out; a longer run shows its first and last ones. */
const MAX_LINES_SHOWN = 30;
/** How many lines a longer run shows from each end. */
const SHOWN_EACH_END = 10;
/** The most characters of a line's value the result shows; the code returns what the agent wants whole. */
const MAX_VALUE_SHOWN = 200;

/**
 * The result: how the code ended, what it logged, each test line, then the
 * screen. Code that returns or logs has said what it wants to see, so the
 * reads that passed are counted and not listed; otherwise each read shows its value.
 */
function render(result: Ended, outcomes: readonly Outcome[], screen: string, redact: (text: string) => string): string {
  const lines: string[] = [];
  if (result.error !== undefined) {
    const { code, message } = result.error;
    // A line that failed is not one that did nothing: a `request` that timed out may have reached the server.
    lines.push(`Failed: ${code === undefined || message.startsWith(code) ? message : `${code}: ${message}`}`, 'The app is where the lines that ran left it; a line listed as failed may have acted before it failed.');
  } else {
    lines.push(result.value === undefined ? 'Ran; the code returned nothing.' : `Returned: ${show(result.value)}`);
  }
  // Indented text no longer holds a value that spans lines as written, so the text is redacted before it is indented:
  // the console as a whole, since a value logged a line at a time spans several logs.
  const quoted = (text: string): string => indent(redact(text));
  if (result.logs.length > 0) lines.push('console:', quoted(result.logs.join('\n')));
  lines.push(...result.notes);
  const spoke = result.value !== undefined || result.logs.length > 0;
  const listed = spoke ? outcomes.filter((outcome) => 'error' in outcome || !outcome.read) : outcomes;
  const reads = outcomes.length - listed.length;
  if (outcomes.length > 0) {
    const failed = outcomes.filter((outcome) => 'error' in outcome).length;
    const counts = [...(failed === 0 ? [] : [`${String(failed)} failed`]), ...(reads === 0 ? [] : [`${String(reads)} ${reads === 1 ? 'read' : 'reads'} not listed`])];
    lines.push(`Test lines: ${String(outcomes.length)}${counts.map((count) => `, ${count}`).join('')}.`);
    const numbered = listed.map((outcome, index) => ({ outcome, index }));
    const shown = numbered.length <= MAX_LINES_SHOWN ? numbered : [...numbered.slice(0, SHOWN_EACH_END), ...numbered.slice(-SHOWN_EACH_END)];
    let previous = -1;
    for (const { outcome, index } of shown) {
      if (index !== previous + 1) lines.push(`   ... ${String(index - previous - 1)} more ...`);
      previous = index;
      const number = `${String(index + 1)}.`;
      if ('error' in outcome) {
        lines.push(`${number} failed: ${outcome.source}`, quoted(`${outcome.error.code}: ${outcome.error.message}`));
      } else {
        const value = redacted(outcome.value, redact);
        // Redacted again as written before it is cut: an object `redacted` leaves whole, such as a URL, writes its own JSON.
        lines.push(`${number} ${outcome.source}${value === undefined ? '' : ` -> ${shortened(redact(show(value)))}`}`);
      }
    }
  }
  return `${lines.join('\n')}\n\n${screen}`;
}

/** A value as JSON, so a string reads apart from the text around it and an empty one still shows. */
function show(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function shortened(text: string): string {
  return text.length <= MAX_VALUE_SHOWN ? text : `${text.slice(0, MAX_VALUE_SHOWN)}... (${String(text.length - MAX_VALUE_SHOWN)} more characters)`;
}

function indent(text: string): string {
  return text.split('\n').map((line) => `   ${line}`).join('\n');
}
