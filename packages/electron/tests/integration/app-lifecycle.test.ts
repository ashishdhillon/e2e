/**
 * Opening and closing the app: the shapes of app that a launcher which
 * waits on every window, or on the main process's inspector, cannot start,
 * how a failed open says why, and what a quit leaves.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp } from './app.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl('<title>Loaded</title><h1>Loaded</h1>'))})`;

/** A server whose first page never ends, for a window that starts loading and never finishes. */
const UNFINISHED_SERVER = `require('node:http').createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.write('<title>Splash</title><p>partial');
})`;

/** The processes still alive that the app started with its user-data directory, which every one of them gets on its command line. None on Windows, where `ps` is missing. */
function processesOf(userDataDir: string): string[] {
  if (process.platform === 'win32') {
    return [];
  }

  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(userDataDir));
}

/** What a promise rejected with, as text. */
async function failureOf(promise: Promise<unknown>): Promise<string> {
  return await promise.then(() => 'resolved', (error: unknown) => String(error));
}

describe('opening the app', () => {
  it('opens on the window that loads a page even when another window or view loads nothing', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { new BrowserWindow({ show: false }); ${LOADED}; });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.screens()).toHaveLength(1);
    expect(await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);

    await using withView = await launchApp(`app.whenReady().then(() => {
      const window = new BrowserWindow({ show: false });
      window.contentView.addChildView(new (require('electron').WebContentsView)());
      window.loadURL(${JSON.stringify(dataUrl('<title>Loaded</title>'))});
    });`);
    await withView.app.open();

    expect(await withView.screen.title()).toBe('Loaded');
    expect(await withView.screens()).toHaveLength(1);
  });

  it('lists a <webview> guest as a separate screen', async () => {
    const page = '<title>Host</title><webview src="data:text/html,<title>Guest</title>"></webview>';
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(page))}));`);
    await context.app.open();

    const guest = await context.waitForScreen({ title: 'Guest' });

    expect(await context.screen.title()).toBe('Host');
    expect(await guest.isActive()).toBe(false);
  });

  it('waits for a window that loads its first page late, and lists a later window once it loads', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const late = new BrowserWindow({ show: false });
      setTimeout(() => late.loadURL(${JSON.stringify(dataUrl('<title>Late</title>'))}), 700);
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Late');

    await context.app.evaluate(({ BrowserWindow }, url) => void new BrowserWindow({ show: false }).loadURL(url), dataUrl('<title>Second</title>'));

    await context.waitForScreen({ title: 'Second' });
    expect(await context.screens()).toHaveLength(2);
  });

  it('waits for a first page that the server is slow to send', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => setTimeout(() => response.end('<title>Slow</title><h1>Slow</h1>'), 800));
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();

    expect(await context.screen.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(await context.screen.title()).toBe('Slow');
  });

  it('opens on a later window when the first one closes before it loads', async () => {
    await using context = await launchApp(`app.on('window-all-closed', () => undefined);
    app.whenReady().then(() => {
      const server = ${UNFINISHED_SERVER};
      server.listen(0, '127.0.0.1', () => {
        const splash = new BrowserWindow({ show: false });
        splash.loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => undefined);
        setTimeout(() => splash.destroy(), 600);
        setTimeout(() => { ${LOADED}; }, 900);
      });
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
  });

  it('sets screen to the first window that loads while an earlier window is still loading', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = ${UNFINISHED_SERVER};
      server.listen(0, '127.0.0.1', () => {
        new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => undefined);
        setTimeout(() => { ${LOADED}; }, 500);
      });
    });`);
    await context.app.open();

    expect(await context.screens()).toHaveLength(2);
    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.screen.isActive()).toBe(true);
  });

  it('fails and reports that the app quit before opening a window, with its exit code and stderr including a last line without a newline, and leaves no running process', async () => {
    await using context = await launchApp(`console.error('license check failed'); process.exit(3);`);

    await expect(context.app.open()).rejects.toThrow(/the app quit before it opened a window \(with exit code 3\)\. The app wrote to stderr:\n(.*\n)*license check failed/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);

    await using unterminated = await launchApp(`process.stderr.write('license failure'); process.exit(3);`);

    await expect(unterminated.app.open()).rejects.toThrow(/license failure/);
  });

  it('shows only the length of a long stderr line so no part of a secret appears in the error', async () => {
    await using context = await launchApp(`process.stderr.write('short line\\n' + 'x'.repeat(498) + ' secret value ' + 'y'.repeat(5000) + '\\n'); process.exit(3);`);

    const message = await failureOf(context.app.open());

    expect(message).toContain('short line\n(a line of 5512 characters)');
    expect(message).not.toMatch(/x{2}|secret/);
    expect(message.length).toBeLessThan(2000);
  });

  it('fails when a window loads nothing, reports that as the reason, and leaves no running process', async () => {
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false }));`, { timeout: 4000 });

    const started = Date.now();
    const message = await failureOf(context.app.open());

    expect(Date.now() - started).toBeLessThan(4000);
    expect(message).toMatch(/opened no window that loaded a page within \d+ms: 1 window has loaded nothing yet/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('fails a restart and reports the reason when quitting the old app uses part of the timeout', async () => {
    // The app takes two seconds to quit, and opens a window that loads nothing once it has been opened before.
    await using context = await launchApp(`const marker = require('node:path').join(app.getPath('userData'), 'opened');
    const reopened = require('node:fs').existsSync(marker);
    require('node:fs').writeFileSync(marker, '');
    app.on('will-quit', () => {
      const until = Date.now() + 2000;
      while (Date.now() < until);
    });
    app.whenReady().then(() => reopened ? new BrowserWindow({ show: false }) : ${LOADED});`);
    await context.app.open();

    await expect(context.app.open({ restart: true, timeout: 10_000 })).rejects.toThrow(/1 window has loaded nothing yet/);
  });

  it('fails within the open timeout to open an app whose main process hangs, reports the reason, and leaves no running process', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      new BrowserWindow({ show: false });
      const until = Date.now() + 60_000;
      while (Date.now() < until);
    });`, { timeout: 8000 });

    const started = Date.now();
    const message = await failureOf(context.app.open());

    expect(Date.now() - started).toBeLessThan(8000);
    // The window is known when the engine attached before the main process hung, and then it is one that loaded nothing.
    expect(message).toMatch(/the app opened no window (?:that loaded a page )?within \d+ms/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('starts no app when quitting the old one uses up the restart timeout', async () => {
    // The app takes two seconds to quit, and adds a line to a file each time it starts.
    await using context = await launchApp(`require('node:fs').appendFileSync(require('node:path').join(app.getPath('userData'), 'starts'), 'started\\n');
    app.on('will-quit', () => {
      const until = Date.now() + 2000;
      while (Date.now() < until);
    });
    app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();

    const message = await failureOf(context.app.open({ restart: true, timeout: 500 }));

    expect(message).toMatch(/timed out/);
    await context.app.close();
    expect(readFileSync(path.join(context.app.userDataDir, 'starts'), 'utf8')).toBe('started\n');
  });

  it('kills the whole app when its launch is cancelled', async () => {
    const cancel = new AbortController();
    await using context = await launchApp(`app.whenReady().then(() => {
      new BrowserWindow({ show: false });
      require('node:fs').writeFileSync(require('node:path').join(app.getPath('userData'), 'ready'), '');
    });`, { signal: cancel.signal });

    const opening = failureOf(context.app.open());
    await expect.poll(() => existsSync(path.join(context.app.userDataDir, 'ready')), { timeout: 10_000 }).toBe(true);
    cancel.abort();

    expect(await opening).toMatch(/cancelled/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('fails and reports that the operating system could not start the app binary', async () => {
    await using context = await launchApp(`app.quit();`, {}, { executable: '#!/no/such/interpreter\n' });

    await expect(context.app.open()).rejects.toThrow(/could not launch .*executable with \.: spawn /);
  });

  it('passes a Chromium switch from app.launchArguments to Chromium', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`, { app: { appPath: '.', launchArguments: ['--lang=de'] } });
    await context.app.open();

    expect(await context.screen.evaluate(() => navigator.language)).toBe('de');
  });
});

describe('closing the app', () => {
  it('quits an app that cancels its own quit', async () => {
    // The app refuses every quit, so a run stopped before app.close() would leave it running: it exits on its own after a while.
    await using context = await launchApp(`setTimeout(() => app.exit(), 25_000); app.on('before-quit', (event) => event.preventDefault()); app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();

    const started = Date.now();
    await context.app.close();

    // The app gets a few seconds to quit on its own before it is killed.
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('keeps using the app when the app cancels a quit that it started, and app.open() does not relaunch it', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);

    await context.app.evaluate(({ app: main }) => {
      main.once('before-quit', (event) => event.preventDefault());
      main.quit();
    });
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.app.evaluate(() => process.pid)).toBe(pid);
  });
});
