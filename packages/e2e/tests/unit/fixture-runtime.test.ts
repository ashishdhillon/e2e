import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigurationError, customLocator, defineEngine, EngineError, LOCATOR_ACTION_KINDS, TestError, type Engine, type EngineSessionHandle, type EngineStepFactory } from '@e2e-dev/core/lib/engine/index';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { credentials, secrets, setSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '../../src/run/fixtures.ts';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { ModelAdapters } from '@e2e-dev/core/lib/run/model-adapters';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { defineTool, getToolContext } from '@e2e-dev/core/lib/agent/tool';
import type { E2EConfig } from '../../src/run-types.ts';
import { installFakeLoopModel } from '../helpers/fake-loop-model.ts';
import { extracted, fakeCalls, installFakeModel, judgment, notFound } from '../helpers/fake-model.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { locatorInternals } from '@e2e-dev/core/lib/locator/screen';
import type { Locator, Screen } from '@e2e-dev/core/lib/types';

/** Where every attempt here writes its screenshots. */
const ARTIFACTS = mkdtempSync(path.join(tmpdir(), 'e2e-fixture-runtime-'));
afterAll(() => rmSync(ARTIFACTS, { recursive: true, force: true }));

/** A screenshot as an engine hands it over: a PNG, here the signature alone. */
const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' });

/** An engine on platform `custom` whose worker opens handles with `members`. */
function engineOf(members: Omit<EngineSessionHandle, 'dispose'>, name = 'fake'): Engine {
  return defineEngine({ name, version: '1', platform: 'custom', start: startWith(members) });
}

/** A real fixture graph with an in-memory engine and no runner process or model provider. */
async function runtime(engine: Engine, overrides: Partial<E2EConfig> = {}) {
  const config = resolveConfig({ targets: [{ name: 'fake', engine }], cache: 'off', ...overrides }, {
    projectRoot: process.cwd(), env: {},
  });
  const signal = new AbortController().signal;
  const steps = new StepRecorder('attempt');
  const registerArtifact = vi.fn(() => 'artifact');
  const { fixtures } = createFixtures({
    config, target: config.targets[0]!, session: await openEngineSession(engine, { targetName: 'fake', artifactsDir: ARTIFACTS }),
    steps, budget: new AttemptBudget(signal, new Deadline(10_000)), runId: 'run', attemptId: 'attempt',
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: [], index: 0, signal, memory: new Map() },
    artifacts: { dir: ARTIFACTS, register: registerArtifact, link: () => 'artifact' }, priorSteps: () => steps.completed(),
    agentContext: undefined, saveSession: undefined,
    models: new ModelAdapters(() => {}),
  });
  return { fixtures, steps, config, registerArtifact };
}

const empty = () => engineOf({ observe: async () => snapshot([]) });

describe('explicit screenshot secrecy', () => {
  it.each(['static', 'provider'] as const)('captures before and after a %s secret fill, with the secret kept out of the steps', async (source) => {
    const sentinel = 'synthetic-screenshot-secret-2718';
    const screenshot = vi.fn(async () => PNG);
    let filled: string | undefined;
    const engine = engineOf({
      observe: async () => snapshot([{ ref: { id: 'echo', revision: '' }, role: 'status', text: filled ?? '' }]),
      locate: async () => [{ ref: { id: 'password', revision: '' }, role: 'textbox', states: { secure: true } }],
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (_ref, action) => { if (action.kind === 'fill') filled = action.value; },
      artifacts: { screenshot },
    });
    const { fixtures, steps, config, registerArtifact } = await runtime(engine, {
      credentials: { member: { username: 'ada', password: source === 'static' ? sentinel : async () => sentinel } },
    });
    setSecretRegistry(config);
    try {
      const before = path.join('screenshots', '001-before-fill.png');
      await expect(fixtures.screen.screenshot('before-fill')).resolves.toBe(path.join(ARTIFACTS, before));
      expect(screenshot).toHaveBeenCalledOnce();
      expect(registerArtifact).toHaveBeenCalledExactlyOnceWith('screenshot', before);
      screenshot.mockClear();
      registerArtifact.mockClear();

      await fixtures.screen.getByRole('textbox').fill(credentials.user('member').password);
      expect(filled).toBe(sentinel);
      const after = path.join('screenshots', '002-after-fill.png');
      await expect(fixtures.screen.screenshot('after-fill')).resolves.toBe(path.join(ARTIFACTS, after));
      expect(screenshot).toHaveBeenCalledOnce();
      expect(registerArtifact).toHaveBeenCalledExactlyOnceWith('screenshot', after);
      expect(steps.all().at(-1)).toMatchObject({ api: 'screen.screenshot', status: 'passed' });
      expect(JSON.stringify(steps.all())).not.toContain(sentinel);
    } finally {
      setSecretRegistry(undefined);
    }
  });

  it('still captures when a credential provider fails before supplying a secret', async () => {
    const screenshot = vi.fn(async () => PNG);
    const { fixtures, config, registerArtifact } = await runtime(engineOf({ artifacts: { screenshot },
    }), {
      credentials: { member: { username: 'ada', password: async () => '' } },
    });
    setSecretRegistry(config);
    try {
      await expect(fixtures.screen.getByRole('textbox').fill(credentials.user('member').password)).rejects.toMatchObject({
        code: 'AUTH_CREDENTIAL_UNAVAILABLE',
      });
      const unlabelled = path.join('screenshots', '001-screenshot.png');
      await expect(fixtures.screen.screenshot()).resolves.toBe(path.join(ARTIFACTS, unlabelled));
      expect(screenshot).toHaveBeenCalledOnce();
      expect(registerArtifact).toHaveBeenCalledExactlyOnceWith('screenshot', unlabelled);
    } finally {
      setSecretRegistry(undefined);
    }
  });

  it.each([
    ['1234', 'four characters'],
    ['🔐🔐🔐', 'three emoji, six UTF-16 units'],
  ])('refuses a provider value under 6 code points (%s, %s) at fill time with the unavailable code', async (value) => {
    const screenshot = vi.fn(async () => PNG);
    const { fixtures, config } = await runtime(engineOf({ artifacts: { screenshot },
    }), {
      credentials: { member: { username: 'ada', password: async () => value } },
    });
    setSecretRegistry(config);
    try {
      await expect(fixtures.screen.getByRole('textbox').fill(credentials.user('member').password)).rejects.toMatchObject({
        code: 'AUTH_CREDENTIAL_UNAVAILABLE',
        message: expect.stringContaining('at least 6 characters (code points)'),
      });
      await expect(fixtures.screen.screenshot()).resolves.toBe(path.join(ARTIFACTS, 'screenshots', '001-screenshot.png'));
    } finally {
      setSecretRegistry(undefined);
    }
  });
});

