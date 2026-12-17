import { once } from 'node:events';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { dispatchTypeText as typeText, performAtPoint, performOnNode } from '../../src/chromium/actions.ts';
import { captureScreenshot } from '../../src/chromium/capture.ts';
import { HeldInput } from '../../src/chromium/cdp/input.ts';
import { classifyCdpActionError } from '../../src/chromium/errors.ts';
import { launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { locate } from '../../src/chromium/locate.ts';
import { CdpPage } from '../../src/chromium/page.ts';
import { CdpRefRegistry, measureCdpViewportIntersection as measureViewportIntersection, observePage, walkFrames, type ReadSettings } from '../../src/chromium/read.ts';
import { frameNode, selectorNode } from '../../src/locators.ts';

const MAIN = `<!doctype html><html><head><title>Chromium page</title></head><body>
<h1>Orders</h1>
<button id="inc" onclick="this.dataset.count = String(Number(this.dataset.count || 0) + 1)">Increment</button>
<label>Name <input id="name"></label>
<label>Password <input id="secret" type="password" value="hunter2"></label>
<label><input id="agree" type="checkbox"> Agree</label>
<select id="size"><option>Small</option><option>Large</option></select>
<input id="upload" type="file">
<input id="hidden-upload" type="file" style="display:none"><button id="pick" onclick="document.querySelector('#hidden-upload').click()">Pick file</button>
<div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','x')" style="width:60px;height:30px;background:#ccc">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="this.dataset.dropped='yes'" style="width:60px;height:30px;background:#eee">Drop here</div>
<div id="list" style="height:60px;overflow:auto"><div style="height:600px">Long list</div></div>
<div style="height:2000px">Tall</div>
<iframe id="local" srcdoc="<button onclick=&quot;this.textContent='Clicked'&quot;>Inner</button>" style="width:200px;height:60px"></iframe>
<iframe id="remote" src="REMOTE" style="width:300px;height:80px"></iframe>
</body></html>`;

const REMOTE = `<!doctype html><html><body><label>Remote <input id="r"></label><button onclick="this.textContent='Remote done'">Remote go</button></body></html>`;

/** Pages of the regression tests, by path, each loaded in a tab of its own. */
const PAGES: Readonly<Record<string, string>> = {
  // A field that cancels beforeinput, plus keystroke tracking to confirm sensitive fills never type key by key.
  '/refuses-insert': `<!doctype html><body><input id="f"><input id="cancel"><script>
    globalThis.keys = 0;
    globalThis.events = [];
    addEventListener('keydown', () => { globalThis.keys += 1; }, true);
    const cancel = document.querySelector('#cancel');
    cancel.addEventListener('beforeinput', (event) => { globalThis.events.push('beforeinput'); event.preventDefault(); });
    cancel.addEventListener('input', () => { globalThis.events.push('input'); });
  </script></body>`,
  '/number': '<!doctype html><body><input id="n" type="number"></body>',
  // The frame's own mask placement throws, and takes the frame away as it does.
  '/mask-fails': `<!doctype html><body><input type="password" value="hunter2"><iframe srcdoc="<input type=password value=hunter2><script>globalThis.e2eRemoveMasks = () => { frameElement.remove(); throw new Error('no masks here'); };</script>"></iframe></body>`,
  // The page scrolls as soon as the masks' layer goes in.
  '/scrolls': `<!doctype html><body><div style="height:3000px">Tall</div><script>
    new MutationObserver(() => scrollBy(0, 40)).observe(document.documentElement, { childList: true });
  </script></body>`,
  '/plain': '<!doctype html><body><p>Plain</p></body>',
  '/typing': '<!doctype html><body><input id="t" autofocus></body>',
  // The page hides its password field from its own DOM queries.
  '/hostile-query': `<!doctype html><body style="margin:0"><input type="password" value="secret" style="position:absolute;left:0;top:0;width:200px;height:100px;border:0;padding:0;background:rgb(255,0,0);color:rgb(255,0,0)"><script>
    document.querySelectorAll = () => [];
    Element.prototype.querySelectorAll = () => [];
    DocumentFragment.prototype.querySelectorAll = () => [];
  </script></body>`,
  '/zoomed': '<!doctype html><html style="zoom: 1.25"><body><div style="height:2000px">Zoomed</div></body></html>',
  // The first frame names its field as active whatever holds focus: Chromium clears a frame's focused element when
  // focus moves on in every way a test can drive, so this stands in for a document that kept one.
  '/two-frames': `<!doctype html><body><iframe id="a" srcdoc="<input id=f value=alpha><script>Object.defineProperty(document, 'activeElement', { get: () => document.querySelector('#f') });</script>"></iframe><iframe id="b" srcdoc="<input id=f value=beta>"></iframe></body>`,
  // A body with no height of its own: everything in it is positioned or a script.
  '/script-text': '<!doctype html><body><div style="position:fixed;top:0;left:0">Shown text</div><script>window.x = "HYDRATION_TOKEN"</script></body>',
  // A frame with a frame of its own, which leaves with its document when the outer one loads another.
  '/nests': '<!doctype html><body><iframe id="outer" src="/nested" style="width:300px;height:120px"></iframe></body>',
  '/nested': '<!doctype html><body><p>Nested</p><iframe srcdoc="<p>Deep</p>" style="width:100px;height:40px"></iframe></body>',
  // The button is mounted anew the first time the pointer arrives over it, as a component that renders its hover state does.
  '/remounts': `<!doctype html><body><button id="b" onclick="globalThis.taps += 1">Save</button><script>
    globalThis.taps = 0;
    document.addEventListener('mouseover', (event) => {
      const old = event.target.closest('button');
      if (old === null || old.dataset.fresh !== undefined) return;
      const fresh = old.cloneNode(true);
      fresh.dataset.fresh = '';
      old.replaceWith(fresh);
    }, true);
  </script></body>`,
  // Both frames are scaled by an ancestor, not by a transform of their own.
  '/scaled-frames': `<!doctype html><body style="margin:0"><div style="transform:scale(0.5);transform-origin:0 0;margin-left:100px">
    <iframe id="near" srcdoc="<body style='margin:0'><button style='position:absolute;left:150px;top:100px;width:80px;height:40px' onclick=&quot;this.textContent='Clicked'&quot;>Deep</button></body>" style="display:block;width:400px;height:300px;border:0"></iframe>
    <iframe id="far" src="OTHER_SITE/scaled-inner" style="display:block;width:400px;height:300px;border:0"></iframe>
  </div></body>`,
  '/scaled-inner': `<!doctype html><body style="margin:0"><button style="position:absolute;left:150px;top:100px;width:80px;height:40px" onclick="this.textContent='Clicked'">Deep</button></body>`,
  '/zoomed-frame': `<!doctype html><body style="margin:0">
    <iframe id="z" style="zoom:2;display:block;width:200px;height:150px;border:0" srcdoc="<body style='margin:0'><button id='wrong' style='position:absolute;left:25px;top:25px;width:40px;height:30px' onclick=&quot;this.dataset.hit='wrong'&quot;>Wrong</button><button id='right' style='position:absolute;left:80px;top:70px;width:40px;height:30px' onclick=&quot;this.dataset.hit='right'&quot;>Right</button></body>"></iframe>
  </body>`,
  '/upload': '<!doctype html><body><input id="u" type="file"></body>',
  // A closed shadow root the parser made: no script attached it, so nothing recorded it.
  '/declared-closed': '<!doctype html><body><div><template shadowrootmode="closed"><input type="password" value="hunter2"></template></div></body>',
  '/attached-closed': `<!doctype html><body><div id="host"></div><script>
    document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML = '<input type="password" value="hunter2">';
  </script></body>`,
  // The frame is resized for one rendering once every mask is in it, and put back. Its field is pinned to a corner in
  // the first, so the narrower layout leaves it under its mask, and floats to the far edge in the others. The last is
  // the one pixel Chromium itself makes the view for a moment before a capture past the viewport.
  '/frame-resizes': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='position:absolute;left:0;top:0'>${resizes('150px', '100px')}" style="width:300px;height:100px"></iframe></body>`,
  '/frame-reflows': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='float:right'>${resizes('150px', '100px')}" style="width:300px;height:100px"></iframe></body>`,
  '/frame-one-pixel': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='float:right'>${resizes('1px', '1px')}" style="width:300px;height:100px"></iframe></body>`,
  // The declared closed root's host is drawn only once its animation ends, which placing the masks does.
  '/declared-closed-animated': `<!doctype html><style>@keyframes hide { from, 99% { display: none } } #host { animation: hide 1000s }</style><body><div id="host"><template shadowrootmode="closed"><input type="password" value="hunter2"></template></div></body>`,
  // An XML document, which names its elements in lower case, given a host whose closed root another document's parser made.
  '/declared-closed.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>XML</title></head><body><script>
    const parsed = Document.parseHTMLUnsafe('&lt;div id="host"&gt;&lt;template shadowrootmode="closed"&gt;&lt;input type="password" value="hunter2"&gt;&lt;/template&gt;&lt;/div&gt;');
    document.body.append(document.adoptNode(parsed.getElementById('host')));
  </script></body></html>`,
  // The button stops taking a press, or stops being the one the locator named, as the pointer enters it.
  '/disables-on-hover': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.disabled = true">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/renames-on-hover': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.textContent = 'Delete'">Save</button><script>globalThis.taps = 0;</script></body>`,
  // A drag inside a frame an ancestor scales: a point of the frame's viewport is not the page's point less the frame's origin.
  '/scaled-drag': `<!doctype html><body style="margin:0"><div style="transform:scale(0.5);transform-origin:0 0;margin-left:100px">
    <iframe id="f" srcdoc="<body style='margin:0'><div id='src' draggable='true' ondragstart=&quot;event.dataTransfer.setData('text/plain','x')&quot; style='position:absolute;left:20px;top:20px;width:60px;height:30px;background:#ccc'>Drag</div><div id='dst' ondragover='event.preventDefault()' ondrop=&quot;this.dataset.dropped='yes'&quot; style='position:absolute;left:240px;top:200px;width:80px;height:40px;background:#eee'>Drop</div></body>" style="display:block;width:400px;height:300px;border:0"></iframe>
  </div></body>`,
  // `dragstart` takes the source out of the document and the drop zone off the screen.
  '/drag-loses-both': `<!doctype html><body><div id="src" draggable="true" style="width:60px;height:30px;background:#ccc">Drag</div><div id="dst" ondragover="event.preventDefault()" style="width:60px;height:30px;background:#eee">Drop</div><script>
    globalThis.ended = 0;
    const src = document.querySelector('#src');
    src.addEventListener('dragend', () => { globalThis.ended += 1; });
    src.addEventListener('dragstart', () => { src.remove(); document.querySelector('#dst').style.display = 'none'; });
  </script></body>`,
};

/** A script for a frame's `srcdoc`: sizes the frame once the watch's probe and both worlds' masks are in its document, and puts it back after that layout was rendered. */
function resizes(width: string, height: string): string {
  return `<script>
    const added = new MutationObserver(() => {
      if (document.documentElement.childElementCount < 5) return;
      added.disconnect();
      Object.assign(frameElement.style, { width: '${width}', height: '${height}' });
      new ResizeObserver((entries, sized) => {
        sized.disconnect();
        setTimeout(() => Object.assign(frameElement.style, { width: '300px', height: '100px' }), 0);
      }).observe(document.documentElement);
    });
    added.observe(document.documentElement, { childList: true });
  </script>`.replaceAll('"', '&quot;');
}

let server: Server;
let browser: LaunchedChromium;
let page: CdpPage;
let origin: string;
const registry = new CdpRefRegistry();

function call(timeoutMs = 10_000): EngineCall {
  return { signal: AbortSignal.timeout(timeoutMs), timeoutMs, origin: 'test' };
}

const role = (value: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }) },
});

