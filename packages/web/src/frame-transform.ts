/**
 * How an iframe is drawn against its layout. A child document's boxes are
 * placed through the frame element's box, as if the browser drew the frame
 * unscaled and upright, so a frame drawn any other way shows its document
 * somewhere its boxes do not say until they are drawn the same way.
 */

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

/**
 * Page-side: how much the iframe `frame` is drawn enlarged or shrunk along
 * each axis in its document's viewport, as the transforms on it and the
 * elements it is drawn in place it; null when they turn, mirror, or skew
 * it, or tilt it under a perspective, or keep it in a 3D space that would
 * draw it otherwise if each element flattened it, so no scale of its boxes
 * says where its document shows. An element that draws no transform
 * (`display: contents`, an inline box that is not replaced) is passed
 * over, and an element in the top layer (a modal dialog, an open popover,
 * a fullscreen element) is drawn by its own transform only. Sent to the
 * page as source text: self-contained.
 */
export function frameScale(frame: Element): FrameScale | null {
  if (!(frame instanceof HTMLElement)) return null;
  const AXES: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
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
  const drawnBy = (style: CSSStyleDeclaration): DOMMatrix => {
    const matrix = new DOMMatrix();
    // Only the z offset can change how a perspective draws the element; a percentage offset cannot be read here.
    const offset = style.translate === 'none' ? [] : components(style.translate);
    if (offset[2] !== undefined) matrix.multiplySelf(new DOMMatrix(`translateZ(${offset[2]})`));
    if (style.rotate !== 'none') {
      const parts = components(style.rotate);
      const axis = parts.length === 1 ? AXES['z'] : parts.length === 2 ? AXES[parts[0] ?? ''] : parts.slice(0, 3).join(',');
      matrix.multiplySelf(new DOMMatrix(`rotate3d(${axis ?? '0,0,1'},${parts.at(-1) ?? '0deg'})`));
    }
    if (style.scale !== 'none') {
      const [x = '1', y = x, z = '1'] = components(style.scale);
      matrix.multiplySelf(new DOMMatrix(`scale3d(${x},${y},${z})`));
    }
    if (style.transform !== 'none') matrix.multiplySelf(new DOMMatrix(style.transform));
    return matrix;
  };
  const near = (value: number): boolean => Math.abs(value) < 1e-6;
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  // The element above `node` in the tree as drawn: a slotted node's slot, which a closed root's `assignedSlot` hides, then its parent or host.
  const drawnParent = (node: Element): Element | null => {
    const shadow: unknown = node.parentElement === null ? undefined : closed?.get(node.parentElement);
    const slot = node.assignedSlot ?? (shadow instanceof ShadowRoot ? ([...shadow.querySelectorAll('slot')].find((each) => each.assignedElements().includes(node)) ?? null) : null);
    return slot ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
  };
  // A box that is not laid out, or an inline box that is not replaced, draws no transform or perspective: the browser ignores both.
  const drawsTransform = (node: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || node === frame || node instanceof SVGElement);
  const inTopLayer = (node: Element): boolean => node.matches(':modal, :popover-open, :fullscreen');
  // Whether an element keeps its children in its 3D space: `transform-style: preserve-3d`, unless a grouping property
  // flattens them into its plane all the same, which its computed `transform-style` does not say (CSS Transforms 2):
  // overflow other than visible or clip, opacity below 1, a filter, a clip path, a mask, a blend mode, isolation, or
  // a `clip` on an absolutely or fixed positioned box, the only one it applies to.
  const keeps3d = (style: CSSStyleDeclaration): boolean =>
    style.transformStyle === 'preserve-3d' &&
    ['visible', 'clip'].includes(style.overflowX) &&
    ['visible', 'clip'].includes(style.overflowY) &&
    Number.parseFloat(style.opacity) >= 1 &&
    style.filter === 'none' &&
    style.clipPath === 'none' &&
    ['', 'none'].includes(style.getPropertyValue('mask-image')) &&
    style.mixBlendMode === 'normal' &&
    style.isolation !== 'isolate' &&
    (style.clip === 'auto' || !['absolute', 'fixed'].includes(style.position));
  // Whether a perspective reaches `node`: set on the element above it that draws one, or on the first above a run of
  // such elements that keep their children in their 3D space, or in the transform of one of that run. An element in the top layer is drawn apart from the elements above it, so none of theirs reaches it.
  const perspectiveOver = (node: Element): boolean => {
    if (inTopLayer(node)) return false;
    for (let parent = drawnParent(node); parent !== null; parent = drawnParent(parent)) {
      const style = getComputedStyle(parent);
      if (!drawsTransform(parent, style)) continue;
      if (style.perspective !== 'none') return true;
      if (!keeps3d(style) || inTopLayer(parent)) return false;
      if (!near(drawnBy(style).m34)) return true;
    }
    return false;
  };
  // Whether the element above `node` that draws a transform keeps `node` in its 3D space.
  const preservedBy = (node: Element): boolean => {
    for (let parent = drawnParent(node); parent !== null; parent = drawnParent(parent)) {
      const style = getComputedStyle(parent);
      if (drawsTransform(parent, style)) return keeps3d(style);
    }
    return false;
  };
  // A transform with its z axis dropped: how an element draws into the plane above it when that flattens it.
  const flatten = ({ m11, m12, m14, m21, m22, m24, m41, m42, m44 }: DOMMatrix): DOMMatrix => DOMMatrix.fromMatrix({ m11, m12, m14, m21, m22, m24, m41, m42, m44 });
  // The transforms of a run of elements kept in one 3D space compose before the browser flattens the run into the plane
  // above it: two turns that each only narrow the frame can turn it over together, so the run is checked as one.
  let run = new DOMMatrix();
  // The same run flattened at each element, as the browser draws it when a property `keeps3d` does not know of groups
  // the run all the same: Chromium groups for more properties than CSS Transforms 2 names. A run whose two results
  // turn, mirror, scale, or tilt the frame differently could be drawn either way, so no scale says where it shows.
  let flat = new DOMMatrix();
  for (let node: Element | null = frame, top = false; node !== null && !top; node = drawnParent(node)) {
    top = inTopLayer(node);
    const style = getComputedStyle(node);
    if (!drawsTransform(node, style)) continue;
    const matrix = drawnBy(style);
    // A move toward or away from the viewer under a perspective only enlarges or shrinks the frame; a tilt there does not.
    if (perspectiveOver(node) && ![matrix.m13, matrix.m23, matrix.m31, matrix.m32].every(near)) return null;
    run = matrix.multiply(run);
    flat = flatten(matrix).multiply(flat);
    if (!top && preservedBy(node)) continue;
    // The frame lies in the plane z = 0, which a perspective of the run's own (m34) leaves flat unless the run also
    // tilts, which moves x or y into w (m14, m24).
    if (!(near(run.m12) && near(run.m21) && run.m11 > 0 && run.m22 > 0 && near(run.m14) && near(run.m24))) return null;
    if (![run.m11 - flat.m11, run.m12 - flat.m12, run.m21 - flat.m21, run.m22 - flat.m22, run.m14 - flat.m14, run.m24 - flat.m24].every(near)) return null;
    run = new DOMMatrix();
    flat = new DOMMatrix();
  }
  // The laid-out border box from the computed size, which keeps the fractions `offsetWidth` rounds away.
  const style = getComputedStyle(frame);
  const sides = (...names: string[]): number => (style.boxSizing === 'border-box' ? 0 : names.reduce((sum, name) => sum + (Number.parseFloat(style.getPropertyValue(name)) || 0), 0));
  const width = (Number.parseFloat(style.width) || 0) + sides('padding-left', 'padding-right', 'border-left-width', 'border-right-width');
  const height = (Number.parseFloat(style.height) || 0) + sides('padding-top', 'padding-bottom', 'border-top-width', 'border-bottom-width');
  const box = frame.getBoundingClientRect();
  // The computed size keeps three decimals and the drawn box is in layout units, 1/64 px in Chromium and 1/60 px in
  // Firefox, so a frame no transform scales, such as one `33.3333%` wide, reads as drawn larger or smaller by under a
  // hundredth of a pixel: a size that close is not scaled. A scale of 1.0005 on a frame 2000 pixels wide draws it a
  // pixel wider, which is.
  const ratio = (drawn: number, laid: number): number => (laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1);
  return { x: ratio(box.width, width), y: ratio(box.height, height) };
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