describe('generic secrets', () => {
  it('fills a config.secrets value into a plain textbox and redacts it from steps', async () => {
    const apiKey = 'sk_live_generic_2718';
    let filled: string | undefined;
    const screenshot = vi.fn(async () => PNG);
    const engine = engineOf({
      observe: async () => snapshot([{ ref: { id: 'echo', revision: '' }, role: 'status', text: filled ?? '' }]),
      locate: async () => [{ ref: { id: 'key', revision: '' }, role: 'textbox', name: 'API key' }],
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (_ref, action) => { if (action.kind === 'fill') filled = action.value; },
      artifacts: { screenshot },
    });
    const { fixtures, steps, config } = await runtime(engine, { secrets: { 'stripe-key': apiKey } });
    setSecretRegistry(config);
    try {
      const handle = secrets.get('stripe-key');
      expect(handle).toMatchObject({ name: 'stripe-key', purpose: 'generic-secret' });
      expect(Object.values(handle)).not.toContain(apiKey);
      await fixtures.screen.getByLabel('API key').fill(handle);
      expect(filled).toBe(apiKey);
      expect(JSON.stringify(steps.all())).not.toContain(apiKey);
    } finally {
      setSecretRegistry(undefined);
    }
  });

  it('fills a secret on a target without a site, such as a device whose URL is only a cache anchor', async () => {
    let filled: string | undefined;
    const engine = engineOf({
      observe: async () => snapshot([], { location: 'app://device/com.example.app/Sign%20In' }),
      locate: async () => [{ ref: { id: 'key', revision: '' }, role: 'textbox', name: 'API key' }],
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (_ref, action) => { if (action.kind === 'fill') filled = action.value; },
    });
    const { fixtures, config } = await runtime(engine, { secrets: { key: 'sk_live_1' } });
    setSecretRegistry(config);
    try {
      await fixtures.screen.getByLabel('API key').fill(secrets.get('key'));
      expect(filled).toBe('sk_live_1');
    } finally {
      setSecretRegistry(undefined);
    }
  });

  it('a deterministic fill is not gated by origin: a third-party sign-in page', async () => {
    let filled: string | undefined;
    const engine = engineOf({
      observe: async () => snapshot([], { location: 'https://accounts.idp.test/' }),
      locate: async () => [{ ref: { id: 'key', revision: '' }, role: 'textbox', name: 'API key' }],
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (_ref, action) => { if (action.kind === 'fill') filled = action.value; },
      baseUrl: 'https://app.test',
    });
    const { fixtures, config } = await runtime(engine, { secrets: { key: 'sk_live_1' } });
    setSecretRegistry(config);
    try {
      await fixtures.screen.getByLabel('API key').fill(secrets.get('key'));
      expect(filled).toBe('sk_live_1');
    } finally {
      setSecretRegistry(undefined);
    }
  });

  it('fails filling a secret the config does not declare with SECRET_UNAVAILABLE', async () => {
    const engine = engineOf({
      observe: async () => snapshot([]),
      locate: async () => [{ ref: { id: 'key', revision: '' }, role: 'textbox', name: 'API key' }],
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async () => undefined,
    });
    const { fixtures, config } = await runtime(engine, {
      secrets: { known: 'known-value' },
      credentials: { admin: { username: 'ada', password: 'admin-password' } },
    });
    setSecretRegistry(config);
    try {
      // secrets.get() always returns an opaque reference without throwing; resolution fails at use.
      expect(secrets.get('unknown').name).toBe('unknown');
      await expect(fixtures.screen.getByLabel('API key').fill(secrets.get('unknown'))).rejects.toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringMatching(/E2E_SECRET_UNKNOWN/),
      });
      await expect(fixtures.screen.getByLabel('API key').fill(secrets.get('admin.password'))).rejects.toMatchObject({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('credential "admin"\'s password is credentials.user("admin").password'),
      });
    } finally {
      setSecretRegistry(undefined);
    }
  });
});

