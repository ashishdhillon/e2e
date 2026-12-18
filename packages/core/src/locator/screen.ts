/** Public Screen and Locator surfaces bound to one attempt. */

import nodePath from 'node:path';
import { describeValue } from '../config/validate.ts';
import { isKeyModifier, KEY_MODIFIERS, SCROLL_EDGES, SCROLL_STEP, type KeyModifier, type ScrollEdge } from '../engine/contract.ts';
import type { LocatorAction, LocatorExpression, Observation, SemanticNode } from '../engine/surface.ts';
import { locatorBrand } from '../internal/brands.ts';
import { isSecret } from '../secrets.ts';
import { asEngineError, MAX_STALE_RELOCATIONS, TestError, withHint } from '../internal/errors.ts';
import { isPercentage, requireFinitePoint } from '../internal/geometry.ts';
import { isCheckable, isValueControl } from '../internal/roles.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp, SWIPE, swipeAction, validateSwipeDuration } from '../internal/swipe.ts';
import { obj } from '../internal/objects.ts';
import { isTextMatch, normalizeText } from '../internal/text.ts';
import type {
  ActionOptions,
  ClickOptions,
  FilePayload,
  LongPressOptions,
  Locator,
  Point,
  PressSequentiallyOptions,
  Role,
  RoleAlias,
  RoleOptions,
  ScreenQueries,
  ScreenScope,
  ScreenCoordinate,
  ScreenPoint,
  ScrollUntilVisibleOptions,
  Secret,
  SelectOption,
  SwipeOptions,
  SwipePathOptions,
  TapOptions,
  TextMatch,
  TextMatchOptions,
} from '../types.ts';
import type { StepRecorder } from '../run/steps.ts';
import { attributeOf, denySecureRead, isNodeVisible, locatorDetails, translateLocatorError, type LocatorEngine } from './engine.ts';
import { createKeyboard } from './keyboard.ts';
import {
  describeExpression,
  filterExpression,
  indexExpression,
  roleQuery,
  testIdQuery,
  textQuery,
} from './expression.ts';
import { abortError, cancelledError, type Deadline, isInputBudgetTimeout, isOperationTimeout, POLL_INTERVAL_MS, pollReads } from '../internal/time.ts';
import { SampleHistory } from '../expect/samples.ts';
import type { ArtifactSink } from '../run/client.ts';

export interface SecretResolver {
  /**
   * Resolves an opaque Secret to its plaintext for a closed input sink, at
   * fill time — a provider-backed credential may compute it fresh per fill.
   */
  resolve(secret: Secret): Promise<string>;
}

export interface ScreenContext {
  readonly appBase?: string | undefined;
  readonly engine: LocatorEngine;
  readonly steps: StepRecorder;
  readonly secrets: SecretResolver;
  /** Where `locator.screenshot()` keeps its file, and how it joins the report. */
  readonly artifacts: ArtifactSink;
  /** Base directory for resolving relative file paths, e.g. uploads. */
  readonly projectRoot?: string;
  /** Renders an observation as `screen.tree()` returns it: redacted, one node per line. */
  readonly renderTree: (observation: Observation) => string;
}

/** Internal accessor used by expect() to reach a locator's expression/engine. */
export interface LocatorInternals {
  readonly expression: LocatorExpression;
  readonly context: ScreenContext;
}

/**
 * Internals hang off the locator object itself under a global symbol so that
 * an expect() imported in an isolated test-module realm can still reach them.
 */
const internalsSlot = realmSlot<LocatorInternals>('e2e.locatorInternals.v1');

/** What `expect(screen)` reads off a screen object: its context, and whether it is scoped to part of the screen (a frame). */
interface ScreenInternals {
  readonly context: ScreenContext;
  readonly scoped: boolean;
  /** The locator's own expression, when the screen is a locator: what an expression built on it runs within. */
  readonly scope: LocatorExpression | undefined;
  /** Passes a query expression through the screen's wrap, as each of its own queries is. */
  readonly build: (expression: LocatorExpression) => LocatorExpression;
}

/** A screen's internals, for `expect(screen)`, under the same kind of slot as a locator's. */
const screenSlot = realmSlot<ScreenInternals>('e2e.screenInternals.v1');

/** The internals behind a screen object; undefined for anything else. */
export function screenInternals(screen: unknown): ScreenInternals | undefined {
  return screenSlot.get(screen);
}

export function locatorInternals(locator: unknown): LocatorInternals | undefined {
  if (typeof locator !== 'object' || locator === null) return undefined;
  if ((locator as Record<PropertyKey, unknown>)[locatorBrand] !== true) return undefined;
  return internalsSlot.get(locator);
}

/** Creates the queries and input of one screen, as a plain object that core composes the whole screen from. */
export function createScreen(context: ScreenContext): ScreenScope {
  const input = new ScreenInput(context);
  const screen: ScreenScope = {
    ...boundQueries(new QueriesImpl(context, undefined, undefined)),
    tapAt: input.tapAt.bind(input),
    doubleTapAt: input.doubleTapAt.bind(input),
    swipe: input.swipe.bind(input),
    scrollUntilVisible: input.scrollUntilVisible.bind(input),
    scrollTo: input.scrollTo.bind(input),
    tree: input.tree.bind(input),
    debug: input.debug.bind(input),
    pause: input.pause.bind(input),
    // Read on each access: whether it has `dismiss` is the handle's, which may open after the screen is made.
    get keyboard() {
      return createKeyboard(context);
    },
  };
  screenSlot.set(screen, screenInternalsOf(context, undefined, undefined));
  return screen;
}

