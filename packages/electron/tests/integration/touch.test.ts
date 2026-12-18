/**
 * `electron({ touchscreen: true })` on a real app: what the page reads of
 * the device, and which input each action reaches it as.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launch as launchHost } from '@e2e-dev/core';
import type { EngineCall, EngineScreen, EngineSessionHandle, LocatorAction, LocatorExpression, NodeRef, Screen } from '@e2e-dev/core/engine';
import { electron } from '../../src/engine.ts';
import type { ElectronApp, ElectronExtension } from '../../src/fixtures.ts';
import type { ElectronScreenMembers } from '../../src/screen-members.ts';
import { ROOT_ID } from '../../src/windows.ts';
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

// A checkbox a label draws, below the part of a list in view.
const FAR_DROP_PAGE = `<title>Far drop</title>
<style>body { margin: 0 } #card { width: 120px; height: 60px } #list { position: relative; height: 100px; overflow: auto }
  input { position: absolute; width: 0; height: 0; margin: 0; opacity: 0 } label { display: block; height: 40px }</style>
<div id="card" role="button" aria-label="Card">Card</div>
<div id="list"><div style="height: 400px"></div><input id="far" type="checkbox"><label for="far">Far</label></div>
<script>${RECORD}</script>`;

// A list whose centre is clear, and a bar over its lower part, where a swipe down puts the finger first.
const COVERED_PAGE = `<title>Covered</title>
<style>body { margin: 0 } #wrap { position: relative } #feed { height: 150px; overflow: auto } #bar { position: absolute; bottom: 0; width: 100%; height: 50px }</style>
<div id="wrap"><div id="feed" role="list" aria-label="Feed"><div style="height: 2000px">Rows</div></div><div id="bar">Bar</div></div>
<script>
  globalThis.log = [];
  document.addEventListener('touchstart', () => log.push('touchstart'), { capture: true, passive: true });
</script>`;

// Two buttons that change places while Shift is down.
const SHIFT_PAGE = `<title>Shift</title>
<style>body { margin: 0; display: flex } body.shift #tap { order: -1 } button { width: 120px; height: 60px }</style>
<button id="other">Other</button><button id="tap">Tap</button>
<script>${RECORD}
  addEventListener('keydown', (event) => event.key === 'Shift' && document.body.classList.add('shift'));
  addEventListener('keyup', (event) => event.key === 'Shift' && document.body.classList.remove('shift'));
</script>`;

// A drop zone a banner covers.
const COVERED_DROP_PAGE = `<title>Covered drop</title>
<style>body { margin: 0 } #card, #zone { width: 120px; height: 60px } #banner { position: fixed; top: 60px; left: 0; width: 100%; height: 80px }</style>
<div id="card" role="button" aria-label="Card">Card</div><div id="zone" role="region" aria-label="Zone" style="margin-top: 20px">Zone</div><div id="banner">Banner</div>
<script>${RECORD}</script>`;

// A 300px list in a wrapper that clips it to 100px, below the top of the window.
const CLIPPED_PAGE = `<title>Clipped</title>
<style>body { margin: 0 } #wrap { margin-top: 100px; height: 100px; overflow: clip } #feed { height: 300px; overflow: auto }</style>
<div id="wrap"><div id="feed" role="list" aria-label="Feed"><div style="height: 3000px">Rows</div></div></div>
<script>${RECORD}</script>`;

// A button that opens a file chooser.
const CHOOSER_PAGE = `<title>Chooser</title>
<input id="picker" type="file" style="display: none" onchange="document.title = this.files[0].name">
<button id="pick" onclick="document.getElementById('picker').click()">Pick</button>
<script>${RECORD}</script>`;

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

// A list wholly in the window whose lower part a fixed footer covers, in a page tall enough to scroll the list to the centre.
const FOOTER_PAGE = `<title>Footer</title>
<style>body { margin: 0 } #feed { margin-top: 230px; height: 150px; overflow: auto } #footer { position: fixed; bottom: 0; width: 100%; height: 100px }</style>
<div id="feed" role="list" aria-label="Feed"><div style="height: 2000px">Rows</div></div><div style="height: 1000px"></div><div id="footer">Footer</div>`;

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
    taps: string[];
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

  it('checks a box with a finger', async () => {
    const { handle, find, heard } = await launch(true);
    await handle.perform(await find('checkbox'), { kind: 'check' }, callOf());
    expect(await heard()).toContain('pointerdown:touch:box');
    await expect(handle.perform(await find('checkbox'), { kind: 'check' }, callOf())).resolves.toBeUndefined();
  });

  it('swipes a list whose touch takes the window to another document, and is done', async () => {
    const { handle, find, evaluate } = await launch(true);
    await evaluate(() => document.getElementById('list')?.addEventListener('touchend', () => { location.href = 'about:blank'; }));
    await expect(handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, callOf())).resolves.toBeUndefined();
  });

  it.each([
    [0.5, 1],
    [0.65, 1],
    [0.6501, 2],
    [0.75, 2],
    [1, 2],
  ])('swipes a list with a finger at least %s of the list, in %s equal drags of at most 0.65 of it', async (distance, drags) => {
    const { handle, find, touches, evaluate } = await launch(true);
    await handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance, durationMs: 400 }, callOf());
    // Each drag moves the finger as far as its share of the list's 150px, and further by the few pixels Chromium waits before a touch pans.
    const travel = (150 * distance) / drags;
    const recorded = await touches();
    const starts = recorded.filter((touch) => touch.type === 'touchstart');
    const ends = recorded.filter((touch) => touch.type === 'touchend');
    expect(starts).toHaveLength(drags);
    expect(ends).toHaveLength(drags);
    for (const [index, start] of starts.entries()) {
      const moved = start.y - (ends[index]?.y ?? start.y);
      expect(moved).toBeGreaterThanOrEqual(travel);
      expect(moved).toBeLessThanOrEqual(travel + 20);
    }
    // Each drag scrolls its share rounded to a whole pixel, and the list may coast on past that.
    await expect.poll(() => evaluate(() => document.getElementById('list')?.scrollTop ?? -1)).toBeGreaterThanOrEqual(Math.floor(150 * distance));
  });

  it('scrolls a list further on a shorter swipe, which lifts the finger faster', async () => {
    const scrolled: number[] = [];
    for (const durationMs of [2_000, 100]) {
      const { handle, find, evaluate } = await launch(true);
      await handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance: 0.5, durationMs }, callOf());
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      scrolled.push(await evaluate(() => document.getElementById('list')?.scrollTop ?? -1));
    }
    const [slow = 0, fast = 0] = scrolled;
    expect(slow).toBeGreaterThanOrEqual(75);
    expect(fast).toBeGreaterThan(slow);
  });

  it('sends no drag of a split swipe when its timeout has no room for every drag', async () => {
    const { handle, find, heard } = await launch(true);
    const error = await handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance: 1, durationMs: 2_000 }, callOf(undefined, 3_000)).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'OPERATION_TIMEOUT', cause: { code: 'OPERATION_TIMEOUT' } });
    expect(await heard()).toEqual([]);
  });

  it('starts no later drag of a split swipe once its timeout has no room for it, and reports the swipe as possibly committed', async () => {
    const { handle, find, heard, evaluate } = await launch(true);
    // The first touch holds the page long enough that the first drag ends with less time left than a drag takes, and
    // seconds before the call's end, so a hidden window's slow frames cannot cut the first drag short.
    await evaluate(() => {
      let touches = 0;
      document.getElementById('list')?.addEventListener('touchstart', () => {
        touches += 1;
        if (touches === 1) {
          const end = Date.now() + 2_500;
          while (Date.now() < end);
        }
      }, { passive: false });
    });
    const error = await handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance: 1, durationMs: 3_000 }, callOf(undefined, 8_000)).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    // Chromium sends the touchend of a touch that scrolls without waiting for the page, so the page can read it later.
    await expect.poll(async () => (await heard()).filter((event) => event.startsWith('touch'))).toEqual(['touchstart::list', 'touchend::list']);
  });

  it('reports a split swipe whose later drag is cut short by its timeout as possibly committed', async () => {
    const { handle, find, heard, evaluate } = await launch(true);
    // The second touch holds the page past the call's end. The call leaves the second drag room to start even when a
    // hidden window's slow frames hold the first drag's lift for a second or two.
    await evaluate(() => {
      let touches = 0;
      document.getElementById('list')?.addEventListener('touchstart', () => {
        touches += 1;
        if (touches === 2) {
          const end = Date.now() + 4_000;
          while (Date.now() < end);
        }
      }, { passive: false });
    });
    const error = await handle.perform(await find('list', 'Items'), { kind: 'swipe', direction: 'down', distance: 1, durationMs: 300 }, callOf(undefined, 4_000)).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    await expect.poll(async () => (await heard()).filter((event) => event.startsWith('touch')), { timeout: 8_000 }).toEqual(['touchstart::list', 'touchend::list', 'touchstart::list', 'touchcancel::list']);
  });

  it('starts a swipe on the part of a list its wrapper leaves in view', async () => {
    const { handle, find, heard, evaluate } = await launch(true, mainOf(CLIPPED_PAGE));
    await handle.perform(await find('list', 'Feed'), { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, callOf());
    expect(await heard()).toEqual(['pointerdown:touch:feed', 'touchstart::feed', 'touchend::feed']);
    // Half the list's 300px height, and further as the list coasts on.
    expect(await evaluate(() => document.getElementById('feed')?.scrollTop)).toBeGreaterThanOrEqual(150);
  });

  it('swipes between two points on its pace within a short step timeout in a hidden window', async () => {
    const { handle, evaluate } = await launch(true);
    const box = await evaluate(() => {
      const { x, y, width, height } = document.getElementById('list')?.getBoundingClientRect() ?? new DOMRect();
      return { x, y, width, height };
    });
    const from = { x: box.x + box.width / 2, y: box.y + box.height - 10 };
    // FIXME: a hidden window on Linux draws about once a second, and the moves that scroll are answered together a frame
    // or two later, so the swipe takes about two seconds there. A swipe whose moves each waited for an answer would take
    // a frame per move, about 19 seconds for these, which the timeout still fails.
    await handle.performAt(from, { kind: 'swipeTo', target: { x: from.x, y: box.y + 10 }, durationMs: 300 }, callOf(undefined, 6_000));
    expect(await evaluate(() => document.getElementById('list')?.scrollTop)).toBeGreaterThan(0);
  });

  it('keeps a screen swipe on the container under center when a nested scroller covers its lower edge', async () => {
    const page = `<title>Nested scroller</title>
<style>body { margin: 0 } #main { width: 500px; height: 400px; overflow: auto; position: relative } #nested { position: fixed; bottom: 0; left: 0; width: 500px; height: 140px; overflow: auto }</style>
<div id="main"><div style="height: 2000px">Main</div></div>
<div id="nested"><div style="height: 2000px">Nested</div></div>`;
    const { handle, evaluate } = await launch(true, mainOf(page));
    await handle.perform({ id: ROOT_ID, revision: '0' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, callOf());
    expect(await evaluate(() => ({ main: document.getElementById('main')?.scrollTop ?? -1, nested: document.getElementById('nested')?.scrollTop ?? -1 }))).toEqual({
      main: expect.any(Number),
      nested: 0,
    });
    expect(await evaluate(() => document.getElementById('main')?.scrollTop ?? 0)).toBeGreaterThan(0);
  });

  it('refuses a swipe that would start where another element covers the list, before the finger goes down', async () => {
    const { handle, find, heard } = await launch(true, mainOf(COVERED_PAGE));
    await expect(handle.perform(await find('list', 'Feed'), { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, callOf(undefined, 2_000))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await heard()).toEqual([]);
  });

  it('scrolls a list whose lower part a fixed footer covers to the window centre, then swipes it', async () => {
    const { handle, find, evaluate } = await launch(true, mainOf(FOOTER_PAGE));
    await handle.perform(await find('list', 'Feed'), { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, callOf());
    expect(await evaluate(() => document.getElementById('feed')?.scrollTop)).toBeGreaterThan(0);
  });

  it('holds a long press for its duration at one point', async () => {
    const { handle, find, touches } = await launch(true);
    await handle.perform(await find('button', 'Card'), { kind: 'longPress', durationMs: 300 }, callOf());
    const recorded = await touches();
    expect(recorded.map((touch) => touch.type)).toEqual(['touchstart', 'touchend']);
    const [start, end] = recorded.map(defined);
    expect(defined(end).at - defined(start).at).toBeGreaterThanOrEqual(290);
    expect({ x: defined(end).x, y: defined(end).y }).toEqual({ x: defined(start).x, y: defined(start).y });
  });

  it('drags with a finger: holds the source, moves into the target, and lifts there', async () => {
    const { handle, find, touches, evaluate } = await launch(true);
    await handle.perform(await find('button', 'Card'), { kind: 'dragTo', target: await find('region', 'Zone') }, callOf());
    const zone = await evaluate(() => {
      const { left, top, right, bottom } = document.getElementById('zone')?.getBoundingClientRect() ?? new DOMRect();
      return { left, top, right, bottom };
    });
    const card = await evaluate(() => {
      const { left, top, right, bottom } = document.getElementById('card')?.getBoundingClientRect() ?? new DOMRect();
      return { left, top, right, bottom };
    });
    const inside = (touch: TouchRecord, box: typeof zone): boolean => touch.x >= box.left && touch.x <= box.right && touch.y >= box.top && touch.y <= box.bottom;
    const recorded = await touches();
    const start = defined(recorded[0]);
    const last = defined(recorded.at(-1));
    const moves = recorded.filter((touch) => touch.type === 'touchmove');
    expect(start.type).toBe('touchstart');
    expect(inside(start, card)).toBe(true);
    expect(moves.some((touch) => inside(touch, zone))).toBe(true);
    expect(defined(moves[0]).at - start.at).toBeGreaterThanOrEqual(50);
    expect(last.type).toBe('touchend');
    expect(inside(last, zone)).toBe(true);
  });

  it('fails a drag onto a covered target before the finger goes down', async () => {
    const { handle, find, touches } = await launch(true, mainOf(COVERED_DROP_PAGE));
    await expect(handle.perform(await find('button', 'Card'), { kind: 'dragTo', target: await find('region', 'Zone') }, callOf(undefined, 1_500))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('banner'),
    });
    expect(await touches()).toEqual([]);
  });

  it('fails a drag onto a checkbox whose label is out of view, and scrolls nothing to measure it', async () => {
    const { handle, find, touches, evaluate } = await launch(true, mainOf(FAR_DROP_PAGE));
    await expect(handle.perform(await find('button', 'Card'), { kind: 'dragTo', target: await find('checkbox', 'Far') }, callOf(undefined, 1_500))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await evaluate(() => document.getElementById('list')?.scrollTop)).toBe(0);
    expect(await touches()).toEqual([]);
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

  it('opens a file chooser with a finger', async () => {
    const { handle, find, heard, evaluate } = await launch(true, mainOf(CHOOSER_PAGE));
    const note: LocatorAction = { kind: 'setInputFilePayloads', files: [{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') }] };
    await handle.perform(await find('button', 'Pick'), note, callOf());
    await expect.poll(() => evaluate(() => document.title)).toBe('note.txt');
    expect(await heard()).toContain('touchstart::pick');
  });

  it.each([
    ['tap', { kind: 'tap' }],
    ['longPress', { kind: 'longPress', durationMs: 1_500 }],
  ] as const)('fails a %s whose app quits as its finger goes down', async (_name, gesture) => {
    const { handle, windowId } = await launch(true);
    await mainProcessOf(handle).evaluate(({ app, BrowserWindow }, page) => {
      const window = new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true });
      window.webContents.on('page-title-updated', (_event, title) => title === 'Quit' && app.quit());
      void window.loadURL('data:text/html,' + encodeURIComponent(page));
    }, QUITTING_PAGE);
    const quitting = await windowId(2, 1);
    const [node] = await handle.locate(role('button', 'Quit'), callOf(quitting));
    await expect(handle.perform(defined(node).ref, gesture, callOf(quitting))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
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
  '/sliding': `<title>Sliding</title><style>body { margin: 0 }
  #strip { position: fixed; left: 0; top: 0; width: 100%; height: 60px }
  #panel { position: fixed; left: 0; top: 0; width: 20px; height: 60px; z-index: 1; transition: transform 450ms linear }
  #panel.open { transform: translateX(450px) }
</style>
<div id="strip" role="button" aria-label="Strip">Strip</div><button id="panel" aria-label="Toggle"></button>
<script>
  globalThis.taps = [];
  for (const type of ['touchstart', 'click']) document.addEventListener(type, (event) => taps.push(type + ':' + event.target.id), { capture: true, passive: true });
</script>`,
  // A pane that covers the window's centre and ends 40px below it, above a page that scrolls.
  '/pane-past-centre': `<title>Pane past centre</title><style>body { margin: 0 }</style><div role="list" style="height: calc(50vh + 40px); overflow: auto"><div style="height: 4000px">Rows</div></div><div style="height: 3000px"></div>`,
  // A card and a drop region, and a passive touchend listener that counts lifts.
  '/lift': `<title>Lift</title><style>body { margin: 0 }</style>
<div role="button" aria-label="Card" style="position: fixed; left: 20px; top: 20px; width: 80px; height: 40px">Card</div>
<div role="region" aria-label="Drop" style="position: fixed; left: 220px; top: 20px; width: 80px; height: 40px">Drop</div>
<script>
  globalThis.lifts = 0;
  document.addEventListener('touchend', () => { lifts += 1; }, { passive: true });
</script>`,
  // A card and a drop region, where a lift opens an alert in a task the touchend listener queues. The listener cancels
  // the touch, so Chromium answers the lift once the listener returns, before the alert opens.
  '/lift-alert': `<title>Lift alert</title><style>body { margin: 0 }</style>
<div role="button" aria-label="Card" style="position: fixed; left: 20px; top: 20px; width: 80px; height: 40px">Card</div>
<div role="region" aria-label="Drop" style="position: fixed; left: 220px; top: 20px; width: 80px; height: 40px">Drop</div>
<script>
  document.addEventListener('touchstart', () => undefined, { passive: false });
  document.addEventListener('touchend', (event) => {
    event.preventDefault();
    setTimeout(() => alert('lifted'), 0);
  }, { passive: false });
</script>`,
  '/nav': '<title>Nav</title><a href="/next">Next</a>',
  '/disabled-on-scroll': `<title>Disabled on scroll</title><style>body { margin: 0; height: 3000px }</style>
<button id="go" style="position: absolute; left: 0; top: 2000px; width: 120px; height: 60px">Go</button>
<div id="aria-go" role="button" aria-label="AriaGo" style="position: absolute; left: 0; top: 2100px; width: 120px; height: 60px">AriaGo</div>
<script>
  globalThis.taps = [];
  addEventListener('scroll', () => {
    document.getElementById('go').disabled = true;
    document.getElementById('aria-go').setAttribute('aria-disabled', 'true');
  }, { once: true });
  for (const type of ['touchstart', 'click']) document.addEventListener(type, (event) => taps.push(type + ':' + event.target.id), { capture: true, passive: true });
</script>`,
  '/next': '<title>Next</title><h1>Next</h1>',
  '/label-disabled-on-scroll': `<title>Label disabled on scroll</title><style>body { margin: 0; height: 3000px }</style>
<input id="box" type="checkbox"><label id="lbl" for="box" style="position: absolute; left: 0; top: 2000px; width: 120px; height: 60px">Agree</label>
<script>
  globalThis.taps = [];
  addEventListener('scroll', () => document.getElementById('box').setAttribute('aria-disabled', 'true'), { once: true });
  document.addEventListener('touchstart', (event) => taps.push('touchstart:' + event.target.id), { capture: true, passive: true });
</script>`,
  '/clipped-drop': `<title>Clipped drop</title><style>body { margin: 0 }</style>
<div id="card" role="button" aria-label="Card" style="width: 120px; height: 60px">Card</div>
<div style="height: 100px; overflow: auto"><div style="height: 60px"></div><div id="drop" role="region" aria-label="Drop" style="height: 130px">Drop</div></div>
<script>
  globalThis.points = [];
  document.addEventListener('touchmove', (event) => points.push([event.touches[0].clientX, event.touches[0].clientY]), { capture: true, passive: true });
</script>`,
  '/drag-source-moves': `<title>Drag source moves</title><style>body { margin: 0 }
  #card { position: fixed; left: 0; top: 20px; width: 180px; height: 40px }
  #card.moving { animation: shift 1s linear infinite alternate }
  @keyframes shift { from { transform: translateX(0) } to { transform: translateX(75px) } }
</style>
<button id="card">Card</button>
<div role="region" aria-label="Drop" style="position: fixed; left: 320px; top: 20px; width: 80px; height: 40px">Drop</div>
<div id="cover" style="position: fixed; left: 300px; top: 0; width: 120px; height: 80px"></div>
<script>
  globalThis.taps = [];
  document.addEventListener('touchstart', (event) => taps.push('touchstart:' + event.target.id), { capture: true, passive: true });
  setTimeout(() => document.getElementById('card').classList.add('moving'), 300);
  setTimeout(() => document.getElementById('cover').remove(), 700);
</script>`,
  '/contents': `<title>Contents</title><style>body { margin: 0 }
  #inner { display: inline-block; width: 120px; height: 60px; animation: slide 3s linear infinite alternate }
  @keyframes slide { from { transform: translateX(0) } to { transform: translateX(200px) } }
</style>
<div id="sliding" style="display: contents"><span id="inner">Inner</span></div>
<div id="wrap" style="display: contents"><div id="feed" style="height: 150px; overflow: auto"><div style="height: 2000px">Rows</div></div></div>
<script>
  globalThis.taps = [];
  document.addEventListener('touchstart', (event) => taps.push('touchstart:' + event.target.id), { capture: true, passive: true });
</script>`,
  '/swipe-button': `<title>Swipe button</title><style>body { margin: 0 }</style>
<button id="go" style="width: 200px; height: 200px">Go</button>
<script>
  globalThis.taps = [];
  for (const type of ['touchstart', 'click']) document.addEventListener(type, (event) => taps.push(type + ':' + event.target.id), { capture: true, passive: true });
</script>`,
  '/drag-source-disabled': `<title>Drag source disabled</title><style>body { margin: 0 }</style>
<button id="card" style="position: fixed; left: 20px; top: 20px; width: 80px; height: 40px">Card</button>
<div role="region" aria-label="Drop" style="position: fixed; left: 220px; top: 20px; width: 80px; height: 40px">Drop</div>
<div id="cover" style="position: fixed; left: 200px; top: 0; width: 120px; height: 80px"></div>
<script>
  globalThis.taps = [];
  document.addEventListener('touchstart', (event) => taps.push('touchstart:' + event.target.id), { capture: true, passive: true });
  setTimeout(() => { document.getElementById('card').disabled = true; }, 200);
  setTimeout(() => document.getElementById('cover').remove(), 600);
</script>`,
  '/draggable': `<title>Draggable</title><style>body { margin: 0 }</style>
<div draggable="true" role="button" aria-label="Card" style="width: 80px; height: 40px">Card</div>
<div role="region" aria-label="Drop" style="width: 80px; height: 40px; margin-top: 40px">Drop</div>
<script>
  globalThis.seen = [];
  document.querySelector('[role=region]').addEventListener('dragover', (event) => event.preventDefault());
  for (const type of ['dragstart', 'drop', 'touchstart', 'touchend']) document.addEventListener(type, () => seen.push(type), true);
</script>`,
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
  '/sliding-label': `<title>Sliding label</title><style>body { margin: 0 }
  input { position: absolute; width: 0; height: 0; margin: 0; opacity: 0 }
  label { display: block; width: 170px; height: 60px; animation: slide 3s linear infinite alternate }
  @keyframes slide { from { transform: translateX(0) } to { transform: translateX(200px) } }
</style>
<input id="agree" type="checkbox"><label for="agree">Agree</label>
<script>
  globalThis.seen = [];
  document.addEventListener('touchstart', (event) => seen.push(event.target.tagName), { capture: true, passive: true });
</script>`,
  '/paragraph': '<title>Paragraph</title><p style="font-size: 20px">The quick brown fox jumps over the lazy dog.</p>',
  '/framed': `<title>Framed</title><style>body { margin: 0 } iframe { display: block; border: 0; width: 300px; height: 200px }</style>
<script>
  globalThis.frame = [];
  addEventListener('message', (event) => frame.push(event.data));
  document.write('<iframe src="http://localhost:' + location.port + '/inner"></iframe>');
</script>`,
  '/inner': `<style>body { margin: 0 } #tap { display: block; width: 120px; height: 40px } #list { height: 150px; overflow: auto }</style>
<button id="tap">Tap</button><div id="list"><div style="height: 2000px">Rows</div></div>
<script>
  for (const type of ['touchstart', 'touchend', 'click']) {
    document.addEventListener(type, (event) => parent.postMessage(type + ':' + event.target.closest('[id]')?.id, '*'), { capture: true, passive: true });
  }
  document.getElementById('list').addEventListener('scroll', () => parent.postMessage('scrolled', '*'), { once: true });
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
    await screen.getByRole('button', 'Go').longPress({ duration: 100 });
    await screen.tapAt({ x: 50, y: 30 });
    await screen.keyboard.up('Shift');
    const seen = await screen.evaluate(() => window.seen);
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keyup:Shift']);
    const pointing = seen.filter((event) => !event.startsWith('key'));
    expect(pointing.filter((event) => event.startsWith('touchstart'))).toHaveLength(3);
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

  it('checks a box whose label draws it only once the label stops moving, and refuses one that never stops', async () => {
    const { screen } = await openOn('/sliding-label');
    const box = screen.getByRole('checkbox', 'Agree');
    // The reason says it is still moving, or, in a window that draws too few frames to tell, that it was never seen to hold still.
    await expect(box.check({ timeout: 1_100 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('it is not stable') });
    expect(await screen.evaluate(() => window.seen)).toEqual([]);
    await screen.evaluate(() => document.querySelector('label')?.style.setProperty('animation', 'none'));
    await box.check();
    expect(await screen.evaluate(() => window.seen)).toEqual(['LABEL']);
    expect(await box.isChecked()).toBe(true);
  });

  it('starts a window swipe on the scroll container under the window\'s centre, sized by it, when the container ends just past the centre', async () => {
    const { screen } = await openOn('/pane-past-centre');
    await screen.swipe({ direction: 'down' });
    const height = await screen.evaluate(() => document.querySelector('[role="list"]')?.clientHeight ?? 0);
    await expect.poll(() => screen.evaluate(() => document.querySelector('[role="list"]')?.scrollTop ?? -1)).toBeGreaterThanOrEqual(Math.floor(height * 0.5));
    expect(await screen.evaluate(() => window.scrollY)).toBe(0);
  });

  it('has the page count the lift of a tap, long press, drag, and swipe between two points by the time each step returns', async () => {
    const { screen } = await openOn('/lift');
    const card = screen.getByRole('button', 'Card');
    await card.tap();
    expect(await screen.evaluate(() => window.lifts)).toBe(1);
    await card.longPress({ duration: 100 });
    expect(await screen.evaluate(() => window.lifts)).toBe(2);
    await card.dragTo(screen.getByRole('region', 'Drop'));
    expect(await screen.evaluate(() => window.lifts)).toBe(3);
    await screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    expect(await screen.evaluate(() => window.lifts)).toBe(4);
  });

  it('completes a drag within its timeout when its lift opens an alert the dialog handler answers only after that timeout', async () => {
    const session = await openOn('/lift-alert');
    const types: string[] = [];
    await session.onDialog(async (dialog) => {
      types.push(dialog.type);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      await dialog.accept();
    });
    const started = performance.now();
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 2_000 });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(types).toEqual(['alert']);
  });

  it('taps and swipes inside a frame of another site', async () => {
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
    await screen.swipe({ from: { x: 60, y: 170 }, to: { x: 60, y: 60 } });
    // The frame fires its scroll event when it next draws, which can come after the touch ends.
    await expect.poll(heard).toHaveLength(7);
    const swiped = (await heard()).slice(4);
    expect(swiped).toContain('scrolled');
    expect(swiped.filter((event) => event !== 'scrolled')).toEqual(['touchstart:list', 'touchend:list']);
  });

  it('taps an element that slides into place where it comes to rest, not what was under it on the way', async () => {
    const { screen } = await openOn('/sliding');
    await screen.evaluate(() => document.getElementById('panel')?.classList.add('open'));
    await screen.getByRole('button', 'Toggle').tap();
    expect(await screen.evaluate(() => window.taps)).toEqual(['touchstart:panel', 'click:panel']);
  });

  it.each(['Go', 'AriaGo'])('refuses a button (%s) the page disables as it scrolls into view, rather than touch it once it rests', async (name) => {
    const { screen } = await openOn('/disabled-on-scroll');
    await expect(screen.getByRole('button', name).tap({ timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('it is disabled') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
  });

  it('refuses a drag whose source the page disables while the drag waits for its covered target', async () => {
    const { screen } = await openOn('/drag-source-disabled');
    await expect(screen.getByRole('button', 'Card').dragTo(screen.getByRole('region', 'Drop'), { timeout: 3_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('it is disabled') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
  });

  it('refuses to check a box whose label the page disables it for as the label scrolls into view', async () => {
    const { screen } = await openOn('/label-disabled-on-scroll');
    await expect(screen.locator('#lbl').check({ timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('disabled') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
    expect(await screen.locator('#box').isChecked()).toBe(false);
  });

  it('drags onto a target a scrolling container shows only the top of, into the part in view', async () => {
    const { screen } = await openOn('/clipped-drop');
    await screen.getByRole('button', 'Card').dragTo(screen.getByRole('region', 'Drop'), { timeout: 3_000 });
    const last = await screen.evaluate(() => {
      const [x = -1, y = -1] = window.points.at(-1) ?? [];
      return document.elementFromPoint(x, y)?.id;
    });
    expect(last).toBe('drop');
  });

  it('refuses a drag whose source starts to move while the drag waits for its covered target', async () => {
    const { screen } = await openOn('/drag-source-moves');
    await expect(screen.getByRole('button', 'Card').dragTo(screen.getByRole('region', 'Drop'), { timeout: 3_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('not stable') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
  });

  it('waits for an element with no box of its own (display: contents) to stop moving, and swipes the list it wraps', async () => {
    const { screen } = await openOn('/contents');
    await expect(screen.locator('#sliding').tap({ timeout: 1_100 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('it is not stable') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
    await screen.locator('#wrap').swipe({ direction: 'down' });
    expect(await screen.evaluate(() => document.getElementById('feed')?.scrollTop)).toBeGreaterThan(0);
  });

  it('refuses a touch swipe too short to pan at the page zoom, rather than tap what is under it', async () => {
    const session = await openOn('/swipe-button');
    const { screen } = session;
    const width = await screen.evaluate(() => innerWidth);
    await session.app.evaluate(({ webContents }) => {
      for (const contents of webContents.getAllWebContents()) contents.setZoomFactor(0.75);
    });
    await expect.poll(() => screen.evaluate(() => innerWidth)).toBeGreaterThan(width);
    await expect(screen.swipe({ from: { x: 80, y: 120 }, to: { x: 80, y: 100 }, duration: 180 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('too short') });
    expect(await screen.evaluate(() => window.taps)).toEqual([]);
  });

  it('follows a link a touch tap opens, so the next step reads the new page', async () => {
    const { screen } = await openOn('/nav');
    await screen.getByRole('link', 'Next').tap();
    expect(await screen.getByRole('heading', 'Next').textContent()).toBe('Next');
    expect(await screen.evaluate(() => location.pathname)).toBe('/next');
  });

  it('drags a draggable element with touch events and starts no HTML drag and drop', async () => {
    const { screen } = await openOn('/draggable');
    await screen.getByRole('button', 'Card').dragTo(screen.getByRole('region', 'Drop'));
    expect(await screen.evaluate(() => window.seen)).toEqual(['touchstart', 'touchend']);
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
