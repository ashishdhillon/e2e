/**
 * The engine's page-side work on one node, run in its isolated world with
 * the node as its first argument. `devtools.ts` sends `nodeOp` as source text
 * (`toString()`), so it stays one self-contained function: no imports beyond
 * types, nothing referenced outside its body.
 */

/** A page-side check's answer: ok, or why the node cannot take the action yet. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** A point in viewport or box coordinates, x then y. */
type Point = readonly [number, number];

/** The option `selectOption` names: by label (the default), value, or position. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Every operation `nodeOp` runs, by name. A text node acts through its element. */
export interface NodeOps {
  /** In the document. */
  checkConnected(): Readiness;
  /** In the document, visible, and enabled when `enabled` asks. */
  checkEnabled(enabled: boolean): Readiness;
  /** Whether a click at the viewport point lands on the element, a node inside it, or a label for it. */
  hitTest(x: number, y: number): Readiness;
  scrollIntoView(): void;
  /**
   * For a checkbox or radio with no box that a label of its own draws: the
   * viewport point at that label's centre, scrolled into view, which a click
   * reaches the control through. Null for any other node.
   */
  labelPoint(): { readonly x: number; readonly y: number } | null;
  /** Focuses the element: `held` when it holds focus after, `moved` when the app sent focus elsewhere, `none` when it cannot take focus and focus stayed where it was. */
  focus(): 'held' | 'moved' | 'none';
  blur(): void;
  /** A text field or editing host that is enabled and not read-only. */
  checkEditable(): Readiness;
  /**
   * Sets the value of an input that takes no typed text, with its input and
   * change events; null when the value is to be typed instead.
   */
  setValue(value: string): Readiness | null;
  /**
   * Focuses the element and selects its whole content: `selected`, or
   * `empty` when an element in an editing host has no content and the
   * selection is a caret (a key that deletes would take what follows it),
   * or `moved` when the app moved focus away.
   */
  selectContents(): 'selected' | 'empty' | 'moved';
  /**
   * The label's control when a field action needs to switch elements.
   * Null keeps the node's own backend id without another protocol call.
   */
  followLabel(): Element | null;
  /** Not disabled, whether or not it shows: the control a label names can be hidden while the label draws it. */
  checkControlEnabled(): Readiness;
  /** A checkbox's or radio's checked state, or `aria-checked` on a role that has one; null when it has none (a toggle button's `aria-pressed` is not a checked state, as on the web). */
  readChecked(): boolean | null;
  /** A native checkbox's or radio's checked state, read whether or not it is still in the document; null for any other node. */
  readCheckedAsLeft(): boolean | null;
  /** A `<select>` that is enabled and holds the option, enabled. */
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  /** An enabled file input. */
  checkFileInput(): Readiness;
  /** Whether the file input takes `count` files: more than one needs `multiple`. */
  takesFiles(count: number): Readiness;
  /** Whether the file input takes a directory, the files under it, as one with `webkitdirectory` does; whether or not it is still in the document, as a chooser's input need not be. */
  takesDirectory(): boolean;
  /** Empties a file input, with its input and change events; `inDocument` fails it as detached once the document dropped it. */
  clearFiles(inDocument: boolean): void;
  /** Sets a file input's files, made here from their bytes, with its input and change events; `inDocument` as for `clearFiles`. */
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[], inDocument: boolean): void;
  /** A native radio: one a click never clears. A custom one clears if its app says so. */
  isNativeRadio(): boolean;
  /** Whether the node is a file input, which takes files itself. */
  isFileInput(): boolean;
  /** Whether the node, the focused element, takes typed text, typed keys as a widget's typeahead, or keys the app handles itself. */
  takesText(): boolean;
  /** How much of the element's box is inside the window, past what its scrolling ancestors clip. */
  viewportIntersection(): { readonly intersects: boolean; readonly ratio: number };
}

