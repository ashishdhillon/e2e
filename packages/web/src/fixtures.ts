/** What a `web()` target adds to a test's `context` and each `screen`, as types only. */

import type { ActionOptions, App, JsonValue, Keyboard, Locator, WindowScreen } from '@e2e-dev/core';
import type { EngineExtensionOf, ScreenQueries, ContextBase, WindowScreens } from '@e2e-dev/core/engine';
import type { NavigationEvent } from './page-members.ts';
import type { BrowserMembers, WebMetadata } from './browser.ts';
import type { WebMcp } from './webmcp.ts';

/**
 * `app` on a web target: `open()` activates the first tab or opens it
 * at the configured URL or the URL returned by the app's service.
 * `close()` closes every tab and keeps the browser context, its cookies,
 * storage, and routes.
 */
export interface WebApp extends App {
  /** The resolved app URL without a trailing slash, as in `${app.baseUrl}/api/users`. */
  readonly baseUrl: string;
}

/**
 * The query scope `screen.frameLocator` returns, and nothing that acts on
 * the screen around the frame: tap, scroll, or read through a locator made
 * here. Every `Screen` query answers from inside the frame, and because the frame's document is the
 * browser's, the web-only escape hatches follow it in: `locator` for a CSS
 * or XPath selector on a control with no accessible name, `frameLocator`
 * for a frame nested inside this one.
 */
export interface FrameScreen extends ScreenQueries {
  /** Creates a web-only CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * What a web target adds to each screen: the tab's page calls, its history,
 * keys, and mouse, and its selector queries, on this tab.
 */
export interface WebScreenMembers {
  /** Returns the tab's current URL. */
  url(): Promise<string>;
  /** Waits for this tab's URL to match: a glob against the resolved app URL, or a RegExp. */
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Reloads the tab's document. */
  reload(options?: ActionOptions): Promise<void>;
  /** Navigates the tab's history forward once. */
  forward(options?: ActionOptions): Promise<void>;
  /** Keys sent to this tab, by Playwright's key names. */
  readonly keyboard: WebKeyboard;
  /**
   * Direct pointer input on this tab, independent of agent observations.
   * After CDP recovery, test code can read current geometry with `evaluate`
   * before starting a pointer sequence.
   */
  readonly mouse: WebMouse;
  /**
   * Creates a web-only CSS or XPath locator on this tab. With `within`, the
   * selector runs from each element that locator matches, like Playwright's
   * `within.locator(selector)`, and inside its frame.
   */
  locator(selector: string, options?: { within?: Locator }): Locator;
  /** Creates a screen query scope inside one iframe of this tab. */
  frameLocator(selector: string): FrameScreen;
  /** Evaluates trusted test code in the tab's page: a function, or a string expression whose value is returned, called first if it is a function. */
  evaluate<T extends JsonValue>(fn: string | (() => T | Promise<T>)): Promise<T>;
  /** Evaluates trusted test code with one required JSON-safe argument. */
  evaluate<T extends JsonValue, Arg extends JsonValue>(fn: string | ((arg: Arg) => T | Promise<T>), arg: Arg): Promise<T>;
  /**
   * The tools this tab's page registers through WebMCP
   * (`document.modelContext`, `navigator.modelContext` on Firefox), read and
   * called from test code with no model involved, even when the tab is in the
   * background. It covers the page's main frame. Needs a browser with WebMCP:
   * `web({ webMcp: true })`, or `--enable-features=WebMCP` on a browser the
   * engine attaches to, and a page in a secure context; on a page without
   * WebMCP both calls reject with `UNSUPPORTED_CAPABILITY`. Names,
   * descriptions, schemas, and results come from the page, so treat them as
   * untrusted input.
   */
  readonly webMcp: WebMcp;
}

/** What `screen.keyboard.type` takes beside the text. */
export interface WebTypeOptions extends ActionOptions {
  /** Milliseconds between keys. Default: 0. */
  delay?: number;
}

/**
 * Keys sent to one tab, for whatever holds focus there. Keys take
 * Playwright's names: `Enter`, `Digit5`, `NumpadEnter`, `Shift+Numpad1`,
 * `ControlOrMeta+KeyA`. None takes a secret: fill one with `locator.fill`.
 */
export interface WebKeyboard extends Keyboard {
  /** Sends one key or chord. */
  press(key: string, options?: ActionOptions): Promise<void>;
  /** Types plain text key by key, `delay` milliseconds apart. */
  type(text: string, options?: WebTypeOptions): Promise<void>;
  /** Holds one key until `up`; repeated `down` calls send a repeat event. */
  down(key: string): Promise<void>;
  /** Releases a held key. */
  up(key: string): Promise<void>;
  /** Inserts text as an input method's commit would: an `input` event and no key events. */
  insertText(text: string): Promise<void>;
}

/** Pointer input on one tab. */
export interface WebMouse {
  /** Moves the pointer. */
  move(x: number, y: number): Promise<void>;
  /** Scrolls the pointer wheel. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
  /** Presses the primary pointer button. */
  down(): Promise<void>;
  /** Releases the primary pointer button. */
  up(): Promise<void>;
}

/**
 * One tab of a web target. Every call goes to this tab, whichever one is
 * active, and none of them makes it the active one.
 */
export interface WebScreen extends WindowScreen, WebScreenMembers {
  readonly keyboard: WebKeyboard;
  navigate(url: string, options?: ActionOptions & { waitUntil?: NavigationEvent }): Promise<void>;
}

/**
 * What a web target adds to `context`, flat: routes, cookies, dialogs,
 * downloads, and the clock. Navigation, the page's URL and title, the
 * keyboard, and the mouse are on `screen`.
 */
export type WebContextMembers = BrowserMembers;

/** What a web handle's `extend` returns, as the `web()` engine's type carries it. */
export type WebExtension = EngineExtensionOf<WebContext>;

/**
 * The context of a web target: one browser context, its tabs as screens,
 * and what the browser does, flat on it: `context.cookies()`,
 * `context.route()`. `metadata` names the browser and its version.
 */
export interface WebContext extends ContextBase<'web', WebMetadata>, WindowScreens<WebScreen>, WebContextMembers {
  readonly screen: WebScreen;
  readonly app: WebApp;
  /** Opens a tab, blank or at `url`, which becomes neither the active one nor `screen`. */
  newScreen(url?: string): Promise<WebScreen>;
}
