/**
 * Instrumented in-memory engine for runner<->engine tests. It records the
 * lifecycle (start, each handle's open and dispose, the worker's dispose),
 * storage, artifacts, video, and extension calls the contract suite reads.
 * Over a `scene` it is the scripted screen the deterministic-tier suites
 * drive through the real runner. Runtime classes come from the built
 * package (engine-runtime.ts) so `instanceof` checks inside the built runner
 * see the same identities.
 */

import type {
  ContextBase,
  EngineExtensionOf,
  Engine,
  EngineCall,
  EngineDisposeOptions,
  EngineEvent,
  EngineExtension,
  EngineObserveOptions,
  EngineLaunchOptions,
  EngineSessionHandle,
  EngineStartOptions,
  EngineStepFactory,
  EngineStorageData,
  EngineRuntime,
  NormalizedBaseUrl,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  ViewportPoint,
} from '@e2e-dev/core/lib/engine/index';
import type { Locator, Screen } from '@e2e-dev/core/lib/types';
import { ConfigurationError, customLocator, defineEngine, engineFailure, LOCATOR_ACTION_KINDS, resolveNavigationUrl, scopeScreen, TestError } from './engine-runtime.ts';
import { createFakeScreens, type FakeScreens } from './fake-screens.ts';
import { createScene, type Scene, type ScriptedNode, type Stage } from './scripted-scene.ts';

/** A handle a fake engine opened, as its `extend` hooks see it: its index among every handle the engine opened, in order. */
export interface FakeHandle {
  readonly index: number;
}

/** What a fake's `prepare` hands each worker: the slot it was handed for. */
export interface FakeResource {
  readonly slot: number;
}

/** The `start` of an engine whose handles hold nothing and declare nothing: the worker and each handle it opens dispose of nothing. */
export async function idleStart(): Promise<EngineRuntime> {
  return { launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined };
}

/**
 * The `prepare` of an engine whose every handle declares `members`, and
 * closes nothing: an engine whose handles all look alike.
 */
export function startWith(members: Omit<EngineSessionHandle, 'dispose'> | (() => Omit<EngineSessionHandle, 'dispose'>)): () => Promise<EngineRuntime> {
  return async () => ({
    launch: async () => ({ ...(typeof members === 'function' ? members() : members), dispose: async () => undefined }),
    dispose: async () => undefined,
  });
}

/**
 * An engine that declares `platform` and nothing else beyond the worker
 * scope every engine has: the engine a target needs in a test that never
 * opens an attempt on it, such as one of config resolution or test selection.
 */
export function stubEngine<Platform extends string>(platform: Platform, name = 'stub'): Engine<undefined, Platform> {
  return defineEngine<undefined, Platform>({ name, version: '1.0.0', platform, start: idleStart });
}

/** The EBML magic every WebM file starts with, followed by nothing worth decoding. */
const FAKE_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]);
/** The PNG signature, followed by nothing worth decoding. */
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAKE_VIEWPORT = { width: 1280, height: 720 } as const;

/** One engine call with the `EngineCall` it arrived with. */
export interface RecordedOperation {
  readonly method: string;
  /** The index of the handle the call ran on. */
  readonly handle: number;
  readonly timeoutMs: number;
  readonly abortedAtCall: boolean;
  readonly origin: EngineCall['origin'];
  /** The screen the call named (`EngineCall.screenId`); absent when it named none. */
  readonly screen?: string;
}

export interface RecordedPerform {
  readonly kind: 'perform';
  readonly handle: number;
  readonly id: string;
  readonly action: LocatorAction;
}

export interface RecordedPointerAction {
  readonly kind: 'performAt';
  readonly handle: number;
  readonly point: ViewportPoint;
  readonly action: PointerAction;
}

export interface RecordedKey {
  readonly kind: 'keyboard';
  readonly handle: number;
  readonly method: 'type' | 'press';
  /** The text typed, or the key pressed. */
  readonly text: string;
  readonly replace?: boolean;
}

export interface RecordedSessionCall {
  readonly kind: 'session';
  readonly handle: number;
  readonly method: 'navigate' | 'back' | 'restart' | 'reset';
  readonly url?: string;
}

