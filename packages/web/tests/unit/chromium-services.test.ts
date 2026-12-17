import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { EngineError, type EngineCall, type EngineEvent } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import { chromium, firefox, webkit } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CdpPageLogTracker, installCdpAppLog } from '../../src/chromium/app-log.ts';
import type { Connection, Session } from '../../src/chromium/cdp/connection.ts';
import { clearCookies, getCookies, setCookies } from '../../src/chromium/cookies.ts';
import { CdpDownloadManager } from '../../src/chromium/downloads.ts';
import { Ffmpeg } from '../../src/chromium/ffmpeg.ts';
import * as launch from '../../src/chromium/launch.ts';
import { CdpNetworkManager } from '../../src/chromium/network.ts';
import { attachPersistentChromium } from '../../src/chromium/recovery.ts';
import { exportStorageState, importStorageState } from '../../src/chromium/storage.ts';
import { TargetRouter } from '../../src/chromium/targets.ts';
import { VideoRecorder } from '../../src/chromium/video.ts';
import { web } from '../../src/index.ts';
import * as install from '../../src/install.ts';
import { selectorNode } from '../../src/locators.ts';
import { parseStorageState, restoreStorage, serializeStorageState } from '../../src/storage-state.ts';
import { BackgroundHandlers } from '../../src/support.ts';
import { chromiumOf, driverOf, openHandle, startWorker, testPage } from '../helpers/harness.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';

