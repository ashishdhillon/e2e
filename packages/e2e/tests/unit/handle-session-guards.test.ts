/**
 * What the handle session holds an opened handle to at its seam: a
 * half-declared capability fails at open, storage outlives the handle, a
 * pending `error` event fails the next step, and a program's `onEvent` hears
 * every event redacted and never fails the engine.
 */

import { mkdtempSync, openAsBlob, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { defineEngine, EngineError, sleep, TestError, type EngineCall, type EngineEvent, type EngineSessionHandle, type EngineStepFactory } from '@e2e-dev/core/lib/engine/index';
import type { Screen } from '@e2e-dev/core/lib/types';
import { createHandleSession, type SessionEvent } from '@e2e-dev/core/lib/engine/session';
import { diagnosticCall } from '@e2e-dev/core/lib/engine/surface';
import { openEngineSession } from '../helpers/engine-session.ts';

const OP: EngineCall = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' };
const noop = async (): Promise<void> => undefined;

/** A session over a handle with `members`, opened by an engine that disposes it into `disposed`. */
function openOver(members: Omit<EngineSessionHandle, 'dispose'>, disposed: string[] = []) {
  const engine = defineEngine({
    name: 'toy',
    version: '1.0.0',
    platform: 'toy',
    start: async () => ({ launch: async () => ({ ...members, dispose: async () => void disposed.push('handle') }), dispose: noop }),
  });
  return openEngineSession(engine, { targetName: 'toy' });
}

describe('HandleSession.open refuses a half-declared handle', () => {
  it('refuses mismatched capability pairs, incomplete groups, and invalid kinds, disposing the handle', async () => {
    const cases = [
      [{ perform: noop }, 'must declare perform and actions together'],
      [{ actions: { kinds: ['tap'] } }, 'must declare perform and actions together'],
      [{ perform: noop, actions: { kinds: [] } }, 'must give perform with a non-empty actions.kinds'],
      [{ performAt: noop }, 'must declare performAt and pointerActions together'],
      [{ performAt: noop, pointerActions: { kinds: [] } }, 'must give performAt with a non-empty pointerActions.kinds'],
      [{ keyboard: { type: noop } }, 'declares keyboard without keyboard.press()'],
      [{ screens: { list: async () => ({ screens: [] }), focus: noop } }, 'declares screens without screens.close()'],
      [{ screens: { list: async () => ({ screens: [] }), focus: noop, close: noop } }, 'declares screens without observe'],
      [{ storage: { get: async () => ({ data: new Blob([]) }) } }, 'declares storage without storage.set()'],
      [{ artifacts: {} }, 'declares artifacts without artifacts.screenshot()'],
      [{ artifacts: { screenshot: async () => new Blob([]), startVideo: noop } }, 'must declare artifacts.startVideo and stopVideo together'],
      [{ keyboard: null }, 'declares keyboard as null, not an object'],
      [{ performAt: noop, pointerActions: 'tap' }, 'declares pointerActions as string, not an object'],
      [{ perform: noop, actions: { kinds: ['tap', 'teleport'] } }, 'declares actions.kinds with an unknown kind "teleport"'],
      [{ perform: noop, actions: { kinds: Object.assign([] as unknown[], { 1: 'tap' }) } }, 'declares actions.kinds with an unknown kind of type undefined'],
      [{ performAt: noop, pointerActions: { kinds: ['tap', 'pinch'] } }, 'declares pointerActions.kinds with an unknown kind "pinch"'],
      [{ artifacts: { screenshot: async () => new Blob([]), startVideo: true, stopVideo: async () => [] } }, 'must give artifacts.startVideo and stopVideo as functions'],
      [{ measureViewportIntersection: async () => ({ intersects: true }) }, 'declares measureViewportIntersection without locate'],
    ] as const;
    for (const [members, problem] of cases) {
      const disposed: string[] = [];
      await expect(openOver(members as never, disposed)).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: `engine toy opened a handle that ${problem}`,
      });
      expect(disposed).toEqual(['handle']);
    }
  });

  it('disposes a handle whose members throw when read, and refuses it', async () => {
    const disposed: string[] = [];
    const handle = Object.defineProperty({ dispose: async () => void disposed.push('handle') }, 'keyboard', { get: () => { throw new Error('getter exploded'); } });
    const engine = defineEngine({ name: 'toy', version: '1.0.0', platform: 'toy', start: async () => ({ launch: async () => handle, dispose: noop }) });
    await expect(openEngineSession(engine, { targetName: 'toy' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'engine toy opened a handle that could not be read: getter exploded' });
    expect(disposed).toEqual(['handle']);
  });

  it('opens a handle whose groups are whole', async () => {
    const session = await openOver({
      perform: noop,
      actions: { kinds: ['tap'] },
      keyboard: { type: noop, press: noop },
      storage: { get: async () => ({ data: new Blob(['x']) }), set: noop },
      artifacts: { screenshot: async () => new Blob(['png']), startVideo: noop, stopVideo: async () => [] },
    });
    expect(session.actions).toEqual(new Set(['tap']));
    expect(session.captureState).toBeDefined();
    expect(session.artifacts.startVideo).toBeDefined();
  });
});