/** What the test's actions asked the engine to do, with their payloads. */
export type RecordedCall = RecordedPerform | RecordedPointerAction | RecordedKey | RecordedSessionCall;

/** The app a fake engine drives, as a real engine's factory takes it. */
export interface FakeApp {
  /** The handle's base URL: `app.open()` opens it and relative navigation resolves against it. */
  readonly url?: string;
  /** With `device` and `links`, the base a path navigation joins. */
  readonly linkBase?: string;
  /** A runner service whose `url` becomes the handle's base URL, as `web({ app: { service } })` reads it. */
  readonly service?: string;
}

export interface FakeEngineBehavior {
  /** The app under test; default `FAKE_APP`, or no URL for a `device`. */
  app?: FakeApp;
  /** What each handle declares as `allowPixels`; undeclared by default, which core reads as allowed. */
  allowPixels?: boolean;
  /** Why an observation withholds its screen (`EngineSnapshot.withheld`); undefined for none. */
  withheld?(index: number): string | undefined;
  /** Declares `prepare`, handing over this many worker entries (`FakeResource`); without it the engine has no `prepare`. */
  preparedWorkers?: number;
  /** Throw to fail the run's `prepare`; only with `preparedWorkers`. */
  onPrepare?(): void | Promise<void>;
  /** Throw to fail releasing what `prepare` provisioned; only with `preparedWorkers`. */
  onPrepareDispose?(options: EngineDisposeOptions): void | Promise<void>;
  /** Throw to fail the worker's start. Called before any handle opens. */
  onStart?(options: EngineStartOptions<FakeResource>): void | Promise<void>;
  /** Throw or hang to fail opening a handle; `index` counts every handle the engine opened. */
  onOpen?(options: EngineLaunchOptions, index: number): void | Promise<void>;
  /** Throw to fail disposing a handle. */
  onClose?(index: number): void | Promise<void>;
  /** Declares `flush`, called with the handle's index; report an `error` event through the handle's `onEvent` to hand the attempt a late failure. */
  onFlush?(index: number, open: EngineLaunchOptions): void | Promise<void>;
  /** Throw to fail the worker's disposal. */
  onDispose?(options: EngineDisposeOptions): void | Promise<void>;
  /** Throw to fail navigation (`app.open()`); backs `navigate`. `screen` is the screen the call named, if any. */
  onNavigate?(url: string, index: number, screen: string | undefined): void | Promise<void>;
  /** Overrides locate; default resolves one stable node, or the scene. */
  locate?(expression: LocatorExpression, call: EngineCall, index: number): readonly SemanticNode[] | Promise<readonly SemanticNode[]>;
  /** Runs on every perform, after the scene's own semantics; throw to fail it. */
  perform?(ref: NodeRef, action: LocatorAction, call: EngineCall, index: number): void | Promise<void>;
  /** Throw to fail observe; default returns one stable observation, or the scene. */
  observe?(call: EngineCall, index: number): void | Promise<void>;
  /** Overrides the observed tree; default is one Submit button. A scene replaces it. */
  tree?: SemanticNode;
  /**
   * Pixels an observation that asks for them returns, with the regions masked
   * in them; none when it returns undefined or neither field. A count without
   * pixels is a screenshot the engine withheld.
   */
  pixels?(options: EngineObserveOptions, index: number): { readonly pixels?: ObservationPixels; readonly maskedRegionCount?: number } | undefined;
  /** Returns `pixels` on every observation, asked for or not, as an engine that always captures the screen does. */
  unaskedPixels?: boolean;
  /**
   * A scripted screen, built once per handle with a stage for timed
   * mutations: `observe` reports it, `locate` resolves over it with the
   * contract's `resolveExpression`, `perform` applies each action's in-memory
   * semantics and the node's own hooks, the keyboard edits the focused
   * field, and `perform(root, swipe)` reveals what `appearsAfterSwipes` hides.
   */
  scene?(stage: Stage): ScriptedNode[];
  /** Action kinds `perform` honors; default every kind but `swipe`, so the scroll verb and `screen.swipe()` stay absent unless declared. */
  actions?: readonly LocatorActionKind[];
  /** Declares `actions.modifiers`, so modifiers on the tap actions reach `perform`. */
  modifiers?: boolean;
  /** Declares `performAt` for these pointer kinds; every call is a `performAt` record. */
  pointerActions?: readonly PointerActionKind[];
  /** Declares a keyboard; every call is a `keyboard` record. `'dismissible'` declares `keyboard.dismiss` too. */
  keyboard?: boolean | 'dismissible';
  /**
   * Declares `screens`, tabs or windows each addressable on its own, shared
   * by every handle: one titled `Main` to start with. `open` declares
   * `screens.open` too.
   */
  screens?: { readonly open?: boolean };
  /** What the engine adds to `context` and to each `screen` (`EngineSessionHandle.extend`), given the list its members record calls into. */
  extend?(calls: string[]): (handle: FakeHandle, step: EngineStepFactory) => EngineExtension;
  /** Captures the whole page on `fullPage` observations and screenshots; without it such a capture is `UNSUPPORTED_CAPABILITY`, as an engine that captures the viewport only throws. */
  fullPage?: boolean;
  /** Declares `logs`, so `app.logs` and `screen.logs` read the `console` events the test emits. */
  logs?: boolean;
  domClasses?: boolean;
  /** Declares `errors`, so `app.errors` and `screen.errors` read the `pageError` events the test emits. */
  errors?: boolean;
  /** Declares `back`, `restart`, and `reset` beside `navigate`; with a scene, the last two close the app. */
  navigation?: boolean;
  /** A URL handle that accepts navigate but has no app lifecycle hook. */
  navigateOnly?: boolean;
  /** The platform the engine declares it drives; default `fake`. */
  platform?: string;
  /** The engine's version. Default: `1.0.0`. */
  version?: string;
  /**
   * A device with a pinned app: no `navigate`, and `restart` relaunches the
   * app, opening the scene at the fake's location. Overrides `navigation`.
   */
  device?: boolean;
  /** With `device`, declares `navigate` for links: every call is a `session` record, and the app opens at the link; a path needs `app.linkBase`. */
  links?: boolean;
  /** With `device`, a line `restart` reports as a notice through `start`'s `onEvent`, as an engine says how it opened the app. */
  restartLog?: string;
  /** Declares the storage capability. */
  storage?: boolean;
  /** The `expiresAt` the storage capability's reads give. */
  storageExpiresAt?: string;
  /** Declares the artifacts capability (screenshot only). */
  artifacts?: boolean;
  /**
   * Declares video recording on top of screenshots: `stopVideo` hands over
   * one small WebM, which core writes into the attempt directory, and reports
   * when the segment began.
   */
  video?: boolean;
  /** Links `stopVideo` reports before its file, as `video/mp4` segments starting with it. */
  videoLinks?: readonly string[];
  /** Throw to fail video finalization (`stopVideo`). */
  onStopVideo?(index: number): void | Promise<void>;
  /** Throw to fail storage restore after the handle opened. */
  onRestore?(storage: EngineStorageData): void | Promise<void>;
  /** Throw to fail storage capture. */
  onCapture?(): void | Promise<void>;
  /** What each handle says it runs on (`EngineSessionHandle.info`); without it the handle declares no `info`. */
  info?: Readonly<Record<string, string>>;
  /** Adds a `gadget` member to `context` and a `frame()` member to each screen, exercising the `extend` facilities. */
  gadget?: boolean;
  /** How many handles may be open at once; one more is `UNSUPPORTED_CAPABILITY`. Unbounded without it. */
  maxHandles?: number;
}

