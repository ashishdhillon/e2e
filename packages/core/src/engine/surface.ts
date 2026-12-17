/**
 * The internal session surface the harness consumes for one attempt. It is
 * produced only by `createHandleSession` (the handle-to-session adapter) and
 * is never part of the public API: the locator engine, the agent tiers, and
 * the attempt executor program against it so that revision minting, staleness
 * checks, and capability gating exist exactly once.
 *
 * Re-exports the contract vocabulary so internal modules import one path.
 */

import type {
  EngineCall,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  Momentum,
  NodeRef,
  PointerAction,
  PointerActionKind,
  ScrollDirection,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';
import type { EngineExtension, EngineObserveOptions, EngineScreen, EngineScreenList, EngineScreenshotOptions, EngineSnapshot, EngineStepFactory, EngineStorageData } from './index.ts';
import type { LogLevel, LogLocation, ScreenScope } from '../types.ts';

export type * from './contract.ts';
export { EngineError } from './contract.ts';
export type { EngineObserveOptions, EngineScreen, EngineStorageData } from './index.ts';

/**
 * An `EngineCall` as the harness hands it to the session. `diagnostic` marks a
 * best-effort read of the harness's own (failure evidence, a held screen, a
 * hint, the attempt's video), which leaves a pending `error` event for the
 * step or the settle it fails. The engine never sees the flag.
 */
export interface SessionCall extends EngineCall {
  readonly diagnostic?: boolean;
}

/** `operation` as a diagnostic read (`SessionCall.diagnostic`). */
export function diagnosticCall(operation: EngineCall): SessionCall {
  return { ...operation, diagnostic: true };
}

/** Where an app log entry came from. */
export type AppLogSource = 'console' | 'error' | 'network' | 'system';

/**
 * One line of what the app did during an attempt, as the trace keeps it,
 * and, for a `console` or `error` one, as `app.logs` and `app.errors` read it.
 */
export interface AppLogEntry {
  /** Where it came from: the app's `console`, an `error` nothing caught, the `network`, or the `system` the app runs on. */
  readonly source: AppLogSource;
  /** `debug` reaches `app.logs` only: the trace page leaves it out. */
  readonly level: LogLevel;
  /** One line, such as `GET /api/todos 500` or `TypeError: x is undefined`; the trace clips it. */
  readonly text: string;
  /** See `EngineLogOrigin.screenId`. */
  readonly screenId?: string;
  /** See `EngineLogOrigin.firstScreen`. */
  readonly firstScreen?: boolean;
  /** Where in the app's code a `console` entry came from. */
  readonly location?: LogLocation;
  /** The parts of an `error` entry, which `app.errors` returns. */
  readonly error?: { readonly name: string; readonly message: string; readonly stack: string };
  /** See `EngineLogOrigin.traceOnly`. */
  readonly traceOnly?: boolean;
}

/** A video segment as the session hands it on: a file under the attempt's artifact directory, by relative path, or a link. */
export type SessionVideoSegment =
  | { readonly path: string; readonly startedAt: string }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string };

/**
 * The agent's action grammar, by verb. A session derives which verbs its
 * engine can honor from the action kinds the engine declared, so the agent
 * offers the model exactly that vocabulary. The vision-located tap and hover
 * are not verbs of their own: each rides `performAt` when the engine
 * declares its pointer kind, else its node verb on the listed control at
 * the point.
 */
export type GrammarVerb =
  | 'tap'
  | 'doubleTap'
  | 'longPress'
  | 'secondaryTap'
  | 'hover'
  | 'type'
  | 'typeSecret'
  | 'press'
  | 'select'
  /** Sets a checkbox, switch, or radio to a state instead of flipping it; needs `check` and `uncheck`. */
  | 'check'
  | 'scroll'
  /** Brings one listed node into the viewport (`scrollIntoView`). */
  | 'scrollTo'
  /** Pages a list until a node reading a text is in view (`swipe`), for a row the tree has not listed yet. */
  | 'scrollUntil'
  | 'drag'
  | 'upload'
  | 'navigate'
  | 'back'
  /** Sets the viewport size (`EngineSessionHandle.resize`), for checking a layout at another width. */
  | 'resize'
  /** Shows another open tab (`screens.focus`), for a flow that crosses between tabs. */
  | 'switchTab'
  /** Closes an open tab (`screens.close`), such as one the app opened that does not close itself. */
  | 'closeTab'
  | 'tapAt'
  | 'hoverAt'
  /** A drag from one viewport point to another (`dragTo` in `pointerActions`), for a drag the tree does not list. */
  | 'dragAt'
  /** A swipe between two bare viewport points, through the `swipeTo` pointer kind. */
  | 'swipeAt'
  /** Keyboard input to whatever holds focus: `type` and `press` without a target. */
  | 'typeText'
  | 'pressKey'
  | 'dismissKeyboard';

