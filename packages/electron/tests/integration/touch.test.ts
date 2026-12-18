/**
 * `electron({ touchscreen: true })` on a real app: what the page reads of
 * the device, and which input each action reaches it as.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launch as launchHost } from '@e2e-dev/core';
import type { EngineCall, EngineScreen, EngineSessionHandle, LocatorExpression, NodeRef, Screen } from '@e2e-dev/core/engine';
import { electron } from '../../src/engine.ts';
import type { ElectronApp, ElectronExtension } from '../../src/fixtures.ts';
import type { ElectronScreenMembers } from '../../src/screen-members.ts';
import { testSteps } from '../unit/helpers/steps.ts';
import { electronBinary } from './electron-binary.ts';

// What the first script reads of the device, every event as `type:pointerType:id`, and each touch event's first changed
// touch with its time and modifiers.
const RECORD = `globalThis.first = { points: navigator.maxTouchPoints, events: 'ontouchstart' in window };
globalThis.log = [];
globalThis.touches = [];
for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'click', 'dblclick', 'contextmenu']) {
  document.addEventListener(type, (event) => {
    log.push(type + ':' + (event.pointerType ?? '') + ':' + (event.target.closest?.('[id]')?.id ?? ''));
    const touch = event.changedTouches?.[0];
    if (touch !== undefined) touches.push({ type, x: touch.clientX, y: touch.clientY, at: performance.now(), shift: event.shiftKey });
  }, { capture: true, passive: true });
}`;

const PAGE = `<title>Touch</title>
<style>body { margin: 0 } #list { height: 150px; overflow: auto } #card, #zone { display: inline-block; width: 120px; height: 60px }</style>
<button id="tap">Tap</button>
<label id="agree"><input type="checkbox" id="box"> Agree</label>
<div id="list" role="list" aria-label="Items"><div style="height: 2000px">Rows</div></div>
<div id="card" role="button" aria-label="Card">Card</div><div id="zone" role="region" aria-label="Zone">Zone</div>
<script>${RECORD}</script>`;

// Two buttons that change places while Shift is down.
const SHIFT_PAGE = `<title>Shift</title>
<style>body { margin: 0; display: flex } body.shift #tap { order: -1 } button { width: 120px; height: 60px }</style>
<button id="other">Other</button><button id="tap">Tap</button>
<script>${RECORD}
  addEventListener('keydown', (event) => event.key === 'Shift' && document.body.classList.add('shift'));
  addEventListener('keyup', (event) => event.key === 'Shift' && document.body.classList.remove('shift'));
</script>`;

// Asks the app to quit as soon as a finger touches it, and keeps its window busy so the touch is still on its way when
// the app closes the window.
const QUITTING_PAGE = `<title>Quitting</title>
<style>body { margin: 0 } #quit { width: 200px; height: 100px }</style>
<button id="quit">Quit</button>
<script>
  document.addEventListener('touchstart', () => {
    document.title = 'Quit';
    const end = Date.now() + 1000;
    while (Date.now() < end);
  }, { passive: true });
</script>`;

function mainOf(page: string): string {
  return `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true, autoHideMenuBar: true }).loadURL('data:text/html,' + encodeURIComponent(${JSON.stringify(page)})));
`;
}

const MAIN = mainOf(PAGE);

// The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
const FRAMED_MAIN = `const { app, BrowserWindow } = require('electron');
const http = require('node:http');
app.on('window-all-closed', () => undefined);
const serve = (html) => http.createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(html); });
const inner = serve('<script>parent.postMessage(navigator.maxTouchPoints, "*")</script>');
inner.listen(0, '127.0.0.1', () => {
  const outer = serve('<title>Framed</title><script>addEventListener("message", (event) => { globalThis.framePoints = event.data })</script><iframe src="http://localhost:' + inner.address().port + '/"></iframe>');
  outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/')));
});
`;

const signal = new AbortController().signal;
const disposables: (() => Promise<void>)[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function callOf(screen?: string, timeoutMs = 10_000): EngineCall {
  return { signal, timeoutMs, origin: 'test', ...(screen === undefined ? {} : { screenId: screen }) };
}

function role(value: string, name?: string): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }) },
  };
}

/** The members of the engine's handle the tests use, which the Electron engine has. */
type Handle = Required<Pick<EngineSessionHandle<ElectronExtension>, 'artifacts' | 'perform' | 'performAt' | 'locate' | 'extend' | 'screens' | 'openApp'>>;

