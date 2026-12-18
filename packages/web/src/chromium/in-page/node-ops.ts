import type { ClockHost } from '../../clock.ts';

/** Whether a node can take an action now. `final` marks a refusal no wait changes, such as the wrong kind of element. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly final?: true };

/** The option `selectOption` names: by label (the default), value, or position. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Where a scroll into view puts the element along both axes. */
export type ScrollAlign = 'start' | 'center' | 'end';

/** Result of `probeActionable`: the viewport point and the element's own box (null when drawn only by a label), or why it cannot be acted on yet. */
type ActionableProbe =
  | {
      readonly ok: true;
      readonly point: { readonly x: number; readonly y: number };
      readonly ownBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    }
  | { readonly ok: false; readonly reason: string; readonly covered?: true; readonly final?: true };

/** Outcome of a combined `fillValue` operation on an editable element. */
type FillOutcome =
  | { readonly kind: 'set'; readonly result: Readiness }
  | { readonly kind: 'inserted' }
  | { readonly kind: 'insert' }
  | { readonly kind: 'lostFocus' };

/** Outcome of checking a control before toggling its checked state. */
type CheckState = { readonly kind: 'none' | 'already' | 'radio' | 'toggle' };

/** Outcome of checking a node for `setInputFiles`. */
type FileInputState =
  | { readonly kind: 'chooser' }
  | { readonly kind: 'notReady'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'ready' };

/** Every operation `nodeOp` runs, by name. A text node acts through its element. */
export interface NodeOps {
  isVisible(): boolean;
  isHidden(): boolean;
  isEditable(): boolean;
  activeUnder(): Element | null;
  followLabel(): Element | null;
  checkControlEnabled(): Readiness;
  readCheckedAsLeft(): boolean | null;
  takesDirectory(): boolean;
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string; readonly lastModified?: number; readonly relativePath?: string }[], inDocument?: boolean): void;
  /** In the document. */
  checkConnected(): Readiness;
  /** In the document, visible, and enabled when `enabled` asks. */
  checkEnabled(enabled: boolean): Readiness;
  /** Whether a click at the viewport point lands on the element, a node inside it, or a label for it. */
  hitTest(x: number, y: number): Readiness;
  /** Scrolls the element to `block` along both axes (the viewport's centre by default), or the label that draws it (see `stableBox`). */
  scrollIntoView(block?: ScrollAlign): void;
  /** Focuses the element: `held` when it holds focus after, `moved` when the app sent focus elsewhere, `none` when it cannot take focus and focus stayed where it was. */
  focus(resetSelection?: boolean): 'held' | 'moved' | 'none';
  blur(): void;
  /** A text field or editing host that is enabled and not read-only. */
  checkEditable(): Readiness;
  /**
   * Sets the value of an input that takes no typed text, with its input and
   * change events; null when the value is to be typed instead.
   */
  setValue(value: string): Readiness | null;
  /** Focuses the element and selects its whole content; false when the app moved focus away. */
  selectContents(): boolean;
  /**
   * Replaces the selection in the focused node with `text` the way an IME or
   * a paste does: `beforeinput` and `input`, no key events. False when the
   * browser refused, so the caller types the text instead.
   */
  insertText(text: string): boolean;
  /** A checkbox's or radio's checked state, or `aria-checked` on a role that has one; null when it has none (a toggle button's `aria-pressed` is not a checked state, as on the web). */
  readChecked(): boolean | null;
  /** A `<select>` that is enabled and holds the option, enabled. */
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  /** Empties a file input, with its input and change events. */
  clearFiles(inDocument?: boolean): void;
  /** A native radio: one a click never clears. A custom one clears if its app says so. */
  isNativeRadio(): boolean;
  /** Whether the node, the focused element, takes typed text, typed keys as a widget's typeahead, or keys the app handles itself. */
  takesText(): boolean;
  /** How much of the element's box is inside the window, past what its scrolling ancestors clip. */
  viewportIntersection(): { readonly intersects: boolean; readonly ratio: number };
  /** The element's first box with an area, in its document's viewport; null when it lays out none. */
  box(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** Rendered target box and viewport intersection for drag initiation, falling back to `display: contents` rendered content. */
  dragTargetPreview(): {
    readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    readonly view: { readonly intersects: boolean; readonly ratio: number };
  };
  /**
   * The box a pointer action aims at: the element's `box`, else, for a
   * checkbox or radio with no box that a label of its own draws, the
   * one-pixel box at that label's centre, which a click reaches the control
   * through. Compare the bounding rect and aim point across a frame, or
   * two rendered frames after scrolling, animation, or a layout change.
   */
  stableBox(): Promise<{ readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly moving: boolean }>;
  /**
   * Scrolls the element to the viewport's centre unless its whole box is in
   * view already. Whether the element lays out a box, one of no size
   * included; an element that lays out none (`display: none`) is not scrolled.
   * With `label`, a checkbox or radio a label draws (see `stableBox`) scrolls
   * that label into view instead.
   */
  scrollIntoViewIfNeeded(label?: boolean): boolean;
  /** Selects the whole content of the element, which holds focus: a field's value, or an editing host's text. False, with nothing selected, when the element takes no text (focus fell back to the page) or is a frame, whose content is another document's. */
  selectAll(): boolean;
  /**
   * Scrolls by a distance the element's scroll container along that axis:
   * the element when it scrolls, else its nearest ancestor that does, else
   * the document. Whether anything moved.
   */
  scrollBy(dx: number, dy: number): { readonly moved: boolean };
  /** Checks that the node is still in the document, not inert, and rendered visible. */
  checkVisible(): Readiness;
  /** Checks that an owning iframe element is visible, not inert, and has a non-empty content viewport. */
  checkFrameOwner(): Readiness;
  /** Finds the scrollable container along `edge`'s axis once, or null when nothing scrolls. */
  findScrollContainer(edge: 'top' | 'bottom' | 'left' | 'right', fromCenter?: boolean): Element | null;
  /** Jumps a resolved scroll container once toward `edge`, waits one rendered frame, and reports whether it settled, moved, or detached. */
  scrollToEdge(edge: 'top' | 'bottom' | 'left' | 'right'): Promise<{ readonly state: 'settled' | 'moved' | 'detached'; readonly from: number; readonly extent: number }>;
  /**
   * Checks enabled/visible, scrolls into view (only if needed, or to `align`
   * after something covered it), waits for a stable box, re-checks enabled,
   * clips to the document viewport, and hit-tests in one call.
   */
  probeActionable(enabled: boolean, align?: ScrollAlign): Promise<ActionableProbe>;
  /** A wheel needs a hit point but does not press the element. */
  swipeBox(align?: ScrollAlign): ActionableProbe;
  /** Runs `setValue`, else `selectContents` + microtask focus confirmation, in one call. */
  fillValue(value: string): Promise<FillOutcome>;
  /** Reads checked state and native-radio refusal for `check`/`uncheck` in one call. */
  checkState(want: boolean): CheckState;
  /** Checks whether a node is a file chooser trigger, a busy file input, an invalid file input, or ready for `count` files. */
  fileInputState(count: number): FileInputState;
}

