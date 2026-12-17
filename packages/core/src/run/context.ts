/** One isolated client and the screens its app opens. */

import { isRegExp } from 'node:util/types';
import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreen } from '../engine/surface.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { guardKeyboard } from '../internal/keys.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { testPattern } from '../internal/regexp.ts';
import { POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Keyboard, Screen, ScreenMatcher, WindowScreen } from '../types.ts';
import type { Context, ContextStorage, WindowScreens } from '../types/context.ts';
import type { AppLifecycle } from './app.ts';
import { pinnedEngine, screenLifecycle } from './screen-lifecycle.ts';
import { redactOpening } from './redact-opening.ts';

/** What a context is built from. */
export interface ContextParts {
  /** The target's platform label. */
  readonly platform: string;
  /** The context's own `screen`: the built-in `screen` fixture. */
  readonly screen: OwnScreen;
  /** The context's `app`: the built-in `app` fixture, read on first access. */
  readonly app: () => App;
  /** The screen context whose engine names no screen, which every other screen's is made from. */
  readonly base: ScreenContext;
  /** The app lifecycle over the screen an engine names: each screen's captures and navigation, and the context's storage. */
  readonly lifecycle: (engine: LocatorEngine) => AppLifecycle;
  /** What the engine adds to the context (`EngineExtension.context`): a plain object, as `addMembers` copies own properties only. */
  readonly members?: (() => object) | undefined;
  /** What `context.metadata` reads (`EngineExtension.metadata`), read on each access. */
  readonly metadata?: (() => object | undefined) | undefined;
  /** What the engine gives each screen (`EngineExtension`'s `keyboard` and `screen`). */
  readonly screenExtension?: ScreenExtender | undefined;
}

/** What the engine gives one screen, each hook bound to that screen's steps. */
export interface ScreenExtension {
  /** The screen's `keyboard`, from core's (`EngineExtension.keyboard`). */
  readonly keyboard?: ((core: Keyboard) => Keyboard) | undefined;
  /** What the engine adds to the screen beside core's members (`EngineExtension.screen`). */
  readonly members?: ((screen: Screen) => object) | undefined;
}

/** Binds an engine's extensions to one screen. */
export type ScreenExtender = (context: ScreenContext) => ScreenExtension;

/**
 * A context's own screen, pinned to the first one where the engine addresses
 * screens: a window screen there (`windowed`), a plain one elsewhere.
 */
export type OwnScreen =
  | { readonly windowed: false; readonly screen: Screen }
  | { readonly windowed: true; readonly screen: WindowScreen };

/**
 * Copies an engine's members onto a core object, refusing one that would
 * replace a core member. Own properties only: `members` is a plain object
 * (`EngineExtension`), and what a prototype holds stays behind.
 */
export function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly PropertyKey[] = []): T {
  if (!isPlainObject(members)) throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} members must be a plain object`);
  for (const name of Reflect.ownKeys(members)) {
    const descriptor = Object.getOwnPropertyDescriptor(members, name);
    if (descriptor === undefined) continue;
    if (name === 'then') {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} cannot define "then" because promises would treat it as a thenable`);
    }
    if (name in core || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${String(name)}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  return core;
}

/**
 * The window members of the screen `id` names over `context`, whose engine
 * addresses screens. `id` is an engine id, or `FIRST_SCREEN` for the pinned one.
 */
function windowMembers(context: ScreenContext, id: string): Omit<WindowScreen, keyof Screen> {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const status = async (): Promise<'active' | 'background' | 'closed'> => {
    // A closed screen can still report isClosed() and accept close().
    const { screenId: _screen, ...operation } = engine.operation();
    const { screens, primaryId, activeId } = await windows.list(operation);
    const target = id === FIRST_SCREEN ? primaryId : id;
    if (!screens.some((screen) => screen.id === target)) return 'closed';
    return target === activeId ? 'active' : 'background';
  };
  const read = async (key: 'url' | 'title'): Promise<string> => {
    try {
      return await windows[key](engine.operation());
    } catch (cause) {
      const error = asEngineError(cause);
      if (error?.retryable) throw new TestError('ACTION_FAILED', error.message, { cause });
      throw translateEngineError(cause);
    }
  };
  const { logs, errors } = steps.appLogs.streams({ owner: 'screen', screen: id, steps, session: engine.session });
  return {
    logs,
    errors,
    title: () => steps.unrecorded(() => read('title')),
    ...(windows.hasUrl && { url: () => steps.run('resource', 'screen.url', '', () => read('url')) }),
    isClosed: () => steps.unrecorded(async () => (await status()) === 'closed'),
    isActive: () => steps.unrecorded(async () => (await status()) === 'active'),
    activate: (): Promise<void> => steps.run('screen', 'screen.activate', '', () => windows.focus(id, engine.operation())),
    close: (): Promise<void> =>
      steps.run('screen', 'screen.close', '', async () => {
        // Engines refuse an id that names no open screen, and closing is idempotent everywhere else: a closed screen is already what was asked for.
        if ((await status()) === 'closed') return;
        try {
          await windows.close(id, engine.operation());
        } catch (error) {
          // It closed between the listing and the call, by itself or through a second close().
          if ((await status()) !== 'closed') throw error;
        }
      }),
  };
}

