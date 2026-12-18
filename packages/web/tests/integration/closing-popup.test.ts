/** A `check()` or `uncheck()` whose change closes its own popup tab, through the public `launch(web())` API. */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web, type BrowserName } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><button onclick="window.open('/popup', '_blank')">Open</button><button onclick="window.open('/covered', '_blank')">Open covered</button><button onclick="window.open('/disabled', '_blank')">Open disabled</button><button onclick="window.open('/pointer', '_blank')">Open pointer</button>`,
  '/pointer': `<!doctype html><style>body{margin:0}button{display:block;width:100px;height:40px}</style><button onclick="window.close()">Close</button><button onmousedown="window.close()">Close on press</button>`,
  '/cleanup': `<!doctype html><script>
    const active = new Set();
    window.changeListeners = () => active.size;
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    window.addEventListener = function(type, listener, options) {
      if (type === 'change') active.add(listener);
      return origAdd(type, listener, options);
    };
    window.removeEventListener = function(type, listener, options) {
      if (type === 'change') active.delete(listener);
      return origRemove(type, listener, options);
    };
  </script><label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => this.remove(), 50)">Detaches</label>`,
  // The box shows a cover once the pointer reaches it, so the click waits for the cover to go. Playwright's click
  // lands on the cover, which it blocks and retries, its log already naming the click as performed. The tab then
  // closes on its own while the click waits.
  '/covered': `<!doctype html><label><input type="checkbox" onmouseover="document.getElementById('cover').style.display = 'block'">Covered</label><div id="cover" style="display:none;position:fixed;inset:0"></div><script>setTimeout(() => window.close(), 1000)</script>`,
  // The box stays disabled, so the click waits for it to be enabled and never goes out. The tab then closes on its
  // own.
  '/disabled': `<!doctype html><label><input type="checkbox" disabled>Disabled</label><script>setTimeout(() => window.close(), 1000)</script>`,
  '/popup': `<!doctype html><label><input type="checkbox" onchange="window.close()">Done</label><label><input type="checkbox" onchange="window.close()"><span>Span done</span></label><label><input type="checkbox" onchange="window.close()"><span role="switch" aria-checked="false">Switch done</span></label><label><input type="checkbox" checked onchange="window.close()">Keep open</label><label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label><label><input type="checkbox" onclick="event.preventDefault(); window.close()">Refuse now</label><label><input type="checkbox" onchange="this.checked = false; window.close()">Revert</label><label><input type="checkbox" onmousedown="window.close()">Close on press</label><label><input type="checkbox" class="window-revert">Revert on window</label><label><input type="checkbox" onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">Revert later on window</label><label><input type="checkbox" checked onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">Restore later on window</label><label><input type="checkbox" onclick="this.dispatchEvent(new Event('change', { bubbles: true })); event.preventDefault(); window.close()">Send own change</label><label><input type="checkbox" onchange="if (this.dataset.again) return; this.dataset.again = 'yes'; this.checked = false; this.click()" onclick="if (this.dataset.again) window.addEventListener('change', () => { this.checked = false; window.close(); }, { once: true })">Click again</label><label><input type="checkbox" onmouseover="if (this.dataset.hovered) return; this.dataset.hovered = 'yes'; this.click(); this.checked = false" onclick="if (event.isTrusted) { event.preventDefault(); window.close(); }">Click on hover</label><input id="behind" type="checkbox"><label for="behind" onclick="event.preventDefault(); behind.click(); behind.checked = false; window.close()">Accept behind</label><div id="host"></div><script>window.addEventListener('change', (event) => { if (event.target.classList.contains('window-revert')) { event.target.checked = false; window.close(); } }); document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label><input type="checkbox" onchange="window.close()">Shadow done</label>';</script>`,
};

/** What a check whose click never went out fails with, as a partial error. */
interface Failure {
  readonly code?: string;
  readonly message?: unknown;
}

/**
 * The browsers a popup opens in, Firefox and WebKit where Playwright's builds
 * are installed, with how each fails a check whose click never went out
 * before its popup tab closed. Chromium runs on the engine's own protocol
 * client, which reports what the click waited for. Firefox and WebKit run on
 * Playwright, whose log names a click a cover blocks as performed, so there
 * it fails as a click that changed nothing.
 */
