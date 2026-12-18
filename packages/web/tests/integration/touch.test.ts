/** Touchscreen emulation through the public `launch(web({ touchscreen }))` API, in Chromium, and its refusal in Firefox and WebKit. */
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type Context, type PreparedEngine } from '@e2e-dev/core';
import type { StepExecutor } from '@e2e-dev/core/agent';
import type { LocatorAction, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/engine-entry.ts';
import { call, openHandle, startWorker, testPage } from '../helpers/harness.ts';

const LISTEN = `<script>
  window.events = [];
  window.touchPoints = [];
  window.touchTimes = [];
  window.clickDetails = [];
  window.mousePoints = [];
  window.strokes = [];
  // Chromium throttles the touchmoves it sends a page during a scroll, so the lift is where the finger ended.
  document.addEventListener('touchstart', (event) => {
    window.strokes.push([event.changedTouches[0].clientY, event.changedTouches[0].clientY]);
  }, { capture: true, passive: true });
  document.addEventListener('touchend', (event) => {
    window.strokes.at(-1)[1] = event.changedTouches[0].clientY;
  }, { capture: true, passive: true });
  document.addEventListener('mousemove', (event) => {
    window.mousePoints.push([Math.round(event.clientX), Math.round(event.clientY)]);
  });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'click', 'dblclick']) {
    document.addEventListener(type, (event) => {
      window.events.push(event.shiftKey ? type + '+shift' : type);
      if (type === 'click') window.clickDetails.push(event.detail);
      if (type === 'touchstart' && event.touches[0]) {
        window.touchPoints.push([Math.round(event.touches[0].clientX), Math.round(event.touches[0].clientY)]);
      }
      if (type === 'touchstart' || type === 'touchend') window.touchTimes.push([type, performance.now()]);
    });
  }
</script>`;

/** A page that records in `heard` which of two buttons, Left and Right, a touch in a 100 by 30 frame inside `open` and `close` presses. */
function twoButtonFrame(open: string, close: string, frameStyle = ''): string {
  return `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script>${open}<iframe style="display:inline-block;border:0;width:100px;height:30px;margin:40px;${frameStyle}" srcdoc="<style>body{margin:0;display:flex}button{width:50px;height:30px;border:0;padding:0}</style><button onclick='parent.heard.push(&quot;Left&quot;)'>Left</button><button onclick='parent.heard.push(&quot;Right&quot;)'>Right</button>"></iframe>${close}`;
}

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/label-retargets': `<!doctype html><input id="a" type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0"><label for="a" style="display:inline-block;width:120px;height:40px">Accept</label><input id="b" type="checkbox" aria-label="Other" style="position:absolute;opacity:0;width:0;height:0;margin:0"><script>addEventListener('keydown', (event) => { if (event.key === 'Shift') document.querySelector('label').htmlFor = 'b'; })</script>`,
  '/aria-disabled': `<!doctype html><button aria-disabled="true" style="width:120px;height:60px">Direct</button><div aria-disabled="true"><button style="width:120px;height:60px">Inherited</button></div><div data-testid="plain-div" aria-disabled="true" style="width:120px;height:60px">Plain</div>${LISTEN}`,
  '/frame-mirrored': twoButtonFrame('', '', 'transform:scaleX(-1)'),
  '/card-controls': `<!doctype html><style>body{margin:0}</style><div role="button" aria-label="Card" style="position:relative;width:300px;height:160px"><input aria-label="Name" style="position:absolute;left:10px;top:10px;width:100px;height:30px;margin:0"><input type="checkbox" aria-label="Agree" style="position:absolute;left:10px;top:60px;width:20px;height:20px;margin:0"><select aria-label="Size" style="position:absolute;left:10px;top:100px;width:100px;height:30px;margin:0"><option>Small</option></select><button style="position:absolute;inset:0;opacity:0.5">Delete</button></div>${LISTEN}`,
  '/shift-overlap': `<!doctype html><style>body{margin:0}button{display:block;width:120px;height:40px}</style><script>window.seen = []</script><button disabled onclick="seen.push('Wait ' + event.shiftKey)">Wait</button><button onclick="seen.push('Other ' + event.shiftKey)">Other</button><button onpointerdown="seen.push('Press ' + event.shiftKey)">Press</button><button id="soon" disabled onclick="seen.push('Soon ' + event.shiftKey)">Soon</button><button onmousedown="seen.push('Busy ' + event.altKey + ' ' + event.shiftKey); const end = Date.now() + 1000; while (Date.now() < end);">Busy</button><script>setTimeout(() => { document.querySelector('button').disabled = false; }, 1500); setTimeout(() => { document.getElementById('soon').disabled = false; }, 600)</script>`,
  '/slotted-closed': `<!doctype html><div id="host"><span>Slotted</span></div>${LISTEN}<script>
    document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<button style="width:140px;height:60px"><slot></slot></button>';
  </script>`,
  '/slotted': `<!doctype html><div id="host"><span>Slotted</span></div>${LISTEN}<script>
    const host = document.getElementById('host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button style="width:140px;height:60px"><slot></slot></button>';
  </script>`,
  '/iframe-child': `<!doctype html><style>body{margin:0}</style><button style="position:fixed;left:100px;top:60px;width:60px;height:30px">Inside</button><script>
    window.buttonDblclicks = 0;
    document.querySelector('button').addEventListener('dblclick', () => { window.buttonDblclicks += 1; });
  </script>${LISTEN}`,
  '/iframe-blocked': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe><div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Overlay</div>`,
  '/iframe-wrapped-blocked': `<!doctype html><style>body{margin:0}</style><div role="button" aria-label="Card" style="position:relative;width:200px;height:120px"><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe><div style="position:absolute;inset:0;background:rgba(0,0,0,0.5)">Overlay</div></div>`,
  '/iframe-shadow-scale': `<!doctype html><style>body{margin:0}</style><div id="host" style="transform-origin:0 0;transform:scale(2)"></div><script>
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe>';
  </script>`,
  '/iframe-rotate-x': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px;rotate:x 20deg"></iframe>`,
  '/iframe-zoom': `<!doctype html><style>body{margin:0}</style><div style="zoom:2"><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe></div>`,
  '/rerender': `<!doctype html><div id="host"><button aria-label="Like" style="width:120px;height:60px">Like</button></div><script>
    window.clicks = 0;
    document.getElementById('host').addEventListener('click', () => {
      window.clicks += 1;
      document.getElementById('host').innerHTML = '<button aria-label="Like" style="width:120px;height:60px">Liked ' + window.clicks + '</button>';
    });
  </script>`,
  '/moving': `<!doctype html><style>body{margin:0}</style><button id="b" style="position:fixed;left:0;top:0;width:80px;height:40px">Move</button>${LISTEN}<script>
    document.getElementById('b').addEventListener('touchstart', () => {
      document.getElementById('b').style.left = '300px';
    });
  </script>`,
  '/inline-overflow': `<!doctype html><style>body{margin:0}</style><p style="width:300px"><span style="overflow:hidden">Terms <button>Read</button></span></p>${LISTEN}`,
  '/contents-overflow': `<!doctype html><style>body{margin:0}</style><div style="display:contents;overflow:hidden"><button style="width:120px;height:40px">Wrapped</button></div>${LISTEN}`,
  '/svg-button': `<!doctype html><style>body{margin:0}</style><svg width="200" height="100" style="overflow:hidden"><foreignObject width="200" height="100"><button xmlns="http://www.w3.org/1999/xhtml" style="width:120px;height:40px">Vector</button></foreignObject></svg>${LISTEN}`,
  '/scaled-container': `<!doctype html><style>body{margin:0}</style><div style="transform:scale(.5);transform-origin:0 0;overflow:hidden;width:400px;height:200px"><button style="margin:100px;width:120px;height:40px">Scaled</button></div>${LISTEN}`,
  '/tall-iframe-overlay': `<!doctype html><style>body{margin:0}</style><iframe style="position:fixed;top:0;left:0;border:0;width:300px;height:3000px" srcdoc="<style>body{margin:0}</style><button style='width:200px;height:2000px'>Huge</button><div style='position:absolute;top:0;left:0;width:300px;height:900px'>Overlay</div><script>window.events=[];for(const type of ['touchstart','click','dblclick'])document.addEventListener(type,()=>events.push(type),true)</script>"></iframe>`,
  '/agent': `<!doctype html><style>body{margin:0;height:5000px}</style><button style="width:200px;height:100px">Go</button><script>
    window.heard = [];
    for (const type of ['pointerdown', 'touchstart', 'wheel']) {
      document.addEventListener(type, (event) => window.heard.push(event instanceof PointerEvent ? type + ':' + event.pointerType : type), { capture: true, passive: true });
    }
  </script>`,
  '/sliding': `<!doctype html><style>body{margin:0}#strip{position:fixed;left:0;top:0;width:100%;height:60px}#panel{position:fixed;left:0;top:0;width:20px;height:60px;z-index:1;border:0;transition:transform 450ms linear}#panel.open{transform:translateX(450px)}</style><div id="strip" role="button" aria-label="Strip">Strip</div><button id="panel" aria-label="Toggle"></button><script>
    window.taps = [];
    for (const type of ['touchstart', 'click']) document.addEventListener(type, (event) => window.taps.push(type + ':' + event.target.id), { capture: true, passive: true });
  </script>`,
  '/paragraph': `<!doctype html><p style="font-size:20px">The quick brown fox jumps over the lazy dog.</p>`,
  '/tall-iframe': `<!doctype html><style>body{margin:0}</style><iframe style="border:0;width:300px;height:2000px" srcdoc="<style>body{margin:0}</style><div style='height:1200px'></div><button style='width:100px;height:40px' ondblclick='window.hits=(window.hits||0)+1'>Deep</button>"></iframe>`,
  '/nav': '<a href="/slow">Next</a>',
  '/slow': '<h1>Next</h1>',
  '/form-enter': `<!doctype html><form action="/next"><label>Password <input name="pw" value="abc"></label></form>`,
  '/next': '<h1>Submitted</h1>',
  '/enabled-slides': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(100px)}}button{width:180px;height:80px}button:enabled{animation:slide 800ms linear forwards}</style><button disabled onpointerdown="window.state = this.getAnimations()[0]?.playState ?? 'none'">Slides</button><script>setTimeout(() => { document.querySelector('button').disabled = false; }, 400)</script>`,
  '/disabled-while-sliding': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(100px)}}button{display:block;width:120px;height:40px;animation:slide 1000ms linear forwards}</style><button>Native</button><button>Aria</button><script>setTimeout(() => { document.querySelector('button').disabled = true; document.querySelectorAll('button')[1].setAttribute('aria-disabled', 'true'); }, 300)</script>${LISTEN}`,
  '/slow-alt': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button><script>
    window.keys = [];
    addEventListener('keydown', (event) => {
      window.keys.push('down:' + event.key);
      if (event.key === 'Alt') for (const end = Date.now() + 1500; Date.now() < end; );
    });
    addEventListener('keyup', (event) => window.keys.push('up:' + event.key));
  </script>`,
  '/popup-opener': `<!doctype html><button onclick="window.open('/popup-close', '_blank')">Open</button>`,
  '/popup-close': `<!doctype html><style>body{margin:0}</style><button id="close-click" onclick="window.close()">CloseClick</button><button id="close-down" onpointerdown="window.close()">CloseDown</button><div role="region" aria-label="Drop" style="width:120px;height:60px">Drop</div><div role="list" ontouchstart="window.close()" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div><script>addEventListener('keydown', (event) => event.key === 'Shift' && window.close())</script>`,
  '/overflow-clipped': `<!doctype html><style>body{margin:0}</style><div style="height:100px;overflow:auto"><button style="width:120px;height:400px">Clipped</button></div>${LISTEN}`,
  '/fixed-header': `<!doctype html><style>body{margin:0;height:2000px}#bar{position:fixed;top:0;left:0;width:100%;height:85px;background:rgba(0,0,0,0.5)}#go{margin-top:300px;width:120px;height:40px}</style><div id="bar">Bar</div><button id="go">Go</button>${LISTEN}`,
  '/shift-moves': `<!doctype html><style>body{margin:0}</style><button id="other" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Other</button><button id="go" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Go</button><script>
    window.hits = [];
    document.addEventListener('keydown', (e) => { if (e.key === 'Shift') document.getElementById('go').style.left = '220px'; });
    for (const id of ['go', 'other']) {
      document.getElementById(id).addEventListener('click', (e) => {
        window.hits.push(id + (e.ctrlKey ? '+ctrl' : '') + (e.shiftKey ? '+shift' : ''));
      });
    }
  </script>`,
  '/frame-sliding': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 2s linear infinite}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/frame-slid': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 700ms linear forwards}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/held-keys': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button><script>
    window.seen = [];
    for (const type of ['keydown', 'keyup', 'touchstart', 'touchend', 'pointerdown', 'click']) {
      document.addEventListener(type, (event) => {
        window.seen.push(type + (type.startsWith('key') ? ':' + event.key : '') + (event.shiftKey ? '+shift' : '') + (event.altKey ? '+alt' : ''));
      }, true);
    }
  </script>`,
  '/scaled-outer': `<!doctype html><style>body{margin:0}</style><iframe src="/overlay-middle" style="border:0;width:400px;height:300px;transform:scale(0.5);transform-origin:0 0"></iframe>`,
  '/overlay-middle': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe><div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Overlay</div>${LISTEN}`,
  '/scaled-outer-clear': `<!doctype html><style>body{margin:0}</style><iframe src="/clear-middle" style="border:0;width:400px;height:300px;transform:scale(0.5);transform-origin:0 0"></iframe>`,
  '/clear-middle': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe>`,
  '/covered-labelled': `<!doctype html><style>body{margin:0}</style><label style="display:inline-block;position:relative;width:200px;height:120px"><input type="checkbox" style="position:absolute;left:150px;top:80px;margin:0;width:20px;height:20px"><span style="position:absolute;left:140px;top:70px;width:40px;height:40px;background:#ccc"></span>Accept</label>${LISTEN}`,
  '/scaled-labelled': `<!doctype html><style>body{margin:0}</style><iframe src="/covered-labelled" style="border:0;width:600px;height:400px;transform:scale(0.5);transform-origin:0 0"></iframe>`,
  '/blocking-touch': `<!doctype html><style>body{margin:0}button{display:block;width:200px;height:100px;border:0}</style><script>window.heard = []</script><button ontouchstart="if (!window.blocked) { window.blocked = true; const end = Date.now() + 1500; while (Date.now() < end); }">Block</button><button onclick="heard.push('Other')" ontouchcancel="heard.push('cancelled')">Other</button>`,
  '/visibility-edge': `<!doctype html><style>body{margin:0}</style><button style="display:contents"><span>Contents</span></button><button id="hidden-parent" style="visibility:hidden"><span style="visibility:visible">Inner</span></button>${LISTEN}`,
};

/** The first node of an observed tree with `name`. */
function named(tree: SemanticNode, name: string): SemanticNode | undefined {
  if (tree.name === name) return tree;
  for (const child of tree.children ?? []) {
    const found = named(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A scripted agent step that taps the button named Go. */
const TAP_GO: StepExecutor = {
  name: 'tap-go',
  async runStep(context) {
    const screen = await context.observe();
    const id = /#(\S+) button "Go"/u.exec(screen.text)?.[1];
    if (id === undefined) return { status: 'failed', summary: 'no Go button on the screen', errorCode: 'STEP_NO_CONCLUSION' };
    await context.actions.tap({ id });
    return { status: 'passed', summary: 'tapped Go' };
  },
};

describe('web({ touchscreen })', () => {
  const server = createServer((request, response) => {
    void (async () => {
      const pathname = (request.url ?? '/').split('?')[0] ?? '/';
      if (pathname === '/slow') await sleep(400);
      const address = server.address();
      const port = address === null || typeof address === 'string' ? 0 : address.port;
      if (pathname === '/iframe-below-fold') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><style>body{margin:0}</style><div style="height:1500px"></div><iframe src="http://localhost:${port}/iframe-child" style="border:0;width:200px;height:120px"></iframe>`);
        return;
      }
      const html = ROUTES[pathname];
      response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(html ?? 'not found');
    })();
  });

  let url = '';
  let touchHost: PreparedEngine<ReturnType<typeof web>>;
  let defaultHost: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    touchHost = prepare(web({ touchscreen: true }), { app: { url }, agents: { default: { executor: TAP_GO } } });
    defaultHost = prepare(web(), { app: { url } });
  }, 60_000);

  afterAll(async () => {
    await touchHost?.dispose();
    await defaultHost?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function runTouch(
    route: string,
    act: (session: Context<ReturnType<typeof web>>) => Promise<void>,
  ): Promise<string[]> {
    await using session = await launch(touchHost);
    await session.screen.navigate(route);
    await act(session);
    return await session.screen.evaluate<string[]>('window.events');
  }

  it('taps a node with touch events followed by click', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('holds the requested modifiers for touch taps and multi-taps, and releases them after', async () => {
    const singleEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    });
    expect(singleEvents).toEqual(['touchstart+shift', 'touchend+shift', 'click+shift']);

    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
      await screen.getByRole('button', 'Go').tap({ count: 3, modifiers: ['Shift'] });
      await screen.tapAt({ x: 50, y: 30 });
    });
    expect(events.filter((e) => e === 'touchstart+shift')).toHaveLength(5);
    expect(events.filter((e) => e === 'click+shift')).toHaveLength(5);
    expect(events.slice(-3)).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('taps a viewport point and a locator position at the requested coordinates', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([
      'touchstart', 'touchend', 'click',
      'touchstart', 'touchend', 'click',
    ]);
    expect(await session.screen.evaluate<[number, number][]>('window.touchPoints')).toEqual([[50, 30], [12, 18]]);
  });

  it('keeps emulating touch after context.storage.clear()', async () => {
    const events = await runTouch('/', async ({ storage, screen }) => {
      await storage.clear();
      await screen.navigate('/');
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('sends repeated touch taps and dblclick for doubleTap(), tap({ count }), and screen.doubleTapAt() with accurate click details', async () => {
    {
      await using session = await launch(touchHost);
      await session.screen.navigate('/');
      await session.screen.getByRole('button', 'Go').doubleTap();
      const doubleEvents = await session.screen.evaluate<string[]>('window.events');
      expect(doubleEvents).toContain('dblclick');
      expect(doubleEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
      expect(doubleEvents.filter((e) => e === 'touchend')).toHaveLength(2);
      expect(await session.screen.evaluate<number[]>('window.clickDetails')).toEqual([1, 2]);
    }

    const tripleEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ count: 3 });
    });
    expect(tripleEvents.filter((e) => e === 'touchstart')).toHaveLength(3);
    expect(tripleEvents.filter((e) => e === 'touchend')).toHaveLength(3);

    const pointEvents = await runTouch('/', async ({ screen }) => {
      await screen.doubleTapAt({ x: 50, y: 30 });
    });
    expect(pointEvents).toContain('dblclick');
    expect(pointEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
  });

  it('respects aria-disabled, slotted shadow-DOM targets, and parent overlays over iframes', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/aria-disabled');
    await expect(session.screen.getByRole('button', 'Direct').doubleTap({ timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    await expect(session.screen.getByRole('button', 'Inherited').longPress({ duration: 100, timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
    // Chromium reads aria-disabled="true" on any element, a plain <div> too, as the mouse does.
    await expect(session.screen.getByTestId('plain-div').doubleTap({ timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);

    await session.screen.navigate('/slotted');
    await session.screen.getByRole('button', 'Slotted').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.screen.navigate('/slotted-closed');
    await session.screen.getByRole('button', 'Slotted').doubleTap({ timeout: 1_500 });
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.screen.navigate('/iframe-blocked');
    await expect(
      session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap({ timeout: 800 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('something covers the frame'),
    });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual([]);

    // An overlay inside the same button as the frame covers the frame all the same.
    await session.screen.navigate('/iframe-wrapped-blocked');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('something covers the frame'),
    });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual([]);

    // A fixed frame taller than the viewport cannot scroll. The button's middle in the frame's own viewport is clear of
    // the overlay in the frame, but the page does not show it, so the touch is refused as the mouse's click is.
    await session.screen.navigate('/tall-iframe-overlay');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Huge').doubleTap({ timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('something covers the frame'),
    });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual([]);

    for (const route of ['/iframe-shadow-scale', '/iframe-rotate-x', '/iframe-zoom']) {
      await session.screen.navigate(route);
      await session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap();
      const hits = await session.screen.evaluate<number>(
        '(document.querySelector("iframe") ?? document.getElementById("host").shadowRoot.querySelector("iframe")).contentWindow.buttonDblclicks',
      );
      expect(hits, route).toBe(1);
    }
  });

  it('does not retry or chase a control that re-renders or moves during doubleTap / multiTap', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/rerender');
    await session.screen.getByLabel('Like').doubleTap();
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(2);

    await session.screen.navigate('/moving');
    await session.screen.getByRole('button', 'Move').tap({ count: 3 });
    expect(await session.screen.evaluate<[number, number][]>('window.touchPoints')).toEqual([[40, 20], [40, 20], [40, 20]]);
  });

  it('lifts the finger of a tap whose touch the page holds past its timeout before a later tap, so the later tap lands', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await expect(session.screen.getByRole('button', 'Block').tap({ timeout: 500 })).rejects.toThrow();
    await session.screen.tapAt({ x: 100, y: 150 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('taps a point with a timeout of a tenth of a second', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await session.screen.tapAt({ x: 100, y: 150 }, { timeout: 100 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('keeps click(), click({ position }), click({ count }), dblclick(), hover(), and secondaryTap() on the mouse, with no touch events', async () => {
    const nodeEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click();
    });
    expect(nodeEvents).toEqual(['click']);

    const positionEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ position: { x: 10, y: 10 } });
    });
    expect(positionEvents).toEqual(['click']);

    const dblclickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').dblclick();
    });
    expect(dblclickEvents).toEqual(['click', 'click', 'dblclick']);

    const multiClickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ count: 3 });
    });
    expect(multiClickEvents).toEqual(['click', 'click', 'dblclick', 'click']);

    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    const go = session.screen.getByRole('button', 'Go');
    await go.hover();
    expect(await session.screen.evaluate<number>('window.mousePoints.length')).toBeGreaterThan(0);
    await session.screen.evaluate('(window.menus = [], document.addEventListener("contextmenu", (event) => { event.preventDefault(); window.menus.push(event.button); }))');
    await go.secondaryTap();
    expect(await session.screen.evaluate('window.menus')).toEqual([2]);
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('waits for a frame to stop moving before it taps an element in it, and refuses one that never stops', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-slid');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap();
    expect(await session.screen.evaluate('window.heard')).toEqual([1]);

    await session.screen.navigate('/frame-sliding');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('still moving'),
    });
    expect(await session.screen.evaluate('window.heard')).toEqual([]);
  });

  it('waits for navigation after click()', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/nav');
    await session.screen.getByRole('link', 'Next').click();
    expect(await session.screen.url()).toBe(`${url}/slow`);
  });

  it('clicks without touch events when touchscreen is not enabled', async () => {
    await using session = await launch(defaultHost);
    await session.screen.navigate('/');
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['click']);
  });

  it('allows press(Enter) to submit a form and navigate on default and touchscreen targets', async () => {
    for (const host of [defaultHost, touchHost]) {
      await using session = await launch(host);
      await session.screen.navigate('/form-enter');
      await session.screen.getByLabel('Password').press('Enter');
      await expect.poll(() => session.screen.url()).toContain('/next?pw=abc');
    }
  });

  it('treats touch gestures that close their own popup tab as succeeded, at whatever point the tab closes', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/popup-opener');
    const gestures: ((popup: Awaited<ReturnType<typeof session.waitForScreen>>) => Promise<void>)[] = [
      (popup) => popup.getByRole('button', 'CloseClick').tap(),
      (popup) => popup.getByRole('button', 'CloseClick').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').tap({ count: 3 }),
      (popup) => popup.getByRole('button', 'CloseClick').tap({ modifiers: ['Shift'] }),
      // Shift's keydown closes the popup before Alt goes down.
      (popup) => popup.getByRole('button', 'CloseClick').tap({ modifiers: ['Shift', 'Alt'] }),
    ];
    for (const gesture of gestures) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
      await gesture(popup);
    }
  });

  it('taps through overflow wrappers, svg hosts, scaled containers, fixed headers, and frames as tap() does', async () => {
    await using session = await launch(touchHost);
    const routes: [string, string][] = [
      ['/overflow-clipped', 'Clipped'],
      ['/inline-overflow', 'Read'],
      ['/contents-overflow', 'Wrapped'],
      ['/svg-button', 'Vector'],
      ['/scaled-container', 'Scaled'],
    ];
    for (const [route, name] of routes) {
      await session.screen.navigate(route);
      await session.screen.getByRole('button', name).doubleTap({ timeout: 3_000 });
      const events = await session.screen.evaluate<string[]>('window.events');
      expect(events, route).toContain('dblclick');
      expect(events.filter((e) => e === 'touchstart'), route).toHaveLength(2);
    }

    await session.screen.navigate('/fixed-header');
    await session.screen.evaluate('window.scrollTo(0, 280)');
    await session.screen.getByRole('button', 'Go').doubleTap({ timeout: 1500 });
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.screen.navigate('/tall-iframe');
    await session.screen.frameLocator('iframe').getByRole('button', 'Deep').doubleTap({ timeout: 3_000 });
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentWindow.hits')).toBe(1);

    await session.screen.navigate('/iframe-below-fold');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap({ timeout: 3_000 });

    await session.screen.navigate('/visibility-edge');
    await session.screen.getByRole('button', 'Contents').doubleTap({ timeout: 3_000 });
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');
    await expect(session.screen.locator('#hidden-parent').doubleTap({ timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not visible'),
    });
  });

  it('touches what a mirrored frame draws at the point for screen.tapAt() and screen.doubleTapAt(), as the mouse does', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-mirrored');
    // The frame shows its right button at its left edge.
    await session.screen.tapAt({ x: 60, y: 55 });
    await session.screen.doubleTapAt({ x: 60, y: 55 });
    expect(await session.screen.evaluate<string[]>('window.heard')).toEqual(['Right', 'Right', 'Right']);
  });

  it('taps a position on a button in a frame with a touch', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/clear-middle');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ position: { x: 10, y: 10 } });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('refuses a tap on a form control a sibling covers inside a card that is a button, and touches nothing', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/card-controls');
    const covered: [string, () => Promise<void>][] = [
      ['textbox', () => session.screen.getByRole('textbox', 'Name').tap({ timeout: 800 })],
      ['combobox', () => session.screen.getByRole('combobox', 'Size').tap({ timeout: 800 })],
    ];
    for (const [role, act] of covered) {
      await expect(act(), role).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('another element (button'),
      });
    }
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('keeps a modifier down for a tap that waits after the tap that pressed it first ends', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const first = session.screen.getByRole('button', 'Soon').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    const second = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await first;
    await second;
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Soon true', 'Wait true', 'Other false']);
  });

  it('keeps a modifier down for a tap that waits after a tap started with it at the same time ends', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    await Promise.all([
      session.screen.getByRole('button', 'Soon').tap({ modifiers: ['Shift'], timeout: 5_000 }),
      session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 }),
    ]);
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Soon true', 'Wait true', 'Other false']);
  });

  it('releases a modifier a tap held when the tap ends while a click with other modifiers has it up', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 800 });
    await sleep(300);
    // The page stays busy for a second from the click's press, so the tap ends while the click still has Shift up.
    const busy = session.screen.getByRole('button', 'Busy').click({ modifiers: ['Alt'], timeout: 5_000 });
    await expect(waiting).rejects.toThrow();
    await busy;
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Busy true false', 'Other false']);
  });

  it('leaves a modifier down after a tap when the test released and pressed it again while the tap waited', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    await session.screen.keyboard.up('Shift');
    await session.screen.keyboard.down('Shift');
    await waiting;
    await session.screen.getByRole('button', 'Other').tap();
    await session.screen.keyboard.up('Shift');
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Wait true', 'Other true', 'Other false']);
  });

  it('leaves the right Shift key the test pressed while a tap waited down when the tap releases its own Shift', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    await session.screen.keyboard.down('ShiftRight');
    await waiting;
    await session.screen.getByRole('button', 'Other').tap();
    await session.screen.keyboard.up('ShiftRight');
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Wait true', 'Other true', 'Other false']);
  });

  it('leaves the right Shift key up when the test releases Shift while a click with other modifiers has it up', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    await session.screen.keyboard.down('ShiftRight');
    // The page stays busy for a second from the click's press, so the test releases Shift while the click has it up.
    const busy = session.screen.getByRole('button', 'Busy').click({ modifiers: ['Alt'], timeout: 5_000 });
    await sleep(300);
    await session.screen.keyboard.up('Shift');
    await busy;
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Busy true false', 'Other false']);
  });

  it('keeps a modifier down for a tap that waits while another tap that holds the same modifier ends', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    await session.screen.getByRole('button', 'Other').tap({ modifiers: ['Shift'] });
    await waiting;
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Other true', 'Wait true']);
  });

  it('leaves a modifier the test presses while a tap holds it down after the tap, for the test to release', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    await session.screen.keyboard.down('Shift');
    await waiting;
    await session.screen.getByRole('button', 'Other').tap();
    await session.screen.keyboard.up('Shift');
    await session.screen.getByRole('button', 'Other').tap();
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Wait true', 'Other true', 'Other false']);
  });

  it('waits for a control that moves as it turns enabled to come to rest before it taps it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/enabled-slides');
    await session.screen.getByRole('button', 'Slides').tap();
    expect(await session.screen.evaluate<string>('window.state')).toBe('finished');
  });

  it.each(['Native', 'Aria'])('refuses a %s control that turns disabled while it moves into place, rather than touch it once it rests', async (name) => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/disabled-while-sliding');
    await expect(session.screen.getByRole('button', name).tap({ timeout: 3_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('presses no further modifier once the step has run out while an earlier one goes down, and releases the ones it pressed', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/slow-alt');
    await expect(session.screen.getByRole('button', 'Go').tap({ modifiers: ['Alt', 'Shift'], timeout: 500 })).rejects.toThrow();
    await expect.poll(() => session.screen.evaluate<string[]>('window.keys'), { timeout: 5000 }).toEqual(['down:Alt', 'up:Alt']);
  });

  it('refuses a tap on a control whose label a held modifier points at another control, and checks neither', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/label-retargets');
    await expect(session.screen.getByRole('checkbox', 'Accept').tap({ modifiers: ['Shift'], timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('no box on screen') });
    expect(await session.screen.evaluate<boolean[]>('[...document.querySelectorAll("input")].map((input) => input.checked)')).toEqual([false, false]);
  });

  it('presses the modifiers before it finds where to tap', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-moves');
    await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
    expect(await session.screen.evaluate<string[]>('window.hits')).toEqual(['go+shift', 'go+shift']);

    await session.screen.navigate('/shift-moves');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    expect(await session.screen.evaluate<string[]>('window.hits')).toEqual(['go+shift']);
  });

  it('releases the modifiers a tap pressed in the reverse order it pressed them', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Control', 'Alt', 'Shift'] });
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key')).map((event) => event.split('+')[0])).toEqual(['keydown:Control', 'keydown:Alt', 'keydown:Shift', 'keyup:Shift', 'keyup:Alt', 'keyup:Control']);
  });

  it('refuses a tap with a modifier on a screen that closed', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/popup-opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
    await popup.getByRole('button', 'CloseClick').tap();
    await expect(popup.getByRole('button', 'CloseClick').tap({ modifiers: ['Shift'] })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('has closed') });
  });

  it('presses a modifier a tap names twice, once as ControlOrMeta, only once', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    const key = process.platform === 'darwin' ? 'Meta' : 'Control';
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['ControlOrMeta', key] });
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual([`keydown:${key}`, `keyup:${key}`]);
  });

  it('leaves a key the test holds down when a tap asks for it too, temporarily replaces other held modifiers, and restores them afterward', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    await session.screen.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift', 'Alt'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Alt'] });
    await session.screen.getByRole('button', 'Go').click();
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual([
      'keydown:Shift+shift',
      'keydown:Alt+shift+alt', 'keyup:Alt+shift',
      'keyup:Shift', 'keydown:Alt+alt', 'keyup:Alt', 'keydown:Shift+shift',
      'keyup:Shift',
    ]);
    expect(seen.filter((event) => event.startsWith('click'))).toEqual(['click+shift', 'click+shift+alt', 'click+alt', 'click+shift']);
  });

  it('checks every document a touch passes through when a frame above is scaled', async () => {
    await using session = await launch(touchHost);
    const inner = () => session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Inside');
    await session.screen.navigate('/scaled-outer');
    await expect(inner().doubleTap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('something covers the frame'),
    });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual([]);

    await session.screen.navigate('/scaled-outer-clear');
    await inner().doubleTap();
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector("iframe").contentWindow.buttonDblclicks')).toBe(1);
  });

  it('taps a label-backed checkbox in a scaled frame where the frame draws its label', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/scaled-labelled');
    await session.screen.frameLocator('iframe').getByRole('checkbox', 'Accept').doubleTap();
    const events = await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events');
    expect(events.filter((event) => event === 'touchstart')).toHaveLength(2);
    expect(events).toContain('dblclick');
  });

  it('taps an element that slides into place where it comes to rest, not what was under it on the way', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/sliding');
    await session.screen.evaluate(`document.getElementById('panel').classList.add('open')`);
    await session.screen.getByRole('button', 'Toggle').tap();
    expect(await session.screen.evaluate<string[]>('window.taps')).toEqual(['touchstart:panel', 'click:panel']);
  });

  it('follows a link a touch tap opens, so the next step reads the new page', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/nav');
    await session.screen.getByRole('link', 'Next').tap();
    expect(await session.screen.url()).toBe(`${url}/slow`);
    expect(await session.screen.getByRole('heading', 'Next').textContent()).toBe('Next');
  });

  it('selects no text with a triple tap, where a triple click selects the paragraph', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/paragraph');
    const paragraph = session.screen.getByText('The quick brown fox jumps over the lazy dog.');
    await paragraph.tap({ count: 3 });
    expect(await session.screen.evaluate<string>('getSelection().toString()')).toBe('');
    await paragraph.click({ count: 3 });
    expect((await session.screen.evaluate<string>('getSelection().toString()')).trim()).toBe('The quick brown fox jumps over the lazy dog.');
  });

  it("sends the agent's tap to the page as a touch", async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/agent');
    await session.agent.act('tap Go');
    expect(await session.screen.evaluate<string[]>('window.heard')).toEqual(['pointerdown:touch', 'touchstart']);
  });

  it('reports a touch screen and touch media queries to the page, including after a full-page screenshot', async () => {
    const hosts: [typeof touchHost, boolean][] = [[touchHost, true], [defaultHost, false]];
    for (const [host, expected] of hosts) {
      await using session = await launch(host);
      await session.screen.navigate('/');
      const read = () => session.screen.evaluate<{ maxTouchPoints: boolean; onTouchStart: boolean; coarse: boolean; noHover: boolean }>(
        `({ maxTouchPoints: navigator.maxTouchPoints > 0, onTouchStart: 'ontouchstart' in window, coarse: matchMedia('(pointer: coarse)').matches, noHover: matchMedia('(hover: none)').matches })`,
      );
      expect(await read()).toEqual({ maxTouchPoints: expected, onTouchStart: expected, coarse: expected, noHover: expected });
      if (expected) {
        await session.screen.screenshot({ fullPage: true });
        expect(await read()).toEqual({ maxTouchPoints: true, onTouchStart: true, coarse: true, noHover: true });
        await session.screen.getByRole('button', 'Go').tap();
        expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['touchstart', 'touchend', 'click']);
      }
    }
  });
});

describe('a touch gesture on an observed element that left the page', () => {
  it.each<LocatorAction>([
    { kind: 'doubleTap' },
    { kind: 'multiTap', count: 3 },
  ])('is a retryable stale node at once, with no touch: $kind', async (action) => {
    const { worker } = await startWorker({ touchscreen: true });
    const opened = await openHandle(worker);
    try {
      const { handle } = opened;
      const page = await testPage(handle);
      await page.setContent(`<button id="go" style="width:120px;height:60px">Go</button>${LISTEN}`);
      const { root } = await handle.observe({}, call());
      const go = named(root, 'Go');
      if (go === undefined) throw new Error('the page lists no Go button');
      await page.evaluate(() => document.getElementById('go')?.remove());
      const startedAt = Date.now();
      const error = await handle.perform(go.ref, action, call({ timeoutMs: 5_000 })).then(() => undefined, (cause: unknown) => cause);
      expect(error).toMatchObject({ code: 'NODE_STALE', retryable: true });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await page.evaluate<string[]>('window.events')).toEqual([]);
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});

