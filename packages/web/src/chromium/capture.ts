/**
 * Pixels: screenshots of the viewport or the whole page with every secure
 * field painted over, in the main document and in every frame's, the caret
 * hidden and animations stopped by the same placement. Each frame is masked
 * twice: in the page's own world, which knows its closed shadow roots, and
 * in an isolated world, whose DOM queries the page cannot replace. A capture
 * whose masks did not hold (a navigation under it, a field that appeared or
 * moved, a document with no record of its closed shadow roots) is withheld.
 */

import { CallBudget, ConfigurationError, EngineError, raceAbort, TestError, withTimeout, type EngineCall, type EngineScreenshotOptions, type ObservationPixels, type ScreenshotScale } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, placeMasks, removeMasks, SECURE_FIELD_SELECTOR, type MaskState } from '@e2e-dev/dom';
import type { Session } from './cdp/connection.ts';
import { translateCdpError } from './errors.ts';
import { newObjectGroup, type CdpFrame, type CdpPage } from './page.ts';

/** Budget for one masked capture of an observation, still capped by its call: a heavy page costs the observation a moment, not the step. */
const PIXEL_CAPTURE_TIMEOUT_MS = 10_000;

/** The most one frame may hold a capture while its masks are placed or taken away. */
const FRAME_MASK_TIMEOUT_MS = 2_000;

/** The most password fields inside closed shadow roots one capture checks one by one; a page with more is withheld. */
const MAX_CLOSED_FIELDS = 64;

/** The viewport at mask placement, in CSS pixels. */
interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly ratio: number;
}

/**
 * What the watch on a frame's viewport saw under a capture: it was `lost`;
 * the page `scrolled`; the viewport was left another size (`sized`); a layout
 * at another size put a secure field away from its mask (`reflowed`); or one
 * did and every secure field the isolated world sees stayed put (`resized`).
 */
type Disturbance = 'lost' | 'scrolled' | 'sized' | 'reflowed' | 'resized';

/** Mask placement or removal in one world of a frame: in the page's own, whether closed shadow roots were tracked; in the isolated one, the viewport at placement and at removal what its watch saw under the capture, if anything. */
interface FrameMasks extends MaskState {
  readonly tracked?: boolean;
  readonly viewport?: Viewport;
  readonly disturbed?: Disturbance;
}

/** One frame's masks in both worlds: the page's own (the caller's selector, closed shadow roots too) and the isolated one's (the secure fields, where the page cannot hide one from the query); undefined where a world could not answer. */
interface FrameLayers {
  readonly own: FrameMasks | undefined;
  readonly guard: FrameMasks | undefined;
}

/** Where a frame's isolated world keeps the watch on its viewport between placement and removal. */
const VIEWPORT_WATCH_KEY = 'e2e.captureViewportWatch';

/**
 * Starts the watch on the viewport in a frame's isolated world, where the
 * page cannot take it apart: a capture past the viewport can resize and
 * scroll the page under the masks and put it back before they are read
 * again. A resize is read off a hidden viewport-sized probe, not the
 * `resize` event, which Chromium fires on every such capture even when
 * nothing was laid out anew, and is measured the same way each time, since a
 * zoomed root lays out `contentRect` in other units; a scroll by where its
 * event finds the page. A layout at another size counts against the capture
 * only where it put one of the `selector` fields away from where `GUARD`
 * masked it: the masks are fixed in the viewport, so a field that stayed
 * where it was is still under its own. One size is Chromium's own and never
 * counts: before every capture past the viewport it makes the view a single
 * pixel for a moment, to lay the page out anew without its scrollbars, and
 * under load the page is rendered like that once. The frame it captures is
 * drawn after the size is back. Its cleanup is kept before anything is
 * added, so a watch that failed half way takes back what it added.
 */
