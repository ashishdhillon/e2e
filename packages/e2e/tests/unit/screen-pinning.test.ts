import { describe, expect, it, onTestFinished } from 'vitest';
import { FIRST_SCREEN } from '@e2e-dev/core/lib/engine/index';
import { credentials, setSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { TestWindowContext as WindowContext } from '../../src/types/context.ts';
import type { Keyboard, Locator } from '@e2e-dev/core/lib/types';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine, type FakeEngineBehavior, type RecordedOperation } from '../helpers/fake-engine.ts';
import { installFakeModel, judgment } from '../helpers/fake-model.ts';

/** Every engine call a test body can reach from `screen` and `app`. */
const BEHAVIOR: FakeEngineBehavior = { artifacts: true, keyboard: true, navigation: true, pointerActions: ['tap'] };

/** Drives `screen` and `app` through a locate, an action, an observation, a point action, a navigation, and a screenshot. */
async function driveScreenAndApp(behavior: FakeEngineBehavior): Promise<readonly RecordedOperation[]> {
  const fake = createFakeEngine({ ...BEHAVIOR, ...behavior });
  const { fixtures } = await attemptFixtures(fake.engine);
  await fixtures.app.open();
  await fixtures.screen.getByRole('button').tap();
  await fixtures.screen.tree();
  await fixtures.screen.tapAt({ x: 10, y: 10 });
  await fixtures.screen.back();
  await fixtures.screen.screenshot();
  return fake.operations;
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

describe('the screen an operation names', () => {
  it('preserves a navigation policy refusal even when the malformed URL names a transport error', async () => {
    const { fixtures } = await attemptFixtures(createFakeEngine(BEHAVIOR).engine);
    await expect(fixtures.screen.navigate('https://[ENOTFOUND')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(fixtures.app.open({ restart: 'yes' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('is the first screen for every screen and app call on an engine that declares screens', async () => {
    const operations = await driveScreenAndApp({ screens: {} });
    const methods = operations.map((operation) => operation.method.replace(/\(.*$/, ''));
    expect(new Set(methods)).toEqual(new Set(['navigate', 'locate', 'perform', 'observe', 'performAt', 'back', 'artifacts.screenshot']));
    expect(operations.filter((operation) => operation.screen !== FIRST_SCREEN).map((operation) => operation.method)).toEqual([]);
    expect(operations.every((operation) => operation.origin === 'test')).toBe(true);
  });

  it('is none on an engine that declares no screens, as a device engine does', async () => {
    const operations = await driveScreenAndApp({});
    expect(operations.length).toBeGreaterThan(5);
    expect(operations.filter((operation) => 'screen' in operation)).toEqual([]);
  });

  it('is none for the agent, which goes to the focused screen, and the screen itself for what the engine adds to it', async () => {
    const model = installFakeModel(() => judgment(true, 'the button is there'));
    const fake = createFakeEngine({ screens: {}, gadget: true });
    const { fixtures } = await attemptFixtures(fake.engine, { config: { agents: { default: { model } } } });

    await fixtures.agent.assert('a Submit button is on the screen');
    const fromAgent = fake.operations.filter((operation) => operation.origin === 'agent');
    expect(fromAgent.map((operation) => operation.method)).toContain('observe');
    expect(fromAgent.filter((operation) => 'screen' in operation)).toEqual([]);

    fake.operations.length = 0;
    const screen = fixtures.screen as unknown as { frame(): { getByRole(role: string): Locator } };
    await screen.frame().getByRole('button').tap();
    expect(fake.operations.map((operation) => operation.method)).toEqual(['locate', 'perform(node-1,tap)']);
    expect(fake.operations.map((operation) => operation.screen)).toEqual([FIRST_SCREEN, FIRST_SCREEN]);
  });
});

describe('screen.keyboard', () => {
  it('types and presses on the screen it belongs to, each as a step', async () => {
    const fake = createFakeEngine({ screens: {}, keyboard: true });
    const { fixtures, steps } = await attemptFixtures(fake.engine);
    const id = fake.screens!.add('Popup');
    const popup = (await (fixtures.context as WindowContext).screens())[1]!;
    fake.operations.length = 0;

    await fixtures.screen.keyboard.type('abc');
    await fixtures.screen.keyboard.press('Shift+Tab');
    await popup.keyboard.type('xy');
    await popup.keyboard.press('Enter');

    expect(fake.callsOf(0, 'keyboard')).toEqual([
      { kind: 'keyboard', handle: 0, method: 'type', text: 'abc', replace: false },
      { kind: 'keyboard', handle: 0, method: 'press', text: 'Shift+Tab' },
      { kind: 'keyboard', handle: 0, method: 'type', text: 'xy', replace: false },
      { kind: 'keyboard', handle: 0, method: 'press', text: 'Enter' },
    ]);
    expect(fake.operations.map((operation) => [operation.method, operation.screen])).toEqual([
      ['keyboard.type', FIRST_SCREEN],
      ['keyboard.press', FIRST_SCREEN],
      ['keyboard.type', id],
      ['keyboard.press', id],
    ]);
    expect(steps.all().map((step) => [step.api, step.label, step.status])).toEqual([
      ['keyboard.type', '3 chars', 'passed'],
      ['keyboard.press', 'Shift+Tab', 'passed'],
      ['keyboard.type', '2 chars', 'passed'],
      ['keyboard.press', 'Enter', 'passed'],
    ]);
  });

  it('is not on a locator, whose keys would go to whatever holds focus and not to its element', async () => {
    const { fixtures } = await attemptFixtures(createFakeEngine({ keyboard: true }).engine);
    expect('keyboard' in fixtures.screen.getByRole('button')).toBe(false);
    expect('keyboard' in fixtures.screen.getByRole('group').getByRole('button')).toBe(false);
  });

  it('names no screen on an engine that declares none', async () => {
    const fake = createFakeEngine({ keyboard: true });
    const { fixtures } = await attemptFixtures(fake.engine);
    await fixtures.screen.keyboard.type('abc');
    await fixtures.screen.keyboard.press('Enter');
    expect(fake.operations.map((operation) => operation.method)).toEqual(['keyboard.type', 'keyboard.press']);
    expect(fake.operations.filter((operation) => 'screen' in operation)).toEqual([]);
  });

  it('refuses a Secret, a value that is no string, and an unknown option, as a rejection before any step or engine call', async () => {
    const fake = createFakeEngine({ keyboard: true });
    const { fixtures, steps, config } = await attemptFixtures(fake.engine, { config: { credentials: { ada: { username: 'ada', password: 'hunter2-long' } } } });
    const { keyboard } = fixtures.screen;
    setSecretRegistry(config);
    onTestFinished(() => setSecretRegistry(undefined));
    // A rejection, as a refused call is everywhere else, never a synchronous throw.
    const refused = keyboard.type(credentials.user('ada').password as never);
    expect(refused).toBeInstanceOf(Promise);
    await expect(refused).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('fill it into a field with locator.fill') });
    await expect(keyboard.press(credentials.user('ada').password as never)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('keyboard.press cannot take a secret') });
    expect(await failure(() => keyboard.type(5 as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => keyboard.press(5 as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => keyboard.type('abc', { delay: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => keyboard.press('Enter', { delay: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(steps.all()).toEqual([]);
    expect(fake.operations).toEqual([]);
  });

  it('refuses a key that is none, and typing on an engine that declares no keyboard', async () => {
    const withKeyboard = await attemptFixtures(createFakeEngine({ keyboard: true }).engine);
    expect(await failure(() => withKeyboard.fixtures.screen.keyboard.press('NoSuchKey'))).toBeInstanceOf(Error);
    expect(withKeyboard.steps.all().at(-1)).toMatchObject({ api: 'keyboard.press', status: 'failed' });

    const fake = createFakeEngine();
    const { fixtures } = await attemptFixtures(fake.engine);
    const unsupported = { code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('its engine declares no keyboard') };
    expect(await failure(() => fixtures.screen.keyboard.type('abc'))).toMatchObject(unsupported);
    expect(await failure(() => fixtures.screen.keyboard.press('Enter'))).toMatchObject(unsupported);
    expect(fake.operations).toEqual([]);
  });

  it('has dismiss only where the engine declares it', async () => {
    expect('dismiss' in (await attemptFixtures(createFakeEngine({ keyboard: true }).engine)).fixtures.screen.keyboard).toBe(false);
    expect('dismiss' in (await attemptFixtures(createFakeEngine().engine)).fixtures.screen.keyboard).toBe(false);

    const fake = createFakeEngine({ keyboard: 'dismissible' });
    const { fixtures, steps } = await attemptFixtures(fake.engine);
    const keyboard = fixtures.screen.keyboard as Keyboard & { dismiss(options?: { timeout?: number }): Promise<void> };
    await keyboard.dismiss();
    expect(fake.operations.map((operation) => operation.method)).toEqual(['keyboard.dismiss']);
    expect(steps.all()[0]).toMatchObject({ api: 'keyboard.dismiss', status: 'passed' });
    expect(await failure(() => keyboard.dismiss({ delay: 5 } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