async function find(expression: LocatorExpression): Promise<readonly SemanticNode[]> {
  const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
  return (await locate(page, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
}

async function one(expression: LocatorExpression): Promise<SemanticNode> {
  const nodes = await find(expression);
  expect(nodes).toHaveLength(1);
  return nodes[0]!;
}

function evaluate<T>(expression: string): Promise<T> {
  return page.evaluateMainWorld<T>(page.mainFrame, expression);
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    response.setHeader('content-type', request.url?.endsWith('.xhtml') === true ? 'application/xhtml+xml' : 'text/html');
    // The same server under another host name is another site, so its frames run out of process.
    const own = PAGES[request.url ?? '']?.replaceAll('OTHER_SITE', `http://localhost:${port}`);
    response.end(own ?? (request.url === '/remote' ? REMOTE : MAIN.replace('REMOTE', `http://localhost:${port}/remote`)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Forced, as Playwright's own out-of-process frame tests force it: Chromium keeps loopback frames in one process otherwise.
  browser = await launchChromium({ headed: false, chromiumSandbox: false, timeoutMs: 20_000, launch: { args: ['--site-per-process'] } });
  const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
  page = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
  await page.navigate(`${origin}/`, { timeoutMs: 15_000, waitUntil: 'load' });
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe('CdpPage on real Chromium', () => {
  it('tracks the main frame, a same-process frame, and an out-of-process frame', async () => {
    expect(page.url()).toBe(`${origin}/`);
    expect(await page.title()).toBe('Chromium page');
    await expect.poll(() => page.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'));
    expect(remote?.session).not.toBe(page.session);
  });

  it('observes the page with on-site frames entered, boxes in the viewport, and the root aliased', async () => {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const snapshot = await observePage(page, registry, settings, { pixels: true }, call());
    expect(snapshot.root.ref.id).toBe('root');
    expect(snapshot.location).toBe(`${origin}/`);
    expect(snapshot.viewport).toEqual({ width: 800, height: 600 });
    const all: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      all.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(snapshot.root);
    expect(all.some((node) => node.role === 'heading' && node.name === 'Orders')).toBe(true);
    expect(all.some((node) => node.role === 'button' && node.name === 'Inner')).toBe(true);
    // The out-of-process frame is off the app's site: it stays a boundary node.
    expect(all.some((node) => node.name === 'Remote go')).toBe(false);
    expect(snapshot.pixels?.mediaType).toBe('image/png');
    expect(snapshot.maskedRegionCount).toBeGreaterThanOrEqual(1);
  });

  it('locates and taps, fills, checks, and selects', async () => {
    await performOnNode(page, registry, (await one(role('button', 'Increment'))).ref, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('1');
    const name = await one({ kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Name', exact: true } } });
    await performOnNode(page, registry, name.ref, { kind: 'fill', value: 'Ada', sensitive: false }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Ada');
    await performOnNode(page, registry, (await one(selectorNode('#agree'))).ref, { kind: 'check' }, call());
    expect(await evaluate<boolean>('document.querySelector("#agree").checked')).toBe(true);
    await performOnNode(page, registry, (await one(selectorNode('#size'))).ref, { kind: 'selectOption', value: 'Large' }, call());
    expect(await evaluate<string>('document.querySelector("#size").value')).toBe('Large');
  });

  it('types into the focused field and refuses when nothing takes keys', async () => {
    await performOnNode(page, registry, (await one(selectorNode('#name'))).ref, { kind: 'focus' }, call());
    await typeText(page, { text: 'Lovelace', replace: true }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Lovelace');
    await evaluate('document.activeElement.blur()');
    await expect(typeText(page, { text: 'x' }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('acts inside a same-process frame and an out-of-process frame', async () => {
    const inner = await one(frameNode('#local', role('button', 'Inner')));
    expect(inner.rect?.x).toBeGreaterThan(0);
    await performOnNode(page, registry, inner.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#local', role('button', 'Clicked')))).length).toBe(1);
    const field = await one(frameNode('#remote', { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Remote', exact: true } } }));
    await performOnNode(page, registry, field.ref, { kind: 'fill', value: 'far away', sensitive: false }, call());
    const go = await one(frameNode('#remote', role('button', 'Remote go')));
    await performOnNode(page, registry, go.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#remote', role('button', 'Remote done')))).length).toBe(1);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'))!;
    expect(await page.evaluateMainWorld<string>(remote.frameId, 'document.querySelector("#r").value')).toBe('far away');
  });

  it('uploads payloads, drags with HTML drag events, scrolls to an edge, and measures the viewport', async () => {
    const upload = await one(selectorNode('#upload'));
    await performOnNode(page, registry, upload.ref, { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('hi') }] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('a.txt');
    const target = await one(selectorNode('#dst'));
    await performOnNode(page, registry, (await one(selectorNode('#src'))).ref, { kind: 'dragTo', target: target.ref }, call());
    expect(await evaluate<string>('document.querySelector("#dst").dataset.dropped')).toBe('yes');
    await performOnNode(page, registry, (await one(selectorNode('#list'))).ref, { kind: 'scrollTo', edge: 'bottom' }, call());
    expect(await evaluate<number>('document.querySelector("#list").scrollTop')).toBeGreaterThan(400);
    const heading = await one(role('heading', 'Orders'));
    const measured = await measureViewportIntersection(page, heading.ref, registry, call());
    expect(measured.intersects).toBe(true);
  });

  it('uploads through a file chooser a button opens, and from paths', async () => {
    const pick = await one(role('button', 'Pick file'));
    await performOnNode(page, registry, pick.ref, { kind: 'setInputFilePayloads', files: [{ name: 'b.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('b') }] }, call());
    expect(await evaluate<string>('document.querySelector("#hidden-upload").files[0].name')).toBe('b.txt');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-')), 'c.txt');
    writeFileSync(file, 'c');
    await performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: [file] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('c.txt');
    await expect(performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: ['/no/such/file'] }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('swipes the page, and reports a frame that is not there', async () => {
    await evaluate('window.scrollTo(0, 0)');
    await performOnNode(page, registry, { id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, call());
    await expect.poll(() => evaluate<number>('window.scrollY')).toBeGreaterThan(0);
    await evaluate('window.scrollTo(0, 0)');
    await expect(find(frameNode('#missing', role('button')))).rejects.toMatchObject({ code: 'FRAME_NOT_FOUND' });
  });

  it('taps at a point', async () => {
    const button = await one(role('button', 'Increment'));
    const rect = button.rect!;
    await performAtPoint(page, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('2');
  });

  it('captures a masked PNG, and refuses a clip outside the page', async () => {
    const blob = await captureScreenshot(page, {}, call());
    expect(blob.type).toBe('image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const full = await captureScreenshot(page, { fullPage: true }, call());
    expect(full.size).toBeGreaterThan(0);
    await expect(captureScreenshot(page, { clip: { x: 99_999, y: 99_999, width: 10, height: 10 } }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The masks are gone once the capture is.
    expect(await evaluate<number>('document.querySelectorAll("*").length')).toBeGreaterThan(0);
    expect(await evaluate<unknown>('typeof globalThis.e2eRemoveMasks')).toBe('undefined');
  });

  it('navigates back and forward', async () => {
    await page.navigate(`${origin}/second`, { timeoutMs: 10_000, waitUntil: 'load' });
    expect(page.url()).toBe(`${origin}/second`);
    await page.back({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/`);
    await page.forward({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/second`);
  });
});

describe('CdpPage regressions on real Chromium', () => {
  /** A tab of its own, on `pathname`, so the shared page's history stays as the tests above left it. */
  async function tab(pathname: string): Promise<CdpPage> {
    const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
    const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
    await opened.navigate(`${origin}${pathname}`, { timeoutMs: 10_000, waitUntil: 'load' });
    return opened;
  }

  async function onlyNode(on: CdpPage, selector: string): Promise<SemanticNode> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const { nodes } = await locate(on, selectorNode(selector), { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) });
    expect(nodes).toHaveLength(1);
    return nodes[0]!;
  }

  async function nodesOn(on: CdpPage, expression: LocatorExpression): Promise<readonly SemanticNode[]> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    return (await locate(on, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
  }

  /** Every message along an error's cause chain. */
  function messages(error: unknown): string[] {
    const out: string[] = [];
    for (let at = error; at instanceof Error; at = at.cause) out.push(at.message);
    return out;
  }

  it('fills sensitive values without key events and respects beforeinput preventDefault', async () => {
    const own = await tab('/refuses-insert');
    try {
      const methods: string[] = [];
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        methods.push(method);
        return send(method, params);
      }) as typeof own.session.send;
      const field = await onlyNode(own, '#f');
      await performOnNode(own, registry, field.ref, { kind: 'fill', value: 's3cret', sensitive: true }, call());
      expect(methods).not.toContain('Input.dispatchKeyEvent');
      expect(methods).toContain('Input.insertText');
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.keys')).toBe(0);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#f").value')).toBe('s3cret');
      const cancelled = await onlyNode(own, '#cancel');
      await performOnNode(own, registry, cancelled.ref, { kind: 'fill', value: 'blue', sensitive: false }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#cancel").value')).toBe('');
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.events')).toEqual(['beforeinput']);
    } finally {
      await own.close();
    }
  });

  it('keeps a sensitive value with quotes and backslashes out of a refused fill and its causes', async () => {
    const own = await tab('/number');
    const secret = 'p"a\\ss\nword';
    try {
      const field = await onlyNode(own, '#n');
      const refused = await performOnNode(own, registry, field.ref, { kind: 'fill', value: secret, sensitive: true }, call()).catch((caught: unknown) => caught);
      expect(refused).toMatchObject({ code: 'NOT_ACTIONABLE' });
      const text = messages(refused).join('\n');
      expect(text).toContain('Cannot type text into input[type=number]');
      for (const form of [secret, JSON.stringify(secret), JSON.stringify(secret).slice(1, -1)]) expect(text).not.toContain(form);
    } finally {
      await own.close();
    }
    // Whatever a failure says, a sensitive fill's error leaves with no cause and neither form of the value.
    const quoted = new Error(`the input does not take ${JSON.stringify(secret)} (raw: ${secret})`, { cause: new Error(secret) });
    const scrubbed = classifyCdpActionError(quoted, { kind: 'fill', value: secret, sensitive: true }, false);
    expect(scrubbed.cause).toBeUndefined();
    expect(scrubbed.message).not.toContain(secret);
    expect(scrubbed.message).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(scrubbed.message).toContain('[redacted]');
  });

  it('withholds a capture when a frame could not be masked, even once that frame went away', async () => {
    const own = await tab('/mask-fails');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(own.frames()).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it('withholds a capture past the viewport during which the viewport scrolled', async () => {
    const own = await tab('/scrolls');
    try {
      await expect(captureScreenshot(own, { fullPage: true }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('the page scrolled') });
    } finally {
      await own.close();
    }
  });

  it('captures past the viewport through a resize that left every secure field under its mask, and withholds one that did not', async () => {
    const held = await tab('/frame-resizes');
    try {
      await expect.poll(() => held.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const full = await captureScreenshot(held, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
      // The frame did narrow under the capture, and is as wide as it was.
      expect(await held.evaluateMainWorld<string>(held.mainFrame, 'document.querySelector("iframe").style.width')).toBe('300px');
    } finally {
      await held.close();
    }
    const moved = await tab('/frame-reflows');
    try {
      await expect.poll(() => moved.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await expect(captureScreenshot(moved, { fullPage: true }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('away from its mask') });
    } finally {
      await moved.close();
    }
  });

  it('captures past the viewport through the single pixel Chromium sizes the view to before it', async () => {
    const own = await tab('/frame-one-pixel');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      // No field is where its mask is in that layout, and none of it is in the picture.
      const full = await captureScreenshot(own, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("iframe").style.width')).toBe('300px');
    } finally {
      await own.close();
    }
  });

  it('withholds a capture of a password field in a closed shadow root the markup declared, and masks one a script attached', async () => {
    const declared = await tab('/declared-closed');
    try {
      await expect(captureScreenshot(declared, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('closed shadow root') });
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
      const observed = await observePage(declared, registry, settings, { pixels: true }, call());
      expect(observed.pixels).toBeUndefined();
    } finally {
      await declared.close();
    }
    const attached = await tab('/attached-closed');
    try {
      const blob = await captureScreenshot(attached, {}, call());
      expect(blob.size).toBeGreaterThan(0);
    } finally {
      await attached.close();
    }
  });

  it('withholds a capture of a declared closed root\'s password field that is drawn only once the masks ended its animation', async () => {
    const own = await tab('/declared-closed-animated');
    try {
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('no mask reaches') });
    } finally {
      await own.close();
    }
  });

  it('withholds a capture of a declared closed root\'s password field in a document that names elements in lower case', async () => {
    const own = await tab('/declared-closed.xhtml');
    try {
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('no mask reaches') });
    } finally {
      await own.close();
    }
  });

  it('forgets the frames inside a frame that loaded another document, with no word that they detached', async () => {
    const own = await tab('/nests');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      // Chromium reports each of them detached. A report that never arrives must not leave its frame behind.
      const emit = own.session.emit.bind(own.session);
      own.session.emit = (event, params) => {
        if (event !== 'Page.frameDetached') emit(event, params);
      };
      await own.evaluateMainWorld<void>(own.mainFrame, `document.querySelector('#outer').src = '/plain'`);
      await expect.poll(() => own.frames().find((frame) => frame.frameId !== own.mainFrame && frame.url === `${origin}/plain`)?.mainWorldId).toBeDefined();
      expect(own.frames()).toHaveLength(2);
      const blob = await captureScreenshot(own, {}, call());
      expect(blob.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('fails a tap as stale when the pointer\'s arrival remounts the button, and taps the new one', async () => {
    const own = await tab('/remounts');
    const taps = (): Promise<number> => own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps');
    try {
      const first = await onlyNode(own, '#b');
      await expect(performOnNode(own, registry, first.ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'NODE_STALE' });
      // Nothing was pressed on whatever took the button's place.
      expect(await taps()).toBe(0);
      await performOnNode(own, registry, (await onlyNode(own, '#b')).ref, { kind: 'tap' }, call());
      expect(await taps()).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('presses nothing on a button that disables itself as the pointer enters', async () => {
    const own = await tab('/disables-on-hover');
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));
      await expect(performOnNode(own, registry, button!.ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'NODE_STALE' });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(0);
      expect(own.mouse.pressed()).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it('still taps a button whose label changes on hover (e.g. Following -> Unfollow)', async () => {
    const own = await tab('/renames-on-hover');
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('drags with HTML drag events inside a frame an ancestor scales', async () => {
    const own = await tab('/scaled-drag');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [source] = await nodesOn(own, frameNode('#f', selectorNode('#src')));
      const [target] = await nodesOn(own, frameNode('#f', selectorNode('#dst')));
      await performOnNode(own, registry, source!.ref, { kind: 'dragTo', target: target!.ref }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#dst').dataset.dropped`)).toBe('yes');
    } finally {
      await own.close();
    }
  });

  it('ends a drag whose drop failed, through the target when the source left the document', async () => {
    const own = await tab('/drag-loses-both');
    try {
      const source = await onlyNode(own, '#src');
      const target = await onlyNode(own, '#dst');
      await expect(performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(1_500))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await expect.poll(() => own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.ended')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('releases a drag once when the reply to its release outlasts the call', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld<void>(own.mainFrame, `globalThis.ups = 0; addEventListener('mouseup', () => { globalThis.ups += 1; }, true)`);
      let releases = 0;
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: { type?: string }) => {
        const reply = send(method, params);
        if (method !== 'Input.dispatchMouseEvent' || params?.type !== 'mouseReleased') return reply;
        releases += 1;
        return reply.then((answer) => new Promise<unknown>((resolve) => setTimeout(() => resolve(answer), 1_200)));
      }) as typeof own.session.send;
      // The call's deadline and its signal both end the gesture while the one release is still unanswered.
      await expect(performAtPoint(own, { x: 20, y: 20 }, { kind: 'dragTo', target: { x: 120, y: 80 } }, call(500))).rejects.toMatchObject({ code: expect.any(String) });
      await expect.poll(() => own.mouse.holds('left'), { timeout: 3_000 }).toBe(false);
      expect(releases).toBe(1);
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.ups')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('sends no move for a drag once its call ended while drag interception was set up', async () => {
    const own = await tab('/plain');
    try {
      const sent: { readonly method: string; readonly params: unknown }[] = [];
      let ended = false;
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: { enabled?: boolean }) => {
        sent.push({ method, params });
        if (method === 'Input.setInterceptDrags' && params?.enabled === true) ended = true;
        return send(method, params);
      }) as typeof own.session.send;
      await own.mouse.downAt(10, 10);
      const over = new Error('the call ended');
      const check = (): void => {
        if (ended) throw over;
      };
      await expect(own.mouse.move(50, 50, { check })).rejects.toBe(over);
      const setup = sent.findIndex(({ method }) => method === 'Input.setInterceptDrags');
      // Interception is taken off again, and nothing else went out: the pointer never left the press.
      expect(sent.slice(setup)).toEqual([
        { method: 'Input.setInterceptDrags', params: { enabled: true } },
        { method: 'Input.setInterceptDrags', params: { enabled: false } },
      ]);
      expect(own.mouse.isAt(10, 10)).toBe(true);
      await own.mouse.up();
    } finally {
      await own.close();
    }
  });

  it('taps inside frames an ancestor scales, in process and out of it', async () => {
    const own = await tab('/scaled-frames');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      for (const frame of ['#near', '#far']) {
        const [button] = await nodesOn(own, frameNode(frame, role('button', 'Deep')));
        await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
        await expect.poll(async () => (await nodesOn(own, frameNode(frame, role('button', 'Clicked')))).length).toBe(1);
      }
    } finally {
      await own.close();
    }
  });

  it('taps the intended button inside a CSS-zoomed iframe', async () => {
    const own = await tab('/zoomed-frame');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [button] = await nodesOn(own, frameNode('#z', role('button', 'Right')));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `[document.querySelector('#z').contentDocument.querySelector('#wrong').dataset.hit ?? '', document.querySelector('#z').contentDocument.querySelector('#right').dataset.hit ?? '']`)).toEqual(['', 'right']);
    } finally {
      await own.close();
    }
  });

  it('carries the files of a browser on another machine in the call, never as paths', async () => {
    const own = await tab('/upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      const methods: string[] = [];
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        methods.push(method);
        return send(method, params);
      }) as typeof own.session.send;
      const file = path.join(directory, 'notes.txt');
      writeFileSync(file, 'carried');
      await performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: [file] }, call(), { remote: true });
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `(async () => { const [file] = document.querySelector('#u').files; return [file.name, file.type, await file.text()]; })()`)).toEqual(['notes.txt', 'text/plain', 'carried']);
      // A path means nothing to a browser that does not share this machine's files.
      expect(methods).not.toContain('DOM.setFileInputFiles');
      await expect(performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: ['/no/such/file'] }, call(), { remote: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it('refuses a file past the remote upload limit by its size, before reading it', async () => {
    const own = await tab('/upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      // Sparse, and past what one read takes: read first, it fails as unreadable, not as too large.
      const file = path.join(directory, 'huge.bin');
      writeFileSync(file, '');
      truncateSync(file, 3 * 1024 ** 3);
      const upload = performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: [file] }, call(), { remote: true });
      await expect(upload).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('larger than the 50 MB') });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it('keeps a queued upload whose budget ran out from starting the next one ahead of the upload still running', async () => {
    const own = await tab('/upload');
    try {
      const events: string[] = [];
      const open = (): Promise<void> => own.evaluateMainWorld<void>(own.mainFrame, 'document.querySelector("#u").click()', [], true);
      const note = (event: string) => async (): Promise<void> => {
        events.push(event);
      };
      // The first control opens its chooser long after the second upload's budget ran out behind it.
      const first = own.withFileChooser(async () => {
        events.push('first clicks');
        setTimeout(() => void open().catch(() => undefined), 500);
      }, note('first uploads'), 5_000);
      const second = own.withFileChooser(note('second clicks'), note('second uploads'), 100).catch((caught: unknown) => caught);
      const third = own.withFileChooser(async () => {
        events.push('third clicks');
        await open();
      }, note('third uploads'), 5_000);
      await Promise.all([first, third]);
      expect(await second).toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(events).toEqual(['first clicks', 'first uploads', 'third clicks', 'third uploads']);
    } finally {
      await own.close();
    }
  });

  it('never hands a chooser to an upload whose click never answered', async () => {
    const own = await tab('/upload');
    try {
      const events: string[] = [];
      const open = (): Promise<void> => own.evaluateMainWorld<void>(own.mainFrame, 'document.querySelector("#u").click()', [], true);
      const dead = own.withFileChooser(() => new Promise<void>(() => undefined), async () => {
        events.push('dead uploads');
      }, 100).catch((caught: unknown) => caught);
      await own.withFileChooser(open, async () => {
        events.push('next uploads');
      }, 3_000);
      expect(await dead).toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(events).toEqual(['next uploads']);
    } finally {
      await own.close();
    }
  });

  it('waits out the whole quiet window for networkidle after leaving an idle document', async () => {
    const own = await tab('/plain');
    try {
      // Long idle before the navigation: the quiet before it must not count toward the new document's.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const started = performance.now();
      await own.navigate(`${origin}/plain?again`, { timeoutMs: 10_000, waitUntil: 'networkidle' });
      expect(performance.now() - started).toBeGreaterThanOrEqual(490);
    } finally {
      await own.close();
    }
  });

  it('types with one delay per character, on and off the key layout', async () => {
    const own = await tab('/typing');
    try {
      const timed = async (text: string): Promise<number> => {
        await own.evaluateMainWorld(own.mainFrame, 'document.querySelector("#t").value = ""; document.querySelector("#t").focus()');
        const started = performance.now();
        await own.keyboard.type(text, { delay: 100 });
        return performance.now() - started;
      };
      const ascii = await timed('abcd');
      const other = await timed('éüßø');
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#t").value')).toBe('éüßø');
      for (const elapsed of [ascii, other]) {
        expect(elapsed).toBeGreaterThanOrEqual(390);
        expect(elapsed).toBeLessThan(700);
      }
    } finally {
      await own.close();
    }
  });

  it('masks a password field the page hides from its own DOM queries', async () => {
    const own = await tab('/hostile-query');
    try {
      const blob = await captureScreenshot(own, {}, call());
      const base64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
      // Decoded by the browser: the field's centre, scaled to the image.
      const pixel = await own.evaluateIsolated<number[]>(own.mainFrame, `async (base64) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const scale = bitmap.width / innerWidth;
        return [...context.getImageData(Math.round(100 * scale), Math.round(50 * scale), 1, 1).data];
      }`, [base64]);
      expect(pixel).toEqual([0, 0, 0, 255]);
    } finally {
      await own.close();
    }
  });

  it('captures the whole of a page with a zoomed root', async () => {
    const own = await tab('/zoomed');
    try {
      const full = await captureScreenshot(own, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('keeps a button held in one tab out of another tab\'s pointer, and releases it in its own', async () => {
    const held = new HeldInput();
    const open = async (): Promise<{ readonly tab: CdpPage; readonly sent: { type: string; buttons?: number }[] }> => {
      const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
      const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 }, held });
      const sent: { type: string; buttons?: number }[] = [];
      const send = opened.session.send.bind(opened.session) as (method: string, params?: unknown) => Promise<unknown>;
      opened.session.send = ((method: string, params?: { type: string; buttons?: number }) => {
        if (method === 'Input.dispatchMouseEvent' && params !== undefined) sent.push(params);
        return send(method, params);
      }) as typeof opened.session.send;
      return { tab: opened, sent };
    };
    const a = await open();
    const b = await open();
    try {
      await a.tab.mouse.down();
      await b.tab.mouse.up();
      await b.tab.mouse.move(10, 10);
      expect(b.sent.find((event) => event.type === 'mouseMoved')?.buttons).toBe(0);
      expect(a.tab.mouse.holds('left')).toBe(true);
      await held.release();
      expect(a.sent.at(-1)).toMatchObject({ type: 'mouseReleased', buttons: 0 });
      expect(a.tab.mouse.holds('left')).toBe(false);
    } finally {
      await a.tab.close();
      await b.tab.close();
    }
  });

  it('types into the frame that holds focus, not a sibling that still names an active element', async () => {
    const own = await tab('/two-frames');
    const value = (frame: string): Promise<string> => own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#${frame}').contentDocument.querySelector('#f').value`);
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const [field] = await nodesOn(own, frameNode('#b', selectorNode('#f')));
      await performOnNode(own, registry, field!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#a').contentDocument.hasFocus()`)).toBe(false);
      await typeText(own, { text: 'new', replace: true }, call());
      expect(await value('b')).toBe('new');
      expect(await value('a')).toBe('alpha');
    } finally {
      await own.close();
    }
  });

  it('never reads an inline script as the text of a body with no height', async () => {
    const own = await tab('/script-text');
    const text = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false } } });
    try {
      expect(await nodesOn(own, text('Shown text'))).not.toHaveLength(0);
      expect(await nodesOn(own, text('HYDRATION_TOKEN'))).toHaveLength(0);
    } finally {
      await own.close();
    }
  });

  it('supports Playwright selector engines and pseudo-classes (text=, role=, :has-text, :text, :visible, :nth-match)', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <button id="save">Save <span class="tag">draft</span></button>
          <button id="save-disabled">Save disabled</button>
          <button id="cancel">Cancel</button>
          <button id="hidden" style="display:none">Hidden</button>
          <button id="img-btn"><img alt="Open"></button>
          <p id="p1">Hello <em>World</em></p>
          <p id="p2">hello world again</p>
          <div id="outer"><span id="in">needle</span></div>
          <fieldset id="fs"><legend>Shipping</legend><input></fieldset>
          <details id="det"><summary>More</summary></details>
          <select id="sel"><option>Large</option></select>
        \``,
      );
      expect((await nodesOn(own, selectorNode('text=Cancel'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="Cancel"]'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="cancel"]'))).map((n) => n.name)).toEqual([]);
      expect((await nodesOn(own, selectorNode('role=button[name="cancel" i]'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="Open"]'))).map((n) => n.name)).toEqual(['Open']);
      expect((await nodesOn(own, selectorNode('role=group[name="Shipping"]'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('role=group'))).length).toBe(2);
      expect((await nodesOn(own, selectorNode('role=option'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('button:has-text("Cancel")'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('button:text("Cancel")'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('button:visible'))).map((n) => n.name)).toEqual(['Save draft', 'Save disabled', 'Cancel', 'Open']);
      expect((await nodesOn(own, selectorNode('button:not(:visible)'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':nth-match(button:visible, 3)'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('#save:has(:text("draft"))'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('#outer:has(span:has-text("needle"))'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('#outer >> > span'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':text-matches("needle")'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':text-is("Hello")'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('text="Hello"'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('p >> text=again'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('p >> text=World'))).length).toBe(2);
    } finally {
      await own.close();
    }
  });

  it('hover throws NODE_STALE when parent hover shifts the target out from under the pointer and succeeds on retry, and allows disabled targets', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <style>
            #row { display: flex; justify-content: flex-end; width: 240px; }
            #reveal { display: none; width: 120px; height: 40px; }
            #row:hover #reveal { display: inline-block; }
            #target { width: 80px; height: 40px; }
          </style>
          <div id="row">
            <button id="target">Target</button>
            <button id="reveal">Reveal</button>
          </div>
          <button id="off" disabled style="width:80px;height:40px">Disabled</button>
        \``,
      );
      const reg = new CdpRefRegistry();
      const targetRef = (await locate(own, selectorNode('#target'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const before = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#target').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      await expect(performOnNode(own, reg, targetRef, { kind: 'hover' }, call())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
      // The first move revealed #reveal under the original point, pushing #target left.
      expect(await own.evaluateMainWorld(own.mainFrame, `document.elementFromPoint(${before.x}, ${before.y})?.id`)).toBe('reveal');
      // On retry while the row is hovered, hover moves to the shifted box and lands on #target.
      await performOnNode(own, reg, targetRef, { kind: 'hover' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#target').matches(':hover')`)).toBe(true);

      const disabledRef = (await locate(own, selectorNode('#off'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, disabledRef, { kind: 'hover' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#off').matches(':hover')`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('retries pre-mutation detachment as NODE_STALE and keeps post-mutation detachment as ACTION_MAY_HAVE_COMMITTED', async () => {
    const own = await tab('/plain');
    try {
      const detachBefore = async (selector: string, triggerOp: string, action: Parameters<typeof performOnNode>[3], isNodeOp = false): Promise<void> => {
        await own.evaluateMainWorld(
          own.mainFrame,
          `document.body.innerHTML = \`
            <input id="txt" type="text">
            <select id="sel"><option value="a">Alpha</option><option value="b">Beta</option></select>
            <input id="file" type="file">
          \``,
        );
        const reg = new CdpRefRegistry();
        const ref = (await locate(own, selectorNode(selector), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
        const origRegistry = own.callRegistryOp.bind(own);
        const origNode = own.callNodeOp.bind(own);
        let detached = false;
        if (isNodeOp) {
          own.callNodeOp = (async (frameId, objectId, opName, args, dispatch) => {
            if (!detached && opName === triggerOp) {
              detached = true;
              await own.evaluateMainWorld(own.mainFrame, `document.querySelector(${JSON.stringify(selector)}).remove()`);
            }
            return origNode(frameId, objectId, opName, args, dispatch);
          }) as typeof own.callNodeOp;
        } else {
          own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
            if (!detached && opName === triggerOp) {
              detached = true;
              await own.evaluateMainWorld(own.mainFrame, `document.querySelector(${JSON.stringify(selector)}).remove()`);
            }
            return origRegistry(frameId, registryId, opName, args, dispatch);
          }) as typeof own.callRegistryOp;
        }
        try {
          await expect(performOnNode(own, reg, ref, action, call())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
        } finally {
          own.callRegistryOp = origRegistry;
          own.callNodeOp = origNode;
        }
      };

      await detachBefore('#txt', 'focus', { kind: 'press', key: 'Enter' });
      await detachBefore('#txt', 'focus', { kind: 'focus' });
      await detachBefore('#txt', 'blur', { kind: 'blur' });
      await detachBefore('#txt', 'fillValue', { kind: 'fill', value: 'hello', sensitive: false });
      await detachBefore('#sel', 'selectOption', { kind: 'selectOption', value: 'Beta' });
      await detachBefore('#file', 'setFiles', { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }] }, true);

      // Post-mutation detachment (focus listener removes the field after focus ran) must remain ACTION_MAY_HAVE_COMMITTED.
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<input id="vanish" type="text">';
         document.querySelector('#vanish').addEventListener('focus', (e) => e.target.remove(), { once: true });`,
      );
      const reg = new CdpRefRegistry();
      const vanishRef = (await locate(own, selectorNode('#vanish'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, vanishRef, { kind: 'fill', value: 'hello', sensitive: false }, call())).rejects.toMatchObject({
        code: 'ACTION_MAY_HAVE_COMMITTED',
        retryable: false,
      });
    } finally {
      await own.close();
    }
  });

  it('keeps filtered placeholder roots outside the candidate ID budget so consecutive reads never collide', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <button id="b1" onclick="this.dataset.hit='b1'">One</button>
          <button id="b2" onclick="this.dataset.hit='b2'">Two</button>
          <a id="l1" href="#1" onclick="event.preventDefault(); this.dataset.hit='l1'">Link 1</a>
          <a id="l2" href="#2" onclick="event.preventDefault(); this.dataset.hit='l2'">Link 2</a>
        \``,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const signal = new AbortController().signal;
      const deadline = Date.now() + 5_000;
      const first = await walkFrames(
        { page: own, registry: reg, settings, mode: 'all', selectors: [], filter: { kind: 'role', role: 'button' }, enterFrames: false, deadline, signal },
        own.mainFrame,
        [],
        2,
      );
      const firstButtons = (first.tree.children ?? []).map((node) => node.ref);
      expect(firstButtons.map((ref) => ref.id)).toEqual(['n1', 'n2']);
      for (const ref of firstButtons) reg.storeLocated(ref.id, first.homes.get(ref.id)!);

      const second = await walkFrames(
        { page: own, registry: reg, settings, mode: 'all', selectors: [], filter: { kind: 'role', role: 'link' }, enterFrames: false, deadline, signal },
        own.mainFrame,
        [],
        2,
      );
      const secondLinks = (second.tree.children ?? []).map((node) => node.ref);
      expect(secondLinks.map((ref) => ref.id)).toEqual(['n3', 'n4']);

      await performOnNode(own, reg, firstButtons[1]!, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#b2').dataset.hit ?? '', document.querySelector('#l1').dataset.hit ?? '']`)).toEqual(['b2', '']);
    } finally {
      await own.close();
    }
  });

  it('waits for a newly mounted ancestor scale animation to commit and settle before scrollIntoView completes', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `const style = document.createElement('style');
        style.textContent = \`
          @keyframes fade { 0% { opacity: 0.2; } 100% { opacity: 1; } }
          .enter { width: 100px; transform: scale(0.5); }
          .fade { animation: fade 10s linear; width: 100px; }
        \`;
        document.head.append(style);
        document.body.innerHTML = '<div id="host" class="enter"><button id="target" style="width:100px;height:40px">Go</button></div>';`,
      );
      // Hold the ancestor in a pending running animation across three rAFs so the pending window deterministically spans stableBox's two-frame check.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          const host = document.querySelector('#host');
          const origGetAnimations = host.getAnimations.bind(host);
          const origRaf = window.requestAnimationFrame.bind(window);
          let pendingFrames = 3;
          let active = true;
          const pendingAnim = { playState: 'running', pending: true, timeline: document.timeline };
          host.getAnimations = () => (active ? [pendingAnim] : origGetAnimations());
          window.requestAnimationFrame = (cb) => origRaf((ts) => {
            if (active && pendingFrames > 0) {
              pendingFrames -= 1;
              if (pendingFrames === 0) {
                active = false;
                host.style.transform = 'scale(1)';
                window.requestAnimationFrame = origRaf;
              }
            }
            cb(ts);
          });
        })()`,
      );
      const target = await onlyNode(own, '#target');
      await performOnNode(own, registry, target.ref, { kind: 'scrollIntoView' }, call(2_000));
      const width = await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#target').getBoundingClientRect().width`);
      expect(width).toBeCloseTo(100, 1);

      // A running animation that does not change geometry settles as soon as the compositor commits it.
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div class="fade"><button id="fade-target" style="width:100px;height:40px">Fade</button></div>';`,
      );
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('.fade').getAnimations().some((a) => a.playState === 'running')`)).toBe(true);
      const fadeTarget = await onlyNode(own, '#fade-target');
      const started = performance.now();
      await performOnNode(own, registry, fadeTarget.ref, { kind: 'scrollIntoView' }, call(2_000));
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await own.close();
    }
  });

  it('does not stall scrollIntoView or tap on an inactive scroll-driven animation timeline', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <style>
            @keyframes grow { from { transform: scale(0.95); } to { transform: scale(1); } }
            #scroller { width: 200px; height: 200px; overflow: auto; }
            #item { animation: grow auto linear; animation-timeline: scroll(nearest); }
          </style>
          <div id="scroller"><div id="item"><button id="btn" onclick="globalThis.tapped = true">Click</button></div></div>
        \`;
        globalThis.tapped = false;`,
      );
      const state = await own.evaluateMainWorld<{ playState: string; pending: boolean; currentTime: unknown }>(
        own.mainFrame,
        `(() => { const [a] = document.querySelector('#item').getAnimations(); return { playState: a.playState, pending: a.pending, currentTime: a.timeline?.currentTime ?? null }; })()`,
      );
      expect(state).toEqual({ playState: 'running', pending: true, currentTime: null });
      const button = await onlyNode(own, '#btn');
      await performOnNode(own, registry, button.ref, { kind: 'scrollIntoView' }, call(2_000));
      await performOnNode(own, registry, button.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, 'globalThis.tapped')).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('taps and hovers shadow-DOM controls with slotted light-DOM text while still rejecting shadow overlays', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<x-btn id="open">Save open</x-btn><x-btn id="closed">Save closed</x-btn><x-blk id="blocked">Blocked</x-blk>';
          window.hits = [];
          const attach = (el, mode, blocked) => {
            const root = el.attachShadow({ mode });
            root.innerHTML = blocked
              ? '<div style="position:relative;display:inline-block"><button style="padding:10px"><slot></slot></button><div class="cover" style="position:absolute;inset:0"></div></div>'
              : '<button style="padding:10px"><slot></slot></button>';
            root.querySelector('button').addEventListener('click', () => window.hits.push(el.id));
          };
          attach(document.querySelector('#open'), 'open', false);
          attach(document.querySelector('#closed'), 'closed', false);
          attach(document.querySelector('#blocked'), 'open', true);
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const byButtonName = (name: string) => ({
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'button', exact: true }, name: { kind: 'string' as const, value: name, exact: true } },
      });
      const findRef = async (name: string) =>
        (await locate(own, byButtonName(name), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;

      const openRef = await findRef('Save open');
      const closedRef = await findRef('Save closed');
      const blockedRef = await findRef('Blocked');
      await performOnNode(own, reg, openRef, { kind: 'hover' }, call());
      await performOnNode(own, reg, openRef, { kind: 'tap' }, call());
      await performOnNode(own, reg, closedRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'window.hits')).toEqual(['open', 'closed']);
      await expect(performOnNode(own, reg, blockedRef, { kind: 'tap' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (div) would receive the click'),
      });

      // A display:contents shadow host with a bare <slot> and direct light-DOM text must not bounce out to its wrapper.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="wrap" style="padding:20px"><x-a id="bare" style="display:contents">Click me</x-a></div>';
          window.bareHits = 0;
          const bare = document.querySelector('#bare');
          bare.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
          bare.addEventListener('click', () => { window.bareHits += 1; });
        })()`,
      );
      const bareRef = (await locate(own, selectorNode('#bare'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, bareRef, { kind: 'hover' }, call());
      await performOnNode(own, reg, bareRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'window.bareHits')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('clears text fields via Input.insertText without firing Delete key events and keeps contenteditable blocks editable', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<input id="draft" value="hello"><div id="ce" contenteditable="true"><p>First</p><p>Second <b>bold</b></p></div>';
          window.keys = [];
          document.addEventListener('keydown', (e) => {
            window.keys.push(e.key);
            if (e.key === 'Delete') e.preventDefault();
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#draft'), { kind: 'fill', value: '', sensitive: false }, call());
      const ceRef = await findRef('#ce');
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#draft').value, document.querySelector('#ce').innerHTML, window.keys]`)).toEqual(['', '<p><br></p>', []]);
      await own.keyboard.type('New');
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ce').innerHTML`)).toBe('<p>New</p>');
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: '', sensitive: false }, call());
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: 'Again', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ce').innerHTML`)).toBe('<p>Again</p>');

      // Synthetic beforeinput populates targetRanges so contenteditable handlers can veto deleting protected ranges.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="protected" contenteditable="true">Keep me</div>';
          window.seenRanges = 0;
          document.querySelector('#protected').addEventListener('beforeinput', (e) => {
            window.seenRanges = e.getTargetRanges().length;
            if (window.seenRanges > 0) e.preventDefault();
          });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#protected'), { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[window.seenRanges, document.querySelector('#protected').textContent]`)).toEqual([1, 'Keep me']);

      // Clearing succeeds when an input handler restores a prefix/fallback, fails with clear-specific NOT_ACTIONABLE when beforeinput
      // makes the field read-only or collapses the caret, and bypasses <form> named-property shadowing.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML =
            '<form name="execCommand"><input id="shadowed-exec" value="abc"></form>'
            + '<input id="prefix" value="$100">'
            + '<input id="lock-ro" value="locked">'
            + '<input id="collapse" value="stay">'
            + '<form id="ce-form" contenteditable="true">hello</form><input form="ce-form" name="getElementsByTagName"><input form="ce-form" name="firstElementChild"><input form="ce-form" name="contains">';
          document.querySelector('#prefix').addEventListener('input', (e) => { if (e.target.value === '') e.target.value = '$'; });
          document.querySelector('#lock-ro').addEventListener('beforeinput', (e) => { e.target.readOnly = true; });
          document.querySelector('#collapse').addEventListener('beforeinput', (e) => { e.target.setSelectionRange(0, 0); });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#shadowed-exec'), { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#shadowed-exec').value`)).toBe('');
      await performOnNode(own, reg, await findRef('#prefix'), { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#prefix').value`)).toBe('$');
      await performOnNode(own, reg, await findRef('#ce-form'), { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ce-form').textContent`)).toBe('');
      await expect(performOnNode(own, reg, await findRef('#lock-ro'), { kind: 'fill', value: '', sensitive: false }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('read-only'),
      });
      await expect(performOnNode(own, reg, await findRef('#collapse'), { kind: 'fill', value: '', sensitive: false }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('selection changed'),
      });

      // Narrowing a contenteditable selection inside beforeinput without canceling must also be rejected before deleting.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="narrow" contenteditable="true">abc def</div>';
          document.querySelector('#narrow').addEventListener('beforeinput', () => {
            const text = document.querySelector('#narrow').firstChild;
            const r = document.createRange();
            r.setStart(text, 0);
            r.setEnd(text, 3);
            const sel = document.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
          });
        })()`,
      );
      await expect(performOnNode(own, reg, await findRef('#narrow'), { kind: 'fill', value: '', sensitive: false }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('selection changed'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#narrow').textContent`)).toBe('abc def');
    } finally {
      await own.close();
    }
  });

  it('completes HTML5 dragTo when the drop target sits across vertical or horizontal scroll boundaries', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <div id="v-card" draggable="true" style="width:140px;height:60px">Card V</div>
            <div id="v-done" style="margin-top:150vh;width:240px;height:140px">Waiting</div>
            <div id="board" style="display:flex;overflow-x:auto;width:300px;margin-top:40px">
              <div style="min-width:280px"><div id="h-card" draggable="true" style="width:120px;height:60px">Card H</div></div>
              <div style="min-width:500px"></div>
              <div id="h-done" style="min-width:240px;height:120px">Waiting H</div>
            </div>\`;
          const wire = (srcId, dstId, payload) => {
            const src = document.querySelector(srcId);
            const dst = document.querySelector(dstId);
            src.ondragstart = (e) => e.dataTransfer.setData('text/plain', payload);
            dst.ondragover = (e) => e.preventDefault();
            dst.ondrop = (e) => { e.preventDefault(); dst.textContent = e.dataTransfer.getData('text/plain'); };
          };
          wire('#v-card', '#v-done', 'dropped-v');
          wire('#h-card', '#h-done', 'dropped-h');
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#v-card'), { kind: 'dragTo', target: await findRef('#v-done') }, call());
      await performOnNode(own, reg, await findRef('#h-card'), { kind: 'dragTo', target: await findRef('#h-done') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#v-done').textContent, document.querySelector('#h-done').textContent]`)).toEqual(['dropped-v', 'dropped-h']);

      // Axis-locking horizontal pointer drag to a partially clipped target must lock horizontally, not diagonally.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="rail" style="display:flex;overflow-x:auto;width:300px"><div id="p-src" style="min-width:100px;height:60px">Src</div><div style="min-width:150px"></div><div id="p-dst" style="min-width:120px;height:60px">Dst</div></div>';
          window.axis = null;
          let down = null;
          document.querySelector('#p-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.axis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.axis = dx >= dy ? 'x' : 'y';
          });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#p-src'), { kind: 'dragTo', target: await findRef('#p-dst') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.axis`)).toBe('x');

      // Cross-frame vertical pointer drag must preserve the vertical axis rather than nudging horizontally.
      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<div id="cf-src" style="width:100px;height:60px">Src</div><div style="height:200px"></div><iframe id="cf-frame" style="width:200px;height:120px;border:0" srcdoc="<div id=cf-dst style=&quot;width:100px;height:60px&quot;>Dst</div>"></iframe>';
          window.cfAxis = null;
          let down = null;
          document.querySelector('#cf-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.cfAxis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.cfAxis = dx >= dy ? 'x' : 'y';
          });
          const frame = document.querySelector('#cf-frame');
          if (frame.contentDocument?.querySelector('#cf-dst')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const cfSrc = (await locate(own, selectorNode('#cf-src'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const cfDst = (await locate(own, frameNode('#cf-frame', selectorNode('#cf-dst')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, cfSrc, { kind: 'dragTo', target: cfDst }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.cfAxis`)).toBe('y');

      // A visible display:contents drop target directly below the source must preserve the vertical axis.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="dc-src" style="position:fixed;left:8px;top:8px;width:100px;height:40px">Src</div><div id="dc-dst" style="display:contents"><div style="position:fixed;left:8px;top:248px;width:100px;height:40px">Dst</div></div>';
          window.dcAxis = null;
          let down = null;
          document.querySelector('#dc-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.dcAxis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.dcAxis = dx >= dy ? 'x' : 'y';
          });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#dc-src'), { kind: 'dragTo', target: await findRef('#dc-dst') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.dcAxis`)).toBe('y');

      // Same-frame iframe HTML5 drag where the destination sits below the top-level viewport must start dragging before scrolling.
      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<iframe id="sf-frame" style="width:300px;height:1400px;border:0" srcdoc="<div id=s draggable=true style=&quot;width:120px;height:50px&quot;>Src</div><div style=&quot;height:1000px&quot;></div><div id=d style=&quot;width:180px;height:80px&quot;>Wait</div><script>s.ondragstart=(e)=>e.dataTransfer.setData(&quot;text/plain&quot;,&quot;dropped-iframe&quot;);d.ondragover=(e)=>e.preventDefault();d.ondrop=(e)=>{e.preventDefault();d.textContent=e.dataTransfer.getData(&quot;text/plain&quot;);};</script>"></iframe>';
          const frame = document.querySelector('#sf-frame');
          if (frame.contentDocument?.querySelector('#d')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const sfSrc = (await locate(own, frameNode('#sf-frame', selectorNode('#s')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const sfDst = (await locate(own, frameNode('#sf-frame', selectorNode('#d')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, sfSrc, { kind: 'dragTo', target: sfDst }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#sf-frame').contentDocument.querySelector('#d').textContent`)).toBe('dropped-iframe');
    } finally {
      await own.close();
    }
  });

  it('scrollTo waits for hidden containers, retains the container across row unmount, and settles at mandatory snap points', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <div style="height:2000px"></div>
            <div id="hidden-pane" style="display:none;height:200px;overflow-y:auto"><div style="height:900px"></div></div>
            <div id="virt" style="height:200px;overflow-y:auto"><p id="row" style="height:40px;margin:0">Row</p><div style="height:900px"></div></div>
            <div id="snap" style="width:300px;overflow-x:auto;display:flex;scroll-snap-type:x mandatory">
              <div style="min-width:300px;height:60px;scroll-snap-align:start">A</div>
              <div style="min-width:300px;height:60px;scroll-snap-align:start">B</div>
              <div style="min-width:300px;height:60px;scroll-snap-align:start">C</div>
              <div style="min-width:100px;height:60px">Tail</div>
            </div>\`;
          setTimeout(() => { document.querySelector('#hidden-pane').style.display = 'block'; }, 120);
          let batches = 0;
          const virt = document.querySelector('#virt');
          virt.addEventListener('scroll', () => {
            if (batches < 2 && virt.scrollTop + virt.clientHeight >= virt.scrollHeight - 1) {
              batches += 1;
              document.querySelector('#row')?.remove();
              virt.insertAdjacentHTML('beforeend', '<div style="height:400px"></div>');
            }
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#hidden-pane'), { kind: 'scrollTo', edge: 'bottom' }, call());
      await performOnNode(own, reg, await findRef('#row'), { kind: 'scrollTo', edge: 'bottom' }, call());
      await performOnNode(own, reg, await findRef('#snap'), { kind: 'scrollTo', edge: 'right' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[
        window.scrollY,
        document.querySelector('#hidden-pane').scrollTop,
        document.querySelector('#virt').scrollTop === document.querySelector('#virt').scrollHeight - document.querySelector('#virt').clientHeight,
        document.querySelector('#snap').scrollLeft >= 600,
      ]`)).toEqual([0, 700, true, true]);

      // scrollTo on a display:contents shadow host with no light-DOM children must treat its visible shadow child as visible.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="sh-pane" style="height:150px;overflow-y:auto"><x-pane id="sh-host" style="display:contents"></x-pane><div style="height:700px"></div></div>';
          document.querySelector('#sh-host').attachShadow({ mode: 'open' }).innerHTML = '<div style="height:40px">Shadow item</div>';
        })()`,
      );
      await performOnNode(own, reg, await findRef('#sh-host'), { kind: 'scrollTo', edge: 'bottom' }, call(2_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#sh-pane').scrollTop`)).toBeGreaterThan(500);
    } finally {
      await own.close();
    }
  });

  it('auto-scrolls and taps display:contents controls with boxed children, offscreen text, or mixed visible text and offscreen children', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <main id="m1" style="height:100px;overflow:auto"><section style="height:1200px"></section><button id="exp" style="display:contents" onclick="this.dataset.hit='yes'"><span style="width:0;height:0;display:inline-block"></span><span style="display:block;height:32px">Export</span></button></main>
          <main id="m2" style="height:100px;overflow:auto"><button id="mix" style="display:contents" onclick="this.dataset.hit='mix'">Visible text<span style="display:block;margin-top:900px;height:32px">Far</span></button></main>
          <main id="m3" style="height:100px;overflow:auto"><section style="height:1200px"></section><button id="txt" style="display:contents" onclick="this.dataset.hit='txt'">Text only</button></main>
          <main id="m4" style="height:100px;overflow:auto;zoom:2"><section style="height:600px"></section><button id="ztxt" style="display:contents" onclick="this.dataset.hit='ztxt'">Zoomed text</button></main>
          <main id="m5" style="height:100px;overflow:hidden;transform:scale(2);transform-origin:top left"><section style="height:600px"></section><button id="stxt" style="display:contents" onclick="this.dataset.hit='stxt'">Scaled hidden</button><section style="height:600px"></section></main>\``,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#exp'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#mix'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#txt'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#ztxt'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#stxt'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#exp').dataset.hit, document.querySelector('#mix').dataset.hit, document.querySelector('#m2').scrollTop, document.querySelector('#txt').dataset.hit, document.querySelector('#ztxt').dataset.hit, document.querySelector('#stxt').dataset.hit]`)).toEqual(['yes', 'mix', 0, 'txt', 'ztxt', 'stxt']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div style="height:535px"></div><button id="sticky-btn" style="display:contents" onclick="this.dataset.hit=\\'sticky\\'">Behind footer</button><div style="height:1000px"></div><footer style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#ccc">Footer</footer>'`,
      );
      await performOnNode(own, reg, await findRef('#sticky-btn'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#sticky-btn').dataset.hit`)).toBe('sticky');

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<main style="height:100px;overflow:auto"><button id="zero-overflow" style="display:contents" onclick="this.dataset.hit=\\'zero\\'"><span style="display:block;width:0;height:0;white-space:nowrap">Click</span><span style="display:block;margin-top:900px;height:32px">Far</span></button></main><main style="height:100px;overflow:auto"><button id="contents-overflow" style="display:contents" onclick="this.dataset.hit=\\'co\\'"><span style="display:contents;overflow:hidden">Click</span><span style="display:block;margin-top:900px;height:32px">Far</span></button></main>'`,
      );
      await performOnNode(own, reg, await findRef('#zero-overflow'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#contents-overflow'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#zero-overflow').dataset.hit, document.querySelector('#contents-overflow').dataset.hit]`)).toEqual(['zero', 'co']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<main style="height:100px;overflow:auto"><div id="slot-host"></div></main>';
          const root = document.querySelector('#slot-host').attachShadow({ mode: 'open' });
          root.innerHTML = '<button id="slot-fb" style="display:contents" onclick="window.slotFbHit=true"><slot>Fallback</slot><span style="display:block;margin-top:900px;height:32px">Far</span></button>';
          window.slotFbHit = false;
        })()`,
      );
      await performOnNode(own, reg, await findRef('#slot-fb'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `window.slotFbHit`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('refuses direct form actions on CSS interactivity:inert controls', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<main style="interactivity:inert"><select id="sel"><option>US</option><option>EU</option></select><input id="dt" type="date" value="2026-04-01"></main>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, await findRef('#sel'), { kind: 'selectOption', value: 'EU' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('inert'),
      });
      await expect(performOnNode(own, reg, await findRef('#dt'), { kind: 'fill', value: '2026-05-01', sensitive: false }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('inert'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#sel').value, document.querySelector('#dt').value]`)).toEqual(['US', '2026-04-01']);
    } finally {
      await own.close();
    }
  });

  it('reports invalid nth= and visible= selector values without calling them unknown engines', async () => {
    const own = await tab('/plain');
    try {
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const run = (selector: string) => locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      await expect(run('li >> nth=1.5')).rejects.toMatchObject({ code: 'INVALID_LOCATOR', message: expect.stringContaining('"nth=" takes an integer index') });
      await expect(run('li >> visible=yes')).rejects.toMatchObject({ code: 'INVALID_LOCATOR', message: expect.stringContaining('"visible=" takes "true" or "false"') });
    } finally {
      await own.close();
    }
  });

  it('scrolls and inspects forms whose inputs shadow DOM properties', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<form id="sf" aria-label="Shadowed" style="height:60px;overflow-y:auto"><button type="button" id="go" onclick="this.dataset.hit=\\'ok\\'">Go</button><div style="height:300px"></div></form><button id="after">After form</button>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const byBtn = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'button', exact: true }, name: { kind: 'string' as const, value: 'Go', exact: true } },
      };
      const byForm = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'form', exact: true } },
      };
      const formRef = (await locate(own, byForm, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const btnRef = (await locate(own, byBtn, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      // Inputs exclusive to node-ops (checkVisibility, getAnimations) work end-to-end through performOnNode even before @e2e-dev/dom guards merge.
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          const form = document.querySelector('#sf');
          for (const name of ['checkVisibility', 'getAnimations']) {
            const input = document.createElement('input');
            input.name = name;
            form.prepend(input);
          }
        })()`,
      );
      await performOnNode(own, reg, formRef, { kind: 'scrollTo', edge: 'bottom' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#sf').scrollTop`)).toBeGreaterThan(100);
      await performOnNode(own, reg, formRef, { kind: 'tap' }, call());
      await performOnNode(own, reg, btnRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#go').dataset.hit`)).toBe('ok');

      // Exercise all 11 shadowed DOM properties directly against node-ops (findScrollContainer, scrollToEdge, checkVisible, stableBox, scrollIntoViewIfNeeded).
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          const form = document.querySelector('#sf');
          form.scrollTop = 0;
          for (const name of ['getAttribute', 'hasAttribute', 'getBoundingClientRect', 'parentElement', 'shadowRoot', 'assignedSlot', 'textContent', 'ownerDocument', 'nextElementSibling']) {
            const input = document.createElement('input');
            input.name = name;
            form.prepend(input);
          }
        })()`,
      );
      const formEntry = reg.lookup(formRef)!;
      const group = 'shadowed-form-ops';
      try {
        const formObj = await own.resolveRegistryId(formEntry.frameId, formEntry.registryId, group);
        expect(await own.callNodeOp(formEntry.frameId, formObj, 'checkVisible', [])).toEqual({ ok: true });
        expect((await own.callNodeOp(formEntry.frameId, formObj, 'stableBox', [])).box).not.toBeNull();
        expect(await own.callNodeOp(formEntry.frameId, formObj, 'scrollIntoViewIfNeeded', [])).toBe(true);
        const containerObj = await own.callNodeOpForObject(formEntry.frameId, formObj, 'findScrollContainer', group, ['bottom', false]);
        expect(containerObj).not.toBeNull();
        const jumped = await own.callNodeOp(formEntry.frameId, containerObj!, 'scrollToEdge', ['bottom']);
        expect(jumped.state).toBe('moved');
        expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#sf').scrollTop`)).toBeGreaterThan(100);
      } finally {
        own.releaseGroup(formEntry.frameId, group);
      }
    } finally {
      await own.close();
    }
  });

  it('checks a Tailwind .sr-only checkbox inside its wrapping label on whole-pixel coordinates', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<style>body{margin:16px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}</style><label><input id="nl" type="checkbox" class="sr-only"> Newsletter</label>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const ref = (await locate(own, selectorNode('#nl'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, ref, { kind: 'check' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#nl').checked`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('rejects chained microtask focus redirection during sensitive fill and preserves complex contenteditable clears', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <input id="ed" type="password">
            <input id="modal-code" type="text">
            <div id="nested" contenteditable="true"><blockquote><p>Quoted</p></blockquote></div>
            <div id="multi" contenteditable="true"><p></p><p>two</p></div>
            <div id="tbl" contenteditable="true"><table><tr><td>cell</td></tr></table></div>
            <div id="deco" contenteditable="true"><p>old</p></div>
            <div id="veto" contenteditable="true" style="min-height:20px"><p><!--marker--></p></div>
            <input id="digits" value="123">
            <div id="stop-prop" contenteditable="true"><p>Stopped</p></div>
            <div id="shadow-host"></div>
            <div id="unmount" contenteditable="true"><p>Gone</p></div>
            <div id="transfer" contenteditable="true"><p>Old</p></div>
            <input id="title" type="text">\`;
          document.querySelector('#ed').addEventListener('focus', async () => {
            await Promise.resolve();
            queueMicrotask(() => document.querySelector('#modal-code').focus());
          });
          document.querySelector('#deco').addEventListener('input', () => {
            document.querySelector('#deco').innerHTML = '<div contenteditable="false" data-decoration></div>';
          });
          document.querySelector('#veto').addEventListener('beforeinput', (e) => e.preventDefault());
          document.querySelector('#digits').addEventListener('beforeinput', (e) => {
            if (e.inputType === 'insertText' && !/^[0-9]$/.test(e.data ?? '')) e.preventDefault();
          });
          document.addEventListener('beforeinput', (e) => {
            if (e.target === document.querySelector('#stop-prop')) e.stopPropagation();
          }, true);
          const sr = document.querySelector('#shadow-host').attachShadow({ mode: 'open' });
          sr.innerHTML = '<div id="shadow-ed" contenteditable="true"><p>Shadow</p></div>';
          document.querySelector('#unmount').addEventListener('input', (e) => e.currentTarget.remove());
          document.querySelector('#transfer').addEventListener('input', () => {
            document.querySelector('#title').focus();
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, await findRef('#ed'), { kind: 'fill', value: 'Secret', sensitive: true }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#ed').value, document.querySelector('#modal-code').value]`)).toEqual(['', '']);

      await performOnNode(own, reg, await findRef('#nested'), { kind: 'clear' }, call());
      await own.keyboard.type('New');
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#nested').innerHTML`)).toBe('<blockquote><p>New</p></blockquote>');

      const multiRef = await findRef('#multi');
      await performOnNode(own, reg, multiRef, { kind: 'clear' }, call());
      await performOnNode(own, reg, multiRef, { kind: 'fill', value: 'Fresh', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#multi').textContent`)).toBe('Fresh');

      const tblRef = await findRef('#tbl');
      await performOnNode(own, reg, tblRef, { kind: 'clear' }, call());
      await performOnNode(own, reg, tblRef, { kind: 'fill', value: 'AfterTable', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#tbl').textContent`)).toBe('AfterTable');

      await performOnNode(own, reg, await findRef('#deco'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#deco').innerHTML`)).toBe('<div contenteditable="false" data-decoration=""></div>');

      await performOnNode(own, reg, await findRef('#veto'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#veto').innerHTML`)).toBe('<p><!--marker--></p>');

      await performOnNode(own, reg, await findRef('#digits'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#digits').value`)).toBe('');

      const stopRef = await findRef('#stop-prop');
      await performOnNode(own, reg, stopRef, { kind: 'clear' }, call());
      await performOnNode(own, reg, stopRef, { kind: 'fill', value: 'Resumed', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#stop-prop').textContent`)).toBe('Resumed');

      const shadowRef = await findRef('#shadow-ed');
      await performOnNode(own, reg, shadowRef, { kind: 'clear' }, call());
      await performOnNode(own, reg, shadowRef, { kind: 'fill', value: 'InShadow', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#shadow-host').shadowRoot.querySelector('#shadow-ed').textContent`)).toBe('InShadow');

      await performOnNode(own, reg, await findRef('#unmount'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#unmount') === null`)).toBe(true);

      await performOnNode(own, reg, await findRef('#transfer'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.activeElement?.id`)).toBe('title');
    } finally {
      await own.close();
    }
  });

  it('refuses direct form mutations inside hidden, zero-size, inert, or modal-blocked iframes', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<iframe id="f" style="visibility:hidden;width:200px;height:100px" srcdoc="<select id=s><option>Private</option><option>Team</option></select><input id=t value=Ada>"></iframe><dialog id="m"><button>OK</button></dialog>';
          const frame = document.querySelector('#f');
          if (frame.contentDocument?.querySelector('#s')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findInFrame = async (selector: string) =>
        (await locate(own, frameNode('#f', selectorNode(selector)), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, await findInFrame('#s'), { kind: 'selectOption', value: 'Team' }, call(800))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'Grace', sensitive: false }, call(800))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#f').style.visibility = 'visible'; document.querySelector('#m').showModal();`);
      await expect(performOnNode(own, reg, await findInFrame('#s'), { kind: 'selectOption', value: 'Team' }, call(800))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('inert') });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#m').close(); Object.assign(document.querySelector('#f').style, { width: '0px', height: '0px' });`);
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'Grace', sensitive: false }, call(800))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `(() => { const d = document.querySelector('#f').contentDocument; return [d.querySelector('#s').value, d.querySelector('#t').value]; })()`)).toEqual(['Private', 'Ada']);
    } finally {
      await own.close();
    }
  });
});
