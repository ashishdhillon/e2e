/**
 * How an iframe is drawn against its layout. A child document's boxes are
 * placed through the frame element's box, as if the browser drew the frame
 * unscaled and upright, so a frame drawn any other way shows its document
 * somewhere its boxes do not say until they are drawn the same way.
 */

import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Frame } from 'playwright-core';
import type { FrameChild } from '@e2e-dev/dom';

/** How much a frame is drawn enlarged or shrunk along each axis: never mirrored. */
export interface FrameScale {
  readonly x: number;
  readonly y: number;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

interface FrameRead extends Size {
  /** The frame's scale when CSS alone says it, else null. */
  readonly scale: FrameScale | null;
}

/**
 * Page-side: the iframe's laid-out border box, and how much it is drawn
 * enlarged or shrunk when it and every element above it that draws a
 * transform only scale it up or down and move it in the plane; null when
 * one does anything else (turns, mirrors, skews, or moves along z, or
 * follows a motion path), which only the browser's drawing can place.
 * Keeps the frame on its window under `key` when given, for the protocol
 * to find. Sent to the page as source text: self-contained.
 */
function readFrame(frame: Element, key: string | null): FrameRead {
  if (key !== null) Reflect.set(globalThis, key, frame);
  // A computed value's components, split at the spaces outside parentheses: `calc(10% + 2px) 3px` is two.
  const components = (value: string): string[] => {
    const found: string[] = [];
    let current = '';
    let depth = 0;
    for (const char of value) {
      depth += char === '(' ? 1 : char === ')' ? -1 : 0;
      if (char === ' ' && depth === 0) {
        found.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    return [...found, current];
  };
  const plain = (style: CSSStyleDeclaration): boolean => {
    const matrix = /^matrix\((.*)\)$/.exec(style.transform)?.[1]?.split(', ').map(Number);
    const scales = style.scale === 'none' ? [] : components(style.scale).map(Number);
    return (
      (style.transform === 'none' || (matrix !== undefined && matrix[1] === 0 && matrix[2] === 0 && (matrix[0] ?? 0) > 0 && (matrix[3] ?? 0) > 0)) &&
      // A turn by no angle, about any axis, draws the frame as it is: its computed value keeps the zero, `0deg` or `x 0deg`.
      (style.rotate === 'none' || Number.parseFloat(components(style.rotate).at(-1) ?? '') === 0) &&
      scales.length <= 2 &&
      scales.every((each) => each > 0) &&
      (style.translate === 'none' || components(style.translate).length <= 2) &&
      ['', 'none'].includes(style.getPropertyValue('offset-path'))
    );
  };
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  // The element above `node` in the tree as drawn: a slotted node's slot, which a closed root's `assignedSlot` hides, then its parent or host.
  const drawnParent = (node: Element): Element | null => {
    const shadow: unknown = node.parentElement === null ? undefined : closed?.get(node.parentElement);
    const slot = node.assignedSlot ?? (shadow instanceof ShadowRoot ? ([...shadow.querySelectorAll('slot')].find((each) => each.assignedElements().includes(node)) ?? null) : null);
    return slot ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
  };
  // A box that is not laid out, or an inline box that is not replaced, draws no transform: the browser ignores it.
  const drawsTransform = (node: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || node === frame || node instanceof SVGElement);
  let flat = true;
  // An element in the top layer (a modal dialog, an open popover, a fullscreen element) is drawn by its own transform only.
  for (let node: Element | null = frame, top = false; node !== null && !top && flat; node = drawnParent(node)) {
    top = node.matches(':modal, :popover-open, :fullscreen');
    const style = getComputedStyle(node);
    flat = !drawsTransform(node, style) || plain(style);
  }
  // The laid-out border box from the computed size, which keeps the fractions `offsetWidth` rounds away.
  const style = getComputedStyle(frame);
  const sides = (...names: string[]): number => (style.boxSizing === 'border-box' ? 0 : names.reduce((sum, name) => sum + (Number.parseFloat(style.getPropertyValue(name)) || 0), 0));
  const width = (Number.parseFloat(style.width) || 0) + sides('padding-left', 'padding-right', 'border-left-width', 'border-right-width');
  const height = (Number.parseFloat(style.height) || 0) + sides('padding-top', 'padding-bottom', 'border-top-width', 'border-bottom-width');
  // The computed size keeps three decimals and the drawn box is in layout units, 1/64 px in Chromium and 1/60 px in
  // Firefox, so a frame no transform scales, such as one `33.3333%` wide, reads as drawn larger or smaller by under a
  // hundredth of a pixel: a size that close is not scaled. A scale of 1.0005 on a frame 2000 pixels wide draws it a
  // pixel wider, which is.
  const ratio = (drawn: number, laid: number): number => (laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1);
  const box = frame.getBoundingClientRect();
  return { width, height, scale: flat ? { x: ratio(box.width, width), y: ratio(box.height, height) } : null };
}

/** `drawn` against `laid`, as `readFrame` compares them. */
function drawnRatio(drawn: number, laid: number): number {
  return laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1;
}

/**
 * The protocol session that draws `frame`'s document, and the frame whose
 * viewport its coordinates start at: the page's main frame, or the
 * out-of-process frame that holds `frame`.
 */
async function sessionOf(frame: Frame): Promise<{ session: CDPSession; root: Frame }> {
  const context = frame.page().context();
  for (let each = frame; ; ) {
    const parent = each.parentFrame();
    if (parent === null) return { session: await context.newCDPSession(frame.page()), root: each };
    // Playwright opens a session on an out-of-process frame only and refuses one on a frame its parent's process
    // draws, so a refusal means the parent's session draws this frame too.
    const own = await context.newCDPSession(each).catch(() => undefined);
    if (own !== undefined) return { session: own, root: each };
    each = parent;
  }
}

/**
 * How the browser draws the iframe `element`, in `session`'s coordinates,
 * against its laid-out border box: null when it is not drawn as one upright
 * rectangle. The protocol knows no Playwright handle, so the element is kept
 * on its window and read back in the document `session` draws it in.
 */
async function drawnSize(session: CDPSession, element: ElementHandle): Promise<{ drawn: Size; laid: Size } | null> {
  const key = `e2e.frame.${randomUUID()}`;
  const laid = await element.evaluate(readFrame, key);
  try {
    // Every document `session` draws has its main world among these, and only the element's document keeps it under `key`.
    const contexts: number[] = [];
    const created = ({ context }: { context: { id: number; auxData?: Record<string, unknown> } }): void => {
      if (context.auxData?.['isDefault'] === true) contexts.push(context.id);
    };
    // The session lists the contexts it has only when `Runtime` is turned on, so it is turned off again for the next read
    // to list them afresh, including those a navigation made since.
    session.on('Runtime.executionContextCreated', created);
    await session.send('Runtime.enable');
    session.off('Runtime.executionContextCreated', created);
    await session.send('Runtime.disable');
    const found = await Promise.all(contexts.map(async (contextId) => {
      // A context whose document went away since it was listed holds nothing.
      const evaluated = await session.send('Runtime.evaluate', { expression: `globalThis[${JSON.stringify(key)}]`, contextId }).catch(() => undefined);
      return evaluated?.result.subtype === 'node' ? evaluated.result.objectId : undefined;
    }));
    const objectId = found.find((each) => each !== undefined);
    if (objectId === undefined) return null;
    // An element the browser draws no box for has no quads to give, and is placed nowhere like a frame not drawn upright.
    const quads = await session.send('DOM.getContentQuads', { objectId }).then((answer) => answer.quads, () => []);
    if (quads.length !== 1) return null;
    // The corners start at the element's own top left and go clockwise as laid out, so a turn or a mirror moves them.
    const [x1 = Number.NaN, y1 = Number.NaN, x2 = Number.NaN, y2 = Number.NaN, x3 = Number.NaN, y3 = Number.NaN, x4 = Number.NaN, y4 = Number.NaN] = quads[0] ?? [];
    const near = (value: number): boolean => Math.abs(value) < 0.01;
    const upright = near(y2 - y1) && near(x4 - x1) && near(x3 - x2 - x4 + x1) && near(y3 - y2 - y4 + y1) && x2 > x1 && y4 > y1;
    return upright ? { drawn: { width: x2 - x1, height: y4 - y1 }, laid } : null;
  } finally {
    await element.evaluate((_, name) => Reflect.deleteProperty(globalThis, name), key);
  }
}

/**
 * How much the iframe `element` is drawn enlarged or shrunk along each axis
 * in its document's viewport; null when it is drawn turned, mirrored,
 * skewed, or tilted, so no scale of its boxes says where its document shows.
 * CSS says it for a frame that only plain scales and moves place. For any
 * other, Chromium is asked where it draws the frame's corners; Firefox and
 * WebKit tell a page no such thing, so there it is null.
 */
export async function frameScale(element: ElementHandle): Promise<FrameScale | null> {
  const { scale } = await element.evaluate(readFrame, null);
  if (scale !== null) return scale;
  const frame = await element.ownerFrame();
  if (frame === null || frame.page().context().browser()?.browserType().name() !== 'chromium') return null;
  const { session, root } = await sessionOf(frame);
  try {
    const own = await drawnSize(session, element);
    if (own === null) return null;
    // The session's coordinates start at its root frame: a document drawn inside it is drawn at its own frame's scale.
    let around: FrameScale = { x: 1, y: 1 };
    if (frame !== root) {
      const owner = await frame.frameElement();
      const outer = await drawnSize(session, owner).finally(() => owner.dispose());
      if (outer === null) return null;
      around = { x: outer.drawn.width / outer.laid.width, y: outer.drawn.height / outer.laid.height };
    }
    return { x: drawnRatio(own.drawn.width / around.x, own.laid.width), y: drawnRatio(own.drawn.height / around.y, own.laid.height) };
  } finally {
    await session.detach();
  }
}

/** `rect` as a frame drawn at `scale` shows it, from the frame's content box. */
export function scaleRect(rect: Rect, scale: FrameScale): Rect {
  return { x: rect.x * scale.x, y: rect.y * scale.y, width: rect.width * scale.x, height: rect.height * scale.y };
}

/**
 * A child document's tree as a frame drawn at `scale` shows it: every box
 * and padding-box corner scaled from the frame's content box, and the
 * content box's inset inside the frame's border box scaled the same, so the
 * projection's shift and clip place each node where it shows.
 */
export function scaledChild(child: FrameChild, scale: FrameScale): FrameChild {
  if (scale.x === 1 && scale.y === 1) return child;
  const place = (node: FrameChild['tree']): FrameChild['tree'] => {
    const { rect, origin, children, ...rest } = node;
    return {
      ...rest,
      ...(rect === undefined ? {} : { rect: scaleRect(rect, scale) }),
      ...(origin === undefined ? {} : { origin: { x: origin.x * scale.x, y: origin.y * scale.y } }),
      ...(children === undefined ? {} : { children: children.map(place) }),
    };
  };
  return { tree: place(child.tree), inset: scaleRect(child.inset, scale) };
}