const WATCH = `function (selector) {
  const key = Symbol.for(${JSON.stringify(VIEWPORT_WATCH_KEY)});
  globalThis[key]?.off();
  delete globalThis[key];
  const where = () => [innerWidth, innerHeight, scrollX, scrollY, visualViewport?.pageLeft, visualViewport?.pageTop].join();
  const fields = () => {
    const boxes = [];
    const visit = (root) => {
      for (const element of root.querySelectorAll(selector)) {
        const { x, y, width, height } = element.getBoundingClientRect();
        boxes.push([x, y, width, height].map(Math.round).join());
      }
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) visit(element.shadowRoot);
    };
    visit(document);
    return boxes.join(';');
  };
  const state = { fired: false, resized: false, reflowed: false, at: where(), where, fields, masked: undefined };
  const onePixel = () => innerWidth === 1 && innerHeight === 1;
  // A scroll made before placement can still dispatch its event under the capture: only one that finds the page elsewhere counts.
  const note = () => { if (!onePixel() && where() !== state.at) state.fired = true; };
  const targets = [window, window.visualViewport].filter((target) => target != null);
  const probe = document.createElement('div');
  let observer;
  state.off = () => {
    for (const target of targets) target.removeEventListener('scroll', note);
    observer?.disconnect();
    probe.remove();
  };
  globalThis[key] = state;
  for (const target of targets) target.addEventListener('scroll', note);
  probe.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 !important; visibility: hidden !important; pointer-events: none !important;';
  document.documentElement.append(probe);
  const placed = probe.getBoundingClientRect();
  observer = new ResizeObserver(() => {
    const now = probe.getBoundingClientRect();
    if ((now.width === placed.width && now.height === placed.height) || onePixel()) return;
    state.resized = true;
    // Before the masks are in, nothing says where they will be.
    if (state.masked === undefined || fields() !== state.masked) state.reflowed = true;
  });
  observer.observe(probe);
  return true;
}`;

/** `placeMasks` run in a frame's own world, where the closed shadow roots are recorded, with whether they are. */
const PLACE = `function (selector) {
  const tracked = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}) in globalThis;
  return { ...(${placeMasks.toString()})(selector), tracked };
}`;

/** `placeMasks` run in a frame's isolated world over the secure fields in the document and its open shadow roots, with the viewport after every placement; a watch on the viewport is told where the fields were masked. */
const GUARD = `function (selector) {
  const masks = (${placeMasks.toString()})(selector);
  const watch = globalThis[Symbol.for(${JSON.stringify(VIEWPORT_WATCH_KEY)})];
  if (watch !== undefined) watch.masked = watch.fields();
  const viewport = { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, ratio: devicePixelRatio };
  return { ...masks, viewport };
}`;

/** `removeMasks` run in a frame's own world. */
const REMOVE = `function (selector) {
  return (${removeMasks.toString()})(selector);
}`;

/** `removeMasks` run in a frame's isolated world, with as `disturbed` what the watch saw since `WATCH` when `watch` asks, by its events or where the viewport is now; a watch that is gone is one. */
const UNGUARD = `function (selector, watch) {
  const key = Symbol.for(${JSON.stringify(VIEWPORT_WATCH_KEY)});
  const state = globalThis[key];
  delete globalThis[key];
  let disturbed;
  if (watch) {
    if (typeof state?.off !== 'function' || typeof state.where !== 'function') disturbed = 'lost';
    else if (state.fired !== false) disturbed = 'scrolled';
    else if (state.where() !== state.at) disturbed = state.where().startsWith(state.at.split(',', 2).join() + ',') ? 'scrolled' : 'sized';
    else if (state.reflowed !== false) disturbed = 'reflowed';
    else if (state.resized !== false) disturbed = 'resized';
  }
  try { state?.off(); } catch {}
  return { ...(${removeMasks.toString()})(selector), ...(disturbed === undefined ? {} : { disturbed }) };
}`;

