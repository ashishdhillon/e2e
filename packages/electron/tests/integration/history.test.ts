/**
 * Going back in a window's history with `screen.back()`: it returns once
 * the window shows the entry before, whichever document or frame made it.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import type { Context } from '@e2e-dev/core';
import type { ElectronEngine } from '@e2e-dev/electron/engine';
import { launchApp, oneWindow } from './app.ts';

/**
 * An app with a server for `/a` and `/b`, where `/a` holds its load on an
 * image the server answers `imageMs` late, every time it is asked.
 */
function slowFirstPage(imageMs: number): string {
  return `const server = require('node:http').createServer((request, response) => {
    if (request.url === '/slow.svg') {
      setTimeout(() => { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, ${imageMs});
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    response.end(request.url === '/b' ? '<title>B</title><h1>B</h1>' : '<title>A</title><h1>A</h1><img src="/slow.svg">');
  });
  server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`;
}

/**
 * An app with a server on 127.0.0.1 for each page, where `{port}` is the
 * port of the next page's server and `{path}` the path asked for, whose
 * window opens the first page.
 */
function servers(pages: readonly string[]): string {
  return `const http = require('node:http');
  const pages = ${JSON.stringify(pages)};
  const start = (index, port) => {
    if (index < 0) return app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + port + '/'));
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(pages[index].replaceAll('{port}', String(port)).replaceAll('{path}', request.url));
    });
    server.listen(0, '127.0.0.1', () => start(index - 1, server.address().port));
  };
  start(pages.length - 1, 0);`;
}

/** The URLs of the frames inside the app's first window, read in the main process, where a cross-site frame's own renderer is no matter. */
async function frameUrls(context: Context<ElectronEngine>): Promise<string[]> {
  return await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.mainFrame.framesInSubtree.slice(1).map((frame) => frame.url) ?? []);
}

/** Runs `script` in the frame of the app's first window whose URL ends with `suffix`. */
async function inFrame(context: Context<ElectronEngine>, suffix: string, script: string): Promise<void> {
  await context.app.evaluate(async ({ BrowserWindow }, arg) => {
    await BrowserWindow.getAllWindows()[0]?.webContents.mainFrame.framesInSubtree.find((frame) => frame.url.endsWith(arg.suffix))?.executeJavaScript(arg.script);
  }, { suffix, script });
}