/** Creates a public locator from a raw expression (a contributed fixture's platform selector). */
export function createLocator(context: ScreenContext, expression: LocatorExpression): Locator {
  return new LocatorImpl(context, expression);
}

/**
 * Creates the queries of a part of the screen, each wrapped by `wrap` - a
 * contributed fixture scoping queries into a nested document, for example.
 * Queries only: pointer input, scrolling, the tree, a pause, and the keyboard
 * act on the whole screen, so they stay on the screen. A plain object, its
 * members and internals its own properties, so composing over it keeps them.
 */
export function createScopedScreen(context: ScreenContext, wrap: (expression: LocatorExpression) => LocatorExpression): ScreenQueries {
  const queries = boundQueries(new QueriesImpl(context, undefined, wrap));
  screenSlot.set(queries, screenInternalsOf(context, undefined, wrap));
  return queries;
}

/** The queries of `impl` as own properties of a plain object. */
function boundQueries(impl: QueriesImpl): ScreenQueries {
  return {
    getByRole: impl.getByRole.bind(impl),
    getByLabel: impl.getByLabel.bind(impl),
    getByPlaceholder: impl.getByPlaceholder.bind(impl),
    getByText: impl.getByText.bind(impl),
    getByDisplayValue: impl.getByDisplayValue.bind(impl),
    getByTestId: impl.getByTestId.bind(impl),
  };
}

/** What `expect(screen)` and `customLocator` read off a screen or a locator scoped by `scope` and wrapped by `wrap`. */
function screenInternalsOf(context: ScreenContext, scope: LocatorExpression | undefined, wrap: ((expression: LocatorExpression) => LocatorExpression) | undefined): ScreenInternals {
  return { context, scoped: wrap !== undefined, scope, build: (expression) => (wrap === undefined ? expression : wrap(expression)) };
}

/** The keys of `TextMatchOptions`, what every text-family query takes. */
const TEXT_OPTION_KEYS = ['exact', 'visible'] as const;

/** The keys of `RoleOptions` beside the accessible name: the text-match keys and the states. */
const ROLE_FILTER_KEYS = [...TEXT_OPTION_KEYS, 'checked', 'disabled', 'selected', 'expanded', 'pressed', 'level'] as const;

/** The keys of `RoleOptions`: the accessible name and the filters. */
const ROLE_OPTION_KEYS = ['name', ...ROLE_FILTER_KEYS] as const;

/** The states `locator.waitFor` waits for, Playwright's four. */
const WAIT_FOR_STATES: readonly string[] = ['attached', 'detached', 'visible', 'hidden'];

/** The states absence satisfies: a frame missing from the document reads as zero matches for them. */
const ABSENCE_STATES: ReadonlySet<string> = new Set(['detached', 'hidden']);

type WaitForState = NonNullable<NonNullable<Parameters<Locator['waitFor']>[0]>['state']>;
/** The actions a tap, click, double tap, or secondary tap sends. */
type TapAction = Extract<LocatorAction, { kind: 'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap' }>;

/**
 * Whether the one match, or its absence, is in `state`: `attached` is any
 * match, `detached` none, `visible` a match that is not hidden, and `hidden`
 * a hidden match or none.
 */
function inWaitForState(node: SemanticNode | null, state: WaitForState): boolean {
  switch (state) {
    case 'attached':
      return node !== null;
    case 'detached':
      return node === null;
    case 'visible':
      return isNodeVisible(node);
    case 'hidden':
      return !isNodeVisible(node);
  }
}

/** The queries a screen, a frame scope, and a locator share, and nothing else. */
class QueriesImpl implements ScreenQueries {
  constructor(
    protected readonly context: ScreenContext,
    /** The locator's own expression, when the queries are a locator's. */
    private readonly scope: LocatorExpression | undefined,
    /** When set, every query expression is passed through it before use. */
    private readonly wrap: ((expression: LocatorExpression) => LocatorExpression) | undefined,
  ) {}

  private build(expression: LocatorExpression): LocatorExpression {
    return this.wrap === undefined ? expression : this.wrap(expression);
  }

  getByRole(role: Role | RoleAlias, nameOrOptions?: TextMatch | RoleOptions, maybeOptions?: Omit<RoleOptions, 'name'>): Locator {
    const named = isTextMatch(nameOrOptions);
    if (!named && maybeOptions !== undefined) {
      throw new TestError('INVALID_LOCATOR', 'getByRole takes options as its third argument only after a name: getByRole(role, name, options)');
    }
    const options = named ? maybeOptions : nameOrOptions;
    rejectUnknownOptions('getByRole', options, named ? ROLE_FILTER_KEYS : ROLE_OPTION_KEYS, 'INVALID_LOCATOR');
    const query = named ? { ...options, name: nameOrOptions } : options;
    return new LocatorImpl(this.context, this.build(roleQuery(role, query, this.scope)));
  }

  getByLabel(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByLabel', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(textQuery('label', text, options, this.scope)));
  }