/**
 * Page-side, in a frame's own world, on a password field inside a closed
 * shadow root: whether the masks reached it, which they do only through
 * closed roots the document recorded as it attached them. A declarative one
 * (`<template shadowrootmode="closed">`) is parsed, never attached, and has
 * no record.
 */
const REACHED = `function () {
  const closed = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  for (let root = this.getRootNode(); root.nodeType === 11 && root.host != null; root = root.host.getRootNode()) {
    if (root.mode === 'closed' && closed?.get(root.host) !== root) return false;
  }
  return true;
}`;

const UNREACHED = 'a password field on the page is inside a closed shadow root no mask reaches (one declared in the page\'s markup), so the screenshot is withheld';
const UNCHECKED = 'a document on the page could not be read to check what its masks cover, so the screenshot is withheld';

/** A rendered password field inside a closed shadow root, by the frame whose document holds it. */
interface ClosedField {
  readonly frameId: string;
  readonly backendNodeId: number;
}

/**
 * The rendered password fields inside closed shadow roots in a session's
 * documents, as the browser's own snapshot lists them: it enters every
 * shadow root, whoever made it and however, and asks no script of the page.
 * A page with no closed root costs the one snapshot.
 */
async function closedFields(session: Session): Promise<ClosedField[]> {
  const { documents, strings } = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
  const found: ClosedField[] = [];
  for (const document of documents) {
    const types = document.nodes.shadowRootType;
    if (types === undefined || types.index.length === 0) continue;
    const closed = new Set(types.index.filter((_, at) => strings[types.value[at]!] === 'closed'));
    if (closed.size === 0) continue;
    const { nodeName = [], attributes = [], parentIndex = [], backendNodeId = [] } = document.nodes;
    const rendered = new Set(document.layout.nodeIndex);
    const frameId = strings[document.frameId] ?? '';
    for (const [index, name] of nodeName.entries()) {
      // An XML document names its elements in the case its markup wrote.
      if ((strings[name] ?? '').toLowerCase() !== 'input' || !rendered.has(index)) continue;
      const pairs = attributes[index] ?? [];
      let password = false;
      for (let at = 0; at + 1 < pairs.length; at += 2) {
        if ((strings[pairs[at]!] ?? '').toLowerCase() === 'type') password = (strings[pairs[at + 1]!] ?? '').toLowerCase() === 'password';
      }
      if (!password) continue;
      for (let at = index; at >= 0; at = parentIndex[at] ?? -1) {
        if (!closed.has(at)) continue;
        found.push({ frameId, backendNodeId: backendNodeId[index] ?? -1 });
        break;
      }
    }
  }
  return found;
}

/**
 * Why the masks cannot be trusted to cover every password field inside a
 * closed shadow root; undefined when they can. Neither world's masks enter a
 * closed root the document has no record of, so each such field the browser
 * itself lists is checked against the record, and one outside it, or one
 * that cannot be checked, withholds the capture.
 */
async function unreachedFields(page: CdpPage): Promise<string | undefined> {
  const bounded = <T>(work: Promise<T>): Promise<T> => withTimeout(work, FRAME_MASK_TIMEOUT_MS, () => new Error('the document did not answer in time'));
  let fields: ClosedField[];
  try {
    fields = (await Promise.all(page.allSessions().map((session) => bounded(closedFields(session))))).flat();
  } catch {
    return UNCHECKED;
  }
  if (fields.length === 0) return undefined;
  if (fields.length > MAX_CLOSED_FIELDS) return UNREACHED;
  const reached = await Promise.all(fields.map(async ({ frameId, backendNodeId }) => {
    if (page.frame(frameId) === undefined) return false;
    const objectGroup = newObjectGroup();
    try {
      const objectId = await page.resolveBackendNode(frameId, backendNodeId, objectGroup);
      return (await page.callOn<boolean>(frameId, objectId, REACHED)) === true;
    } finally {
      page.releaseGroup(frameId, objectGroup);
    }
  }).map((check) => bounded(check).catch(() => false)));
  return reached.every(Boolean) ? undefined : UNREACHED;
}

