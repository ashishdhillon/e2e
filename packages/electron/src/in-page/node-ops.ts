/**
 * The engine's page-side work on one node, run in its isolated world with
 * the node as its first argument. `devtools.ts` sends `nodeOp` as source text
 * (`toString()`), so it stays one self-contained function: no imports beyond
 * types, nothing referenced outside its body.
 */

/** A page-side check's answer: ok, or why the node cannot take the action yet. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string };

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
  /**
   * Whether the box a pointer reaches the element through is the same in
   * two animation frames in a row, as Playwright's `stable` check reads it:
   * not while it slides or resizes. That box is the element's, or for a
   * checkbox or radio with no box, the label of its own that draws it.
   */
  checkStable(): Promise<Readiness>;
  scrollIntoView(): void;
  /**
   * For a checkbox or radio with no box that a label of its own draws: the
   * viewport point at that label's centre, scrolled into view when `scroll`
   * asks, which a click reaches the control through. Null for any other node.
   */
  labelPoint(scroll: boolean): { readonly x: number; readonly y: number } | null;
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
  /** The part of the element's box its overflow-clipping ancestors and the window leave in view, in viewport CSS pixels; null when none of it is. */
  visibleBox(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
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
  /** The box an element is drawn in: its own, or for one that lays out no box of its own (`display: contents`), the box around what it holds. */
  const drawnBox = (element: Element): DOMRect => {
    if (getComputedStyle(element).display !== 'contents') return element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  /** The visible label of its own that draws a checkbox or radio with no box; null for any other element. */
  const drawingLabel = (element: Element): HTMLLabelElement | null => {
    if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return null;
    const own = element.getBoundingClientRect();
    if (own.width > 0 && own.height > 0) return null;
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return label;
    }
    return null;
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
   * The part of `box`, the element's, that its overflow-clipping ancestors and
   * the window leave in view, in viewport CSS pixels; null when none of it is.
   */
  const visiblePart = (target: Element, box: DOMRect): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    if (box.width <= 0 || box.height <= 0) return null;
    let { left, top, right, bottom } = box;
    const clip = (by: { left: number; top: number; right: number; bottom: number }, x: boolean, y: boolean): void => {
      if (x) [left, right] = [Math.max(left, by.left), Math.min(right, by.right)];
      if (y) [top, bottom] = [Math.max(top, by.top), Math.min(bottom, by.bottom)];
    };
    // A fixed box is clipped by the window alone; an absolute one by the scrollers that position it.
    let position = getComputedStyle(target).position;
    for (let parent = target.parentElement ?? (target.getRootNode() as ShadowRoot).host ?? null; parent !== null && position !== 'fixed'; parent = parent.parentElement ?? (parent.getRootNode() as ShadowRoot).host ?? null) {
      const style = getComputedStyle(parent);
      if (position !== 'absolute' || style.position !== 'static') {
        const inner = parent.getBoundingClientRect();
        const edge = { left: inner.left + parent.clientLeft, top: inner.top + parent.clientTop, right: inner.left + parent.clientLeft + parent.clientWidth, bottom: inner.top + parent.clientTop + parent.clientHeight };
        if (parent !== document.documentElement && parent !== document.body) clip(edge, style.overflowX !== 'visible', style.overflowY !== 'visible');
        position = style.position;
      }
    }
    clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, true, true);
    return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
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
    async checkStable() {
      const target = live();
      const element = drawingLabel(target) ?? target;
      const box = (): string => {
        const { x, y, width, height } = drawnBox(element);
        return `${x} ${y} ${width} ${height}`;
      };
      // A hidden document renders no frames: its animations still advance, so a frame's time stands in for one.
      const frame = (): Promise<string> =>
        new Promise((resolve) => (document.visibilityState === 'hidden' ? setTimeout(() => resolve(box()), 16) : requestAnimationFrame(() => resolve(box()))));
      const before = await frame();
      return (await frame()) === before ? { ok: true } : { ok: false, reason: 'it is not stable (it is still moving)' };
    },
    labelPoint(scroll) {
      const label = drawingLabel(live());
      if (label === null) return null;
      if (scroll) label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const box = label.getBoundingClientRect();
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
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
      const target = live();
      const box = target.getBoundingClientRect();
      const shown = visiblePart(target, box);
      if (shown === null) return { intersects: false, ratio: 0 };
      return { intersects: true, ratio: Math.min(1, (shown.width * shown.height) / (box.width * box.height)) };
    },
    visibleBox() {
      const element = live();
      return visiblePart(element, drawnBox(element));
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

/**
 * The client size along the swipe axis of the container a swipe at `at`
 * scrolls, and the part of that container's box the window shows, as the
 * web engine's `scrollExtent` reads them. Walks up from the hit element to
 * the nearest overflowing ancestor that scrolls on that axis. Skips
 * containers within 1 px of their end in `direction`, unless
 * `overscroll-behavior` stops the chain. Pierces open shadow roots to find
 * the hit element, and walks across slots and shadow hosts on the way up. A
 * closed root's host is as deep as it gets: the isolated world this runs in
 * cannot see the reader's record of closed roots. Falls back to the window's
 * size, with no box, when nothing scrolls. Sent as source text:
 * self-contained.
 */
export function scrollExtent(direction: 'up' | 'down' | 'left' | 'right', at: { readonly x: number; readonly y: number }): { extent: number; box?: { x: number; y: number; width: number; height: number } } {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  let node = document.elementFromPoint(at.x, at.y);
  while (node?.shadowRoot != null) {
    const inner = node.shadowRoot.elementFromPoint(at.x, at.y);
    if (inner === null || inner === node) break;
    node = inner;
  }

  // The root element scrolls the viewport, and `body` does too unless the root
  // sets non-`visible` overflow on either axis (CSS Overflow 3, section 3.3)
  // or either element has containment, which makes `body` scroll on its own.
  const contained = (style: CSSStyleDeclaration): boolean => style.contain !== 'none' || style.containerType.split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && !contained(rootStyle) && !contained(getComputedStyle(document.body));
  const parentOf = (element: Element): Element | null => {
    if (element.assignedSlot !== null) return element.assignedSlot;
    if (element.parentElement !== null) return element.parentElement;
    const parent = element.getRootNode();
    return parent instanceof ShadowRoot ? parent.host : null;
  };

  while (node !== null && node !== document.documentElement) {
    const clientExtent = vertical ? node.clientHeight : node.clientWidth;
    const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
    const style = getComputedStyle(node);
    const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
    if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
      // A right-to-left container's `scrollLeft` runs from 0 at its right edge to negative values, so its end is to the left.
      const offset = Math.abs(vertical ? node.scrollTop : node.scrollLeft);
      const towardEnd = (direction === 'down' || direction === 'right') !== (!vertical && style.direction === 'rtl');
      const room = towardEnd ? scrollSize - clientExtent - offset : offset;
      if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') {
        const rect = node.getBoundingClientRect();
        const x = Math.max(0, rect.left);
        const y = Math.max(0, rect.top);
        return { extent: clientExtent, box: { x, y, width: Math.min(innerWidth, rect.right) - x, height: Math.min(innerHeight, rect.bottom) - y } };
      }
    }
    node = parentOf(node);
  }
  return { extent: vertical ? innerHeight : innerWidth };
}