  getByPlaceholder(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByPlaceholder', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(
      this.context,
      this.build(textQuery('placeholder', text, options, this.scope)),
    );
  }

  getByText(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByText', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(textQuery('text', text, options, this.scope)));
  }

  getByDisplayValue(value: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByDisplayValue', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(
      this.context,
      this.build(textQuery('displayValue', value, options, this.scope)),
    );
  }

  getByTestId(id: TextMatch, options?: { visible?: boolean }): Locator {
    rejectUnknownOptions('getByTestId', options, ['visible'], 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(testIdQuery(id, options, this.scope)));
  }
}

/** What acts on or reads the whole screen: only `createScreen` puts these on an object. */
class ScreenInput {
  constructor(private readonly context: ScreenContext) {}

  async tapAt(point: ScreenPoint, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('tapAt', options, ['timeout']);
    const at = requireScreenPoint(point, 'tapAt');
    await this.context.steps.run('screen', 'screen.tapAt', describePoint(at), () =>
      this.context.engine.performAt(at, { kind: 'tap' }, options?.timeout),
    );
  }

  async doubleTapAt(point: ScreenPoint, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('doubleTapAt', options, ['timeout']);
    const at = requireScreenPoint(point, 'doubleTapAt');
    await this.context.steps.run('screen', 'screen.doubleTapAt', describePoint(at), () =>
      this.context.engine.performAt(at, { kind: 'doubleTap' }, options?.timeout),
    );
  }

  async swipe(options: SwipeOptions | SwipePathOptions): Promise<void> {
    if (isSwipePath(options)) {
      rejectUnknownOptions('swipe', options, ['from', 'to', 'duration']);
      const from = requireScreenPoint(options.from, 'swipe from');
      const to = requireScreenPoint(options.to, 'swipe to');
      const durationMs = validateSwipeDuration('swipe', options.duration);
      await this.context.steps.run(
        'screen',
        'screen.swipe',
        `${describePoint(from)} → ${describePoint(to)}`,
        () =>
          this.context.engine.performAt(
            from,
            obj({
              kind: 'swipeTo' as const,
              target: to,
              durationMs,
            }),
          ),
      );
      return;
    }
    rejectUnknownOptions('swipe', options, ['direction', 'distance', 'duration']);
    const action = swipeAction('swipe', options.direction, options, SWIPE);
    await this.context.steps.run('screen', 'screen.swipe', options.direction, async () => {
      const { engine } = this.context;
      await engine.session.swipe(action, engine.operation());
    });
  }

  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void> {
    return scrollUntilVisible(this.context, undefined, target, options);
  }

  async scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('scrollTo', options, ['timeout']);
    requireScrollEdge(edge);
    await this.context.steps.run('screen', 'screen.scrollTo', edge, () =>
      this.context.engine.scrollTo(undefined, edge, options?.timeout),
    );
  }

  tree(options?: ActionOptions): Promise<string> {
    return this.readTree('screen.tree', options);
  }

  async debug(options?: ActionOptions): Promise<void> {
    console.log(await this.readTree('screen.debug', options));
  }

  async pause(): Promise<void> {
    await this.context.steps.pause();
  }

  /** One observation of the whole screen, rendered. */
  private async readTree(api: string, options: ActionOptions | undefined): Promise<string> {
    rejectUnknownOptions(api, options, ['timeout']);
    return await this.context.steps.run('screen', api, 'whole screen', async () => {
      const { engine } = this.context;
      return this.context.renderTree(await engine.session.observe(engine.operationWithin(engine.deadline(options?.timeout))));
    });
  }
}

/**
 * Swipes until `target` is visible or the deadline expires, scrolling the
 * container under the screen's center when `scope` is undefined, else the node
 * `scope` resolves to. Rejects targets from another engine session up front.
 */