describe('engine extension members', () => {
  /** An engine whose `extend` adds what `members` builds with its step factory to the context. */
  const extended = (members: (step: EngineStepFactory) => Record<string, unknown>) =>
    engineOf({ observe: async () => snapshot([]), extend: (step) => ({ context: members(step) }) });

  it('records a step per member call, keeps plain members as they are, and verifies an assertion step', async () => {
    const accessor = () => ({ direct: true });
    const engine = extended((step) => ({
      gadget: {
        accessor,
        attach: step({ name: 'gadget.attach' }, async () => undefined),
        fail: step({ name: 'gadget.fail' }, async () => { throw new Error('synchronous failure'); }),
        checkReady: step({ name: 'gadget.checkReady', kind: 'assertion' }, async () => undefined),
      },
    }));
    const { fixtures, steps } = await runtime(engine);
    const { gadget } = fixtures.context as unknown as { gadget: { accessor: typeof accessor; attach(): Promise<void>; fail(): Promise<void>; checkReady(): Promise<void> } };
    expect(gadget.accessor).toBe(accessor);
    await gadget.attach();
    expect(steps.all()[0]).toMatchObject({ api: 'gadget.attach', status: 'passed' });
    await expect(gadget.fail()).rejects.toThrow('synchronous failure');
    await gadget.checkReady();
    expect(steps.lastVerifiedStepIndex).toBe(2);
    expect(steps.all().map((step) => step.status)).toEqual(['passed', 'failed', 'passed']);
  });

  it('builds a custom locator on a screen e2e made, and refuses anything else naming the api', async () => {
    const { fixtures } = await runtime(empty());
    const frame = { kind: 'custom', type: 'frame', value: '#pay' } as const;
    expect(locatorInternals(customLocator(fixtures.screen, frame))?.expression).toMatchObject(frame);
    expect(() => customLocator({} as Screen, frame)).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: 'customLocator requires a screen or locator e2e made' }),
    );
  });

  it('snapshots only reportable viewport fields before running an engine step', async () => {
    const size = { width: 640, height: 480, scale: 1.5, secret: 'private engine text' };
    const engine = extended((step) => ({
      resize: step<[typeof size], void>({ name: 'gadget.resize', viewport: (arg) => arg }, async (_call, arg) => { arg.height = 600; }),
    }));
    const { fixtures, steps } = await runtime(engine);
    const { resize } = fixtures.context as unknown as { resize(arg: typeof size): Promise<void> };
    const pending = resize(size);
    size.width = 800;
    await pending;
    expect(steps.all()[0]?.viewport).toStrictEqual({ width: 640, height: 480, scale: 1.5 });
  });

  it('keeps the step result when its viewport callback throws', async () => {
    const engine = extended((step) => ({
      resize: step({ name: 'gadget.resize', viewport: () => { throw new Error('unavailable'); } }, async () => 'done'),
    }));
    const { fixtures, steps } = await runtime(engine);
    const { resize } = fixtures.context as unknown as { resize(): Promise<string> };
    await expect(resize()).resolves.toBe('done');
    expect(steps.all()[0]).not.toHaveProperty('viewport');
  });

  it.each([
    { width: 0, height: 480, scale: 1 },
    { width: 640, height: 0, scale: 1 },
    { width: 640.5, height: 480, scale: 1 },
    { width: 640, height: 480.5, scale: 1 },
    { width: 640, height: 480, scale: 0 },
    { width: 640, height: 480, scale: Infinity },
    { width: 640, height: 480, scale: NaN },
  ])('omits an invalid engine viewport $width x $height at scale $scale from a successful step', async (size) => {
    const { fixtures, steps } = await runtime(extended((step) => ({
      resize: step({ name: 'gadget.resize', viewport: () => size }, async () => undefined),
    })));
    await (fixtures.context as unknown as { resize(): Promise<void> }).resize();
    expect(steps.all()[0]?.status).toBe('passed');
    expect(steps.all()[0]).not.toHaveProperty('viewport');
  });

  it('builds a custom locator within a locator of the same session, and refuses one from another session or attempt', async () => {
    const engine = empty();
    const { fixtures } = await runtime(engine);
    const selector = { kind: 'custom', type: 'selector', value: 'td' } as const;
    const row = fixtures.screen.getByRole('row');
    expect(locatorInternals(customLocator(fixtures.screen, selector, { within: row }))?.expression).toEqual({ ...selector, scope: locatorInternals(row)?.expression });
    // A locator of another attempt resolves through another engine session: refused, never bound to that session's engine.
    const other = (await runtime(engine)).fixtures.screen.getByRole('row');
    expect(() => customLocator(fixtures.screen, selector, { within: other, api: 'screen.locator({ within })' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: expect.stringContaining('screen.locator({ within }) requires a locator made by this screen') }),
    );
    expect(() => customLocator(fixtures.screen, selector, { within: {} as Locator })).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: 'customLocator requires an e2e locator' }),
    );
  });

  it('maps an EngineError a member step throws onto the runner taxonomy, and leaves other errors as thrown', async () => {
    const engine = extended((step) => ({
      gadget: {
        lost: step({ name: 'gadget.lost' }, async () => { throw new EngineError('INVALID_STATE', 'appstate requires an active session', { retryable: false }); }),
        slow: step({ name: 'gadget.slow' }, async () => { throw new EngineError('OPERATION_TIMEOUT', 'appstate timed out', { retryable: false }); }),
        wait: step({ name: 'gadget.wait', label: (pattern: string) => JSON.stringify(pattern) }, async (_call, _pattern: string) => {
          throw new EngineError('OPERATION_TIMEOUT', 'wait timed out', { retryable: false });
        }),
        denied: step({ name: 'gadget.denied' }, async () => { throw new TestError('POLICY_DENIED', 'no'); }),
        plain: step({ name: 'gadget.plain' }, async () => { throw new Error('plain failure'); }),
      },
    }));
    const { fixtures } = await runtime(engine);
    const { gadget } = fixtures.context as unknown as { gadget: Record<'lost' | 'slow' | 'denied' | 'plain', () => Promise<void>> & { wait(pattern: string): Promise<void> } };
    await expect(gadget.lost()).rejects.toMatchObject({ code: 'APP_NOT_OPEN', category: 'test', message: 'appstate requires an active session' });
    await expect(gadget.slow()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'operation timed out in gadget.slow' });
    await expect(gadget.wait('foo.css')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'operation timed out in gadget.wait "foo.css"' });
    await expect(gadget.denied()).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(gadget.plain()).rejects.toThrow('plain failure');
  });

  it("takes a timeout function's named budget, so a matcher falls back to the assertion timeout when the call names none", async () => {
    const budgets: number[] = [];
    const engine = extended((step) => ({
      gadget: {
        expect: step(
          { name: 'gadget.expect', kind: 'assertion', timeout: (options?: { readonly timeout?: number }) => options?.timeout ?? 'assertion' },
          async (call, _options?: { readonly timeout?: number }) => void budgets.push(call.timeoutMs),
        ),
      },
    }));
    const { fixtures } = await runtime(engine, { actionTimeout: 2_000, assertionTimeout: 3_000 });
    const { gadget } = fixtures.context as unknown as { gadget: { expect(options?: { timeout?: number }): Promise<void> } };
    // A millisecond between creating the deadline and reading its remaining budget changes the value.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await gadget.expect();
      await gadget.expect({ timeout: 500 });
      expect(budgets).toEqual([3_000, 500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a step named other than as a dotted lower-camel API', async () => {
    const { fixtures } = await runtime(extended((step) => ({ gadget: { bad: step({ name: 'Gadget Bad' }, async () => undefined) } })));
    expect(() => fixtures.context).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('dotted lower-camel') }));
  });
});

describe('model reasoning on step events', () => {
  it('carries an act turn\'s reasoning onto its model event', async () => {
    const model = installFakeLoopModel(() => ({
      toolCalls: [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }],
      reasoning: 'The counter already reads 1; nothing left to do.',
    }));
    const { fixtures, steps } = await runtime(empty(), { agents: { default: { model } } });
    await fixtures.agent.act('check the counter');
    const event = steps.all().flatMap((step) => step.events).find((candidate) => candidate.kind === 'model');
    expect(event?.reasoning).toBe('The counter already reads 1; nothing left to do.');
  });

  it('carries a judgment call\'s reasoning onto its model event', async () => {
    const model = installFakeModel(() => judgment(true, 'the status reads 1'), {
      reasoning: 'The status node text is "1".',
    });
    const { fixtures, steps } = await runtime(empty(), { agents: { default: { model } } });
    await fixtures.agent.assert('the status reads 1');
    const event = steps.all().flatMap((step) => step.events).find((candidate) => candidate.kind === 'model');
    expect(event?.reasoning).toBe('The status node text is "1".');
  });

  it('omits the field when the turn produced no reasoning', async () => {
    const model = installFakeLoopModel(() => ({
      toolCalls: [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }],
    }));
    const { fixtures, steps } = await runtime(empty(), { agents: { default: { model } } });
    await fixtures.agent.act('check the counter');
    const event = steps.all().flatMap((step) => step.events).find((candidate) => candidate.kind === 'model');
    expect(event).toBeDefined();
    expect(event).not.toHaveProperty('reasoning');
  });
});

