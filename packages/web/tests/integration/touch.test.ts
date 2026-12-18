/** Touchscreen emulation through the public `launch(web({ touchscreen }))` API, in Chromium, and its refusal in Firefox and WebKit. */
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

/** A list, a card, and a drop zone inside `open` and `close`, an ancestor that clips its overflow. */
function wrapped(open: string, close: string): string {
  const content = `<div role="list" style="height:150px;overflow:auto"><div style="height:2000px">Rows</div></div><div role="button" aria-label="Card" style="width:80px;height:40px">Card</div><div role="region" aria-label="Drop" style="width:80px;height:40px;margin-left:150px">Drop</div>`;
  return `<!doctype html><style>body{margin:0}</style>${open}${content}${close}${LISTEN}`;
}

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/tall': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:3000px">Tall</button>${LISTEN}`,
  '/tiny': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:10px">Tiny</button>${LISTEN}`,
  '/label-retargets': `<!doctype html><input id="a" type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0"><label for="a" style="display:inline-block;width:120px;height:40px">Accept</label><input id="b" type="checkbox" aria-label="Other" style="position:absolute;opacity:0;width:0;height:0;margin:0"><script>addEventListener('keydown', (event) => { if (event.key === 'Shift') document.querySelector('label').htmlFor = 'b'; })</script>`,
  '/labelled': `<!doctype html><label><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0">Accept</label>${LISTEN}`,
  '/list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:300px"><button>Row</button><div style="height:2000px"></div></div><div style="height:3000px"></div>${LISTEN}`,
  // A pane that covers the viewport's centre and ends 40 px below it, above a page that scrolls.
  '/pane-past-centre': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:calc(50vh + 40px);overflow:auto"><div style="height:4000px">Rows</div></div><div style="height:3000px"></div>`,
  '/blocked-list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:50px"><div style="height:2000px">Row</div></div><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Modal</div>${LISTEN}`,
  '/blocked-swipe-start': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:200px;overflow:auto"><div style="height:2000px">Row</div></div><div style="position:fixed;left:0;right:0;top:140px;height:80px;background:rgba(0,0,0,0.5)">Bar</div>${LISTEN}`,
  '/aria-disabled': `<!doctype html><button aria-disabled="true" style="width:120px;height:60px">Direct</button><div aria-disabled="true"><button style="width:120px;height:60px">Inherited</button></div><div data-testid="plain-div" aria-disabled="true" style="width:120px;height:60px">Plain</div>${LISTEN}`,
  '/frame-mirrored': twoButtonFrame('', '', 'transform:scaleX(-1)'),
  '/card-controls': `<!doctype html><style>body{margin:0}</style><div role="button" aria-label="Card" style="position:relative;width:300px;height:160px"><input aria-label="Name" style="position:absolute;left:10px;top:10px;width:100px;height:30px;margin:0"><input type="checkbox" aria-label="Agree" style="position:absolute;left:10px;top:60px;width:20px;height:20px;margin:0"><select aria-label="Size" style="position:absolute;left:10px;top:100px;width:100px;height:30px;margin:0"><option>Small</option></select><button style="position:absolute;inset:0;opacity:0.5">Delete</button></div>${LISTEN}`,
  '/swipe-navigates': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchstart="location.href = '/swiped'" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/frame-swipe-navigates': `<!doctype html><style>body{margin:0}</style><iframe src="/swipe-navigates" style="border:0;width:300px;height:400px"></iframe>`,
  '/swiped': `<!doctype html><style>body{margin:0;height:3000px}</style><script>window.touches = 0; document.addEventListener('touchstart', () => { window.touches += 1; }, { passive: true })</script>`,
  '/swipe-leaves': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchend="setTimeout(() => { location.href = '/' }, 5)" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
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
  '/drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      window.dragTimes = [];
      for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
        document.addEventListener(type, (event) => {
          const touch = event.changedTouches[0];
          window.drag.push([type, Math.round(touch.clientX), Math.round(touch.clientY)]);
          window.dragTimes.push([type, performance.now()]);
        });
      }
    </script>`,
  // A card and a drop region, and a passive touchend listener that counts lifts.
  '/lift': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.lifts = 0;
      document.addEventListener('touchend', () => { window.lifts += 1; }, { passive: true });
    </script>`,
  // A card and a drop region, where a lift opens an alert in a task the touchend listener queues. The listener cancels
  // the touch, so Chromium answers the lift once the listener returns, before the alert opens.
  // A scrollable page whose bottom half holds a nested scroller; a viewport swipe must still scroll the page measured at centre.
  '/viewport-nested-bottom': `<!doctype html><style>body{margin:0}</style>
    <div style="height:2400px">Page</div>
    <div id="nested" role="list" style="position:fixed;left:0;right:0;bottom:0;height:280px;overflow:auto;background:#eee"><div style="height:2000px">Nested</div></div>`,
  '/lift-alert': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="list" style="margin-top:80px;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>
    <script>
      document.addEventListener('touchstart', () => undefined, { passive: false });
      document.addEventListener('touchend', (event) => {
        event.preventDefault();
        setTimeout(() => alert('lifted'), 0);
      }, { passive: false });
    </script>`,
  '/blocked-drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="dialog" style="position:fixed;left:200px;top:0;width:120px;height:120px;background:rgba(0,0,0,0.5)">Cover</div>${LISTEN}`,
  '/inline-overflow': `<!doctype html><style>body{margin:0}</style><p style="width:300px"><span style="overflow:hidden">Terms <button>Read</button></span></p>${LISTEN}`,
  '/contents-overflow': `<!doctype html><style>body{margin:0}</style><div style="display:contents;overflow:hidden"><button style="width:120px;height:40px">Wrapped</button></div>${LISTEN}`,
  '/svg-button': `<!doctype html><style>body{margin:0}</style><svg width="200" height="100" style="overflow:hidden"><foreignObject width="200" height="100"><button xmlns="http://www.w3.org/1999/xhtml" style="width:120px;height:40px">Vector</button></foreignObject></svg>${LISTEN}`,
  '/scaled-container': `<!doctype html><style>body{margin:0}</style><div style="transform:scale(.5);transform-origin:0 0;overflow:hidden;width:400px;height:200px"><button style="margin:100px;width:120px;height:40px">Scaled</button></div>${LISTEN}`,
  '/wrapped-inline': wrapped('<span style="overflow:hidden">', '</span>'),
  '/wrapped-contents': wrapped('<div style="display:contents;overflow:hidden">', '</div>'),
  '/wrapped-svg': wrapped('<svg width="400" height="400" style="overflow:hidden"><foreignObject width="400" height="400"><div xmlns="http://www.w3.org/1999/xhtml">', '</div></foreignObject></svg>'),
  '/wrapped-scaled': wrapped('<div style="transform:scale(2);transform-origin:0 0;overflow:clip;width:300px;height:300px">', '</div>'),
  '/wrapped-zoomed': wrapped('<div style="zoom:1.25;overflow:clip;width:300px;height:300px">', '</div>'),
  '/tall-iframe-overlay': `<!doctype html><style>body{margin:0}</style><iframe style="position:fixed;top:0;left:0;border:0;width:300px;height:3000px" srcdoc="<style>body{margin:0}</style><button style='width:200px;height:2000px'>Huge</button><div style='position:absolute;top:0;left:0;width:300px;height:900px'>Overlay</div><script>window.events=[];for(const type of ['touchstart','click','dblclick'])document.addEventListener(type,()=>events.push(type),true)</script>"></iframe>`,
  '/draggable': `<!doctype html><style>body{margin:0}</style><div draggable="true" role="button" aria-label="Card" style="width:80px;height:40px">Card</div><div role="region" aria-label="Drop" style="width:80px;height:40px;margin-top:40px">Drop</div><script>
    window.seen = [];
    const drop = document.querySelector('[role=region]');
    drop.addEventListener('dragover', (event) => event.preventDefault());
    for (const type of ['dragstart', 'drop', 'touchstart', 'touchend']) document.addEventListener(type, () => window.seen.push(type), true);
  </script>`,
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
  '/clipped-list': `<!doctype html><style>body{margin:0}</style><div style="margin-top:300px;height:200px;overflow:clip"><div role="list" style="height:600px;overflow:auto"><div style="height:3000px">Rows</div></div></div><div style="height:2000px"></div>${LISTEN}`,
  '/iframe-list': `<!doctype html><style>body{margin:0}</style><div style="height:200px"></div><iframe style="border:0;width:300px;height:400px" srcdoc="<style>body{margin:0}</style><div role='list' style='height:400px;overflow:auto'><div style='height:3000px'>Rows</div></div>"></iframe><div style="height:2000px"></div>`,
  '/upload': `<!doctype html><button id="pick">Upload</button><input id="file" type="file" style="display:none">${LISTEN}<script>
    window.uploaded = '';
    document.getElementById('pick').addEventListener('click', () => document.getElementById('file').click());
    document.getElementById('file').addEventListener('change', (e) => { window.uploaded = e.target.files[0]?.name ?? ''; });
  </script>`,
  '/nav': '<a href="/slow">Next</a>',
  '/slow': '<h1>Next</h1>',
  '/form-enter': `<!doctype html><form action="/next"><label>Password <input name="pw" value="abc"></label></form>`,
  '/next': '<h1>Submitted</h1>',
  '/short-swipe': `<!doctype html><style>body{margin:0;height:2000px}</style><button style="margin-top:100px;width:120px;height:24px">Short</button><script>
    window.clicks = 0;
    document.querySelector('button').addEventListener('click', () => { window.clicks += 1; });
  </script>`,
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
  '/cover-source': `<!doctype html><style>body{margin:0}@keyframes slide{from{left:600px}to{left:220px}}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px;animation:slide 1400ms linear">Drop</div>
    <div id="cover" style="position:fixed;left:0;top:0;width:150px;height:100px;display:none">Cover</div>
    <script>
      window.touched = [];
      document.addEventListener('touchstart', (event) => window.touched.push(event.target.id || event.target.textContent), true);
      setTimeout(() => { document.getElementById('cover').style.display = 'block'; }, 1_000);
    </script>`,
  '/scroll-passive': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Passive</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: true });
  </script>`,
  '/scroll-blocking': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Blocking</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: false });
  </script>`,
  '/footer-list': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="height:400px"></div><div role="list" style="height:300px;overflow:auto"><div style="height:3000px">Rows</div></div><footer style="position:fixed;left:0;right:0;bottom:0;height:140px;background:rgba(0,0,0,0.5)">Footer</footer>`,
  '/peeking-list': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="height:710px"></div><div role="list" style="height:200px;overflow:auto"><div style="height:3000px">Rows</div></div><script>
    document.querySelector('[role=list]').scrollTop = 500;
  </script>`,
  '/frame-drawer': `<!doctype html><style>body{margin:0}iframe{position:fixed;left:0;top:0;width:300px;height:400px;border:0;transform:translateX(300px);transition:transform 450ms linear}iframe.open{transform:none}</style><iframe srcdoc="<style>body{margin:0}</style><div role='list' ontouchstart='parent.frameAt = parent.document.querySelector(&quot;iframe&quot;).getBoundingClientRect().x' style='height:400px;overflow:auto'><div style='height:3000px'>Rows</div></div>"></iframe>`,
  // The page holds the touch until after the touch was cancelled, short of the step's deadline.
  '/briefly-blocking-touch': `<!doctype html><style>body{margin:0}button{display:block;width:200px;height:100px;border:0}</style><script>window.heard = []</script><button ontouchstart="if (!window.blocked) { window.blocked = true; const end = Date.now() + 450; while (Date.now() < end); }" ontouchmove="heard.push('moved')">Block</button><button onclick="heard.push('Other')">Other</button>`,
  '/blocking-touch': `<!doctype html><style>body{margin:0}button{display:block;width:200px;height:100px;border:0}</style><script>window.heard = []</script><button ontouchstart="if (!window.blocked) { window.blocked = true; const end = Date.now() + 1500; while (Date.now() < end); }">Block</button><button onclick="heard.push('Other')" ontouchcancel="heard.push('cancelled')">Other</button>`,
  '/list-at-edge': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchstart="window.touched = true" style="position:fixed;left:0;top:100%;width:200px;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/hidden-list-below': `<!doctype html><style>body{margin:0}</style><div style="height:2000px"></div><div role="list" aria-label="Hidden" style="visibility:hidden;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/empty-list-below': `<!doctype html><style>body{margin:0}</style><div style="height:2000px"></div><div role="list" aria-label="Empty" style="height:0;overflow:hidden"><div style="height:2000px">Rows</div></div>`,
  // Buttons 2 px wide in a frame drawn at half size, so a button's middle falls on half a pixel of the page.
  '/drawer': `<!doctype html><style>body{margin:0}#drawer{position:fixed;left:0;top:0;width:300px;height:400px;transform:translateX(-300px);transition:transform 450ms linear}#drawer.open{transform:none}</style><div id="drawer"><div role="list" style="height:400px;overflow:auto"><div style="height:3000px">Rows</div></div></div>`,
  '/inner-list': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:400px;overflow:auto"><div style="height:3000px">Rows</div></div><script>
    const list = document.querySelector('[role=list]');
    list.addEventListener('scroll', () => parent.postMessage(list.scrollTop, '*'));
  </script>`,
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

/** A scripted agent step that scrolls the page down once. */
const SCROLL_DOWN: StepExecutor = {
  name: 'scroll-down',
  async runStep(context) {
    await context.observe();
    await context.actions.scroll('down');
    return { status: 'passed', summary: 'scrolled down' };
  },
};

describe('web({ touchscreen })', () => {
  const server = createServer((request, response) => {
    void (async () => {
      const pathname = (request.url ?? '/').split('?')[0] ?? '/';
      if (pathname === '/slow') await sleep(400);
      const address = server.address();
      const port = address === null || typeof address === 'string' ? 0 : address.port;
      if (pathname === '/list-below-fold') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><style>body{margin:0}</style><div style="height:1500px"></div><iframe src="http://localhost:${port}/inner-list" style="border:0;width:300px;height:400px"></iframe><div style="height:1500px"></div><script>window.listTop = 0; addEventListener('message', (event) => { window.listTop = event.data; });</script>`);
        return;
      }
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
    touchHost = prepare(web({ touchscreen: true }), { app: { url }, agents: { default: { executor: TAP_GO }, scroll: { executor: SCROLL_DOWN } } });
    defaultHost = prepare(web(), { app: { url } });
  }, 60_000);

  afterAll(async () => {
    await touchHost?.dispose();
    await defaultHost?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  type Session = Context<ReturnType<typeof web>>;

  /** The scroll offset `expression` reads once two frames in a row read the same: a fling has stopped. */
  async function settled(session: Session, expression: string): Promise<number> {
    let last = await session.screen.evaluate<number>(expression);
    for (let frames = 0; frames < 300; frames += 1) {
      await session.screen.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const now = await session.screen.evaluate<number>(expression);
      if (now === last) return now;
      last = now;
    }
    throw new Error(`${expression} never settled`);
  }

  /** How far the finger travelled up the screen in each touch since the strokes were last cleared, from where it touched down to where it lifted. */
  async function strokes(session: Session): Promise<number[]> {
    return await session.screen.evaluate<number[]>('window.strokes.map(([from, to]) => from - to)');
  }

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

  it('uses touch events for tap(), check(), and uncheck() on a label-backed checkbox', async () => {
    const events = await runTouch('/labelled', async ({ screen }) => {
      const checkbox = screen.getByRole('checkbox', 'Accept');
      await checkbox.check();
      expect(await checkbox.isChecked()).toBe(true);
      await checkbox.uncheck();
      expect(await checkbox.isChecked()).toBe(false);
    });
    expect(events.filter((e) => e === 'touchstart').length).toBe(2);
    expect(events.filter((e) => e === 'touchend').length).toBe(2);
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

  it('sends touch swipes for element and viewport swipes without moving the mouse', async () => {
    const events = await runTouch('/list', async (session) => {
      const { screen } = session;
      await screen.mouse.move(10, 10);
      await screen.evaluate('window.mousePoints = []');
      await screen.getByRole('list').swipe({ direction: 'down' });
      const [listTop, pageTopBefore, movesAfterList] = await screen.evaluate<[number, number, [number, number][]]>(
        '[document.querySelector(\'[role="list"]\')?.scrollTop ?? 0, window.scrollY, window.mousePoints]',
      );
      expect(listTop).toBeGreaterThan(0);
      expect(pageTopBefore).toBe(0);
      // Blink can synthesize a hover-refresh mousemove at the existing pointer position during scroll,
      // but the pointer itself must never move away from (10, 10) toward the swiped list.
      expect(movesAfterList.every(([x, y]) => x === 10 && y === 10)).toBe(true);

      // The list is under the viewport's centre, so a viewport swipe scrolls it further, by at least half its height.
      const settledTop = await settled(session, 'document.querySelector(\'[role="list"]\').scrollTop');
      await screen.evaluate('window.events = []');
      await screen.swipe({ direction: 'down' });
      expect(await settled(session, 'document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThanOrEqual(settledTop + 100);
      const movesAfterPage = await screen.evaluate<[number, number][]>('window.mousePoints');
      expect(movesAfterPage.every(([x, y]) => x === 10 && y === 10)).toBe(true);
    });
    expect(events).toEqual(expect.arrayContaining(['touchstart', 'touchmove', 'touchend']));
  });

  it('refuses a touch swipe when an overlay covers the element or there is not enough room to pan', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocked-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });

    await session.screen.navigate('/blocked-swipe-start');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });

    await session.screen.navigate('/tiny');
    await expect(session.screen.getByRole('button', 'Tiny').swipe({ direction: 'down', timeout: 600 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enough visible room'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);

    await session.screen.navigate('/');
    await expect(
      session.screen.swipe({ from: { x: 50, y: 50 }, to: { x: 64, y: 50 }, duration: 100 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too short'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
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

  it('touches the point tap() touches for doubleTap() and longPress()', async () => {
    const tallRoutes: [string, string][] = [['/tall', 'Tall'], ['/inline-overflow', 'Read'], ['/scaled-container', 'Scaled']];
    for (const [route, name] of tallRoutes) {
      await using session = await launch(touchHost);
      await session.screen.navigate(route);
      const button = session.screen.getByRole('button', name);
      await button.tap();
      await button.doubleTap();
      await button.longPress({ duration: 100 });
      const [tapped, ...rest] = await session.screen.evaluate<[number, number][]>('window.touchPoints');
      expect(rest, route).toEqual([tapped, tapped, tapped]);
      expect(await session.screen.evaluate<string[]>('window.events'), route).toContain('dblclick');
    }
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

  it('dispatches touch hold for longPress() without advancing click detail', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.getByRole('button', 'Go').longPress({ duration: 250 });
    const times = await session.screen.evaluate<[string, number][]>('window.touchTimes');
    expect(times.map(([type]) => type)).toEqual(['touchstart', 'touchend']);
    const [[, down = 0] = [], [, up = 0] = []] = times;
    expect(up - down).toBeGreaterThanOrEqual(220);
    const events = await session.screen.evaluate<string[]>('window.events');
    expect(events.slice(0, 2)).toEqual(['touchstart', 'touchend']);
    expect(events).not.toContain('dblclick');
  });

  it('drags with a touch that holds the source, moves onto the destination, and lifts', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/drag');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    // Chromium answers a touchEnd no listener can cancel before the page runs its handlers.
    await expect.poll(async () => (await session.screen.evaluate<[string, number, number][]>('window.drag')).at(-1)).toEqual(['touchend', 260, 40]);
    const dragLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(dragLog[0]).toEqual(['touchstart', 60, 40]);
    expect(dragLog.some(([type, x, y]) => type === 'touchmove' && x >= 220 && x < 300 && y >= 20 && y < 60)).toBe(true);
    const times = await session.screen.evaluate<[string, number][]>('window.dragTimes');
    const [, down = 0] = times[0] ?? [];
    const [, moved = 0] = times.find(([type]) => type === 'touchmove') ?? [];
    expect(moved - down).toBeGreaterThanOrEqual(50);

    await session.screen.evaluate('window.drag = []');
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    await expect.poll(async () => (await session.screen.evaluate<[string, number, number][]>('window.drag')).at(-1)).toEqual(['touchend', 240, 120]);
    const swipeLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(swipeLog[0]).toEqual(['touchstart', 40, 120]);
    expect(swipeLog.some(([type]) => type === 'touchmove')).toBe(true);
  });

  it('has the page count the lift of a tap, long press, drag, and swipe between two points by the time each step returns', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/lift');
    const card = session.screen.getByRole('button', 'Card');
    await card.tap();
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(1);
    await card.longPress({ duration: 100 });
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(2);
    await card.dragTo(session.screen.getByRole('region', 'Drop'));
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(3);
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(4);
  });

  it('completes a drag or directional swipe within its timeout when its lift opens an alert the dialog handler answers only after that timeout', async () => {
    for (const run of [
      (session: Awaited<ReturnType<typeof launch>>) =>
        session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 2_000 }),
      (session: Awaited<ReturnType<typeof launch>>) =>
        session.screen.getByRole('list').swipe({ direction: 'down', duration: 100, timeout: 2_000 }),
    ]) {
      await using session = await launch(touchHost);
      await session.screen.navigate('/lift-alert');
      const types: string[] = [];
      await session.onDialog(async (dialog) => {
        types.push(dialog.type);
        await sleep(5_000);
        await dialog.accept();
      });
      const started = performance.now();
      await run(session);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(types).toEqual(['alert']);
    }
  });

  it('lifts the finger of a tap whose touch the page holds past its timeout before a later tap, so the later tap lands', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await expect(session.screen.getByRole('button', 'Block').tap({ timeout: 500 })).rejects.toThrow();
    await session.screen.tapAt({ x: 100, y: 150 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('fails a swipe whose touch the page holds past its timeout as a touch cut short, and lifts its finger', async () => {
    await using session = await launch(web({ touchscreen: true }), { app: { url }, timeout: 500 });
    await session.screen.navigate('/briefly-blocking-touch');
    await expect(session.screen.swipe({ from: { x: 100, y: 80 }, to: { x: 100, y: 20 } })).rejects.toMatchObject({
      message: expect.stringContaining('the touch was cancelled before it ended'),
    });
    await session.screen.tapAt({ x: 100, y: 150 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('taps a point with a timeout of a tenth of a second', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await session.screen.tapAt({ x: 100, y: 150 }, { timeout: 100 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('fails a paced swipe that outlasts the step timeout as a timeout, with the finger lifted', async () => {
    await using host = await launch(web({ touchscreen: true }), { app: { url }, timeout: 4_000 });
    await host.screen.navigate('/drag');
    await expect(host.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 10_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('timed out'),
    });
    expect((await host.screen.evaluate<[string, number, number][]>('window.drag')).at(-1)?.[0]).toBe('touchcancel');
  }, 15_000);

  it('refuses a touch drag onto a covered destination before any touch', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocked-drag');
    // The source's checks and the destination's come out of one timeout, and the cover is found only once the destination
    // is hit-tested: on a slow runner, 500 ms ran out on the source's checks first.
    await expect(
      session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 1_500 }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('would receive the click') });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('taps a custom file-chooser button with touch events during setInputFiles()', async () => {
    const events = await runTouch('/upload', async ({ screen }) => {
      await screen.getByRole('button', 'Upload').setInputFiles({
        name: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      });
      expect(await screen.evaluate<string>('window.uploaded')).toBe('note.txt');
    });
    expect(events.slice(0, 3)).toEqual(['touchstart', 'touchend', 'click']);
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

  it('scrolls the page from a control shorter than the pan slop instead of clicking it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/short-swipe');
    await session.screen.getByRole('button', 'Short').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('window.scrollY')).toBeGreaterThanOrEqual(12);
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(0);
  });

  it('treats touch gestures that close their own popup tab as succeeded, at whatever point the tab closes', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/popup-opener');
    const gestures: ((popup: Awaited<ReturnType<typeof session.waitForScreen>>) => Promise<void>)[] = [
      (popup) => popup.getByRole('button', 'CloseClick').tap(),
      (popup) => popup.getByRole('button', 'CloseClick').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').tap({ count: 3 }),
      (popup) => popup.getByRole('button', 'CloseDown').longPress({ duration: 200 }),
      (popup) => popup.getByRole('button', 'CloseDown').dragTo(popup.getByRole('region', 'Drop')),
      (popup) => popup.getByRole('list').swipe({ direction: 'down' }),
      async (popup) => {
        await popup.evaluate('document.addEventListener("touchstart", () => window.close())');
        await popup.swipe({ direction: 'down' });
      },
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
      await session.screen.getByRole('button', name).longPress({ duration: 100, timeout: 3_000 });
      const events = await session.screen.evaluate<string[]>('window.events');
      expect(events, route).toContain('dblclick');
      expect(events.filter((e) => e === 'touchstart'), route).toHaveLength(3);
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
      ['checkbox', () => session.screen.getByRole('checkbox', 'Agree').check({ timeout: 800 })],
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

  it('holds a long press the step timeout cuts short until just before the step ends', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.evaluate("addEventListener('touchcancel', () => { window.cancelledAt = performance.timeOrigin + performance.now(); })");
    const startedAt = Date.now();
    await expect(session.screen.getByRole('button', 'Go').longPress({ duration: 5_000, timeout: 1_200 })).rejects.toThrow();
    // The hold ends 100 ms before the step's timeout, which leaves the cancel the time it takes to reach the page.
    const held = (await session.screen.evaluate<number>('window.cancelledAt')) - startedAt;
    expect(held).toBeGreaterThan(900);
    expect(held).toBeLessThan(1_200);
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

  it('reports a modifier on a long press while another action holds it down', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-overlap');
    const waiting = session.screen.getByRole('button', 'Wait').tap({ modifiers: ['Shift'], timeout: 5_000 });
    await sleep(300);
    await session.screen.getByRole('button', 'Press').longPress({ duration: 100 });
    await waiting;
    await session.screen.getByRole('button', 'Press').longPress({ duration: 100 });
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['Press true', 'Wait true', 'Press false']);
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

  it('swipes a list whose touch takes the page to another document, and is done', async () => {
    await using session = await launch(touchHost);
    for (let round = 0; round < 10; round += 1) {
      await session.screen.navigate('/swipe-leaves');
      await session.screen.getByRole('list').swipe({ direction: 'down' });
      await expect.poll(() => session.screen.evaluate<string>('location.pathname')).toBe('/');
    }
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

  it('keeps reporting a held modifier on touches after a key press that names it fails', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    const go = session.screen.getByRole('button', 'Go');
    await session.screen.keyboard.down('Shift');
    await expect(session.screen.keyboard.press('Shift+NotARealKey')).rejects.toThrow();
    await expect(session.screen.getByRole('button', 'Missing').press('Shift+a', { timeout: 300 })).rejects.toThrow();
    await session.screen.evaluate('window.seen = []');
    await go.tap();
    await go.longPress({ duration: 100 });
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('touchstart'))).toEqual(['touchstart+shift', 'touchstart+shift']);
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

  it('reports the keys the test holds on every touch, pointer, and click event, as a real device does', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    await session.screen.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').tap();
    await session.screen.getByRole('button', 'Go').longPress({ duration: 100 });
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keyup:Shift']);
    const pointing = seen.filter((event) => !event.startsWith('key'));
    expect(pointing.filter((event) => event.startsWith('touchstart'))).toHaveLength(3);
    expect(pointing).toContain('pointerdown+shift');
    expect(pointing).toContain('click+shift');
    expect(pointing.filter((event) => !event.endsWith('+shift'))).toEqual([]);
  });

  it('lifts a modifier the test holds once a key press of that modifier alone ends, as the keyboard does, so a later touch reports it up', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    const go = session.screen.getByRole('button', 'Go');
    await session.screen.keyboard.down('Shift');
    await session.screen.keyboard.press('Shift');
    await session.screen.evaluate('window.seen = []');
    await go.tap({ modifiers: ['Shift'] });
    await go.longPress({ duration: 100 });
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keyup:Shift']);
    expect(seen.filter((event) => event.startsWith('touchstart'))).toEqual(['touchstart+shift', 'touchstart']);
    expect(seen.filter((event) => event.startsWith('click'))).toEqual(['click+shift', 'click']);
  });

  it('keeps a modifier the test holds through a key press that names it in a chord, as the keyboard does, so later touches report it down', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    const go = session.screen.getByRole('button', 'Go');
    const presses: [string, () => Promise<void>][] = [
      ['keyboard.press(Shift+ArrowDown)', () => session.screen.keyboard.press('Shift+ArrowDown')],
      ['press(Shift+a)', () => go.press('Shift+a')],
      ['press(Shift+é)', () => go.press('Shift+é')],
    ];
    for (const [name, press] of presses) {
      await session.screen.keyboard.down('Shift');
      await press();
      await session.screen.evaluate('window.seen = []');
      await go.tap({ modifiers: ['Shift'] });
      await go.longPress({ duration: 100 });
      await session.screen.keyboard.up('Shift');
      const seen = await session.screen.evaluate<string[]>('window.seen');
      expect(seen.filter((event) => event.startsWith('key')), name).toEqual(['keyup:Shift']);
      expect(seen.filter((event) => event.startsWith('touchstart')), name).toEqual(['touchstart+shift', 'touchstart+shift']);
      expect(seen.filter((event) => event.startsWith('click')), name).toEqual(['click+shift', 'click+shift']);
    }
  });

  it('reports a key the test presses while a finger is down on the touch events after it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    const pressing = session.screen.getByRole('button', 'Go').longPress({ duration: 800 });
    await expect.poll(() => session.screen.evaluate<string[]>('window.seen')).toContain('touchstart');
    await session.screen.keyboard.down('Shift');
    await pressing;
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('touch') || event.startsWith('key'))).toEqual(['touchstart', 'keydown:Shift+shift', 'touchend+shift', 'keyup:Shift']);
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

  it('refuses a touch drag whose source something covers while it waits for the destination', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/cover-source');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 3_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });
    expect(await session.screen.evaluate<string[]>('window.touched')).toEqual([]);
  });

  it('swipes a page at least its distance of the viewport, whether or not its touch listeners block scrolling', async () => {
    for (const route of ['/scroll-passive', '/scroll-blocking']) {
      for (const distance of [0.5, 0.75]) {
        await using session = await launch(touchHost);
        await session.screen.navigate(route);
        await session.screen.swipe({ direction: 'down', distance });
        const height = await session.screen.evaluate<number>('window.innerHeight');
        expect(await settled(session, 'window.scrollY'), `${route} ${distance}`).toBeGreaterThanOrEqual(Math.round(height * distance));
      }
    }
  });

  it('swipes an element a fixed footer covers where the swipe would start, once the element is clear of it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/footer-list');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    const top = await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').scrollTop');
    expect(top).toBeGreaterThanOrEqual(150);
  });

  it('scrolls a list that peeks in at the edge of the viewport into view before it swipes it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/peeking-list');
    await session.screen.getByRole('list').swipe({ direction: 'up' });
    const top = await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').scrollTop');
    expect(top).toBeLessThanOrEqual(400);
  });

  it('swipes a list in a drawer once the drawer has slid into place', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/drawer');
    await session.screen.evaluate('document.getElementById("drawer").classList.add("open")');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    const top = await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').scrollTop');
    expect(top).toBeGreaterThanOrEqual(200);
  });

  it('refuses to swipe a list that only touches the edge of the viewport, and touches nothing', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/list-at-edge');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('outside the viewport'),
    });
    expect(await session.screen.evaluate('window.touched ?? false')).toBe(false);
  });

  it.each(['/hidden-list-below', '/empty-list-below'])('refuses to swipe a list below the fold that shows nothing (%s) without scrolling the page to it', async (route) => {
    await using session = await launch(touchHost);
    await session.screen.navigate(route);
    await expect(session.screen.locator('[role="list"]').swipe({ direction: 'down', timeout: 800 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate('window.scrollY')).toBe(0);
  });

  it('swipes a list in a frame once the frame has slid into place', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-drawer');
    await session.screen.evaluate('document.querySelector("iframe").classList.add("open")');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('window.frameAt')).toBe(0);
    const top = await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop');
    expect(top).toBeGreaterThanOrEqual(200);
  });

  it('scrolls a cross-origin frame below the fold into view and swipes the list inside it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/list-below-fold');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    await expect.poll(() => session.screen.evaluate<number>('window.listTop')).toBeGreaterThanOrEqual(200);
  });

  it('swipes an element, and the list under the viewport\'s centre, at least their distance of the list, in equal drags of at most 0.65 of it', async () => {
    await using session = await launch(touchHost);
    const listTop = (): Promise<number> => settled(session, 'document.querySelector(\'[role="list"]\').scrollTop');
    const cases: [number, number][] = [[0.5, 1], [0.65, 1], [0.6501, 2], [0.75, 2], [1, 2]];
    for (const [distance, drags] of cases) {
      const label = `${distance}`;
      // Each drag moves the finger as far as its share of the scroll, and further by the few pixels Chromium waits before a touch pans.
      const travel = (200 * distance) / drags;
      const expectDrags = async (): Promise<void> => {
        const moved = await strokes(session);
        expect(moved, label).toHaveLength(drags);
        for (const each of moved) {
          expect(each, label).toBeGreaterThanOrEqual(travel);
          expect(each, label).toBeLessThanOrEqual(travel + 20);
        }
      };
      await session.screen.navigate('/list');
      await session.screen.getByRole('list').swipe({ direction: 'down', distance });
      await expectDrags();
      const first = await listTop();
      expect(first, label).toBeGreaterThanOrEqual(200 * distance);

      // A viewport swipe is sized by the list under the viewport's centre, which it scrolls.
      await session.screen.evaluate('window.strokes = []');
      await session.screen.swipe({ direction: 'down', distance });
      await expectDrags();
      expect(await listTop(), label).toBeGreaterThanOrEqual(first + 200 * distance);
      expect(await session.screen.evaluate<number>('window.scrollY'), label).toBe(0);
    }
  });

  it('ends a swipe of two drags whose first drag takes the page to another document, and sends that document no drag', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/swipe-navigates');
    await session.screen.getByRole('list').swipe({ direction: 'down', distance: 1, duration: 1_000 });
    await expect.poll(() => session.screen.evaluate<string>('location.pathname')).toBe('/swiped');
    expect(await session.screen.evaluate<number>('window.touches')).toBe(0);
  });

  it('ends a swipe of two drags on a list in a frame whose first drag takes the frame to another document, and sends that document no drag', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-swipe-navigates');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down', distance: 1, duration: 1_000 });
    await expect.poll(() => session.screen.evaluate<string>('document.querySelector("iframe").contentWindow.location.pathname')).toBe('/swiped');
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentWindow.touches')).toBe(0);
  });

  it('starts a viewport swipe on the scroll container under the viewport\'s centre when the container ends just past the centre', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/pane-past-centre');
    await session.screen.swipe({ direction: 'down' });
    const height = await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').clientHeight');
    expect(await settled(session, 'document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThanOrEqual(height * 0.5);
    expect(await session.screen.evaluate<number>('window.scrollY')).toBe(0);
  });

  it('keeps a viewport swipe on the measured viewport when a nested scroller covers the bottom edge', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/viewport-nested-bottom');
    await session.screen.swipe({ direction: 'down' });
    expect(await settled(session, 'window.scrollY')).toBeGreaterThan(0);
    expect(await session.screen.evaluate<number>('document.getElementById("nested").scrollTop')).toBe(0);
  });

  it('scrolls a list further on a shorter swipe, which lifts the finger faster', async () => {
    await using session = await launch(touchHost);
    const scrolled: number[] = [];
    for (const duration of [2_000, 100]) {
      await session.screen.navigate('/list');
      await session.screen.getByRole('list').swipe({ direction: 'down', duration });
      scrolled.push(await settled(session, 'document.querySelector(\'[role="list"]\').scrollTop'));
    }
    const [slow = 0, fast = 0] = scrolled;
    expect(slow).toBeGreaterThanOrEqual(100);
    expect(fast).toBeGreaterThan(slow);
  });

  it('swipes and drags inside inline, display: contents, svg, scaled-up, and zoomed ancestors that clip their overflow', async () => {
    await using session = await launch(touchHost);
    for (const route of ['/wrapped-inline', '/wrapped-contents', '/wrapped-svg', '/wrapped-scaled', '/wrapped-zoomed']) {
      await session.screen.navigate(route);
      await session.screen.getByRole('list').swipe({ direction: 'down', timeout: 3_000 });
      expect(await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').scrollTop'), route).toBeGreaterThan(0);
      await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 3_000 });
      await session.screen.getByRole('button', 'Card').doubleTap({ timeout: 3_000 });
      await session.screen.getByRole('button', 'Card').longPress({ duration: 100, timeout: 3_000 });
      expect(await session.screen.evaluate<string[]>('window.events'), route).toContain('dblclick');
    }
  });

  it('starts an element swipe on the part a clipping ancestor or the parent viewport leaves on screen', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/clipped-list');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    const [start] = await session.screen.evaluate<[number, number][]>('window.touchPoints');
    expect(start![1]).toBeGreaterThanOrEqual(300);
    expect(start![1]).toBeLessThan(500);
    expect(await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(200);
  });

  it('scrolls a list inside a frame with a swipe, and leaves the page around the frame where it was', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/iframe-list');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('window.scrollY')).toBe(0);
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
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

  it('drags a draggable element with touch events and starts no HTML drag and drop', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/draggable');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['touchstart', 'touchend']);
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

  it('cancels a long press the step timeout cuts short before the step fails', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await expect(session.screen.getByRole('button', 'Go').longPress({ duration: 5_000, timeout: 1_000 })).rejects.toThrow();
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['touchstart', 'touchcancel']);
  });

  it("sends the agent's tap to the page as a touch", async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/agent');
    await session.agent.act('tap Go');
    expect(await session.screen.evaluate<string[]>('window.heard')).toEqual(['pointerdown:touch', 'touchstart']);
  });

  it('scrolls the page with a touch swipe when the agent scrolls, at least as far as a wheel swipe scrolls', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/agent');
    await session.agent.act('scroll down', { agent: 'scroll' });
    const [scrolled, height] = await session.screen.evaluate<[number, number]>('[window.scrollY, window.innerHeight]');
    // The agent scrolls half the viewport, and the page coasts on once the finger lifts.
    expect(scrolled).toBeGreaterThanOrEqual(Math.round(height * 0.5));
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
    { kind: 'longPress', durationMs: 100 },
    { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 },
    { kind: 'dragTo', target: { id: 'drop', revision: '' } },
  ])('is a retryable stale node at once, with no touch: $kind', async (action) => {
    const { worker } = await startWorker({ touchscreen: true });
    const opened = await openHandle(worker);
    try {
      const { handle } = opened;
      const page = await testPage(handle);
      await page.setContent(`<button id="go" style="width:120px;height:60px">Go</button><div role="region" aria-label="Drop" style="width:120px;height:60px">Drop</div>${LISTEN}`);
      const { root } = await handle.observe({}, call());
      const go = named(root, 'Go');
      const drop = named(root, 'Drop');
      if (go === undefined || drop === undefined) throw new Error('the page lists no Go button or Drop region');
      await page.evaluate(() => document.getElementById('go')?.remove());
      const startedAt = Date.now();
      const error = await handle.perform(go.ref, action.kind === 'dragTo' ? { ...action, target: drop.ref } : action, call({ timeoutMs: 5_000 })).then(() => undefined, (cause: unknown) => cause);
      expect(error).toMatchObject({ code: 'NODE_STALE', retryable: true });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await page.evaluate<string[]>('window.events')).toEqual([]);
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});