async function scrollUntilVisible(context: ScreenContext, scope: LocatorExpression | undefined, target: Locator, options: ScrollUntilVisibleOptions | undefined): Promise<void> {
  const internals = ownedLocator(context, target, 'scrollUntilVisible');
  rejectUnknownOptions('scrollUntilVisible', options, ['direction', 'distance', 'duration', 'timeout']);
  const step = swipeAction('scrollUntilVisible', options?.direction === undefined ? 'down' : options.direction, options, SCROLL_STEP);
  const { engine } = context;
  // On `screen`, scroll the container under the screen's center. On a locator,
  // scroll that node directly so a container pages without hovering it first.
  // Bound every swipe by the search deadline rather than the action timeout.
  const swipeStep = (deadline: Deadline, continuation: boolean) =>
    scope === undefined
      ? engine.session.swipe(continuation ? { ...step, continuation: true } : step, engine.operationWithin(deadline))
      : engine.performUntil(scope, step, deadline);
  const label = describeExpression(internals.expression);
  await context.steps.run('screen', 'screen.scrollUntilVisible', label, async () => {
    const deadline = engine.deadline(options?.timeout ?? 30_000);
    const notVisible = (cause?: unknown) =>
      new TestError('LOCATOR_NOT_FOUND', `target did not become visible while scrolling: ${label}`, {
        details: locatorDetails(internals.expression, deadline.elapsed()),
        ...(cause === undefined ? {} : { cause }),
      });
    const reads = engine.reads(deadline);
    let sampled = false;
    let swiped = false;
    let stale = 0;
    // When scrollIntoView gives up, run one more read to confirm the node is
    // still visible. Give that read a fresh window even if the deadline
    // expired during scrollIntoView.
    let gaveUp: { readonly cause: unknown } | undefined;
    for (;;) {
      const window = gaveUp === undefined ? reads : reads.confirming(POLL_INTERVAL_MS);
      let node: SemanticNode | null;
      try {
        ({ node } = await engine.tryRead(internals.expression, window));
        sampled = true;
      } catch (cause) {
        // If a confirmation read times out before the search deadline, the
        // read itself hung, so surface its timeout instead of notVisible.
        if (sampled && (window.cutOff(cause) || (gaveUp !== undefined && deadline.expired() && isOperationTimeout(cause)))) throw notVisible(gaveUp?.cause ?? cause);
        throw cause;
      }
      if (isNodeVisible(node)) {
        // Bring the node into view even on the first read, since a visible row
        // can still be clipped at a container edge or below the fold. Act on
        // the ref we just read so a device skips an extra capture, skip if the
        // deadline is already spent, and cap the scroll so a moving node can't
        // consume the whole search timeout.
        if (engine.supports('scrollIntoView') && !deadline.expired() && gaveUp === undefined) {
          try {
            await engine.session.perform(node.ref, { kind: 'scrollIntoView' }, engine.readOperation(Math.min(deadline.remaining(), SCROLL_INTO_VIEW_LIMIT_MS)));
          } catch (cause) {
            if (engine.signal.aborted) throw abortError(engine.signal, () => cancelledError(cause));
            // If the node left the screen before scrollIntoView ran, re-read
            // to confirm it is still visible.
            const engineError = asEngineError(cause);
            if (engineError?.code === 'NODE_STALE' && engineError.retryable) {
              if (deadline.expired() || stale >= MAX_STALE_RELOCATIONS) throw notVisible(cause);
              stale += 1;
              continue;
            }
            // Don't fail the search if scrollIntoView times out or the engine
            // rejects a moving node. Re-read once more because the node may
            // have left the screen since the last read.
            if (!scrollIntoViewGaveUp(cause)) throw translateLocatorError(cause, internals.expression);
            gaveUp = { cause };
            continue;
          }
        }
        return;
      }
      if (deadline.expired()) throw notVisible(gaveUp?.cause);
      gaveUp = undefined;
      try {
        await swipeStep(deadline, swiped);
        swiped = true;
      } catch (cause) {
        // A swipe cut by the scroll's deadline is the scroll timing out. The
        // engine's timer can wake a millisecond before this clock reads the
        // deadline, so a swipe that ran out of its budget within a poll
        // interval of the deadline is the deadline too, whichever timer fired first.
        // Treat an early refusal for insufficient remaining time, such as a
        // device swipe that can't fit its drags, as the search timing out.
        if (deadline.expired() || (isOperationTimeout(cause) && deadline.remaining() < POLL_INTERVAL_MS) || isInputBudgetTimeout(cause)) {
          throw notVisible(cause);
        }
        throw cause;
      }
    }
  });
}

/**
 * The internals of `candidate` when it is an e2e locator made by a screen over
 * the same engine session as `context`; `INVALID_LOCATOR` naming `api` for
 * anything else, since a locator from another target or attempt would resolve
 * through the wrong engine. The session decides, not the screen: `e2e mcp`'s
 * `run_code` gives its `screen` its own timeouts over the attempt's session,
 * beside the attempt's own `browser`.
 */
export function ownedLocator(context: ScreenContext, candidate: unknown, api: string): LocatorInternals {
  const internals = locatorInternals(candidate);
  if (internals === undefined) {
    throw new TestError('INVALID_LOCATOR', `${api} requires an e2e locator`);
  }
  // A locator on the active screen without a fixed screen ID goes with any screen of the session.
  const [given, own] = [internals.context.engine.screen, context.engine.screen];
  if (internals.context.engine.session !== context.engine.session || (given !== undefined && own !== undefined && given !== own)) {
    throw new TestError(
      'INVALID_LOCATOR',
      `${api} requires a locator made by this screen; the one given belongs to another screen, another target, or another engine session`,
    );
  }
  return internals;
}

/**
 * `candidate`'s expression, checked as `ownedLocator` checks it, with the
 * context a locator built from it and `context`'s own resolves on: `context`
 * itself, or `context` on `candidate`'s screen when only `candidate` names
 * one. A locator that names no screen goes with any, so the combination reads
 * where its pinned part reads, as `pinned.locator(selector)` would, and never
 * applies that part's expression to the active screen instead.
 */
export function joinedLocator(context: ScreenContext, candidate: unknown, api: string): LocatorInternals {
  const { expression, context: given } = ownedLocator(context, candidate, api);
  const screen = given.engine.screen;
  if (screen === undefined || context.engine.screen !== undefined) return { expression, context };
  return { expression, context: { ...context, engine: context.engine.onScreen(screen) } };
}

class LocatorImpl extends QueriesImpl implements Locator {
  readonly [locatorBrand] = true;

  constructor(
    context: ScreenContext,
    private readonly expression: LocatorExpression,
  ) {
    super(context, expression, undefined);
    screenSlot.set(this, screenInternalsOf(context, expression, undefined));
    internalsSlot.set(this, { expression, context });
  }

