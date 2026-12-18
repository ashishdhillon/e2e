/**
 * The action grammar of one step, policed and recorded.
 *
 * Every verb an executor can call bottoms out here in the same four moves:
 * validate the argument, resolve the target against what the feed has seen,
 * perform through the engine session under a bounded operation, and hand back
 * the committed action for the event line and the trace cache. The verb table
 * is `buildActions`; a new verb is one entry there and one small method, and
 * nothing else in the step changes. Project tools run through the same budget
 * and queue as `runTool`.
 */

import { isKeyModifier, KEY_MODIFIERS, SCROLL_STEP, type KeyModifier } from '../engine/contract.ts';
import type { LocatorAction, LocatorActionKind, SemanticNode, ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { asEngineError, ConfigurationError, MAX_STALE_RELOCATIONS, TestError } from '../internal/errors.ts';
import { requireKey } from '../internal/keys.ts';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp, SWIPE } from '../internal/swipe.ts';
import { sleep } from '../internal/time.ts';
import { clampToViewport, requireFinitePoint, requireViewportSize, viewportShare } from '../internal/geometry.ts';
import type { ActionEvent, ActionHook, BeforeActionHook, ClickOptions, JsonValue, ScrollDirection, Secret } from '../types.ts';
import { PROJECT_TOOL_EVENT_PREFIX, READ_ONLY_GRAMMAR, type GrammarActionName } from './action-names.ts';
import { actionEvent, containerText, describeAction, describeTarget, withinKey, type PlacedPoint, type Placement, type RecordableAction } from './actions.ts';
import { describePosition, hasTwinsWithoutTestId, matchedTierRank, relocateDescriptor } from '../cache/relocate.ts';
import type { CompletedToolCall } from '../cache/recorder.ts';
import { jsonWords, plainToolOutput, sanitizeToolInput } from '../cache/tool-call.ts';
import { appNavigation } from '../cache/route.ts';
import { isTapActionName, type DerivedReason, type NodeActionName, type PointActionName, type PointPathActionName, type RecordedAction } from '../cache/trace.ts';
import { derivedJoinReason, derivedReason } from './derived.ts';
import { ActionHookError, AgentError, toAgentError } from './error.ts';
import {
  RUNTIME_CODES,
  type ExecutorActions,
  type ExecutorTarget,
  type PointDragResult,
  type PointHit,
  type PointTapResult,
} from './executor.ts';
import type { AgentContext } from './invocation.ts';
import type { ObservationFeed, Resolved } from './observation-feed.ts';
import { resolveScrollTarget } from './scroll-target.ts';
import type { OperationQueue } from '../internal/operation-queue.ts';
import { instrumentPhase, recordPolicyEvent } from './phases.ts';
import { describePointAction, describePointDrag, describePointHit, hitTest, POINT_VERBS, type PointProse } from './point-tap.ts';
import { nodeReading, normalizeReading, pageLanded, pageMoved, readPage, type PageReading } from './reading.ts';
import { SETTLE_POLL_MS, type AgentObservation, type RedactedNode, type SemanticAgentObservation } from './observation.ts';
import { authorizeSecretFill } from './secrets.ts';
import { changeWaitAfter, HELD_STILL_MS, SETTLE_AFTER } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';
import type { StepTraceSession } from './step-cache.ts';
import { authorizeUploadPaths } from './upload-paths.ts';

/** Actions available during assertions, shared by every dispatcher. */
const ASSERTION_ACTIONS = new Set<string>(Object.values(READ_ONLY_GRAMMAR).flat());

/**
 * What a read-only call a replay may run again hands `runTool`: its input
 * and the check that the replay can feed that input back through the tool's
 * schema.
 */
export type ToolReplay = {
  readonly input: unknown;
  readonly replayable: (stored: JsonValue) => Promise<boolean>;
};

/** What `navigate` reads a URL against to find its credentials, never navigated to. */
const CREDENTIAL_PROBE_BASE = 'http://navigate.invalid/';

/** Bare integers in a tool's input below this are never this run's data; see `derivedInput`. */
const SMALL_INPUT_NUMBER = 1000;

/**
 * Maximum number of pages a text scroll can turn. Each page is one
 * `scrollUntilVisible` step (`SCROLL_STEP`, 0.65 of the list), so a windowed
 * table of 5,000 short rows takes roughly 500 pages in a browser. This cap
 * stops searches for text that never appears, while the step timeout and
 * stalled-screen detection end paging sooner.
 */
const MAX_SCROLL_UNTIL_SCREENS = 800;
const MAX_SCROLL_UNTIL_TEXT_CHARS = 200;
/**
 * Pages that must leave the screen exactly as it was before the list counts
 * as ended, and before that, before the list named as the target is given
 * up for the viewport: a loaded device drops a swipe now and then, and one
 * unchanged look is that as often as it is the end or the wrong list.
 */
const SCROLL_UNTIL_STILL_PAGES = 3;
const SCROLL_UNTIL_WRONG_LIST_PAGES = 2;

/**
 * How many typed values in a row are judged joined: room for a code typed
 * one character per box, and few enough that judging every join after each
 * value stays cheap.
 */
const MAX_TYPED_RUN = 12;

/** A value typed in the step's current run, with the place the recording gave it. */
interface TypedValue {
  readonly index: number;
  readonly value: string;
}

/**
 * Whether an action leaves the step's typed run going: a tap or a press of
 * Tab only moves focus to the next field, the way a code is typed one box at
 * a time. Every other action ends the run.
 */
function keepsTypedRun(action: RecordableAction): boolean {
  if (action.name === 'tap' || action.name === 'tapAt') return true;
  return (action.name === 'press' || action.name === 'pressKey') && action.key === 'Tab';
}

/** The engine action each node verb performs; also the name its engine event carries. */
const NODE_ACTION_KINDS = {
  tap: 'tap',
  doubleTap: 'doubleTap',
  longPress: 'longPress',
  secondaryTap: 'secondaryTap',
  hover: 'hover',
  scrollTo: 'scrollIntoView',
} as const satisfies Record<NodeActionName, LocatorActionKind & GrammarActionName>;

/**
 * The `modifiers` of a tap-family action, validated: distinct key modifiers,
 * as the test API's `tap({ modifiers })` takes them. An empty list holds
 * nothing and is dropped, so the recorded action stays clean.
 */
function requireClickModifiers(value: readonly KeyModifier[], verb: NodeActionName): readonly KeyModifier[] | undefined {
  if (!Array.isArray(value) || !value.every(isKeyModifier)) {
    throw new TestError('INVALID_ARGUMENT', `${verb}() modifiers must be an array of ${KEY_MODIFIERS.join(', ')}`);
  }
  const modifiers: KeyModifier[] = [];
  for (const modifier of value) {
    if (modifiers.includes(modifier)) throw new TestError('INVALID_ARGUMENT', `${verb}() names a modifier twice`);
    modifiers.push(modifier);
  }
  return modifiers.length === 0 ? undefined : modifiers;
}