/** What a capture keeps: the viewport, or the whole page cut to a clip. */
interface Region {
  readonly fullPage: boolean;
  readonly clip?: EngineScreenshotOptions['clip'];
}

/** A capture's pixels, how many CSS pixels wide they span, its device-pixel ratio, and how far a whole-page capture is scrolled. */
interface Shot {
  readonly image: Uint8Array<ArrayBuffer>;
  readonly logicalWidth: number;
  readonly ratio: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** A capture with its masks painted over and the main document's generation it shows, or why it is withheld; `masked` counts the regions the masks covered either way. */
type MaskedCapture = { readonly masked: number } & ((Shot & { readonly generation: number }) | { readonly withheld: string });

/** One capture of a page at a time: the masks are the page's, and a second capture would take the first one's away. */
const turns = new WeakMap<CdpPage, Promise<unknown>>();

/** Runs `work` once the page's capture before it finished, unless the call that asked for it ended while it waited: a capture nobody waits for places no masks. */
function inTurn<T>(page: CdpPage, budget: CallBudget, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(page) ?? Promise.resolve()).then(() => {
    budget.check();
    return work();
  });
  turns.set(page, turn.catch(() => undefined));
  return turn;
}

/** Runs a mask function in one world of a frame, bounded; undefined when the frame could not answer. */
function inFrame<T>(page: CdpPage, frameId: string, world: 'main' | 'isolated', source: string, args: readonly unknown[]): Promise<T | undefined> {
  // With no arguments a source is evaluated as an expression: the function is called in it.
  const run = args.length === 0 ? `(${source})()` : source;
  const work = world === 'main' ? page.evaluateMainWorld<T>(frameId, run, args) : page.evaluateIsolated<T>(frameId, run, args);
  return withTimeout(work, FRAME_MASK_TIMEOUT_MS, () => new Error('the frame did not answer in time')).catch(() => undefined);
}

/**
 * Masks a frame in both worlds, after starting the watch on its viewport
 * when `watch` asks: the page's own masks first, so the caller's selectors
 * never match the isolated world's layer, then the isolated world's over the
 * secure fields, which a page that replaced its own DOM queries cannot hide.
 */
async function placeInFrame(page: CdpPage, frameId: string, selector: string, watch: boolean): Promise<FrameLayers> {
  const watching = watch ? await inFrame<boolean>(page, frameId, 'isolated', WATCH, [SECURE_FIELD_SELECTOR]) : true;
  const own = await inFrame<FrameMasks>(page, frameId, 'main', PLACE, [selector]);
  const guard = await inFrame<FrameMasks>(page, frameId, 'isolated', GUARD, [SECURE_FIELD_SELECTOR]);
  return { own, guard: watching === true ? guard : undefined };
}

/** Takes a frame's masks away in the reverse order, the isolated world's (and its watch) first. */
async function removeFromFrame(page: CdpPage, frameId: string, selector: string, watch: boolean): Promise<FrameLayers> {
  const guard = await inFrame<FrameMasks>(page, frameId, 'isolated', UNGUARD, [SECURE_FIELD_SELECTOR, watch]);
  const own = await inFrame<FrameMasks>(page, frameId, 'main', REMOVE, [selector]);
  return { own, guard };
}

/** Whether a frame with no world yet has a document that would paint: one that committed anything but an empty `about:blank`. */
function paintsWithoutWorld(frame: CdpFrame): boolean {
  return frame.mainWorldId === undefined && frame.url !== '' && frame.url !== 'about:blank';
}

/** The selector every mask covers: the secure fields, and any the caller adds. */
function maskSelector(extra: readonly string[]): string {
  return [SECURE_FIELD_SELECTOR, ...extra].join(', ');
}

