/** Elements in an iframe a CSS transform draws, through the public `launch(web())` API. */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web, type BrowserName } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { appAt, call, openHandle, startWorker } from '../helpers/harness.ts';

/** Two 100 by 40 buttons side by side, each recording a click on it in `window.clicked`. */
const FRAME_DOCUMENT = "<style>body{margin:0}button{display:block;float:left;width:100px;height:40px;margin:0;border:0}</style><button onclick='parent.clicked.push(this.textContent)'>Left</button><button onclick='parent.clicked.push(this.textContent)'>Right</button>";

/** The first node in `tree` named `name`, depth first. */
function named(tree: SemanticNode, name: string): SemanticNode | undefined {
  if (tree.name === name) return tree;
  for (const child of tree.children ?? []) {
    const found = named(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A page with the two buttons in a 200 by 40 iframe styled by `style`, laid out at 50, 50, and placed in the page by `wrap`. */
function framed(style: string, wrap = (iframe: string) => iframe): string {
  return `<!doctype html><style>body{margin:0}</style><script>window.clicked = []</script>${wrap(`<iframe style="display:block;border:0;width:200px;height:40px;margin:50px;${style}" srcdoc="${FRAME_DOCUMENT}"></iframe>`)}`;
}

/** Styles that Chromium flattens a `transform-style: preserve-3d` element's children for, by a short name. */
const GROUPING: Readonly<Record<string, string>> = {
  'overflow-clip': 'overflow:clip',
  'will-change': 'will-change:opacity',
  'backdrop-filter': 'backdrop-filter:blur(1px)',
  'box-reflect': '-webkit-box-reflect:below',
  'view-transition': 'view-transition-name:run',
  'mask-box-image': '-webkit-mask-box-image:linear-gradient(black,black)',
};

/** The browsers other than Chromium, where Playwright's builds are installed. */
const OTHER_BROWSERS: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

const ROUTES: Readonly<Record<string, string>> = {
  '/moved': framed('transform:translate(30px, 20px)'),
  '/mirrored': framed('transform:scaleX(-1)'),
  '/turned': framed('transform:rotate(180deg)'),
  '/scaled': framed('transform:scale(2);transform-origin:0 0'),
  '/pushed': framed('translate:0 0 100px', (iframe) => `<div style="display:flow-root;perspective:200px;perspective-origin:0 0">${iframe}</div>`),
  '/unchanged': framed('scale:1;rotate:0deg'),
  '/in-inline': framed('', (iframe) => `<span style="transform:scale(2)">${iframe}</span>`),
  '/in-contents': framed('', (iframe) => `<div style="display:contents;transform:scale(2)">${iframe}</div>`),
  '/in-dialog': framed('', (iframe) => `<div style="transform:scale(2)"><dialog style="margin:0;padding:0;border:0;width:300px;height:140px">${iframe}</dialog></div><script>document.querySelector('dialog').showModal()</script>`),
  '/offset-calc': framed('translate:calc(10% + 2px) 3px'),
  '/fractional': framed('width:33.3333%'),
  '/preserved': framed('transform:rotateY(60deg)', (iframe) => `<div style="perspective:200px;perspective-origin:0 0"><div style="transform-style:preserve-3d">${iframe}</div></div>`),
  '/flat-perspective': framed('transform:perspective(200px)'),
  '/transform-preserved': framed('transform:rotateY(60deg)', (iframe) => `<div style="transform:perspective(200px);transform-style:preserve-3d">${iframe}</div>`),
  '/turned-twice': framed('transform:rotateY(60deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d">${iframe}</div>`),
  '/flattened-twice': framed('transform:rotateY(60deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d;opacity:.5">${iframe}</div>`),
  '/clipped-flattened': framed('transform:rotateY(-120deg)', (iframe) => `<div style="position:absolute;left:0;top:0;width:300px;transform:rotateY(60deg);transform-style:preserve-3d;clip:rect(0px,300px,140px,0px)">${iframe}</div>`),
  '/static-clipped': framed('transform:rotateY(-120deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d;clip:rect(0px,300px,140px,0px)">${iframe}</div>`),
  '/flattened': framed('transform:rotateY(-120deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d;opacity:.5">${iframe}</div>`),
  ...Object.fromEntries(Object.entries(GROUPING).map(([name, style]) => [`/grouped-${name}`, framed('transform:rotateY(-120deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d;${style}">${iframe}</div>`)])),
  '/flipped-twice': framed('transform:rotateY(180deg)', (iframe) => `<div style="width:300px;transform:rotateY(180deg);transform-style:preserve-3d">${iframe}</div>`),
  '/grouped-flipped-twice': framed('transform:rotateY(180deg)', (iframe) => `<div style="width:300px;transform:rotateY(180deg);transform-style:preserve-3d;will-change:opacity">${iframe}</div>`),
  '/barely-widened': `<!doctype html><style>body{margin:0}</style><script>window.clicked = []</script><iframe style="display:block;border:0;width:2000px;height:40px;transform-origin:0 0;transform:scaleX(1.0005)" srcdoc="<style>body{margin:0}button{display:block;width:2000px;height:40px;margin:0;border:0}</style><button>Left</button>"></iframe>`,
  '/barely-narrowed': `<!doctype html><style>body{margin:0}</style><script>window.clicked = []</script><iframe style="display:block;border:0;width:1000px;height:40px;transform-origin:0 0;transform:scaleX(0.9992)" srcdoc="<style>body{margin:0}button{display:block;width:1000px;height:40px;margin:0;border:0}</style><button>Left</button>"></iframe>`,
  // Chromium flattens the outer element's group (`will-change`) but keeps the two turns below it in one 3D space, where
  // they add up to rotateY(120deg) and mirror the frame. All three turns composed, or each flattened, narrow it by the
  // same amount without mirroring it.
  '/partly-flattened': framed('transform:rotateY(60deg)', (iframe) => `<div style="width:300px;transform:rotateY(-40.89339465deg);transform-style:preserve-3d;will-change:opacity"><div style="transform:rotateY(60deg);transform-style:preserve-3d">${iframe}</div></div>`),
  // The wrapper's plane crosses the frame's, and the half of it in front would take the clicks the frame's right half shows.
  '/turned-back': framed('transform:rotateY(40deg);pointer-events:auto', (iframe) => `<div style="width:300px;transform:rotateY(-40deg);transform-style:preserve-3d;pointer-events:none">${iframe}</div>`),
  '/on-path': framed("offset-path:path('M 150 70 L 0 70');offset-rotate:auto"),
  // A whole turn draws the frame upright, but only the browser's drawing can say so, which a turn by no angle does not need.
  '/upright-middle': framed('rotate:360deg'),
  '/nested-upright': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:400px;height:200px" src="/upright-middle"></iframe>',
  // A form names its fields as its own properties, so this one hides the form's `matches`.
  '/in-form': framed('', (iframe) => `<form><input type="hidden" name="matches">${iframe}</form>`),
  '/dialog-tilted': framed('', (iframe) => `<div style="perspective:250px"><dialog style="margin:0;padding:0;border:0;width:300px;height:140px;transform:rotateY(20deg)">${iframe}</dialog></div><script>document.querySelector('dialog').showModal()</script>`),
  '/bordered-perspective': framed('border:10px solid black;padding:15px;transform:perspective(200px) scale(2);transform-origin:0 0'),
  '/bordered-scaled': framed('border:10px solid black;padding:15px;transform:scale(2);transform-origin:0 0'),
  '/full-turn': framed('transform:rotate(360deg)'),
};

describe('an iframe a CSS transform draws', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let url = '';
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    prepared = prepare(web(), { app: { url } });
  });

  afterAll(async () => {
    await prepared?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('taps a position in an element of a frame a transform only moves', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/moved');
    await session.screen.frameLocator('iframe').getByRole('button', 'Left').tap({ position: { x: 10, y: 10 } });
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual(['Left']);
  });

  it.each(['/scaled', '/pushed', '/offset-calc', '/dialog-tilted', '/flat-perspective', '/flipped-twice', '/grouped-flipped-twice', '/turned-back', '/static-clipped', '/bordered-perspective', '/bordered-scaled', '/full-turn'])('taps a position in an element of a frame %s, where the element shows', async (route) => {
    await using session = await launch(prepared);
    await session.screen.navigate(route);
    await session.screen.frameLocator('iframe').getByRole('button', 'Right').tap({ position: { x: 10, y: 10 } });
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it.each(['/mirrored', '/turned', '/preserved', '/flattened', '/clipped-flattened', ...Object.keys(GROUPING).map((name) => `/grouped-${name}`)])('refuses a tap at a position in an element of a frame %s, where no box says where the element shows', async (route) => {
    await using session = await launch(prepared);
    await session.screen.navigate(route);
    const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
    await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(await left.boundingBox()).toBeNull();
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual([]);
    // The element is still there to tap without a position.
    await left.tap();
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual(['Left']);
  });

  // FIXME: Chromium's own tap maps its point through each frame's transform on its own, which misses how a turn of a
  // frame composes with turns above it in one 3D space, so it finds the frame covered and refuses the tap rather than
  // tapping where the element does not show.
  it.each(['/transform-preserved', '/turned-twice', '/partly-flattened'])('refuses a tap at a position in an element of a frame %s, and a tap of the element, without tapping anything', async (route) => {
    await using session = await launch(prepared);
    await session.screen.navigate(route);
    const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
    await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(await left.boundingBox()).toBeNull();
    await expect(left.tap({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual([]);
  });

  it('taps a position in an element of an upright frame a transform that is not plain draws, inside another frame', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/nested-upright');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 150, y: 50, width: 100, height: 40 });
    await right.tap({ position: { x: 10, y: 10 } });
    expect(await session.screen.evaluate<string[]>('frames[0].clicked')).toEqual(['Right']);
  });

  // Playwright's own tap with no position misses an element a motion path turns, so only the refusal is checked here.
  it('refuses a tap at a position in an element of a frame a motion path turns', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/on-path');
    const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
    await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(await left.boundingBox()).toBeNull();
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual([]);
  });

  it('shows the agent the box of an element in a frame where it shows, a scale of a hair included, and none in one a transform mirrors or turns', async () => {
    const { worker } = await startWorker(web({}), { app: appAt(url) });
    const opened = await openHandle(worker);
    try {
      const boxes: Record<string, SemanticNode['rect']> = {};
      for (const route of Object.keys(ROUTES)) {
        await opened.handle.navigate({ url: `${url}${route}` }, call());
        await expect.poll(async () => named((await opened.handle.observe({}, call())).root, 'Left')).toBeDefined();
        boxes[route] = named((await opened.handle.observe({}, call())).root, 'Left')?.rect;
      }
      expect(boxes).toEqual({
        '/moved': { x: 80, y: 70, width: 100, height: 40 },
        '/mirrored': undefined,
        '/turned': undefined,
        '/scaled': { x: 50, y: 50, width: 200, height: 80 },
        '/pushed': { x: 100, y: 100, width: 200, height: 80 },
        '/unchanged': { x: 50, y: 50, width: 100, height: 40 },
        '/in-inline': { x: 50, y: 50, width: 100, height: 40 },
        '/in-contents': { x: 50, y: 50, width: 100, height: 40 },
        '/in-dialog': { x: 50, y: 50, width: 100, height: 40 },
        '/offset-calc': { x: 72, y: 53, width: 100, height: 40 },
        '/fractional': { x: 50, y: 50, width: 100, height: 40 },
        '/preserved': undefined,
        '/flat-perspective': { x: 50, y: 50, width: 100, height: 40 },
        '/transform-preserved': undefined,
        '/turned-twice': undefined,
        '/flattened': undefined,
        '/clipped-flattened': undefined,
        ...Object.fromEntries(Object.keys(GROUPING).map((name) => [`/grouped-${name}`, undefined])),
        // Two half turns about the middle both share draw the frame as laid out, whether the wrapper keeps it in 3D or not.
        '/flipped-twice': { x: expect.closeTo(50, 3), y: 50, width: expect.closeTo(100, 3), height: 40 },
        '/grouped-flipped-twice': { x: expect.closeTo(50, 3), y: 50, width: expect.closeTo(100, 3), height: 40 },
        // `clip` applies to a positioned box only: the two turns compose to rotateY(-60deg), which narrows the frame by half.
        '/static-clipped': { x: expect.closeTo(100, 3), y: 50, width: expect.closeTo(50, 3), height: 40 },
        // Opacity flattens the wrapper, so each turn narrows the frame by cos 60deg about the middle both share.
        '/flattened-twice': { x: expect.closeTo(125, 3), y: 50, width: expect.closeTo(25, 3), height: 40 },
        '/partly-flattened': undefined,
        // The two turns about the middle both share cancel out in one 3D space.
        '/turned-back': { x: expect.closeTo(50, 3), y: 50, width: expect.closeTo(100, 3), height: 40 },
        '/on-path': undefined,
        '/upright-middle': { x: 50, y: 50, width: 100, height: 40 },
        '/nested-upright': { x: 50, y: 50, width: 100, height: 40 },
        '/barely-widened': { x: 0, y: 0, width: expect.closeTo(2001, 2), height: 40 },
        '/barely-narrowed': { x: 0, y: 0, width: expect.closeTo(999.2, 2), height: 40 },
        '/in-form': { x: 50, y: 50, width: 100, height: 40 },
        // Drawn without the perspective above it, the dialog's turn only narrows it: by cos 20deg about its middle.
        '/dialog-tilted': { x: expect.closeTo(150 - 100 * Math.cos(Math.PI / 9), 3), y: 50, width: expect.closeTo(100 * Math.cos(Math.PI / 9), 3), height: 40 },
        '/bordered-perspective': { x: 100, y: 100, width: 200, height: 80 },
        '/bordered-scaled': { x: 100, y: 100, width: 200, height: 80 },
        '/full-turn': { x: 50, y: 50, width: 100, height: 40 },
      });
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  // These browsers tell a page nothing of how they draw a frame, so only a frame CSS alone places gets boxes there.
  describe.each(OTHER_BROWSERS)('in $name', ({ name, installed }) => {
    let other: PreparedEngine<ReturnType<typeof web>>;

    beforeAll(() => {
      if (installed) other = prepare(web({ browser: name }), { app: { url } });
    });

    afterAll(async () => {
      await other?.dispose();
    });

    it.skipIf(!installed)('taps a position in an element of a frame CSS alone places', async () => {
      await using session = await launch(other);
      for (const [route, expected] of [
        ['/unchanged', { x: 150, y: 50, width: 100, height: 40 }],
        ['/full-turn', { x: 150, y: 50, width: 100, height: 40 }],
        ['/bordered-scaled', { x: 300, y: 100, width: 200, height: 80 }],
      ] as const) {
        await session.screen.navigate(route);
        const right = session.screen.frameLocator('iframe').getByRole('button', 'Right');
        expect(await right.boundingBox()).toEqual(expected);
        await right.tap({ position: { x: 10, y: 10 } });
        expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
      }
    }, 60_000);

    it.skipIf(!installed)('shows the agent the box of an element in a frame CSS alone places, and none in one only the drawing places', async () => {
      const { worker } = await startWorker(web({ browser: name }), { app: appAt(url) });
      const opened = await openHandle(worker);
      try {
        const boxes: Record<string, SemanticNode['rect']> = {};
        for (const route of ['/moved', '/scaled', '/bordered-scaled', '/unchanged', '/full-turn', '/upright-middle', '/turned', '/in-form']) {
          await opened.handle.navigate({ url: `${url}${route}` }, call());
          await expect.poll(async () => named((await opened.handle.observe({}, call())).root, 'Left')).toBeDefined();
          boxes[route] = named((await opened.handle.observe({}, call())).root, 'Left')?.rect;
        }
        expect(boxes).toEqual({
          '/moved': { x: 80, y: 70, width: 100, height: 40 },
          '/scaled': { x: 50, y: 50, width: 200, height: 80 },
          '/bordered-scaled': { x: 100, y: 100, width: 200, height: 80 },
          '/unchanged': { x: 50, y: 50, width: 100, height: 40 },
          '/full-turn': { x: 50, y: 50, width: 100, height: 40 },
          '/upright-middle': undefined,
          '/turned': undefined,
          '/in-form': { x: 50, y: 50, width: 100, height: 40 },
        });
      } finally {
        await opened.close();
        await worker.dispose({ signal: AbortSignal.timeout(30_000) });
      }
    }, 60_000);

    it.skipIf(!installed)('locates an element the agent saw in a scaled frame at the box the agent saw', async () => {
      const { worker } = await startWorker(web({ browser: name }), { app: appAt(url) });
      const opened = await openHandle(worker);
      try {
        await opened.handle.navigate({ url: `${url}/scaled` }, call());
        const seen = await vi.waitFor(async () => {
          const found = named((await opened.handle.observe({}, call())).root, 'Left');
          if (found?.framePath === undefined) throw new Error('the frame has not loaded');
          return { node: found, framePath: found.framePath };
        });
        const left: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Left', exact: true } } };
        const [located] = await opened.handle.locate({ kind: 'custom', type: 'observedTarget', value: [seen.node.ref.id, ...seen.framePath], source: left }, call());
        expect(seen.node.rect).toEqual({ x: 50, y: 50, width: 200, height: 80 });
        expect(located?.rect).toEqual(seen.node.rect);
      } finally {
        await opened.close();
        await worker.dispose({ signal: AbortSignal.timeout(30_000) });
      }
    }, 60_000);
  });
});

describe('an out-of-process iframe a CSS transform draws', () => {
  // The page and its frame are on two sites, so a browser that isolates sites draws the frame in another process.
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    response.writeHead(200, { 'content-type': 'text/html' });
    const listen = "<!doctype html><style>body{margin:0}</style><script>window.clicked = []; addEventListener('message', (event) => clicked.push(event.data))</script>";
    const pages: Readonly<Record<string, string>> = {
      '/': `${listen}<iframe style="display:block;border:0;width:200px;height:40px;margin:50px;rotate:360deg" src="http://localhost:${port}/frame"></iframe>`,
      // The cross-site frame's document holds an upright turned frame, which holds another on the same site, both drawn by its process.
      '/nested': `${listen}<iframe style="display:block;border:0;width:400px;height:200px;margin:10px" src="http://localhost:${port}/outer"></iframe>`,
      // A cross-site frame scaled from its top left holds a frame on its own site, placed inside it at 30, 20.
      '/scaled-nested': `${listen}<iframe style="display:block;border:0;width:400px;height:200px;margin:10px;transform:scale(2);transform-origin:0 0" src="http://localhost:${port}/holder"></iframe>`,
      '/holder': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:200px;height:40px;margin:20px 30px" src="/frame"></iframe>',
      '/outer': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:140px;margin:20px;rotate:360deg" src="/middle"></iframe>',
      '/middle': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:200px;height:40px;margin:50px;rotate:360deg" src="/frame"></iframe>',
      '/frame': "<style>body{margin:0}button{display:block;float:left;width:100px;height:40px;margin:0;border:0}</style><button onclick='top.postMessage(this.textContent, `*`)'>Left</button><button onclick='top.postMessage(this.textContent, `*`)'>Right</button>",
    };
    response.end(pages[request.url ?? '/'] ?? 'not found');
  });

  let chrome: RemoteChrome;
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome(['--site-per-process']);
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint } }), { app: { url: `http://127.0.0.1:${address.port}` } });
  }, 60_000);

  afterAll(async () => {
    await prepared?.dispose();
    if (chrome !== undefined) await closeRemoteChrome(chrome);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('taps a position in an element of a frame a transform draws upright', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    const right = session.screen.frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 150, y: 50, width: 100, height: 40 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it('places and taps an element of a frame inside a scaled frame from another site', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/scaled-nested');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 270, y: 50, width: 200, height: 80 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it('taps a position in an element of upright turned frames inside a frame from another site', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/nested');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 180, y: 80, width: 100, height: 40 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });
});
