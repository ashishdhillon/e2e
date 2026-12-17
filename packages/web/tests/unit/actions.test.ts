/**
 * Action dispatch and classification: every LocatorAction kind the agent and
 * the screen tier send lands on the right Playwright call, and every
 * Playwright failure lands on the right contract code (the table in
 * support.ts).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ElementHandle, Locator as PwLocator, Page } from 'playwright-core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EngineError, TestError, type LocatorAction, type ScrollDirection, type SelectOption } from '@e2e-dev/core/engine';
import { classifyActionError, dispatchLocatorAction, dispatchPointerAction } from '../../src/actions.ts';
import { dispatchedInput, type ActionTarget } from '../../src/support.ts';

/** A real file: setInputFiles stats every path before it touches the element. */
const UPLOAD_DIR = mkdtempSync(path.join(tmpdir(), 'e2e-actions-'));
const UPLOAD = path.join(UPLOAD_DIR, 'a.txt');
writeFileSync(UPLOAD, 'a');
afterAll(() => rmSync(UPLOAD_DIR, { recursive: true, force: true }));

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(options.signal.reason ?? new Error('aborted'));
        return;
      }
      const timer = globalThis.setTimeout(() => resolve(value), ms);
      options?.signal?.addEventListener(
        'abort',
        () => {
          globalThis.clearTimeout(timer);
          reject(options?.signal?.reason ?? new Error('aborted'));
        },
        { once: true },
      );
    }),
}));

function pwTimeout(callLog: readonly string[]): Error {
  const error = new Error(`locator.click: Timeout 5000ms exceeded.\nCall log:\n${callLog.map((line) => `  - ${line}`).join('\n')}\n`);
  error.name = 'TimeoutError';
  return error;
}

const PRE_DISPATCH_LOG = [
  "waiting for getByRole('button')",
  'locator resolved to <button>Go</button>',
  'attempting click action',
  'waiting for element to be visible, enabled and stable',
  'element is not stable',
  'retrying click action',
];

const POST_DISPATCH_LOG = [
  ...PRE_DISPATCH_LOG.slice(0, 4),
  'element is visible, enabled and stable',
  'scrolling into view if needed',
  'done scrolling',
  'performing click action',
  'click action done',
  'waiting for scheduled navigations to finish',
];

const TAP: LocatorAction = { kind: 'tap' };

