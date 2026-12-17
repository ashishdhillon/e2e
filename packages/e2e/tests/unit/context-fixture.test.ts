import path from 'node:path';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isE2EError, launch, type WindowContext as LaunchedWindowContext } from '@e2e-dev/core';
import { defineEngine, FIRST_SCREEN, type EngineExtension, type EngineStepFactory } from '@e2e-dev/core/lib/engine/index';
import type { TestWindowContext as WindowContext } from '../../src/types/context.ts';
import type { Locator, WindowScreen } from '@e2e-dev/core/lib/types';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { locatorInternals } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotContext } from '../../src/run/screenshots.ts';
import { expect as check } from '../../src/expect/index.ts';
import { parseScreenshotCall } from '../../src/expect/screenshot-call.ts';
import { ATTEMPT_TARGET, attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine, startWith, type FakeEngineBehavior, type FakeEngineHandle, type FakeHandle } from '../helpers/fake-engine.ts';
import { installFakeModel, judgment } from '../helpers/fake-model.ts';

/** The context of an attempt on a fake engine that declares `screens`, with everything a test reads back. */
async function windowed(behavior: FakeEngineBehavior = {}) {
  const fake = createFakeEngine({ screens: {}, ...behavior });
  const { fixtures, steps } = await attemptFixtures(fake.engine);
  return {
    fake,
    fixtures,
    steps,
    windows: fake.screens!,
    // Read on use: making the context is itself what some tests check.
    get context(): WindowContext {
      return fixtures.context as WindowContext;
    },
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

/** The screens the engine calls named, for the calls whose method starts with `method`. */
const screensNamed = (fake: FakeEngineHandle, method: string): (string | undefined)[] =>
  fake.operations.filter((operation) => operation.method.startsWith(method)).map((operation) => operation.screen);

const apis = (steps: { all(): readonly { api: string; status: string }[] }): string[] => steps.all().map((step) => `${step.api}:${step.status}`);

describe('the context fixture', () => {
  it('is named default, on the target, holding the same screen as the fixtures', async () => {
    const { fixtures, context } = await windowed();
    expect(context.name).toBe('default');
    expect(context.target).toBe(ATTEMPT_TARGET);
    expect(context.screen).toBe(fixtures.screen);
    expect(fixtures.context).toBe(context);
  });

  it('restores and clears storage through the test context', async () => {
    const { context, fake } = await windowed({ storage: true, navigation: true });
    const saved = await context.storage.get();
    await context.storage.set(saved);
    expect(fake.restoredStates.map(({ data }) => data)).toEqual([saved]);
    await context.storage.clear();
    expect(screensNamed(fake, 'reset')).toEqual([FIRST_SCREEN]);
  });

  it('keeps the app open when the engine cannot reset it', async () => {
    let closed = false;
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: startWith({ closeApp: async () => { closed = true; } }),
    });
    const { fixtures } = await attemptFixtures(engine);
    await expect(fixtures.context.storage.clear()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(closed).toBe(false);
  });

  it('does not treat a deep link as the URL of an unreachable browser app', async () => {
    const { context, steps } = await windowed({
      device: true, links: true,
      onNavigate: () => { throw new TestError('ACTION_FAILED', 'ECONNREFUSED on device'); },
    });
    await expect(context.screen.navigate('myapp://reset?token=SECRET#HASH')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'navigation to myapp://reset failed' });
    expect(JSON.stringify(steps.all())).not.toMatch(/SECRET|HASH|app\.url|app\.command/);
  });

  it('reads its agent on first use, not when the context is made', async () => {
    // No agent is configured: the context is made all the same, and only reading its agent fails, as the fixture does.
    const bare = await windowed();
    const refused = await failure(() => bare.fixtures.agent);
    expect(refused).toBeInstanceOf(Error);
    expect(await failure(() => bare.context.agent)).toEqual(refused);

    const model = installFakeModel(() => judgment(true, 'it is'));
    const fake = createFakeEngine({ screens: {} });
    const { fixtures } = await attemptFixtures(fake.engine, { config: { agents: { default: { model } } } });
    expect(fixtures.context.agent).toBe(fixtures.agent);
  });

  it('has no screens of its own on an engine that declares none', async () => {
    const { fixtures } = await attemptFixtures(createFakeEngine().engine);
    const { context } = fixtures;
    expect([context.name, context.target]).toEqual(['default', ATTEMPT_TARGET]);
    expect(context.screen).toBe(fixtures.screen);
    expect(Object.keys(context).filter((key) => ['screens', 'waitForScreen', 'newScreen'].includes(key))).toEqual([]);
    expect('title' in context.screen || 'activate' in context.screen).toBe(false);
  });
});