/** Runs one of `NodeOps` on `node`. */
export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const owner = node instanceof Element ? node : node.parentElement;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  /** Input types whose value is set rather than typed. */
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  /** Roles whose `aria-checked` is a checked state, as the web reads them. */
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  /** Widgets that take typed keys as typeahead: a key moves to the item it starts. */
  const TYPEAHEAD_ROLES = new Set(['listbox', 'option', 'tree', 'treeitem', 'menu', 'menubar', 'menuitem', 'combobox', 'grid', 'gridcell', 'radiogroup', 'tablist', 'tab']);
  /** Of those, the ones that also take typed text: digits a key at a time. */
  const TYPED_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
  /** What a click inside a label presses instead of the label's own control. */
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  /**
   * What a field action on a node inside a label acts on itself, not
   * retargeted to the label's control: Playwright's follow-label list, which
   * differs from `INTERACTIVE` on purpose (a contenteditable is checked by
   * `isContentEditable`, which covers its descendants too).
   */
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]';
  /** The node's element. A node the document dropped fails as one: the harness locates it again, where a reason would only wait out the deadline. */
  const live = (): Element => {
    if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  /**
   * The element a field action works on: the node, or, for a node inside a
   * label that is no control itself (the label's own text), the label's
   * control, as Playwright's follow-label retargeting does for web(). Read
   * once, by `followLabel`: the checks and the writes after it take the
   * control's own node, so a label that comes to name another control in
   * between cannot send the write past the checks.
   */
  const labelled = (): Element => {
    const element = live();
    if (element.matches(FOLLOW_LABEL_STOPS) || (element instanceof HTMLElement && element.isContentEditable)) return element;
    return element.closest('label')?.control ?? element;
  };
  /** The editing host an element in a contenteditable sits in, which takes focus for it: the element itself otherwise. */
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) while (host.parentElement?.isContentEditable === true) host = host.parentElement;
    return host;
  };
  /** Fails as `live` does for an element a handler took out of the document while the action ran. */
  const stillThere = (element: Element): void => {
    if (!element.isConnected) throw new Error('Node is detached: it is no longer in the document');
  };
  /**
   * The file input to give files to, read again right before they are given:
   * the click that opened a file chooser can run a handler that makes the
   * input a text one, which would take no files and still fire its events.
   * An input the test named must still be in the document, as for any other
   * action. A chooser's input need not be (`inDocument` false): the app can
   * make one and click it without placing it, as DOM.setFileInputFiles allows.
   */
  const fileInput = (inDocument: boolean): HTMLInputElement => {
    if (inDocument) live();
    if (owner instanceof HTMLInputElement && owner.type === 'file') return owner;
    throw new Error(`the input no longer takes files: it is ${owner instanceof HTMLInputElement ? `a ${owner.type} input` : owner === null ? 'no element' : `a <${owner.tagName.toLowerCase()}>`}`);
  };
  /** An input's type as the browser reads it (an unknown type is `text`); another element's type attribute. */
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (target.getAttribute('type') ?? '').toLowerCase());
  /**
   * The nearest element matching `selector`, from `target` up the tree it is
   * drawn in, as Chromium's tree reads it: a slotted element's slot, and the
   * host of each shadow root (`closest` stops at a root and skips the slot).
   */
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = at.assignedSlot ?? at.parentElement ?? (at.getRootNode() as ShadowRoot).host ?? null) {
      if (at.matches(selector)) return at;
    }
    return null;
  };
  /**
   * Whether the element is disabled, as Chromium's tree and Playwright read
   * it: its nearest form control's :disabled (a disabled fieldset disables its
   * controls, not a link in it), or the nearest aria-disabled attribute above
   * it saying true (a nearer aria-disabled="false" enables it again).
   */
  const isDisabled = (target: Element): boolean => {
    const control = target.closest('button, input, select, textarea, option, optgroup');
    if (control?.matches(':disabled') === true) return true;
    return above(target, '[aria-disabled]')?.getAttribute('aria-disabled')?.toLowerCase() === 'true';
  };
  /**
   * Whether an `inert` element holds the element in the tree as rendered:
   * through the slot it is assigned to and the shadow host of each root it
   * sits in. An open modal dialog is in the top layer, out of reach of an
   * `inert` above it, though not of its own. What a modal dialog makes inert
   * has no attribute to show it, and only Chromium orders the top layer:
   * `waitReady` asks it.
   */
  const isInert = (target: Element): boolean => {
    for (let at: Element | null = target; at !== null; ) {
      if (at.hasAttribute('inert')) return true;
      if (at.matches('dialog:modal')) return false;
      const root = at.getRootNode();
      at = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  /** Whether the element holds focus within its own document or shadow root. */
  const holdsFocus = (target: Element): boolean => {
    const root = target.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  /**
   * The index of the option `wanted` names, or a reason it cannot be chosen. A
   * label matches an option's label, which is its text unless it has a label
   * attribute: then its text never matches, as on the web.
   */
  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly index: number } | Readiness => {
    const options = [...select.options];
    const byLabel = options.findIndex((option) => option.label === wanted.label);
    let index: number;
    if (wanted.index !== undefined) index = wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    else if (wanted.value !== undefined) index = options.findIndex((option) => option.value === wanted.value);
    else index = byLabel >= 0 ? byLabel : options.findIndex((option) => !option.hasAttribute('label') && option.text.trim() === wanted.label);
    const option = options[index];
    if (option === undefined) {
      const byValue = wanted.label !== undefined && options.some((each) => each.value === wanted.label) ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }` : '';
      return { ok: false, reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(each.label)).join(', ')}${byValue}` };
    }
    // :disabled covers an option a disabled group holds.
    if (option.matches(':disabled')) return { ok: false, reason: `option ${JSON.stringify(option.label)} is disabled` };
    return { index };
  };
  /**
   * The element's box, and the area of the part of it its overflow-clipping
   * ancestors and the viewport leave in view, as the page renders them. An ancestor
   * clips the box only when it contains it: any ancestor for a box in the
   * flow, a positioned one for an absolute box, and for a fixed box only one
   * a transform, a filter, or containment makes its containing block. Paint
   * containment clips as `overflow: clip` does. The
   * walk follows the tree as drawn, through a slotted element's slot (an
   * open shadow root's: the isolated world it runs in sees no record of a
   * closed one), and stops at an element in the top layer (a modal dialog,
   * an open popover, a fullscreen element), which no ancestor clips or
   * transforms. An ancestor
   * that lays out no box of its own (`display: contents`, an svg shape or
   * group) clips nothing, an inline one positions an absolute box but clips
   * nothing and draws no transform, an svg viewport (a nested svg, a
   * foreignObject) clips at its viewport as its own transforms place it,
   * an outer svg clips at its content box, and one a transform scales,
   * turns, or mirrors clips at its padding box as drawn. One a 3D transform
   * draws clips at the box around it as drawn.
   */
  const inView = (target: Element): { readonly box: DOMRect; readonly area: number } => {
    const box = target.getBoundingClientRect();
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
        (sizeHoldsFixed && style.containerType !== 'normal') ||
        style.contentVisibility === 'auto' ||
        style.contentVisibility === 'hidden'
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
    let position = getComputedStyle(target).position;
    for (const parent of chain) {
      const style = getComputedStyle(parent);
      // An svg viewport (a nested svg, a foreignObject) has a box of its own; another svg element has none.
      if (style.display === 'contents' || (parent instanceof SVGElement && !(parent instanceof SVGSVGElement) && !(parent instanceof SVGForeignObjectElement))) continue;
      const transformable = style.display !== 'inline' || parent instanceof SVGElement;
      const contains = parent instanceof SVGForeignObjectElement || (position === 'fixed' ? holdsFixed(style, transformable) : position !== 'absolute' || style.position !== 'static' || holdsFixed(style, transformable));
      if (!contains) continue;
      position = style.position;
      const inner = parent.getBoundingClientRect();
      const painted = style.contain.split(' ').some((token) => ['paint', 'strict', 'content'].includes(token));
      const [clipsX, clipsY] = [painted || style.overflowX !== 'visible', painted || style.overflowY !== 'visible'];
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
      // A foreignObject clips at its box as drawn, which its style can size and place as well as its attributes.
      if (parent instanceof SVGElement && !outermost) {
        clip(inner, clipsX, clipsY);
        continue;
      }
      if (style.display === 'inline' && !outermost) continue;
      if (parent === document.documentElement || parent === document.body) continue;
      const width = parent instanceof HTMLElement ? parent.offsetWidth : parent.clientLeft + parent.clientWidth + Number.parseFloat(style.borderRightWidth);
      const height = parent instanceof HTMLElement ? parent.offsetHeight : parent.clientTop + parent.clientHeight + Number.parseFloat(style.borderBottomWidth);
      const matrix = drawnAt.get(parent) ?? { m11: 1, m12: 0, m21: 0, m22: 1 };
      // A box with `overflow: clip` on both axes, or paint containment and no other overflow, clips `overflow-clip-margin`
      // outside the box that names, its padding box unless it names another, as Chromium does; one that clips an axis
      // otherwise clips at its padding box, and an outer svg at its content box.
      const margin = style.overflowClipMargin.split(' ');
      const marginBox = margin.find((part) => part.endsWith('-box')) ?? 'padding-box';
      const marginWidth = Number.parseFloat(margin.find((part) => !part.endsWith('-box')) ?? '') || 0;
      const margined = [style.overflowX, style.overflowY].every((value) => value === 'clip' || (painted && value === 'visible'));
      const inset = (border: number, padding: number): number =>
        outermost ? border + padding : !margined ? border : (marginBox === 'border-box' ? 0 : border) + (marginBox === 'content-box' ? padding : 0) - marginWidth;
      const borders = {
        left: inset(parent.clientLeft, Number.parseFloat(style.paddingLeft)),
        top: inset(parent.clientTop, Number.parseFloat(style.paddingTop)),
        right: inset(width - parent.clientLeft - parent.clientWidth, Number.parseFloat(style.paddingRight)),
        bottom: inset(height - parent.clientTop - parent.clientHeight, Number.parseFloat(style.paddingBottom)),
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
    return { box, area: !wide || !tall ? 0 : polygon === null || same(polygon, around) ? around : polygon };
  };
  const fire = (target: Element): void => {
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const ops: NodeOps = {
    checkConnected() {
      live();
      return { ok: true };
    },
    checkEnabled(enabled) {
      const element = live();
      if (enabled && isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (getComputedStyle(element).visibility !== 'visible') return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    hitTest(x, y) {
      const element = live();
      const root = element.getRootNode();
      const hit = (root instanceof ShadowRoot ? root : document).elementFromPoint(x, y);
      if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
      // Walk up from the hit through slots, parents, and shadow hosts: Node.contains stops at a slot and a shadow root.
      for (let at: Node | null = hit; at !== null; at = at instanceof Element && at.assignedSlot !== null ? at.assignedSlot : (at.parentNode ?? (at instanceof ShadowRoot ? at.host : null))) {
        if (at === element) return { ok: true };
      }
      // A click inside the label of the element reaches it, unless it presses another control the label holds. Only
      // the control the label activates: a link in the same label, covered, is not what the click would press.
      const label = hit.closest('label');
      if (label !== null && label.control === element && !label.contains(hit.closest(INTERACTIVE))) return { ok: true };
      return { ok: false, reason: `another element (${hit.tagName.toLowerCase()}${hit.id === '' ? '' : `#${hit.id}`}) would receive the click` };
    },
    labelPoint() {
      const element = live();
      if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return null;
      const own = element.getBoundingClientRect();
      if (own.width > 0 && own.height > 0) return null;
      for (const label of element.labels ?? []) {
        if (!label.checkVisibility({ visibilityProperty: true })) continue;
        label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const box = label.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
      }
      return null;
    },
    scrollIntoView() {
      live().scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    },
    focus() {
      const target = live();
      // Whether the element took focus at all, even for a moment: an app's focus handler can send it on at once.
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      target.addEventListener('focus', onFocus, { once: true });
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus();
      target.removeEventListener('focus', onFocus);
      if (holdsFocus(target)) return 'held';
      // A composite widget hands focus to a part of itself (a grid row to its editor): the element holds it through
      // that part, and what is typed next goes where a person who tabbed here would type.
      const root = target.getRootNode();
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      if (target instanceof HTMLElement || target instanceof SVGElement) target.blur();
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'it is not a text field' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      // An editing host says so itself: it has no readOnly of its own. An element inside one is as read-only as its host.
      const readOnly = (at: Element): boolean => at.getAttribute('aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) return { ok: false, reason: 'it is read-only' };
      // A value can be set on a field no user reaches; typing into one would fail on its own.
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      const refused: Readiness = { ok: false, reason: `the ${type} input does not take ${JSON.stringify(value)}` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return refused;
      if (!SET_VALUE_TYPES.has(type)) return null;
      // As Playwright's fill: the value trimmed, a color in the lower case the input keeps, a range clamped by the input.
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        // Tried on a detached input of the same type first: the field would sanitize a malformed value to "" and lose what it held.
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        if (probe.value !== set) return refused;
      }
      element.focus();
      // A focus handler that rendered a new input leaves this one detached, and no value is set: the action fails as
      // selectOption's does for a replaced select.
      stillThere(element);
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      // An element inside an editing host takes no focus of its own: the host does, and the target's contents are selected in it.
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      // A focus handler that replaced the element, or its whole host, leaves nothing of it to select: the focus already
      // reached the app, so the action fails as detached, not as focus lost. A host still there that handed focus on is
      // focus lost.
      stillThere(target);
      if (!holdsFocus(host)) return 'moved';
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return 'selected';
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      // A range around only a comment or an empty text node is not collapsed, but the caret it leaves is, and a Delete
      // there would take the text after it: an element with no text and no child element has nothing to select.
      if (target.textContent === '' && target.firstElementChild === null) return 'empty';
      return selection?.isCollapsed === false ? 'selected' : 'empty';
    },
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(live()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      // A role list names the role first and a fallback after it; ARIA's values are read in any case.
      if (!CHECKED_ROLES.has(target.getAttribute('role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = target.getAttribute('aria-checked')?.toLowerCase();
      // A mixed checkbox is not checked: check() clicks it.
      return aria === 'true' ? true : aria === 'false' || aria === 'mixed' ? false : null;
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },
    checkSelect(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'it is not a <select>' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      const found = findOption(element, wanted);
      return 'index' in found ? { ok: true } : found;
    },
    selectOption(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'it is not a <select>' };
      // Focused first: a focus handler can reorder the options, and the option is the one there after it. One that replaced
      // the select leaves this one detached, and nothing is selected: the focus already went out, so the action fails as
      // ACTION_MAY_HAVE_COMMITTED, which the harness does not retry.
      element.focus();
      live();
      const found = findOption(element, wanted);
      if (!('index' in found)) return found;
      element.selectedIndex = found.index;
      fire(element);
      return { ok: true };
    },
    checkFileInput() {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { ok: false, reason: 'it is not a file input' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      return { ok: true };
    },
    takesFiles(count) {
      const input = live();
      if (count > 1 && input instanceof HTMLInputElement && !input.multiple) return { ok: false, reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      return { ok: true };
    },
    takesDirectory() {
      return owner instanceof HTMLInputElement && owner.webkitdirectory;
    },
    clearFiles(inDocument) {
      const input = fileInput(inDocument);
      if (input.files === null || input.files.length === 0) return;
      input.value = '';
      fire(input);
    },
    setFiles(files, inDocument) {
      const input = fileInput(inDocument);
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))], file.name, { type: file.mimeType }));
      input.files = transfer.files;
      fire(input);
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
    isFileInput() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'file';
    },
    // Measured from the boxes rather than with an IntersectionObserver, which answers at the page's next frame: a
    // window the app keeps hidden draws none.
    viewportIntersection() {
      const { box, area } = inView(live());
      if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
      const ratio = Math.min(1, area / (box.width * box.height));
      return { intersects: area > 0, ratio };
    },
    takesText() {
      const active = live();
      if (active.tagName === 'IFRAME' || active.tagName === 'WEBVIEW') return true;
      if (active instanceof HTMLElement && active.isContentEditable) return true;
      if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
      if (TYPEAHEAD_ROLES.has(active.getAttribute('role') ?? '')) return true;
      // A date or time input takes typed digits; a range or color picker takes none.
      if (active instanceof HTMLInputElement) return (TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active))) && !active.readOnly && !active.disabled;
      // Keys to the page itself, a select, a button, or a link (HTML or SVG) are lost or click. Any other element the app made
      // focusable (a canvas, a widget with a tabindex and key handlers of its own) opted into keys, as on the web.
      if (active === active.ownerDocument.body || active === active.ownerDocument.documentElement) return false;
      return !(active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
  };
  // TypeScript cannot tie `args` to the method `name` picks; `NodeOps` holds the two together for callers.
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/**
 * The focused element under a document or shadow root, through every open
 * shadow root; it stops at a closed root's host. Its answer is a handle, which
 * only the protocol can hold, so it is no `NodeOps` entry: those answer in
 * JSON. Sent as source text: self-contained.
 */
export function activeUnder(root: Node): Element | null {
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active?.shadowRoot?.activeElement != null) active = active.shadowRoot.activeElement;
  return active;
}

/**
 * The elements a CSS selector matches in the document and in each shadow
 * root, open or recorded by the reader's script as closed, in no order across
 * roots: the caller orders them by the tree it read. It never enters a frame.
 * Sent as source text: self-contained.
 */
export function queryAll(selector: string): Element[] {
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    found.push(...root.querySelectorAll(selector));
    for (const element of root.querySelectorAll('*')) {
      const shadow = element.shadowRoot ?? closed?.get(element) ?? null;
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return found;
}

/** Resolves after the next frame renders, or at once when the document reports hidden, since it renders none then. Sent as source text: self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

/** The window's inner size in CSS pixels. Sent as source text: self-contained. */
export function viewportSize(): { readonly width: number; readonly height: number } {
  return { width: innerWidth, height: innerHeight };
}

/** How many device pixels one CSS pixel covers. */
export function pixelRatio(): number {
  return devicePixelRatio;
}