const BROWSERS: readonly { readonly name: BrowserName; readonly installed: boolean; readonly covered: Failure; readonly disabled: Failure; readonly reportsClose: boolean }[] = [
  {
    name: 'chromium',
    installed: true,
    covered: { code: 'APP_NOT_OPEN', message: expect.stringMatching(/waited to take the action: another element \(div#cover\) would receive the click/) },
    disabled: { code: 'APP_NOT_OPEN', message: expect.stringMatching(/waited to take the action: (it is|the control its label names is) disabled/) },
    reportsClose: true,
  },
  {
    name: 'firefox',
    installed: existsSync(firefox.executablePath()),
    covered: { code: 'ACTION_FAILED' },
    disabled: { message: expect.stringMatching(/element is not enabled/) },
    // FIXME: Playwright's Firefox drops the answer the page sends as its change closes it, so a check that closes its
    // popup fails there.
    reportsClose: false,
  },
  {
    name: 'webkit',
    installed: existsSync(webkit.executablePath()),
    covered: { code: 'ACTION_FAILED' },
    disabled: { message: expect.stringMatching(/element is not enabled/) },
    reportsClose: true,
  },
];

describe.each(BROWSERS)('a popup tab a checkbox closes, in $name', ({ name, installed, covered, disabled, reportsClose }) => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    if (installed) prepared = prepare(web({ browser: name }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(!installed || !reportsClose)('treats a check or an uncheck whose change closes its own popup tab as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const change of [(popup: typeof session.screen) => popup.getByRole('checkbox', 'Done').check(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Keep open').uncheck(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Shadow done').check(), (popup: typeof session.screen) => popup.getByText('Done').check(), (popup: typeof session.screen) => popup.getByText('Span done').check(), (popup: typeof session.screen) => popup.getByText('Keep open').uncheck()]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(change(popup)).resolves.toBeUndefined();
    }
  });

  it.skipIf(!installed)('fails a check on a switch inside a label when the label box closes its popup tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('switch', 'Switch done').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.skipIf(!installed)('treats a mouse click at a point that closes its own popup tab, on the click or on the press, as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const point of [{ x: 50, y: 20 }, { x: 50, y: 60 }]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open pointer').click());
      await expect(popup.tapAt(point), `${point.y}`).resolves.toBeUndefined();
    }
  });

  it.skipIf(!installed || name === 'chromium')('removes change listeners immediately when check fails before change fires', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/cleanup');
    await expect(session.screen.getByRole('checkbox', 'Detaches').check({ timeout: 5_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(session.screen.evaluate(() => (window as unknown as { changeListeners: () => number }).changeListeners())).resolves.toBe(0);
  });

  it.skipIf(!installed)('fails a check through a label that cancels its click, clicks the box from script, sets it back, and closes its popup tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByText('Accept behind').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.skipIf(!installed)('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'Refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.skipIf(!installed)('fails a check whose box refuses the click, closes its popup tab on mousedown, or is set back as its change closes the tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const box of ['Refuse now', 'Revert', 'Close on press', 'Revert on window']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', box).check(), box).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it.skipIf(!installed)('fails a check or an uncheck whose click handler adds a window change listener that sets it back and closes its popup tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const checked = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(checked.getByRole('checkbox', 'Revert later on window').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    const unchecked = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(unchecked.getByRole('checkbox', 'Restore later on window').uncheck()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.skipIf(!installed)('fails a check whose click handler sends its own change and cancels the click, whose change sets off a second click that adds a window change listener setting it back, or whose hover clicks it from script before the click it cancels, as its popup tab closes', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const box of ['Send own change', 'Click again', 'Click on hover']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', box).check(), box).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it.skipIf(!installed)('fails a check whose click a cover blocks while its popup tab closes on its own', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open covered').click());
    await expect(popup.getByRole('checkbox', 'Covered').check()).rejects.toMatchObject(covered);
  });

  it.skipIf(!installed)('fails a check of a box or its label text with the reason its click never went out when the box stays disabled until its popup tab closes on its own', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const box of [(popup: typeof session.screen) => popup.getByRole('checkbox', 'Disabled'), (popup: typeof session.screen) => popup.getByText('Disabled')]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open disabled').click());
      await expect(box(popup).check()).rejects.toMatchObject(disabled);
    }
  });
});