describe('context.screens', () => {
  it('lists the screens in engine order, one object per physical screen', async () => {
    const { fixtures, context, windows } = await windowed();
    const [original] = await context.screens();
    expect(original).not.toBe(fixtures.screen);
    windows.add('Receipt');
    windows.add('Help');
    const listed = await context.screens();
    expect(await Promise.all(listed.map((screen) => screen.title()))).toEqual(['Main', 'Receipt', 'Help']);
    expect(listed[0]).toBe(original);
    const again = await context.screens();
    expect(again).toHaveLength(3);
    again.forEach((screen, index) => expect(screen).toBe(listed[index]));
    expect(listed[1]).not.toBe(listed[2]);
  });

  it('keeps physical locators separate from locators that follow restarts', async () => {
    const { context } = await windowed();
    const [physical] = await context.screens();
    const button = physical!.getByRole('button');
    expect(await failure(() => button.or(context.screen.getByText('Total')))).toMatchObject({
      code: 'INVALID_LOCATOR',
    });
  });

  it('puts the primary screen first whatever order the engine lists in', async () => {
    const { fixtures, context, windows } = await windowed();
    windows.add('Receipt');
    windows.add('Help');
    // An engine that lists by window serial, where the first screen is not the lowest.
    windows.relist((open) => open.toReversed());
    const listed = await context.screens();
    expect(listed[0]).not.toBe(fixtures.screen);
    expect(await Promise.all(listed.map((screen) => screen.title()))).toEqual(['Main', 'Help', 'Receipt']);
    expect((await context.screens({ title: /Main|Help/ }))[0]).toBe(listed[0]);
  });

  it('refuses a screen the engine lists under the id that names the first screen', async () => {
    const { fake, context, windows } = await windowed();
    windows.add('Popup');
    windows.relist((open) => open.map((screen) => (screen.first ? screen : { ...screen, id: FIRST_SCREEN })));
    expect(await failure(() => context.screens())).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: `engine ${fake.engine.name} reported a screen with the id "first", which names the first screen wherever a screen id goes and is never an id; the engine must give the screen another id`,
    });
  });

  it('filters by title, a string whole and a RegExp tested, and refuses any other option', async () => {
    const { fixtures, context, windows } = await windowed();
    windows.add('Receipt');
    windows.add('Receipt 2');
    const [, receipt, second] = await context.screens();
    expect(await context.screens({ title: 'Receipt' })).toEqual([receipt]);
    expect((await context.screens({ title: 'Receipt' }))[0]).toBe(receipt);
    const matched = await context.screens({ title: /^Receipt/ });
    expect(matched).toHaveLength(2);
    expect(matched[0]).toBe(receipt);
    expect(matched[1]).toBe(second);
    // A global pattern keeps its place between tests: it must still match two screens in a row.
    expect(await context.screens({ title: /^Receipt/g })).toHaveLength(2);
    expect((await context.screens({ title: 'Main' }))[0]).not.toBe(fixtures.screen);
    expect(await context.screens({ title: 'receipt' })).toEqual([]);
    expect(await context.screens({ title: runInNewContext('/^Receipt$/') as RegExp })).toEqual([receipt]);
    expect(await failure(() => context.screens({ name: 'Receipt' } as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('name') });
    expect(await failure(() => context.screens({ title: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('filters by url, with the title when both are given, and matches no screen that has no URL', async () => {
    const { context, windows } = await windowed();
    windows.add('Receipt');
    windows.add('Receipt');
    const [, receipt, second] = await context.screens();
    expect(await context.screens({ url: /receipt/ })).toEqual([]);
    windows.relist((open) => open.map((each, index) => (index === 0 ? each : { ...each, location: `https://shop.test/receipt/${index}` })));
    expect(await context.screens({ url: 'https://shop.test/receipt/2' })).toEqual([second]);
    expect(await context.screens({ url: /\/receipt\// })).toEqual([receipt, second]);
    expect(await context.screens({ title: 'Receipt', url: /1$/ })).toEqual([receipt]);
    expect(await context.screens({ title: 'Main', url: /receipt/ })).toEqual([]);
    expect(await failure(() => context.screens({ url: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

it.each(['screens', 'isActive', 'isClosed', 'title'] as const)('redacts failures from a launched context\'s %s() read', async (method) => {
  const TOKEN = 'private-window-token';
  const fake = createFakeEngine({ screens: {} });
  await using context = await launch(fake.engine, { secrets: { TOKEN } }) as LaunchedWindowContext;
  fake.screens!.relist(() => {
    throw Object.assign(engineFailure('ENGINE_FAILURE', `cannot list ${TOKEN}`), { cause: { TOKEN } });
  });
  const error = await failure(() => method === 'screens' ? context.screens() : context.screen[method]());
  expect(isE2EError(error)).toBe(true);
  expect(error).toMatchObject({ code: 'ENGINE_FAILURE', message: 'cannot list <secret:TOKEN>' });
  expect(error).not.toHaveProperty('cause');
  expect((error as Error).stack).not.toContain(TOKEN);
});

it('keeps a stackless window read failure stackless, so no unredacted workspace path reaches the caller', async () => {
  // Every frame a stack captured here could name sits under the repository.
  const WORKSPACE = path.resolve(import.meta.dirname, '../../../..');
  const fake = createFakeEngine({ screens: {} });
  await using context = await launch(fake.engine, { secrets: { WORKSPACE } }) as LaunchedWindowContext;
  fake.screens!.relist(() => {
    const stackless = new TestError('ERROR', 'cannot list the windows');
    delete stackless.stack;
    throw stackless;
  });
  const error = await failure(() => context.screens());
  expect(error).toMatchObject({ code: 'ERROR', message: 'cannot list the windows' });
  expect((error as Error).stack).toBeUndefined();
  expect(inspect(error, { showHidden: true })).not.toContain(WORKSPACE);
});

describe('a listing the engine says to retry', () => {
  /** Fails the next `failures` listings with `error`, then answers. */
  const failing = (windows: Awaited<ReturnType<typeof windowed>>['windows'], failures: number, error: () => Error): void => {
    let left = failures;
    windows.relist((open) => {
      if (left === 0) return open;
      left -= 1;
      throw error();
    });
  };
  const stale = (): Error => engineFailure('NODE_STALE', 'a window closed while the windows were listed', true);
  const listings = (fake: FakeEngineHandle): number => fake.operations.filter((operation) => operation.method === 'screens.list').length;

  it('is asked again for screens(), a screen\'s own reads, and waitForScreen', async () => {
    const { fake, context, windows } = await windowed();
    windows.add('Popup');
    failing(windows, 2, stale);
    expect(await Promise.all((await context.screens()).map((screen) => screen.title()))).toEqual(['Main', 'Popup']);
    expect(listings(fake)).toBe(5);

    failing(windows, 1, stale);
    expect(await context.screen.title()).toBe('Main');
    failing(windows, 1, stale);
    expect(await context.screen.isClosed()).toBe(false);

    failing(windows, 1, stale);
    const opened = await context.waitForScreen(async () => {
      failing(windows, 1, stale);
      windows.add('Late');
    });
    expect(await opened.title()).toBe('Late');
  });

  it('fails with the engine\'s error once the operation\'s time is up', async () => {
    const { fake } = await windowed();
    const session = await openEngineSession(fake.engine, { targetName: ATTEMPT_TARGET });
    fake.screens!.relist(() => {
      throw stale();
    });
    const startedMs = Date.now();
    const operation = { signal: new AbortController().signal, timeoutMs: 120, origin: 'test' as const };
    expect(await failure(() => session.windows.list(operation))).toMatchObject({ code: 'NODE_STALE', message: 'a window closed while the windows were listed' });
    expect(Date.now() - startedMs).toBeLessThan(1_000);
    expect(listings(fake)).toBeGreaterThan(1);
    // Each later try is told what is left of the budget, not the whole of it.
    const budgets = fake.operations.filter((each) => each.method === 'screens.list').map((each) => each.timeoutMs);
    expect(budgets[0]).toBe(120);
    expect(budgets.slice(1).every((budget) => budget < 120)).toBe(true);
  });

  it('is not asked again for a failure the engine does not call retryable', async () => {
    const { fake, context, windows } = await windowed();
    failing(windows, 1, () => engineFailure('ENGINE_FAILURE', 'the window server went away'));
    expect(await failure(() => context.screens())).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(listings(fake)).toBe(1);
  });
});

describe('the screen a call reads', () => {
  it('is the one it names, whichever is active, and never another once that one has closed', async () => {
    const { fixtures, context, windows } = await windowed();
    windows.add('Popup');
    const [first, popup] = await context.screens();
    // The fake shows each screen's title as its button's text.
    expect(await first!.getByRole('button').textContent()).toBe('Main');
    expect(await popup!.getByRole('button').textContent()).toBe('Popup');
    await popup!.activate();
    expect(await fixtures.screen.getByRole('button').textContent()).toBe('Main');
    expect(await fixtures.screen.tree()).toContain('Main');
    expect(await popup!.tree()).toContain('Popup');
    await first!.activate();
    expect(await popup!.getByRole('button').textContent()).toBe('Popup');

    await popup!.close();
    expect(await failure(() => popup!.getByRole('button').textContent())).toMatchObject({ code: 'ACTION_FAILED' });
    expect(await failure(() => popup!.getByRole('button').tap({ timeout: 50 }))).toMatchObject({ code: 'ACTION_FAILED' });
    expect(await fixtures.screen.getByRole('button').textContent()).toBe('Main');
  });

  it('is, for the screen fixture, the next screen to open once every screen has closed', async () => {
    const { fixtures, context, windows } = await windowed();
    const first = fixtures.screen as WindowScreen;
    const [original] = await context.screens();
    windows.add('Popup');
    await first.close();
    // While another screen is open, the first one stays closed: no other takes its place.
    expect(await first.isClosed()).toBe(true);
    expect(await failure(() => first.getByRole('button').textContent())).toMatchObject({ code: 'ACTION_FAILED' });
    await (await context.screens())[0]!.close();
    expect(await context.screens()).toEqual([]);

    windows.add('Again');
    expect(await original!.isClosed()).toBe(true);
    expect((await context.screens())[0]).not.toBe(original);
    expect(await first.title()).toBe('Again');
    expect(await first.getByRole('button').textContent()).toBe('Again');
  });
});

describe('context.waitForScreen', () => {
  it('resolves with the screen that opened during the trigger, as a step', async () => {
    const { fake, fixtures, context, windows, steps } = await windowed();
    windows.add('Already open');
    const popup = await context.waitForScreen(async () => {
      windows.add('Popup');
    });
    expect(await popup.title()).toBe('Popup');
    expect(popup).not.toBe(fixtures.screen);
    expect((await context.screens())[2]).toBe(popup);
    expect(steps.all()[0]).toMatchObject({ api: 'context.waitForScreen', status: 'passed' });
    // Waiting for it made no screen the active one.
    expect(fake.operations.some((operation) => operation.method.startsWith('screens.focus'))).toBe(false);
    expect(windows.list().map((screen) => screen.focused)).toEqual([true, false, false]);
  });

  it('keeps looking after the trigger returned, for a screen that opens a little later', async () => {
    const { context, windows } = await windowed();
    const popup = await context.waitForScreen(async () => {
      setTimeout(() => windows.add('Late'), 30);
    });
    expect(await popup.title()).toBe('Late');
  });

  it('fails with ACTION_FAILED when no screen opens in time', async () => {
    const { context, steps } = await windowed();
    expect(await failure(() => context.waitForScreen(async () => undefined, { timeout: 60 }))).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('no new screen was open in time'),
    });
    expect(steps.all().at(-1)).toMatchObject({ api: 'context.waitForScreen', status: 'failed' });
  });

  it('stops at its own timeout while the screens cannot be listed, and names that as the cause', async () => {
    const { context, windows } = await windowed();
    const unreadable = engineFailure('NODE_STALE', 'the screen is locked', true);
    const startedMs = Date.now();
    const failed = await failure(() => context.waitForScreen(async () => windows.relist(() => {
      throw unreadable;
    }), { timeout: 60 }));
    expect(failed).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('no new screen was open in time'), cause: unreadable });
    expect(Date.now() - startedMs).toBeLessThan(1_000);
  });

  it('closes a screen once when close() runs twice at the same time', async () => {
    const { context, windows } = await windowed();
    windows.add('Popup');
    const popup = (await context.screens())[1]!;
    await Promise.all([popup.close(), popup.close()]);
    expect(await popup.isClosed()).toBe(true);
  });

  it('with a matcher, resolves with a screen that is open already or opens later, without activating it', async () => {
    const { fake, context, windows, steps } = await windowed();
    windows.add('Settings');
    const settings = await context.waitForScreen({ title: 'Settings' });
    expect(settings).toBe((await context.screens())[1]);
    setTimeout(() => windows.add('About'), 30);
    const about = await context.waitForScreen({ title: /^About/ });
    expect(await about.title()).toBe('About');
    expect(fake.operations.some((operation) => operation.method.startsWith('screens.focus'))).toBe(false);
    expect(apis(steps)).toEqual(['context.waitForScreen:passed', 'context.waitForScreen:passed']);
  });

  it('with a matcher, fails with ACTION_FAILED naming what it waited for and what was open', async () => {
    const { context, windows } = await windowed();
    windows.add('Popup');
    expect(await failure(() => context.waitForScreen({ title: 'Settings', url: /settings/ }, { timeout: 60 }))).toMatchObject({
      code: 'ACTION_FAILED',
      message: 'context.waitForScreen: no screen with title "Settings" and url /settings/ was open in time; open: "Main", "Popup"',
    });
  });

  it('refuses a trigger that is no function, and an unknown option', async () => {
    const { context, steps } = await windowed();
    expect(await failure(() => context.waitForScreen(5 as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // No argument is no screen to wait for: the first listed one would answer it.
    expect(await failure(() => (context.waitForScreen as () => Promise<unknown>)())).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => context.waitForScreen({}))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('a title or a url') });
    expect(await failure(() => context.waitForScreen({ name: 'x' } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => context.waitForScreen(async () => undefined, { within: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // Neither refusal ran as a step.
    expect(steps.all()).toHaveLength(0);
  });
});

describe('a screen of the context', () => {
  it('names itself on every engine call it makes', async () => {
    const { fake, context, windows } = await windowed();
    const id = windows.add('Popup');
    const popup = (await context.screens())[1]!;
    fake.operations.length = 0;
    await popup.getByRole('button').tap();
    await popup.tree();
    expect(fake.operations.map((operation) => operation.method)).toEqual(['locate', 'perform(node-1,tap)', 'observe']);
    expect(new Set(fake.operations.map((operation) => operation.screen))).toEqual(new Set([id]));
  });

  it('reads its title and whether it closed from the engine, and activates and closes by its id', async () => {
    const { fake, fixtures, context, windows, steps } = await windowed();
    const id = windows.add('Popup');
    const [first, popup] = (await context.screens()) as [WindowScreen, WindowScreen];
    expect([await first.title(), await popup.title()]).toEqual(['Main', 'Popup']);
    expect([await first.isClosed(), await popup.isClosed()]).toEqual([false, false]);
    expect([await first.isActive(), await popup.isActive()]).toEqual([true, false]);

    await popup.activate();
    expect(windows.list().map((screen) => screen.focused)).toEqual([false, true]);
    expect([await first.isActive(), await popup.isActive()]).toEqual([false, true]);
    // The first screen is named by the constant, not by its id: it is another one after a relaunch.
    await (fixtures.screen as WindowScreen).activate();
    expect(windows.list().map((screen) => screen.focused)).toEqual([true, false]);
    await popup.close();
    expect(fake.operations.map((operation) => operation.method).filter((method) => !method.startsWith('screens.list'))).toEqual([
      `screens.focus(${id})`,
      `screens.focus(${FIRST_SCREEN})`,
      `screens.close(${id})`,
    ]);
    expect(apis(steps)).toEqual(['screen.activate:passed', 'screen.activate:passed', 'screen.close:passed']);

    expect(await popup.isClosed()).toBe(true);
    expect(await popup.isActive()).toBe(false);
    expect(await failure(() => popup.title())).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
    expect(await context.screens()).toEqual([first]);
    expect(await failure(() => popup.activate())).toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('closes a screen that has closed already as a no-op, the first screen too', async () => {
    const { fake, fixtures, context, windows, steps } = await windowed();
    const id = windows.add('Popup');
    const popup = (await context.screens())[1]!;
    await popup.close();
    await popup.close();
    const first = fixtures.screen as WindowScreen;
    await first.close();
    await first.close();
    expect(fake.operations.map((operation) => operation.method).filter((method) => method.startsWith('screens.close'))).toEqual([
      `screens.close(${id})`,
      `screens.close(${FIRST_SCREEN})`,
    ]);
    expect(apis(steps)).toEqual(['screen.close:passed', 'screen.close:passed', 'screen.close:passed', 'screen.close:passed']);
  });

  it('forgets what it remembered of a screen once the screen closed or is no longer listed', async () => {
    const { fake, context, windows } = await windowed({ actions: ['tap', 'swipe'] });
    const id = windows.add('Popup');
    const other = windows.add('Other');
    const [, popup, last] = await context.screens();
    /** The engine calls a viewport swipe on `screen` makes: an observation first only when the session holds no root of that screen. */
    const swipeCalls = async (screen: WindowScreen): Promise<string[]> => {
      fake.operations.length = 0;
      await screen.swipe({ direction: 'up' });
      return fake.operations.map((operation) => operation.method.replace(/\(.*$/, ''));
    };
    await popup!.tree();
    await last!.tree();
    expect(await swipeCalls(popup!)).toEqual(['perform']);
    expect(await swipeCalls(last!)).toEqual(['perform']);

    // Nothing is held of a closed screen: the session reads it again, which the engine refuses, and swipes no root it remembered.
    await popup!.close();
    fake.operations.length = 0;
    expect(await failure(() => popup!.swipe({ direction: 'up' }))).toMatchObject({ code: 'ACTION_FAILED' });
    expect(fake.operations.map((operation) => operation.method.replace(/\(.*$/, ''))).toEqual(['observe']);

    windows.relist((open) => open.filter((screen) => screen.id !== other));
    await context.screens();
    windows.relist((open) => open);
    expect(await swipeCalls(last!)).toEqual(['observe', 'perform']);
    expect(id).not.toBe(other);
  });

  it('refuses a locator another screen made, and takes one that names no screen', async () => {
    const { fixtures, context, windows } = await windowed({ gadget: true });
    windows.add('Popup');
    const popup = (await context.screens())[1]!;
    const foreign = { code: 'INVALID_LOCATOR', message: expect.stringContaining('belongs to another screen') };
    expect(await failure(() => fixtures.screen.getByRole('button').dragTo(popup.getByRole('button')))).toMatchObject(foreign);
    expect(await failure(() => popup.getByRole('button').or(fixtures.screen.getByRole('button')))).toMatchObject(foreign);
    expect(await failure(() => popup.scrollUntilVisible(fixtures.screen.getByRole('button')))).toMatchObject(foreign);
    // A mask resolves on the screen the screenshot is of, so one from another screen would cover the wrong element.
    const store = { tolerance: { threshold: 0.2 } } as ScreenshotContext;
    const masked = (mask: Locator) => parseScreenshotCall('toHaveScreenshot', locatorInternals(popup.getByRole('button'))!.context, store, undefined, 'popup', { mask: [mask] });
    expect(() => masked(fixtures.screen.getByRole('button'))).toThrow(expect.objectContaining(foreign));
    expect(masked(popup.getByText('Submit')).masks).toHaveLength(1);
    // What the engine adds to a screen makes locators of that screen.
    const framed = (screen: unknown) => (screen as { frame(): { getByRole(role: string): Locator } }).frame();
    expect(await failure(() => popup.getByRole('button').or(framed(fixtures.screen).getByRole('button')))).toMatchObject(foreign);
    expect(await failure(() => popup.getByRole('button').or(framed(popup).getByRole('button')))).toBeUndefined();
    expect(await failure(() => popup.getByRole('button').or(popup.getByText('Submit')))).toBeUndefined();
  });

  it('builds a locator from an engine member\'s on the screen its other part names, while another screen is active', async () => {
    const { fake, fixtures, context, windows } = await windowed({ gadget: true });
    windows.add('Popup');
    const popup = (await context.screens())[1]!;
    await popup.activate();
    const popupId = windows.list()[1]!.id;
    const gadget = (context as unknown as { gadget: { frame(): { getByRole(role: string): Locator }; within(selector: string, scope: Locator): Locator } }).gadget;
    const located = async (locator: Locator): Promise<(string | undefined)[]> => {
      const before = screensNamed(fake, 'locate').length;
      await locator.count();
      return [...new Set(screensNamed(fake, 'locate').slice(before))];
    };
    const first = fixtures.screen.getByRole('list');
    // A scope pinned to the first screen keeps it, as `first.locator(selector)` would, and never reads the active one.
    expect(await located(gadget.within('span', first))).toEqual([FIRST_SCREEN]);
    expect(await located(gadget.within('span', popup.getByRole('list')))).toEqual([popupId]);
    expect(await located(gadget.frame().getByRole('button').or(first))).toEqual([FIRST_SCREEN]);
    expect(await located(gadget.frame().getByRole('button').filter({ has: popup.getByText('Submit') }))).toEqual([popupId]);
    // With no part naming a screen, the locator stays on the active one.
    expect(await located(gadget.within('span', gadget.frame().getByRole('list')))).toEqual([undefined]);
    // Two parts pinned to different screens have no screen to share.
    const foreign = { code: 'INVALID_LOCATOR', message: expect.stringContaining('belongs to another screen') };
    expect(await failure(() => gadget.frame().getByRole('button').filter({ has: first, hasNot: popup.getByText('Submit') }))).toMatchObject(foreign);
    expect(await failure(() => gadget.within('span', first).or(popup.getByText('Submit')))).toMatchObject(foreign);
  });
});

describe('context.newScreen', () => {
  it('is there only when the engine opens screens, and returns the blank screen it opened', async () => {
    expect('newScreen' in (await windowed()).context).toBe(false);

    const { fake, context, windows, steps } = await windowed({ screens: { open: true } });
    const opened = await (context as WindowContext & { newScreen(): Promise<WindowScreen> }).newScreen();
    expect(await opened.title()).toBe('');
    expect((await context.screens())[1]).toBe(opened);
    expect(windows.list().map((screen) => screen.focused)).toEqual([true, false]);
    expect(steps.all()[0]).toMatchObject({ api: 'context.newScreen', status: 'passed' });
    await opened.getByRole('button').tap();
    expect(screensNamed(fake, 'perform')).toEqual([windows.list()[1]!.id]);
  });

  it('keeps userinfo, query and fragment out of both steps when opening a URL', async () => {
    const { context, steps } = await windowed({ screens: { open: true } });
    const url = 'https://user:password@example.test/reset?token=private#fragment';
    await (context as WindowContext & { newScreen(url: string): Promise<WindowScreen> }).newScreen(url);
    expect(steps.all().map(({ api, label }) => [api, label])).toEqual([
      ['context.newScreen', ''],
      ['screen.navigate', 'https://example.test/reset'],
    ]);
    expect(JSON.stringify(steps.all())).not.toMatch(/user:password|private|fragment/);
  });

  it('closes the screen it opened when navigating it to the URL fails, and rethrows', async () => {
    const { context, windows } = await windowed({
      screens: { open: true },
      onNavigate: () => { throw new TestError('APP_UNREACHABLE', 'connection refused'); },
    });
    const opening = (context as WindowContext & { newScreen(url: string): Promise<WindowScreen> }).newScreen('https://example.com/down');
    await expect(opening).rejects.toMatchObject({ code: 'APP_UNREACHABLE' });
    expect(windows.list()).toHaveLength(1);
  });
});

/** Members that say which screen they were made for, recording each call into `calls`. */
const members = (calls: string[]) => (_handle: FakeHandle, step: EngineStepFactory): EngineExtension => ({
  context: {
    ping: step({ name: 'context.ping' }, async () => {
      calls.push('ping');
      return 'pong';
    }),
  },
  screen: (_screen, screenStep) => ({
    whoami: screenStep({ name: 'screen.whoami' }, async (call) => {
      calls.push(`whoami:${call.screenId}`);
      return call.screenId;
    }),
  }),
});

type WithMembers = Omit<WindowContext, 'screens'> & { ping(): Promise<string>; screens(): Promise<readonly (WindowScreen & { whoami(): Promise<string | undefined> })[]> };

describe('engine members', () => {
  it('adds the context members to the context, and the screen members to each screen over its own id', async () => {
    const { fake, context, windows, steps } = await windowed({ extend: members });
    const id = windows.add('Popup');
    const own = context as WithMembers;
    expect(await own.ping()).toBe('pong');
    const [first, popup] = await own.screens();
    expect(await first!.whoami()).toBe('screen-1');
    expect(await popup!.whoami()).toBe(id);
    expect(fake.extensionCalls).toEqual(['ping', 'whoami:screen-1', `whoami:${id}`]);
    expect(apis(steps)).toEqual(['context.ping:passed', 'screen.whoami:passed', 'screen.whoami:passed']);
    // The core members are still there beside them.
    expect(await popup!.title()).toBe('Popup');
  });

  it('keeps a live first screen across replacements and gives a popup its own id', async () => {
    const { context, windows } = await windowed();
    windows.add('Popup');
    const before = await context.screens();
    windows.relist((open) => open.map((entry) => entry.first ? { ...entry, id: 'replacement', title: 'Reopened' } : entry));
    const after = await context.screens();
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(await context.screen.title()).toBe('Reopened');
    expect(await before[0]!.isClosed()).toBe(true);
  });

  it('gives the screen fixture its window and engine members without the context being read', async () => {
    const { fake, fixtures } = await windowed({ extend: members });
    const screen = fixtures.screen as WindowScreen & { whoami(): Promise<string | undefined> };
    expect(await screen.whoami()).toBe(FIRST_SCREEN);
    expect(await screen.isClosed()).toBe(false);
    expect(fake.extensionCalls).toEqual([`whoami:${FIRST_SCREEN}`]);
  });

  it.each([
    ['context', 'name', 'the engine\'s context member "name" would replace the core one'],
    ['screen', 'navigate', 'the engine\'s screen member "navigate" would replace the core one'],
    ['screen', 'back', 'the engine\'s screen member "back" would replace the core one'],
    ['screen', 'getByRole', 'the engine\'s screen member "getByRole" would replace the core one'],
    ['screen', 'keyboard', 'the engine\'s screen member "keyboard" would replace the core one'],
  ] as const)('refuses a %s member named %s, which a core member already is', async (where, name, message) => {
    const member = { [name]: async () => 'engine' };
    const colliding = () => (): EngineExtension => (where === 'context' ? { context: member } : { screen: () => member });
    const { fixtures } = await windowed({ extend: colliding });
    expect(await failure(() => fixtures.context)).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
  });

  it('gives each screen the keyboard the engine builds from core\'s, over that screen\'s id', async () => {
    const extend = (calls: string[]) => (_handle: FakeHandle, _step: EngineStepFactory): EngineExtension => ({
      keyboard: (core, screenStep) => ({
        ...core,
        down: screenStep({ name: 'screen.keyboard.down' }, async (call, key: string) => {
          calls.push(`down:${key}:${call.screenId}`);
        }),
      }),
    });
    const { fake, context, windows, steps } = await windowed({ extend, keyboard: true });
    const id = windows.add('Popup');
    const [first, popup] = (await context.screens()) as unknown as readonly (WindowScreen & { keyboard: { down(key: string): Promise<void> } })[];
    await first!.keyboard.down('Shift');
    await popup!.keyboard.down('Alt');
    // Core's keys are still there, and still core's steps.
    await popup!.keyboard.press('Enter');
    expect(first!.keyboard).toBe(first!.keyboard);
    expect(fake.extensionCalls).toEqual(['down:Shift:screen-1', `down:Alt:${id}`]);
    expect(apis(steps)).toEqual(['screen.keyboard.down:passed', 'screen.keyboard.down:passed', 'keyboard.press:passed']);
  });

  it.each([
    ['keyboard', { keyboard: () => undefined }, 'extend().keyboard must return an object of keys'],
  ] as const)('refuses a %s hook that returns nothing', async (_hook, extension, message) => {
    const { fixtures } = await windowed({ extend: () => () => extension as unknown as EngineExtension });
    expect(await failure(() => fixtures.screen)).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
  });

  it('accepts instance state alongside a metadata getter', async () => {
    class Extension {
      connected = true;
      get metadata() { return { connected: this.connected }; }
    }
    const engine = defineEngine({ name: 'reader', platform: 'reader', version: '1.0.0', start: startWith({ extend: () => new Extension() }) });
    const { fixtures } = await attemptFixtures(engine);
    expect(fixtures.context.metadata).toMatchObject({ connected: true });
  });

  it('names openApp when a handle still declares restart', async () => {
    const legacy = { restart: async () => undefined, closeApp: async () => undefined };
    const engine = defineEngine({ name: 'reader', platform: 'reader', version: '1.0.0', start: startWith(legacy) });
    await expect(attemptFixtures(engine)).rejects.toThrow(/restart.*openApp/);
  });

  it('bounds an open even if the handle ignores its signal', async () => {
    const engine = defineEngine({ name: 'reader', platform: 'reader', version: '1.0.0', start: startWith({ openApp: async () => new Promise<void>(() => {}) }) });
    const { fixtures } = await attemptFixtures(engine);
    await expect(fixtures.app.open({ timeout: 25 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('checks window titles without requiring a URL and keeps custom messages', async () => {
    const { context } = await windowed();
    const assertion = check(context.screen, 'checkout');
    expect(assertion).not.toHaveProperty('toHaveURL');
    await assertion.toHaveTitle('Main');
    await expect(assertion.toHaveTitle('Settings', { timeout: 25 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringMatching(/^checkout: expect\.toHaveTitle failed/),
    });
    await expect(assertion.not.toHaveTitle('Main', { timeout: 25 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringMatching(/^checkout: expect\.not\.toHaveTitle failed/),
    });
  });

  it('refuses even a negated class check without DOM class support', async () => {
    const { context } = await windowed();
    await expect(check(context.screen.getByText('Next')).not.toHaveClass('active')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('does not expose a secure field through its class assertion', async () => {
    const { context } = await windowed({
      domClasses: true,
      locate: () => [{ ref: { id: 'pin', revision: 'r1' }, role: 'textbox', states: { secure: true }, attributes: { class: 'valid' } }],
    });
    await expect(check(context.screen.getByLabel('PIN')).toHaveClass('valid')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('fails a matching class assertion if a dialog interrupted the read', async () => {
    const { context, fake } = await windowed({
      domClasses: true,
      locate: () => {
        fake.emit(0, { type: 'error', error: new TestError('ACTION_FAILED', 'unhandled dialog') });
        return [{ ref: { id: 'badge', revision: 'r1' }, role: 'generic', attributes: { class: 'active' } }];
      },
    });
    await expect(check(context.screen.getByTestId('badge')).toHaveClass('active')).rejects.toThrow('unhandled dialog');
  });

  it('refuses unknown extension hooks', async () => {
    const { fixtures } = await windowed({ extend: () => () => ({ typo: true }) as EngineExtension });
    expect(await failure(() => fixtures.context)).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('typo is no hook') });
  });
});