  private get label(): string {
    return describeExpression(this.expression);
  }

  private action(api: string, body: () => Promise<void>): Promise<void> {
    return this.context.steps.run('locator', api, this.label, body);
  }

  /**
   * One action on the node for a verb that takes only a timeout. Any other
   * option key (Playwright's `trial`, `force`, `noWaitAfter`) throws before
   * the step starts, so nothing is resolved or dispatched.
   */
  private perform(
    verb: string,
    action: LocatorAction | ((deadline: Deadline) => Promise<LocatorAction>),
    options: ActionOptions | undefined,
  ): Promise<void> {
    rejectUnknownOptions(verb, options, ['timeout']);
    return this.action(`locator.${verb}`, () =>
      this.context.engine.perform(this.expression, action, options?.timeout),
    );
  }

  tap(options?: TapOptions): Promise<void> {
    return this.tapWith('tap', options);
  }

  click(options?: TapOptions): Promise<void> {
    return this.tapWith('click', options);
  }

  /**
   * `count` taps of the node: the platform's own, or, with a position, the
   * pointer dispatched at that offset of the node's box. Two taps are the
   * `doubleTap` kind, so `tap({ count: 2 })` is `doubleTap()` on every
   * engine; three or more are `multiTap`.
   */
  private tapWith(api: 'tap' | 'click', options: TapOptions | undefined): Promise<void> {
    rejectUnknownOptions(api, options, ['timeout', 'position', 'modifiers', 'count']);
    const modifiers = requireModifiers(options?.modifiers, api);
    const count = requireTapCount(options?.count, api);
    const pointer: { readonly pointer?: 'mouse' } = api === 'click' ? { pointer: 'mouse' } : {};
    if (options?.position === undefined) {
      if (count === 1) return this.dispatchTap(api, { kind: 'tap', ...pointer, ...modifiers }, options?.timeout);
      if (count === 2) return this.dispatchTap(api, { kind: 'doubleTap', ...pointer, ...modifiers }, options?.timeout, count);
      return this.dispatchTap(api, { kind: 'multiTap', count, ...pointer, ...modifiers }, options?.timeout, count);
    }
    if (count !== 1) {
      throw new TestError('INVALID_ARGUMENT', `${api}() does not take count with a position yet; drop one of them`);
    }
    if (modifiers.modifiers !== undefined) {
      throw new TestError('INVALID_ARGUMENT', `${api}() does not take modifiers with a position yet; drop one of them`);
    }
    const position = requirePoint(options.position, `${api} position`);
    return this.context.steps.run(
      'locator',
      `locator.${api}`,
      `${this.label} at ${describePoint(position)}`,
      () => this.context.engine.performWithin(this.expression, position, { kind: 'tap', ...pointer }, options.timeout),
    );
  }

  doubleTap(options?: ClickOptions): Promise<void> {
    return this.clickWith('doubleTap', 'doubleTap', options);
  }

  dblclick(options?: ClickOptions): Promise<void> {
    return this.clickWith('dblclick', 'doubleTap', options);
  }

  secondaryTap(options?: ClickOptions): Promise<void> {
    return this.clickWith('secondaryTap', 'secondaryTap', options);
  }

  /** A double or secondary tap, with the keys `modifiers` holds for it. */
  private clickWith(
    api: 'doubleTap' | 'dblclick' | 'secondaryTap',
    kind: 'doubleTap' | 'secondaryTap',
    options: ClickOptions | undefined,
  ): Promise<void> {
    rejectUnknownOptions(api, options, ['timeout', 'modifiers']);
    const modifiers = requireModifiers(options?.modifiers, api);
    const pointer: { readonly pointer?: 'mouse' } = api === 'dblclick' ? { pointer: 'mouse' } : {};
    const action: TapAction = kind === 'doubleTap' ? { kind, ...pointer, ...modifiers } : { kind, ...modifiers };
    return this.dispatchTap(api, action, options?.timeout);
  }

  /**
   * One tap-family action as a step labelled after the node, then the
   * `count` the caller asked for when it names one, then the keys held.
   */
  private dispatchTap(api: string, action: TapAction, timeout: number | undefined, count?: number): Promise<void> {
    const times = count === undefined ? '' : ` ${count} times`;
    const held = action.modifiers === undefined ? '' : ` with ${action.modifiers.join('+')}`;
    return this.context.steps.run('locator', `locator.${api}`, `${this.label}${times}${held}`, () =>
      this.context.engine.perform(this.expression, action, timeout),
    );
  }

  longPress(options?: LongPressOptions): Promise<void> {
    rejectUnknownOptions('longPress', options, ['timeout', 'duration']);
    const durationMs = validateLongPress(options?.duration);
    return this.action('locator.longPress', () =>
      this.context.engine.perform(this.expression, obj({ kind: 'longPress' as const, durationMs }), options?.timeout),
    );
  }

  fill(value: string | Secret, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('fill', options, ['timeout']);
    const sensitive = isSecret(value);
    // Resolved inside the recorded step, so a failing provider fails the fill.
    return this.action('locator.fill', async () =>
      this.context.engine.perform(
        this.expression,
        {
          kind: 'fill',
          value: sensitive ? await this.context.secrets.resolve(value) : value,
          sensitive,
        },
        options?.timeout,
      ),
    );
  }