describe('a popup tab a checkbox in an out-of-process frame closes', () => {
  // The popup and its frame are on two sites, so a browser that isolates sites runs the frame in another process,
  // whose session can go before the popup's.
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    const pages: Readonly<Record<string, string>> = {
      '/opener': `<!doctype html><button onclick="window.open('/framed', '_blank')">Open framed</button>`,
      '/framed': `<!doctype html><iframe src="http://localhost:${port}/box"></iframe>`,
      '/box': '<!doctype html><label><input type="checkbox" onchange="top.close()">Framed done</label>',
    };
    response.writeHead(200, { 'content-type': 'text/html' });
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

  it('treats a check whose change closes the popup tab from the frame as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (let run = 0; run < 5; run += 1) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open framed').click());
      await expect(popup.frameLocator('iframe').getByRole('checkbox', 'Framed done').check(), `run ${run}`).resolves.toBeUndefined();
    }
  }, 60_000);
});

describe('a browser that goes away while a check waits for its box', () => {
  let chrome: RemoteChrome;
  const server = createServer((request, response) => {
    // The box's click asks for the browser to go, as a crash or a dropped connection takes it.
    if (request.url === '/gone') void closeRemoteChrome(chrome);
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><label><input type="checkbox" onclick="event.preventDefault(); fetch('/gone')">Gone</label>`);
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome();
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint } }), { app: { url: `http://127.0.0.1:${address.port}` } });
  }, 60_000);

  afterAll(async () => {
    await prepared?.dispose();
    if (chrome !== undefined) await closeRemoteChrome(chrome);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fails a check with the error of the lost browser, not as a box that did not change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    // The browser can go while the click is sent or while the box is read next: either error says the tab closed.
    await expect(session.screen.getByRole('checkbox', 'Gone').check()).rejects.toMatchObject({
      message: expect.stringContaining('the tab closed'),
    });
  }, 60_000);
});

describe.each(BROWSERS.filter(({ name }) => name !== 'chromium'))('a $name browser that goes away while a check waits for its box', ({ name, installed }) => {
  // The directory the browser's processes run from, wherever Playwright installed the browser. WebKit's launch script
  // runs it from the directory with links resolved.
  const directory = path.dirname((name === 'firefox' ? firefox : webkit).executablePath());
  const homes = existsSync(directory) ? [directory, realpathSync(directory)] : [directory];
  let killed = 0;
  const server = createServer((request, response) => {
    // The box's click asks for the browser to go, as a crash takes it: the processes of the browser under this test's
    // own process are killed.
    if (request.url === '/gone') {
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command=']).toString().split('\n').map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row)).filter((row) => row !== null);
      const ours = new Set([process.pid]);
      for (let grown = true; grown;) {
        grown = false;
        for (const [, pid, parent] of rows) {
          if (ours.has(Number(parent)) && !ours.has(Number(pid))) {
            ours.add(Number(pid));
            grown = true;
          }
        }
      }
      for (const [, pid, , command] of rows) {
        if (ours.has(Number(pid)) && homes.some((home) => command?.startsWith(home) === true)) {
          process.kill(Number(pid), 'SIGKILL');
          killed += 1;
        }
      }
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><label><input type="checkbox" onclick="event.preventDefault(); fetch('/gone')">Gone</label>`);
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    if (installed) prepared = prepare(web({ browser: name }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    await prepared?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // The browser's processes are found with `ps`, which Windows does not have.
  it.skipIf(!installed || process.platform === 'win32')('fails a check with the error of the lost browser, not as a box that did not change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    // The browser can go while the click is sent or while the box is read next: either call fails as Playwright's.
    await expect(session.screen.getByRole('checkbox', 'Gone').check()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Target page, context or browser has been closed'),
    });
    expect(killed).toBeGreaterThan(0);
  }, 60_000);
});