describe('a touch swipe split into drags', () => {
  /** A list whose `blocked`th touch holds the page for `ms`, counting each touch's start, end, and cancel. */
  function list(blocked: number, ms: number): string {
    return `<div role="list" aria-label="Rows" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div><script>
      window.touches = [];
      const rows = document.querySelector('[role=list]');
      rows.addEventListener('touchstart', () => {
        window.touches.push('touchstart');
        if (window.touches.filter((type) => type === 'touchstart').length === ${blocked}) {
          const end = Date.now() + ${ms};
          while (Date.now() < end);
        }
      }, { passive: false });
      for (const type of ['touchend', 'touchcancel']) rows.addEventListener(type, () => window.touches.push(type));
    </script>`;
  }

  /** Swipes the Rows list on `content` and answers what the swipe failed with, and the page. */
  async function swipeList(content: string, action: { readonly distance: number; readonly durationMs: number }, timeoutMs: number): Promise<{ readonly error: unknown; readonly page: Awaited<ReturnType<typeof testPage>> }> {
    const { worker } = await startWorker({ touchscreen: true });
    const opened = await openHandle(worker);
    cleanups.push(async () => {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    });
    const { handle } = opened;
    const page = await testPage(handle);
    await page.setContent(content);
    const rows = named((await handle.observe({}, call())).root, 'Rows');
    if (rows === undefined) throw new Error('the page lists no Rows list');
    const error = await handle.perform(rows.ref, { kind: 'swipe', direction: 'down', ...action }, call({ timeoutMs })).then(() => undefined, (cause: unknown) => cause);
    return { error, page };
  }

  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it('sends no drag when its timeout has no room for every drag', async () => {
    const { error, page } = await swipeList(list(0, 0), { distance: 1, durationMs: 2_000 }, 3_000);
    expect(error).toMatchObject({ code: 'OPERATION_TIMEOUT', cause: { code: 'OPERATION_TIMEOUT' } });
    expect(await page.evaluate('window.touches')).toEqual([]);
  });

  it('starts no later drag once its timeout has no room for it, and reports the swipe as possibly committed', async () => {
    // The first touch holds the page long enough that the first drag ends with less time left than a drag takes, and
    // seconds before the call's end, so a slow machine cannot cut the first drag short.
    const { error, page } = await swipeList(list(1, 2_500), { distance: 1, durationMs: 3_000 }, 8_000);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    // Chromium sends the touchend of a touch that scrolls without waiting for the page, so the page can read it later.
    await expect.poll(() => page.evaluate('window.touches')).toEqual(['touchstart', 'touchend']);
  });

  it('reports a later drag cut short by its timeout as possibly committed', async () => {
    // The second touch holds the page past the call's end.
    const { error, page } = await swipeList(list(2, 3_000), { distance: 1, durationMs: 300 }, 2_000);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    await expect.poll(() => page.evaluate('window.touches'), { timeout: 5_000 }).toEqual(['touchstart', 'touchend', 'touchstart', 'touchcancel']);
  });

  it('keeps a drag near its duration on a page slow to answer each move', async () => {
    const content = `<div role="list" aria-label="Rows" style="height:400px;overflow:auto"><div style="height:4000px">Rows</div></div><script>
      window.times = [];
      const rows = document.querySelector('[role=list]');
      rows.addEventListener('touchstart', () => window.times.push(performance.now()), { passive: false });
      rows.addEventListener('touchmove', () => {
        const end = performance.now() + 60;
        while (performance.now() < end);
      }, { passive: false });
      rows.addEventListener('touchend', () => window.times.push(performance.now()), { passive: false });
    </script>`;
    const { error, page } = await swipeList(content, { distance: 0.5, durationMs: 400 }, 10_000);
    expect(error).toBeUndefined();
    // Chromium sends the touchend of a touch that scrolls without waiting for the page, so the page can read it later.
    await expect.poll(() => page.evaluate<number[]>('window.times')).toHaveLength(2);
    // Each of the drag's 25 moves takes the page 60 ms, so moves that each waited for their answer would take 1.5 s.
    const [start = 0, end = 0] = await page.evaluate<number[]>('window.times');
    expect(end - start).toBeGreaterThan(0);
    expect(end - start).toBeLessThan(1_000);
  });
});
