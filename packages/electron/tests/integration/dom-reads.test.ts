/**
 * What a test reads off a window's page: whether a control shows, its value,
 * whether it is checked or disabled, and what a modal dialog leaves readable,
 * across shadow trees, slots, and wrappers that draw no box of their own.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, oneWindow } from './app.ts';

/** The style of a checkbox that takes no room on the page, which only a label can draw. */
const NO_BOX = 'position:absolute;width:0;height:0;margin:0;border:0;padding:0';

describe('a checkbox drawn by its label', () => {
  it('shows a checkbox drawn by a label in its own shadow tree, and hides one when only a label outside its shadow tree names it', async () => {
    const page = `<body><label for="inner">Outside</label><div id="host"></div><div id="paired"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" id="inner" data-testid="inner" style="${NO_BOX}">';
      document.getElementById('paired').attachShadow({ mode: 'open' }).innerHTML = '<div><label for="pair">Box</label></div><div><input type="checkbox" id="pair" data-testid="pair" style="${NO_BOX}"></div>';
    </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('pair')).toBeVisible();
    await expect(context.screen.getByTestId('inner')).toBeAttached();
    await expect(context.screen.getByTestId('inner')).toBeHidden();
  });

  it('shows a slotted checkbox drawn by a label around its shadow host', async () => {
    const page = `<body><label>Wrapped <span id="host"><input type="checkbox" data-testid="wrapped" style="${NO_BOX}"></span></label><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<b><slot></slot></b>';
    </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('wrapped')).toBeVisible();
  });
});

describe('values and states read from the DOM', () => {
  it('finds controls in a closed shadow root that the first script of a new window attached', async () => {
    // The script comes before the title, so a window that shows its title has run it.
    const page = (title: string) => dataUrl(`<head><script>document.documentElement.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<button>Early</button>';</script><title>${title}</title></head><body><button>Late</button></body>`);
    await using context = await launchApp(oneWindow('<title>First</title>'));
    await context.app.open();

    await context.app.evaluate(({ BrowserWindow }, urls) => {
      for (const url of urls) {
        void new BrowserWindow({ show: false }).loadURL(url);
      }
    }, [page('Second'), page('Third')]);

    for (const title of ['Second', 'Third']) {
      const screen = await context.waitForScreen({ title });

      await expect.poll(async () => (await screen.getByRole('button').allTextContents()).toSorted()).toEqual(['Early', 'Late']);
    }
  });

  it('reads a hidden editing host\'s text and a hidden switch\'s checked state', async () => {
    const page = '<body><div contenteditable hidden data-testid="editor">Hidden <b>text</b></div><div role="switch" aria-checked="true" data-testid="switch" hidden>Wi-Fi</div></body>';
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('editor')).toHaveValue('Hidden text');
    await expect(context.screen.getByTestId('switch')).toBeChecked();
  });

  it('reads a hidden control as disabled by a fieldset in its own tree, not by one across a shadow boundary', async () => {
    const page = `<body><fieldset disabled><div id="host"></div><input type="checkbox" data-testid="light" style="display:none"></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" data-testid="shadowed" style="display:none">';
    </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('light')).toBeDisabled();
    await expect(context.screen.getByTestId('shadowed')).toBeEnabled();
  });

  it('reads inherited aria-disabled on hidden elements by their first valid role, and on table cells by their table\'s role', async () => {
    const hidden = 'style="display:none"';
    const page = `<body><div aria-disabled="true">
      <div role="x-foo button" data-testid="listed" ${hidden}>Save</div>
      <table role="grid"><tr><td data-testid="gridcell" ${hidden}>1</td></tr></table>
      <table><tr><td data-testid="cell" ${hidden}>1</td></tr></table>
      <table><tr><th data-testid="lone" ${hidden}>Name</th></tr></table>
      <table><tr><th data-testid="header" ${hidden}>Name</th></tr><tr><td>1</td></tr></table>
    </div></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('listed')).toBeDisabled();
    await expect(context.screen.getByTestId('gridcell')).toBeDisabled();
    await expect(context.screen.getByTestId('cell')).toBeEnabled();
    await expect(context.screen.getByTestId('lone')).toBeEnabled();
    await expect(context.screen.getByTestId('header')).toBeDisabled();
  });

  it('reads a hidden control slotted into a shadow tree as disabled by a fieldset around its host', async () => {
    const page = `<body><fieldset disabled><div id="host"><input type="checkbox" data-testid="slotted" style="display:none"></div></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';
    </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByTestId('slotted')).toBeDisabled();
  });

  it('reads a hidden control as enabled when only a fieldset in another component\'s shadow tree is disabled', async () => {
    // A Lit-style app: the control sits in #outer's shadow tree, slotted into an inner component whose own shadow tree
    // wraps the slot in a disabled fieldset. The fieldset is in another tree, so the browser does not disable it.
    const page = `<body><div id="outer"></div><script>
      customElements.define('x-group', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<fieldset disabled><slot></slot></fieldset>'; } });
      document.getElementById('outer').attachShadow({ mode: 'open' }).innerHTML = '<x-group><input type="checkbox" data-testid="nested" style="display:none"></x-group>';
    </script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    expect(await context.screen.evaluate(() => document.getElementById('outer')?.shadowRoot?.querySelector('input')?.matches(':disabled'))).toBe(false);
    await expect(context.screen.getByTestId('nested')).toBeEnabled();
  });
});

