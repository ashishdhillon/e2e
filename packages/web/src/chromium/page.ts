/**
 * One Chromium page target: its DevTools sessions (the page's own and one
 * per out-of-process iframe), the frames they hold, the execution contexts
 * the engine's page-side code runs in, the document scripts every new
 * document runs, navigation, dialogs, file choosers, emulation, and the
 * keyboard and mouse.
 */

import type { Protocol } from 'devtools-protocol';
import { callAborted, EngineError, raceAbort, TestError, withTimeout } from '@e2e-dev/core/engine';
import { READER_INIT_SCRIPTS, REGISTRY_KEY, unreachableReason } from '@e2e-dev/dom';
import type { ClockCall } from '../clock.ts';
import type { WebMedia } from '../media.ts';
import { invalidState } from '../support.ts';
import type { Connection, Session } from './cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, type DragProbe } from './cdp/input.ts';
import { isDisconnectedError, isNavigationRaceError, PageScriptError, PRE_MUTATION_DETACHED, stale } from './errors.ts';
import { CLOCK_INIT_SCRIPT, clockControl } from './in-page/clock.ts';
import { nodeOp, type NodeOps, type Readiness, type ScrollAlign } from './in-page/node-ops.ts';

/** The isolated world the engine's own reads run in, apart from the app's globals. */
const WORLD_NAME = '__e2e_web__';

/** The lifecycle point a navigation waits for, as `screen.navigate({ waitUntil })` names it. */
export type WaitUntil = 'commit' | 'domcontentloaded' | 'load' | 'networkidle';

/** How long the network must stay quiet for `networkidle`, as Playwright waits. */
const NETWORK_IDLE_MS = 500;

/** How long a page waits for a frame's execution context to appear after a navigation committed. */
const CONTEXT_WAIT_MS = 10_000;

/** How long `title()` waits on a page that does not answer before it reports no title. */
const TITLE_TIMEOUT_MS = 1_000;

/** Installs isolated-world capture listeners to detect whether a mousemove starts an un-prevented HTML5 drag. */
const ARM_DRAG_PROBE = `function () {
  if (typeof window.__e2eCleanupDrag === 'function') void window.__e2eCleanupDrag(false);
  let dragEvent = null;
  let didStartDrag = Promise.resolve(false);
  const onDragStart = (event) => { dragEvent = event; };
  const onMouseMove = () => {
    didStartDrag = new Promise((resolve) => {
      setTimeout(() => resolve(dragEvent !== null && !dragEvent.defaultPrevented), 0);
    });
  };
  window.addEventListener('dragstart', onDragStart, { once: true, capture: true });
  window.addEventListener('mousemove', onMouseMove, { once: true, capture: true });
  window.__e2eCleanupDrag = async (inspect) => {
    const started = inspect ? await didStartDrag : false;
    window.removeEventListener('mousemove', onMouseMove, { capture: true });
    window.removeEventListener('dragstart', onDragStart, { capture: true });
    delete window.__e2eCleanupDrag;
    return inspect && (started || (dragEvent !== null && !dragEvent.defaultPrevented));
  };
}`;

/** Removes the isolated-world drag probe listeners and optionally reports whether an un-prevented `dragstart` fired. */
const CLEANUP_DRAG_PROBE = `function (inspect) {
  return typeof window.__e2eCleanupDrag === 'function' ? window.__e2eCleanupDrag(inspect) : false;
}`;

/**
 * Async scripts can attach their event handlers after DOMContentLoaded.
 * Give their queued work a turn after paint, bounded in case a resource stalls.
 */
function settleScripts(): Promise<void> | undefined {
  if (document.hidden || !document.querySelector('script[async][src]')) return;
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      window.removeEventListener('load', loaded);
      resolve();
    };
    const loaded = (): void => {
      requestAnimationFrame(() => requestIdleCallback(finish));
    };
    const timer = setTimeout(finish, 150);
    if (document.readyState === 'complete') loaded();
    else window.addEventListener('load', loaded, { once: true });
  });
}

/** Reason a sensitive fill was refused before or during CDP text insertion. */
export type SensitiveFillFailureReason = 'focus' | 'type' | 'detached' | 'undelivered';

/**
 * Dormant isolated-world sensitive-fill guard installed once per document via
 * `Page.addScriptToEvaluateOnNewDocument({ worldName: WORLD_NAME, runImmediately: true })`.
 * Registered before any page script (including inside sandboxed iframes without
 * `allow-scripts`), with all state kept inside the isolated world and keyed by
 * per-fill token.
 */
const SENSITIVE_FILL_GUARD_INIT = `(() => {
  if (globalThis.__e2eSensitiveGuard !== undefined) return;
  let token = 0;
  let maxDisarmedToken = 0;
  let mode = 'idle';
  let blocked = false;
  let delivered = false;
  let reason = undefined;
  let initial = null;
  let host = null;
  let requireSecure = false;
  let prevValue = undefined;
  let revalidated = false;
  let activeEvent = null;
  let outermostClosedHost = undefined;
  let closedListeners = [];

  const editingHost = (el) => {
    let at = el;
    while (at.parentElement instanceof HTMLElement && at.parentElement.isContentEditable) at = at.parentElement;
    return at;
  };
  const holdsFocus = (el) => {
    const root = el.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === el;
  };
  const isInitialTarget = (eventTarget) =>
    eventTarget !== null
    && (eventTarget === initial || (host instanceof HTMLElement && host.isContentEditable && eventTarget instanceof Node && host.contains(eventTarget)));
  const stillSecure = () => !requireSecure || (initial instanceof HTMLInputElement && initial.type === 'password');
  const restoreValue = () => {
    if (prevValue === undefined) return;
    if (initial instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter !== undefined) setter.call(initial, prevValue);
      else initial.value = prevValue;
    } else if (initial instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter !== undefined) setter.call(initial, prevValue);
      else initial.value = prevValue;
    }
  };
  const failReason = () => {
    if (initial === null || !initial.isConnected) return 'detached';
    if (!stillSecure()) return 'type';
    return 'focus';
  };
  const block = (event, why) => {
    blocked = true;
    reason ??= why;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const clearClosed = () => {
    for (const entry of closedListeners) {
      entry.root.removeEventListener('beforeinput', entry.cap, { capture: true });
      entry.root.removeEventListener('beforeinput', entry.bub, { capture: false });
      entry.root.removeEventListener('blur', onFocusShift, { capture: true });
      entry.root.removeEventListener('focusout', onFocusShift, { capture: true });
      entry.root.removeEventListener('focus', onFocusShift, { capture: true });
    }
    closedListeners = [];
    outermostClosedHost = undefined;
  };
  const onFocusShift = (event) => {
    if (mode !== 'target' || activeEvent === null || activeEvent.eventPhase === 0) return;
    if (event.type === 'blur' || event.type === 'focusout' || initial === null || !initial.isConnected || !stillSecure() || host === null || !holdsFocus(host)) {
      block(activeEvent, failReason());
    }
  };
  const onWindowBeforeInputCapture = (event) => {
    if (mode === 'idle') return;
    if (mode === 'block') {
      block(event, 'focus');
      return;
    }
    if (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host)) {
      block(event, failReason());
      return;
    }
    const actual = event.composedPath()[0] ?? event.target;
    if (outermostClosedHost !== undefined) {
      if (actual !== outermostClosedHost) {
        block(event, 'focus');
        return;
      }
    } else if (!isInitialTarget(actual)) {
      block(event, 'focus');
      return;
    }
    activeEvent = event;
    revalidated = false;
    if (outermostClosedHost === undefined) delivered = true;
  };
  const onWindowBeforeInputBubble = (event) => {
    if (mode !== 'target' || activeEvent !== event) return;
    activeEvent = null;
    if (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host)) {
      block(event, failReason());
      return;
    }
    revalidated = true;
  };
  const onWindowInputCapture = (event) => {
    if (mode !== 'target') return;
    activeEvent = null;
    if (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host)) {
      restoreValue();
      blocked = true;
      reason ??= failReason();
      event.stopImmediatePropagation();
      return;
    }
    revalidated = true;
  };
  window.addEventListener('beforeinput', onWindowBeforeInputCapture, { capture: true });
  window.addEventListener('beforeinput', onWindowBeforeInputBubble, { capture: false });
  window.addEventListener('blur', onFocusShift, { capture: true });
  window.addEventListener('focusout', onFocusShift, { capture: true });
  window.addEventListener('focus', onFocusShift, { capture: true });
  window.addEventListener('input', onWindowInputCapture, { capture: true });

  globalThis.__e2eSensitiveGuard = {
    armBlock(nextToken) {
      if (nextToken <= maxDisarmedToken) return;
      clearClosed();
      token = nextToken;
      mode = 'block';
      blocked = false;
      delivered = false;
      reason = undefined;
      initial = null;
      host = null;
      requireSecure = false;
      prevValue = undefined;
      revalidated = false;
      activeEvent = null;
    },
    armTarget(nextToken, el, secure) {
      if (nextToken <= maxDisarmedToken) return { ok: false, reason: 'focus' };
      clearClosed();
      if (!(el instanceof Element) || !el.isConnected || el.ownerDocument.defaultView === null) return { ok: false, reason: 'detached' };
      const elHost = editingHost(el);
      if (!holdsFocus(elHost)) return { ok: false, reason: 'focus' };
      if (secure && !(el instanceof HTMLInputElement && el.type === 'password')) return { ok: false, reason: 'type' };
      token = nextToken;
      mode = 'target';
      blocked = false;
      delivered = false;
      reason = undefined;
      initial = el;
      host = elHost;
      requireSecure = Boolean(secure);
      prevValue = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : undefined;
      revalidated = false;
      activeEvent = null;
      const closedHosts = [];
      for (let at = el; ;) {
        const root = at.getRootNode();
        if (!(root instanceof ShadowRoot)) break;
        if (root.mode === 'closed') closedHosts.push({ root, host: root.host });
        at = root.host;
      }
      outermostClosedHost = closedHosts.at(-1)?.host;
      closedListeners = closedHosts.map(({ root }, index) => {
        const expectedHost = index > 0 ? closedHosts[index - 1]?.host : undefined;
        const cap = (event) => {
          if (mode !== 'target') return;
          if (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host)) {
            block(event, failReason());
            return;
          }
          const actual = event.composedPath()[0] ?? event.target;
          if (expectedHost !== undefined) {
            if (actual !== expectedHost) block(event, 'focus');
            return;
          }
          if (!isInitialTarget(actual)) {
            block(event, 'focus');
            return;
          }
          delivered = true;
        };
        const bub = (event) => {
          if (mode !== 'target' || activeEvent !== event) return;
          if (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host)) {
            block(event, failReason());
          }
        };
        root.addEventListener('beforeinput', cap, { capture: true });
        root.addEventListener('beforeinput', bub, { capture: false });
        root.addEventListener('blur', onFocusShift, { capture: true });
        root.addEventListener('focusout', onFocusShift, { capture: true });
        root.addEventListener('focus', onFocusShift, { capture: true });
        return { root, cap, bub };
      });
      return { ok: true };
    },
    disarm(expectedToken) {
      if (expectedToken > maxDisarmedToken) maxDisarmedToken = expectedToken;
      if (token !== expectedToken) return { matched: false, blocked: false, delivered: false, reason: undefined };
      const hadTarget = mode === 'target';
      const wasDelivered = delivered;
      let wasBlocked = blocked;
      let why = reason;
      if (hadTarget && wasDelivered && !revalidated && (initial === null || host === null || !initial.isConnected || !stillSecure() || !holdsFocus(host))) {
        wasBlocked = true;
        why ??= failReason();
      }
      clearClosed();
      token = 0;
      mode = 'idle';
      blocked = false;
      delivered = false;
      reason = undefined;
      initial = null;
      host = null;
      requireSecure = false;
      prevValue = undefined;
      revalidated = false;
      activeEvent = null;
      return { matched: true, blocked: wasBlocked, delivered: wasDelivered, reason: why };
    },
  };
})()`;

/** Builds the temporary isolated-world new-document script that immediately arms block mode for `token`. */
export function isolatedSensitiveBlockInit(token: number): string {
  return `${SENSITIVE_FILL_GUARD_INIT};\nglobalThis.__e2eSensitiveGuard.armBlock(${token});`;
}

/** The function a cached page function is called through: the function itself is the receiver. */
const CALL_SELF = 'function (...args) { return this(...args); }';