describe('agent.extract', () => {
  const todos = () => engineOf({
    observe: async () => snapshot(['Buy milk', 'Walk the dog', 'Ship it'].map((text, index) => ({
      ref: { id: `todo-${index}`, revision: '' }, role: 'listitem', text,
    }))),
  });

  it('sends the caller schema as a shape: types and required fields, no value constraints', async () => {
    const model = installFakeModel(() => extracted({ count: 3 }));
    const { fixtures } = await runtime(todos(), { agents: { default: { model } } });
    await expect(fixtures.agent.extract('the number of todos', {
      schema: z.object({ count: z.number().int().min(1).max(10), label: z.string().min(1).regex(/\w+/).optional() }),
    })).resolves.toEqual({ count: 3 });
    const sent = JSON.stringify(fakeCalls[0]?.schema);
    expect(fakeCalls[0]?.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['found', 'value', 'missing'],
      properties: { found: { type: 'boolean' } },
    });
    expect(sent).toContain('"count":{"type":"integer"}');
    expect(sent).toContain('"label":{"type":"string"}');
    for (const constraint of ['minimum', 'maximum', 'minLength', 'pattern', '$schema']) {
      expect(sent).not.toContain(constraint);
    }
  });

  it('fails inconclusive, naming what was missing, when the screen does not show the data', async () => {
    const model = installFakeModel(() => notFound('no phone number is on this screen'));
    const { fixtures, steps } = await runtime(todos(), { agents: { default: { model } } });
    await expect(fixtures.agent.extract('the customer phone number', { schema: z.object({ phone: z.string() }) }))
      .rejects.toMatchObject({ code: 'ASSERTION_INCONCLUSIVE', message: expect.stringContaining('no phone number is on this screen') });
    expect(fakeCalls).toHaveLength(1);
    expect(steps.all().at(-1)).toMatchObject({ api: 'agent.extract', status: 'failed', error: { code: 'ASSERTION_INCONCLUSIVE' } });
  });

  it('lets the model decline on the repair round instead of bending the value to the schema', async () => {
    const model = installFakeModel((call) =>
      call.prompt.includes('<previous-attempt-rejected>') ? notFound('the list shows 3 todos, not 100 or more') : extracted({ count: 3 }));
    const { fixtures } = await runtime(todos(), { agents: { default: { model } } });
    await expect(fixtures.agent.extract('the number of todos', { schema: z.object({ count: z.number().int().min(100) }) }))
      .rejects.toMatchObject({ code: 'ASSERTION_INCONCLUSIVE' });
    expect(fakeCalls).toHaveLength(2);
    expect(fakeCalls[1]?.prompt).toContain('count: Too small');
  });

  it('asks for the same envelope in text mode, when the caller schema has no JSON Schema projection', async () => {
    const model = installFakeModel(() => notFound('no phone number is on this screen'));
    const { fixtures } = await runtime(todos(), { agents: { default: { model } } });
    const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } } as const;
    await expect(fixtures.agent.extract('the customer phone number', { schema })).rejects.toMatchObject({ code: 'ASSERTION_INCONCLUSIVE' });
    expect(fakeCalls[0]?.schema).toBeUndefined();
    expect(fakeCalls[0]?.prompt).toContain('"found"');
  });
});

describe('project tool dispatch', () => {
  it('reserves the only action slot before parallel model tool calls can mutate', async () => {
    let started = 0;
    const model = installFakeLoopModel(({ turn }) => turn === 1
      ? [{ toolName: 'mutate', input: {} }, { toolName: 'mutate', input: {} }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'finished' } }]);
    const tools = {
      mutate: defineTool({ inputSchema: z.object({}), execute: async () => {
        started += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return 'done';
      } }, { mutates: true }),
    };
    const { fixtures, steps } = await runtime(empty(), { agents: { default: { tools, model } } });
    await expect(fixtures.agent.act('perform one mutation', { maxSteps: 1 })).rejects.toMatchObject({ code: 'STEP_BUDGET_EXHAUSTED' });
    expect(started).toBe(1);
    expect(steps.all()[0]?.metrics?.actionSteps).toBe(1);
    expect(steps.all()[0]?.events.filter((event) => event.name === 'tool:mutate')).toHaveLength(1);
  });

  it('serializes grammar actions with project mutations and records failed tools accurately', async () => {
    const order: string[] = [];
    const engine = engineOf({
      observe: async () => snapshot([{ ref: { id: 'button', revision: '' }, role: 'button' }]),
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async () => { order.push('tap'); },
    });
    const { fixtures, steps } = await runtime(engine, { agents: { default: { executor: { name: 'test', async runStep(context) {
      await context.observe();
      const tool = context.budgets.runTool({ name: 'mutation', mutates: true }, async () => {
        order.push('start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('end');
        throw new Error('failed mutation');
      });
      const tap = context.actions.tap({ id: 'button' });
      await expect(tool).rejects.toThrow('failed mutation');
      await tap;
      return { status: 'passed', summary: 'checked' };
    } } } } });
    await fixtures.agent.act('sequence');
    expect(order).toEqual(['start', 'end', 'tap']);
    expect(steps.all()[0]?.metrics?.actionSteps).toBe(2);
    expect(steps.all()[0]?.events.find((event) => event.name === 'tool:mutation')?.status).toBe('failed');
  });

  it('gives read-only tools the guarded observation capability', async () => {
    let observedPath: string | undefined;
    const engine = engineOf({
      observe: async () => snapshot([], { location: 'app://device/settings/general' }),
    });
    const model = installFakeLoopModel(({ turn }) => turn === 1
      ? [{ toolName: 'inspect', input: {} }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'looked' } }]);
    const tools = {
      inspect: defineTool({ inputSchema: z.object({}), execute: async (_input, options) => {
        const observation = await getToolContext(options).observe({ pixels: true });
        observedPath = observation.path;
        return observation.pixelsWithheld;
      } }, { mutates: false }),
    };
    await (await runtime(engine, { agents: { default: { tools, model } } })).fixtures.agent.act('inspect');
    expect(observedPath).toBe('/settings/general');
  });

  it("hands an executor the engine's measured keyboard state, and nothing when the engine measured none", async () => {
    const measured: (boolean | undefined)[] = [];
    let reported: boolean | undefined;
    const engine = engineOf({
      observe: async () => snapshot([], reported === undefined ? {} : { keyboardVisible: reported }),
    });
    const executor: StepExecutor = { name: 'test', async runStep(context) {
      measured.push((await context.observe()).keyboardVisible);
      return { status: 'passed', summary: 'looked' };
    } };
    const { fixtures } = await runtime(engine, { agents: { default: { executor } } });
    for (const state of [undefined, true, false]) {
      reported = state;
      await fixtures.agent.act('look');
    }
    expect(measured).toEqual([undefined, true, false]);
  });

});

