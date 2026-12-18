/**
 * Measuring how much of an element's box is visible inside the window and its
 * clipping ancestors, run in the engine's isolated world with the node as its
 * first argument. Measured synchronously from layout boxes rather than with an
 * `IntersectionObserver`, which answers at the page's next frame: a window the
 * app keeps hidden draws none. `devtools.ts` sends `viewportIntersection` as
 * source text (`toString()`), so it stays one self-contained function: no
 * imports beyond types, nothing referenced outside its body.
 */

/** A point in viewport or box coordinates, x then y. */
type Point = readonly [number, number];

/**
 * How much of `node`'s element box is inside the window, past every ancestor
 * that clips it as the page renders them.
 *
 * An ancestor clips the box only when it contains it: any ancestor for a box
 * in the flow, a positioned one for an absolute box, and for a fixed box only
 * one a transform, a filter, or containment makes its containing block. Paint
 * containment clips as `overflow: clip` does. `document.body` clips at its own
 * box when `document.documentElement` sets non-`visible` overflow on either
 * axis or either element has containment (CSS Overflow 3, section 3.3);
 * otherwise its overflow propagates to the viewport. `document.documentElement`
 * propagates its overflow to the viewport and clips at its own box only under
 * paint containment.
 *
 * The walk follows the tree as drawn, through a slotted element's slot (an
 * open shadow root's: the isolated world sees no record of a closed one), and
 * stops at an element in the top layer (a modal dialog, an open popover, a
 * fullscreen element), which no ancestor clips or transforms. An ancestor that
 * lays out no box of its own (`display: contents`, an svg shape or group)
 * clips nothing, an inline one positions an absolute box but clips nothing and
 * draws no transform, an svg viewport (a nested svg, a foreignObject) clips at
 * its viewport as its own transforms place it, an outer svg clips at its
 * content box, and one a transform scales, turns, or mirrors clips at its
 * padding box as drawn. One a 3D transform draws clips at the box around it as
 * drawn.
 */