/** Why masks placed in every frame cannot be trusted with a capture; undefined when they can. */
function placementFailure(placed: readonly FrameLayers[], main: FrameLayers | undefined): string | undefined {
  if (main?.guard?.viewport === undefined || main.own === undefined) return 'the main document could not be masked, so the screenshot is withheld';
  if (placed.some(({ own, guard }) => own === undefined || guard === undefined)) return 'a frame on the page could not be masked, so the screenshot is withheld';
  if (placed.some(({ own }) => own?.tracked !== true)) return 'a document on the page keeps no record of its closed shadow roots, so no mask is known to reach a secure field inside one, and the screenshot is withheld';
  if (placed.some(({ own, guard }) => own?.placed !== true || guard?.placed !== true)) return 'a mask did not cover the secure field it was placed over, so the screenshot is withheld';
  return undefined;
}

/**
 * Why what the watch on a frame's viewport saw withholds the capture;
 * undefined when it saw nothing that could show a masked element. A layout
 * at another size that left every secure field under its mask is let
 * through only where those fields are all the frame masks: the watch reads
 * neither an element the caller masked nor a field in a closed shadow root.
 */
function watchFailure(placed: FrameLayers, saw: Disturbance | undefined): string | undefined {
  switch (saw) {
    case undefined:
      return undefined;
    case 'lost':
      return 'the watch on the viewport did not last through the screenshot, so nothing says the page held still under its masks, and the screenshot is withheld';
    case 'scrolled':
      return 'the page scrolled while the screenshot was taken, which moves a field out from under its mask, so the screenshot is withheld';
    case 'sized':
      return 'the viewport was left another size by the time the screenshot was taken, which can move a field out from under its mask, so the screenshot is withheld';
    case 'reflowed':
      return 'the viewport resized while the screenshot was taken and laid a secure field out away from its mask, so the screenshot is withheld';
    case 'resized':
      return (placed.own?.count ?? 0) > (placed.guard?.count ?? 0)
        ? 'the viewport resized while the screenshot was taken, which can move a masked element out from under its mask, so the screenshot is withheld'
        : undefined;
  }
}

/** Why one world's masks, placed as `before`, did not hold through a capture as `now` finds them; undefined when they did. */
function heldFailure(before: FrameMasks, now: FrameMasks | undefined): string | undefined {
  if (now === undefined) return 'a masked document could not be read after the screenshot, so it is withheld';
  // Lost masks mean another document was loaded under the capture, whether or not the first one had a secure field.
  if (!now.placed) return 'the masks did not last through the screenshot (the page loaded another document, or removed them), so the screenshot is withheld';
  if (now.count > before.count) return 'a secure field appeared while the screenshot was taken, after its masks were placed, so the screenshot is withheld';
  if (now.boxes !== before.boxes) return 'a secure field moved while the screenshot was taken, out from under its mask, so the screenshot is withheld';
  return undefined;
}

/**
 * Places masks in every frame, takes the pixels, takes the masks away, and
 * judges whether the image could show anything the masks were meant to
 * cover. No pixels are taken unless every frame's masks were placed and,
 * with them in, no password field is drawn where none reaches, and the
 * capture is withheld when any frame attached, went away, or loaded another
 * document under it. The masks never outlive the capture, whatever became
 * of it.
 */
