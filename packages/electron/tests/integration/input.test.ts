/**
 * Pointer and keyboard input in the app's windows: gestures in a hidden
 * window, and keys that time out in one window without reaching another.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, noInspectorBinary, oneWindow } from './app.ts';

/** A page that writes each pointer event it gets into its <output>, and drops the source on the target when a drag ends there. */
const POINTER_PAD = `<title>Pad</title><body style="margin:0;height:3000px">
  <div id="source" style="width:60px;height:60px;background:red">Source</div>
  <div id="target" style="width:60px;height:60px;margin-top:20px;background:blue">Target</div>
  <output></output>
  <script>
    const log = (line) => { document.querySelector('output').textContent += line + ' '; };
    let held;
    addEventListener('mousemove', () => log('move'), { once: true });
    document.getElementById('source').addEventListener('mouseover', () => log('hover'), { once: true });
    addEventListener('mousedown', (event) => { held = event.target.id; log('down'); });
    addEventListener('mouseup', (event) => { log(held === 'source' && event.target.id === 'target' ? 'dropped' : 'up'); held = undefined; });
    addEventListener('scroll', () => log('scrolled'), { once: true });
  </script></body>`;

describe('pointer input in a hidden window', () => {
  // On Linux a hidden window draws no frames of its own, so a gesture that waits on one would never end. The binary below is a shell script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('completes pointer gestures in a hidden window of an app with no inspector', async () => {
    await using context = await launchApp(oneWindow(POINTER_PAD), {}, {
      executable: noInspectorBinary(),
    });
    await context.app.open();
    const { screen } = context;

    await expect(context.app.evaluate(() => 1)).rejects.toThrow(/opened no inspector/);

    await screen.mouse.move(200, 200);
    await screen.getByText('Source').hover();
    await screen.getByText('Source').longPress({ duration: 100 });
    await screen.getByText('Source').dragTo(screen.getByText('Target'));
    await screen.swipe({ direction: 'down' });

    await expect(screen.getByRole('status')).toHaveText('move hover down up down dropped scrolled');
  });

  // Linux only, where showing the window puts it on a virtual display: on macOS it would take the developer's screen.
  it.skipIf(process.platform !== 'linux')('scrolls a hidden window with the mouse wheel, and again once it is shown', async () => {
    const page = '<title>Scroll</title><body style="height: 5000px"><output>0</output><script>addEventListener(\'wheel\', () => { const output = document.querySelector(\'output\'); output.textContent = Number(output.textContent) + 1; })</script>';
    await using context = await launchApp(oneWindow(page));
    await context.app.open();
    const { screen } = context;

    // The wheel waits for the window's next frame, so the page has the event when it resolves. The scroll can come later.
    await screen.mouse.wheel(0, 100);
    expect(await screen.getByRole('status').textContent()).toBe('1');
    await expect.poll(() => screen.evaluate(() => scrollY)).toBeGreaterThan(0);
    const scrolled = await screen.evaluate(() => scrollY);

    await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show());
    await screen.mouse.wheel(0, 100);
    expect(await screen.getByRole('status').textContent()).toBe('2');
    await expect.poll(() => screen.evaluate(() => scrollY)).toBeGreaterThan(scrolled);
  });
});

describe('held input across windows', () => {
  it('leaves no modifier held in other windows after a key press times out on a busy window', async () => {
    const page = (title: string) => JSON.stringify(dataUrl(`<title>${title}</title><input aria-label="Field" value="abc">`));
    await using context = await launchApp(`app.whenReady().then(async () => {
  await new BrowserWindow({ show: false }).loadURL(${page('First')});
  await new BrowserWindow({ show: false }).loadURL(${page('Second')});
});`);
    await context.app.open();
    const first = context.screen;
    const second = await context.waitForScreen({ title: 'Second' });

    await first.getByRole('textbox').focus();
    await first.evaluate(() => document.querySelector('input')?.setSelectionRange(3, 3));

    // The page says it is busy from inside the loop's own script, so the chord starts only once the page has stopped answering.
    void second.evaluate(() => {
      console.log('busy');
      const end = Date.now() + 5000;

      while (Date.now() < end) {
        // A page that answers nothing for five seconds.
      }
    }).catch(() => undefined);
    await expect.poll(async () => (await context.app.logs.snapshot()).map((entry) => entry.text)).toContain('busy');

    await expect(second.keyboard.press('Control+A', { timeout: 120 })).rejects.toThrow(/may have reached the app/);

    await first.keyboard.type('x');

    await expect(first.getByRole('textbox')).toHaveValue('abcx');
  });
});
