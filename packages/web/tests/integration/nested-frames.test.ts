/**
 * A `frameLocator` chain resolves each frame inside the one before it: the
 * inner selector is looked up in the outer frame's document, never in the
 * page, so validation and Playwright's own `frameLocator` chain agree. A
 * located node's box is in the top-level viewport, as the contract asks,
 * clipped by every frame around it the way the observed tree's boxes are.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { testPage, type TestPage, call, chromiumOf, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

/** Escapes HTML for a double-quoted attribute value, so a document can carry a nested `srcdoc`. */
function attribute(html: string): string {
  return html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/** Wraps `source` in `frame` scopes, outermost first, as a `browser.frameLocator` chain does. */
function withinFrames(selectors: readonly string[], source: LocatorExpression): LocatorExpression {
  return selectors.reduceRight<LocatorExpression>(
    (inner, selector) => ({ kind: 'custom', type: 'frame', value: selector, source: inner }),
    source,
  );
}

/** Probe a query for the observed node, including every competing match. */
function forObservedTarget(node: SemanticNode, source: LocatorExpression, path = node.framePath!): LocatorExpression {
  return { kind: 'custom', type: 'observedTarget', value: [node.ref.id, ...path], source };
}

const TWIN_FRAME = '<iframe class="twin" title="twin" srcdoc="<p>twin</p>"></iframe>';
const DEEP_DOCUMENT = '<button>Deep button</button>';
const INNER_DOCUMENT =
  '<button onclick="this.textContent = \'Inner clicked\'">Inner button</button>' +
  `<iframe id="deep" title="deep" srcdoc="${attribute(DEEP_DOCUMENT)}"></iframe>`;
const OUTER_DOCUMENT =
  `<h2>Outer</h2><iframe id="inner" title="inner" style="border:7px solid;padding:5px" srcdoc="${attribute(INNER_DOCUMENT)}"></iframe>` +
  TWIN_FRAME +
  TWIN_FRAME;
const HOST_DOCUMENT =
  '<h1>Host</h1><iframe id="aside" title="aside" srcdoc="<p>aside</p>"></iframe>' +
  TWIN_FRAME +
  `<iframe id="outer" title="outer" srcdoc="${attribute(OUTER_DOCUMENT)}"></iframe>`;

/** A role query for the one button named `name`. */
function buttonNamed(name: string): LocatorExpression {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: 'button', exact: true },
      name: { kind: 'string', value: name, exact: true },
    },
  };
}