describe('press key grammar', () => {
  /** An engine that records every located expression and performed action. */
  function keyboard() {
    const locates: number[] = [];
    const performed: string[] = [];
    const engine = engineOf({
      observe: async () => snapshot([{ ref: { id: 'field', revision: '' }, role: 'textbox', name: 'Name' }]),
      locate: async () => { locates.push(1); return [{ ref: { id: 'field', revision: '' }, role: 'textbox', name: 'Name' }]; },
      actions: { kinds: ['tap', 'press'] },
      perform: async (_ref, action) => { performed.push(action.kind === 'press' ? `press:${action.key}` : action.kind); },
    });
    return { engine, locates, performed };
  }

  it('rejects a key outside the grammar in the locator tier before the locator is resolved', async () => {
    const { engine, locates, performed } = keyboard();
    const { fixtures } = await runtime(engine);
    for (const key of ['Ctrl+a', 'Enter+Shift', '', 'ab', 'Shift']) {
      await expect(fixtures.screen.getByLabel('Name').press(key)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining(`press key ${JSON.stringify(key)} is not a key`),
      });
    }
    expect(locates).toEqual([]);
    expect(performed).toEqual([]);
    await fixtures.screen.getByLabel('Name').press('Control+a');
    await fixtures.screen.getByLabel('Name').press('Shift++');
    expect(performed).toEqual(['press:Control+a', 'press:Shift++']);
  });

  it('rejects a key outside the grammar in the agent dispatcher before any engine call', async () => {
    const { engine, performed } = keyboard();
    let rejected: unknown;
    const { fixtures } = await runtime(engine, { agents: { default: { executor: { name: 'test', async runStep(context) {
      await context.observe();
      try {
        await context.actions.press({ id: 'field' }, 'Ctrl+a');
      } catch (cause) {
        rejected = cause;
      }
      await context.actions.press({ id: 'field' }, 'Shift+Tab');
      return { status: 'passed', summary: 'pressed' };
    } } } } });
    await fixtures.agent.act('press keys');
    expect(rejected).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('"Ctrl+a" is not a key') });
    expect(performed).toEqual(['press:Shift+Tab']);
  });

  it('fails an undeclared action kind with UNSUPPORTED_CAPABILITY before the locator is resolved', async () => {
    const { engine, locates, performed } = keyboard();
    const { fixtures } = await runtime(engine);
    await expect(fixtures.screen.getByLabel('Name').check()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'the "check" action is not available on this target: its engine declares tap, press',
    });
    await expect(fixtures.screen.swipe({ direction: 'down' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(locates).toEqual([]);
    expect(performed).toEqual([]);
  });
});

