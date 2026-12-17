/**
 * The handle-to-session adapter. One adapter per handle satisfies the
 * internal `TargetSession` surface over the engine contract, so the agent
 * tier, the judgment tier, the trace cache, and the fixture graph program
 * against one shape. It is the single seam every engine call crosses, which
 * makes it the one place these rules are enforced: a capability the engine
 * does not declare fails loud with `UNSUPPORTED_CAPABILITY` at the moment of
 * use, a `press` key outside the contract grammar fails with
 * `INVALID_ARGUMENT` before any engine sees it, every call's signal aborts
 * at its budget with a timeout reason (`isTimeoutReason`), and anything an
 * engine throws that is not an `EngineError` is normalized to a
 * non-retryable `ENGINE_FAILURE`, so a crashed engine is an infrastructure
 * failure everywhere and never a test failure.
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  asEngineError,
  ConfigurationError,
  errorMessage,
  isE2EError,
  TestError,
} from '../internal/errors.ts';
import { baseMediaType, writeBlob } from '../internal/blob.ts';
import { requireKey } from '../internal/keys.ts';
import { isFileBase, normalizeBaseUrl, type NormalizedBaseUrl } from '../internal/urls.ts';
import { pollDelay, sleep, withAbort } from '../internal/time.ts';
import { pixelsProvenMasked, registerProviderKeys } from '../run/secrecy.ts';
import { screenPixels } from './screen-pixels.ts';
import type {
  Engine,
  EngineDisposeOptions,
  EngineEvent,
  EngineLaunchOptions,
  EngineScreen,
  EngineScreenList,
  EngineScreenshotOptions,
  EngineSessionHandle,
  EngineSnapshot,
  EngineStepFactory,
  EngineStorageData,
  EngineRuntime,
  VideoSegment,
} from './index.ts';
import { FIRST_SCREEN, type EngineCall } from './contract.ts';
import { MAX_UNSETTLED, PendingErrors } from './pending-errors.ts';
import { checkExtension, checkIntersection, checkStorage, handleShapeProblem, withScreenSteps } from './results.ts';
import { acceptLogEvent, appLogEntry, logEventEntry, createAppLogRoute, createDownloadRoute, createEnvironmentFacts, redactHeardEvent, tell, type LogEvent } from './session-routes.ts';
import { engineCall, raceAbort } from './timing.ts';
import {
  EngineError,
  type GrammarVerb,
  type LocatorActionKind,
  type NodeRef,
  type Observation,
  type PointerActionKind,
  type SemanticNode,
  type SessionApp,
  type SessionArtifacts,
  type SessionVideoSegment,
  type SessionCall,
  type TargetSession,
} from './surface.ts';

export interface HandleSessionOptions {
  readonly engine: Engine;
  readonly targetName: string;
  /** Absolute directory of the attempt's artifacts: screenshots and videos are written under it. */
  readonly artifactsDir: string;
  /** Whether the attempt keeps a trace; without one, no screen is taken for it, from the engine or an observation. */
  readonly traced?: boolean;
  /** The runner's phase collector, only when debugging. */
  readonly onTiming?: EngineLaunchOptions['onTiming'];
  /**
   * A program's own ear on the handle (`launch({ onEvent })`), besides the
   * session's routes. A download is the attempt's artifact and a snapshot
   * the trace's, so neither reaches it; every event arrives redacted. A
   * listener that throws or rejects is ignored.
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  /** Redacts a caller's label before it names a file, and an event before `onEvent` hears it, so no secret lands in either; the session's ledger exists only once the session does. */
  readonly redact?: ((text: string) => string) | undefined;
}

/**
 * What the engine or the app did on its own, as a program's `onEvent` hears
 * it: an engine event other than a download or a snapshot, a `console` or
 * `pageError` one as the app log takes it.
 */
export type SessionEvent = Extract<EngineEvent, { readonly type: 'notice' | 'network' | 'system' | 'navigation' | 'error' }> | LogEvent;

/** What `HandleSession.open` hands `EngineRuntime.launch` besides the session's own callbacks. */
export interface HandleSessionOpenOptions {
  readonly overrides?: object;
  /** See `EngineLaunchOptions.id`. */
  readonly id?: string;
  readonly signal: AbortSignal;
}

/**
 * Routes are in place before the runtime launches the handle, so events
 * emitted while it opens reach the same session as later ones.
 */
export interface HandleSession {
  readonly session: TargetSession;
  /** Opens the handle. Once only; a session whose open failed holds no handle and needs no close. */
  open(runtime: EngineRuntime, options: HandleSessionOpenOptions): Promise<void>;
}

/** Whether an engine handed over a snapshot of the contract's shape, as far as the trace reads it. */
function isEngineSnapshot(value: unknown): value is EngineSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const { root, viewport } = value as Partial<Record<keyof EngineSnapshot, unknown>>;
  return typeof root === 'object' && root !== null && typeof (root as SemanticNode).ref?.id === 'string' && typeof viewport === 'object' && viewport !== null;
}

/**
 * Located refs are pruned oldest-first past this bound so the map cannot grow
 * unboundedly. A single locate with more matches keeps all of its own: the
 * bound is then that locate's size.
 */
const MAX_LOCATED_REFS = 2048;

/** Revision prefixes: the adapter mints `l<n>` for locate, `b<n>` for observe, and `s<n>` for a screen the engine handed over. */
const LOCATE_REVISION_PREFIX = 'l';
const OBSERVE_REVISION_PREFIX = 'b';
const SCREEN_REVISION_PREFIX = 's';

/** How long one read of the handle's facts (`EngineSessionHandle.info`) may take; the facts are optional, so a slow engine gives none. */
const INFO_BUDGET_MS = 5000;