export interface ActionDispatcherOptions {
  /** Whether this step may only inspect the app. */
  readonly readOnly?: boolean;
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  /** Secrets declared in the step's params, by stable name; the only ones `typeSecret` may fill. */
  readonly secrets: ReadonlyMap<string, Secret>;
  /** The step's trace-cache session, read at commit time; undefined when caching is off. */
  readonly trace: () => StepTraceSession | undefined;
  /** The test's `onAction` hook, handed each completed action. */
  readonly onAction?: ActionHook | undefined;
  /** The test's `onBeforeAction` hook, handed each action before it runs. */
  readonly onBeforeAction?: BeforeActionHook | undefined;
  /**
   * Whether a trace replay finds this project tool: one of the agent's
   * configured tools or of this `agent.act` call, under this name. A call
   * is recorded to replay only then, so a tool an executor brought itself,
   * which no replay can find, is a gap, whatever its name.
   */
  readonly replaysTool?: (name: string) => boolean;
}

/**
 * A read-only tool call waiting for its place in the recording, which is the
 * order the calls started in, not the order they ended in.
 */
type QueuedToolCall = {
  readonly name: string;
  readonly trace: StepTraceSession | undefined;
  derived?: DerivedReason;
  ended?: { readonly completed: CompletedToolCall | undefined };
};

export class ActionDispatcher {
  /**
   * The action grammar, shared verbatim by the executor context and the
   * replay engine: a replayed action runs under exactly the same deadline,
   * budget, policy, and recording as a live one. Committed actions are
   * recorded into the step trace with the node they actually acted on —
   * capture at commit time is what makes the descriptor durable evidence
   * rather than a guess.
   */
  readonly actions: ExecutorActions;
  /** The grammar actions and mutating tool calls running now; see `inFlight`. */
  private actionsRunning = 0;

  /** Read-only tool calls not yet recorded, in the order they started; see `recordToolCalls`. */
  private toolCalls: QueuedToolCall[] = [];

  /**
   * The step's run of typed values, oldest first and at most
   * `MAX_TYPED_RUN` long: each value typed since the last action that was
   * not a tap or a Tab press, which `joinTyped` judges joined. A value
   * recorded as a gap on its own stays in the run, so the code it is a piece
   * of is still judged whole. A mutating project tool ends the run.
   */
  private typedRun: TypedValue[] = [];

  /** The newest look when the last action ran: a later action addressed from it acts on a screen that action may have changed (`placementOf`). */
  private actedFrom: AgentObservation | undefined;

  constructor(
    private readonly runtime: AgentContext,
    private readonly accounting: StepAccounting,
    private readonly feed: ObservationFeed,
    private readonly queue: OperationQueue,
    private readonly options: ActionDispatcherOptions,
  ) {
    this.actions = {
      tap: (target, click) => this.nodeVerb('tap', target, click),
      doubleTap: (target, click) => this.nodeVerb('doubleTap', target, click),
      longPress: (target) => this.nodeVerb('longPress', target),
      secondaryTap: (target, click) => this.nodeVerb('secondaryTap', target, click),
      hover: (target) => this.nodeVerb('hover', target),
      type: (target, value) => this.type(target, value),
      typeSecret: (target, name) => this.typeSecret(target, name),
      press: (target, key) => this.press(target, key),
      select: (target, value) => this.select(target, value),
      check: (target, checked) => this.check(target, checked),
      drag: (source, destination) => this.drag(source, destination),
      scrollTo: (target) => this.nodeVerb('scrollTo', target),
      upload: (target, paths) => this.upload(target, paths),
      scroll: (direction, target) => this.scroll(direction, target),
      scrollUntil: (text, direction, list) => this.scrollUntil(text, direction, list),
      navigate: (url) => this.navigate(url),
      back: () => this.back(),
      resize: (size) => this.resize(size),
      switchTab: (tab) => this.switchTab(tab),
      closeTab: (tab) => this.closeTab(tab),
      tapAt: (point) => this.pointVerb('tapAt', point),
      hoverAt: (point) => this.pointVerb('hoverAt', point),
      dragAt: (from, to) => this.pointPath('dragAt', from, to),
      swipeAt: (from, to) => this.pointPath('swipeAt', from, to),
      hitTest: (point) => this.hitTest(point),
      typeText: (value, typing) => this.typeText(value, typing?.replace === true),
      pressKey: (key) => this.pressKey(key),
      dismissKeyboard: () => this.dismissKeyboard(),
    };
  }