describe('classifyActionError', () => {
  it('passes classified errors through untouched, whatever their class', () => {
    const engine = new EngineError('NODE_STALE', 'gone', { retryable: true });
    expect(classifyActionError(engine, TAP)).toBe(engine);
    const runner = new TestError('INVALID_ARGUMENT', 'bad');
    expect(classifyActionError(runner, TAP)).toBe(runner);
  });

  it.each([
    ['strict mode violation: 2 elements', 'NODE_STALE', true],
    ['strict mode violation: 2 elements\nCall log:\n  - move and down action done', 'ACTION_MAY_HAVE_COMMITTED', false],
    ["strict mode violation: getByText('performing click action') resolved to 2 elements:\n    1) <p>click action done</p>\nCall log:\n  - waiting for getByText('performing click action')", 'NODE_STALE', true],
    ['element is detached from the DOM', 'NODE_STALE', true],
    ['Element is not an <input>, <textarea> or [contenteditable] element', 'NOT_ACTIONABLE', false],
    ['Target page, context or browser has been closed', 'ENGINE_FAILURE', false],
  ] as const)('maps "%s" to %s', (text, code, retryable) => {
    expect(classifyActionError(new Error(text), TAP)).toMatchObject({ code, retryable });
  });

  it('maps a timeout whose log ends before the dispatch to NOT_ACTIONABLE', () => {
    const error = classifyActionError(pwTimeout(PRE_DISPATCH_LOG), TAP);
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
    expect(error.message).toContain('tap did not become actionable');
  });

  it('maps a selector Playwright cannot parse to INVALID_LOCATOR, not an engine fault', () => {
    const raw = new Error('locator.click: Unknown engine "nope" while parsing selector "nope=button"');
    const error = classifyActionError(raw, TAP);
    expect(error).toMatchObject({ code: 'INVALID_LOCATOR', category: 'test', cause: raw });
    expect(error.message).toBe('tap failed: locator.click: Unknown engine "nope" while parsing selector "nope=button"');
  });

  it('decides an unparsable selector before the message-shaped branches that would call it stale', () => {
    const error = classifyActionError(new Error('locator.click: Unknown engine "nope" while parsing selector "nope=not found"'), TAP);
    expect(error).toMatchObject({ code: 'INVALID_LOCATOR', category: 'test' });
  });

  it('cuts a not-actionable timeout to its headline and the last blocker the log names', () => {
    const covered = [
      ...PRE_DISPATCH_LOG.slice(0, 4),
      'element is visible, enabled and stable',
      '<div class="toast">…</div> intercepts pointer events',
      'retrying click action',
      'waiting 100ms',
      '<div data-popover="true">…</div> intercepts pointer events',
      'retrying click action',
    ];
    expect(classifyActionError(pwTimeout(covered), TAP).message).toBe(
      'tap did not become actionable in time: locator.click: Timeout 5000ms exceeded. <div data-popover="true">…</div> intercepts pointer events',
    );
    expect(classifyActionError(pwTimeout(PRE_DISPATCH_LOG), TAP).message).toBe(
      'tap did not become actionable in time: locator.click: Timeout 5000ms exceeded. element is not stable',
    );
    const compressed = new Error(
      'locator.click: Timeout 5000ms exceeded.\nCall log:\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is not enabled\n    - retrying click action\n',
    );
    expect(classifyActionError(compressed, TAP).message).toBe(
      'tap did not become actionable in time: locator.click: Timeout 5000ms exceeded. element is not enabled',
    );
  });

  it('rounds a fractional Playwright timeout up to whole milliseconds', () => {
    const scroll = new Error(
      // Playwright dims each call-log line when the terminal takes color.
      'locator.scrollIntoViewIfNeeded: Timeout 1622.4099999999999ms exceeded.\nCall log:\n'
        + '\u001b[2m  - attempting scroll into view action\u001b[22m\n'
        + '\u001b[2m    - waiting for element to be stable\u001b[22m\n'
        + '\u001b[2m      - element is not stable\u001b[22m\n',
    );
    scroll.name = 'TimeoutError';
    expect(classifyActionError(scroll, { kind: 'scrollIntoView' }).message).toBe(
      'scrollIntoView did not become actionable in time: locator.scrollIntoViewIfNeeded: Timeout 1623ms exceeded. element is not stable',
    );
  });

  it('redacts a sensitive fill value that reads like a timeout headline, whatever the rounding matches', () => {
    const secret = 'cart.total: Timeout 1.5ms exceeded';
    const raw = new Error(`locator.fill: Timeout 800ms exceeded.\nCall log:\n  - fill("${secret}")\n`);
    raw.name = 'TimeoutError';
    const error = classifyActionError(raw, { kind: 'fill', value: secret, sensitive: true });
    expect(error.message).toContain('fill("[redacted]")');
    expect(error.message).not.toContain('1.5ms');
  });

  it('leaves a fractional timeout in the call log, or in an error that only reads like a timeout, as written', () => {
    const quoted = pwTimeout(["waiting for getByText('cart.total: Timeout 1.5ms exceeded')"]);
    expect(classifyActionError(quoted, TAP).message).toBe(`tap did not become actionable in time: ${quoted.message}`);
    const thrown = new Error('elementHandle.evaluate: Timeout 1.5ms exceeded');
    expect(classifyActionError(thrown, { kind: 'blur' }).message).toBe(
      'blur did not become actionable in time: elementHandle.evaluate: Timeout 1.5ms exceeded',
    );
  });

  it('keeps a not-actionable timeout whole when its log names no blocker', () => {
    for (const log of [["waiting for getByRole('button')"], ["waiting for getByText('element is not visible')"]]) {
      const waiting = pwTimeout(log);
      expect(classifyActionError(waiting, TAP).message).toBe(`tap did not become actionable in time: ${waiting.message}`);
    }
  });

  /** A `selectOption` timeout whose call log holds these lines, as Playwright prints them. */
  const selectTimeout = (log: readonly string[], timeout = 5000): Error => {
    const error = new Error(`elementHandle.selectOption: Timeout ${timeout}ms exceeded.\nCall log:\n${log.map((line) => `  - ${line}`).join('\n')}\n`);
    error.name = 'TimeoutError';
    return error;
  };
  const select = (value: SelectOption): LocatorAction => ({ kind: 'selectOption', value });

  it('says a select has no such option when that is why selectOption timed out', () => {
    const missing = selectTimeout(['attempting select option action', 'did not find some options', 'retrying select option action']);
    for (const [value, wanted] of [
      ['Poland', 'labeled "Poland"'],
      [{ label: 'Poland' }, 'labeled "Poland"'],
      [{ value: 'pl' }, 'with value "pl"'],
      [{ index: 190 }, 'at index 190'],
    ] as const) {
      const error = classifyActionError(missing, select(value));
      expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
      expect(error.message).toBe(`selectOption found no option ${wanted}: ${missing.message}`);
    }
    // A select that was disabled while its options loaded, then enabled without the option.
    const loaded = selectTimeout(['element is not enabled', 'retrying select option action', 'did not find some options']);
    expect(classifyActionError(loaded, select('Poland')).message).toMatch(/^selectOption found no option labeled "Poland": /);
  });

  it('reports a select that became disabled after an earlier attempt found no option', () => {
    const disabled = selectTimeout([
      'did not find some options',
      'retrying select option action',
      'element is not enabled',
      'retrying select option action',
      'waiting 500ms',
    ]);
    expect(classifyActionError(disabled, select('Poland')).message).toBe(
      'selectOption did not become actionable in time: elementHandle.selectOption: Timeout 5000ms exceeded. element is not enabled',
    );
  });

  it('reports any later Playwright blocker over an earlier missing option', () => {
    for (const blocker of ['option being selected is not enabled', 'element is inert']) {
      const later = selectTimeout(['did not find some options', 'retrying select option action', blocker, 'retrying select option action']);
      expect(classifyActionError(later, select('Poland')).message).toBe(
        `selectOption did not become actionable in time: elementHandle.selectOption: Timeout 5000ms exceeded. ${blocker}`,
      );
    }
  });

  it('rounds only the timeout headline when reporting a missing option', () => {
    const missing = selectTimeout(["waiting for getByText('cart.total: Timeout 1.5ms exceeded')", 'did not find some options'], 1100.25);
    expect(classifyActionError(missing, select('Poland')).message).toBe(
      `selectOption found no option labeled "Poland": ${missing.message.replace('1100.25ms', '1101ms')}`,
    );
  });

  it('keeps the old headline when a missing option is not why selectOption timed out', () => {
    const UNCHANGED = /^selectOption did not become actionable in time: /;
    // The select itself never appeared: the log says nothing about options.
    expect(classifyActionError(selectTimeout(["waiting for locator('#country')"]), select('Poland')).message).toMatch(UNCHANGED);
    // A select that never became enabled is not a missing option.
    expect(classifyActionError(selectTimeout(['element is not enabled', 'retrying select option action']), select('Poland')).message).toMatch(UNCHANGED);
    // Only a whole call-log line counts: a locator that quotes the words is not the cause.
    expect(classifyActionError(selectTimeout(['waiting for getByText("did not find some options")']), select('Poland')).message).toMatch(UNCHANGED);
    // Another action never gets the select headline.
    const tapTimeout = selectTimeout(['did not find some options']);
    expect(classifyActionError(tapTimeout, TAP).message).toMatch(/^tap did not become actionable in time: /);
  });

  it('maps a timeout whose log reached the dispatch to ACTION_MAY_HAVE_COMMITTED', () => {
    const error = classifyActionError(pwTimeout(POST_DISPATCH_LOG), TAP);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(error.message).toContain('after its input was dispatched');
  });

  it('treats a log that stopped at "performing" as uncertain: the input may be in flight', () => {
    const inFlight = POST_DISPATCH_LOG.slice(0, POST_DISPATCH_LOG.indexOf('performing click action') + 1);
    expect(classifyActionError(pwTimeout(inFlight), TAP)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('treats an action the operation deadline cut off as uncertain: Playwright never said whether the input landed', () => {
    const cut = new EngineError('OPERATION_TIMEOUT', 'tap timed out', { retryable: false });
    expect(classifyActionError(cut, TAP)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, cause: cut });
  });

  it('keeps a bare timeout without a call log a plain actionability miss', () => {
    const error = new Error('Timeout 5000ms exceeded');
    error.name = 'TimeoutError';
    expect(classifyActionError(error, { kind: 'press', key: 'Enter' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('never echoes a sensitive fill value, in the message or through the cause', () => {
    const secret = 'hunter2-plaintext';
    const raw = new Error(`locator.fill("${secret}"): Element is not an <input>, <textarea> or [contenteditable] element`);
    const error = classifyActionError(raw, { kind: 'fill', value: secret, sensitive: true });
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain('[redacted]');
    expect(error.cause).toBeUndefined();
  });

  it('keeps the raw cause for an ordinary fill', () => {
    const raw = new Error('Element is not an <input>');
    const error = classifyActionError(raw, { kind: 'fill', value: 'gamma', sensitive: false });
    expect(error.cause).toBe(raw);
  });
});

/** A locator stub recording the hover and drag calls; the swipe path also needs a box, a page, and whether the node is under the pointer's aim. */
function stubLocator(box = { x: 10, y: 20, width: 200, height: 100 }, aim: 'pointer' | 'centre' | 'blocked' = 'blocked') {
  const wheel = vi.fn(async (_x: number, _y: number) => undefined);
  const frame = vi.fn(async () => undefined);
  const move = vi.fn(async (_x: number, _y: number) => undefined);
  const locator = {
    hover: vi.fn(async () => undefined),
    dragTo: vi.fn(async () => undefined),
    boundingBox: vi.fn(async () => box),
    evaluate: vi.fn(async () => (aim === 'blocked' ? { aim } : { aim, box })),
    page: () => ({ viewportSize: () => ({ width: 1280, height: 720 }), mouse: { wheel, move }, evaluate: frame }),
  };
  const target: ActionTarget = { kind: 'locator', locator: locator as unknown as PwLocator };
  return { locator, target, wheel, move, frame };
}

/** An upload target resolving to one element handle, recording the order of the chooser wait, the click, and the file set. */
function stubUpload(fileInput: boolean) {
  const calls: string[] = [];
  const chooser = { setFiles: vi.fn(async (_paths: Parameters<ElementHandle['setInputFiles']>[0], _options: unknown) => void calls.push('setFiles')) };
  const page = {
    waitForEvent: vi.fn((_event: string, _options: unknown): Promise<unknown> => {
      calls.push('waitForEvent');
      return Promise.resolve(chooser);
    }),
  };
  const element = {
    evaluate: vi.fn(async () => fileInput),
    setInputFiles: vi.fn(async (_paths: Parameters<ElementHandle['setInputFiles']>[0], _options: unknown) => undefined),
    click: vi.fn(async (_options: unknown) => void calls.push('click')),
    dispose: vi.fn(async () => undefined),
  };
  const locator = { elementHandle: vi.fn(async () => element), page: () => page };
  const target: ActionTarget = { kind: 'locator', locator: locator as unknown as PwLocator };
  return { element, target, page, chooser, calls };
}

describe('dispatchedInput', () => {
  /** A page closing under a click: Playwright puts the call log in `log`, not the message. */
  const closed = (log: string[]): Error => Object.assign(new Error('elementHandle.click: Target page, context or browser has been closed'), { log });

  it('reads the dispatch from the log of an error whose page closed under the action', () => {
    expect(dispatchedInput(closed(['  - attempting click action', '    - element is visible, enabled and stable', '    - performing click action']))).toBe(true);
  });

  it('is false while the log ends before the input went out', () => {
    expect(dispatchedInput(closed(['  - attempting click action', '    - waiting for element to be visible, enabled and stable']))).toBe(false);
    expect(dispatchedInput(new Error('elementHandle.click: Target page, context or browser has been closed'))).toBe(false);
  });
});

describe('dispatchLocatorAction', () => {
  const lookup = () => {
    throw new Error('no second target in these cases');
  };
  const OPERATION = { timeoutMs: 7, signal: new AbortController().signal };

  it('uploads through a file chooser it awaits before clicking a button', async () => {
    const { element, target, page, chooser, calls } = stubUpload(false);
    await dispatchLocatorAction(target, { kind: 'setInputFiles', paths: [UPLOAD] }, OPERATION, lookup);
    expect(calls).toEqual(['waitForEvent', 'click', 'setFiles']);
    expect(page.waitForEvent).toHaveBeenCalledWith('filechooser', { timeout: expect.any(Number) });
    expect(chooser.setFiles).toHaveBeenCalledWith([UPLOAD], { timeout: expect.any(Number) });
    expect(element.setInputFiles).not.toHaveBeenCalled();
    expect(element.dispose).toHaveBeenCalled();
  });

  it('shares the payload byte view with Playwright without copying or widening it', async () => {
    const { element, target } = stubUpload(true);
    const bytes = new Uint8Array([17, 0, 128, 255, 18]).subarray(1, 4);
    await dispatchLocatorAction(target, { kind: 'setInputFilePayloads', files: [
      { name: 'a.bin', mimeType: 'application/octet-stream', buffer: bytes },
    ] }, OPERATION, lookup);
    const files = element.setInputFiles.mock.calls[0]?.[0];
    expect(Array.isArray(files)).toBe(true);
    if (!Array.isArray(files)) throw new Error('expected file payload array');
    const file = files[0];
    if (file === undefined || typeof file === 'string') throw new Error('expected a file payload');
    expect(file.buffer.buffer).toBe(bytes.buffer);
    expect(file.buffer.byteOffset).toBe(bytes.byteOffset);
    expect(file.buffer.byteLength).toBe(bytes.byteLength);
    expect([...file.buffer]).toEqual([0, 128, 255]);
  });

  it('sets no files when the operation is cancelled while the chooser is pending', async () => {
    const { target, page, chooser } = stubUpload(false);
    const cancel = new AbortController();
    let openChooser: (value: unknown) => void = () => undefined;
    page.waitForEvent.mockReturnValue(new Promise((resolve) => (openChooser = resolve)));
    const upload = dispatchLocatorAction(
      target,
      { kind: 'setInputFiles', paths: [UPLOAD] },
      { timeoutMs: 1000, signal: cancel.signal },
      lookup,
    );
    await vi.waitFor(() => expect(page.waitForEvent).toHaveBeenCalled());
    cancel.abort(new Error('step cancelled'));
    openChooser(chooser);
    await expect(upload).rejects.toThrow('step cancelled');
    expect(chooser.setFiles).not.toHaveBeenCalled();
  });

  it('reports a failed click without leaving the chooser wait unhandled', async () => {
    const { element, target, page } = stubUpload(false);
    let rejectChooser: (cause: Error) => void = () => undefined;
    const pending = new Promise((_, reject) => (rejectChooser = reject));
    // A plain function: a vi.fn handles the promises it returns, which would hide an unhandled rejection.
    Object.assign(page, { waitForEvent: () => pending });
    element.click.mockRejectedValue(new Error('element is not enabled'));
    await expect(
      dispatchLocatorAction(target, { kind: 'setInputFiles', paths: [UPLOAD] }, OPERATION, lookup),
    ).rejects.toThrow('element is not enabled');
    rejectChooser(Object.assign(new Error('Timeout 7ms exceeded'), { name: 'TimeoutError' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('scrolls a node with a wheel gesture sized by its own box: the agent node scroll', async () => {
    const { locator, target, wheel, frame } = stubLocator({ x: 0, y: 0, width: 400, height: 300 });
    await dispatchLocatorAction(target, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OPERATION, lookup);
    expect(locator.hover).toHaveBeenCalledWith({ timeout: 7 });
    expect(wheel).toHaveBeenCalledWith(0, 150);
    expect(frame.mock.invocationCallOrder[0]).toBeGreaterThan(wheel.mock.invocationCallOrder[0]!);

    await dispatchLocatorAction(target, { kind: 'swipe', direction: 'left', distance: 0.8, durationMs: 150 }, OPERATION, lookup);
    expect(wheel).toHaveBeenLastCalledWith(-320, 0);
  });

  it('wheels a node hit at its centre there, at the box the hit test read, without hovering it first', async () => {
    const { locator, target, wheel, move } = stubLocator({ x: 0, y: 0, width: 400, height: 300 }, 'centre');
    await dispatchLocatorAction(target, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OPERATION, lookup);
    expect(locator.hover).not.toHaveBeenCalled();
    expect(locator.boundingBox).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledWith(200, 150);
    expect(move.mock.invocationCallOrder[0]).toBeLessThan(wheel.mock.invocationCallOrder[0]!);
    expect(wheel).toHaveBeenCalledWith(0, 150);
  });

  it('wheels a node the pointer already hovers without moving the pointer', async () => {
    const { locator, target, wheel, move } = stubLocator({ x: 0, y: 0, width: 400, height: 300 }, 'pointer');
    await dispatchLocatorAction(target, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OPERATION, lookup);
    expect(locator.hover).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(wheel).toHaveBeenCalledWith(0, 150);
  });

  it('reports a node without a box as NOT_ACTIONABLE on swipe', async () => {
    const { locator, target } = stubLocator();
    locator.boundingBox.mockResolvedValueOnce(null as never);
    await expect(
      dispatchLocatorAction(target, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 400 }, OPERATION, lookup),
    ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('uses Playwright drag when both sides are locators', async () => {
    const source = stubLocator();
    const destination = stubLocator();
    await dispatchLocatorAction(
      source.target,
      { kind: 'dragTo', target: { id: 'n2', revision: 'r' } },
      OPERATION,
      () => Promise.resolve(destination.target),
    );
    expect(source.locator.dragTo).toHaveBeenCalledWith(destination.target.locator, { timeout: 7 });
  });

  it('starts no drag when the second side resolves after the operation ended', async () => {
    const source = stubLocator();
    const destination = stubLocator();
    const controller = new AbortController();
    await expect(
      dispatchLocatorAction(
        source.target,
        { kind: 'dragTo', target: { id: 'n2', revision: 'r' } },
        { timeoutMs: 7, signal: controller.signal },
        async () => {
          controller.abort(new EngineError('OPERATION_TIMEOUT', 'drag timed out', { retryable: false }));
          return destination.target;
        },
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(source.locator.dragTo).not.toHaveBeenCalled();
  });
});

describe('dispatchPointerAction', () => {
  /** A page stub whose mouse records every call in order. */
  function stubPage() {
    const calls: string[] = [];
    const mouse = {
      move: async (x: number, y: number) => {
        calls.push(`move ${x},${y}`);
      },
      down: async () => { calls.push('down'); },
      up: async () => { calls.push('up'); },
      click: async (x: number, y: number) => { calls.push(`click ${x},${y}`); },
      wheel: async (dx: number, dy: number) => { calls.push(`wheel ${dx},${dy}`); },
    };
    // Reading the container size passes an argument and returns the viewport size here. The frame wait doesn't pass one.
    const evaluate = async (_fn: unknown, along?: { direction: ScrollDirection }) => {
      if (along !== undefined) return along.direction === 'up' || along.direction === 'down' ? 600 : 800;
      calls.push('frame');
    };
    const page = { mouse, evaluate, viewportSize: () => ({ width: 800, height: 600 }) } as unknown as Page;
    return { page, calls };
  }

  it('rounds a fractional point to the nearest CSS pixel: the browser would truncate it a pixel early', async () => {
    const { page, calls } = stubPage();
    await dispatchPointerAction(page, { x: 332, y: 158.875 }, { kind: 'tap' });
    await dispatchPointerAction(page, { x: 10.4, y: 20.5 }, { kind: 'swipeTo', target: { x: 110.6, y: 20.5 } });
    expect(calls).toEqual(['click 332,159', 'move 10,21', 'down', 'move 61,21', 'move 111,21', 'up']);
  });

  it('swipes along a path as a pointer drag: down at the point, through the midpoint, up at the end', async () => {
    const { page, calls } = stubPage();
    await dispatchPointerAction(page, { x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 110, y: 20 } });
    expect(calls).toEqual(['move 10,20', 'down', 'move 60,20', 'move 110,20', 'up']);
  });

  it('swipes along a path with duration as a multi-step drag paced over time', async () => {
    vi.useFakeTimers();
    try {
      const { page, calls } = stubPage();
      const promise = dispatchPointerAction(page, { x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 70, y: 20 }, durationMs: 48 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(['move 10,20', 'down']);
      await vi.advanceTimersByTimeAsync(16);
      expect(calls).toEqual(['move 10,20', 'down', 'move 30,20']);
      await vi.advanceTimersByTimeAsync(16);
      expect(calls).toEqual(['move 10,20', 'down', 'move 30,20', 'move 50,20']);
      await vi.advanceTimersByTimeAsync(16);
      expect(calls).toEqual(['move 10,20', 'down', 'move 30,20', 'move 50,20', 'move 70,20', 'up']);
      await promise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops dispatching moves when aborted and releases the mouse', async () => {
    vi.useFakeTimers();
    try {
      const { page, calls } = stubPage();
      const controller = new AbortController();
      const promise = dispatchPointerAction(
        page,
        { x: 10, y: 20 },
        { kind: 'swipeTo', target: { x: 70, y: 20 }, durationMs: 48 },
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(16);
      expect(calls).toEqual(['move 10,20', 'down', 'move 30,20']);
      controller.abort();
      await expect(promise).rejects.toThrow();
      expect(calls).toEqual(['move 10,20', 'down', 'move 30,20', 'up']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('swipes in a direction as a wheel gesture over the point, sized by the container under it', async () => {
    const { page, calls } = stubPage();
    await dispatchPointerAction(page, { x: 10, y: 20 }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 });
    expect(calls).toEqual(['move 10,20', 'wheel 0,300', 'frame']);
  });

  it('sends no wheel for a swipe aborted while the container size is read', async () => {
    const { page, calls } = stubPage();
    const controller = new AbortController();
    (page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> }).evaluate = async () => {
      controller.abort();
      return 600;
    };
    await expect(
      dispatchPointerAction(page, { x: 10, y: 20 }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, controller.signal),
    ).rejects.toThrow();
    expect(calls).toEqual(['move 10,20']);
  });

  it('resolves a swipe only once the frame after the wheel rendered', async () => {
    const { page } = stubPage();
    let render!: () => void;
    (page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> }).evaluate = (_fn, arg) =>
      arg === undefined ? new Promise((resolve) => (render = () => resolve(undefined))) : Promise.resolve(600);
    let done = false;
    const swipe = dispatchPointerAction(page, { x: 10, y: 20 }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }).then(() => (done = true));
    await vi.waitFor(() => expect(render).toBeDefined());
    expect(done).toBe(false);
    render();
    await swipe;
    expect(done).toBe(true);
  });
});