/**
 * Stamps the adapter's revision onto every ref. Engines mint stable ids;
 * the adapter owns revisions, so the staleness rule (act on the newest
 * observation only) holds without every engine reimplementing it.
 */
function stampRevision(node: SemanticNode, revision: string): SemanticNode {
  return {
    ...node,
    ref: { id: node.ref.id, revision },
    ...(node.children === undefined
      ? {}
      : { children: node.children.map((child) => stampRevision(child, revision)) }),
  };
}

function countSecure(node: SemanticNode): number {
  let count = node.states?.secure === true ? 1 : 0;
  for (const child of node.children ?? []) count += countSecure(child);
  return count;
}

/**
 * Normalizes what an engine threw onto the error contract. `EngineError`
 * (from any module copy) and runner errors pass through; anything else is the
 * engine failing outside its contract, reported as infrastructure.
 */
function normalize(cause: unknown, label: string): never {
  if (isE2EError(cause) || asEngineError(cause) !== undefined) {
    throw cause;
  }
  throw new EngineError('ENGINE_FAILURE', `${label} failed: ${errorMessage(cause)}`, {
    retryable: false,
    cause,
  });
}

/**
 * The action kinds an engine must declare for each kind-derived grammar
 * verb. `check` sets a state rather than flipping one, so it needs both
 * directions; `fill` unlocks the plain and the secret fill alike.
 */
const KINDS_BY_VERB: readonly (readonly [GrammarVerb, readonly LocatorActionKind[]])[] = [
  ['tap', ['tap']],
  ['doubleTap', ['doubleTap']],
  ['longPress', ['longPress']],
  ['secondaryTap', ['secondaryTap']],
  ['hover', ['hover']],
  ['type', ['fill']],
  ['typeSecret', ['fill']],
  ['press', ['press']],
  ['select', ['selectOption']],
  ['check', ['check', 'uncheck']],
  ['scroll', ['swipe']],
  ['scrollTo', ['scrollIntoView']],
  ['scrollUntil', ['swipe']],
  ['drag', ['dragTo']],
  ['upload', ['setInputFiles']],
];

/**
 * `operation` with what is left of its budget since `startedMs`, for the
 * second call of a step that first reads what it acts on (an observation
 * for the root ref, the open screens for a tab index): `timeout` bounds the
 * whole step, so the read's time comes out of the action's. A read that
 * spent all of it leaves nothing to send the action with.
 */
