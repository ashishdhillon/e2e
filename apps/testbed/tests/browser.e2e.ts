import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { LogEntry, LogStream } from 'e2e';
import { content } from './helpers.ts';

/** The text of each entry `logs` holds now. */
async function texts(logs: LogStream<LogEntry>): Promise<string[]> {
  return (await logs.snapshot()).map((entry) => entry.text);
}

test.describe('browser members on context', { platforms: ['web'], tags: ['browser'] }, () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/browser');
  });

  test('navigation verbs and the URL and title matchers', async ({ screen }) => {
    await expect(screen).toHaveTitle('Browser');

    await screen.navigate('/about');
    await expect(screen).toHaveURL('/about');
    await expect(screen).toHaveTitle('About page');
    expect(await screen.url()).toMatch(/\/about$/);
    expect(await screen.title()).toBe('About page');

    await screen.back();
    await expect(screen).toHaveURL('/browser');
    await screen.forward();
    await expect(screen).toHaveURL(/about$/);
  });

  test('back and forward with no page to go to fail with ACTION_FAILED and keep the URL', async ({ context, screen }) => {
    // A tab the app opens on its destination has no entry either way, on every browser.
    const popup = await context.waitForScreen(async () => {
      await screen.evaluate(() => {
        window.open('/about');
        return null;
      });
    });
    await popup.activate();
    await expect(popup).toHaveURL('/about');

    await expect(popup.back()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the tab has no page to go back to') });
    await expect(popup).toHaveURL('/about');
    await expect(popup.forward()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the tab has no page to go forward to') });
    await expect(popup).toHaveURL('/about');
  });

  test('a negated matcher passes on the first read that sees the negation', async ({ screen }) => {
    // Each save hides the banner and renames the page for 900 ms, then puts both back.
    await screen.navigate(
      content(`<title>Idle</title>
<button onclick="setTimeout(() => { banner.hidden = true; document.title = 'Saving'; }, 200); setTimeout(() => { banner.hidden = false; document.title = 'Idle'; }, 1100)">Save</button>
<p id="banner" role="status">All changes saved</p>`),
    );
    const banner = screen.getByRole('status');
    await screen.getByRole('button', 'Save').tap();
    await expect(banner).not.toBeVisible();
    await expect(banner).toBeVisible();

    await screen.getByRole('button', 'Save').tap();
    await expect(screen).not.toHaveTitle('Idle');
    await expect(screen).toHaveTitle('Idle');
  });

  test('reload runs the page again', async ({ screen }) => {
    await expect(screen.getByLabel('Loads')).toHaveText('loads: 1');
    await screen.reload();
    await expect(screen.getByLabel('Loads')).toHaveText('loads: 2');
  });

  test('an init script runs before the page reads it, from the next load on', async ({ screen, context }) => {
    await expect(screen.getByLabel('Random')).toHaveText('random: unseeded');
    await context.addInitScript((value) => { Math.random = () => value; }, 0.5);
    await screen.reload();
    await expect(screen.getByLabel('Random')).toHaveText('random: seeded');
  });

  test('the viewport size is what the page measures', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 700 });
    await expect(screen.getByLabel('Viewport')).toHaveText('500x700');
    await context.setViewport({ width: 1024, height: 640 });
    await expect(screen.getByLabel('Viewport')).toHaveText('1024x640');
  });

  test('cookies set from the test reach the page and read back', async ({ screen, context }) => {
    await expect(screen.getByLabel('Cookies')).toHaveText('no cookies');

    await context.setCookies([{ name: 'theme', value: 'dark', url: await screen.url() }]);
    await screen.reload();
    await expect(screen.getByLabel('Cookies')).toContainText('theme=dark');
    const theme = (await context.cookies()).find((cookie) => cookie.name === 'theme');
    expect(theme?.value).toBe('dark');
  });

  test('cookies(url) returns only the cookies a request to the URL carries', async ({ app, context }) => {
    const { hostname } = new URL(app.baseUrl);
    await context.setCookies([
      { name: 'everywhere', value: '1', url: app.baseUrl },
      { name: 'scoped', value: '1', domain: hostname, path: '/browser' },
      { name: 'elsewhere', value: '1', domain: 'other.example', path: '/' },
      { name: 'encrypted', value: '1', domain: 'shop.example', path: '/', secure: true },
      { name: 'shared', value: '1', domain: '.shop.example', path: '/' },
    ]);
    const names = async (urls?: string | string[]) => (await context.cookies(urls)).map((cookie) => cookie.name).toSorted();

    expect(await names(app.baseUrl)).toEqual(['everywhere']);
    expect(await names('/browser')).toEqual(['everywhere', 'scoped']);
    expect(await names('/browsers')).toEqual(['everywhere']);
    expect(await names('http://shop.example/')).toEqual(['shared']);
    expect(await names('https://shop.example/')).toEqual(['encrypted', 'shared']);
    expect(await names('http://api.shop.example/')).toEqual(['shared']);
    expect(await names(['http://other.example/', '/browser'])).toEqual(['elsewhere', 'everywhere', 'scoped']);
    expect(await names()).toEqual(['elsewhere', 'encrypted', 'everywhere', 'scoped', 'shared']);
  });

  test('app.logs and app.errors read the console and uncaught errors, and watch() and subscribe() what arrives after it, across a restart', async ({ app, screen }) => {
    await screen.navigate(content(`<script>
console.log('ready');
console.warn('slow');
console.debug('details');
setTimeout(() => { throw new TypeError('thrown'); });
</script>`));

    await expect.poll(async () => (await app.errors.snapshot()).map(({ name, message }) => `${name}: ${message}`)).toEqual(['TypeError: thrown']);
    expect((await app.errors.snapshot())[0]?.stack).toContain('TypeError: thrown');
    expect((await app.logs.snapshot()).map(({ level, text }) => `${level} ${text}`)).toEqual(['info ready', 'warning slow', 'debug details']);
    expect((await app.logs.snapshot())[0]?.location).toEqual({ url: expect.stringContaining('/content?html='), line: 2, column: 9 });

    const later = app.logs.watch();
    const delivered: string[] = [];
    later.subscribe((entry) => delivered.push(entry.text));
    await app.open({ restart: true });
    await screen.evaluate(() => {
      console.log('after restart');
      return null;
    });

    await expect.poll(() => texts(later)).toEqual(['after restart']);
    expect(delivered).toEqual(['after restart']);
    expect(await texts(app.logs)).toEqual(['ready', 'slow', 'details', 'after restart']);
  });

  test('a background tab keeps its own screen.logs and screen.errors, read without showing it and after it closes', async ({ app, screen, context }) => {
    const second = await context.newScreen();
    await second.navigate(content("<script>console.warn('second tab'); setTimeout(() => { throw new Error('second tab'); });</script>"));

    await expect.poll(async () => (await second.errors.snapshot()).map((error) => error.message)).toEqual(['second tab']);
    expect(await texts(second.logs)).toEqual(['second tab']);
    expect(await texts(app.logs)).toEqual(['second tab']);
    expect(await screen.logs.snapshot()).toEqual([]);
    expect(await screen.errors.snapshot()).toEqual([]);
    await expect(screen).toHaveURL('/browser');

    await second.close();

    expect(await texts(second.logs)).toEqual(['second tab']);
    expect((await second.errors.snapshot()).map((error) => error.message)).toEqual(['second tab']);
  });

  test('failOnAppError passes a test whose page threw nothing', { failOnAppError: true }, async ({ app }) => {
    expect(await app.errors.snapshot()).toEqual([]);
  });

  test('failOnAppError fails a test whose closed tab threw', { failOnAppError: true }, async ({ app, context }) => {
    const second = await context.newScreen();
    await second.navigate(content("<script>setTimeout(() => { throw new Error('thrown on purpose'); });</script>"));
    await expect.poll(async () => (await app.errors.snapshot()).length).toBe(1);
    await second.close();

    test.fail('the tab throws on purpose, and failOnAppError fails the test for it');
  });
});