  /**
   * Keyboard input to whatever holds focus. No node is resolved, so no
   * descriptor is recorded: the trace keeps the value and replays it as
   * given after the actions that gave the field focus. An engine that finds
   * nothing editable focused refuses (`NOT_ACTIONABLE`), which reaches the
   * executor as an ordinary failed action to read and work around.
   */
  private typeText(value: string, replace: boolean): Promise<void> {
    if (typeof value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'typeText value must be a string');
    }
    return this.runAction('typeText', async () => {
      await this.session.keyboard.type(value, { replace }, this.accounting.actionOperation());
      return { name: 'typeText', value, replace };
    });
  }

  private pressKey(key: string): Promise<void> {
    requireKey(key);
    return this.runAction('pressKey', async () => {
      await this.session.keyboard.press(key, this.accounting.actionOperation());
      return { name: 'pressKey', key };
    });
  }

  private dismissKeyboard(): Promise<void> {
    return this.runAction('dismissKeyboard', async () => {
      await this.session.keyboard.dismiss(this.accounting.actionOperation());
      return { name: 'dismissKeyboard' };
    });
  }

  /**
   * What the newest observation lists at a point, resolved in queue order so
   * a batched turn reads each point against the screen its earlier actions
   * left. Costs no action: the verb the executor calls with the result does.
   */
  hitTest(point: ViewportPoint): Promise<PointHit> {
    requireFinitePoint(point, 'hitTest');
    return this.queue.run(() => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      // The control is reported whatever the engine can do with it: the verb
      // the executor calls next is gated on its own action kind.
      const hit = hitTest(observation, clamped);
      return Promise.resolve({
        point: clamped,
        ...(hit.control === undefined ? {} : { control: { id: hit.control.ref.id } }),
        ...(hit.under === undefined ? {} : { under: { id: hit.under.ref.id } }),
        summary: describePointHit({ point: clamped, control: hit.control, under: hit.under, ...this.prose(observation) }),
      });
    });
  }

  /** One node verb that carries nothing but its target: a tap or one of its variants, a hover, a scroll into view. */
  private nodeVerb(name: NodeActionName, target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void> {
    const modifiers = options?.modifiers === undefined ? undefined : requireClickModifiers(options.modifiers, name);
    return this.commitTargeted(NODE_ACTION_KINDS[name], target, (node) => this.performNode(name, node, modifiers));
  }

  /**
   * Taps or hovers one viewport point in queue order against the newest
   * observation. The engine gets the bare point, where the model aimed,
   * and the trace keeps it inside the node under it. An engine that takes
   * no bare point gets the listed, enabled control containing it, acted on
   * by its id. The point is clamped to the viewport first, so one placed
   * off the edge lands on the edge rather than failing the engine.
   */
  private pointVerb(verb: PointActionName, point: ViewportPoint): Promise<PointTapResult> {
    requireFinitePoint(point, verb);
    const nodeVerb = POINT_VERBS[verb].node;
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      const hit = hitTest(observation, clamped);
      // A tap by id lands on the control's center, not where the model aimed:
      // only an engine without the bare point gets it.
      const control = hit.control !== undefined && !this.verbs.has(verb) && this.verbs.has(nodeVerb) ? hit.control : undefined;
      const summary = describePointAction({
        verb,
        point: clamped,
        control: hit.control,
        under: hit.under,
        byId: control !== undefined,
        ...this.prose(observation),
      });
      if (control !== undefined) {
        const target = { id: control.ref.id };
        await this.runActionNow(nodeVerb, () => this.targeted(this.feed.resolve(target), (node) => this.performNode(nodeVerb, node)));
        return { point: clamped, target, summary };
      }
      if (!this.verbs.has(verb)) {
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          `the point (${String(clamped.x)}, ${String(clamped.y)}) is on nothing the screen lists and this engine ${nodeVerb}s listed nodes only; ${nodeVerb} a node by id instead`,
        );
      }
      const handle = this.traceHandle(observation, hit.under);
      await this.runActionNow(verb, async () => {
        await this.session.performAt(clamped, { kind: nodeVerb }, this.accounting.actionOperation());
        return {
          name: verb,
          point: clamped,
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
          ...handle,
        };
      });
      return { point: clamped, ...(hit.control === undefined ? {} : { target: { id: hit.control.ref.id } }), summary };
    });
  }

  /**
   * Drags or swipes from one viewport point to another in queue order
   * against the newest observation, the way a point verb taps one. The engine
   * gets the bare points through its `dragTo` or `swipeTo` pointer kind,
   * where the model aimed, and the trace keeps each inside the node under
   * it. A drag on an engine that takes no bare drag gets the two different
   * listed, enabled controls holding the ends, joined by id like `drag`; a
   * swipe has no node form. Both points are clamped to the viewport first.
   */
  private pointPath(verb: PointPathActionName, from: ViewportPoint, to: ViewportPoint): Promise<PointDragResult> {
    requireFinitePoint(from, verb);
    requireFinitePoint(to, verb);
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const start = clampToViewport(from, observation.viewport);
      const end = clampToViewport(to, observation.viewport);
      const fromHit = hitTest(observation, start);
      const toHit = hitTest(observation, end);
      // A drag by id runs between the controls' centers, not where the model
      // aimed: only an engine without the bare drag gets it, and only between
      // two controls, since a node dragged onto itself does nothing.
      const byId =
        verb === 'dragAt' &&
        !this.verbs.has('dragAt') &&
        this.verbs.has('drag') &&
        fromHit.control !== undefined &&
        toHit.control !== undefined &&
        fromHit.control.ref.id !== toHit.control.ref.id;
      const summary = describePointDrag({
        did: verb === 'dragAt' ? 'Dragged' : 'Swiped',
        from: start,
        to: end,
        source: fromHit.control,
        destination: toHit.control,
        fromUnder: fromHit.under,
        toUnder: toHit.under,
        byId,
        ...this.prose(observation),
      });
      if (byId) {
        const source = { id: fromHit.control.ref.id };
        const destination = { id: toHit.control.ref.id };
        await this.runActionNow('dragTo', () => this.targeted(this.feed.resolve(source), (node) => this.dragOnto(node, destination)));
        return { from: start, to: end, source, destination, summary };
      }
      if (!this.verbs.has(verb)) {
        const path = `from (${String(start.x)}, ${String(start.y)}) to (${String(end.x)}, ${String(end.y)})`;
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          verb === 'dragAt'
            ? `the drag ${path} does not join two different controls the screen lists and this engine drags listed nodes only; drag a node onto another by id instead`
            : `this engine takes no swipe between two points, so the swipe ${path} was not sent; scroll the viewport or a listed node instead`,
        );
      }
      const fromHandle = this.traceHandle(observation, fromHit.under);
      const toHandle = this.traceHandle(observation, toHit.under);
      await this.runActionNow(verb, async () => {
        await this.session.performAt(start, { kind: verb === 'dragAt' ? 'dragTo' : 'swipeTo', target: end }, this.accounting.actionOperation());
        return {
          name: verb,
          from: { point: start, ...fromHandle },
          to: { point: end, ...toHandle },
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
        };
      });
      return {
        from: start,
        to: end,
        ...(fromHit.control === undefined ? {} : { source: { id: fromHit.control.ref.id } }),
        ...(toHit.control === undefined ? {} : { destination: { id: toHit.control.ref.id } }),
        summary,
      };
    });
  }

  /**
   * Records project tools through the same budget and operation queue as
   * grammar actions. A call that names its `replay` (`runProjectTool`, a
   * read-only tool a replay may run again) is recorded as a replayable
   * `callTool` when a replay can find the step's tools, the input as stored
   * passes `replay.replayable`, it overlaps no other action or tool call,
   * and JSON can hold its output with no secret in it, recorded as JSON writes
   * and reads it back. Any other call, and one that throws, is a replay-ending
   * `tool` gap, and so is one whose input holds a value that is this run's
   * data (`derivedInput`), with the rule that said so. The checks run only
   * while the step records. A trace replay records the calls it runs itself,
   * the one whose output changed and ended the replay included.
   */
  runTool<T>(
    call: { name: string; mutates: boolean; replay?: ToolReplay },
    body: () => Promise<T>,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      this.accounting.checkpoint();
      if (this.accounting.closed) throw new AgentError('CANCELLED', 'the step has ended');
      if (call.mutates) {
        this.assertAllowed('tool');
        this.accounting.reserveAction();
        await this.before();
        this.typedRun = [];
      }
      const trace = this.accounting.replayingTrace ? undefined : this.options.trace();
      const redact = this.runtime.redact;
      // Queued before anything awaits, so its place is the order the calls started in.
      const queued: QueuedToolCall | undefined = call.mutates ? undefined : { name: call.name, trace };
      if (queued !== undefined) this.toolCalls.push(queued);
      // `typedRun` stays intact for read-only calls so a split code typed
      // before and after one still moves the gap back to its first piece.
      if (call.mutates) {
        this.cutToolCalls();
        trace?.recordGap(call.name);
      }
      const replay = !call.mutates && trace?.recording === true && call.replay !== undefined && this.options.replaysTool?.(call.name) === true ? call.replay : undefined;
      const name = `${PROJECT_TOOL_EVENT_PREFIX}${call.name}`;
      let completed: CompletedToolCall | undefined;
      try {
        let input: JsonValue | undefined;
        if (replay !== undefined) {
          // Taken before the body runs: `execute` may change the object it was handed.
          const snapshot = sanitizeToolInput(replay.input, redact);
          const derived = snapshot === undefined ? undefined : this.derivedInput(snapshot);
          if (queued !== undefined && derived !== undefined) queued.derived = derived;
          // The schema checks the input as stored, which the replay feeds it.
          if (snapshot !== undefined && derived === undefined && (await replay.replayable(snapshot))) input = snapshot;
        }
        // A read that starts beside an action says nothing of their order: a gap. An action that starts
        // beside a read records the read as a gap when it starts (`cutToolCalls`).
        const overlapped = this.actionsRunning > 0;
        const timed = () => instrumentPhase(this.runtime, { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name }, body);
        const value = call.mutates ? await this.inFlight(timed) : await timed();
        const output = input === undefined || overlapped ? undefined : plainToolOutput(value, redact);
        if (input !== undefined && output !== undefined) completed = { tool: call.name, input, output };
        if (call.mutates) {
          this.armAfter({ name: 'tool' });
          await this.notify('tool', (fields) => ({ ...fields, action: `${PROJECT_TOOL_EVENT_PREFIX}${call.name}`, summary: `ran ${call.name}` }));
        }
        return value;
      } finally {
        // Recorded once it ends, a throw included. A read-only call is no repair after an end-mismatch, even as a gap.
        if (queued !== undefined) {
          queued.ended = { completed };
          this.recordToolCalls();
        }
      }
    };
    return call.mutates ? this.queue.run(run) : run();
  }

  /** Records the queued read-only tool calls that have ended, up to the first still running. */
  private recordToolCalls(): void {
    let head = this.toolCalls[0];
    while (head?.ended !== undefined) {
      this.toolCalls.shift();
      head.trace?.recordToolCall(head.name, head.ended.completed, head.derived);
      head = this.toolCalls[0];
    }
  }

  /**
   * Settles the queue before an action or a mutating tool starts, and as the
   * step ends. The calls that ended are recorded, and the first still
   * running is recorded as the gap it will be, since it runs beside this
   * action or past the verdict. The rest come after that gap and never
   * replay, but each is still noted as a gap, which decides whether the
   * entry is kept after a replayed call of the same tool threw.
   */
  cutToolCalls(): void {
    this.recordToolCalls();
    const cut = this.toolCalls;
    this.toolCalls = [];
    for (const call of cut) call.trace?.recordToolCall(call.name, undefined, call.derived);
  }

  /** Runs one grammar action or mutating tool call, which settles the read-only calls running beside it first. */
  private async inFlight<T>(body: () => Promise<T>): Promise<T> {
    this.cutToolCalls();
    this.actionsRunning += 1;
    try {
      return await body();
    } finally {
      this.actionsRunning -= 1;
    }
  }

  private get session() {
    return this.runtime.engine.session;
  }

  /** How point results name nodes: by the line of the observation the model holds. */
  private prose(observation: AgentObservation): PointProse {
    return { observation };
  }

  private get verbs() {
    return this.runtime.target.verbs;
  }

  private async performNode(name: NodeActionName, node: RedactedNode, modifiers?: readonly KeyModifier[]): Promise<RecordableAction> {
    const kind = NODE_ACTION_KINDS[name];
    const action: LocatorAction = modifiers !== undefined && isTapActionName(kind) ? { kind, modifiers } : { kind };
    await this.session.perform(node.ref, action, this.accounting.actionOperation());
    return { name, node, ...(modifiers === undefined ? {} : { modifiers }) };
  }

  /**
   * Sets a checkbox, switch, or radio to a state. The engine's `check` and
   * `uncheck` leave a control already in the wanted state alone, which is
   * what tells this verb from a tap that flips whatever it finds.
   */
  private check(target: ExecutorTarget, checked: boolean): Promise<void> {
    if (typeof checked !== 'boolean') {
      throw new TestError('INVALID_ARGUMENT', 'check requires checked to be a boolean');
    }
    const kind = checked ? 'check' : 'uncheck';
    return this.commitTargeted(kind, target, async (node) => {
      await this.session.perform(node.ref, { kind }, this.accounting.actionOperation());
      return { name: 'check', node, checked };
    });
  }

  /**
   * Drags one node onto another. The drop target is resolved beside the
   * source on every attempt of the relocation loop, so both come from the
   * same look at the screen; its placement is recorded like the source's, so
   * replay can tell one "Done" column from another.
   */
  private drag(source: ExecutorTarget, destination: ExecutorTarget): Promise<void> {
    return this.commitTargeted('dragTo', source, (node) => this.dragOnto(node, destination));
  }

  /** The body of a node drag past the source's resolution: the drop target resolved on the same look, then the drag. */
  private async dragOnto(node: RedactedNode, destination: ExecutorTarget): Promise<RecordableAction> {
    const dropped = this.feed.resolve(destination);
    await this.session.perform(node.ref, { kind: 'dragTo', target: dropped.node.ref }, this.accounting.actionOperation());
    return { name: 'drag', node, destination: { node: dropped.node, ...this.placementOf(dropped) } };
  }

  /**
   * Attaches files to a file input. The paths are authorized against the
   * project root before the node is resolved, each decision recorded on the
   * step; the trace keeps them as given and replay authorizes them again.
   */
  private upload(target: ExecutorTarget, paths: readonly string[]): Promise<void> {
    const authorized = authorizeUploadPaths(this.policyHost(), paths, this.runtime.config.projectRoot);
    return this.commitTargeted('setInputFiles', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'setInputFiles', paths: authorized.resolved }, this.accounting.actionOperation());
      return { name: 'upload', node, paths: authorized.given };
    });
  }

  /** One step back: the browser history on a page, the in-app back on a device. */
  private back(): Promise<void> {
    return this.runAction('back', async () => {
      await this.session.app.back(this.accounting.operation());
      return { name: 'back' };
    });
  }

  /** Sets the viewport to whole CSS pixels within `VIEWPORT_LIMITS`, for a layout at another width. */
  private async resize(size: ViewportSize): Promise<void> {
    const { width, height } = requireViewportSize(size);
    await this.runAction('resize', async () => {
      await this.session.app.resize({ width, height }, this.accounting.operation());
      this.runtime.steps.attachViewport({ width, height, scale: 1 });
      return { name: 'resize', size: { width, height } };
    });
  }

  /** Shows the open tab numbered `tab` from 1, as the observation counts them. */
  private async switchTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'switchTab requires a tab number from 1');
    }
    await this.runAction('switchTab', async () => {
      await this.session.app.switchTab(tab - 1, this.accounting.operation());
      return { name: 'switchTab', tab: tab - 1 };
    });
  }

  /** Closes the open tab numbered `tab` from 1, as the observation counts them. */
  private async closeTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'closeTab requires a tab number from 1');
    }
    await this.runAction('closeTab', async () => {
      await this.session.app.closeTab(tab - 1, this.accounting.operation());
      return { name: 'closeTab', tab: tab - 1 };
    });
  }

  private type(target: ExecutorTarget, value: string): Promise<void> {
    if (typeof value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'type value must be a string');
    }
    return this.commitTargeted('type', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'fill', value, sensitive: false }, this.accounting.actionOperation());
      return { name: 'type', node, value };
    });
  }

  private press(target: ExecutorTarget, key: string): Promise<void> {
    // Checked before the action is committed, as the locator tier does, so a
    // bad argument is INVALID_ARGUMENT to the executor and never a failed action.
    requireKey(key);
    return this.commitTargeted('press', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'press', key }, this.accounting.actionOperation());
      return { name: 'press', node, key };
    });
  }

  private select(target: ExecutorTarget, value: string): Promise<void> {
    if (typeof value !== 'string' || value === '') {
      throw new TestError('INVALID_ARGUMENT', 'select value must be a non-empty option label');
    }
    return this.commitTargeted('selectOption', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'selectOption', value }, this.accounting.actionOperation());
      return { name: 'select', node, value };
    });
  }

  private async scroll(direction: ScrollDirection, target: ExecutorTarget | undefined): Promise<void> {
    if (!['up', 'down', 'left', 'right'].includes(direction)) {
      throw new TestError('INVALID_ARGUMENT', `invalid scroll direction "${String(direction)}"`);
    }
    const viewport = async (): Promise<RecordableAction> => {
      await this.session.swipe({ kind: 'swipe', direction, ...SWIPE }, this.accounting.actionOperation());
      return { name: 'scroll', direction };
    };
    if (target === undefined) return this.runAction('scroll', viewport);
    await this.runAction('scroll', async () => {
      // A list that filled the screen and left the tree scrolls as the
      // viewport does (`scroll-target.ts`).
      const resolved = resolveScrollTarget(this.feed, target);
      if (resolved === undefined) return viewport();
      return this.targeted(resolved, async (node, observation) => {
        await this.session.perform(
          node.ref,
          { kind: 'swipe', direction, ...SWIPE },
          this.accounting.actionOperation(),
        );
        // How much of the screen the list covered decides, on replay, whether
        // a list that cannot be re-found scrolls as the viewport.
        return {
          name: 'scroll',
          direction,
          node,
          ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }),
        };
      });
    });
  }

  /**
   * Pages a list, or the viewport, until a node reading `text` is in view,
   * as one action: the model names what it is after, the harness turns the
   * pages, reading each settled screen for it, and brings the node into the
   * viewport when the engine can. A screen that stops changing means the
   * list ended without it; the cap means the text is not where the model
   * thought. Either is `LOCATOR_NOT_FOUND`, an action failure the model
   * reads and re-aims from. The list is re-found before every page, since a
   * device renumbers its tree on each look, and a list that filled the
   * screen and left the tree pages as the viewport (`scroll-target.ts`), as
   * does one the pages leave nothing to re-find by: a device names a scroll
   * view after its first visible row, and twenty pages down neither name nor
   * place is what it was. A list whose page moves nothing is not the list
   * either: a device shows two scroll views per screen, the navigator's
   * wrapper and the app's, and a model picks the wrong one now and then. The
   * viewport takes over in both cases, scrolling whatever is under the
   * finger, and the record says so.
   */
  private async scrollUntil(text: string, direction: ScrollDirection, list: ExecutorTarget | undefined): Promise<void> {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_SCROLL_UNTIL_TEXT_CHARS) {
      throw new TestError('INVALID_ARGUMENT', `scroll to a text requires the text to reach, up to ${String(MAX_SCROLL_UNTIL_TEXT_CHARS)} characters`);
    }
    if (!['up', 'down', 'left', 'right'].includes(direction)) {
      throw new TestError('INVALID_ARGUMENT', `invalid scroll direction "${String(direction)}"`);
    }
    const needle = normalizeReading(text);
    const notFound = (why: string) => new TestError('LOCATOR_NOT_FOUND', `nothing reading ${JSON.stringify(text)} came into view ${why}`);
    await this.runAction('scrollUntil', async () => {
      let observation = this.feed.requireLatest();
      let paged: Pick<Extract<RecordableAction, { name: 'scrollUntil' }>, 'node' | 'spans'> = {};
      let previous: PageReading | undefined;
      let still = 0;
      let stale = 0;
      // After scrollIntoView gives up, such as on a moving row, fall back to
      // checking and paging as on engines without scrollIntoView.
      let intoViewGaveUp = false;
      let within = list;
      let screens = 0;
      // Only the list being paged is read while it is on screen; once it is
      // gone the whole screen is, as the paging itself falls back to the viewport.
      // The list is re-found as paging re-finds it, `#` prefix, renumbered
      // tree, and renamed scroll view included, so the two read one node.
      const readFound = (seen: AgentObservation) => {
        if (seen.kind !== 'semantic') return undefined;
        const scope = within === undefined ? undefined : this.scrollTargetOrLost(within)?.node;
        return nodeReading(seen, needle, scope);
      };
      for (;;) {
        const found = readFound(observation);
        if (found !== undefined) {
          // An engine that can bring a node in does, whatever the box says: a
          // windowed list renders a row a little before it is visible. Without
          // `scrollIntoView`, page once more if the row is still past the edge.
          if (!this.verbs.has('scrollTo') || intoViewGaveUp) {
            if (isInViewport(found.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
          } else {
            const operation = this.accounting.actionOperation();
            try {
              await this.session.perform(found.ref, { kind: 'scrollIntoView' }, { ...operation, timeoutMs: Math.min(operation.timeoutMs, SCROLL_INTO_VIEW_LIMIT_MS) });
            } catch (cause) {
              // A cancelled or expired step ends here, whatever the scroll reports.
              this.accounting.checkpoint(cause);
              // Re-read the screen when a windowed list remounted the row, or
              // when scrollIntoView timed out or rejected a moving row, since
              // the row may have left the screen since the last read.
              const engineError = asEngineError(cause);
              if (engineError?.code === 'NODE_STALE' && engineError.retryable && stale < MAX_STALE_RELOCATIONS) {
                stale += 1;
                observation = await this.feed.look('raw');
                continue;
              }
              if (!scrollIntoViewGaveUp(cause)) throw cause;
              intoViewGaveUp = true;
              observation = await this.feed.look('raw');
              // The step may have ended or been cancelled during the look.
              this.accounting.checkpoint();
              continue;
            }
            if (isInViewport(found.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
            // Browsers scroll an off-edge row into view, but a device leaves a
            // row alone when it can't find a scroll container for it. Re-read
            // the row and page once more if it's still past the edge.
            observation = await this.feed.look('raw');
            const again = readFound(observation);
            if (again !== undefined && isInViewport(again.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
          }
        }
        if (screens >= MAX_SCROLL_UNTIL_SCREENS) throw notFound(`within ${String(MAX_SCROLL_UNTIL_SCREENS)} screens ${direction}`);
        const reading = observation.kind === 'semantic' ? readPage(observation) : undefined;
        still = reading !== undefined && previous !== undefined && !pageMoved(previous, reading) ? still + 1 : 0;
        if (still >= SCROLL_UNTIL_STILL_PAGES) throw notFound(`before the screen stopped moving ${direction}, after ${String(screens)} screens`);
        if (still >= SCROLL_UNTIL_WRONG_LIST_PAGES && within !== undefined) {
          within = undefined;
          still = 0;
        }
        previous = reading;
        const turned = await this.page(direction, within);
        paged = turned.paged;
        within = turned.within;
        // A page at least a third (two lines at least) of whose lines are new,
        // and no sparser, has landed and is read once. Anything else is read
        // until it holds. A screen that still matches the one before the swipe
        // is not done holding after two polls: a list that appends when it
        // reaches the end does so after that, and those polls would call the
        // list ended. It is re-read for the held-still beat.
        observation = await this.readScrolledPage(previous);
        screens += 1;
      }
    });
  }

  /**
   * The screen after one page of a scroll to text. A landed page, or one that
   * changed and then held, is returned as the held-still look reads it. A page
   * that has not moved at all is re-read until it does, or the beat runs out.
   */
  private async readScrolledPage(previous: PageReading | undefined): Promise<AgentObservation> {
    const landed = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && pageLanded(previous, readPage(seen));
    /** The screen still reads as the one from before the swipe, so a late append may still be coming. */
    const stillThere = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && !pageMoved(previous, readPage(seen));
    let observation = await this.feed.look('held-still', landed);
    // The beat starts when that look returns. The look can itself spend a
    // second on a shape that never settles, and that second is not the wait
    // for a list that appends after the screen has held.
    const beatEnds = Date.now() + HELD_STILL_MS;
    while (stillThere(observation) && this.accounting.remainingMs() > SETTLE_POLL_MS) {
      const pause = Math.min(SETTLE_POLL_MS, beatEnds - Date.now());
      if (pause <= 0) break;
      await sleep(pause, this.accounting.signal);
      observation = await this.feed.look('raw');
    }
    return observation;
  }

  /**
   * One page of a scroll to a text: on the re-found list, else on the
   * viewport, which also takes over for good once the list cannot be
   * re-found. What was paged goes into the record, and the list to page next.
   */
  private async page(
    direction: ScrollDirection,
    list: ExecutorTarget | undefined,
  ): Promise<{ paged: Pick<Extract<RecordableAction, { name: 'scrollUntil' }>, 'node' | 'spans'>; within: ExecutorTarget | undefined }> {
    const resolved = list === undefined ? undefined : this.scrollTargetOrLost(list);
    if (resolved === undefined) {
      await this.session.swipe({ kind: 'swipe', direction, ...SCROLL_STEP }, this.accounting.actionOperation());
      return { paged: {}, within: undefined };
    }
    const { node, observation } = resolved;
    await this.session.perform(node.ref, { kind: 'swipe', direction, ...SCROLL_STEP }, this.accounting.actionOperation());
    return { paged: { node, ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }) }, within: list };
  }

  /** The list a scroll to a text pages, or undefined once neither the newest screen nor its old place has it. */
  private scrollTargetOrLost(list: ExecutorTarget): Resolved | undefined {
    try {
      return resolveScrollTarget(this.feed, list);
    } catch (cause) {
      if (cause instanceof AgentError && cause.code === 'LOCATOR_NOT_FOUND') return undefined;
      throw cause;
    }
  }

  private async navigate(url: string): Promise<void> {
    if (typeof url !== 'string' || url.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'navigate requires a URL');
    }
    const trimmed = url.trim();
    // A credential would land in the step log and the replay cache as typed.
    // Read against an http base, so a scheme-relative `//user:pass@host` shows
    // its credentials whatever the app's base is, a file's included.
    if (URL.canParse(trimmed, CREDENTIAL_PROBE_BASE)) {
      const parsed = new URL(trimmed, CREDENTIAL_PROBE_BASE);
      if (parsed.username !== '' || parsed.password !== '') {
        throw new ConfigurationError('POLICY_DENIED', 'navigate refuses a URL with credentials; configure app.basicAuth instead');
      }
    }
    await this.runAction('navigate', async () => {
      // The engine's `navigate` resolves the URL and enforces its scheme policy.
      await this.session.app.navigate(trimmed, this.accounting.operation());
      // Recorded without the app's origin, so replay opens the same path wherever the app runs then.
      return { name: 'navigate', url: appNavigation(trimmed, this.runtime.app.base?.origin) };
    });
  }

  /**
   * Fills one declared secret. The name must come from the step's own params
   * — an executor can never fill a secret the test did not hand it — and
   * the fill itself runs the full secret authorization policy: configured
   * secret, an enabled editable sink, and a password field for a password.
   * There is no origin check.
   */
  private async typeSecret(target: ExecutorTarget, name: string): Promise<void> {
    const secret = this.options.secrets.get(name);
    if (secret === undefined) {
      throw new AgentError(
        'POLICY_DENIED',
        `secret "${name}" was not declared in this step's params; only declared secrets can be filled`,
      );
    }
    await this.commitTargeted('typeSecret', target, async (node) => {
      const plaintext = await authorizeSecretFill(this.policyHost(), this.runtime, secret, node);
      await this.session.perform(
        node.ref,
        { kind: 'fill', value: plaintext, sensitive: true },
        this.accounting.actionOperation(),
      );
      // Recorded by stable name only; replay re-runs the full authorization.
      return { name: 'typeSecret', node, secret: name };
    });
  }

  /**
   * Runs one grammar action against the action budget, recorded as an engine
   * event. The body performs the engine call and returns the committed
   * action's recordable descriptor — one value carries both concerns: the
   * event's `detail` prose derives from it in a pure hook, and the dispatcher
   * writes it to the trace cache after the phase settles.
   */
  private runAction(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    return this.queue.run(() => this.runActionNow(name, body));
  }

  /** Assertions may move the viewport but cannot interact with application state. */
  private assertAllowed(name: string): void {
    if (this.options.readOnly === true && !ASSERTION_ACTIONS.has(name)) {
      throw this.accounting.fatalize(new AgentError('POLICY_DENIED', `agent.assert cannot perform ${name}`));
    }
  }

  private async runActionNow(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    this.assertAllowed(name);
    this.accounting.reserveAction();
    await this.before();
    const redaction = { redact: this.runtime.redact, redactCut: this.runtime.redactCut };
    let action: RecordableAction;
    try {
      action = await this.inFlight(() =>
        instrumentPhase(
          this.runtime,
          { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name },
          body,
          (committed) => ({ detail: describeAction(committed, redaction).summary }),
        ),
      );
    } catch (cause) {
      this.accounting.checkpoint(cause);
      throw cause;
    }
    // Scrolling to text reads its last page after its last swipe, unless the
    // engine then scrolled the node into view (`armAfter`): that page is a
    // fresh look, not one the scroll acted from. A scroll that found its
    // text on the look in hand took no page and no look, and leaves the mark.
    if (action.name !== 'scrollUntil' || this.verbs.has('scrollTo')) this.actedFrom = this.feed.latest;
    else if (action.screens > 0) this.actedFrom = undefined;
    this.armAfter(action);
    this.recordTrace(action);
    await this.notify(action.name, (fields) => actionEvent(action, { ...fields, summary: describeAction(action, redaction).summary }));
  }

  /** Writes a committed action to the step's trace cache, when caching is on. */
  private recordTrace(action: RecordableAction): void {
    const trace = this.options.trace();
    if (trace === undefined) return;
    // A typed value the step read off the screen (its tree, or a screenshot
    // it was shown) or reckoned from the date is this run's data, not the
    // flow's: it is recorded as a gap so replay hands over before it rather
    // than typing a value the app may not issue again. A value a replay
    // types is the recording's own data and stays: an app that kept the last
    // run's value shows it on the first screen, and no model chose it.
    if (!this.accounting.replayingTrace && (action.name === 'type' || action.name === 'typeText')) {
      const derived = derivedReason(action.value, this.options.instruction, this.options.params, {
        ...this.feed.evidence(),
        // `typeText` names no field: in a step whose screens listed a one-time-code field, its value may be that code.
        ...(action.name === 'type'
          ? { inputPurpose: action.node.inputPurpose }
          : this.feed.oneTimeCodeShown ? { inputPurpose: 'one-time-code' as const } : {}),
      });
      const index = trace.recordedCount;
      if (derived === undefined) trace.record(action);
      else trace.recordDerivedGap(derived);
      this.joinTyped(trace, index, action.value);
      return;
    }
    if (!keepsTypedRun(action)) this.typedRun = [];
    trace.record(action);
  }

  /**
   * The rule that makes a read-only tool's input this run's data, judged on
   * each string and number in it, not its keys (the tool's own field names),
   * as a typed value is (`derivedReason`): one read off the screen, a screenshot, or the date would replay last
   * run's. A value the instruction or the params spell out, `unique()` ones
   * included, replays, and so does a bare integer under
   * `SMALL_INPUT_NUMBER`: a page, a limit, or a count is the model's own
   * choice, and a "1" on screen says nothing of where it came from.
   */
  private derivedInput(input: JsonValue): DerivedReason | undefined {
    const evidence = this.feed.evidence();
    for (const word of jsonWords(input, { keys: false })) {
      if (typeof word === 'number' && Number.isInteger(word) && Math.abs(word) < SMALL_INPUT_NUMBER) continue;
      const reason = derivedReason(String(word), this.options.instruction, this.options.params, evidence);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  /**
   * Adds a typed value to the run and judges it joined with the values typed
   * before it: every run of two or more that ends at it, longest first. A
   * code split three and three, or one digit per box, is no word of the
   * screen in any one piece; once a join is the whole of what a node said, or
   * a data-shaped word a node showed, the recording becomes a gap from that
   * join's first piece. The run goes on, so a longer join, the whole code
   * after its first pieces matched a "30" or a "6-digit" on the page, moves
   * the gap back to its own first piece.
   */
  private joinTyped(trace: StepTraceSession, index: number | undefined, value: string): void {
    if (index === undefined) return;
    this.typedRun.push({ index, value });
    if (this.typedRun.length > MAX_TYPED_RUN) this.typedRun.shift();
    for (let start = 0; start < this.typedRun.length - 1; start += 1) {
      const joined = this.typedRun.slice(start).map((typed) => typed.value).join('');
      const reason = derivedJoinReason(joined, this.options.instruction, this.options.params, this.feed.evidence());
      if (reason === undefined) continue;
      trace.gapFrom(this.typedRun[start]!.index, reason);
      return;
    }
  }

  /**
   * Hands one completed action to the test's `onAction` hook once the screen
   * it left settles as the action's policy asks, so what the hook captures is
   * the action's effect. The action already happened, so a failure from here
   * on, the settle's or the hook's, hard-stops the step instead of reaching
   * the executor as a failed action to retry, or the replay as a divergence.
   */
  private async notify(kind: RecordedAction['name'], event: (fields: Pick<ActionEvent, 'index' | 'source'>) => ActionEvent): Promise<void> {
    const hook = this.options.onAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invokeHook('onAction', async () => {
      await this.feed.settleNow(SETTLE_AFTER[kind].look);
      await hook(
        event({
          index: this.accounting.metrics.actionSteps,
          source: this.accounting.replayingTrace ? 'replay' : 'model',
        }),
      );
    });
  }

  /** Hands the action about to run to the test's `onBeforeAction` hook. */
  private async before(): Promise<void> {
    const hook = this.options.onBeforeAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invokeHook('onBeforeAction', async () => {
      await hook({
        index: this.accounting.metrics.actionSteps,
        source: this.accounting.replayingTrace ? 'replay' : 'model',
      });
      this.accounting.checkpoint();
    });
  }

  /** Observer failures stop the step, never becoming an executor retry or replay hand-off. */
  private async invokeHook(name: 'onAction' | 'onBeforeAction', body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (cause) {
      if (cause === this.accounting.hardStop || this.accounting.signal.aborted) throw cause;
      const error = toAgentError(cause);
      // A nested step's own budget or deadline is not this step's: the
      // runtime vouches only for the stops it recorded itself.
      const code = RUNTIME_CODES.has(error.code) ? 'ACTION_FAILED' : error.code;
      throw this.accounting.fatalize(new ActionHookError(code, `${this.accounting.api} ${name} failed: ${error.message}`, { cause }));
    }
  }

  /**
   * Arms the change wait the action's settle policy asks for, so the next
   * settled observation reads the screen after the effect rather than
   * before. Scrolling to text already settled its final page unless the
   * engine then scrolled that node into view: waiting for another change
   * would wait against the destination screen. An action whose effect the
   * tree cannot show, or shows at once (`changeWaitAfter`), arms nothing.
   */
  private armAfter(action: RecordableAction | { readonly name: 'tool' }): void {
    if (action.name === 'scrollUntil' && !this.verbs.has('scrollTo')) return;
    const replaying = this.options.trace()?.replaying === true;
    const changeWaitMs = changeWaitAfter(action, { replaying });
    if (changeWaitMs !== undefined) {
      this.feed.armChange(changeWaitMs, replaying && action.name === 'switchTab' ? action.tab + 1 : undefined);
    }
  }

  /**
   * One action against a resolved node. A node the engine reports stale,
   * and says the action may be retried on, is re-found by its descriptor
   * against a fresh capture and the action retried (`MAX_STALE_RELOCATIONS`
   * times): a list that remounts its rows between the observation and the
   * action keeps the control on screen under a dead handle, and the control,
   * not the handle, is what the model asked for. A descriptor that matches
   * nothing or several nodes fails the action instead.
   */
  private commitTargeted(
    name: GrammarActionName,
    target: ExecutorTarget,
    perform: (node: RedactedNode) => Promise<RecordableAction>,
  ): Promise<void> {
    // Resolved inside the body, so it reads the screen the earlier actions of the turn left.
    return this.runAction(name, () => this.targeted(this.feed.resolve(target), perform));
  }

  /**
   * The body of one targeted action past its resolution: the relocation
   * loop and the placement the trace records. `perform` gets the node with
   * the observation it was found in.
   */
  private async targeted(
    resolved: Resolved,
    perform: (node: RedactedNode, observation: SemanticAgentObservation) => Promise<RecordableAction>,
  ): Promise<RecordableAction> {
    let { node, observation } = resolved;
    let sawSemanticTwins = false;
    let sawGlobalAmbiguity = false;
    // Any testId seen on a different node during this action cannot later authorize a cross-container strict match.
    const otherNodeTestIds = new Set<string>();
    for (let relocations = 0; ; relocations += 1) {
      const placement = this.placementOf({ node, observation });
      sawSemanticTwins ||= placement.twinsWithoutTestId === true || hasTwinsWithoutTestId(node, undefined, observation.nodes);
      for (const candidate of observation.nodes.values()) {
        if (candidate.ref.id === node.ref.id || candidate.testId === undefined) continue;
        const testId = describeTarget(candidate)?.testId;
        if (testId !== undefined) otherNodeTestIds.add(testId);
      }
      const described = describeTarget(node);
      if (
        described !== undefined &&
        described.testId === undefined &&
        !(relocateDescriptor(described, observation.nodes).kind === 'found' && matchedTierRank(described, observation.nodes) === 0)
      ) {
        sawGlobalAmbiguity = true;
      }
      const targetTestId = described?.testId;
      try {
        return { ...(await perform(node, observation)), ...placement };
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (engineError?.code !== 'NODE_STALE' || !engineError.retryable) throw cause;
        const retryPlacement: Placement = sawSemanticTwins ? { ...placement, twinsWithoutTestId: true } : placement;
        const allowGlobalStrict = targetTestId === undefined ? !sawGlobalAmbiguity : !otherNodeTestIds.has(targetTestId);
        const relocated =
          relocations < MAX_STALE_RELOCATIONS
            ? await this.feed.relocate(node, observation, retryPlacement, allowGlobalStrict)
            : undefined;
        if (relocated === undefined) {
          throw new AgentError('LOCATOR_NOT_FOUND', 'the target node left the screen before the action reached it', {
            cause,
          });
        }
        node = relocated.node;
        observation = relocated.observation;
      }
    }
  }

  /**
   * Where a node sat when it was acted on, for the trace: its container (this
   * row's "Delete", not the next row's), its place among the controls its
   * description matches, and whether a node its test id tells apart has twins
   * by its other fields. A count taken on a look an earlier action of the step
   * ran from is marked: that action may have changed the twins.
   */
  private placementOf({ node, observation }: Resolved): Placement {
    const whole = containerText(node.ref.id, observation.nodes, observation.parents);
    const within = whole === undefined ? undefined : withinKey(whole);
    const position = describePosition(node, within, observation.nodes);
    const twinned = hasTwinsWithoutTestId(node, within, observation.nodes);
    const earlier = (position !== undefined || twinned) && observation === this.actedFrom;
    return {
      ...(whole === undefined ? {} : { within: whole }),
      ...(position === undefined ? {} : { position }),
      ...(twinned ? { twinsWithoutTestId: true } : {}),
      ...(earlier ? { countedOnEarlierLook: true } : {}),
    };
  }

  /**
   * The trace's handle on a bare point: the listed node whose box contained
   * it, with where that node sat, so its container and place among twins
   * tell this row's node from the next row's on replay. Nothing on a screen
   * without a tree, or on the tree's root, which is the page itself and
   * follows no layout shift.
   */
  private traceHandle(observation: AgentObservation, under: RedactedNode | undefined): Omit<PlacedPoint, 'point'> {
    if (under === undefined || observation.kind !== 'semantic' || under.ref.id === observation.tree.ref.id) return {};
    return { under, ...this.placementOf({ node: under, observation }) };
  }

  /** The seam a policy records its decisions through, onto this step's events. */
  private policyHost() {
    return { recordPolicy: (policy: string, decision: 'allowed' | 'denied', code?: string) => recordPolicyEvent(this.runtime.steps, policy, decision, code) };
  }

}

/** Whether a box lies at least partly inside the viewport; a node without a box counts as shown. */
function isInViewport(rect: SemanticNode['rect'], viewport: { readonly width: number; readonly height: number }): boolean {
  if (rect === undefined) return true;
  return rect.x < viewport.width && rect.y < viewport.height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}

