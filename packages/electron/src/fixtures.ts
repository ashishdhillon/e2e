/**
 * What an `electron()` target adds to a test's `context` and to each of its
 * screens, as types only: what the package's public entries declare, apart
 * from the engine's own modules.
 */

import type { EngineExtensionOf, ContextBase, WindowScreens, Locator } from '@e2e-dev/core/engine';
import type { ActionOptions, App, AppOpenOptions, Keyboard, WindowScreen } from '@e2e-dev/core';
import type { DialogHandler } from './dialogs.ts';

/**
 * The main process's `electron` module, as a function passed to `evaluate`
 * receives it: typed by the project's own `electron` package, a peer of
 * this one.
 */
export type ElectronMainModule = typeof import('electron');

/**
 * What `app.open()` takes on an Electron target: arguments and variables of
 * the test's own over the target's for one launch. A running app refuses
 * them without `restart`. The next launch uses the target's defaults.
 */
export interface ElectronAppOpenOptions extends AppOpenOptions {
  /** Arguments after the engine's `app.launchArguments`: the app's own switches and Chromium's. */
  readonly launchArguments?: readonly string[] | undefined;
  /** Variables over the engine's `env`. Never `ELECTRON_RUN_AS_NODE` or `NODE_OPTIONS`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** The directory the app's process starts in, over the engine's `cwd`: absolute, or relative to the project root. */
  readonly cwd?: string | undefined;
}

/**
 * The app of an `electron()` target. `open()` launches it unless it runs;
 * `{ restart: true }` relaunches it. `close()` quits it and keeps
 * `userDataDir` for the next `open()`.
 */
export interface ElectronApp extends App<ElectronAppOpenOptions> {
  /**
   * The directory the app keeps its data in for this context, empty until
   * the app writes to it. It exists before the app is launched, so a test can
   * put data in it first, or pass it on with `open({ env })`.
   */
  readonly userDataDir: string;
  /** The app's menu bar, on macOS. */
  readonly menu: ElectronMenu;
  /**
   * Runs `fn` in the app's main process and returns what it returns, which
   * must be serializable. `fn` is sent as source text: it cannot close over
   * the test's variables, so pass them as `arg`. Code with the main
   * process's full authority, as trusted as the test itself.
   */
  evaluate<R>(fn: (electron: ElectronMainModule) => R | Promise<R>): Promise<R>;
  /** Runs `fn` in the main process with `arg`, which a function that takes one must be given. */
  evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R>;
}

/** What `keyboard.type` takes beside the text. */
export interface ElectronTypeOptions extends ActionOptions {
  /** Milliseconds between keys. Default: 0. */
  readonly delay?: number;
}

/** What `keyboard.press` takes beside the key. */
export interface ElectronPressOptions extends ActionOptions {
  /**
   * Sends the key through the operating system to the window, as a
   * keyboard does, so the app's menu takes its accelerators and
   * `before-input-event` sees the key. macOS only, with Accessibility
   * permission. The window must be shown and be the app's key window. With
   * the app in the background, only the menu takes the key.
   */
  readonly native?: boolean;
}

/** Keyboard input to the focused control in this screen. Fill secrets with `locator.fill()`. */
export interface ElectronKeyboard extends Keyboard {
  /** Presses one key, with its modifiers: `'Escape'`, `'ControlOrMeta+A'`, `'Shift+Tab'`. */
  press(key: string, options?: ElectronPressOptions): Promise<void>;
  /** Holds one key until `up`; a held modifier applies to the keys and mouse events after it. */
  down(key: string): Promise<void>;
  /** Releases a held key. */
  up(key: string): Promise<void>;
  /** Types plain text key by key, `delay` milliseconds apart. */
  type(text: string, options?: ElectronTypeOptions): Promise<void>;
  /** Inserts text as an input method's commit would: input events and no key events. */
  insertText(text: string): Promise<void>;
}

/** One item of the app's menu bar, as `app.menu.items()` reads it. */
export interface ElectronMenuItem {
  /** The label the menu shows. */
  readonly label: string;
  readonly enabled: boolean;
  /**
   * The item shows a mark: a checkbox or radio item that is checked, or, in
   * the Window menu macOS adds, its own mark on a window. Electron updates
   * the mark up to a second after a click changed it: poll for it with
   * `expect.poll`.
   */
  readonly checked: boolean;
  /**
   * Its accelerator in the `press` grammar (`'Shift+Meta+D'`), which
   * `screen.keyboard.press(shortcut, { native: true })` presses. Absent
   * for an item with none, and for a key a native press cannot press: `+`,
   * shifted punctuation such as `?`, a character this Mac's keyboard layout
   * has no unshifted key for, a shortcut that needs the Fn key, and one that
   * quits, logs out, or force-quits, such as `Meta+Q`.
   */
  readonly shortcut?: string;
  /** The items of its submenu; absent for an item that runs something. */
  readonly submenu?: readonly ElectronMenuItem[];
}

/**
 * The app's menu bar, read and pressed through macOS accessibility with the
 * menus closed, so nothing opens on screen and the app may stay in the
 * background. macOS only, with Accessibility permission.
 */