/**
 * The screen bound to `context`, composed once: the queries and
 * input with its keyboard, the lifecycle, `window` (the window members where
 * the engine addresses screens), and last what the engine adds, which may
 * specialize navigation.
 */
function buildScreen<Built extends Screen>(
  context: ScreenContext,
  extender: ScreenExtender | undefined,
  lifecycle: (engine: LocatorEngine) => AppLifecycle,
  window: Omit<Built, keyof Screen>,
): Built {
  const extension = extender?.(context) ?? {};
  const core = createScreen(context);
  const screen = compose<Built>(
    core,
    extension.keyboard === undefined ? {} : { keyboard: guardKeyboard(extension.keyboard(core.keyboard)) },
    screenLifecycle(() => lifecycle(context.engine)),
    window,
  );
  return extension.members === undefined ? screen : addMembers(screen, extension.members(screen), 'screen');
}

/**
 * The own screen of the context over `pinned`, the screen context that names
 * the first screen where the engine addresses screens. What the engine gives
 * a screen is on it either way: a device's one screen has members too.
 */
export function ownScreen(pinned: ScreenContext, extender: ScreenExtender | undefined, lifecycle: (engine: LocatorEngine) => AppLifecycle): OwnScreen {
  if (!pinned.engine.session.windows.addressable) return { windowed: false, screen: buildScreen<Screen>(pinned, extender, lifecycle, {}) };
  return { windowed: true, screen: buildScreen<WindowScreen>(pinned, extender, lifecycle, windowMembers(pinned, FIRST_SCREEN)) };
}

const MATCHED = ['title', 'url'] as const satisfies readonly (keyof ScreenMatcher)[];

function matchesText(text: string | undefined, wanted: string | RegExp | undefined): boolean {
  if (wanted === undefined) return true;
  // A screen with no URL, as a desktop window, matches none.
  if (text === undefined) return false;
  return typeof wanted === 'string' ? text === wanted : testPattern(wanted.source, wanted.flags, text);
}

function matches(screen: EngineScreen, match: ScreenMatcher | undefined): boolean {
  return matchesText(screen.title, match?.title) && matchesText(screen.location, match?.url);
}

function checkMatcher(api: string, match: ScreenMatcher | undefined): void {
  rejectUnknownOptions(api, match, MATCHED);
  for (const name of MATCHED) {
    const wanted = match?.[name];
    // A RegExp of another realm, as a config loaded in its own context makes, is one too.
    if (wanted !== undefined && typeof wanted !== 'string' && !isRegExp(wanted)) {
      throw new TestError('INVALID_ARGUMENT', `${api} takes { title, url }, each a string or a RegExp`);
    }
  }
}

function describeMatcher(match: ScreenMatcher): string {
  return MATCHED.filter((name) => match[name] !== undefined)
    .map((name) => `${name} ${typeof match[name] === 'string' ? JSON.stringify(match[name]) : String(match[name])}`)
    .join(' and ');
}

/**
 * Every member core puts on a `context`, an owner's and the window ones
 * (`newScreen` where the engine opens screens) included: an engine's
 * members are every other name on it.
 */
export const CORE_CONTEXT_MEMBERS: ReadonlySet<string> = new Set<string>([
  'name', 'target', 'platform', 'metadata', 'app', 'agent', 'screen', 'storage', 'dispose', 'screens', 'waitForScreen', 'newScreen',
]);

/** The members a context has only with an owner; an engine's member may take none of their names anywhere. */
const OWNER_MEMBERS = ['agent', 'dispose'] as const satisfies readonly (keyof Context)[];

/** A context without the owner's members: what `e2e mcp` gives the code of a session attached to a held test. */
export type OwnerlessContext = Omit<Context, (typeof OWNER_MEMBERS)[number] | typeof Symbol.asyncDispose>;

/** One object with the properties of each of `parts`, getters kept as getters. */
export function compose<T extends object>(...parts: readonly object[]): T {
  const built = {};
  for (const part of parts) Object.defineProperties(built, Object.getOwnPropertyDescriptors(part));
  return built as T;
}

/** The context's shared members. Storage targets the first screen. */
function baseMembers(parts: ContextParts): Pick<Context, 'platform' | 'metadata' | 'app' | 'screen' | 'storage'> {
  const lifecycle = parts.lifecycle(pinnedEngine(parts.base.engine));
  const storage: ContextStorage = {
    get: lifecycle.readStorage,
    set: lifecycle.writeStorage,
    clear: lifecycle.clear,
  };
  return {
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    get app() {
      return parts.app();
    },
    screen: parts.screen.screen,
    storage,
  };
}