describe('HandleSession operations', () => {
  it('preserves a grouped member class receiver and refuses undeclared capabilities', async () => {
    class Keyboard {
      #calls = 0;
      type = noop;
      press = noop;
      get dismiss() {
        return this.hide;
      }
      /** Accessing a private field requires the keyboard as receiver. */
      async hide(): Promise<void> {
        this.#calls += 1;
      }
      get calls() { return this.#calls; }
    }
    const keyboard = new Keyboard();
    const session = await openOver({ keyboard });
    await session.keyboard.dismiss(OP);
    expect(keyboard.calls).toBe(1);
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});

describe('HandleSession app lifecycle', () => {
  it('lets the handle serve reads while an open is in flight', async () => {
    let finish!: () => void;
    const opening = new Promise<void>((resolve) => { finish = resolve; });
    const session = await openOver({
      openApp: () => opening,
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
    });
    const pending = session.app.open(OP, undefined);
    await expect(session.observe(OP)).resolves.toMatchObject({ root: { id: 'root' } });
    finish();
    await pending;
  });
});

describe('HandleSession.close', () => {
  /** A session over a handle whose dispose waits for `release`, counting its disposes and its `back` calls. */
  async function openHeld() {
    const counts = { disposed: 0, back: 0 };
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        launch: async () => ({
          back: async () => void (counts.back += 1),
          dispose: async () => {
            counts.disposed += 1;
            await released;
          },
        }),
        dispose: noop,
      }),
    });
    const session = await openEngineSession(engine, { targetName: 'toy' });
    return { session, counts, release };
  }

  it('makes a close during a close wait for the first disposal, and disposes the handle once', async () => {
    const { session, counts, release } = await openHeld();
    const settled: string[] = [];
    const first = session.close(OP).then(() => void settled.push('first'));
    const second = session.close(OP).then(() => void settled.push('second'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(settled).toEqual(['first', 'second']);
    expect(counts.disposed).toBe(1);
    await session.close(OP);
    expect(counts.disposed).toBe(1);
  });

  it('refuses an operation while the handle closes and after, never reaching the handle', async () => {
    const { session, counts, release } = await openHeld();
    await session.app.back(OP);
    expect(counts.back).toBe(1);
    const closing = session.close(OP);
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    release();
    await closing;
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(counts.back).toBe(1);
  });

  it('refuses open() after close() without invoking worker.open(), and fails open() if closed during info()', async () => {
    const engine = defineEngine({ name: 'toy', version: '1.0.0', platform: 'toy', start: async () => ({ launch: async () => ({ dispose: noop }), dispose: noop }) });
    let opens = 0;
    const closedFirst = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
    await closedFirst.session.close(OP);
    await expect(
      closedFirst.open(
        {
          launch: async () => {
            opens += 1;
            return { dispose: noop };
          },
          dispose: noop,
        },
        { signal: OP.signal },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(opens).toBe(0);

    let releaseInfo!: () => void;
    let disposed = 0;
    const closedDuringInfo = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
    const opening = closedDuringInfo.open(
      {
        launch: async () => ({
          info: () => new Promise<Readonly<Record<string, string>>>((resolve) => {
            releaseInfo = () => resolve({ browser: 'toy' });
          }),
          dispose: async () => void (disposed += 1),
        }),
        dispose: noop,
      },
      { signal: OP.signal },
    );
    await new Promise((resolve) => setImmediate(resolve));
    const closing = closedDuringInfo.session.close(OP);
    releaseInfo();
    await closing;
    await expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(disposed).toBe(1);
  });
});

describe('HandleSession pending error events', () => {
  /** A session over a handle with `members`, and what reports an `error` event on it, as a route or dialog handler would. */
  async function failing(members: Omit<EngineSessionHandle, 'dispose'>) {
    let report: ((event: EngineEvent) => void) | undefined;
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        launch: async (options) => {
          report = options.onEvent;
          return { ...members, dispose: noop };
        },
        dispose: noop,
      }),
    });
    const session = await openEngineSession(engine, { targetName: 'toy' });
    return { session, fail: (error: unknown) => report?.({ type: 'error', error }) };
  }

  it('fails the next step with it, once, before the engine sees the step, and flushes on settle after', async () => {
    const reset: string[] = [];
    const flushed: string[] = [];
    const { session, fail } = await failing({ reset: async () => void reset.push('reset'), flush: async () => void flushed.push('flush') });
    const unhandled = new EngineError('INVALID_STATE', 'unhandled alert dialog: hello', { retryable: false });
    fail(unhandled);
    await expect(session.app.reset(OP)).rejects.toBe(unhandled);
    expect(reset).toEqual([]);
    await expect(session.app.reset(OP)).resolves.toBeUndefined();
    expect(reset).toEqual(['reset']);
    await expect(session.settle(OP)).resolves.toBeUndefined();
    expect(flushed).toEqual(['flush']);
  });

  it('fails a step whose call failed with the error reported while it ran, its cause', async () => {
    const refused = new TestError('INVALID_ARGUMENT', 'route.fulfill has an invalid header name');
    let fail: (error: unknown) => void = () => undefined;
    const opened = await failing({
      navigate: async () => {
        fail(refused);
        throw new Error('page.goto: net::ERR_FAILED');
      },
    });
    fail = opened.fail;
    await expect(opened.session.app.navigate('/', OP)).rejects.toBe(refused);
    await expect(opened.session.settle(OP)).resolves.toBeUndefined();
  });

  it('leaves one reported while a non-verifying core or extension action succeeded to the next step', async () => {
    const lateCore = new TestError('ASSERTION_FAILED', 'dialog handler expected another message');
    const lateExt = new Error('unhandled confirm dialog: Really?');
    let fail: (error: unknown) => void = () => undefined;
    let emitOnEval = true;
    const opened = await failing({
      reset: async () => fail(lateCore),
      extend: (step: EngineStepFactory) => ({
        context: {
          evaluate: step({ name: 'context.evaluate' }, async (call) => {
            if (emitOnEval) fail(lateExt);
            await sleep(10, call.signal);
            return false;
          }),
        },
      }),
    });
    fail = opened.fail;
    await expect(opened.session.app.reset(OP)).resolves.toBeUndefined();
    await expect(opened.session.app.reset(OP)).rejects.toBe(lateCore);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const { evaluate } = opened.session.extend(steps, {} as Screen)!.context as { evaluate: () => Promise<boolean> };
    await expect(evaluate()).resolves.toBe(false);
    emitOnEval = false;
    await expect(evaluate()).rejects.toBe(lateExt);
  });

  it('delivers a retryable error never retryable, so a retry loop cannot swallow it', async () => {
    const stale = new EngineError('NODE_STALE', 'node n1 is stale; re-resolve', { retryable: true });
    const listed: string[] = [];
    const { session, fail } = await failing({
      observe: async () => ({ root: { ref: { id: 'root', revision: '' }, role: 'document' }, viewport: { width: 800, height: 600 } }),
      screens: { list: async () => (listed.push('list'), { screens: [{ id: 'tab-1', title: '' }] }), focus: noop, close: noop },
    });
    fail(stale);
    await expect(session.windows.list(OP)).rejects.toMatchObject({ name: 'EngineError', code: 'NODE_STALE', message: stale.message, retryable: false, cause: stale });
    expect(listed).toEqual([]);
    await expect(session.settle(OP)).resolves.toBeUndefined();
  });

  it('leaves it to the settle when no step follows, which throws the first and drops its cascade', async () => {
    const flushed: string[] = [];
    const { session, fail } = await failing({ flush: async () => void flushed.push('flush'), info: async () => ({ browser: 'toy' }), reset: noop });
    fail(new Error('first'));
    fail(new Error('second'));
    // The harness's own reads leave them, and the flush is skipped: the failure is the verdict already.
    await expect(session.settle(OP)).rejects.toThrow('first');
    expect(flushed).toEqual([]);
    // Nothing of the cascade is left to fail what runs after the settle, such as an afterEach.
    await expect(session.app.reset(OP)).resolves.toBeUndefined();
    await expect(session.settle(OP)).resolves.toBeUndefined();
    expect(flushed).toEqual(['flush']);
  });

  it('settles with a failure handed to a wait that ignores its signal and never ends', async () => {
    let fail: (error: unknown) => void = () => undefined;
    const opened = await failing({
      extend: (step: EngineStepFactory) => ({
        context: { waitForURL: step({ name: 'context.waitForURL', verifies: true }, () => new Promise<void>(() => undefined)) },
      }),
    });
    fail = opened.fail;
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const { waitForURL } = opened.session.extend(steps, {} as Screen)!.context as { waitForURL: () => Promise<void> };
    void waitForURL();
    const broke = new Error('unhandled confirm dialog: Leave?');
    fail(broke);
    await expect(opened.session.settle(OP)).rejects.toBe(broke);
  });

  it('keeps ACTION_MAY_HAVE_COMMITTED over pending failures for both regular and verifying steps', async () => {
    const committed = new EngineError('ACTION_MAY_HAVE_COMMITTED', 'submit timed out; its input may have reached the app', { retryable: false });
    const stale = new EngineError('NODE_STALE', 'node n1 is stale; re-resolve', { retryable: true });
    const broke = new Error('route handler broke');
    let fail: (error: unknown) => void = () => undefined;
    const opened = await failing({
      reset: async () => {
        fail(stale);
        throw committed;
      },
      extend: (step: EngineStepFactory) => ({
        context: {
          submitAndWait: step({ name: 'context.submitAndWait', verifies: true }, async () => {
            fail(broke);
            throw committed;
          }),
        },
      }),
    });
    fail = opened.fail;
    await expect(opened.session.app.reset(OP)).rejects.toBe(committed);
    await expect(opened.session.settle(OP)).rejects.toBe(stale);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const { submitAndWait } = opened.session.extend(steps, {} as Screen)!.context as { submitAndWait: () => Promise<void> };
    await expect(submitAndWait()).rejects.toBe(committed);
    await expect(opened.session.settle(OP)).rejects.toBe(broke);
  });

  it('leaves it pending through the harness\'s diagnostic reads, which still answer', async () => {
    const screen = { id: 'tab-1', title: 'Home' };
    const { session, fail } = await failing({
      observe: async () => ({ root: { ref: { id: 'root', revision: '' }, role: 'document' }, viewport: { width: 800, height: 600 } }),
      screens: { list: async () => ({ screens: [screen] }), focus: noop, close: noop },
      artifacts: { screenshot: async () => new Blob(['png'], { type: 'image/png' }), startVideo: noop, stopVideo: async () => [] },
    });
    const broke = new Error('dialog handler broke');
    fail(broke);
    const diagnostic = diagnosticCall(OP);
    await expect(session.observe(diagnostic)).resolves.toMatchObject({ kind: 'semantic' });
    await expect(session.artifacts.screenshot!('failure', diagnostic)).resolves.toMatch(/failure\.png$/);
    await expect(session.windows.list(diagnostic)).resolves.toEqual({ screens: [screen] });
    await expect(session.artifacts.startVideo!(diagnostic)).resolves.toBeUndefined();
    await expect(session.settle(OP)).rejects.toBe(broke);
  });

  it('leaves it pending when the step was given up on, so no ignored rejection takes it', async () => {
    const broke = new Error('route handler broke');
    const caller = new AbortController();
    let fail: (error: unknown) => void = () => undefined;
    const opened = await failing({
      reset: async () => {
        fail(broke);
        caller.abort();
        throw new Error('page closed');
      },
      extend: (step: EngineStepFactory) => ({
        context: {
          cookies: step({ name: 'context.cookies' }, async () => {
            fail(broke);
            throw new Error('page closed');
          }),
        },
      }),
    });
    fail = opened.fail;
    await expect(opened.session.app.reset({ ...OP, signal: caller.signal })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(opened.session.settle(OP)).rejects.toBe(broke);
    const abandoned: EngineCall = { ...OP, signal: AbortSignal.abort() };
    const steps: EngineStepFactory = (_options, run) => (...args) => run(abandoned, ...args);
    const { cookies } = opened.session.extend(steps, {} as Screen)!.context as { cookies: () => Promise<void> };
    await expect(cookies()).rejects.toThrow('page closed');
    await expect(opened.session.settle(OP)).rejects.toBe(broke);
  });

  it('keeps a class-based extension\'s prototype getters when it wraps the screen members', async () => {
    class Extension {
      readonly #cookies = { cookies: async () => 'cookies' };
      get context(): { readonly cookies: () => Promise<string> } {
        return this.#cookies;
      }
      screen(): Record<string, unknown> {
        return { cookies: this.#cookies.cookies };
      }
    }
    const { session } = await failing({ extend: () => new Extension() });
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const extension = session.extend(steps, {} as Screen)!;
    await expect((extension.context as Extension['context']).cookies()).resolves.toBe('cookies');
    expect(Object.keys(extension.screen!({} as Screen, steps))).toEqual(['cookies']);
  });

  it('keeps app members and delivers pending failures to engine context, screen, and keyboard steps before their bodies run', async () => {
    const app = { build: 'debug' };
    const ran: string[] = [];
    const { session, fail } = await failing({
      extend: (step: EngineStepFactory) => ({
        app,
        context: { cookies: step({ name: 'context.cookies' }, async () => void ran.push('cookies')) },
        screen: (_screen, screenStep) => ({ evaluate: screenStep({ name: 'screen.evaluate' }, async () => void ran.push('evaluate')) }),
        keyboard: (core, kbStep) => ({ ...core, press: kbStep({ name: 'screen.keyboard.press' }, async () => void ran.push('press')) }),
      }),
    });
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const extension = session.extend(steps, {} as Screen)!;
    expect(extension.app).toBe(app);
    const cookies = (extension.context as { cookies: () => Promise<void> }).cookies;
    const evaluate = (extension.screen!({} as Screen, steps) as { evaluate: () => Promise<void> }).evaluate;
    const keyboard = extension.keyboard!({ type: noop, press: noop }, steps);
    fail(new Error('route handler broke'));
    await expect(cookies()).rejects.toThrow('route handler broke');
    fail(new Error('dialog handler broke'));
    await expect(evaluate()).rejects.toThrow('dialog handler broke');
    fail(new Error('keyboard handler broke'));
    await expect(keyboard.press('Enter')).rejects.toThrow('keyboard handler broke');
    expect(ran).toEqual([]);
    await cookies();
    await evaluate();
    await keyboard.press('Enter');
    expect(ran).toEqual(['cookies', 'evaluate', 'press']);
  });

  it('never costs a video: a stop leaves the failure, which throwPending throws once the recording is saved', async () => {
    const stopped: string[] = [];
    const { session, fail } = await failing({
      artifacts: { screenshot: async () => new Blob(['png'], { type: 'image/png' }), startVideo: noop, stopVideo: async () => (stopped.push('stop'), []) },
    });
    fail(new Error('handler broke'));
    await expect(session.artifacts.stopVideo!(OP)).resolves.toEqual([]);
    expect(stopped).toEqual(['stop']);
    expect(() => session.throwPending()).toThrow('handler broke');
    expect(() => session.throwPending()).not.toThrow();
    await expect(session.artifacts.screenshot!('after', OP)).resolves.toMatch(/after\.png$/);
  });

  it('ends an engine step\'s wait at once with an error reported under it, and fails a read that matched as it arrived', async () => {
    let fail: (error: unknown) => void = () => undefined;
    const opened = await failing({
      extend: (step: EngineStepFactory) => ({
        context: {
          waitForURL: step({ name: 'context.waitForURL', verifies: true }, (call) => sleep(60_000, call.signal)),
          toHaveTitle: step({ name: 'context.toHaveTitle', kind: 'assertion' }, async () => {
            fail(new Error('unhandled confirm dialog: During title read?'));
            return 'Sign In';
          }),
        },
      }),
    });
    fail = opened.fail;
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const context = opened.session.extend(steps, {} as Screen)!.context as { waitForURL: () => Promise<void>; toHaveTitle: () => Promise<string> };
    const started = Date.now();
    const waiting = context.waitForURL();
    setTimeout(() => fail(new Error('unhandled confirm dialog: Later?')), 10);
    await expect(waiting).rejects.toThrow('unhandled confirm dialog: Later?');
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(context.toHaveTitle()).rejects.toThrow('During title read?');
    // Each went to its step alone.
    await expect(opened.session.settle(OP)).resolves.toBeUndefined();
  });

  it('fails the oldest wait running with an error reported under it, never an action beside it', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await failing({
      extend: (step: EngineStepFactory) => ({
        context: {
          waitForURL: step({ name: 'context.waitForURL', verifies: true }, (call) => sleep(60_000, call.signal)),
          evaluate: step({ name: 'context.evaluate' }, async () => {
            await released;
            return 'done';
          }),
        },
      }),
    });
    const steps: EngineStepFactory = (_options, run) => (...args) => run(OP, ...args);
    const context = opened.session.extend(steps, {} as Screen)!.context as { waitForURL: () => Promise<void>; evaluate: () => Promise<string> };
    const first = context.waitForURL();
    const second = context.waitForURL();
    const evaluating = context.evaluate();
    opened.fail(new Error('route handler broke'));
    await expect(first).rejects.toThrow('route handler broke');
    opened.fail(new Error('dialog handler broke'));
    await expect(second).rejects.toThrow('dialog handler broke');
    release();
    await expect(evaluating).resolves.toBe('done');
    await expect(opened.session.settle(OP)).resolves.toBeUndefined();
  });
});

