/** The real reader maps explicit ARIA roles, implicit HTML semantics, and contenteditable hosts onto the vocabulary. */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { captureDocument } from '../../src/observation.ts';
import { CLOSED_SHADOW_ROOTS_INIT_SCRIPT } from '../../src/closed-shadow.ts';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});

afterAll(async () => {
  await browser.close();
});

/** One observation of the page through the same capture the engine uses. */
async function capture() {
  let nextId = 1;
  const published = new Published();
  const captured = await captureDocument(
    {
      testIdAttribute: 'data-testid', base64Transfer: true,
      site: undefined,
      reserveIds: (count) => { const first = nextId; nextId += count; return first; },
      commit: published.commit,
    },
    page,
    { framePath: [], budget: 200, deadline: Date.now() + 10_000, signal: new AbortController().signal },
  );
  published.dispose();
  return captured;
}

function flatten(node: SemanticNode, out: SemanticNode[] = []): SemanticNode[] {
  out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
  return out;
}

/** Roles by test id, for a page whose every element of interest carries one. */
async function rolesByTestId(): Promise<Map<string, SemanticNode>> {
  const { tree } = await capture();
  return new Map(flatten(tree).filter((node) => node.testId !== undefined).map((node) => [node.testId!, node]));
}

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * An empty block lays out to no height and is hidden, to the reader as to
 * Playwright; the role fixtures below are about roles, so their empty
 * elements get a box.
 */
const EMPTY_BOXES = '[data-testid]:empty { min-width: 1px; min-height: 1px }';