/**
 * An engine's `ObservationPixels` with the image's size read off the PNG
 * and the scale resolved (`screenPixels`).
 *
 * `width` and `height` are the true dimensions of `data`, because they are
 * the space every coordinate read off the image refers to. `scale` relates
 * that space to the CSS pixels of `SemanticNode.rect`, which is the space
 * actions dispatch in: one image pixel is `1 / scale` CSS pixels.
 */
export interface ScreenPixels {
  readonly data: Uint8Array;
  readonly mediaType: 'image/png';
  readonly width: number;
  readonly height: number;
  /** Image pixels per CSS pixel; 1 for a CSS-scale capture. */
  readonly scale: number;
  /** `ObservationPixels.scroll`: where the viewport's top-left corner sits in a capture of the whole page. */
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** Why pixels a caller asked for are not part of an observation. */
export type PixelsWithheld = 'MASKING_UNPROVEN';

export type Observation = ObservationMetadata & (
  | {
      readonly kind: 'semantic';
      readonly tree: SemanticNode;
      readonly truncated: boolean;
      /** The engine's measured keyboard state (`EngineSnapshot.keyboardVisible`); `false` when it measured none, absent only when it did not measure. */
      readonly keyboardVisible?: boolean;
      /** The screenshot, only when its masked regions cover every secure node. */
      readonly pixels?: ScreenPixels;
      /**
       * Why pixels the engine answered with are not here: its masked regions
       * (`maskedRegionCount`) are fewer than the secure nodes, or it withheld
       * the pixels itself and sent the count alone.
       */
      readonly pixelsWithheld?: PixelsWithheld;
    }
  | {
      readonly kind: 'pixels';
      readonly pixels: ScreenPixels;
    }
);

/** Capture identity and geometry, independent of whether semantic evidence exists. */
interface ObservationMetadata {
  /** Stable viewport action reference; it is not evidence that semantic nodes were captured. */
  readonly root: NodeRef;
  /** Where the surface was when captured, when the platform has a location. */
  readonly location?: string;
  /** The open tabs, when more than one is, from `EngineSnapshot.screens`: `active` is the observed one. */
  readonly tabs?: { readonly count: number; readonly active: number };
  readonly revision: string;
  readonly capturedAt: string;
  readonly viewport: ViewportSize;
  /**
   * What the engine masked against what it saw. The session judges pixel
   * completeness from these counts: fewer masked regions than secure nodes
   * withholds the pixels and keeps the tree.
   */
  readonly redaction: {
    readonly secureNodeCount: number;
    readonly maskedRegionCount: number;
  };
}

export interface SessionApp {
  /** Opens the app at one resolved URL, or one checked link into it (`EngineSessionHandle.navigate`). */
  navigate(url: string, operation: EngineCall, options?: unknown): Promise<void>;
  /** Navigates back once. */
  back(operation: EngineCall): Promise<void>;
  /** Sets the viewport size in CSS pixels. */
  resize(size: ViewportSize, operation: EngineCall): Promise<void>;
  /** Focuses the open screen at a zero-based index, in the order the screens opened. */
  switchTab(index: number, operation: EngineCall): Promise<void>;
  /** Closes the open screen at a zero-based index, in the order the screens opened. */
  closeTab(index: number, operation: EngineCall): Promise<void>;
  /** Whether the handle can launch or foreground an app. */
  readonly hasOpen: boolean;
  /** Launches or foregrounds the app. */
  open(operation: EngineCall, options: unknown): Promise<void>;
  /** Closes the app and keeps the handle and storage. */
  close(operation: EngineCall): Promise<void>;
  /** Clears storage and leaves the app closed. */
  reset(operation: EngineCall): Promise<void>;
}

/**
 * The session's tabs or windows (`EngineScreens`). Named `windows` here,
 * since `TargetSession.screens` is the trace's route. Each member fails with
 * UNSUPPORTED_CAPABILITY when the engine lacks it.
 */
export interface SessionWindows {
  /** Whether the engine declared `screens`: only then may an operation name a screen. */
  readonly addressable: boolean;
  /** Whether the engine opens a blank screen on request (`EngineScreens.open`). */
  readonly opens: boolean;
  /** The open screens, the first one (`primaryId`) at the front, the rest in the engine's order. */
  list(operation: SessionCall): Promise<EngineScreenList>;
  focus(id: string, operation: EngineCall): Promise<void>;
  close(id: string, operation: EngineCall): Promise<void>;
  open(operation: EngineCall): Promise<EngineScreen>;
  readonly hasUrl: boolean;
  url(operation: SessionCall): Promise<string>;
  title(operation: SessionCall): Promise<string>;
}

export interface SessionArtifacts {
  /**
   * Captures a redacted screenshot, writes it under the attempt's artifact
   * directory, and returns its artifact-relative path. Present only while the
   * open handle declares `artifacts`.
   */
  readonly screenshot?: ((label: string | undefined, operation: SessionCall, options?: EngineScreenshotOptions) => Promise<string>) | undefined;
  /** Starts video recording. */
  readonly startVideo?: ((operation: SessionCall) => Promise<void>) | undefined;
  /**
   * Stops video recording and returns the segments, each recording written
   * under the attempt's artifact directory. With `discard`, a recording the
   * engine hands over as data is dropped unwritten, and only links return.
   * Never throws a pending `error` event, so one never costs the recording.
   */
  readonly stopVideo?: ((operation: EngineCall, options?: { readonly discard?: boolean }) => Promise<readonly SessionVideoSegment[]>) | undefined;
}

/**
 * Where the engine's app log goes. The engine reports from `launch` on,
 * before any step records; what arrives before a sink is set waits, up
 * to a bound, and a serial group's members each point it at their own steps.
 */
export interface AppLogRoute {
  /** Takes one entry from the engine, checked: a malformed one is dropped. */
  push(entry: AppLogEntry): void;
  /** Takes one line saying where the app went (a `navigation` event); a blank one is dropped. */
  navigated(line: string): void;
  /**
   * Sends everything from now on, and everything still waiting, to `sink`;
   * undefined holds it again. With `traceOnly`, each log entry held from
   * now on is the trace's alone, as what a serial group's session logs
   * between members is.
   */
  route(sink: ((event: AppEvent, at: string) => void) | undefined, options?: { readonly traceOnly?: boolean }): void;
}

/** One file the app downloaded, as the engine reported it. */
export interface SessionDownloadEvent {
  readonly data: Blob;
  readonly suggestedFilename?: string;
}

/**
 * Where the files the app downloads go. The engine reports each with its
 * bytes; what arrives before a sink is set waits, and the sink writes each
 * into the attempt's folder and registers it, redacted.
 */
export interface DownloadRoute {
  /** Takes one download the engine reported. */
  push(download: SessionDownloadEvent): void;
  /**
   * Sends every download from now on, and every one still waiting, to
   * `sink`, one at a time in the order they came. `sink` runs synchronously on
   * push so it can capture the active step, and may return a thunk whose
   * async write is serialized in arrival order. A download the sink fails to
   * keep fails the attempt when it settles.
   */
  route(sink: ((download: SessionDownloadEvent) => void | Promise<void> | (() => Promise<void>)) | undefined): void;
  /** Resolves once every download handed to a sink so far is kept or failed. */
  settled(): Promise<void>;
}

/**
 * One URL the app requested or showed, as a `request` event reported it,
 * or `untracked`: the handle may have missed some, such as a worker's, or
 * sent one that was not well formed.
 */
export type AppRequest =
  | { readonly kind: 'document' | 'data' | 'asset' | 'navigation'; readonly url: string; readonly prefetch: boolean; readonly redirectedFrom: string | undefined }
  | { readonly kind: 'untracked' };

/**
 * Where the requests a handle launched with `trackRequests` reports go.
 * What arrives before a sink is set waits, up to a bound; a sink set after
 * some were dropped hears an `untracked` one first.
 */
export interface RequestRoute {
  /** Sends every request from now on, and every one still waiting, to `sink`; undefined holds them again. */
  route(sink: ((request: AppRequest) => void) | undefined): void;
}

/** What the app did on its own, as the session passes it on: a log line, or where it went. */
export type AppEvent = { readonly kind: 'log'; readonly entry: AppLogEntry } | { readonly kind: 'navigation'; readonly line: string };

/**
 * Where the screens of an attempt go for its trace: what the engine handed
 * over (a `snapshot` event) and every observation the session took. Without a sink they are dropped; nothing waits for them.
 */
export interface ScreenRoute {
  /** Whether the attempt keeps a trace; without one, nothing is pushed or routed, and the engine is not asked. */
  readonly traced: boolean;
  /** Takes one engine snapshot, checked: a malformed one is dropped. */
  push(snapshot: EngineSnapshot): void;
  /** Sends every screen from now on to `sink`; undefined drops them again. */
  route(sink: ((observation: Observation) => void) | undefined): void;
}

/** What the engine said the handle runs on (`EngineSessionHandle.info`), bounded. */
export interface EnvironmentFacts {
  /** Merges facts in, checked: a non-string value is dropped. */
  push(facts: Readonly<Record<string, string>>): void;
  /** The facts so far, each name and value redacted with `redact`, then clipped; undefined when there are none. */
  read(redact: (text: string) => string): Readonly<Record<string, string>> | undefined;
}

/**
 * One handle as the harness drives it. What the handle declared is read once
 * it opens: before that, every set below is empty and every flag false.
 */
export interface TargetSession {
  /** Grammar verbs the engine can honor, derived from its declared action kinds and hooks. */
  readonly verbs: ReadonlySet<GrammarVerb>;
  /** Action kinds the engine declared for `perform`; empty without the actions capability. */
  readonly actions: ReadonlySet<LocatorActionKind>;
  /** Pointer action kinds the engine declared for `performAt`; empty without the pointer capability. */
  readonly pointerActions: ReadonlySet<PointerActionKind>;
  /** Whether the engine declared `actions.modifiers`, so the tap actions may carry `modifiers`. */
  readonly tapModifiers: boolean;
  /** Whether the handle declared `logs`, so `app.logs` and `screen.logs` read what it reports. */
  readonly reportsLogs: boolean;
  /** Whether the handle declared `errors`, so `app.errors` and `screen.errors` read what it reports. */
  readonly reportsErrors: boolean;
  readonly domClasses: boolean;
  /** Whether the engine implements `measureViewportIntersection`, so `toBeInViewport` can refuse before it waits for a match. */
  readonly measuresViewport: boolean;
  /** Captures one atomic agent observation; the harness redacts it downstream. */
  observe(operation: SessionCall, options?: EngineObserveOptions): Promise<Observation>;
  /** Returns each match with a fresh ref and its own fields. Only observations include children. */
  locateNodes(expression: LocatorExpression, operation: SessionCall): Promise<readonly SemanticNode[]>;
  /** Measures how much of a located node is inside the viewport, checked against the contract's shape. */
  viewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection>;
  /** Performs exactly one action on a located or observed node. */
  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void>;
  /**
   * Performs a viewport-level swipe: `perform(root, swipe)` on the observation
   * root, observing first when no observation has named it yet.
   */
  swipe(
    direction: ScrollDirection,
    momentum: Momentum | undefined,
    operation: EngineCall,
    continuation?: boolean,
  ): Promise<void>;
  /**
   * The observation root's ref, which a screen-wide action such as
   * `scrollTo` is performed on; observes first when no observation has
   * named it yet.
   */
  rootRef(operation: EngineCall): Promise<NodeRef>;
  /** Performs one pointer action at a viewport point, in CSS pixels, with no node behind it. */
  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void>;
  /** Input to whatever holds focus; each member fails with UNSUPPORTED_CAPABILITY when the engine lacks it. */
  readonly keyboard: {
    type(text: string, options: { readonly replace: boolean }, operation: EngineCall): Promise<void>;
    press(key: string, operation: EngineCall): Promise<void>;
    dismiss(operation: EngineCall): Promise<void>;
  };
  readonly app: SessionApp;
  readonly windows: SessionWindows;
  readonly artifacts: SessionArtifacts;
  readonly appLog: AppLogRoute;
  readonly screens: ScreenRoute;
  readonly environment: EnvironmentFacts;
  /** Where the files the app downloads go; see `DownloadRoute`. */
  readonly downloads: DownloadRoute;
  /** Where the app's requests go; present only when the session was opened with `trackRequests` on an engine that declares `requests`. */
  readonly requests?: RequestRoute | undefined;
  /** Reads the handle's persisted storage for a session envelope. */
  readonly captureState?: ((operation: EngineCall) => Promise<EngineStorageData>) | undefined;
  /** Replaces the handle's persisted storage with what `captureState` read. */
  readonly restoreState?: ((state: EngineStorageData, operation: SessionCall) => Promise<void>) | undefined;
  /**
   * Throws the first failure the engine reported as an `error` event that no
   * step threw yet, as a step does before it starts: `screen.stopRecording()`
   * does once its recording is saved.
   */
  throwPending(): void;
  /**
   * Runs one assertion body so a background `error` event reported while it
   * waits aborts its call and fails the assertion instead of letting a match pass.
   */
  verify<R>(operation: EngineCall, run: (operation: EngineCall) => Promise<R>): Promise<R>;
  /**
   * Waits for the engine's background handlers (`EngineSessionHandle.flush`), then
   * rethrows the first failure the engine reported as an `error` event that
   * no step or settle threw yet.
   */
  settle(operation: EngineCall, options?: { readonly refreshFacts: boolean }): Promise<void>;
  /** Disposes the handle within the operation's budget. Idempotent. */
  close(operation: EngineCall): Promise<void>;
  /**
   * What the engine adds over the handle (`EngineSessionHandle.extend`), its shape
   * checked, with `step` bound to the caller's recorder and budgets and
   * `screen` the focused screen of the caller's. Undefined when the engine
   * adds nothing.
   */
  extend(step: EngineStepFactory, screen: ScreenScope): EngineExtension | undefined;
}