test('app.logs and app.errors start empty and stay separate for each client', { platforms: ['web'], tags: ['browser'] }, async ({ app, screen, launch }) => {
  expect(await app.logs.snapshot()).toEqual([]);
  expect(await app.errors.snapshot()).toEqual([]);

  await screen.navigate('/browser');
  await screen.evaluate(() => {
    console.log('default context');
    return null;
  });
  await expect.poll(() => texts(app.logs)).toEqual(['default context']);

  const other = await launch({ name: 'other' });
  expect(await other.app.logs.snapshot()).toEqual([]);
  await other.screen.navigate('/browser');
  await other.screen.evaluate(() => {
    console.log('other context');
    return null;
  });

  await expect.poll(() => texts(other.app.logs)).toEqual(['other context']);
  expect(await texts(app.logs)).toEqual(['default context']);
  await other.dispose();
});

test('the browser names its engine and reports a version before any page opens', { platforms: ['web'], tags: ['browser'] }, async ({ context }) => {
  expect(['chromium', 'firefox', 'webkit']).toContain(context.metadata.browser);
  expect(context.metadata.version).toMatch(/^\d+(\.\d+)*$/);
});

test('a test skips on the browsers it does not cover', { platforms: ['web'], tags: ['browser'] }, async ({ context }) => {
  test.skip(context.metadata.browser !== 'chromium', 'covers Chromium only');
  expect(context.metadata.browser).toBe('chromium');
});

// A serial group's members share one session, each under an attempt id of its own.
test.describe('browser identity in a serial group', { serial: true, platforms: ['web'], tags: ['browser'] }, () => {
  let first = '';

  test('the first member reads the identity', ({ context }) => {
    expect(['chromium', 'firefox', 'webkit']).toContain(context.metadata.browser);
    first = context.metadata.version;
  });

  test('the second member reads the same browser', ({ context }) => {
    expect(context.metadata.version).toBe(first);
  });
});

test('offline fails the page\'s requests and navigations until the test goes back online', { platforms: ['web'], tags: ['browser'] }, async ({ screen, context }) => {
  await screen.navigate('/browser');
  await expect(screen.getByLabel('Network')).toHaveText('online');
  await context.setNetwork('offline');
  await expect(screen.getByLabel('Network')).toHaveText('offline');
  await screen.getByRole('button', 'Ping').tap();
  await expect(screen.getByLabel('Ping')).toHaveText('no answer');
  const failure = await screen.reload().then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ code: 'ACTION_FAILED' });
  await context.setNetwork('online');
  await screen.navigate('/browser');
  await expect(screen.getByLabel('Network')).toHaveText('online');
  await screen.getByRole('button', 'Ping').tap();
  await expect(screen.getByLabel('Ping')).toHaveText('answered');
});

test('emulated media reaches the page\'s own @media rules, from the first paint on', { platforms: ['web'], tags: ['browser'] }, async ({ app, screen, context }) => {
  await context.emulateMedia({ colorScheme: 'dark' });
  await screen.navigate('/browser');
  await expect(screen.getByLabel('Media')).toHaveText('dark, full motion');
  await context.emulateMedia({ reducedMotion: 'reduce' });
  await expect(screen.getByLabel('Media')).toHaveText('dark, reduced motion');
  await app.close();
  await app.open();
  await screen.navigate('/browser');
  await expect(screen.getByLabel('Media')).toHaveText('dark, reduced motion');
  await context.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await expect(screen.getByLabel('Media')).toHaveText('light, full motion');
});