/** The app URL the fake serves: every observation reports it as its location. */
export const FAKE_APP_URL = 'http://127.0.0.1:4599';

/** The app a fake engine drives unless told otherwise, so `app.open()` has somewhere to go. */
export const FAKE_APP: FakeApp = { url: FAKE_APP_URL };

/** The base URL core normalizes an http(s) `url` to. */
function fakeBase(url: string): NormalizedBaseUrl {
  const parsed = new URL(url);
  return { href: parsed.href, origin: parsed.origin, basePath: parsed.pathname };
}

/** The storage bytes the fake captures: `{"ok":true}`. */
export const FAKE_STORAGE: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{"ok":true}');

/** What a fake handle that navigates adds to each screen, as a browser engine's `extend().screen` does. */
export interface FakeScreenMembers {
  navigate(url: string, options?: { readonly timeout?: number }): Promise<void>;
  back(options?: { readonly timeout?: number }): Promise<void>;
}

/** The fake's extension as its tests read it: screen navigation, and windows it may open. */
export type FakeExtension = EngineExtensionOf<ContextBase & { screen: Screen & FakeScreenMembers }>;

export interface FakeEngineHandle {
  readonly engine: Engine<FakeResource, string, FakeExtension>;
  /** Ordered event names: `prepare`, `start`, `open:0`, `flush:0`, `close:0`, `dispose`, `prepare.dispose`. */
  readonly events: string[];
  /** What each `start` received, in order. */
  readonly starts: EngineStartOptions<FakeResource>[];
  /** What each handle's `open` received, by handle index. */
  readonly opens: EngineLaunchOptions[];
  /** Every engine call in order, with the `EngineCall` it carried. */
  readonly operations: RecordedOperation[];
  readonly capturedStates: EngineStorageData[];
  readonly restoredStates: EngineStorageData[];
  /** Calls the `gadget` member and the engine's `extend` members received, in order. */
  readonly extensionCalls: string[];
  /** The engine's tabs or windows, to open one as the app would; only with `screens`. */
  readonly screens: FakeScreens | undefined;
  /** Every recorded call of one handle in order, or only those of one kind. */
  callsOf(handle: number): RecordedCall[];
  callsOf<K extends RecordedCall['kind']>(handle: number, kind: K): Extract<RecordedCall, { kind: K }>[];
  /** Reports an event on one handle, as the app would cause it (`EngineLaunchOptions.onEvent`). */
  emit(handle: number, event: EngineEvent): void;
  stats(): {
    starts: number;
    opens: number;
    closes: number;
    disposes: number;
    maxConcurrentHandles: number;
  };
}