export function viewportIntersection(node: Node): { readonly intersects: boolean; readonly ratio: number } {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');

  const target = owner;
  const box = target.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };

  let { left, top, right, bottom } = box;
  // FIXME: Chromium gives each box's edges as 32-bit floats, so two edges that meet, reached through different boxes,
  // can differ by a step of a 32-bit float: two turned strips that meet along an edge, each cut in its own box's
  // coordinates and drawn back, leave a sliver about 0.00004 px thick at 228 px. Edges within four such steps are the
  // same edge: a clip edge the same as the box's own cuts nothing, and a box a clip left with edges the same has no area.
  // A real edge is a layout unit or more from another, 1/64 px in Chromium: at 100 px that is 0.0156 px against 0.00002,
  // so only a transform that shrinks the box about a thousandfold could bring one that close.
  const same = (one: number, other: number): boolean => Math.abs(one - other) <= 4 * 2 ** -24 * Math.max(1, Math.abs(one), Math.abs(other));
  // Whether a clip moved an edge of each axis: only then can two edges meet through different float math.
  let [clippedX, clippedY] = [false, false];
  const clip = (by: { left: number; top: number; right: number; bottom: number }, x: boolean, y: boolean): void => {
    const [fromLeft, fromTop, fromRight, fromBottom] = [left, top, right, bottom];
    if (x) [left, right] = [same(by.left, left) ? left : Math.max(left, by.left), same(by.right, right) ? right : Math.min(right, by.right)];
    if (y) [top, bottom] = [same(by.top, top) ? top : Math.max(top, by.top), same(by.bottom, bottom) ? bottom : Math.min(bottom, by.bottom)];
    clippedX ||= left !== fromLeft || right !== fromRight;
    clippedY ||= top !== fromTop || bottom !== fromBottom;
  };
  const set = (value: unknown): value is string => typeof value === 'string' && value !== '' && value !== 'none';
  const hasSizeContainer = (style: CSSStyleDeclaration): boolean =>
    (style.containerType ?? 'normal').split(' ').some((type) => type !== '' && type !== 'normal' && type !== 'scroll-state');
  const hasContentVisibility = (style: CSSStyleDeclaration): boolean =>
    style.contentVisibility === 'auto' || style.contentVisibility === 'hidden';
  const hasPaintContainment = (style: CSSStyleDeclaration): boolean =>
    style.contain.split(' ').some((token) => token === 'paint' || token === 'strict' || token === 'content') || hasContentVisibility(style);
  // Any containment on html or body stops body's overflow from propagating to the viewport (CSS Contain 2 / CSS Overflow 3).
  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || hasSizeContainer(style) || hasContentVisibility(style);

  // FIXME: through Chrome 128 (Electron 32) a size container is the containing block of a fixed box, and from Chrome
  // 130 (Electron 33) it is not. The version is read from the user agent: an app that sets its own reads as newer.
  const sizeHoldsFixed = Number.parseInt(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? '', 10) < 130;
  // A transform, perspective, or containment on an inline box that is not replaced does not apply, so it holds no fixed box; a filter does.
  const holdsFixed = (style: CSSStyleDeclaration, transformable: boolean): boolean => {
    // A property name matches in any case, and a `-webkit-` name is the property it aliases.
    const changing = style.willChange.split(',').map((token) => token.trim().toLowerCase().replace(/^-webkit-/, ''));
    if ([style.filter, style.backdropFilter].some(set) || changing.some((token) => token === 'filter' || token === 'backdrop-filter')) return true;
    if (!transformable) return false;
    return (
      [style.transform, style.translate, style.rotate, style.scale, style.perspective].some(set) ||
      style.transformStyle === 'preserve-3d' ||
      changing.some((token) => ['transform', 'translate', 'rotate', 'scale', 'perspective', 'contain'].includes(token)) ||
      style.contain.split(' ').some((token) => ['paint', 'layout', 'strict', 'content'].includes(token)) ||
      (sizeHoldsFixed && hasSizeContainer(style)) ||
      hasContentVisibility(style)
    );
  };
  // `:modal` and `:popover-open` are not selectors before Chrome 114 (Electron 25), where `matches` throws on them:
  // tried one at a time, an element that cannot match one is taken as outside the top layer.
  const inTopLayer = (element: Element): boolean =>
    [':modal', ':popover-open', ':fullscreen'].some((selector) => {
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    });
  const chain: Element[] = [];
  for (let at = target; !inTopLayer(at); ) {
    const root = at.getRootNode();
    const parent = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (parent === null) break;
    chain.push(parent);
    at = parent;
  }

  const AXES: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
  // A computed value's components, split at the spaces outside parentheses: `calc(50% + 10px) 3px` is two.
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
  // The transforms an element's own style draws it with, in the order they apply, about its transform origin; its
  // offset only when `size` gives the box the offset's percentages are of. Null when it sets none.
  const ownTransform = (style: CSSStyleDeclaration, size?: { readonly width: number; readonly height: number }): DOMMatrix | null => {
    const parts: string[] = [];
    if (size !== undefined && set(style.translate)) {
      const [x = '0px', y = '0px', z = '0px'] = components(style.translate);
      // A percentage, alone or in a `calc()`, is of the reference box; with it resolved, a matrix reads the rest.
      const length = (value: string, of: number): string => value.replace(/(-?[\d.]+)%/g, (_, share: string) => `${(Number.parseFloat(share) / 100) * of}px`);
      parts.push(`translate3d(${length(x, size.width)},${length(y, size.height)},${z})`);
    }
    if (set(style.rotate)) {
      const rotation = components(style.rotate);
      const axis = rotation.length === 1 ? AXES['z'] : rotation.length === 2 ? AXES[rotation[0] ?? ''] : rotation.slice(0, 3).join(',');
      parts.push(`rotate3d(${axis ?? '0,0,1'},${rotation.at(-1) ?? '0deg'})`);
    }
    if (set(style.scale)) {
      const [x = '1', y = x, z = '1'] = components(style.scale);
      parts.push(`scale3d(${x},${y},${z})`);
    }
    if (set(style.transform)) parts.push(style.transform);
    return parts.length === 0 ? null : new DOMMatrix(parts.join(' '));
  };
  const near = (value: number): boolean => Math.abs(value) < 1e-9;
  // How each ancestor's box is drawn turned, mirrored, and scaled, by its own transform and those of the elements above it.
  const drawnAt = new Map<Element, DOMMatrix>();
  // The ancestors a transform that tilts out of the page's plane or adds a perspective draws, with those inside them: a
  // perspective then draws the near side of a box larger than the far side, which no 2D matrix holds. A move along z
  // alone leaves the box flat, at most scaled by an ancestor's perspective, as its drawn size shows.
  const tilted = new Set<Element>();
  let flat = true;
  chain.reduceRight<DOMMatrix | null>((outside, parent) => {
    const style = getComputedStyle(parent);
    // A box that is not laid out, or an inline box that is not replaced, draws no transform of its own.
    const own = style.display !== 'contents' && (style.display !== 'inline' || parent instanceof SVGElement) ? ownTransform(style) : null;
    const drawn = own === null ? outside : (outside ?? new DOMMatrix()).multiply(own);
    if (drawn !== null) drawnAt.set(parent, drawn);
    flat &&= own === null || ([own.m13, own.m14, own.m23, own.m24, own.m31, own.m32, own.m34].every(near) && near(own.m33 - 1) && near(own.m44 - 1));
    if (!flat) tilted.add(parent);
    return drawn;
  }, null);

  // The part of a polygon on the side of a line where `inside` is not negative, the line's crossings included.
  const cut = (points: readonly Point[], inside: (point: Point) => number): Point[] =>
    points.flatMap((point, index): Point[] => {
      const next = points.at((index + 1) % points.length) ?? point;
      const [here, there] = [inside(point), inside(next)];
      const kept: Point[] = here >= 0 ? [point] : [];
      if (here >= 0 === there >= 0) return kept;
      const share = here / (here - there);
      const crossing: Point = [point[0] + share * (next[0] - point[0]), point[1] + share * (next[1] - point[1])];
      return [...kept, crossing];
    });
  // A strip clip leaves a turned polygon, and the box around it holds area outside it: cut by another strip, that
  // box could keep a part no point of the polygon is in. The polygon is carried instead, cut to the edges the clips
  // since have left when the next strip or the end needs it, and only its box moves the edges.
  let outline: Point[] | null = null;
  const within = (points: Point[]): Point[] =>
    [(point: Point) => point[0] - left, (point: Point) => right - point[0], (point: Point) => point[1] - top, (point: Point) => bottom - point[1]].reduce(cut, points);
  // A polygon with no area shows nothing, though its box has one: two strips that only meet leave the line along both
  // edges, which a turn draws as a diagonal. Its thickness, its area over its box's longer side, within the float
  // steps that make two edges the same edge is no thickness. Returns the polygon's area.
  const clipAround = (points: readonly Point[]): number => {
    const [xs, ys] = [points.map((point) => point[0]), points.map((point) => point[1])];
    const [fromX, fromY, toX, toY] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const doubled = points.reduce((sum, [x, y], index) => {
      const [nextX, nextY] = points.at((index + 1) % points.length) ?? [x, y];
      return sum + x * nextY - nextX * y;
    }, 0);
    const thickness = Math.abs(doubled) / 2 / Math.max(toX - fromX, toY - fromY);
    if (points.length === 0 || !(thickness > 0) || same(fromX, fromX + thickness)) [right, bottom] = [left, top];
    else clip({ left: fromX, top: fromY, right: toX, bottom: toY }, true, true);
    return Math.abs(doubled) / 2;
  };

  // `body` propagates its overflow to the viewport when the root element has `visible` overflow on both axes and
  // neither element has containment; otherwise `body` establishes its own clipping container.
  const rootStyle = document.documentElement !== null ? getComputedStyle(document.documentElement) : null;
  const bodyStyle = document.body !== null ? getComputedStyle(document.body) : null;
  const bodyPropagates =
    rootStyle !== null &&
    bodyStyle !== null &&
    rootStyle.overflowX === 'visible' &&
    rootStyle.overflowY === 'visible' &&
    !contained(rootStyle) &&
    !contained(bodyStyle);

  let position = getComputedStyle(target).position;
  for (const parent of chain) {
    const style = getComputedStyle(parent);
    // An svg viewport (a nested svg, a foreignObject) has a box of its own; another svg element has none.
    if (style.display === 'contents' || (parent instanceof SVGElement && !(parent instanceof SVGSVGElement) && !(parent instanceof SVGForeignObjectElement))) continue;
    const transformable = style.display !== 'inline' || parent instanceof SVGElement;
    const contains = parent instanceof SVGForeignObjectElement || (position === 'fixed' ? holdsFixed(style, transformable) : position !== 'absolute' || style.position !== 'static' || holdsFixed(style, transformable));
    if (!contains) continue;
    position = style.position;
    if (parent === document.body && bodyPropagates) continue;
    const painted = hasPaintContainment(style);
    // The root element's overflow propagates to the viewport, so only paint containment clips it at its own box.
    const [clipsX, clipsY] =
      parent === document.documentElement ? [painted, painted] : [painted || style.overflowX !== 'visible', painted || style.overflowY !== 'visible'];
    if (!clipsX && !clipsY) continue;
    // A box turned by a right angle, or not at all, clips a screen axis where the axis of the box that runs along it
    // clips; one turned by another angle that clips both axes clips at the box around its padding box.
    const clipsAlong = (across: number, down: number): boolean => (!near(across) || !near(down)) && (near(across) || clipsX) && (near(down) || clipsY);
    const nearest = parent instanceof SVGSVGElement ? parent.ownerSVGElement : null;
    const outer = parent.parentElement;
    const outerCtm = nearest !== null && outer instanceof SVGGraphicsElement ? outer.getScreenCTM() : null;
    if (parent instanceof SVGSVGElement && nearest !== null && outerCtm !== null) {
      // A nested svg's viewport is its x, y, width, and height in the coordinates of the element above it, drawn by its
      // own transforms: Chromium gives a nested svg the box of its content, so its own box tells nothing about where it
      // clips, and its screen matrix holds its x and y and its viewBox's fit, which place its content. Its transform
      // origin and offset's percentages are on its reference box, the nearest viewport's viewBox at the origin of the
      // coordinates it sets (all zeros when it has none), or its own bounding box. Nothing is consolidated, which would
      // rewrite the app's transform list, and a turned viewport clips at the box around all four corners.
      const viewBox = nearest.viewBox.animVal;
      const reference =
        style.transformBox === 'view-box'
          ? { x: 0, y: 0, width: viewBox.width || nearest.width.animVal.value, height: viewBox.height || nearest.height.animVal.value }
          : parent.getBBox();
      const [x, y, width, height] = [parent.x.animVal.value, parent.y.animVal.value, parent.width.animVal.value, parent.height.animVal.value];
      // Chrome 108 (Electron 22) draws no transform on a nested svg, from its style or its attribute, though its
      // computed style holds one. The svg's screen matrix tells: without the transform it is the element above's,
      // moved to the svg's x and y and fitted to its viewBox, and nothing more.
      const drawsOwn = (): boolean => {
        const placed = parent.getScreenCTM();
        if (placed === null) return true;
        const ownBox = parent.viewBox.animVal;
        const fitted = new DOMMatrix().translate(x, y);
        if (ownBox.width > 0 && ownBox.height > 0) {
          const { align, meetOrSlice } = parent.preserveAspectRatio.animVal;
          const stretched = align === SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_NONE;
          const fit = (meetOrSlice === SVGPreserveAspectRatio.SVG_MEETORSLICE_SLICE ? Math.max : Math.min)(width / ownBox.width, height / ownBox.height);
          const [scaleX, scaleY] = stretched ? [width / ownBox.width, height / ownBox.height] : [fit, fit];
          // The alignments from xMinYMin to xMaxYMax step x through min, mid, and max within each of y's, each step
          // half the room the fitted viewBox leaves.
          const [column, row] = stretched ? [0, 0] : [(align - 2) % 3, Math.floor((align - 2) / 3)];
          fitted.translateSelf((column / 2) * (width - ownBox.width * scaleX) - ownBox.x * scaleX, (row / 2) * (height - ownBox.height * scaleY) - ownBox.y * scaleY).scaleSelf(scaleX, scaleY);
        }
        const drawn = DOMMatrix.fromMatrix(placed).toFloat64Array();
        return DOMMatrix.fromMatrix(outerCtm).multiply(fitted).toFloat64Array().some((value, index) => Math.abs(value - (drawn[index] ?? 0)) > 1e-3);
      };
      const own = ownTransform(style, reference);
      const ctm = DOMMatrix.fromMatrix(outerCtm);
      if (own !== null && drawsOwn()) {
        const [originX = 0, originY = 0] = style.transformOrigin.split(' ').map((value) => Number.parseFloat(value));
        const origin = new DOMMatrix().translate(reference.x + originX, reference.y + originY);
        ctm.multiplySelf(origin).multiplySelf(own).multiplySelf(origin.inverse());
      }
      const corners = [new DOMPoint(x, y), new DOMPoint(x + width, y), new DOMPoint(x, y + height), new DOMPoint(x + width, y + height)].map((corner) => corner.matrixTransform(ctm));
      const xs = corners.map((corner) => corner.x);
      const ys = corners.map((corner) => corner.y);
      clip({ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }, clipsAlong(ctm.m11, ctm.m21), clipsAlong(ctm.m12, ctm.m22));
      continue;
    }
    // An outer svg clips at its content box, as a replaced element does: inside its padding as well as its borders.
    const outermost = parent instanceof SVGSVGElement && nearest === null;
    const inner = parent.getBoundingClientRect();
    // A foreignObject clips at its box as drawn, which its style can size and place as well as its attributes.
    if (parent instanceof SVGElement && !outermost) {
      clip(inner, clipsX, clipsY);
      continue;
    }
    if (style.display === 'inline' && !outermost) continue;
    const width = parent instanceof HTMLElement ? parent.offsetWidth : parent.clientLeft + parent.clientWidth + Number.parseFloat(style.borderRightWidth);
    const height = parent instanceof HTMLElement ? parent.offsetHeight : parent.clientTop + parent.clientHeight + Number.parseFloat(style.borderBottomWidth);
    const matrix = drawnAt.get(parent) ?? { m11: 1, m12: 0, m21: 0, m22: 1 };
    // A box with `overflow: clip` on both axes, or paint containment and no other overflow, clips `overflow-clip-margin`
    // outside the box that names, its padding box unless it names another, as Chromium does (except on the root element,
    // which clips at its padding box); one that clips an axis otherwise clips at its padding box, and an outer svg at its content box.
    const margin = style.overflowClipMargin.split(' ');
    const marginBox = margin.find((part) => part.endsWith('-box')) ?? 'padding-box';
    const marginWidth = Number.parseFloat(margin.find((part) => !part.endsWith('-box')) ?? '') || 0;
    const margined =
      parent !== document.documentElement &&
      [style.overflowX, style.overflowY].every((value) => value === 'clip' || (painted && value === 'visible'));
    const inset = (border: number, padding: number): number =>
      outermost ? border + padding : !margined ? border : (marginBox === 'border-box' ? 0 : border) + (marginBox === 'content-box' ? padding : 0) - marginWidth;
    // In CSSOM View, clientWidth/clientHeight on the root element (and on body in quirks mode) report the viewport size, not the element's own box.
    const viewportClient = parent === document.documentElement || (parent === document.body && document.compatMode === 'BackCompat');
    const borders = {
      left: inset(parent.clientLeft, Number.parseFloat(style.paddingLeft)),
      top: inset(parent.clientTop, Number.parseFloat(style.paddingTop)),
      right: inset(viewportClient ? Number.parseFloat(style.borderRightWidth) : width - parent.clientLeft - parent.clientWidth, Number.parseFloat(style.paddingRight)),
      bottom: inset(viewportClient ? Number.parseFloat(style.borderBottomWidth) : height - parent.clientTop - parent.clientHeight, Number.parseFloat(style.paddingBottom)),
    };
    // The borders are drawn turned, mirrored, and scaled with the box, so along a screen axis the padding box starts and
    // ends inside the drawn box by the borders' shares of that axis. A scale the styles do not show (an svg viewBox,
    // `zoom`) is the drawn box's size over theirs, which `offsetWidth` and `offsetHeight` round to whole pixels: a
    // difference within that rounding is no scale. The far edge is measured back from the drawn box's far edge, which
    // a sum from the near edge overshoots by a hair at a fractional width.
    const scaleOf = (across: number, down: number, size: number): number => {
      const span = Math.abs(across) * width + Math.abs(down) * height;
      return span > 0 && Math.abs(size - span) > Math.abs(across) + Math.abs(down) ? size / span : 1;
    };
    const insets = (across: number, down: number, size: number): readonly [number, number] => {
      const scale = scaleOf(across, down, size);
      return [
        scale * ((across >= 0 ? across * borders.left : -across * borders.right) + (down >= 0 ? down * borders.top : -down * borders.bottom)),
        scale * ((across >= 0 ? across * borders.right : -across * borders.left) + (down >= 0 ? down * borders.bottom : -down * borders.top)),
      ];
    };
    const { m11, m12, m21, m22 } = matrix;
    // A box a 3D transform draws clips at the box around it as drawn, its borders inside it.
    if (tilted.has(parent)) {
      clip(inner, clipsAlong(m11, m21), clipsAlong(m12, m22));
      continue;
    }
    const aligned = (near(m12) && near(m21)) || (near(m11) && near(m22));
    const determinant = m11 * m22 - m21 * m12;
    if (aligned || clipsX === clipsY || near(determinant)) {
      const [startX, endX] = insets(m11, m21, inner.width);
      const [startY, endY] = insets(m12, m22, inner.height);
      clip({ left: inner.left + startX, top: inner.top + startY, right: inner.right - endX, bottom: inner.bottom - endY }, clipsAlong(m11, m21), clipsAlong(m12, m22));
      continue;
    }
    // A box turned by other than a right angle that clips one axis only clips a strip across it, which no screen axis
    // runs along: the shown part is taken into the box's own coordinates, where the strip's two edges cut it, and what
    // is left is drawn back. A point of the box is drawn at its turn, scaled as the drawn box is, from the drawn box's corner.
    const [scaleX, scaleY] = [scaleOf(m11, m21, inner.width), scaleOf(m12, m22, inner.height)];
    const [fromX, fromY] = [Math.min(0, m11 * width) + Math.min(0, m21 * height), Math.min(0, m12 * width) + Math.min(0, m22 * height)];
    const toBox = ([x, y]: Point): Point => {
      const [across, down] = [(x - inner.left) / scaleX + fromX, (y - inner.top) / scaleY + fromY];
      return [(m22 * across - m21 * down) / determinant, (m11 * down - m12 * across) / determinant];
    };
    const toScreen = ([x, y]: Point): Point => [inner.left + scaleX * (m11 * x + m21 * y - fromX), inner.top + scaleY * (m12 * x + m22 * y - fromY)];
    const along = clipsX ? 0 : 1;
    const [from, to] = clipsX ? [borders.left, width - borders.right] : [borders.top, height - borders.bottom];
    const corners: Point[] = outline === null ? [[left, top], [right, top], [right, bottom], [left, bottom]] : within(outline);
    // A strip with no width, as a box with none has, shows nothing: cut to it, the box would keep the line along it,
    // which a turn draws with an area.
    outline = to > from ? cut(cut(corners.map(toBox), (point) => point[along] - from), (point) => to - point[along]).map(toScreen) : [];
    clipAround(outline);
  }
  clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, true, true);
  const polygon = outline === null ? null : clipAround(within(outline));
  const [wide, tall] = [right > left && !(clippedX && same(left, right)), bottom > top && !(clippedY && same(top, bottom))];
  const around = (right - left) * (bottom - top);
  // The polygon's area within the float steps of its box's is its box's: cut and drawn back, a box no strip cuts
  // comes back a hair smaller.
  const area = !wide || !tall ? 0 : polygon === null || same(polygon, around) ? around : polygon;
  const ratio = Math.min(1, area / (box.width * box.height));
  return { intersects: area > 0, ratio };
}
