import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import {
  defineEngine,
  LOCATOR_ACTION_KINDS,
  parseKey,
  type Engine,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineRuntime,
  type LocatorAction,
  type LocatorExpression,
  type ObservationPixels,
  type SemanticNode,
} from '@e2e-dev/core/lib/engine/index';
import { isEngine } from '@e2e-dev/core/lib/engine/results';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { PNG_1X1, snapshot, TINY_PIXELS } from '../helpers/snapshot.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { idleStart, startWith, stubEngine } from '../helpers/fake-engine.ts';

const OP: EngineCall = {
  signal: new AbortController().signal,
  timeoutMs: 1_000,
  origin: 'test',
};

const node = (id: string, name: string): SemanticNode => ({
  ref: { id, revision: '' },
  role: 'button',
  name,
});

/** The engine body these tests declare. */
type ToyEngine = Engine<undefined, string, object>;

/** What a toy handle declares beside its `dispose`. */
type ToyHandle = Omit<EngineSessionHandle, 'dispose'>;

/** An expression for `locate`; the toy engines ignore it. */
const ROWS: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'row', exact: true } } };

/** An engine that starts a worker whose handles declare nothing. */
function bareEngine(extra: Partial<ToyEngine> = {}): ToyEngine {
  return { name: 'toy', version: '1.0.0', platform: 'toy', start: idleStart, ...extra };
}

/** A handle that observes two buttons, with `extra` beside it. */
function observingHandle(extra: ToyHandle = {}): ToyHandle {
  return { observe: async () => snapshot([node('n1', 'Save'), node('n2', 'Cancel')]), ...extra };
}

/** A session over a handle with `members`, its worker started for it alone. */
function sessionOver(members: ToyHandle, engine: Partial<ToyEngine> = {}) {
  return openEngineSession(defineEngine(bareEngine({ start: startWith(members), ...engine })), { targetName: 'toy-target' });
}

describe('defineEngine', () => {
  it('returns the engine unchanged and isEngine checks its structural shape', () => {
    const spec = bareEngine();
    const engine = defineEngine(spec);
    expect(engine).toBe(spec);
    expect(isEngine(engine)).toBe(true);
    expect(isEngine(null)).toBe(false);
    expect(isEngine('web')).toBe(false);
    expect(isEngine(() => spec)).toBe(false);
    expect(isEngine({ name: 'toy', version: '1.0.0' })).toBe(false);
    expect(isEngine({ ...spec, version: '' })).toBe(false);
    expect(isEngine({ ...spec, start: 'yes' })).toBe(false);
  });

  it('opens handles that declare only dispose when the engine has no start hook', async () => {
    const session = await openEngineSession(defineEngine({ name: 'empty', version: '1.0.0', platform: 'none' }));
    await expect(session.observe(OP)).rejects.toThrow(/observation/);
  });

  it('accepts class instances for the engine and its handles: prototype methods keep their this', async () => {
    class ToyHandleBody implements EngineSessionHandle {
      /** Own state: a class body may carry fields a literal may not. */
      observed = 0;
      readonly actions = { kinds: ['tap'] } as const;
      async observe(): Promise<EngineSnapshot> {
        this.observed += 1;
        return snapshot([]);
      }
      async perform(): Promise<void> {
        this.observed += 10;
      }
      async navigate(): Promise<void> {
        this.observed += 100;
      }
      async dispose(): Promise<void> {}
    }
    const body = new ToyHandleBody();
    class Toy implements ToyEngine {
      readonly name = 'class-toy';
      readonly version = '2.0.0';
      readonly platform = 'toy';
      started = 0;
      async start(): Promise<EngineRuntime> {
        this.started += 1;
        return { launch: async () => body, dispose: async () => undefined };
      }
    }
    const toy = new Toy();
    const engine = defineEngine(toy);
    const session = await openEngineSession(engine);
    expect(toy.started).toBe(1);
    expect(session.actions).toEqual(new Set(['tap']));
    await session.observe(OP);
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'tap' }, OP);
    await session.app.navigate('https://example.test/', OP);
    expect(body.observed).toBe(111);
  });
});

