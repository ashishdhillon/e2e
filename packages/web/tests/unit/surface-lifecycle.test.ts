/** Handles isolate callbacks and retain finalized artifacts after setup failure. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { secrets } from '@e2e-dev/core';
import type { Browser, Dialog, Route } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoRecorder as ChromiumVideo } from '../../src/chromium/video.ts';
import { launchChromium } from '../../src/chromium/launch.ts';
import { CdpPage } from '../../src/chromium/page.ts';
import { browserApp } from '@e2e-dev/dom';
import { WebWorker, webSettings } from '../../src/worker.ts';
import { createBrowser } from '../../src/browser.ts';
import { chromiumOf, fakeChromium, driverOf, call, openHandle, startWorker, testStep, type OpenedHandle, type RecordedStep, type AnySurface, type AnyWorker, playwrightOf } from '../helpers/harness.ts';

const acquire = vi.hoisted(() => vi.fn());
vi.mock('../../src/browser-connection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/browser-connection.ts')>()),
  BrowserConnection: class { acquire = acquire; dispose = async () => undefined; },
  connectCdp: vi.fn(),
}));

const operation = () => call({ timeoutMs: 1_000 });
let worker: AnyWorker;
let opened: OpenedHandle;
let surface: AnySurface;
vi.mock('../../src/chromium/launch.ts', () => ({ launchChromium: vi.fn() }));

describe('Chromium lifecycle', () => {
  let browser: ReturnType<typeof fakeChromium>;

  beforeEach(async () => {
    browser = fakeChromium('default');
    vi.mocked(launchChromium).mockResolvedValue(browser);
    vi.spyOn(CdpPage.prototype, 'navigate').mockResolvedValue(undefined);
    ({ worker } = await startWorker({ app: { url: 'http://127.0.0.1:3000/' } }));
    opened = await openHandle(worker);
    surface = opened.handle;
  });

  afterEach(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(1_000) });
    vi.restoreAllMocks();
  });

  it('disposes a context that finishes opening after the launch was cancelled', async () => {
    const controller = new AbortController();
    const { connection } = browser;
    const send = connection.send.bind(connection);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const commands = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
      const result = await send(method, params, session);
      if (method === 'Target.createBrowserContext') {
        controller.abort();
        await held;
      }
      return result;
    });
    await expect(openHandle(worker, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith('Target.disposeBrowserContext', { browserContextId: 'context-2' }, ''));
    expect(chromiumOf(surface).cookieJar().browserContextId).toBe('context-1');
  });

  it('releases a replacement context when disposal overtakes reset', async () => {
    const { connection } = browser;
    const send = connection.send.bind(connection);
    const commands = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
      const result = await send(method, params, session);
      if (method === 'Target.createBrowserContext') await opened.close();
      return result;
    });
    await expect(surface.reset(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(commands).toHaveBeenCalledWith('Target.disposeBrowserContext', { browserContextId: 'context-2' }, '');
    expect(() => chromiumOf(surface).cookieJar()).toThrow(/^the context this browser belongs to has closed$/);
  });

  it('keeps the close in turn through video finalization even when the caller times out', async () => {
    await surface.openApp(undefined, operation());
    let resolveHeld!: (value: void) => void;
    const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
    using closing = vi.spyOn(ChromiumVideo.prototype, 'pageClosing').mockReturnValueOnce(held);
    await expect(surface.closeApp(call({ timeoutMs: 10 }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(closing).toHaveBeenCalledOnce();
    expect(chromiumOf(surface).openTabs()).toEqual([]);
    const reopened = surface.openApp(undefined, operation());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(chromiumOf(surface).openTabs()).toEqual([]);
    resolveHeld();
    await reopened;
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
    expect(chromiumOf(surface).shownTab()).toBe(chromiumOf(surface).openTabs()[0]);
  });

  it('holds the lifecycle queue while storage.set reads its blob', async () => {
    await surface.openApp(undefined, operation());
    let release!: (text: string) => void;
    const reading = new Promise<string>((resolve) => { release = resolve; });
    const data = new Blob();
    vi.spyOn(data, 'text').mockReturnValue(reading);
    const restoring = expect(surface.storage!.set({ data }, operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    const closing = surface.closeApp(operation());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
    release('invalid');
    await restoring;
    await closing;
    expect(chromiumOf(surface).openTabs()).toEqual([]);
  });

  it.each(['first timeout', 'background timeout', 'background close'])('retires a late page after %s', async (scenario) => {
    if (scenario !== 'first timeout') await surface.openApp(undefined, operation());
    const close = vi.spyOn(CdpPage.prototype, 'close');
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const requested = new Promise<void>((resolve) => { started = resolve; });
    const attach = CdpPage.attach.bind(CdpPage);
    vi.spyOn(CdpPage, 'attach').mockImplementationOnce(async (options) => {
      started();
      await held;
      return attach(options);
    });
    const budget = call({ timeoutMs: scenario === 'background close' ? 1_000 : 30 });
    const opening = scenario === 'first timeout' ? surface.openApp(undefined, budget) : surface.screens.open!(budget);
    const rejected = expect(opening).rejects.toBeInstanceOf(Error);
    await requested;
    if (scenario === 'background close') await surface.closeApp(operation());
    else await rejected;
    release();
    await rejected;
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(chromiumOf(surface).openTabs()).toHaveLength(scenario === 'background timeout' ? 1 : 0);
    await surface.openApp(undefined, operation());
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
  });

  it('guards keyboard input and removes credentials from screen.navigate labels', async () => {
    const steps: RecordedStep[] = [];
    const { shown } = driverOf(surface, steps);
    await expect(shown.keyboard.type(secrets.get('token') as never)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await shown.navigate('https://user:pw@example.test/verify?token=private#test');
    await shown.navigate('/@oskar');
    expect(steps.map((step) => step.label)).toEqual(['https://example.test/verify', '/@oskar']);
  });

  it('says the context closed when a handle is read after it was disposed', async () => {
    await opened.close();
    expect(() => chromiumOf(surface).cookieJar()).toThrow(/^the context this browser belongs to has closed$/);
  });
});

describe('Playwright callbacks, recorder and input dispatch', () => {
  let registered: ((route: Route) => Promise<void>) | undefined;
  let browser: Browser;
  let focus: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let press: ReturnType<typeof vi.fn<(key: string) => Promise<void>>>;
  let type: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  let attach: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  let send: ReturnType<typeof vi.fn<(method: string, params: { type: string; key: string }) => Promise<void>>>;

  beforeEach(async () => {
    registered = undefined;
    focus = vi.fn(async () => true);
    press = vi.fn(async (_key: string) => undefined);
    type = vi.fn(async (_text: string) => undefined);
    send = vi.fn(async (_method: string, _params: { type: string; key: string }) => undefined);
    attach = vi.fn(async () => ({ send, detach: async () => undefined }));
    const page = {
      // The tab listeners the session installs on every page it shows.
      on: () => undefined,
      once: () => undefined,
      isClosed: () => false,
      close: async () => undefined,
      goto: async () => undefined,
      viewportSize: () => ({ width: 1280, height: 720 }),
      frames: () => [{ evaluate: focus }],
      keyboard: { press, type },
      context: () => ({ newCDPSession: attach }),
      screencast: {
        start: async ({ path: file, onFrame }: { path: string; onFrame?: () => void }) => { writeFileSync(file, 'recording'); onFrame?.(); },
        stop: async () => undefined,
      },
    };
    browser = {
      isConnected: () => true,
      newContext: vi.fn(async () => ({
        addInitScript: async () => undefined,
        pages: () => [],
        setDefaultTimeout: () => undefined,
        on: () => undefined,
        route: async (_predicate: unknown, handler: (route: Route) => Promise<void>) => { registered = handler; },
        close: async () => undefined,
        newPage: async () => page,
      })),
    } as unknown as Browser;
    acquire.mockResolvedValue(browser);
    worker = await WebWorker.start(webSettings({}, undefined), {
      projectRoot: process.cwd(), signal: new AbortController().signal, headed: false, onEvent() {},
    }, browserApp('http://127.0.0.1:3000/'));
    opened = await openHandle(worker);
    surface = opened.handle;
  });

  afterEach(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(1_000) });
  });

  it.each(['dialog', 'route'] as const)('keeps a late %s failure on the handle that registered it', async (kind) => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let pending: Promise<void>;
    if (kind === 'dialog') {
      surface.dialogs.add(async () => { await waiting; throw new Error('old handler failed'); });
      pending = surface.dialogs.dispatch({ type: () => 'confirm', message: () => 'old', dismiss: async () => undefined } as unknown as Dialog);
    } else {
      const fixture = createBrowser(playwrightOf(surface), testStep(), (url) => url).members;
      await fixture.route('**/*', async () => { await waiting; throw new Error('old handler failed'); });
      pending = registered!({
        request: () => ({ postData: () => null, url: () => 'https://example.test/', method: () => 'GET', headers: () => ({}) }),
        abort: async () => undefined,
      } as unknown as Route);
    }
    await opened.close();
    const next = await openHandle(worker);
    release();
    await pending;
    expect(opened.errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/old handler failed/) })]);
    expect(next.errors).toEqual([]);
    await expect(next.handle.guard(operation(), 'next handle', async () => 'clean')).resolves.toBe('clean');
  });

  it('collects saved video segments after ordinary context replacement fails', async () => {
    await surface.artifacts.startVideo!(operation());
    await surface.navigate({ url: 'https://example.test/' }, operation());
    vi.mocked(browser.newContext).mockRejectedValueOnce(new Error('replacement failed'));
    await expect(surface.reset(operation())).rejects.toThrow(/replacement failed/);
    const videos = await surface.artifacts.stopVideo!(operation());
    expect(videos).toHaveLength(1);
    const [video] = videos;
    if (video === undefined || !('data' in video)) throw new Error('expected one video file');
    expect(await video.data.text()).toBe('recording');
    expect(readFileSync(path.join(surface.dir, 'video.webm'), 'utf8')).toBe('recording');
    await expect(surface.navigate({ url: 'https://example.test/' }, operation())).rejects.toThrow(/replacement failed/);
  });

  it.each(['focus', 'select-all', 'delete'] as const)('stops remaining typing after cancellation during %s', async (stage) => {
    await surface.navigate({ url: 'https://example.test/' }, operation());
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    if (stage === 'focus') {
      focus.mockImplementationOnce(async () => { entered(); await paused; return true; });
    } else {
      press.mockImplementation(async (key) => {
        if (key === (stage === 'select-all' ? 'ControlOrMeta+A' : 'Delete')) { entered(); await paused; }
      });
    }
    const controller = new AbortController();
    const pending = surface.keyboard.type({ text: 'replacement', replace: true }, { ...operation(), signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    try {
      await reached;
      controller.abort();
      await rejected;
    } finally {
      release();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    const expected = stage === 'focus' ? [] : stage === 'select-all' ? ['ControlOrMeta+A'] : ['ControlOrMeta+A', 'Delete'];
    expect(press.mock.calls.map(([key]) => key)).toEqual(expected);
    expect(type).not.toHaveBeenCalled();
  });

  it('rejects a focus read from a context replaced before typing dispatches', async () => {
    await surface.navigate({ url: 'https://example.test/' }, operation());
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    focus.mockImplementationOnce(async () => { entered(); await paused; return true; });
    const pending = surface.keyboard.type({ text: 'replacement', replace: true }, operation());
    const rejected = expect(pending).rejects.toMatchObject({ code: 'NODE_STALE' });
    try {
      await reached;
      await surface.reset(operation());
    } finally {
      release();
    }
    await rejected;
    expect(press).not.toHaveBeenCalled();
    expect(type).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', 'CANCELLED'],
    ['past its deadline', 'ACTION_MAY_HAVE_COMMITTED'],
    ['on a replaced context', 'NODE_STALE'],
  ] as const)('sends no key of a character press when its CDP session opens %s', async (ending, code) => {
    await surface.navigate({ url: 'https://example.test/' }, operation());
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    attach.mockImplementationOnce(async () => { entered(); await paused; return { send, detach: async () => undefined }; });
    const controller = new AbortController();
    const pending = surface.keyboard.press({ key: 'é' }, { ...operation(), signal: controller.signal, ...(ending === 'past its deadline' ? { timeoutMs: 50 } : {}) });
    const rejected = expect(pending).rejects.toMatchObject({ code });
    try {
      if (ending !== 'past its deadline') await reached;
      if (ending === 'cancelled') controller.abort();
      if (ending === 'on a replaced context') await surface.reset(operation());
      else await rejected;
    } finally {
      release();
    }
    await rejected;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send).not.toHaveBeenCalled();
  });

  it('scopes the basic-auth credentials the handle opens with to the app origin', async () => {
    const protectedWorker = await WebWorker.start(webSettings({}, undefined), {
      projectRoot: process.cwd(), signal: new AbortController().signal, headed: false, onEvent() {},
    }, { ...browserApp('http://127.0.0.1:3000/'), basicAuth: { username: 'ada', password: 'passphrase' } });
    const protectedHandle = await openHandle(protectedWorker);
    try {
      expect(vi.mocked(browser.newContext).mock.lastCall?.[0]).toMatchObject({ httpCredentials: [{ username: 'ada', password: 'passphrase', origin: 'http://127.0.0.1:3000' }] });
    } finally {
      await protectedHandle.close();
      await protectedWorker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });
});