/** A public client owns its operations and releases its own handle on close. */
export function createLaunchedContext(base: OwnerlessContext, agent: () => Agent, dispose: () => Promise<void>): Context {
  const engine = base.storage;
  // No report stands between an engine's storage failure and the program, and its cause can carry the stored data: only a sanitized record crosses out.
  const storage: ContextStorage = {
    get: () => redactOpening(() => engine.get()),
    set: (data) => redactOpening(() => engine.set(data)),
    clear: () => redactOpening(() => engine.clear()),
  };
  return compose<Context>(base, { storage, get agent() { return agent(); }, dispose, [Symbol.asyncDispose]: dispose });
}

/** Builds a context with no owner, over a session another attempt holds: `e2e mcp`'s code on a held test. */
export function createSessionContext(parts: ContextParts): OwnerlessContext {
  return withEngineMembers(compose<OwnerlessContext>(baseMembers(parts), screensMembers(parts)), parts);
}

/** Read when there is no engine metadata, so `context.metadata` is always an object. */
const NO_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

/** `context.metadata`: what the engine reports (`EngineExtension.metadata`), else an empty object. */
function metadataOf(parts: Pick<ContextParts, 'metadata'>): Readonly<Record<string, unknown>> {
  return (parts.metadata?.() as Readonly<Record<string, unknown>> | undefined) ?? NO_METADATA;
}

/** Adds the engine's own members to `context`, last, so none takes the name of a core one, the window members included. */
function withEngineMembers<Built extends object>(context: Built, parts: ContextParts): Built {
  return parts.members === undefined ? context : addMembers(context, parts.members(), 'context', [...CORE_CONTEXT_MEMBERS, Symbol.asyncDispose]);
}

/** The members a context has where the engine addresses screens: `screens()`, `waitForScreen()`, and `newScreen()` where it opens them; none elsewhere. */
function screensMembers(parts: ContextParts): Partial<WindowScreens<WindowScreen>> & { newScreen?: (url?: string) => Promise<WindowScreen> } {
  if (!parts.screen.windowed) return {};
  const { base } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;

  // One object per screen for the whole attempt, so a test can compare the screens two calls gave.
  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = buildScreen<WindowScreen>(screenContext, parts.screenExtension, parts.lifecycle, windowMembers(screenContext, listed.id));
      held.set(listed.id, screen);
    }
    return screen;
  };

  return {
    screens: (match?: ScreenMatcher) => steps.unrecorded(async () => {
      checkMatcher('context.screens', match);
      return (await windows.list(engine.operation())).screens.filter((each) => matches(each, match)).map(screenOf);
    }),
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> {
      const match = typeof what === 'function' ? undefined : what;
      if (typeof what !== 'function') {
        if (match === undefined || match === null || typeof match !== 'object') {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes the function that opens the screen, or { title, url } for one the app opens on its own');
        }
        checkMatcher('context.waitForScreen', match);
        if (MATCHED.every((name) => match[name] === undefined)) throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes a title or a url to wait for');
      }
      rejectUnknownOptions('context.waitForScreen', options, ['timeout']);
      return steps.run('screen', 'context.waitForScreen', '', async () => {
        const deadline = engine.deadline(options?.timeout);
        let wanted: (each: EngineScreen) => boolean;
        if (typeof what === 'function') {
          const before = new Set((await windows.list(engine.operationWithin(deadline))).screens.map((each) => each.id));
          await what();
          wanted = (each) => !before.has(each.id);
        } else {
          wanted = (each) => matches(each, what);
        }
        let last: readonly EngineScreen[] = [];
        for (;;) {
          let cut: unknown;
          const listed = await windows.list(engine.operationWithin(deadline)).catch((error: unknown) => {
            // A listing that could not be read yet is this call still waiting, and at the deadline its cause: not a failure of its own.
            if (asEngineError(error)?.retryable !== true && deadline.remaining() > 0) throw error;
            cut = error;
            return undefined;
          });
          const found = listed?.screens.find(wanted);
          if (found !== undefined) return screenOf(found);
          last = listed?.screens ?? last;
          if (deadline.remaining() <= 0) {
            throw new TestError(
              'ACTION_FAILED',
              match === undefined
                ? 'context.waitForScreen: no new screen was open in time; the trigger must open a tab or a window, and one that closes itself right after it opens is missed'
                : `context.waitForScreen: no screen with ${describeMatcher(match)} was open in time; open: ${last.map((each) => JSON.stringify(each.title)).join(', ') || 'none'}`,
              cut === undefined ? {} : { cause: cut },
            );
          }
          await sleep(Math.min(POLL_INTERVAL_MS, deadline.remaining()), engine.signal);
        }
      });
    },
    ...(windows.opens
      ? {
          newScreen: async (url?: string): Promise<WindowScreen> => {
            if (url !== undefined && typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', 'context.newScreen takes the URL to open, as a string, or nothing for a blank screen');
            const opened = await steps.run('screen', 'context.newScreen', '', async () => screenOf(await windows.open(engine.operation())));
            if (url === undefined) return opened;
            try {
              await opened.navigate(url);
            } catch (cause) {
              // A screen the caller never got back is closed here, or it stays open with nothing to close it.
              await opened.close().catch(() => undefined);
              throw cause;
            }
            return opened;
          },
        }
      : {}),
  };
}