export interface ElectronMenu {
  /**
   * Every item of the menu bar, with their submenus, from the menu named for
   * the app on. Items macOS adds (in Edit and Window) are listed too.
   * Hidden items, the system's Apple menu, and an item with no label (a
   * separator, or one showing only an icon) are not.
   */
  items(): Promise<readonly ElectronMenuItem[]>;
  /**
   * Presses the item a path of labels names, one per level from the menu bar
   * down: a string matches a label exactly, a `RegExp` is tested against it.
   * Waits up to `timeout` milliseconds, or else the action timeout, for the
   * item to be there and enabled, then runs it as choosing it from the open
   * menu does. Rejects with `ACTION_FAILED` when it never is, and with
   * `INVALID_ARGUMENT` when a level matches more than one item.
   */
  click(path: readonly (string | RegExp)[], options?: { readonly timeout?: number }): Promise<void>;
}

/** Pointer input to a window, in viewport CSS pixels. */
export interface ElectronMouse {
  /** Moves the pointer to a point of the viewport. */
  move(x: number, y: number): Promise<void>;
  /** Presses a button where the pointer is; the left one by default. */
  down(options?: { readonly button?: 'left' | 'right' | 'middle' }): Promise<void>;
  /** Releases a button where the pointer is; the left one by default. */
  up(options?: { readonly button?: 'left' | 'right' | 'middle' }): Promise<void>;
  /** Scrolls by a wheel turn where the pointer is. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

/** Dialog and download handlers shared by the windows in one context. */
export interface ElectronContextMembers {
  /**
   * Runs `trigger` and waits for the download it starts to finish, up to
   * `timeout` milliseconds or else the action timeout. `path` is the
   * absolute path of the file where the app saved it, in this context's
   * user-data directory unless the app chose another place; the report
   * keeps a copy as a `download` artifact.
   */
  waitForDownload(trigger: () => Promise<void>, options?: { readonly timeout?: number }): Promise<{ readonly path: string; readonly suggestedFilename: string }>;
  /**
   * Answers the `alert` and `confirm` dialogs the app opens from now on:
   * `'accept'`, `'dismiss'`, or a function that must call `accept` or
   * `dismiss`. The newest handler wins. Resolves with what removes it. A
   * dialog no handler takes is dismissed and fails the test's next step.
   */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
}

/**
 * One window of the app as a screen of the test's `context`: everything
 * `screen` has, on that window, whichever one is active.
 */
export interface ElectronScreen extends WindowScreen {
  /**
   * The window's page's current URL. Rejects with `ACTION_FAILED` once the
   * window has closed, and on `screen` while the app runs no open window or
   * does not run, as `title()` does.
   */
  url(): Promise<string>;
  /**
   * Waits for this window's URL to match: a string is an absolute URL,
   * never a glob or a path; a `RegExp` is tested against it. Rejects with
   * `ASSERTION_FAILED` after `timeout` milliseconds or the remaining test timeout.
   */
  waitForURL(url: string | RegExp, options?: { readonly timeout?: number }): Promise<void>;
  /**
   * A locator for a CSS selector in this window, for an element no role,
   * label, text, or test id names. It matches in the window's document and
   * in each shadow root (an open one, or a closed one a script attached),
   * one root at a time, and never enters a frame.
   */
  locator(selector: string): Locator;
  /**
   * Runs `fn` in the window's page, with the app's own globals, and returns
   * what it returns as plain data: JSON, or `undefined` when it returns
   * nothing. `fn` is sent as source text: it cannot close over the test's
   * variables, so pass them as `arg`. Rejects with `ACTION_FAILED` in the
   * states `url()` does.
   */
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  /** Runs `fn` in the window's page with `arg`, which must be JSON. */
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Reloads the window's document and resolves once it has loaded again. Rejects with `ACTION_FAILED` in the states `url()` does. */
  reload(options?: ActionOptions): Promise<void>;
  /** Keys sent to this window, for whatever holds focus there. */
  readonly keyboard: ElectronKeyboard;
  /** Pointer input to this window, in viewport CSS pixels. */
  readonly mouse: ElectronMouse;
}

/** What `context.metadata` reads on an `electron()` target: the versions the app's last launch reported, else the installed binary's. */
export interface ElectronMetadata {
  /** The Electron version, such as `39.2.0`; undefined when it is not known yet. */
  readonly version?: string | undefined;
  /** The Chromium version the app runs; undefined before the app first launched. */
  readonly chromium?: string | undefined;
}

/** What an Electron handle's `extend` returns, as the `electron()` engine's type carries it. */
export type ElectronExtension = EngineExtensionOf<ElectronContext>;

/**
 * The test's `context` on an `electron()` target: the app, each of its
 * windows as a screen, and its dialogs and downloads, flat on it:
 * `context.onDialog()`, `context.waitForDownload()`.
 */
export interface ElectronContext extends ContextBase<'electron', ElectronMetadata>, WindowScreens<ElectronScreen>, ElectronContextMembers {
  readonly screen: ElectronScreen;
  readonly app: ElectronApp;
}
