/** A `check()` or `uncheck()` whose change closes its own popup tab, through the public `launch(web())` API. */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web } from '../../src/index.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><button onclick="window.open('/popup', '_blank')">Open</button><button onclick="window.open('/covered', '_blank')">Open covered</button><button onclick="window.open('/disabled', '_blank')">Open disabled</button>`,
  // The box shows a cover once the pointer reaches it, so Playwright's click lands on the cover, which it blocks and
  // retries, its log already naming the click as performed. The tab then closes on its own while the click retries.
  '/covered': `<!doctype html><label><input type="checkbox" onmouseover="document.getElementById('cover').style.display = 'block'">Covered</label><div id="cover" style="display:none;position:fixed;inset:0"></div><script>setTimeout(() => window.close(), 1000)</script>`,
  // The box stays disabled, so Playwright waits for it to be enabled and never sends the click. The tab then closes
  // on its own.
  '/disabled': `<!doctype html><label><input type="checkbox" disabled>Disabled</label><script>setTimeout(() => window.close(), 1000)</script>`,
  '/popup': `<!doctype html><label><input type="checkbox" onchange="window.close()">Done</label><label><input type="checkbox" onchange="window.close()"><span>Span done</span></label><label><input type="checkbox" onchange="window.close()"><span role="switch" aria-checked="false">Switch done</span></label><label><input type="checkbox" checked onchange="window.close()">Keep open</label><label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label><label><input type="checkbox" onclick="event.preventDefault(); window.close()">Refuse now</label><label><input type="checkbox" onchange="this.checked = false; window.close()">Revert</label><label><input type="checkbox" onmousedown="window.close()">Close on press</label><label><input type="checkbox" class="window-revert">Revert on window</label><label><input type="checkbox" onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">Revert later on window</label><label><input type="checkbox" checked onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">Restore later on window</label><label><input type="checkbox" onclick="this.dispatchEvent(new Event('change', { bubbles: true })); event.preventDefault(); window.close()">Send own change</label><label><input type="checkbox" onchange="if (this.dataset.again) return; this.dataset.again = 'yes'; this.checked = false; this.click()" onclick="if (this.dataset.again) window.addEventListener('change', () => { this.checked = false; window.close(); }, { once: true })">Click again</label><div id="host"></div><script>window.addEventListener('change', (event) => { if (event.target.classList.contains('window-revert')) { event.target.checked = false; window.close(); } }); document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label><input type="checkbox" onchange="window.close()">Shadow done</label>';</script>`,
};

describe('a popup tab a checkbox closes', () => {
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
    prepared = prepare(web(), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check or an uncheck whose change closes its own popup tab as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const change of [(popup: typeof session.screen) => popup.getByRole('checkbox', 'Done').check(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Keep open').uncheck(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Shadow done').check(), (popup: typeof session.screen) => popup.getByText('Done').check(), (popup: typeof session.screen) => popup.getByText('Span done').check(), (popup: typeof session.screen) => popup.getByRole('switch', 'Switch done').check(), (popup: typeof session.screen) => popup.getByText('Keep open').uncheck()]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(change(popup)).resolves.toBeUndefined();
    }
  });

  it('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'Refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a check whose box refuses the click, closes its popup tab on mousedown, or is set back as its change closes the tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const name of ['Refuse now', 'Revert', 'Close on press', 'Revert on window']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it('fails a check or an uncheck whose click handler adds a window change listener that sets it back and closes its popup tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const checked = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(checked.getByRole('checkbox', 'Revert later on window').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    const unchecked = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(unchecked.getByRole('checkbox', 'Restore later on window').uncheck()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a check whose click handler sends its own change and cancels the click, or whose change sets off a second click that adds a window change listener setting it back, as its popup tab closes', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const name of ['Send own change', 'Click again']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check(), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it('fails a check whose click a cover blocks while its popup tab closes on its own', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open covered').click());
    await expect(popup.getByRole('checkbox', 'Covered').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a check with the reason its click never went out when its box stays disabled until its popup tab closes on its own', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open disabled').click());
    await expect(popup.getByRole('checkbox', 'Disabled').check()).rejects.toThrow(/element is not enabled/);
  });
});
