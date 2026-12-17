/**
 * `app.logs` and `app.errors`, and a window screen's: the console entries
 * and uncaught errors an engine reports, checked once by the session for the app log and
 * `onEvent`, kept whole for the attempt apart from the trace's app log,
 * read and delivered redacted, and refused on an engine that does not declare them;
 * and the app log file an attempt writes of them.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineEngine, type EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { SessionEvent } from '@e2e-dev/core/lib/engine/session';
import type { AppEvent, AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { AppLogStore, type AppLogLine } from '@e2e-dev/core/lib/run/log-stream';
import { uncaughtAppErrorFailure } from '../../src/run/app-errors.ts';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { AppError, LogEntry } from '@e2e-dev/core/lib/types';
import { createAttemptArtifacts, writeAppLogFile, type AttemptArtifacts } from '../../src/run/artifacts.ts';
import type { TestWindowContext } from '../../src/types/context.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

const AT = '2026-01-01T00:00:00.000Z';

/** An attempt on a fake engine that declares `logs` and `errors` unless told otherwise, with what a test reads back. */
async function attempt(behavior: FakeEngineBehavior = {}, options: { readonly redact?: (text: string) => string } = {}) {
  const fake = createFakeEngine({ logs: true, errors: true, ...behavior });
  const { fixtures, steps } = await attemptFixtures(fake.engine, options);
  return {
    fake,
    fixtures,
    steps,
    app: fixtures.app,
    report: (entry: AppLogEntry, at = AT) => steps.recordAppEvent({ kind: 'log', entry }, at),
  };
}