function handleOf(handle: EngineSessionHandle<ElectronExtension>): Handle {
  const { artifacts, perform, performAt, locate, extend, screens, openApp } = handle;
  if (artifacts === undefined || perform === undefined || performAt === undefined || locate === undefined || extend === undefined || screens === undefined || openApp === undefined) {
    throw new Error('the engine handle lacks a member the tests use');
  }
  return { artifacts, perform: perform.bind(handle), performAt: performAt.bind(handle), locate: locate.bind(handle), extend: extend.bind(handle), screens, openApp: openApp.bind(handle) };
}

/** Whether `members` are what the Electron engine adds to each screen. */
function isScreenMembers(members: Record<string, unknown>): members is ElectronScreenMembers {
  return ['waitForURL', 'locator', 'evaluate', 'reload'].every((name) => typeof members[name] === 'function');
}

/** The app's main process, through the app members the engine adds. */
function mainProcessOf(handle: Handle): Pick<ElectronApp, 'evaluate'> {
  const { app } = handle.extend(testSteps(10_000), {} as Screen);
  if (app === undefined) throw new Error('the engine adds no app members');
  return app;
}

/** The value, which the test expects to be there. */
function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value');
  return value;
}

interface Running {
  readonly handle: Handle;
  /** The open windows once there are `count` of them. */
  screens(count: number): Promise<readonly EngineScreen[]>;
  /** The id of the window at `index` once there are `count` windows. */
  windowId(count: number, index: number): Promise<string>;
  /** What the engine adds to the screen `screen` names. */
  members(screen: string): ElectronScreenMembers;
  find(value: string, name?: string): Promise<NodeRef>;
  /** What the first window's page heard, without the moves. */
  heard(): Promise<string[]>;
  /** The touch events the first window's page heard, with the point and time of each. */
  touches(): Promise<TouchRecord[]>;
  /** Evaluates `fn` in the first window's page. */
  evaluate<R>(fn: () => R): Promise<R>;
}

type TouchRecord = { readonly type: string; readonly x: number; readonly y: number; readonly at: number; readonly shift: boolean };

declare global {
  // What the pages here record, read back with `evaluate`.
  interface Window {
    first: { points: number; events: boolean };
    log: string[];
    touches: TouchRecord[];
    framePoints?: number;
    points: [number, number][];
    seen: string[];
    frame: string[];
    lifts: number;
  }
}

async function launch(touchscreen: boolean, main = MAIN): Promise<Running> {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-touch-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), main);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'touch-test', main: 'main.js' }));
  const engine = electron({ executablePath: electronBinary(), touchscreen });
  if (engine.start === undefined) throw new Error('electron() returned an engine without start()');
  const worker = await engine.start({ app: { declared: { appPath: '.' } }, projectRoot: directory, headed: false, signal, onEvent: () => undefined });
  disposables.push(() => worker.dispose({ signal }));
  const handle = handleOf(await worker.launch({ signal }));
  await handle.openApp(undefined, callOf(undefined, 20_000));
  const screens = async (count: number): Promise<readonly EngineScreen[]> => {
    await expect.poll(async () => (await handle.screens.list(callOf())).screens.length, { timeout: 10_000 }).toBe(count);
    return (await handle.screens.list(callOf())).screens;
  };
  const windowId = async (count: number, index: number): Promise<string> => defined((await screens(count))[index]).id;
  const members = (screen: string): ElectronScreenMembers => {
    const { screen: membersOf } = handle.extend(testSteps(10_000), {} as Screen);
    if (membersOf === undefined) throw new Error('the engine adds no screen members');
    const added = membersOf({} as Screen, testSteps(10_000, { screenId: screen }));
    if (!isScreenMembers(added)) throw new Error('the engine adds other screen members');
    return added;
  };
  const first = await windowId(1, 0);
  const find = async (value: string, name?: string): Promise<NodeRef> => {
    const [node] = await handle.locate(role(value, name), callOf());
    if (node === undefined) throw new Error(`no ${value} in the window`);
    return node.ref;
  };
  const heard = async (): Promise<string[]> => (await members(first).evaluate(() => window.log)).filter((entry) => !entry.startsWith('touchmove'));
  const touches = (): Promise<TouchRecord[]> => members(first).evaluate(() => window.touches);
  const evaluate = <R>(fn: () => R): Promise<R> => members(first).evaluate(fn);
  return { handle, screens, windowId, members, find, heard, touches, evaluate };
}

