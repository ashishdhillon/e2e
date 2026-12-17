/**
 * `viewportIntersection` measures what Playwright's `toBeInViewport` does:
 * the share of an element's box inside the viewport once the viewport and
 * every clipping ancestor, a scroll container or a frame included, cut it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, NodeRef } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { testPage, type TestPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const BOX = 'position: absolute; width: 100px; height: 100px';

const DOCUMENT = `
  <style>body { margin: 0; height: 3000px }</style>
  <div id="inside" style="${BOX}; left: 10px; top: 10px"></div>
  <div id="half-off" style="${BOX}; left: -50px; top: 200px"></div>
  <div id="below" style="${BOX}; left: 10px; top: 2000px"></div>
  <div style="${BOX}; left: 300px; top: 10px; overflow: hidden">
    <div id="half-clipped" style="${BOX}; left: 50px"></div>
    <div id="clipped-out" style="${BOX}; top: 200px"></div>
  </div>
  <div style="${BOX}; left: 500px; top: 10px; overflow: auto">
    <div style="height: 1000px"></div>
    <div id="scrolled-away" style="height: 50px"></div>
  </div>
  <div id="empty" style="position: absolute; left: 10px; top: 400px; width: 0; height: 10px"></div>
  <div id="flat" style="position: absolute; left: 10px; top: 420px; width: 10px; height: 0"></div>
  <div id="no-box" style="display: none"></div>
  <input id="secret" type="password" value="hunter2" style="position: absolute; left: 10px; top: 500px">
  <iframe id="frame" style="${BOX}; left: 700px; top: 10px; border: 0"
    srcdoc="<div id='framed' style='${BOX}; left: 50px; top: 0'></div>"></iframe>
`;

describe('viewport intersection on the web engine', () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  let page: TestPage;

  /** The one element `selector` names, inside `frame` when given. */
  async function locate(selector: string, frame?: string): Promise<NodeRef> {
    const source: LocatorExpression = { kind: 'custom', type: 'selector', value: selector };
    const [node, ...rest] = await handle.locate(frame === undefined ? source : { kind: 'custom', type: 'frame', value: frame, source }, operation);
    expect(rest).toEqual([]);
    return node!.ref;
  }

  const measure = async (selector: string, frame?: string) =>
    handle.measureViewportIntersection(await locate(selector, frame), operation);

  beforeAll(async () => {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    page = await testPage(handle);
    await page.setContent(DOCUMENT);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('measures the share of the box the viewport and clipping ancestors leave', async () => {
    expect(await measure('#inside')).toEqual({ intersects: true, ratio: 1 });
    expect(await measure('#half-off')).toEqual({ intersects: true, ratio: 0.5 });
    expect(await measure('#below')).toEqual({ intersects: false, ratio: 0 });
    expect(await measure('#half-clipped')).toEqual({ intersects: true, ratio: 0.5 });
    expect(await measure('#clipped-out')).toEqual({ intersects: false, ratio: 0 });
    expect(await measure('#scrolled-away')).toEqual({ intersects: false, ratio: 0 });
    expect(await measure('#framed', '#frame')).toEqual({ intersects: true, ratio: 0.5 });
  });

  it('reads an element with no box or an empty one as outside', async () => {
    expect(await measure('#empty')).toEqual({ intersects: false, ratio: 0 });
    expect(await measure('#flat')).toEqual({ intersects: false, ratio: 0 });
    expect(await measure('#no-box')).toEqual({ intersects: false, ratio: 0 });
  });

  it('measures a password field like any other element', async () => {
    expect(await measure('#secret')).toEqual({ intersects: true, ratio: 1 });
  });

  it('follows scrolling, and a removed element is stale', async () => {
    const below = await locate('#below');
    await page.evaluate(() => window.scrollTo(0, 1950));
    expect(await handle.measureViewportIntersection(below, operation)).toEqual({ intersects: true, ratio: 1 });
    await page.evaluate(() => window.scrollTo(0, 0));

    await page.evaluate(() => document.getElementById('below')!.remove());
    await expect(handle.measureViewportIntersection(below, operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('reads an element the page replaces every frame as stale, never as outside', async () => {
    await page.evaluate(() => {
      const make = () => {
        const ticker = document.createElement('button');
        ticker.id = 'ticker';
        ticker.textContent = 'Ticker';
        ticker.style.cssText = 'position: fixed; left: 10px; top: 600px';
        return ticker;
      };
      document.body.append(make());
      const swap = () => {
        document.getElementById('ticker')?.replaceWith(make());
        requestAnimationFrame(swap);
      };
      requestAnimationFrame(swap);
    });
    for (let round = 0; round < 5; round += 1) {
      const ticker = await locate('#ticker');
      await expect(handle.measureViewportIntersection(ticker, operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
    }
  });
});