const NODE_OP_SOURCE = nodeOp.toString();
const CALL_REGISTRY_OP = `function (id, op, args) {
  const element = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(id)?.deref();
  if (!element?.isConnected) throw new Error(${JSON.stringify(PRE_MUTATION_DETACHED)});
  return this(element, op, args);
}`;
/** Optional `checkEnabled` then `hitTest` on a reader id, in one call: the page runs nothing between the two. */
const CALL_PRESSABLE = `function (id, x, y, checkEnabled) {
  const element = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(id)?.deref();
  if (!element?.isConnected) throw new Error('Node is detached: it is no longer in the document');
  if (checkEnabled) {
    const enabled = this(element, 'checkEnabled', [true]);
    if (!enabled.ok) return enabled;
  }
  return this(element, 'hitTest', [x, y]);
}`;

/** Follows a label to its associated control and returns a reader id for that control, or null when unchanged. */
const CALL_FOLLOW_LABEL = `function (id) {
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const element = registry?.get(id)?.deref();
  if (!element?.isConnected) throw new Error('Node is detached: it is no longer in the document');
  const control = this(element, 'followLabel', []);
  if (control === null) return null;
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const existing = control[REF_KEY];
  if (typeof existing === 'string' && registry.get(existing)?.deref() === control) return existing;
  const LABEL_REF_KEY = Symbol.for('e2e.label.ref');
  const alias = control[LABEL_REF_KEY];
  if (typeof alias === 'string' && registry.get(alias)?.deref() === control) return alias;
  const next = 'label-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
  control[LABEL_REF_KEY] = next;
  registry.set(next, new WeakRef(control));
  return next;
}`;

/**
 * Page-side: where a point of an iframe's viewport is in its document's
 * viewport, through the iframe's own transform and those of every element
 * around it, and with `hitTest` whether a click there reaches the iframe (it
 * is shown and nothing covers it). The iframe's own transform maps its
 * untransformed box about its origin, and the linear part of each transform
 * around it (a scale, a rotation, a skew; where it moves the box does not
 * matter) maps the result on; the box's place is what its bounds on screen
 * leave once the mapped corners are taken away. The `scale` and `rotate`
 * properties count as `transform` does.
 */
const FRAME_BOX = `function (x, y, hitTest, scrollAlign) {
  const matrixOf = (style) => {
    if (typeof DOMMatrix !== 'function') return undefined;
    const parts = [];
    if (style.rotate && style.rotate !== 'none') {
      const turn = style.rotate.split(' ');
      parts.push(turn.length === 1 ? 'rotate(' + turn[0] + ')' : turn.length === 2 ? 'rotate' + turn[0].toUpperCase() + '(' + turn[1] + ')' : 'rotate3d(' + turn.join(',') + ')');
    }
    if (style.scale && style.scale !== 'none') {
      const [sx, sy = sx, sz = '1'] = style.scale.split(' ');
      parts.push('scale3d(' + sx + ',' + sy + ',' + sz + ')');
    }
    if (style.transform && style.transform !== 'none') parts.push(style.transform);
    return parts.length === 0 ? undefined : new DOMMatrix(parts.join(' '));
  };
  const zoomOf = (computed) => {
    const value = parseFloat(computed.zoom);
    return Number.isFinite(value) && value > 0 ? value : 1;
  };
  const above = (element) => element.assignedSlot ?? element.parentElement ?? (element.getRootNode().host ?? null);
  const measure = () => {
    const style = getComputedStyle(this);
    const width = this.offsetWidth;
    const height = this.offsetHeight;
    const origin = style.transformOrigin.split(' ').map((part) => parseFloat(part) || 0);
    const matrix = matrixOf(style);
    let zoom = zoomOf(style);
    // The transforms around the iframe, outermost last: [a, b, c, d] maps (px, py) to (a * px + c * py, b * px + d * py).
    let around = [1, 0, 0, 1];
    let animated = this.getAnimations?.().some((animation) => animation.pending || animation.playState === 'running') ?? false;
    for (let at = above(this); at !== null; at = above(at)) {
      if (!animated && (at.getAnimations?.().some((animation) => animation.pending || animation.playState === 'running') ?? false)) animated = true;
      const atStyle = getComputedStyle(at);
      zoom *= zoomOf(atStyle);
      const outer = matrixOf(atStyle);
      if (outer === undefined) continue;
      const [a, b, c, d] = around;
      around = [outer.a * a + outer.c * b, outer.b * a + outer.d * b, outer.a * c + outer.c * d, outer.b * c + outer.d * d];
    }
    const map = (px, py) => {
      let mapped = { x: px, y: py };
      if (matrix !== undefined) {
        const at = matrix.transformPoint({ x: px - origin[0], y: py - origin[1], z: 0, w: 1 });
        const w = at.w === 0 ? 1 : at.w;
        mapped = { x: at.x / w + origin[0], y: at.y / w + origin[1] };
      }
      return {
        x: (around[0] * mapped.x + around[2] * mapped.y) * zoom,
        y: (around[1] * mapped.x + around[3] * mapped.y) * zoom,
      };
    };
    const corners = [map(0, 0), map(width, 0), map(0, height), map(width, height)];
    const bounds = this.getBoundingClientRect();
    const left = bounds.left - Math.min(...corners.map((corner) => corner.x));
    const top = bounds.top - Math.min(...corners.map((corner) => corner.y));
    const inner = map(this.clientLeft + (parseFloat(style.paddingLeft) || 0) + x, this.clientTop + (parseFloat(style.paddingTop) || 0) + y);
    return {
      point: { x: left + inner.x, y: top + inner.y },
      box: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
      animated,
    };
  };
  const checkHit = (point) => {
    if (!this.checkVisibility({ visibilityProperty: true })) return false;
    const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
    let at = document.elementFromPoint(point.x, point.y);
    for (let depth = 0; at !== null && depth < 32; depth += 1) {
      const shadow = at.shadowRoot ?? closed?.get(at);
      const found = shadow?.elementFromPoint(point.x, point.y) ?? null;
      if (found === null || found === at) break;
      at = found;
    }
    return at === this;
  };
  let measured = measure();
  if (scrollAlign !== undefined && scrollAlign !== null && !checkHit(measured.point)) {
    this.scrollIntoView({ block: scrollAlign, inline: scrollAlign, behavior: 'instant' });
    measured = measure();
    const scrolling = document.scrollingElement ?? document.documentElement;
    const viewW = scrolling?.clientWidth ?? innerWidth;
    const viewH = scrolling?.clientHeight ?? innerHeight;
    const targetX = scrollAlign === 'start' ? Math.min(16, viewW / 2) : scrollAlign === 'end' ? Math.max(viewW - 16, viewW / 2) : viewW / 2;
    const targetY = scrollAlign === 'start' ? Math.min(16, viewH / 2) : scrollAlign === 'end' ? Math.max(viewH - 16, viewH / 2) : viewH / 2;
    const outX = measured.point.x < 0 || measured.point.x >= viewW;
    const outY = measured.point.y < 0 || measured.point.y >= viewH;
    if (outX || outY) {
      window.scrollBy({
        left: outX ? measured.point.x - targetX : 0,
        top: outY ? measured.point.y - targetY : 0,
        behavior: 'instant',
      });
      measured = measure();
    }
  }
  const { point, box, animated } = measured;
  return { ...point, hit: hitTest ? checkHit(point) : true, box, animated };
}`;

/** One frame of the page, in its own document or an out-of-process one. */
export interface CdpFrame {
  readonly frameId: string;
  /** The frame it sits in; undefined for the main frame. */
  readonly parentId: string | undefined;
  /** The session its document answers on: the page's, or the out-of-process iframe's. */
  readonly session: Session;
  readonly url: string;
  readonly name: string;
  readonly loaderId: string;
  /** The page's own world, where the reader's document scripts ran; undefined while the document has none. */
  readonly mainWorldId: number | undefined;
  /** The engine's isolated world, once made for the current document. */
  readonly isolatedWorldId: number | undefined;
}

interface FrameState {
  frameId: string;
  parentId: string | undefined;
  session: Session;
  url: string;
  name: string;
  loaderId: string;
  /** The URL the current document failed to load, when the browser shows its error page instead. */
  unreachableUrl: string | undefined;
  /** Why the frame's last document request failed, `net::ERR_...`. */
  loadError: string | undefined;
  /** Lifecycle events of the current document. */
  lifecycle: Set<string>;
  mainWorldId: number | undefined;
  isolatedWorldId: number | undefined;
  isolated: Promise<number> | undefined;
  /** Constant engine functions kept as handles in one context. */
  functions: Map<string, { readonly contextId: number; readonly handle: Promise<string> }>;
}

/** A request `networkidle` waits for. */
interface InflightRequest {
  readonly sessionId: string;
  readonly frameId: string;
  readonly loaderId: string;
}