function leftSince(operation: EngineCall, startedMs: number): EngineCall {
  const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
  if (timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', 'the first engine call spent the whole budget; nothing was sent', { retryable: false });
  return { ...operation, timeoutMs };
}

/**
 * An engine's `screens.list` answer, asked again while the engine says the
 * failure is one to retry (a window that closed under the read) and the
 * operation's budget lasts. Here, so every caller of every engine gets one
 * contract: `context.screens()`, `waitForScreen`, and each screen's own reads.
 */
async function retryListing(list: (operation: EngineCall) => Promise<EngineScreenList>, operation: EngineCall): Promise<EngineScreenList> {
  const startedMs = Date.now();
  let spentMs = 0;
  for (;;) {
    try {
      return await list(spentMs === 0 ? operation : { ...operation, timeoutMs: operation.timeoutMs - spentMs });
    } catch (cause) {
      const elapsedMs = Date.now() - startedMs;
      const wait = pollDelay(elapsedMs);
      // Only while a read can still follow the wait: at the end of the budget the failure being retried stands.
      if (asEngineError(cause)?.retryable !== true || operation.timeoutMs - elapsedMs <= wait) throw cause;
      await sleep(wait, operation.signal);
      spentMs = Date.now() - startedMs;
    }
  }
}

/** The grammar verbs a handle can honor. */
function declaredVerbs(engine: EngineSessionHandle): ReadonlySet<GrammarVerb> {
  const verbs = new Set<GrammarVerb>();
  const kinds = new Set(engine.actions?.kinds ?? []);
  for (const [verb, required] of KINDS_BY_VERB) {
    if (required.every((kind) => kinds.has(kind))) verbs.add(verb);
  }
  const pointer = engine.pointerActions?.kinds ?? [];
  if (pointer.includes('tap')) verbs.add('tapAt');
  if (pointer.includes('hover')) verbs.add('hoverAt');
  if (pointer.includes('dragTo')) verbs.add('dragAt');
  if (pointer.includes('swipeTo')) verbs.add('swipeAt');
  if (engine.back !== undefined) verbs.add('back');
  if (engine.resize !== undefined) verbs.add('resize');
  if (engine.screens !== undefined) {
    verbs.add('switchTab');
    verbs.add('closeTab');
  }
  if (engine.keyboard !== undefined) {
    verbs.add('typeText');
    verbs.add('pressKey');
    if (engine.keyboard.dismiss !== undefined) verbs.add('dismissKeyboard');
  }
  if (engine.navigate !== undefined) verbs.add('navigate');
  return verbs;
}

/** The tabs an observation reports: two or more screens, the observed one among them; undefined otherwise. */
function observedTabs(screens: EngineSnapshot['screens']): { readonly count: number; readonly active: number } | undefined {
  if (typeof screens !== 'object' || screens === null) return undefined;
  const { count, active } = screens;
  return Number.isSafeInteger(count) && count >= 2 && Number.isSafeInteger(active) && active >= 0 && active < count ? { count, active } : undefined;
}

/** A label as a file name: the filename alphabet only, at most 64 characters. */
function fileLabel(label: string | undefined, fallback: string): string {
  return (label ?? fallback).replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || fallback;
}

/** The key of what a session remembers for the calls that name no screen; no screen id is empty. */
const ACTIVE_SCREEN = '';

/**
 * Builds one session over a handle the engine opens on a runtime. One adapter
 * per handle; revisions are minted per adapter, so refs can never leak
 * across handles.
 */
export function createHandleSession(options: HandleSessionOptions): HandleSession {
  const { engine, targetName, artifactsDir } = options;
  let handle: EngineSessionHandle | undefined;
  /** What the open handle declared, read once it opens; empty before. */
  let declared: Declared = NOTHING_DECLARED;
  let revision = 0;
  // What the session remembers of one screen. Each screen an operation names has
  // its own, and so do the calls that name none: a ref never crosses screens.
  interface ScreenMemory {
    /** The root ref of the newest observation, the address of a viewport swipe; unset until the first observation. */
    root: NodeRef | undefined;
    /** Only the newest revision per id is needed to reject superseded actions. */
    readonly located: Map<string, string>;
  }
  const memories = new Map<string, ScreenMemory>();
  const memory = (operation: EngineCall): ScreenMemory => {
    const key = operation.screenId ?? ACTIVE_SCREEN;
    let held = memories.get(key);
    if (held === undefined) {
      held = { root: undefined, located: new Map() };
      memories.set(key, held);
    }
    return held;
  };

  /** Drops what is remembered of the screens `listed` no longer holds; the calls that name no screen keep theirs. */
  const forgetClosedScreens = ({ screens: listed, primaryId }: EngineScreenList): void => {
    const open = new Set(listed.map((screen) => screen.id));
    if (primaryId !== undefined && open.has(primaryId)) open.add(FIRST_SCREEN);
    for (const key of memories.keys()) {
      if (key !== ACTIVE_SCREEN && !open.has(key)) memories.delete(key);
    }
  };
  /** A screen the engine reported, refused when its id is the name of the first screen: a call naming it would go to another screen. */
  const checkScreen = (screen: EngineScreen): EngineScreen => {
    if (screen.id === FIRST_SCREEN) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `engine ${engine.name} reported a screen with the id "${FIRST_SCREEN}", which names the first screen wherever a screen id goes and is never an id; the engine must give the screen another id`,
        { retryable: false },
      );
    }
    return screen;
  };

  const unsupported = (what: string): never => {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `target "${targetName}" has no engine capability for ${what}: the handle engine ${engine.name} opened does not implement it`,
    );
  };

  const requireHandle = (): EngineSessionHandle => {
    // From the first close on, nothing new reaches the handle, even while its dispose is still running.
    if (ended || handle === undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" has no open handle`, { retryable: false });
    return handle;
  };

  /**
   * Read each operation once and call it on its original receiver. A getter
   * may return a different method on a second read, or none at all.
   * Bound the signal to the operation budget and normalize engine failures.
   * Steps throw a pending error first. Diagnostic calls and cleanup leave it.
   */
  const guard =
    <Owner, A extends unknown[], R>(
      what: string,
      receiver: (current: EngineSessionHandle) => Owner | undefined,
      member: (owner: Owner) => ((...args: [...A, EngineCall]) => Promise<R>) | undefined,
      { steps = true, read, bound = false }: { steps?: boolean; bound?: boolean; read?: (result: R) => Promise<R> } = {},
    ) =>
    async (operation: SessionCall, ...args: A): Promise<R> => {
      const owner = receiver(requireHandle());
      if (owner === undefined) return unsupported(what);
      const invoke = member(owner);
      if (invoke === undefined) return unsupported(what);
      const step = steps && operation.diagnostic !== true;
      if (step) pending.throwFirst();
      const { call, done } = engineCall(operation);
      try {
        const run = () => Reflect.apply(invoke, owner, [...args, call]);
        const result = await (bound ? raceAbort(run, call.signal, what) : run());
        return read === undefined ? result : await read(result);
      } catch (cause) {
        if (step) pending.throwOver(cause, operation.signal);
        return normalize(cause, what);
      } finally {
        done();
      }
    };

  /**
   * Builds steps that throw a pending `error` event first (`PendingErrors.step`).
   * A step that verifies (an assertion, by default) also fails with one
   * reported while it runs, its wait ended at once.
   */
  const pendingFirst =
    (step: EngineStepFactory): EngineStepFactory =>
    (stepOptions, run) => {
      const verifies = stepOptions.verifies ?? stepOptions.kind === 'assertion';
      return step(stepOptions, (call, ...args) => pending.step(call, (watched) => run(watched, ...args), verifies));
    };

  let locateRevision = 0;

  const stale = (ref: NodeRef): EngineError =>
    new EngineError('NODE_STALE', `node ${ref.id} is stale; re-resolve`, { retryable: true });

  /**
   * A located ref from a superseded resolution never reaches the engine.
   * Observation refs are exempt: they are checked by the engine against its
   * newest observation, and an engine with stable ids may legitimately hand
   * the same id to both tiers.
   */
  const rejectSupersededLocate = (ref: NodeRef, operation: EngineCall): void => {
    if (!ref.revision.startsWith(LOCATE_REVISION_PREFIX)) return;
    const known = memory(operation).located.get(ref.id);
    if (known !== undefined && known !== ref.revision) throw stale(ref);
  };

  const onHandle = (current: EngineSessionHandle) => current;
  const listScreensRaw = guard('screens', (h) => h.screens, (screens) => screens.list, { bound: true });
  const focusScreenRaw = guard('screens', (h) => h.screens, (screens) => screens.focus);
  const closeScreenRaw = guard('screens', (h) => h.screens, (screens) => screens.close);
  const openScreenRaw = guard('opening a screen', (h) => h.screens, (screens) => screens.open);
  const screenTitle = guard('screen title', (h) => h.screens, (screens) => screens.title, { bound: true });
  const locateRaw = guard('locators (screen)', onHandle, (h) => h.locate);
  const observeRaw = guard('observation', onHandle, (h) => h.observe);
  const viewportIntersectionRaw = guard('viewport geometry (toBeInViewport)', onHandle, (h) => h.measureViewportIntersection);
  const performRaw = guard('actions', onHandle, (h) => h.perform);
  const performAtRaw = guard('point actions', onHandle, (h) => h.performAt);
  const screenshotRaw = guard('screenshots', (h) => h.artifacts, (artifacts) => artifacts.screenshot);
  const navigateRaw = guard('navigation', onHandle, (h) => h.navigate);
  // Read into memory inside the call: a Blob backed by the engine's file would fail to read once the handle is disposed.
  const storageGetRaw = guard('storage read', (h) => h.storage, (storage) => storage.get, {
    read: (state) => inMemory(checkStorage(state, engine.name)),
  });
  const storageSetRaw = guard('storage restore', (h) => h.storage, (storage) => storage.set);
  const typeRaw = guard('keyboard input', (h) => h.keyboard, (keyboard) => keyboard.type);
  const pressRaw = guard('keyboard input', (h) => h.keyboard, (keyboard) => keyboard.press);
  const startVideoRaw = guard('video recording', (h) => h.artifacts, (artifacts) => artifacts.startVideo);
  // Never a step: a pending failure never costs the recording (`throwPending`).
  const stopVideoRaw = guard('video recording', (h) => h.artifacts, (artifacts) => artifacts.stopVideo, { steps: false });
  const flushRaw = guard('flushing background handlers', onHandle, (h) => h.flush, { steps: false });
  const infoRaw = guard('handle facts', onHandle, (h) => h.info, { steps: false });
  const resizeRaw = guard('viewport resizing', onHandle, (h) => h.resize);

  /**
   * Merges what the handle's `info` reports into `environment`, best effort.
   * Raced, not trusted to the engine: an info() that ignores its budget holds nothing.
   */
  const readFacts = async (signal: AbortSignal): Promise<void> => {
    if (handle?.info === undefined || ended) return;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(INFO_BUDGET_MS)]);
    const facts = await raceAbort(() => infoRaw({ signal: bounded, timeoutMs: INFO_BUDGET_MS, origin: 'test' }), bounded, 'reading handle facts').catch(() => undefined);
    if (facts !== undefined) environment.push(facts);
  };

  /** The open screen at a zero-based index, in the order the screens opened, as the agent counts tabs. */
  const screenAt = async (index: number, operation: EngineCall): Promise<EngineScreen> => {
    const { screens: listed } = await listScreensRaw(operation);
    const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
    if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} ${listed.length === 1 ? 'is' : 'are'} open`);
    return checkScreen(screen);
  };

  /**
   * The end of the `closeTab` queue. Closes take turns, so each lists the open
   * tabs after the one before it closed its own: two closes at once never both
   * see a second tab and leave none open.
   */
  let tabCloses: Promise<void> = Promise.resolve();
  const closeTab = async (index: number, operation: EngineCall): Promise<void> => {
    const startedMs = Date.now();
    const ahead = tabCloses;
    const turn = (async () => {
      const { call, done } = engineCall(operation);
      try {
        // Past its budget the queued close times out, as the engine call it never made would have.
        const { signal } = call;
        await withAbort(ahead, signal, () => (signal.reason instanceof EngineError ? signal.reason : new EngineError('CANCELLED', 'closing a tab cancelled', { retryable: false })));
      } finally {
        done();
      }
      const { screens: listed } = await listScreensRaw(leftSince(operation, startedMs));
      if (listed.length <= 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
      const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
      if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} are open`);
      await closeScreenRaw(leftSince(operation, startedMs), { id: checkScreen(screen).id });
      memories.delete(screen.id);
    })();
    // A close that gave up in the queue still holds the next one behind those ahead of it.
    tabCloses = Promise.allSettled([ahead, turn]).then(() => undefined);
    await turn;
  };

  const app: SessionApp = {
    get hasOpen() {
      return handle?.openApp !== undefined;
    },
    open: guard('opening the app', onHandle, (h) => h.openApp, { bound: true }),
    close: guard('closing the app', onHandle, (h) => h.closeApp),
    navigate: (url, operation, extra) => navigateRaw(operation, extra === undefined ? { url } : { url, options: extra }),
    back: guard('back navigation', onHandle, (h) => h.back),
    resize: (size, operation) => resizeRaw(operation, size),
    async switchTab(index, operation) {
      const startedMs = Date.now();
      const { id } = await screenAt(index, operation);
      await focusScreenRaw(leftSince(operation, startedMs), { id });
    },
    closeTab,
    reset: guard('app state reset', onHandle, (h) => h.reset),
  };

  let screenshots = 0;
  let videos = 0;
  const stopVideo = async (operation: EngineCall, stopOptions?: { readonly discard?: boolean }): Promise<readonly SessionVideoSegment[]> => {
    const segments: readonly VideoSegment[] = await stopVideoRaw(operation);
    const written: SessionVideoSegment[] = [];
    for (const segment of segments) {
      if (!('data' in segment)) {
        written.push(segment);
        continue;
      }
      if (!(segment.data instanceof Blob)) throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} answered stopVideo with a segment whose data is not a Blob`, { retryable: false });
      if (stopOptions?.discard === true) continue;
      videos += 1;
      const relative = path.join('video', `${String(videos).padStart(3, '0')}${baseMediaType(segment.data) === 'video/mp4' ? '.mp4' : '.webm'}`);
      try {
        await mkdir(path.join(artifactsDir, 'video'), { recursive: true });
        await writeBlob(path.join(artifactsDir, relative), segment.data, { signal: operation.signal });
      } catch (cause) {
        await Promise.all(
          written.map((entry) => ('path' in entry ? rm(path.join(artifactsDir, entry.path), { force: true }).catch(() => undefined) : undefined)),
        );
        throw cause;
      }
      written.push({ path: relative, startedAt: segment.startedAt });
    }
    return written;
  };
  const startVideo = (operation: SessionCall): Promise<void> => startVideoRaw(operation);
  const screenshot = async (label: string | undefined, operation: SessionCall, screenshotOptions?: EngineScreenshotOptions): Promise<string> => {
    const png = await screenshotRaw(operation, screenshotOptions ?? {});
    if (!(png instanceof Blob) || png.size === 0) throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} answered a screenshot with something other than a non-empty PNG Blob`, { retryable: false });
    const bytes = new Uint8Array(await png.arrayBuffer());
    screenshots += 1;
    const named = label === undefined || options.redact === undefined ? label : options.redact(label);
    const relative = path.join('screenshots', `${String(screenshots).padStart(3, '0')}-${fileLabel(named, 'screenshot')}.png`);
    await mkdir(path.join(artifactsDir, 'screenshots'), { recursive: true });
    await writeFile(path.join(artifactsDir, relative), bytes);
    return relative;
  };
  const artifacts: SessionArtifacts = {
    // Present only while the open handle declares artifacts, and video only while it records it.
    get screenshot() {
      return handle?.artifacts === undefined ? undefined : screenshot;
    },
    get startVideo() {
      return declared.video ? startVideo : undefined;
    },
    get stopVideo() {
      return declared.video ? stopVideo : undefined;
    },
  };

  let ended = false;
  let screenSink: ((observation: Observation) => void) | undefined;
  let screenRevision = 0;
  /** Hands one screen to the trace; a sink that throws never fails what the session was doing. */
  const traced = options.traced === true;
  const showScreen = (observation: Observation): void => {
    if (!traced || observation.withheld !== undefined) return;
    try {
      screenSink?.(observation);
    } catch {
      // The trace is a reader; it never fails an action.
    }
  };
  const appLog = createAppLogRoute();
  // A download that could not be kept fails the attempt when it settles, as an engine's own failure does.
  const downloads = createDownloadRoute((cause) => {
    if (unkeptDownloads.length < MAX_UNSETTLED) unkeptDownloads.push(cause);
  });
  const environment = createEnvironmentFacts();
  /** Failures the engine reported as `error` events that nothing threw yet: a step throws each, and the settle what no step took. */
  const pending = new PendingErrors();
  /** Downloads that could not be kept, which fail the attempt when it settles, as `pending` does. */
  const unkeptDownloads: unknown[] = [];

  /** The one disposal `close` started; every later close shares it. */
  let closing: Promise<void> | undefined;
  const disposeHandle = async (operation: EngineCall): Promise<void> => {
    if (handle === undefined) return;
    const current = handle;
    const { call, done } = engineCall(operation);
    let unkept: { readonly failure: unknown } | undefined;
    try {
      // A download still being kept reads the engine's file, which dispose deletes. Not kept in the budget, it is a cleanup failure, and dispose still runs.
      try {
        await raceAbort(downloads.settled(), call.signal, 'keeping the session\'s downloads');
      } catch (cause) {
        unkept = { failure: cause };
      }
      try {
        await current.dispose({ signal: call.signal, timeoutMs: call.timeoutMs });
      } catch (cause) {
        normalize(cause, 'disposing the handle');
      }
    } finally {
      done();
    }
    if (unkept !== undefined) throw unkept.failure;
  };

  const pushScreen = (snapshot: EngineSnapshot): void => {
    if (screenSink === undefined || !isEngineSnapshot(snapshot) || snapshot.withheld !== undefined || snapshot.treeUnavailable === true) return;
    screenRevision += 1;
    const minted = `${SCREEN_REVISION_PREFIX}${screenRevision}`;
    showScreen({
      kind: 'semantic',
      root: { ...snapshot.root.ref, revision: minted },
      revision: minted,
      capturedAt: new Date().toISOString(),
      ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
      viewport: snapshot.viewport,
      redaction: { secureNodeCount: countSecure(snapshot.root), maskedRegionCount: 0 },
      tree: stampRevision(snapshot.root, minted),
      truncated: snapshot.truncated === true,
    });
  };

  /** `event` with every secret the session knows by now replaced. */
  const redacted = <T extends SessionEvent>(event: T): T => {
    if (options.redact === undefined) {
      return event;
    }

    // A host may set a provider key after the session opened, and the app may print it before any step reads the environment.
    registerProviderKeys(process.env);
    return redactHeardEvent(event, options.redact);
  };
  /** Tells the program one event it may hear as it is. */
  const tellRedacted = (event: SessionEvent): void => {
    if (options.onEvent !== undefined) tell(options.onEvent, event);
  };
  /** Tells the program one event, redacted, so no secret the app printed reaches a listener. */
  const hear = (event: SessionEvent): void => {
    if (options.onEvent !== undefined) tellRedacted(redacted(event));
  };
  /** Routes one event the engine reported, and tells the program what it hears of it; a malformed one is dropped. */
  const route = (event: EngineEvent): void => {
    if (typeof event !== 'object' || event === null) return;
    switch (event.type) {
      case 'notice':
        hear({ type: 'notice', message: String(event.message) });
        return;
      case 'error':
        // Never thrown here: the step that runs, the next one, or the settle fails with it.
        pending.report(event.error);
        hear({ type: 'error', error: event.error });
        return;
      case 'console':
      case 'pageError': {
        const accepted = acceptLogEvent(event);
        if (accepted === undefined) return;
        // Redacted before it can wait for a step recorder: a session beside this one takes its secrets back when it closes,
        // so a secret that session shared is known now, and may no longer be once a recorder takes the entry.
        const safe = redacted(accepted);
        appLog.push(logEventEntry(safe));
        tellRedacted(safe);
        return;
      }
      case 'network':
      case 'system': {
        const safe = redacted(event);
        // Built from the redacted URL, as the label drops the query and would leave the rest of a secret that runs into it,
        // and redacted again whole.
        const entry = appLogEntry(safe);
        if (entry !== undefined) appLog.push(options.redact === undefined ? entry : { ...entry, text: options.redact(entry.text) });
        tellRedacted(safe);
        return;
      }
      case 'navigation': {
        const safe = redacted(event);
        appLog.navigated(safe.line);
        tellRedacted(safe);
        return;
      }
      case 'download':
        if (!(event.data instanceof Blob)) return;
        downloads.push({ data: event.data, ...(typeof event.suggestedFilename === 'string' ? { suggestedFilename: event.suggestedFilename } : {}) });
        return;
      case 'snapshot':
        if (traced) pushScreen(event.snapshot);
        return;
    }
  };

  /** The open screens with the first one at the front, the rest in the engine's order. */
  const listWindows = async (operation: SessionCall): Promise<EngineScreenList> => {
    const list = await retryListing(listScreensRaw, operation);
    const listed = list.screens.map(checkScreen);
    forgetClosedScreens(list);
    const first = listed.findIndex((screen) => screen.id === list.primaryId);
    return first <= 0 ? list : { ...list, screens: [listed[first]!, ...listed.slice(0, first), ...listed.slice(first + 1)] };
  };

  const captureState = (operation: EngineCall): Promise<EngineStorageData> => storageGetRaw(operation);
  const restoreState = (state: EngineStorageData, operation: SessionCall): Promise<void> => storageSetRaw(operation, state);

  const session: TargetSession = {
    get baseUrl() { return declared.baseUrl; },
    get allowPixels() { return declared.allowPixels; },
    get hasObserve() { return declared.hasObserve; },
    get verbs() {
      return declared.verbs;
    },
    get actions() {
      return declared.actions;
    },
    get pointerActions() {
      return declared.pointerActions;
    },
    get tapModifiers() {
      return handle?.actions?.modifiers === true;
    },
    get domClasses() {
      return handle?.domClasses === true;
    },
    get reportsLogs() {
      return handle?.logs === true;
    },
    get reportsErrors() {
      return handle?.errors === true;
    },
    get measuresViewport() {
      return handle?.measureViewportIntersection !== undefined;
    },
    app,
    artifacts,
    appLog,
    screens: {
      traced,
      push: pushScreen,
      route(sink) {
        screenSink = sink;
      },
    },
    environment,
    downloads,
    throwPending: () => pending.throwFirst(),
    verify: (operation, run) => pending.step(operation, run, true),
    // Present only while the open handle declares storage.
    get captureState() {
      return handle?.storage === undefined ? undefined : captureState;
    },
    get restoreState() {
      return handle?.storage === undefined ? undefined : restoreState;
    },
    async observe(operation, observeOptions) {
      const snapshot = await observeRaw(operation, {
        ...(observeOptions?.pixels === true ? { pixels: true } : {}),
        ...(observeOptions?.pixelFallback === true ? { pixelFallback: true } : {}),
        ...(observeOptions?.comparable === true ? { comparable: true } : {}),
        ...(observeOptions?.fullPage === true ? { fullPage: true } : {}),
        ...(observeOptions?.scale === undefined ? {} : { scale: observeOptions.scale }),
      });
      const tabs = observedTabs(snapshot.screens);
      const minted = `${OBSERVE_REVISION_PREFIX}${revision + 1}`;
      const metadata = {
        root: { ...snapshot.root.ref, revision: minted },
        revision: minted,
        capturedAt: new Date().toISOString(),
        ...(snapshot.withheld === undefined ? {} : { withheld: snapshot.withheld }),
        ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
        ...(tabs === undefined ? {} : { tabs }),
        viewport: snapshot.viewport,
        redaction: {
          secureNodeCount: countSecure(snapshot.root),
          maskedRegionCount: snapshot.maskedRegionCount ?? 0,
        },
      };
      if (snapshot.treeUnavailable === true) {
        if (snapshot.withheld !== undefined) {
          throw new ConfigurationError('POLICY_DENIED', snapshot.withheld);
        }
        if (observeOptions?.pixelFallback !== true || snapshot.pixels === undefined) {
          throw new TestError('UNSUPPORTED_CAPABILITY', 'unavailable semantics require permitted fallback pixels');
        }
        if (Object.keys(snapshot.root).some((key) => key !== 'ref')) {
          throw new EngineError('INVALID_STATE', 'an unavailable semantic tree must contain only the stable root reference', { retryable: false });
        }
        const pixels = screenPixels(snapshot.pixels, snapshot.viewport);
        memory(operation).located.clear();
        revision += 1;
        memory(operation).root = metadata.root;
        return { ...metadata, kind: 'pixels', pixels };
      }
      // Pixels stay only when their masked regions cover every secure node.
      // Pixels or a count the engine answered a pixels request with, short of
      // that proof, are marked instead, so no reader of the observation checks
      // it again. A count with no pixels is the engine withholding them itself,
      // even when the tree it read shows no secure node: a tree read only in
      // part can leave one out. An unavailable tree above has no secure node
      // to count, so its fallback pixels rest on the engine's own proof.
      const captured = observeOptions?.pixels === true && (snapshot.pixels !== undefined || snapshot.maskedRegionCount !== undefined);
      const proven = snapshot.pixels !== undefined && pixelsProvenMasked(metadata.redaction);
      const pixels = proven ? screenPixels(snapshot.pixels, snapshot.viewport) : undefined;
      revision += 1;
      memory(operation).root = metadata.root;
      const observation: Observation = {
        ...metadata,
        kind: 'semantic',
        tree: stampRevision(snapshot.root, minted),
        truncated: snapshot.truncated === true,
        ...(snapshot.keyboardVisible === undefined ? {} : { keyboardVisible: snapshot.keyboardVisible }),
        ...(pixels === undefined ? {} : { pixels }),
        ...(captured && !proven ? { pixelsWithheld: 'MASKING_UNPROVEN' as const } : {}),
      };
      showScreen(observation);
      return observation;
    },
    async locateNodes(expression, operation) {
      // An engine answers `visible` inside scopes, filters, and indices, where
      // only it can; the harness holds a top-level query to the same predicate
      // so a direct query never resolves to a node its own state calls hidden.
      const nodes = await locateRaw(operation, expression);
      const visible = expression.kind === 'query' && expression.query.visible === true;
      locateRevision += 1;
      const locateRev = `${LOCATE_REVISION_PREFIX}${locateRevision}`;
      const stamped: SemanticNode[] = [];
      const { located } = memory(operation);
      for (const node of nodes) {
        if (visible && node.states?.hidden === true) continue;
        // Only observations need a tree. A locator can match a parent and its descendants together.
        const { children: _children, ...match } = node;
        match.ref = { id: node.ref.id, revision: locateRev };
        stamped.push(match);
        located.delete(node.ref.id);
        located.set(node.ref.id, locateRev);
      }
      // Keep every id from this resolution even when a single query exceeds the bound.
      const keep = Math.max(MAX_LOCATED_REFS, stamped.length);
      for (const oldest of located.keys()) {
        if (located.size <= keep) break;
        located.delete(oldest);
      }
      return stamped;
    },
    async viewportIntersection(ref, operation) {
      rejectSupersededLocate(ref, operation);
      return checkIntersection(await viewportIntersectionRaw(operation, ref), engine.name);
    },
    async perform(ref, action, operation) {
      if (!declared.actions.has(action.kind)) unsupported(`the "${action.kind}" action`);
      if ('modifiers' in action && action.modifiers !== undefined && !session.tapModifiers) {
        unsupported(`modifiers on the "${action.kind}" action`);
      }
      if (action.kind === 'press') requireKey(action.key);
      rejectSupersededLocate(ref, operation);
      if (action.kind === 'dragTo') rejectSupersededLocate(action.target, operation);
      await performRaw(operation, ref, action);
    },
    async swipe(swipe, operation) {
      if (!declared.actions.has('swipe')) unsupported('swipe gestures');
      const { root } = memory(operation);
      if (root !== undefined) return performRaw(operation, root, swipe);
      const startedMs = Date.now();
      const observed = (await session.observe(operation)).root;
      await performRaw(leftSince(operation, startedMs), observed, swipe);
    },
    async rootRef(operation) {
      return memory(operation).root ?? (await session.observe(operation)).root;
    },
    async performAt(point, action, operation) {
      if (!declared.pointerActions.has(action.kind)) unsupported(`the "${action.kind}" action at a point`);
      await performAtRaw(operation, point, action);
    },
    windows: {
      get addressable() {
        return handle?.screens !== undefined;
      },
      get opens() {
        return handle?.screens?.open !== undefined;
      },
      list: listWindows,
      focus: (id, operation) => focusScreenRaw(operation, { id }),
      async close(id, operation) {
        await closeScreenRaw(operation, { id });
        memories.delete(id);
      },
      open: async (operation) => checkScreen(await openScreenRaw(operation)),
      get hasUrl() {
        return handle?.screens?.url !== undefined;
      },
      url: guard('screen URL', (h) => h.screens, (screens) => screens.url, { bound: true }),
      async title(operation) {
        if (handle?.screens?.title !== undefined) return screenTitle(operation);
        const listed = await listWindows(operation);
        const { screenId } = operation;
        const id = screenId === undefined ? listed.activeId : screenId === FIRST_SCREEN ? listed.primaryId : screenId;
        const found = listed.screens.find((each) => each.id === id);
        if (found === undefined) throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
        return found.title;
      },
    },
    keyboard: {
      type: (text, typeOptions, operation) => typeRaw(operation, { text, ...(typeOptions.replace ? { replace: true } : {}) }),
      press: (key, operation) => {
        requireKey(key);
        return pressRaw(operation, { key });
      },
      dismiss: guard('keyboard dismissal', (h) => h.keyboard, (keyboard) => keyboard.dismiss),
    },
    async settle(operation, settlement) {
      let flushed: { readonly failure: unknown } | undefined;
      // With a failure already waiting the verdict is that failure, and a handler that hangs would only delay it, so the flush is skipped.
      if (handle?.flush !== undefined && !pending.waiting) {
        try {
          await flushRaw(operation);
        } catch (cause) {
          flushed = { failure: cause };
        }
      }
      // Every download the flush delivered is on disk, or among the failures, before the verdict reads them.
      await downloads.settled();
      // Again here, after callbacks flush: some facts exist once the attempt and its handlers ran, such as a page's user agent or a launched app's versions.
      if (settlement?.refreshFacts !== false) await readFacts(operation.signal);
      // A failure a handler reported comes first: it is what went wrong, and a flush that failed after it never masks it.
      // The ones after it are its cascade, dropped so none fails what runs after the settle (an afterEach).
      const reported = pending.drain();
      if (reported !== undefined) throw reported.error;
      if (unkeptDownloads.length > 0) throw unkeptDownloads.shift();
      if (flushed !== undefined) throw flushed.failure;
    },
    extend(step, screen) {
      const current = requireHandle();
      if (current.extend === undefined) return undefined;
      const extension = checkExtension(current.extend(pendingFirst(step), screen), engine.name);
      return withScreenSteps(extension, pendingFirst);
    },
    // Only this handle ends here, exactly once; the runtime belongs to the
    // runtime's owner. A close while one runs waits for that one.
    close(operation) {
      // Latched before a handle exists too: an open that settles after the close disposes what it opened.
      ended = true;
      closing ??= disposeHandle(operation);
      return closing;
    },
  };

  return {
    session,
    async open(runtime, openOptions) {
      if (ended) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" is already closed`, { retryable: false });
      if (handle !== undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" is already open`, { retryable: false });
      let opened: unknown;
      try {
        opened = await runtime.launch({
          ...(openOptions.overrides === undefined ? {} : { overrides: openOptions.overrides }),
          ...(openOptions.id === undefined ? {} : { id: openOptions.id }),
          ...(traced ? { traced: true } : {}),
          ...(options.onTiming === undefined ? {} : { onTiming: options.onTiming }),
          onEvent: route,
          signal: openOptions.signal,
        });
      } catch (cause) {
        return normalize(cause, `opening a handle on engine ${engine.name}`);
      }
      // Without dispose() the handle could never be closed, so it is refused before anything holds it.
      if (typeof opened !== 'object' || opened === null || typeof (opened as { dispose?: unknown }).dispose !== 'function') {
        throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} launched a handle without dispose()`, { retryable: false });
      }
      const opening = opened as EngineSessionHandle;
      // An open that outlived the session's close: no one will dispose it but this. One that outlived
      // its signal alone is the caller's to close, so a dispose that fails there retires the runtime.
      if (ended) {
        await disposeLate(opening);
        throw new EngineError('INVALID_STATE', `the session on target "${targetName}" closed while its handle was opening`, { retryable: false });
      }
      handle = opening;
      let problem: string | undefined;
      try {
        problem = handleShapeProblem(opening);
      } catch (cause) {
        problem = `could not be read: ${errorMessage(cause)}`;
      }
      if (problem !== undefined) {
        throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} opened a handle that ${problem}`, { retryable: false });
      }
      declared = declaredOf(opening, engine.name);
      await readFacts(openOptions.signal);
      if (ended) {
        throw new EngineError('INVALID_STATE', `the session on target "${targetName}" closed while its handle was opening`, { retryable: false });
      }
    },
  };
}