async function captureUnderMasks(page: CdpPage, region: Region, scale: 'css' | 'device', selector: string, budget: CallBudget): Promise<MaskedCapture> {
  const changes = page.frameChanges;
  const generation = page.generation;
  const all = page.frames();
  if (all.some((frame) => page.setupFailed(frame.frameId) || paintsWithoutWorld(frame))) {
    return { masked: 0, withheld: 'a frame on the page could not be masked, so the screenshot is withheld' };
  }
  const frames = all.filter((frame) => frame.mainWorldId !== undefined).map((frame) => frame.frameId);
  // Only a capture past the viewport moves it: a viewport capture paints what is shown, and a scroll the app made just before would withhold it for nothing.
  const watch = region.fullPage;
  const placed = await Promise.all(frames.map((frameId) => placeInFrame(page, frameId, selector, watch)));
  // Both worlds cover the secure fields outside closed shadow roots: a frame counts the regions of the world that found more.
  const masked = placed.reduce((sum, { own, guard }) => sum + Math.max(own?.count ?? 0, guard?.count ?? 0), 0);
  const main = placed[frames.indexOf(page.mainFrame)];
  let refused = placementFailure(placed, main);
  let shot: Shot | undefined;
  let after: FrameLayers[];
  const shotAbort = new AbortController();
  try {
    // Read once the masks are in, never beside them: placing them ends the animations, and a field one of those kept from being drawn is drawn from then on.
    refused ??= await unreachedFields(page);
    if (refused === undefined) {
      // Bounded by the call that asked: a capture Chromium never answers must not keep the masks in the page, or the page's next capture waiting.
      budget.check();
      const taking = takeShot(page, region, scale, main!.guard!.viewport!, shotAbort.signal);
      taking.catch(() => undefined);
      const timeoutMs = Math.max(1, budget.deadline.remaining());
      shot = await withTimeout(raceAbort(taking, budget.call.signal, 'screenshot'), timeoutMs, () => new EngineError('OPERATION_TIMEOUT', `the screenshot timed out after ${timeoutMs}ms`, { retryable: false }));
      // Re-check after capture so a password field in an untracked closed shadow root that became visible during the shot is still caught.
      refused = await unreachedFields(page);
    }
  } finally {
    // Stop any timed-out full-page capture from issuing Page.captureScreenshot after masks are removed.
    shotAbort.abort();
    after = await Promise.all(frames.map((frameId) => removeFromFrame(page, frameId, selector, watch)));
  }
  if (refused !== undefined || shot === undefined) return { masked, withheld: refused ?? 'the screenshot could not be taken' };
  if (page.frameChanges !== changes) return { masked, withheld: 'a frame attached, went away, or loaded another document while the screenshot was taken, so it is withheld' };
  for (let index = 0; index < frames.length; index += 1) {
    const before = placed[index]!;
    const now = after[index]!;
    const failed = heldFailure(before.guard!, now.guard) ?? watchFailure(before, now.guard?.disturbed) ?? heldFailure(before.own!, now.own);
    if (failed !== undefined) return { masked, withheld: failed };
  }
  return { masked, generation, ...shot };
}

