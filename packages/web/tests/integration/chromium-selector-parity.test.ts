/**
 * Playwright selector and role-query parity regressions for Chromium CDP,
 * verified side-by-side against Playwright Chromium where applicable.
 */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { appAt, call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';
import { querySelectorAllDeep, queryXPath } from '../../src/chromium/in-page/node-ops.ts';

const op = call({ timeoutMs: 15_000 });

const byRole = (role: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: {
    kind: 'role',
    value: { kind: 'string', value: role, exact: true },
    ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
  },
});

const rawSelector = (value: string): LocatorExpression => ({ kind: 'custom', type: 'selector', value });

describe('Chromium CDP selector and role-query parity', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  let pwBrowser: Browser;
  let pwPage: Page;

  beforeAll(async () => {
    ({ worker } = await startWorker({}, { app: appAt(undefined) }));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
    pwBrowser = await chromium.launch({ headless: true });
    pwPage = await pwBrowser.newPage();
  });

  afterAll(async () => {
    await pwBrowser?.close();
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  const setBoth = async (html: string, init?: () => void): Promise<void> => {
    const tab = await testPage(handle);
    await tab.setContent(html);
    await pwPage.setContent(html);
    if (init !== undefined) {
      await tab.evaluate(init);
      await pwPage.evaluate(init);
    }
  };

  const rawIds = async (selector: string): Promise<(string | undefined)[]> =>
    (await handle.locate(rawSelector(selector), op)).map((node) => node.testId);

  const pwIds = async (selector: string): Promise<(string | null)[]> =>
    pwPage.locator(selector).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));

  const expectSameAsPlaywright = async (selector: string, expected: readonly string[]): Promise<void> => {
    expect(await pwIds(selector)).toEqual(expected);
    expect(await rawIds(selector)).toEqual(expected);
  };

  it('aligns raw role= disabled states for native controls, options, optgroups, and shadow-isolated fieldsets', async () => {
    await setBoth(
      `
        <button disabled data-testid="native">Native</button>
        <div role="button" disabled data-testid="custom">Custom</div>
        <div aria-disabled="true"><button data-testid="desc">Desc</button></div>
        <select disabled><option data-testid="opt-enabled">Berlin</option><option disabled data-testid="opt-disabled">Paris</option></select>
        <fieldset disabled><select><option data-testid="opt-fs-disabled">Rome</option></select></fieldset>
        <fieldset disabled><div id="shadow-fs-host"></div></fieldset>
      `,
      () => {
        document.getElementById('shadow-fs-host')!.attachShadow({ mode: 'open' }).innerHTML =
          '<select><option data-testid="opt-shadow-enabled">Tokyo</option></select>';
      },
    );
    await expectSameAsPlaywright('role=button[disabled=true]', ['native', 'desc']);
    await expectSameAsPlaywright('role=button[disabled=false]', ['custom']);
    await expectSameAsPlaywright('role=option[name="Berlin"][disabled=false]', ['opt-enabled']);
    await expectSameAsPlaywright('role=option[name="Paris"][disabled=true]', ['opt-disabled']);
    await expectSameAsPlaywright('role=option[name="Rome"][disabled=true]', ['opt-fs-disabled']);
    await expectSameAsPlaywright('role=option[name="Tokyo"][disabled=false]', ['opt-shadow-enabled']);
    await expectSameAsPlaywright('role=option[name="Tokyo"][disabled=true]', []);
  });

  it('aligns raw role= shadow-host accname in default and include-hidden modes', async () => {
    await setBoth(
      `
        <x-box id="shadow-btn" role="button" data-testid="shadow-btn">Fallback</x-box>
        <button data-testid="inc-hidden"><span aria-hidden="true">Help</span> FAQ</button>
      `,
      () => {
        document.getElementById('shadow-btn')!.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow</span>';
      },
    );
    await expectSameAsPlaywright('role=button[name="Shadow"]', ['shadow-btn']);
    await expectSameAsPlaywright('role=button[name="FallbackShadow"]', []);
    await expectSameAsPlaywright('role=button[include-hidden=true][name="FallbackShadow"]', ['shadow-btn']);
    await expectSameAsPlaywright('role=button[include-hidden=true][name="Help FAQ"]', ['inc-hidden']);
  });

  it('aligns raw role= accname descendant exclusions, table/figure captions, aria-owns, block separators, placeholder types, and prohibited roles', async () => {
    await setBoth(`
      <style>.show-og[hidden] { display: block !important; }</style>
      <select>
        <optgroup hidden label="Hidden"><option data-testid="opt-hidden">One</option></optgroup>
        <optgroup hidden class="show-og" label="Shown"><option data-testid="opt-shown-override">Override</option></optgroup>
        <option data-testid="opt-vis">Two</option>
      </select>
      <div role="button" data-testid="status-btn">Inbox <span role="status" aria-labelledby="counter">3</span></div><span id="counter">Unread</span>
      <div role="button" data-testid="empty-block">Alpha<div></div>Beta</div>
      <input type="text" placeholder="Hello" data-testid="ph-text">
      <input type="date" placeholder="Hello" data-testid="ph-date">
      <input type="color" placeholder="Hello" data-testid="ph-color">
      <strong title="Label" data-testid="prohibited-strong">Word</strong>
      <p aria-label="Label" data-testid="prohibited-p">Para</p>
      <time aria-label="Label" data-testid="prohibited-time">noon</time>
      <button data-testid="note-btn">Inbox <span role="note">3</span></button>
      <button data-testid="tablist-btn">Inbox <span role="tablist">3</span></button>
      <button data-testid="math-btn">Inbox <math><mi>3</mi></math></button>
      <button aria-owns="owned-note" data-testid="owns-note-btn">Mail</button><span id="owned-note" role="note">9</span>
      <div role="button" data-testid="table-cap-btn">Open <table><caption>Q1</caption><tr><td>100</td></tr></table></div>
      <div role="button" data-testid="table-plain-btn">Open <table><tr><td>Report</td></tr></table></div>
      <div role="button" data-testid="table-title-btn">Open <table title="T"><tr><td>Summary</td></tr></table></div>
      <div role="button" data-testid="table-pres-btn">Open <table role="presentation"><caption>Cap</caption><tr><td>Cell</td></tr></table></div>
      <div role="button" data-testid="fig-aria-btn">Open <figure aria-label="Photo"><figcaption>Caption</figcaption></figure></div>
      <div role="button" aria-owns="owned-fig" data-testid="fig-owns-btn">Open <figure id="owned-fig" aria-label="Snap"></figure></div>
    `);
    await expectSameAsPlaywright('role=option', ['opt-shown-override', 'opt-vis']);
    await expectSameAsPlaywright('role=button[name="Inbox Unread"]', ['status-btn']);
    await expectSameAsPlaywright('role=button[name="Alpha Beta"]', ['empty-block']);
    await expectSameAsPlaywright('role=button[name="AlphaBeta"]', []);
    await expectSameAsPlaywright('role=textbox[name="Hello"]', ['ph-text']);
    await expectSameAsPlaywright('role=strong[name="Label"]', []);
    await expectSameAsPlaywright('role=paragraph[name="Label"]', []);
    await expectSameAsPlaywright('role=time[name="Label"]', []);
    await expectSameAsPlaywright('role=button[name="Inbox"]', ['note-btn', 'tablist-btn', 'math-btn']);
    await expectSameAsPlaywright('role=button[name="Inbox 3"]', []);
    await expectSameAsPlaywright('role=button[name="Mail"]', ['owns-note-btn']);
    await expectSameAsPlaywright('role=button[name="Open Q1"]', ['table-cap-btn']);
    await expectSameAsPlaywright('role=button[name="Open Report"]', ['table-plain-btn']);
    await expectSameAsPlaywright('role=button[name="Open Summary"]', ['table-title-btn']);
    await expectSameAsPlaywright('role=button[name="Open Cap Cell"]', ['table-pres-btn']);
    await expectSameAsPlaywright('role=button[name="Open Photo"]', ['fig-aria-btn']);
    await expectSameAsPlaywright('role=button[name="Open Snap"]', ['fig-owns-btn']);
  });

  it('aligns anchored regex text matching and shadow-root text suppression', async () => {
    await setBoth(
      '<button data-testid="outer">Save <span>or <b data-testid="deep">Save</b> as</span></button><div id="shadow-text" data-testid="shadow-text-host"></div>',
      () => {
        document.getElementById('shadow-text')!.attachShadow({ mode: 'open' }).innerHTML = 'Hello <span>or <b>Hello</b></span>';
      },
    );
    await expectSameAsPlaywright('button:text-matches("^Save")', ['outer']);
    await expectSameAsPlaywright('text=/^Save/', ['outer', 'deep']);
    expect(await rawIds('text:light=/^Hello/')).toEqual([]);
  });

  it('validates CSS syntax up front while matching Playwright on empty-prefix non-CSS chains, shorthand quotes, and uppercase pseudo-classes', async () => {
    await setBoth(`
      <article data-testid="art">First</article>
      <div id="box" data-testid="box"><span data-testid="box-span">Hi</span></div>
      <section data-testid="sec-a"><button>A</button></section>
      <section data-testid="sec-b"><button>B</button></section>
      <button id='"ok"' data-testid="quoted">Yes</button>
      <button id="ok" data-testid="plain">OK</button>
    `);
    await expect(handle.locate(rawSelector('#absent >> css=div['), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('#absent >> :nth-match(div..x, 1)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('button:has(div[)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expectSameAsPlaywright('#absent >> xpath=///[', []);
    await expectSameAsPlaywright('#absent >> role=button[bogus=1]', []);
    await expectSameAsPlaywright('#absent >> text=/[/', []);
    await expectSameAsPlaywright('#absent >> :nth-match(span, 0)', []);
    await expectSameAsPlaywright('id="ok"', ['quoted']);
    await expectSameAsPlaywright('id=ok', ['plain']);
    await expectSameAsPlaywright('article:VISIBLE', ['art']);
    await expectSameAsPlaywright('article:HAS-TEXT("First")', ['art']);
    await expectSameAsPlaywright('#box >> :SCOPE', ['box']);
    await expectSameAsPlaywright('#box >> :SCOPE > span', ['box-span']);
    await expectSameAsPlaywright(':is(:nth-match(span, 1), :nth-match(article, 1))', ['art', 'box-span']);

    const filtered: LocatorExpression = {
      kind: 'filter',
      source: rawSelector('section'),
      has: rawSelector(':NTH-MATCH(button, 1)'),
    };
    expect((await handle.locate(filtered, op)).map((node) => node.testId)).toEqual(['sec-a', 'sec-b']);
  });

  it('handles form controls named ownerDocument across display:contents forms and fallback ARIA role lists in check()', async () => {
    const tab = await testPage(handle);
    await setBoth(`
      <form id="empty-shadow-form"></form><input form="empty-shadow-form" name="ownerDocument">
      <form style="display:contents" data-testid="contents-form">Text<input name="ownerDocument"><button data-testid="go">Go</button></form>
      <div id="cb" role="toggle checkbox" aria-checked="false" tabindex="0">Subscribe</div>
      <div id="btn" role="button checkbox" aria-checked="false" tabindex="0">NotCheckbox</div>
    `);
    await tab.evaluate(() => {
      document.getElementById('cb')!.addEventListener('click', (event) => {
        const el = event.currentTarget as HTMLElement;
        el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      });
    });
    await expectSameAsPlaywright('#empty-shadow-form >> form:has(button)', []);
    expect(await rawIds('role=button[name="Go"]')).toEqual(['go']);
    await expectSameAsPlaywright('form[data-testid="contents-form"]:visible', ['contents-form']);
    // Direct node-ops check: <form><input name="parentElement"> must not loop infinitely in option disabled checks.
    const parentShadowIds = await tab.evaluate(
      `(() => {
        const host = document.createElement('div');
        host.innerHTML = '<form><input name="parentElement"><select><option data-testid="shadow-parent-opt">Choice</option></select></form>';
        document.body.appendChild(host);
        try {
          const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
          const queryXPath = ${queryXPath.toString()};
          return querySelectorAllDeep(host, 'role=option[name="Choice"][disabled=false]', queryXPath).map((el) => el.getAttribute('data-testid'));
        } finally {
          host.remove();
        }
      })()`,
    );
    expect(parentShadowIds).toEqual(['shadow-parent-opt']);

    const [cb] = await handle.locate(byRole('checkbox', 'Subscribe'), op);
    await handle.perform(cb!.ref, { kind: 'check' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('true');
    await handle.perform(cb!.ref, { kind: 'uncheck' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('false');

    const [btn] = await handle.locate(rawSelector('#btn'), op);
    await expect(handle.perform(btn!.ref, { kind: 'check' }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});