const FAKE_NODE: SemanticNode = {
  ref: { id: 'node-1', revision: '' },
  role: 'button',
  name: 'Submit',
  states: { hidden: false },
};

/** Creates a branded, instrumented fake engine. */
export function createFakeEngine(behavior: FakeEngineBehavior = {}): FakeEngineHandle {
  const events: string[] = [];
  const starts: EngineStartOptions<FakeResource>[] = [];
  const opens: EngineLaunchOptions[] = [];
  const operations: RecordedOperation[] = [];
  const calls: RecordedCall[] = [];
  const capturedStates: EngineStorageData[] = [];
  const restoredStates: EngineStorageData[] = [];
  const extensionCalls: string[] = [];
  const scenes = new Map<string, Scene>();
  let openHandles = 0;
  let closes = 0;
  let maxConcurrentHandles = 0;
  let disposes = 0;
  const videoStartedAt = new Map<number, string>();

  function record(method: string, handle: { readonly index: number }, call: EngineCall): void {
    operations.push({
      method,
      handle: handle.index,
      timeoutMs: call.timeoutMs,
      abortedAtCall: call.signal.aborted,
      origin: call.origin,
      ...(call.screenId === undefined ? {} : { screen: call.screenId }),
    });
  }

  function callsOf(handle: number): RecordedCall[];
  function callsOf<K extends RecordedCall['kind']>(handle: number, kind: K): Extract<RecordedCall, { kind: K }>[];
  function callsOf(handle: number, kind?: RecordedCall['kind']): RecordedCall[] {
    return calls.filter((call) => call.handle === handle && (kind === undefined || call.kind === kind));
  }

  /** The screen a call goes to, on a fake that declares `screens`; throws for one that has closed. */
  const screenOf = (call: EngineCall) => screens?.resolve(call.screenId);

  /**
   * The scene a call reads and acts on; absent without a `scene`, and never
   * absent with one. Each screen has a scene of its own: the first screen's
   * is the handle's, which `app.open()` opens, and another screen's is built
   * when a call first names it, already showing the app.
   */
  const sceneOf = (handle: { readonly index: number }, call: EngineCall): Scene | undefined => {
    const screen = screenOf(call);
    if (behavior.scene === undefined) return undefined;
    const ofHandle = scenes.get(String(handle.index));
    if (ofHandle === undefined) throw new Error(`no handle ${handle.index} is open`);
    if (screen === undefined || screen.first) return ofHandle;
    const key = `${handle.index}\n${screen.id}`;
    let scene = scenes.get(key);
    if (scene === undefined) {
      scene = createScene(behavior.scene, location);
      scene.open(location);
      scenes.set(key, scene);
    }
    return scene;
  };

  /** `node` as the screen a call goes to shows it, without a scene: its text is that screen's title, so a read says which screen it came from. */
  const shownOn = (call: EngineCall, node: SemanticNode): SemanticNode => {
    const screen = screenOf(call);
    return screen === undefined ? node : { ...node, text: screen.title };
  };

  const tree = behavior.tree ?? FAKE_NODE;
  const app = behavior.app ?? (behavior.device === true ? {} : FAKE_APP);
  /** The base URL handles declare: `app.url`, or the URL the app's service yielded once `start` read it. */
  let appUrl = app.url;
  let base = appUrl === undefined ? undefined : fakeBase(appUrl);
  const location = `${FAKE_APP_URL}/`;
  const { preparedWorkers } = behavior;
  const screens = behavior.screens === undefined ? undefined : createFakeScreens({ opens: behavior.screens.open === true, record });
  let notice: ((message: string) => void) | undefined;

  const gadget = (handle: FakeHandle, step: EngineStepFactory, focused: Screen): EngineExtension => ({
    context: {
      gadget: {
        poke: step({ name: 'gadget.poke', label: (what: string) => what }, async (_call, what: string) => {
          extensionCalls.push(`poke:${what}`);
          return `poked ${what}`;
        }),
        slow: step({ name: 'gadget.slow', timeout: (options?: { timeout?: number }) => options?.timeout }, async (_call, options?: { timeout?: number }) => {
          extensionCalls.push('slow');
          await new Promise((resolve) => setTimeout(resolve, options?.timeout ?? 50));
          return 'done';
        }),
        hang: step({ name: 'gadget.hang', timeout: (options?: { timeout?: number }) => options?.timeout }, async (_call, _options?: { timeout?: number }) => {
          await new Promise(() => undefined);
        }),
        // Takes the test's time, as a paced `keyboard.type` or a URL wait does.
        pace: step({ name: 'gadget.pace', timeout: 'test' }, async (call, ms: number) => {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            call.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(call.signal.reason);
            }, { once: true });
          });
          return 'paced';
        }),
        checkPoked: step({ name: 'gadget.checkPoked', kind: 'assertion' }, async (_call, times: number) => {
          const poked = extensionCalls.filter((call) => call.startsWith('poke:')).length;
          if (poked !== times) throw new Error(`poked ${poked} times, expected ${times}`);
        }),
        describe(): string {
          return `gadget on handle ${handle.index}`;
        },
        frame: () => scopeScreen(focused, (expression) => ({ kind: 'custom', type: 'frame', value: '#pay', source: expression })),
        within: (selector: string, scope: Locator) => customLocator(focused, { kind: 'custom', type: 'selector', value: selector }, { within: scope, api: 'gadget.within' }),
        broken(): never {
          throw new Error('accessor broke');
        },
        knobs: {
          turn: step({ name: 'gadget.knobs.turn', label: (name: string) => name }, async (_call, name: string) => {
            extensionCalls.push(`turn:${name}`);
          }),
        },
      },
    },
    screen: (screen) => ({
      frame: () => scopeScreen(screen, (expression) => ({ kind: 'custom', type: 'frame', value: '#pay', source: expression })),
    }),
  });

  const extend = behavior.extend?.(extensionCalls);

  /** Every operation of the handle `index`, as the behavior declares them. */
  const operationsOf = (index: number, open: EngineLaunchOptions): Omit<EngineSessionHandle, 'dispose'> => {
    const handle = { index };
    const { info } = behavior;
    return {
      ...(info === undefined ? {} : { info: async () => info }),
      ...(behavior.onFlush === undefined
        ? {}
        : {
            async flush() {
              events.push(`flush:${index}`);
              await behavior.onFlush?.(index, open);
            },
          }),
      async observe(options, call) {
        record('observe', handle, call);
        if (options.fullPage === true && behavior.fullPage !== true) {
          throw engineFailure('UNSUPPORTED_CAPABILITY', 'the fake engine captures the viewport only');
        }
        await behavior.observe?.(call, index);
        const scene = sceneOf(handle, call);
        const captured = options.pixels === true || behavior.unaskedPixels === true ? behavior.pixels?.(options, index) : undefined;
        const listed = screens?.list() ?? [];
        const active = listed.findIndex((screen) => screen.id === screenOf(call)?.id);
        const withheld = behavior.withheld?.(index);
        return {
          ...(withheld === undefined ? {} : { withheld }),
          location: scene?.location ?? location,
          root: scene?.root() ?? shownOn(call, tree),
          viewport: FAKE_VIEWPORT,
          ...(listed.length >= 2 && active >= 0 ? { screens: { count: listed.length, active } } : {}),
          ...(captured?.pixels === undefined ? {} : { pixels: captured.pixels }),
          ...(captured?.maskedRegionCount === undefined ? {} : { maskedRegionCount: captured.maskedRegionCount }),
        };
      },
      actions: {
        kinds: behavior.actions ?? LOCATOR_ACTION_KINDS.filter((kind) => kind !== 'swipe'),
        ...(behavior.modifiers === undefined ? {} : { modifiers: behavior.modifiers }),
      },
      ...(behavior.device === true
        ? {
            async openApp(_options: unknown, call: EngineCall) {
              record('restart', handle, call);
              calls.push({ kind: 'session', handle: index, method: 'restart' });
              sceneOf(handle, call)?.open(location);
              if (behavior.restartLog !== undefined) notice?.(behavior.restartLog);
            },
            ...(behavior.links === true
              ? {
                  async navigate({ url }: { readonly url: string }, call: EngineCall) {
                    record('navigate', handle, call);
                    // As a device engine refuses it: a path with no link base to join is the target's mistake.
                    if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) && app.linkBase === undefined) {
                      throw new ConfigurationError('APP_URL_REQUIRED', `navigation to a path needs app.linkBase; the target declares none`);
                    }
                    calls.push({ kind: 'session', handle: index, method: 'navigate', url });
                    sceneOf(handle, call)?.open(url);
                    await behavior.onNavigate?.(url, index, call.screenId);
                  },
                }
              : {}),
          }
        : {
            async openApp(options: unknown, call: EngineCall) {
              if ((options as { restart?: boolean } | undefined)?.restart) {
                record('restart', handle, call);
                calls.push({ kind: 'session', handle: index, method: 'restart' });
                sceneOf(handle, call)?.close();
              }
              await this.navigate!({ url: base?.href ?? '' }, call);
            },
            async navigate({ url, options }: { readonly url: string; readonly options?: unknown }, call: EngineCall) {
              if (options !== undefined && Object.keys(options as Record<string, unknown>).length > 0) {
                throw new TestError('INVALID_ARGUMENT', `screen.navigate() has unknown option "${Object.keys(options as Record<string, unknown>)[0]}"`);
              }
              const resolved = resolveNavigationUrl(url, base).url;
              record(`navigate(${resolved})`, handle, call);
              // With every screen closed, opening the app opens one, which is the first from then on.
              if (screens !== undefined && screens.list().length === 0) screens.add('Main');
              calls.push({ kind: 'session', handle: index, method: 'navigate', url: resolved });
              sceneOf(handle, call)?.open(resolved);
              await behavior.onNavigate?.(resolved, index, call.screenId);
            },
            ...(behavior.navigation === true
              ? {
                  async back(call: EngineCall) {
                    record('back', handle, call);
                    calls.push({ kind: 'session', handle: index, method: 'back' });
                  },
                  async reset(call: EngineCall) {
                    record('reset', handle, call);
                    calls.push({ kind: 'session', handle: index, method: 'reset' });
                    sceneOf(handle, call)?.close();
                  },
                }
              : {}),
          }),
      async locate(expression, call) {
        record('locate', handle, call);
        if (behavior.locate !== undefined) return behavior.locate(expression, call, index);
        return sceneOf(handle, call)?.locate(expression) ?? [shownOn(call, FAKE_NODE)];
      },
      async perform(ref, action, call) {
        record(`perform(${ref.id},${action.kind})`, handle, call);
        calls.push({ kind: 'perform', handle: index, id: ref.id, action });
        sceneOf(handle, call)?.perform(ref.id, action);
        await behavior.perform?.(ref, action, call, index);
      },
      domClasses: behavior.domClasses === true,
      ...(behavior.logs === undefined ? {} : { logs: behavior.logs }),
      ...(behavior.errors === undefined ? {} : { errors: behavior.errors }),
      ...(behavior.pointerActions === undefined
        ? {}
        : {
            pointerActions: { kinds: behavior.pointerActions },
            async performAt(point: ViewportPoint, action: PointerAction, call: EngineCall) {
              record('performAt', handle, call);
              screenOf(call);
              calls.push({ kind: 'performAt', handle: index, point, action });
            },
          }),
      ...(screens === undefined ? {} : { screens: screens.hooksFor(handle) }),
      ...(behavior.keyboard === true || behavior.keyboard === 'dismissible'
        ? {
            keyboard: {
              async type({ text, replace }: { readonly text: string; readonly replace?: boolean }, call: EngineCall) {
                record('keyboard.type', handle, call);
                calls.push({ kind: 'keyboard', handle: index, method: 'type', text, replace: replace === true });
                sceneOf(handle, call)?.type(text, replace === true);
              },
              async press({ key }: { readonly key: string }, call: EngineCall) {
                record('keyboard.press', handle, call);
                calls.push({ kind: 'keyboard', handle: index, method: 'press', text: key });
                sceneOf(handle, call)?.press(key);
              },
              ...(behavior.keyboard === 'dismissible'
                ? {
                    async dismiss(call: EngineCall) {
                      record('keyboard.dismiss', handle, call);
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(behavior.storage === true
        ? {
            storage: {
              async get(call: EngineCall) {
                record('storage.get', handle, call);
                await behavior.onCapture?.();
                const state: EngineStorageData = { data: new Blob([FAKE_STORAGE]), ...(behavior.storageExpiresAt === undefined ? {} : { expiresAt: behavior.storageExpiresAt }) };
                capturedStates.push(state);
                return state;
              },
              async set(state: EngineStorageData, call: EngineCall) {
                record('storage.set', handle, call);
                await behavior.onRestore?.(state);
                restoredStates.push(state);
              },
            },
          }
        : {}),
      ...(behavior.artifacts === true || behavior.video === true
        ? {
            artifacts: {
              async screenshot(options: { readonly fullPage?: boolean }, call: EngineCall) {
                record(`artifacts.screenshot${options.fullPage === true ? '(fullPage)' : ''}`, handle, call);
                if (options.fullPage === true && behavior.fullPage !== true) {
                  throw engineFailure('UNSUPPORTED_CAPABILITY', 'the fake engine captures the viewport only');
                }
                // Its bytes differ per handle, as a screen's would.
                return new Blob([FAKE_PNG, `handle-${index}`], { type: 'image/png' });
              },
              ...(behavior.video === true
                ? {
                    async startVideo(call: EngineCall) {
                      record('artifacts.startVideo', handle, call);
                      videoStartedAt.set(index, new Date().toISOString());
                    },
                    async stopVideo(call: EngineCall) {
                      record('artifacts.stopVideo', handle, call);
                      await behavior.onStopVideo?.(index);
                      const startedAt = videoStartedAt.get(index);
                      if (startedAt === undefined) return [];
                      videoStartedAt.delete(index);
                      const links = (behavior.videoLinks ?? []).map((url) => ({ url, mediaType: 'video/mp4', startedAt }));
                      return [...links, { data: new Blob([FAKE_WEBM], { type: 'video/webm' }), startedAt }];
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
  };

  const open = async (options: EngineLaunchOptions): Promise<EngineSessionHandle> => {
    if (behavior.maxHandles !== undefined && openHandles >= behavior.maxHandles) {
      throw engineFailure('UNSUPPORTED_CAPABILITY', `the fake engine holds at most ${behavior.maxHandles} handles at once`);
    }
    const index = opens.length;
    opens.push(options);
    events.push(`open:${index}`);
    openHandles += 1;
    maxConcurrentHandles = Math.max(maxConcurrentHandles, openHandles);
    if (behavior.scene !== undefined) scenes.set(String(index), createScene(behavior.scene, location));
    const self: FakeHandle = { index };
    const handleOperations = operationsOf(index, options);
    const handle: EngineSessionHandle = {
      ...handleOperations,
      ...(appUrl === undefined ? {} : { baseUrl: appUrl }),
      ...(behavior.allowPixels === undefined ? {} : { allowPixels: behavior.allowPixels }),
      ...(extend === undefined && behavior.gadget !== true
        ? {}
        : {
            extend: (step: EngineStepFactory, focused: Screen): EngineExtension => {
              const own = extend?.(self, step) ?? {};
              const added = behavior.gadget === true ? gadget(self, step, focused) : {};
              const screenHooks = [own.screen, added.screen].filter((each) => each !== undefined);
              return {
                ...own,
                ...(added.context === undefined ? {} : { context: { ...own.context, ...added.context } }),
                ...(screenHooks.length === 0 ? {} : { screen: (screen: Screen, screenStep: EngineStepFactory) => Object.assign({}, ...screenHooks.map((each) => each(screen, screenStep))) as Record<string, unknown> }),
              };
            },
          }),
      async dispose() {
        openHandles -= 1;
        closes += 1;
        events.push(`close:${index}`);
        for (const [key, scene] of scenes) {
          if (key !== String(index) && !key.startsWith(`${index}\n`)) continue;
          scene.dispose();
          scenes.delete(key);
        }
        await behavior.onClose?.(index);
      },
    };
    try {
      await behavior.onOpen?.(options, index);
    } catch (cause) {
      await handle.dispose({ signal: options.signal });
      throw cause;
    }
    if (behavior.navigateOnly) delete handle.openApp;
    return handle;
  };

  const engine = defineEngine<FakeResource, string, FakeExtension, object, EngineRuntime<FakeExtension>>({
    name: 'fake',
    version: behavior.version ?? '1.0.0',
    platform: behavior.platform ?? 'fake',
    ...(app.service === undefined ? {} : { service: app.service, appIdentity: `service:${app.service}` }),
    ...(preparedWorkers === undefined
      ? {}
      : {
          async provision() {
            events.push('prepare');
            await behavior.onPrepare?.();
            return {
              resources: Array.from({ length: preparedWorkers }, (_, slot) => ({ slot })),
              async dispose(options: EngineDisposeOptions) {
                events.push('prepare.dispose');
                await behavior.onPrepareDispose?.(options);
              },
            };
          },
        }),
    async start(options) {
      events.push('start');
      starts.push(options);
      if (app.service !== undefined) {
        const value = options.services?.[app.service];
        const url = typeof value === 'object' && value !== null ? Reflect.get(value, 'url') : undefined;
        if (typeof url !== 'string') throw new Error(`the fake engine needs service "${app.service}" to yield a url`);
        appUrl = url;
        base = fakeBase(url);
      }
      notice = (message) => options.onEvent({ type: 'notice', message });
      await behavior.onStart?.(options);
      return {
        // Its screens get `navigate` and `back` only when the handle navigates: typed as the tests that read them expect.
        launch: open as (options: EngineLaunchOptions) => Promise<EngineSessionHandle<FakeExtension>>,
        async dispose(disposeOptions) {
          disposes += 1;
          events.push('dispose');
          await behavior.onDispose?.(disposeOptions);
        },
      };
    },
  });

  return {
    engine,
    events,
    starts,
    opens,
    operations,
    capturedStates,
    restoredStates,
    extensionCalls,
    screens,
    callsOf,
    emit: (handle, event) => opens[handle]?.onEvent?.(event),
    stats: () => ({
      starts: starts.length,
      opens: opens.length,
      closes,
      disposes,
      maxConcurrentHandles,
    }),
  };
}
