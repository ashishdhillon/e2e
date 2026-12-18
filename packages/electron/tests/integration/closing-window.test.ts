/** Clicks, checks, and key presses that close their own window, on a real app through the public `launch(electron())` API. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type Context, type PreparedEngine } from '@e2e-dev/core';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const OPENER = `<title>Opener</title><button onclick="window.open('popup.html')">Open</button>`;

// Each control closes the window a different way: on click, on mousedown, on its change, on a timer after it refuses
// its click, at once as it refuses its click, on mousedown before its click, as its app saves it, on a timer after its
// app undoes its change, at once as its app undoes its change, as its app saves it again later, in its click handler,
// in its input handler, in a click handler on its root as a React app's, as it takes focus, and on a Shift keydown. ShadowCloseOnChange,
// LabelCloseOnChange, and RadioCloseOnChange close it on their change from a shadow root, through its label, and as a radio. UndoOnDocument and
// UndoOnWindow are undone and closed by a change listener on the document and on the window, and AriaThenUndo sets aria-checked in its
// click handler before its change handler undoes it. RefuseAfterOther clicks Other, whose change bubbles while it reads as checked, then
// refuses its own click and closes it. RevertLater and RestoreLater add a window change listener in their click handler that
// sets them back and closes it. SendOwnChange sends itself a change in its click handler, then refuses the click and closes
// it. ClickAgain undoes its first change and clicks itself again, and that click's handler adds a window change listener that
// sets it back and closes it. ClickOnHover and AriaClickOnHover click themselves from script on hover and reset before
// the trusted click closes the window, and AcceptBehind's label cancels the click and clicks its box from script before
// resetting and closing it. SaveAndLeave removes itself as its
// app saves it, with its window still open. Quit asks the app to quit, and keeps its window busy so the input is still on its way when the
// app closes the window.
const POPUP = `<title>Popup</title>
<style>body { margin: 0 } button { display: block; border: 0; width: 200px; height: 60px }</style>
<button onclick="window.close()">CloseOnClick</button>
<button onmousedown="window.close()">CloseOnMouseDown</button>
<input type="checkbox" aria-label="CloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">
<input type="checkbox" aria-label="RefuseAndClose" onclick="event.preventDefault(); window.close()">
<input type="checkbox" aria-label="RefuseAfterOther" onclick="document.getElementById('other').click(); event.preventDefault(); window.close()">
<input type="checkbox" id="other" aria-label="Other">
<input type="checkbox" aria-label="RevertLater" onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">
<input type="checkbox" aria-label="RestoreLater" checked onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">
<input type="checkbox" aria-label="SendOwnChange" onclick="this.dispatchEvent(new Event('change', { bubbles: true })); event.preventDefault(); window.close()">
<input type="checkbox" aria-label="ClickAgain" onchange="if (this.dataset.again) return; this.dataset.again = 'yes'; this.checked = false; this.click()" onclick="if (this.dataset.again) window.addEventListener('change', () => { this.checked = false; window.close(); }, { once: true })">
<input type="checkbox" aria-label="CheckedCloseOnChange" checked onchange="window.close()">
<input type="checkbox" aria-label="CloseOnPress" onmousedown="window.close()">
<div role="checkbox" aria-checked="false" aria-label="SaveThenClose" tabindex="0" onclick="setTimeout(() => { this.setAttribute('aria-checked', 'true'); window.close(); }, 300)">Save</div>
<input type="checkbox" aria-label="UndoThenClose" onchange="this.checked = false; setTimeout(() => window.close(), 300)">
<input type="checkbox" aria-label="UndoAndClose" onchange="this.checked = false; window.close()">
<div role="checkbox" aria-checked="false" aria-label="SaveLaterThenClose" tabindex="0" onclick="this.setAttribute('aria-checked', 'true'); queueMicrotask(() => { this.setAttribute('aria-checked', 'false'); setTimeout(() => { this.setAttribute('aria-checked', 'true'); window.close(); }, 300); })">SaveLater</div>
<input type="checkbox" aria-label="ClickOnHover" onmouseover="if (this.dataset.hovered) return; this.dataset.hovered = 'yes'; this.click(); this.checked = false" onclick="if (event.isTrusted) { event.preventDefault(); window.close(); }">
<input id="behind" type="checkbox"><label for="behind" onclick="event.preventDefault(); behind.click(); behind.checked = false; window.close()">AcceptBehind</label>
<div role="checkbox" aria-checked="false" aria-label="AriaClickOnHover" tabindex="0" onmouseover="if (this.dataset.hovered) return; this.dataset.hovered = 'yes'; this.click()" onmousedown="this.setAttribute('aria-checked', 'false')" onclick="if (event.isTrusted) { window.close(); } else { this.setAttribute('aria-checked', 'true'); }">AriaHover</div>
<div role="checkbox" aria-checked="false" aria-label="SaveAndLeave" tabindex="0" onclick="this.setAttribute('aria-checked', 'true'); this.remove()">Leave</div>
<input type="checkbox" aria-label="CloseInClickHandler" onclick="window.close()">
<input type="checkbox" aria-label="CloseInInputHandler" oninput="window.close()">
<div id="root"><input type="checkbox" aria-label="CloseInDelegatedHandler"></div>
<input aria-label="CloseOnFocus" onfocus="window.close()">
<div id="shadow"></div>
<label><input type="checkbox" onchange="window.close()">LabelCloseOnChange</label>
<input type="radio" aria-label="RadioCloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="UndoOnDocument">
<input type="checkbox" aria-label="UndoOnWindow">
<input type="checkbox" aria-label="AriaThenUndo" onclick="this.setAttribute('aria-checked', String(this.checked))" onchange="this.checked = false; window.close()">
<button onmousedown="quit()" onkeydown="quit()">Quit</button>
<script>
addEventListener('keydown', (event) => event.key === 'Shift' && window.close());
document.getElementById('root').addEventListener('click', (event) => event.target.getAttribute('aria-label') === 'CloseInDelegatedHandler' && window.close());
document.getElementById('shadow').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" aria-label="ShadowCloseOnChange" onchange="window.close()">';
for (const [target, name] of [[document, 'UndoOnDocument'], [window, 'UndoOnWindow']]) {
  target.addEventListener('change', (event) => {
    if (event.target.getAttribute('aria-label') !== name) return;
    event.target.checked = false;
    window.close();
  });
}
function quit() {
  document.title = 'Quit';
  const end = Date.now() + 1000;
  while (Date.now() < end);
}
</script>`;

const MAIN = `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.on('web-contents-created', (_event, contents) => contents.on('page-title-updated', (_event, title) => title === 'Quit' && app.quit()));
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400 }).loadFile('opener.html'));
`;

describe('a window closed by its own input on Electron', () => {
  let directory = '';
  let host: PreparedEngine<ReturnType<typeof electron>>;

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-closing-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'opener.html'), OPENER);
    writeFileSync(path.join(directory, 'popup.html'), POPUP);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'closing-test', main: 'main.js' }));
    host = prepare(electron({ executablePath: electronBinary() }), { app: { appPath: '.' }, cwd: directory });
  });

  afterAll(async () => {
    await host?.dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  type Session = Context<ReturnType<typeof electron>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /**
   * Opens the popup once per input, runs the input on it, and waits until only the opener is left. An input that
   * closes its window can be done before the window's close reaches the engine, so the popup can still be listed.
   */
  async function closeWith(inputs: [string, (popup: Popup) => Promise<void>][]): Promise<void> {
    await using session = await launch(host);
    await session.app.open();
    for (const [name, input] of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      await expect.poll(async () => (await session.screens()).length, { message: name }).toBe(1);
    }
  }

  it('treats a click or a key press that closes its own window as done', async () => {
    await closeWith([
      ['click()', (popup) => popup.getByRole('button', 'CloseOnClick').click()],
      ['click() on mousedown', (popup) => popup.getByRole('button', 'CloseOnMouseDown').click()],
      ['dblclick()', (popup) => popup.getByRole('button', 'CloseOnClick').dblclick()],
      ['click() with Shift', (popup) => popup.getByRole('button', 'CloseOnClick').click({ modifiers: ['Shift'] })],
      ["press('Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Enter')],
      ["press('Shift+Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Shift+Enter')],
      ['tapAt() on mousedown', (popup) => popup.tapAt({ x: 100, y: 90 })],
    ]);
  });

  it('treats a check or an uncheck whose change closes its own window as done', async () => {
    await closeWith([
      ['check()', (popup) => popup.getByRole('checkbox', 'CloseOnChange').check()],
      ['uncheck()', (popup) => popup.getByRole('checkbox', 'CheckedCloseOnChange').uncheck()],
      ['check() saved later', (popup) => popup.getByRole('checkbox', 'SaveThenClose').check()],
      ['check() undone, then saved later', (popup) => popup.getByRole('checkbox', 'SaveLaterThenClose').check()],
      ['check() closing in its click handler', (popup) => popup.getByRole('checkbox', 'CloseInClickHandler').check()],
      ['check() closing in its input handler', (popup) => popup.getByRole('checkbox', 'CloseInInputHandler').check()],
      ['check() closing in a click handler on its root', (popup) => popup.getByRole('checkbox', 'CloseInDelegatedHandler').check()],
      ['check() in a shadow root', (popup) => popup.getByRole('checkbox', 'ShadowCloseOnChange').check()],
      ['check() on its label', (popup) => popup.getByText('LabelCloseOnChange').check()],
      ['check() on a radio', (popup) => popup.getByRole('radio', 'RadioCloseOnChange').check()],
    ]);
  });

  it('fails a check whose app undoes the change as it closes the window, in its own change handler or one on the document or window', async () => {
    await using session = await launch(host);
    await session.app.open();
    for (const name of ['UndoThenClose', 'UndoAndClose', 'UndoOnDocument', 'UndoOnWindow', 'AriaThenUndo']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check(), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length).toBe(1);
    }
  });

  it('checks a custom box that removes itself as its app saves it, with no error in the app', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.getByRole('checkbox', 'SaveAndLeave').check();
    expect(await popup.getByRole('checkbox', 'SaveAndLeave').count()).toBe(0);
    expect(await session.app.errors.snapshot()).toEqual([]);
  });

  it('fails a check whose box refuses the click as its window closes, or whose window closes before the click lands', async () => {
    await using session = await launch(host);
    await session.app.open();
    for (const name of ['RefuseThenClose', 'RefuseAndClose', 'CloseOnPress', 'RefuseAfterOther']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check(), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length).toBe(1);
    }
  });

  it('fails a check or an uncheck whose click handler adds a window change listener that sets it back and closes its window', async () => {
    await using session = await launch(host);
    await session.app.open();
    for (const [name, act] of [['RevertLater', 'check'], ['RestoreLater', 'uncheck']] as const) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name)[act](), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length).toBe(1);
    }
  });

  it('fails a check whose click handler sends its own change and cancels the click, whose change sets off a second click that adds a window change listener setting it back, or whose hover or label clicks it from script before closing, as its window closes', async () => {
    await using session = await launch(host);
    await session.app.open();
    for (const [name, check] of [
      ['SendOwnChange', (popup: Popup) => popup.getByRole('checkbox', 'SendOwnChange').check()],
      ['ClickAgain', (popup: Popup) => popup.getByRole('checkbox', 'ClickAgain').check()],
      ['ClickOnHover', (popup: Popup) => popup.getByRole('checkbox', 'ClickOnHover').check()],
      ['AcceptBehind', (popup: Popup) => popup.getByText('AcceptBehind').check()],
      ['AriaClickOnHover', (popup: Popup) => popup.getByRole('checkbox', 'AriaClickOnHover').check()],
    ] as const) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(check(popup), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length).toBe(1);
    }
  });

  it('fails a key press whose element closes its window as it takes focus, before the key is sent', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('textbox', 'CloseOnFocus').press('a')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a click or a key press whose app quits under it', async () => {
    for (const [name, input] of [
      ['click()', (popup: Popup) => popup.getByRole('button', 'Quit').click()],
      ["press('Enter')", (popup: Popup) => popup.getByRole('button', 'Quit').press('Enter')],
    ] as const) {
      await using session = await launch(host);
      await session.app.open();
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(input(popup), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it('fails a click or a key press on a window that closed before it', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const button = popup.getByRole('button', 'CloseOnClick');
    await popup.evaluate(() => {
      setTimeout(() => window.close());
      return null;
    });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
    await expect(button.click({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
    await expect(button.press('Enter', { timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
  });
});
