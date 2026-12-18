/**
 * The in-page semantic reader. An engine serializes it with `toString()` and
 * runs it inside the page (`read-node.ts` assembles the three page functions
 * from its source), so it must stay one self-contained function: no imports
 * beyond types, no module-scope references, every constant inside the body.
 * That is why it has a file of its own.
 */

import type { AllCandidateFilter, FrameInset, RawNodeData, RawObservation, RawObservedNode, SemanticMode, SemanticResult, TextFilterPattern } from '../read-node.ts';

/**
 * What an `all` read adds to an editing host's node when its tag's role is
 * not the textbox the tree lists it as: that role, and the name and level it
 * reads with, for an engine whose role queries answer from the read.
 */
interface AriaRead {
  ariaRead?: { role: string | null; name: string | null; rawName?: string | null; level: number | null };
}

/**
 * Serialized into the page by the engine. Must stay self-contained: no outer
 * captures beyond its two arguments.
 *
 * `mode.kind === 'node'` reads exactly one element for locator reads, in
 * the selector engine's task that found it (`read-selector.ts`,
 * `label-selector.ts`), so the element is always in its document.
 * `mode.kind === 'hidden'` answers that one element's `states.hidden` alone.
 * `mode.kind === 'tree'` walks the subtree for one agent observation and
 * returns live element handles aligned with the flattened node list.
 * `mode.kind === 'all'` walks every element under it, hidden ones too, with
 * the single-node projection, for locator resolution. The modes project
 * nodes differently; those differences are data (see `projection` below),
 * not scattered branches.
 *
 * `registry` is for an engine that holds no element handles and addresses a
 * node by its id: it names the `Symbol.for` key of a registry on the page's
 * global. The read then returns no elements: it keeps each one in that
 * registry, where the engine's node operations resolve ids, and an iframe
 * node carries its `contentWindow`, where its document's viewport sits, and
 * a selector that reaches it through shadow roots.
 */