  pressSequentially(text: string, options?: PressSequentiallyOptions): Promise<void> {
    if (isSecret(text)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        'pressSequentially takes a plain string; a Secret goes through fill, which never types it as keystrokes',
      );
    }
    if (typeof text !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'pressSequentially requires a string');
    }
    rejectUnknownOptions('pressSequentially', options, ['timeout', 'delay']);
    const delay = validateDelay(options?.delay);
    const chunks = text.length === 0 ? [] : delay === undefined ? [text] : [...text];
    return this.action('locator.pressSequentially', () =>
      this.context.engine.pressSequentially(this.expression, chunks, delay ?? 0, options?.timeout),
    );
  }

  clear(options?: ActionOptions): Promise<void> {
    return this.perform('clear', { kind: 'clear' }, options);
  }

  press(key: string, options?: ActionOptions): Promise<void> {
    return this.perform('press', { kind: 'press', key }, options);
  }

  check(options?: ActionOptions): Promise<void> {
    return this.perform('check', { kind: 'check' }, options);
  }

  uncheck(options?: ActionOptions): Promise<void> {
    return this.perform('uncheck', { kind: 'uncheck' }, options);
  }

  async selectOption(value: SelectOption, options?: ActionOptions): Promise<void> {
    requireSelectOption(value);
    await this.perform('selectOption', { kind: 'selectOption', value }, options);
  }

  focus(options?: ActionOptions): Promise<void> {
    return this.perform('focus', { kind: 'focus' }, options);
  }

  /** Removes focus from the matched node. */
  blur(options?: ActionOptions): Promise<void> {
    return this.perform('blur', { kind: 'blur' }, options);
  }

  hover(options?: ActionOptions): Promise<void> {
    return this.perform('hover', { kind: 'hover' }, options);
  }

  setInputFiles(files: string | readonly string[] | FilePayload | readonly FilePayload[], options?: ActionOptions): Promise<void> {
    const list: readonly unknown[] = Array.isArray(files) ? [...files] : [files];
    if (list.some((entry) => typeof entry === 'string') && list.some(isPlainObject)) {
      throw new TestError('INVALID_ARGUMENT', 'File paths cannot be mixed with buffers');
    }
    if (list.length === 0 && !this.context.engine.supports('setInputFiles') &&
        this.context.engine.supports('setInputFilePayloads')) {
      return this.perform('setInputFiles', { kind: 'setInputFilePayloads', files: [] }, options);
    }
    if (list.length === 0 || typeof list[0] === 'string') {
      const base = this.context.projectRoot;
      const paths = list.map((entry) => {
        if (typeof entry !== 'string' || entry.trim() === '') {
          throw new TestError('INVALID_ARGUMENT', 'setInputFiles paths must be non-empty strings');
        }
        return base === undefined ? entry : nodePath.resolve(base, entry);
      });
      return this.perform('setInputFiles', { kind: 'setInputFiles', paths }, options);
    }
    const payloads = list.map((entry) => {
      if (!isPlainObject(entry) || typeof entry['name'] !== 'string' || entry['name'].trim() === '' ||
          typeof entry['mimeType'] !== 'string' || !Buffer.isBuffer(entry['buffer'])) {
        throw new TestError('INVALID_ARGUMENT', 'setInputFiles payloads require a non-empty name, a mimeType string, and a Buffer');
      }
      rejectUnknownOptions('setInputFiles payload', entry, ['name', 'mimeType', 'buffer']);
      return { name: entry['name'], mimeType: entry['mimeType'], buffer: entry['buffer'] };
    });
    if (payloads.reduce((size, file) => size + file.buffer.byteLength, 0) >= 50 * 1024 * 1024) {
      throw new TestError('INVALID_ARGUMENT', 'Cannot set buffer larger than 50Mb, please write it to a file and pass its path instead.');
    }
    const snapshots = payloads.map((file) => ({ ...file, buffer: new Uint8Array(file.buffer) }));
    return this.perform('setInputFiles', { kind: 'setInputFilePayloads', files: snapshots }, options);
  }

  dragTo(target: Locator, options?: ActionOptions): Promise<void> {
    const internals = ownedLocator(this.context, target, 'dragTo');
    // The drop target resolves inside the retry, so a superseded target ref
    // is re-resolved along with the source instead of looping until timeout.
    return this.perform(
      'dragTo',
      async (deadline) => ({
        kind: 'dragTo',
        target: await this.context.engine.resolveExactlyOne(internals.expression, deadline),
      }),
      options,
    );
  }

  scrollIntoView(options?: ActionOptions): Promise<void> {
    return this.perform('scrollIntoView', { kind: 'scrollIntoView' }, options);
  }

  /** Swipes this node, not the viewport, so a scroll container pages without the pointer hovering it first. */
  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void> {
    return scrollUntilVisible(this.context, this.expression, target, options);
  }

  scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('scrollTo', options, ['timeout']);
    requireScrollEdge(edge);
    return this.context.steps.run('locator', 'locator.scrollTo', `${this.label} → ${edge}`, () =>
      this.context.engine.scrollTo(this.expression, edge, options?.timeout),
    );
  }

  swipe(options: SwipeOptions & ActionOptions): Promise<void> {
    rejectUnknownOptions('swipe', options, ['direction', 'distance', 'duration', 'timeout']);
    const action = swipeAction('swipe', options.direction, options, SWIPE);
    return this.action('locator.swipe', () => this.context.engine.perform(this.expression, action, options.timeout));
  }

  async textContent(): Promise<string | null> {
    const node = await this.readGuarded();
    if (node.text === undefined) return null;
    return normalizeText(node.text);
  }

  async inputValue(): Promise<string> {
    const node = await this.readGuarded();
    if (node.value !== undefined) return node.value;
    if (isValueControl(node)) return '';
    throw new TestError('ACTION_FAILED', `Node is not an <input>, <textarea> or <select> element: ${this.label}`);
  }

  async getAttribute(name: string): Promise<string | null> {
    const node = await this.readGuarded();
    return attributeOf(node, name);
  }

  async isVisible(): Promise<boolean> {
    return isNodeVisible(await this.context.engine.readNow(this.expression));
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async isEnabled(): Promise<boolean> {
    const node = await this.readGuarded(false);
    return node.states?.disabled !== true;
  }

  async isDisabled(): Promise<boolean> {
    return !(await this.isEnabled());
  }

  async isChecked(): Promise<boolean> {
    const node = await this.readGuarded(false);
    if (!isCheckable(node)) throw new TestError('ACTION_FAILED', `Not a checkbox or radio button: ${this.label}`);
    return node.states?.checked === true;
  }

  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const node = await this.readGuarded(false);
    return node.rect ?? null;
  }

  screenshot(label?: string): Promise<string> {
    if (label !== undefined && typeof label !== 'string') {
      throw new TestError('INVALID_ARGUMENT', `locator.screenshot() takes a label for the file's name, got ${describeValue(label)}; the file is saved with the attempt's artifacts and its path is returned`);
    }
    const { artifacts, engine, steps } = this.context;
    return steps.run('locator', 'locator.screenshot', label === undefined ? this.label : `${this.label} → ${label}`, async () => {
      const { captureMatch } = await import('./element-screenshot.ts');
      const relative = await captureMatch(engine, artifacts.dir, this.expression, label);
      steps.attachArtifact(artifacts.register('screenshot', relative));
      return nodePath.join(artifacts.dir, relative);
    });
  }

  async count(): Promise<number> {
    return (await this.context.engine.readAllNow(this.expression)).length;
  }

  async all(): Promise<Locator[]> {
    const count = await this.count();
    return Array.from({ length: count }, (_, index) => this.nth(index));
  }

  async allTextContents(): Promise<string[]> {
    const nodes = await this.context.engine.readAllNow(this.expression);
    denySecureRead(nodes, this.label);
    return nodes.map((node) => normalizeText(node.text ?? ''));
  }

  async waitFor(options?: { state?: WaitForState; timeout?: number }): Promise<void> {
    rejectUnknownOptions('waitFor', options, ['state', 'timeout']);
    const state = options?.state === undefined ? 'visible' : options.state;
    if (!WAIT_FOR_STATES.includes(state)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `waitFor state must be one of ${WAIT_FOR_STATES.join(', ')}, got ${JSON.stringify(state)}`,
      );
    }
    await this.context.steps.run('locator', 'locator.waitFor', `${this.label} → ${state}`, async () => {
      const { engine } = this.context;
      const deadline = engine.deadline(options?.timeout);
      const samples = new SampleHistory('waitFor', (text) => engine.redact(text));
      let absent = false;
      await samples.record(engine, () =>
        pollReads({
          deadline,
          reads: engine.reads(deadline),
          signal: engine.signal,
          negated: false,
          evaluate: async (reads) => {
            const { node } = await engine.tryRead(this.expression, reads, ABSENCE_STATES.has(state) ? 'empty' : 'wait');
            absent = node === null;
            samples.add(node === null ? 'absent' : isNodeVisible(node) ? 'visible' : 'hidden');
            return inWaitForState(node, state);
          },
          onTimeout: async (cause) =>
            new TestError('LOCATOR_NOT_FOUND', withHint(`locator did not become ${state}: ${this.label}`, absent ? await engine.missHint() : ''), {
              details: locatorDetails(this.expression, deadline.elapsed()),
              ...(cause === undefined ? {} : { cause }),
            }),
        }),
      );
    }, { verifies: true });
  }

  filter(options: { hasText?: TextMatch; hasNotText?: TextMatch; has?: Locator; hasNot?: Locator }): Locator {
    rejectUnknownOptions('filter', options, ['hasText', 'hasNotText', 'has', 'hasNot'], 'INVALID_LOCATOR');
    const { hasText, hasNotText, has, hasNot } = options ?? {};
    const hasPart = has === undefined ? undefined : joinedLocator(this.context, has, 'filter({ has })');
    const hasNotPart =
      hasNot === undefined ? undefined : joinedLocator(hasPart?.context ?? this.context, hasNot, 'filter({ hasNot })');
    return new LocatorImpl(
      hasNotPart?.context ?? hasPart?.context ?? this.context,
      filterExpression(this.expression, {
        ...(hasText !== undefined ? { hasText } : {}),
        ...(hasNotText !== undefined ? { hasNotText } : {}),
        ...(hasPart !== undefined ? { has: hasPart.expression } : {}),
        ...(hasNotPart !== undefined ? { hasNot: hasNotPart.expression } : {}),
      }),
    );
  }

  or(other: Locator): Locator {
    const right = joinedLocator(this.context, other, 'or');
    return new LocatorImpl(right.context, { kind: 'union', left: this.expression, right: right.expression });
  }

  first(): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, 'first'));
  }

  last(): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, 'last'));
  }

  nth(index: number): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, index));
  }

  private async readGuarded(guardSecure = true): Promise<SemanticNode> {
    const node = await this.context.engine.read(this.expression);
    if (guardSecure) denySecureRead([node], this.label);
    return node;
  }
}

