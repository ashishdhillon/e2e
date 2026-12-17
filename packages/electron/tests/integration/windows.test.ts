/**
 * Closing and reloading the app's windows: a beforeunload guard, and which
 * window is active once one closes.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, oneWindow } from './app.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl('<title>Loaded</title><h1>Loaded</h1>'))})`;

/**
 * A page whose beforeunload handler holds it open, with a button that marks
 * it edited. The handler comes before the title, so a page that shows its
 * title has it.
 */
const GUARDED = '<script>onbeforeunload = (event) => event.preventDefault()</script><title>Guarded</title><button onclick="document.querySelector(\'output\').value = \'edited\'">Edit</button><output></output>';

describe('windows', () => {
  it('closes a window that a beforeunload handler holds open', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl(GUARDED))}); });`);
    await context.app.open();
    await context.waitForScreen({ title: 'Loaded' });
    const guarded = await context.waitForScreen({ title: 'Guarded' });

    // Electron holds a window's close back for the guard even in a page its user never acted in, unlike a reload.
    const closing = await context.app.evaluate(({ BrowserWindow }, url) => new Promise((resolve) => {
      const window = BrowserWindow.getAllWindows().find((each) => each.webContents.getURL() === url);
      window?.webContents.once('will-prevent-unload', () => resolve('held'));
      window?.once('closed', () => resolve('closed'));
      window?.close();
    }), dataUrl(GUARDED));

    expect(closing).toBe('held');
    expect(await guarded.isClosed()).toBe(false);

    await guarded.close();

    expect(await guarded.isClosed()).toBe(true);
    expect(await context.screens()).toHaveLength(1);
  });

  it('keeps the page and its state when a beforeunload handler blocks a reload', async () => {
    await using context = await launchApp(oneWindow(GUARDED));
    await context.app.open();
    // Chromium honours the guard on a reload only in a page its user has acted in: without the tap, the page reloads.
    await context.screen.getByRole('button', 'Edit').tap();
    await expect(context.screen.getByRole('status')).toHaveText('edited');

    // Electron cancels the unload with no dialog unless the app handles will-prevent-unload, so the reload waits out its time.
    await expect(context.screen.reload({ timeout: 1500 })).rejects.toThrow(/screen\.reload timed out after \d+ms/);
    await expect(context.screen.getByRole('status')).toHaveText('edited');
  });

  it('makes the window that opened a popup active again when the popup closes', async () => {
    await using context = await launchApp(`app.on('web-contents-created', (_event, contents) => contents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false } })));
    ${oneWindow(`<title>First</title><button onclick="window.open('${dataUrl('<title>Popup</title>')}')">Open popup</button>`)}`);
    await context.app.open();
    await context.app.evaluate(({ BrowserWindow }, url) => void new BrowserWindow({ show: false }).loadURL(url), dataUrl('<title>Second</title>'));
    const second = await context.waitForScreen({ title: 'Second' });
    const popup = await context.waitForScreen(() => context.screen.getByRole('button', 'Open popup').tap());

    await second.activate();
    await popup.activate();
    await popup.close();

    expect(await context.screen.isActive()).toBe(true);

    // A window the main process opened has no opener: the one active before it is active again.
    await second.activate();
    await second.close();

    expect(await context.screen.isActive()).toBe(true);
  });
});