describe('parseKey', () => {
  it('rejects non-printable single code points: control, format, surrogate, separators', () => {
    for (const key of ['\n', '\u0000', '\u200b', '\ud800', '\u2028', '\u007f', 'Shift+\t']) {
      expect(parseKey(key)).toBeUndefined();
    }
    expect(parseKey('\u00e9')).toEqual({ modifiers: [], key: { kind: 'char', char: '\u00e9' } });
  });
  it('parses named keys, single characters, and modifier chords', () => {
    expect(parseKey('Enter')).toEqual({ modifiers: [], key: { kind: 'named', name: 'Enter' } });
    expect(parseKey('a')).toEqual({ modifiers: [], key: { kind: 'char', char: 'a' } });
    expect(parseKey('$')).toEqual({ modifiers: [], key: { kind: 'char', char: '$' } });
    expect(parseKey('Control+a')).toEqual({ modifiers: ['Control'], key: { kind: 'char', char: 'a' } });
    expect(parseKey('Shift+Tab')).toEqual({ modifiers: ['Shift'], key: { kind: 'named', name: 'Tab' } });
    expect(parseKey('ControlOrMeta+Shift+ArrowLeft')).toEqual({
      modifiers: ['ControlOrMeta', 'Shift'],
      key: { kind: 'named', name: 'ArrowLeft' },
    });
  });

  it('treats a trailing + as the plus character', () => {
    expect(parseKey('+')).toEqual({ modifiers: [], key: { kind: 'char', char: '+' } });
    expect(parseKey('Shift++')).toEqual({ modifiers: ['Shift'], key: { kind: 'char', char: '+' } });
  });

  it('rejects unknown names, misspelt or repeated modifiers, bare modifiers, and several characters', () => {
    for (const key of ['', 'Ctrl+a', 'Enter+Shift', 'Shift', 'Shift+Shift+a', 'ab', 'enter', 'Shift+', 'Control+Shift']) {
      expect(parseKey(key), key).toBeUndefined();
    }
  });
});