describe('app steering hooks', () => {
  function steerable(app: { readonly url?: string }) {
    const calls: string[] = [];
    const engine = engineOf({
      ...(app.url === undefined ? {} : { baseUrl: app.url }),
      observe: async () => snapshot([]),
      navigate: async ({ url }) => { calls.push(`open ${url}`); },
      openApp: async (options) => {
        if (app.url === undefined) throw new ConfigurationError('APP_URL_REQUIRED', 'no app.url');
        if ((options as { restart?: boolean } | undefined)?.restart) calls.push('restart');
        calls.push(`open ${new URL(app.url).href}`);
      },
      reset: async () => { calls.push('reset'); },
    });
    return { engine, calls };
  }

  it('explores a URL through navigate when the handle has no openApp', async () => {
    const navigate = vi.fn(async () => undefined);
    const url = 'https://app.example.test/nested/';
    const { fixtures, steps } = await runtime(engineOf({ navigate, baseUrl: url }));
    await openInitialApp(fixtures.app);
    expect(navigate).toHaveBeenCalledWith({ url }, expect.objectContaining({ origin: 'test' }));
    expect(steps.all().map((step) => step.api)).toEqual(['screen.navigate']);
    await expect(fixtures.app.open()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it.each(['https://app.example.test/', 'file:///work/site/index.html'])('names %s when the handle can neither open nor navigate', async (url) => {
    const observe = vi.fn(async () => snapshot([]));
    const { fixtures, steps } = await runtime(engineOf({ observe, baseUrl: url }));
    await expect(openInitialApp(fixtures.app)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(`can neither open the app nor navigate to ${url}`),
    });
    expect(observe).not.toHaveBeenCalled();
    expect(steps.all()).toEqual([]);
  });

  it('restarts the app and reopens it after clearing storage', async () => {
    const { engine, calls } = steerable({ url: 'http://127.0.0.1:4599' });
    const { fixtures, steps } = await runtime(engine);
    await fixtures.app.open({ restart: true });
    await fixtures.context.storage.clear();
    await fixtures.app.open();
    expect(calls).toEqual(['restart', 'open http://127.0.0.1:4599/', 'reset', 'open http://127.0.0.1:4599/']);
    expect(steps.all().map((step) => [step.api, step.label])).toEqual([['app.open', '{ restart: true }'], ['context.storage.clear', ''], ['app.open', '']]);
  });

  it('shares one app with the context and exposes only the lifecycle and logs on a generic engine', async () => {
    const { engine } = steerable({ url: 'http://127.0.0.1:4599/app/' });
    const { fixtures } = await runtime(engine);
    expect(fixtures.app).toBe(fixtures.context.app);
    expect(Object.keys(fixtures.app).toSorted()).toEqual(['close', 'errors', 'logs', 'open']);
  });

  it('opens nothing on a surface without an address: a restart is APP_URL_REQUIRED, and opening after a clear fails the same way', async () => {
    const { engine, calls } = steerable({});
    const { fixtures } = await runtime(engine);
    await expect(fixtures.app.open({ restart: true })).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    await fixtures.context.storage.clear();
    await expect(fixtures.app.open()).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    expect(calls).toEqual(['reset']);
  });

  /** A device: no address, a pinned app `openApp` launches fresh, and links it opens (`navigate`); `links: false` is a desktop app's engine, which opens none. */
  function device(pinned = true, links = true) {
    const calls: string[] = [];
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => snapshot([]),
        ...(pinned ? { openApp: async () => { calls.push('restart'); } } : {}),
        ...(links ? { navigate: async ({ url }) => { calls.push(`navigate ${url}`); } } : {}),
      }),
    });
    return { engine, calls };
  }

  it('app.open() on a device launches the pinned app through openApp, as one app.open step', async () => {
    const { engine, calls } = device();
    const { fixtures, steps } = await runtime(engine);
    await fixtures.app.open();
    expect(calls).toEqual(['restart']);
    expect(steps.all().map((step) => [step.api, step.status])).toEqual([['app.open', 'passed']]);
  });

  it('refuses a secret in any argument before dispatching an engine keyboard method', async () => {
    const press = vi.fn(async () => undefined);
    const { fixtures } = await runtime(engineOf({ extend: () => ({ keyboard: (core) => ({ ...core, press }) }) }));
    const secret = secrets.get('pin');
    for (const args of [[secret], ['Enter', secret]]) {
      await expect(Reflect.apply(fixtures.screen.keyboard.press, fixtures.screen.keyboard, args)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    expect(press).not.toHaveBeenCalled();
  });

  it('validates core open options and spends the timeout before passing engine options on', async () => {
    const openApp = vi.fn(async (_given: unknown, _call: { timeoutMs: number }) => undefined);
    const { fixtures } = await runtime(engineOf({ openApp }));
    for (const invalid of [null, [], { restart: 'yes' }, { timeout: -1 }]) {
      await expect(fixtures.app.open(invalid as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(openApp).not.toHaveBeenCalled();
    await fixtures.app.open({ timeout: 123, restart: true });
    expect(openApp).toHaveBeenCalledWith({ restart: true }, expect.objectContaining({ timeoutMs: 123 }));
  });

  it('rejects a path from JavaScript without dispatching it or echoing credentials', async () => {
    const navigate = vi.fn(async () => undefined);
    const { fixtures, steps } = await runtime(engineOf({ navigate }));
    await expect(Reflect.apply(fixtures.app.open, fixtures.app, ['myapp://user:secret@example/test'])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.open() takes an options object, not a path: open one with screen.navigate(path)',
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(steps.all()).toEqual([]);
  });

  it('rejects a path without suggesting navigation on an engine that only launches apps', async () => {
    const openApp = vi.fn(async () => undefined);
    const { fixtures } = await runtime(engineOf({ openApp }));
    await expect(Reflect.apply(fixtures.app.open, fixtures.app, ['/x'])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.open() takes an options object, not a path',
    });
    expect(openApp).not.toHaveBeenCalled();
  });

  it('keeps URL credentials out of navigation steps, unreachable errors and their causes', async () => {
    const engine = engineOf({
      navigate: async ({ url }) => {
        throw new EngineError('APP_UNREACHABLE', 'ECONNREFUSED', { retryable: false, cause: new Error(url) });
      },
      baseUrl: 'https://example.test',
    });
    const { fixtures, steps } = await runtime(engine);
    const link = 'https://user:pw@example.test/verify?token=private#test';
    const error = await fixtures.screen.navigate(link).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'APP_UNREACHABLE', message: expect.stringContaining('https://example.test/verify (ECONNREFUSED)') });
    expect(String((error as Error).cause)).not.toMatch(/user:pw|private|#test/);
    for (const route of ['/@oskar', '/users/a@b.co']) await expect(fixtures.screen.navigate(route)).rejects.toMatchObject({ code: 'APP_UNREACHABLE' });
    expect(steps.all().map((step) => step.label)).toEqual(['https://example.test/verify', '/@oskar', '/users/a@b.co']);
    expect(JSON.stringify(steps.all())).not.toMatch(/user:pw|private|#test/);
  });

  it('guards frozen keyboard methods with their original receiver and keeps string coercion synchronous', async () => {
    const keys = Object.freeze({
      async press() { expect(this).toBe(keys); },
      async type() { expect(this).toBe(keys); },
    });
    const { fixtures } = await runtime(engineOf({ extend: () => ({ keyboard: () => keys }) }));
    const { keyboard } = fixtures.screen;
    expect(`${keyboard}`).toBe('[object Object]');
    await keyboard.press('Enter');
    await keyboard.type('text');
    await expect(keyboard.type(secrets.get('token') as never)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('guards prototype methods and preserves the keyboard receiver', async () => {
    class Keys {
      #sent: string[] = [];
      async press(key: string) { this.#sent.push(key); }
      async type(text: string) { this.#sent.push(text); }
      get sent() { return this.#sent; }
    }
    const keys = new Keys();
    const { fixtures } = await runtime(engineOf({ extend: () => ({ keyboard: () => keys }) }));
    await fixtures.screen.keyboard.press('Enter');
    await expect(fixtures.screen.keyboard.type(secrets.get('token') as never)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(keys.sent).toEqual(['Enter']);
  });

  it('keeps credentials out of default navigation labels without changing the URL sent to the engine', async () => {
    const { engine, calls } = device();
    const { fixtures, steps } = await runtime(engine);
    const links = ['myapp://user:secret@example/test', '/user:secret@example/test', '/test?token=secret#secret'];
    for (const link of links) await fixtures.screen.navigate(link);
    expect(calls).toEqual(links.map((link) => `navigate ${link}`));
    expect(steps.all().map((step) => step.label)).toEqual(['myapp://example/test', '', '/test']);
  });

  it('screen.navigate(path) on a device hands the path to the engine as written, which resolves it against its link base', async () => {
    const { engine, calls } = device();
    const { fixtures, steps } = await runtime(engine);
    await fixtures.screen.navigate('/orders');
    expect(calls).toEqual(['navigate /orders']);
    expect(steps.all().map((step) => [step.api, step.label, step.status])).toEqual([['screen.navigate', '/orders', 'passed']]);
  });

  it('supports screen.back on a handle with history but no navigation hook', async () => {
    const back = vi.fn(async () => undefined);
    const { fixtures } = await runtime(engineOf({ back }));
    await fixtures.screen.back();
    expect(back).toHaveBeenCalledOnce();
  });

  it('exposes the same public error codes to a test and its step report', async () => {
    const engine = engineOf({
      navigate: async () => undefined,
      back: async () => { throw new EngineError('NOT_ACTIONABLE', 'no earlier page', { retryable: false }); },
      closeApp: async () => { throw new EngineError('INVALID_STATE', 'already closed', { retryable: false }); },
    });
    const { fixtures, steps } = await runtime(engine);
    await expect(fixtures.screen.back()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'no earlier page' });
    await expect(fixtures.app.close()).rejects.toMatchObject({ code: 'APP_NOT_OPEN', message: 'already closed' });
    expect(steps.all().map((step) => step.error?.code)).toEqual(['ACTION_FAILED', 'APP_NOT_OPEN']);
  });

  it('rejects navigation and back with UNSUPPORTED_CAPABILITY on engines without them', async () => {
    const { engine, calls } = device(true, false);
    const { fixtures } = await runtime(engine);
    const refused = await fixtures.screen.navigate('/settings').then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('takes no path') });
    await expect(fixtures.screen.back()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(String((refused as Error).message)).not.toContain('linkBase');
    expect(calls).toEqual([]);
  });

  it('app.open() on an engine with no relaunch hook is UNSUPPORTED_CAPABILITY and says why', async () => {
    const { engine } = device(false);
    const { fixtures } = await runtime(engine);
    await expect(fixtures.app.open()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('no engine capability for opening the app'),
    });
  });

  it("app.open() keeps the engine's own reason it cannot launch", async () => {
    const reason = 'launching the app needs the build installed first with device.installApp()';
    const engine = engineOf({
      observe: async () => snapshot([]),
      openApp: async () => { throw new EngineError('UNSUPPORTED_CAPABILITY', reason, { retryable: false }); },
    });
    const { fixtures } = await runtime(engine);
    await expect(fixtures.app.open()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: reason });
  });
});

describe('coordinate input', () => {
  const box = { x: 100, y: 200, width: 50, height: 20 };
  function pointer(options: { rect?: false; hidden?: true } = {}) {
    const performed: string[] = [];
    const performedAt: string[] = [];
    const pointTimeouts: number[] = [];
    const locates: number[] = [];
    const observes: number[] = [];
    const node = {
      ref: { id: 'pad', revision: '' }, role: 'img', name: 'Pad',
      ...(options.rect === false ? {} : { rect: box }),
      ...(options.hidden === true ? { states: { hidden: true } } : {}),
    };
    const engine = engineOf({
      observe: async () => { observes.push(1); return snapshot([node]); },
      locate: async () => { locates.push(1); return [node]; },
      actions: { kinds: ['tap', 'scrollIntoView'] },
      perform: async (_ref, action) => { performed.push(action.kind); },
      pointerActions: { kinds: ['tap', 'doubleTap', 'swipeTo'] },
      performAt: async (point, action, operation) => {
        pointTimeouts.push(operation.timeoutMs);
        const duration = action.kind === 'swipeTo' && action.durationMs !== undefined ? ` for ${action.durationMs}ms` : '';
        const target = action.kind === 'swipeTo' ? ` -> ${action.target.x},${action.target.y}${duration}` : '';
        performedAt.push(`${action.kind} @ ${point.x},${point.y}${target}`);
      },
    });
    return { engine, performed, performedAt, locates, pointTimeouts, observes };
  }

  it('screen.tapAt dispatches a pointer tap at the viewport point, with no locate, and records the step', async () => {
    const { engine, performedAt, locates, observes } = pointer();
    const { fixtures, steps } = await runtime(engine);
    await fixtures.screen.tapAt({ x: 12.5, y: 40 });
    expect(performedAt).toEqual(['tap @ 12.5,40']);
    expect(locates).toEqual([]);
    expect(observes).toEqual([]);
    expect(steps.all().at(-1)).toMatchObject({ kind: 'screen', api: 'screen.tapAt', label: '(12.5, 40)', status: 'passed' });
  });

  it('resolves percentages against one viewport read and labels the step as written', async () => {
    // The fake engine's viewport is 1280 by 720 (tests/helpers/snapshot.ts).
    const { engine, performedAt, observes } = pointer();
    const { fixtures, steps } = await runtime(engine);
    await fixtures.screen.tapAt({ x: '50%', y: '25%' });
    const step = steps.all().at(-1);
    expect(step).toMatchObject({ api: 'screen.tapAt', label: '(50%, 25%)', status: 'passed' });
    expect(step?.events).toContainEqual(expect.objectContaining({ kind: 'engine', detail: 'tap at (640, 180)' }));
    expect(observes).toEqual([1]);
    await fixtures.screen.doubleTapAt({ x: '12.5%', y: 40 });
    await fixtures.screen.tapAt({ x: '100%', y: '100%' });
    await fixtures.screen.swipe({ from: { x: '50%', y: '90%' }, to: { x: '50%', y: 72 } });
    expect(performedAt).toEqual(['tap @ 640,180', 'doubleTap @ 160,40', 'tap @ 1279,719', 'swipeTo @ 640,648 -> 640,72']);
    expect(observes).toEqual([1, 1, 1, 1]);
  });

  it('refuses a malformed or out-of-range percentage before reading the screen', async () => {
    const { engine, performedAt, observes } = pointer();
    const { fixtures } = await runtime(engine);
    for (const x of ['50', '120%', '-5%', '1e2%']) {
      await expect(fixtures.screen.tapAt({ x, y: 1 } as never)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: `tapAt takes a percentage from '0%' through '100%', got ${JSON.stringify(x)}`,
      });
    }
    expect(observes).toEqual([]);
    expect(performedAt).toEqual([]);
  });

  it('screen.doubleTapAt dispatches a bare double tap and records the step', async () => {
    const { engine, performedAt, locates, pointTimeouts } = pointer();
    const { fixtures, steps } = await runtime(engine, { actionTimeout: 5_000 });
    await fixtures.screen.doubleTapAt({ x: 12.5, y: 40 }, { timeout: 1_000 });
    expect(performedAt).toEqual(['doubleTap @ 12.5,40']);
    expect(pointTimeouts[0]).toBeGreaterThan(0);
    expect(pointTimeouts[0]).toBeLessThanOrEqual(1_000);
    expect(locates).toEqual([]);
    expect(steps.all().at(-1)).toMatchObject({
      kind: 'screen', api: 'screen.doubleTapAt', label: '(12.5, 40)', status: 'passed',
    });
  });

  it('rejects a point off the plane and an unknown option before any engine call', async () => {
    const { engine, performedAt } = pointer();
    const { fixtures } = await runtime(engine);
    for (const method of ['tapAt', 'doubleTapAt'] as const) {
      for (const point of [{ x: Number.NaN, y: 1 }, { x: Number.POSITIVE_INFINITY, y: 1 }, { x: 1 }, { x: true, y: 2 }, undefined]) {
        await expect(fixtures.screen[method](point as never)).rejects.toMatchObject({
          code: 'INVALID_ARGUMENT', message: `${method} requires a point { x, y } of finite numbers or percentages`,
        });
      }
      await expect(fixtures.screen[method]({ x: '1', y: 2 } as never)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: `${method} takes a percentage from '0%' through '100%', got "1"`,
      });
      await expect(fixtures.screen[method]({ x: -1, y: 0 })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: `${method} requires a point { x, y } of non-negative numbers`,
      });
      await expect(fixtures.screen[method]({ x: 1, y: 1 }, { force: true } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(() => fixtures.screen.getByLabel('Pad').tap({ position: { x: -1, y: 0 } })).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'tap position requires a point { x, y } of non-negative numbers' }),
    );
    expect(performedAt).toEqual([]);
  });

  it('fails UNSUPPORTED_CAPABILITY without a pointer tap, before the locator is resolved', async () => {
    const locates: number[] = [];
    const observes: number[] = [];
    const engine = engineOf({
      observe: async () => { observes.push(1); return snapshot([]); },
      locate: async () => { locates.push(1); return [{ ref: { id: 'pad', revision: '' }, role: 'img', name: 'Pad', rect: box }]; },
      actions: { kinds: ['tap'] },
      perform: async () => undefined,
    });
    const { fixtures } = await runtime(engine);
    const unsupported = {
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'the "tap" action at a point is not available on this target: its engine declares no pointer actions',
    };
    await expect(fixtures.screen.tapAt({ x: 1, y: 1 })).rejects.toMatchObject(unsupported);
    await expect(fixtures.screen.tapAt({ x: '50%', y: '50%' })).rejects.toMatchObject(unsupported);
    expect(observes).toEqual([]);
    await expect(fixtures.screen.doubleTapAt({ x: 1, y: 1 })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('the "doubleTap" action at a point'),
    });
    await expect(fixtures.screen.getByLabel('Pad').tap({ position: { x: 1, y: 1 } })).rejects.toMatchObject(unsupported);
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 }, to: { x: 1, y: 9 } })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('the "swipeTo" action at a point'),
    });
    expect(locates).toEqual([]);
    await fixtures.screen.getByLabel('Pad').tap();
    expect(locates).toEqual([1]);
  });

  it.each([
    ['hidden', { hidden: true }],
    ['has no box', { rect: false }],
  ] as const)('waits for a node that is %s and fails LOCATOR_NOT_FOUND at the deadline', async (_case, options) => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    try {
      const { engine, performedAt } = pointer(options);
      const { fixtures } = await runtime(engine);
      await expect(fixtures.screen.getByLabel('Pad').tap({ position: { x: 1, y: 1 }, timeout: 250 })).rejects.toMatchObject({
        code: 'LOCATOR_NOT_FOUND',
        message: expect.stringContaining('did not become visible with a box'),
        details: expect.objectContaining({ waitedMs: expect.any(Number) }),
      });
      expect(performedAt).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('screen.swipe({ from, to }) dispatches a pointer swipe along the path; a direction still needs the swipe action', async () => {
    const { engine, performedAt, observes } = pointer();
    const { fixtures, steps } = await runtime(engine);
    await fixtures.screen.swipe({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 } });
    expect(performedAt).toEqual(['swipeTo @ 10,20 -> 10,300']);
    expect(observes).toEqual([]);
    expect(steps.all().at(-1)).toMatchObject({ kind: 'screen', api: 'screen.swipe', label: '(10, 20) → (10, 300)', status: 'passed' });
    await fixtures.screen.swipe({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, duration: 400 });
    expect(performedAt.at(-1)).toEqual('swipeTo @ 10,20 -> 10,300 for 400ms');
    await fixtures.screen.swipe({ from: { x: 540, y: 1560 }, to: { x: 540, y: 840 }, duration: 300 });
    expect(performedAt.at(-1)).toEqual('swipeTo @ 540,1560 -> 540,840 for 300ms');
    expect(steps.all().at(-1)).toMatchObject({ kind: 'screen', api: 'screen.swipe', label: '(540, 1560) → (540, 840)', status: 'passed' });
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, duration: 0 } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe duration must be an integer from 16 through 10000, got 0',
    });
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, duration: 15 } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe duration must be an integer from 16 through 10000, got 15',
    });
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, duration: 10_001 } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe duration must be an integer from 16 through 10000, got 10001',
    });
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, duration: 1.5 } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe duration must be an integer from 16 through 10000, got 1.5',
    });
    await expect(fixtures.screen.swipe({ direction: 'up', to: { x: 1, y: 1 } } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('swipe options has no key "direction"'),
    });
    await expect(fixtures.screen.swipe({ direction: 'up', duration: 15 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe duration must be an integer from 16 through 10000, got 15',
    });
    await expect(fixtures.screen.swipe({ from: { x: 1, y: 1 } } as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'swipe to requires a point { x, y } of finite numbers or percentages',
    });
    await expect(fixtures.screen.swipe({ direction: 'up' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(performedAt).toEqual([
      'swipeTo @ 10,20 -> 10,300',
      'swipeTo @ 10,20 -> 10,300 for 400ms',
      'swipeTo @ 540,1560 -> 540,840 for 300ms',
    ]);
  });
});