/** Refuses anything but one of the four scroll edges before a step starts. */
function requireScrollEdge(edge: unknown): asserts edge is ScrollEdge {
  if (!(SCROLL_EDGES as readonly unknown[]).includes(edge)) {
    throw new TestError('INVALID_ARGUMENT', `scrollTo takes an edge: ${SCROLL_EDGES.map((name) => `'${name}'`).join(', ')}; got ${describeValue(edge)}`);
  }
}

/** Whether swipe options name a path (`from`, `to`) rather than a direction. */
function isSwipePath(options: SwipeOptions | SwipePathOptions): options is SwipePathOptions {
  return typeof options === 'object' && options !== null && ('from' in options || 'to' in options);
}

/** Validates a point a test names: finite, and never off the plane. */
function requirePoint(point: Point | undefined, what: string): Point {
  const at = requireFinitePoint(point, what);
  if (at.x < 0 || at.y < 0) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of non-negative numbers`);
  }
  return at;
}

/** Validates a viewport point a test names: non-negative pixels or `'0%'` through `'100%'` per coordinate. */
function requireScreenPoint(point: ScreenPoint | undefined, what: string): ScreenPoint {
  const { x, y } = (point ?? {}) as { readonly x?: unknown; readonly y?: unknown };
  return { x: requireCoordinate(x, what), y: requireCoordinate(y, what) };
}

/** One coordinate of `requireScreenPoint`. */
function requireCoordinate(value: unknown, what: string): ScreenCoordinate {
  if (isPercentage(value)) return value;
  if (typeof value === 'string') {
    throw new TestError('INVALID_ARGUMENT', `${what} takes a percentage from '0%' through '100%', got ${JSON.stringify(value)}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of finite numbers or percentages`);
  }
  if (value < 0) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of non-negative numbers`);
  }
  return value;
}

