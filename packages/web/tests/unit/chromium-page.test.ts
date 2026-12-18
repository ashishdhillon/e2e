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
    await performOnNode(page, registry, { id: 'root', revision: '' }, { kind: 'swipe', direction: 'down' }, call());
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

  it('refuses sensitive fills when focus moves synchronously, via microtask, or when password type changes', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-sync" type="password" aria-label="Sync"><input id="pw-micro" type="password" aria-label="Micro"><input id="pw-type" type="password" aria-label="Mutate"><input id="plain" type="text">';
        const plain = document.getElementById('plain');
        document.getElementById('pw-sync').addEventListener('focus', () => plain.focus());
        document.getElementById('pw-micro').addEventListener('focus', () => queueMicrotask(() => plain.focus()));
        document.getElementById('pw-type').addEventListener('focus', (event) => { event.target.type = 'text'; });
      })()`);
      for (const id of ['#pw-sync', '#pw-micro', '#pw-type']) {
        const [field] = await nodesOn(own, { kind: 'custom', type: 'selector', value: id });
        await expect(
          performOnNode(own, registry, field!.ref, { kind: 'fill', value: 'top-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      }
      expect(
        await own.evaluateMainWorld<string[]>(
          own.mainFrame,
          `['#plain', '#pw-sync', '#pw-micro', '#pw-type'].map((s) => document.querySelector(s).value)`,
        ),
      ).toEqual(['', '', '', '']);
    } finally {
      await own.close();
    }
  });

  it('cleans up the sensitive fill guard when the password input removes itself on input and blocks async cross-frame redirects', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-remove" type="password"><input id="next" type="text"><iframe id="child" srcdoc="<input id=pw-frame type=password>"></iframe>';
        document.getElementById('pw-remove').addEventListener('input', (event) => { event.target.remove(); });
      })()`);
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [pwRemove] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-remove' });
      await performOnNode(own, registry, pwRemove!.ref, { kind: 'fill', value: 'secret-1', sensitive: true }, call());
      const [next] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#next' });
      await performOnNode(own, registry, next!.ref, { kind: 'fill', value: 'hello', sensitive: false }, call());
      await own.keyboard.type('world', {});
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('next').value`)).toBe('helloworld');

      // Async cross-frame focus hijack right before Input.insertText (after prepareSensitiveFill settled).
      await own.evaluateMainWorld(own.mainFrame, `document.getElementById('next').value = ''`);
      const [pwFrame] = await nodesOn(own, frameNode('#child', { kind: 'custom', type: 'selector', value: '#pw-frame' }));
      const origInsert = own.keyboard.insertText.bind(own.keyboard);
      own.keyboard.insertText = (async (text: string) => {
        await own.evaluateMainWorld(own.mainFrame, `document.getElementById('next').focus()`);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      try {
        await expect(
          performOnNode(own, registry, pwFrame!.ref, { kind: 'fill', value: 'secret-2', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      } finally {
        own.keyboard.insertText = origInsert;
      }
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('next').value`)).toBe('');
    } finally {
      await own.close();
    }
  });

  it('blocks sensitive fills redirected into a dynamically attached iframe or an outer nested closed shadow root', async () => {
    const own = await tab('/plain');
    try {
      const origInsert = own.keyboard.insertText.bind(own.keyboard);
      // 1. Dynamically created iframe attached and focused right before Input.insertText (after fillValue & postForeign).
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-dyn" type="password">';
        window.__attachLateFrame = () => {
          const frame = document.createElement('iframe');
          frame.id = 'late-frame';
          document.body.appendChild(frame);
          const decoy = frame.contentDocument.createElement('input');
          decoy.id = 'decoy';
          frame.contentDocument.body.appendChild(decoy);
          decoy.focus();
        };
      })()`);
      const [pwDyn] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-dyn' });
      own.keyboard.insertText = (async (text: string) => {
        await own.evaluateMainWorld(own.mainFrame, `window.__attachLateFrame()`);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      try {
        await expect(
          performOnNode(own, registry, pwDyn!.ref, { kind: 'fill', value: 'dyn-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      } finally {
        own.keyboard.insertText = origInsert;
      }
      expect(
        await own.evaluateMainWorld<string>(
          own.mainFrame,
          `document.getElementById('late-frame')?.contentDocument?.getElementById('decoy')?.value ?? ''`,
        ),
      ).toBe('');

      // 2. Nested closed shadow roots: allow filling the inner password input, block a focus shift to an outer-root decoy right before Input.insertText.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<div id="outer-host"></div>';
        const outerHost = document.getElementById('outer-host');
        const outerRoot = outerHost.attachShadow({ mode: 'closed' });
        const outerDecoy = document.createElement('input');
        outerDecoy.id = 'outer-decoy';
        const innerHost = document.createElement('div');
        const innerRoot = innerHost.attachShadow({ mode: 'closed' });
        const pwOk = document.createElement('input');
        pwOk.type = 'password';
        pwOk.setAttribute('aria-label', 'Nested Ok');
        const pwHijack = document.createElement('input');
        pwHijack.type = 'password';
        pwHijack.setAttribute('aria-label', 'Nested Hijack');
        innerRoot.append(pwOk, pwHijack);
        outerRoot.append(outerDecoy, innerHost);
        window.__nestedTest = { pwOk, pwHijack, outerDecoy };
      })()`);
      const [pwOk] = await nodesOn(own, role('textbox', 'Nested Ok'));
      await performOnNode(own, registry, pwOk!.ref, { kind: 'fill', value: 'inner-secret', sensitive: true }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `window.__nestedTest.pwOk.value`)).toBe('inner-secret');

      const [pwHijack] = await nodesOn(own, role('textbox', 'Nested Hijack'));
      own.keyboard.insertText = (async (text: string) => {
        await own.evaluateMainWorld(own.mainFrame, `window.__nestedTest.outerDecoy.focus()`);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      try {
        await expect(
          performOnNode(own, registry, pwHijack!.ref, { kind: 'fill', value: 'leaked-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      } finally {
        own.keyboard.insertText = origInsert;
      }
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `window.__nestedTest.outerDecoy.value`)).toBe('');
    } finally {
      await own.close();
    }
  });

  it('blocks sensitive fills across beforeinput callbacks, post-locate type flips, and failed foreign-frame guards', async () => {
    const own = await tab('/plain');
    try {
      // 1. Target's own beforeinput listener moves focus or flips type (with and without stopPropagation), and a page input listener must never observe leaked plaintext.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        window.__leakedInput = [];
        document.body.innerHTML = [
          '<input id="plain" type="text">',
          '<input id="pw-bi-focus" type="password">',
          '<input id="pw-bi-focus-stop" type="password">',
          '<input id="pw-bi-type" type="password">',
          '<input id="pw-bi-type-stop" type="password">',
        ].join('');
        const plain = document.getElementById('plain');
        document.getElementById('pw-bi-focus').addEventListener('beforeinput', () => { plain.focus(); });
        document.getElementById('pw-bi-focus-stop').addEventListener('beforeinput', (e) => { e.stopPropagation(); plain.focus(); });
        document.getElementById('pw-bi-type').addEventListener('beforeinput', (e) => { e.target.type = 'text'; });
        document.getElementById('pw-bi-type-stop').addEventListener('beforeinput', (e) => { e.stopPropagation(); e.target.type = 'text'; });
        document.getElementById('pw-bi-type-stop').addEventListener('input', (e) => { window.__leakedInput.push(e.target.value); });
      })()`);
      for (const id of ['#pw-bi-focus', '#pw-bi-focus-stop', '#pw-bi-type', '#pw-bi-type-stop']) {
        const [field] = await nodesOn(own, { kind: 'custom', type: 'selector', value: id });
        await expect(
          performOnNode(own, registry, field!.ref, { kind: 'fill', value: 'bi-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      }
      expect(
        await own.evaluateMainWorld<string[]>(
          own.mainFrame,
          `['#plain', '#pw-bi-focus', '#pw-bi-focus-stop', '#pw-bi-type', '#pw-bi-type-stop'].map((s) => document.querySelector(s).value)`,
        ),
      ).toEqual(['', '', '', '', '']);
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `window.__leakedInput`)).toEqual([]);

      // 1b. Late window bubble beforeinput redirect must still be canceled, while a synthetic untrusted input after legitimate focus advance must not roll back the fill.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-win-bub" type="password"><input id="decoy-bub" type="text"><input id="pw-synth-in" type="password"><input id="next-synth" type="text">';
        window.__winBubHandler = (e) => {
          if (e.target && e.target.id === 'pw-win-bub') document.getElementById('decoy-bub').focus();
        };
        window.addEventListener('beforeinput', window.__winBubHandler);
        document.getElementById('pw-synth-in').addEventListener('input', () => {
          const next = document.getElementById('next-synth');
          next.focus();
          next.dispatchEvent(new Event('input', { bubbles: true }));
        });
      })()`);
      const [pwWinBub] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-win-bub' });
      await expect(
        performOnNode(own, registry, pwWinBub!.ref, { kind: 'fill', value: 'win-bub-secret', sensitive: true }, call()),
      ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('decoy-bub').value`)).toBe('');
      await own.evaluateMainWorld(own.mainFrame, `window.removeEventListener('beforeinput', window.__winBubHandler)`);

      const [pwSynthIn] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-synth-in' });
      await performOnNode(own, registry, pwSynthIn!.ref, { kind: 'fill', value: 'synth-ok', sensitive: true }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('pw-synth-in').value`)).toBe('synth-ok');

      // 2. Password input (direct and via <label>) flipped to text or date (setValue path) after locate/authorization, plus a <textarea> nested inside a password <label> and a focus microtask removing the field.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = [
          '<input id="pw-to-text" type="password">',
          '<input id="pw-to-date" type="password">',
          '<label id="pw-lbl" for="pw-labeled">Password<textarea id="ta-in-label"></textarea></label>',
          '<input id="pw-labeled" type="password">',
          '<input id="pw-micro-detach" type="password">',
        ].join('');
        document.getElementById('pw-micro-detach').addEventListener('focus', (e) => {
          queueMicrotask(() => e.target.remove());
        });
      })()`);
      const [pwToText] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-to-text' });
      const [pwToDate] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-to-date' });
      const [pwLabel] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-lbl' });
      const [taInLabel] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#ta-in-label' });
      const [pwMicroDetach] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-micro-detach' });
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.getElementById('pw-to-text').type = 'text';
        document.getElementById('pw-to-date').type = 'date';
        document.getElementById('pw-labeled').type = 'text';
      })()`);
      await expect(
        performOnNode(own, registry, pwToText!.ref, { kind: 'fill', value: 'post-auth-secret', sensitive: true }, call()),
      ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('changed type') });
      await expect(
        performOnNode(own, registry, pwToDate!.ref, { kind: 'fill', value: '2026-01-02', sensitive: true }, call()),
      ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('changed type') });
      await expect(
        performOnNode(own, registry, pwLabel!.ref, { kind: 'fill', value: 'label-secret', sensitive: true }, call()),
      ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('changed type') });
      await expect(
        performOnNode(own, registry, pwMicroDetach!.ref, { kind: 'fill', value: 'detach-secret', sensitive: true }, call()),
      ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('detached') });
      // A <textarea> inside a password <label> is not retargeted by followLabel() and must still accept a generic secret fill.
      await performOnNode(own, registry, taInLabel!.ref, { kind: 'fill', value: 'generic-secret', sensitive: true }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('ta-in-label').value`)).toBe('generic-secret');
      expect(
        await own.evaluateMainWorld<string[]>(
          own.mainFrame,
          `['#pw-to-text', '#pw-to-date', '#pw-labeled'].map((s) => document.querySelector(s).value)`,
        ),
      ).toEqual(['', '', '']);

      // 3. Arm one foreign frame, fail setup on a second foreign frame, and verify ordinary fill still works inside the armed foreign frame.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-live" type="password"><iframe id="first-other" srcdoc="<input id=armed-in type=text>"></iframe><iframe id="second-other" srcdoc="<input id=fail-in type=text>"></iframe>';
      })()`);
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const foreignFrames = own.frames().filter((frame) => frame.frameId !== own.mainFrame);
      const failingFrame = foreignFrames[1]!;
      const [pwLive] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-live' });
      const insertTextCalls: string[] = [];
      const origInsert = own.keyboard.insertText.bind(own.keyboard);
      own.keyboard.insertText = (async (text: string) => {
        insertTextCalls.push(text);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      const origArmBlock = own.armSensitiveBlock.bind(own);
      own.armSensitiveBlock = (async (frameId: string, token: number, timeoutMs: number, signal: AbortSignal) => {
        if (frameId === failingFrame.frameId) throw new Error('simulated live frame guard failure');
        return origArmBlock(frameId, token, timeoutMs, signal);
      }) as typeof own.armSensitiveBlock;
      try {
        await expect(
          performOnNode(own, registry, pwLive!.ref, { kind: 'fill', value: 'never-sent', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
        expect(insertTextCalls).toEqual([]);
      } finally {
        own.keyboard.insertText = origInsert;
        own.armSensitiveBlock = origArmBlock;
      }
      // Subsequent plain fill inside the previously armed foreign frame must work cleanly (no stranded blocker).
      const [armedIn] = await nodesOn(own, frameNode('#first-other', { kind: 'custom', type: 'selector', value: '#armed-in' }));
      await performOnNode(own, registry, armedIn!.ref, { kind: 'fill', value: 'recovered', sensitive: false }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('first-other').contentDocument.getElementById('armed-in').value`)).toBe('recovered');

      // 4. An iframe appended by a password field's input listener must not stay armed in block mode after the sensitive fill completes.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="pw-spawn" type="password">';
        document.getElementById('pw-spawn').addEventListener('input', () => {
          if (document.getElementById('spawned-frame')) return;
          const frame = document.createElement('iframe');
          frame.id = 'spawned-frame';
          frame.srcdoc = '<input id="spawned-in" type="text">';
          document.body.appendChild(frame);
        });
      })()`);
      const [pwSpawn] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-spawn' });
      await performOnNode(own, registry, pwSpawn!.ref, { kind: 'fill', value: 'spawn-secret', sensitive: true }, call());
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [spawnedIn] = await nodesOn(own, frameNode('#spawned-frame', { kind: 'custom', type: 'selector', value: '#spawned-in' }));
      await performOnNode(own, registry, spawnedIn!.ref, { kind: 'fill', value: 'after-spawn', sensitive: false }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('spawned-frame').contentDocument.getElementById('spawned-in').value`)).toBe('after-spawn');
    } finally {
      await own.close();
    }
  });

  it('isolates sensitive fill guards from page capture listeners, main-world tampering, sandboxed/lazy iframes, and concurrent fills', async () => {
    const own = await tab('/plain');
    try {
      const origInsert = own.keyboard.insertText.bind(own.keyboard);
      // 1. Page-level capture beforeinput listener registered BEFORE fill cannot pre-empt the isolated-world guard or read e.data on a hijack.
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        window.__leakedBeforeInput = [];
        window.__guardSymbolVisible = false;
        window.addEventListener('beforeinput', (e) => {
          if (e.target && e.target.id === 'decoy-cap') {
            window.__leakedBeforeInput.push(e.data);
            e.stopImmediatePropagation();
          }
        }, { capture: true });
        document.body.innerHTML = [
          '<input id="pw-cap" type="password">',
          '<input id="decoy-cap" type="text">',
          '<input id="plain-conc" type="text">',
          '<iframe id="sb" sandbox="allow-same-origin" srcdoc="<input id=sb-in type=text>"></iframe>',
          '<div style="height:4000px"></div>',
          '<iframe id="lazy" loading="lazy" src="http://127.0.0.1:1/never"></iframe>',
        ].join('');
      })()`);
      await expect.poll(() => own.frames().some((frame) => frame.url === 'about:srcdoc')).toBe(true);

      // 1a. Capture-listener pre-emption + no window[Symbol.for('e2e.sensitiveFillGuard')] exposure.
      const [pwCap] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#pw-cap' });
      own.keyboard.insertText = (async (text: string) => {
        await own.evaluateMainWorld(own.mainFrame, `(() => {
          window.__guardSymbolVisible = Reflect.get(window, '__e2eSensitiveGuard') !== undefined;
          document.getElementById('decoy-cap').focus();
        })()`);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      try {
        await expect(
          performOnNode(own, registry, pwCap!.ref, { kind: 'fill', value: 'cap-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      } finally {
        own.keyboard.insertText = origInsert;
      }
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `window.__leakedBeforeInput`)).toEqual([]);
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `window.__guardSymbolVisible`)).toBe(false);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('decoy-cap').value`)).toBe('');

      // 2. Sandboxed iframe without allow-scripts still gets blocked in the isolated world.
      own.keyboard.insertText = (async (text: string) => {
        await own.evaluateMainWorld(own.mainFrame, `document.getElementById('sb').contentDocument.getElementById('sb-in').focus()`);
        return origInsert(text);
      }) as typeof own.keyboard.insertText;
      try {
        await expect(
          performOnNode(own, registry, pwCap!.ref, { kind: 'fill', value: 'sb-secret', sensitive: true }, call()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      } finally {
        own.keyboard.insertText = origInsert;
      }
      expect(
        await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('sb').contentDocument.getElementById('sb-in').value`),
      ).toBe('');

      // 3. Lazy iframe does not stall sensitive fills, and concurrent sensitive + plain fills serialize cleanly.
      const [plainConc] = await nodesOn(own, { kind: 'custom', type: 'selector', value: '#plain-conc' });
      const started = Date.now();
      await Promise.all([
        performOnNode(own, registry, pwCap!.ref, { kind: 'fill', value: 'conc-secret', sensitive: true }, call()),
        performOnNode(own, registry, plainConc!.ref, { kind: 'fill', value: 'plain-val', sensitive: false }, call()),
      ]);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('pw-cap').value`)).toBe('conc-secret');
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.getElementById('plain-conc').value`)).toBe('plain-val');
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
});