export const readSemanticsFunction = <Mode extends SemanticMode, Registry extends string | undefined = undefined>(
  element: Element,
  options: {
    testIdAttribute: string;
    secureFieldSelector: string;
    mode: Mode;
    registry?: Registry;
    /** Elements an `all` read lists though the walk does not read them, set by a caller already in the page: the ones a selector matched. */
    keep?: ReadonlySet<Element>;
  },
): SemanticResult<Mode, Registry> => {
  // A named form control can shadow a method or property on its `<form>`.
  const hasAttribute = Element.prototype.hasAttribute;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawGetClientRects = Element.prototype.getClientRects;
  const rawClosest = Element.prototype.closest;
  const rawShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawAssignedSlot = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot')?.get;
  const rawFirstElementChild = Object.getOwnPropertyDescriptor(Element.prototype, 'firstElementChild')?.get;
  const rawNextElementSibling = Object.getOwnPropertyDescriptor(Element.prototype, 'nextElementSibling')?.get;
  const rawAttributes = Object.getOwnPropertyDescriptor(Element.prototype, 'attributes')?.get;
  const rawCurrentCSSZoom = Object.getOwnPropertyDescriptor(Element.prototype, 'currentCSSZoom')?.get;
  // Native getters bypass HTMLFormElement named-property shadowing (`<form><input name="tagName|matches">`).
  const rawTagName = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
  const rawLocalName = Object.getOwnPropertyDescriptor(Element.prototype, 'localName')?.get;
  const rawNamespaceURI = Object.getOwnPropertyDescriptor(Element.prototype, 'namespaceURI')?.get;
  // Walk to Node.prototype through Element.prototype so pages that delete `window.Node` still resolve the native getter.
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawNodeName = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeName')?.get : undefined;
  const rawParentElement = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'parentElement')?.get : undefined;
  const rawFirstChild = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'firstChild')?.get : undefined;
  const rawNextSibling = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nextSibling')?.get : undefined;
  const rawChildNodes = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'childNodes')?.get : undefined;
  const rawTextContent = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'textContent')?.get : undefined;
  const rawOwnerDocument = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const rawGetRootNode = nodeProto !== null && typeof nodeProto === 'object'
    ? (Object.getOwnPropertyDescriptor(nodeProto, 'getRootNode')?.value as ((this: Node) => Node) | undefined)
    : undefined;
  const rawMatches = Element.prototype.matches;
  const rawGetScreenCTM = typeof SVGGraphicsElement === 'function' ? SVGGraphicsElement.prototype.getScreenCTM : undefined;
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName);
  const localOf = (el: Element): string => (rawLocalName !== undefined ? rawLocalName.call(el) : el.localName);
  const namespaceOf = (el: Element): string | null => (rawNamespaceURI !== undefined ? rawNamespaceURI.call(el) : el.namespaceURI);
  const nodeNameOf = (node: Node): string => (rawNodeName !== undefined ? rawNodeName.call(node) : node.nodeName);
  const parentElOf = (node: Node): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(node) : node.parentElement);
  const assignedSlotOf = (el: Element): HTMLSlotElement | null => (rawAssignedSlot !== undefined ? rawAssignedSlot.call(el) : el.assignedSlot);
  const firstElChild = (el: Element): Element | null => (rawFirstElementChild !== undefined ? rawFirstElementChild.call(el) : el.firstElementChild);
  const nextElSibling = (el: Element): Element | null => (rawNextElementSibling !== undefined ? rawNextElementSibling.call(el) : el.nextElementSibling);
  const firstChildOf = (node: Node): ChildNode | null => (rawFirstChild !== undefined ? rawFirstChild.call(node) : node.firstChild);
  const nextSiblingOf = (node: Node): ChildNode | null => (rawNextSibling !== undefined ? rawNextSibling.call(node) : node.nextSibling);
  const childNodesOf = (node: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(node) : node.childNodes);
  const attributesOf = (el: Element): NamedNodeMap => (rawAttributes !== undefined ? rawAttributes.call(el) : el.attributes);
  const clientRectsOf = (el: Element): DOMRectList => rawGetClientRects.call(el);
  const cssZoomOf = (el: Element): number => {
    const value: unknown = rawCurrentCSSZoom !== undefined
      ? rawCurrentCSSZoom.call(el)
      : (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
  };
  const elClosest = (el: Element, selector: string): Element | null => rawClosest.call(el, selector);
  const textContentOf = (node: Node): string => (rawTextContent !== undefined ? (rawTextContent.call(node) as string | null) : node.textContent) ?? '';
  const ownerDocOf = (node: Node): Document => ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(node) : node.ownerDocument) as Document);
  const openShadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot);
  const getAttr = (el: Element, name: string): string | null => rawGetAttribute.call(el, name);
  const rootNodeOf = (node: Node): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(node) : node.getRootNode());
  const elMatches = (el: Element, selector: string): boolean => rawMatches.call(el, selector);
  const SKIP_TAGS = [
    'script',
    'style',
    'noscript',
    'template',
    'head',
    'meta',
    'link',
    'title',
    'base',
    'param',
    'source',
    'track',
    'col',
    'colgroup',
    'frame',
    'frameset',
    'object',
    'embed',
    // Next.js App Router's route announcer echoes the title on a hydration
    // schedule of its own, which an observation must not read as an alert.
    'next-route-announcer',
  ];
  const OPAQUE_TAGS = ['svg', 'math', 'canvas', 'video', 'audio'];
  /**
   * Tags a `contenteditable` never makes an editing host. A drawn or embedded
   * surface and a void element hold no DOM text to edit; a native control (a
   * link, a button, a form field) has a role and a value of its own, so a fill
   * reaches it as what it is. Chromium reports `isContentEditable` on all of
   * them regardless.
   */
  const NON_HOST_TAGS = [...OPAQUE_TAGS, 'iframe', 'img', 'hr', 'br', 'wbr', 'area', 'a', 'button', 'input', 'textarea', 'select'];
  /** Options listed under one select; a country picker's tail is not worth the tokens. */
  const MAX_SELECT_OPTIONS = 60;
  /** Input types whose accessible name falls back to the placeholder (HTML-AAM 4.1.1). */
  const PLACEHOLDER_NAMED_INPUT_TYPES = ['text', 'password', 'number', 'search', 'tel', 'email', 'url'];

  /**
   * How the active mode projects one node, expressed as data so `describe`
   * stays branch-free. Tree mode is the model-bound projection: bounded line
   * text (`lineTextOf`), a bounded attribute projection, hrefs reduced to
   * origin+path, the root document named by its title, and no value on a
   * checkbox or radio, whose value attribute is an app token its checked
   * state already says more than. Node mode is the full locator-read surface,
   * and the only one that reports `empty`, which only `toBeEmpty` reads.
   */
  const projection: {
    attributes: readonly string[] | null;
    textLimit: number | null;
    nameLimit: number | null;
    redactHref: boolean;
    lineText: boolean;
    documentRoot: boolean;
    checkableValue: boolean;
    emptyState: boolean;
    /** Whether a range widget reports its value. A locator read does; the tree keeps what the model and the recordings read. */
    rangeValue: boolean;
  } =
    options.mode.kind === 'tree'
      ? {
          attributes: ['type', 'autocomplete', 'href', 'role', 'placeholder'],
          textLimit: options.mode.textLimit,
          nameLimit: options.mode.nameLimit,
          redactHref: true,
          lineText: true,
          documentRoot: true,
          checkableValue: false,
          emptyState: false,
          rangeValue: false,
        }
      : {
          attributes: null,
          textLimit: null,
          nameLimit: null,
          redactHref: false,
          lineText: false,
          documentRoot: false,
          checkableValue: true,
          emptyState: true,
          rangeValue: true,
        };

  /**
   * Per-element memo for the facts several passes need. A tree walk asks for
   * an element's role, name, and direct text from `isInteresting`, `describe`,
   * and the empty-box test; each is a pure function of the element for the
   * duration of one read, and `innerText` in particular forces layout.
   */
  const memoized = <T,>(compute: (el: Element) => T): ((el: Element) => T) => {
    const cache = new Map<Element, T>();
    return (el) => {
      if (cache.has(el)) return cache.get(el) as T;
      const value = compute(el);
      cache.set(el, value);
      return value;
    };
  };

  /** Concrete WAI-ARIA roles, excluding abstract roles that cannot label an element. */
  const ARIA_ROLES = [
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption',
    'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition',
    'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form',
    'generic', 'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link',
    'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math',
    'meter', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none',
    'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region',
    'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'separator', 'slider',
    'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table',
    'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip',
    'tree', 'treegrid', 'treeitem',
  ];
  /**
   * An ARIA boolean state, whose value browsers read without case sensitivity.
   * Null when the attribute is absent; any value other than `true` reads as
   * false, as it did before.
   */
  const ariaBoolean = (el: Element, attribute: string): boolean | null => {
    const value = getAttr(el, attribute);
    return value === null ? null : value.toLowerCase() === 'true';
  };

  /** The roles Playwright's role selector reads `aria-checked` on (`kAriaCheckedRoles`). */
  const ARIA_CHECKED_ROLES = ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem'];

  /**
   * Whether the element's `checked` or `pressed` state is mixed, as
   * Playwright's role selector reads it: an indeterminate checkbox or radio
   * whose effective role takes `checked`, `aria-checked="mixed"` on a role
   * that takes it, or `aria-pressed="mixed"` on a button.
   */
  const isMixed = (el: Element, role: string | null): boolean => {
    if (role === 'button') return (getAttr(el, 'aria-pressed') ?? '').toLowerCase() === 'mixed';
    if (role === null || ARIA_CHECKED_ROLES.indexOf(role) === -1) return false;
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return el.indeterminate;
    return (getAttr(el, 'aria-checked') ?? '').toLowerCase() === 'mixed';
  };

  /** ARIA uses the first recognized token, then native semantics if none is recognized. */
  const explicitRole = memoized((el: Element): string | null => {
    for (const token of (getAttr(el, 'role') ?? '').split(/[ \t\n\f\r]+/)) {
      const role = token.toLowerCase();
      if (ARIA_ROLES.indexOf(role) !== -1) return role;
    }
    return null;
  });

  /** Reflected `ariaLabelledByElements` targets when non-empty; null otherwise. */
  const labelledByElementsOf = (el: Element): readonly Element[] | null => {
    const reflected = (el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements;
    return reflected !== undefined && reflected !== null && reflected.length > 0 ? Array.from(reflected) : null;
  };

  /**
   * True when an element carries a name of its own (HTML-AAM: `aria-label`,
   * `aria-labelledby` / `ariaLabelledByElements`, or `title`). A `<form>` or
   * `<section>` is a landmark only when named; unnamed, it is a plain container.
   */
  const hasOwnName = (el: Element): boolean =>
    labelledByElementsOf(el) !== null
    || ['aria-label', 'aria-labelledby', 'title'].some((attribute) => (getAttr(el, attribute) ?? '').trim() !== '');

  const SECTIONING_SCOPE = [
    'article', 'aside', 'main', 'nav', 'section',
    ...['article', 'complementary', 'main', 'navigation', 'region'].map((role) => `[role~="${role}" i]`),
  ].join(', ');

  /**
   * True when a `<header>` or `<footer>` is the page's, not an article's or a
   * section's: only then is it the `banner` or `contentinfo` landmark.
   * HTML-AAM scopes it to sectioning content and to the ARIA roles that stand
   * for it, so a `<div role="article">` scopes it like an `<article>`.
   */
  const isPageLevel = (el: Element): boolean => {
    for (let candidate: Element | null = el; candidate !== null;) {
      if (elClosest(candidate, SECTIONING_SCOPE) !== null) return false;
      const root = rootNodeOf(candidate);
      candidate = root instanceof ShadowRoot ? root.host : null;
    }
    return true;
  };

  /**
   * The root of a contenteditable region: editable itself, under a parent that
   * is not. A rich-text editor (ProseMirror, TipTap, Lexical, Slate) renders
   * its document as such a host with block children; the host is the control
   * a person types into and the blocks are its content, so only the host is a
   * textbox, whatever its tag: an `<article contenteditable>` is the editor,
   * not an article. A canvas made editable to collect keystrokes is a drawn
   * field the keyboard reaches, not a textbox; see `NON_HOST_TAGS`.
   */
  const isEditingHost = (el: Element): boolean =>
    el instanceof HTMLElement &&
    el.isContentEditable &&
    NON_HOST_TAGS.indexOf(tagOf(el).toLowerCase()) === -1 &&
    !((parentElOf(el)?.isContentEditable) === true);

  const NAME_PROHIBITED_ROLES = [
    'caption', 'code', 'deletion', 'emphasis', 'generic', 'insertion', 'paragraph', 'presentation', 'strong',
    'subscript', 'superscript',
  ];
  /** Global ARIA attributes, each with the roles it does not count on, as Playwright lists them. */
  const GLOBAL_ARIA_ATTRIBUTES: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['aria-atomic', []],
    ['aria-busy', []],
    ['aria-controls', []],
    ['aria-current', []],
    ['aria-describedby', []],
    ['aria-details', []],
    ['aria-dropeffect', []],
    ['aria-flowto', []],
    ['aria-grabbed', []],
    ['aria-hidden', []],
    ['aria-keyshortcuts', []],
    ['aria-label', NAME_PROHIBITED_ROLES],
    ['aria-labelledby', NAME_PROHIBITED_ROLES],
    ['aria-live', []],
    ['aria-owns', []],
    ['aria-relevant', []],
    ['aria-roledescription', ['generic']],
  ];

  /** Playwright's implicit role for the tags whose role some global ARIA attributes do not count on. */
  const NAME_PROHIBITED_TAG_ROLES: Readonly<Record<string, string>> = {
    caption: 'caption', code: 'code', del: 'deletion', em: 'emphasis', ins: 'insertion', p: 'paragraph',
    s: 'deletion', strong: 'strong', sub: 'subscript', sup: 'superscript',
  };

  /** True when the element carries a global ARIA attribute that counts on `role`. */
  const hasGlobalAriaAttribute = (el: Element, role: string | null): boolean =>
    GLOBAL_ARIA_ATTRIBUTES.some(([name, prohibited]) =>
      (role === null || prohibited.indexOf(role) === -1) && hasAttribute.call(el, name));

  /** True when `tabindex` parses as a number, as Playwright reads it. */
  const hasTabIndex = (el: Element): boolean => !Number.isNaN(Number(String(getAttr(el, 'tabindex'))));

  /** Whether a person can focus the element, as Playwright decides presentational-role conflicts. */
  const isFocusable = (el: Element): boolean => {
    const tag = tagOf(el).toLowerCase();
    if (['button', 'input', 'select', 'textarea', 'option', 'optgroup'].indexOf(tag) !== -1 && elMatches(el, ':disabled')) {
      return false;
    }
    if (hasTabIndex(el) || ['button', 'details', 'select', 'textarea'].indexOf(tag) !== -1) return true;
    if (tag === 'a' || tag === 'area') return hasAttribute.call(el, 'href');
    return tag === 'input' && !(el as HTMLInputElement).hidden;
  };

  /**
   * WAI-ARIA presentational-role conflict resolution: `presentation` or
   * `none` is ignored on a focusable element or one with a global ARIA
   * attribute, and the tag's role stands.
   */
  const hasPresentationConflict = (el: Element, role: string | null): boolean => isFocusable(el) || hasGlobalAriaAttribute(el, role);

  /**
   * The parent tags a required child inherits a presentational role from, as
   * Playwright's `getByRole` reads it.
   */
  const PRESENTATION_INHERITANCE_PARENTS: ReadonlyMap<string, readonly string[]> = new Map([
    ['dd', ['dl', 'div']],
    ['div', ['dl']],
    ['dt', ['dl', 'div']],
    ['li', ['ol', 'ul']],
    ['thead', ['table']],
    ['tbody', ['table']],
    ['tfoot', ['table']],
    ['tr', ['thead', 'tbody', 'tfoot', 'table']],
    ['td', ['tr']],
    ['th', ['tr']],
  ]);

  /**
   * WAI-ARIA presentational role inheritance: a row, cell, or list item has
   * no role of its own once its table or list is `presentation` or `none`.
   */
  const inheritedPresentationRole = (el: Element): string | null => {
    for (let current = el; ; ) {
      const parent = parentElOf(current);
      const parents = PRESENTATION_INHERITANCE_PARENTS.get(tagOf(current).toLowerCase());
      if (parent === null || parents === undefined || parents.indexOf(tagOf(parent).toLowerCase()) === -1) return null;
      const role = explicitRole(parent);
      if ((role === 'presentation' || role === 'none') && !hasPresentationConflict(parent, role)) return role;
      current = parent;
    }
  };

  const tagRole = (el: Element): string | null => {
    const tag = tagOf(el).toLowerCase();
    const type = (getAttr(el, 'type') ?? '').toLowerCase();
    switch (tag) {
      case 'a':
        return hasAttribute.call(el, 'href') ? 'link' : null;
      case 'button':
        return 'button';
      // HTML-AAM: a select that shows several rows is a listbox; only a
      // one-row drop-down is a combobox.
      case 'select':
        return hasAttribute.call(el, 'multiple') || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'img':
        return getAttr(el, 'alt') === '' && !getAttr(el, 'title') && !hasGlobalAriaAttribute(el, null) && !hasTabIndex(el)
          ? 'presentation'
          : 'image';
      // An inline icon is a picture whether or not anything names it, as
      // Playwright reads it; Chrome ignores an unnamed one.
      case 'svg':
        return 'image';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'header':
        return isPageLevel(el) ? 'banner' : null;
      case 'footer':
        return isPageLevel(el) ? 'contentinfo' : null;
      case 'section':
        return hasOwnName(el) ? 'region' : null;
      case 'form':
        return hasOwnName(el) ? 'form' : null;
      case 'article':
        return 'article';
      case 'figure':
        return 'figure';
      case 'hr':
        return 'separator';
      case 'progress':
        return 'progressbar';
      case 'meter':
        return 'meter';
      // HTML-AAM: `<menu>` is a list; only `role="menu"` is a menu.
      case 'menu':
        return 'list';
      case 'fieldset':
      case 'details':
      case 'optgroup':
      case 'address':
        return 'group';
      case 'option':
        return 'option';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'li':
        return 'listitem';
      case 'ul':
      case 'ol':
        return 'list';
      case 'table':
        return 'table';
      // Rows and cells carry the structure a table's controls belong to: a
      // "Delete" button means one thing per row, and only the row says which.
      case 'thead':
      case 'tbody':
      case 'tfoot':
        return 'rowgroup';
      case 'tr':
        return 'row';
      // A grid's cells are the interactive kind, as Playwright reads them.
      case 'td': {
        const table = elClosest(el, 'table');
        const tableRole = table === null ? null : explicitRole(table);
        return tableRole === 'grid' || tableRole === 'treegrid' ? 'gridcell' : 'cell';
      }
      case 'th': {
        const scope = (getAttr(el, 'scope') ?? '').toLowerCase();
        if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
        if (scope === 'col' || scope === 'colgroup') return 'columnheader';
        const previous = el.previousElementSibling;
        const next = el.nextElementSibling;
        if (previous === null && next === null) {
          const row = parentElOf(el);
          const table = row !== null && tagOf(row).toLowerCase() === 'tr' ? elClosest(row, 'table') : null;
          return table !== null && (table as HTMLTableElement).rows.length <= 1 ? null : 'columnheader';
        }
        if (previous !== null && tagOf(previous).toLowerCase() === 'th' && next !== null && tagOf(next).toLowerCase() === 'th') return 'columnheader';
        const hasDataNeighbor = [previous, next].some((cell) =>
          cell !== null && tagOf(cell).toLowerCase() === 'td' && (textContentOf(cell).trim() !== '' || cell.children.length > 0));
        return hasDataNeighbor ? 'rowheader' : 'columnheader';
      }
      case 'dialog':
        return 'dialog';
      case 'output':
        return 'status';
      case 'input':
        // HTML-AAM: a text field with suggestions from a datalist is a combobox.
        // `list` resolves the attribute to a datalist element, null for anything else.
        // The `type` property, not the attribute: a type the browser does not know is `text`.
        if ((el as HTMLInputElement).list !== null && ['text', 'search', 'tel', 'url', 'email'].indexOf((el as HTMLInputElement).type) !== -1) return 'combobox';
        switch (type) {
          case 'button':
          case 'submit':
          case 'reset':
          case 'image':
          // A file input is its picker button, as Chrome and Playwright read it.
          case 'file':
            return 'button';
          case 'checkbox':
            return 'checkbox';
          case 'radio':
            return 'radio';
          case 'range':
            return 'slider';
          case 'number':
            return 'spinbutton';
          case 'search':
            return 'searchbox';
          case 'hidden':
            return null;
          default:
            return 'textbox';
        }
      default:
        return null;
    }
  };

  /**
   * Full HTML-AAM implicit role mapping for role queries, including text and
   * structural roles omitted from `tagRole` to keep observation trees compact.
   */
  const ariaTagRole = (el: Element): string | null => {
    const tag = tagOf(el).toLowerCase();
    switch (tag) {
      case 'html':
        return el === ownerDocOf(el).documentElement ? 'document' : null;
      case 'address':
        return null;
      case 'area':
        return hasAttribute.call(el, 'href') ? 'link' : null;
      case 'blockquote':
        return 'blockquote';
      case 'caption':
        return 'caption';
      case 'code':
        return 'code';
      case 'datalist':
        return 'listbox';
      case 'dd':
        return 'definition';
      case 'del':
      case 's':
        return 'deletion';
      case 'dfn':
      case 'dt':
        return 'term';
      case 'em':
        return 'emphasis';
      case 'ins':
        return 'insertion';
      case 'mark':
        return 'mark';
      case 'math':
        return 'math';
      case 'p':
        return 'paragraph';
      case 'search':
        return 'search';
      case 'strong':
        return 'strong';
      case 'sub':
        return 'subscript';
      case 'sup':
        return 'superscript';
      case 'time':
        return 'time';
      default:
        return tagRole(el);
    }
  };

  const computeRole = (el: Element, editorHostIsTextbox: boolean): string | null => {
    const explicit = explicitRole(el);
    const tag = tagOf(el).toLowerCase();
    if (
      explicit !== null &&
      !((explicit === 'presentation' || explicit === 'none') && hasPresentationConflict(el, NAME_PROHIBITED_TAG_ROLES[tag] ?? null))
    ) {
      // The vocabulary spells ARIA's `img` as `image`.
      return explicit === 'img' ? 'image' : explicit;
    }
    // Ahead of the tag: an editor's host is the control, whatever landmark or
    // structure its tag would otherwise be.
    if (editorHostIsTextbox && isEditingHost(el)) return 'textbox';
    const role = editorHostIsTextbox ? tagRole(el) : ariaTagRole(el);
    return role === null ? null : inheritedPresentationRole(el) ?? role;
  };

  const implicitRole = memoized((el: Element): string | null => computeRole(el, true));
  /**
   * The ARIA role Playwright's `getAriaRole` reads: the tag's role, without the
   * editor-host textbox. A plain `<div contenteditable>` has none.
   */
  const ariaRoleOf = memoized((el: Element): string | null => computeRole(el, false));

  /** Elements whose text is never page text: their content is a script, a style sheet, or markup not in the page. */
  const UNPAINTED_TEXT_TAGS = ['script', 'style', 'noscript', 'template'];

  /** An element's text content without the text of the elements in `UNPAINTED_TEXT_TAGS`. */
  const paintableTextOf = (el: Element): string => {
    let text = '';
    const walk = (node: Node): void => {
      for (let child = firstChildOf(node); child !== null; child = nextSiblingOf(child)) {
        if (child.nodeType === 3 || child.nodeType === 4) text += (child as CharacterData).data;
        else if (child.nodeType === 1 && UNPAINTED_TEXT_TAGS.indexOf(localOf(child as Element)) === -1) walk(child);
      }
    };
    walk(el);
    return text;
  };

  /** Rendered text as a person sees it: innerText, aria-hidden glyphs included. */
  const textOf = (el: Element): string => {
    if (el instanceof HTMLElement) return el.innerText;
    return textContentOf(el);
  };

  /**
   * State of one accname walk. `inReference` is set inside an aria-labelledby
   * traversal, where a nested reference is not followed (accname 2B);
   * `hiddenAllowed` when that traversal began at a hidden target, whose whole
   * subtree then counts (2A); `visited` holds every element already read, so a
   * descendant that references its ancestor, or two that reference each other,
   * contribute once. `accessible` is set for an accessible name, which reads
   * CSS generated content (`::before`, `::after`) and an embedded control's
   * value as accname does, and unset for label text, which Playwright's
   * `getByLabel` reads without either. `fromContent` is set while reading
   * the content of an element accname names from content, where a
   * descendant adds its own content only when its role allows it
   * (`addsContentToName`).
   */
  interface NameWalk {
    readonly inReference: boolean;
    readonly hiddenAllowed: boolean;
    readonly visited: Set<Element>;
    readonly accessible: boolean;
    readonly fromContent: boolean;
  }

  /** Computed style of any element, SVG included, or undefined in a document with no view, memoized for the duration of this read. */
  const styleOf = memoized((el: Element): CSSStyleDeclaration | undefined =>
    ownerDocOf(el).defaultView?.getComputedStyle(el));

  /** Bounding client rect of any element, memoized for the duration of this read. */
  const rectOf = memoized((el: Element): DOMRect => rawGetBoundingClientRect.call(el));

  /** `display` values on which `content-visibility: hidden` skips nothing (checked against `checkVisibility()` in Chromium). */
  const BOXES_THAT_SKIP_NOTHING = new Set(['contents', 'inline', 'inline list-item', 'table', 'inline-table', 'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'ruby', 'ruby-text']);

  /**
   * Whether an element with this style renders nothing under it. In SVG only
   * an outermost `<svg>`, one whose parent is not SVG or is a
   * `<foreignObject>`, has a box for `content-visibility` to act on, and as a
   * replaced element it skips whatever its `display`. An HTML `<button>` or
   * `<fieldset>` also makes a box of its own short of `display: contents`.
   */
  const skipsContents = (el: Element, style: CSSStyleDeclaration | undefined): boolean => {
    if (style?.getPropertyValue('content-visibility') !== 'hidden') return false;
    const svg = 'http://www.w3.org/2000/svg';
    if (el.namespaceURI === svg) {
      const parent = parentElOf(el);
      return localOf(el) === 'svg' && (parent === null || parent.namespaceURI !== svg || localOf(parent) === 'foreignObject');
    }
    if (!BOXES_THAT_SKIP_NOTHING.has(style.display)) return true;
    return (localOf(el) === 'button' || localOf(el) === 'fieldset') && el.namespaceURI === 'http://www.w3.org/1999/xhtml' && style.display !== 'contents';
  };

  /** A walk from the top, with the elements that may not contribute again already visited. */
  const nameWalk = (visited: readonly Element[], accessible: boolean, fromContent = false, hiddenAllowed = false): NameWalk => ({
    inReference: false,
    hiddenAllowed,
    visited: new Set(visited),
    accessible,
    fromContent,
  });

  /**
   * Private-use code points: icon-font glyphs (Font Awesome's `\f090`) that
   * render as a picture and read as nothing a person could type. Each one
   * becomes a space once a name is computed, so `<button><i class="fa
   * fa-sign-in"></i> Login</button>` is the button "Login" and the role
   * locator, which tolerates them where a name has a space or begins or
   * ends, finds it by that.
   */
  const ICON_GLYPHS = /\p{Co}/gu;

  /** A computed name or label as the tree reports it: each icon glyph a space, whitespace collapsed. */
  const withoutGlyphs = (name: string): string => {
    const spaced = name.replace(ICON_GLYPHS, ' ');
    return spaced === name ? name : spaced.replace(/\s+/g, ' ').trim();
  };

  /**
   * An element's name as the tree reports it. A name of icon glyphs alone
   * (`<button title="Delete"><i class="fa fa-trash"></i></button>`, which the
   * browser names by the glyph) falls back to the element's `title`, the
   * word a person hovering it reads, else to no name.
   */
  const reportedName = (el: Element, name: string | null): string | null => {
    if (name === null) return null;
    const shown = withoutGlyphs(name);
    if (shown !== '' || shown === name) return shown;
    const title = (getAttr(el, 'title') ?? '').trim();
    return title === '' ? null : title;
  };

  /**
   * The text a `content` value contributes, as Playwright's role selector
   * reads it: its strings and `attr()` values, or only the alternative text
   * after a `/`. Contributing anything else (an image, a counter, a quote)
   * makes it contribute nothing.
   */
  const contentTextOf = (el: Element, value: string): string | null => {
    const tokens: string[] = [];
    const token = /\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-\w]+\((?:[^()"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\)|\/|[-\w]+)/gy;
    let match: RegExpExecArray | null;
    let end = 0;
    while ((match = token.exec(value)) !== null) {
      tokens.push(match[1]!);
      end = token.lastIndex;
    }
    if (value.slice(end).trim() !== '') return null;
    let text = '';
    for (const part of tokens.slice(tokens.lastIndexOf('/') + 1)) {
      const attribute = /^attr\(\s*([-\w]+)\s*\)$/.exec(part);
      if (attribute !== null) text += getAttr(el, attribute[1]!) ?? '';
      else if (part.startsWith('"') || part.startsWith("'")) {
        text += part.slice(1, -1).replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_all, hex: string | undefined, char: string | undefined) =>
          hex === undefined ? char! : String.fromCodePoint(Number.parseInt(hex, 16)));
      } else return null;
    }
    return text;
  };

  /**
   * What an element's `::before` or `::after` adds to a name (accname 2F.ii):
   * its content's text, spaced like a block when the pseudo element is not
   * inline; empty when it shows nothing.
   */
  const generatedContentOf = (el: Element, pseudo: '::before' | '::after'): string => {
    const style = ownerDocOf(el).defaultView?.getComputedStyle(el, pseudo);
    if (style === undefined || style.display === 'none' || style.visibility === 'hidden') return '';
    const value = style.content;
    if (value === '' || value === 'none' || value === 'normal') return '';
    const text = contentTextOf(el, value);
    if (text === null) return '';
    return style.display === 'inline' ? text : ` ${text} `;
  };

  /** An element's `::before` contribution, once per read: nested named-from-content roles walk the same descendants again. */
  const beforeContentOf = memoized((el: Element) => generatedContentOf(el, '::before'));
  /** An element's `::after` contribution, once per read. */
  const afterContentOf = memoized((el: Element) => generatedContentOf(el, '::after'));

  /** True for a subtree the name computation drops: aria-hidden, or hidden by style as innerText leaves it out. */
  const isNameHidden = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' ||
    (style !== undefined && (style.display === 'none' || style.visibility === 'hidden'));

  /** `alt` of an element HTML-AAM names by it: an `<img>` or an `<input type="image">`. */
  const altOf = (el: Element): string | null => {
    const named = el instanceof HTMLImageElement || (el instanceof HTMLInputElement && el.type === 'image');
    const alt = named ? getAttr(el, 'alt') : null;
    return alt !== null && alt.trim() !== '' ? alt.trim() : null;
  };

  /**
   * The `<title>` child an SVG element is named by (SVG-AAM), as Playwright
   * reads it: `<svg><title>Close</title></svg>` is the image "Close". An svg
   * marked `presentation` or `none` takes no name of its own from it, though
   * the title still names a link or button around it.
   */
  const svgTitleOf = (el: Element): string | null => {
    if (!(el instanceof SVGElement)) return null;
    const title = Array.from(el.children).find((child) => child instanceof SVGTitleElement);
    const text = (title ? textContentOf(title) : '').replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };

  /** True for an element whose role removes its semantics: `presentation` or `none`. */
  const isPresentational = (el: Element): boolean => {
    const role = implicitRole(el);
    return role === 'presentation' || role === 'none';
  };

  /**
   * True for a referenced target accname 2A reads whole: hidden itself, or
   * under an `aria-hidden` ancestor, which excludes it from the tree as
   * surely as its own attribute would.
   */
  const isReferenceHidden = (el: Element): boolean => isHidden(el) || elClosest(el, '[aria-hidden="true" i]') !== null;

  /**
   * The element an id names for `el`, looked up in `el`'s own tree: an IDREF
   * resolves in the tree scope it is written in, so a shadow tree's ids are
   * its own and `getElementById` on the document never sees them. A root of
   * either kind answers for its tree once the reader holds the element.
   */
  const referencedElementOf = (el: Element, id: string): Element | null => {
    const root = rootNodeOf(el);
    return root instanceof Document || root instanceof DocumentFragment ? root.getElementById(id) : null;
  };

  /**
   * Each aria-labelledby target's contribution (accname 2B), in attribute
   * order, unnamed targets dropped; null when the targets' joined text is
   * empty, so the element names itself. The join is untrimmed, as Playwright
   * reads it: a target holding only whitespace, or two unnamed targets, end
   * the computation with no names. A hidden target is read whole, as a screen
   * reader reads it, and a reference inside a target is not followed, so this
   * is null inside a reference traversal too.
   */
  const referencedNamesOf = (el: Element, walk: NameWalk): string[] | null => {
    if (walk.inReference) return null;
    const reflected = labelledByElementsOf(el);
    let targets: readonly Element[];
    if (reflected !== null) {
      targets = reflected;
    } else {
      const ids = (getAttr(el, 'aria-labelledby') ?? '').trim();
      if (ids === '') return null;
      const resolved: Element[] = [];
      for (const id of ids.split(/\s+/)) {
        const target = referencedElementOf(el, id);
        if (target !== null) resolved.push(target);
      }
      targets = resolved;
    }
    const contributions: string[] = [];
    for (const target of targets) {
      contributions.push(
        contentNameOf(target, styleOf(target), {
          inReference: true,
          hiddenAllowed: isReferenceHidden(target),
          visited: walk.visited,
          accessible: walk.accessible,
          fromContent: false,
        }),
      );
    }
    if (contributions.join(' ') === '') return null;
    return contributions.map((text) => text.replace(/\s+/g, ' ').trim()).filter((name) => name !== '');
  };

  const RANGE_ROLES = ['progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter'];

  /**
   * A range widget's value as a locator read reports it. An ARIA value reads
   * as the author wrote it, for an assertion to compare, where Chrome clamps it
   * to the range; a blank one is none. Without one, a native `<progress>` or
   * `<meter>` with a `value` attribute reads its `.value`, the value its range
   * clamps it to, as the browser parses it.
   *
   * Separate from the range contribution in `embeddedControlNameOf`, which
   * follows Playwright's accname rules (a blank ARIA value counts there).
   */
  const rangeValueOf = (el: Element): string | null => {
    const filled = (name: string): string | null => {
      const text = getAttr(el, name);
      return text === null || text.trim() === '' ? null : text;
    };
    const aria = filled('aria-valuetext') ?? filled('aria-valuenow');
    if (aria !== null) return aria;
    // Only a native range control has a value beyond its ARIA attributes, so a
    // stray `value` attribute on a generic widget is not read. By name, since
    // an element adopted from another frame keeps that frame's prototype.
    if (!isHtml(el) || (localOf(el) !== 'meter' && localOf(el) !== 'progress') || !hasAttribute.call(el, 'value')) {
      return null;
    }
    // The built-in getter, never `el.value`, which a page's own getter (a
    // customized built-in `<progress is>`) can replace. It accepts an element
    // from another frame.
    const prototype = localOf(el) === 'progress' ? HTMLProgressElement.prototype : HTMLMeterElement.prototype;
    const read = Object.getOwnPropertyDescriptor(prototype, 'value')?.get;
    return read === undefined ? null : String(read.call(el));
  };

  /**
   * What an embedded control contributes to a name computed through another
   * element (accname 2C), by the rules Playwright's role selector applies, so
   * `<button>Flash the screen <input value="3"> times</button>` is the button
   * "Flash the screen 3 times": a textbox or searchbox its current value (an
   * editable element its text), a combobox or listbox its selected options'
   * names (a native select with none selected its first option, a text field
   * with none its value), and a range widget its `aria-valuetext`, else its
   * `aria-valuenow`, else its `value` attribute. A menu contributes nothing,
   * and neither does a secure field, whose value no name may carry. Null for
   * any other element, and for one its own `aria-labelledby` names, which is
   * named, not embedded.
   */
  const embeddedControlNameOf = (el: Element, walk: NameWalk): string | null => {
    const role = implicitRole(el);
    if (role === null) return null;
    if (el.id !== '' && (getAttr(el, 'aria-labelledby') ?? '').trim().split(/\s+/).indexOf(el.id) !== -1) return null;
    if (elMatches(el, options.secureFieldSelector)) return '';
    if (role === 'textbox' || role === 'searchbox') {
      return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : textContentOf(el);
    }
    if (role === 'combobox' || role === 'listbox') {
      let selected: Element[];
      if (el instanceof HTMLSelectElement) {
        selected = Array.from(el.selectedOptions);
        if (selected.length === 0 && el.options.length > 0) selected.push(el.options[0]!);
      } else {
        const listbox = role === 'combobox' ? ariaOwnedOf(el).find((owned) => implicitRole(owned) === 'listbox') : el;
        selected = listbox === undefined
          ? []
          : ariaOwnedOf(listbox).filter((owned) => ariaBoolean(owned, 'aria-selected') === true && implicitRole(owned) === 'option');
      }
      if (selected.length === 0 && el instanceof HTMLInputElement) return el.value;
      return selected.map((option) => contentNameOf(option, styleOf(option), walk)).join(' ');
    }
    if (RANGE_ROLES.indexOf(role ?? '') !== -1) {
      if (hasAttribute.call(el, 'aria-valuetext')) return getAttr(el, 'aria-valuetext') ?? '';
      if (hasAttribute.call(el, 'aria-valuenow')) return getAttr(el, 'aria-valuenow') ?? '';
      return getAttr(el, 'value') ?? '';
    }
    return role === 'menu' ? '' : null;
  };

  /**
   * Every element under `el` and every element its `aria-owns` names, with
   * theirs: what a composite widget owns, as Playwright's role selector
   * collects a combobox's listbox and a listbox's options.
   */
  const ariaOwnedOf = (el: Element): Element[] => {
    const owned = Array.from(el.querySelectorAll('*'));
    for (const id of (getAttr(el, 'aria-owns') ?? '').trim().split(/\s+/)) {
      const target = id === '' ? null : referencedElementOf(el, id);
      if (target !== null) owned.push(target, ...Array.from(target.querySelectorAll('*')));
    }
    return owned;
  };

  /**
   * What one element contributes to a name computed through another: as an
   * aria-labelledby target (accname 2B) or as a descendant read for name from
   * content (2F). Its own references, else its value as an embedded control,
   * its `aria-label`, its `alt`, its children, then its `title`. So
   * `<button><img alt="Search"></button>` is the button "Search", an icon
   * whose only child is
   * `<svg aria-labelledby="t"><title id="t">Close</title></svg>` is "Close",
   * and a hidden `<span>` a button references still names it. Any other form
   * control's content is its value, not label text, so it contributes nothing.
   * The title is the fallback only for empty content, untrimmed as Playwright
   * reads it: the spaces a block-level child adds count, so a flex container's
   * blockified icon keeps the container's `title` out of the name, the name
   * `getByRole` then fails to match.
   */
  const contentNameOf = (el: Element, style: CSSStyleDeclaration | undefined, walk: NameWalk): string => {
    if (walk.visited.has(el)) return '';
    walk.visited.add(el);
    const contentsRoot = style?.display === 'contents' && (getAttr(el, 'aria-hidden') ?? '').toLowerCase() !== 'true';
    if (!walk.hiddenAllowed && !contentsRoot && isNameHidden(el, style)) return '';
    const referenced = referencedNamesOf(el, walk);
    if (referenced !== null) return referenced.join(' ');
    const embedded = walk.accessible ? embeddedControlNameOf(el, walk) : null;
    if (embedded !== null) return embedded;
    const ariaLabel = getAttr(el, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim();
    const alternative = altOf(el) ?? svgTitleOf(el);
    if (alternative !== null) return alternative;
    if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset') && !elMatches(el, options.secureFieldSelector)) {
      if (el.value.trim() !== '') return el.value.trim();
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
      const title = getAttr(el, 'title');
      return title === null ? '' : title.trim();
    }
    if (NAME_OPAQUE_TAGS.has(tagOf(el))) return '';
    if (walk.fromContent && !addsContentToName(el)) return excludedDescendantNameOf(el, walk);
    const content = childrenNameOf(el, walk);
    if (content !== '') return content;
    const title = getAttr(el, 'title');
    return title === null ? '' : title.trim();
  };

  /**
   * True when a descendant adds its own content to a name from content, as
   * Playwright's `allowsNameFromContent` reads it: no role, a role named from
   * content, or a text or structure role. So a tree item holding its child
   * `group` is named by its own label, and a tab by its text without its
   * `status` badge.
   */
  const addsContentToName = (el: Element): boolean => {
    const tag = tagOf(el).toLowerCase();
    const role = explicitRole(el) === null && tag in PLAYWRIGHT_TAG_ROLES ? PLAYWRIGHT_TAG_ROLES[tag] ?? null : implicitRole(el);
    return role === null || ACCNAME_CONTENT_ROLES.has(role) || CONTENT_DESCENDANT_ROLES.has(role);
  };

  /**
   * Tags whose role Playwright reads differently from `implicitRole` in a way
   * that decides whether they add their content: an `<address>` has none, so
   * its text counts, and a `<blockquote>`, `<math>`, or `<search>` has one
   * that is not named from content.
   */
  const PLAYWRIGHT_TAG_ROLES: Readonly<Record<string, string | null>> = {
    address: null,
    blockquote: 'blockquote',
    math: 'math',
    search: 'search',
  };

  /**
   * What a descendant that adds no content of its own adds to a name from
   * content instead: a fieldset its legend, a figure its figcaption, read
   * whole, and anything else its title.
   */
  const excludedDescendantNameOf = (el: Element, walk: NameWalk): string => {
    const caption = namingChildOf(el);
    if (caption !== undefined) return contentNameOf(caption, styleOf(caption), { ...walk, fromContent: false });
    return getAttr(el, 'title')?.trim() ?? '';
  };

  /**
   * The children's contributions joined as Playwright's role selector joins
   * them: a space on each side of a block-level child and of a `<br>`, none
   * around an inline one. `<img alt="Search">Go` reads "SearchGo" and
   * `<div>A</div><div>B</div>` reads "A B", so the name a role query matched
   * is the name the node reports. An accessible name wraps them in the
   * element's generated content, so `<button class="next">Go</button>` with
   * `.next::after { content: " \2192" }` is the button "Go →".
   */
  const childrenNameOf = (el: Element, walk: NameWalk): string => {
    let out = walk.accessible ? beforeContentOf(el) : '';
    for (const child of contentChildrenOf(el)) {
      if (child.nodeType === 3) {
        out += child.nodeValue ?? '';
        continue;
      }
      if (!(child instanceof Element)) continue;
      const style = styleOf(child);
      const token = contentNameOf(child, style, walk);
      const block = tagOf(child) === 'BR' || (style?.display ?? 'inline') !== 'inline';
      out += block ? ` ${token} ` : token;
    }
    const owns = getAttr(el, 'aria-owns');
    if (owns !== null && owns.trim() !== '') {
      const root = rootNodeOf(el);
      const lookup = root instanceof Document || root instanceof ShadowRoot ? root : ownerDocOf(el);
      for (const id of owns.trim().split(/\s+/)) {
        const owned = lookup.getElementById(id);
        if (owned === null || walk.visited.has(owned)) continue;
        const style = styleOf(owned);
        const token = contentNameOf(owned, style, walk);
        const block = tagOf(owned) === 'BR' || (style?.display ?? 'inline') !== 'inline';
        out += block ? ` ${token} ` : token;
      }
    }
    return walk.accessible ? out + afterContentOf(el) : out;
  };

  /**
   * The nodes a name from content reads under an element, in the order the
   * page composes them: a `<slot>` reads what is assigned to it (or its
   * fallback children when unassigned), and a shadow host reads its shadow
   * tree alone so unassigned light-DOM children that do not render in the
   * composed tree are excluded.
   */
  const contentChildrenOf = (el: Element): ChildNode[] => {
    if (el instanceof HTMLSlotElement) {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned as ChildNode[];
    }
    const shadow = shadowRootOf(el);
    if (shadow === null) return Array.from(childNodesOf(el));
    return Array.from(childNodesOf(shadow));
  };

  /**
   * Text for an accessible name from an element's own content (accname 2F):
   * its descendants' contributions, hidden and aria-hidden subtrees dropped (a
   * required-field marker, a decorative glyph), whitespace collapsed. The
   * element's own attributes are `accessibleName`'s business; this reads what
   * is inside it. `accessible` reads CSS generated content and embedded
   * controls' values too, as an accessible name does and label text does not.
   * `named` is the element the text names when that is not `el` (a control
   * read through its `<label>`), which never contributes to its own name.
   * `fromContent` when accname names `el` from its content, so each
   * descendant's role decides whether its content counts.
   */
  const nameTextOf = (el: Element, accessible: boolean, named: Element = el, fromContent = false): string => {
    const style = styleOf(el);
    // A `display: contents` element with `visibility: hidden` stays exposed when a descendant restores `visibility: visible`.
    const contentsRoot = style?.display === 'contents' && (getAttr(el, 'aria-hidden') ?? '').toLowerCase() !== 'true';
    if (!contentsRoot && isNameHidden(el, style)) return '';
    if (NAME_OPAQUE_TAGS.has(tagOf(el))) return '';
    return childrenNameOf(el, nameWalk([el, named], accessible, fromContent)).replace(/\s+/g, ' ').trim();
  };

  // NOSCRIPT: with scripts on, its content is raw markup that renders nothing, though its computed display is inline.
  const NAME_OPAQUE_TAGS: ReadonlySet<string> = new Set(['TEXTAREA', 'SELECT', 'INPUT', 'SCRIPT', 'STYLE', 'NOSCRIPT']);

  /** Roles accname names from their content (2F), the list Playwright's role selector uses. */
  const ACCNAME_CONTENT_ROLES: ReadonlySet<string> = new Set([
    'button',
    'cell',
    'checkbox',
    'columnheader',
    'gridcell',
    'heading',
    'link',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'radio',
    'row',
    'rowheader',
    'switch',
    'tab',
    'tooltip',
    'treeitem',
  ]);

  /**
   * Roles named from their content: accname's, plus `listitem`, `status`,
   * and `alert`, which the tree has always named so a list row or a message
   * reads as one line.
   */
  const NAME_FROM_CONTENT_ROLES: ReadonlySet<string> = new Set([...ACCNAME_CONTENT_ROLES, 'listitem', 'status', 'alert']);

  /**
   * Text and structure roles whose content a descendant adds to a name from
   * content, besides `ACCNAME_CONTENT_ROLES` (Playwright's
   * `allowsNameFromContent`).
   */
  const CONTENT_DESCENDANT_ROLES: ReadonlySet<string> = new Set([
    'caption', 'code', 'contentinfo', 'definition', 'deletion', 'emphasis', 'insertion', 'list', 'listitem',
    'mark', 'none', 'paragraph', 'presentation', 'region', 'row', 'rowgroup', 'section', 'strong',
    'subscript', 'superscript', 'table', 'term', 'time',
  ]);

  /** HTML-AAM: the child element that names its parent when nothing ARIA does. */
  const NAMING_CHILD_TAGS: Readonly<Record<string, string>> = { fieldset: 'legend', figure: 'figcaption', table: 'caption' };

  /** The `<legend>`, `<figcaption>`, or `<caption>` child that names a fieldset, figure, or table (`NAMING_CHILD_TAGS`). */
  const namingChildOf = (el: Element): Element | undefined => {
    const captionTag = NAMING_CHILD_TAGS[tagOf(el).toLowerCase()];
    return captionTag === undefined ? undefined : Array.from(el.children).find((child) => tagOf(child).toLowerCase() === captionTag);
  };

  /** The `<label>` elements associated with a labelable element (button, input, meter, output, progress, select, textarea). */
  const associatedLabels = (el: Element): readonly HTMLLabelElement[] => {
    const labels = (el as Element & { labels?: NodeListOf<HTMLLabelElement> | null }).labels;
    return labels === undefined || labels === null ? [] : Array.from(labels);
  };

  /** The label sources an exact label query may match; see `RawNodeData.labels`. */
  const labelsOf = (el: Element): string[] | null => {
    const labels: string[] = [];
    const ariaLabel = getAttr(el, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') labels.push(ariaLabel.trim());
    for (const name of referencedNamesOf(el, nameWalk([], false)) ?? []) labels.push(name);
    for (const label of associatedLabels(el)) {
      const text = nameTextOf(label, false);
      if (text !== '') labels.push(text);
    }
    const shown = labels.map(withoutGlyphs).filter((label) => label !== '');
    return shown.length === 0 ? null : shown;
  };

  /**
   * Text owned directly by an element, excluding descendant elements. An
   * element that skips its contents (`skipsContents`) renders none of it, as
   * its `innerText` reads empty, so it owns none.
   */
  const directTextOf = memoized((el: Element): string => {
    if (skipsContents(el, styleOf(el))) return '';
    let out = '';
    for (const child of Array.from(childNodesOf(el))) {
      if (child.nodeType === 3) out += child.nodeValue ?? '';
    }
    return out.replace(/\s+/g, ' ').trim();
  });

  /**
   * Elements whose content is not text in a line: a form control's options
   * or value, a picture, a frame, a drawn surface. Like a line break, each
   * separates the words around it.
   */
  const LINE_BREAKING_TAGS = [...SKIP_TAGS, ...OPAQUE_TAGS, 'iframe', 'img', 'input', 'select', 'textarea', 'br'];

  /**
   * True when an element's text flows in its parent's line: a visible
   * inline-level box (`inline`, `inline-block`, `ruby`), or `display:
   * contents`, whose children lay out as the parent's own. Visible as the
   * walk reads it (`isHidden`): a box with no size shows no words. A slot
   * has no box and shows the nodes assigned to it, so only its visibility
   * counts: a hidden one hides the text they inherit it with, and a child
   * that shows itself again is listed on its own.
   */
  const flowsInLine = memoized((el: Element): boolean => {
    if (LINE_BREAKING_TAGS.indexOf(tagOf(el).toLowerCase()) !== -1 || isEditingHost(el)) return false;
    const style = styleOf(el);
    if (style === undefined || hidesSubtree(el, style)) return false;
    if (el instanceof HTMLSlotElement ? style.visibility !== 'visible' : isHidden(el)) return false;
    return isInlineLevel(style);
  });

  /** True for a box laid out in its parent's line, or for `display: contents`, which lays out none of its own. */
  const isInlineLevel = (style: CSSStyleDeclaration): boolean =>
    style.display.startsWith('inline') || style.display.startsWith('ruby') || style.display === 'contents';

  /**
   * The nodes an element renders in its place, as the walk reaches them: a
   * shadow host's shadow tree (a closed one through the record), a slot's
   * assigned nodes or else its fallback content, any other element's children.
   */
  const renderedChildrenOf = (el: Element): Node[] => {
    const shadow = shadowRootOf(el);
    if (shadow !== null) return Array.from(childNodesOf(shadow));
    if (el instanceof HTMLSlotElement) {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned;
    }
    return Array.from(childNodesOf(el));
  };

  /**
   * An element's rendered text with each inline descendant's text in place.
   * Anything else in the line reads as a space, except a hidden inline
   * element (a `<wbr>`, a zero-size span), which shows nothing.
   */
  const lineRunOf = (el: Element): string => {
    let out = '';
    for (const child of renderedChildrenOf(el)) {
      if (child.nodeType === 3) out += child.nodeValue ?? '';
      if (child.nodeType !== 1) continue;
      const inner = child as Element;
      if (flowsInLine(inner)) {
        out += lineRunOf(inner);
        continue;
      }
      const style = styleOf(inner);
      if (style === undefined || hidesSubtree(inner, style)) continue;
      const breaking = LINE_BREAKING_TAGS.indexOf(tagOf(inner).toLowerCase()) !== -1;
      if (breaking || !isInlineLevel(style) || !isHidden(inner)) out += ' ';
    }
    return out;
  };

  /**
   * The text an element owns, read as a person reads its line: its own text
   * with every inline descendant's text in place, so `<p>Read our <a>privacy
   * policy</a> for details.</p>` reads as the whole sentence while the link
   * stays a node of its own. Block-level descendants are nodes of their own
   * and only separate words. An element with no text of its own owns none: a
   * wrapper of elements leaves them to say what they say (`ownsLine`).
   */
  const lineTextOf = memoized((el: Element): string =>
    ownsLine(el) ? lineRunOf(el).replace(/\s+/g, ' ').trim() : '');

  /**
   * True when an element reads its own line: it has text of its own, or it
   * offers an action inside an ancestor's line, where its words are what a
   * person aims at.
   */
  const ownsLine = (el: Element): boolean => directTextOf(el) !== '' || (offersAction(el) && isReadInLine(el));

  /**
   * True when an element with no role still says it can be acted on: it is
   * focusable through `tabindex`, it has a click handler set as an attribute
   * or a property (`onclick`), or it is an `<a>` with no `href`, which an app
   * wires up by script. Such an element stays listed inside a line, so it
   * keeps an id to act on. A handler added with `addEventListener` leaves
   * nothing the page can read.
   */
  const offersAction = memoized((el: Element): boolean => {
    const tabindex = getAttr(el, 'tabindex');
    if (tabindex !== null && /^\s*[-+]?\d/.test(tabindex)) return true;
    if (tagOf(el).toLowerCase() === 'a' || hasAttribute.call(el, 'onclick')) return true;
    return el instanceof HTMLElement && el.onclick !== null;
  });

  /**
   * True when an element's text is already read in an ancestor's line
   * (`lineTextOf`), so the element has nothing to add on text alone. A line
   * longer than the projection's text bound is cut, so its inline
   * descendants stay listed and nothing past the cut is lost.
   */
  const isReadInLine = memoized((el: Element): boolean => {
    const parent = assignedSlotOf(el) ?? parentOrHostOf(el);
    if (parent === null || !flowsInLine(el)) return false;
    if (!ownsLine(parent)) return isReadInLine(parent);
    const fits = projection.textLimit === null || lineTextOf(parent).length <= projection.textLimit;
    return fits && !isHidden(parent);
  });

  /** Whether ARIA prohibits author naming on `role`, matching Playwright's role-name exclusion list (`presentation`, not `none`). */
  const prohibitsName = (role: string): boolean =>
    role === 'definition'
    || role === 'mark'
    || role === 'term'
    || role === 'time'
    || NAME_PROHIBITED_ROLES.indexOf(role) !== -1;

  /** The element's accessible name when it reads as `role`. With `accnameOnly`, only W3C accname name-from-content roles derive a name from text content. */
  const nameAs = (el: Element, role: string | null, accnameOnly = false): string | null => {
    if (accnameOnly && role !== null && prohibitsName(role)) return null;
    // accname reads a labelledby reference (2B) before the element's own aria-label (2C).
    const referenced = referencedNamesOf(el, nameWalk([], true));
    if (referenced !== null) return referenced.join(' ');
    const ariaLabel = getAttr(el, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim();
    // Playwright / HTML-AAM: native submit, reset, and button inputs read their value / default name before associated `<label>`.
    if (accnameOnly && el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
      if (el.value.trim() !== '') return el.value.trim();
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
      const btnTitle = getAttr(el, 'title');
      if (btnTitle !== null && btnTitle.trim() !== '') return btnTitle.trim();
    }
    const labels = associatedLabels(el);
    const accnameOf = (target: Element): string =>
      contentNameOf(target, styleOf(target), {
        inReference: false,
        hiddenAllowed: isReferenceHidden(target),
        visited: new Set([el]),
        accessible: true,
        fromContent: false,
      })
        .replace(/\s+/g, ' ')
        .trim();
    if (labels.length > 0) {
      const joined = labels
        .map((label) => (accnameOnly ? accnameOf(label) : nameTextOf(label, true, el)))
        .filter((text) => text !== '')
        .join(' ')
        .trim();
      if (joined !== '') return joined;
    }
    if (accnameOnly && el instanceof HTMLInputElement && el.type === 'file') return 'Choose File';
    const alternative = altOf(el) ?? (isPresentational(el) ? null : svgTitleOf(el));
    if (alternative !== null) return alternative;
    const caption = namingChildOf(el);
    const captionText = caption === undefined ? '' : accnameOnly ? accnameOf(caption) : nameTextOf(caption, true);
    if (captionText !== '') return captionText;
    if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
      if (el.value.trim() !== '') return el.value.trim();
      // HTML-AAM: a submit or reset button with no value reads its default label.
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
    }
    const contentRoles = accnameOnly ? ACCNAME_CONTENT_ROLES : NAME_FROM_CONTENT_ROLES;
    if (role !== null && contentRoles.has(role)) {
      const text = nameTextOf(el, true, el, ACCNAME_CONTENT_ROLES.has(role));
      if (text !== '') return text;
    }
    const title = getAttr(el, 'title');
    if (title !== null && title.trim() !== '') return title.trim();
    // HTML-AAM: an unlabeled image input falls back to its default Submit label after alt and title.
    if (el instanceof HTMLInputElement && el.type === 'image') return 'Submit';
    // HTML-AAM names an unlabeled text control by its placeholder, after the
    // title: a bare search box is `textbox "Search…"`, not an anonymous field.
    if (isPlaceholderNamed(el, role)) {
      const placeholder = getAttr(el, 'placeholder');
      if (placeholder !== null && placeholder.trim() !== '') return placeholder.trim();
      const ariaPlaceholder = getAttr(el, 'aria-placeholder');
      if (!accnameOnly && ariaPlaceholder !== null && ariaPlaceholder.trim() !== '') return ariaPlaceholder.trim();
      if (!accnameOnly && isEditingHost(el)) return editorPlaceholderOf(el);
    }
    return null;
  };

  const accessibleName = memoized((el: Element): string | null => nameAs(el, implicitRole(el)));

  /**
   * The controls a placeholder may name: text-like inputs and textareas
   * (HTML-AAM 4.1.1), and the textbox and searchbox roles `aria-placeholder`
   * applies to, an editing host among them.
   */
  const isPlaceholderNamed = (el: Element, role: string | null): boolean => {
    if (el instanceof HTMLTextAreaElement) return true;
    if (el instanceof HTMLInputElement) return PLACEHOLDER_NAMED_INPUT_TYPES.indexOf(el.type) !== -1;
    return role === 'textbox' || role === 'searchbox';
  };

  /**
   * The placeholder a rich-text editor paints from `data-placeholder`, the one
   * convention its frameworks share: Quill sets it on the host; ProseMirror
   * and TipTap set it on the first empty block and drop it once the document
   * has content, as the painted hint goes.
   */
  const editorPlaceholderOf = (host: Element): string | null => {
    const own = getAttr(host, 'data-placeholder');
    if (own !== null && own.trim() !== '') return own.trim();
    for (const block of Array.from(host.querySelectorAll('[data-placeholder]'))) {
      if (textContentOf(block).trim() !== '') continue;
      const placeholder = getAttr(block, 'data-placeholder');
      if (placeholder !== null && placeholder.trim() !== '') return placeholder.trim();
    }
    return null;
  };

  /**
   * Closed shadow roots the context's init script recorded, when it ran in this
   * document. Same literal as `CLOSED_SHADOW_ROOTS_KEY`; the reader cannot import it.
   */
  const closedShadowRoots = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[
    Symbol.for('e2e.closedShadowRoots')
  ];
  const shadowRootOf = (el: Element): ShadowRoot | null =>
    openShadowOf(el) ?? closedShadowRoots?.get(el) ?? null;

  /**
   * The element that holds focus, through every shadow root on the way.
   * `document.activeElement` is retargeted to the outermost host and each
   * root's `activeElement` names the next hop, so the chain is followed until
   * a root holds no focus of its own; a closed root is reached through the
   * record, as everywhere else in the reader.
   */
  const focusedElementOf = (doc: Document): Element | null => {
    let active = doc.activeElement;
    while (active !== null) {
      const next = shadowRootOf(active)?.activeElement ?? null;
      if (next === null) return active;
      active = next;
    }
    return null;
  };
  const focusedElement = focusedElementOf(ownerDocOf(element));

  /**
   * The text selected inside a focused field: the slice between an input's or
   * textarea's selection ends, or the document selection when it lies within
   * an editing host. Null for a collapsed caret, so a node with no selection
   * reads exactly as before.
   */
  const selectedTextOf = (el: Element): string | null => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (start === null || end === null || start === end) return null;
      return el.value.slice(Math.min(start, end), Math.max(start, end));
    }
    if (!isEditingHost(el)) return null;
    const selection = ownerDocOf(el).getSelection();
    if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
    if (!el.contains(selection.getRangeAt(0).commonAncestorContainer)) return null;
    const text = selection.toString();
    return text === '' ? null : text;
  };

  /** True for a text node that lays out to a box a person can see. */
  const isVisibleText = (node: Node): boolean => {
    const range = ownerDocOf(node).createRange();
    range.selectNode(node);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  /** A `<details>` element's summary: its first HTML `<summary>` child. */
  const firstSummaryOf = memoized((details: Element): Element | null => {
    for (let child = firstElChild(details); child !== null; child = nextElSibling(child)) {
      if (localOf(child) === 'summary' && isHtml(child)) return child;
    }
    return null;
  });

  /**
   * Whether a `<details>` element hides its body: its `::details-content`
   * skips its contents (`skipsContents`), so page CSS can show a closed body,
   * by `content-visibility` or by laying it out as `display: contents`.
   * Without that pseudo element, the `open` attribute decides.
   */
  const foldsBody = memoized((details: Element): boolean => {
    const style = ownerDocOf(details).defaultView?.getComputedStyle(details, '::details-content');
    const skip = style?.getPropertyValue('content-visibility') ?? '';
    return skip === '' ? !details.hasAttribute('open') : skipsContents(details, style);
  });

  /**
   * True for content a closed `<details>` folds away: anything under it in the
   * flat tree, slotted and shadow content included, outside its summary.
   * Every `<details>` on the way up is asked. Known by name, not `instanceof`,
   * so one adopted from another frame still counts.
   */
  const isInClosedDetails = memoized((el: Element): boolean => {
    const parent = flatParentOf(el);
    if (parent === null) return false;
    if (localOf(parent) === 'details' && isHtml(parent) && foldsBody(parent) && firstSummaryOf(parent) !== el) return true;
    return isInClosedDetails(parent);
  });

  /**
   * True when an ancestor in the flat tree skips its contents
   * (`skipsContents`), slotted and shadow content included, as
   * `checkVisibility()` reads it.
   */
  const isSkippedContent = memoized((el: Element): boolean => {
    const parent = flatParentOf(el);
    if (parent === null) return false;
    return skipsContents(parent, styleOf(parent)) || isSkippedContent(parent);
  });

  /**
   * Render visibility, the one Playwright's `toBeVisible` and `toBeHidden`
   * read, so a semantic `hidden` state and the platform's own filter agree:
   * `display: none` or a `visibility` other than `visible` on any element (an
   * SVG included), content a `content-visibility: hidden` ancestor skips or a
   * closed `<details>` folds away, and a box with no width or no height.
   * `aria-hidden` is not in it: it removes a node from the accessibility tree
   * (`hidesSubtree`, a role query) while the node still paints, as a spinner
   * marked decorative does. `display: contents` generates no box of its own
   * while every child still paints (Shopify's one-page checkout form is one),
   * so such an element is shown when some child element or text is, and
   * hidden when nothing under it is. Its text paints in its own `visibility`,
   * which a range's box does not reflect, so text under a hidden one is
   * hidden, where Playwright calls it visible.
   */
  const isHidden = memoized((el: Element): boolean => {
    const style = styleOf(el);
    if (style === undefined) return true;
    if (isSkippedContent(el)) return true;
    if (style.display === 'contents') {
      for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
        if (child instanceof Element && !isHidden(child)) return false;
        if (child.nodeType === 3 && style.visibility === 'visible' && isVisibleText(child)) return false;
      }
      return true;
    }
    if (style.display === 'none' || style.visibility !== 'visible') return true;
    if (isInClosedDetails(el)) return true;
    const rect = rectOf(el);
    return !(rect.width > 0 && rect.height > 0);
  });

  /**
   * Whether a role query leaves the element out as hidden, as Playwright's
   * role selector reads it (`isElementHiddenForAria`): `display: none` on it
   * or above it, `aria-hidden`, a `visibility` other than `visible`, content
   * `checkVisibility()` skips, or a light child no slot draws. A box with no
   * size still counts, so an empty `role="button"` or an `<option>` of a
   * closed `<select>` (which no `visibility` hides either) is in the tree.
   */
  const isHiddenForAria = memoized((el: Element): boolean => {
    const tag = localOf(el);
    if (tag === 'style' || tag === 'script' || tag === 'noscript' || tag === 'template') return true;
    const style = styleOf(el);
    if (style === undefined) return true;
    const isSlot = tag === 'slot';
    if (style.display === 'contents' && !isSlot) {
      for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
        if (child instanceof Element && !isHiddenForAria(child)) return false;
        if (child.nodeType === 3 && isVisibleText(child)) return false;
      }
      return true;
    }
    if (isOutOfAriaTree(el)) return true;
    if (isSlot || (tag === 'option' && elClosest(el, 'select') !== null)) return false;
    if (style.visibility !== 'visible') return true;
    return typeof el.checkVisibility === 'function' ? !el.checkVisibility() : isSkippedContent(el) || isInClosedDetails(el);
  });

  /** `display: none` or `aria-hidden` on the element or any element above it across shadow hosts, or an unslotted light child. */
  const isOutOfAriaTree = memoized((el: Element): boolean => {
    const parent = parentElOf(el);
    if (parent !== null && shadowRootOf(parent) !== null && slotOf(el) === null) return true;
    const style = styleOf(el);
    if (style === undefined || style.display === 'none' || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true') return true;
    const above = parentOrHostOf(el);
    return above !== null && isOutOfAriaTree(above);
  });

  /**
   * True for a checkbox or radio hidden only by having no box, under a shown
   * label of its own that draws it, as in Element Plus. Chrome's tree keeps
   * such an input, and without it the model reads the label text with no
   * checked state. A tap clicks the label in its place (`pickStandIn` in
   * `actions.ts`), which needs a box (so not `display: contents`) and refuses
   * when the label's centre lands on a link or other control. This rule is
   * stricter: a label that is one, or holds one anywhere, does not count.
   */
  const isDrawnByLabel = (el: Element, style: CSSStyleDeclaration | undefined): boolean => {
    if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return false;
    if (style?.visibility !== 'visible' || isSkippedContent(el)) return false;
    const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
    return associatedLabels(el).some(
      (label) =>
        styleOf(label)?.display !== 'contents' &&
        !isHidden(label) &&
        !elMatches(label, INTERACTIVE) &&
        !Array.from(label.querySelectorAll(INTERACTIVE)).some((inner) => inner !== el),
    );
  };

  /**
   * What takes the element and everything under it out of the tree walk: an
   * `aria-hidden` or inert subtree, which the accessibility tree drops though
   * it may paint (`isInert`), and `display: none` or a closed `<details>`
   * body, which no descendant can undo. A `visibility` other than `visible`
   * is not in it, since a descendant may set `visibility: visible` and paint
   * again; nor is a box with no size: a zero-height `<html>` or wrapper still
   * shows the fixed, absolute, and overflowing descendants laid out past its
   * edges. The walk goes on through both and only the element itself stays
   * unlisted.
   */
  const hidesSubtree = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' ||
    isInert(el, style) ||
    style === undefined ||
    style.display === 'none' ||
    isInClosedDetails(el);

  /**
   * Inert content takes no input and is hidden from assistive technology, as
   * Chrome's tree drops it, though it still paints: listing it would hand the
   * agent controls that ignore every action. Chromium computes the inherited
   * `interactivity: inert`, which follows the flat tree, so a light child
   * slotted into an inert slot of a closed root counts; the attribute covers a
   * browser that does not compute it. A modal dialog's inertness of the rest
   * of the page is not in the style; the walk reads it from the dialog
   * (`modalScopeOf`).
   */
  const isInert = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    hasAttribute.call(el, 'inert') || style?.getPropertyValue('interactivity') === 'inert';

  /**
   * The order the context's init script saw each modal dialog shown in, when
   * it ran in this document. Same literal as `MODAL_ORDER_KEY`; the reader
   * cannot import it.
   */
  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[
    Symbol.for('e2e.modalDialogOrder')
  ];

  /**
   * Whether `el` is an open modal `<dialog>`. `dialog:modal`, not `:modal`,
   * which a fullscreen element matches too; a browser that cannot parse the
   * selector has no modal to read, rather than a reader that throws.
   */
  const isOpenModalDialog = (el: Element): boolean => {
    if (localOf(el) !== 'dialog') return false;
    try {
      return elMatches(el, 'dialog:modal');
    } catch {
      return false;
    }
  };

  /**
   * Every open modal dialog under `root`, in tree order, through open and
   * closed shadow roots alike: `querySelectorAll` stops at a shadow boundary,
   * so each host's root is searched on its own.
   */
  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (isOpenModalDialog(el)) found.push(el);
      const shadow = shadowRootOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };

  /** Whether `node` is an HTML element; an SVG `slot` or a foreign `summary` does nothing. */
  const isHtml = (node: Element): boolean => node.namespaceURI === 'http://www.w3.org/1999/xhtml';

  /**
   * A tracked closed root's HTML slots, read once per root in a read: by
   * name, the first slot of each name in tree order, as named assignment
   * picks it; in a root that assigns by hand, by each element a slot holds.
   * A named lookup never lists what a slot holds, so a locator's read of one
   * match costs one pass over the root's slots.
   */
  const closedSlots = new Map<ShadowRoot, Map<string | Element, Element>>();

  /** The slot an element is assigned to: `assignedSlot`, which a closed root hides from the outside, else the tracked closed root's slot for it. */
  const slotOf = (el: Element): Element | null => {
    if (assignedSlotOf(el) !== null) return assignedSlotOf(el);
    const host = parentElOf(el);
    const shadow = host === null ? undefined : closedShadowRoots?.get(host);
    if (shadow === undefined) return null;
    const manual = shadow.slotAssignment === 'manual';
    let slots = closedSlots.get(shadow);
    if (slots === undefined) {
      slots = new Map();
      for (const slot of Array.from(shadow.querySelectorAll('slot'))) {
        if (!isHtml(slot)) continue;
        if (manual) {
          for (const assigned of (slot as HTMLSlotElement).assignedElements()) slots.set(assigned, slot);
          continue;
        }
        const name = slot.getAttributeNS(null, 'name') ?? '';
        if (!slots.has(name)) slots.set(name, slot);
      }
      closedSlots.set(shadow, slots);
    }
    return slots.get(manual ? el : (el.getAttributeNS(null, 'slot') ?? '')) ?? null;
  };

  /** An element's parent in the flat tree: its slot, the tree parent, or the host at a shadow root. */
  const flatParentOf = memoized((el: Element): Element | null => slotOf(el) ?? parentOrHostOf(el));

  /** Replaced / atomic-inline elements that CSS transforms still apply to when `display: inline`. */
  const TRANSFORMABLE_INLINE_TAGS = new Set(['img', 'svg', 'video', 'canvas', 'iframe', 'input', 'select', 'textarea', 'button', 'object', 'embed', 'audio']);

  /** Whether `el` is promoted to the CSS top layer (`:modal` or `:popover-open`), where ancestor transforms do not apply. */
  const isTopLayer = (el: Element): boolean => {
    try {
      if (elMatches(el, ':modal')) return true;
    } catch {
      // Browser without :modal selector support.
    }
    try {
      if (elMatches(el, ':popover-open')) return true;
    } catch {
      // Browser without :popover-open selector support.
    }
    return false;
  };

  /** Cumulative 2x2 linear transform matrix `[a, b, c, d]` for `el` through its flat-tree ancestors, memoized per read. */
  const transformMatrixOf = memoized((el: Element): readonly [number, number, number, number] => {
    const parent = isTopLayer(el) ? null : flatParentOf(el);
    const isSvg = namespaceOf(el) === 'http://www.w3.org/2000/svg';
    // Inside an SVG viewport (everything except an outermost `<svg>` — including one directly under `<foreignObject>` —
    // whose own CSS border sits outside its `viewBox`), `getScreenCTM()` composes enclosing HTML transforms,
    // `<svg>` `viewBox`/`preserveAspectRatio`, and SVG/CSS transforms.
    const isOuterSvg = localOf(el) === 'svg' && (parent === null || namespaceOf(parent) !== 'http://www.w3.org/2000/svg' || localOf(parent) === 'foreignObject');
    if (isSvg && !isOuterSvg) {
      const ctm = rawGetScreenCTM !== undefined && el instanceof SVGGraphicsElement ? rawGetScreenCTM.call(el) : null;
      if (ctm !== null && Number.isFinite(ctm.a) && Number.isFinite(ctm.b) && Number.isFinite(ctm.c) && Number.isFinite(ctm.d)) {
        const z = cssZoomOf(el);
        return [ctm.a / z, ctm.b / z, ctm.c / z, ctm.d / z];
      }
    }
    let [a, b, c, d] = parent === null ? [1, 0, 0, 1] : transformMatrixOf(parent);
    const atStyle = styleOf(el);
    if (atStyle === undefined) return [a, b, c, d];
    if (atStyle.display === 'contents' || (!isSvg && atStyle.display === 'inline' && !TRANSFORMABLE_INLINE_TAGS.has(localOf(el)))) return [a, b, c, d];
    if (typeof DOMMatrix === 'function') {
      const parts: string[] = [];
      const cssRotate = atStyle.getPropertyValue('rotate').trim();
      if (cssRotate !== '' && cssRotate !== 'none') {
        const turn = cssRotate.split(/\s+/);
        parts.push(turn.length === 1 ? `rotate(${turn[0]})` : turn.length === 2 ? `rotate${turn[0]!.toUpperCase()}(${turn[1]})` : `rotate3d(${turn.join(',')})`);
      }
      const cssScale = atStyle.getPropertyValue('scale').trim();
      if (cssScale !== '' && cssScale !== 'none') {
        const [sx, sy = sx, sz = '1'] = cssScale.split(/\s+/);
        parts.push(`scale3d(${sx},${sy},${sz})`);
      }
      const transform = atStyle.transform;
      if (transform !== '' && transform !== 'none') parts.push(transform);
      if (parts.length > 0) {
        try {
          const m = new DOMMatrix(parts.join(' '));
          const ma = m.m11;
          const mb = m.m12;
          const mc = m.m21;
          const md = m.m22;
          if (Number.isFinite(ma) && Number.isFinite(mb) && Number.isFinite(mc) && Number.isFinite(md)) {
            const na = a * ma + c * mb;
            const nb = b * ma + d * mb;
            const nc = a * mc + c * md;
            const nd = b * mc + d * md;
            a = na;
            b = nb;
            c = nc;
            d = nd;
          }
        } catch {
          // Malformed or unsupported CSS transform function leaves the accumulated matrix intact.
        }
      }
    }
    return [a, b, c, d];
  });

  /** Whether `el` is `container` or under it in the flat tree. */
  const isInFlatTree = (el: Element, container: Element): boolean => {
    for (let current: Element | null = el; current !== null; current = flatParentOf(current)) {
      if (current === container) return true;
    }
    return false;
  };

  /** Probes `(x, y)` through open and closed shadow roots and returns the hit element plus its open modal ancestors (innermost first). */
  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    if (typeof doc.elementFromPoint !== 'function') return undefined;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowRootOf(hit);
      if (shadow === null || typeof shadow.elementFromPoint !== 'function') break;
      const inner = shadow.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let current: Element | null = hit; current !== null; current = flatParentOf(current)) {
      if (open.has(current)) ancestors.push(current);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };

  /**
   * Resolves the topmost modal dialog from native top-layer hit-testing:
   * `definite` is an unambiguous winner (a hit inside only one open modal, or
   * a hit on a dialog's own `::backdrop` outside its border box); `nested` is
   * a consistent innermost nested dialog across all probes, kept as a fallback
   * after complete `modalOrder` and single-modal focus.
   */
  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    const win = doc.defaultView;
    const vw = win?.innerWidth ?? 0;
    const vh = win?.innerHeight ?? 0;
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      if (res.ancestors.length === 1) return res.ancestors[0];
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost && typeof innermost.getBoundingClientRect === 'function') {
        const rect = rawGetBoundingClientRect.call(innermost);
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? (vw > 0 && vh > 0 ? probeAt(Math.floor(vw / 2), Math.floor(vh / 2)) : undefined);
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = rawGetBoundingClientRect.call(dialog);
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(vw, rect.right);
      const bottom = Math.min(vh, rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };

  /**
   * The modal dialog on top of several open ones, the only one left live:
   * first an unambiguous native top-layer hit-test (which reflects the
   * browser's real top-layer order even for `show-modal` invokers or reentrant
   * `beforetoggle` handlers); else the recorded `showModal()` order when every
   * open modal has one; else focus when it sits inside a single open modal;
   * else a consistent innermost nested hit (for full-viewport unrecorded
   * `show-modal` dialogs after blur).
   */
  const topModalOf = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
    if (dialogs.length <= 1) return dialogs[0];
    const open = new Set(dialogs);
    const hit = hitTopModalIn(doc, open, dialogs);
    if (hit.definite !== undefined) return hit.definite;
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
    const focusedModals: Element[] = [];
    for (let current = focusedElement; current !== null; current = flatParentOf(current)) {
      if (open.has(current)) focusedModals.push(current);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };

  /** What an open modal dialog leaves of the page for the walk (`modalScopeOf`). */
  interface ModalScope {
    /**
     * Where an element sits: `inside` the dialog's flat tree, which stays
     * live; an `ancestor` the dialog sits under, through shadow hosts, walked
     * to reach it and never listed; or `outside`, which is inert.
     */
    readonly placeOf: (el: Element) => 'inside' | 'ancestor' | 'outside';
  }

  /**
   * Everything outside the modal dialog on top is inert (HTML's "blocked by a
   * modal dialog"), as Chrome's tree drops it, though it still paints: the
   * page behind, a lower modal dialog, a popover opened outside the dialog,
   * and a frame's whole document, which the engine then never enters. What
   * stays is the dialog and its flat-tree descendants, light children slotted
   * into it from outside its shadow root included. Its ancestors drop out of
   * the tree too, but are walked, since the dialog and those slotted children
   * are reached through them. Undefined when no modal dialog is open, or when
   * none can be told to be on top (`topModalOf`).
   */
  const modalScopeOf = (doc: Document): ModalScope | undefined => {
    const dialog = topModalOf(doc, openModalDialogsIn(doc));
    if (dialog === undefined) return undefined;
    const ancestors = new Set<Element>();
    for (let up = parentOrHostOf(dialog); up !== null; up = parentOrHostOf(up)) ancestors.add(up);
    return { placeOf: (el) => (ancestors.has(el) ? 'ancestor' : isInFlatTree(el, dialog) ? 'inside' : 'outside') };
  };

  /** A closed select has no option boxes; explicit exclusions still remove choices it does not offer. */
  const isOfferedOption = (option: HTMLOptionElement): boolean => {
    if (isSkippedContent(option)) return false;
    for (let current: Element | null = option; current !== null && tagOf(current).toLowerCase() !== 'select'; current = parentOrHostOf(current)) {
      if (hidesSubtree(current, styleOf(current))) return false;
    }
    return true;
  };

  /** Smallest side, in CSS pixels, an empty box must have to be worth reporting. */
  const MIN_BOX_SIDE = 12;

  /** True when a computed style paints something a person can see. */
  const hasPaint = (style: CSSStyleDeclaration): boolean => {
    if (style.backgroundImage !== 'none' && style.backgroundImage !== '') return true;
    // A fully transparent color serializes with a zero alpha component.
    const background = style.backgroundColor;
    if (background !== '' && background !== 'transparent' && !/,\s*0\)$/.test(background)) {
      return true;
    }
    if (parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none') return true;
    const sides = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'];
    const styles = ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'];
    for (let index = 0; index < sides.length; index += 1) {
      const width = parseFloat(style[sides[index]! as 'borderTopWidth']);
      const kind = style[styles[index]! as 'borderTopStyle'];
      if (width > 0 && kind !== 'none' && kind !== 'hidden') return true;
    }
    return false;
  };

  /**
   * True when an element is an empty painted rectangle: no children, no text,
   * no role, no name, and yet plainly visible, because it has a border, an
   * outline, or a background of its own.
   *
   * This is the one element class defined by being empty. A drop zone, a canvas,
   * a chart placeholder, a colour swatch: a person sees a rectangle and can aim
   * at it, so a tree that omits it cannot describe the page it is describing.
   * `dragTo` in particular has no usable destination without it.
   *
   * The size floor and the paint requirement are what keep this from admitting
   * every layout div: a spacer, a clearfix, or a zero-alpha wrapper paints
   * nothing and is not something anyone can point at.
   */
  const isVisibleEmptyBox = memoized((el: Element): boolean => {
    const style = styleOf(el);
    if (style === undefined) return false;
    if (el.children.length > 0) return false;
    const explicit = (getAttr(el, 'role') ?? '').trim();
    if (explicit !== '') return false;
    if (directTextOf(el) !== '') return false;
    const rect = rectOf(el);
    if (rect.width < MIN_BOX_SIDE || rect.height < MIN_BOX_SIDE) return false;
    return hasPaint(style);
  });

  /**
   * Reduces a link target to origin and path, dropping userinfo, query, and
   * fragment, which routinely carry tokens. A dropped query or fragment
   * leaves `?…` or `#…` behind, so the value never reads as the whole
   * target when it is not; a URL path never holds a literal `…`, since the
   * URL parser percent-encodes it. `mailto:` and `tel:` keep their scheme in
   * place of an origin; `blob:` keeps its inner URL, reduced the same way, or
   * becomes `blob:…` when that has no origin. Any other scheme with no
   * origin (`data:`, `javascript:`) carries its payload as its path, a whole
   * file or script, so it is reduced to `scheme:…`. The path is whole
   * otherwise: the harness bounds what it renders after redaction, and marks
   * what it cuts. The Electron engine has a copy, `originAndPath` in
   * `packages/electron/src/fields.ts`: a change to what either hides belongs
   * in both.
   */
  const originAndPath = (value: string, base: string): string => {
    const elided = (query: boolean, fragment: boolean): string => `${query ? '?…' : ''}${fragment ? '#…' : ''}`;
    try {
      const url = new URL(value, base);
      const rest = `${url.pathname}${elided(url.search !== '', url.hash !== '')}`;
      if (url.protocol === 'blob:') {
        const inner = URL.canParse(url.pathname) ? new URL(url.pathname) : null;
        return inner === null || inner.origin === 'null' ? 'blob:…' : `blob:${inner.origin}${inner.pathname}${elided(url.search !== '', url.hash !== '')}`;
      }
      if (url.origin !== 'null') return `${url.origin}${rest}`;
      if (url.protocol === 'mailto:' || url.protocol === 'tel:') return `${url.protocol}${rest}`;
      return `${url.protocol}…`;
    } catch {
      const [beforeFragment = '', ...fragment] = value.split('#');
      const [path = '', ...query] = beforeFragment.split('?');
      return `${path}${elided(query.join('?') !== '', fragment.join('#') !== '')}`;
    }
  };

  // A form answers `children` with its control of that name, so the walks ask the prototype's own getter.
  const elementChildren = Object.getOwnPropertyDescriptor(Element.prototype, 'children')?.get;
  const childrenOf = (parent: Element | ShadowRoot): Element[] =>
    Array.from(parent instanceof Element && elementChildren !== undefined ? (elementChildren.call(parent) as HTMLCollection) : parent.children);

  /** Attributes that name an element rather than describe where it sits. */
  const NAMING_ATTRIBUTES = [options.testIdAttribute, 'name'];

  /**
   * A document-unique attribute selector for one element, when it has one.
   *
   * A test ID names an element by definition; a form control's `name` names it
   * because the server reads it, which is also why it outlives redesigns. Ids
   * are deliberately absent: a framework that mints them per render
   * (`#firstName-aepj7PyFWSmXAkB8bb91h`) would make every selector single-use.
   */
  const namedSelectorOf = (el: Element): string | null => {
    for (const attribute of NAMING_ATTRIBUTES) {
      const value = getAttr(el, attribute);
      if (value === null || value === '') continue;
      const selector = `[${attribute}="${value.replace(/["\\]/g, '\\$&')}"]`;
      let unique: boolean;
      try {
        unique = ownerDocOf(el).querySelectorAll(selector).length === 1;
      } catch {
        continue;
      }
      if (unique) return selector;
    }
    return null;
  };

  /**
   * Path to one element in its own document, and whether anything along it names
   * the element rather than counting positions to it.
   *
   * The walk stops at the first ancestor something names, so an anchored path is
   * only positional *below* that ancestor. An unanchored path is positional all
   * the way from `body`, which makes it fragile for a reason that has nothing to
   * do with the element: a chat widget, a consent frame, or a portal appended
   * anywhere above shifts every `nth-child` index beneath it.
   *
   * Each `namedSelectorOf` probe is a document-wide `querySelectorAll`, so this
   * is deliberately not called for every node of a tree walk; see `projection`.
   */
  const pathTo = (el: Element): { selector: string; anchored: boolean } => {
    const named = namedSelectorOf(el);
    if (named !== null) return { selector: named, anchored: true };
    const parts: string[] = [];
    let current: Element | null = el;
    while (current !== null && tagOf(current).toLowerCase() !== 'html') {
      const parent: Element | null = parentElOf(current);
      if (parent === null) break;
      const index = childrenOf(parent).indexOf(current) + 1;
      parts.unshift(`${tagOf(current).toLowerCase()}:nth-child(${index})`);
      const anchor = namedSelectorOf(parent);
      if (anchor !== null) return { selector: `${anchor} > ${parts.join(' > ')}`, anchored: true };
      current = parent;
    }
    return { selector: parts.join(' > '), anchored: false };
  };

  /**
   * The selector of one iframe. It can be positional or local to a shadow
   * root, so a recorder must verify it against the observed frame before
   * using it in a test. Only frames pay for the document-wide queries.
   *
   * A selector stops at a shadow root, so an iframe inside one is found
   * through its host when the engine asked for a registry: the host's path in the document, then, for each shadow
   * root on the way, the positions from that root down, joined by ` >>> `
   * (the engine walks it back). Two components with the same
   * inside keep their iframes apart.
   */
  const frameSelectorOf = (el: Element): string => {
    if (options.registry === undefined) return pathTo(el).selector;
    const segments: string[] = [];
    let at = el;
    for (let root = rootNodeOf(at); root instanceof ShadowRoot; root = rootNodeOf(at)) {
      const steps: string[] = [];
      for (let current: Element | null = at; current !== null; current = parentElOf(current)) {
        const parent = parentElOf(current);
        const siblings = parent === null ? childrenOf(root) : childrenOf(parent);
        steps.unshift(`${tagOf(current).toLowerCase()}:nth-child(${siblings.indexOf(current) + 1})`);
      }
      segments.unshift(steps.join(' > '));
      at = root.host;
    }
    segments.unshift(pathTo(at).selector);
    return segments.join(' >>> ');
  };

  /**
   * The role both read modes report for one element.
   *
   * A tree walk and a single-node re-read have to agree: the runner acts on a
   * node it selected from an observation by re-reading that node and requiring
   * the same signature, so a role the walk invents and the re-read does not
   * makes the node unactionable. Anything the walk used to attach after the fact
   * belongs here instead.
   */
  const roleOf = (el: Element, tag: string): string | null => {
    const implicit = implicitRole(el);
    if (implicit !== null) return implicit;
    if (tag === 'iframe') return 'iframe';
    return isVisibleEmptyBox(el) ? 'box' : null;
  };

  /**
   * The roles WAI-ARIA 1.2 lets `aria-disabled` apply to, the same list
   * Playwright's `toBeDisabled` consults. Widgets and the composites that hold
   * them; a plain container or text takes no disabled state.
   */
  const ARIA_DISABLED_ROLES = [
    'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar',
    'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar',
    'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox',
    'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem',
  ];

  /** The parent `aria-disabled` inherits across: the tree parent, or the host at a shadow root. */
  const parentOrHostOf = (el: Element): Element | null => {
    if (parentElOf(el) !== null) return parentElOf(el);
    const root = rootNodeOf(el);
    return root instanceof ShadowRoot ? root.host : null;
  };

  /**
   * What the nearest `aria-disabled` on the element or above it says
   * (WAI-ARIA: the state applies to every descendant), across shadow
   * boundaries, `false` cutting the chain. Memoized so a subtree under one
   * disabled ancestor costs one walk, not one per node.
   */
  const ariaDisabledInChain = memoized((el: Element): boolean => {
    const attribute = (getAttr(el, 'aria-disabled') ?? '').toLowerCase();
    if (attribute === 'true') return true;
    if (attribute === 'false') return false;
    const parent = parentOrHostOf(el);
    return parent === null ? false : ariaDisabledInChain(parent);
  });

  /**
   * The disabled state a person meets, not the attribute the element carries.
   * `:disabled` is the browser's answer for a form control: its own attribute,
   * a disabled fieldset above it (except inside that fieldset's first legend),
   * a disabled optgroup. An `aria-disabled="true"` on the element counts for
   * any role; inherited from an ancestor, it reaches the roles the state
   * applies to, as Playwright reads it.
   */
  const isDisabled = (el: Element): boolean => {
    if (elMatches(el, ':disabled')) return true;
    if (ariaBoolean(el, 'aria-disabled') === true) return true;
    const role = implicitRole(el);
    return role !== null && ARIA_DISABLED_ROLES.indexOf(role) !== -1 && ariaDisabledInChain(el);
  };

  /** The roles that take `aria-readonly`, as Playwright's `getReadonly` lists them. */
  const ARIA_READONLY_ROLES = [
    'checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox',
    'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid',
  ];

  /**
   * Whether the element is read-only, as Playwright's `getReadonly` reads it:
   * an input, textarea, or select by its own `readonly` attribute alone; an
   * `aria-readonly` role by that attribute, case folded (an editing host by
   * its ARIA role, not the textbox it reads as); an editing host (or any
   * element inside one) otherwise never. Null for anything else, which has no
   * read-only state: Playwright's `toBeEditable` throws on it.
   */
  const readOnlyOf = (el: Element, tag: string, role: string | null): boolean | null => {
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return hasAttribute.call(el, 'readonly');
    // Playwright reads `aria-readonly` by the element's ARIA role, and an
    // editing host with no ARIA role is editable whatever that attribute says.
    const ariaRole = isEditingHost(el) ? ariaRoleOf(el) : role;
    if (ariaRole !== null && ARIA_READONLY_ROLES.indexOf(ariaRole) !== -1) {
      return (getAttr(el, 'aria-readonly') ?? '').toLowerCase() === 'true';
    }
    if (el instanceof HTMLElement && el.isContentEditable) return false;
    return null;
  };

  /**
   * Whether the element holds nothing, as Playwright's `toBeEmpty` reads it:
   * an input or textarea by its value, as it is, so a space is not empty; any
   * other element by its text content trimmed, hidden text included. Known by
   * name, not `instanceof`, as Playwright does: an input adopted from another
   * frame keeps that frame's prototype, and reading its empty text content
   * instead would pass a filled field. Null on a secure field, whose value is
   * withheld.
   */
  const emptyOf = (el: Element, secure: boolean): boolean | null => {
    if (secure) return null;
    if (isHtml(el) && (localOf(el) === 'input' || localOf(el) === 'textarea')) {
      return (el as HTMLInputElement | HTMLTextAreaElement).value === '';
    }
    return textContentOf(el).trim() === '';
  };

  /** The level of an element that reads as `role`, for the roles `aria-level` applies to, as Playwright's role selector reads one, which web()'s role queries run on; null for any other. */
  const levelOf = (el: Element, tag: string, role: string | null): number | null => {
    if (role !== 'heading' && role !== 'listitem' && role !== 'row' && role !== 'treeitem') return null;
    // A heading tag's own level wins over `aria-level`.
    if (role === 'heading' && /^h[1-6]$/.test(tag)) return Number(tag.slice(1));
    const ariaLevel = Number.parseInt(getAttr(el, 'aria-level') ?? '', 10);
    // A role="heading" with no aria-level has no level a query can ask for, as in Playwright's role selector.
    return Number.isInteger(ariaLevel) && ariaLevel > 0 ? ariaLevel : null;
  };

  const describe = (el: Element, style = styleOf(el)): RawNodeData => {
    const tag = tagOf(el).toLowerCase();
    const autocomplete = (getAttr(el, 'autocomplete') ?? '').toLowerCase();

    let value: string | null = null;
    let checked: boolean | null = null;
    let selectedState: boolean | null = null;
    if (el instanceof HTMLInputElement) {
      // A checkbox or radio submits its value attribute (`on` by default)
      // whatever its checked state, so a locator read reports both; the tree
      // drops that token as it drops an option's.
      const checkable = el.type === 'checkbox' || el.type === 'radio';
      if (checkable) checked = el.checked;
      if (!checkable || projection.checkableValue) value = el.value;
    } else if (el instanceof HTMLTextAreaElement) {
      value = el.value;
    } else if (el instanceof HTMLSelectElement) {
      value = el.value;
    } else if (el instanceof HTMLOptionElement) {
      selectedState = el.selected;
      value = el.value;
    } else if (isEditingHost(el)) {
      // An editor's document is its value, as a textarea's text is: kept as
      // rendered, spaces and newlines included. An empty editor renders
      // `<p><br></p>`, which innerText reads as a newline, so a document with
      // no text nodes, or with only markup whitespace that renders as that one
      // newline, is an empty value; typed spaces are text nodes and stay. The
      // zero-width no-break space Slate and Quill pad an empty line with
      // renders nothing, so it is no text either. Cut like text in the
      // model-bound projection.
      const rendered = textOf(el).replace(/﻿/g, '');
      const text = textContentOf(el).replace(/﻿/g, '');
      value = text === '' || (text.trim() === '' && rendered === '\n') ? '' : rendered;
      if (projection.textLimit !== null) value = value.slice(0, projection.textLimit);
    } else if (
      projection.rangeValue && RANGE_ROLES.indexOf(implicitRole(el) ?? '') !== -1 &&
      // A form control adopted from another frame fails the `instanceof` checks above; it is not a range widget.
      ['input', 'textarea', 'select', 'option'].indexOf(tag) === -1
    ) {
      value = rangeValueOf(el);
    }
    // A native control's state is the control's, as Playwright reads it: a
    // stale aria-checked on a checkbox or aria-selected on an option says
    // nothing about what the browser will submit. ARIA fills in only where the
    // element has no native state.
    if (checked === null) checked = ariaBoolean(el, 'aria-checked');
    if (selectedState === null) selectedState = ariaBoolean(el, 'aria-selected');

    const disabled = isDisabled(el);

    const expanded = ariaBoolean(el, 'aria-expanded');
    const pressed = ariaBoolean(el, 'aria-pressed');
    // Matched against the shared selector rather than re-derived from tag and
    // type, so this node's `secure` flag and the screenshot mask agree by
    // construction.
    const secure = elMatches(el, options.secureFieldSelector);
    let selection: string | null = null;
    if (focusedElement === el && !secure) {
      selection = selectedTextOf(el);
      if (selection !== null && projection.textLimit !== null) selection = selection.slice(0, projection.textLimit);
    }

    let inputPurpose: RawNodeData['inputPurpose'] = 'none';
    if (secure) inputPurpose = 'password';
    else if (autocomplete === 'username') inputPurpose = 'username';
    else if (autocomplete === 'current-password' || autocomplete === 'new-password') {
      inputPurpose = 'password';
    } else if (autocomplete === 'one-time-code') inputPurpose = 'one-time-code';

    const attributes: Record<string, string> = Object.create(null);
    for (const attribute of Array.from(attributesOf(el))) {
      if (
        projection.attributes === null ||
        projection.attributes.indexOf(attribute.name) !== -1 ||
        attribute.name.startsWith('aria-')
      ) {
        if (secure && attribute.name === 'value') continue;
        // Observations expose href origin and path only: query strings and
        // fragments routinely carry tokens.
        if (projection.redactHref && attribute.name === 'href') {
          attributes[attribute.name] = originAndPath(attribute.value, ownerDocOf(el).baseURI);
          continue;
        }
        attributes[attribute.name] = attribute.value;
      }
    }

    let text: string;
    if (secure) text = '';
    else if (projection.lineText) text = lineTextOf(el);
    // innerText leaves out the text of a `visibility: hidden` element, which it still lays out; its text content is
    // what a browser's text query reads, as innerText itself answers for an element that is not rendered at all. Only
    // `visibility` takes this way: a box with no size (a `<body>` whose content is all positioned) still has
    // innerText, and its text content would carry the source of its inline scripts and styles.
    else if (style === undefined || style.visibility !== 'visible') text = paintableTextOf(el);
    else text = textOf(el);
    if (projection.textLimit !== null) text = text.slice(0, projection.textLimit);

    let name = reportedName(el, accessibleName(el));
    if (projection.nameLimit !== null && name !== null) name = name.slice(0, projection.nameLimit);
    // A secure field withholds its value, never its labels: a password field is still found by its label.
    const labels = labelsOf(el);
    const isDocumentRoot = projection.documentRoot && tag === 'html';
    if (isDocumentRoot) name = ownerDocOf(el).title;

    // No layout box at all (`display: none`, an empty `display: contents`) is
    // no rect, as Playwright's `boundingBox()` answers null; a box with no
    // size, or one `visibility: hidden` keeps, is still a rect.
    const rawRect = rectOf(el);
    const rect = rawRect.width > 0 || rawRect.height > 0 || clientRectsOf(el).length > 0 ? rawRect : null;
    // `getBoundingClientRect()` returns viewport CSS pixels (scaled by effective CSS zoom and transforms),
    // whereas computed border widths are in unscaled element CSS pixels. Read axis scales from CSS
    // `scale` and `transform` matrices (never AABB width/height ratios, which skew inflates).
    const zoom = cssZoomOf(el);
    const rawBorderLeft = Number.parseFloat(style?.borderLeftWidth ?? '') || 0;
    const rawBorderTop = Number.parseFloat(style?.borderTopWidth ?? '') || 0;
    const rawBorderRight = Number.parseFloat(style?.borderRightWidth ?? '') || 0;
    const rawBorderBottom = Number.parseFloat(style?.borderBottomWidth ?? '') || 0;
    let borderLeft = rawBorderLeft * zoom;
    let borderTop = rawBorderTop * zoom;
    if (rect !== null && (rawBorderLeft > 0 || rawBorderTop > 0 || rawBorderRight > 0 || rawBorderBottom > 0)) {
      const [ma, mb, mc, md] = transformMatrixOf(el);
      const eps = 1e-4;
      if (Math.abs(mb) < eps && Math.abs(mc) < eps) {
        borderLeft = (ma < 0 ? rawBorderRight : rawBorderLeft) * Math.abs(ma) * zoom;
        borderTop = (md < 0 ? rawBorderBottom : rawBorderTop) * Math.abs(md) * zoom;
      } else if (Math.abs(ma) < eps && Math.abs(md) < eps) {
        borderLeft = (mc < 0 ? rawBorderBottom : rawBorderTop) * Math.abs(mc) * zoom;
        borderTop = (mb < 0 ? rawBorderRight : rawBorderLeft) * Math.abs(mb) * zoom;
      }
    }
    const role = isDocumentRoot ? 'document' : roleOf(el, tag);
    const level = levelOf(el, tag, role);

    return {
      role,
      name,
      labels,
      text,
      value: secure ? null : value,
      selection,
      inputPurpose,
      states: {
        checked,
        disabled,
        selected: selectedState,
        expanded,
        pressed,
        focused: focusedElement === el,
        hidden: isHidden(el),
        secure,
        readonly: readOnlyOf(el, tag, role),
        empty: projection.emptyState ? emptyOf(el, secure) : null,
      },
      level,
      attributes,
      testId: getAttr(el, options.testIdAttribute),
      rect: rect === null ? null : { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      origin: rect === null || (borderLeft === 0 && borderTop === 0) ? null : { x: rect.x + borderLeft, y: rect.y + borderTop },
    };
  };

  /**
   * Where an iframe's content box, the box its document's viewport fills,
   * sits inside its border box: past the border and the padding. A node of
   * that document is measured against its own viewport, and placed in this
   * one's through it.
   */
  const frameInsetOf = (el: Element, style: CSSStyleDeclaration | undefined): FrameInset => {
    const left = parseFloat(style?.paddingLeft ?? '') || 0;
    const top = parseFloat(style?.paddingTop ?? '') || 0;
    const right = parseFloat(style?.paddingRight ?? '') || 0;
    const bottom = parseFloat(style?.paddingBottom ?? '') || 0;
    return {
      x: el.clientLeft + left,
      y: el.clientTop + top,
      width: Math.max(0, el.clientWidth - left - right),
      height: Math.max(0, el.clientHeight - top - bottom),
    };
  };

  // The conditional return type resolves per call site; inside the body the
  // discriminant narrows the value but not the generic, hence the casts.
  if (options.mode.kind === 'hidden') return isHidden(element) as SemanticResult<Mode, Registry>;
  if (options.mode.kind === 'frameInset') return frameInsetOf(element, styleOf(element)) as SemanticResult<Mode, Registry>;
  if (options.mode.kind === 'node') {
    return describe(element) as SemanticResult<Mode, Registry>;
  }

  const maxNodes = options.mode.maxNodes;
  const nodes: RawObservedNode[] = [];
  const elements: Element[] = [];
  const ids: string[] = [];
  /** Each listed iframe's window, by the node's `frame` index: an engine's protocol answers a window as its frame. */
  const frames: (Window | null)[] = [];
  const idSeed = options.mode.idSeed;
  let nextId = idSeed;
  let truncated = false;

  // The engine's node operations find an element again by its id, for as long as it lives in this document. An
  // entry goes when the browser collects its element, so a page that re-renders for hours keeps none for the dead.
  // What drops it rides on the map, so the two are published as one value and a later read finds both or neither.
  type Refs = Map<string, WeakRef<Element>> & { collected: FinalizationRegistry<string> };
  const registry = ((): Refs | undefined => {
    if (options.registry === undefined) return undefined;
    const REGISTRY_KEY = Symbol.for(options.registry);
    const kept = Reflect.get(globalThis, REGISTRY_KEY) as Refs | undefined;
    if (kept !== undefined) return kept;
    const refs = new Map<string, WeakRef<Element>>();
    const collected = new FinalizationRegistry<string>((id) => {
      if (refs.get(id)?.deref() === undefined) refs.delete(id);
    });
    const made = Object.assign(refs, { collected });
    Object.defineProperty(globalThis, REGISTRY_KEY, { value: made, enumerable: false, configurable: false, writable: false });
    return made;
  })();
  const observation = (): RawObservation => (registry === undefined ? { nodes, ids, truncated, elements } : { nodes, ids, truncated, frames });
  // The id lives on the element itself under a registry symbol: invisible to
  // application code (no attribute, no enumerable property), gone with the
  // element, and readable by every later observation of the same document.
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const PLACEHOLDER_REF_KEY = Symbol.for('e2e.observation.placeholderRef');
  const register = (el: Element, id: string): string => {
    if (registry !== undefined && registry.get(id)?.deref() !== el) {
      // Registered before it is kept: an entry in the map always has what drops it.
      registry.collected.register(el, id);
      registry.set(id, new WeakRef(el));
    }
    return id;
  };
  const stamp = (el: Element): string => {
    const carrier = el as Element & { [REF_KEY]?: string };
    let id = carrier[REF_KEY];
    if (id === undefined) {
      id = `n${String(nextId)}`;
      nextId += 1;
      carrier[REF_KEY] = id;
    }
    return register(el, id);
  };
  const stampPlaceholder = (el: Element): string => {
    const carrier = el as Element & { [REF_KEY]?: string; [PLACEHOLDER_REF_KEY]?: string };
    const existing = carrier[REF_KEY] ?? carrier[PLACEHOLDER_REF_KEY];
    if (existing !== undefined) return register(el, existing);
    const id = `r${String(idSeed)}`;
    carrier[PLACEHOLDER_REF_KEY] = id;
    return register(el, id);
  };

  const include = (el: Element, parent: number, style = styleOf(el)): number => {
    const data = describe(el, style);
    nodes.push({ ...data, parent });
    if (registry === undefined) elements.push(el);
    ids.push(stamp(el));
    return nodes.length - 1;
  };

  const markFrame = (node: RawObservedNode, el: Element, style: CSSStyleDeclaration | undefined): void => {
    node.frameSelector = frameSelectorOf(el);
    node.frameInset = frameInsetOf(el, style);
    if (registry === undefined) return;
    node.frame = frames.length;
    frames.push((el as HTMLIFrameElement).contentWindow);
  };

  /**
   * What a slotted element takes from the shadow tree that draws it: the
   * elements between its slot and the host are above it in the flat tree and
   * are no ancestors of it in the document.
   */
  const slotPathOf = (el: Element): { readonly dropped: boolean; readonly ariaHidden: boolean } => {
    let dropped = false;
    let ariaHidden = false;
    const host = parentElOf(el);
    for (let at = slotOf(el); at !== null && at !== host; at = flatParentOf(at)) {
      dropped ||= hidesSubtree(at, styleOf(at));
      ariaHidden ||= (getAttr(at, 'aria-hidden') ?? '').toLowerCase() === 'true';
    }
    return { dropped, ariaHidden };
  };

  if (options.mode.kind === 'all') {
    const { keep } = options;
    const { filter, countSkipped = false } = options.mode;
    /**
     * Marks what a role query reads of a listed node beside its states: whether
     * it is out of the accessibility tree, whether it is mixed, and for an
     * editing host its tag's role with the name and level that role reads
     * (`ariaRead`), which Playwright's role selector finds it by though the
     * tree lists it as a textbox.
     */
    const markRoleRead = (node: RawObservedNode & AriaRead, el: Element, ariaHidden: boolean): void => {
      if (ariaHidden || ((isHidden(el) || styleOf(el)?.display === 'contents') && isHiddenForAria(el))) node.ariaHidden = true;
      const ariaRole = ariaRoleOf(el);
      if (isMixed(el, ariaRole ?? node.role)) node.mixed = true;
      if (ariaRole !== node.role) {
        const raw = ariaRole === null ? null : nameAs(el, ariaRole, true);
        const name = reportedName(el, raw);
        node.ariaRead = {
          role: ariaRole,
          name,
          ...(raw !== name ? { rawName: raw } : {}),
          level: ariaRole === null ? null : levelOf(el, tagOf(el).toLowerCase(), ariaRole),
        };
        return;
      }
      if (node.role === null) return;
      // Observation trees name `listitem`, `status`, and `alert` from their text content and skip hidden or ARIA-renamed `<label>` / native captions;
      // W3C accname and Playwright role queries follow Playwright precedence for those, native submit/reset/button/file inputs, and display:contents wrappers.
      const caption = namingChildOf(el);
      const needsAccname = (target: Element): boolean =>
        isReferenceHidden(target)
        || hasAttribute.call(target, 'aria-label')
        || hasAttribute.call(target, 'aria-labelledby')
        || hasAttribute.call(target, 'title')
        || (((target as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements?.length ?? 0) > 0);
      if (
        prohibitsName(node.role)
        || (isPlaceholderNamed(el, node.role) && (hasAttribute.call(el, 'aria-placeholder') || (isEditingHost(el) && editorPlaceholderOf(el) !== null)))
        || (NAME_FROM_CONTENT_ROLES.has(node.role) && !ACCNAME_CONTENT_ROLES.has(node.role))
        || associatedLabels(el).some(needsAccname)
        || (caption !== undefined && needsAccname(caption))
        || (el instanceof HTMLInputElement && (el.type === 'file' || el.type === 'button' || el.type === 'submit' || el.type === 'reset'))
        || styleOf(el)?.display === 'contents'
      ) {
        const raw = nameAs(el, node.role, true);
        const name = reportedName(el, raw);
        if (name !== node.name || raw !== name) {
          node.ariaRead = { role: node.role, name, ...(raw !== name ? { rawName: raw } : {}), level: node.level };
        }
        return;
      }
      const raw = accessibleName(el);
      if (raw !== node.name) {
        node.ariaRead = { role: node.role, name: node.name, rawName: raw, level: node.level };
      }
    };
    if (filter !== undefined) {
      // Candidate-filtered locator read: skips getComputedStyle, describe, and
      // serialization for elements that cannot match the query.
      const slotAriaHiddenOf = (el: Element): boolean => {
        const host = parentElOf(el);
        for (let at = slotOf(el); at !== null && at !== host; at = flatParentOf(at)) {
          if ((getAttr(at, 'aria-hidden') ?? '').toLowerCase() === 'true') return true;
        }
        return false;
      };
      const isDropped = memoized((el: Element): boolean => {
        if (hidesSubtree(el, styleOf(el))) return true;
        if (slotPathOf(el).dropped) return true;
        const parent = parentOrHostOf(el);
        return parent !== null && isDropped(parent);
      });
      const collectTextPatterns = (current: AllCandidateFilter, into: TextFilterPattern[]): void => {
        if (current.kind === 'text') into.push(current.pattern);
        else if (current.kind === 'any') for (const sub of current.filters) collectTextPatterns(sub, into);
      };
      const textPatterns: TextFilterPattern[] = [];
      collectTextPatterns(filter, textPatterns);
      const textKeep = new Set<Element>();
      if (textPatterns.length > 0) {
        const normalizeText = (raw: string): string => raw.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
        const textCache = new Map<Node, string>();
        const head = ownerDocOf(element).head;
        const skipTextEl = (el: Element): boolean => {
          const name = nodeNameOf(el);
          return name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(el));
        };
        const domTextOf = (root: Node): string => {
          const cached = textCache.get(root);
          if (cached !== undefined) return cached;
          let full = '';
          if (root.nodeType === 1) {
            const el = root as Element;
            if (skipTextEl(el)) {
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
            else if (child.nodeType === 1) full += domTextOf(child);
          }
          if (root.nodeType === 1) { const open = openShadowOf(root as Element); if (open !== null) full += domTextOf(open); }
          textCache.set(root, full);
          return full;
        };
        for (const pattern of textPatterns) {
          let test: (full: string) => boolean;
          if (pattern.kind === 'regexp') {
            const re = new RegExp(pattern.source, pattern.flags);
            test = (full) => {
              re.lastIndex = 0;
              return re.test(full);
            };
          } else if (pattern.exact) {
            const needle = normalizeText(pattern.value);
            test = (full) => normalizeText(full) === needle;
          } else {
            const needle = normalizeText(pattern.value).toLowerCase();
            test = (full) => normalizeText(full).toLowerCase().includes(needle);
          }
          const walkText = (root: Element): boolean => {
            let anyChild = false;
            for (let child = firstElChild(root); child !== null; child = nextElSibling(child)) {
              if (walkText(child)) anyChild = true;
            }
            const open = openShadowOf(root);
            if (open !== null) {
              for (let child = open.firstElementChild; child !== null; child = nextElSibling(child)) {
                if (walkText(child)) anyChild = true;
              }
            }
            const closed = closedShadowRoots?.get(root);
            if (closed !== undefined) {
              for (let child = closed.firstElementChild; child !== null; child = nextElSibling(child)) walkText(child);
            }
            const selfMatches = !skipTextEl(root) && test(domTextOf(root));
            if (selfMatches && !anyChild) textKeep.add(root);
            return selfMatches || anyChild;
          };
          walkText(element);
        }
      }
      const testIdMatchers = new Map<AllCandidateFilter, (raw: string) => boolean>();
      const collectTestIdMatchers = (current: AllCandidateFilter): void => {
        if (current.kind === 'testId' && current.pattern !== undefined) {
          const { pattern } = current;
          if (pattern.kind === 'string') {
            testIdMatchers.set(current, (raw) => raw === pattern.value);
          } else {
            const re = new RegExp(pattern.source, pattern.flags);
            testIdMatchers.set(current, (raw) => {
              re.lastIndex = 0;
              return re.test(raw);
            });
          }
        } else if (current.kind === 'any') {
          for (const sub of current.filters) collectTestIdMatchers(sub);
        }
      };
      collectTestIdMatchers(filter);
      const matchesSingle = (current: AllCandidateFilter, el: Element, tag: string, listed: boolean): boolean => {
        switch (current.kind) {
          case 'role': {
            if (!listed) return false;
            const ariaRole = ariaRoleOf(el);
            if (ariaRole !== null) return ariaRole === current.role;
            if (tag === 'address' && explicitRole(el) === null) return false;
            if (isEditingHost(el)) return false;
            if (tag === 'iframe') return current.role === 'iframe';
            return current.role === 'box' && isVisibleEmptyBox(el);
          }
          case 'label':
            return (
              hasAttribute.call(el, 'aria-label') ||
              hasAttribute.call(el, 'aria-labelledby') ||
              labelledByElementsOf(el) !== null ||
              ((el as Element & { labels?: NodeListOf<HTMLLabelElement> | null }).labels?.length ?? 0) > 0
            );
          case 'testId': {
            const raw = getAttr(el, options.testIdAttribute);
            if (raw === null) return false;
            const matcher = testIdMatchers.get(current);
            return matcher === undefined ? true : matcher(raw);
          }
          case 'placeholder':
            return hasAttribute.call(el, 'placeholder');
          case 'displayValue':
            return (
              (el instanceof HTMLInputElement && el.type !== 'checkbox' && el.type !== 'radio') ||
              el instanceof HTMLTextAreaElement ||
              el instanceof HTMLSelectElement
            );
          case 'text':
            return textKeep.has(el);
          case 'keep':
            return keep?.has(el) === true;
          case 'any':
            return current.filters.some((sub) => matchesSingle(sub, el, tag, listed));
        }
      };
      const matchesCandidate = (el: Element, tag: string, listed: boolean): boolean => matchesSingle(filter, el, tag, listed);
      let rootPlaceholder = false;
      const includeCandidate = (el: Element, parent: number, tag: string, ariaHidden: boolean): number | undefined => {
        const style = styleOf(el);
        // A role query reads hidden as the accessibility tree does, so a box with no size stays a candidate while display:contents checks ARIA-visible descendants.
        if (filter.kind === 'role' && (isHidden(el) || style?.display === 'contents') && isHiddenForAria(el)) return undefined;
        if (nodes.length >= maxNodes + (rootPlaceholder ? 1 : 0)) {
          truncated = true;
          return undefined;
        }
        const index = include(el, parent, style);
        const node = nodes[index]!;
        markRoleRead(node, el, ariaHidden);
        if (node.states.hidden && !isDropped(el) && isDrawnByLabel(el, style)) node.states.hidden = false;
        if (tag === 'iframe') markFrame(node, el, style);
        return index;
      };
      const rootTag = tagOf(element).toLowerCase();
      const rootAriaHidden = (getAttr(element, 'aria-hidden') ?? '').toLowerCase() === 'true';
      let rootIncluded = false;
      if (!(filter.kind === 'role' && rootAriaHidden) && matchesCandidate(element, rootTag, true)) {
        rootIncluded = includeCandidate(element, -1, rootTag, rootAriaHidden) !== undefined;
      }
      if (!rootIncluded) {
        rootPlaceholder = true;
        // Placeholder root avoids calling documentElement.innerText on every filtered locate.
        const placeholder: RawObservedNode = {
          parent: -1,
          role: null,
          name: null,
          labels: null,
          text: null,
          value: null,
          selection: null,
          inputPurpose: 'none',
          states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: true, secure: false, readonly: null, empty: null },
          level: null,
          attributes: Object.create(null) as Record<string, string>,
          testId: null,
          rect: null,
          origin: null,
        };
        if (rootAriaHidden) placeholder.ariaHidden = true;
        nodes.push(placeholder);
        if (registry === undefined) elements.push(element);
        // Keep the placeholder outside the [idSeed, idSeed + maxNodes) candidate ID allocation so filtered reads never
        // stamp maxNodes + 1 fresh IDs and collide with the next read's idSeed.
        ids.push(stampPlaceholder(element));
      }
      // Counting skipped elements rules out stopping at an aria-hidden subtree or the last selector match.
      let visited = 1;
      if (!countSkipped && filter.kind === 'role' && rootAriaHidden) return observation() as SemanticResult<Mode, Registry>;
      let remaining = -1;
      if (!countSkipped && filter.kind === 'keep') {
        if (keep === undefined || keep.size === 0) return observation() as SemanticResult<Mode, Registry>;
        remaining = keep.size - (keep.has(element) ? 1 : 0);
      } else if (!countSkipped && filter.kind === 'text') {
        if (textKeep.size === 0) return observation() as SemanticResult<Mode, Registry>;
        remaining = textKeep.size - (textKeep.has(element) ? 1 : 0);
      }
      if (remaining === 0) return observation() as SemanticResult<Mode, Registry>;
      const walkFiltered = (el: Element, parent: number, aboveUnread: boolean, aboveAriaHidden: boolean): void => {
        if (truncated || remaining === 0) return;
        const tag = tagOf(el).toLowerCase();
        const unread = aboveUnread || SKIP_TAGS.indexOf(tag) !== -1;
        const ariaHidden = aboveAriaHidden || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' || slotAriaHiddenOf(el);
        const skipRole = filter.kind === 'role' && ariaHidden;
        if (skipRole && !countSkipped) return;
        const listed = !unread || keep?.has(el) === true || hasAttribute.call(el, options.testIdAttribute);
        if (countSkipped && listed) {
          if (visited >= maxNodes) {
            truncated = true;
            return;
          }
          visited += 1;
        }
        let index = parent;
        if (!skipRole && matchesCandidate(el, tag, listed)) {
          const added = includeCandidate(el, parent, tag, ariaHidden);
          if (added !== undefined) {
            index = added;
            if (remaining > 0) remaining -= 1;
          }
        }
        if (tag === 'iframe' && listed) return;
        if (truncated || remaining === 0) return;
        const innerUnread = unread || (OPAQUE_TAGS.indexOf(tag) !== -1 && tag !== 'svg' && tag !== 'math');
        const kids = childrenOf(el);
        for (let i = 0; i < kids.length; i += 1) walkFiltered(kids[i]!, index, innerUnread, ariaHidden);
        const shadow = shadowRootOf(el);
        if (shadow !== null) {
          const skids = childrenOf(shadow);
          for (let i = 0; i < skids.length; i += 1) walkFiltered(skids[i]!, index, innerUnread, ariaHidden);
        }
      };
      const rootKids = childrenOf(element);
      for (let i = 0; i < rootKids.length; i += 1) walkFiltered(rootKids[i]!, 0, false, rootAriaHidden);
      return observation() as SemanticResult<Mode, Registry>;
    }
    /** What an element inherits from the elements above it. */
    interface Above {
      /** Under an element the walk does not read: only an element a locator asks for is listed. */
      readonly unread: boolean;
      /** Under an element whose subtree renders nothing or takes no input (`hidesSubtree`), which the tree walk drops whole. */
      readonly dropped: boolean;
      /** Under `aria-hidden`: out of the accessibility tree though it may paint. */
      readonly ariaHidden: boolean;
    }
    // Every element, hidden ones too: a locator finds a hidden element (and `toBeHidden` asks about it); a role query
    // leaves hidden ones out by their state, as the harness's resolver does.
    const walkAll = (el: Element, parent: number, above: Above): void => {
      if (truncated) return;
      const tag = tagOf(el).toLowerCase();
      const unread = above.unread || SKIP_TAGS.indexOf(tag) !== -1;
      const style = styleOf(el);
      const slotPath = slotPathOf(el);
      const dropped = above.dropped || slotPath.dropped || hidesSubtree(el, style);
      const ariaHidden = above.ariaHidden || slotPath.ariaHidden || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true';
      let index = parent;
      // An element the walk does not read (a `<title>`, a `<col>`, a canvas's fallback content) is still one a CSS
      // selector or a test id names, as a browser's own locator finds it: it is listed when a locator asks for it.
      if (
        !unread ||
        keep?.has(el) === true ||
        hasAttribute.call(el, options.testIdAttribute) ||
        hasAttribute.call(el, 'placeholder') ||
        hasAttribute.call(el, 'aria-label') ||
        hasAttribute.call(el, 'aria-labelledby') ||
        ((el as Element & { labels?: NodeListOf<HTMLLabelElement> | null }).labels?.length ?? 0) > 0
      ) {
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        index = include(el, parent, style);
        const node = nodes[index]!;
        markRoleRead(node, el, ariaHidden);
        // The observation lists such an input as shown, and a role query has to find what the model was shown.
        // It lists none the tree walk drops whole (`display: none`, `aria-hidden`, inert), so those stay hidden here.
        if (node.states.hidden && !dropped && isDrawnByLabel(el, style)) node.states.hidden = false;
        if (tag === 'iframe') {
          markFrame(node, el, style);
          return;
        }
      }
      // A locator reaches into SVG and MathML (a focusable `<mi>`), whose parts the model's read leaves out.
      const inner: Above = { unread: unread || (OPAQUE_TAGS.indexOf(tag) !== -1 && tag !== 'svg' && tag !== 'math'), dropped, ariaHidden };
      for (const child of childrenOf(el)) walkAll(child, index, inner);
      const shadow = shadowRootOf(el);
      if (shadow !== null) {
        for (const child of childrenOf(shadow)) walkAll(child, index, inner);
      }
    };
    const rootStyle = styleOf(element);
    const rootIndex = include(element, -1, rootStyle);
    const root: Above = { unread: false, dropped: hidesSubtree(element, rootStyle), ariaHidden: (getAttr(element, 'aria-hidden') ?? '').toLowerCase() === 'true' };
    markRoleRead(nodes[rootIndex]!, element, root.ariaHidden);
    for (const child of childrenOf(element)) walkAll(child, rootIndex, root);
    return observation() as SemanticResult<Mode, Registry>;
  }

  /** True when a node carries semantics worth sending to a model. */
  const isInteresting = (el: Element): boolean => {
    if (hasAttribute.call(el, options.testIdAttribute)) return true;
    if (implicitRole(el) !== null && !isPresentational(el)) return true;
    if (accessibleName(el) !== null) return true;
    if (offersAction(el) && isReadInLine(el)) return lineTextOf(el) !== '';
    return directTextOf(el) !== '' && !isReadInLine(el);
  };

  const walk = (el: Element, parent: number): void => {
    if (truncated) return;
    const tag = tagOf(el).toLowerCase();
    if (SKIP_TAGS.indexOf(tag) !== -1) return;
    // Read once and share: `isHidden` and the empty-box test both need it, and
    // this walk already pays one `getComputedStyle` per node.
    const style = styleOf(el);
    if (hidesSubtree(el, style) || slotPathOf(el).dropped) return;
    // Outside an open modal dialog everything is inert (`modalScopeOf`); the
    // dialog's ancestors are walked to reach it and list nothing of their own.
    const place = modal === undefined ? 'inside' : modal.placeOf(el);
    if (place === 'outside') return;
    const hidden = isHidden(el);
    // The two elements listed by a rule of their own carry nothing a person
    // sees past their edges: a frame with no box shows none of its document,
    // and a select with none offers no options.
    if (hidden && (tag === 'iframe' || tag === 'select')) return;

    // Iframes are emitted as boundary nodes and never entered: their content
    // lives in another document, which the engine captures per frame and
    // stitches under this node.
    if (tag === 'iframe') {
      if (nodes.length >= maxNodes) {
        truncated = true;
        return;
      }
      const index = include(el, parent, style);
      const node = nodes[index]!;
      markFrame(node, el, style);
      if (node.name === null) {
        const title = getAttr(el, 'title');
        if (title !== null && title.trim() !== '') node.name = title.trim();
      }
      return;
    }

    let nextParent = parent;
    const drawnByLabel = hidden && isDrawnByLabel(el, style);
    // An empty painted rectangle carries no semantics to be "interesting" by and
    // is still something a person sees and aims at; `roleOf` names it `box`.
    if (place !== 'ancestor' && (!hidden || drawnByLabel) && (isInteresting(el) || isVisibleEmptyBox(el))) {
      if (nodes.length >= maxNodes) {
        truncated = true;
        return;
      }
      nextParent = include(el, parent, style);
      // Listed on purpose, so not "hidden", as a select's options are below.
      if (drawnByLabel) nodes[nextParent]!.states.hidden = false;
    }
    // A closed select paints none of its options, so the hidden test would
    // drop every one of them, and a model shown `combobox "Category"` alone
    // has to guess the labels it may pick. The options are what the control
    // offers, so they are listed under it, bounded like any long list.
    if (tag === 'select') {
      let offered = 0;
      for (const option of Array.from((el as HTMLSelectElement).options)) {
        if (offered >= MAX_SELECT_OPTIONS) break;
        if (!isOfferedOption(option)) continue;
        offered += 1;
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        const index = include(option, nextParent, styleOf(option));
        const node = nodes[index]!;
        // Listed on purpose, so not "hidden"; the label is the name and the
        // value attribute is the app's internal token, not something to show.
        node.states.hidden = false;
        node.value = null;
      }
      return;
    }
    if (OPAQUE_TAGS.indexOf(tag) !== -1) return;
    // The element keeps its box, and nothing under it renders (`isSkippedContent`).
    if (skipsContents(el, style)) return;
    for (const child of childrenOf(el)) walk(child, nextParent);
    // A shadow root is part of what the user sees, so it is part of what the
    // model is shown. Walking the host's light children and its shadow tree
    // double-counts nothing: slotted elements are light children, and the shadow
    // tree holds the `<slot>` placeholders rather than copies of them. A closed
    // root is unreachable from `shadowRoot`, so it comes from the record the
    // context's init script kept when the page attached it.
    const shadow = shadowRootOf(el);
    if (shadow !== null) {
      for (const child of childrenOf(shadow)) walk(child, nextParent);
    }
  };

  // Read before the walk: the page behind a modal dialog comes first in tree
  // order, and would otherwise spend the node budget the dialog needs.
  const modal = modalScopeOf(ownerDocOf(element));
  // The root is the document the screen shows, listed whatever its own box: a
  // page of fixed controls leaves `<html>` with no height of its own.
  nodes[include(element, -1)]!.states.hidden = false;
  if (isInert(element, styleOf(element))) return observation() as SemanticResult<Mode, Registry>;
  for (const child of childrenOf(element)) walk(child, 0);

  return observation() as SemanticResult<Mode, Registry>;
};