describe('screen.back()', () => {
  it('goes back and waits for the previous page to finish loading before back() returns', async () => {
    await using context = await launchApp(slowFirstPage(1500));
    await context.app.open();
    // FIXME: The page goes to `/b` itself rather than through a tap on a link: Electron drops a tap that arrives before
    // the window's first paint (ENG-1877), and the tap here is only setup for back().
    await context.screen.evaluate(() => {
      location.assign('/b');
    });
    await context.screen.waitForURL(/\/b$/);

    await context.screen.back({ timeout: 10_000 });

    expect(await context.screen.url()).toMatch(/\/a$/);
    expect(await context.screen.evaluate(() => document.readyState)).toBe('complete');
  });

  it('fails back() when there is no previous page, and reports that a back() that times out while a page loads may have happened', async () => {
    await using context = await launchApp(slowFirstPage(5000));
    await context.app.open();

    await expect(context.screen.back({ timeout: 1500 })).rejects.toThrow('the window has no page to go back to');

    // FIXME: The page goes to `/b` itself rather than through a tap on a link: Electron drops a tap that arrives before
    // the window's first paint (ENG-1877), and the tap here is only setup for back().
    await context.screen.evaluate(() => {
      location.assign('/b');
    });
    await context.screen.waitForURL(/\/b$/);

    await expect(context.screen.back({ timeout: 1500 })).rejects.toThrow('its input may have reached the app');
    expect(await context.screen.url()).toMatch(/\/a$/);
  });

  it('goes back to the previous page while a frame of the current page keeps navigating', async () => {
    // The previous page answers late, and the current one holds a frame that keeps going to another fragment in place.
    // The main process logs each place the page and its frames go to.
    await using context = await launchApp(`app.on('web-contents-created', (_event, contents) => {
      contents.on('did-navigate', (_navigation, url) => console.log('page went to ' + url));
      contents.on('did-navigate-in-page', (_navigation, url, isMainFrame) => {
        if (!isMainFrame) console.log('frame went to ' + url);
      });
    });
    const server = require('node:http').createServer((request, response) => {
      const send = (html) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html); };
      if (request.url === '/b') return send('<title>B</title><iframe src="/frame"></iframe>');
      if (request.url === '/frame') return send('<script>let n = 0; setInterval(() => location.replace("#" + (n += 1)), 20);</script>');
      setTimeout(() => send('<title>A</title><h1>A</h1>'), 1000);
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await context.app.open();
    // FIXME: The page goes to `/b` itself rather than through a tap on a link: Electron drops a tap that arrives before
    // the window's first paint (ENG-1877), and the tap here is only setup for back().
    await context.screen.evaluate(() => {
      location.assign('/b');
    });
    await context.screen.waitForURL(/\/b$/);
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/\/frame#\d+$/);
    const during = context.app.logs.watch();

    await context.screen.back({ timeout: 10_000 });

    expect(await context.screen.url()).toMatch(/\/a$/);
    expect(await context.screen.title()).toBe('A');

    await expect.poll(async () => (await during.snapshot()).map(({ text }) => text)).toContainEqual(expect.stringMatching(/page went to .*\/a$/));
    const lines = (await during.snapshot()).map(({ text }) => text);
    const arrived = lines.findIndex((text) => /page went to .*\/a$/.test(text));

    // The frame went on navigating while the previous page loaded, and none of that ended the back early.
    expect(lines.slice(0, arrived)).toContainEqual(expect.stringMatching(/frame went to .*\/frame#\d+$/));
  });

  it('goes back through a pushState entry, and the page shows it when back() returns', async () => {
    const page = `<title>Steps</title><h1>one</h1><script>
      history.pushState({ step: 'two' }, '');
      document.querySelector('h1').textContent = 'two';
      addEventListener('popstate', (event) => { document.querySelector('h1').textContent = event.state?.step ?? 'one'; });
    </script>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    // The page is busy as the back starts, so it goes back well after it was told to.
    void context.screen.evaluate(() => {
      const until = Date.now() + 300;
      while (Date.now() < until);
    }).catch(() => undefined);
    await context.screen.back();

    expect(await context.screen.getByRole('heading').textContent()).toBe('one');
  });

  it('goes back through a history entry that a frame made', async () => {
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'outer.html')));`, {}, {
      files: { 'outer.html': '<title>Outer</title><iframe src="inner.html"></iframe>', 'inner.html': '<title>Inner</title><h1>Inner</h1>' },
    });
    await context.app.open();
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/inner\.html$/);

    // A fragment the frame goes to is an entry of the window's history the page's own document never sees.
    await inFrame(context, 'inner.html', 'location.hash = "two"');
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/inner\.html#two$/);

    await context.screen.back();

    expect((await frameUrls(context)).join()).toMatch(/inner\.html$/);
  });

  // The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
  it('goes back through a history entry that a cross-site frame made', async () => {
    await using context = await launchApp(servers(['<title>Outer</title><iframe src="http://localhost:{port}/inner"></iframe>', '<title>Inner</title><h1>Inner</h1>']));
    await context.app.open();
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/^http:\/\/localhost:\d+\/inner$/);

    await inFrame(context, '/inner', 'location.hash = "two"');
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/\/inner#two$/);

    await context.screen.back();

    expect((await frameUrls(context)).join()).toMatch(/\/inner$/);
    expect(await context.screen.title()).toBe('Outer');
  });

  it('goes back to the document a cross-site frame showed before', async () => {
    await using context = await launchApp(servers(['<title>Outer</title><iframe src="http://localhost:{port}/inner"></iframe>', '<title>{path}</title><h1>{path}</h1>']));
    await context.app.open();
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/^http:\/\/localhost:\d+\/inner$/);

    await context.screen.evaluate(() => {
      const frame = document.querySelector('iframe');

      if (frame !== null) {
        frame.src += '2';
      }
    });
    await expect.poll(async () => (await frameUrls(context)).join()).toMatch(/\/inner2$/);

    await context.screen.back();

    expect((await frameUrls(context)).join()).toMatch(/\/inner$/);
    expect(await context.screen.title()).toBe('Outer');
  });

  // The page and the innermost frame are on 127.0.0.1, the frame between them on localhost, so the innermost frame's parent is in another renderer.
  it('goes back through a history entry that a cross-site frame inside another frame made', async () => {
    await using context = await launchApp(servers([
      '<title>Outer</title><iframe src="http://localhost:{port}/middle"></iframe>',
      '<title>Middle</title><iframe src="http://127.0.0.1:{port}/deep"></iframe>',
      '<title>Deep</title><h1>Deep</h1>',
    ]));
    await context.app.open();
    await expect.poll(async () => (await frameUrls(context)).join(' ')).toMatch(/\/deep$/);

    await inFrame(context, '/deep', 'location.hash = "two"');
    await expect.poll(async () => (await frameUrls(context)).join(' ')).toMatch(/\/deep#two$/);

    await context.screen.back();

    expect((await frameUrls(context)).join(' ')).toMatch(/\/middle http:\/\/127\.0\.0\.1:\d+\/deep$/);
    expect(await context.screen.title()).toBe('Outer');
  });
});