/** A second port on the same host must never receive a challenge response. */
async function listen() {
  const hits: string[] = [];
  const auth: (string | undefined)[] = [];
  const preflights: { url: string; method?: string; headers?: string }[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/cors-dynamic') {
      const origin = req.headers.origin;
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      if (req.method === 'OPTIONS') {
        const requested = req.headers['access-control-request-headers'];
        const method = req.headers['access-control-request-method'];
        preflights.push({ url: req.url, ...(method === undefined ? {} : { method }), ...(requested === undefined ? {} : { headers: requested }) });
        res.setHeader('Access-Control-Allow-Methods', method ?? 'GET, POST');
        if (requested) res.setHeader('Access-Control-Allow-Headers', requested);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ headers: req.headers, method: req.method }));
      return;
    }
    if (req.url === '/bearer' || req.url === '/unchallenged') {
      auth.push(req.headers.authorization);
      if (req.url === '/bearer') res.setHeader('WWW-Authenticate', 'Bearer realm="basic"');
      res.writeHead(401);
      res.end('denied');
      return;
    }
    if (req.url === '/auth' || req.url === '/refuse') {
      if (req.url === '/auth') auth.push(req.headers.authorization);
      if (req.url === '/refuse' || req.headers.authorization !== 'Basic YTpi') {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="local"' });
        res.end('denied');
        return;
      }
    }
    if (req.url === '/bytes') {
      req.pipe(res);
    } else if (req.url === '/compressed') {
      const body = gzipSync('żółw');
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.length });
      res.end(body);
    } else if (req.url === '/encoded') {
      res.writeHead(200, { 'Content-Encoding': 'custom' });
      res.write('opaque');
      res.end();
    } else if (req.url === '/dedicated.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`onmessage = () => fetch('/offline').then(() => postMessage('online'), () => postMessage('offline'));
        Promise.all([fetch('/worker-data').then(r => r.text()), fetch('/echo').then(r => r.json())])
          .then(([body, echo]) => postMessage([body, echo.headers['x-gate']]))`);
    } else if (req.url === '/worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end("console.log('worker started')");
    } else if (req.url === '/cross') {
      const dest = req.headers.host === new URL(app.origin).host ? other : app;
      res.writeHead(302, { Location: dest.origin + '/echo' });
      res.end();
    } else if (req.url === '/pending') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="pending.txt"' });
      res.write(Buffer.alloc(16_384));
    } else if (req.url === '/download') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="my file.txt"' });
      res.end('contents');
    } else if (req.url === '/endless') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('waiting for cancellation');
    } else if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('start');
      setTimeout(() => res.end('end'), 150);
    } else if (req.url === '/cut') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '999' });
      res.write('start');
      setTimeout(() => res.destroy(), 50);
    } else if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/echo' });
      res.end();
    } else if (req.url === '/bad' || req.url === '/favicon.ico') {
      res.writeHead(404);
      res.end();
    } else if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>test</body></html>');
    } else {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ headers: req.headers, method: req.method, body }));
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, auth, preflights, server };
}

let chrome: RemoteChrome;
let app: Awaited<ReturnType<typeof listen>>;
let other: typeof app;
let connection: Connection;
let root: Session;
let dir: string;
let contextId: string;
let targetId: string;
let session: Session;
const contexts: string[] = [];
const resolveUrl = (url: string) => new URL(url, app.origin).href;
const call = (timeoutMs = 5000): EngineCall => ({ timeoutMs, origin: 'test', signal: new AbortController().signal });

/** Creates a sibling context on the same debugging connection. */
async function context() {
  const { browserContextId } = await root.send('Target.createBrowserContext');
  contexts.push(browserContextId);
  return browserContextId;
}

/** Attaches an independent page without enabling Runtime until logging is ready. */
async function page(browserContextId?: string) {
  const created = await root.send('Target.createTarget', { url: 'about:blank', ...(browserContextId === undefined ? {} : { browserContextId }) });
  const { sessionId } = await root.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  const attached = connection.session(sessionId);
  await Promise.all([attached.send('Page.enable'), attached.send('Network.enable')]);
  return { targetId: created.targetId, session: attached };
}

/** Waits for a complete document before running page-side assertions. */
async function navigate(tab: Session, url = app.origin) {
  await Promise.all([tab.once('Page.loadEventFired'), tab.send('Page.navigate', { url })]);
}

/** Fails the test on browser-side exceptions. */
async function evaluate(expression: string, tab = session): Promise<unknown> {
  const { result, exceptionDetails } = await tab.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

/** Loads and attaches a cross-site iframe under site isolation. */
async function otherFrame(tab: Session) {
  const url = other.origin.replace('127.0.0.1', 'localhost');
  await evaluate(`new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.onload = () => resolve(true);
    frame.src = ${JSON.stringify(url)};
    document.body.append(frame);
  })`, tab);
  const { targetInfos } = await root.send('Target.getTargets');
  const frame = targetInfos.find((info) => info.type === 'iframe' && info.url === url + '/');
  if (frame === undefined) throw new Error('cross-site frame did not receive a target');
  const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  const frameSession = connection.session(sessionId);
  await frameSession.send('Network.enable');
  return frameSession;
}

/** Installs routing on all pages of this test's context. */
function network(protectedApp = false) {
  const errors: unknown[] = [];
  const manager = new CdpNetworkManager({
    handlers: new BackgroundHandlers((error) => errors.push(error)),
    resolveUrl, projectPath: (file) => path.join(dir, file), credentialScope: new Set([app.origin]),
    ...(protectedApp ? { headers: { 'X-Gate': 'open' }, basicAuth: { username: 'a', password: 'b' } } : {}),
    step: (_options, run) => (...args) => run(call(), ...args),
  });
  return { manager, errors };
}

beforeAll(async () => {
  chrome = await launchRemoteChrome(['--site-per-process']);
  connection = (await launch.connectChromium({ endpoint: chrome.endpoint }, call())).connection;
  root = connection.root;
  [app, other] = await Promise.all([listen(), listen()]);
});

beforeEach(async () => {
  app.auth.length = other.auth.length = 0;
  dir = await mkdtemp(path.join(tmpdir(), 'chromium-services-'));
  contextId = await context();
  ({ session, targetId } = await page(contextId));
});

afterEach(async () => {
  for (const browserContextId of contexts.splice(0)) await root.send('Target.disposeBrowserContext', { browserContextId });
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  connection?.close();
  app?.server.close();
  other?.server.close();
  if (chrome) await closeRemoteChrome(chrome);
});

describe('direct Chromium services', () => {
  it.each([false, '/headless-shell'] as const)('probes the build that failed to launch with shell %s', async (executable) => {
    const cause = new EngineError('ENGINE_FAILURE', 'Chromium exited before it answered', { retryable: false });
    using start = vi.spyOn(launch, 'launchChromium').mockRejectedValueOnce(cause);
    using shell = vi.spyOn(install, 'installedExecutable').mockResolvedValue(executable);
    using probe = vi.spyOn(install, 'missingBrowserLibraries').mockResolvedValueOnce(['libnss3.so']);
    await expect(startWorker()).rejects.toMatchObject({
      cause, code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/libnss3\.so.*npx @e2e-dev\/web install chromium --with-deps.*\nlaunch error: Chromium exited/),
    });
    expect(start).toHaveBeenCalledOnce();
    expect(shell).toHaveBeenCalledWith('chromium', process.env, false);
    expect(probe).toHaveBeenCalledWith('chromium', process.env, !executable, expect.anything());
  });

  it('closes the remaining tabs even when the first close fails', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      await testPage(surface);
      const first = surface.target(undefined).page;
      const second = await surface.openTab(call().signal);
      vi.spyOn(first, 'close').mockRejectedValueOnce(new Error('first close failed'));
      await expect(surface.closeApp(call())).rejects.toThrow('first close failed');
      await vi.waitFor(() => expect(second.page.isClosed()).toBe(true));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('disposes the browser context even when a session never finishes detaching', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      await testPage(surface);
      const tab = surface.target(undefined).page;
      vi.spyOn(surface.network(), 'detachSession').mockReturnValueOnce(new Promise(() => {}));
      await opened.close();
      await vi.waitFor(() => expect(tab.isClosed()).toBe(true));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('waits on in-flight dispose without rethrowing prior cleanup failures on a second caller', async () => {
    const ownChrome = await launchRemoteChrome();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const release = vi.fn(async () => {
      await gate;
      throw new Error('lease release failed');
    });
    const engine = web({
      app: { url: app.origin },
      browser: {
        name: 'test-provider',
        scope: 'attempt',
        acquire: async () => ({ id: 'lease-1', cdpEndpoint: ownChrome.endpoint }),
        release,
      },
    });
    const prepared = await engine.provision!({
      runId: 'run-1',
      targetName: 'web',
      projectRoot: process.cwd(),
      headed: false,
      demand: 1,
      signal: new AbortController().signal,
      onEvent() {},
    });
    const resource = prepared.resources?.[0];
    const { worker } = await startWorker(engine, resource === undefined ? {} : { resource });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      const first = surface.dispose({ signal: AbortSignal.timeout(5_000) });
      const second = surface.dispose({ signal: AbortSignal.timeout(5_000) });
      let secondDone = false;
      void second.then(() => { secondDone = true; });
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(secondDone).toBe(false);
      releaseGate();
      await expect(first).rejects.toThrow('lease release failed');
      await expect(second).resolves.toBeUndefined();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
      await prepared.dispose?.({ signal: AbortSignal.timeout(10_000) });
      await closeRemoteChrome(ownChrome);
    }
  });

  it('retries screenshot capture with fresh masks when a child iframe navigates inside the capture window, without retrying invalid clips', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      const tab = await testPage(surface);
      await tab.setContent('<style>body{margin:0;background:white}</style><iframe id="sub" style="display:block;width:300px;height:120px;border:0" srcdoc="<p>v1</p>"></iframe>');
      const cdpPage = surface.target(undefined).page;
      await vi.waitFor(() => expect(cdpPage.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2));
      const childBefore = cdpPage.frames().find((frame) => frame.frameId !== cdpPage.mainFrame)!;
      const beforeWorldId = childBefore.mainWorldId;
      const origSend = cdpPage.session.send.bind(cdpPage.session) as (method: string, params?: unknown) => Promise<unknown>;
      let captureCount = 0;
      using sendSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.captureScreenshot') {
          captureCount += 1;
          if (captureCount === 1) {
            await tab.evaluate(
              `document.getElementById('sub').srcdoc = '<body style="margin:0;background:white"><input type="password" value="topsecret" style="position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;background:white"></body>'`,
            );
            await vi.waitFor(() => {
              const now = cdpPage.frame(childBefore.frameId);
              expect(now?.mainWorldId).toBeDefined();
              expect(now?.mainWorldId).not.toBe(beforeWorldId);
            });
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      const image = await opened.handle.artifacts!.screenshot!({}, call());
      expect(captureCount).toBe(2);
      const png = decodePng(await blobBytes(image));
      const [r, g, b] = png.pixelAt(150, 60);
      expect([r, g, b]).toEqual([0, 0, 0]);
      sendSpy.mockRestore();

      // A real invalid-clip error must fail on the first attempt with INVALID_ARGUMENT even when a child iframe changes mid-attempt.
      let layoutMetricsCount = 0;
      const worldBeforeClip = cdpPage.frame(childBefore.frameId)?.mainWorldId;
      using clipSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.getLayoutMetrics') {
          layoutMetricsCount += 1;
          if (layoutMetricsCount === 1) {
            await tab.evaluate(`document.getElementById('sub').srcdoc = '<p>clip-nav</p>'`);
            await vi.waitFor(() => {
              const now = cdpPage.frame(childBefore.frameId);
              expect(now?.mainWorldId).toBeDefined();
              expect(now?.mainWorldId).not.toBe(worldBeforeClip);
            });
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      await expect(
        opened.handle.artifacts!.screenshot!({ clip: { x: 99_999, y: 99_999, width: 10, height: 10 } }, call(2_000)),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(layoutMetricsCount).toBe(1);
      clipSpy.mockRestore();

      // If a first capture is withheld by a child-frame change and the retry's captureScreenshot times out, preserve the withhold reason.
      let timeoutAttempts = 0;
      const worldBeforeTimeout = cdpPage.frame(childBefore.frameId)?.mainWorldId;
      using timeoutSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.captureScreenshot') {
          timeoutAttempts += 1;
          if (timeoutAttempts === 1) {
            await tab.evaluate(`document.getElementById('sub').srcdoc = '<p>nav-before-timeout</p>'`);
            await vi.waitFor(() => {
              const now = cdpPage.frame(childBefore.frameId);
              expect(now?.mainWorldId).toBeDefined();
              expect(now?.mainWorldId).not.toBe(worldBeforeTimeout);
            });
          } else {
            return new Promise(() => {});
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      await expect(
        opened.handle.artifacts!.screenshot!({}, call(350)),
      ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('withheld') });
      expect(timeoutAttempts).toBe(2);
      timeoutSpy.mockRestore();
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('lets a one-shot route replace itself during first-screen navigation', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, errors } = await openHandle(worker);
      const driver = driverOf(handle);
      await driver.route('/', async (route) => {
        await driver.unroute('/');
        await driver.route('/', async (next) => {
          await driver.unrouteAll();
          await next.fulfill({ body: 'second' });
        });
        await route.fulfill({ contentType: 'text/html', body: '<title>first</title>' });
      });
      await driver.shown.navigate('/', { timeout: 5000 });
      expect(await driver.shown.title()).toBe('first');
      const tab = await testPage(handle);
      expect(await tab.evaluate("fetch('/').then(r => r.text())")).toBe('second');
      expect(await tab.evaluate("fetch('/').then(r => r.text())")).toContain('<body>test</body>');
      expect(errors).toEqual([]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it.each(['setup', 'route replay'])('keeps concurrent route changes during storage replacement: %s', async (phase) => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    let resume!: () => void;
    const held = new Promise<string>((resolve) => { resume = () => resolve(dir); });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      await surface.route('/old', (route) => route.fulfill({ body: 'stale' }), call());
      const saved = await surface.storage!.get(call());
      const addRoute = CdpNetworkManager.prototype.addRoute;
      using paused = phase === 'setup'
        ? vi.spyOn(CdpDownloadManager.prototype, 'configure').mockReturnValueOnce(held)
        : vi.spyOn(CdpNetworkManager.prototype, 'addRoute').mockImplementationOnce(async function (this: CdpNetworkManager, ...args) {
          await addRoute.apply(this, args);
          await held;
        });
      const replacement = surface.storage!.set(saved, call());
      await vi.waitFor(() => expect(paused).toHaveBeenCalledOnce());
      const changes = Promise.all([
        surface.unroute('/old'),
        surface.route('/new', (route) => route.fulfill({ body: 'fresh' }), call()),
      ]);
      // Setup can overlap route changes. Replay and publication must share a single turn.
      if (phase === 'setup') await changes;
      else await new Promise<void>((resolve) => setImmediate(resolve));
      resume();
      await Promise.all([replacement, changes]);
      const tab = await testPage(surface);
      await tab.goto(app.origin);
      expect(await tab.evaluate("fetch('/old').then(r => r.json()).then(r => r.method)")).toBe('GET');
      expect(await tab.evaluate("fetch('/new').then(r => r.text())")).toBe('fresh');
    } finally {
      resume();
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('closes an app popup whose network setup failed', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const main = await testPage(surface);
      await main.goto(app.origin);
      const setup = vi.spyOn(surface.network(), 'attachSession').mockRejectedValueOnce(new Error('setup failed'));
      expect(await main.evaluate("Boolean(window.popup = window.open('/popup'))")).toBe(true);
      await vi.waitFor(async () => expect(await main.evaluate('window.popup.closed')).toBe(true));
      expect(setup).toHaveBeenCalledOnce();
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('keeps applying scripts and clock changes when a background tab closes mid-call', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const main = await testPage(surface);
      for (const method of ['addInitScript', 'applyClock'] as const) {
        const tab = await surface.openTab(call().signal);
        vi.spyOn(tab.page, method).mockImplementationOnce(async () => {
          await surface.closeTab(tab);
          throw new Error('session detached');
        });
        if (method === 'addInitScript') await surface.addInitScript('window.scriptRan = true');
        else await surface.clock({ method: 'setFixedTime', ms: 1234 });
      }
      await main.goto(app.origin);
      expect(await main.evaluate('[window.scriptRan, Date.now()]')).toEqual([true, 1234]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('chains routes, splits cookies, serves a file, overrides requests and fetches upstream with browser-selected cookies', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    const order: number[] = [];
    await manager.addRoute('/fixture', async (route) => {
      order.push(1);
      await route.fulfill({ json: { fake: true }, headers: { 'Set-Cookie': 'a=b\nc=d' } });
    }, call());
    await manager.addRoute('/fixture', async (route) => {
      order.push(2);
      await route.fallback();
    }, call());
    await manager.addRoute({ method: 'POST', url: '/fixture' }, (route) => route.abort(), call());
    expect(await evaluate("fetch('/fixture').then(r=>r.json())")).toEqual({ fake: true });
    expect(order).toEqual([2, 1]);
    expect((await getCookies(root, contextId)).map((item) => item.name).toSorted()).toEqual(['a', 'c']);
    await writeFile(path.join(dir, 'fixture.json'), '[2]');
    await manager.removeRoutes('/fixture');
    await manager.addRoute('/fixture', (route) => route.fulfill({ path: 'fixture.json' }), call());
    expect(await evaluate("fetch('/fixture').then(async r=>[r.headers.get('content-type'),await r.json()])")).toEqual(['application/json', [2]]);
    await manager.addRoute('/rewrite', (route) => route.continue({
      url: '/echo', method: 'PUT', headers: { 'X-Keep': 'yes', 'X-Gate': 'wrong', 'x-drop': undefined }, postData: 'body',
    }), call());
    expect(await evaluate("fetch('/rewrite',{method:'POST',body:'old'}).then(r=>r.json())")).toMatchObject({
      headers: { 'x-gate': 'open', 'x-keep': 'yes' }, method: 'PUT', body: 'body',
    });
    let intercepted: string | undefined;
    await manager.addRoute('/echo', async (route) => {
      intercepted = route.request.headers['cookie'];
      const response = await route.fetch();
      await route.fulfill({ body: await response.body() });
    }, call());
    const seen = manager.waitForRequest('/echo', undefined, call());
    expect(await evaluate("fetch('/echo').then(r=>r.json())")).toMatchObject({
      headers: { 'x-gate': 'open', cookie: expect.stringContaining('a=b') },
    });
    expect(intercepted).toContain('a=b');
    expect((await seen).headers['cookie']).toContain('a=b');
    await manager.addRoute('/redirect', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ json: { status: response.status, location: response.headers['location'] ?? '' } });
    }, call());
    expect(await evaluate("fetch('/redirect').then(r=>r.json())")).toEqual({ status: 302, location: '/echo' });
    await manager.clearRoutes();
    expect(await evaluate("fetch('/echo').then(r=>r.json())")).toMatchObject({ headers: { 'x-gate': 'open' } });
    expect(errors).toEqual([]);
  });

  it('forwards decoded route.fetch bytes with matching headers', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/compressed', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ headers: response.headers, body: await response.body() });
    }, call());
    expect(await evaluate(`fetch('/compressed').then(async r => [
      r.headers.get('content-encoding'), r.headers.get('content-length'), await r.text()
    ])`)).toEqual([null, String(Buffer.byteLength('żółw')), 'żółw']);
    expect(errors).toEqual([]);
  });

  it('preserves the headers of an encoding route.fetch cannot decode', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/encoded', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ json: {
        encoding: response.headers['content-encoding'] ?? null,
        length: response.headers['content-length'] ?? null,
        body: await response.text(),
      } });
    }, call());
    expect(await evaluate("fetch('/encoded').then(r => r.json())")).toEqual({ encoding: 'custom', length: null, body: 'opaque' });
  });

  it('infers document and asset types from fixture paths', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    for (const [extension, type] of Object.entries({
      XHTML: 'application/xhtml+xml', map: 'application/json', ics: 'text/calendar', otf: 'font/otf',
      cjs: 'text/javascript', bmp: 'image/bmp', ogg: 'audio/ogg', unknown: 'application/octet-stream',
    })) {
      const file = `fixture.${extension}`;
      await writeFile(path.join(dir, file), 'fixture');
      await manager.addRoute('/' + file, (route) => route.fulfill({ path: file }), call());
      expect(await evaluate(`fetch('/${file}').then(r => r.headers.get('content-type'))`)).toBe(type);
    }
  });

  it('retries a failed Fetch.enable and serializes a concurrent disable behind its acknowledgment', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    const send = connection.send.bind(connection);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const spy = vi.spyOn(connection, 'send').mockImplementation(async (method, params, id) => {
      if (method === 'Fetch.enable' || method === 'Fetch.disable') {
        calls.push(method);
        if (calls.length === 1) throw new Error('enable failed');
        if (method === 'Fetch.enable') await held;
      }
      return send(method, params, id);
    });
    try {
      await expect(manager.addRoute('/failed', (route) => route.abort(), call())).rejects.toThrow('enable failed');
      const adding = manager.addRoute('/echo', (route) => route.abort(), call());
      await vi.waitFor(() => expect(calls).toEqual(['Fetch.enable', 'Fetch.enable']));
      const clearing = manager.clearRoutes();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toEqual(['Fetch.enable', 'Fetch.enable']);
      release();
      await Promise.all([adding, clearing]);
      expect(calls).toEqual(['Fetch.enable', 'Fetch.enable', 'Fetch.disable']);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('forwards omitted credentials and binary bodies unchanged and retries only scoped 401s', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    await evaluate("document.cookie = 'private=yes'");
    for (const pattern of ['/echo', '/bytes', '**/auth', '/refuse']) {
      await manager.addRoute(pattern, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ status: response.status, body: await response.body() });
      }, call());
    }
    const headers = await evaluate("fetch('/echo', {credentials:'omit'}).then(r=>r.json()).then(r=>r.headers)");
    expect(headers).toMatchObject({ 'x-gate': 'open' });
    expect(headers).not.toHaveProperty('cookie');
    expect(await evaluate("fetch('/bytes',{method:'POST', body:new Uint8Array([0,128,255])}).then(r=>r.arrayBuffer()).then(b=>[...new Uint8Array(b)])"))
      .toEqual([0, 128, 255]);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(200);
    expect(app.auth).toEqual([undefined, 'Basic YTpi']);
    const before = app.hits.filter((url) => url === '/refuse').length;
    expect(await evaluate("fetch('/refuse').then(r=>r.status)")).toBe(401);
    expect(app.hits.filter((url) => url === '/refuse')).toHaveLength(before + 2);
    await navigate(session, other.origin);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(401);
    expect(other.auth).toEqual([undefined]);
    expect(errors).toEqual([]);
  });

  it('retries route.fetch only for a Basic challenge without existing authorization', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    for (const pattern of ['/bearer', '/unchallenged', '/auth']) {
      await manager.addRoute(pattern, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ status: response.status, body: await response.body() });
      }, call());
    }
    expect(await evaluate("fetch('/bearer').then(r=>r.status)")).toBe(401);
    expect(await evaluate("fetch('/unchallenged').then(r=>r.status)")).toBe(401);
    expect(await evaluate("fetch('/auth',{headers:{Authorization:'Bearer token'}}).then(r=>r.status)")).toBe(401);
    expect(app.auth).toEqual([undefined, undefined, 'Bearer token']);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(200);
    expect(app.auth.slice(3)).toEqual([undefined, 'Basic YTpi']);
    expect(errors).toEqual([]);
  });

  it('refuses a request with missing upload bytes instead of forwarding a partial body', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    let rejected: unknown;
    await manager.addRoute('/missing', async (route) => {
      rejected = await route.fetch().catch((cause: unknown) => cause);
      await route.abort();
    }, call());
    session.emit('Fetch.requestPaused', {
      requestId: 'missing', frameId: targetId, request: {
        url: resolveUrl('/missing'), headers: {}, method: 'POST', hasPostData: true, postDataEntries: [{}],
      },
    });
    await vi.waitFor(() => expect(rejected).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('body bytes') }));
    expect(app.hits).not.toContain('/missing');
  });

  it('scopes both headers and authentication to the configured origin', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session, other.origin);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(401);
    expect(other.auth).toEqual([undefined]);
    expect(await evaluate("fetch('/echo').then(r=>r.json()).then(e=>e.headers['x-gate'])")).toBeUndefined();
    await navigate(session);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(200);
    expect(app.auth).toEqual([undefined, 'Basic YTpi']);
    expect(errors).toEqual([]);
  });

  it('answers a preflight once and rejects a second decision without changing the fulfilled response', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    const url = other.origin + '/mock';
    const methods: string[] = [];
    await manager.addRoute(url, async (route) => {
      methods.push(route.request.method);
      await route.fulfill({ status: 430, body: 'mocked' });
      await expect(route.continue()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }, call());
    const response = manager.waitForResponse(url, undefined, call());
    expect(await evaluate(`fetch('${url}', {method:'PUT', headers:{'X-Test':'a'}, credentials:'include'})
      .then(async r=>[r.statusText, await r.text()])`)).toEqual(['Unknown', 'mocked']);
    expect(methods).toEqual(['PUT']);
    expect(await response).toMatchObject({ status: 430, request: { method: 'PUT' } });
    expect(await (await response).text()).toBe('mocked');
    expect(errors).toEqual([]);
  });

  it('forwards unmatched CORS preflights upstream when an unrelated route is registered', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/unrelated-image.png', (route) => route.abort(), call());
    other.preflights.length = 0;
    const url = other.origin + '/cors-dynamic';
    expect(await evaluate(`fetch('${url}', {method:'POST', headers:{'X-Custom':'1'}, body:'hi'}).then(r=>r.json())`)).toMatchObject({
      method: 'POST',
      headers: { 'x-custom': '1' },
    });
    expect(other.preflights).toEqual([{ url: '/cors-dynamic', method: 'POST', headers: 'x-custom' }]);
    expect(errors).toEqual([]);
  });

  it('preserves Access-Control-Request-Headers on CORS preflights when scoped headers apply', async () => {
    const errors: unknown[] = [];
    const manager = new CdpNetworkManager({
      projectPath: (file) => path.join(dir, file),
      resolveUrl,
      headers: { 'x-gate': 'allowed' },
      credentialScope: new Set([app.origin, other.origin]),
      handlers: new BackgroundHandlers((cause) => errors.push(cause)),
      step: (_options, run) => (...args) => run(call(), ...args),
    });
    await manager.attachSession(session);
    await navigate(session);
    other.preflights.length = 0;
    const url = other.origin + '/cors-dynamic';
    expect(await evaluate(`fetch('${url}', {headers:{'X-Inventory':'available'}}).then(r=>r.json())`)).toMatchObject({
      method: 'GET',
      headers: { 'x-inventory': 'available', 'x-gate': 'allowed' },
    });
    expect(other.preflights).toEqual([{ url: '/cors-dynamic', method: 'GET', headers: 'x-inventory' }]);
    expect(errors).toEqual([]);
  });

  it('retains configured request headers across a redirect fulfilled by a route', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/redir', (route) => route.fulfill({ status: 307, headers: { location: '/echo' } }), call());
    expect(await evaluate("fetch('/redir').then(r=>r.json())")).toMatchObject({
      method: 'GET',
      headers: { 'x-gate': 'open' },
    });
    expect(errors).toEqual([]);
  });

  it('matches a rewritten response and lets Chromium supply fresh cookies and the host', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await evaluate("document.cookie = 'version=old'");
    await manager.addRoute('/rewrite', async (route) => {
      await evaluate("document.cookie = 'version=new'");
      await route.continue({ url: '/echo', headers: { ...route.request.headers, Host: 'invalid', Cookie: 'forged' } });
    }, call());
    const response = manager.waitForResponse('/echo', undefined, call());
    expect(await evaluate("fetch('/rewrite').then(r=>r.json())")).toMatchObject({
      headers: { cookie: 'version=new', host: new URL(app.origin).host },
    });
    expect((await response).url).toBe(resolveUrl('/echo'));
    expect(errors).toEqual([]);
  });

  it('cancels a rejected authentication challenge without retrying the same credentials', async () => {
    const { manager } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    const before = app.hits.filter((url) => url === '/refuse').length;
    expect(await evaluate("fetch('/refuse').then(r=>r.status)")).toBe(401);
    expect(app.hits.filter((url) => url === '/refuse')).toHaveLength(before + 2);
  });

  it('routes only the first hop of a redirect and carries its configured headers', async () => {
    const { manager } = network(true);
    await manager.attachSession(session);
    await manager.addRoute('**/echo', (route) => route.fulfill({ json: { intercepted: true } }), call());
    await navigate(session, app.origin + '/cross');
    expect(await evaluate('JSON.parse(document.body.innerText).headers["x-gate"]')).toBe('open');
    await navigate(session, other.origin + '/cross');
    expect(await evaluate('JSON.parse(document.body.innerText).headers["x-gate"]')).toBeUndefined();
  });

  it('recognizes a worker redirect when only the Network ID survives across origins', async () => {
    const { manager } = network(true);
    const worker = connection.session('redirect-worker');
    await manager.attachSession(session);
    await manager.attachSession(worker, 'worker');
    const routed: string[] = [];
    await manager.addRoute(/\/(cross|echo)$/, (route) => {
      routed.push(route.request.url);
      return route.continue();
    }, call());
    using send = vi.spyOn(connection, 'send').mockResolvedValue({});
    const first = { url: resolveUrl('/cross'), method: 'GET', headers: {} };
    const second = { ...first, url: other.origin + '/echo' };
    const requestId = 'worker-request';
    const initiator = { type: 'script' };
    worker.emit('Network.requestWillBeSent', { requestId, request: first, initiator });
    session.emit('Fetch.requestPaused', { requestId: 'first', networkId: requestId, request: first });
    worker.emit('Network.requestWillBeSent', {
      requestId, request: second, initiator, redirectResponse: { url: first.url, status: 302, headers: {} },
    });
    session.emit('Fetch.requestPaused', { requestId: 'second', networkId: requestId, request: second });
    worker.emit('Network.loadingFinished', { requestId });
    expect(routed).toEqual([first.url]);
    expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'second', headers: [{ name: 'x-gate', value: 'open' }],
    }, session.sessionId);
    expect(manager['sessions'].get(session)?.redirects.size).toBe(0);
    connection.detachSession(worker.sessionId);
  });

  it('reads and releases an iframe document that finishes in a different renderer', async () => {
    const { manager } = network(true);
    await navigate(session);
    await manager.attachSession(session);
    await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const url = other.origin.replace('127.0.0.1', 'localhost') + '/';
    const response = manager.waitForResponse(url, undefined, call());
    const [attached] = await Promise.all([
      session.once('Target.attachedToTarget', (event) => event.targetInfo.type === 'iframe'),
      evaluate(`const frame = document.createElement('iframe'); frame.src = ${JSON.stringify(url)}; document.body.append(frame)`),
    ]);
    const frame = connection.session(attached.sessionId);
    await Promise.all([frame.send('Network.enable'), manager.attachSession(frame), frame.send('Runtime.runIfWaitingForDebugger')]);
    expect(await (await response).text()).toBe('<html><body>test</body></html>');
    for (const state of manager['sessions'].values()) {
      expect(state.requests.size).toBe(0);
      expect(state.paused.size).toBe(0);
      expect(state.fetchIds.size).toBe(0);
      expect(state.redirects.size).toBe(0);
    }
  });

  it('settles pending bodies on cross-session failure and on detach', async () => {
    const { manager } = network();
    const child = (await page(contextId)).session;
    await Promise.all([manager.attachSession(session), manager.attachSession(child)]);
    const url = resolveUrl('/pending-frame');
    const start = (requestId: string) => {
      const result = manager.waitForResponse(url, undefined, call());
      session.emit('Network.requestWillBeSent', { requestId, request: { url, method: 'GET', headers: {} }, initiator: { type: 'other' } });
      session.emit('Network.responseReceived', { requestId, response: { url, status: 200, headers: {} } });
      return result;
    };
    const failed = await start('failed');
    child.emit('Network.loadingFailed', { requestId: 'failed', errorText: 'net::ERR_ABORTED' });
    await expect(failed.text()).rejects.toThrow('net::ERR_ABORTED');
    expect(manager['sessions'].get(session)?.requests.size).toBe(0);
    const pending = await start('pending');
    for (const tab of [child, session]) await root.send('Target.detachFromTarget', { sessionId: tab.sessionId });
    await expect(pending.text()).rejects.toThrow('session detached');
    expect(manager['sessions'].size).toBe(0);
  });

  it('observes and intercepts requests in separate renderer processes', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    const frame = await otherFrame(session);
    await manager.attachSession(frame);
    await manager.addRoute('**/frame-data', (route) => route.fulfill({ body: new Uint8Array([255, 1, 0]) }), call());
    const wait = manager.waitForResponse('**/frame-data', undefined, call());
    expect(await evaluate("fetch('/frame-data').then(r=>r.arrayBuffer()).then(b=>[...new Uint8Array(b)])", frame)).toEqual([255, 1, 0]);
    expect(await (await wait).body()).toEqual(Buffer.from([255, 1, 0]));
    await manager.detachSession(frame);
    expect(await evaluate("fetch('/frame-data').then(r=>r.json()).then(r=>r.method)", frame)).toBe('GET');
  });

  it('aborts undecided and throwing routes, reports a double decision, and resumes after removing routes', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    const abort = vi.fn();
    manager.onRouteAbort(abort);
    await manager.addRoute('/stop', (route) => route.abort(), call());
    await manager.addRoute('/forgot', () => {}, call());
    await manager.addRoute('/throw', () => { throw new Error('route failed'); }, call());
    await manager.addRoute('/twice', async (route) => { await route.abort(); await route.fallback(); }, call());
    for (const name of ['stop', 'forgot', 'throw', 'twice']) {
      expect(await evaluate(`fetch('/${name}').catch(()=>'failed')`)).toBe('failed');
      expect(manager.wasRouteAborted(resolveUrl(name))).toBe(true);
    }
    await vi.waitFor(() => expect(errors).toHaveLength(3));
    expect(errors.map(String)).toEqual([expect.stringContaining('returned without'), expect.stringContaining('route failed'), expect.stringContaining('already decided')]);
    expect(abort).toHaveBeenCalledTimes(4);
    await manager.clearRoutes();
    expect(await evaluate("fetch('/stop').then(r=>r.status)")).toBe(200);
    expect(manager.wasRouteAborted(resolveUrl('/stop'))).toBe(false);
  });

  it('matches other tabs, waits for streamed bodies, preserves predicate failures and applies offline state', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await manager.setOffline(true);
    const second = await page(contextId);
    await manager.attachSession(second.session);
    expect(await evaluate('navigator.onLine', second.session)).toBe(false);
    await manager.setOffline(false);
    await navigate(second.session);
    const request = manager.waitForRequest({ method: 'post', url: '**/slow' }, undefined, call());
    const response = manager.waitForResponse('/slow', undefined, call());
    const sent = evaluate("fetch('/slow',{method:'POST',body:'data'}).then(r=>r.text())", second.session);
    expect(await request).toMatchObject({ method: 'POST', postData: 'data' });
    const received = await response;
    expect(received.request.postData).toBe('data');
    expect(await received.text()).toEqual('startend');
    (await received.body()).fill(0);
    expect(await received.text()).toEqual(await sent);
    const failure = new Error('inside predicate');
    const failed = manager.waitForRequest(() => { throw failure; }, undefined, call()).catch((cause: unknown) => cause);
    const cut = manager.waitForResponse('/cut', undefined, call());
    await evaluate("fetch('/cut').then(r=>r.text()).catch(()=>null)", second.session);
    expect(await failed).toBe(failure);
    await expect((await cut).body()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('ERR_CONTENT_LENGTH_MISMATCH') });
    const redirect = manager.waitForResponse('/redirect', undefined, call());
    await evaluate("fetch('/redirect').then(r=>r.status)", second.session);
    await expect((await redirect).body()).rejects.toThrow('unavailable for redirect');
    await expect(manager.waitForRequest('/never', undefined, call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await manager.detachSession(second.session);
  });


  it('returns the accepted predicate view and cancels pending reads of other responses', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    let seen: unknown;
    let rejected: unknown;
    const waiting = manager.waitForResponse(async (response) => {
      if (response.url.endsWith('/endless')) {
        await response.text().catch((cause: unknown) => { rejected = cause; });
        return false;
      }
      if (!response.url.endsWith('/echo')) return false;
      seen = response;
      return (await response.json<{ method: string }>()).method === 'GET';
    }, undefined, call());
    await evaluate("fetch('/endless').then(()=>fetch('/echo')).then(r=>r.json())");
    expect(await waiting).toBe(seen);
    await vi.waitFor(() => expect(rejected).toMatchObject({ code: 'CANCELLED' }));
    const fail = manager.waitForResponse(() => { throw new Error('predicate'); }, undefined, call()).catch((cause: unknown) => cause);
    await evaluate("fetch('/echo').then(r=>r.text())");
    expect(await fail).toEqual(new Error('predicate'));
  });

  it('filters host, path and secure cookies and clears only matching keys in the requested context', async () => {
    const sibling = await context();
    for (const id of [contextId, sibling]) {
      await setCookies(root, id, [
        { name: 'token', value: 'secret', url: '/admin/login', httpOnly: true },
        { name: 'token', value: 'other', url: '/' },
        { name: 'scope', value: 'one', domain: '.example.test', path: '/app' },
        { name: 'host', value: 'one', domain: 'example.test' },
        { name: 'secure', value: 'one', domain: 'example.test', secure: true },
      ], () => app.origin, resolveUrl);
    }
    const names = async (url: string) => (await getCookies(root, contextId, [url])).map(({ name }) => name).toSorted();
    expect(await getCookies(root, contextId, [])).toEqual([]);
    expect(await names('http://example.test/application')).toEqual(['host']);
    expect(await names('http://child.example.test/app/a')).toEqual(['scope']);
    expect(await names('https://example.test/app')).toEqual(['host', 'scope', 'secure']);
    await clearCookies(root, contextId, { name: /token/g, domain: '127.0.0.1', path: /^\/admin/ });
    expect(await getCookies(root, contextId, [resolveUrl('/admin/login')])).toEqual([expect.objectContaining({ value: 'other', sameSite: 'Lax' })]);
    await clearCookies(root, contextId);
    expect(await getCookies(root, contextId)).toEqual([]);
    expect(await getCookies(root, sibling)).toHaveLength(5);
    await expect(clearCookies(root, sibling, { path: 42 } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('round-trips cookies, local storage, compound indexes and encoded IndexedDB records without touching the network', async () => {
    await navigate(session);
    await evaluate(`(async () => {
      document.cookie = 'test=yes';
      localStorage.setItem('theme', 'dark');
      await new Promise((resolve, reject) => {
        const open = indexedDB.open('notes', 2);
        open.onupgradeneeded = () => {
          const store = open.result.createObjectStore('notes', {keyPath: 'id', autoIncrement: true});
          store.createIndex('compound',['topic', 'title'],{unique:true});
          store.add({topic:'news', title:'one'});
          open.result.createObjectStore('bytes').add({data: new Uint8Array([0,255]), at:new Date(123), labels:new Set(['a'])}, 'k');
        };
        open.onsuccess = () => { open.result.close(); resolve(); };
        open.onerror = () => reject(open.error);
      });
    })()`);
    const state = await exportStorageState(connection, contextId, [session, session]);
    expect(state.cookies).toMatchObject([{ name: 'test', value: 'yes' }]);
    expect(state.origins).toMatchObject([{
      origin: app.origin, localStorage: [{ name: 'theme', value: 'dark' }],
      indexedDB: [{ name: 'notes', version: 2, stores: [
        { name: 'bytes', records: [{ key: 'k', valueEncoded: { id: 1, o: [
          { k: 'data', v: { ta: { b: 'AP8=', k: 'ui8' } } },
          { k: 'at', v: { d: new Date(123).toJSON() } },
          { k: 'labels', v: { id: 2, s: ['a'] } },
        ] } }] },
        { name: 'notes', keyPath: 'id', indexes: [{ keyPathArray: ['topic', 'title'] }], records: [{ value: { topic: 'news', id: 1 } }] },
      ] }],
    }]);
    const restored = await context();
    const before = app.hits.filter((url) => url === '/').length;
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(state).text()));
    expect(app.hits.filter((url) => url === '/')).toHaveLength(before);
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await exportStorageState(connection, restored, [tab.session])).toEqual(state);
    await expect(importStorageState(connection, restored, {
      cookies: [], origins: [{ origin: 'data:text/plain,secret', localStorage: [{ name: 'secret', value: 'token' }] }],
    })).rejects.toMatchObject({ code: 'SESSION_INVALID', message: 'the browser rejected the saved storage state' });
    expect(() => parseStorageState('bad')).toThrow('not JSON');
    expect(() => parseStorageState('{}')).toThrow('unsupported');
    expect(() => parseStorageState('{"format":"playwright-storage-state","version":3,"state":{"cookies":[],"origins":[]}}')).toThrow('unsupported');
    expect(parseStorageState('{"format":"playwright-storage-state","version":1,"state":{"cookies":[],"origins":[]}}')).toEqual({ cookies: [], origins: [] });
    expect(JSON.parse(await serializeStorageState(state).text())).toMatchObject({ format: 'playwright-storage-state', version: 2 });
    expect(() => parseStorageState('{"format":"playwright-storage-state","version":1,"state":"secret"}')).toThrow('not a storage-state object');
  });

  it('restores IndexedDB Blob and File bytes, metadata and shared references', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('assets');
      open.onupgradeneeded = () => {
        const blob = new Blob([new Uint8Array([0, 255, 7])], {type:'image/png'});
        const file = new File([blob], 'photo.png', {type:'image/png', lastModified:12345});
        open.result.createObjectStore('images').add({blob, file, copy:blob}, 'key');
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('assets');
      open.onsuccess = () => {
        const read = open.result.transaction('images').objectStore('images').get('key');
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    }).then(async ({blob, file, copy}) => [
      blob.constructor.name, blob.type, [...new Uint8Array(await blob.arrayBuffer())], blob === copy,
      file.constructor.name, file.name, file.type, file.lastModified, [...new Uint8Array(await file.arrayBuffer())]
    ])`, tab.session)).toEqual(['Blob', 'image/png', [0, 255, 7], true, 'File', 'photo.png', 'image/png', 12345, [0, 255, 7]]);
  });

  it('preserves invalid Dates and sparse array holes across IndexedDB snapshots', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('edge-values');
      open.onupgradeneeded = () => {
        const sparse = new Array(3);
        sparse[0] = undefined;
        sparse[2] = 1;
        open.result.createObjectStore('items').add({ invalid: new Date(NaN), sparse }, 'key');
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('edge-values');
      open.onsuccess = () => {
        const read = open.result.transaction('items').objectStore('items').get('key');
        read.onsuccess = () => resolve({
          isDate: read.result.invalid instanceof Date,
          isNaN: Number.isNaN(read.result.invalid.getTime()),
          length: read.result.sparse.length,
          has0: 0 in read.result.sparse,
          v0: read.result.sparse[0] === undefined,
          has1: 1 in read.result.sparse,
          has2: 2 in read.result.sparse,
          v2: read.result.sparse[2],
        });
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    })`, tab.session)).toEqual({ isDate: true, isNaN: true, length: 3, has0: true, v0: true, has1: false, has2: true, v2: 1 });
  });

  it('preserves shared ArrayBuffer references and view offsets across IndexedDB snapshots', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('shared-views');
      open.onupgradeneeded = () => {
        const ab = new Uint8Array([10, 20, 30, 40]).buffer;
        const full = new Uint8Array(ab);
        const slice = new Uint8Array(ab, 1, 2);
        const dv = new DataView(ab, 1, 2);
        const sparse = new Array(3);
        sparse[0] = 'a';
        sparse[2] = 'c';
        open.result.createObjectStore('views').add(
          { ab, full, slice, dv, same: slice, status: 'hole', map: new Map([['kind', 'hole']]), sparse },
          'key',
        );
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('shared-views');
      open.onsuccess = () => {
        const read = open.result.transaction('views').objectStore('views').get('key');
        read.onsuccess = () => {
          const { ab, full, slice, dv, same } = read.result;
          slice[0] = 99;
          resolve({
            sameAb: full.buffer === ab && slice.buffer === ab && dv.buffer === ab,
            sameView: slice === same,
            sliceOffset: slice.byteOffset,
            sliceLen: slice.byteLength,
            dvOffset: dv.byteOffset,
            dvLen: dv.byteLength,
            propagated: full[1] === 99 && dv.getUint8(0) === 99,
            tail: [...slice],
          });
        };
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    })`, tab.session)).toEqual({
      sameAb: true,
      sameView: true,
      sliceOffset: 1,
      sliceLen: 2,
      dvOffset: 1,
      dvLen: 2,
      propagated: true,
      tail: [99, 30],
    });
  });

  it('restores Chromium-extended IndexedDB records (views, holes, invalid dates, literal hole entries) through Playwright restoreStorage()', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('pw-compat');
      open.onupgradeneeded = () => {
        const ab = new Uint8Array([10, 20, 30, 40]).buffer;
        const slice = new Uint8Array(ab, 1, 2);
        const sparse = new Array(3);
        sparse[0] = 'a';
        sparse[2] = 'c';
        open.result.createObjectStore('views').add(
          { ab, slice, same: slice, badDate: new Date(Number.NaN), status: 'hole', map: new Map([['kind', 'hole']]), sparse },
          'key',
        );
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const pwSaved = await exportStorageState(connection, contextId, [session]);
    const browserTypes = [
      ...(existsSync(firefox.executablePath()) ? [firefox] : []),
      ...(existsSync(webkit.executablePath()) ? [webkit] : []),
      chromium,
    ];
    for (const browserType of browserTypes) {
      const pwBrowser = await browserType.launch({ headless: true });
      try {
        const pwContext = await pwBrowser.newContext();
        await restoreStorage(pwContext, parseStorageState(await serializeStorageState(pwSaved).text()));
        const pwPage = await pwContext.newPage();
        await pwPage.goto(app.origin);
        const readBack = await pwPage.evaluate(() => new Promise((resolve, reject) => {
          const open = indexedDB.open('pw-compat');
          open.addEventListener('success', () => {
            const req = open.result.transaction('views').objectStore('views').get('key');
            req.addEventListener('success', () => {
              const v = req.result;
              resolve({
                ab: [...new Uint8Array(v.ab)],
                slice: [...v.slice],
                same: [...v.same],
                badDateIsNaN: v.badDate instanceof Date && Number.isNaN(v.badDate.getTime()),
                status: v.status,
                mapKind: v.map.get('kind'),
                sparse: [v.sparse[0], v.sparse[1], v.sparse[2]],
                sparseLen: v.sparse.length,
              });
            });
            req.addEventListener('error', () => reject(req.error));
          });
          open.addEventListener('error', () => reject(open.error));
        }));
        expect(readBack).toEqual({
          ab: [10, 20, 30, 40],
          slice: [20, 30],
          same: [20, 30],
          badDateIsNaN: true,
          status: 'hole',
          mapKind: 'hole',
          sparse: ['a', undefined, 'c'],
          sparseLen: 3,
        });
      } finally {
        await pwBrowser.close();
      }
    }
  });

  it('rejects unsupported kinds without echoing snapshot text, invalid Base64, bad refs, null offsets, and misaligned lengths with SESSION_INVALID', async () => {
    const makeSnapshot = (valueEncoded: unknown) => parseStorageState(JSON.stringify({
      format: 'playwright-storage-state',
      version: 1,
      state: {
        cookies: [],
        origins: [{
          origin: app.origin,
          localStorage: [],
          indexedDB: [{
            name: 'bad-ta',
            version: 1,
            stores: [{
              name: 's',
              autoIncrement: false,
              indexes: [],
              records: [{ key: 'k', valueEncoded }],
            }],
          }],
        }],
      },
    }));
    const validBuf = { ab: { b: Buffer.from([1, 2, 3, 4]).toString('base64') } };
    const cases = {
      badRef: makeSnapshot({ ta: { k: 'ui8', buf: { ref: 999 }, o: 0, l: 2 } }),
      badRefWithInline: makeSnapshot({ ta: { k: 'ui8', buf: { ref: 999, ab: validBuf.ab }, o: 0, l: 2 } }),
      badBackingBase64: makeSnapshot({ ta: { k: 'ui8', buf: { ab: { b: '!' } } } }),
      nullAbBytes: makeSnapshot({ ab: { b: null } }),
      nullBackingAbBytes: makeSnapshot({ ta: { k: 'ui8', buf: { ab: { b: null } } } }),
      badAlign: makeSnapshot({ ta: { k: 'ui16', buf: { ab: { b: Buffer.from([1, 2, 3]).toString('base64') } }, o: 0, l: 3 } }),
      badBounds: makeSnapshot({ ta: { k: 'ui8', buf: validBuf, o: 2, l: 4 } }),
      nullOffsets: makeSnapshot({ ta: { k: 'ui8', buf: validBuf, o: null, l: null } }),
      badBase64: makeSnapshot({ ta: { k: 'ui8', b: 'AQ@@ID' } }),
    };
    const target = await context();
    for (const snapshot of Object.values(cases)) {
      await expect(importStorageState(connection, target, snapshot)).rejects.toMatchObject({ code: 'SESSION_INVALID' });
      const setStorageState = vi.fn();
      await expect(restoreStorage({ setStorageState } as never, snapshot)).rejects.toMatchObject({ code: 'SESSION_INVALID' });
      expect(setStorageState).not.toHaveBeenCalled();
    }
    const secretKind = makeSnapshot({ ta: { k: 'secret-kind-token', b: Buffer.from([1, 2]).toString('base64') } });
    const dvSnap = makeSnapshot({ ta: { k: 'dv', b: Buffer.from([1, 2]).toString('base64') } });
    const blobSnap = makeSnapshot({ id: 1, blob: { b: Buffer.from([1, 2]).toString('base64'), type: 'application/octet-stream' } });
    for (const snapshot of [secretKind, dvSnap, blobSnap]) {
      const setStorageState = vi.fn();
      const err = await restoreStorage({ setStorageState } as never, snapshot).catch((caught: unknown) => caught);
      expect(err).toMatchObject({ code: 'SESSION_INVALID' });
      expect((err as Error).message).not.toContain('secret-kind-token');
      expect(setStorageState).not.toHaveBeenCalled();
    }
    // Large valid Base64 payloads (8 MiB) must validate without exhausting the regex stack.
    const largeSnapshot = makeSnapshot({ ab: { b: Buffer.alloc(8 * 1024 * 1024).toString('base64') } });
    const forwardLarge = vi.fn(async () => undefined);
    await expect(restoreStorage({ setStorageState: forwardLarge } as never, largeSnapshot)).resolves.toBeUndefined();
    expect(forwardLarge).toHaveBeenCalledTimes(1);
  });

  it('excludes a third-party frame when it is the only live frame for its origin', async () => {
    await navigate(session);
    const frame = await otherFrame(session);
    await evaluate("localStorage.setItem('token', 'third-party')", frame);
    const state = await exportStorageState(connection, contextId, [session, frame]);
    expect(state.origins).toEqual([]);
    const origin = other.origin.replace('127.0.0.1', 'localhost');
    const firstParty = await page(contextId);
    await navigate(firstParty.session, origin);
    await evaluate("localStorage.setItem('token', 'first-party')", firstParty.session);
    const both = await exportStorageState(connection, contextId, [session, frame, firstParty.session]);
    expect(both.origins).toMatchObject([{ origin, localStorage: [{ name: 'token', value: 'first-party' }] }]);
  });

  it('skips an unverified live frame when Storage.getStorageKeyForFrame fails', async () => {
    await navigate(session);
    const frame = await otherFrame(session);
    await evaluate("localStorage.setItem('token', 'third-party')", frame);
    const failingFrame = Object.assign(Object.create(Object.getPrototypeOf(frame)), frame, {
      send: (method: string, params?: unknown) =>
        method === 'Storage.getStorageKeyForFrame'
          ? Promise.reject(new Error('storage key lookup failed'))
          : (frame.send as (m: string, p?: unknown) => Promise<unknown>)(method, params),
    }) as typeof frame;
    const state = await exportStorageState(connection, contextId, [session, failingFrame]);
    expect(state.origins).toEqual([]);
  });

  it('exports local storage and IndexedDB after closing the last tab and before reopening a restored origin', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, events } = await openHandle(worker);
      const tab = await testPage(handle);
      await tab.goto(app.origin);
      await tab.evaluate(async () => {
        localStorage.setItem('token', 'saved');
        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('login');
          open.addEventListener('upgradeneeded', () => open.result.createObjectStore('tokens').add('saved', 'key'));
          open.addEventListener('success', () => { open.result.close(); resolve(); });
          open.addEventListener('error', () => reject(open.error));
        });
      });
      await handle.closeApp(call());
      const hits = app.hits.filter((url) => url === '/').length;
      const navigations = events.filter((event) => event.type === 'navigation');
      const saved = await handle.storage!.get(call());
      const state = parseStorageState(await saved.data.text());
      expect(state.origins).toMatchObject([{
        origin: app.origin, localStorage: [{ name: 'token', value: 'saved' }],
        indexedDB: [{ name: 'login', stores: [{ name: 'tokens', records: [{ key: 'key', value: 'saved' }] }] }],
      }]);
      await handle.storage!.set(saved, call());
      expect(parseStorageState(await (await handle.storage!.get(call())).data.text())).toEqual(state);
      expect(app.hits.filter((url) => url === '/')).toHaveLength(hits);
      expect(events.filter((event) => event.type === 'navigation')).toEqual(navigations);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it.skipIf(process.platform === 'win32')('shares an async ffmpeg probe and lets one recording cancel independently', async () => {
    const binaries = new Ffmpeg();
    const env = { E2E_BROWSERS_PATH: dir };
    const executable = path.join(dir, 'ffmpeg');
    await writeFile(executable, `#!/bin/sh
echo probe >> "$0.log"
sleep 0.2
echo libvpx-vp9
`, { mode: 0o755 });
    vi.stubEnv('PATH', dir + path.delimiter + process.env['PATH']);
    try {
      const cancelled = new AbortController();
      const first = binaries.ensure(env, cancelled.signal);
      const second = binaries.ensure(env, call().signal);
      setImmediate(() => cancelled.abort());
      await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(await second).toBe('ffmpeg');
      expect(await binaries.ensure(env, call().signal)).toBe('ffmpeg');
      expect(await readFile(executable + '.log', 'utf8')).toBe('probe\n');
    } finally {
      binaries.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('rejects a failed encoder even if the output file contains bytes', async () => {
    const binaries = new Ffmpeg();
    // Node rejects ffmpeg's arguments, leaving the incomplete output untouched.
    vi.spyOn(binaries, 'ensure').mockResolvedValue(process.execPath);
    const recorder = new VideoRecorder(dir, binaries);
    await navigate(session);
    await writeFile(path.join(dir, 'video.webm'), 'partial');
    await recorder.arm(session);
    await expect(recorder.stop()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('could not be finalized') });
  });

  it.skipIf(process.platform === 'win32')('feeds repeat frames before stop() while idle and gates idle ticks under stdin backpressure', async () => {
    const binaries = new Ffmpeg();
    const liveFile = path.join(dir, 'live-bytes.txt');
    const fakeFast = path.join(dir, 'fake-fast.mjs');
    await writeFile(fakeFast, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const out = process.argv.at(-1);
let total = 0;
process.stdin.on('data', (chunk) => {
  total += chunk.length;
  writeFileSync(${JSON.stringify(liveFile)}, String(total));
});
process.stdin.on('end', () => {
  writeFileSync(out, Buffer.from('webm-data'));
  process.exit(0);
});
`, { mode: 0o755 });
    const ensureSpy = vi.spyOn(binaries, 'ensure').mockResolvedValue(fakeFast);
    const recorder = new VideoRecorder(dir, binaries);
    await navigate(session);
    // Draw a complex canvas so every JPEG frame is large enough to measure and trigger pipe backpressure.
    await evaluate(`(() => {
      const c = document.createElement('canvas');
      c.width = 640; c.height = 480;
      document.body.innerHTML = '';
      document.body.appendChild(c);
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(640, 480);
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = (i * 37) & 255;
        img.data[i + 1] = (i * 73) & 255;
        img.data[i + 2] = (i * 19) & 255;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    })()`);
    await recorder.arm(session);
    await vi.waitFor(async () => expect(Number(await readFile(liveFile, 'utf8').catch(() => '0'))).toBeGreaterThan(0));
    const initialBytes = Number(await readFile(liveFile, 'utf8'));
    // Wait past the 1s idle repeat ticker and confirm repeat frames reached ffmpeg BEFORE stop() is called.
    await new Promise((resolve) => setTimeout(resolve, 1_250));
    const beforeStopBytes = Number(await readFile(liveFile, 'utf8'));
    expect(beforeStopBytes).toBeGreaterThan(initialBytes * 5);
    const segments = await recorder.stop();
    expect(segments.length).toBe(1);

    // Backpressure: stall stdin for >2 idle ticks (2.3s) and verify pending === 0 prevented multi-tick queueing.
    const stalledFile = path.join(dir, 'stalled-bytes.txt');
    const fakeStalled = path.join(dir, 'fake-stalled.mjs');
    await writeFile(fakeStalled, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
let total = 0;
let paused = false;
process.stdin.on('data', (chunk) => {
  total += chunk.length;
  writeFileSync(${JSON.stringify(stalledFile)}, String(total));
  if (!paused) {
    paused = true;
    process.stdin.pause();
    setTimeout(() => process.stdin.resume(), 2_300);
  }
});
`, { mode: 0o755 });
    ensureSpy.mockResolvedValue(fakeStalled);
    const stalledDir = await mkdtemp(path.join(tmpdir(), 'e2e-video-stall-'));
    try {
      const stalledRecorder = new VideoRecorder(stalledDir, binaries);
      await stalledRecorder.arm(session);
      await vi.waitFor(async () => expect(Number(await readFile(stalledFile, 'utf8').catch(() => '0'))).toBeGreaterThan(0));
      // Hold through 2+ ticks while stdin stays paused, then let resume flush ONLY what tick 1 queued before aborting.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const flushedAfterResume = Number(await readFile(stalledFile, 'utf8'));
      await stalledRecorder.abandon();
      // Tick 1 queued ~1s of frames (~25 frames), whereas without the pending === 0 gate ticks 2+ would have queued ~2x more.
      expect(flushedAfterResume).toBeGreaterThan(initialBytes * 5);
      expect(flushedAfterResume).toBeLessThan(beforeStopBytes * 1.6);
    } finally {
      await rm(stalledDir, { recursive: true, force: true });
    }
  });

  it('sends upload bytes to a connected browser without exposing the local path', async () => {
    const { worker } = await startWorker({ app: { url: app.origin }, connect: { cdpEndpoint: () => chrome.endpoint } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const tab = await testPage(surface);
      await tab.setContent('<input id="file" type="file">');
      const file = path.join(dir, 'sample.txt');
      await writeFile(file, 'uploaded');
      const [input] = await surface.locate(selectorNode('#file'), call());
      using send = vi.spyOn(surface.target(undefined).page.session, 'send');
      await surface.perform(input!.ref, { kind: 'setInputFiles', paths: [file] }, call());
      expect(send.mock.calls.some(([method]) => method === 'DOM.setFileInputFiles')).toBe(false);
      expect(await tab.evaluate("document.getElementById('file').files[0].text()")).toBe('uploaded');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('routes and observes dedicated worker fetches with the configured headers', async () => {
    const { worker } = await startWorker({ app: { url: app.origin }, headers: { 'X-Gate': 'open' } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const tab = await testPage(surface);
      await tab.goto(app.origin);
      await tab.evaluate(() => { document.cookie = 'worker=ready'; });
      await surface.route('/worker-data', (route) => route.fulfill({ body: 'routed' }), call());
      const [request, response, upstream, result] = await Promise.all([
        surface.network().waitForRequest('/worker-data', undefined, call()),
        surface.network().waitForResponse('/worker-data', undefined, call()),
        surface.network().waitForResponse('/echo', undefined, call()),
        tab.evaluate(() => new Promise((resolve, reject) => {
          const child = new Worker('/dedicated.js');
          Object.assign(window, { child });
          child.addEventListener('message', (event) => resolve(event.data), { once: true });
          child.addEventListener('error', (event) => reject(new Error(event.message)), { once: true });
        })),
      ]);
      expect(request.url).toBe(resolveUrl('/worker-data'));
      expect(request.headers['cookie']).toContain('worker=ready');
      expect(await response.text()).toBe('routed');
      expect(await upstream.json()).toMatchObject({ headers: { 'x-gate': 'open' } });
      expect(result).toEqual(['routed', 'open']);
      await surface.unrouteAll();
      await surface.network().setOffline(true);
      expect(await tab.evaluate(`new Promise(resolve => {
        child.onmessage = event => resolve(event.data);
        child.postMessage('check');
      })`)).toBe('offline');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('records service-worker console output from the first script instruction', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, events } = await openHandle(worker);
      const tab = await testPage(handle);
      await tab.goto(app.origin);
      await tab.evaluate(async () => { await navigator.serviceWorker.register('/worker.js'); });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'console', text: 'worker started' })));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('claims the storage seed page while the browser is auto-attaching to new targets', async () => {
    const browser = await launch.connectChromium({ endpoint: chrome.endpoint }, call());
    const router = TargetRouter.of(browser.connection);
    const restored = await context();
    try {
      await router.enable();
      await importStorageState(browser.connection, restored, {
        cookies: [], origins: [{ origin: app.origin, localStorage: [{ name: 'token', value: 'saved' }] }],
      }, router);
      await expect(importStorageState(browser.connection, restored, {
        cookies: [], origins: [{ origin: 'invalid-private-value', localStorage: [] }],
      }, router)).rejects.toMatchObject({ code: 'SESSION_INVALID', message: 'the browser rejected the saved storage state' });
      const state = { cookies: [], origins: [{ origin: app.origin, localStorage: [], opfs: [{}] }] };
      expect(() => parseStorageState(JSON.stringify({ format: 'playwright-storage-state', version: 1, state }), { allowOpfs: false })).toThrow('not a storage-state object');
      expect(() => parseStorageState(JSON.stringify({ format: 'playwright-storage-state', version: 1, state }))).not.toThrow();
    } finally {
      await browser.close();
    }
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate("localStorage.getItem('token')", tab.session)).toBe('saved');
  });

  it.each([true, false])('saves files and reports independent copies with provider=%s', async (remote) => {
    const events: EngineEvent[] = [];
    const read = vi.fn(async (file: string, _signal: AbortSignal, _name: string) => readFile(file));
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: (event) => events.push(event), ownsFrame: (frame) => frame === targetId,
      ...(remote ? { downloads: { dir, read, provider: 'fixture' } } : {}),
    });
    await navigate(session);
    const files = await downloads.collectDownloads(async () => {
      await evaluate("const link = document.createElement('a'); link.href='/download'; link.click()");
    }, 1, 'context.waitForDownload', call());
    expect(files[0]?.suggestedFilename).toBe('my file.txt');
    expect(path.basename(files[0]!.path)).toBe('1-my_file.txt');
    expect(await readFile(files[0]!.path, 'utf8')).toBe('contents');
    await rm(files[0]!.path);
    expect(await files[0]!.text()).toBe('contents');
    expect(events).toMatchObject([{ type: 'download', suggestedFilename: 'my file.txt' }]);
    expect(read).toHaveBeenCalledTimes(remote ? 1 : 0);
    if (remote) expect(read).toHaveBeenCalledWith(expect.stringContaining(dir), expect.any(AbortSignal), 'my file.txt');
    const failure = new Error('trigger');
    await expect(downloads.collectDownloads(async () => { throw failure; }, 1, 'context.waitForDownload', call())).rejects.toBe(failure);
    await expect(downloads.collectDownloads(async () => {}, 2, 'context.waitForDownloads', call(50))).rejects.toThrow('0 of 2 downloads');
  });

  it('gives concurrent waits distinct downloads from the same tab', async () => {
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: () => {}, ownsFrame: (id) => id === targetId,
    });
    await navigate(session);
    let waiting = 0;
    const trigger = async () => {
      if (++waiting !== 2) return;
      await session.send('Runtime.evaluate', {
        expression: `for (const name of ['one.txt', 'two.txt']) {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([name]));
          a.download = name;
          a.click();
        }`, userGesture: true,
      });
    };
    const wait = () => downloads.collectDownloads(trigger, 1, 'context.waitForDownload', call());
    const files = (await Promise.all([wait(), wait()])).flat();
    expect((await Promise.all(files.map((file) => file.text()))).toSorted()).toEqual(['one.txt', 'two.txt']);
  });

  it('collects multiple files from different tabs in start order and ignores sibling contexts', async () => {
    const second = await page(contextId);
    const siblingId = await context();
    const sibling = await page(siblingId);
    const owned = new Set([targetId, second.targetId]);
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: () => {}, ownsFrame: (id) => owned.has(id),
    });
    const begin = async (tab: Session, name: string) => {
      await Promise.all([
        root.once('Browser.downloadWillBegin', (event) => event.suggestedFilename === name),
        tab.send('Runtime.evaluate', {
          expression: `const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([${JSON.stringify(name)}]));
            a.download = ${JSON.stringify(name)}; a.click()`, userGesture: true,
        }),
      ]);
    };
    await Promise.all([navigate(session), navigate(second.session), navigate(sibling.session)]);
    const foreign = new CdpDownloadManager(connection, siblingId, {
      dir, emit: () => {}, ownsFrame: (id) => id === sibling.targetId,
    });
    await foreign.configure();
    const batch = await downloads.collectDownloads(async () => {
      await begin(sibling.session, 'unrelated.txt');
      await begin(second.session, 'first.txt');
      await begin(session, 'last.txt');
    }, 2, 'context.waitForDownloads', call(), { count: 2 });
    expect(await Promise.all(batch.map((file) => file.text()))).toEqual(['first.txt', 'last.txt']);
  });

  it('cancels unfinished downloads on timeout and ignores work after cancellation', async () => {
    const emit = vi.fn();
    const downloads = new CdpDownloadManager(connection, contextId, { dir, emit, ownsFrame: (id) => id === targetId });
    await navigate(session);
    await downloads.configure();
    const canceled = vi.fn();
    const off = root.on('Browser.downloadProgress', ({ state }) => { if (state === 'canceled') canceled(); });
    await expect(downloads.collectDownloads(async () => {
      await evaluate("const a = document.createElement('a'); a.href='/pending'; a.click()");
    }, 1, 'context.waitForDownload', call(500))).rejects.toThrow('did not finish');
    await vi.waitFor(() => expect(canceled).toHaveBeenCalled());
    off();
    const trigger = vi.fn(async () => {});
    await expect(downloads.collectDownloads(trigger, 1, 'context.waitForDownload', { ...call(), signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'CANCELLED' });
    expect(trigger).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('attributes early logs and page errors, filters favicon failures and tracks app navigation', async () => {
    const tracker = new CdpPageLogTracker();
    tracker.hold(targetId);
    const events: EngineEvent[] = [];
    const off = installCdpAppLog(session, targetId, (event) => events.push(event), tracker, {
      ownNavigation: () => false, testPage: () => targetId,
    });
    await Promise.all([session.send('Runtime.enable'), session.send('Network.enable')]);
    await navigate(session);
    await evaluate("console.warn('hello'); setTimeout(()=>{throw new Error('boom')},0); Promise.all([fetch('/bad'),fetch('/favicon.ico')]).then(()=>true)");
    expect(events.some((event) => event.type === 'console')).toBe(false);
    tracker.assign(targetId, { id: 'one', first: true });
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'console', level: 'warning', text: 'hello', screenId: 'one', firstScreen: true }),
      expect.objectContaining({ type: 'pageError', screenId: 'one', error: expect.objectContaining({ message: 'boom' }) }),
      expect.objectContaining({ type: 'network', status: 404, method: 'GET', url: resolveUrl('/bad') }),
      { type: 'navigation', line: `navigated to ${app.origin}/` },
    ])));
    expect(events.filter((event) => event.type === 'network')).toHaveLength(1);
    tracker.markForeign(targetId);
    await evaluate("console.log('foreign')");
    expect(JSON.stringify(events)).not.toContain('foreign');
    off();
  });

  it('ignores console messages and errors replayed by Runtime on reattach', async () => {
    const tracker = new CdpPageLogTracker();
    const events: EngineEvent[] = [];
    const enableLog = async (tab: Session) => {
      installCdpAppLog(tab, targetId, (event) => events.push(event), tracker, {
        ownNavigation: () => false, testPage: () => targetId,
      });
      await tab.send('Runtime.enable');
    };
    await enableLog(session);
    await evaluate("console.log('before'); setTimeout(() => { throw new Error('once') }); true");
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await root.send('Target.detachFromTarget', { sessionId: session.sessionId });
    const { sessionId } = await root.send('Target.attachToTarget', { targetId, flatten: true });
    const reattached = connection.session(sessionId);
    await enableLog(reattached);
    await evaluate("console.log('after')", reattached);
    expect(events).toMatchObject([
      { type: 'console', text: 'before' }, { type: 'pageError', error: { message: 'once' } }, { type: 'console', text: 'after' },
    ]);
  });

  it('requires a dedicated default context and validates the previous target and all frame hooks on reconnect', async () => {
    const endpoint = () => chrome.endpoint;
    await expect(attachPersistentChromium(endpoint, call())).rejects.toThrow('only its dedicated default context');
    await root.send('Target.disposeBrowserContext', { browserContextId: contexts.pop()! });
    const binding = await attachPersistentChromium(endpoint, call());
    await binding.browser.close();
    const tab = await page();
    await navigate(tab.session);
    const key = JSON.stringify(CLOSED_SHADOW_ROOTS_KEY);
    await evaluate(`globalThis[Symbol.for(${key})] = true; document.body.append(document.createElement('iframe')); true`, tab.session);
    const identity = { contextId: binding.contextId, target: { targetId: tab.targetId, browserContextId: binding.contextId } };
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('closed shadow root tracking is unavailable');
    await evaluate(`frames[0][Symbol.for(${key})] = true`, tab.session);
    const frame = await otherFrame(tab.session);
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('closed shadow root tracking is unavailable');
    await evaluate(`globalThis[Symbol.for(${key})] = true`, frame);
    const background = await page();
    const both = { ...identity, otherTargetIds: [background.targetId] };
    await expect(attachPersistentChromium(endpoint, call(), both)).rejects.toThrow('closed shadow root tracking is unavailable');
    await evaluate(`globalThis[Symbol.for(${key})] = true`, background.session);
    const registry = JSON.stringify(REGISTRY_KEY);
    for (const source of [tab.session, background.session, frame]) {
      await evaluate(`document.body[Symbol.for('e2e.observation.ref')] = 'n1';
        globalThis[Symbol.for(${registry})] = new Map([['n1', new WeakRef(document.body)]]); true`, source);
    }
    const recovered = await attachPersistentChromium(endpoint, call(), both);
    expect(recovered.identity).toEqual(identity);
    for (const source of [tab.session, background.session, frame]) {
      expect(await evaluate(`[globalThis[Symbol.for(${registry})].size, Symbol.for('e2e.observation.ref') in document.body]`, source)).toEqual([0, false]);
    }
    await recovered.browser.close();
    await root.send('Target.closeTarget', { targetId: background.targetId });
    await root.send('Target.closeTarget', { targetId: tab.targetId });
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('original page no longer exists');
    await expect(attachPersistentChromium(endpoint, call(), { contextId: 'different' })).rejects.toThrow('different browser');
    await expect(attachPersistentChromium(endpoint, { ...call(), signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