/** What a handle declared, as the session reads it on every call. */
interface Declared {
  readonly baseUrl: NormalizedBaseUrl | undefined;
  readonly allowPixels: boolean;
  readonly hasObserve: boolean;
  readonly verbs: ReadonlySet<GrammarVerb>;
  readonly actions: ReadonlySet<LocatorActionKind>;
  readonly pointerActions: ReadonlySet<PointerActionKind>;
  /** Whether the handle records video (`artifacts.startVideo` and `stopVideo`). */
  readonly video: boolean;
}

/** What a session declares before its handle opens: nothing. */
const NOTHING_DECLARED: Declared = { baseUrl: undefined, allowPixels: false, hasObserve: false, verbs: new Set(), actions: new Set(), pointerActions: new Set(), video: false };

function declaredOf(handle: EngineSessionHandle, engineName: string): Declared {
  const { baseUrl, allowPixels } = handle;
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.trim() === '')) {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName} opened a handle whose baseUrl is not a non-empty string`, { retryable: false });
  }
  if (allowPixels !== undefined && typeof allowPixels !== 'boolean') {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName} opened a handle whose allowPixels is not a boolean`, { retryable: false });
  }
  let base: NormalizedBaseUrl | undefined;
  if (baseUrl !== undefined) {
    try {
      base = normalizeBaseUrl(baseUrl);
    } catch (cause) {
      throw new ConfigurationError('INVALID_APP_URL', `engine ${engineName} opened a handle with an invalid baseUrl: ${errorMessage(cause)}`, { cause });
    }
  }
  return {
    baseUrl: base,
    allowPixels: allowPixels !== false && (base === undefined || !isFileBase(base)),
    hasObserve: typeof handle.observe === 'function',
    verbs: declaredVerbs(handle),
    actions: new Set(handle.actions?.kinds ?? []),
    pointerActions: new Set(handle.pointerActions?.kinds ?? []),
    video: handle.artifacts?.startVideo !== undefined && handle.artifacts.stopVideo !== undefined,
  };
}

async function inMemory(state: EngineStorageData): Promise<EngineStorageData> {
  const bytes = await state.data.arrayBuffer();
  return { ...state, data: new Blob([bytes], { type: state.data.type }) };
}

async function disposeLate(handle: EngineSessionHandle): Promise<void> {
  const options: EngineDisposeOptions = { signal: AbortSignal.timeout(LATE_HANDLE_DISPOSE_MS), timeoutMs: LATE_HANDLE_DISPOSE_MS };
  await handle.dispose(options).catch(() => undefined);
}

/** How long a handle that opened after its session closed gets to dispose. */
const LATE_HANDLE_DISPOSE_MS = 10_000;