describe('assert evidence under a custom executor', () => {
  const judging: StepExecutor = {
    name: 'judging',
    version: '1',
    runStep: async (step) => {
      await step.observe();
      return { status: 'passed', summary: 'holds' };
    },
  };
  const blind: StepExecutor = { name: 'blind', version: '1', runStep: async () => ({ status: 'passed', summary: 'holds' }) };
  const engineWith = (screenshot: () => Promise<Blob>) => engineOf({ observe: async () => snapshot([]), artifacts: { screenshot } });

  it('attaches the screenshot the engine delivers after the verdict', async () => {
    const screenshot = vi.fn(async () => PNG);
    const { fixtures, steps, registerArtifact } = await runtime(engineWith(screenshot), { agents: { default: { executor: judging } } });
    await fixtures.agent.assert('the screen holds');
    expect(screenshot).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ origin: 'agent' }));
    expect(registerArtifact).toHaveBeenCalledExactlyOnceWith('screenshot', path.join('screenshots', '001-assert.png'));
    expect(steps.all().at(-1)).toMatchObject({ api: 'agent.assert', status: 'passed', artifacts: ['artifact'] });
  });

  it('captures no evidence for a verdict the executor reached without observing the screen', async () => {
    const screenshot = vi.fn(async () => PNG);
    const { fixtures, steps, registerArtifact } = await runtime(engineWith(screenshot), { agents: { default: { executor: blind } } });
    await fixtures.agent.assert('the screen holds');
    expect(screenshot).not.toHaveBeenCalled();
    expect(registerArtifact).not.toHaveBeenCalled();
    expect(steps.all().at(-1)).toMatchObject({ api: 'agent.assert', status: 'passed', artifacts: [] });
  });

  it('abandons a screenshot the engine never delivers at the operation budget, not the step timeout, and keeps the verdict', async () => {
    vi.useFakeTimers();
    try {
      const screenshot = vi.fn(() => new Promise<never>(() => {}));
      const { fixtures, steps, registerArtifact } = await runtime(engineWith(screenshot), {
        agents: { default: { executor: judging } },
        actionTimeout: 200,
      });
      let settled = false;
      const asserting = fixtures.agent.assert('the screen holds', { timeout: 2_000 }).then(() => {
        settled = true;
      });
      // The executor observes first; the capture starts once it has judged.
      for (let waited = 0; screenshot.mock.calls.length === 0 && waited < 1_000; waited += 1) await vi.advanceTimersByTimeAsync(1);
      expect(screenshot).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ origin: 'agent', timeoutMs: 200 }));
      // The capture is bounded by the operation budget: actionTimeout, capped by the step clock.
      await vi.advanceTimersByTimeAsync(199);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await asserting;
      expect(registerArtifact).not.toHaveBeenCalled();
      expect(steps.all().at(-1)).toMatchObject({ api: 'agent.assert', status: 'passed', artifacts: [] });
    } finally {
      vi.useRealTimers();
    }
  });
});