/** Runs one of `NodeOps` on `node`. */
export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const owner = node instanceof Document ? node.documentElement : node instanceof Element ? node : node.parentElement;
  /**
   * The size of the node's window, scrollbars aside, read from the scrolling
   * element: a page may redefine `innerWidth` and `innerHeight` in its own
   * world, where these run. Falls back to them only when there is no such
   * element yet.
   */
  const viewport = (): Element | null => (owner !== null ? ownerDocOf(owner) : node instanceof Document ? node : ownerDocOf(node))?.scrollingElement ?? null;
  const viewWidth = (): number => viewport()?.clientWidth ?? innerWidth;
  const viewHeight = (): number => viewport()?.clientHeight ?? innerHeight;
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
  const live = (beforeMutation = true): Element => {
    if (owner?.isConnected !== true) {
      throw new Error(beforeMutation ? 'Node is detached before action: it is no longer in the document' : 'Node is detached: it is no longer in the document');
    }
    return owner;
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
    throw new Error(`the input no longer takes files: it is ${owner instanceof HTMLInputElement ? `a ${owner.type} input` : owner === null ? 'no element' : `a <${tagOf(owner).toLowerCase()}>`}`);
  };
  // Native prototype methods/getters bypass HTMLFormElement named-property shadowing (`<form><input name="...">`).
  const rawMatches = Element.prototype.matches;
  const rawClosest = Element.prototype.closest;
  const rawHasAttribute = Element.prototype.hasAttribute;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawGetClientRects = Element.prototype.getClientRects;
  const rawCheckVisibility = typeof Element.prototype.checkVisibility === 'function' ? Element.prototype.checkVisibility : undefined;
  const rawGetAnimations = typeof Element.prototype.getAnimations === 'function' ? Element.prototype.getAnimations : undefined;
  const rawTagName = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
  const rawId = Object.getOwnPropertyDescriptor(Element.prototype, 'id')?.get;
  const rawShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawAssignedSlot = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot')?.get;
  const rawFirstElementChild = Object.getOwnPropertyDescriptor(Element.prototype, 'firstElementChild')?.get;
  const rawCurrentCSSZoom = Object.getOwnPropertyDescriptor(Element.prototype, 'currentCSSZoom')?.get;
  const rawExecCommand = typeof Document.prototype.execCommand === 'function' ? Document.prototype.execCommand : undefined;
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawParentElement = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'parentElement')?.get : undefined;
  const rawChildNodes = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'childNodes')?.get : undefined;
  const rawOwnerDocument = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const rawTextContent = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'textContent')?.get : undefined;
  const rawGetRootNode = nodeProto !== null && typeof nodeProto === 'object'
    ? (Object.getOwnPropertyDescriptor(nodeProto, 'getRootNode')?.value as ((this: Node) => Node) | undefined)
    : undefined;
  const elMatches = (el: Element, selector: string): boolean => rawMatches.call(el, selector);
  const elClosest = (el: Element, selector: string): Element | null => rawClosest.call(el, selector);
  const elHasAttr = (el: Element, attr: string): boolean => rawHasAttribute.call(el, attr);
  const elGetAttr = (el: Element, attr: string): string | null => rawGetAttribute.call(el, attr);
  const elRect = (el: Element): DOMRect => rawGetBoundingClientRect.call(el);
  const clientRectsOf = (el: Element): DOMRectList => rawGetClientRects.call(el);
  const elCheckVisible = (el: Element): boolean => (rawCheckVisibility !== undefined ? rawCheckVisibility.call(el, { visibilityProperty: true }) : el.checkVisibility({ visibilityProperty: true }));
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName);
  const idOf = (el: Element): string => (rawId !== undefined ? rawId.call(el) : el.id);
  const firstElChild = (el: Element): Element | null => (rawFirstElementChild !== undefined ? rawFirstElementChild.call(el) : el.firstElementChild);
  const cssZoomOf = (el: Element): number => {
    const value: unknown = rawCurrentCSSZoom !== undefined
      ? rawCurrentCSSZoom.call(el)
      : (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
  };
  const parentElOf = (el: Element): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(el) : el.parentElement);
  const childNodesOf = (target: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(target) : target.childNodes);
  const ownerDocOf = (target: Node): Document => ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(target) : target.ownerDocument) as Document);
  const textContentOf = (target: Node): string => (rawTextContent !== undefined ? (rawTextContent.call(target) as string | null) : target.textContent) ?? '';
  const rootNodeOf = (el: Element): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(el) : el.getRootNode());
  const assignedSlotOf = (el: Element): HTMLSlotElement | null => (rawAssignedSlot !== undefined ? rawAssignedSlot.call(el) : el.assignedSlot);
  const execDocCommand = (doc: Document, command: string, value?: string): boolean => {
    if (rawExecCommand !== undefined) {
      return value === undefined ? rawExecCommand.call(doc, command, false) : rawExecCommand.call(doc, command, false, value);
    }
    return value === undefined ? doc.execCommand(command, false) : doc.execCommand(command, false, value);
  };
  /** An input's type as the browser reads it (an unknown type is `text`); another element's type attribute. */
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (elGetAttr(target, 'type') ?? '').toLowerCase());
  /**
   * The nearest element matching `selector`, from `target` up the tree it is
   * drawn in, as Chromium's tree reads it: a slotted element's slot, and the
   * host of each shadow root (`closest` stops at a root and skips the slot).
   */
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (elMatches(at, selector)) return at;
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
    const control = elClosest(target, 'button, input, select, textarea, option, optgroup');
    if (control !== null && elMatches(control, ':disabled')) return true;
    const ariaDisabled = above(target, '[aria-disabled]');
    return ariaDisabled !== null && elGetAttr(ariaDisabled, 'aria-disabled')?.toLowerCase() === 'true';
  };
  const closedRoots = (globalThis as Record<symbol, (WeakMap<Element, ShadowRoot> & { readonly count?: number }) | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[Symbol.for('e2e.modalDialogOrder')];
  const hasClosedRoots = closedRoots !== undefined && closedRoots.count !== 0;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? (hasClosedRoots ? closedRoots.get(el) ?? null : null);
  /** An element's parent in the flat tree: its slot (open or tracked closed shadow root), parentElement, or shadow host. */
  const flatParent = (at: Element): Element | null => {
    const slot = assignedSlotOf(at);
    if (slot != null) return slot;
    const parent = parentElOf(at);
    if (parent !== null) {
      const closed = hasClosedRoots ? closedRoots.get(parent) : undefined;
      if (closed !== undefined && typeof closed.querySelectorAll === 'function') {
        const wanted = elGetAttr(at, 'slot') ?? '';
        for (const candidate of closed.querySelectorAll('slot')) {
          if (!(candidate instanceof HTMLSlotElement)) continue;
          if (closed.slotAssignment === 'manual') {
            if (candidate.assignedElements().includes(at)) return candidate;
          } else if ((elGetAttr(candidate, 'name') ?? '') === wanted) {
            return candidate;
          }
        }
      }
      return parent;
    }
    const root = rootNodeOf(at);
    return root instanceof ShadowRoot ? root.host : null;
  };  /** The first rect with an area, as a box. */
  const firstArea = (rects: readonly DOMRect[]): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    for (const rect of rects) if (rect.width > 0 && rect.height > 0) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    return null;
  };
  /** Where an element with display: contents shows: the first box its content lays out; null for any other element. */
  const contentsBox = (element: Element): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    if (clientRectsOf(element).length > 0 || getComputedStyle(element).display !== 'contents') return null;
    const range = ownerDocOf(element).createRange();
    range.selectNodeContents(element);
    const direct = firstArea(Array.from(range.getClientRects()));
    if (direct !== null) return direct;
    const rendered = firstRenderedContent(element);
    if (rendered === null) return null;
    return rendered.kind === 'text' ? rendered.box : firstArea(Array.from(clientRectsOf(rendered.element)));
  };
  /** First rendered positive-area content of a `display: contents` node in document order, matching `contentsBox`. */
  const firstRenderedContent = (
    root: Element,
  ): { readonly kind: 'element'; readonly element: Element } | { readonly kind: 'text'; readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } } | null => {
    const doc = ownerDocOf(root);
    const visit = (
      container: Element | ShadowRoot,
    ): { readonly kind: 'element'; readonly element: Element } | { readonly kind: 'text'; readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } } | null => {
      const assigned = container instanceof HTMLSlotElement ? container.assignedNodes() : [];
      const nodes: readonly Node[] = assigned.length > 0 ? assigned : Array.from(childNodesOf(container));
      for (const child of nodes) {
        if (child.nodeType === 3) {
          const range = doc.createRange();
          range.selectNode(child);
          const box = firstArea(Array.from(range.getClientRects()));
          if (box !== null) return { kind: 'text', box };
          continue;
        }
        if (!(child instanceof Element)) continue;
        if (firstArea(Array.from(clientRectsOf(child))) !== null) return { kind: 'element', element: child };
        const style = getComputedStyle(child);
        const clipsContent = style.overflowX === 'hidden' || style.overflowY === 'hidden' || style.overflowX === 'clip' || style.overflowY === 'clip';
        if (style.display !== 'none' && (style.display === 'contents' || !clipsContent)) {
          const nested = visit(child);
          if (nested !== null) return nested;
        }
        const shadow = shadowOf(child);
        if (shadow !== null) {
          const inShadow = visit(shadow);
          if (inShadow !== null) return inShadow;
        }
      }
      return null;
    };
    const shadow = shadowOf(root);
    return shadow !== null ? visit(shadow) : visit(root);
  };
  /** Scrolls scrollable ancestors of `anchor` so a text-only `display: contents` box lands in view (or at `block` when `force` is true). */
  const scrollBoxIntoView = (
    anchor: Element,
    initial: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
    block: ScrollAlign,
    force = false,
  ): void => {
    let current = initial;
    const doc = ownerDocOf(anchor);
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const alignDelta = (pos: number, size: number, low: number, high: number): number => {
      if (block === 'start') return pos - low;
      if (block === 'end') return pos + size - high;
      return pos + size / 2 - (low + (high - low) / 2);
    };
    if (getComputedStyle(anchor).position === 'fixed') return;
    for (let at = flatParent(anchor); at !== null; at = flatParent(at)) {
      const isRoot = at === scrolling;
      const style = getComputedStyle(at);
      const canY = (isRoot || (style.overflowY !== 'visible' && style.overflowY !== 'clip')) && at.scrollHeight > at.clientHeight;
      const canX = (isRoot || (style.overflowX !== 'visible' && style.overflowX !== 'clip')) && at.scrollWidth > at.clientWidth;
      if (!canX && !canY) {
        if (isRoot || style.position === 'fixed') break;
        continue;
      }
      const bounds = isRoot ? { left: 0, top: 0, right: viewWidth(), bottom: viewHeight() } : elRect(at);
      const needY = canY && (force || current.y < bounds.top || current.y + current.height > bounds.bottom);
      const needX = canX && (force || current.x < bounds.left || current.x + current.width > bounds.right);
      if (needX || needY) {
        const zoom = cssZoomOf(at);
        const scaleX = !isRoot && at instanceof HTMLElement && at.offsetWidth > 0 ? (bounds.right - bounds.left) / at.offsetWidth : zoom;
        const scaleY = !isRoot && at instanceof HTMLElement && at.offsetHeight > 0 ? (bounds.bottom - bounds.top) / at.offsetHeight : zoom;
        const beforeX = at.scrollLeft;
        const beforeY = at.scrollTop;
        at.scrollBy({
          left: needX ? alignDelta(current.x, current.width, bounds.left, bounds.right) / (scaleX > 0 ? scaleX : 1) : 0,
          top: needY ? alignDelta(current.y, current.height, bounds.top, bounds.bottom) / (scaleY > 0 ? scaleY : 1) : 0,
          behavior: 'instant',
        });
        if (at.scrollLeft !== beforeX || at.scrollTop !== beforeY) {
          scrolled = true;
          const updated = contentsBox(anchor);
          if (updated !== null) current = updated;
        }
      }
      if (isRoot || style.position === 'fixed') break;
    }
  };
  /** The element a scroll moves into view for `target`: itself, or for one with display: contents (no box of its own), its first rendered element child, else its nearest boxed ancestor. */
  const laidOut = (target: Element): Element => {
    if (clientRectsOf(target).length > 0 || getComputedStyle(target).display !== 'contents') return target;
    const first = firstRenderedContent(target);
    if (first?.kind === 'element') return first.element;
    for (let at = flatParent(target); at !== null; at = flatParent(at)) if (clientRectsOf(at).length > 0) return at;
    return target;
  };

  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    if (typeof root.querySelectorAll === 'function') {
      try {
        for (const el of root.querySelectorAll('dialog:modal')) {
          if (el.localName === 'dialog' && elMatches(el, 'dialog:modal')) found.push(el);
        }
      } catch {
        // A browser without `:modal` support leaves no modal dialog to block on.
      }
    }
    const elements = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : typeof root.querySelectorAll === 'function' ? root.querySelectorAll('*') : [];
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      const shadow = shadowOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };
  /** The innermost element at a point, including tracked closed roots. */
  const deepAt = (doc: Document, x: number, y: number): Element | null => {
    if (typeof doc.elementFromPoint !== 'function') return null;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowOf(hit);
      if (shadow === null) break;
      // Blink's `shadow.elementFromPoint` retargets a slotted light-DOM text node back to the host,
      // while `shadow.elementsFromPoint` places the flat-tree shadow element (e.g. `<button><slot></slot></button>`) first.
      const inner = typeof shadow.elementsFromPoint === 'function'
        ? (shadow.elementsFromPoint(x, y)[0] ?? null)
        : typeof shadow.elementFromPoint === 'function'
          ? shadow.elementFromPoint(x, y)
          : null;
      if (inner === null || inner === hit || rootNodeOf(inner) !== shadow) break;
      hit = inner;
    }
    return hit;
  };
  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    const hit = deepAt(doc, x, y);
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (open.has(at)) ancestors.push(at);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };
  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      // Only one open modal contains the hit: inert lower modals cannot be hit, so this modal is guaranteed topmost.
      if (res.ancestors.length === 1) return res.ancestors[0];
      // For nested modals, hitting the inner dialog outside its own border box means we hit its `::backdrop`, which
      // only the topmost modal receives.
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost) {
        const rect = elRect(innermost);
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      // Track a consistent innermost nested modal as a fallback for full-viewport unrecorded `show-modal` dialogs,
      // without overriding complete recorded `modalOrder` (an enclosing modal opened last can leave inner hits live).
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? probeAt(Math.floor(viewWidth() / 2), Math.floor(viewHeight() / 2));
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = dialog.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(viewWidth(), rect.right);
      const bottom = Math.min(viewHeight(), rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };
  const topModalIn = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
    if (dialogs.length <= 1) return dialogs[0];
    const open = new Set(dialogs);
    // Prefer an unambiguous native top-layer hit-test first: it reflects completed top-layer insertion even for
    // `show-modal` invokers or reentrant `beforetoggle` handlers.
    const hit = hitTopModalIn(doc, open, dialogs);
    if (hit.definite !== undefined) return hit.definite;
    // Next, use recorded showModal() order when every open modal has one: a nested dialog opened before its enclosing
    // dialog can still hold focus or cover the viewport even though the outer dialog is topmost in the top layer.
    let top: Element | undefined;
    let topOrder = 0;
    let complete = true;
    for (const dialog of dialogs) {
      const order = modalOrder?.get(dialog);
      if (order === undefined) {
        complete = false;
        break;
      }
      if (order > topOrder) {
        top = dialog;
        topOrder = order;
      }
    }
    if (complete && top !== undefined) return top;
    // Fall back to focus only when focus sits inside a single open modal: if multiple nested modals contain focus and
    // neither an unambiguous hit nor a complete order disambiguated them, fall back to a consistent nested hit.
    let active = doc.activeElement;
    while (active !== null) {
      const inner = shadowOf(active)?.activeElement ?? null;
      if (inner === null) break;
      active = inner;
    }
    const focusedModals: Element[] = [];
    for (let at: Element | null = active; at !== null; at = flatParent(at)) {
      if (open.has(at)) focusedModals.push(at);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };
  // Compute modal state at most once per `nodeOp` invocation so repeated checks inside one op do not re-scan the DOM.
  let modalState: { readonly doc: Document; readonly hasModals: boolean; readonly topModal: Element | undefined } | undefined;
  const resolveModalState = (doc: Document): { readonly hasModals: boolean; readonly topModal: Element | undefined } => {
    if (modalState !== undefined && modalState.doc === doc) return modalState;
    const modals = openModalDialogsIn(doc);
    modalState = { doc, hasModals: modals.length > 0, topModal: modals.length > 0 ? topModalIn(doc, modals) : undefined };
    return modalState;
  };
  /**
   * Whether an `inert` attribute or an open modal `<dialog>` blocks the
   * element in the tree as rendered: through the slot it is assigned to and
   * the shadow host of each root it sits in. The topmost modal dialog is in
   * the top layer, out of reach of an `inert` above it (though not of its own),
   * and makes everything outside it - including lower modal dialogs - inert.
   */
  const isInert = (target: Element): boolean => {
    const { hasModals, topModal } = resolveModalState(ownerDocOf(target));
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (elHasAttr(at, 'inert') || getComputedStyle(at).getPropertyValue('interactivity') === 'inert') return true;
      if (hasModals) {
        // Only the resolved topmost modal stays live; if multiple open modals cannot be ordered by any signal,
        // conservatively treat them as inert so actions never mutate a lower modal behind an undecided top modal.
        if (topModal !== undefined && at === topModal) return false;
      } else if (elMatches(at, 'dialog:modal')) {
        return false;
      }
    }
    return hasModals;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = rootNodeOf(target);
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
    if (elMatches(option, ':disabled')) return { ok: false, reason: `option being selected is not enabled: ${JSON.stringify(option.label)} is disabled` };
    return { index };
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
    if (elMatches(element, FOLLOW_LABEL_STOPS) || (element instanceof HTMLElement && element.isContentEditable)) return element;
    return (elClosest(element, 'label') as HTMLLabelElement | null)?.control ?? element;
  };
  /** The editing host an element in a contenteditable sits in, which takes focus for it: the element itself otherwise. */
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) {
      for (let parent = parentElOf(host); parent?.isContentEditable === true; parent = parentElOf(host)) host = parent;
    }
    return host;
  };
  const fire = (target: Element): void => {
    // The page may have replaced its global `Event`: the document still makes native events, whose prototype names the real constructor.
    const NativeEvent: typeof Event = typeof Event === 'function' ? Event : Object.getPrototypeOf(ownerDocOf(target).createEvent('Event')).constructor;
    target.dispatchEvent(new NativeEvent('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new NativeEvent('change', { bubbles: true }));
  };
  /** Hit-test `element` at `(x, y)` from the document down through open and closed shadow roots. */
  const hitTestFor = (element: Element, x: number, y: number): Readiness => {
    const hit = deepAt(ownerDocOf(element), x, y);
    if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
    // A part of a button or link is pressed through it, as Playwright retargets one: a hit on the control (its
    // part may have pointer-events: none) reaches the part too. A field is never retargeted.
    const control = elMatches(element, 'input, textarea, select') ? element : (elClosest(element, 'button, [role=button], a, [role=link]') ?? element);
    // Walk up from the hit through slots, parents, and shadow hosts: Node.contains stops at a slot and a shadow root.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at === element || at === control) return { ok: true };
    }
    // A click inside the label of the element reaches it, unless it presses another control the label holds, including
    // interactive controls inside shadow roots within the label.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at instanceof HTMLLabelElement) {
        if (at.control === element) return { ok: true };
        break;
      }
      if (elMatches(at, INTERACTIVE)) break;
    }
    const hitId = idOf(hit);
    return { ok: false, reason: `another element (${tagOf(hit).toLowerCase()}${hitId === '' ? '' : `#${hitId}`}) would receive the click` };
  };
  /** Whether `element` is a checkbox or radio hidden or visually clipped away (such as `display: none` or `.sr-only`). */
  const isClippedHiddenCheckbox = (element: Element): element is HTMLInputElement => {
    if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return false;
    const own = elRect(element);
    if (own.width <= 0 || own.height <= 0) return true;
    const style = getComputedStyle(element);
    return (
      style.clip === 'rect(0px, 0px, 0px, 0px)' ||
      style.clip === 'rect(0px 0px 0px 0px)' ||
      /^inset\(\s*(?:50%|100%)\s*\)$/.test(style.clipPath ?? '') ||
      (own.width <= 1 && own.height <= 1 && (style.overflow === 'hidden' || style.overflow === 'clip' || style.overflowX === 'hidden' || style.overflowX === 'clip'))
    );
  };
  const visibleLabels = (element: HTMLInputElement): HTMLLabelElement[] => {
    const found: HTMLLabelElement[] = [];
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) found.push(label);
    }
    return found;
  };
  /** Picks a whole-pixel viewport point inside `label` whose deep hit-test activates `element` without hitting an interactive descendant. */
  const verifiedLabelPoint = (element: HTMLInputElement, label: HTMLLabelElement): { readonly x: number; readonly y: number } | null => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return null;
    const rect = label.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(viewWidth(), rect.right);
    const bottom = Math.min(viewHeight(), rect.bottom);
    if (right <= left || bottom <= top) return null;
    const width = right - left;
    const height = bottom - top;
    const clampX = (value: number): number => Math.min(Math.floor(right - 0.001), Math.max(Math.ceil(left), Math.round(value)));
    const clampY = (value: number): number => Math.min(Math.floor(bottom - 0.001), Math.max(Math.ceil(top), Math.round(value)));
    const cx = clampX(left + width / 2);
    const cy = clampY(top + height / 2);
    const candidates: readonly (readonly [number, number])[] = [
      [cx, cy],
      [clampX(left + width * 0.25), cy],
      [clampX(left + width * 0.75), cy],
      [clampX(left + 2), cy],
      [clampX(right - 2), cy],
      [cx, clampY(top + 2)],
      [cx, clampY(bottom - 2)],
    ];
    const seen = new Set<string>();
    for (const [x, y] of candidates) {
      const key = `${x},${y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hitTestFor(element, x, y).ok) return { x, y };
    }
    return null;
  };
  // A whole pixel inside the visible part, nearest its centre: Chromium hit-tests input at whole pixels, so the centre
  // of a box one pixel wide (8.5 for [8, 9)) rounded up would land beside it.
  const pixel = (low: number, high: number): number => {
    const middle = low + (high - low) / 2;
    const rounded = Math.round(middle);
    if (rounded >= low && rounded < high) return rounded;
    const floored = Math.floor(middle);
    return floored >= low ? floored : rounded;
  };
  /** Whether the element's own viewport-clipped center already activates `element` or its label. */
  const ownPointReachable = (element: HTMLInputElement, own: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): boolean => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return false;
    const left = Math.max(0, own.x);
    const top = Math.max(0, own.y);
    const right = Math.min(viewWidth(), own.x + own.width);
    const bottom = Math.min(viewHeight(), own.y + own.height);
    if (right <= left || bottom <= top) return false;
    return hitTestFor(element, pixel(left, right), pixel(top, bottom)).ok;
  };
  /** Finds a visible associated label for a clipped/hidden checkbox or radio, preferring one with a verified reachable activation point. */
  const labelFallback = (element: HTMLInputElement): { readonly label: HTMLLabelElement; readonly point: { readonly x: number; readonly y: number } | null } | null => {
    const labels = visibleLabels(element);
    if (labels.length === 0) return null;
    for (const label of labels) {
      const point = verifiedLabelPoint(element, label);
      if (point !== null) return { label, point };
    }
    return { label: labels[0]!, point: null };
  };
  /** The label to scroll into view when a hidden or clipped checkbox/radio cannot be reached at its own box. */
  const drawingLabel = (element: Element): Element | null => {
    if (!isClippedHiddenCheckbox(element)) return null;
    const own = ops.box();
    if (own !== null && ownPointReachable(element, own)) return null;
    return labelFallback(element)?.label ?? null;
  };
  /** How much of `box` anchored at `target` is inside the window, past what its scrolling ancestors clip. */
  const intersection = (
    target: Element,
    box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number } = elRect(target),
  ): { readonly intersects: boolean; readonly ratio: number } => {
    if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
    let left = Math.max(0, box.left);
    let top = Math.max(0, box.top);
    let right = Math.min(viewWidth(), box.right);
    let bottom = Math.min(viewHeight(), box.bottom);
    /** Intersect the visible area with the axes clipped by this ancestor's scaled client box. */
    const clip = (parent: Element, style: CSSStyleDeclaration): void => {
      if (parent === document.documentElement || parent === document.body || style.overflow === 'visible') return;
      const inner = elRect(parent);
      const { offsetWidth, offsetHeight } = parent instanceof HTMLElement ? parent : { offsetWidth: 0, offsetHeight: 0 };
      if (style.overflowX !== 'visible') {
        const scale = offsetWidth > 0 ? inner.width / offsetWidth : 1;
        const start = inner.left + parent.clientLeft * scale;
        left = Math.max(left, start);
        right = Math.min(right, start + parent.clientWidth * scale);
      }
      if (style.overflowY !== 'visible') {
        const scale = offsetHeight > 0 ? inner.height / offsetHeight : 1;
        const start = inner.top + parent.clientTop * scale;
        top = Math.max(top, start);
        bottom = Math.min(bottom, start + parent.clientHeight * scale);
      }
    };
    // A fixed box is clipped by the window alone; an absolute one by the scrollers that position it.
    let position = getComputedStyle(target).position;
    for (let parent = flatParent(target); parent !== null && position !== 'fixed'; parent = flatParent(parent)) {
      const style = getComputedStyle(parent);
      if (style.display === 'contents' || (position === 'absolute' && style.position === 'static')) continue;
      // Even a non-clipping wrapper can establish the next positioning context.
      position = style.position;
      clip(parent, style);
    }
    const inside = Math.max(0, right - left) * Math.max(0, bottom - top);
    const ratio = Math.min(1, inside / (box.width * box.height));
    return { intersects: inside > 0, ratio };
  };
  /** A display:contents element is visible through the text or children it paints, including shadow and slotted content. */
  const visible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    if (style.display === 'contents') {
      const doc = ownerDocOf(element);
      const hasVisibleIn = (container: Element | ShadowRoot, inheritedVisibility: string): boolean => {
        const assigned = container instanceof HTMLSlotElement ? container.assignedNodes() : [];
        const nodes: readonly Node[] = assigned.length > 0 ? assigned : Array.from(childNodesOf(container));
        for (const child of nodes) {
          if (child instanceof Element && visible(child)) return true;
          if (child.nodeType !== 3 || inheritedVisibility !== 'visible') continue;
          const range = doc.createRange();
          range.selectNode(child);
          const box = range.getBoundingClientRect();
          if (box.width > 0 && box.height > 0) return true;
        }
        return false;
      };
      const shadow = shadowOf(element);
      return shadow !== null ? hasVisibleIn(shadow, style.visibility) : hasVisibleIn(element, style.visibility);
    }
    if (!elCheckVisible(element)) return false;
    const box = elRect(element);
    return box.width > 0 && box.height > 0;
  };
  /** The viewport inherits body overflow only when neither element establishes containment. */
  const scrollContainer = (start: Element, vertical: boolean, fromCenter: boolean): Element | null => {
    const doc = ownerDocOf(start);
    const view = doc.defaultView ?? window;
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const overflowOf = (style: CSSStyleDeclaration): string => (vertical ? style.overflowY : style.overflowX);
    // Any containment stops the body's overflow from reaching the viewport:
    // `contain`, and a container type, which applies it without showing in
    // `contain`. Of the container types only `scroll-state` applies none, and an
    // older browser has no `containerType`.
    const contained = (style: CSSStyleDeclaration): boolean =>
      style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');

    // The viewport takes the root element's overflow, or the body's when the
    // root's is visible on both axes and neither has containment; the body
    // then does not scroll itself.
    const rootStyle = view.getComputedStyle(doc.documentElement);
    const bodyStyle = doc.body === null ? undefined : view.getComputedStyle(doc.body);
    const bodyGivesOverflow = bodyStyle !== undefined && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
      && !contained(rootStyle) && !contained(bodyStyle);
    const viewportScrolls = (): boolean => {
      const overflow = overflowOf(bodyGivesOverflow && bodyStyle !== undefined ? bodyStyle : rootStyle);
      return overflow !== 'hidden' && overflow !== 'clip';
    };
    const scrolls = (element: Element): boolean => {
      const room = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
      if (room < 1) return false;
      if (element === scrolling) return viewportScrolls();
      if (element === doc.body && bodyGivesOverflow) return false;
      const overflow = overflowOf(view.getComputedStyle(element));
      return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
    };
    let from: Element | null = start;
    // The screen is the page when the page scrolls along the axis, as a test
    // migrated from `cy.scrollTo` expects; an inner pane that happens to sit
    // under the center is scrolled only through a locator.
    if (fromCenter && scrolls(scrolling)) return scrolling;
    if (fromCenter) from = deepAt(doc, viewWidth() / 2, viewHeight() / 2);
    for (let element = from; element !== null; element = flatParent(element)) {
      if (scrolls(element)) return element;
      if (element === scrolling) break;
    }
    return scrolls(scrolling) ? scrolling : null;
  };
  let scrolled = false;
  const scroll = (target: Element, block: ScrollAlign, before = elRect(target)): void => {
    target.scrollIntoView({ block, inline: block, behavior: 'instant' });
    const after = elRect(target);
    scrolled = before.left !== after.left || before.top !== after.top;
  };
  const aim = (box: NonNullable<ReturnType<NodeOps['box']>>): ActionableProbe => {
    // Clip against the element's own document viewport so oversized or partially scrolled elements inside an iframe hit-test their visible area.
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(viewWidth(), box.x + box.width);
    const bottom = Math.min(viewHeight(), box.y + box.height);
    if (right <= left || bottom <= top) return { ok: false, reason: 'it is outside the viewport' };
    const centre = { x: pixel(left, right), y: pixel(top, bottom) };
    const hit = ops.hitTest(centre.x, centre.y);
    if (!hit.ok) return { ok: false, reason: hit.reason, covered: true };
    return { ok: true, point: centre, ownBox: ops.box() };
  };
  const ops: NodeOps = {
    isVisible() {
      return owner?.isConnected === true && visible(owner);
    },
    isHidden() {
      return !ops.isVisible();
    },
    isEditable() {
      return owner?.isConnected === true && ops.checkEditable().ok;
    },
    activeUnder() {
      let active = node instanceof Document || node instanceof ShadowRoot ? node.activeElement : shadowOf(live())?.activeElement ?? null;
      while (active !== null) {
        const inner = shadowOf(active)?.activeElement ?? null;
        if (inner === null) break;
        active = inner;
      }
      return active;
    },
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(live()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },

    checkVisible() {
      const element = live();
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!visible(element)) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    checkFrameOwner() {
      const element = live();
      if (isInert(element)) return { ok: false, reason: 'the frame it is in is inert (a modal or the app blocks it)' };
      if (!visible(element)) return { ok: false, reason: 'the frame it is in is not visible' };
      const style = getComputedStyle(element);
      const padX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
      if (element.clientWidth - padX <= 0 || element.clientHeight - padY <= 0) {
        return { ok: false, reason: 'the frame it is in is not visible' };
      }
      return { ok: true };
    },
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
      return hitTestFor(live(), x, y);
    },
    scrollIntoView(block = 'center') {
      const element = live();
      const subject = drawingLabel(element) ?? element;
      if (clientRectsOf(subject).length === 0 && getComputedStyle(subject).display === 'contents') {
        const first = firstRenderedContent(subject);
        if (first?.kind === 'text') {
          scrollBoxIntoView(subject, first.box, block, true);
          return;
        }
      }
      const target = laidOut(subject);
      scroll(target, block);
    },
    focus(resetSelection = false) {
      const target = live();
      const wasFocused = holdsFocus(target);
      // Match Playwright's focusNode: blur any unrelated active element before focusing a contenteditable target or descendant.
      const prevRoot = rootNodeOf(target);
      const prevActive = prevRoot instanceof Document || prevRoot instanceof ShadowRoot ? prevRoot.activeElement : ownerDocOf(target).activeElement;
      if (target instanceof HTMLElement && target.isContentEditable && !wasFocused && prevActive instanceof HTMLElement) {
        prevActive.blur();
      }
      // Whether the element took focus at all, even for a moment: an app's focus handler can send it on at once.
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      target.addEventListener('focus', onFocus, { once: true });
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus();
      target.removeEventListener('focus', onFocus);
      if (holdsFocus(target)) {
        if (resetSelection && !wasFocused && target instanceof HTMLInputElement) {
          try {
            target.setSelectionRange(0, 0);
          } catch {
            // Non-text inputs (e.g. number, date, checkbox) do not support selection ranges.
          }
        }
        return 'held';
      }
      // A composite widget hands focus to a part of itself (a grid row to its editor): the element holds it through
      // that part, and what is typed next goes where a person who tabbed here would type.
      const root = rootNodeOf(target);
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      // The prototype's blur, so an override on the element (or a missing method on MathML) cannot skip it.
      if (target instanceof HTMLElement) HTMLElement.prototype.blur.call(target);
      else if (target instanceof SVGElement) SVGElement.prototype.blur.call(target);
      else if (typeof MathMLElement === 'function' && target instanceof MathMLElement) MathMLElement.prototype.blur.call(target);
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      // Playwright's wording, which tests written against it match on.
      if (element instanceof HTMLInputElement && field === undefined) return { ok: false, reason: `Input of type ${JSON.stringify(type)} cannot be filled`, final: true };
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'Element is not an <input>, <textarea> or [contenteditable] element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      // An editing host says so itself: it has no readOnly of its own. An element inside one is as read-only as its host.
      const readOnly = (at: Element): boolean => elGetAttr(at, 'aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) return { ok: false, reason: 'it is read-only' };
      // A value can be set on a field no user reaches; typing into one would fail on its own.
      if (!visible(element)) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      // Never the value itself: a sensitive fill's value must not reach a message.
      const refused: Readiness = { ok: false, reason: `Malformed value for input[type=${type}]` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return { ok: false, reason: 'Cannot type text into input[type=number]' };
      if (!SET_VALUE_TYPES.has(type)) return null;
      // As Playwright's fill: the value trimmed, a color in the lower case the input keeps, a range clamped by the input.
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (set !== '') {
        if (type === 'range') {
          if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
        } else {
          // Tried on a detached input of the same type first: the field would sanitize a malformed value to "" and lose what it held.
          const probe = element.ownerDocument.createElement('input');
          probe.type = type;
          probe.value = set;
          // A malformed value sanitizes to "" (a color to black); a well-formed one may come back normalized, such as seconds of :00 dropped.
          if (type === 'color' ? probe.value !== set : probe.value === '') return refused;
        }
      }
      element.focus();
      // A focus handler that rendered a new input leaves this one detached, and no value is set on it.
      live(false);
      // Use the native prototype setter so React's instance-level value tracker still detects the change on `input`/`change`.
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (nativeSet !== undefined) nativeSet.call(element, set);
      else element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      // An element inside an editing host takes no focus of its own: the host does, and the target's contents are selected in it.
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      live(false);
      if (!holdsFocus(host)) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return true;
      }
      const doc = ownerDocOf(target);
      const range = doc.createRange();
      range.selectNodeContents(target);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    insertText(text) {
      const target = live();
      if (!holdsFocus(editingHost(target))) return false;
      const doc = ownerDocOf(target);
      const empty = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
        ? target.value === ''
        : firstElChild(target) === null && textContentOf(target) === '';
      // An empty value deletes the selection; deleting nothing from an empty field changes nothing, which is the fill asked for.
      if (text === '') return empty || execDocCommand(doc, 'delete');
      return execDocCommand(doc, 'insertText', text);
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      // A role list names the role first and a fallback after it; ARIA's values are read in any case.
      if (!CHECKED_ROLES.has(elGetAttr(target, 'role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = elGetAttr(target, 'aria-checked')?.toLowerCase();
      // A mixed checkbox is not checked, and neither is one with no aria-checked (ARIA's default): check() clicks it.
      return aria === 'true';
    },
    checkSelect(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!visible(element)) return { ok: false, reason: 'it is not visible' };
      const found = findOption(element, wanted);
      return 'index' in found ? { ok: true } : found;
    },
    selectOption(wanted) {
      const ready = ops.checkSelect(wanted);
      if (!ready.ok) return ready;
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      const found = findOption(element, wanted);
      if (!('index' in found)) return found;
      element.selectedIndex = found.index;
      fire(element);
      return { ok: true };
    },
    takesDirectory() {
      return owner instanceof HTMLInputElement && owner.webkitdirectory;
    },
    clearFiles(inDocument = true) {
      const input = fileInput(inDocument);
      input.value = '';
      fire(input);
    },
    setFiles(files, inDocument = true) {
      const input = fileInput(inDocument);
      if (files.length > 1 && !input.multiple && !input.webkitdirectory) throw new Error('Non-multiple file input can only accept single file');
      const transfer = new DataTransfer();
      for (const file of files) {
        const entry = new File(
          [Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))],
          file.name,
          { type: file.mimeType, ...(file.lastModified === undefined ? {} : { lastModified: file.lastModified }) },
        );
        if (file.relativePath !== undefined) {
          Object.defineProperty(entry, 'webkitRelativePath', { value: file.relativePath, enumerable: true, configurable: true });
        }
        transfer.items.add(entry);
      }
      input.files = transfer.files;
      fire(input);
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
    // Measured from the boxes rather than with an IntersectionObserver, which answers at the page's next frame: a
    // window the app keeps hidden draws none.
    viewportIntersection() {
      return intersection(live());
    },
    box() {
      return firstArea(Array.from(clientRectsOf(live())));
    },
    dragTargetPreview() {
      const element = live();
      const own = ops.box();
      if (own !== null) return { box: own, view: intersection(element) };
      const content = contentsBox(element);
      if (content === null) return { box: null, view: { intersects: false, ratio: 0 } };
      const rendered = firstRenderedContent(element);
      const anchor = rendered !== null && rendered.kind === 'element' ? rendered.element : element;
      return {
        box: content,
        view: intersection(anchor, {
          left: content.x,
          top: content.y,
          right: content.x + content.width,
          bottom: content.y + content.height,
          width: content.width,
          height: content.height,
        }),
      };
    },
    async stableBox() {
      const element = live();
      // Picked again in each frame: a checkbox can lay out a box of its own as it scrolls in, and its label can hide or leave.
      const read = () => {
        // An element with display: contents lays out no box of its own: a pointer aims at its content's.
        const ownBox = ops.box() ?? contentsBox(element);
        if (!isClippedHiddenCheckbox(element)) {
          if (ownBox === null) return null;
          const { left, top, width, height } = elRect(element);
          return { own: ownBox, point: null, left, top, width, height };
        }
        // Keep the input's own box when a hit at its center already activates the input or its wrapping label.
        if (ownBox !== null && ownPointReachable(element, ownBox)) {
          const { left, top, width, height } = elRect(element);
          return { own: ownBox, point: null, left, top, width, height };
        }
        const fallback = labelFallback(element);
        if (fallback !== null) {
          const { left, top, width, height } = elRect(fallback.label);
          return { own: null, point: fallback.point, left, top, width, height };
        }
        if (ownBox === null) return null;
        const { left, top, width, height } = elRect(element);
        return { own: ownBox, point: null, left, top, width, height };
      };
      const initial = read();
      if (initial === null) return { box: null, moving: false };
      // A transition can show its starting position twice while waiting for its first rendered frame.
      const animationsOf = (el: Element): Animation[] =>
        typeof el.getAnimations === 'function' ? el.getAnimations() : rawGetAnimations !== undefined ? rawGetAnimations.call(el) : [];
      const animated = (): boolean => {
        for (let at: Element | null = element; at !== null; at = flatParent(at)) {
          if (animationsOf(at).some((animation) => animation.pending || animation.playState === 'running')) return true;
        }
        return false;
      };
      // A newly started animation reports identical geometry across frames until the compositor commits its startTime (`pending` clears).
      // Animations on an inactive timeline (such as `animation-timeline: scroll()` with no scroll range) stay pending until the timeline activates.
      const pendingAnimation = (): boolean => {
        if (document.visibilityState === 'hidden') return false;
        for (let at: Element | null = element; at !== null; at = flatParent(at)) {
          if (animationsOf(at).some((animation) => animation.playState === 'running' && animation.pending && animation.timeline !== null && animation.timeline.currentTime !== null)) return true;
        }
        return false;
      };
      const needsTwoFrames = scrolled || initial.own === null || animated();
      // Background tabs and offscreen cross-origin frames may never render.
      const frame = (): Promise<boolean> => {
        if (document.visibilityState === 'hidden') return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          const clock: { builtins: Pick<Window, 'setTimeout' | 'clearTimeout' | 'requestAnimationFrame' | 'cancelAnimationFrame'> } | undefined = Reflect.get(window, '__pwClock');
          const native = clock?.builtins ?? window;
          const timer = native.setTimeout(() => {
            native.cancelAnimationFrame(request);
            resolve(false);
          }, 100);
          const request = native.requestAnimationFrame(() => {
            native.clearTimeout(timer);
            resolve(true);
          });
        });
      };
      // A wrapped link's first line can move while its bounding rectangle holds.
      const changed = (before: ReturnType<typeof read>, after: ReturnType<typeof read>): boolean =>
        before === null || after === null ||
        before.left !== after.left ||
        before.top !== after.top ||
        before.width !== after.width ||
        before.height !== after.height ||
        before.own?.x !== after.own?.x ||
        before.own?.y !== after.own?.y ||
        before.own?.width !== after.own?.width ||
        before.own?.height !== after.own?.height ||
        before.point?.x !== after.point?.x ||
        before.point?.y !== after.point?.y;
      await frame();
      let after = read();
      let moving = false;
      if (needsTwoFrames || changed(initial, after) || animated()) {
        const before = after;
        const hadPending = pendingAnimation();
        const rendered = await frame();
        after = read();
        moving = changed(before, after) || (rendered && (hadPending || pendingAnimation()));
      }
      if (after === null) return { box: null, moving: false };
      if (after.own !== null) return { box: after.own, moving };
      const aimX = after.point?.x ?? Math.round(after.left + after.width / 2);
      const aimY = after.point?.y ?? Math.round(after.top + after.height / 2);
      return { box: { x: aimX - 0.5, y: aimY - 0.5, width: 1, height: 1 }, moving };
    },
    scrollIntoViewIfNeeded(label = false) {
      const element = live();
      const subject = (label ? drawingLabel(element) : null) ?? element;
      if (clientRectsOf(subject).length === 0 && getComputedStyle(subject).display === 'contents') {
        const first = firstRenderedContent(subject);
        if (first?.kind === 'text') {
          scrollBoxIntoView(subject, first.box, 'center');
          return true;
        }
      }
      const target = laidOut(subject);
      if (clientRectsOf(target).length === 0) return false;
      const rect = elRect(target);
      const inside = rect.top >= 0 && rect.left >= 0 && rect.bottom <= viewHeight() && rect.right <= viewWidth();
      // A box the window holds whole can still sit past the visible part of a scrolling ancestor.
      if (!inside || (rect.width > 0 && rect.height > 0 && intersection(target, rect).ratio < 1)) scroll(target, 'center', rect);
      return true;
    },
    selectAll() {
      const target = live();
      // A frame takes the keys, but its content is another document's to select: a selection here would leave the Delete nothing to remove there.
      if (!ops.takesText() || ['IFRAME', 'FRAME', 'WEBVIEW'].includes(tagOf(target))) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        try {
          target.select();
        } catch {
          // An input type with no selection (a number in some browsers) is replaced as a whole by the keys that follow.
        }
        return true;
      }
      const doc = ownerDocOf(target);
      const range = doc.createRange();
      range.selectNodeContents(target);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    scrollBy(dx, dy) {
      const target = scrollContainer(live(), dx === 0, node instanceof Document);
      if (target === null) return { moved: false };
      const before = [target.scrollLeft, target.scrollTop];
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      return { moved: target.scrollLeft !== before[0] || target.scrollTop !== before[1] };
    },
    findScrollContainer(edge, fromCenter = node instanceof Document) {
      const horizontal = edge === 'left' || edge === 'right';
      return scrollContainer(live(), !horizontal, fromCenter);
    },
    scrollToEdge(edge) {
      if (owner === null || !owner.isConnected) return Promise.resolve({ state: 'detached', from: 0, extent: 0 });
      const container = owner;
      const horizontal = edge === 'left' || edge === 'right';
      const containerDoc = ownerDocOf(container);
      const view = containerDoc.defaultView ?? window;
      const extentOf = (): number => (horizontal ? container.scrollWidth : container.scrollHeight);
      const clientSizeOf = (): number => (horizontal ? container.clientWidth : container.clientHeight);
      const offsetOf = (): number => (horizontal ? container.scrollLeft : container.scrollTop);
      const start = offsetOf();
      // Content that overflows leftward or upward (right-to-left text, a reversed flex column) scrolls over [-max, 0], not
      // [0, max]. Asking for a point past either range lets the browser clamp it, including mandatory scroll-snap offsets.
      const far = extentOf();
      const toward = edge === 'top' || edge === 'left' ? -1 : 1;
      const past = toward * 2 * (far + 1);
      container.scrollTo(horizontal ? { left: past, behavior: 'instant' } : { top: past, behavior: 'instant' });
      const extent = extentOf();
      const clientSize = clientSizeOf();
      const landed = offsetOf();
      const read = (): { readonly state: 'settled' | 'moved' | 'detached'; readonly from: number; readonly extent: number } => {
        if (!container.isConnected) return { state: 'detached', from: far, extent: 0 };
        const afterExtent = extentOf();
        const afterClientSize = clientSizeOf();
        const afterOffset = offsetOf();
        const settled = Math.abs(landed - start) <= 1 && afterExtent === extent && afterClientSize === clientSize && Math.abs(afterOffset - landed) <= 1;
        return { state: settled ? 'settled' : 'moved', from: far, extent: afterExtent };
      };
      if (containerDoc.visibilityState === 'hidden') return Promise.resolve(read());
      return new Promise((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          resolve(read());
        };
        const clock: ClockHost['__pwClock'] = Reflect.get(view, '__pwClock');
        const timers = clock?.builtins ?? view;
        timers.requestAnimationFrame(() => timers.setTimeout(finish, 0));
        timers.setTimeout(finish, 100);
      });
    },
    takesText() {
      const active = live();
      const activeTag = tagOf(active);
      if (activeTag === 'IFRAME' || activeTag === 'WEBVIEW') return true;
      if (active instanceof HTMLElement && active.isContentEditable) return true;
      if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
      if (TYPEAHEAD_ROLES.has(elGetAttr(active, 'role') ?? '')) return true;
      // A date or time input takes typed digits; a range or color picker takes none.
      if (active instanceof HTMLInputElement) return (TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active))) && !active.readOnly && !active.disabled;
      // Keys to the page itself, a select, a button, or a link (HTML or SVG) are lost or click. Any other element the app made
      // focusable (a canvas, a widget with a tabindex and key handlers of its own) opted into keys, as on the web.
      const activeDoc = ownerDocOf(active);
      if (active === activeDoc.body || active === activeDoc.documentElement) return false;
      return !(active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
    async probeActionable(enabled, align) {
      const ready = ops.checkEnabled(enabled);
      if (!ready.ok) return { ok: false, reason: ready.reason };
      if (align !== undefined) ops.scrollIntoView(align);
      else ops.scrollIntoViewIfNeeded(true);
      const { box, moving } = await ops.stableBox();
      if (box === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
      if (moving) return { ok: false, reason: 'it is still moving' };
      // Checked again once the box holds still: an app can disable or block the element as it scrolls in or settles.
      modalState = undefined;
      const settledState = ops.checkEnabled(enabled);
      if (!settledState.ok) return { ok: false, reason: settledState.reason };
      return aim(box);
    },
    swipeBox(align) {
      const ready = ops.checkEnabled(false);
      if (!ready.ok) return ready;
      if (align !== undefined) ops.scrollIntoView(align);
      else ops.scrollIntoViewIfNeeded();
      const box = ops.box();
      if (box !== null) return aim(box);
      // A `display: contents` element lays out no box of its own to swipe; fail fast rather than polling the full call budget.
      return getComputedStyle(live()).display === 'contents'
        ? { ok: false, reason: 'it has no box on screen to swipe', final: true }
        : { ok: false, reason: 'it has no box on screen to swipe' };
    },
    async fillValue(value) {
      const ready = ops.checkEditable();
      if (!ready.ok) return { kind: 'set', result: ready };
      const set = ops.setValue(value);
      if (set !== null) return { kind: 'set', result: set };
      if (!ops.selectContents()) return { kind: 'lostFocus' };
      // Drain the full microtask checkpoint via a macrotask so chained focus-handler microtasks
      // (such as `await Promise.resolve(); queueMicrotask(() => other.focus())`) settle before insertion.
      await new Promise<void>((resolve) => {
        if (typeof MessageChannel === 'function') {
          const channel = new MessageChannel();
          channel.port1.addEventListener('message', () => resolve(), { once: true });
          channel.port1.start();
          channel.port2.postMessage(null);
          return;
        }
        const view = (owner !== null ? ownerDocOf(owner) : document).defaultView ?? window;
        const clock: ClockHost['__pwClock'] = Reflect.get(view, '__pwClock');
        (clock?.builtins ?? view).setTimeout(resolve, 0);
      });
      const target = live(false);
      const host = editingHost(target);
      if (!holdsFocus(host)) return { kind: 'lostFocus' };
      const isField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      const empty = isField
        ? target.value === ''
        : firstElChild(target) === null && textContentOf(target) === '';
      if (value === '' && empty) return { kind: 'inserted' };
      return { kind: 'insert' };
    },
    checkState(want) {
      const now = ops.readChecked();
      if (now === null) return { kind: 'none' };
      if (now === want) return { kind: 'already' };
      if (!want && ops.isNativeRadio()) return { kind: 'radio' };
      return { kind: 'toggle' };
    },
    fileInputState(count) {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { kind: 'chooser' };
      if (count > 1 && !element.multiple && !element.webkitdirectory) return { kind: 'invalid', reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      return { kind: 'ready' };
    },
  };
  // TypeScript cannot tie `args` to the method `name` picks; `NodeOps` holds the two together for callers.
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/** Follows focus into both open and recorded closed shadow roots. */
export function activeUnder(root: Node = document): Element | null {
  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const rawShadow = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active !== null) {
    const open = rawShadow !== undefined ? rawShadow.call(active) : active.shadowRoot;
    const inner = (open ?? closed?.get(active) ?? null)?.activeElement ?? null;
    if (inner === null) break;
    active = inner;
  }
  return active;
}

/** Resolves after the next frame renders, or at once in a hidden window, which renders none. Sent as source text: self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  const clock: ClockHost['__pwClock'] = Reflect.get(window, '__pwClock');
  const native = clock?.builtins ?? window;
  return new Promise((resolve) => {
    native.requestAnimationFrame(() => native.setTimeout(resolve, 0));
    native.setTimeout(resolve, 100);
  });
}


type QueryRoot = Document | Element | ShadowRoot;

/**
 * Every element a locator's selector string matches under `roots` (the
 * document, or the matches of a scope, each read from that element), as
 * Playwright's selectors read it: parts chained with `>>` each search inside
 * the previous part's matches, all of them together, so `nth=` picks among
 * the matches of every root; `:scope` is the element searched from; a part is CSS (`css=` or bare), XPath
 * (`xpath=`, or a path starting `//`, `..`, or `(/`), `nth=<index>`,
 * `visible=<true|false>`, or `id=`, `data-testid=`, `data-test-id=`,
 * `data-test=` with a value. CSS reaches into open shadow roots, not closed
 * ones, and its combinators cross a shadow boundary as if the shadow tree's
 * top elements were the host's children (`host > .inner`).
 * An invalid selector throws. Sent as source text: self-contained, with
 * `queryXPath` passed in.
 */
export function querySelectorAllDeep(roots: QueryRoot | readonly QueryRoot[], selector: string, xpath: (root: QueryRoot, expression: string) => Element[]): Element[] {
  // Read tag/node names and run matches() through native prototypes so `<form><input name="tagName|matches">` never shadows them.
  const rawTagName = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
  const rawFirstElementChild = Object.getOwnPropertyDescriptor(Element.prototype, 'firstElementChild')?.get;
  const rawNextElementSibling = Object.getOwnPropertyDescriptor(Element.prototype, 'nextElementSibling')?.get;
  const rawShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawHasAttribute = Element.prototype.hasAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawCheckVisibility = typeof Element.prototype.checkVisibility === 'function' ? Element.prototype.checkVisibility : undefined;
  const rawClosest = Element.prototype.closest;
  const firstElChild = (node: QueryRoot | Element): Element | null => (node.nodeType === 1 && rawFirstElementChild !== undefined ? rawFirstElementChild.call(node as Element) : node.firstElementChild);
  const nextElSibling = (el: Element): Element | null => (rawNextElementSibling !== undefined ? rawNextElementSibling.call(el) : el.nextElementSibling);
  // Walk to Node.prototype through Element.prototype so pages that delete `window.Node` still resolve the native getter.
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawNodeName = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeName')?.get : undefined;
  const rawParentElement = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'parentElement')?.get : undefined;
  const rawFirstChild = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'firstChild')?.get : undefined;
  const rawNextSibling = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nextSibling')?.get : undefined;
  const rawChildNodes = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'childNodes')?.get : undefined;
  const rawOwnerDocument = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const rawTextContent = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'textContent')?.get : undefined;
  const rawGetRootNode = nodeProto !== null && typeof nodeProto === 'object'
    ? (Object.getOwnPropertyDescriptor(nodeProto, 'getRootNode')?.value as ((this: Node) => Node) | undefined)
    : undefined;
  const rawMatches = Element.prototype.matches;
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName);
  const nodeNameOf = (node: Node): string => (rawNodeName !== undefined ? rawNodeName.call(node) : node.nodeName);
  const parentElOf = (node: Node): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(node) : node.parentElement);
  const firstChildOf = (node: Node): ChildNode | null => (rawFirstChild !== undefined ? rawFirstChild.call(node) : node.firstChild);
  const nextSiblingOf = (node: Node): ChildNode | null => (rawNextSibling !== undefined ? rawNextSibling.call(node) : node.nextSibling);
  const rawChildNodesOf = (node: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(node) : node.childNodes);
  const ownerDocOf = (node: Node): Document => ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(node) : node.ownerDocument) as Document);
  const textContentOf = (node: Node): string => (rawTextContent !== undefined ? (rawTextContent.call(node) as string | null) : node.textContent) ?? '';
  const getAttr = (el: Element, attr: string): string | null => rawGetAttribute.call(el, attr);
  const hasAttr = (el: Element, attr: string): boolean => rawHasAttribute.call(el, attr);
  const elRect = (el: Element): DOMRect => rawGetBoundingClientRect.call(el);
  const elCheckVisible = (el: Element): boolean => (rawCheckVisibility !== undefined ? rawCheckVisibility.call(el, { visibilityProperty: true }) : el.checkVisibility({ visibilityProperty: true }));
  const elClosest = (el: Element, sel: string): Element | null => rawClosest.call(el, sel);
  const rootNodeOf = (node: Node): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(node) : node.getRootNode());
  const elMatches = (el: Element, sel: string): boolean => rawMatches.call(el, sel);
  // Node kinds by number: the page may have replaced `Element` or `Node`, so no `instanceof` on its globals.
  // CSS stops at a closed shadow root, as Playwright's does: only a scope inside one searches it.
  const shadowOf = (element: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(element) : element.shadowRoot);
  /** Every element under `scope` in composed order: each element, then its open shadow tree, then its light children. */
  const deep = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const visit = (parent: QueryRoot | Element): void => {
      const shadows: ShadowRoot[] = [];
      const walkTree = (node: QueryRoot | Element): void => {
        for (let child = firstElChild(node); child !== null; child = nextElSibling(child)) {
          out.push(child);
          const shadow = shadowOf(child);
          if (shadow !== null) shadows.push(shadow);
          walkTree(child);
        }
      };
      walkTree(parent);
      for (const shadow of shadows) visit(shadow);
    };
    if (scope.nodeType === 1) {
      const shadow = shadowOf(scope as Element);
      visit(scope);
      if (shadow !== null) visit(shadow);
    } else {
      visit(scope);
    }
    return out;
  };
  /** Returns the index immediately after a CSS backslash escape starting at `start` (handling 1-6 hex digits + one optional trailing whitespace). */
  const cssEscapeEnd = (source: string, start: number): number => {
    let cursor = start + 1;
    if (cursor >= source.length) return source.length;
    if (/[0-9a-fA-F]/.test(source[cursor]!)) {
      let digits = 0;
      while (cursor < source.length && digits < 6 && /[0-9a-fA-F]/.test(source[cursor]!)) {
        cursor += 1;
        digits += 1;
      }
      if (source[cursor] === '\r' && source[cursor + 1] === '\n') cursor += 2;
      else if (cursor < source.length && /[ \t\n\f\r]/.test(source[cursor]!)) cursor += 1;
      return cursor;
    }
    return cursor + 1;
  };
  /** Whether `source` contains a `:scope` pseudo-class outside quoted strings and `[...]` attribute selectors. */
  const hasScopePseudo = (source: string): boolean => {
    let quote = '';
    let bracketDepth = 0;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        index = cssEscapeEnd(source, index) - 1;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '[') {
        bracketDepth += 1;
        continue;
      }
      if (char === ']') {
        if (bracketDepth > 0) bracketDepth -= 1;
        continue;
      }
      if (bracketDepth === 0 && source.startsWith(':scope', index) && !/[a-zA-Z0-9_-]/.test(source[index + 6] ?? '')) return true;
    }
    return false;
  };
  /** Replaces `:scope` pseudo-classes outside quoted strings and `[...]` attribute selectors with `:is(*)`. */
  const replaceScopePseudo = (source: string): string => {
    let out = '';
    let quote = '';
    let bracketDepth = 0;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        const end = cssEscapeEnd(source, index);
        out += source.slice(index, end);
        index = end - 1;
        continue;
      }
      if (quote !== '') {
        out += char;
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        out += char;
        continue;
      }
      if (char === '[') {
        bracketDepth += 1;
        out += char;
        continue;
      }
      if (char === ']') {
        if (bracketDepth > 0) bracketDepth -= 1;
        out += char;
        continue;
      }
      if (bracketDepth === 0 && source.startsWith(':scope', index) && !/[a-zA-Z0-9_-]/.test(source[index + 6] ?? '')) {
        out += ':is(*)';
        index += 5;
        continue;
      }
      out += char;
    }
    return out;
  };
  /** Elements in Playwright's `sortInDOMOrder` order (each host's light children before its open shadow root), for multi-selector lists and `:is()`/`:where()`. */
  const deepDocOrder = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const visitDoc = (parent: QueryRoot): void => {
      for (let child = firstElChild(parent); child !== null; child = nextElSibling(child)) {
        out.push(child);
        visitDoc(child);
        const shadow = shadowOf(child);
        if (shadow !== null) visitDoc(shadow);
      }
    };
    if (scope.nodeType === 1) {
      visitDoc(scope);
      const shadow = shadowOf(scope as Element);
      if (shadow !== null) visitDoc(shadow);
    } else {
      visitDoc(scope);
    }
    return out;
  };
  /** Strips leading whitespace and CSS `/* ... *\/` comments so relative combinators such as `/* note *\/ > p` are detected. */
  const stripLeadingComments = (source: string): string => {
    let cursor = 0;
    while (cursor < source.length) {
      if (/\s/.test(source[cursor]!)) {
        cursor += 1;
        continue;
      }
      if (source[cursor] === '/' && source[cursor + 1] === '*') {
        const end = source.indexOf('*/', cursor + 2);
        cursor = end === -1 ? source.length : end + 2;
        continue;
      }
      break;
    }
    return source.slice(cursor);
  };
  /** Light-DOM-only descendants of `scope` (never enters shadow roots). */
  const shallow = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const walkLight = (parent: QueryRoot): void => {
      for (let child = firstElChild(parent); child !== null; child = nextElSibling(child)) {
        out.push(child);
        walkLight(child);
      }
    };
    walkLight(scope);
    return out;
  };
  /** Splits `text` at each top-level occurrence of `at` (outside quotes, CSS comments, brackets, and parentheses). */
  const split = (text: string, at: (index: number) => number): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (char === '\\') {
        index = cssEscapeEnd(text, index) - 1;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '/' && text[index + 1] === '*') {
        const end = text.indexOf('*/', index + 2);
        index = end === -1 ? text.length - 1 : end + 1;
        continue;
      }
      if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth += 1;
      else if (char === ')' || char === ']') depth -= 1;
      else if (depth === 0) {
        const length = at(index);
        if (length > 0) {
          parts.push(text.slice(start, index));
          start = index + length;
          index += length - 1;
        }
      }
    }
    parts.push(text.slice(start));
    return parts;
  };
  /** One complex selector as its compounds and the combinators between them (`>`, `+`, `~`, or a space for a descendant). */
  const complex = (item: string): { readonly compounds: string[]; readonly combinators: string[] } => {
    const compounds: string[] = [];
    const combinators: string[] = [];
    let depth = 0;
    let quote = '';
    let current = '';
    let between: string | undefined;
    for (let index = 0; index < item.length; index += 1) {
      const char = item[index]!;
      if (quote === '' && char === '/' && item[index + 1] === '*') {
        const end = item.indexOf('*/', index + 2);
        index = end === -1 ? item.length - 1 : end + 1;
        continue;
      }
      const combinator = quote === '' && depth === 0 && (char === '>' || char === '+' || char === '~' || /\s/.test(char));
      if (combinator) {
        if (current !== '') {
          compounds.push(current);
          current = '';
          between = ' ';
        }
        if (between !== undefined && char.trim() !== '') {
          if (between !== ' ') throw new Error(`Invalid selector ${JSON.stringify(item)}`);
          between = char;
        }
        continue;
      }
      if (current === '' && between !== undefined) {
        combinators.push(between);
        between = undefined;
      }
      if (char === '\\') {
        const end = cssEscapeEnd(item, index);
        current += item.slice(index, end);
        index = end - 1;
        continue;
      }
      current += char;
      if (quote !== '') {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth += 1;
      else if (char === ')' || char === ']') depth -= 1;
    }
    if (current !== '') compounds.push(current);
    else if (between !== undefined && between !== ' ') throw new Error(`Invalid selector ${JSON.stringify(item)}`);
    if (compounds.length === 0) throw new Error(`Invalid selector ${JSON.stringify(item)}`);
    return { compounds, combinators };
  };
  const parentOf = (element: Element): Element | null => {
    const parent = element.parentNode;
    if (parent === null) return null;
    if (parent.nodeType === 1) return parent as Element;
    return parent.nodeType === 11 ? ((parent as Partial<ShadowRoot>).host ?? null) : null;
  };
  const isVisible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    if (style.display === 'contents') {
      for (const child of rawChildNodesOf(element)) {
        if (child.nodeType === 1 && isVisible(child as Element)) return true;
        if (child.nodeType !== 3 || style.visibility !== 'visible') continue;
        const range = ownerDocOf(element).createRange();
        range.selectNode(child);
        const box = range.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return true;
      }
      return false;
    }
    if (!elCheckVisible(element)) return false;
    const box = elRect(element);
    return box.width > 0 && box.height > 0;
  };
  const normalizeText = (raw: string): string => raw.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
  const textCache = new Map<Node, string>();
  const skipForText = (el: Element): boolean => {
    const name = nodeNameOf(el);
    const head = ownerDocOf(el).head;
    return name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(el));
  };
  const textOf = (root: Node): string => {
    const cached = textCache.get(root);
    if (cached !== undefined) return cached;
    let full = '';
    if (root.nodeType === 1) {
      const el = root as Element;
      if (skipForText(el)) {
        textCache.set(root, full);
        return full;
      }
      if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        full = el.value;
        textCache.set(root, full);
        return full;
      }
    }
    for (let child = firstChildOf(root); child !== null; child = nextSiblingOf(child)) {
      if (child.nodeType === 3) full += child.nodeValue ?? '';
      else if (child.nodeType === 1) full += textOf(child);
    }
    const rootShadow = root.nodeType === 1 ? shadowOf(root as Element) : null;
    if (rootShadow !== null) full += textOf(rootShadow);
    textCache.set(root, full);
    return full;
  };
  const unquote = (raw: string): string => {
    const body = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (ch === '\\' && i + 1 < body.length) {
        const next = body[i + 1]!;
        out += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
        i += 1;
      } else {
        out += ch;
      }
    }
    return out;
  };
  const immediateTextsOf = (el: Element): string[] => {
    if (skipForText(el)) return [];
    if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
      return [el.value];
    }
    const runs: string[] = [];
    let current = '';
    const flush = (): void => {
      if (current !== '') {
        runs.push(current);
        current = '';
      }
    };
    const walkImmediate = (parent: Node): void => {
      for (let child = firstChildOf(parent); child !== null; child = nextSiblingOf(child)) {
        if (child.nodeType === 3) current += child.nodeValue ?? '';
        else if (child.nodeType === 1) flush();
      }
      flush();
    };
    walkImmediate(el);
    const elShadow = shadowOf(el);
    if (elShadow !== null) walkImmediate(elShadow);
    return runs;
  };
  const makeTextTest = (raw: string, mode: 'engine' | 'has-text' | 'text' | 'text-is' | 'text-matches'): ((el: Element) => boolean) => {
    const trimmed = raw.trim();
    if (mode === 'text-matches') {
      const args = split(trimmed, (index) => (trimmed[index] === ',' ? 1 : 0)).map((a) => a.trim());
      if (args.length < 1 || args.length > 2) throw new Error(`Invalid :text-matches(${raw})`);
      const patRaw = args[0]!;
      const pat = (patRaw.startsWith('"') && patRaw.endsWith('"')) || (patRaw.startsWith("'") && patRaw.endsWith("'")) ? unquote(patRaw) : patRaw;
      const flagsRaw = args[1] ?? '';
      const flags = (flagsRaw.startsWith('"') && flagsRaw.endsWith('"')) || (flagsRaw.startsWith("'") && flagsRaw.endsWith("'")) ? unquote(flagsRaw) : flagsRaw;
      const re = new RegExp(pat, flags);
      return (el) => {
        if (skipForText(el)) return false;
        re.lastIndex = 0;
        return re.test(textOf(el));
      };
    }
    if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
      const last = trimmed.lastIndexOf('/');
      const re = new RegExp(trimmed.slice(1, last), trimmed.slice(last + 1));
      return (el) => {
        if (skipForText(el)) return false;
        re.lastIndex = 0;
        return re.test(textOf(el));
      };
    }
    const quoted = trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")));
    const value = quoted ? unquote(trimmed) : trimmed;
    const exact = mode === 'text-is' || (mode === 'engine' && quoted);
    if (exact) {
      const needle = normalizeText(value);
      return (el) => {
        if (skipForText(el)) return false;
        const immediate = immediateTextsOf(el);
        if (needle === '' && immediate.length === 0) return true;
        return immediate.some((run) => normalizeText(run) === needle);
      };
    }
    const needle = normalizeText(value).toLowerCase();
    return (el) => !skipForText(el) && normalizeText(textOf(el)).toLowerCase().includes(needle);
  };
  const hasMatchingDescendant = (el: Element, test: (node: Element) => boolean): boolean => {
    for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
      if (test(child) || hasMatchingDescendant(child, test)) return true;
    }
    const elShadow = shadowOf(el);
    if (elShadow !== null) {
      for (let child = firstElChild(elShadow); child !== null; child = nextElSibling(child)) {
        if (test(child) || hasMatchingDescendant(child, test)) return true;
      }
    }
    return false;
  };
  type LayoutKind = 'left-of' | 'right-of' | 'above' | 'below' | 'near';
  const boxScore = (kind: LayoutKind, box1: DOMRect, box2: DOMRect, maxDistance: number | undefined): number | undefined => {
    if (kind === 'right-of') {
      const d = box1.left - box2.right;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box2.bottom - box1.bottom, 0) + Math.max(box1.top - box2.top, 0);
    }
    if (kind === 'left-of') {
      const d = box2.left - box1.right;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box2.bottom - box1.bottom, 0) + Math.max(box1.top - box2.top, 0);
    }
    if (kind === 'above') {
      const d = box2.top - box1.bottom;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box1.left - box2.left, 0) + Math.max(box2.right - box1.right, 0);
    }
    if (kind === 'below') {
      const d = box1.top - box2.bottom;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box1.left - box2.left, 0) + Math.max(box2.right - box1.right, 0);
    }
    const threshold = maxDistance ?? 50;
    let score = 0;
    if (box1.left - box2.right >= 0) score += box1.left - box2.right;
    if (box2.left - box1.right >= 0) score += box2.left - box1.right;
    if (box2.top - box1.bottom >= 0) score += box2.top - box1.bottom;
    if (box1.top - box2.bottom >= 0) score += box1.top - box2.bottom;
    return score > threshold ? undefined : score;
  };
  const layoutScore = (kind: LayoutKind, element: Element, anchors: readonly Element[], maxDistance: number | undefined): number | undefined => {
    const box = elRect(element);
    let best: number | undefined;
    for (const anchor of anchors) {
      if (anchor === element) continue;
      const score = boxScore(kind, box, elRect(anchor), maxDistance);
      if (score === undefined) continue;
      if (best === undefined || score < best) best = score;
    }
    return best;
  };
  type PwPseudo =
    | { readonly kind: 'visible' }
    | { readonly kind: 'has-text' | 'text' | 'text-is' | 'text-matches'; readonly test: (el: Element) => boolean }
    | { readonly kind: 'has' | 'not' | 'is' | 'light'; readonly arg: string }
    | { readonly kind: 'nth-match'; readonly arg: string; readonly index: number }
    | { readonly kind: LayoutKind; readonly arg: string; readonly maxDistance: number | undefined };
  const readBalancedParen = (source: string, openIndex: number): number => {
    let cursor = openIndex + 1;
    let innerDepth = 1;
    let innerQuote = '';
    while (cursor < source.length && innerDepth > 0) {
      const c = source[cursor]!;
      if (c === '\\') {
        cursor = cssEscapeEnd(source, cursor);
        continue;
      }
      if (innerQuote !== '') {
        if (c === innerQuote) innerQuote = '';
      } else if (c === '"' || c === "'") {
        innerQuote = c;
      } else if (c === '(') {
        innerDepth += 1;
      } else if (c === ')') {
        innerDepth -= 1;
      }
      cursor += 1;
    }
    return innerDepth === 0 ? cursor : -1;
  };
  const parseCompound = (compound: string): { readonly css: string; readonly pseudos: readonly PwPseudo[] } => {
    let cssText = '';
    const pseudos: PwPseudo[] = [];
    let quote = '';
    let depth = 0;
    for (let index = 0; index < compound.length; index += 1) {
      const char = compound[index]!;
      if (char === '\\') {
        const end = cssEscapeEnd(compound, index);
        cssText += compound.slice(index, end);
        index = end - 1;
        continue;
      }
      if (quote !== '') {
        cssText += char;
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        cssText += char;
        continue;
      }
      if (char === '(' || char === '[') {
        depth += 1;
        cssText += char;
        continue;
      }
      if (char === ')' || char === ']') {
        depth -= 1;
        cssText += char;
        continue;
      }
      if (depth === 0 && char === ':') {
        if (compound.startsWith(':visible', index) && !/[a-zA-Z0-9_-]/.test(compound[index + 8] ?? '')) {
          pseudos.push({ kind: 'visible' });
          index += 7;
          continue;
        }
        const fnMatch = /^:(has-text|text-is|text-matches|text|has|not|is|where|light|nth-match|left-of|right-of|above|below|near)\(/.exec(compound.slice(index));
        if (fnMatch !== null) {
          const kind = fnMatch[1] as 'has-text' | 'text' | 'text-is' | 'text-matches' | 'has' | 'not' | 'is' | 'where' | 'light' | 'nth-match' | LayoutKind;
          const end = readBalancedParen(compound, index + fnMatch[0].length - 1);
          if (end === -1) throw new Error(`Unterminated :${kind}() in selector ${JSON.stringify(compound)}`);
          const arg = compound.slice(index + fnMatch[0].length, end - 1);
          if (kind === 'has-text' || kind === 'text' || kind === 'text-is' || kind === 'text-matches') {
            pseudos.push({ kind, test: makeTextTest(arg, kind) });
            index = end - 1;
            continue;
          }
          if (kind === 'light') {
            if (arg.trim() === '') throw new Error(`Invalid :light() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind: 'light', arg });
            index = end - 1;
            continue;
          }
          if (kind === 'nth-match') {
            const commaParts = split(arg, (at) => (arg[at] === ',' ? 1 : 0));
            if (commaParts.length < 2) throw new Error(`Invalid :nth-match() selector ${JSON.stringify(compound)}`);
            const indexText = commaParts.at(-1)!.trim();
            if (!/^[1-9]\d*$/.test(indexText)) throw new Error(`Invalid :nth-match index ${JSON.stringify(indexText)}`);
            const innerSelector = commaParts.slice(0, -1).join(',').trim();
            if (innerSelector === '') throw new Error(`Invalid :nth-match() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind: 'nth-match', arg: innerSelector, index: Number(indexText) });
            index = end - 1;
            continue;
          }
          if (kind === 'left-of' || kind === 'right-of' || kind === 'above' || kind === 'below' || kind === 'near') {
            const commaParts = split(arg, (at) => (arg[at] === ',' ? 1 : 0));
            let innerSelector = arg.trim();
            let maxDistance: number | undefined;
            if (commaParts.length >= 2) {
              const maybeDist = commaParts.at(-1)!.trim();
              if (/^\d+(?:\.\d+)?$/.test(maybeDist)) {
                maxDistance = Number(maybeDist);
                innerSelector = commaParts.slice(0, -1).join(',').trim();
              }
            }
            if (innerSelector === '') throw new Error(`Invalid :${kind}() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind, arg: innerSelector, maxDistance });
            index = end - 1;
            continue;
          }
          // Always route :has/:not/:is/:where through the shadow-aware evaluator so open shadow roots are traversed.
          pseudos.push({ kind: kind === 'where' ? 'is' : kind, arg });
          index = end - 1;
          continue;
        }
      }
      cssText += char;
    }
    return { css: cssText.trim() === '' ? '*' : cssText, pseudos };
  };
  const matchesSelectorList = (
    element: Element,
    listText: string,
    scope: Element | null,
    limit: Element | null,
    allowLimit: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    const items = split(listText, (index) => (listText[index] === ',' ? 1 : 0)).map((item) => {
      const trimmedItem = stripLeadingComments(item).trim();
      if (trimmedItem === '') throw new Error(`Invalid selector ${JSON.stringify(listText)}`);
      const raw = complex(trimmedItem);
      const compounds = raw.compounds.map(parseCompound);
      for (const parsed of compounds) {
        document.createDocumentFragment().querySelector(replaceScopePseudo(parsed.css));
      }
      return { compounds, combinators: raw.combinators, scoped: hasScopePseudo(trimmedItem) };
    });
    return items.some(({ compounds, combinators, scoped }) =>
      matchesFrom(element, compounds, combinators, compounds.length - 1, scope, limit, allowLimit || scoped, queryRoot, light));
  };
  const anchorCache = new WeakMap<QueryRoot, Map<string, Element[]>>();
  const layoutAnchors = (queryRoot: QueryRoot, innerSelector: string, light: boolean): Element[] => {
    let byKey = anchorCache.get(queryRoot);
    if (byKey === undefined) {
      byKey = new Map();
      anchorCache.set(queryRoot, byKey);
    }
    const cacheKey = `${light ? 'L:' : 'D:'}${innerSelector}`;
    let cached = byKey.get(cacheKey);
    if (cached === undefined) {
      cached = css(queryRoot, innerSelector, light);
      byKey.set(cacheKey, cached);
    }
    return cached;
  };
  const nthMatchCache = new WeakMap<QueryRoot, Map<string, Element | null>>();
  const nthMatchPick = (queryRoot: QueryRoot, innerSelector: string, index: number, light: boolean): Element | null => {
    let byKey = nthMatchCache.get(queryRoot);
    if (byKey === undefined) {
      byKey = new Map();
      nthMatchCache.set(queryRoot, byKey);
    }
    const key = `${light ? 'L' : 'D'}:${index}:${innerSelector}`;
    if (byKey.has(key)) return byKey.get(key)!;
    const picked = css(queryRoot, innerSelector, light)[index - 1] ?? null;
    byKey.set(key, picked);
    return picked;
  };
  /** One compound against one element; `:scope` is the element searched from, as a scoped query reads it. */
  const matchesCompound = (
    element: Element,
    parsed: { readonly css: string; readonly pseudos: readonly PwPseudo[] },
    scope: Element | null,
    limit: Element | null,
    allowLimit: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    const { css: compound, pseudos } = parsed;
    const baseOk = hasScopePseudo(compound)
      ? element === scope && elMatches(element, replaceScopePseudo(compound))
      : elMatches(element, compound);
    if (!baseOk) return false;
    for (const pseudo of pseudos) {
      if (pseudo.kind === 'visible') {
        if (!isVisible(element)) return false;
      } else if (pseudo.kind === 'text-is') {
        // Exact `:text-is()` matches immediate text runs on the element itself, so a matching child does not suppress it.
        if (!pseudo.test(element)) return false;
      } else if (pseudo.kind === 'text' || pseudo.kind === 'text-matches') {
        if (!pseudo.test(element) || hasMatchingDescendant(element, pseudo.test)) return false;
      } else if (pseudo.kind === 'has-text') {
        if (!pseudo.test(element)) return false;
      } else if (pseudo.kind === 'has') {
        if (css(element, pseudo.arg, light).length === 0) return false;
      } else if (pseudo.kind === 'not') {
        if (matchesSelectorList(element, pseudo.arg, scope, limit, allowLimit, queryRoot, light)) return false;
      } else if (pseudo.kind === 'is') {
        if (!matchesSelectorList(element, pseudo.arg, scope, limit, allowLimit, queryRoot, light)) return false;
      } else if (pseudo.kind === 'light') {
        if (!matchesSelectorList(element, pseudo.arg, scope, limit, allowLimit, queryRoot, true)) return false;
      } else if (pseudo.kind === 'nth-match') {
        if (element !== nthMatchPick(queryRoot, pseudo.arg, pseudo.index, light)) return false;
      } else if (pseudo.kind === 'left-of' || pseudo.kind === 'right-of' || pseudo.kind === 'above' || pseudo.kind === 'below' || pseudo.kind === 'near') {
        if (layoutScore(pseudo.kind, element, layoutAnchors(queryRoot, pseudo.arg, light), pseudo.maxDistance) === undefined) return false;
      }
    }
    return true;
  };
  const matchesFrom = (
    element: Element,
    compounds: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[],
    combinators: readonly string[],
    at: number,
    scope: Element | null,
    limit: Element | null,
    allowLimit: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    if (!allowLimit && element === limit) return false;
    if (!matchesCompound(element, compounds[at]!, scope, limit, allowLimit, queryRoot, light)) return false;
    if (at === 0) return true;
    if (element === limit) return false;
    switch (combinators[at - 1]) {
      case '>': {
        const parent = light ? parentElOf(element) : parentOf(element);
        return parent !== null && matchesFrom(parent, compounds, combinators, at - 1, scope, limit, allowLimit, queryRoot, light);
      }
      case '+': {
        const previous = element.previousElementSibling;
        return previous !== null && matchesFrom(previous, compounds, combinators, at - 1, scope, limit, allowLimit, queryRoot, light);
      }
      case '~': {
        for (let previous = element.previousElementSibling; previous !== null; previous = previous.previousElementSibling) {
          if (matchesFrom(previous, compounds, combinators, at - 1, scope, limit, allowLimit, queryRoot, light)) return true;
        }
        return false;
      }
      default: {
        for (let ancestor = light ? parentElOf(element) : parentOf(element); ancestor !== null; ancestor = light ? parentElOf(ancestor) : parentOf(ancestor)) {
          if (matchesFrom(ancestor, compounds, combinators, at - 1, scope, limit, allowLimit, queryRoot, light)) return true;
          if (ancestor === limit) break;
        }
        return false;
      }
    }
  };
  const css = (scope: QueryRoot, text: string, light = false): Element[] => {
    const trimmed = text.trim();
    if (trimmed.startsWith(':nth-match(') && trimmed.endsWith(')')) {
      let depth = 0;
      let quote = '';
      let closesAtEnd = true;
      let lastComma = -1;
      for (let i = ':nth-match('.length; i < trimmed.length - 1; i += 1) {
        const c = trimmed[i]!;
        if (c === '\\') {
          i = cssEscapeEnd(trimmed, i) - 1;
          continue;
        }
        if (quote !== '') {
          if (c === quote) quote = '';
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '(' || c === '[') {
          depth += 1;
        } else if (c === ')' || c === ']') {
          depth -= 1;
          if (depth < 0) {
            closesAtEnd = false;
            break;
          }
        } else if (depth === 0 && c === ',') {
          lastComma = i;
        }
      }
      if (closesAtEnd && depth === 0 && lastComma !== -1) {
        const inner = trimmed.slice(':nth-match('.length, lastComma).trim();
        const indexText = trimmed.slice(lastComma + 1, -1).trim();
        if (!/^[1-9]\d*$/.test(indexText)) throw new Error(`Invalid :nth-match index ${JSON.stringify(indexText)}`);
        const picked = css(scope, inner, light)[Number(indexText) - 1];
        return picked === undefined ? [] : [picked];
      }
    }
    const items = split(text, (index) => (text[index] === ',' ? 1 : 0)).map((item) => {
      let trimmedItem = stripLeadingComments(item).trim();
      if (trimmedItem === '') throw new Error(`Invalid selector ${JSON.stringify(text)}`);
      if (/^[>+~]/.test(trimmedItem)) trimmedItem = `:scope ${trimmedItem}`;
      const raw = complex(trimmedItem);
      const compounds = raw.compounds.map(parseCompound);
      for (const parsed of compounds) {
        // Validate the native CSS portion through the browser's own parser.
        document.createDocumentFragment().querySelector(replaceScopePseudo(parsed.css));
      }
      const hasOuterScope = (parsedList: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[]): boolean =>
        parsedList.some((parsed) =>
          hasScopePseudo(parsed.css)
          || parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'not' || p.kind === 'light')
            && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => hasOuterScope(complex(stripLeadingComments(sub).trim()).compounds.map(parseCompound)))),
        );
      const compoundCanMatchScope = (parsed: { readonly css: string; readonly pseudos: readonly PwPseudo[] }): boolean =>
        hasScopePseudo(parsed.css)
        || parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'light')
          && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => {
            const subRaw = complex(stripLeadingComments(sub).trim());
            return subRaw.combinators.length === 0 && compoundCanMatchScope(parseCompound(subRaw.compounds[0]!));
          }));
      const reachesFollowingSibling = (
        parsedList: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[],
        combinatorsList: readonly string[],
      ): boolean => {
        for (let i = 0; i < combinatorsList.length; i += 1) {
          if ((combinatorsList[i] === '+' || combinatorsList[i] === '~') && compoundCanMatchScope(parsedList[i]!)) return true;
        }
        return parsedList.some((parsed) =>
          parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'light')
            && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => {
              const subRaw = complex(stripLeadingComments(sub).trim());
              return reachesFollowingSibling(subRaw.compounds.map(parseCompound), subRaw.combinators);
            })));
      };
      const leadingSibling = reachesFollowingSibling(compounds, raw.combinators);
      const terminal = compounds.at(-1)!;
      const terminalLight = !light && terminal.css === '*'
        && terminal.pseudos.find((p) => p.kind === 'is' || p.kind === 'light' || p.kind === 'nth-match')?.kind === 'light';
      return { compounds, combinators: raw.combinators, scoped: hasOuterScope(compounds), leadingSibling, terminalLight };
    });
    const scoped = items.some((item) => item.scoped);
    const isElementScope = scope.nodeType === 1;
    const scopeRootNode = isElementScope ? rootNodeOf(scope as Element) : scope;
    const from = isElementScope ? (scope as Element) : ((scope as Partial<Document>).documentElement ?? null);
    // Playwright climbs from `:scope` through a shadow root's host, which a closed root does not give back: nothing matches there.
    if (scoped && from !== null && rootNodeOf(from).nodeType === 11 && (rootNodeOf(from) as ShadowRoot).mode === 'closed') return [];
    const limit = isElementScope ? (scope as Element) : null;
    // Only multi-selector lists or standalone `:is()`/`:where()` (no native terminal selector) use composed document order, matching Playwright.
    const useDocOrder = !light && (items.length > 1 || items.some((item) => {
      const terminal = item.compounds.at(-1)!;
      return terminal.css === '*' && terminal.pseudos.some((p) => p.kind === 'is');
    }));
    const candidates: Element[] = [];
    if (scoped && isElementScope) candidates.push(scope as Element);
    for (const el of light ? shallow(scope) : useDocOrder ? deepDocOrder(scope) : deep(scope)) candidates.push(el);
    const siblingCandidates = new Set<Element>();
    if (isElementScope && items.some((item) => item.leadingSibling)) {
      for (let sibling = nextElSibling(scope as Element); sibling !== null; sibling = nextElSibling(sibling)) {
        candidates.push(sibling);
        siblingCandidates.add(sibling);
        for (const el of light ? shallow(sibling) : deep(sibling)) {
          candidates.push(el);
          siblingCandidates.add(el);
        }
      }
    }
    const hasPseudo = items.some((item) => item.compounds.some((c) => c.pseudos.length > 0));
    // Without a combinator, `:scope`, or Playwright/functional pseudo-classes, a selector matches an element alone.
    if (!scoped && !hasPseudo && items.every((item) => item.combinators.length === 0)) return candidates.filter((element) => elMatches(element, text));
    const matched = candidates.filter((element) => {
      const fromSibling = siblingCandidates.has(element);
      return items.some((item) => {
        if (fromSibling && !item.leadingSibling) return false;
        if (item.terminalLight && rootNodeOf(element) !== scopeRootNode) return false;
        return matchesFrom(element, item.compounds, item.combinators, item.compounds.length - 1, from, limit, item.scoped, scope, light);
      });
    });
    const layoutPseudos = items.length === 1
      ? items[0]!.compounds.at(-1)!.pseudos.filter((p): p is Extract<PwPseudo, { readonly kind: LayoutKind }> => p.kind === 'left-of' || p.kind === 'right-of' || p.kind === 'above' || p.kind === 'below' || p.kind === 'near')
      : [];
    let ordered = matched;
    if (layoutPseudos.length > 0) {
      const scoreOf = (el: Element): number => {
        let total = 0;
        for (const p of layoutPseudos) {
          total += layoutScore(p.kind, el, layoutAnchors(scope, p.arg, light), p.maxDistance) ?? Number.MAX_SAFE_INTEGER;
        }
        return total;
      };
      ordered = matched.map((el, at) => ({ el, score: scoreOf(el), at })).toSorted((a, b) => a.score - b.score || a.at - b.at).map(({ el }) => el);
    }
    return ordered;
  };
  const queryText = (scope: QueryRoot, body: string, light = false): Element[] => {
    const trimmed = body.trim();
    const exact = trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")));
    const test = makeTextTest(body, 'engine');
    const candidates: Element[] = [];
    if (scope.nodeType === 1) candidates.push(scope as Element);
    for (const el of light ? shallow(scope) : deep(scope)) candidates.push(el);
    return candidates.filter((element) => test(element) && (exact || !hasMatchingDescendant(element, test)));
  };
  const queryRole = (scope: QueryRoot, body: string): Element[] => {
    const trimmed = body.trim();
    const roleMatch = /^([a-z][a-z0-9-]*)/i.exec(trimmed);
    if (roleMatch === null) throw new Error(`Invalid role selector ${JSON.stringify(body)}`);
    const wantedRole = roleMatch[1]!.toLowerCase();
    let cursor = roleMatch[0].length;
    let nameTest: ((name: string) => boolean) | undefined;
    let descTest: ((description: string) => boolean) | undefined;
    let wantedChecked: boolean | 'mixed' | undefined;
    let wantedPressed: boolean | 'mixed' | undefined;
    let wantedSelected: boolean | undefined;
    let wantedExpanded: boolean | undefined;
    let wantedDisabled: boolean | undefined;
    let wantedLevel: number | undefined;
    let includeHidden = false;
    const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']);
    const PRESSED_ROLES = new Set(['button']);
    const SELECTED_ROLES = new Set(['gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem']);
    const EXPANDED_ROLES = new Set([
      'application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
      'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio', 'switch',
    ]);
    const LEVEL_ROLES = new Set(['heading', 'listitem', 'row', 'treeitem']);
    const requireAttrRole = (attrName: string, supported: ReadonlySet<string>): void => {
      if (!supported.has(wantedRole)) {
        const listed = [...supported].toSorted().map((r) => `"${r}"`).join(', ');
        throw new Error(`"${attrName}" attribute is only supported for roles: ${listed}`);
      }
    };
    const requireEqOp = (attrName: string, hasVal: boolean, operator: string): void => {
      if (hasVal && operator !== '=') throw new Error(`"${attrName}" does not support "${operator}" matcher`);
    };
    while (cursor < trimmed.length) {
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      if (cursor >= trimmed.length) break;
      if (trimmed[cursor] !== '[') throw new Error(`Invalid role selector ${JSON.stringify(body)}`);
      cursor += 1;
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      const attrMatch = /^([a-z][a-z-]*)/i.exec(trimmed.slice(cursor));
      if (attrMatch === null) throw new Error(`Invalid attribute in role selector ${JSON.stringify(body)}`);
      const attr = attrMatch[1]!.toLowerCase();
      cursor += attrMatch[0].length;
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      let hasValue = false;
      let op = '=';
      let rawVal = '';
      const opMatch = /^([~^$*|]?=)/.exec(trimmed.slice(cursor));
      if (opMatch !== null) {
        hasValue = true;
        op = opMatch[1]!;
        cursor += op.length;
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
        const start = cursor;
        if (trimmed[cursor] === '"' || trimmed[cursor] === "'") {
          const q = trimmed[cursor]!;
          cursor += 1;
          while (cursor < trimmed.length && trimmed[cursor] !== q) {
            if (trimmed[cursor] === '\\') cursor += 1;
            cursor += 1;
          }
          if (cursor >= trimmed.length) throw new Error(`Unterminated string in role selector ${JSON.stringify(body)}`);
          cursor += 1;
          // Allow optional whitespace before an i/s flag (`[name="Save" i]` or `[name="Save"i]`).
          const afterQuote = cursor;
          while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
          if (cursor < trimmed.length && (trimmed[cursor] === 'i' || trimmed[cursor] === 's' || trimmed[cursor] === 'I' || trimmed[cursor] === 'S')) {
            cursor += 1;
          } else {
            cursor = afterQuote;
          }
        } else if (trimmed[cursor] === '/') {
          cursor += 1;
          let inClass = false;
          while (cursor < trimmed.length && (trimmed[cursor] !== '/' || inClass)) {
            if (trimmed[cursor] === '\\') cursor += 1;
            else if (trimmed[cursor] === '[') inClass = true;
            else if (trimmed[cursor] === ']') inClass = false;
            cursor += 1;
          }
          if (cursor >= trimmed.length) throw new Error(`Unterminated regex in role selector ${JSON.stringify(body)}`);
          cursor += 1;
          while (cursor < trimmed.length && /[a-z]/i.test(trimmed[cursor]!)) cursor += 1;
        } else {
          while (cursor < trimmed.length && trimmed[cursor] !== ']' && !/\s/.test(trimmed[cursor]!)) cursor += 1;
        }
        rawVal = trimmed.slice(start, cursor).trim();
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      }
      if (trimmed[cursor] !== ']') throw new Error(`Expected "]" in role selector ${JSON.stringify(body)}`);
      cursor += 1;
      const parseBool = (val: string): boolean => {
        if (!hasValue || val === 'true') return true;
        if (val === 'false') return false;
        throw new Error(`Invalid boolean value ${JSON.stringify(val)} for [${attr}] in role selector`);
      };
      const parseTri = (val: string): boolean | 'mixed' => {
        if (val === 'mixed' || val === '"mixed"' || val === "'mixed'") return 'mixed';
        return parseBool(val);
      };
      const compileTextAttr = (): ((value: string) => boolean) => {
        if (!hasValue) throw new Error(`role selector [${attr}] requires a value`);
        if (rawVal.startsWith('/') && rawVal.lastIndexOf('/') > 0) {
          const last = rawVal.lastIndexOf('/');
          const re = new RegExp(rawVal.slice(1, last), rawVal.slice(last + 1));
          return (value) => {
            re.lastIndex = 0;
            return re.test(value);
          };
        }
        let flag = '';
        let val = rawVal;
        const flagMatch = /^((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))\s*([isIS])?$/.exec(val);
        const quoted = flagMatch !== null;
        if (flagMatch !== null) {
          val = flagMatch[1]!;
          flag = (flagMatch[2] ?? '').toLowerCase();
        }
        const text = quoted ? unquote(val) : val;
        const caseInsensitive = flag === 'i';
        const normNeedle = caseInsensitive ? normalizeText(text).toLowerCase() : normalizeText(text);
        const normVal = (value: string): string => (caseInsensitive ? normalizeText(value).toLowerCase() : normalizeText(value));
        if (op === '^=') return (value) => normVal(value).startsWith(normNeedle);
        if (op === '$=') return (value) => normVal(value).endsWith(normNeedle);
        if (op === '*=') return (value) => normVal(value).includes(normNeedle);
        if (op === '~=') return (value) => normVal(value).split(/\s+/).includes(normNeedle);
        if (op === '|=') {
          return (value) => {
            const candidate = normVal(value);
            return candidate === normNeedle || candidate.startsWith(`${normNeedle}-`);
          };
        }
        return (value) => normVal(value) === normNeedle;
      };
      switch (attr) {
        case 'name':
          nameTest = compileTextAttr();
          break;
        case 'description':
          descTest = compileTextAttr();
          break;
        case 'checked':
          requireAttrRole(attr, CHECKED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedChecked = parseTri(rawVal);
          break;
        case 'pressed':
          requireAttrRole(attr, PRESSED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedPressed = parseTri(rawVal);
          break;
        case 'selected':
          requireAttrRole(attr, SELECTED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedSelected = parseBool(rawVal);
          break;
        case 'expanded':
          requireAttrRole(attr, EXPANDED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedExpanded = parseBool(rawVal);
          break;
        case 'disabled':
          requireEqOp(attr, hasValue, op);
          wantedDisabled = parseBool(rawVal);
          break;
        case 'level': {
          requireAttrRole(attr, LEVEL_ROLES);
          if (!hasValue || op !== '=') throw new Error('"level" attribute must be compared to a number');
          const parsedLevel = Number(rawVal);
          if (!Number.isInteger(parsedLevel) || parsedLevel < 1) throw new Error(`Invalid [level=${rawVal}] in role selector`);
          wantedLevel = parsedLevel;
          break;
        }
        case 'include-hidden':
          requireEqOp(attr, hasValue, op);
          includeHidden = parseBool(rawVal);
          break;
        default:
          throw new Error(`Unsupported attribute [${attr}] in role selector`);
      }
    }
    const VALID_ARIA_ROLES = new Set([
      'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox',
      'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'directory',
      'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
      'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'menu', 'menubar',
      'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph',
      'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
      'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch',
      'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid',
      'treeitem',
    ]);
    const SECTIONING_TAGS = new Set(['article', 'aside', 'main', 'nav', 'section']);
    const SECTIONING_ROLES = new Set(['article', 'complementary', 'main', 'navigation', 'region']);
    const hasGlobalAriaOrFocus = (el: Element): boolean => {
      if (hasAttr(el, 'aria-label') || hasAttr(el, 'aria-labelledby') || hasAttr(el, 'aria-describedby') || hasAttr(el, 'title')) return true;
      const tabindex = getAttr(el, 'tabindex');
      if (tabindex !== null && tabindex.trim() !== '') return true;
      const tag = tagOf(el).toLowerCase();
      if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'summary') return !hasAttr(el, 'disabled');
      if ((tag === 'a' || tag === 'area') && hasAttr(el, 'href')) return true;
      return false;
    };
    const nativeRoleOf = (el: Element): string | null => {
      const tag = tagOf(el).toLowerCase();
      switch (tag) {
        case 'html':
          return el === ownerDocOf(el).documentElement ? 'document' : null;
        case 'button':
          return 'button';
        case 'a':
        case 'area':
          return hasAttr(el, 'href') ? 'link' : null;
        case 'input': {
          const input = el as HTMLInputElement;
          const t = (input.type || 'text').toLowerCase();
          if (input.list !== null && (t === 'text' || t === 'search' || t === 'tel' || t === 'url' || t === 'email')) return 'combobox';
          if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
          if (t === 'checkbox') return 'checkbox';
          if (t === 'radio') return 'radio';
          if (t === 'range') return 'slider';
          if (t === 'number') return 'spinbutton';
          if (t === 'search') return 'searchbox';
          if (t === 'hidden') return null;
          if (t === 'file') return 'button';
          return 'textbox';
        }
        case 'textarea':
          return 'textbox';
        case 'select':
          return hasAttr(el, 'multiple') || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
        case 'option':
          return 'option';
        case 'fieldset':
        case 'details':
        case 'optgroup':
          return 'group';
        case 'figure':
          return 'figure';
        case 'meter':
          return 'meter';
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6':
          return 'heading';
        case 'ul':
        case 'ol':
        case 'menu':
          return 'list';
        case 'li':
          return 'listitem';
        case 'img':
          if (getAttr(el, 'alt') === '' && !hasGlobalAriaOrFocus(el)) return 'presentation';
          return 'img';
        case 'svg':
          return 'img';
        case 'nav':
          return 'navigation';
        case 'main':
          return 'main';
        case 'header':
        case 'footer': {
          for (let at = parentOf(el); at !== null; at = parentOf(at)) {
            if (SECTIONING_TAGS.has(tagOf(at).toLowerCase())) return null;
            const atRole = getAttr(at, 'role');
            if (atRole !== null && atRole.trim().split(/\s+/).some((tok) => SECTIONING_ROLES.has(tok.toLowerCase()))) return null;
          }
          return tag === 'header' ? 'banner' : 'contentinfo';
        }
        case 'aside':
          return 'complementary';
        case 'form':
          return hasAttr(el, 'aria-label') || hasAttr(el, 'aria-labelledby') || (((el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements?.length ?? 0) > 0) ? 'form' : null;
        case 'section':
          return hasAttr(el, 'aria-label') || hasAttr(el, 'aria-labelledby') || (((el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements?.length ?? 0) > 0) ? 'region' : null;
        case 'article':
          return 'article';
        case 'table':
          return 'table';
        case 'thead':
        case 'tbody':
        case 'tfoot':
          return 'rowgroup';
        case 'tr':
          return 'row';
        case 'td': {
          const table = elClosest(el, 'table');
          const tableRole = table?.getAttribute('role')?.trim().split(/\s+/).find((tok) => VALID_ARIA_ROLES.has(tok.toLowerCase()))?.toLowerCase();
          return tableRole === 'grid' || tableRole === 'treegrid' ? 'gridcell' : 'cell';
        }
        case 'th': {
          const scopeAttr = getAttr(el, 'scope')?.toLowerCase();
          if (scopeAttr === 'row' || scopeAttr === 'rowgroup') return 'rowheader';
          if (scopeAttr === 'col' || scopeAttr === 'colgroup') return 'columnheader';
          const previous = el.previousElementSibling;
          const next = nextElSibling(el);
          if (previous === null && next === null) {
            const tr = parentElOf(el);
            const table = tr !== null && tagOf(tr).toLowerCase() === 'tr' ? elClosest(tr, 'table') : null;
            return table !== null && (table as HTMLTableElement).rows.length <= 1 ? null : 'columnheader';
          }
          if (previous !== null && tagOf(previous).toLowerCase() === 'th' && next !== null && tagOf(next).toLowerCase() === 'th') return 'columnheader';
          const hasDataNeighbor = [previous, next].some((cell) =>
            cell !== null && tagOf(cell).toLowerCase() === 'td' && ((textContentOf(cell) ?? '').trim() !== '' || cell.children.length > 0));
          return hasDataNeighbor ? 'rowheader' : 'columnheader';
        }
        case 'dialog':
          return 'dialog';
        case 'progress':
          return 'progressbar';
        case 'hr':
          return 'separator';
        case 'output':
          return 'status';
        case 'p':
          return 'paragraph';
        case 'strong':
          return 'strong';
        case 'em':
          return 'emphasis';
        case 'code':
          return 'code';
        case 'blockquote':
          return 'blockquote';
        case 'caption':
          return 'caption';
        case 'datalist':
          return 'listbox';
        case 'dd':
          return 'definition';
        case 'del':
        case 's':
          return 'deletion';
        case 'ins':
          return 'insertion';
        case 'mark':
          return 'mark';
        case 'math':
          return 'math';
        case 'sub':
          return 'subscript';
        case 'sup':
          return 'superscript';
        case 'dfn':
        case 'dt':
          return 'term';
        case 'time':
          return 'time';
        case 'search':
          return 'search';
        default:
          return null;
      }
    };
    const explicitRoleOf = (el: Element): string | null => {
      const roleAttr = getAttr(el, 'role');
      if (roleAttr !== null && roleAttr.trim() !== '') {
        for (const token of roleAttr.trim().split(/\s+/)) {
          const lower = token.toLowerCase();
          if (!VALID_ARIA_ROLES.has(lower)) continue;
          // Presentation conflict resolution: ignore presentation/none on focusable or globally ARIA-annotated elements.
          if ((lower === 'presentation' || lower === 'none') && hasGlobalAriaOrFocus(el)) break;
          return lower;
        }
      }
      return null;
    };
    const isPresentationalRole = (role: string | null): boolean => role === 'presentation' || role === 'none';
    const inheritsPresentation = (el: Element, nativeRole: string): boolean => {
      if (hasGlobalAriaOrFocus(el)) return false;
      if (nativeRole === 'listitem') {
        const list = parentElOf(el);
        if (list !== null && (tagOf(list) === 'UL' || tagOf(list) === 'OL' || tagOf(list) === 'MENU')) {
          return isPresentationalRole(explicitRoleOf(list));
        }
        return false;
      }
      if (tagOf(el) === 'DT' || tagOf(el) === 'DD') {
        let parent = parentElOf(el);
        if (parent !== null && tagOf(parent) === 'DIV') {
          if (isPresentationalRole(explicitRoleOf(parent))) return true;
          parent = parentElOf(parent);
        }
        return parent !== null && tagOf(parent) === 'DL' && isPresentationalRole(explicitRoleOf(parent));
      }
      if (nativeRole === 'rowgroup' || nativeRole === 'row' || nativeRole === 'cell' || nativeRole === 'gridcell' || nativeRole === 'columnheader' || nativeRole === 'rowheader') {
        const table = elClosest(el, 'table');
        return table !== null && isPresentationalRole(explicitRoleOf(table));
      }
      return false;
    };
    const implicitRoleOf = (el: Element): string | null => {
      const explicit = explicitRoleOf(el);
      if (explicit !== null) return explicit;
      const native = nativeRoleOf(el);
      if (native !== null && inheritsPresentation(el, native)) return 'presentation';
      return native;
    };
    const contentRoles = new Set([
      'button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link', 'menuitem',
      'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem',
    ]);
    const isAriaHidden = (el: Element): boolean => {
      for (let at: Element | null = el; at !== null; at = parentOf(at)) {
        if (getAttr(at, 'aria-hidden')?.toLowerCase() === 'true') return true;
      }
      if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {
        if (el.hidden) return true;
        const ownStyle = getComputedStyle(el);
        if (ownStyle.display === 'none') return true;
        const select = elClosest(el, 'select');
        if (select !== null) return isAriaHidden(select);
        return ownStyle.visibility === 'hidden' || !elCheckVisible(el);
      }
      const style = getComputedStyle(el);
      if (style.display === 'contents') {
        for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
          if (child.nodeType === 1 && !isAriaHidden(child as Element)) return false;
          if (child.nodeType === 3 && style.visibility === 'visible') {
            const range = ownerDocOf(el).createRange();
            range.selectNode(child);
            const box = range.getBoundingClientRect();
            if (box.width > 0 && box.height > 0) return false;
          }
        }
        return true;
      }
      return !elCheckVisible(el);
    };
    const pseudoContentOf = (el: Element, pseudo: '::before' | '::after'): string => {
      const raw = getComputedStyle(el, pseudo).content;
      if (!raw || raw === 'none' || raw === 'normal') return '';
      if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) return unquote(raw);
      return '';
    };
    const RANGE_ROLES = new Set(['progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter']);
    const embeddedControlValueOf = (el: Element, visited: Set<Element>, inReference: boolean, hiddenAllowed: boolean): string | null => {
      const role = implicitRoleOf(el);
      if (role === null) return null;
      if (role === 'textbox' || role === 'searchbox') {
        if (el instanceof HTMLInputElement && el.type === 'password') return '';
        return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (textContentOf(el) ?? '');
      }
      if (role === 'combobox' || role === 'listbox') {
        if (el instanceof HTMLSelectElement) {
          const selected = el.selectedOptions.length > 0 ? Array.from(el.selectedOptions) : (el.options.length > 0 ? [el.options[0]!] : []);
          return selected.map((opt) => rawAccTextOf(opt, visited, inReference, hiddenAllowed, true)).join(' ');
        }
        if (el instanceof HTMLInputElement) return el.value;
      }
      if (RANGE_ROLES.has(role)) {
        if (hasAttr(el, 'aria-valuetext')) return getAttr(el, 'aria-valuetext') ?? '';
        if (hasAttr(el, 'aria-valuenow')) return getAttr(el, 'aria-valuenow') ?? '';
        return getAttr(el, 'value') ?? '';
      }
      return null;
    };
    const labelledByTargetsOf = (el: Element): readonly Element[] => {
      const reflected = (el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements;
      if (reflected !== undefined && reflected !== null && reflected.length > 0) return Array.from(reflected);
      const labelledBy = getAttr(el, 'aria-labelledby');
      if (!labelledBy) return [];
      const root = rootNodeOf(el) as Document | ShadowRoot;
      return labelledBy
        .trim()
        .split(/\s+/)
        .map((id): Element | null => ('getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id)))
        .filter((node): node is Element => node !== null);
    };
    const rawAccTextOf = (el: Element, visited: Set<Element>, inReference = false, hiddenAllowed = false, embedded = false): string => {
      if (skipForText(el) || visited.has(el)) return '';
      visited.add(el);
      if (!inReference) {
        const refTargets = labelledByTargetsOf(el);
        if (refTargets.length > 0) {
          const refParts = refTargets
            .map((node) => rawAccTextOf(node, visited, true, isAriaHidden(node), false).trim())
            .filter(Boolean);
          if (refParts.length > 0) return refParts.join(' ');
        }
      }
      if (embedded) {
        const embeddedVal = embeddedControlValueOf(el, visited, inReference, hiddenAllowed);
        if (embeddedVal !== null) return embeddedVal;
      }
      const ariaLabel = getAttr(el, 'aria-label');
      if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel;
      const tag = tagOf(el).toLowerCase();
      if (tag === 'br') return ' ';
      if (tag === 'img' || (el instanceof HTMLInputElement && el.type === 'image')) {
        return getAttr(el, 'alt') ?? getAttr(el, 'title') ?? '';
      }
      if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
        if (el.value.trim() !== '') return el.value.trim();
        if (el.type === 'submit') return 'Submit';
        if (el.type === 'reset') return 'Reset';
        const btnTitle = getAttr(el, 'title');
        return btnTitle === null ? '' : btnTitle.trim();
      }
      if (tag === 'svg') {
        for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
          if (tagOf(child).toLowerCase() === 'title') return textContentOf(child);
        }
      }
      const parts: string[] = [];
      const before = pseudoContentOf(el, '::before');
      if (before !== '') parts.push(before);
      const childNodesOf = (node: Element): ChildNode[] => {
        if (node instanceof HTMLSlotElement) {
          const assigned = node.assignedNodes();
          if (assigned.length > 0) return assigned as ChildNode[];
        }
        const nodeShadow = shadowOf(node);
        if (nodeShadow !== null) {
          const slotted = new Set<Node>();
          for (const slot of Array.from(nodeShadow.querySelectorAll('slot'))) {
            for (const assigned of slot.assignedNodes()) slotted.add(assigned);
          }
          const own = Array.from(rawChildNodesOf(node)).filter((c) => !slotted.has(c));
          return own.concat(Array.from(rawChildNodesOf(nodeShadow)));
        }
        return Array.from(rawChildNodesOf(node));
      };
      for (const child of childNodesOf(el)) {
        if (child.nodeType === 3) {
          const v = child.nodeValue ?? '';
          if (v !== '') parts.push(v);
        } else if (child.nodeType === 1) {
          const childEl = child as Element;
          const childStyle = getComputedStyle(childEl);
          if (!hiddenAllowed) {
            if (getAttr(childEl, 'aria-hidden')?.toLowerCase() === 'true') continue;
            if (childStyle.display === 'none' || childStyle.visibility === 'hidden') continue;
          }
          // A descendant with a non-text widget/live/image role (such as a status badge or role="img") contributes only its explicit label or title.
          const childRole = implicitRoleOf(childEl);
          if (childRole === 'img' || childRole === 'status' || childRole === 'alert' || childRole === 'group' || childRole === 'log' || childRole === 'timer' || childRole === 'marquee') {
            let childLabel: string | null = null;
            if (childRole === 'img') {
              // An image names itself (labelledby outside a reference traversal, aria-label, alt, svg <title>, title); `visited` breaks labelledby cycles.
              const imgTargets = inReference ? [] : labelledByTargetsOf(childEl);
              if (imgTargets.length > 0) {
                visited.add(childEl);
                const named = imgTargets
                  .filter((node) => !visited.has(node))
                  .map((node) => normalizeText(rawAccTextOf(node, visited, true, hiddenAllowed || isAriaHidden(node), false)))
                  .filter(Boolean)
                  .join(' ');
                if (named !== '') childLabel = named;
              }
              const svgTitle = tagOf(childEl).toLowerCase() === 'svg'
                ? Array.from(childEl.children).find((c) => tagOf(c).toLowerCase() === 'title')?.textContent ?? null
                : null;
              for (const candidate of [getAttr(childEl, 'aria-label'), getAttr(childEl, 'alt'), svgTitle, getAttr(childEl, 'title')]) {
                if (childLabel !== null) break;
                if (candidate !== null && candidate.trim() !== '') childLabel = candidate;
              }
            } else {
              childLabel = getAttr(childEl, 'aria-label') ?? getAttr(childEl, 'title');
            }
            const trimmedLabel = childLabel === null ? '' : normalizeText(childLabel);
            if (trimmedLabel !== '') {
              const inline = childStyle.display === 'inline';
              if (!inline) parts.push(' ');
              parts.push(trimmedLabel);
              if (!inline) parts.push(' ');
            }
            continue;
          }
          const sub = rawAccTextOf(childEl, visited, inReference, hiddenAllowed, true);
          if (sub !== '') {
            const inline = tagOf(childEl) !== 'BR' && childStyle.display === 'inline';
            if (!inline) parts.push(' ');
            parts.push(sub);
            if (!inline) parts.push(' ');
          }
        }
      }
      const owns = getAttr(el, 'aria-owns');
      if (owns !== null && owns.trim() !== '') {
        const root = rootNodeOf(el) as Document | ShadowRoot;
        for (const id of owns.trim().split(/\s+/)) {
          const owned = 'getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id);
          if (owned === null || visited.has(owned)) continue;
          const ownedStyle = getComputedStyle(owned);
          if (!hiddenAllowed) {
            if (getAttr(owned, 'aria-hidden')?.toLowerCase() === 'true') continue;
            if (ownedStyle.display === 'none' || ownedStyle.visibility === 'hidden') continue;
          }
          const sub = rawAccTextOf(owned, visited, inReference, hiddenAllowed, true);
          if (sub !== '') {
            const inline = tagOf(owned) !== 'BR' && ownedStyle.display === 'inline';
            if (!inline) parts.push(' ');
            parts.push(sub);
            if (!inline) parts.push(' ');
          }
        }
      }
      const after = pseudoContentOf(el, '::after');
      if (after !== '') parts.push(after);
      const joined = parts.join('');
      if (joined !== '') return joined;
      const title = getAttr(el, 'title');
      return title === null ? '' : title.trim();
    };
    const accTextOf = (el: Element, inReference = false): string => normalizeText(rawAccTextOf(el, new Set(), inReference, false, false));
    const nameOf = (el: Element, role: string): string => {
      const labelledByTargets = labelledByTargetsOf(el);
      if (labelledByTargets.length > 0) {
        const visited = new Set<Element>();
        const parts = labelledByTargets
          .map((node) => normalizeText(rawAccTextOf(node, visited, true, isAriaHidden(node), false)))
          .filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
      const ariaLabel = getAttr(el, 'aria-label');
      if (ariaLabel !== null && ariaLabel.trim() !== '') return normalizeText(ariaLabel);
      if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
        if (el.value.trim() !== '') return normalizeText(el.value);
        if (el.type === 'submit') return 'Submit';
        if (el.type === 'reset') return 'Reset';
        const btnTitle = getAttr(el, 'title');
        if (btnTitle !== null && btnTitle.trim() !== '') return normalizeText(btnTitle);
      }
      const labels = (el as Element & { labels?: NodeListOf<HTMLLabelElement> | null }).labels;
      if (labels && labels.length > 0) {
        const joined = Array.from(labels).map((label) => normalizeText(rawAccTextOf(label, new Set([el]), false, isAriaHidden(label), false))).filter(Boolean).join(' ');
        if (joined !== '') return joined;
      }
      if (el instanceof HTMLInputElement && el.type === 'file') return 'Choose File';
      const tag = tagOf(el).toLowerCase();
      if (tag === 'fieldset' || tag === 'figure' || tag === 'table') {
        const namingTag = tag === 'fieldset' ? 'legend' : tag === 'figure' ? 'figcaption' : 'caption';
        for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
          if (tagOf(child).toLowerCase() === namingTag) {
            const caption = normalizeText(rawAccTextOf(child, new Set([el]), false, isAriaHidden(child), false));
            if (caption !== '') return caption;
            break;
          }
        }
      }
      const alt = getAttr(el, 'alt');
      if (alt !== null && alt.trim() !== '') return normalizeText(alt);
      if (tag === 'svg') {
        for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
          if (tagOf(child).toLowerCase() === 'title') {
            const svgTitle = normalizeText(textContentOf(child));
            if (svgTitle !== '') return svgTitle;
          }
        }
      }
      if (contentRoles.has(role)) {
        const text = accTextOf(el);
        if (text !== '') return text;
      }
      const title = getAttr(el, 'title');
      if (title !== null && title.trim() !== '') return normalizeText(title);
      if (el instanceof HTMLInputElement && el.type === 'image') return 'Submit';
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const placeholder = getAttr(el, 'placeholder');
        if (placeholder !== null && placeholder.trim() !== '') return normalizeText(placeholder);
      }
      return '';
    };
    const descriptionOf = (el: Element): string => {
      const describedBy = getAttr(el, 'aria-describedby');
      if (describedBy) {
        const root = rootNodeOf(el) as Document | ShadowRoot;
        const parts = describedBy
          .trim()
          .split(/\s+/)
          .map((id): Element | null => ('getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id)))
          .filter((node): node is Element => node !== null)
          .map((node) => accTextOf(node))
          .filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
      const ariaDesc = getAttr(el, 'aria-description');
      if (ariaDesc !== null && ariaDesc.trim() !== '') return normalizeText(ariaDesc);
      const title = getAttr(el, 'title');
      if (title !== null && title.trim() !== '') return normalizeText(title);
      return '';
    };
    const isDisabledEl = (el: Element): boolean => {
      if (hasAttr(el, 'disabled') || elMatches(el, ':disabled')) return true;
      for (let at: Element | null = el; at !== null; at = parentOf(at)) {
        const aria = getAttr(at, 'aria-disabled')?.toLowerCase();
        if (aria === 'true') return true;
        if (aria === 'false') return false;
      }
      return false;
    };
    const levelOfEl = (el: Element): number => {
      const m = /^h([1-6])$/i.exec(tagOf(el));
      if (m !== null) return Number(m[1]);
      const aria = Number(getAttr(el, 'aria-level'));
      return Number.isInteger(aria) && aria >= 1 ? aria : 0;
    };
    return deep(scope).filter((el) => {
      if (!includeHidden && isAriaHidden(el)) return false;
      const role = implicitRoleOf(el);
      if (role !== wantedRole) return false;
      if (nameTest !== undefined && !nameTest(nameOf(el, role))) return false;
      if (descTest !== undefined && !descTest(descriptionOf(el))) return false;
      if (wantedDisabled !== undefined && isDisabledEl(el) !== wantedDisabled) return false;
      if (wantedChecked !== undefined) {
        const state: boolean | 'mixed' = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
          ? (el.indeterminate ? 'mixed' : el.checked)
          : getAttr(el, 'aria-checked')?.toLowerCase() === 'mixed'
            ? 'mixed'
            : getAttr(el, 'aria-checked')?.toLowerCase() === 'true';
        if (state !== wantedChecked) return false;
      }
      if (wantedPressed !== undefined) {
        const aria = getAttr(el, 'aria-pressed')?.toLowerCase();
        const state: boolean | 'mixed' = aria === 'mixed' ? 'mixed' : aria === 'true';
        if (state !== wantedPressed) return false;
      }
      if (wantedSelected !== undefined) {
        const state = el instanceof HTMLOptionElement ? el.selected : getAttr(el, 'aria-selected')?.toLowerCase() === 'true';
        if (state !== wantedSelected) return false;
      }
      if (wantedExpanded !== undefined) {
        const state = tagOf(el).toLowerCase() === 'details'
          ? (el as HTMLDetailsElement).open
          : getAttr(el, 'aria-expanded')?.toLowerCase() === 'true'
            ? true
            : getAttr(el, 'aria-expanded')?.toLowerCase() === 'false'
              ? false
              : undefined;
        if (state !== wantedExpanded) return false;
      }
      if (wantedLevel !== undefined && levelOfEl(el) !== wantedLevel) return false;
      return true;
    });
  };
  const attribute = (name: string, value: string): string => `[${name}=${JSON.stringify(value)}]`;
  const queryPart = (scope: QueryRoot, part: string): Element[] => {
    const named = /^([a-z][a-z-]*(?::light)?)=([\s\S]*)$/.exec(part);
    const engine = named?.[1];
    const body = named?.[2] ?? part;
    switch (engine) {
      case 'css':
        return css(scope, body, false);
      case 'css:light':
        return css(scope, body, true);
      case 'xpath':
        return xpath(scope, body);
      case 'text':
        return queryText(scope, body, false);
      case 'text:light':
        return queryText(scope, body, true);
      case 'role':
        return queryRole(scope, body);
      case 'id':
      case 'data-testid':
      case 'data-test-id':
      case 'data-test':
        return css(scope, attribute(engine, body.replace(/^"(.*)"$/s, '$1')));
      case undefined:
        if (/^(["'])[\s\S]*\1$/.test(part)) return queryText(scope, part);
        return part.startsWith('//') || part.startsWith('..') || /^\(+\s*\//.test(part) ? xpath(scope, part) : css(scope, part);
      default:
        throw new Error(`"${engine}=" is not a selector engine the page can run`);
    }
  };
  const splitChain = (raw: string): string[] => {
    const out: string[] = [];
    let index = 0;
    const len = raw.length;
    while (index <= len) {
      while (index < len && /\s/.test(raw[index]!)) index += 1;
      const partStart = index;
      const prefix = /^\*?([a-z][a-z-]*(?::light)?)=/.exec(raw.slice(index));
      const engine = prefix?.[1];
      if (engine === 'text' || engine === 'text:light') {
        index += prefix![0].length;
        let bodyStart = index;
        while (bodyStart < len && /\s/.test(raw[bodyStart]!)) bodyStart += 1;
        const first = raw[bodyStart];
        if (first === '"' || first === "'") {
          index = bodyStart + 1;
          while (index < len && raw[index] !== first) {
            if (raw[index] === '\\') index += 2;
            else index += 1;
          }
          if (index < len) index += 1;
          while (index < len && !raw.startsWith('>>', index)) index += 1;
        } else if (first === '/') {
          index = bodyStart + 1;
          let inClass = false;
          while (index < len && (raw[index] !== '/' || inClass)) {
            if (raw[index] === '\\') index += 2;
            else {
              if (raw[index] === '[') inClass = true;
              else if (raw[index] === ']') inClass = false;
              index += 1;
            }
          }
          if (index < len) index += 1;
          while (index < len && !raw.startsWith('>>', index)) index += 1;
        } else {
          // Bare unquoted text= body: apostrophes and quotes are literal text, only unescaped `>>` splits.
          while (index < len) {
            if (raw[index] === '\\') {
              index += 2;
              continue;
            }
            if (raw.startsWith('>>', index)) break;
            index += 1;
          }
        }
        out.push(raw.slice(partStart, index).trim());
        if (raw.startsWith('>>', index)) {
          index += 2;
          continue;
        }
        break;
      }
      const isCss = engine === 'css' || engine === 'css:light' || (
        engine === undefined
        && !raw.startsWith('//', index)
        && !raw.startsWith('..', index)
        && !/^\(+\s*\//.test(raw.slice(index))
        && raw[index] !== '"'
        && raw[index] !== "'"
      );
      let depth = 0;
      let quote = '';
      while (index < len) {
        const ch = raw[index]!;
        if (ch === '\\') {
          index = cssEscapeEnd(raw, index);
          continue;
        }
        if (quote !== '') {
          if (ch === quote) quote = '';
          index += 1;
          continue;
        }
        // Only CSS parts support `/* ... */` comments; XPath wildcards like `//*[@id="x"]` must not open a comment.
        if (isCss && ch === '/' && raw[index + 1] === '*') {
          const end = raw.indexOf('*/', index + 2);
          index = end === -1 ? len : end + 2;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        else if (depth === 0 && raw.startsWith('>>', index)) break;
        index += 1;
      }
      out.push(raw.slice(partStart, index).trim());
      if (raw.startsWith('>>', index)) {
        index += 2;
        continue;
      }
      break;
    }
    return out;
  };
  let scopes: (QueryRoot | Element)[] = Array.isArray(roots) ? [...(roots as readonly QueryRoot[])] : [roots as QueryRoot];
  const KNOWN_ENGINES = new Set(['css', 'css:light', 'xpath', 'text', 'text:light', 'role', 'id', 'data-testid', 'data-test-id', 'data-test']);
  const parts = splitChain(selector);
  // Validate every chain part upfront so an empty prefix never hides a typo in a later engine name.
  for (const [index, written] of parts.entries()) {
    if (written === '') throw new Error(`${JSON.stringify(selector)} has an empty part`);
    const captures = /^\*[a-z][a-z-]*(?::light)?=/.test(written);
    if (captures && index < parts.length - 1) throw new Error('a selector that captures with * (*css=article >> text=Hello) is not supported: use filter({ has }) instead');
    const part = captures ? written.slice(1) : written;
    if (index > 0 && (/^nth=(-?\d+)$/.test(part) || /^visible=(true|false)$/.test(part))) continue;
    const named = /^([a-z][a-z-]*(?::light)?)=([\s\S]*)$/.exec(part);
    if (named !== null) {
      if (named[1] === 'nth') {
        throw new Error(index === 0 ? '"nth=" can only follow another selector part with >>' : `"nth=" takes an integer index, got ${JSON.stringify(named[2]!)}`);
      }
      if (named[1] === 'visible') {
        throw new Error(index === 0 ? '"visible=" can only follow another selector part with >>' : `"visible=" takes "true" or "false", got ${JSON.stringify(named[2]!)}`);
      }
      if (!KNOWN_ENGINES.has(named[1]!)) {
        throw new Error(`"${named[1]!}=" is not a selector engine the page can run`);
      }
    }
  }
  for (const [index, written] of parts.entries()) {
    // A leading `*` captures its part's matches instead of the last part's. On the last part that is what a selector answers anyway.
    const captures = /^\*[a-z][a-z-]*(?::light)?=/.test(written);
    const part = captures ? written.slice(1) : written;
    const nth = /^nth=(-?\d+)$/.exec(part);
    if (nth !== null && index > 0) {
      const at = Number(nth[1]);
      const picked = scopes.at(at);
      scopes = picked === undefined ? [] : [picked];
      continue;
    }
    const visible = /^visible=(true|false)$/.exec(part);
    if (visible !== null && index > 0) {
      const wanted = visible[1] === 'true';
      scopes = scopes.filter((scope) => scope.nodeType === 1 && isVisible(scope as Element) === wanted);
      continue;
    }
    const found = new Set<Element>();
    for (const scope of scopes) for (const element of queryPart(scope, part)) found.add(element);
    scopes = [...found];
  }
  return scopes.filter((scope): scope is Element => scope.nodeType === 1);
}

/** Evaluates an XPath expression from `root` without piercing shadow roots, matching Playwright's XPath engine. */
export function queryXPath(root: QueryRoot, expression: string): Element[] {
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawOwnerDocument = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const found = new Set<Element>();
  const evaluate = (start: Document | Element, path: string): void => {
    const doc = start instanceof Document ? start : ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(start) : start.ownerDocument) as Document);
    const result = doc.evaluate(path, start, null, XPathResult.ORDERED_NODE_ITERATOR_TYPE);
    for (let item = result.iterateNext(); item !== null; item = result.iterateNext()) if (item instanceof Element) found.add(item);
  };
  if (root instanceof ShadowRoot) {
    for (const child of root.children) {
      const path = expression.replace(/^\.?\/\//, 'descendant-or-self::').replace(/^\.?\//, 'self::');
      evaluate(child, path);
    }
  } else {
    evaluate(root, root instanceof Element && expression.startsWith('/') ? `.${expression}` : expression);
  }
  return [...found];
}
