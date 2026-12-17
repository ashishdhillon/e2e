import { surfaceOf, test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

const RECEIPT = content(`<title>Receipt</title>
<h1>Receipt</h1>
<label>Note <input id="note"></label>
<button onclick="opener.document.getElementById('status').textContent = 'Paid: ' + note.value">Confirm</button>`);

const CHECKOUT = content(`<title>Checkout</title>
<button onclick="window.open('${RECEIPT}')">Pay</button>
<p id="status" role="status">Unpaid</p>`);

test.describe('context screens', { platforms: ['web'] }, () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate(CHECKOUT);
  });

  test('applies a viewport override only to the named client', async ({ screen, context, launch }) => {
    const width = await screen.evaluate(() => innerWidth);
    const viewport = { width: width === 390 ? 420 : 390, height: 844 };
    await using other = await launch({ name: 'narrow', overrides: { viewport } });
    await other.screen.navigate(CHECKOUT);
    const primary = surfaceOf(context);
    const sibling = surfaceOf(other);
    if (primary && sibling) expect(primary.context() === sibling.context()).toBe(false);
    expect(await other.screen.evaluate(() => innerWidth)).toBe(viewport.width);
    await other.screen.evaluate(() => {
      localStorage.setItem('context-owner', 'narrow');
      return null;
    });
    expect(await screen.evaluate(() => localStorage.getItem('context-owner'))).toBeNull();
    await other.dispose();
    if (sibling) expect(() => sibling.page()).toThrow();
    expect(await screen.title()).toBe('Checkout');
    expect(await screen.evaluate(() => innerWidth)).toBe(width);
  });

  test('fails as ACTION_FAILED when the trigger opens no screen', async ({ screen, context }) => {
    const waiting = context.waitForScreen(() => screen.getByRole('status').tap(), { timeout: 400 });
    await expect(waiting).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('no new screen was open in time') });
  });

  test('drives a popup as its own screen while screen stays on the opener', async ({ screen, context }) => {
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    // A popup is listed once its navigation commits, which is before its document has a title.
    await expect.poll(() => popup.title()).toBe('Receipt');
    expect(await popup.url()).toContain('/content?html=');
    // Opening it did not make it the active tab.
    await expect(screen).toHaveTitle('Checkout');
    expect([await screen.isActive(), await popup.isActive()]).toEqual([true, false]);
    // A matcher finds the open popup by its URL or title, and waits for one that is not open yet.
    expect((await context.waitForScreen({ title: 'Receipt', url: /\/content\?html=/ })) === popup).toBe(true);
    await expect(context.waitForScreen({ title: 'Refund' }, { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('no screen with title "Refund" was open in time; open: "Checkout", "Receipt"'),
    });
    await popup.getByRole('textbox', 'Note').fill('order 7');
    await popup.getByRole('button', 'Confirm').tap();

    await popup.activate();
    expect([await screen.isActive(), await popup.isActive()]).toEqual([false, true]);
    await expect(popup).toHaveTitle('Receipt');
    // The popup is the active tab, and `screen` still reads the opener.
    await expect(screen.getByRole('status')).toHaveText('Paid: order 7');
    await expect(screen.getByRole('heading', 'Receipt')).toHaveCount(0);
    expect(await screen.title()).toBe('Checkout');
    const opener = await context.waitForScreen({ title: 'Checkout' });
    expect(opener === screen).toBe(false);
    expect((await context.screens()).map((each) => (each === opener ? 'screen' : each === popup ? 'popup' : 'other'))).toEqual(['screen', 'popup']);
    expect((await context.screens({ title: /^Rec/ })).map((each) => each === popup)).toEqual([true]);

    await popup.close();
    expect(await popup.isClosed()).toBe(true);
    expect((await context.screens()).map((each) => each === opener)).toEqual([true]);
    await expect(screen).toHaveTitle('Checkout');
    await expect(screen.getByRole('status')).toHaveText('Paid: order 7');
  });

  test('types into the screen it is called on, whichever tab is active', async ({ screen, context }) => {
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('textbox', 'Note').focus();
    await popup.keyboard.type('by keys');
    await popup.keyboard.press('Backspace');
    await expect(popup.getByRole('textbox', 'Note')).toHaveValue('by key');
  });
});

const OTHER_TAB = content(`<title>Other</title>
<section data-testid="box"><span>Other</span><button onclick="this.textContent = 'Tapped'">Act</button></section>`);

const FIRST_TAB = content(`<title>Main</title>
<button onclick="window.open('${OTHER_TAB}')">Open</button>
<section data-testid="box"><span>Main</span><button onclick="this.textContent = 'Tapped'">Act</button></section>`);

test.describe('a locator built on a screen\'s locator', { platforms: ['web'] }, () => {
  test('reads and acts on the screen its part came from, while another tab is active', async ({ screen, context }) => {
    await screen.navigate(FIRST_TAB);
    const other = await context.waitForScreen(() => screen.getByRole('button', 'Open').tap());
    await other.activate();
    await expect(other).toHaveTitle('Other');

    const first = screen.getByTestId('box');
    // The other tab is active, but a selector within `screen`'s locator keeps the first tab, as `within.locator(selector)` would.
    await expect(screen.locator('span', { within: first })).toHaveText('Main');
    await screen.locator('button', { within: first }).tap();
    await expect(screen.getByRole('button', 'Tapped')).toHaveCount(1);
    await expect(other.getByRole('button', 'Act')).toHaveCount(1);
    // A held screen's selector reads that screen, and refuses a part from another one.
    await expect(other.locator('span', { within: other.getByTestId('box') })).toHaveText('Other');
    expect(() => other.locator('span', { within: first })).toThrow(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
    // `filter({ has })` and `or` keep the screen their parts name.
    await expect(screen.locator('section').filter({ has: screen.getByText('Main') })).toHaveCount(1);
    await expect(screen.locator('h1').or(first.getByText('Main'))).toHaveText('Main');
  });
});