describe('createHandleSession', () => {
  it('mints revisions and stamps them onto every ref', async () => {
    const session = await sessionOver(observingHandle());
    const first = await session.observe(OP);
    const second = await session.observe(OP);
    expect(first.revision).not.toBe(second.revision);
    assert(second.kind === 'semantic');
    expect(second.tree.children?.[0]?.ref.revision).toBe(second.revision);
    expect(second.redaction).toEqual({ secureNodeCount: 0, maskedRegionCount: 0 });
  });

  it('routes every node action through perform and fails loud on undeclared members', async () => {
    const calls: string[] = [];
    const session = await sessionOver(observingHandle({
          actions: { kinds: LOCATOR_ACTION_KINDS },
          perform: async (ref, action) => void calls.push(`${action.kind}:${ref.id}`),
        }));
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'tap' }, OP);
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'press', key: 'Enter' }, OP);
    expect(calls).toEqual(['tap:n1', 'press:n1']);
    expect(session.actions).toEqual(new Set(LOCATOR_ACTION_KINDS));
    await expect(session.locateNodes({ kind: 'query' } as never, OP)).rejects.toThrow(/locators/);
    expect(session.artifacts.screenshot).toBeUndefined();
    await expect(session.app.navigate('https://example.test/', OP)).rejects.toThrow(/navigation/);
  });

  it('refuses an undeclared action kind before it reaches the engine', async () => {
    const calls: string[] = [];
    const session = await sessionOver(observingHandle({
          actions: { kinds: ['tap'] },
          perform: async (ref, action) => void calls.push(`${action.kind}:${ref.id}`),
        }));
    expect(session.actions).toEqual(new Set(['tap']));
    await expect(session.perform({ id: 'n1', revision: 'b1' }, { kind: 'check' }, OP)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringMatching(/no engine capability for the "check" action: the handle engine toy opened does not implement it/),
    });
    await expect(session.swipe({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OP)).rejects.toThrow(/no engine capability for swipe gestures/);
    expect(calls).toEqual([]);
  });

  it('routes a point action through performAt only for a declared pointer kind', async () => {
    const performed: string[] = [];
    const session = await sessionOver(observingHandle({
          performAt: async (point, action) => void performed.push(`${action.kind}@${point.x},${point.y}`),
          pointerActions: { kinds: ['tap', 'longPress'] },
        }));
    await session.performAt({ x: 3, y: 4 }, { kind: 'tap' }, OP);
    await session.performAt({ x: 5, y: 6 }, { kind: 'longPress', durationMs: 800 }, OP);
    await expect(session.performAt({ x: 1, y: 1 }, { kind: 'secondaryTap' }, OP)).rejects.toThrow(
      /the "secondaryTap" action at a point/,
    );
    expect(performed).toEqual(['tap@3,4', 'longPress@5,6']);
    const none = await sessionOver(observingHandle());
    await expect(none.performAt({ x: 1, y: 1 }, { kind: 'tap' }, OP)).rejects.toThrow(/point/);
  });

  it('swipes the viewport as perform(root, swipe), observing first when nothing named the root yet', async () => {
    const performed: { id: string; revision: string; action: LocatorAction }[] = [];
    let observes = 0;
    const session = await sessionOver(observingHandle({
          observe: async () => {
            observes += 1;
            return { root: { ref: { id: 'screen', revision: '' }, role: 'root', children: [node('n1', 'Save')] }, viewport: { width: 10, height: 10 } };
          },
          actions: { kinds: ['swipe'] },
          perform: async (ref, action) =>
            void performed.push({ id: ref.id, revision: ref.revision, action }),
        }));
    await session.swipe({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OP);
    expect(observes).toBe(1);
    expect(performed).toEqual([{ id: 'screen', revision: 'b1', action: { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } }]);
    // A later observation names the root again; the swipe reuses it without observing.
    await session.observe(OP);
    await session.swipe({ kind: 'swipe', direction: 'left', distance: 0.65, durationMs: 150 }, OP);
    expect(observes).toBe(2);
    expect(performed[1]).toEqual({ id: 'screen', revision: 'b2', action: { kind: 'swipe', direction: 'left', distance: 0.65, durationMs: 150 } });
  });

  it('gives a swipe on a root it already knows the whole budget, however the clock moves', async () => {
    const budgets: number[] = [];
    const session = await sessionOver(observingHandle({ actions: { kinds: ['swipe'] }, perform: async (_ref, _action, call) => void budgets.push(call.timeoutMs) }));
    await session.observe(OP);
    // No observation runs, so no time comes out of the budget: each clock read is a second later.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
    try {
      await session.swipe({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, OP);
    } finally {
      clock.mockRestore();
    }
    expect(budgets).toEqual([OP.timeoutMs]);
  });

  it('gives the call after a read only what the read left of one budget: the focus or close of a tab', async () => {
    const budgets: [string, number][] = [];
    const tabs = [{ id: 's1', title: 'One' }, { id: 's2', title: 'Two' }] as const;
    // Each clock read is 100 ms later, so every call after the first starts with less of the step's budget.
    let now = Date.now();
    const session = await sessionOver(observingHandle({
        screens: {
          list: async (call) => (budgets.push(['list', call.timeoutMs]), { screens: tabs }),
          focus: async (_target, call) => void budgets.push(['focus', call.timeoutMs]),
          close: async (_target, call) => void budgets.push(['close', call.timeoutMs]),
        },
      }));
    budgets.length = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 100));
    try {
      await session.app.switchTab(1, OP);
      await session.app.closeTab(1, OP);
    } finally {
      clock.mockRestore();
    }
    // A listing that opens a step has the whole budget; what follows it, a close's wait for its turn included, has only what the step left.
    expect(budgets.map(([method, timeoutMs]) => [method, timeoutMs < OP.timeoutMs])).toEqual([
      ['list', false],
      ['focus', true],
      ['list', true],
      ['close', true],
    ]);
  });

  it('closes tabs one at a time, so two closes at once leave one tab open', async () => {
    const open = [{ id: 's1', title: 'One' }, { id: 's2', title: 'Two' }];
    const closed: string[] = [];
    const session = await sessionOver(observingHandle({
        screens: {
          list: async () => ({ screens: open.filter((screen) => !closed.includes(screen.id)) }),
          focus: async () => undefined,
          close: async ({ id }) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            closed.push(id);
          },
        },
      }));
    const closes = await Promise.allSettled([session.app.closeTab(1, OP), session.app.closeTab(0, OP)]);
    expect(closes.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((closes[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'ACTION_FAILED', message: 'the last open tab cannot be closed' });
    expect(closed).toEqual(['s2']);
  });

  it.each([
    ['its signal aborts', () => {
      const controller = new AbortController();
      return { operation: { ...OP, signal: controller.signal }, cancel: () => controller.abort(), code: 'CANCELLED' };
    }],
    ['its budget runs out', () => ({ operation: { ...OP, timeoutMs: 20 }, cancel: () => undefined, code: 'OPERATION_TIMEOUT' })],
  ])('drops a queued tab close once %s, and the close ahead of it still runs alone', async (_, queued) => {
    const open = ['s1', 's2', 's3'].map((id) => ({ id, title: id }));
    const calls: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const session = await sessionOver(observingHandle({
        screens: {
          list: async () => (calls.push('list'), { screens: open }),
          focus: async () => undefined,
          close: async ({ id }) => {
            calls.push(`close ${id}`);
            await held;
          },
        },
      }));
    const first = session.app.closeTab(2, OP);
    await vi.waitFor(() => expect(calls).toEqual(['list', 'close s3']));
    const { operation, cancel, code } = queued();
    const second = session.app.closeTab(1, operation);
    cancel();
    await expect(second).rejects.toMatchObject({ code });
    // A third close waits for the first, not for the second that gave up.
    const third = session.app.closeTab(1, OP);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual(['list', 'close s3']);
    release();
    await first;
    await third;
    expect(calls).toEqual(['list', 'close s3', 'list', 'close s2']);
  });

  it('takes the tabs of an observation from the screens its snapshot reports, two or more, and never lists the screens', async () => {
    let listed = 0;
    let screens: EngineSnapshot['screens'] = { count: 3, active: 2 };
    const session = await sessionOver(observingHandle({
      observe: async () => snapshot([node('n1', 'Save')], screens === undefined ? {} : { screens }),
      screens: { list: async () => (listed += 1, { screens: [] }), focus: async () => undefined, close: async () => undefined },
    }));
    expect((await session.observe(OP)).tabs).toEqual({ count: 3, active: 2 });
    for (const omitted of [undefined, { count: 1, active: 0 }, { count: 0, active: 0 }]) {
      screens = omitted;
      expect((await session.observe(OP)).tabs).toBeUndefined();
    }
    for (const malformed of [{ count: 2, active: 2 }, { count: 2, active: -1 }, { count: 2, active: 0.5 }, { count: 2.5, active: 0 }, { count: Number.NaN, active: 0 }, { count: 2, active: Number.NaN }]) {
      screens = malformed;
      expect((await session.observe(OP)).tabs).toBeUndefined();
    }
    // A JavaScript engine can send null, which the type does not allow.
    screens = null as unknown as EngineSnapshot['screens'];
    expect((await session.observe(OP)).tabs).toBeUndefined();
    expect(listed).toBe(0);
  });

  it('carries the engine location and viewport onto the observation', async () => {
    const session = await sessionOver(observingHandle({ observe: async () => snapshot([], { location: 'app://device/Home' }) }));
    const observation = await session.observe(OP);
    expect(observation.location).toBe('app://device/Home');
    expect(observation.viewport).toEqual({ width: 1280, height: 720 });
  });

  it('derives the grammar verbs from the declared action kinds and hooks', async () => {
    const verbs = async (extra: ToyHandle) =>
      [...(await sessionOver(observingHandle(extra))).verbs].toSorted();
    const perform = async () => undefined;
    const performAt = async () => undefined;
    const kinds = (...actions: Parameters<typeof LOCATOR_ACTION_KINDS.includes>[0][]) => ({ actions: { kinds: actions }, perform });
    expect(await verbs({})).toEqual([]);
    expect(await verbs({ actions: { kinds: LOCATOR_ACTION_KINDS }, perform })).toEqual([
      'check',
      'doubleTap',
      'drag',
      'hover',
      'longPress',
      'press',
      'scroll',
      'scrollTo',
      'scrollUntil',
      'secondaryTap',
      'select',
      'tap',
      'type',
      'typeSecret',
      'upload',
    ]);
    expect(await verbs(kinds('tap'))).toEqual(['tap']);
    expect(await verbs(kinds('doubleTap', 'longPress', 'secondaryTap'))).toEqual(['doubleTap', 'longPress', 'secondaryTap']);
    expect(await verbs(kinds('fill'))).toEqual(['type', 'typeSecret']);
    expect(await verbs(kinds('press'))).toEqual(['press']);
    expect(await verbs(kinds('selectOption'))).toEqual(['select']);
    expect(await verbs(kinds('swipe'))).toEqual(['scroll', 'scrollUntil']);
    expect(await verbs(kinds('hover', 'dragTo', 'scrollIntoView', 'setInputFiles'))).toEqual(['drag', 'hover', 'scrollTo', 'upload']);
    // `check` sets a state, so it needs both directions; `clear` and `focus` unlock nothing for the agent.
    expect(await verbs(kinds('check', 'uncheck'))).toEqual(['check']);
    expect(await verbs(kinds('check', 'clear', 'focus'))).toEqual([]);
    // The point verbs need their own pointer kind; other pointer kinds alone offer nothing.
    expect(await verbs({ performAt, pointerActions: { kinds: ['tap', 'hover'] } })).toEqual(['hoverAt', 'tapAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['hover'] } })).toEqual(['hoverAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['dragTo'] } })).toEqual(['dragAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['swipeTo'] } })).toEqual(['swipeAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['longPress', 'doubleTap'] } })).toEqual([]);
    const keyboard = { type: async () => undefined, press: async () => undefined };
    expect(await verbs({ keyboard })).toEqual(['pressKey', 'typeText']);
    expect(await verbs({ keyboard: { ...keyboard, dismiss: async () => undefined } })).toEqual(['dismissKeyboard', 'pressKey', 'typeText']);
    expect(await verbs({ navigate: async () => undefined })).toEqual(['navigate']);
    expect(await verbs({ back: async () => undefined, openApp: async () => undefined })).toEqual(['back']);
    expect(await verbs({ openApp: async () => undefined, reset: async () => undefined })).toEqual([]);
    expect(await verbs({ resize: async () => undefined })).toEqual(['resize']);
    expect(await verbs({ screens: { list: async () => ({ screens: [] }), focus: async () => undefined, close: async () => undefined } })).toEqual(['closeTab', 'switchTab']);
  });

  it('rejects a superseded located ref but lets observation refs through to the engine', async () => {
    const performed: string[] = [];
    const session = await sessionOver(observingHandle({
          locate: async () => [node('n1', 'Save')],
          actions: { kinds: ['tap'] },
          perform: async (ref) => void performed.push(ref.revision),
        }));
    const [first] = await session.locateNodes(ROWS, OP);
    await session.locateNodes(ROWS, OP);
    await expect(session.perform(first!.ref, { kind: 'tap' }, OP)).rejects.toMatchObject({ code: 'NODE_STALE' });
    // The same id from an observation is the engine's to check, not the adapter's.
    const observed = await session.observe(OP);
    await session.perform({ id: 'n1', revision: observed.revision }, { kind: 'tap' }, OP);
    expect(performed).toEqual([observed.revision]);
  });

  it('returns each match once and keeps the original tree for observations', async () => {
    const child = node('child', 'Save');
    const parent = { ...node('parent', 'Form'), children: [child] };
    const session = await sessionOver({ locate: async () => [parent, child], observe: async () => snapshot([parent]) });
    const matches = await session.locateNodes(ROWS, OP);
    expect(matches.map((match) => match.name)).toEqual(['Form', 'Save']);
    expect(matches[0]).not.toHaveProperty('children');
    const observed = await session.observe(OP);
    assert(observed.kind === 'semantic');
    expect(observed.tree.children?.[0]?.ref).toEqual({ id: 'child', revision: observed.revision });
    expect(child.ref.revision).toBe('');
  });

  it('guards even the first match when a single lookup exceeds the revision bound', async () => {
    const nodes = Array.from({ length: 2100 }, (_, i) => node(`a${i}`, `Row ${i}`));
    const session = await sessionOver(observingHandle({
      locate: async () => nodes,
      actions: { kinds: ['tap'] },
      perform: async () => undefined,
    }));
    const [first] = await session.locateNodes(ROWS, OP);
    const matches = await session.locateNodes(ROWS, OP);
    expect(matches.map((match) => match.name)).toEqual(nodes.map((match) => match.name));
    await expect(session.perform(first!.ref, { kind: 'tap' }, OP)).rejects.toMatchObject({ code: 'NODE_STALE' });
    await session.perform(matches[0]!.ref, { kind: 'tap' }, OP);
  });

  it('disposes the handle exactly once on close, under the close call\'s signal', async () => {
    const disposals: EngineDisposeOptions[] = [];
    const handle: EngineSessionHandle = { ...observingHandle(), dispose: async (options) => void disposals.push(options) };
    const session = await openEngineSession(defineEngine(bareEngine({ start: async () => ({ launch: async () => handle, dispose: async () => undefined }) })));
    await session.close({ ...OP, timeoutMs: 7_000 });
    await session.close({ ...OP, timeoutMs: 7_000 });
    expect(disposals).toHaveLength(1);
    expect(disposals[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(disposals[0]!.signal.aborted).toBe(false);
  });

  it('reports missing observation as an unsupported capability', async () => {
    const session = await sessionOver({}, { name: 'bare', platform: 'bare' });
    await expect(session.observe(OP)).rejects.toThrow(/no engine capability for observation/);
    expect(session.verbs.size).toBe(0);
  });
});

