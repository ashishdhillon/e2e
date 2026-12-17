/**
 * What a test does on a window's page and what the page shows after it:
 * taps, checks, fills, and file uploads, and how each says why when the
 * page undoes or refuses it.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, oneWindow, REFUSAL_WAIT, tempFolder } from './app.ts';

const NOTE = { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') };

describe('a tap', () => {
  it('taps a button far down a page in a zoomed window', async () => {
    const page = '<body style="margin:0"><div style="height:30000px"></div><button style="height:12px" onclick="document.querySelector(\'output\').textContent = \'Tapped\'">Far</button><output></output></body>';
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { zoomFactor: 1.5 } }).loadURL(${JSON.stringify(dataUrl(page))}));`);
    await context.app.open();

    await context.screen.getByRole('button').tap();

    await expect(context.screen.getByRole('status')).toHaveText('Tapped');
  });

  it('reads and acts on the document a javascript: link puts in place', async () => {
    const replacement = '<title>Replacement</title><label><input type=checkbox>After</label>';
    await using context = await launchApp(oneWindow(`<a href="javascript:'${replacement}'">Replace</a>`));
    await context.app.open();

    await context.screen.getByRole('link', 'Replace').tap();
    await expect(context.screen).toHaveTitle('Replacement');

    expect((await context.screen.tree()).split('\n')[0]).toContain('Replacement');

    await context.screen.getByRole('checkbox', 'After').check();

    await expect(context.screen.getByRole('checkbox', 'After')).toBeChecked();
    await expect(context.screen.getByRole('link')).toHaveCount(0);
  });
});

describe('check()', () => {
  it('checks a switch defined by ElementInternals, a role list, or an upper-case aria-checked, and leaves a checked one alone', async () => {
    const page = `<body>
      <x-switch tabindex="0" style="display:block;width:40px;height:20px">Internal</x-switch>
      <div role="switch checkbox" aria-checked="false" tabindex="0" style="width:40px;height:20px" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')); log('Listed ' + this.getAttribute('aria-checked'))">Listed</div>
      <div role="checkbox" aria-checked="TRUE" tabindex="0" style="width:40px;height:20px" onclick="log('Upper clicked')">Upper</div>
      <output></output>
      <script>
        const log = (line) => { document.querySelector('output').textContent += line + '; '; };
        customElements.define('x-switch', class extends HTMLElement {
          constructor() {
            super();
            const internals = this.attachInternals();
            internals.role = 'switch';
            internals.ariaChecked = 'false';
            this.addEventListener('click', () => {
              internals.ariaChecked = String(internals.ariaChecked !== 'true');
              log('Internal ' + internals.ariaChecked);
            });
          }
        });
      </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    // A role an element gives itself through its internals is Chromium's alone, so the element is found by its text.
    await context.screen.getByText('Internal').check();
    await context.screen.getByRole('switch', 'Listed').check();
    await context.screen.getByRole('checkbox', 'Upper').check();

    await expect(context.screen.getByRole('switch', 'Listed')).toBeChecked();
    await expect(context.screen.getByRole('status')).toHaveText('Internal true; Listed true;');
  });

  it('checks the control that a label\'s text names, and reports why when the page undoes the click', async () => {
    const page = `<body>
      <label><input type="checkbox">Plain</label>
      <label><input type="checkbox" aria-disabled="true">Locked</label>
      <input type="checkbox" id="kept"><label for="kept" onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))">Kept</label>
      <label onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))"><input type="checkbox">Wrapped</label>
      <ul><li><label><input type="checkbox" onchange="document.querySelector('output').textContent = 'done ' + this.checked; this.closest('li').remove()">Buy milk</label></li>
      <li><input type="checkbox" id="eggs" onchange="this.closest('li').remove()"><label for="eggs">Buy eggs</label></li></ul>
      <input type="checkbox" id="swap" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'swap' }))"><label for="swap">Swap</label>
      <input type="checkbox" id="taken" onchange="this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'taken' }))"><label for="taken">Taken</label>
      <label><input type="checkbox" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', checked: true }))">Clone</label>
      <input type="checkbox" id="saved" onchange="this.replaceWith(Object.assign(document.createElement('span'), { textContent: 'Saved' }))"><label for="saved">Save</label>
      <input type="checkbox" aria-label="Reset" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', ariaLabel: 'Reset again' }))">
      <output></output></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();
    const { screen } = context;

    await screen.getByText('Plain').check();
    await expect(screen.getByRole('checkbox', 'Plain')).toBeChecked();

    // The label is enabled. The checkbox it names is not, and a click on the label would toggle it.
    await expect(screen.getByText('Locked').check(REFUSAL_WAIT)).rejects.toThrow(/the control its label names is disabled/);
    await expect(screen.getByRole('checkbox', 'Locked')).not.toBeChecked();

    // The label cancels the click and puts a copy of itself in its place: the checkbox it names is still unchecked.
    await expect(screen.getByText('Kept').check(REFUSAL_WAIT)).rejects.toThrow(/did not check it/);
    await expect(screen.getByRole('checkbox', 'Kept')).not.toBeChecked();

    // The same with a label that wraps its checkbox: the checkbox leaves the page with the label, unchecked once the click is cancelled.
    await expect(screen.getByText('Wrapped').check()).rejects.toThrow(/did not check it/);

    // A todo list removes the row, label and box, once the box is checked: the click took.
    await screen.getByText('Buy milk').check();
    await expect(screen.getByRole('status')).toHaveText('done true');
    await screen.getByText('Buy eggs').check();
    await expect(screen.getByText('Buy eggs')).toHaveCount(0);

    // The label stays and names a new box: that box is read, as the page shows it, whatever the one that left was.
    await expect(screen.getByText('Swap').check()).rejects.toThrow(/the control its label names now is unchecked/);
    await expect(screen.getByText('Taken').check()).rejects.toThrow(/the control its label names now is unchecked/);

    await screen.getByText('Clone').check();
    await expect(screen.getByRole('checkbox', 'Clone')).toBeChecked();

    // The label stays and its box, checked, gives way to a "Saved": the click took.
    await screen.getByText('Save', { exact: true }).check();
    await expect(screen.getByText('Saved')).toHaveCount(1);

    // The box itself, clicked and replaced by an unchecked one.
    await expect(screen.getByRole('checkbox', 'Reset').check()).rejects.toThrow(/did not check it: it left the page unchecked/);
  });
});

describe('fill()', () => {
  it('clears an empty element in an editing host without deleting the text after it', async () => {
    await using context = await launchApp(oneWindow('<body><div id="editor" contenteditable>Before <span data-testid="part"></span> after</div></body>'));
    await context.app.open();
    const editorText = () => context.screen.evaluate(() => document.getElementById('editor')?.textContent);

    await context.screen.getByTestId('part').clear();

    expect(await editorText()).toBe('Before  after');

    // A comment inside the element leaves the same caret.
    await context.screen.evaluate(() => document.querySelector('[data-testid="part"]')?.append(document.createComment('note')));
    await context.screen.getByTestId('part').clear();

    expect(await editorText()).toBe('Before  after');
  });

  it('refuses to fill a field behind a modal through a label inside the modal', async () => {
    const page = `<body><input id="due" type="date" value="2026-01-02" oninput="document.querySelector('output').textContent = 'written'"><output>none</output><dialog id="modal"><label for="due">Due</label></dialog>
      <script>document.getElementById('modal').showModal()</script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByText('Due').fill('2026-03-04', REFUSAL_WAIT)).rejects.toThrow(/inert/);

    await expect(context.screen.locator('#due')).toHaveValue('2026-01-02');
    await expect(context.screen.getByRole('status')).toHaveText('none');
  });
});

describe('setInputFiles', () => {
  it('refuses files when the chooser\'s input stops taking files, and fires no change event', async () => {
    const page = `<body>
      <input id="picker" type="file" style="display:none" onchange="document.querySelector('output').textContent = 'changed'">
      <button onclick="const picker = document.getElementById('picker'); picker.click(); picker.type = 'text'">Pick</button><output>none</output></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByRole('button', 'Pick').setInputFiles(NOTE)).rejects.toThrow(/no longer takes files/);

    await expect(context.screen.getByRole('status')).toHaveText('none');
  });

  it('gives a folder\'s files to an input that takes a folder, and refuses a folder or a file that the input does not take', async () => {
    const folder = tempFolder();
    mkdirSync(path.join(folder, 'sub'));
    writeFileSync(path.join(folder, 'a.txt'), 'a');
    writeFileSync(path.join(folder, 'sub', 'b.txt'), 'b');

    const listed = "document.querySelector('output').textContent = [...this.files].map((file) => file.webkitRelativePath).sort().join(',')";
    const page = `<body>
      <input type="file" webkitdirectory data-testid="folder" onchange="${listed}">
      <input type="file" data-testid="plain" onchange="document.querySelector('output').textContent = 'plain'">
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.webkitdirectory = true; picker.onchange = function () { ${listed} }; picker.click()">Pick folder</button>
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.onchange = () => { document.querySelector('output').textContent = 'picked'; }; picker.click()">Pick files</button>
      <output></output></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();
    const { screen } = context;
    const base = path.basename(folder);
    const uploaded = `${base}/a.txt,${base}/sub/b.txt`;

    await screen.getByTestId('folder').setInputFiles(folder);
    await expect(screen.getByRole('status')).toHaveText(uploaded);

    await screen.evaluate(() => {
      const output = document.querySelector('output');

      if (output !== null) {
        output.textContent = '';
      }
    });
    await screen.getByRole('button', 'Pick folder').setInputFiles(folder);
    await expect(screen.getByRole('status')).toHaveText(uploaded);

    await expect(screen.getByTestId('plain').setInputFiles(folder)).rejects.toThrow(/takes no directory/);
    await expect(screen.getByRole('button', 'Pick files').setInputFiles(folder)).rejects.toThrow(/takes no directory/);

    // A directory beside another path is no folder upload.
    await expect(screen.getByTestId('folder').setInputFiles([folder, path.join(folder, 'a.txt')])).rejects.toThrow(/one directory alone/);

    // An input with webkitdirectory lets the user pick a folder only: a file, from disk or from memory, is refused.
    await expect(screen.getByTestId('folder').setInputFiles(path.join(folder, 'a.txt'))).rejects.toThrow(/takes a directory/);
    await expect(screen.getByTestId('folder').setInputFiles(NOTE)).rejects.toThrow(/takes a directory/);
    await expect(screen.getByRole('button', 'Pick folder').setInputFiles(path.join(folder, 'a.txt'))).rejects.toThrow(/takes a directory/);

    await expect(screen.getByRole('status')).toHaveText(uploaded);
  });

  it('gives files to a chooser input that the app never added to the document', async () => {
    const page = '<body><button onclick="const picker = document.createElement(\'input\'); picker.type = \'file\'; picker.onchange = () => { document.querySelector(\'output\').textContent = picker.files[0].name + \' \' + picker.files[0].type; }; picker.click()">Pick</button><output></output></body>';
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await context.screen.getByRole('button', 'Pick').setInputFiles(NOTE);

    await expect(context.screen.getByRole('status')).toHaveText('note.txt text/plain');
  });
});
