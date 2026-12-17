/** Held keyboard input through web screen hooks and native DOM events. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { driverOf, openHandle, startWorker, testPage, type OpenedHandle, type Driver, type AnyWorker } from '../helpers/harness.ts';
describe('held keyboard input', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let browser: Driver;
  beforeAll(async () => {
    ({ worker } = await startWorker());
  });
  beforeEach(async () => {
    opened = await openHandle(worker);
    const page = await testPage(opened.handle);
    await page.setContent('<h1 id="events"></h1>');
    browser = driverOf(opened.handle);
    await browser.shown.evaluate(() => {
      for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => {
        if (!(event instanceof KeyboardEvent)) return;
        const output = document.querySelector('#events');
        if (output !== null) output.textContent += `${event.type}|${event.key}|${event.shiftKey}|${event.repeat};`;
      });
      return null;
    });
  });
  afterEach(async () => { await opened.close(); });
  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5000) });
  });
  it('keeps a modifier held across another key and releases it for later input', async () => {
    await browser.shown.keyboard.down('Shift');
    await browser.shown.keyboard.press('KeyB');
    await browser.shown.keyboard.up('Shift');
    await browser.shown.keyboard.press('KeyB');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toContain('keydown|B|true|false;');
    expect(events).toContain('keyup|Shift|false|false;');
    expect(events).toContain('keydown|b|false|false;');
  });
  it('marks a second down as repeat and a later release ends the held sequence', async () => {
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.up('a');
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.up('a');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe('keydown|a|false|false;keydown|a|false|true;keyup|a|false|false;keydown|a|false|false;keyup|a|false|false;');
  });
});