/**
 * Refuses a `selectOption` value that is not one option: a label string or an
 * object with exactly one of `label`, `value`, or a nonnegative integer
 * `index`. An engine maps the value field by field, so an array or a
 * mixed object would select an option the test did not name.
 */
function requireSelectOption(value: unknown): void {
  if (Array.isArray(value)) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'selectOption takes one option per call; an array of options is not supported',
    );
  }
  if (typeof value === 'string') return;
  if (isPlainObject(value) && Object.getOwnPropertyNames(value).length === 1) {
    const { label, value: attribute, index } = value;
    if (typeof label === 'string' || typeof attribute === 'string') return;
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0) return;
  }
  throw new TestError(
    'INVALID_ARGUMENT',
    'selectOption takes a label string or exactly one of { label }, { value }, { index } with a nonnegative integer index',
  );
}

/** A point as the report shows it. */
function describePoint(point: ScreenPoint): string {
  return `(${point.x}, ${point.y})`;
}

/** Validates the pause between typed characters: a finite, non-negative number of milliseconds. */
function validateDelay(delay: number | undefined): number | undefined {
  if (delay === undefined) return undefined;
  if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) {
    throw new TestError('INVALID_ARGUMENT', 'pressSequentially delay must be a non-negative number of milliseconds');
  }
  return delay;
}

/** Validates the shared long-press duration bound; none named leaves the hold to the engine's default. */
function validateLongPress(durationMs: number | undefined): number | undefined {
  if (durationMs === undefined) return undefined;
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `longPress duration must be an integer from 100 through 10000, got ${String(durationMs)}`,
    );
  }
  return durationMs;
}

/** A tap `count`: a positive safe integer, 1 when unset. Each engine keeps its own upper limit. */
function requireTapCount(value: unknown, api: string): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TestError('INVALID_ARGUMENT', `${api}() count must be a positive safe integer, got ${describeValue(value)}`);
  }
  return value;
}

/**
 * The `modifiers` of a click, validated: a list of distinct key modifiers,
 * spread into the action only when it names one.
 */
function requireModifiers(value: unknown, api: string): { modifiers?: readonly KeyModifier[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    throw new TestError('INVALID_ARGUMENT', `${api}() modifiers must be an array of ${KEY_MODIFIERS.join(', ')}`);
  }
  const modifiers: KeyModifier[] = [];
  for (const modifier of value) {
    if (!isKeyModifier(modifier)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `${api}() modifier ${describeValue(modifier)} is not one of ${KEY_MODIFIERS.join(', ')}`,
      );
    }
    if (modifiers.includes(modifier)) throw new TestError('INVALID_ARGUMENT', `${api}() names a modifier twice`);
    modifiers.push(modifier);
  }
  return modifiers.length === 0 ? {} : { modifiers };
}