/** A native dialog the page opened, as `DialogRouter.dispatch` reads one. */
export interface CdpDialog {
  type(): 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

/** A file chooser the page opened, held back from the screen. */
export interface FileChooser {
  readonly session: Session;
  readonly frameId: string;
  /** The input the chooser belongs to, in its frame's session; undefined when the browser names none. */
  readonly backendNodeId: number | undefined;
  readonly mode: 'selectSingle' | 'selectMultiple';
}

/** What a hook on a page's sessions learns of each one. */
export interface ChildSessionInfo {
  readonly targetId: string;
  /** `page` for the page's own session, `iframe` for an out-of-process iframe, else a worker type. */
  readonly type: string;
  readonly url: string;
}

/** A hook on every session of the page: run before an attached target starts. */
export type ChildSessionHook = (session: Session, info: ChildSessionInfo) => void | Promise<void>;

/** The emulation a page applies, and every out-of-process iframe it attaches. */
export interface PageEmulation {
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  readonly deviceScaleFactor?: number;
  readonly media?: WebMedia;
  readonly userAgent?: string;
  readonly locale?: string;
  readonly timezoneId?: string;
}

export interface CdpPageOptions extends PageEmulation {
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId?: string;
  /** The page's session when the caller attached it already. */
  readonly sessionId?: string;
  /** Keys and buttons shared across the attempt's tabs. */
  readonly held?: HeldInput;
  /** Scripts every new document runs before its own, after the reader's, in order. */
  readonly initScripts?: readonly string[];
  /** Run the init scripts in the page's current document too: a tab just created for the attempt, still on its blank document. */
  readonly runInitScriptsNow?: boolean;
  /** Each native dialog the page opens; without it a dialog is dismissed. */
  readonly onDialog?: (dialog: CdpDialog) => void;
  /** A hook on every session of the page, the page's own included, run before its target starts (`onChildSession`). */
  readonly onSession?: ChildSessionHook;
}

export interface NavigateOptions {
  readonly waitUntil?: WaitUntil;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** The URL of the document request a test route aborted during this navigation, if one did. */
  readonly checkRouteAbort?: () => string | undefined;
  /** Report a server that nothing answers at as `APP_UNREACHABLE`, as opening the app does. */
  readonly appUnreachable?: boolean;
  readonly settleScripts?: boolean;
  readonly referrer?: string;
}

/** A navigation the browser refused: its network error text, `net::ERR_...`. */
class NavigationError extends Error {
  constructor(readonly errorText: string, readonly url: string) {
    super(`${errorText} at ${url}`);
    this.name = 'NavigationError';
  }
}

/** What a page function threw, as the protocol reports it. */
function thrown(details: Protocol.Runtime.ExceptionDetails): string {
  return details.exception?.description ?? details.text;
}

/** One argument of a protocol call: JSON data, or an unserializable number. */
function argument(value: unknown): Protocol.Runtime.CallArgument {
  if (value === undefined) return {};
  if (typeof value === 'number' && !Number.isFinite(value)) return { unserializableValue: String(value) };
  if (typeof value === 'bigint') return { unserializableValue: `${value}n` };
  return { value };
}

type FontFamilies = Protocol.Page.SetFontFamiliesRequest;

/**
 * The font families a desktop browser of each platform renders generic
 * families with. A headless build sets none of its own (on macOS it falls
 * back to Times New Roman, which lays text out a pixel shorter than Times),
 * so a headless page sets them as Playwright does, to lay out as a headed
 * one and as the other web engines do.
 */
const PLATFORM_FONTS: Readonly<Record<'linux' | 'mac' | 'win', FontFamilies>> = {
  linux: { fontFamilies: { standard: 'Times New Roman', fixed: 'Monospace', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' } },
  mac: {
    fontFamilies: { standard: 'Times', fixed: 'Courier', serif: 'Times', sansSerif: 'Helvetica', cursive: 'Apple Chancery', fantasy: 'Papyrus' },
    forScripts: [
      { script: 'jpan', fontFamilies: { standard: 'Hiragino Kaku Gothic ProN', fixed: 'Osaka-Mono', serif: 'Hiragino Mincho ProN', sansSerif: 'Hiragino Kaku Gothic ProN' } },
      { script: 'hang', fontFamilies: { standard: 'Apple SD Gothic Neo', serif: 'AppleMyungjo', sansSerif: 'Apple SD Gothic Neo' } },
      { script: 'hans', fontFamilies: { standard: ',PingFang SC,STHeiti', serif: 'Songti SC', sansSerif: ',PingFang SC,STHeiti', cursive: 'Kaiti SC' } },
      { script: 'hant', fontFamilies: { standard: ',PingFang TC,Heiti TC', serif: 'Songti TC', sansSerif: ',PingFang TC,Heiti TC', cursive: 'Kaiti TC' } },
    ],
  },
  win: {
    fontFamilies: { standard: 'Times New Roman', fixed: 'Consolas', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' },
    forScripts: [
      { script: 'cyrl', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'arab', fontFamilies: { fixed: 'Courier New', sansSerif: 'Segoe UI' } },
      { script: 'grek', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'jpan', fontFamilies: { standard: ',Meiryo,Yu Gothic', fixed: 'MS Gothic', serif: ',Yu Mincho,MS PMincho', sansSerif: ',Meiryo,Yu Gothic' } },
      { script: 'hang', fontFamilies: { standard: 'Malgun Gothic', fixed: 'Gulimche', serif: 'Batang', sansSerif: 'Malgun Gothic', cursive: 'Gungsuh' } },
      { script: 'hans', fontFamilies: { standard: 'Microsoft YaHei', fixed: 'NSimsun', serif: 'Simsun', sansSerif: 'Microsoft YaHei', cursive: 'KaiTi' } },
      { script: 'hant', fontFamilies: { standard: 'Microsoft JhengHei', fixed: 'MingLiU', serif: 'PMingLiU', sansSerif: 'Microsoft JhengHei', cursive: 'DFKai-SB' } },
    ],
  },
};

interface BrowserPlatformInfo {
  readonly fonts: FontFamilies | undefined;
  readonly isMac: boolean;
}

const browserPlatformInfo = new WeakMap<Connection, Promise<BrowserPlatformInfo>>();

/** Headless default fonts and browser OS derived once per connection from `Browser.getVersion`. */
function browserInfoFor(connection: Connection): Promise<BrowserPlatformInfo> {
  let info = browserPlatformInfo.get(connection);
  if (info === undefined) {
    info = connection.root.send('Browser.getVersion').then(({ userAgent }) => ({
      fonts: userAgent.includes('HeadlessChrome')
        ? PLATFORM_FONTS[userAgent.includes('Windows') ? 'win' : userAgent.includes('Macintosh') ? 'mac' : 'linux']
        : undefined,
      isMac: userAgent.includes('Macintosh'),
    }), () => ({ fonts: undefined, isMac: process.platform === 'darwin' }));
    browserPlatformInfo.set(connection, info);
  }
  return info;
}

let objectGroups = 0;

/** A DevTools object group of one call's own: releasing it frees that call's handles and never another's. */
export function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

/** The clock's install, skipped in a document an earlier clock script already installed it in. */
const CLOCK_INSTALL = `if (!('__pwClock' in globalThis)) ${CLOCK_INIT_SCRIPT}`;

/** Where a document keeps what its clock scripts replayed so far. */
const CLOCK_REPLAY_KEY = 'e2e.clockReplay';

/**
 * Page-side: replays one clock call in a new document. The call was made at
 * `at` (the runner's epoch milliseconds), and a clock that was running then
 * has run on since: the time between the call before and this one is added
 * ahead of it, and the time since this one after it, so a reload or a new
 * tab finds the clock where the tabs already open have it, never back at
 * its first install. A paused clock, or one with a fixed time, stays where
 * the call left it. The time is read off the native `Date` the first clock
 * script of the document kept, and nothing has a timer yet, so the clock is
 * moved without firing any.
 */
const CLOCK_REPLAY = `function (call, at) {
  const key = Symbol.for(${JSON.stringify(CLOCK_REPLAY_KEY)});
  let replay = globalThis[key];
  if (replay === undefined) {
    const NativeDate = Date;
    replay = { realNow: '__pwClock' in globalThis ? undefined : () => NativeDate.now(), at: undefined, ahead: 0, paused: false, fixed: false };
    Object.defineProperty(globalThis, key, { value: replay });
  }
  ${CLOCK_INSTALL}
  const controller = globalThis.__pwClock.controller;
  const running = () => !replay.paused && !replay.fixed;
  const shift = (ms) => { if (ms !== 0) controller.setSystemTime(controller.now() + ms); };
  try {
    // What the call before ran ahead to reach this moment comes back off: only the time up to this call passed before it.
    if (running() && replay.at !== undefined) shift(Math.max(0, at - replay.at) - replay.ahead);
    replay.ahead = 0;
    replay.at = at;
    if (call.method === 'resume') {
      controller.resume();
      replay.paused = false;
    } else {
      // The time added on the way can pass a pause a millisecond after its target, and a new document starts with 0 ticks.
      if (call.method === 'pauseAt') controller.setSystemTime(call.ms);
      // No timer is due yet, so a call that advances the clock has nothing to fire: it settles with nothing to report.
      controller[call.method](call.ms)?.catch(() => {});
      if (call.method === 'pauseAt') replay.paused = true;
      if (call.method === 'install') replay.paused = false;
      if (call.method !== 'fastForward' && call.method !== 'runFor') replay.fixed = call.method === 'setFixedTime';
    }
    if (running() && replay.realNow !== undefined) {
      replay.ahead = Math.max(0, replay.realNow() - at);
      shift(replay.ahead);
    }
  } catch {}
}`;

/**
 * The source of a clock script a new document runs: the clock, installed
 * once per document, then each call as it was made now, each in its own
 * try, with the time a running clock has run since (`CLOCK_REPLAY`).
 */
export function clockScript(calls: readonly ClockCall[], at: number = Date.now()): string {
  return calls.map((call) => `(${CLOCK_REPLAY})(${JSON.stringify(call)}, ${at});`).join('\n');
}

/** Builds Client Hints platform metadata from an explicit User-Agent string without overriding the browser's own `brands`, matching Playwright. */
function buildUserAgentMetadata(userAgent: string): Protocol.Emulation.UserAgentMetadata {
  const androidMatch = /Android (\d+(?:\.\d+)?(?:\.\d+)?)/.exec(userAgent);
  const iPhoneMatch = /iPhone OS (\d+(?:_\d+)?)/.exec(userAgent);
  const iPadMatch = /iPad; CPU OS (\d+(?:_\d+)?)/.exec(userAgent);
  const macOSMatch = /Mac OS X (\d+(?:_\d+)?(?:_\d+)?)/.exec(userAgent);
  const windowsMatch = /Windows\D+(\d+(?:\.\d+)?(?:\.\d+)?)/.exec(userAgent);
  let platform = 'Windows';
  let platformVersion = '';
  let architecture = 'x86';
  if (androidMatch !== null) {
    platform = 'Android';
    platformVersion = androidMatch[1]!;
    architecture = 'arm';
  } else if (iPhoneMatch !== null) {
    platform = 'iOS';
    platformVersion = iPhoneMatch[1]!;
    architecture = 'arm';
  } else if (iPadMatch !== null) {
    platform = 'iOS';
    platformVersion = iPadMatch[1]!;
    architecture = 'arm';
  } else if (macOSMatch !== null) {
    platform = 'macOS';
    platformVersion = macOSMatch[1]!;
    if (!userAgent.includes('Intel')) architecture = 'arm';
  } else if (windowsMatch !== null) {
    platform = 'Windows';
    platformVersion = windowsMatch[1]!;
  } else if (userAgent.toLowerCase().includes('linux')) {
    platform = 'Linux';
  }
  if (userAgent.includes('ARM')) architecture = 'arm';
  return { mobile: /\bMobile\b/i.test(userAgent), model: '', architecture, platform, platformVersion };
}

export class CdpPage {
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId: string | undefined;
  readonly session: Session;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly held: HeldInput;
  private mainFrameId: string;
  private readonly frameStates = new Map<string, FrameState>();
  private readonly sessions = new Map<string, { readonly session: Session; readonly info: ChildSessionInfo; readonly offs: (() => void)[] }>();
  private readonly hooks = new Set<ChildSessionHook>();
  private readonly listeners = new Set<() => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly crashHandlers = new Set<() => void>();
  /** The waits for a file chooser, oldest first: each chooser the page opens answers one. */
  private readonly chooserWaits: ((chooser: FileChooser) => void)[] = [];
  /** The page's chooser-opened upload in progress, which the next one waits for. */
  private chooserTurn: Promise<unknown> = Promise.resolve();
  private readonly initScripts: string[];
  private readonly runInitScriptsNow: boolean;
  private emulation: PageEmulation;
  private readonly onDialog: ((dialog: CdpDialog) => void) | undefined;
  /** Dialogs open now, by the session that opened them, oldest first. */
  private readonly openDialogs: { readonly session: Session; open: boolean }[] = [];
  private closed = false;
  private crashedFlag = false;
  /** True between a main-frame navigation starting and its commit or stop, when Chromium stalls `Runtime.evaluate`. */
  private mainFrameNavigating = false;
  /** Every loader id seen on the main frame, so `navigate()` never settles on an older navigation's document. */
  private readonly seenMainLoaders = new Set<string>();
  private documents = 0;
  private withinDocument = 0;
  /**
   * Requests in flight, by request id alone (an out-of-process iframe's
   * document request starts on its parent's session and ends on its own),
   * with the session that reported it and the frame and document loader it
   * belongs to, for `networkidle`.
   */
  private readonly inflight = new Map<string, InflightRequest>();
  /** Document requests in flight, by session and request id, with the frame each loads. */
  private readonly documentRequests = new Map<string, string>();
  private networkQuietSince = Date.now();
  private scriptLoader: string | undefined;
  private readonly rootOffs: (() => void)[] = [];
  /** Out-of-process iframe sessions whose setup or hooks failed: what they show was not set up as the page's own is. */
  private readonly failedSessions = new WeakSet<Session>();
  private frameChangeCount = 0;

  private constructor(options: CdpPageOptions, session: Session, browserIsMac: boolean) {
    this.connection = options.connection;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.session = session;
    this.held = options.held ?? new HeldInput();
    this.keyboard = new Keyboard(session, this.held, browserIsMac);
    this.mouse = new Mouse(session, this.keyboard, this.held, this.createDragProbe());
    this.mainFrameId = options.targetId;
    this.initScripts = [...(options.initScripts ?? [])];
    this.runInitScriptsNow = options.runInitScriptsNow === true;
    this.emulation = {
      ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
      ...(options.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: options.deviceScaleFactor }),
      ...(options.media === undefined ? {} : { media: options.media }),
      ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
    };
    this.onDialog = options.onDialog;
    if (options.onSession !== undefined) this.hooks.add(options.onSession);
  }

  /**
   * Attaches to a page target (unless `sessionId` says it is attached) and
   * sets up its session: the reader's and the caller's document scripts,
   * emulation, frame and context tracking, and auto-attach to
   * out-of-process iframes, each held until it is set up the same way.
   */
  static async attach(options: CdpPageOptions): Promise<CdpPage> {
    const { connection } = options;
    const [{ isMac }, sessionId] = await Promise.all([
      browserInfoFor(connection),
      options.sessionId === undefined
        ? connection.root.send('Target.attachToTarget', { targetId: options.targetId, flatten: true }).then((res) => res.sessionId)
        : Promise.resolve(options.sessionId),
    ]);
    const page = new CdpPage(options, connection.session(sessionId), isMac);
    page.watchRoot();
    try {
      await page.setUpSession(page.session, { targetId: options.targetId, type: 'page', url: '' }, true);
    } catch (cause) {
      page.markClosed();
      throw cause;
    }
    return page;
  }

  // --- state ---

  /** Whether the tab closed, its session detached, or the browser went away. */
  isClosed(): boolean {
    return this.closed;
  }

  /** Whether the renderer crashed since the last document committed. */
  isCrashed(): boolean {
    return this.crashedFlag;
  }

  /** Runs `handler` once the tab closes; returns the unsubscribe. */
  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
    return () => void this.closeHandlers.delete(handler);
  }

  /** Runs `handler` each time the page's renderer crashes; returns the unsubscribe. */
  onCrash(handler: () => void): () => void {
    this.crashHandlers.add(handler);
    return () => void this.crashHandlers.delete(handler);
  }

  /**
   * Runs `hook` on every session of the page: now, on the page's own and
   * every out-of-process iframe's already attached, and on each one that
   * attaches from here on, before its target runs. Returns the unsubscribe.
   */
  onChildSession(hook: ChildSessionHook): () => void {
    this.hooks.add(hook);
    for (const { session, info } of this.sessions.values()) void Promise.resolve().then(() => hook(session, info)).catch(() => undefined);
    return () => void this.hooks.delete(hook);
  }

  /** Every session of the page, the page's own first. */
  allSessions(): Session[] {
    return [...this.sessions.values()].filter(({ info }) => info.type === 'page' || info.type === 'iframe').map(({ session }) => session);
  }

  /** How many documents the main frame committed: a read of one document is stale once it moves on. */
  get generation(): number {
    return this.documents;
  }

  /** How many times a frame attached, went away, moved to another session, failed its setup, or loaded another document: a capture that saw this change is withheld. */
  get frameChanges(): number {
    return this.frameChangeCount;
  }

  /** How many times the main frame moved within its document (a fragment, `pushState`). */
  get sameDocumentNavigations(): number {
    return this.withinDocument;
  }

  /** Whether a JavaScript dialog is open and blocks the page. */
  hasOpenDialog(): boolean {
    return this.openDialogs.some((dialog) => dialog.open);
  }

  /** The main frame's id. */
  get mainFrame(): string {
    return this.mainFrameId;
  }

  /** A frame by id; undefined once it is gone. */
  frame(frameId: string): CdpFrame | undefined {
    return this.frameStates.get(frameId);
  }

  /** Every frame of the page, the main frame first and each parent before its children. */
  frames(): CdpFrame[] {
    const out: CdpFrame[] = [];
    const visit = (frameId: string): void => {
      const frame = this.frameStates.get(frameId);
      if (frame === undefined) return;
      out.push(frame);
      for (const child of this.frameStates.values()) if (child.parentId === frameId) visit(child.frameId);
    };
    visit(this.mainFrameId);
    return out;
  }

  /**
   * Whether the session a frame answers on failed its setup (its document
   * scripts, emulation, or a session hook such as the network's): nothing
   * the engine promises about the page holds in that frame.
   */
  setupFailed(frameId: string): boolean {
    const frame = this.frameStates.get(frameId);
    return frame !== undefined && this.failedSessions.has(frame.session);
  }

  /** The frames directly inside `frameId`. */
  childFrames(frameId: string): CdpFrame[] {
    return [...this.frameStates.values()].filter((frame) => frame.parentId === frameId);
  }

  /** The main frame's URL, as the browser last reported it. */
  url(): string {
    return this.frameStates.get(this.mainFrameId)?.url ?? '';
  }

  /** Whether the main frame cannot answer `Runtime.evaluate` now (an uncommitted navigation or open dialog stalls it). */
  private evaluationStalled(): boolean {
    return this.mainFrameNavigating || this.hasOpenDialog();
  }

  /** Resolves once `evaluationStalled()` becomes true; `cancel` removes the listener when the call ends first. */
  private waitForStall(): { readonly promise: Promise<''>; readonly cancel: () => void } {
    let cancel = (): void => undefined;
    const promise = new Promise<''>((resolve) => {
      const check = (): void => {
        if (!this.evaluationStalled()) return;
        this.listeners.delete(check);
        resolve('');
      };
      cancel = () => {
        this.listeners.delete(check);
      };
      this.listeners.add(check);
      check();
    });
    return { promise, cancel };
  }

  /** The document's title. Direct reads use `options` and propagate timeouts; background listing omits `options` and falls back to empty after a second. */
  async title(options?: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<string> {
    if (this.evaluationStalled()) return '';
    if (options === undefined) {
      for (let tries = 0; tries < 3; tries += 1) {
        const stall = this.waitForStall();
        try {
          const read = this.evaluateIsolated<string>(this.mainFrameId, 'document.title');
          const timer = new Promise<string>((resolve) => setTimeout(() => resolve(''), TITLE_TIMEOUT_MS).unref());
          const title = await Promise.race([read, timer, stall.promise]);
          read.catch(() => undefined);
          return typeof title === 'string' ? title : '';
        } catch (cause) {
          if (this.evaluationStalled()) return '';
          if (this.closed || !isNavigationRaceError(cause)) throw cause;
        } finally {
          stall.cancel();
        }
      }
      return '';
    }
    const deadline = Date.now() + options.timeoutMs;
    for (let tries = 0; tries < 3; tries += 1) {
      const stall = this.waitForStall();
      try {
        const read = this.evaluateIsolated<string>(this.mainFrameId, 'document.title');
        read.catch(() => undefined);
        const title = await this.raceWait(Promise.race([read, stall.promise]), Math.max(1, deadline - Date.now()), options.signal, 'page title');
        return typeof title === 'string' ? title : '';
      } catch (cause) {
        if (this.evaluationStalled()) return '';
        if (this.closed || !isNavigationRaceError(cause) || Date.now() >= deadline || options.signal.aborted) throw cause;
      } finally {
        stall.cancel();
      }
    }
    return '';
  }

  // --- worlds and calls ---

  /** The frame `frameId` names, or a stale failure once it is gone. */
  private live(frameId: string): FrameState {
    if (this.closed) throw invalidState('the tab closed');
    const frame = this.frameStates.get(frameId);
    if (frame === undefined) throw stale(`frame ${frameId} is no longer in the page`);
    return frame;
  }

  /** Resolves once `ready` answers a value, re-checked on every change the page sees; rejects at `timeoutMs` or once the tab closes. */
  private waitFor<T>(ready: () => T | undefined, timeoutMs: number, what: string, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        this.listeners.delete(check);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
      };
      const check = (): void => {
        try {
          if (this.closed) throw invalidState(`the tab closed while it waited for ${what}`);
          const value = ready();
          if (value === undefined) return;
          done();
          resolve(value);
        } catch (cause) {
          done();
          reject(cause);
        }
      };
      const aborted = (): void => {
        done();
        reject(callAborted(signal!, what));
      };
      if (signal?.aborted) {
        reject(callAborted(signal, what));
        return;
      }
      signal?.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(() => {
        done();
        reject(new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
      }, Math.max(1, Math.min(timeoutMs, 2 ** 31 - 1)));
      this.listeners.add(check);
      check();
    });
  }

  /** Re-checks every wait on the page. */
  private changed(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** The page's own world in a frame, waiting a moment for one a navigation is about to make. */
  async mainWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    if (frame.mainWorldId !== undefined) return frame.mainWorldId;
    return this.waitFor(() => {
      const now = this.frameStates.get(frameId);
      if (now === undefined) throw stale(`frame ${frameId} is no longer in the page`);
      return now.mainWorldId;
    }, CONTEXT_WAIT_MS, `frame ${frameId}'s document`);
  }

  /** The engine's isolated world in a frame, made once per document. */
  ensureIsolatedWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    if (frame.isolatedWorldId !== undefined) return Promise.resolve(frame.isolatedWorldId);
    if (frame.isolated === undefined) {
      const made = frame.session
        .send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: true })
        .then(({ executionContextId }) => {
          const now = this.frameStates.get(frameId);
          if (now !== undefined && now.isolated === made) now.isolatedWorldId = executionContextId;
          return executionContextId;
        });
      frame.isolated = made;
      made.catch(() => {
        if (frame.isolated === made) frame.isolated = undefined;
      });
    }
    return frame.isolated;
  }

  /**
   * Runs `fn` (a function, its source, or an expression when it takes no
   * arguments) in a context, answering its JSON result. `userGesture` runs it
   * as a person's input would, so the page may open a popup from it.
   */
  private async evaluateIn<T>(frame: FrameState, contextId: number, fn: string | ((...args: never[]) => unknown), args: readonly unknown[], userGesture = false): Promise<T> {
    const source = typeof fn === 'string' ? fn : fn.toString();
    const gesture = userGesture ? { userGesture } : {};
    const answer = typeof fn === 'string' && args.length === 0
      ? await frame.session.send('Runtime.evaluate', { expression: source, contextId, returnByValue: true, awaitPromise: true, ...gesture })
      : await frame.session.send('Runtime.callFunctionOn', { functionDeclaration: source, executionContextId: contextId, arguments: args.map(argument), returnByValue: true, awaitPromise: true, ...gesture });
    if (answer.exceptionDetails !== undefined) throw new PageScriptError(thrown(answer.exceptionDetails));
    return answer.result.value as T;
  }

  /**
   * Runs `fn` in the page's own world of a frame, where the app's globals and
   * the reader's records are. `userGesture` runs it as a person's input would
   * (as Playwright evaluates a test's function), so a `window.open` in it
   * opens; the engine's own calls never pass it, since activation changes
   * what the page may do next.
   */
  async evaluateMainWorld<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = [], userGesture = false): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.mainWorld(frameId), fn, args, userGesture);
  }

  /** Runs `fn` in the engine's isolated world of a frame, apart from the app's globals. */
  async evaluateIsolated<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.ensureIsolatedWorld(frameId), fn, args);
  }

  /** Creates the page-backed probe `Mouse` uses to know whether a move triggered an HTML5 drag. */
  private createDragProbe(): DragProbe {
    let armed: FrameState[] = [];
    const cleanup = async (inspect: boolean): Promise<boolean> => {
      const frames = armed;
      armed = [];
      if (frames.length === 0) return false;
      const results = await Promise.all(frames.map(async (frame) => {
        if (this.frameStates.get(frame.frameId) !== frame || frame.isolatedWorldId === undefined) return false;
        return this.evaluateIn<boolean>(frame, frame.isolatedWorldId, CLEANUP_DRAG_PROBE, [inspect]).catch(() => false);
      }));
      return results.some(Boolean);
    };
    return {
      arm: async () => {
        const live = this.frames()
          .map((frame) => this.frameStates.get(frame.frameId))
          .filter((frame): frame is FrameState => frame !== undefined && frame.mainWorldId !== undefined);
        armed = live;
        await Promise.all(live.map((frame) => this.evaluateIsolated<void>(frame.frameId, ARM_DRAG_PROBE).catch(() => undefined)));
      },
      finish: () => cleanup(true),
      cancel: async () => {
        await cleanup(false);
      },
    };
  }

  /**
   * Keeps a constant engine function as a handle in a context until the
   * context goes. Only engine sources belong here, never call data. A
   * failed install leaves the next call free to try again.
   */
  private installed(frame: FrameState, contextId: number, source: string): Promise<string> {
    const cached = frame.functions.get(source);
    if (cached !== undefined && cached.contextId === contextId) return cached.handle;
    const handle = frame.session.send('Runtime.evaluate', { expression: `(${source})`, contextId }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
      if (result.objectId === undefined) throw new PageScriptError('the page could not install the engine function');
      return result.objectId;
    });
    frame.functions.set(source, { contextId, handle });
    handle.catch(() => {
      if (frame.functions.get(source)?.handle === handle) frame.functions.delete(source);
    });
    return handle;
  }

  /**
   * Runs one of `NodeOps` on the node `objectId` names, in the page's own
   * world of its frame, where the reader's records of closed shadow roots
   * and modal dialogs are.
   */
  async callNodeOp<K extends keyof NodeOps>(
    frameId: string,
    objectId: string,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch?: <T>(input: () => Promise<T>) => Promise<T>,
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return this.runNodeOp(frameId, { objectId }, op, args, dispatch);
  }

  /** Dereferences a reader id in the same call as the operation, without a remote object handle. */
  callRegistryOp<K extends keyof NodeOps>(
    frameId: string,
    registryId: string,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch?: <T>(input: () => Promise<T>) => Promise<T>,
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return this.runNodeOp(frameId, { value: registryId }, op, args, dispatch);
  }

  /** Chromium requires activation to move focus into a sandboxed child document. */
  private async runNodeOp<K extends keyof NodeOps>(
    frameId: string,
    node: Protocol.Runtime.CallArgument,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch: <T>(input: () => Promise<T>) => Promise<T> = (input) => input(),
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const objectId = await this.installed(frame, contextId, NODE_OP_SOURCE);
    const { result, exceptionDetails } = await dispatch(() => frame.session.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: node.objectId === undefined ? CALL_REGISTRY_OP : CALL_SELF,
      arguments: [node, { value: op }, { value: args }],
      userGesture: frameId !== this.mainFrameId && (op === 'fillValue' || op === 'focus' || op === 'selectOption'),
      returnByValue: true,
      awaitPromise: true,
    }));
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as Awaited<ReturnType<NodeOps[K]>>;
  }

  /**
   * Whether a pointer action at a point of the node's document reaches the node
   * (and, when `enabled` is true, whether the node is enabled), read in one
   * call so the two answers are of the same moment.
   */
  async checkPressable(frameId: string, registryId: string, x: number, y: number, enabled = true): Promise<Readiness> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, NODE_OP_SOURCE),
      functionDeclaration: CALL_PRESSABLE,
      arguments: [{ value: registryId }, { value: x }, { value: y }, { value: enabled }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as Readiness;
  }

  /** Follows a label node to its associated control, returning a registry id for the control or null when unchanged. */
  async followLabel(frameId: string, registryId: string): Promise<string | null> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, NODE_OP_SOURCE),
      functionDeclaration: CALL_FOLLOW_LABEL,
      arguments: [{ value: registryId }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return (result.value as string | null) ?? null;
  }

  /** Runs one of `NodeOps` that answers an element, and keeps that element as a handle in `objectGroup`; null when it answered none. */
  async callNodeOpForObject(frameId: string, objectId: string, op: 'followLabel' | 'activeUnder', objectGroup: string): Promise<string | null> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, NODE_OP_SOURCE),
      functionDeclaration: CALL_SELF,
      arguments: [{ objectId }, { value: op }, { value: [] }],
      objectGroup,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.objectId ?? null;
  }

  /**
   * Calls a constant engine function (`source`, kept as a handle in the
   * context) in the page's own world of a frame, or its isolated world, with
   * protocol arguments, and answers the raw remote object: by value, or as a
   * handle in `objectGroup`.
   */
  async callFunction(
    frameId: string,
    source: string,
    args: readonly Protocol.Runtime.CallArgument[],
    options: { readonly world?: 'main' | 'isolated'; readonly returnByValue?: boolean; readonly objectGroup?: string } = {},
  ): Promise<Protocol.Runtime.RemoteObject> {
    const frame = this.live(frameId);
    const contextId = options.world === 'isolated' ? await this.ensureIsolatedWorld(frameId) : await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, source),
      functionDeclaration: CALL_SELF,
      arguments: [...args],
      returnByValue: options.returnByValue ?? true,
      awaitPromise: true,
      ...(options.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result;
  }

  /** Calls a page function with `objectId` as its `this`, answering its JSON result. */
  async callOn<T>(frameId: string, objectId: string, functionDeclaration: string, args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: args.map(argument), returnByValue: true, awaitPromise: true });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as T;
  }

  /** The node `backendNodeId` names, as a handle in the page's own world of its frame. */
  async resolveBackendNode(frameId: string, backendNodeId: number, objectGroup?: string): Promise<string> {
    const frame = this.live(frameId);
    const executionContextId = await this.mainWorld(frameId);
    const { object } = await frame.session.send('DOM.resolveNode', { backendNodeId, executionContextId, ...(objectGroup === undefined ? {} : { objectGroup }) });
    if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the page`);
    return object.objectId;
  }

  /** The element a read listed under `registryId`, as a handle in the page's own world of its frame; stale once the document dropped it. */
  async resolveRegistryId(frameId: string, registryId: string, objectGroup?: string): Promise<string> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.evaluate', {
      expression: `(() => { const el = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(registryId)})?.deref(); return el !== undefined && el.isConnected ? el : undefined; })()`,
      contextId,
      ...(objectGroup === undefined ? {} : { objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    if (result.objectId === undefined) throw stale(`node ${registryId} is no longer in the page`);
    return result.objectId;
  }

  /** The backend id of the node a handle names. */
  async backendNodeOf(frameId: string, objectId: string): Promise<number> {
    const frame = this.live(frameId);
    return (await frame.session.send('DOM.describeNode', { objectId })).node.backendNodeId;
  }

  /** Releases one handle; never throws. */
  releaseObject(session: Session, objectId: string): void {
    void session.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }

  /** Releases every handle of an object group in a frame's session; never throws. */
  releaseGroup(frameId: string, objectGroup: string): void {
    const session = this.frameStates.get(frameId)?.session;
    if (session !== undefined) void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
  }

  /**
   * How far `point` of a frame's viewport (its origin by default) moves to
   * reach the page's: through the content box of each iframe between them,
   * and each one's own transform, measured now. With `point`, `hit` says
   * whether a click there reaches every iframe on the way: each shown and
   * uncovered. When `scrollAlign` is set, any ancestor iframe not currently
   * hit at the mapped point is scrolled into view in its parent document.
   * Undefined when the frame, or one on the way, is gone, or the way does not
   * end at the main frame: the point is then no point of the page's viewport.
   */
  async frameOffset(
    frameId: string,
    point?: { readonly x: number; readonly y: number },
    scrollAlign?: ScrollAlign,
  ): Promise<{
    readonly x: number;
    readonly y: number;
    readonly hit: boolean;
    readonly boxes: readonly { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[];
    readonly animated: boolean;
    readonly ancestorFrameIds: readonly string[];
  } | undefined> {
    const start = point ?? { x: 0, y: 0 };
    let at = start;
    let hit = true;
    let animated = false;
    const boxes: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[] = [];
    const ancestorFrameIds: string[] = [];
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) return undefined;
    while (frame.parentId !== undefined) {
      const parent = this.frameStates.get(frame.parentId);
      if (parent === undefined) return undefined;
      ancestorFrameIds.push(parent.frameId);
      const objectGroup = newObjectGroup();
      try {
        const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: frame.frameId });
        const owner = await this.resolveBackendNode(parent.frameId, backendNodeId, objectGroup);
        const box = await this.callOn<{
          x: number;
          y: number;
          hit: boolean;
          box: { left: number; top: number; width: number; height: number };
          animated: boolean;
        }>(parent.frameId, owner, FRAME_BOX, [at.x, at.y, point !== undefined, scrollAlign ?? null]);
        hit &&= box.hit;
        animated ||= box.animated;
        boxes.push(box.box);
        at = { x: box.x, y: box.y };
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause)) return undefined;
        throw cause;
      } finally {
        this.releaseGroup(parent.frameId, objectGroup);
      }
      frame = parent;
    }
    if (frame.frameId !== this.mainFrameId) return undefined;
    return { x: at.x - start.x, y: at.y - start.y, hit, boxes, animated, ancestorFrameIds };
  }

  // --- navigation ---

  /** Waits for the main frame's current document to reach `waitUntil`, once a document other than `before` (and at least `expectedLoaderId`, when given) committed. */
  private async settle(
    before: string | undefined,
    waitUntil: WaitUntil,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    what: string,
    expectedLoaderId?: string,
    beforeCommit?: number,
  ): Promise<void> {
    const event = waitUntil === 'domcontentloaded' ? 'DOMContentLoaded' : 'load';
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.waitFor(() => {
        if (this.crashedFlag) throw new EngineError('ENGINE_FAILURE', `${what}: the page crashed`, { retryable: false });
        const frame = this.frameStates.get(this.mainFrameId);
        if (frame === undefined) return undefined;
        if (expectedLoaderId !== undefined && !this.seenMainLoaders.has(expectedLoaderId) && frame.loaderId !== expectedLoaderId) return undefined;
        if (before !== undefined && frame.loaderId === before && (beforeCommit === undefined || this.documents === beforeCommit)) return undefined;
        if (waitUntil === 'commit') return true;
        if (!frame.lifecycle.has(event)) return undefined;
        if (waitUntil !== 'networkidle') return true;
        if (this.inflight.size > 0) return undefined;
        const quiet = Date.now() - this.networkQuietSince;
        if (quiet >= NETWORK_IDLE_MS) return true;
        if (idleTimer === undefined) {
          idleTimer = setTimeout(() => {
            idleTimer = undefined;
            this.changed();
          }, NETWORK_IDLE_MS - quiet + 1);
        }
        return undefined;
      }, timeoutMs, `${what} waiting for ${waitUntil}`, signal);
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    }
  }

  /** Waits for the main frame's current document (or one newer than `beforeLoaderId`) to reach `waitUntil`. */
  waitForLoadState(waitUntil: WaitUntil, timeoutMs: number, signal?: AbortSignal, beforeLoaderId?: string): Promise<void> {
    return this.settle(beforeLoaderId, waitUntil, timeoutMs, signal, 'load state');
  }

  /**
   * Runs `action` and, if it started a main-frame navigation during dispatch,
   * waits for that navigation to reach `DOMContentLoaded` (or stop loading, as
   * on a download or 204) within `timeoutMs`. Non-navigating actions return
   * immediately without waiting.
   */
  async afterAction<T>(action: () => Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    const beforeLoader = this.frameStates.get(this.mainFrameId)?.loaderId;
    let started = false;
    let stopped = false;
    let beforeUnload = false;
    const offStarted = this.session.on('Page.frameStartedLoading', ({ frameId }) => {
      if (frameId === this.mainFrameId) started = true;
    });
    const offRequested = this.session.on('Page.frameRequestedNavigation', ({ frameId, disposition }) => {
      if (frameId === this.mainFrameId && disposition === 'currentTab') started = true;
    });
    const offStopped = this.session.on('Page.frameStoppedLoading', ({ frameId }) => {
      if (frameId === this.mainFrameId && started) {
        stopped = true;
        this.changed();
      }
    });
    const offDialogOpened = this.session.on('Page.javascriptDialogOpening', ({ type }) => {
      beforeUnload = type === 'beforeunload';
    });
    const offDialogClosed = this.session.on('Page.javascriptDialogClosed', ({ result }) => {
      if (!beforeUnload) return;
      beforeUnload = false;
      if (result) return;
      stopped = true;
      this.changed();
    });
    try {
      const result = await action();
      const epilogueLeft = deadline - Date.now();
      if (!started && !stopped && !this.hasOpenDialog() && !this.closed && epilogueLeft > 0) {
        // Flush pending browser-side Page events so a navigation initiated by the input is observed before returning.
        await this.raceWait(this.session.send('Page.enable').catch(() => undefined), epilogueLeft, signal, 'action epilogue');
      }
      const frame = this.frameStates.get(this.mainFrameId);
      const changedLoader = frame !== undefined && beforeLoader !== undefined && frame.loaderId !== beforeLoader;
      if (!started && !changedLoader) return result;
      if (stopped || this.hasOpenDialog() || this.closed) return result;
      const left = deadline - Date.now();
      if (left <= 0) throw new EngineError('OPERATION_TIMEOUT', 'action navigation wait timed out', { retryable: false });
      await this.waitFor(() => {
        if (this.crashedFlag) throw new EngineError('ENGINE_FAILURE', 'action navigation: the page crashed', { retryable: false });
        if (stopped || this.hasOpenDialog()) return true;
        const now = this.frameStates.get(this.mainFrameId);
        if (now === undefined) return true;
        if (beforeLoader !== undefined && now.loaderId === beforeLoader) return undefined;
        return now.lifecycle.has('DOMContentLoaded') ? true : undefined;
      }, left, 'navigation after action', signal);
      return result;
    } finally {
      offStarted();
      offRequested();
      offStopped();
      offDialogOpened();
      offDialogClosed();
    }
  }

  /** The failure of a navigation the browser refused, classified for the caller. */
  private navigationFailure(errorText: string, url: string, options: NavigateOptions): Error {
    const aborted = options.checkRouteAbort?.();
    const failure = new NavigationError(errorText, url);
    if (aborted !== undefined) return new TestError('ACTION_FAILED', `navigation failed: a route aborted the request for ${aborted}: ${failure.message}`, { cause: failure });
    if (options.appUnreachable === true) {
      const reason = unreachableReason(failure);
      if (reason !== undefined) return new EngineError('APP_UNREACHABLE', reason, { retryable: false, cause: failure });
    }
    return failure;
  }

  /**
   * Navigates the main frame to `url` and waits for its new document to
   * reach `waitUntil` (default `load`). A move within the document (a
   * fragment) has no new document and resolves once it is made. A newer
   * navigation that replaces this one under the wait is waited for instead.
   */
  async navigate(url: string, options: NavigateOptions): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const frame = this.live(this.mainFrameId);
    const before = frame.loaderId;
    const beforeCommit = this.documents;
    const beforeWithin = this.withinDocument;
    options.signal?.throwIfAborted();
    const sent = frame.session.send('Page.navigate', { url, frameId: this.mainFrameId, ...(options.referrer === undefined ? {} : { referrer: options.referrer }) });
    const answer = await this.raceWait(sent, Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    // The browser hands a download to its download manager and aborts the navigation: the page stays where it was.
    if (answer.isDownload === true) throw new NavigationError('Download is starting', url);
    if (answer.errorText !== undefined && answer.errorText !== '') throw this.navigationFailure(answer.errorText, url, options);
    if (answer.loaderId === undefined) {
      await this.waitFor(() => (this.withinDocument !== beforeWithin || !this.mainFrameNavigating ? true : undefined), Math.max(1, deadline - Date.now()), 'navigation', options.signal);
      if ((options.waitUntil ?? 'load') === 'networkidle') {
        await this.settle(undefined, 'networkidle', Math.max(1, deadline - Date.now()), options.signal, 'navigation');
      }
      return;
    }
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'navigation', answer.loaderId, beforeCommit);
    if (options.settleScripts && this.scriptLoader === answer.loaderId) {
      const allowance = Math.min(200, (deadline - Date.now()) / 2);
      if (allowance > 0) {
        await this.raceWait(this.evaluateIsolated(this.mainFrameId, settleScripts), allowance, options.signal, 'scripts').catch((cause: unknown) => {
          if (!isNavigationRaceError(cause) && !(cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')) throw cause;
        });
      }
    }
  }

  /** Reloads the main frame's document and waits for the new one to reach `waitUntil`. */
  async reload(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const before = this.live(this.mainFrameId).loaderId;
    const beforeCommit = this.documents;
    options.signal?.throwIfAborted();
    await this.raceWait(this.session.send('Page.reload', {}), Math.max(1, deadline - Date.now()), options.signal, 'reload');
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'reload', undefined, beforeCommit);
    this.throwIfErrorPage();
  }

  /** Fails a navigation that ended on the browser's own error page (`chrome-error://`), as one the browser refused up front does. */
  private throwIfErrorPage(): void {
    const frame = this.frameStates.get(this.mainFrameId);
    if (frame?.unreachableUrl === undefined) return;
    throw new NavigationError(frame.loadError ?? 'net::ERR_FAILED', frame.unreachableUrl);
  }

  /** Goes one entry back in the tab's history; `NOT_ACTIONABLE` when there is none. */
  back(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(-1, options);
  }

  /** Goes one entry forward in the tab's history; `NOT_ACTIONABLE` when there is none. */
  forward(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(1, options);
  }

  private async traverse(delta: -1 | 1, options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const direction = delta < 0 ? 'back' : 'forward';
    const deadline = Date.now() + options.timeoutMs;
    const { currentIndex, entries } = await this.raceWait(this.session.send('Page.getNavigationHistory'), Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    const entry = entries[currentIndex + delta];
    if (entry === undefined) throw new EngineError('NOT_ACTIONABLE', `the tab has no page to go ${direction} to`, { retryable: false });
    options.signal?.throwIfAborted();
    const before = this.live(this.mainFrameId).loaderId;
    const documents = this.documents;
    const within = this.withinDocument;
    await this.raceWait(this.session.send('Page.navigateToHistoryEntry', { entryId: entry.id }), Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    // A move to an entry of the same document commits no document: the move itself is the navigation.
    await this.waitFor(() => (this.documents !== documents || this.withinDocument !== within ? true : undefined), Math.max(1, deadline - Date.now()), 'navigation', options.signal);
    if (this.documents === documents) {
      if ((options.waitUntil ?? 'load') === 'networkidle') {
        await this.settle(undefined, 'networkidle', Math.max(1, deadline - Date.now()), options.signal, 'navigation');
      }
      return;
    }
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'navigation', undefined, documents);
    this.throwIfErrorPage();
  }

  /** Bounds a protocol call by a timeout and a signal. */
  private raceWait<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<T> {
    const aborting = signal === undefined ? work : raceAbort(work, signal, what);
    return withTimeout(aborting, timeoutMs, () => new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
  }

  // --- document scripts and clock ---

  /** Adds one script every new document of the page runs before its own, in every session; a document already loaded does not run it. */
  async addInitScript(source: string): Promise<void> {
    this.initScripts.push(source);
    await Promise.all(this.allSessions().map((session) => session.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined)));
  }

  private fillLock: Promise<void> = Promise.resolve();

  /** Serializes fills on one tab so concurrent plain and sensitive fills cannot contend over focus or sensitive-fill guards. */
  async withFillLock<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const previous = this.fillLock;
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    this.fillLock = previous.then(() => next, () => next);
    try {
      await raceAbort(previous, signal, 'waiting for previous fill');
      return await run();
    } finally {
      release();
    }
  }

  /** Resolves a registered element into the frame's isolated world and arms the sensitive-fill target guard on it. */
  async armSensitiveTarget(
    frameId: string,
    registryId: string,
    token: number,
    requireSecure: boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly reason?: SensitiveFillFailureReason }> {
    const frame = this.live(frameId);
    const objectGroup = newObjectGroup();
    const armDeadline = Date.now() + Math.max(1, timeoutMs);
    const run = async (): Promise<{ readonly ok: boolean; readonly reason?: SensitiveFillFailureReason }> => {
      try {
        const mainObjectId = await this.resolveRegistryId(frameId, registryId, objectGroup);
        const { node } = await frame.session.send('DOM.describeNode', { objectId: mainObjectId });
        const isolatedContextId = await this.ensureIsolatedWorld(frameId);
        const { object } = await frame.session.send('DOM.resolveNode', {
          backendNodeId: node.backendNodeId,
          executionContextId: isolatedContextId,
          objectGroup,
        });
        if (object.objectId === undefined) return { ok: false, reason: 'detached' };
        if (signal.aborted || Date.now() >= armDeadline) {
          throw new EngineError('OPERATION_TIMEOUT', 'sensitive fill target guard timed out before arming', { retryable: false });
        }
        const answer = await frame.session.send('Runtime.callFunctionOn', {
          objectId: object.objectId,
          functionDeclaration: `function (token, secure) {
            ${SENSITIVE_FILL_GUARD_INIT};
            return globalThis.__e2eSensitiveGuard.armTarget(token, this, secure);
          }`,
          arguments: [{ value: token }, { value: requireSecure }],
          returnByValue: true,
        });
        if (answer.exceptionDetails !== undefined) throw new PageScriptError(thrown(answer.exceptionDetails));
        return answer.result.value as { readonly ok: boolean; readonly reason?: SensitiveFillFailureReason };
      } finally {
        this.releaseGroup(frameId, objectGroup);
      }
    };
    return this.raceWait(run(), Math.max(1, timeoutMs), signal, 'sensitive fill target guard');
  }

  /** Arms the isolated-world sensitive-fill blocker on one frame, bounded by `timeoutMs` and `signal`. */
  async armSensitiveBlock(frameId: string, token: number, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const armDeadline = Date.now() + Math.max(1, timeoutMs);
    const run = async (): Promise<void> => {
      const frame = this.live(frameId);
      const contextId = await this.ensureIsolatedWorld(frameId);
      if (signal.aborted || Date.now() >= armDeadline) {
        throw new EngineError('OPERATION_TIMEOUT', 'sensitive fill foreign guard timed out before arming', { retryable: false });
      }
      await this.evaluateIn<void>(frame, contextId, `function (token) {
        ${SENSITIVE_FILL_GUARD_INIT};
        globalThis.__e2eSensitiveGuard.armBlock(token);
      }`, [token]);
    };
    await this.raceWait(run(), Math.max(1, timeoutMs), signal, 'sensitive fill foreign guard');
  }

  /** Disarms the isolated-world sensitive-fill guard on one frame if it holds `token`. */
  async disarmSensitiveGuard(
    frameId: string,
    token: number,
    timeoutMs: number,
  ): Promise<{ readonly matched: boolean; readonly blocked: boolean; readonly delivered: boolean; readonly reason?: SensitiveFillFailureReason }> {
    const frame = this.frameStates.get(frameId);
    if (frame === undefined || frame.isolatedWorldId === undefined) {
      return { matched: false, blocked: false, delivered: false };
    }
    const run = (): Promise<{ readonly matched: boolean; readonly blocked: boolean; readonly delivered: boolean; readonly reason?: SensitiveFillFailureReason }> =>
      this.evaluateIn(frame, frame.isolatedWorldId!, `function (token) {
        const guard = globalThis.__e2eSensitiveGuard;
        return guard ? guard.disarm(token) : { matched: false, blocked: false, delivered: false };
      }`, [token]);
    return this.raceWait(run(), Math.max(1, timeoutMs), undefined, 'sensitive fill guard cleanup');
  }

  /**
   * Installs a temporary isolated-world new-document script on every current
   * and future page/iframe session until `dispose()` removes it. Fails closed
   * if any live session rejects installation or removal.
   */
  async addTemporaryIsolatedInitScript(
    source: string,
    timeoutMs: number,
    signal: AbortSignal,
    cleanupTimeoutMs = 2_000,
  ): Promise<{ readonly dispose: () => Promise<void>; readonly check: () => void }> {
    const installed: { readonly session: Session; readonly identifier: string }[] = [];
    const seen = new Set<string>();
    let disposed = false;
    let failed: unknown;
    const dispose = async (): Promise<void> => {
      disposed = true;
      this.hooks.delete(hook);
      const settled = await Promise.allSettled(installed.map(async ({ session, identifier }) => {
        try {
          await this.raceWait(
            session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }),
            Math.max(1, cleanupTimeoutMs),
            undefined,
            'sensitive fill document guard cleanup',
          );
        } catch (cause) {
          if (isDisconnectedError(cause) || !this.sessions.has(session.sessionId)) return;
          throw cause;
        }
      }));
      const removalFailure = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
      if (removalFailure !== undefined) throw removalFailure.reason;
    };
    const install = async (session: Session): Promise<void> => {
      try {
        const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: WORLD_NAME });
        if (disposed) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => undefined);
          return;
        }
        installed.push({ session, identifier });
      } catch (cause) {
        if (isDisconnectedError(cause) || !this.sessions.has(session.sessionId)) return;
        throw cause;
      }
    };
    const hook: ChildSessionHook = async (session, info) => {
      if (disposed || (info.type !== 'page' && info.type !== 'iframe') || seen.has(session.sessionId)) return;
      seen.add(session.sessionId);
      try {
        await install(session);
      } catch (cause) {
        failed ??= cause;
        throw cause;
      }
    };
    const existing = this.allSessions();
    for (const session of existing) seen.add(session.sessionId);
    this.hooks.add(hook);
    let settled: PromiseSettledResult<void>[];
    try {
      settled = await this.raceWait(Promise.allSettled(existing.map(install)), Math.max(1, timeoutMs), signal, 'sensitive fill document guard');
    } catch (cause) {
      await dispose().catch(() => undefined);
      throw cause;
    }
    const installFailure = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (installFailure !== undefined) {
      await dispose().catch(() => undefined);
      throw installFailure.reason;
    }
    return {
      dispose,
      check: () => {
        if (failed !== undefined) throw failed;
      },
    };
  }

  /**
   * Runs one clock call in every frame of the page, installing the clock
   * first where it is not yet, and adds it to the document scripts, so the
   * documents that come next replay it in order with the other scripts. A
   * frame that navigates under the call has no clock to move; a page timer
   * the call runs that throws fails it.
   */
  async applyClock(call: ClockCall, at?: number): Promise<void> {
    const browserAt = at ?? await this.evaluateIsolated<number>(this.mainFrameId, 'Date.now()').catch(() => Date.now());
    await this.addInitScript(clockScript([call], browserAt));
    const failures: unknown[] = [];
    await Promise.all(this.frames().map(async ({ frameId }) => {
      try {
        await this.evaluateMainWorld(frameId, clockControl, [call]);
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE')) return;
        failures.push(cause);
      }
    }));
    if (failures.length > 0) throw failures[0];
  }

  /** The latest time a page clock reads across the frames, or undefined before any has one. */
  async clockNow(): Promise<number | undefined> {
    // oxlint-disable-next-line no-underscore-dangle -- Playwright's name for its page clock, which the clock keeps
    const read = 'globalThis.__pwClock?.controller.now()';
    const times = await Promise.all(this.frames().map(({ frameId }) => this.evaluateMainWorld<number | undefined>(frameId, read).catch(() => undefined)));
    const known = times.filter((time) => typeof time === 'number');
    return known.length === 0 ? undefined : Math.max(...known);
  }

  // --- emulation ---

  /** The emulation commands for one session; `main` includes the viewport, which belongs to the page alone. */
  private emulationCommands(session: Session, main: boolean, only?: keyof PageEmulation): Promise<unknown>[] {
    const { viewport, deviceScaleFactor, media, userAgent, locale, timezoneId } = this.emulation;
    const sends: Promise<unknown>[] = [];
    const wants = (key: keyof PageEmulation): boolean => only === undefined || only === key || (only === 'viewport' && key === 'deviceScaleFactor');
    if (main && wants('viewport') && viewport !== undefined) {
      sends.push(viewport === null
        ? session.send('Emulation.clearDeviceMetricsOverride')
        : session.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: deviceScaleFactor ?? 1, mobile: false, screenWidth: viewport.width, screenHeight: viewport.height }));
    }
    if (wants('media') && media !== undefined) {
      const features: Protocol.Emulation.MediaFeature[] = [];
      if (media.colorScheme !== undefined) features.push({ name: 'prefers-color-scheme', value: media.colorScheme });
      if (media.reducedMotion !== undefined) features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion });
      sends.push(session.send('Emulation.setEmulatedMedia', { features }));
    }
    if ((wants('userAgent') || wants('locale')) && (userAgent !== undefined || locale !== undefined)) {
      // An empty userAgent keeps Chromium's own User-Agent and Client Hints when only locale is set.
      const userAgentMetadata = userAgent === undefined ? undefined : buildUserAgentMetadata(userAgent);
      sends.push(session.send('Emulation.setUserAgentOverride', {
        userAgent: userAgent ?? '',
        ...(locale === undefined ? {} : { acceptLanguage: locale }),
        ...(userAgentMetadata === undefined ? {} : { userAgentMetadata }),
      }));
    }
    if (wants('locale') && locale !== undefined) {
      sends.push(
        session.send('Emulation.setLocaleOverride', { locale }).catch((cause: unknown) => {
          // A same-origin popup can share its opener's renderer process, which already has the context's locale override.
          if (cause instanceof Error && /Another locale override is already in effect/i.test(cause.message)) return;
          throw cause;
        }),
      );
    }
    if (wants('timezoneId') && timezoneId !== undefined) sends.push(session.send('Emulation.setTimezoneOverride', { timezoneId }));
    return sends;
  }

  /** User-agent and accept-language overrides for a dedicated worker session. */
  private workerEmulationCommands(session: Session, only?: keyof PageEmulation): Promise<unknown>[] {
    if (only !== undefined && only !== 'userAgent' && only !== 'locale') return [];
    const { userAgent, locale } = this.emulation;
    if (userAgent === undefined && locale === undefined) return [];
    const userAgentMetadata = userAgent === undefined ? undefined : buildUserAgentMetadata(userAgent);
    return [
      session.send('Emulation.setUserAgentOverride', {
        userAgent: userAgent ?? '',
        ...(locale === undefined ? {} : { acceptLanguage: locale }),
        ...(userAgentMetadata === undefined ? {} : { userAgentMetadata }),
      }).catch(() => undefined),
    ];
  }

  /** Applies one emulation setting on every session of the page and keeps it for the ones that attach later. */
  private async emulate(change: PageEmulation, key: keyof PageEmulation): Promise<void> {
    this.emulation = { ...this.emulation, ...change };
    await Promise.all([...this.sessions.values()].flatMap(({ session, info }) =>
      info.type === 'worker'
        ? this.workerEmulationCommands(session, key)
        : info.type === 'page' || info.type === 'iframe'
          ? this.emulationCommands(session, session === this.session, key)
          : []));
  }

  /** Sizes the viewport in CSS pixels, at `deviceScaleFactor` device pixels each (default 1); null clears the override. */
  setViewport(size: { readonly width: number; readonly height: number } | null, deviceScaleFactor?: number): Promise<void> {
    return this.emulate({ viewport: size, ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }) }, 'viewport');
  }

  /** Emulates `prefers-color-scheme` and `prefers-reduced-motion`. */
  emulateMedia(media: WebMedia): Promise<void> {
    return this.emulate({ media: { ...this.emulation.media, ...media } }, 'media');
  }

  /** Reports `userAgent` in `navigator.userAgent` and the request header. */
  setUserAgent(userAgent: string): Promise<void> {
    return this.emulate({ userAgent }, 'userAgent');
  }

  /** Emulates a locale: `navigator.language`, `Intl`, and `Accept-Language`. */
  setLocale(locale: string): Promise<void> {
    return this.emulate({ locale }, 'locale');
  }

  /** Emulates a time zone by its IANA id. */
  setTimezone(timezoneId: string): Promise<void> {
    return this.emulate({ timezoneId }, 'timezoneId');
  }

  /** Shows the tab in its window. */
  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  /** The viewport's size in CSS pixels, read in the page. */
  async viewportSize(): Promise<{ width: number; height: number }> {
    return this.evaluateIsolated(this.mainFrameId, '({ width: innerWidth, height: innerHeight })');
  }

  // --- file choosers ---

  /**
   * Runs `trigger`, then `use` with the file chooser it opened, held back
   * from the screen. Fails `NOT_ACTIONABLE` when none opens by `timeoutMs`.
   * A chooser names no click that opened it, so one such upload runs on the
   * page at a time, through `use`: two that waited at once could each take
   * the other's chooser. The next one waits for every upload before it,
   * each no longer than its own budget, so a reply that never comes holds
   * up no later upload, and one whose budget ran out while it waited
   * neither clicks nor lets the next start ahead of the one still running.
   */
  withFileChooser<T>(trigger: () => Promise<void>, use: (chooser: FileChooser) => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    const left = (): number => Math.max(1, deadline - Date.now());
    const before = this.chooserTurn;
    let releaseTurn!: () => void;
    const thisTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    // Keep prior uploads in the chain: one whose budget expires while queued does not let the next start ahead of an upload still running.
    this.chooserTurn = Promise.all([before, thisTurn]).then(() => undefined);
    return (async (): Promise<T> => {
      try {
        await this.raceWait(before, left(), signal, 'file chooser');
      } catch (cause) {
        releaseTurn();
        throw cause;
      }
      let opened!: (chooser: FileChooser) => void;
      const chooser = new Promise<FileChooser>((resolve) => {
        opened = resolve;
      });
      this.chooserWaits.push(opened);
      const forget = (): void => {
        const at = this.chooserWaits.indexOf(opened);
        if (at !== -1) this.chooserWaits.splice(at, 1);
      };
      try {
        if (signal?.aborted) throw callAborted(signal, 'file chooser');
        if (Date.now() >= deadline) throw new EngineError('OPERATION_TIMEOUT', `file chooser timed out after ${timeoutMs}ms`, { retryable: false });
        // Bounded as the wait is: a trigger that never answers must not keep its wait in the queue.
        await this.raceWait(trigger(), left(), signal, 'file chooser');
        const found = await this.raceWait(chooser, left(), signal, 'file chooser').catch((cause: unknown) => {
          if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
            throw new EngineError('NOT_ACTIONABLE', 'upload clicked the control but it opened no file chooser', { retryable: false, cause });
          }
          throw cause;
        });
        return await use(found);
      } finally {
        forget();
        releaseTurn();
      }
    })();
  }

  // --- lifetime ---

  /** Closes the tab; resolves once the browser took the request. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.connection.root.send('Target.closeTarget', { targetId: this.targetId }).catch((cause: unknown) => {
      if (!this.closed && !this.connection.isClosed()) throw cause;
    });
  }

  /** Listens on the browser session for the page's session going away. */
  private watchRoot(): void {
    const root = this.connection.root;
    this.rootOffs.push(
      root.on('Target.detachedFromTarget', ({ sessionId }) => {
        if (sessionId === this.session.sessionId) this.markClosed();
      }),
      root.on('Target.targetDestroyed', ({ targetId }) => {
        if (targetId === this.targetId) this.markClosed();
      }),
      root.on('Target.targetCrashed', ({ targetId }) => {
        if (targetId === this.targetId) this.markCrashed();
      }),
      this.connection.onClose(() => this.markClosed()),
    );
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.keyboard.reset();
    this.mouse.reset();
    for (const off of this.rootOffs) off();
    for (const { offs } of this.sessions.values()) for (const off of offs) off();
    this.changed();
    for (const handler of Array.from(this.closeHandlers)) {
      try {
        handler();
      } catch {
        // A listener that throws must not keep the others from learning the tab closed.
      }
    }
    this.closeHandlers.clear();
  }

  private markCrashed(): void {
    if (this.crashedFlag) return;
    this.crashedFlag = true;
    this.keyboard.reset();
    this.mouse.reset();
    for (const frame of this.frameStates.values()) this.dropContexts(frame);
    this.changed();
    for (const handler of Array.from(this.crashHandlers)) {
      try {
        handler();
      } catch {
        // As for close: every listener hears of the crash.
      }
    }
  }

  // --- sessions and frames ---

  /**
   * Sets up one session: listeners first, then every command in one batch
   * (a session runs them in order), then lets a held target run. The hooks
   * of `onChildSession` run before it does.
   */
  private async setUpSession(session: Session, info: ChildSessionInfo, main: boolean): Promise<void> {
    const offs = this.listen(session);
    this.sessions.set(session.sessionId, { session, info, offs });
    const { fonts } = await browserInfoFor(this.connection);
    const readerScripts = [
      ...READER_INIT_SCRIPTS.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true })),
      session.send('Page.addScriptToEvaluateOnNewDocument', { source: SENSITIVE_FILL_GUARD_INIT, worldName: WORLD_NAME, runImmediately: true }),
    ];
    const runImmediately = main && this.runInitScriptsNow;
    const userScripts = this.initScripts.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, ...(runImmediately ? { runImmediately } : {}) }));
    const tree = session.send('Page.getFrameTree');
    const commands: Promise<unknown>[] = [
      session.send('Page.enable'),
      tree,
      session.send('Page.setLifecycleEventsEnabled', { enabled: true }),
      session.send('Runtime.enable'),
      session.send('Log.enable').catch(() => undefined),
      session.send('Network.enable'),
      session.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined),
      session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      ...(main ? [session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)] : []),
      ...(fonts === undefined ? [] : [session.send('Page.setFontFamilies', fonts).catch(() => undefined)]),
      ...this.emulationCommands(session, main),
      ...readerScripts,
      ...userScripts,
    ];
    const hooked = this.runHooks(session, info);
    // Sent behind the setup, never after its answers: a session runs commands in order, and Chrome holds a new window's renderer commands until its target runs.
    const running = session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    try {
      // The hooks settle with the commands, so a hook that fails first is never a rejection nobody heard.
      const settled = await Promise.allSettled([...commands, hooked]);
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      this.claimTree((await tree).frameTree, session);
    } finally {
      await running;
    }
  }

  /** Starts every child-session hook at once, so each sends its setup before the target runs; rejects with the first that fails. */
  private async runHooks(session: Session, info: ChildSessionInfo): Promise<void> {
    await Promise.all([...this.hooks].map(async (hook) => hook(session, info)));
  }

  /** Takes the frames a session's tree holds as that session's. */
  private claimTree(tree: Protocol.Page.FrameTree, session: Session): void {
    const visit = (node: Protocol.Page.FrameTree): void => {
      const { frame } = node;
      const current = this.upsertFrame(frame.id, frame.parentId, session);
      // A popup may have committed while the remaining setup commands were in flight.
      if (current.url === '') this.committed(frame, session, false);
      for (const child of node.childFrames ?? []) visit(child);
    };
    if (session === this.session) this.mainFrameId = tree.frame.id;
    visit(tree);
    this.changed();
  }

  private upsertFrame(frameId: string, parentId: string | undefined, session: Session): FrameState {
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) {
      frame = { frameId, parentId, session, url: '', name: '', loaderId: '', unreachableUrl: undefined, loadError: undefined, lifecycle: new Set(), mainWorldId: undefined, isolatedWorldId: undefined, isolated: undefined, functions: new Map() };
      this.frameStates.set(frameId, frame);
      this.frameChangeCount += 1;
    } else {
      if (frame.session !== session) {
        this.frameChangeCount += 1;
        this.dropContexts(frame);
        frame.session = session;
      }
      if (parentId !== undefined) frame.parentId = parentId;
    }
    return frame;
  }

  /** The frame's contexts are gone: its next call waits for new ones. */
  private dropContexts(frame: FrameState): void {
    frame.mainWorldId = undefined;
    frame.isolatedWorldId = undefined;
    frame.isolated = undefined;
    frame.functions.clear();
  }

  /** A frame committed a document (or a session reported the one it shows). */
  private committed(frame: Protocol.Page.Frame, session: Session, navigated: boolean): void {
    const state = this.upsertFrame(frame.id, frame.parentId, session);
    const newDocument = state.loaderId !== frame.loaderId;
    state.url = frame.url + (frame.urlFragment ?? '');
    state.name = frame.name ?? '';
    state.unreachableUrl = frame.unreachableUrl;
    if (newDocument) {
      this.frameChangeCount += 1;
      state.loaderId = frame.loaderId;
      if (navigated) {
        state.lifecycle = new Set();
        state.isolatedWorldId = undefined;
        state.isolated = undefined;
      }
    }
    if (navigated) {
      // The frames of the document it replaced went with it. Chromium reports each of them detached, but one whose report
      // never arrived reads as a frame that paints with no document to mask, which would withhold every screenshot after.
      for (const child of this.childFrames(frame.id)) this.removeFrame(child.frameId);
    }
    if (navigated && frame.id === this.mainFrameId && frame.parentId === undefined) {
      this.documents += 1;
      this.crashedFlag = false;
    }
    if (navigated) {
      // The old document's requests end with it; the new one's own (its document request included) still count.
      this.dropInflight((request) => request.frameId === frame.id && request.loaderId !== frame.loaderId);
      this.networkQuietSince = Date.now();
    }
  }

  /** Stops counting the requests `gone` names toward `networkidle`; the quiet starts over if none is left. */
  private dropInflight(gone: (request: InflightRequest) => boolean): void {
    if (this.inflight.size === 0) return;
    for (const [requestId, request] of this.inflight) if (gone(request)) this.inflight.delete(requestId);
    if (this.inflight.size === 0) this.networkQuietSince = Date.now();
  }

  /** Forgets a frame and every frame inside it. */
  private removeFrame(frameId: string): void {
    for (const child of Array.from(this.frameStates.values())) if (child.parentId === frameId) this.removeFrame(child.frameId);
    if (this.frameStates.delete(frameId)) this.frameChangeCount += 1;
    this.dropInflight((request) => request.frameId === frameId);
  }

  /** The frame state a context belongs to, by its session and id. */
  private frameOfContext(session: Session, contextId: number): FrameState | undefined {
    for (const frame of this.frameStates.values()) if (frame.session === session && (frame.mainWorldId === contextId || frame.isolatedWorldId === contextId)) return frame;
    return undefined;
  }

  /**
   * Counts a request toward `networkidle`, unless it never goes over the
   * network or stays open by design (an event stream), and notes a
   * document request, whose failure an error page reports.
   */
  private requestStarted(session: Session, event: Protocol.Network.RequestWillBeSentEvent): void {
    if (event.request.url.startsWith('data:') || event.frameId === undefined) return;
    const key = `${session.sessionId}:${event.requestId}`;
    if (event.type === 'Script' && event.frameId === this.mainFrameId) this.scriptLoader = event.loaderId;
    if (event.type === 'Document') {
      this.documentRequests.set(key, event.frameId);
      const frame = this.frameStates.get(event.frameId);
      if (frame !== undefined) frame.loadError = undefined;
    }
    if (event.type === 'EventSource' || event.type === 'WebSocket') return;
    if (this.inflight.size === 0) this.changed();
    this.inflight.set(event.requestId, { sessionId: session.sessionId, frameId: event.frameId, loaderId: event.loaderId });
  }

  private requestEnded(session: Session, requestId: string, errorText?: string): void {
    const key = `${session.sessionId}:${requestId}`;
    const documentFrame = this.documentRequests.get(key);
    if (documentFrame !== undefined) {
      this.documentRequests.delete(key);
      const frame = this.frameStates.get(documentFrame);
      if (frame !== undefined && errorText !== undefined) frame.loadError = errorText;
    }
    if (!this.inflight.delete(requestId)) return;
    if (this.inflight.size === 0) {
      this.networkQuietSince = Date.now();
      this.changed();
    }
  }

  /** Every event of one session the page keeps track of; answers the unsubscribes. */
  private listen(session: Session): (() => void)[] {
    const offs: (() => void)[] = [
      session.on('Page.frameAttached', ({ frameId, parentFrameId }) => {
        this.upsertFrame(frameId, parentFrameId, session);
        this.changed();
      }),
      session.on('Page.frameStartedLoading', ({ frameId }) => {
        if (frameId === this.mainFrameId) {
          this.mainFrameNavigating = true;
          this.changed();
        }
      }),
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.id === this.mainFrameId) {
          this.mainFrameNavigating = false;
          if (frame.loaderId !== '') this.seenMainLoaders.add(frame.loaderId);
        }
        this.committed(frame, session, true);
        this.changed();
      }),
      session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        const frame = this.frameStates.get(frameId);
        if (frame !== undefined) frame.url = url;
        if (frameId === this.mainFrameId) {
          this.mainFrameNavigating = false;
          this.withinDocument += 1;
        }
        this.changed();
      }),
      session.on('Page.frameDetached', ({ frameId, reason }) => {
        // A swapped frame moves to an out-of-process iframe's session, which claims it when it attaches.
        if (reason !== 'swap') this.removeFrame(frameId);
        this.changed();
      }),
      session.on('Page.lifecycleEvent', ({ frameId, loaderId, name }) => {
        const frame = this.frameStates.get(frameId);
        if (frame === undefined) return;
        if (name === 'init') {
          if (frame.loaderId !== loaderId) this.frameChangeCount += 1;
          if (frameId === this.mainFrameId && loaderId !== '') this.seenMainLoaders.add(loaderId);
          frame.loaderId = loaderId;
          frame.lifecycle = new Set();
        } else if (frame.loaderId === loaderId || frame.loaderId === '') {
          frame.lifecycle.add(name);
        }
        this.changed();
      }),
      session.on('Page.frameStoppedLoading', ({ frameId }) => {
        if (frameId === this.mainFrameId) this.mainFrameNavigating = false;
        // A document that loads no resources of its own (about:blank, an error page) reports no lifecycle; stopping says it has loaded.
        const frame = this.frameStates.get(frameId);
        if (frame === undefined) return;
        frame.lifecycle.add('DOMContentLoaded');
        frame.lifecycle.add('load');
        this.changed();
      }),
      session.on('Runtime.executionContextCreated', ({ context }) => {
        const aux = context.auxData as { frameId?: string; isDefault?: boolean } | undefined;
        if (aux?.frameId === undefined) return;
        const frame = this.frameStates.get(aux.frameId) ?? this.upsertFrame(aux.frameId, undefined, session);
        if (frame.session !== session) return;
        if (aux.isDefault === true) {
          // A new document can come without a commit (`document.write` on the initial `about:blank`): a capture under it is withheld.
          this.frameChangeCount += 1;
          frame.mainWorldId = context.id;
          frame.functions.clear();
        } else if (context.name === WORLD_NAME) {
          frame.isolatedWorldId = context.id;
        }
        this.changed();
      }),
      session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
        const frame = this.frameOfContext(session, executionContextId);
        if (frame === undefined) return;
        if (frame.mainWorldId === executionContextId) {
          frame.mainWorldId = undefined;
          frame.functions.clear();
        }
        if (frame.isolatedWorldId === executionContextId) {
          frame.isolatedWorldId = undefined;
          frame.isolated = undefined;
        }
      }),
      session.on('Runtime.executionContextsCleared', () => {
        for (const frame of this.frameStates.values()) if (frame.session === session) this.dropContexts(frame);
      }),
      session.on('Network.requestWillBeSent', (event) => {
        // A redirect reuses the request id: the request is still the same one in flight.
        this.requestStarted(session, event);
      }),
      session.on('Network.loadingFinished', ({ requestId }) => this.requestEnded(session, requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => this.requestEnded(session, requestId, errorText)),
      session.on('Page.javascriptDialogOpening', (event) => this.dialogOpened(session, event)),
      session.on('Page.javascriptDialogClosed', () => {
        // The browser closes a dialog on its own too, as when its document goes: the oldest of the session is the one.
        const record = this.openDialogs.find((dialog) => dialog.session === session && dialog.open);
        if (record !== undefined) this.dialogDone(record);
      }),
      session.on('Page.fileChooserOpened', ({ frameId, mode, backendNodeId }) => {
        // One wait per chooser, the oldest: two waits never share one.
        this.chooserWaits.shift()?.({ session, frameId, mode, backendNodeId });
      }),
      session.on('Target.attachedToTarget', (event) => void this.childAttached(event)),
      session.on('Target.detachedFromTarget', ({ sessionId }) => this.childDetached(sessionId)),
    ];
    if (session === this.session) {
      offs.push(session.on('Inspector.targetCrashed', () => this.markCrashed()), session.on('Inspector.detached', () => this.markClosed()));
    }
    return offs;
  }

  /** An out-of-process iframe or a worker attached, held until it is set up. */
  private async childAttached({ sessionId, targetInfo }: Protocol.Target.AttachedToTargetEvent): Promise<void> {
    const child = this.connection.session(sessionId);
    const info: ChildSessionInfo = { targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url };
    if (targetInfo.type !== 'iframe') {
      // A worker has no frames: the hooks and user-agent/locale overrides run before it starts.
      const offs = targetInfo.type === 'worker'
        ? [
          child.on('Target.attachedToTarget', (event) => void this.childAttached(event)),
          child.on('Target.detachedFromTarget', ({ sessionId: detached }) => this.childDetached(detached)),
        ]
        : [];
      this.sessions.set(sessionId, { session: child, info, offs });
      // A worker has no frame to mark and nothing to report to: it runs whatever its hooks did.
      const setup: Promise<unknown>[] = [this.runHooks(child, info).catch(() => undefined)];
      if (targetInfo.type === 'worker') {
        setup.push(...this.workerEmulationCommands(child));
        setup.push(child.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined));
      }
      await Promise.all([...setup, child.send('Runtime.runIfWaitingForDebugger').catch(() => undefined)]);
      return;
    }
    // The frame keeps its place in the tree while its document moves to the new session.
    const existing = this.frameStates.get(targetInfo.targetId);
    this.upsertFrame(targetInfo.targetId, existing?.parentId, child);
    // Nothing waits on an out-of-process iframe's setup to fail with it: the frame is marked instead, and a capture withholds what it shows.
    await this.setUpSession(child, info, false).catch(() => {
      this.failedSessions.add(child);
      this.frameChangeCount += 1;
      this.changed();
    });
  }

  /** A child session went away: the frames it still held go with it, unless a parent session claimed them back. */
  private childDetached(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    this.sessions.delete(sessionId);
    for (const off of entry.offs) off();
    for (const frame of Array.from(this.frameStates.values())) if (frame.session === entry.session && this.frameStates.has(frame.frameId)) this.removeFrame(frame.frameId);
    this.dropInflight((request) => request.sessionId === sessionId);
    for (const key of Array.from(this.documentRequests.keys())) if (key.startsWith(`${sessionId}:`)) this.documentRequests.delete(key);
    this.changed();
  }

  /** A dialog closed, answered or not: it blocks the page no longer. */
  private dialogDone(record: { readonly session: Session; open: boolean }): void {
    if (!record.open) return;
    record.open = false;
    this.openDialogs.splice(this.openDialogs.indexOf(record), 1);
    this.changed();
  }

  /** Hands a dialog to the caller, or dismisses it when nobody listens. */
  private dialogOpened(session: Session, event: Protocol.Page.JavascriptDialogOpeningEvent): void {
    const record = { session, open: true };
    this.openDialogs.push(record);
    let handled = false;
    const answer = async (accept: boolean, promptText?: string): Promise<void> => {
      if (handled) throw new Error('the dialog was already accepted or dismissed');
      handled = true;
      try {
        await session.send('Page.handleJavaScriptDialog', { accept, ...(promptText === undefined ? {} : { promptText }) });
      } finally {
        this.dialogDone(record);
      }
    };
    const dialog: CdpDialog = {
      type: () => event.type,
      message: () => event.message,
      defaultValue: () => event.defaultPrompt ?? '',
      accept: (promptText) => answer(true, promptText),
      dismiss: () => answer(false),
    };
    this.changed();
    if (this.onDialog === undefined) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    try {
      this.onDialog(dialog);
    } catch {
      void dialog.dismiss().catch(() => undefined);
    }
  }
}