describe('a modal dialog', () => {
  it('leaves the page behind an open modal out of screen.tree(), and still finds it with a locator', async () => {
    const page = `<body><button>Behind modal</button><dialog id="modal"><p>In modal</p><div class="field"><input aria-label="Name"><span style="display:none">Required</span></div><button>Submit</button></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    const tree = await context.screen.tree();

    expect(tree).toContain('dialog');
    expect(tree).toContain('button "Submit"');
    expect(tree).not.toContain('Behind modal');
    expect(tree).not.toContain('Required');

    // A locator reads every element, the blocked ones too: the click on one is what the dialog refuses.
    await expect(context.screen.getByRole('button')).toHaveText(['Behind modal', 'Submit']);
    await expect(context.screen.getByText(/only-in-script/)).toHaveCount(0);
  });

  it.each(['aria-modal="false"', 'role="menu"'])('never reads a script\'s source as page text when a modal dialog has %s', async (attributes) => {
    // showModal() still blocks the page, but Chromium does not call the dialog modal, so nothing
    // exempts the elements that hold it: blocking all of them would read <body> with the script's source.
    const page = `<body><button>Behind modal</button><dialog id="modal" ${attributes}><p>In modal</p></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    await using context = await launchApp(oneWindow(page));
    await context.app.open();

    await expect(context.screen.getByText('In modal')).toHaveCount(1);
    await expect(context.screen.getByText(/only-in-script/)).toHaveCount(0);
  });
});

describe('a link', () => {
  it('shows a link\'s address resolved against the page\'s <base href>', async () => {
    await using context = await launchApp(oneWindow('<head><base href="https://example.com/help/"></head><body><a href="faq">FAQ</a></body>'));
    await context.app.open();

    expect(await context.screen.tree()).toContain('https://example.com/help/faq');
  });

  it('shows a link by its origin and path, without its query, fragment, or hidden text, while the locator reads the whole address', async () => {
    await using context = await launchApp(oneWindow('<a href="https://example.com/confirm?code=SECRET#part">Confirm</a><p style="display:none">Unseen</p>'));
    await context.app.open();

    const tree = await context.screen.tree();

    expect(tree).toContain('https://example.com/confirm');
    expect(tree).not.toContain('SECRET');
    expect(tree).not.toContain('#part');
    expect(tree).not.toContain('Unseen');
    await expect(context.screen.getByRole('link', 'Confirm')).toHaveAttribute('href', 'https://example.com/confirm?code=SECRET#part');
  });
});

describe('a display: contents wrapper', () => {
  it('finds each control inside a display: contents wrapper with a locator scoped to the wrapper, and each control on the page once', async () => {
    await using context = await launchApp(oneWindow('<body><span style="display:contents"><button>Inside</button></span><button>Outside</button></body>'));
    await context.app.open();

    await expect(context.screen.locator('span[style="display:contents"]').getByRole('button')).toHaveText(['Inside']);
    await expect(context.screen.getByRole('button')).toHaveText(['Inside', 'Outside']);
  });

  it('reads the text of aria-hidden content beside controls inside a display: contents wrapper', async () => {
    await using context = await launchApp(oneWindow('<body><span style="display:contents" data-testid="wrapper"><button>Go</button><span aria-hidden="true">Note</span></span></body>'));
    await context.app.open();

    await expect(context.screen.getByTestId('wrapper').getByRole('button')).toHaveText(['Go']);
    await expect(context.screen.getByTestId('wrapper')).toContainText('Note');
  });
});