describe('role mapping', () => {
  it('uses the first recognized role token and falls back to native semantics', async () => {
    await page.setContent(`
      <button role="unknown button" data-testid="fallback">Save</button>
      <button role="unknown widget" data-testid="native">Submit</button>
      <a href="/next" role="unknown button link" data-testid="first">Continue</a>
      <div role="unknown img" aria-label="Chart" data-testid="image" style="width:10px;height:10px"></div>
      <div role="unknown\u00a0button" aria-label="Not a role" data-testid="nbsp" style="width:10px;height:10px"></div>
      <table role="unknown grid"><tr><td data-testid="grid-cell">Cell</td></tr></table>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('fallback')).toMatchObject({ role: 'button', name: 'Save' });
    expect(nodes.get('native')).toMatchObject({ role: 'button', name: 'Submit' });
    expect(nodes.get('first')).toMatchObject({ role: 'button', name: 'Continue' });
    expect(nodes.get('image')).toMatchObject({ role: 'image', name: 'Chart' });
    expect(nodes.get('grid-cell')).toMatchObject({ role: 'gridcell', name: 'Cell' });
    expect(nodes.has('nbsp')).toBe(true);
    expect(nodes.get('nbsp')?.role).toBeUndefined();
    expect(await page.getByRole('button').allTextContents()).toEqual(['Save', 'Submit', 'Continue']);
    expect(await page.getByRole('gridcell').allTextContents()).toEqual(['Cell']);
  });

  it('reads role, expanded, pressed, and disabled without case sensitivity', async () => {
    await page.setContent(`
      <div role="Button" tabindex="0" data-testid="role">Save</div>
      <button role="unknown MenuItem" data-testid="token">File</button>
      <button aria-expanded="True" data-testid="expanded">Menu</button>
      <button aria-expanded="FALSE" data-testid="collapsed">Details</button>
      <button aria-pressed="TrUe" data-testid="pressed">Bold</button>
      <button aria-pressed="FALSE" data-testid="unpressed">Italic</button>
      <div role="button" aria-disabled="TRUE" tabindex="0" data-testid="disabled">Delete</div>
      <div role="Article"><header data-testid="article-header">Card</header></div>
      <header data-testid="page-header">Site</header>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('role')?.role).toBe('button');
    expect(nodes.get('token')?.role).toBe('menuitem');
    expect(nodes.get('expanded')?.states).toMatchObject({ expanded: true });
    expect(nodes.get('collapsed')?.states).toMatchObject({ expanded: false });
    expect(nodes.get('pressed')?.states).toMatchObject({ pressed: true });
    expect(nodes.get('unpressed')?.states).toMatchObject({ pressed: false });
    expect(nodes.get('disabled')?.states).toMatchObject({ disabled: true });
    expect(nodes.get('article-header')?.role).toBeUndefined();
    expect(nodes.get('page-header')?.role).toBe('banner');
    expect(await page.getByRole('button', { name: 'Save' }).count()).toBe(1);
    expect(await page.getByRole('menuitem', { name: 'File' }).count()).toBe(1);
    expect(await page.getByRole('button', { expanded: true }).allTextContents()).toEqual(['Menu']);
    expect(await page.getByRole('button', { pressed: true }).allTextContents()).toEqual(['Bold']);
    expect(await page.getByRole('button', { name: 'Delete' }).isDisabled()).toBe(true);
  });

  it.each(['open', 'closed'] as const)('scopes nested shadow landmarks to their outer article (%s)', async (mode) => {
    await page.setContent('<article><div id="card"></div></article><div id="page"></div>');
    await page.evaluate(CLOSED_SHADOW_ROOTS_INIT_SCRIPT);
    await page.evaluate((shadowMode) => {
      const card = document.querySelector('#card')!.attachShadow({ mode: shadowMode });
      card.innerHTML = '<div id="nested"></div>';
      card.querySelector('#nested')!.attachShadow({ mode: shadowMode }).innerHTML =
        '<header aria-label="Card" data-testid="card-header">Card</header><footer aria-label="Card footer" data-testid="card-footer">Foot</footer>';
      document.querySelector('#page')!.attachShadow({ mode: shadowMode }).innerHTML =
        '<header aria-label="Page" data-testid="page-header">Page</header><footer aria-label="Page footer" data-testid="page-footer">Legal</footer>';
    }, mode);
    const nodes = await rolesByTestId();
    expect(nodes.get('card-header')).toBeDefined();
    expect(nodes.get('card-footer')).toBeDefined();
    expect(nodes.get('card-header')?.role).toBeUndefined();
    expect(nodes.get('card-footer')?.role).toBeUndefined();
    expect(nodes.get('page-header')?.role).toBe('banner');
    expect(nodes.get('page-footer')?.role).toBe('contentinfo');
    if (mode === 'open') {
      expect(await page.getByRole('banner').count()).toBe(1);
      expect(await page.getByRole('contentinfo').count()).toBe(1);
    }
  });

  it('reports ARIA img as image, alongside the img element', async () => {
    await page.setContent(`
      <style>${EMPTY_BOXES}</style>
      <img src="${PIXEL}" alt="Logo" data-testid="picture">
      <div role="img" aria-label="Chart" data-testid="drawn"></div>
      <svg role="img" aria-label="Icon" width="10" height="10" data-testid="vector"></svg>
      <img src="${PIXEL}" alt="">
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('picture')).toMatchObject({ role: 'image', name: 'Logo' });
    expect(nodes.get('drawn')).toMatchObject({ role: 'image', name: 'Chart' });
    expect(nodes.get('vector')).toMatchObject({ role: 'image', name: 'Icon' });
    // An empty alt marks decoration: the element is not an image and, with nothing else to say, not a node.
    const { tree } = await capture();
    expect(flatten(tree).filter((node) => node.role === 'image').map((node) => node.name)).toEqual(['Logo', 'Chart', 'Icon']);
    expect(flatten(tree).some((node) => node.role === 'presentation')).toBe(false);
  });

  it('infers row headers from data-cell neighbors and respects explicit scopes', async () => {
    await page.setContent(`
      <table><tr><th data-testid="row">Item</th><td>Value</td></tr></table>
      <table><tr><td>Value</td><th data-testid="last-row">Item</th></tr></table>
      <table><tr><th data-testid="column">Item</th><th>Value</th></tr></table>
      <table><tr><th scope="col" data-testid="scoped-column">Item</th><td>Value</td></tr></table>
      <table><tr><th scope="row" data-testid="scoped-row">Item</th><th>Value</th></tr></table>
      <table><tr><th data-testid="empty-data">Item</th><td></td></tr></table>
      <table><tr><th data-testid="child-data">Item</th><td><input aria-label="Value"></td></tr></table>
      <table><tr><th data-testid="single">Item</th></tr></table>
      <table><tr><th data-testid="single-column">Item</th></tr><tr><td>Value</td></tr></table>
    `);
    const nodes = await rolesByTestId();
    expect(Object.fromEntries([...nodes].map(([id, node]) => [id, node.role]))).toEqual({
      row: 'rowheader', 'last-row': 'rowheader', column: 'columnheader',
      'scoped-column': 'columnheader', 'scoped-row': 'rowheader', 'empty-data': 'columnheader',
      'child-data': 'rowheader', single: undefined, 'single-column': 'columnheader',
    });
    expect(await page.getByRole('rowheader').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
      .toEqual(['row', 'last-row', 'scoped-row', 'child-data']);
  });

  it('reports an inline svg as an image, named by its title child, as Playwright does', async () => {
    await page.setContent(`
      <input aria-label="Message">
      <div class="send-btn"><svg viewBox="0 0 24 24" width="24" height="24" data-testid="bare"><path d="M2 3 L22 12 L2 21 Z"/></svg></div>
      <svg width="10" height="10" data-testid="titled"><title>Close</title></svg>
      <svg width="10" height="10" aria-label="Labelled" data-testid="labelled"><title>Ignored</title></svg>
      <svg width="10" height="10" aria-hidden="true" data-testid="decorative"></svg>
      <svg width="10" height="10" role="presentation"><title>Decor</title></svg>
      <a href="/home" data-testid="home"><svg width="10" height="10" role="none"><title>Home</title></svg></a>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('bare')).toMatchObject({ role: 'image' });
    expect(nodes.get('bare')?.name).toBeUndefined();
    expect(nodes.get('titled')).toMatchObject({ role: 'image', name: 'Close' });
    expect(nodes.get('labelled')).toMatchObject({ role: 'image', name: 'Labelled' });
    expect(nodes.has('decorative')).toBe(false);
    expect(nodes.get('home')).toMatchObject({ role: 'link', name: 'Home' });
    const { tree } = await capture();
    expect(flatten(tree).filter((node) => node.role === 'presentation' || node.role === 'none')).toEqual([]);
    expect(await page.getByRole('img').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
      .toEqual(['bare', 'titled', 'labelled']);
    expect(await page.getByRole('img', { name: 'Close', exact: true }).getAttribute('data-testid')).toBe('titled');
  });

  it('ignores a presentational role a focusable control or a global ARIA attribute contradicts, as getByRole does', async () => {
    await page.setContent(`
      <style>${EMPTY_BOXES}</style>
      <button role="none" data-testid="button">Delete</button>
      <a href="/home" role="presentation" data-testid="link">Home</a>
      <div role="presentation" aria-label="Toolbar" data-testid="named"></div>
      <div role="presentation" aria-checked="true" data-testid="state">Decorative state</div>
      <p role="none" aria-label="Lead" data-testid="paragraph">Lead</p>
      <img src="${PIXEL}" alt="" tabindex="0" data-testid="focusable">
      <img src="${PIXEL}" alt="" aria-label="Named decoration" data-testid="aria">
      <img src="${PIXEL}" alt="" title="Titled decoration" data-testid="titled">
      <img src="${PIXEL}" alt="" aria-checked="true" data-testid="scoped">
      <img src="${PIXEL}" alt="" data-testid="decorative">
      <h2 role="none" tabindex="0junk" data-testid="junk">Junk</h2>
      <h2 role="none" tabindex="&#160;0" data-testid="nbsp">Nbsp</h2>
      <h2 role="none" tabindex="-1" data-testid="negative">Negative</h2>
      <button role="none" disabled data-testid="disabled">Disabled</button>
      <fieldset disabled><button role="none" data-testid="in-fieldset">In fieldset</button></fieldset>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('button')).toMatchObject({ role: 'button', name: 'Delete' });
    expect(nodes.get('link')).toMatchObject({ role: 'link', name: 'Home' });
    expect(nodes.get('named')?.role).not.toBe('presentation');
    expect(nodes.get('state')?.role).toBe('presentation');
    expect(nodes.get('paragraph')?.role).toBe('none');
    expect(nodes.get('focusable')?.role).toBe('image');
    expect(nodes.get('aria')?.role).toBe('image');
    expect(nodes.get('titled')?.role).toBe('image');
    expect(nodes.get('scoped')?.role).toBe('presentation');
    expect(nodes.get('decorative')?.role).toBe('presentation');
    expect(nodes.get('junk')?.role).toBe('none');
    expect(nodes.get('nbsp')?.role).toBe('heading');
    expect(nodes.get('negative')?.role).toBe('heading');
    expect(nodes.get('disabled')?.role).toBe('none');
    expect(nodes.get('in-fieldset')?.role).toBe('none');
    const testIds = (role: 'button' | 'heading' | 'img') =>
      page.getByRole(role).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    expect(await testIds('heading')).toEqual(['nbsp', 'negative']);
    expect(await testIds('img')).toEqual(['focusable', 'aria', 'titled']);
    expect(await testIds('button')).toEqual(['button']);
  });

  it('drops the roles of rows, cells, and list items under a presentational table or list, as getByRole does', async () => {
    await page.setContent(`
      <table role="presentation"><tbody data-testid="body"><tr data-testid="row"><td data-testid="cell">Billing</td><th data-testid="header">Head</th></tr></tbody></table>
      <table role="none"><tr data-testid="bare-row"><td data-testid="bare-cell">Free</td></tr></table>
      <table role="presentation"><thead data-testid="head"><tr data-testid="head-row"><th>Item</th><th>Price</th></tr></thead><tfoot data-testid="foot"><tr data-testid="foot-row"><td>Total</td><td>9</td></tr></tfoot></table>
      <table><tbody role="presentation" data-testid="plain-body"><tr data-testid="plain-row"><td data-testid="plain-cell">Plain</td></tr></tbody></table>
      <table role="presentation"><tr role="row" data-testid="explicit-row"><td data-testid="under-explicit-row">Explicit</td></tr></table>
      <table role="presentation" aria-label="Named"><tr data-testid="named-row"><td>Named</td></tr></table>
      <table role="presentation" aria-live="polite"><tr data-testid="conflict-row"><td data-testid="conflict-cell">Live</td></tr></table>
      <table role="none" tabindex="0"><tr data-testid="focusable-row"><td>Focusable</td></tr></table>
      <ul role="none"><li data-testid="item">Home</li><li role="listitem" data-testid="explicit-item">Docs</li></ul>
      <ol role="presentation"><li data-testid="step">Step<ul><li data-testid="nested">Nested</li></ul></li></ol>
      <div role="presentation"><li data-testid="stray">Stray</li></div>
      <table role="presentation"><tr data-testid="lone-row"><th data-testid="lone-header">Only</th></tr></table>
      <table role="none" aria-label="Labelled"><tr data-testid="labelled-row"><td data-testid="labelled-cell">Labelled</td></tr></table>
    `);
    const nodes = await rolesByTestId();
    const roles = Object.fromEntries([...nodes].map(([testId, node]) => [testId, node.role]));
    expect(roles).toEqual({
      body: 'presentation',
      row: 'presentation',
      cell: 'presentation',
      header: 'presentation',
      'bare-row': 'none',
      'bare-cell': 'none',
      head: 'presentation',
      'head-row': 'presentation',
      foot: 'presentation',
      'foot-row': 'presentation',
      'plain-body': 'presentation',
      'plain-row': 'presentation',
      'plain-cell': 'presentation',
      'explicit-row': 'row',
      'under-explicit-row': 'presentation',
      'named-row': 'presentation',
      'conflict-row': 'row',
      'conflict-cell': 'cell',
      'focusable-row': 'row',
      item: 'none',
      'explicit-item': 'listitem',
      step: 'presentation',
      nested: 'listitem',
      stray: 'listitem',
      'lone-row': 'presentation',
      'lone-header': undefined,
      'labelled-row': 'row',
      'labelled-cell': 'cell',
    });
    const testIds = (role: 'rowgroup' | 'row' | 'cell' | 'columnheader' | 'rowheader' | 'listitem') =>
      page.getByRole(role).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    expect(await testIds('rowgroup')).toEqual([null, null, null]);
    expect(await testIds('row')).toEqual(['explicit-row', 'conflict-row', 'focusable-row', 'labelled-row']);
    expect(await testIds('cell')).toEqual(['conflict-cell', null, 'labelled-cell']);
    expect(await testIds('columnheader')).toEqual([]);
    expect(await testIds('rowheader')).toEqual([]);
    expect(await testIds('listitem')).toEqual(['explicit-item', 'nested', 'stray']);
  });

  it('applies a presentational role inside an editing host, where only the host is focusable', async () => {
    await page.setContent(`
      <div contenteditable aria-label="Editor" data-testid="editor">
        <h2 role="presentation" data-testid="editor-heading">Title</h2>
        <img alt="" src="${PIXEL}" data-testid="editor-image">
      </div>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('editor')).toMatchObject({ role: 'textbox', name: 'Editor' });
    expect(nodes.get('editor-heading')?.role).toBe('presentation');
    expect(nodes.get('editor-image')?.role).toBe('presentation');
    expect(await page.getByRole('heading').count()).toBe(0);
  });

  it('passes the composite widget roles through from role attributes and names their items from content', async () => {
    await page.setContent(`
      <style>${EMPTY_BOXES}</style>
      <div role="tablist" aria-label="Filter" data-testid="tablist">
        <button role="tab" aria-selected="true" data-testid="tab">All</button>
      </div>
      <div role="tabpanel" aria-label="All items" data-testid="tabpanel"></div>
      <div role="toolbar" aria-label="Formatting" data-testid="toolbar">
        <button aria-pressed="true">Bold</button>
      </div>
      <div role="menubar" data-testid="menubar">
        <div role="menuitem" data-testid="menuitem">File</div>
      </div>
      <div role="menu" aria-label="View" data-testid="menu">
        <div role="menuitemcheckbox" aria-checked="true" data-testid="check">Show grid</div>
        <div role="menuitemradio" aria-checked="false" data-testid="radio">Compact</div>
      </div>
      <div role="tree" aria-label="Files" data-testid="tree">
        <div role="treeitem" aria-expanded="false" data-testid="treeitem">src</div>
      </div>
      <div role="grid" aria-label="Sheet" data-testid="grid">
        <div role="rowgroup" data-testid="rowgroup">
          <div role="row" data-testid="row">
            <div role="rowheader" data-testid="rowheader">1</div>
            <div role="gridcell" data-testid="gridcell">A1</div>
          </div>
        </div>
      </div>
      <div role="radiogroup" aria-label="Plan" data-testid="radiogroup"></div>
      <div role="tooltip" data-testid="tooltip">Saves the draft</div>
      <div role="separator" data-testid="separator"></div>
      <div role="progressbar" aria-label="Upload" aria-valuenow="40" data-testid="progressbar"></div>
      <div role="spinbutton" aria-label="Quantity" aria-valuenow="2" data-testid="spinbutton"></div>
      <div role="meter" aria-label="Disk" aria-valuenow="50" data-testid="meter"></div>
    `);
    const nodes = await rolesByTestId();
    const roles = Object.fromEntries([...nodes].map(([testId, node]) => [testId, node.role]));
    expect(roles).toEqual({
      tablist: 'tablist',
      tab: 'tab',
      tabpanel: 'tabpanel',
      toolbar: 'toolbar',
      menubar: 'menubar',
      menuitem: 'menuitem',
      menu: 'menu',
      check: 'menuitemcheckbox',
      radio: 'menuitemradio',
      tree: 'tree',
      treeitem: 'treeitem',
      grid: 'grid',
      rowgroup: 'rowgroup',
      row: 'row',
      rowheader: 'rowheader',
      gridcell: 'gridcell',
      radiogroup: 'radiogroup',
      tooltip: 'tooltip',
      separator: 'separator',
      progressbar: 'progressbar',
      spinbutton: 'spinbutton',
      meter: 'meter',
    });
    expect(nodes.get('check')).toMatchObject({ name: 'Show grid', states: { checked: true } });
    expect(nodes.get('radio')).toMatchObject({ name: 'Compact', states: { checked: false } });
    expect(nodes.get('treeitem')).toMatchObject({ name: 'src', states: { expanded: false } });
    expect(nodes.get('tooltip')?.name).toBe('Saves the draft');
  });

  it('derives the vocabulary roles from HTML semantics the way HTML-AAM does', async () => {
    await page.setContent(`
      <style>${EMPTY_BOXES}</style>
      <header data-testid="page-header">Site</header>
      <nav data-testid="nav"></nav>
      <main data-testid="main">
        <article data-testid="article"><header data-testid="article-header">Post</header></article>
        <section aria-label="Pricing" data-testid="named-section"></section>
        <section data-testid="plain-section">Unnamed</section>
        <form aria-label="Sign in" data-testid="named-form"><input aria-label="User"></form>
        <form data-testid="plain-form"><input aria-label="Query"></form>
        <fieldset data-testid="fieldset"><legend>Notifications</legend></fieldset>
        <details data-testid="details"><summary>More</summary>Body</details>
        <figure data-testid="figure"><figcaption>Figure one</figcaption></figure>
        <hr data-testid="rule">
        <menu data-testid="menu"><li data-testid="menu-item">Cut</li></menu>
        <progress value="3" max="10" aria-label="Upload" data-testid="progress"></progress>
        <meter value="0.5" aria-label="Disk" data-testid="meter"></meter>
        <input type="number" aria-label="Quantity" value="2" data-testid="number">
        <table data-testid="table">
          <caption>Scores</caption>
          <thead data-testid="thead"><tr><th data-testid="col">Name</th></tr></thead>
          <tbody data-testid="tbody"><tr><th scope="row" data-testid="rowhead">Ada</th><td data-testid="cell">1</td></tr></tbody>
        </table>
        <address data-testid="address">Somewhere</address>
      </main>
      <aside data-testid="aside">Related</aside>
      <footer data-testid="page-footer">Legal</footer>
    `);
    const nodes = await rolesByTestId();
    const roles = Object.fromEntries([...nodes].map(([testId, node]) => [testId, node.role]));
    expect(roles).toEqual({
      'page-header': 'banner',
      nav: 'navigation',
      main: 'main',
      article: 'article',
      'article-header': undefined,
      'named-section': 'region',
      'plain-section': undefined,
      'named-form': 'form',
      'plain-form': undefined,
      fieldset: 'group',
      details: 'group',
      figure: 'figure',
      rule: 'separator',
      menu: 'list',
      'menu-item': 'listitem',
      progress: 'progressbar',
      meter: 'meter',
      number: 'spinbutton',
      table: 'table',
      thead: 'rowgroup',
      col: 'columnheader',
      tbody: 'rowgroup',
      rowhead: 'rowheader',
      cell: 'cell',
      address: 'group',
      aside: 'complementary',
      'page-footer': 'contentinfo',
    });
    expect(nodes.get('number')).toMatchObject({ name: 'Quantity', value: '2' });
    expect(nodes.get('progress')?.name).toBe('Upload');
    // A legend, a figcaption, and a caption name their parent, so the node the reader
    // reports carries the name the role selector matched on.
    expect(nodes.get('fieldset')?.name).toBe('Notifications');
    expect(nodes.get('figure')?.name).toBe('Figure one');
    expect(nodes.get('table')?.name).toBe('Scores');
    expect(nodes.get('details')?.name).toBeUndefined();
  });
});

describe('contenteditable editing hosts', () => {
  it('reports the host as a textbox named by aria-label, aria-placeholder, or the editor placeholder, with its document as the value', async () => {
    await page.setContent(`
      <div contenteditable aria-label="Notes" data-testid="labelled"><p data-testid="block">Hello</p><p>World</p></div>
      <div contenteditable aria-placeholder="Write here" data-testid="aria-placeholder"><p><br></p></div>
      <div contenteditable class="tiptap ProseMirror" tabindex="0" data-testid="tiptap">
        <p class="is-empty is-editor-empty" data-placeholder="Write something"><br></p>
      </div>
      <div contenteditable class="ql-editor ql-blank" data-placeholder="Compose a message" data-testid="quill"><p><br></p></div>
      <div contenteditable role="textbox" aria-label="Message" data-testid="explicit"><p>Hi</p></div>
      <div contenteditable data-testid="bare"><p>Bare</p></div>
      <div contenteditable aria-label="Outer" data-testid="outer">
        <p>Text</p>
        <span contenteditable="false" data-testid="island">Chip<div contenteditable aria-label="Nested" data-testid="nested"><p>Inner</p></div></span>
      </div>
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('labelled')).toMatchObject({ role: 'textbox', name: 'Notes', value: 'Hello\n\nWorld' });
    // Only the host is the control: a block inside it is content, not a second textbox.
    expect(nodes.get('block')?.role).toBeUndefined();
    expect(nodes.get('aria-placeholder')).toMatchObject({ role: 'textbox', name: 'Write here', value: '' });
    expect(nodes.get('tiptap')).toMatchObject({ role: 'textbox', name: 'Write something' });
    expect(nodes.get('quill')).toMatchObject({ role: 'textbox', name: 'Compose a message' });
    expect(nodes.get('explicit')).toMatchObject({ role: 'textbox', name: 'Message', value: 'Hi' });
    expect(nodes.get('bare')).toMatchObject({ role: 'textbox', value: 'Bare' });
    expect(nodes.get('bare')?.name).toBeUndefined();
    expect(nodes.get('outer')).toMatchObject({ role: 'textbox', name: 'Outer' });
    expect(nodes.get('island')?.role).toBeUndefined();
    expect(nodes.get('nested')).toMatchObject({ role: 'textbox', name: 'Nested', value: 'Inner' });
    // Playwright's role selector knows a textbox only through an explicit role; where it has a rule, the two agree.
    expect(await page.getByRole('textbox', { name: 'Message' }).getAttribute('data-testid')).toBe('explicit');
  });

  it('keeps the whitespace an editor renders as its value, and reads an empty editor as an empty value', async () => {
    await page.setContent(`
      <div contenteditable style="white-space: pre-wrap" aria-label="Code" data-testid="pre">  keep spaces  </div>
      <div contenteditable style="white-space: pre-wrap" aria-label="Lines" data-testid="lines"><p>line1</p><p>  line2</p></div>
      <div contenteditable aria-label="Prose" data-testid="prose">  collapsed   text  </div>
      <div contenteditable style="white-space: pre-wrap" aria-label="Spaces" data-testid="spaces">   </div>
      <div contenteditable aria-label="Empty" data-testid="empty"><p><br></p></div>
      <div contenteditable style="white-space: pre-wrap" aria-label="Empty pre" data-testid="empty-pre"><p><br></p></div>
      <div contenteditable aria-label="Blank" data-testid="blank"></div>
      <div contenteditable style="white-space: pre-wrap" aria-label="Slate" data-testid="slate"><div><span>﻿<br></span></div></div>
      <div contenteditable style="white-space: pre-wrap" aria-label="Slate lines" data-testid="slate-lines"><div><span>hi</span></div><div><span>﻿<br></span></div></div>
      <input aria-label="Field" value="  keep spaces  " data-testid="field">
    `);
    const nodes = await rolesByTestId();
    expect(nodes.get('pre')?.value).toBe('  keep spaces  ');
    expect(nodes.get('lines')?.value).toBe('line1\n\n  line2');
    // Under white-space: normal the browser renders no leading or trailing space, so none is read.
    expect(nodes.get('prose')?.value).toBe('collapsed text');
    expect(nodes.get('spaces')?.value).toBe('   ');
    expect(nodes.get('empty')?.value).toBe('');
    expect(nodes.get('empty-pre')?.value).toBe('');
    expect(nodes.get('blank')?.value).toBe('');
    expect(nodes.get('slate')?.value).toBe('');
    expect(nodes.get('slate-lines')?.value).toBe('hi\n\n');
    expect(nodes.get('field')?.value).toBe('  keep spaces  ');
  });

  it('makes an editing host a textbox whatever role its tag carries, and leaves a native control its own', async () => {
    await page.setContent(`
      <article contenteditable data-testid="article"><p>Post</p></article>
      <h2 contenteditable data-testid="heading">Title</h2>
      <ul><li contenteditable data-testid="item">Item</li></ul>
      <section contenteditable aria-label="Notes" data-testid="section"></section>
      <button contenteditable data-testid="button">Save</button>
      <a href="#" contenteditable data-testid="link">Home</a>
      <select contenteditable data-testid="select"><option>a</option></select>
      <img contenteditable alt="Pic" src="${PIXEL}" data-testid="image">
    `);
    const nodes = await rolesByTestId();
    const roles = Object.fromEntries([...nodes].map(([testId, node]) => [testId, node.role]));
    expect(roles).toEqual({
      article: 'textbox',
      heading: 'textbox',
      item: 'textbox',
      section: 'textbox',
      button: 'button',
      link: 'link',
      select: 'combobox',
      image: 'image',
    });
    expect(nodes.get('article')).toMatchObject({ value: 'Post' });
    expect(nodes.get('section')).toMatchObject({ name: 'Notes', value: '' });
  });

  it('never makes a drawn or embedded surface a textbox, whatever its contenteditable says', async () => {
    await page.setContent(`
      <canvas contenteditable tabindex="0" width="120" height="60" data-testid="canvas"></canvas>
      <svg contenteditable width="20" height="20" data-testid="svg"></svg>
      <iframe contenteditable srcdoc="<p>Framed</p>" data-testid="frame"></iframe>
      <div contenteditable data-testid="host"><canvas width="20" height="20"></canvas><p>Caption</p></div>
    `);
    await page.frames()[1]?.waitForLoadState('domcontentloaded');
    const { tree } = await capture();
    const roles = Object.fromEntries(flatten(tree).filter((node) => node.testId !== undefined).map((node) => [node.testId, node.role]));
    // A canvas, with no role, name, or text, is not a node at all; an svg has the image role, so it is listed.
    expect(roles).toEqual({ svg: 'image', frame: 'iframe', host: 'textbox' });
  });

  it('drops a name taken from a block placeholder once the editor has content, and keeps one from the host', async () => {
    await page.setContent(`
      <div contenteditable class="tiptap ProseMirror" data-testid="tiptap">
        <p class="is-empty is-editor-empty" data-placeholder="Write something"><br></p>
      </div>
      <div contenteditable class="ql-editor ql-blank" data-placeholder="Compose a message" data-testid="quill"><p><br></p></div>
      <div contenteditable aria-placeholder="Write here" data-testid="aria-placeholder"><p><br></p></div>
      <span id="notes-label">Notes</span>
      <div contenteditable aria-labelledby="notes-label" data-testid="labelled">
        <p class="is-empty is-editor-empty" data-placeholder="Write something"><br></p>
      </div>
    `);
    const before = await rolesByTestId();
    expect(before.get('tiptap')).toMatchObject({ role: 'textbox', name: 'Write something', value: '' });
    expect(before.get('quill')).toMatchObject({ role: 'textbox', name: 'Compose a message', value: '' });
    expect(before.get('aria-placeholder')).toMatchObject({ role: 'textbox', name: 'Write here', value: '' });
    expect(before.get('labelled')).toMatchObject({ role: 'textbox', name: 'Notes', value: '' });

    for (const testId of ['tiptap', 'quill', 'aria-placeholder', 'labelled']) {
      await page.getByTestId(testId).fill('Hello');
    }
    // TipTap's Placeholder extension paints the hint as a decoration on the
    // empty block and removes it, class and attribute, once the block has text.
    await page.evaluate(() => {
      for (const block of document.querySelectorAll('.tiptap [data-placeholder]')) {
        block.removeAttribute('data-placeholder');
        block.classList.remove('is-empty', 'is-editor-empty');
      }
    });
    const after = await rolesByTestId();
    expect(after.get('tiptap')).toMatchObject({ role: 'textbox', value: 'Hello' });
    expect(after.get('tiptap')?.name).toBeUndefined();
    expect(after.get('quill')).toMatchObject({ role: 'textbox', name: 'Compose a message', value: 'Hello' });
    expect(after.get('aria-placeholder')).toMatchObject({ role: 'textbox', name: 'Write here', value: 'Hello' });
    expect(after.get('labelled')).toMatchObject({ role: 'textbox', name: 'Notes', value: 'Hello' });
  });

  it('follows the document as it is edited and focused, as a textarea value does', async () => {
    await page.setContent(`
      <div contenteditable aria-label="Notes" data-testid="editor"><p><br></p></div>
      <textarea aria-label="Plain" data-testid="plain"></textarea>
    `);
    await page.getByTestId('plain').fill('Typed');
    await page.getByTestId('editor').fill('Typed');
    const nodes = await rolesByTestId();
    expect(nodes.get('editor')).toMatchObject({ role: 'textbox', name: 'Notes', value: 'Typed', states: { focused: true } });
    expect(nodes.get('plain')).toMatchObject({ role: 'textbox', name: 'Plain', value: 'Typed' });
    expect(nodes.get('plain')?.states?.focused).toBeUndefined();
  });
});

describe('HTML-AAM implicit roles in Chromium role queries', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const op = call({ timeoutMs: 10_000 });

  const byRole = (role: string, name?: string): LocatorExpression => ({
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: role, exact: true },
      ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
    },
  });

  beforeAll(async () => {
    ({ worker } = await startWorker({ app: { url: 'http://127.0.0.1/' } }));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
    const tab = await testPage(handle);
    await tab.setContent(`
      <p data-testid="p">Paragraph with <strong data-testid="strong">bold</strong> and <em data-testid="em">italic</em></p>
      <code data-testid="code">x = 1</code>
      <del data-testid="del">old</del>
      <s data-testid="s">struck</s>
      <ins data-testid="ins">new</ins>
      <blockquote data-testid="blockquote">Quote</blockquote>
      <table><caption data-testid="caption">Totals</caption><tbody><tr><td>1</td></tr></tbody></table>
      <sub data-testid="sub">2</sub><sup data-testid="sup">3</sup>
      <time data-testid="time">2026-12-17</time>
      <dfn data-testid="dfn">Term</dfn>
      <dl><dt data-testid="dt">Key</dt><dd data-testid="dd">Value</dd></dl>
      <dl role="presentation"><dt data-testid="pres-dt">Ignored</dt><dd data-testid="pres-dd">Ignored</dd></dl>
      <search data-testid="search">Search area</search>
      <math data-testid="math"><mi>x</mi></math>
      <mark data-testid="mark">Highlighted</mark>
      <details><summary data-testid="summary">More info</summary><summary data-testid="second-summary">Not first</summary><p>Body</p></details>
      <summary data-testid="orphan-summary">Orphan</summary>
    `);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('matches HTML-AAM implicit text and structural roles without mapping summary to button', async () => {
    const locateIds = async (role: string, name?: string) => (await handle.locate(byRole(role, name), op)).map((node) => node.testId);
    expect(await locateIds('strong')).toEqual(['strong']);
    expect(await locateIds('emphasis')).toEqual(['em']);
    expect(await locateIds('code')).toEqual(['code']);
    expect(await locateIds('deletion')).toEqual(['del', 's']);
    expect(await locateIds('insertion')).toEqual(['ins']);
    expect(await locateIds('paragraph')).toEqual(['p']);
    expect(await locateIds('blockquote')).toEqual(['blockquote']);
    expect(await locateIds('caption')).toEqual(['caption']);
    expect(await locateIds('subscript')).toEqual(['sub']);
    expect(await locateIds('superscript')).toEqual(['sup']);
    expect(await locateIds('time')).toEqual(['time']);
    expect(await locateIds('term')).toEqual(['dfn', 'dt']);
    expect(await locateIds('definition')).toEqual(['dd']);
    expect(await locateIds('search')).toEqual(['search']);
    expect(await locateIds('math')).toEqual(['math']);
    expect(await locateIds('mark')).toEqual(['mark']);
    // Raw Playwright role= selectors match the same implicit HTML-AAM roles.
    const rawRoleIds = async (role: string) => (await handle.locate({ kind: 'custom', type: 'selector', value: `role=${role}` }, op)).map((node) => node.testId);
    expect(await rawRoleIds('term')).toEqual(['dfn', 'dt']);
    expect(await rawRoleIds('math')).toEqual(['math']);
    expect(await rawRoleIds('deletion')).toEqual(['del', 's']);
    // Neither HTML-AAM nor Playwright maps <summary> to an implicit ARIA button role.
    expect(await locateIds('button')).toEqual([]);

    // Observation tree still omits implicit roles for compacted text/structural tags.
    const observed = await handle.observe({}, op);
    const byId = new Map(flatten(observed.root).map((node) => [node.testId, node]));
    expect(byId.get('strong')?.role).toBeUndefined();
    expect(byId.get('p')?.role).toBeUndefined();
  });

  it('respects aria-label and aria-labelledby on visible native labels and captions in role queries', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <span id="ref-name">Work phone</span>
      <label for="h" aria-label="Home phone">Phone</label><input id="h" data-testid="home">
      <label for="m" aria-label="Phone">Mobile phone</label><input id="m" data-testid="mobile">
      <label for="w" aria-labelledby="ref-name">Ignored text</label><input id="w" data-testid="work">
      <fieldset data-testid="fs"><legend aria-label="Settings">Icon</legend><input></fieldset>
    `);
    const locateIds = async (role: string, name: string) => (await handle.locate(byRole(role, name), op)).map((node) => node.testId);
    expect(await locateIds('textbox', 'Phone')).toEqual(['mobile']);
    expect(await locateIds('textbox', 'Home phone')).toEqual(['home']);
    expect(await locateIds('textbox', 'Work phone')).toEqual(['work']);
    expect(await locateIds('group', 'Settings')).toEqual(['fs']);
    expect(await locateIds('group', 'Icon')).toEqual([]);
  });

  it('excludes unassigned light-DOM children from shadow-host accessible names', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <x-box id="noslot" role="button" data-testid="noslot"><span>Fallback</span></x-box>
      <x-box id="slotted" role="button" data-testid="slotted"><span>Shown</span><span slot="unused">Hidden</span></x-box>
    `);
    await tab.evaluate(() => {
      const noSlot = document.getElementById('noslot')!;
      noSlot.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow</span>';
      const slotted = document.getElementById('slotted')!;
      slotted.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
    });
    const locateIds = async (role: string, name: string) => (await handle.locate(byRole(role, name), op)).map((node) => node.testId);
    expect(await locateIds('button', 'Shadow')).toEqual(['noslot']);
    expect(await locateIds('button', 'Fallback Shadow')).toEqual([]);
    expect(await locateIds('button', 'Shown')).toEqual(['slotted']);
    expect(await locateIds('button', 'Hidden Shown')).toEqual([]);
  });

  it('resolves reflected ariaLabelledByElements in role queries and raw role= selectors', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <span id="ref">Ref</span>
      <button id="btn" aria-label="fallback" data-testid="btn">Inner</button>
    `);
    await tab.evaluate(() => {
      const btn = document.getElementById('btn') as HTMLElement & { ariaLabelledByElements?: Element[] };
      const ref = document.getElementById('ref')!;
      btn.ariaLabelledByElements = [ref];
    });
    const locateIds = async (role: string, name: string) => (await handle.locate(byRole(role, name), op)).map((node) => node.testId);
    expect(await locateIds('button', 'Ref')).toEqual(['btn']);
    expect(await locateIds('button', 'fallback')).toEqual([]);
    const rawMatched = await handle.locate({ kind: 'custom', type: 'selector', value: 'role=button[name="Ref"]' }, op);
    expect(rawMatched.map((node) => node.testId)).toEqual(['btn']);
  });

  it('filters testId candidates by value in-page past 50000 elements and fails broad queries with at most 50000', async () => {
    const tab = await testPage(handle);
    await tab.setContent('<div id="root"></div>');
    await tab.evaluate(() => {
      const root = document.getElementById('root')!;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 50_001; i += 1) {
        const span = document.createElement('span');
        span.setAttribute('data-testid', `r${i}`);
        frag.appendChild(span);
      }
      root.appendChild(frag);
    });
    const exact = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'r1234', exact: true } } }, op);
    expect(exact.map((node) => node.testId)).toEqual(['r1234']);
    const regex = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'regexp', source: '^r1234$', flags: '' } } }, op);
    expect(regex.map((node) => node.testId)).toEqual(['r1234']);
    await expect(
      handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'regexp', source: '^r', flags: '' } } }, op),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('at most 50000 candidates') });
  });

  it('locates a form whose named control shadows getRootNode()', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <form aria-label="Search" data-testid="search-form">
        <input name="getRootNode" value="shadow">
      </form>
    `);
    const found = await handle.locate(byRole('form', 'Search'), op);
    expect(found.map((node) => node.testId)).toEqual(['search-form']);
    const rawFound = await handle.locate({ kind: 'custom', type: 'selector', value: 'role=form[name="Search"]' }, op);
    expect(rawFound.map((node) => node.testId)).toEqual(['search-form']);
  });

  it('checks mixed state by effective role on role-overridden inputs and indeterminate radios', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <input id="btn-mixed" type="checkbox" role="button" aria-pressed="mixed" data-testid="btn-mixed">
      <input id="btn-pressed" type="checkbox" role="button" aria-pressed="true" data-testid="btn-pressed">
      <input id="ind-radio" type="radio" checked data-testid="ind-radio">
    `);
    await tab.evaluate(() => {
      (document.getElementById('btn-pressed') as HTMLInputElement).indeterminate = true;
      (document.getElementById('ind-radio') as HTMLInputElement).indeterminate = true;
    });
    const pressedTrue = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { pressed: true } } }, op);
    const pressedFalse = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { pressed: false } } }, op);
    const radioTrue = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'radio', exact: true }, states: { checked: true } } }, op);
    const radioFalse = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'radio', exact: true }, states: { checked: false } } }, op);
    expect(pressedTrue.map((node) => node.testId)).toEqual(['btn-pressed']);
    expect(pressedFalse.map((node) => node.testId)).toEqual([]);
    expect(radioTrue.map((node) => node.testId)).toEqual([]);
    expect(radioFalse.map((node) => node.testId)).toEqual([]);
  });

  it('excludes name-prohibited titles, time/term/mark/definition/generic labels, aria-placeholder, and editor placeholders from strict getByRole names', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <p title="Help" data-testid="para">Plain copy</p>
      <p role="none" aria-label="Lead" data-testid="role-none">None role</p>
      <div role="generic" aria-label="G" data-testid="role-generic">Box</div>
      <time aria-label="AL" data-testid="time-el">2026-12-17</time>
      <dfn aria-label="T" data-testid="term-el">Term</dfn>
      <mark aria-label="M" data-testid="mark-el">Mark</mark>
      <dl><dd aria-label="D" data-testid="def-el">Def</dd></dl>
      <textarea aria-placeholder="Details" data-testid="ta"></textarea>
      <div contenteditable="true" role="textbox" aria-placeholder="Hello" data-placeholder="World" data-testid="ed-both"></div>
      <div contenteditable="true" role="textbox" data-placeholder="OnlyEditor" data-testid="ed-only"></div>
    `);
    const locateIds = async (role: string, name: string) => (await handle.locate(byRole(role, name), op)).map((node) => node.testId);
    expect(await locateIds('paragraph', 'Help')).toEqual([]);
    expect(await locateIds('paragraph', '')).toEqual(['para']);
    expect(await locateIds('none', 'Lead')).toEqual(['role-none']);
    expect(await locateIds('generic', 'G')).toEqual([]);
    expect(await locateIds('time', 'AL')).toEqual([]);
    expect(await locateIds('term', 'T')).toEqual([]);
    expect(await locateIds('mark', 'M')).toEqual([]);
    expect(await locateIds('definition', 'D')).toEqual([]);
    expect(await locateIds('textbox', 'Details')).toEqual([]);
    expect(await locateIds('textbox', 'Hello')).toEqual([]);
    expect(await locateIds('textbox', 'World')).toEqual([]);
    expect(await locateIds('textbox', 'OnlyEditor')).toEqual([]);
    expect(await locateIds('textbox', '')).toEqual(['ta', 'ed-both', 'ed-only']);
  });
});
