/**
 * What a locator finds in a window: role, text, label, test id, and CSS
 * queries on pages that hide, nest, or shadow their elements, in a real app
 * with one window.
 */

import { inspect } from 'node:util';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, oneWindow, REFUSAL_WAIT } from './app.ts';

describe('locators', () => {
  it('finds fields and buttons on a page whose forms have fields named hasAttribute or children', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <form><input name="hasAttribute"></form>
      <canvas><form><input name="hasAttribute"></form></canvas>
      <div hidden><canvas><form><input name="hasAttribute"></form></canvas></div>
      <label>Search<input data-testid="Search" placeholder="Search"></label>
      <form><input name="children" aria-label="Children"><button>Submit</button></form>
      <button>Save</button>`));
    await context.app.open();
    const { screen } = context;

    for (const search of [screen.getByTestId('Search'), screen.getByPlaceholder('Search'), screen.getByLabel('Search')]) {
      await expect(search).toHaveCount(1);
      await expect(search).toHaveRole('textbox');
    }

    await expect(screen.getByText('Save')).toHaveRole('button');
    await expect(screen.getByRole('button', { name: 'Submit' })).toHaveCount(1);
    expect(await screen.tree()).toContain('button "Save"');
  });

  it('fails a role query in a window with more than 50,000 elements, counting ones the accessibility tree leaves out', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><button>First</button><div aria-hidden="true"></div><button>Last</button>`));
    await context.app.open();
    const { screen } = context;

    await screen.evaluate(() => document.querySelector('[aria-hidden]')?.append(...Array.from({ length: 50_001 }, () => document.createElement('div'))));

    const failure = await screen.getByRole('button', { name: 'First' }).tap(REFUSAL_WAIT).then(() => undefined, (error: unknown) => error);

    // The reason is in the failure as a test's output prints it, with its causes.
    expect(inspect(failure)).toContain('the window was read only in part (more than 50000 elements)');
  });

  it('leaves a control under aria-hidden out of role queries, while text and CSS locators still find it', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div aria-hidden="true"><button id="copy">Save</button></div>
      <button>Save</button>
      <div aria-hidden="TRUE"><span id="host"></span></div>
      <div id="component"><button>Slotted</button></div>
      <button>Outside</button>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Inner</button>';
        document.getElementById('component').attachShadow({ mode: 'open' }).innerHTML = '<div aria-hidden="true"><slot></slot></div>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('button')).toHaveText(['Save', 'Outside']);
    await expect(screen.getByRole('button', { name: 'Inner' })).toHaveCount(0);
    await expect(screen.locator('[aria-hidden="true"]').getByRole('button')).toHaveCount(0);

    await expect(screen.getByText('Save')).toHaveCount(2);
    await expect(screen.locator('#copy')).toBeVisible();
    await expect(screen.locator('#copy')).toHaveRole('button');
    await expect(screen.locator('#component button')).toHaveText('Slotted');
  });

  it('matches a heading level only where the page states one', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><div role="heading">Bare</div><div role="heading" aria-level="2">Stated</div><h2>Tag</h2>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('heading', { level: 2 })).toHaveText(['Stated', 'Tag']);
  });

  it('lists role matches in the same order as CSS matches around a shadow host', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div id="host"><button>light</button></div>
      <button>after</button>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<slot></slot><button>shadow</button>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('button')).toHaveText(['light', 'shadow', 'after']);
    await expect(screen.locator('button')).toHaveText(['light', 'shadow', 'after']);
  });

  it('hides a checkbox drawn by its label when an ancestor has display: none or hidden', async () => {
    const box = 'style="position: absolute; width: 0; height: 0; margin: 0; border: 0; padding: 0"';
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <label for="drawn">Drawn</label><input type="checkbox" id="drawn" ${box}>
      <label for="gone">Gone</label><div style="display: none"><input type="checkbox" id="gone" ${box}></div>
      <label for="unlisted">Unlisted</label><div hidden><span><input type="checkbox" id="unlisted" ${box}></span></div>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('checkbox')).toHaveCount(1);
    await expect(screen.getByRole('checkbox')).toHaveAccessibleName('Drawn');
    await expect(screen.locator('#gone')).toHaveCount(1);
    await expect(screen.locator('#gone')).toBeHidden();
    await expect(screen.locator('#unlisted')).toHaveCount(1);
    await expect(screen.locator('#unlisted')).toBeHidden();
  });

  it('finds elements that a page never shows, such as head title and meta, table columns, and canvas fallback content, by CSS or test id', async () => {
    await using context = await launchApp(oneWindow(`<html><head><title>Invoices</title><meta name="theme-color" content="#123456"></head><body>
      <table><colgroup><col data-testid="amount"></colgroup><tr><td>1</td></tr></table>
      <canvas><button id="fallback">Redraw</button></canvas>
      </body></html>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('head > title')).toHaveText('Invoices');
    await expect(screen.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#123456');
    await expect(screen.getByTestId('amount')).toHaveCount(1);
    await expect(screen.locator('#fallback')).toHaveAccessibleName('Redraw');
    await expect(screen.getByText('Invoices')).toHaveCount(0);
  });

  it('reports that the page\'s html element is in the viewport', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><p>Text</p>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('html')).toBeInViewport();
  });

  it('matches a CSS locator in the document and in open and script-attached closed shadow roots, one root at a time', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <p class="hit">document</p>
      <div id="host"></div>
      <div><template shadowrootmode="closed"><p class="hit">declared closed</p></template></div>
      <script>
        const root = document.getElementById('host').attachShadow({ mode: 'open' });
        root.innerHTML = '<p class="hit">open</p><div id="nested"></div>';
        root.getElementById('nested').attachShadow({ mode: 'open' }).innerHTML = '<p class="hit">nested open</p>';
        document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<p class="hit">closed</p>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await screen.evaluate(() => {
      document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<p class="hit">closed later</p>';
    });

    expect((await screen.locator('.hit').allTextContents()).toSorted()).toEqual(['closed', 'closed later', 'document', 'nested open', 'open']);
    await expect(screen.locator('#host .hit')).toHaveCount(0);
  });

  it('reports how much of an element a clipping scroller leaves in the viewport', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <body style="margin: 0">
        <div style="width: 100px; height: 100px; overflow: hidden; position: relative">
          <div id="half" style="width: 100px; height: 100px; margin-top: 50px"></div>
          <div id="scrolled-out" style="width: 100px; height: 50px; margin-top: 500px"></div>
          <div id="fixed" style="position: fixed; left: 0; top: 0; width: 10px; height: 10px"></div>
        </div>
        <div id="below" style="margin-top: 5000px; width: 10px; height: 10px"></div>
        <span id="boxless" style="display: none">N</span>
      </body>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('#half')).toBeInViewport({ ratio: 0.5 });
    await expect(screen.locator('#half')).not.toBeInViewport({ ratio: 0.6 });
    await expect(screen.locator('#fixed')).toBeInViewport({ ratio: 1 });
    await expect(screen.locator('#scrolled-out')).not.toBeInViewport();
    await expect(screen.locator('#below')).not.toBeInViewport();
    await expect(screen.locator('#boxless')).not.toBeInViewport();
  });
});