/** The part of `box` inside `bounds`; undefined when none of it is. */
function overlap(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(box.x, bounds.x);
  const y = Math.max(box.y, bounds.y);
  const width = Math.min(box.x + box.width, bounds.x + bounds.width) - x;
  const height = Math.min(box.y + box.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/**
 * The pixels of the viewport, or of the whole page cut to the region's clip,
 * one image pixel per CSS pixel (`css`) or per device pixel (`device`).
 * Chromium paints past the viewport without scrolling or resizing the page.
 */
async function takeShot(page: CdpPage, region: Region, scale: 'css' | 'device', viewport: Viewport, signal: AbortSignal): Promise<Shot> {
  const { session } = page;
  const ratio = viewport.ratio > 0 ? viewport.ratio : 1;
  if (!region.fullPage) {
    // A clip is in the document's coordinates, so the viewport's is where the document is scrolled to; its whole inner size, scrollbars included.
    const clip = scale === 'css' && ratio !== 1 ? { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height, scale: 1 / ratio } : undefined;
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, ...(clip === undefined ? {} : { clip }) });
    return { image: Buffer.from(data, 'base64'), logicalWidth: viewport.width, ratio };
  }
  const metrics = await session.send('Page.getLayoutMetrics');
  if (signal.aborted) throw new EngineError('OPERATION_TIMEOUT', 'the screenshot ended before capture started', { retryable: false });
  const zoom = metrics.cssVisualViewport.zoom ?? 1;
  const scrolled = { x: metrics.cssVisualViewport.pageX, y: metrics.cssVisualViewport.pageY };
  const content = metrics.cssContentSize;
  const whole = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.ceil(content.height) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page`);
    kept = inside;
  }
  // The clip is read in the page's zoomed pixels, and `devicePixelRatio` counts the zoom too.
  const clip = { x: kept.x * zoom, y: kept.y * zoom, width: kept.width * zoom, height: kept.height * zoom, scale: scale === 'css' ? 1 / ratio : 1 };
  const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip, captureBeyondViewport: true });
  return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, ratio, scroll: scrolled };
}

/** An observation's masked pixels, how many regions the masks covered, and whether every mask was proven to hold. */
export interface PixelCapture {
  readonly pixels: ObservationPixels;
  readonly maskedRegionCount: number;
  /** Every frame's masks were placed and held through the capture, independently of the semantic read. */
  readonly maskingProven: boolean;
  /** The main document's generation (`CdpPage.generation`) the pixels show: no other document loaded under the capture. */
  readonly generation: number;
}

/**
 * Masked pixels for an observation: the viewport, or with `fullPage` the
 * whole page with `scroll` set to how far it is scrolled, at CSS scale by
 * default or native device scale when requested. A capture whose masks did
 * not hold is refused (`POLICY_DENIED`): no pixels leave.
 */
export function capturePixels(
  page: CdpPage,
  call: EngineCall,
  {
    fullPage = false,
    scale = 'css',
    deviceScaleFactor,
  }: { readonly fullPage?: boolean; readonly scale?: ScreenshotScale; readonly deviceScaleFactor?: number | undefined } = {},
): Promise<PixelCapture> {
  const budget = new CallBudget({ ...call, timeoutMs: Math.max(1, Math.min(call.timeoutMs, PIXEL_CAPTURE_TIMEOUT_MS)) }, 'observation screenshot', translateCdpError);
  return budget.run(async () => {
    const capture = await inTurn(page, budget, () => captureUnderMasks(page, { fullPage }, scale, SECURE_FIELD_SELECTOR, budget));
    if ('withheld' in capture) throw new ConfigurationError('POLICY_DENIED', capture.withheld);
    return {
      pixels: {
        data: capture.image,
        mediaType: 'image/png',
        ...(fullPage
          ? { scale: scale === 'device' ? (deviceScaleFactor ?? capture.ratio) : 1, scroll: capture.scroll ?? { x: 0, y: 0 } }
          : { logicalWidth: capture.logicalWidth }),
      },
      maskedRegionCount: capture.masked,
      maskingProven: true,
      generation: capture.generation,
    };
  });
}

/** An artifact screenshot's region, and selectors to mask beside the secure fields. */
export interface ScreenshotOptions extends EngineScreenshotOptions {
  readonly masks?: readonly string[];
}

/**
 * `artifacts.screenshot`: the viewport, or the whole page the options ask
 * for (cut to their clip), at device scale with every secure field and every
 * `masks` match painted over, as a PNG. Refused with `POLICY_DENIED` when
 * the masks did not hold, and with `INVALID_ARGUMENT` for a clip outside the
 * page.
 */
export function captureScreenshot(page: CdpPage, options: ScreenshotOptions, call: EngineCall): Promise<Blob> {
  const budget = new CallBudget(call, 'screenshot', translateCdpError);
  return budget.run(async () => {
    const region: Region = { fullPage: options.fullPage === true || options.clip !== undefined, ...(options.clip === undefined ? {} : { clip: options.clip }) };
    const capture = await inTurn(page, budget, () => captureUnderMasks(page, region, 'device', maskSelector(options.masks ?? []), budget));
    if ('withheld' in capture) throw new ConfigurationError('POLICY_DENIED', capture.withheld);
    return new Blob([capture.image], { type: 'image/png' });
  });
}