/** What `act` threw or rejected with: some refusals are thrown before a promise exists. */
async function failure(act: () => unknown): Promise<unknown> {
  try {
    await act();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Replaces each secret in `known` with `[secret]`, whatever `known` holds when it is called. */
function redactor(known: Set<string>): (text: string) => string {
  return (text) => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
}

/** The part of a cut `field` kept before its marker, and how many characters the marker says it left out; undefined when it was not cut. */
function cutParts(field: string): { readonly kept: string; readonly left: number } | undefined {
  const match = /^([\s\S]*)…\[cut: (\d+) more characters\]$/.exec(field);
  return match === null ? undefined : { kept: match[1] ?? '', left: Number(match[2]) };
}

/** Checks that `field` is `whole` cut to at most `cap` characters, its marker included, and never inside a character. */
function expectCutFrom(field: string, whole: string, cap: number): void {
  const parts = cutParts(field);
  expect(field.length).toBeLessThanOrEqual(cap);
  expect(parts).toBeDefined();
  expect(whole.startsWith(parts?.kept ?? '\0')).toBe(true);
  expect(parts?.left).toBe(whole.length - (parts?.kept.length ?? 0));
  expect(parts?.kept).not.toMatch(/[\uD800-\uDBFF]$/);
}

/** Lets each `subscribe` made so far replay what its view held, which it does once it has returned. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const texts = (entries: readonly LogEntry[]): string[] => entries.map((entry) => entry.text);
const messages = (errors: readonly AppError[]): string[] => errors.map((error) => error.message);

describe('app.logs and app.errors', () => {
  it('return the console entries and errors whole, in the order they arrived, leaving network and system lines to the trace', async () => {
    const { app, report } = await attempt();
    const long = `${'x'.repeat(400)} end`;
    report({ source: 'console', level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
    report({ source: 'network', level: 'error', text: 'GET /api 500' });
    report({ source: 'error', level: 'error', text: 'TypeError: x is undefined', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' } });
    report({ source: 'system', level: 'warning', text: 'low memory' });
    report({ source: 'error', level: 'error', text: 'Uncaught boom' });
    report({ source: 'console', level: 'warning', text: 'careful' });

    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { at: AT, level: 'warning', text: 'careful' },
    ]);
    expect(await app.errors.snapshot()).toEqual([
      { at: AT, name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' },
      { at: AT, name: '', message: 'Uncaught boom', stack: '' },
    ]);
  });

  it('cuts each text field to 65,536 characters after redacting it, never inside a character, saying how much it left out', async () => {
    const cap = 65_536;
    const { app, report } = await attempt({}, { redact: (text) => text.replaceAll('hunter2', 'S') });
    const url = `https://shop.test/${'u'.repeat(cap)}`;
    const message = 'm'.repeat(cap + 5);
    // The emoji's first half sits just before where a 5-digit marker starts.
    const stack = `${'s'.repeat(cap - 30)}😀${'t'.repeat(100)}`;
    report({ source: 'console', level: 'info', text: `hunter2${'x'.repeat(cap)}`, location: { url } });
    report({ source: 'console', level: 'info', text: 'x'.repeat(cap) });
    report({ source: 'error', level: 'error', text: 'Error', error: { name: 'Error', message, stack } });

    const [cut, whole] = await app.logs.snapshot();
    expect(cut?.text.startsWith('S')).toBe(true);
    expectCutFrom(cut?.text ?? '', `S${'x'.repeat(cap)}`, cap);
    expectCutFrom(cut?.location?.url ?? '', url, cap);
    expect(whole?.text).toBe('x'.repeat(cap));
    const [error] = await app.errors.snapshot();
    expect(error?.name).toBe('Error');
    expectCutFrom(error?.message ?? '', message, cap);
    expectCutFrom(error?.stack ?? '', stack, cap);
    expect(cutParts(error?.stack ?? '')?.kept).toBe('s'.repeat(cap - 30));
  });

  it('returns a new array each time and records each read as a resource step', async () => {
    const { app, report, steps } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    const first = await app.logs.snapshot();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(texts(first)).toEqual(['one']);
    expect(texts(await app.logs.snapshot())).toEqual(['one', 'two']);
    await app.errors.snapshot();
    expect(steps.all().map((step) => [step.kind, step.api, step.label, step.status])).toEqual([
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.errors.snapshot', '', 'passed'],
    ]);
  });

  it('reads nothing before the app opens, never failing for it', async () => {
    const { app } = await attempt();
    expect(await app.logs.snapshot()).toEqual([]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(await app.logs.watch().snapshot()).toEqual([]);
    expect(() => app.logs.subscribe(() => undefined)()).not.toThrow();
  });

  it('keeps debug entries out of the trace, and traceOnly entries out of app.logs and app.errors', async () => {
    const { app, report, steps } = await attempt();
    report({ source: 'console', level: 'debug', text: 'tick' });
    report({ source: 'console', level: 'warning', text: '[engine] dialog dismissed', traceOnly: true });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect((await app.logs.snapshot()).map(({ level, text }) => ({ level, text }))).toEqual([
      { level: 'debug', text: 'tick' },
      { level: 'info', text: 'ready' },
    ]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(steps.appLog().map(({ source, level, text }) => ({ source, level, text }))).toEqual([
      { source: 'console', level: 'warning', text: '[engine] dialog dismissed' },
      { source: 'error', level: 'error', text: 'engine notice' },
      { source: 'console', level: 'info', text: 'ready' },
    ]);
  });

  it('keeps 500 entries in each of its three buffers, dropping the oldest, so chatter never pushes out an error', async () => {
    const { app, report } = await attempt();
    report({ source: 'error', level: 'error', text: 'first error' });
    report({ source: 'console', level: 'error', text: 'first console error' });
    for (let index = 0; index < 600; index += 1) report({ source: 'console', level: index % 2 === 0 ? 'info' : 'debug', text: `chatter ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'console', level: 'warning', text: `warning ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'error', level: 'error', text: `error ${index}` });

    const logs = await app.logs.snapshot();
    const errors = await app.errors.snapshot();
    expect(logs.filter((entry) => entry.level === 'info' || entry.level === 'debug').map((entry) => entry.text)).toEqual(
      Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
    );
    expect(logs.filter((entry) => entry.level === 'error' || entry.level === 'warning')).toHaveLength(500);
    expect(logs.find((entry) => entry.level === 'error')?.text).toBe('first console error');
    expect(messages(errors)).toHaveLength(500);
    expect(errors[0]?.message).toBe('first error');
    // Both console buffers read back as one list, oldest first.
    expect(texts(logs)).toEqual([
      'first console error',
      ...Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
      ...Array.from({ length: 499 }, (_, index) => `warning ${index}`),
    ]);

    report({ source: 'console', level: 'error', text: 'one more' });
    const after = (await app.logs.snapshot()).filter((entry) => entry.level === 'error' || entry.level === 'warning');
    expect(after).toHaveLength(500);
    expect(after[0]?.text).toBe('warning 0');
    expect(after.at(-1)?.text).toBe('one more');
  });

  it.each(['logs', 'errors'] as const)('refuses arguments to app.%s.snapshot() and watch()', async (kind) => {
    const { app } = await attempt();
    const stream = app[kind] as unknown as Record<'snapshot' | 'watch', (...args: unknown[]) => unknown>;
    expect(await failure(() => stream.snapshot({ level: 'error' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: `app.${kind}.snapshot() takes no arguments` });
    expect(await failure(() => stream.watch('extra'))).toMatchObject({ code: 'INVALID_ARGUMENT', message: `app.${kind}.watch() takes no arguments` });
  });

  it('refuses a subscribe without a listener, or with options it does not know', async () => {
    const { app } = await attempt();
    expect(await failure(() => app.errors.subscribe('listener' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.errors.subscribe() takes the function to call with each entry' });
    expect(await failure(() => app.logs.subscribe(() => undefined, { once: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => app.logs.subscribe(() => undefined, 'signal' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.subscribe options must be a plain object' });
  });

  it('refuses a signal that is no AbortSignal before replaying anything', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const seen: string[] = [];
    expect(await failure(() => app.logs.subscribe((entry) => seen.push(entry.text), { signal: 'x' as never }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.logs.subscribe() options.signal must be an AbortSignal',
    });
    expect(seen).toEqual([]);
  });
});

describe('an engine that does not declare logs or errors', () => {
  it.each(['logs', 'errors'] as const)('refuses every read of app.%s with UNSUPPORTED_CAPABILITY, and records the failed snapshot', async (kind) => {
    const { app, steps } = await attempt(kind === 'logs' ? { logs: false } : { errors: false });
    const refusal = { code: 'UNSUPPORTED_CAPABILITY', message: `app.${kind} needs an engine that declares ${kind}, and the engine of this target does not` };
    expect(await failure(() => app[kind].snapshot())).toMatchObject(refusal);
    expect(await failure(() => app[kind].watch())).toMatchObject(refusal);
    expect(await failure(() => app[kind].subscribe(() => undefined))).toMatchObject(refusal);
    expect(steps.all().map((step) => [step.api, step.status])).toEqual([[`app.${kind}.snapshot`, 'failed']]);
  });

  it('reads the one it declared', async () => {
    const { app, report } = await attempt({ errors: false });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect(texts(await app.logs.snapshot())).toEqual(['ready']);
  });

  it('refuses it on a window screen too', async () => {
    const { fixtures } = await attempt({ screens: {}, logs: false, errors: false });
    const { screen } = fixtures.context as TestWindowContext;
    expect(await failure(() => screen.logs.snapshot())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'screen.logs needs an engine that declares logs, and the engine of this target does not' });
    expect(await failure(() => screen.errors.watch())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'screen.errors needs an engine that declares errors, and the engine of this target does not' });
  });
});

describe('a window screen', () => {
  async function windowed() {
    const parts = await attempt({ screens: {} });
    const { screens } = parts.fake;
    if (screens === undefined) throw new Error('the fake declares screens');
    return { ...parts, context: parts.fixtures.context as TestWindowContext, windows: screens };
  }

  it('holds the entries of its own screen: the first screen by its flag, another by its id; the app holds them all', async () => {
    const { context, windows, report, app } = await windowed();
    report({ source: 'console', level: 'info', text: 'first before any listing', screenId: 'screen-1', firstScreen: true });
    report({ source: 'console', level: 'info', text: 'no screen' });
    const popupId = windows.add('Popup');
    report({ source: 'console', level: 'info', text: 'popup', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'popup failed', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'first failed', screenId: 'screen-1', firstScreen: true });

    expect(texts(await context.screen.logs.snapshot())).toEqual(['first before any listing']);
    expect(messages(await context.screen.errors.snapshot())).toEqual(['first failed']);
    const [popup] = await context.screens({ title: 'Popup' });
    expect(texts((await popup?.logs.snapshot()) ?? [])).toEqual(['popup']);
    expect(messages((await popup?.errors.snapshot()) ?? [])).toEqual(['popup failed']);
    expect(texts(await app.logs.snapshot())).toEqual(['first before any listing', 'no screen', 'popup']);
  });

  it('keeps a closed screen\'s entries, and watches and subscribes on its own screen only', async () => {
    const { context, windows, report } = await windowed();
    const popupId = windows.add('Popup');
    const [popup] = await context.screens({ title: 'Popup' });
    if (popup === undefined) throw new Error('the popup is listed');
    const watched = popup.logs.watch();
    const seen: string[] = [];
    popup.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'warning', text: 'popup says', screenId: popupId });
    report({ source: 'console', level: 'warning', text: 'first says', screenId: 'screen-1', firstScreen: true });
    await popup.close();
    expect(await popup.isClosed()).toBe(true);
    expect(texts(await popup.logs.snapshot())).toEqual(['popup says']);
    expect(texts(await watched.snapshot())).toEqual(['popup says']);
    expect(seen).toEqual(['popup says']);
    expect(texts(await context.screen.logs.snapshot())).toEqual(['first says']);
  });

  it('records its reads as screen steps of their own', async () => {
    const { context, steps } = await windowed();
    await context.screen.logs.snapshot();
    await context.screen.errors.snapshot();
    expect(steps.all().map((step) => step.api)).toEqual(['screen.logs.snapshot', 'screen.errors.snapshot']);
  });

  it('is the only screen with logs: a screen of an engine without screens has none', async () => {
    const { fixtures } = await attempt();
    expect('logs' in fixtures.screen || 'errors' in fixtures.screen).toBe(false);
  });
});

describe('watch', () => {
  it('holds only what arrives after it, apart from the view it came from and from other watches', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'before' });
    const watched = app.logs.watch();
    expect(await watched.snapshot()).toEqual([]);
    report({ source: 'console', level: 'info', text: 'middle' });
    const later = watched.watch();
    report({ source: 'console', level: 'info', text: 'after' });
    // An error takes a place in the same sequence, so a log watch set after it starts past it.
    report({ source: 'error', level: 'error', text: 'boom' });
    expect(texts(await app.logs.snapshot())).toEqual(['before', 'middle', 'after']);
    expect(texts(await watched.snapshot())).toEqual(['middle', 'after']);
    expect(texts(await later.snapshot())).toEqual(['after']);
    expect(messages(await app.errors.watch().snapshot())).toEqual([]);
  });

  it('holds what arrives after it on its own kind only', async () => {
    const { app, report } = await attempt();
    const errors = app.errors.watch();
    report({ source: 'console', level: 'error', text: 'console error' });
    report({ source: 'error', level: 'error', text: 'uncaught' });
    expect(messages(await errors.snapshot())).toEqual(['uncaught']);
  });
});

describe('subscribe', () => {
  it('replays what the view holds, then hands over each new entry, until unsubscribed', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const seen: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => seen.push(entry.text));
    expect(seen).toEqual([]);
    await settle();
    expect(seen).toEqual(['one', 'two']);
    report({ source: 'console', level: 'info', text: 'three' });
    report({ source: 'error', level: 'error', text: 'not a log' });
    expect(seen).toEqual(['one', 'two', 'three']);
    unsubscribe();
    unsubscribe();
    report({ source: 'console', level: 'info', text: 'four' });
    expect(seen).toEqual(['one', 'two', 'three']);
  });

  it('replays only what a watch holds', async () => {
    const { app, report } = await attempt();
    report({ source: 'error', level: 'error', text: 'old' });
    const watched = app.errors.watch();
    report({ source: 'error', level: 'error', text: 'new' });
    const seen: AppError[] = [];
    watched.subscribe((error) => seen.push(error));
    await settle();
    report({ source: 'error', level: 'error', text: 'newer' });
    expect(messages(seen)).toEqual(['new', 'newer']);
  });

  it('stops when its signal aborts, and never calls the listener for a signal aborted already', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const aborted = new AbortController();
    aborted.abort();
    const never: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => never.push(entry.text), { signal: aborted.signal });
    expect(() => unsubscribe()).not.toThrow();

    const controller = new AbortController();
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text), { signal: controller.signal });
    await settle();
    report({ source: 'console', level: 'info', text: 'live' });
    controller.abort();
    report({ source: 'console', level: 'info', text: 'too late' });
    expect(never).toEqual([]);
    expect(seen).toEqual(['held', 'live']);
  });

  it('stops replaying when the listener aborts its own signal', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const controller = new AbortController();
    const seen: string[] = [];
    app.logs.subscribe((entry) => {
      seen.push(entry.text);
      controller.abort();
    }, { signal: controller.signal });
    await settle();
    report({ source: 'console', level: 'info', text: 'three' });
    expect(seen).toEqual(['one']);
  });

  it('keeps delivering past a listener that throws, to it and to the others', async () => {
    const { app, report } = await attempt();
    const seen: string[] = [];
    app.logs.subscribe((entry) => {
      seen.push(`throwing ${entry.text}`);
      throw new Error('listener bug');
    });
    app.logs.subscribe((entry) => seen.push(entry.text));
    await settle();
    expect(() => report({ source: 'console', level: 'info', text: 'one' })).not.toThrow();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(seen).toEqual(['throwing one', 'one', 'throwing two', 'two']);
  });

  it('delivers an entry once to a listener that another listener subscribes while that entry is delivered', async () => {
    const { app, report } = await attempt();
    const seen: string[] = [];
    let subscribed = false;
    app.logs.subscribe(() => {
      if (subscribed) {
        return;
      }

      subscribed = true;
      app.logs.subscribe((entry) => seen.push(entry.text));
    });
    await settle();
    report({ source: 'console', level: 'info', text: 'one' });
    await settle();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(seen).toEqual(['one', 'two']);
  });

  it('lets a listener stop itself with what subscribe returned, from the first entry it replays', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const seen: string[] = [];
    const stop = app.logs.subscribe((entry) => {
      seen.push(entry.text);
      stop();
    });
    await settle();
    report({ source: 'console', level: 'info', text: 'three' });
    expect(seen).toEqual(['one']);
  });

  it('hands every listener the entries in the order the stream holds them, when a listener logs while it runs', async () => {
    const { app, report } = await attempt();
    const first: string[] = [];
    const second: string[] = [];
    app.logs.subscribe((entry) => {
      first.push(entry.text);
      if (entry.text === 'one') {
        report({ source: 'console', level: 'info', text: 'two' });
      }
    });
    app.logs.subscribe((entry) => second.push(entry.text));
    await settle();
    report({ source: 'console', level: 'info', text: 'one' });
    expect(texts(await app.logs.snapshot())).toEqual(['one', 'two']);
    expect(first).toEqual(['one', 'two']);
    expect(second).toEqual(['one', 'two']);
  });

  it('delivers once an entry that arrives while it replays, or before it replays, after the ones before it', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const seen: string[] = [];
    app.logs.subscribe((entry) => {
      seen.push(entry.text);
      if (entry.text === 'held') {
        report({ source: 'console', level: 'info', text: 'during the replay' });
      }
    });
    report({ source: 'console', level: 'info', text: 'before the replay' });
    expect(seen).toEqual([]);
    await settle();
    report({ source: 'console', level: 'info', text: 'live' });
    expect(seen).toEqual(['held', 'before the replay', 'during the replay', 'live']);
  });

  it('replays every entry the view held when subscribe was called, though a new entry pushes the oldest out before the replay', async () => {
    const { app, report } = await attempt();
    for (let index = 1; index <= 500; index += 1) report({ source: 'console', level: 'info', text: `entry ${index}` });
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'info', text: 'entry 501' });
    await settle();
    expect(seen).toEqual(Array.from({ length: 501 }, (_, index) => `entry ${index + 1}`));
  });

  it('stops for a signal from another realm when it aborts', async () => {
    const { app, report } = await attempt();
    const foreign: { readonly signal: AbortSignal; abort(): void } = runInNewContext(`
      const listeners = [];
      const signal = {
        aborted: false,
        addEventListener: (type, listener) => listeners.push(listener),
        removeEventListener: () => undefined,
      };
      ({ signal, abort: () => { signal.aborted = true; for (const listener of listeners) listener(); } });
    `);
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text), { signal: foreign.signal });
    await settle();
    report({ source: 'console', level: 'info', text: 'live' });
    foreign.abort();
    report({ source: 'console', level: 'info', text: 'too late' });
    expect(seen).toEqual(['live']);
  });

  it('keeps a listener\'s rejected promise from reaching the process as an unhandled rejection', async () => {
    const { app, report } = await attempt();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const seen: string[] = [];
      app.logs.subscribe(async (entry) => {
        seen.push(entry.text);
        throw new Error('async listener bug');
      });
      report({ source: 'console', level: 'info', text: 'one' });
      report({ source: 'console', level: 'info', text: 'two' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toEqual(['one', 'two']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ends with the attempt, which keeps what it held readable', async () => {
    const { app, report, steps } = await attempt();
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text));
    await settle();
    report({ source: 'console', level: 'info', text: 'during' });
    steps.appLogs.close();
    report({ source: 'console', level: 'info', text: 'after the end' });
    expect(seen).toEqual(['during']);
    expect(texts(await app.logs.snapshot())).toEqual(['during']);
    const late: string[] = [];
    app.logs.subscribe((entry) => late.push(entry.text));
    await settle();
    expect(late).toEqual(['during']);
  });
});

describe('redaction', () => {
  it.each([
    { when: 'learned after it arrived', before: [], after: ['hunter2'] },
    { when: 'known when it arrived, and taken back since, as a session beside the attempt does when it closes', before: ['hunter2'], after: [] },
  ])('redacts every text field of an entry and an error with a secret $when', async ({ before, after }) => {
    const known = new Set<string>(before);
    const { app, report, steps } = await attempt({}, { redact: redactor(known) });
    report({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2', line: 1 } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'hunter2Error', message: 'bad hunter2', stack: 'at hunter2 (app.js)' } });

    known.clear();
    for (const secret of after) known.add(secret);
    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]', line: 1 } },
    ]);
    expect(await app.errors.snapshot()).toEqual([{ at: AT, name: '[secret]Error', message: 'bad [secret]', stack: 'at [secret] (app.js)' }]);
    const replayed: string[] = [];
    app.logs.subscribe((entry) => replayed.push(entry.text));
    app.errors.subscribe((error) => replayed.push(`${error.name} ${error.message}`));
    await settle();
    expect(replayed).toEqual(['token [secret]', '[secret]Error bad [secret]']);
    expect(steps.appLog().map((record) => record.text)).toEqual(['token [secret] (at https://shop.test/?t=[secret]:1)', 'x']);
  });

  it('redacts an entry it delivers live with what the attempt knows by then', async () => {
    const known = new Set<string>();
    const { app, report } = await attempt({}, { redact: redactor(known) });
    const delivered: string[] = [];
    app.logs.subscribe((entry) => delivered.push(entry.text));
    await settle();
    report({ source: 'console', level: 'info', text: 'token hunter2' });
    known.add('hunter2');
    report({ source: 'console', level: 'info', text: 'again hunter2' });
    expect(delivered).toEqual(['token hunter2', 'again [secret]']);
  });

  it('redacts a secret learned mid-attempt in the trace\'s app log, before cutting it', async () => {
    const known = new Set<string>();
    const { app, report, steps } = await attempt({}, { redact: redactor(known) });
    report({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` });
    report({ source: 'network', level: 'warning', text: 'GET /?t=hunter2 401' });

    known.add('hunter2');
    expect(steps.appLog().map((record) => record.text)).toEqual([`${'x'.repeat(295)}[sec…`, 'GET /?t=[secret] 401']);
    expect(texts(await app.logs.snapshot())).toEqual([`${'x'.repeat(295)}[secret] and more`]);
  });

  it('keeps a secret that spans an error\'s name and message redacted, whether known when it arrived or learned later', async () => {
    const known = new Set(['Error: hunt']);
    const { app, report } = await attempt({}, { redact: redactor(known) });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    // Learned after the second error arrived: it spans the name, the `: `, and the message.
    known.add('Token: abc');
    expect(await app.errors.snapshot()).toMatchObject([
      { name: '', message: '[secret]er2 failed', stack: '[secret]er2 failed' },
      { name: '', message: '[secret]: def', stack: '' },
    ]);
  });

  it('redacts a provider key a test sets after an entry arrived', async () => {
    const key = `sk-late-${'k'.repeat(24)}`;
    const { app, report } = await attempt({}, { redact: (text) => processSecrets.redact(text) });
    report({ source: 'console', level: 'info', text: `using ${key}` });
    process.env.ANTHROPIC_API_KEY = key;
    try {
      const [entry] = await app.logs.snapshot();
      expect(entry?.text).not.toContain(key);
      const replayed: string[] = [];
      app.logs.subscribe((each) => replayed.push(each.text));
      await settle();
      expect(replayed).toHaveLength(1);
      expect(replayed[0]).not.toContain(key);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('tells where a console line came from in the trace\'s app log, its URL redacted, and keeps it apart in app.logs', async () => {
    const { app, report, steps } = await attempt({}, { redact: redactor(new Set(['hunter2'])) });
    report({ source: 'console', level: 'warning', text: 'careful', location: { url: 'https://shop.test/app.js?t=hunter2', line: 12, column: 3 } });
    report({ source: 'console', level: 'info', text: 'no line', location: { url: 'node:internal/main' } });
    report({ source: 'console', level: 'info', text: 'no url', location: { url: '' } });
    expect(steps.appLog().map((record) => record.text)).toEqual([
      'careful (at https://shop.test/app.js?t=[secret]:12)',
      'no line (at node:internal/main)',
      'no url',
    ]);
    expect((await app.logs.snapshot())[0]).toMatchObject({ text: 'careful', location: { url: 'https://shop.test/app.js?t=[secret]', line: 12, column: 3 } });
  });
});

describe('the attempt\'s store', () => {
  it('is shared with a recorder given it, as e2e mcp\'s code on a held test reads the test\'s', () => {
    const test = new StepRecorder('attempt');
    const code = new StepRecorder('attempt', { appLogs: test.appLogs });
    test.recordAppEvent({ kind: 'log', entry: { source: 'console', level: 'info', text: 'from the test' } }, AT);
    expect(code.appLogs).toBe(test.appLogs);
    expect(code.appLog()).toEqual([]);
  });
});

describe('the session seam', () => {
  /** What the app log and a program's `onEvent` take of the events a handle reports, after the session's checks. */
  async function routed(events: readonly unknown[], redact?: (text: string) => string): Promise<{ logged: AppEvent[]; heard: SessionEvent[] }> {
    const fake = createFakeEngine();
    const heard: SessionEvent[] = [];
    const session = await openEngineSession(fake.engine, { onEvent: (event) => heard.push(event), ...(redact === undefined ? {} : { redact }) });
    const logged: AppEvent[] = [];
    session.appLog.route((event) => logged.push(event));
    for (const event of events) fake.emit(0, event as EngineEvent);
    return { logged, heard };
  }

  it('passes the contract\'s fields on to both, and nothing else an engine put on an event', async () => {
    const line = {
      type: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', firstScreen: false,
      location: { url: 'https://shop.test/app.js', line: 1, column: 2, extra: true },
      traceOnly: false, extra: 'dropped',
    };
    const error = { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '', cause: 'x' }, screenId: 'tab-1', firstScreen: true, traceOnly: true, extra: 'dropped' };
    const { logged, heard } = await routed([line, error]);
    expect(logged).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, screenId: 'tab-1', firstScreen: true, traceOnly: true } },
    ]);
    expect(heard).toEqual([
      { type: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } },
      { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, screenId: 'tab-1', firstScreen: true, traceOnly: true },
    ]);
  });

  it.each([
    { error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (app.js:3:1)\n    at app.js:9:2' }, text: 'TypeError: x is undefined at load (app.js:3:1)' },
    { error: { name: '', message: 'plain', stack: '' }, text: 'plain' },
    { error: { name: '', message: '', stack: '' }, text: 'Uncaught error' },
  ])('gives a pageError with no text the line "$text" for both', async ({ error, text }) => {
    const { logged, heard } = await routed([{ type: 'pageError', error }]);
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'error', level: 'error', text, error } }]);
    expect(heard).toEqual([{ type: 'pageError', text, error }]);
  });

  it.each([
    { field: 'an unknown level', event: { type: 'console', level: 'trace', text: 'ok' } },
    { field: 'no text', event: { type: 'console', level: 'info' } },
    { field: 'blank text', event: { type: 'console', level: 'info', text: '  ' } },
    { field: 'a traceOnly that is no boolean', event: { type: 'console', level: 'info', text: 'ok', traceOnly: 1 } },
    { field: 'an empty screenId', event: { type: 'console', level: 'info', text: 'ok', screenId: '' } },
    { field: 'a screenId that is no string', event: { type: 'pageError', text: 'boom', screenId: 3 } },
    { field: 'a firstScreen that is no boolean', event: { type: 'console', level: 'info', text: 'ok', firstScreen: 'yes' } },
    { field: 'a firstScreen with no screenId', event: { type: 'console', level: 'info', text: 'ok', firstScreen: true } },
    { field: 'the screenId core keeps for the first screen', event: { type: 'pageError', text: 'boom', screenId: 'first' } },
    { field: 'a location that is no object', event: { type: 'console', level: 'info', text: 'ok', location: 'app.js:1' } },
    { field: 'a line from 0', event: { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', line: 0 } } },
    { field: 'a fractional column', event: { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', column: 1.5 } } },
    { field: 'a location with no URL', event: { type: 'console', level: 'info', text: 'ok', location: { line: 1 } } },
    { field: 'error parts with no stack', event: { type: 'pageError', text: 'boom hunter2', error: { name: 'Error', message: 'hunter2' } } },
    { field: 'error parts that are no object', event: { type: 'pageError', error: 'boom hunter2' } },
    { field: 'neither text nor error parts', event: { type: 'pageError' } },
    { field: 'text that is no string', event: { type: 'pageError', text: 7, error: { name: 'Error', message: 'boom', stack: '' } } },
  ])('drops an event with $field whole, from the app log and from onEvent', async ({ event }) => {
    expect(await routed([event], redactor(new Set(['hunter2'])))).toEqual({ logged: [], heard: [] });
  });

  it('never tells onEvent a pageError whose error parts are malformed, so none of their text escapes redaction', async () => {
    const leaked = { type: 'pageError', text: 'boom', error: { name: 'hunter2', message: 'hunter2', stack: 7, extra: 'hunter2' } };
    const { logged, heard } = await routed([leaked, { type: 'pageError', text: 'kept', error: { name: 'Error', message: 'hunter2', stack: '' } }], redactor(new Set(['hunter2'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'error', level: 'error', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } } }]);
    expect(heard).toEqual([{ type: 'pageError', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } }]);
  });

  it('tells a program its events with every text redacted, the error\'s parts, a secret across its name and message, and the location\'s URL included', async () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '[secret]').replaceAll('Leak: pw', '[secret]');
    const { heard } = await routed([
      { type: 'console', level: 'info', text: 'pw hunter2', location: { url: 'https://shop.test/?k=hunter2', line: 3 } },
      { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2\n    at f' } },
      { type: 'pageError', error: { name: 'Leak', message: 'pw ok', stack: '' }, cause: 'hunter2' },
    ], redact);
    expect(heard).toEqual([
      { type: 'console', level: 'info', text: 'pw [secret]', location: { url: 'https://shop.test/?k=[secret]', line: 3 } },
      { type: 'pageError', text: 'Error: bad [secret] at f', error: { name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]\n    at f' } },
      { type: 'pageError', text: '[secret] ok', error: { name: '', message: '[secret] ok', stack: '' } },
    ]);
  });

  it('tells a program a provider key the host set after the session opened redacted, from the first event that prints it', async () => {
    const key = `sk-host-${'h'.repeat(24)}`;
    process.env.ANTHROPIC_API_KEY = key;
    try {
      const { logged, heard } = await routed([
        { type: 'console', level: 'info', text: `using ${key}` },
        { type: 'network', method: 'GET', url: `https://shop.test/${key}`, status: 500 },
      ], (text) => processSecrets.redact(text));
      expect(JSON.stringify(heard)).not.toContain(key);
      expect(JSON.stringify(logged)).not.toContain(key);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('keeps the URL of a failed request whose host holds a secret, with the secret redacted', async () => {
    const { logged, heard } = await routed([{ type: 'network', method: 'GET', url: 'https://hunter2.shop.test/api?x=1', status: 500 }], redactor(new Set(['hunter2'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'error', text: 'GET https://[secret].shop.test/api 500' } }]);
    expect(heard).toEqual([{ type: 'network', method: 'GET', url: 'https://[secret].shop.test/api?x=1', status: 500 }]);
  });

  it('redacts the whole URL of a failed request when a secret runs from its path into its query', async () => {
    const { logged } = await routed([{ type: 'network', method: 'POST', url: 'https://hooks.shop.test/T0/B1?token=x9', status: 404 }], redactor(new Set(['https://hooks.shop.test/T0/B1?token=x9'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'warning', text: 'POST [secret] 404' } }]);
  });

  it('holds each kind apart while no recorder takes them, so console warnings never push out an uncaught error or an info line', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine);
    for (let index = 0; index < 110; index += 1) fake.emit(0, { type: 'console', level: 'debug', text: `tick ${index}` });
    fake.emit(0, { type: 'console', level: 'info', text: 'ready' });
    for (let index = 0; index < 210; index += 1) fake.emit(0, { type: 'console', level: 'warning', text: `careful ${index}` });
    fake.emit(0, { type: 'pageError', text: 'boom' });

    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    const logs = await app.logs.snapshot();
    expect(logs.filter((entry) => entry.level === 'debug')).toHaveLength(110);
    expect(logs.filter((entry) => entry.level === 'warning')).toHaveLength(210);
    expect(logs[110]).toMatchObject({ level: 'info', text: 'ready' });
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('redacts what it holds with the secrets known when it arrived, so a secret a closed session took back stays hidden', async () => {
    const known = new Set(['hunter2']);
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine, { redact: redactor(known) });
    fake.emit(0, { type: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } });
    fake.emit(0, { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2' } });
    fake.emit(0, { type: 'network', method: 'GET', url: 'https://shop.test/?t=hunter2', status: 500 });

    known.clear();
    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    expect(await app.logs.snapshot()).toMatchObject([{ text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } }]);
    expect(await app.errors.snapshot()).toMatchObject([{ name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]' }]);
    expect(steps.appLog().map((record) => record.text).join('\n')).not.toContain('hunter2');
  });

  it('holds the engine\'s own traceOnly lines apart, so a burst of them never pushes out an app\'s log or error', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine);
    fake.emit(0, { type: 'console', level: 'info', text: 'ready' });
    fake.emit(0, { type: 'pageError', text: 'boom' });
    for (let index = 0; index < 600; index += 1) fake.emit(0, { type: 'console', level: 'info', text: `[engine] note ${index}`, traceOnly: true });

    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    expect(texts(await app.logs.snapshot())).toEqual(['ready']);
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('cuts each text field of what it holds as app.logs keeps it', async () => {
    const cap = 65_536;
    const text = 'x'.repeat(cap * 2);
    const { logged } = await routed([
      { type: 'console', level: 'info', text, location: { url: `https://shop.test/${text}` } },
      { type: 'pageError', error: { name: text, message: text, stack: text } },
    ]);
    const fields = logged.flatMap((event) => (event.kind === 'log' ? [event.entry.text, event.entry.location?.url ?? '', ...Object.values(event.entry.error ?? {})] : []));
    expect(fields.filter((field) => field !== '')).toHaveLength(6);
    for (const field of fields.filter((each) => each !== '')) expect(field.length).toBeLessThanOrEqual(cap);
  });

  it('holds what arrives while let go with traceOnly as the trace\'s alone, until the next route', async () => {
    const session = await openEngineSession(createFakeEngine().engine);
    const events: AppEvent[] = [];
    const line = (text: string): AppLogEntry => ({ source: 'console', level: 'info', text });
    session.appLog.route(undefined, { traceOnly: true });
    session.appLog.push(line('between members'));
    session.appLog.navigated('navigated to /next');
    session.appLog.route((event) => events.push(event));
    session.appLog.push(line('during'));
    session.appLog.route(undefined);
    session.appLog.push(line('held'));
    session.appLog.route((event) => events.push(event));
    expect(events).toEqual([
      { kind: 'log', entry: { ...line('between members'), traceOnly: true } },
      { kind: 'navigation', line: 'navigated to /next' },
      { kind: 'log', entry: line('during') },
      { kind: 'log', entry: line('held') },
    ]);
  });

  it('reads the handle\'s logs and errors declarations', async () => {
    const declared = await openEngineSession(createFakeEngine({ logs: true, errors: true }).engine);
    const bare = await openEngineSession(createFakeEngine().engine);
    expect([declared.reportsLogs, declared.reportsErrors, bare.reportsLogs, bare.reportsErrors]).toEqual([true, true, false, false]);
  });
});

describe('the engine contract', () => {
  /** An engine whose one handle declares `flags` beside `close`. */
  const toy = (flags: Record<string, unknown>) =>
    defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({ launch: async () => ({ ...flags, dispose: async () => undefined }), dispose: async () => undefined }),
    });

  it('refuses a handle whose logs or errors is not a boolean with ENGINE_FAILURE', async () => {
    await expect(openEngineSession(toy({ logs: 'yes' }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares logs as string, not a boolean') });
    await expect(openEngineSession(toy({ errors: 1 }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares errors as number, not a boolean') });
    expect((await openEngineSession(toy({ logs: false }))).reportsLogs).toBe(false);
  });
});

describe('the app log file', () => {
  let artifacts: AttemptArtifacts;

  beforeEach(() => {
    artifacts = createAttemptArtifacts({ artifactsRoot: mkdtempSync(path.join(tmpdir(), 'e2e-app-log-')), segments: [], attemptId: 'a' });
  });

  afterEach(async () => {
    await artifacts.settle();
    rmSync(artifacts.dir, { recursive: true, force: true });
  });

  /** Writes `lines` as the app log file `name` into the attempt directory, with the records the sink took once measured. */
  const write = async (name: string, lines: readonly AppLogLine[], registration?: { readonly actor: string }) => {
    await writeAppLogFile(artifacts.sink, name, lines, registration);
    await artifacts.settle();
    return artifacts.records;
  };

  /** The file at `relative` under the attempt directory, one parsed object per line. */
  const read = (relative: string): unknown[] =>
    readFileSync(path.join(artifacts.dir, relative), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => JSON.parse(line));

  const line: AppLogLine = { kind: 'log', at: AT, level: 'info', text: 'ours' };

  it('holds the console entries and errors together, oldest first, told by kind, every text field redacted with what the attempt knows when read', () => {
    const known = new Set<string>();
    const store = new AppLogStore(redactor(known), redactor(known));
    store.push({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc failed', stack: 'Token: abc failed' } }, AT);
    store.push({ source: 'console', level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } }, AT);
    store.push({ source: 'network', level: 'error', text: 'GET /api 500' }, AT);

    // Learned after the entries arrived, one spanning an error's name and message.
    known.add('hunter2');
    known.add('Token: abc');
    expect(store.lines()).toEqual([
      { kind: 'log', at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } },
      { kind: 'error', at: AT, name: '', message: '[secret] failed', stack: '[secret] failed' },
      { kind: 'log', at: AT, level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } },
    ]);
  });

  it('leaves none of a secret learned after its entry arrived that a field\'s cut stopped partway through', () => {
    const secret = 'late-secret-Kq7ZrT2mWx';
    const ledger = new SecretLedger();
    const store = new AppLogStore(ledger.redact, ledger.redactCut);
    const text = `${'x'.repeat(65_496)}${secret}${'z'.repeat(134_482)}`;
    store.push({ source: 'console', level: 'info', text }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: text, stack: text } }, AT);

    ledger.register('late', secret);
    const fields = store.lines().flatMap((each) => (each.kind === 'log' ? [each.text] : [each.message, each.stack]));
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      expect(cutParts(field)?.kept).toMatch(/x<secret:late>$/);
      expect(field).not.toContain(secret.slice(0, 8));
    }
  });

  it('leaves none of a secret learned later that an error\'s cut name stopped partway through, when the error has a message', () => {
    const secret = 'late-secret-Kq7ZrT2mWx';
    const ledger = new SecretLedger();
    const store = new AppLogStore(ledger.redact, ledger.redactCut);
    const name = `${'x'.repeat(65_496)}${secret}${'z'.repeat(134_482)}`;
    store.push({ source: 'error', level: 'error', text: 'x', error: { name, message: 'failure', stack: '' } }, AT);

    ledger.register('late', secret);
    const [error] = store.lines();
    expect(error).toMatchObject({ kind: 'error', message: 'failure' });
    expect(cutParts(error?.kind === 'error' ? error.name : '')?.kept).toMatch(/x<secret:late>$/);
    expect(JSON.stringify(error)).not.toContain(secret.slice(0, 8));
  });

  it('leaves none of a secret learned later that starts at the ": " after an error\'s cut name and runs into its message', () => {
    const secret = ': late-secret-Kq7ZrT2mWx';
    const ledger = new SecretLedger();
    const store = new AppLogStore(ledger.redact, ledger.redactCut);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'x'.repeat(200_000), message: `${secret.slice(2)} failed`, stack: '' } }, AT);

    ledger.register('late', secret);
    const [error] = store.lines();
    expect(error).toMatchObject({ kind: 'error', message: '<secret:late> failed' });
    expect(cutParts(error?.kind === 'error' ? error.name : '')?.kept).toMatch(/^x+$/);
    expect(JSON.stringify(error)).not.toContain(secret.slice(2, 10));
  });

  it('masks the whole of a secret learned later that ends in text shaped like a cut marker, in a field never cut', () => {
    const secret = 'abc…[cut: 5 more characters]';
    const ledger = new SecretLedger();
    const store = new AppLogStore(ledger.redact, ledger.redactCut);
    store.push({ source: 'console', level: 'info', text: secret, location: { url: secret } }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: secret, stack: secret } }, AT);

    ledger.register('late', secret);
    expect(store.lines()).toEqual([
      { kind: 'log', at: AT, level: 'info', text: '<secret:late>', location: { url: '<secret:late>' } },
      { kind: 'error', at: AT, name: 'Error', message: '<secret:late>', stack: '<secret:late>' },
    ]);
  });

  it('writes one JSON object per line under logs/, named after the context, and registers it as a redacted log', async () => {
    const lines: AppLogLine[] = [
      { kind: 'log', at: AT, level: 'debug', text: 'line one\nline two', location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { kind: 'error', at: AT, name: 'RangeError', message: 'out of range', stack: 'RangeError: out of range\n    at f (app.js:1:1)' },
    ];

    expect(await write('made', lines, { actor: 'made' })).toEqual([
      expect.objectContaining({ kind: 'log', path: 'logs/made.jsonl', mediaType: 'application/x-ndjson', redaction: 'complete', actor: 'made' }),
    ]);
    expect(readFileSync(path.join(artifacts.dir, 'logs/made.jsonl'), 'utf8').split('\n')).toHaveLength(3);
    expect(read('logs/made.jsonl')).toEqual(lines);
  });

  it('writes and registers nothing for no lines', async () => {
    expect(await write('default', [])).toEqual([]);
    expect(existsSync(path.join(artifacts.dir, 'logs'))).toBe(false);
  });

  it('keeps a file already at its path, such as one the engine wrote, and takes the next free name', async () => {
    mkdirSync(path.join(artifacts.dir, 'logs'));
    writeFileSync(path.join(artifacts.dir, 'logs/default.jsonl'), 'the engine\'s own\n');
    writeFileSync(path.join(artifacts.dir, 'logs/default~copy2.jsonl'), 'another\n');

    expect(await write('default', [line])).toEqual([expect.objectContaining({ path: 'logs/default~copy3.jsonl' })]);
    expect(read('logs/default~copy3.jsonl')).toEqual([line]);
    expect(readFileSync(path.join(artifacts.dir, 'logs/default.jsonl'), 'utf8')).toBe('the engine\'s own\n');
    expect(readFileSync(path.join(artifacts.dir, 'logs/default~copy2.jsonl'), 'utf8')).toBe('another\n');
  });

  it('fails when the directory cannot be made, writing and registering nothing', async () => {
    writeFileSync(path.join(artifacts.dir, 'logs'), 'a file where the directory goes');

    await expect(write('default', [line])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(artifacts.records).toEqual([]);
    expect(readFileSync(path.join(artifacts.dir, 'logs'), 'utf8')).toBe('a file where the directory goes');
  });
});

describe('the failOnAppError failure', () => {
  it('is none until an error nothing caught arrives: console errors and engine notices do not count', async () => {
    const { report, steps } = await attempt();
    report({ source: 'console', level: 'error', text: 'logged, not thrown' });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    expect(uncaughtAppErrorFailure([steps.appLogs])).toBeUndefined();
  });

  it('counts every error, the ones the cap dropped too, and quotes the first that arrived, one bounded line each', async () => {
    const { report, steps } = await attempt();
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'TypeError', message: 'first line\nsecond line', stack: '' } });
    report({ source: 'error', level: 'error', text: 'Uncaught (in promise) no name' });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'RangeError', message: 'y'.repeat(400), stack: '' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'fourth', stack: '' } });
    const appError = uncaughtAppErrorFailure([steps.appLogs]);
    expect(appError).toMatchObject({ code: 'APP_ERROR', category: 'test' });
    expect(appError?.message).toBe(
      `the app threw 4 errors nothing caught, and failOnAppError is on: "TypeError: first line"; "Uncaught (in promise) no name"; "RangeError: ${'y'.repeat(228)}..."; and 1 more. Read them with app.errors of the context that threw them, or set failOnAppError: false on a test that expects them`,
    );

    const many = await attempt();
    for (let index = 0; index < 501; index += 1) many.report({ source: 'error', level: 'error', text: `error ${index}` });
    expect(uncaughtAppErrorFailure([many.steps.appLogs])?.message).toMatch(/^the app threw 501 errors nothing caught, and failOnAppError is on: "error 0"; "error 1"; "error 2"; and 498 more\./);
  });

  it('reads every context of the test, oldest error first', async () => {
    const own = await attempt();
    const made = await attempt();
    made.report({ source: 'error', level: 'error', text: 'made first' }, '2026-01-01T00:00:01.000Z');
    own.report({ source: 'error', level: 'error', text: 'own second' }, '2026-01-01T00:00:02.000Z');
    expect(uncaughtAppErrorFailure([own.steps.appLogs, made.steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "made first"; "own second"\./);
  });

  it('redacts with what the attempt knows when it fails, a secret that spans the name and message too', async () => {
    const known = new Set<string>();
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { report, steps } = await attempt({}, { redact });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    // Learned after both errors arrived.
    known.add('hunter2');
    known.add('Token: abc');
    expect(uncaughtAppErrorFailure([steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "Error: \[secret\] failed"; "\[secret\]: def"\./);
  });
});