describe('electron({ touchscreen: true })', () => {
  it('gives every window touch events from its first script and a touchscreen, one the app opens later from its first script', async () => {
    const { handle, windowId, members } = await launch(true);
    const first = await windowId(1, 0);
    const device = (): { points: number; events: boolean; coarse: boolean; noHover: boolean } => ({
      points: navigator.maxTouchPoints,
      events: 'ontouchstart' in window,
      coarse: matchMedia('(pointer: coarse)').matches,
      noHover: matchMedia('(hover: none)').matches,
    });
    // The app makes its first window as it starts, and its first script can run before the engine emulates a
    // touchscreen there: only the launch switch's touch events are sure by then.
    expect(await members(first).evaluate(() => window.first.events)).toBe(true);
    expect(await members(first).evaluate(device)).toEqual({ points: 1, events: true, coarse: true, noHover: true });
    // Full-page screenshots (`captureBeyondViewport`) must not drop touch emulation or pointer media queries.
    await handle.artifacts.screenshot?.({ fullPage: true }, callOf(first));
    expect(await members(first).evaluate(device)).toEqual({ points: 1, events: true, coarse: true, noHover: true });
    const later = `data:text/html,${encodeURIComponent(`<title>Later</title><script>${RECORD}</script>`)}`;
    await mainProcessOf(handle).evaluate(({ BrowserWindow }, url) => void new BrowserWindow({ show: false }).loadURL(url), later);
    const second = await windowId(2, 1);
    expect(await members(second).evaluate(() => window.first)).toEqual({ points: 1, events: true });
    expect(await members(second).evaluate(device)).toEqual({ points: 1, events: true, coarse: true, noHover: true });
  });

  it('makes a frame of another site read as a touchscreen before its first script runs', async () => {
    const { windowId, members } = await launch(true, FRAMED_MAIN);
    const first = await windowId(1, 0);
    await expect.poll(() => members(first).evaluate(() => window.framePoints), { timeout: 10_000 }).toBe(1);
  });

  it('taps with a finger, and clicks with the mouse when the test asks for a click', async () => {
    const { handle, find, heard } = await launch(true);
    const button = await find('button', 'Tap');
    await handle.perform(button, { kind: 'tap' }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:touch:tap', 'touchstart::tap', 'touchend::tap', 'click:touch:tap']);
    await handle.perform(button, { kind: 'tap', pointer: 'mouse' }, callOf());
    await expect.poll(async () => (await heard()).slice(4)).toEqual(['pointerdown:mouse:tap', 'click:mouse:tap']);
  });

  it('holds the modifiers before it reads where to tap', async () => {
    const { handle, find, heard, touches } = await launch(true, mainOf(SHIFT_PAGE));
    await handle.perform(await find('button', 'Tap'), { kind: 'tap', modifiers: ['Shift'] }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:touch:tap', 'touchstart::tap', 'touchend::tap', 'click:touch:tap']);
    expect((await touches()).map((touch) => touch.shift)).toEqual([true, true]);
  });

  it('double-taps and taps three times with a finger', async () => {
    const { handle, find, heard } = await launch(true);
    const button = await find('button', 'Tap');
    await handle.perform(button, { kind: 'doubleTap' }, callOf());
    await expect.poll(async () => (await heard()).filter((entry) => !entry.startsWith('pointerdown'))).toEqual([
      'touchstart::tap',
      'touchend::tap',
      'click:touch:tap',
      'touchstart::tap',
      'touchend::tap',
      'click:touch:tap',
      'dblclick::tap',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = (await heard()).length;
    await handle.perform(button, { kind: 'multiTap', count: 3 }, callOf());
    await expect.poll(async () => (await heard()).slice(before).filter((entry) => entry.startsWith('touchstart'))).toEqual(['touchstart::tap', 'touchstart::tap', 'touchstart::tap']);
  });

  it('fails a tap whose app quits as its finger goes down', async () => {
    const { handle, windowId } = await launch(true);
    await mainProcessOf(handle).evaluate(({ app, BrowserWindow }, page) => {
      const window = new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true });
      window.webContents.on('page-title-updated', (_event, title) => title === 'Quit' && app.quit());
      void window.loadURL('data:text/html,' + encodeURIComponent(page));
    }, QUITTING_PAGE);
    const quitting = await windowId(2, 1);
    const [node] = await handle.locate(role('button', 'Quit'), callOf(quitting));
    await expect(handle.perform(defined(node).ref, { kind: 'tap' }, callOf(quitting))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('keeps hover and secondary taps on the mouse', async () => {
    const { handle, find, heard, evaluate } = await launch(true);
    await evaluate(() => document.addEventListener('pointermove', (event) => window.log.push(`pointermove:${event.pointerType}`), { once: true }));
    const button = await find('button', 'Tap');
    await handle.perform(button, { kind: 'hover' }, callOf());
    await expect.poll(heard).toEqual(['pointermove:mouse']);
    await handle.perform(button, { kind: 'secondaryTap' }, callOf());
    await expect.poll(heard).toEqual(['pointermove:mouse', 'pointerdown:mouse:tap', 'contextmenu:mouse:tap']);
  });

  it('leaves a target with no touchscreen on the mouse', async () => {
    const { handle, members, windowId, find, heard } = await launch(false);
    expect(await members(await windowId(1, 0)).evaluate(() => ({
      points: navigator.maxTouchPoints,
      coarse: matchMedia('(pointer: coarse)').matches,
      noHover: matchMedia('(hover: none)').matches,
    }))).toEqual({ points: 0, coarse: false, noHover: false });
    await handle.perform(await find('button', 'Tap'), { kind: 'tap' }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:mouse:tap', 'click:mouse:tap']);
  });
});

// Pages an app serves on 127.0.0.1, one shown per launch. `/framed` holds a frame of `/inner` on localhost: another site.
// FIXME: `/framed` does not scroll. In Electron 45, input sent at a point over a frame of another site in a page that
// scrolls does not reach the frame, a mouse click included, where Chromium delivers it; nothing the engine sends changes that.
const SERVED: Record<string, string> = {
  '/go': `<title>Go</title><style>body { margin: 0 }</style>
<button id="go" style="position: fixed; left: 0; top: 0; width: 120px; height: 60px; border: 4px solid">Go</button>
<script>
  globalThis.points = [];
  document.addEventListener('touchstart', (event) => points.push([event.touches[0].clientX, event.touches[0].clientY]), { capture: true, passive: true });
</script>`,
  // A card, and a passive touchend listener that counts lifts.
  '/lift': `<title>Lift</title><style>body { margin: 0 }</style>
<div role="button" aria-label="Card" style="position: fixed; left: 20px; top: 20px; width: 80px; height: 40px">Card</div>
<script>
  globalThis.lifts = 0;
  document.addEventListener('touchend', () => { lifts += 1; }, { passive: true });
</script>`,
  // A card and a drop region, where a lift opens an alert in a task the touchend listener queues. The listener cancels
  // the touch, so Chromium answers the lift once the listener returns, before the alert opens.
  '/nav': '<title>Nav</title><a href="/next">Next</a>',
  '/next': '<title>Next</title><h1>Next</h1>',
  '/held-keys': `<title>Held keys</title><style>body { margin: 0 }</style>
<button id="go" style="width: 200px; height: 100px">Go</button>
<script>
  globalThis.seen = [];
  for (const type of ['keydown', 'keyup', 'touchstart', 'touchend', 'pointerdown', 'click']) {
    document.addEventListener(type, (event) => {
      seen.push(type + (type.startsWith('key') ? ':' + event.key : '') + (event.shiftKey ? '+shift' : '') + (event.altKey ? '+alt' : ''));
    }, true);
  }
</script>`,
  '/replaced': `<title>Replaced</title><style>body { margin: 0 } button { width: 200px; height: 100px }</style>
<button id="go" disabled>Go</button>
<script>
  globalThis.seen = [];
  document.addEventListener('touchstart', (event) => seen.push('touchstart' + (event.shiftKey ? '+shift' : '')), true);
</script>`,
  '/paragraph': '<title>Paragraph</title><p style="font-size: 20px">The quick brown fox jumps over the lazy dog.</p>',
  '/framed': `<title>Framed</title><style>body { margin: 0 } iframe { display: block; border: 0; width: 300px; height: 200px }</style>
<script>
  globalThis.frame = [];
  addEventListener('message', (event) => frame.push(event.data));
  document.write('<iframe src="http://localhost:' + location.port + '/inner"></iframe>');
</script>`,
  '/inner': `<style>body { margin: 0 } #tap { display: block; width: 120px; height: 40px }</style>
<button id="tap">Tap</button>
<script>
  for (const type of ['touchstart', 'touchend', 'click']) {
    document.addEventListener(type, (event) => parent.postMessage(type + ':' + event.target.closest('[id]')?.id, '*'), { capture: true, passive: true });
  }
  document.addEventListener('mousemove', () => parent.postMessage('ready', '*'), { once: true });
</script>`,
};

const SERVING_MAIN = `const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const pages = ${JSON.stringify(SERVED)};
app.on('window-all-closed', () => undefined);
const server = http.createServer((request, response) => {
  const page = pages[new URL(request.url, 'http://127.0.0.1').pathname];
  response.writeHead(page === undefined ? 404 : 200, { 'Content-Type': 'text/html' });
  response.end(page ?? '');
});
server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true }).loadURL('http://127.0.0.1:' + server.address().port + process.env.E2E_PAGE)));
`;

/** A session on an app showing the page `route`, opened through the public `launch`. */
async function openOn(route: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-touch-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), SERVING_MAIN);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'touch-test', main: 'main.js' }));
  const session = await launchHost(electron({ executablePath: electronBinary(), touchscreen: true, env: { E2E_PAGE: route } }), { app: { appPath: '.' }, cwd: directory });
  disposables.push(() => session.dispose());
  await session.app.open();
  return session;
}

describe('electron({ touchscreen: true }) through the public API', () => {
  it('taps a viewport point, and a locator position measured from inside the border, at the requested coordinates', async () => {
    const { screen } = await openOn('/go');
    await screen.tapAt({ x: 50, y: 30 });
    await screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await screen.evaluate(() => window.points)).toEqual([[50, 30], [16, 22]]);
  });

  it('reports the keys the test holds on every touch, pointer, and click event, as a real device does', async () => {
    const { screen } = await openOn('/held-keys');
    // FIXME: on Linux under xvfb, a window that was never shown missed a key sent before anything in its page had focus,
    // while the keys after it reached the page. Focus is given first, so the test reads the keys touches report, not that.
    // Chromium also drops a key that reaches a page before the page commits its first frame, which a busy machine
    // delays past the load: the page draws two frames before the first key.
    await screen.getByRole('button', 'Go').focus();
    await screen.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))));
    await screen.keyboard.down('Shift');
    await screen.getByRole('button', 'Go').tap();
    await screen.tapAt({ x: 50, y: 30 });
    await screen.keyboard.up('Shift');
    const seen = await screen.evaluate(() => window.seen);
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keyup:Shift']);
    const pointing = seen.filter((event) => !event.startsWith('key'));
    expect(pointing.filter((event) => event.startsWith('touchstart'))).toHaveLength(2);
    expect(pointing).toContain('pointerdown+shift');
    expect(pointing).toContain('click+shift');
    expect(pointing.filter((event) => !event.endsWith('+shift'))).toEqual([]);
  });

  it('leaves a key the test holds down when a tap asks for it too, and adds the keys it does not hold', async () => {
    const { screen } = await openOn('/held-keys');
    // FIXME: focus is given, and two frames drawn, first for the reasons the test above gives.
    await screen.getByRole('button', 'Go').focus();
    await screen.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))));
    await screen.keyboard.down('Shift');
    await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift', 'Alt'] });
    await screen.getByRole('button', 'Go').click();
    await screen.keyboard.up('Shift');
    const seen = await screen.evaluate(() => window.seen);
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keydown:Alt+shift+alt', 'keyup:Alt+shift', 'keyup:Shift']);
    expect(seen.filter((event) => event.startsWith('click'))).toEqual(['click+shift', 'click+shift+alt', 'click+shift']);
  });

  it('locates a tap again when the page replaces its button while the tap waits for it, the modifier it asks for already held', async () => {
    const { screen } = await openOn('/replaced');
    await screen.keyboard.down('Shift');
    await screen.evaluate(() => {
      setTimeout(() => {
        const next = document.createElement('button');
        next.textContent = 'Go';
        document.getElementById('go')?.replaceWith(next);
      }, 150);
    });
    await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'], timeout: 2_000 });
    await screen.keyboard.up('Shift');
    expect(await screen.evaluate(() => window.seen)).toEqual(['touchstart+shift']);
  });

  it('has the page count the lift of a tap by the time the step returns', async () => {
    const { screen } = await openOn('/lift');
    await screen.getByRole('button', 'Card').tap();
    expect(await screen.evaluate(() => window.lifts)).toBe(1);
  });

  it('taps inside a frame of another site', async () => {
    const { screen } = await openOn('/framed');
    const heard = (): Promise<string[]> => screen.evaluate(() => window.frame);
    // FIXME: Chromium can route input to a frame of another site only some time after the frame's script runs. A tap
    // sent before then lost its touch events, or all of its events, on a busy machine. The frame says it is ready on
    // the first mouse move that reaches it at the point of the tap. The mouse moves 1px each time, so each move is new.
    let x = 60;
    await expect
      .poll(
        async () => {
          x = x === 60 ? 61 : 60;
          await screen.mouse.move(x, 20);

          return heard();
        },
        { timeout: 10_000 },
      )
      .toContain('ready');
    await screen.tapAt({ x: 60, y: 20 });
    await expect.poll(heard).toEqual(['ready', 'touchstart:tap', 'touchend:tap', 'click:tap']);
  });

  it('follows a link a touch tap opens, so the next step reads the new page', async () => {
    const { screen } = await openOn('/nav');
    await screen.getByRole('link', 'Next').tap();
    expect(await screen.getByRole('heading', 'Next').textContent()).toBe('Next');
    expect(await screen.evaluate(() => location.pathname)).toBe('/next');
  });

  it('selects no text with a triple tap, where a triple click selects the paragraph', async () => {
    const { screen } = await openOn('/paragraph');
    const paragraph = screen.getByText('The quick brown fox jumps over the lazy dog.');
    await paragraph.tap({ count: 3 });
    expect(await screen.evaluate(() => getSelection()?.toString())).toBe('');
    await paragraph.click({ count: 3 });
    expect((await screen.evaluate(() => getSelection()?.toString()))?.trim()).toBe('The quick brown fox jumps over the lazy dog.');
  });
});