/** The first node named `name` in the tree under `node`. */
function nodeNamed(node: SemanticNode, name: string): SemanticNode | undefined {
  if (node.name === name) return node;
  for (const child of node.children ?? []) {
    const found = nodeNamed(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

// The inner frame starts 190px into an outer frame 200px wide, so the outer
// frame shows its first 10px: a strip of "Cut" and nothing of "Gone".
const CLIPPED_INNER_DOCUMENT =
  '<body style="margin:0">' +
  '<button style="position:absolute;left:0;top:0;width:40px;height:20px">Cut</button>' +
  '<button style="position:absolute;left:50px;top:0;width:40px;height:20px">Gone</button>';
const CLIPPED_OUTER_DOCUMENT =
  '<body style="margin:0;overflow:hidden">' +
  `<iframe id="inner" title="inner" style="position:absolute;left:190px;top:10px;width:100px;height:80px;border:0" srcdoc="${attribute(CLIPPED_INNER_DOCUMENT)}"></iframe>`;
const CLIPPED_HOST_DOCUMENT =
  '<body style="margin:0">' +
  `<iframe id="outer" title="outer" style="width:200px;height:120px;border:0" srcdoc="${attribute(CLIPPED_OUTER_DOCUMENT)}"></iframe>`;

const INNER_BUTTON = buttonNamed('Inner button');
const DEEP_BUTTON = buttonNamed('Deep button');

describe('nested frame locators', () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  let page: TestPage;

  beforeAll(async () => {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    page = await testPage(handle);
    await page.setContent(HOST_DOCUMENT);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('resolves a two-level chain and taps inside the innermost frame', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner'], INNER_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Inner button']);
    await handle.perform(matches[0]!.ref, { kind: 'tap' }, operation);
    expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#outer')!.contentDocument!
      .querySelector<HTMLIFrameElement>('#inner')!.contentDocument!.querySelector('button')!.innerText)).toBe('Inner clicked');
  });

  it('reports a located node\'s box in the top-level viewport, past each frame\'s border and padding', async () => {
    // The inner document's one button, whatever an earlier test renamed it to.
    const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };
    const [node] = await handle.locate(withinFrames(['#outer', '#inner'], button), operation);
    const expected = await page.evaluate(() => {
      const outer = document.querySelector<HTMLIFrameElement>('#outer')!;
      const inner = outer.contentDocument!.querySelector<HTMLIFrameElement>('#inner')!;
      const { x, y, width, height } = inner.contentDocument!.querySelector('button')!.getBoundingClientRect();
      const left = (frame: HTMLIFrameElement) => frame.getBoundingClientRect().left + frame.clientLeft + parseFloat(getComputedStyle(frame).paddingLeft);
      const top = (frame: HTMLIFrameElement) => frame.getBoundingClientRect().top + frame.clientTop + parseFloat(getComputedStyle(frame).paddingTop);
      return { x: x + left(outer) + left(inner), y: y + top(outer) + top(inner), width, height };
    });
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(node!.rect![key]).toBeCloseTo(expected[key], 3);
  });

  it('resolves a three-level chain, counting the last frame inside the second', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner', '#deep'], DEEP_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Deep button']);
    await expect(handle.locate(withinFrames(['#outer', '#deep'], DEEP_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches "#deep"',
    });
  });

  it('names the inner selector when the outer frame holds no such frame, even though the page does', async () => {
    await expect(handle.locate(withinFrames(['#outer', '#aside'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches "#aside"',
      retryable: true,
    });
  });

  it('reports two matching frames inside the outer document as ambiguous, though the page holds one', async () => {
    expect(await page.evaluate(() => document.querySelectorAll('.twin').length)).toBe(1);
    await expect(handle.locate(withinFrames(['#outer', '.twin'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_AMBIGUOUS',
      message: '2 frames match ".twin"',
      retryable: false,
    });
  });

  it('rejects a positional path taken by an inserted sibling and an ambiguous path', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    expect(await handle.locate(probe, operation)).toHaveLength(1);
    await page.evaluate(() => new Promise<void>((resolve) => {
      const frame = document.querySelector('iframe')!;
      const sibling = frame.cloneNode(true);
      sibling.addEventListener('load', () => resolve(), { once: true });
      frame.before(sibling);
    }));
    expect(await handle.locate(probe, operation)).toEqual([]);
    expect(await handle.locate(forObservedTarget(save, buttonNamed('Save'), ['iframe']), operation)).toEqual([]);
  });

  it('rejects matches from a sibling that takes the observed frame position for one probe', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button><button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    await page.evaluate(() => new Promise<void>((resolve) => {
      const sibling = document.createElement('iframe');
      sibling.srcdoc = '<button>Save</button>';
      sibling.addEventListener('load', () => resolve(), { once: true });
      document.querySelector('iframe')!.before(sibling);
    }));
    expect(await handle.locate(probe, operation)).toEqual([]);
    await page.evaluate(() => document.querySelector('iframe')!.remove());
    expect(await handle.locate(probe, operation)).toHaveLength(2);
  });

  it('rejects a unique match when another button takes the observed name', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button><button>Reset</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    expect(await handle.locate(probe, operation)).toHaveLength(1);
    await page.evaluate(() => {
      const buttons = document.querySelector('iframe')!.contentDocument!.querySelectorAll('button');
      buttons[0]!.textContent = 'Reset';
      buttons[1]!.textContent = 'Save';
    });
    expect(await handle.locate(withinFrames(['iframe'], buttonNamed('Save')), operation)).toHaveLength(1);
    expect(await handle.locate(probe, operation)).toEqual([]);
  });

  it('keeps scopes independent across repeated checks and a shared ancestor', async () => {
    await page.setContent(HOST_DOCUMENT);
    const { root } = await handle.observe({}, operation);
    const inner = nodeNamed(root, 'Inner button')!;
    const deep = nodeNamed(root, 'Deep button')!;
    const probe = forObservedTarget(inner, INNER_BUTTON);
    expect(await handle.locate(probe, operation)).toMatchObject([{ framePath: inner.framePath }]);
    expect(await handle.locate(forObservedTarget(deep, DEEP_BUTTON), operation)).toMatchObject([{ framePath: deep.framePath }]);
    expect(await handle.locate(probe, operation)).toMatchObject([{ framePath: inner.framePath }]);
  });

  it('resolves unions, positions and descendant filters inside the observed document', async () => {
    const rows = '<ul><li><button>Save</button><button>Reset</button></li><li aria-label=Single><button>Save</button></li></ul>';
    await page.setContent(`<button>Reset</button><iframe srcdoc="${rows}"></iframe>`);
    const { root } = await handle.observe({}, operation);
    const save = nodeNamed(root, 'Save')!;
    const row = nodeNamed(root, 'Single')!;
    const buttons: LocatorExpression = { kind: 'union', left: buttonNamed('Save'), right: buttonNamed('Reset') };
    const matches = await handle.locate(forObservedTarget(save, buttons), operation);
    expect(matches.map((node) => node.name)).toEqual(['Save', 'Reset', 'Save']);
    const first = await handle.locate(forObservedTarget(save, { kind: 'index', source: buttons, index: 'first' }), operation);
    expect(first.map((node) => node.name)).toEqual(['Save']);
    const rowsWithSave: LocatorExpression = {
      kind: 'filter',
      source: { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } },
      has: buttonNamed('Save'),
      hasNot: buttonNamed('Reset'),
    };
    expect((await handle.locate(forObservedTarget(row, rowsWithSave), operation)).map((node) => node.text)).toEqual(['Save']);
  });

  it('checks a filter after an indexed value match in the observed frame', async () => {
    await page.setContent('<input value="shared"><iframe srcdoc="<textarea aria-label=Notes>shared</textarea>"></iframe>');
    const notes = nodeNamed((await handle.observe({}, operation)).root, 'Notes')!;
    const value = { kind: 'string', value: 'shared', exact: true } as const;
    const source: LocatorExpression = { kind: 'index', index: 'first', source: { kind: 'query', query: { kind: 'displayValue', value } } };
    const matches = await handle.locate(forObservedTarget(notes, { kind: 'filter', source, hasText: value }), operation);
    expect(matches.map((node) => node.name)).toEqual(['Notes']);
    expect(await handle.locate(forObservedTarget(notes, { kind: 'filter', source, hasNotText: value }), operation)).toEqual([]);
  });

  it('rejects frame traversal in any branch of an observed query', async () => {
    await page.setContent(HOST_DOCUMENT);
    const inner = nodeNamed((await handle.observe({}, operation)).root, 'Inner button')!;
    const nested = withinFrames(['#deep'], DEEP_BUTTON);
    const expressions: LocatorExpression[] = [
      { kind: 'index', source: nested, index: 'first' },
      { kind: 'union', left: nested, right: INNER_BUTTON },
      { kind: 'union', left: INNER_BUTTON, right: nested },
      { kind: 'filter', source: INNER_BUTTON, has: nested },
      { kind: 'filter', source: INNER_BUTTON, hasNot: nested },
    ];
    for (const expression of expressions) {
      await expect(handle.locate(forObservedTarget(inner, expression), operation)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    }
  });

  it('drops a Chromium probe if the frame navigates while its read is in flight', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const cdp = chromiumOf(handle).target(undefined).page;
    const callFunction = cdp.callFunction.bind(cdp);
    let navigated = false;
    const read = vi.spyOn(cdp, 'callFunction').mockImplementation(async (...args) => {
      const result = await callFunction(...args);
      if (args[0] !== cdp.mainFrame && !navigated) {
        navigated = true;
        await page.evaluate(() => new Promise<void>((resolve) => {
          const frame = document.querySelector('iframe')!;
          frame.addEventListener('load', () => resolve(), { once: true });
          frame.srcdoc = '<button>Replacement</button>';
        }));
      }
      return result;
    });
    try {
      expect(await handle.locate(forObservedTarget(save, buttonNamed('Save')), operation)).toEqual([]);
      expect(navigated).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it.each([
    { destination: 'srcdoc', cached: false },
    { destination: 'srcdoc', cached: true },
    { destination: 'data', cached: false },
    { destination: 'data', cached: true },
  ])('does not read a replacement $destination document (cached handle: $cached)', async ({ destination, cached }) => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    if (cached) expect(await handle.locate(probe, operation)).toHaveLength(1);
    await page.evaluate((kind) => new Promise<void>((resolve) => {
      const frame = document.querySelector('iframe')!;
      const html = `<button>Save</button><script>
        onmessage = () => {
          const button = document.querySelector('button');
          parent.postMessage(Symbol.for('e2e.locate.reads') in button || Symbol.for('e2e.observation.ref') in button, '*');
        };
      </script>`;
      frame.addEventListener('load', () => resolve(), { once: true });
      if (kind === 'srcdoc') frame.srcdoc = html;
      else {
        frame.src = 'data:text/html,' + encodeURIComponent(html);
        frame.removeAttribute('srcdoc');
      }
    }), destination);
    const wasRead = () => page.evaluate(() => new Promise<boolean>((resolve) => {
      window.addEventListener('message', (event) => resolve(event.data), { once: true });
      document.querySelector('iframe')!.contentWindow!.postMessage('check', '*');
    }));
    expect(await handle.locate(probe, operation)).toEqual([]);
    expect(await wasRead()).toBe(false);
    expect(await handle.locate(withinFrames(['iframe'], buttonNamed('Save')), operation)).toHaveLength(1);
    expect(await wasRead()).toBe(true);
  });

  it.each(['open', 'closed'])('distinguishes same-named frames across a %s shadow root', async (mode) => {
    await page.setContent(`<iframe name="panel" srcdoc="<button>Light</button>"></iframe>
      <div></div><script>
        document.querySelector('div').attachShadow({ mode: '${mode}' }).innerHTML =
          '<iframe role="group" name="panel" srcdoc="<button>Shadow</button>"></iframe>';
      </script>`);
    const { root } = await handle.observe({}, operation);
    const light = nodeNamed(root, 'Light')!;
    const shadow = nodeNamed(root, 'Shadow')!;
    expect(await handle.locate(forObservedTarget(shadow, buttonNamed('Shadow')), operation)).toEqual([]);
    const matches = await handle.locate(forObservedTarget(light, buttonNamed('Light')), operation);
    expect(matches.map((node) => node.name)).toEqual(['Light']);
  });

  describe('in a frame the outer frame clips', () => {
    const within = (name: string): LocatorExpression => withinFrames(['#outer', '#inner'], buttonNamed(name));

    beforeAll(async () => {
      await page.setContent(CLIPPED_HOST_DOCUMENT);
      const deadline = Date.now() + 5_000;
      for (;;) {
        const found = await handle.locate(within('Gone'), operation).catch(() => []);
        if (found.length === 1) break;
        if (Date.now() >= deadline) throw new Error('timed out waiting for nested clipped frame to load');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });

    it('clips a located box to the part the outer frame shows, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Cut'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Cut');
      expect(located!.rect).toEqual({ x: 190, y: 10, width: 10, height: 20 });
      expect(located!.rect).toEqual(observed!.rect);
      expect(located!.origin).toEqual(observed!.origin);
    });

    it('gives a located node the outer frame hides no box, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Gone'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Gone');
      expect(observed).toBeDefined();
      expect(observed!.rect).toBeUndefined();
      expect(located!.name).toBe('Gone');
      expect(located!.rect).toBeUndefined();
    });
  });

  describe('ancestor iframe stability and scrolling', () => {
    it('waits for a transitioning ancestor iframe to settle before tapping inside it', async () => {
      await page.setContent(`
        <body style="margin:0">
          <iframe
            id="moving"
            title="moving"
            style="position:absolute;left:20px;top:20px;width:240px;height:120px;border:0;transition:top 250ms linear,height 250ms linear"
            srcdoc="${attribute('<body style="margin:0"><button id="go" style="width:120px;height:40px" onclick="window.top.clickedAt = window.top.document.querySelector(\'#moving\').getBoundingClientRect().top; this.textContent = \'Settled\'">Go</button></body>')}"
          ></iframe>
        </body>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation);
      await page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>('#moving')!;
        frame.getBoundingClientRect();
        frame.style.top = '260px';
        frame.style.height = '80px';
      });
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      const clickedAt = await page.evaluate(() => (window as unknown as { clickedAt?: number }).clickedAt);
      expect(clickedAt).toBe(260);
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#moving')!.contentDocument!.querySelector('#go')!.textContent)).toBe('Settled');
    });

    it('scrolls an offscreen ancestor iframe into view before tapping inside it', async () => {
      await page.setContent(`
        <body style="margin:0">
          <div style="height:2000px">spacer</div>
          <iframe
            id="below"
            title="below"
            style="width:240px;height:100px;border:0"
            srcdoc="${attribute('<body style="margin:0"><button id="far" style="width:120px;height:40px" onclick="this.textContent = \'Reached\'">Far</button></body>')}"
          ></iframe>
        </body>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#below'], buttonNamed('Far')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#below'], buttonNamed('Far')), operation);
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#below')!.contentDocument!.querySelector('#far')!.textContent)).toBe('Reached');
    });
  });
});