/**
 * Verifies that a screen swipe starting at `candidate` hits the same scroll
 * container as `anchor` and is not blocked by `touch-action` on the swipe axis.
 * When a nested scroll container, sibling sticky overlay, or `touch-action`
 * barrier sits at `candidate`, binary-searches back toward `anchor` for the
 * furthest whole-pixel point that still hits the measured container. Sent as
 * source text: self-contained.
 */
export function scrollStart(
  direction: 'up' | 'down' | 'left' | 'right',
  anchor: { readonly x: number; readonly y: number },
  candidate: { readonly x: number; readonly y: number },
): { x: number; y: number } {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  const contained = (style: CSSStyleDeclaration): boolean => style.contain !== 'none' || style.containerType.split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && !contained(rootStyle) && !contained(getComputedStyle(document.body));
  const parentOf = (element: Element): Element | null => {
    if (element.assignedSlot !== null) return element.assignedSlot;
    if (element.parentElement !== null) return element.parentElement;
    const parent = element.getRootNode();
    return parent instanceof ShadowRoot ? parent.host : null;
  };
  const hitAt = (x: number, y: number): Element | null => {
    let node = document.elementFromPoint(x, y);
    while (node?.shadowRoot != null) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (inner === null || inner === node) break;
      node = inner;
    }
    return node;
  };
  const blocksPan = (touchAction: string): boolean => {
    if (touchAction === '') return false;
    const tokens = touchAction.split(/\s+/);
    if (tokens.includes('none')) return true;
    if (tokens.includes('auto') || tokens.includes('manipulation')) return false;
    return vertical
      ? !tokens.includes('pan-y') && !tokens.includes(direction === 'down' ? 'pan-up' : 'pan-down')
      : !tokens.includes('pan-x') && !tokens.includes(direction === 'right' ? 'pan-left' : 'pan-right');
  };
  const targetAt = (x: number, y: number): { readonly container: Element | null; readonly blocked: boolean } => {
    let node = hitAt(x, y);
    let blocked = false;
    while (node !== null && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (blocksPan(style.touchAction)) blocked = true;
      const clientExtent = vertical ? node.clientHeight : node.clientWidth;
      const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
      const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
      if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
        const offset = Math.abs(vertical ? node.scrollTop : node.scrollLeft);
        const towardEnd = (direction === 'down' || direction === 'right') !== (!vertical && style.direction === 'rtl');
        const room = towardEnd ? scrollSize - clientExtent - offset : offset;
        if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') {
          return { container: node, blocked };
        }
      }
      node = parentOf(node);
    }
    if (blocksPan(rootStyle.touchAction)) blocked = true;
    return { container: null, blocked };
  };
  const expected = targetAt(anchor.x, anchor.y);
  const matches = (x: number, y: number): boolean => {
    const found = targetAt(x, y);
    return found.container === expected.container && !found.blocked;
  };
  if (matches(candidate.x, candidate.y)) return { x: candidate.x, y: candidate.y };
  let low = 0;
  let high = 1;
  let best = { x: anchor.x, y: anchor.y };
  for (let step = 0; step < 8; step += 1) {
    const mid = (low + high) / 2;
    const x = Math.round(anchor.x + (candidate.x - anchor.x) * mid);
    const y = Math.round(anchor.y + (candidate.y - anchor.y) * mid);
    if (matches(x, y)) {
      best = { x, y };
      low = mid;
    } else {
      high = mid;
    }
  }
  return best;
}

/** How many device pixels one CSS pixel covers. */
export function pixelRatio(): number {
  return devicePixelRatio;
}