describe('HandleSession.captureState', () => {
  it('reads a file-backed storage blob into memory, so it stays readable once the engine deletes the file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-storage-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'state.bin');
    writeFileSync(file, 'cookies');
    const session = await openOver({ storage: { get: async () => ({ data: await openAsBlob(file, { type: 'application/octet-stream' }), expiresAt: '2030-01-01T00:00:00Z' }), set: noop } });
    const state = await session.captureState!(OP);
    rmSync(file);
    expect(await state.data.text()).toBe('cookies');
    expect(state).toMatchObject({ expiresAt: '2030-01-01T00:00:00Z', data: expect.objectContaining({ type: 'application/octet-stream' }) });
  });
});

describe('HandleSession onEvent', () => {
  const SECRET = 'hunter22-secret';
  const redact = (text: string): string => text.replaceAll(SECRET, '<secret>');

  /** Opens a session whose engine reports `events` on open, heard by `onEvent`. */
  async function hearing(events: readonly EngineEvent[], onEvent: (event: SessionEvent) => void): Promise<void> {
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        launch: async (options) => {
          for (const event of events) options.onEvent?.(event);
          return { dispose: noop };
        },
        dispose: noop,
      }),
    });
    await openEngineSession(engine, { onEvent, redact });
  }

  it('hears every text an event carries redacted, an error\'s message and stack among them', async () => {
    const heard: SessionEvent[] = [];
    const failure = Object.assign(new Error(`route handler saw ${SECRET}`), { code: `CODE_${SECRET}` });
    await hearing([
      { type: 'notice', message: `notice ${SECRET}` },
      { type: 'console', level: 'info', text: `console ${SECRET}` },
      { type: 'pageError', text: `page ${SECRET}` },
      { type: 'network', method: 'GET', url: `https://u:${SECRET}@app.test/`, error: `net ${SECRET}` },
      { type: 'system', level: 'error', text: `system ${SECRET}` },
      { type: 'navigation', line: `navigated to /?t=${SECRET}` },
      { type: 'error', error: failure },
      { type: 'error', error: `plain ${SECRET}` },
    ], (event) => heard.push(event));
    expect(JSON.stringify(heard)).not.toContain(SECRET);
    const errors = heard.flatMap((event) => (event.type === 'error' ? [event.error] : []));
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]).toMatchObject({ message: 'route handler saw <secret>', code: 'CODE_<secret>' });
    expect((errors[0] as Error).stack).not.toContain(SECRET);
    expect(errors[1]).toBe('plain <secret>');
    expect(heard.map((event) => event.type)).toEqual(['notice', 'console', 'pageError', 'network', 'system', 'navigation', 'error', 'error']);
  });

  it('hears an error\'s details and nested fields redacted, never the engine\'s objects', async () => {
    const heard: SessionEvent[] = [];
    const details = { locator: 'getByRole(textbox)', observed: `value ${SECRET}`, matches: 1 };
    const failure = Object.assign(new Error('assertion failed'), {
      details,
      context: { attempts: [`first ${SECRET}`, { note: SECRET }], when: new Date(0) },
      inner: new Error(`inner ${SECRET}`),
    });
    await hearing([{ type: 'error', error: failure }], (event) => heard.push(event));
    const [event] = heard;
    const error = event?.type === 'error' ? (event.error as typeof failure) : undefined;
    expect(error?.details).toEqual({ locator: 'getByRole(textbox)', observed: 'value <secret>', matches: 1 });
    expect(error?.details).not.toBe(details);
    expect(error?.context).toEqual({ attempts: ['first <secret>', { note: '<secret>' }] });
    expect(error?.inner).toMatchObject({ message: 'inner <secret>' });
    expect(details.observed).toBe(`value ${SECRET}`);
  });

  it('ignores a listener that throws or rejects, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    onTestFinished(() => void process.off('unhandledRejection', record));
    await hearing([{ type: 'console', level: 'info', text: 'one' }], async () => {
      throw new Error('async listener bug');
    });
    await hearing([{ type: 'console', level: 'info', text: 'two' }], () => {
      throw new Error('sync listener bug');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  });
});