describe("a handle's facts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('give up on a handle whose info() ignores its budget, and the open still succeeds', async () => {
    const budget = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === 5000 ? budget.signal : new AbortController().signal));
    const opening = sessionOver({ info: () => new Promise<never>(() => undefined) });
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(5000));
    budget.abort();
    const session = await opening;
    expect(session.environment.read((text) => text)).toBeUndefined();
    await session.close(OP);
  });

  it('are read again as the attempt settles, so what exists only once the page opened reaches the trace', async () => {
    let page = false;
    const session = await sessionOver({ info: async () => ({ browser: 'chromium 159', ...(page ? { 'user agent': 'Mozilla/5.0' } : {}) }) });
    expect(session.environment.read((text) => text)).toEqual({ browser: 'chromium 159' });
    page = true;
    await session.settle(OP);
    expect(session.environment.read((text) => text)).toEqual({ browser: 'chromium 159', 'user agent': 'Mozilla/5.0' });
    await session.close(OP);
  });
});

describe('createHandleSession pixels-only observation', () => {
  it('requires explicit fallback permission and discards stale semantic content', async () => {
    let raw: EngineSnapshot = {
      root: { ref: { id: 'root', revision: '' } },
      viewport: { width: 2, height: 2 },
      treeUnavailable: true,
      pixels: TINY_PIXELS,
    };
    const received: unknown[] = [];
    const session = await sessionOver(observingHandle({ observe: async (options) => { received.push(options); return raw; } }));
    await expect(session.observe(OP)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const captured = await session.observe(OP, { pixelFallback: true });
    expect(received.at(-1)).toEqual({ pixelFallback: true });
    expect(captured.kind).toBe('pixels');
    expect(captured).not.toHaveProperty('tree');
    expect(captured.root.revision).toBe(captured.revision);
    raw = { ...raw, root: { ...raw.root, children: [node('stale', 'Old control')] } };
    await expect(session.observe(OP, { pixelFallback: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    raw = { root: raw.root, viewport: raw.viewport, treeUnavailable: true };
    await expect(session.observe(OP, { pixelFallback: true })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('accepts a snapshot with no nodes and pixels: a vision-only body is observable', async () => {
    const pixels = TINY_PIXELS;
    const session = await sessionOver({ observe: async () => snapshot([], { pixels, maskedRegionCount: 0 }) }, { name: 'vision', platform: 'fake' });
    const observation = await session.observe(OP, { pixels: true });
    assert(observation.kind === 'semantic');
    expect(observation.tree.role).toBe('root');
    expect(observation.tree.children ?? []).toHaveLength(0);
    expect(observation.pixels).toEqual({ ...pixels, width: 1, height: 1 });
    expect(observation.redaction).toEqual({ secureNodeCount: 0, maskedRegionCount: 0 });
  });

  it('reads the screenshot size off the PNG and resolves its scale, and fails on bytes that are not a PNG', async () => {
    let viewport = { width: 4, height: 2 };
    let pixels: ObservationPixels = { data: PNG_1X1, mediaType: 'image/png' };
    const session = await sessionOver(observingHandle({ observe: async () => ({ root: { ref: { id: 'root', revision: '' } }, viewport, pixels, maskedRegionCount: 0 }) }));
    const look = async () => {
      const observation = await session.observe(OP, { pixels: true });
      assert(observation.kind === 'semantic');
      return observation.pixels;
    };
    // Measured against the viewport by default, against the logical width the engine names, or the engine's own ratio.
    expect(await look()).toEqual({ data: PNG_1X1, mediaType: 'image/png', width: 1, height: 1, scale: 0.25 });
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: 2, scroll: { x: 0, y: 5 } };
    expect(await look()).toEqual({ data: PNG_1X1, mediaType: 'image/png', width: 1, height: 1, scale: 0.5, scroll: { x: 0, y: 5 } });
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: 2, scale: 3 };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 3 });
    // Non-finite or non-positive candidates fall through to the next valid one, or to 1.
    pixels = { data: PNG_1X1, mediaType: 'image/png', scale: Number.POSITIVE_INFINITY, logicalWidth: 2 };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 0.5 });
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: Number.POSITIVE_INFINITY };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 0.25 });
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: 0 };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 0.25 });
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: Number.MIN_VALUE };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 0.25 });
    viewport = { width: 0, height: 0 };
    pixels = { data: PNG_1X1, mediaType: 'image/png', logicalWidth: Number.NaN };
    expect(await look()).toMatchObject({ width: 1, height: 1, scale: 1 });
    pixels = { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' };
    await expect(session.observe(OP, { pixels: true })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('not a PNG') });
  });

  it('keeps pixels only when the masked regions cover every secure node, and marks a screenshot it cannot keep as withheld', async () => {
    const pixels = TINY_PIXELS;
    const pin: SemanticNode = { ref: { id: 'pin', revision: '' }, role: 'textbox', name: 'PIN', states: { secure: true } };
    const label: SemanticNode = { ref: { id: 'label', revision: '' }, role: 'text', text: 'Sign in' };
    let raw = snapshot([pin, label]);
    const session = await sessionOver(observingHandle({ observe: async () => raw }));
    const look = async (next: EngineSnapshot) => {
      raw = next;
      const observation = await session.observe(OP, { pixels: true });
      assert(observation.kind === 'semantic');
      return { pixels: observation.pixels, withheld: observation.pixelsWithheld };
    };
    expect(await look(snapshot([pin, label], { pixels, maskedRegionCount: 1 }))).toEqual({ pixels: { ...pixels, width: 1, height: 1 }, withheld: undefined });
    // Sent without proof, or withheld by the engine: either way the session keeps no image (and skips PNG parsing on discarded bytes).
    expect(await look(snapshot([pin, label], { pixels }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    expect(await look(snapshot([pin, label], { pixels: { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' } }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    expect(await look(snapshot([pin, label], { maskedRegionCount: 0 }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    // No screenshot taken withholds nothing.
    expect(await look(snapshot([pin, label]))).toEqual({ pixels: undefined, withheld: undefined });
    // One the engine withheld is withheld even where the tree shows nothing to mask: a tree read in part can leave a secure field out.
    expect(await look(snapshot([label], { maskedRegionCount: 0, truncated: true }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    // A count no pixels request asked for withholds nothing either.
    raw = snapshot([pin, label], { maskedRegionCount: 0 });
    const unasked = await session.observe(OP);
    assert(unasked.kind === 'semantic');
    expect(unasked.pixelsWithheld).toBeUndefined();
  });
});

describe('engine targets in config', () => {
  const ROOT = '/tmp/e2e-engine-config';

  it('rejects an engine without a platform, or with an empty one, naming the engine', () => {
    const resolveEngine = (engine: unknown) => () =>
      resolveConfig({ targets: [{ name: 'x', engine }] } as never, { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv });
    expect(resolveEngine(bareEngine({ name: 'x', platform: ' ' }))).toThrow('target "x" engine "x": platform must be a non-empty string');
    expect(resolveEngine({ name: 'x', version: '1' })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('engine "x": platform must be a non-empty string') }),
    );
    expect(resolveEngine({ name: 'x', version: '1', platform: 'toy', start: 'nope' })).toThrow('engine "x": start must be a function');
  });

  it('resolves an engine target on any platform without an app', () => {
    const engine = defineEngine(bareEngine({ platform: 'ios' }));
    const config = resolveConfig(
      { targets: [{ name: 'ios-simulator', engine }] },
      { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
    );
    const target = config.targets[0];
    expect(target?.engine?.name).toBe('toy');
    expect(target?.platform).toBe('ios');
    expect(target).toMatchObject({ environment: 'test', needs: [] });
    expect(target).not.toHaveProperty('identity');
  });

  it('accepts agent options alongside an executor', () => {
    const executor = { name: 'custom-brain', runStep: async () => ({ status: 'passed' as const, summary: 'ok' }) };
    const config = resolveConfig(
      {
        targets: [{ name: 'ios', engine: stubEngine('ios') }],
        agents: { default: { executor, maxModelCalls: 40, context: 'device hints' } },
      },
      { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
    );
    expect(config.agent.executor?.name).toBe('custom-brain');
    expect(config.agent.maxModelCalls).toBe(40);
    expect(config.agent.context).toBe('device hints');
  });
});
