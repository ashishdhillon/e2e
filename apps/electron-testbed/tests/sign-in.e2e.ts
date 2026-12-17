import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { decodeSync } from '@swc/anyfiles-image';
import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

/** The engine error code under a failed step. */
function causeCode(error: unknown): string | undefined {
  return (error as { cause?: { code?: string } } | undefined)?.cause?.code;
}

test.describe('sign-in window', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('signs in through the preload bridge with every control set', async ({ app, screen }) => {
    const ada = credentials.user('ada');
    await expect(screen.getByRole('status').first()).toHaveText('Not signed in');
    await screen.getByRole('textbox', 'Username').fill(ada.username);
    await screen.getByRole('textbox', 'Password').fill(ada.password);
    await screen.getByRole('checkbox', 'Remember me').check();
    await expect(screen.getByRole('checkbox', 'Remember me')).toBeChecked();
    await screen.getByRole('combobox', 'Plan').selectOption('Team');
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Team');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as ada on Team, remembered (main process saw 7 characters)');
    const signIns = await app.evaluate(() => (globalThis as unknown as { testbedState: { signIns: unknown[] } }).testbedState.signIns);
    expect(signIns).toEqual([{ username: 'ada', plan: 'Team', remember: true }]);
    // The function's own error is the test's, whatever it says.
    const thrown = await app.evaluate(() => {
      throw new Error('the dialog has been closed by the user');
    }).then(() => undefined, (error: unknown) => error);
    expect(thrown).toMatchObject({ code: 'EVALUATE_FAILED' });
    expect(await app.evaluate((_main, arg: { readonly times: number }) => arg.times * 2, { times: 3 })).toBe(6);
    // @ts-expect-error A function that takes an argument must be given one.
    const missingArgument = (): Promise<number> => app.evaluate((_main, arg: { readonly times: number }) => arg.times);
    expect(typeof missingArgument).toBe('function');
    // The module is typed by the project's electron package.
    expect(await app.evaluate(({ app: main }) => main.isReady())).toBe(true);
    // @ts-expect-error Electron's app has no such method.
    const unknownMethod = (): Promise<unknown> => app.evaluate(({ app: main }) => main.notAnElectronMethod());
    expect(typeof unknownMethod).toBe('function');
  });

  test('reads controls by test id and placeholder, and refuses an empty password', async ({ screen }) => {
    await screen.getByPlaceholder('ada').fill('grace');
    await expect(screen.getByTestId('username')).toHaveValue('grace');
    await expect(screen.getByTestId('username')).not.toBeEmpty();
    await screen.getByTestId('username').clear();
    await expect(screen.getByTestId('username')).toHaveValue('');
    await expect(screen.getByTestId('username')).toBeEmpty();
    await expect(screen.getByTestId('wide-result')).toBeEmpty();
    await screen.getByTestId('sign-in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Password is required');
  });

  test('reads what a control submits: a select its option value, a checkbox on', async ({ screen }) => {
    const region = screen.getByTestId('region');
    await expect(region).toHaveValue('eu-1');
    await region.selectOption('America');
    await expect(region).toHaveValue('us-1');
    expect(await screen.getByRole('checkbox', 'Remember me').inputValue()).toBe('on');
    await expect(screen.getByTestId('due')).toHaveValue('2026-01-02');
    await screen.getByTestId('due').fill('2026-03-04');
    await expect(screen.getByTestId('due')).toHaveValue('2026-03-04');
    const malformed = await screen.getByTestId('due').fill('next week', { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    expect(String(malformed)).toContain('does not take');
    // A refused value leaves the field as it was.
    await expect(screen.getByTestId('due')).toHaveValue('2026-03-04');
    const seats = screen.getByTestId('seats');
    const notNumber = await seats.fill('many', { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    expect(String(notNumber)).toContain('does not take');
    await expect(seats).toHaveValue('7');
    await seats.fill('12');
    await expect(seats).toHaveValue('12');
    await expect(screen.getByTestId('notes')).toHaveValue('Bring the badge');
    // A select holds its options' text, so it is not empty, and with no readonly attribute it is editable.
    await expect(region).not.toBeEmpty();
    await expect(region).toBeEditable();
  });

  test('waits for an option that arrives after the page loads', async ({ screen }) => {
    await screen.getByTestId('room').selectOption('Studio');
    await expect(screen.getByTestId('room')).toHaveValue('Studio');
  });

  test('refuses an option in a disabled group', async ({ screen }) => {
    const refused = await screen.getByRole('combobox', 'Plan').selectOption('Legacy', { timeout: 2000 }).then(() => undefined, (error: unknown) => error);
    expect(String(refused)).toContain('is disabled');
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Pro');
  });

  test('submits with the Enter key and types into the focused field', async ({ screen }) => {
    await screen.getByTestId('username').tap();
    await screen.getByTestId('username').pressSequentially('lin');
    await screen.getByTestId('password').fill('correct horse');
    await screen.getByTestId('password').press('Enter');
    await expect(screen.getByTestId('status')).toHaveText('Signed in as lin on Pro (main process saw 13 characters)');
  });

  test('refuses to type into a field that hands focus on to another', async ({ screen }) => {
    const refused = await screen.getByTestId('handoff').fill('typed', { timeout: 2000 }).then(() => undefined, (error: unknown) => error);
    expect(String(refused)).toContain('did not keep keyboard focus');
    const typed = await screen.getByTestId('handoff').pressSequentially('typed', { timeout: 2000 }).then(() => undefined, (error: unknown) => error);
    expect(String(typed)).toContain('did not keep keyboard focus');
    await expect(screen.getByTestId('username')).toHaveValue('');
  });

  test('fills and checks the control a label\'s text names, as web() does', async ({ screen }) => {
    await screen.getByText('Invite code').fill('XYZ-1');
    await expect(screen.getByTestId('invite')).toHaveValue('XYZ-1');
    await screen.getByText('Remember me').check();
    await expect(screen.getByRole('checkbox', 'Remember me')).toBeChecked();
    await screen.getByText('Remember me').uncheck();
    await expect(screen.getByRole('checkbox', 'Remember me')).not.toBeChecked();
  });

  test('fills a field that swallows key presses, since fill sends none, and clears it with a Delete key, as web() does', async ({ screen }) => {
    const invite = screen.getByTestId('invite');
    await invite.fill('ABC-123');
    await expect(invite).toHaveValue('ABC-123');
    // An empty fill is a Delete key, as Playwright's: a field that swallows keys keeps its text, as on the web.
    await invite.clear();
    await expect(invite).toHaveValue('ABC-123');
  });

  test('sends no text once a fill has run out of time', async ({ screen }) => {
    const refused = await screen.getByTestId('slow').fill('late', { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    // Focus went to the field before the time ran out, so the step may have reached the app and is never retried.
    expect(causeCode(refused)).toBe('ACTION_MAY_HAVE_COMMITTED');
    // The focus handler returns after two seconds; a fill still running then would type now.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await expect(screen.getByTestId('slow')).toHaveValue('');
  });

  test('taps a button wider than the window', async ({ screen }) => {
    await screen.getByRole('button', 'Wide action').tap();
    await expect(screen.getByTestId('wide-result')).toHaveText('Wide action ran');
  });

  test('drags to a drop zone below the edge of the window', async ({ screen }) => {
    await screen.getByRole('button', 'Drag me').dragTo(screen.getByRole('button', 'Drop here'));
    await expect(screen.getByTestId('drag-result')).toHaveText('Dropped drag-source on the zone');
    // A drop target another element covers is not dropped on.
    const covered = await screen.getByRole('button', 'Drag me').dragTo(screen.getByRole('button', 'Covered zone'), { timeout: 1500 }).then(() => undefined, (error: unknown) => error);
    expect(String(covered)).toContain('would receive the click');
  });

  test('stops typing once pressSequentially has run out of time', async ({ screen }) => {
    const laggy = screen.getByTestId('laggy');
    const refused = await laggy.pressSequentially('abcdefgh', { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    // The time runs out between two keys or under one: either way the step says it timed out, and is never retried.
    expect(['OPERATION_TIMEOUT', 'ACTION_MAY_HAVE_COMMITTED']).toContain(causeCode(refused));
    // Eight keys take 2.4 seconds; typing that went on past the timeout would finish by now.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await laggy.inputValue()).length).toBeLessThan(8);
  });

  test('refuses a key the keyboard has no key for, before focus moves', async ({ screen }) => {
    const refused = await screen.getByTestId('username').press('é').then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await screen.getByTestId('username').press('$');
    await expect(screen.getByTestId('username')).toHaveValue('$');
  });

  test('waits for enabled the way the tree reports it', async ({ screen }) => {
    const locked = screen.getByRole('button', 'Locked action');
    await expect(locked).toBeDisabled();
    const refused = await locked.tap({ timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    expect(String(refused)).toContain('it is disabled');
    const field = screen.getByTestId('locked-field');
    const notFilled = await field.fill('typed', { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    expect(String(notFilled)).toContain('it is disabled');
    await expect(field).toHaveValue('');
    // A nearer aria-disabled="false" enables a control again.
    await screen.getByRole('button', 'Unlocked action').tap();
    await expect(screen.getByTestId('link-result')).toHaveText('Unlocked action ran');
    // A disabled fieldset disables its form controls, not a link inside it.
    await screen.getByRole('link', 'Open archive').tap();
    await expect(screen.getByTestId('link-result')).toHaveText('Archive opened');
  });

  test('reads and fills an editing host as text', async ({ screen }) => {
    const rich = screen.getByTestId('rich');
    await expect(rich).toContainText('Second paragraph');
    await expect(screen.getByText('Second paragraph')).toHaveCount(1);
    await rich.fill('Rewritten');
    await expect(rich).toHaveText('Rewritten');
  });

  test('reads an editing host with no role as editable', async ({ screen }) => {
    await expect(screen.getByTestId('plain-notes')).toBeEditable();
    await expect(screen.getByTestId('rich')).toBeEditable();
  });

  test('counts a CSS locator in document order where aria-owns reorders the tree', async ({ screen }) => {
    await expect(screen.locator('button.ordered').first()).toHaveText('DOM first');
    await expect(screen.locator('button.ordered').last()).toHaveText('DOM second');
  });

  test('attaches a file by path and refuses a path that names nothing', async ({ screen }) => {
    const attachment = screen.getByTestId('attachment');
    await attachment.setInputFiles('app/settings.html');
    await expect(screen.getByTestId('attachment-name')).toHaveText('settings.html');
    const missing = await attachment.setInputFiles('app/no-such-file.txt').then(() => undefined, (error: unknown) => error);
    expect(missing).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // A directory is no file to an input without webkitdirectory, though the DevTools protocol would attach it as one named after it.
    const directory = await attachment.setInputFiles('app').then(() => undefined, (error: unknown) => error);
    expect(directory).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes no directory/) });
    await expect(screen.getByTestId('attachment-name')).toHaveText('settings.html');
  });

  test('passes the launch arguments to the app', async ({ screen }) => {
    await expect(screen.getByRole('heading', { name: 'Hello from e2e', level: 1 })).toBeVisible();
  });

  test('counts taps and reads text a locator scopes', async ({ screen }) => {
    const counter = screen.getByRole('region', 'Counter');
    await counter.getByRole('button', 'Add one').tap();
    await counter.getByRole('button', 'Add one').dblclick();
    await expect(screen.getByTestId('count')).toHaveText('3');
    await expect(screen.locator('#increment')).toHaveText('Add one');
    // Each run of text is found on its own, as on the web, and the line reads as all of them.
    await expect(screen.getByText('$10')).toBeVisible();
    await expect(screen.getByText('Price')).toHaveCount(1);
    await expect(screen.getByTestId('price')).toHaveText('Price $10');
    // A label wrapping a field is a container Chromium's tree leaves out; a selector still reaches it.
    await expect(screen.locator('#sign-in > label').first()).toHaveText('Username');
    await expect(screen.locator('#sign-in > label')).toHaveCount(4);
    // A web component's content is in an open shadow root.
    await expect(screen.locator('.badge')).toHaveText('Beta');
    // A hidden element is still there for a selector to count.
    await expect(screen.locator('#spinner')).toHaveCount(1);
    await expect(screen.locator('#spinner')).toBeHidden();
    // A hidden match keeps its place in the document and its text, and a test id finds it too.
    await expect(screen.locator('.row').first()).toHaveAttribute('id', 'row-first');
    expect(await screen.locator('.row').first().textContent()).toBe('First row');
    await expect(screen.getByTestId('row')).toHaveCount(2);
    await expect(screen.getByTestId('row', { visible: true })).toHaveText('Second row');
    // A hidden password field is still a secure one: its attributes are not read.
    const denied = await screen.locator('#stashed-key').getAttribute('value').then(() => undefined, (error: unknown) => error);
    expect(denied).toMatchObject({ code: 'POLICY_DENIED' });
    // Reads at the same time keep their own handles.
    expect(await Promise.all([screen.locator('#increment').count(), screen.locator('#items li').count()])).toEqual([1, 40]);
  });

  test('reads inline markup, images, and a label the way the web does', async ({ screen }) => {
    // An inline element Chromium leaves out of the tree is visible, and its text is read once.
    await expect(screen.getByTestId('inline')).toBeVisible();
    await expect(screen.getByTestId('inline')).not.toBeHidden();
    await expect(screen.getByText('inline text')).toHaveCount(1);
    // A wrapper with no box of its own shows what it holds.
    await expect(screen.getByTestId('contents')).toBeVisible();
    // Text keeps the white space of its source, and none between inline markup.
    await expect(screen.getByTestId('sentence')).toHaveText('Signed in as ada.');
    await expect(screen.getByText('€20')).toHaveCount(1);
    await expect(screen.getByRole('img', 'Company logo')).toHaveCount(1);
    await expect(screen.getByRole('image', 'Company logo')).toHaveCount(1);
  });

  test('chooses an option by label before text, and waits for a late state', async ({ screen }) => {
    await screen.getByTestId('tier').selectOption('Pro');
    // The second option's label is Pro; the first only has that text, under another label.
    await expect(screen.locator('[data-testid="tier"] option:checked')).not.toHaveAttribute('label', 'Basic');
    await screen.getByTestId('late-check').check();
    await expect(screen.getByTestId('late-check')).toBeChecked();
  });

  test('presses a key on a node that cannot take focus, taps a slotted label, and fails the step after a dialog nothing answers', async ({ screen }) => {
    await screen.getByTestId('key-target').press('Enter');
    await expect(screen.getByTestId('key-result')).toHaveText('Key Enter');
    await screen.getByText('Save', { exact: true }).tap();
    await expect(screen.getByTestId('word-result')).toHaveText('Word button clicked');
    await screen.getByRole('button', 'Ask').tap();
    // The app asked its user something and nothing answered: the next step says so, once.
    const unanswered = await expect(screen.getByTestId('ask-result')).toHaveText('confirm returned false').then(() => undefined, (error: unknown) => error);
    expect(String((unanswered as { cause?: unknown } | undefined)?.cause ?? unanswered)).toMatch(/unhandled confirm dialog: Sure\?; answer it with context\.onDialog\('accept'\)/);
    await expect(screen.getByTestId('ask-result')).toHaveText('confirm returned false');
  });

  test('answers a dialog using the newest context.onDialog handler, and uses the previous handler once the newest one is removed', async ({ context, screen }) => {
    await context.onDialog('accept');
    const seen: string[] = [];
    const off = await context.onDialog(async (dialog) => {
      seen.push(`${dialog.type}: ${dialog.message}`);
      await dialog.dismiss();
    });
    await screen.getByRole('button', 'Ask').tap();
    await expect(screen.getByTestId('ask-result')).toHaveText('confirm returned false');
    expect(seen).toEqual(['confirm: Sure?']);
    await off();
    await screen.getByRole('button', 'Ask').tap();
    await expect(screen.getByTestId('ask-result')).toHaveText('confirm returned true');
    expect(seen).toEqual(['confirm: Sure?']);
  });

  test('scrolls a list to an item below its edge', async ({ screen }) => {
    const last = screen.getByText('Item 40', { exact: true });
    await last.scrollIntoView();
    await expect(last).toBeVisible();
    await screen.getByRole('list', 'Items').swipe({ direction: 'up' });
    await expect(screen.getByRole('listitem').filter({ hasText: 'Item 1' }).first()).toBeVisible();
  });

  test('starts every test from a fresh launch with empty app data', async ({ app, screen }) => {
    await expect(screen.getByTestId('username')).toHaveValue('');
    await expect(screen.getByRole('checkbox', 'Remember me')).not.toBeChecked();
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Pro');
    const state = await app.evaluate(() => (globalThis as unknown as { testbedState: { signIns: unknown[] } }).testbedState);
    expect(state.signIns).toEqual([]);
  });

  test('keeps app data across a restart and empties it with storage.clear()', async ({ app, context, screen }) => {
    await screen.getByTestId('username').fill('ada');
    await screen.getByTestId('password').fill(credentials.user('ada').password);
    await screen.getByRole('checkbox', 'Remember me').check();
    await screen.getByTestId('sign-in').tap();
    await expect(screen.getByTestId('status')).toHaveText(/^Signed in as ada/);
    await app.open({ restart: true });
    await expect(screen.getByTestId('status')).toHaveText('Welcome back, ada');
    await expect(screen.getByTestId('username')).toHaveValue('ada');
    await context.storage.clear();
    await app.open();
    await expect(screen.getByTestId('status')).toHaveText('Not signed in');
    await expect(screen.getByTestId('username')).toHaveValue('');
  });
});

test.describe('an app that quits on its own', () => {
  test('relaunches with app.open() and ends the test cleanly', async ({ app, context, screen }) => {
    await app.open();
    await screen.getByTestId('username').fill('ada');
    await app.evaluate(({ app: main }) => setTimeout(() => main.quit(), 50));
    await expect.poll(async () => (await context.screens()).length).toBe(0);
    await app.open({ restart: true });
    await expect(screen.getByTestId('status')).toHaveText('Not signed in');
    await app.evaluate(({ app: main }) => setTimeout(() => main.quit(), 50));
    await expect.poll(async () => (await context.screens()).length).toBe(0);
  });
});

test.describe('screenshots', () => {
  test('paints the password field over and keeps the field beside it', async ({ app, screen }) => {
    await app.open();
    const password = screen.getByTestId('password');
    await screen.getByTestId('username').fill('ada');
    await password.fill(credentials.user('ada').password);
    const field = await password.boundingBox();
    const beside = await screen.getByTestId('username').boundingBox();
    expect(field).not.toBeNull();
    expect(beside).not.toBeNull();
    const image = decode(new Uint8Array(readFileSync(await screen.screenshot('filled'))));
    // The capture's width over the content's is its scale: the window's own width counts its frame on Windows.
    const { width } = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getContentBounds());
    const scale = image.width / width;
    expect(blackShare(image, field!, scale)).toBe(1);
    expect(blackShare(image, beside!, scale)).toBeLessThan(0.5);
  });

  test('paints over a password field in a modal dialog, which sits above the rest of the page', async ({ app, screen }) => {
    await app.open();
    await screen.getByRole('button', 'Open vault dialog').tap();
    await screen.getByTestId('vault-pin').fill('4321');
    const field = await screen.getByTestId('vault-pin').boundingBox();
    const image = decode(new Uint8Array(readFileSync(await screen.screenshot('vault-dialog'))));
    const { width } = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getContentBounds());
    expect(blackShare(image, field!, image.width / width)).toBe(1);
  });

  test('captures the whole page with the password field below the window painted over', async ({ app, screen }) => {
    await app.open();
    const password = screen.getByTestId('password');
    await password.fill(credentials.user('ada').password);
    // A window shorter than the form leaves the password field below its bottom edge.
    const scale = await app.evaluate(({ BrowserWindow, screen: displays }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.setContentSize(window.getContentBounds().width, 60);
      return displays.getDisplayMatching(window.getBounds()).scaleFactor;
    });
    await expect.poll(async () => (await password.boundingBox())!.y).toBeGreaterThan(60);
    const field = await password.boundingBox();
    const image = decode(new Uint8Array(readFileSync(await screen.screenshot('whole', { fullPage: true }))));
    const height = image.pixels.length / image.channels / image.width;
    expect(height / scale).toBeGreaterThan(field!.y + field!.height);
    expect(blackShare(image, field!, scale)).toBe(1);
  });

  test('withholds a screenshot of a window whose password field no mask reaches', async ({ app, context, screen }) => {
    await app.open();
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await expect(settings.getByRole('textbox', 'Vault key')).toHaveCount(1);
    const refused = await settings.getByRole('textbox', 'Vault key').screenshot('vault').then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'POLICY_DENIED' });
    // The observation's pixels, what an agent and toHaveScreenshot read, are withheld too.
    const compared = await expect(settings).toHaveScreenshot('vault.png', { timeout: 2000 }).then(() => undefined, (error: unknown) => error);
    expect(compared).toMatchObject({ code: 'POLICY_DENIED' });
  });
});

test.describe('windows', () => {
  test('drives a second window the app opens', async ({ app, context, screen }) => {
    await app.open();
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    expect(await settings.title()).toBe('Settings');
    expect(await settings.isActive()).toBe(false);
    await settings.activate();
    expect((await context.screens({ url: /settings/ }))[0] === settings).toBe(true);
    expect([await screen.isActive(), await settings.isActive()]).toEqual([false, true]);
    await settings.getByRole('switch', 'Dark mode').check();
    await expect(settings.getByTestId('theme')).toHaveText('Theme: dark');
    // A reload of the screen starts its document over, and leaves the first window as it was.
    await settings.reload();
    await expect(settings.getByTestId('theme')).toHaveText('Theme: light');
    await settings.getByRole('switch', 'Dark mode').check();
    await expect(settings.getByTestId('theme')).toHaveText('Theme: dark');
    const [main, second] = await context.screens();
    // The same window is the same object, however a test came by it.
    expect(second === settings).toBe(true);
    expect((await context.waitForScreen({ title: 'Settings' })) === settings).toBe(true);
    expect([await main!.title(), await main!.isActive()]).toEqual(['Sign In', false]);
    await main!.activate();
    expect(await settings.isActive()).toBe(false);
    await expect(screen.getByTestId('status')).toHaveText('Not signed in');
    const missing = await context.waitForScreen({ title: 'Preferences' }, { timeout: 1000 }).then(() => undefined, (error: unknown) => error);
    expect(String(missing)).toContain('no screen with title "Preferences" was open in time; open: "Sign In", "Settings"');
    for (const invalid of [null, 5, { title: 123 }, { url: 123 }, { title: { toString: null } }]) {
      expect(() => context.waitForScreen(invalid as never)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', category: 'test' }));
    }
    // A RegExp made in another realm is one too.
    expect(await (await context.waitForScreen({ title: runInNewContext('/^Settings$/') as RegExp })).title()).toBe('Settings');
    const none = await context.waitForScreen(() => Promise.resolve(), { timeout: 500 }).then(() => undefined, (error: unknown) => error);
    expect(none).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/no new screen was open in time/) });
    expect(await app.evaluate(() => (globalThis as unknown as { testbedState: { settingsOpened: number } }).testbedState.settingsOpened)).toBe(1);
    const failed = new Error('trigger failed');
    const reason = await context.waitForScreen(async () => { throw failed; }).catch((error: unknown) => error);
    expect(reason).toBe(failed);
    expect(await main!.isActive()).toBe(true);
  });

  test('gives a window with no document title the OS window\'s, which is a title it is found by', async ({ app, context }) => {
    await app.open();
    await app.evaluate(({ BrowserWindow }) => {
      const untitled = new BrowserWindow({ show: false, title: 'Inspector' });
      untitled.on('page-title-updated', (event) => event.preventDefault());
      void untitled.loadURL('data:text/html,<h1>No title</h1>');
    });
    const untitled = await context.waitForScreen({ title: 'Inspector' });
    expect(await untitled.title()).toBe('Inspector');
    expect(await (await context.screens())[0]?.title()).toBe('Sign In');
  });

  test('closes a window from its handle, and the one active before it is active again', async ({ app, context, screen }) => {
    await app.open();
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await settings.activate();
    await settings.close();
    expect(await settings.isClosed()).toBe(true);
    expect(await context.screens()).toHaveLength(1);
    expect(await screen.isActive()).toBe(true);
    await expect(screen.getByTestId('status')).toHaveText('Not signed in');
    expect(await settings.activate().then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'ACTION_FAILED' });
    // A trigger that does not return its promise, as JavaScript allows: the window it opens is still waited for.
    const unreturned = await context.waitForScreen((() => {
      void screen.getByRole('button', 'Open settings').tap();
    }) as unknown as () => Promise<void>);
    expect(await unreturned.title()).toBe('Settings');
  });

  test('types into a field inside a closed shadow root', async ({ app, context, screen }) => {
    await app.open();
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    const note = settings.getByRole('textbox', 'Vault note');
    await note.pressSequentially('kept');
    await expect(note).toHaveValue('kept');
  });
});

/** A decoded capture: its width, its pixels rows top to bottom, and how many bytes each takes (3 for RGB, 4 for RGBA). */
interface Image {
  readonly width: number;
  readonly pixels: Uint8Array;
  readonly channels: number;
}

function decode(png: Uint8Array): Image {
  const { width, height, data: pixels } = decodeSync(png);
  return { width, pixels, channels: pixels.length / (width * height) };
}

/** The share of opaque black pixels inside a box given in CSS pixels, a pixel in from each edge so rounding never reaches outside it. */
function blackShare(image: Image, box: { x: number; y: number; width: number; height: number }, scale: number): number {
  const left = Math.ceil(box.x * scale) + 1;
  const top = Math.ceil(box.y * scale) + 1;
  const right = Math.floor((box.x + box.width) * scale) - 1;
  const bottom = Math.floor((box.y + box.height) * scale) - 1;
  let black = 0;
  let total = 0;
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      const at = (row * image.width + column) * image.channels;
      total += 1;
      const opaque = image.channels < 4 || image.pixels[at + 3] === 255;
      if (image.pixels[at] === 0 && image.pixels[at + 1] === 0 && image.pixels[at + 2] === 0 && opaque) black += 1;
    }
  }
  return total === 0 ? 0 : black / total;
}
