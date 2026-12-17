import { test } from '@e2e-dev/electron';
import type { ElectronApp, ElectronMenuItem } from '@e2e-dev/electron';
import { expect } from 'e2e';

/** What the main process counted, read back through `app.evaluate`. */
interface TestbedState {
  readonly menuCounts: number;
}

/** What a rejected step threw, for checking its code. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

/** The main process's counts. */
function counts(app: Pick<ElectronApp, 'evaluate'>): Promise<TestbedState> {
  return app.evaluate(() => {
    const { menuCounts } = (globalThis as unknown as { testbedState: TestbedState }).testbedState;
    return { menuCounts };
  });
}

/** The item a path of labels names in a menu bar, or undefined. */
function itemAt(items: readonly ElectronMenuItem[], ...path: readonly string[]): ElectronMenuItem | undefined {
  let level: readonly ElectronMenuItem[] | undefined = items;
  let found: ElectronMenuItem | undefined;
  for (const label of path) {
    found = level?.find((item) => item.label === label);
    level = found?.submenu;
  }
  return found;
}

// The menu bar and native keys go through the desktop engine's native driver, which runs on macOS only.
test.describe('app.menu', () => {
  test.skipIf(process.platform !== 'darwin')('reads the menu bar with each item\'s state and accelerator', async ({ app }) => {
    await app.open();
    const items = await app.menu.items();
    expect(items.map((item) => item.label)).toEqual(expect.arrayContaining(['Edit', 'Testbed', 'Window']));
    expect(itemAt(items, 'Testbed', 'Count')).toEqual({ label: 'Count', enabled: true, checked: false, shortcut: 'Shift+Meta+K' });
    expect(itemAt(items, 'Testbed', 'Unavailable')).toMatchObject({ enabled: false });
    expect(itemAt(items, 'Testbed', 'Advanced', 'Count Twice')).toMatchObject({ shortcut: 'Alt+Meta+K' });
    expect(itemAt(items, 'Edit', 'Select All')).toMatchObject({ shortcut: 'Meta+A' });
    // A native press refuses Meta+Q, so Quit lists no shortcut.
    const quit = items[0]?.submenu?.find((item) => item.label.startsWith('Quit'));
    expect(quit).toBeDefined();
    expect(quit).not.toHaveProperty('shortcut');
    // A separator and a hidden item are no items.
    expect(itemAt(items, 'Testbed')?.submenu?.map((item) => item.label)).toEqual(['Count', 'Open Settings…', 'Unavailable', 'Remember Me', 'Advanced']);
  });

  test.skipIf(process.platform !== 'darwin')('clicks an item by its path, a string or a RegExp per level, with the window hidden', async ({ app, context }) => {
    await app.open();
    await app.menu.click(['Testbed', 'Count']);
    await app.menu.click([/^Test/, 'Advanced', /twice/i]);
    expect((await counts(app)).menuCounts).toBe(3);
    await app.menu.click(['Testbed', 'Remember Me']);
    // Electron updates the mark a moment after the click.
    await expect.poll(async () => itemAt(await app.menu.items(), 'Testbed', 'Remember Me')?.checked).toBe(true);
    const opened = await context.waitForScreen(() => app.menu.click(['Testbed', /^Open Settings/]));
    expect(await opened.title()).toBe('Settings');
  });

  test.skipIf(process.platform !== 'darwin')('refuses an item that is missing, disabled, opens a submenu, or is not named one way', async ({ app }) => {
    await app.open();
    expect(await failure(app.menu.click(['Testbed', 'Unavailable'], { timeout: 500 }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('is disabled') });
    expect(await failure(app.menu.click(['Testbed', 'Nowhere'], { timeout: 500 }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('has no item') });
    expect(await failure(app.menu.click(['Testbed', 'Hidden'], { timeout: 500 }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('has no item') });
    expect(await failure(app.menu.click(['Testbed', 'Advanced'], { timeout: 500 }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('opens a submenu') });
    expect(await failure(app.menu.click(['Testbed', /Count|Settings/]))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('matches 2 items') });
    expect(await failure(app.menu.click([] as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    const holed: string[] = ['Testbed'];
    holed.length = 2;
    expect(await failure(app.menu.click(holed))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await counts(app)).menuCounts).toBe(0);
  });
});

test.describe('screen.keyboard.press({ native: true })', () => {
  test.skipIf(process.platform !== 'darwin')('reaches the menu\'s accelerator, which a key sent to the page does not', async ({ app, screen }) => {
    // A native key goes to an OS window, so the window must be on screen.
    await app.open({ env: { E2E_ELECTRON_HIDDEN: '0' } });
    await screen.keyboard.press('ControlOrMeta+Shift+K');
    expect((await counts(app)).menuCounts).toBe(0);
    await screen.keyboard.press('ControlOrMeta+Shift+K', { native: true });
    await screen.keyboard.press('Alt+Meta+K', { native: true });
    await expect.poll(async () => (await counts(app)).menuCounts).toBe(3);
    // A modifier held with keyboard.down goes with the native key, as it goes with a key sent to the page.
    await screen.keyboard.down('Meta');
    await screen.keyboard.press('Shift+K', { native: true });
    await screen.keyboard.up('Meta');
    await expect.poll(async () => (await counts(app)).menuCounts).toBe(4);
    // Also when the press is called before the hold has gone through: it takes its turn after it.
    await Promise.all([screen.keyboard.down('Meta'), screen.keyboard.press('Shift+K', { native: true })]);
    await screen.keyboard.up('Meta');
    await expect.poll(async () => (await counts(app)).menuCounts).toBe(5);
  });

  test.skipIf(process.platform !== 'darwin')('refuses a hidden window, and a shortcut that would quit', async ({ app, screen }) => {
    // Hidden even in a headed run (E2E_ELECTRON_HEADED=1), which shows the windows.
    await app.open({ env: { E2E_ELECTRON_HIDDEN: '1' } });
    expect(await failure(screen.keyboard.press('Meta+Shift+K', { native: true }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('not on screen') });
    expect(await failure(screen.keyboard.press('Meta+Q', { native: true }))).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(await failure(screen.keyboard.press('Meta+K', { native: 'yes' } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(screen.keyboard.press('Meta+K', { native: null } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await counts(app)).menuCounts).toBe(0);
  });

  test.skipIf(process.platform !== 'darwin')('refuses a view inside a window because the view has no OS window of its own', async ({ app, context }) => {
    await app.open();
    await app.evaluate(({ BrowserWindow, WebContentsView }) => {
      const view = new WebContentsView();
      BrowserWindow.getAllWindows()[0]?.contentView.addChildView(view);
      void view.webContents.loadURL('data:text/html,<title>View</title>');
    });
    const view = await context.waitForScreen({ title: 'View' });
    await view.activate();
    expect(await failure(view.keyboard.press('Meta+Shift+K', { native: true }))).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('activate the window that holds it') });
    expect((await counts(app)).menuCounts).toBe(0);
  });

  test.skipIf(process.platform === 'darwin')('is refused off macOS, as the menu bar is', async ({ app, screen }) => {
    await app.open();
    expect(await failure(screen.keyboard.press('ControlOrMeta+Shift+K', { native: true }))).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(await failure(app.menu.items())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});
