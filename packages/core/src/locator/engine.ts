/** Runner-owned query polling, strictness, and action retry. */

import {
  diagnosticCall,
  EngineError,
  type TargetSession,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type EngineCall,
  type PointerAction,
  type ScrollEdge,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '../engine/surface.ts';
import {
  asEngineError,
  ConfigurationError,
  E2EError,
  isE2EError,
  TestError,
  translateEngineError,
  withHint,
  type ErrorDetails,
} from '../internal/errors.ts';
import { keyLabel, requireKey } from '../internal/keys.ts';
import { isPixelPoint, resolveScreenPoint } from '../internal/geometry.ts';
import { describeExpression, expressionHints, filterSpine } from './expression.ts';
import { pinnedScreenHint } from './pinned-hint.ts';
import { abortError, cancelledError, Deadline, MAX_TIMER_MS, pollDelay, pollReads, ReadWindow, sleep, StepDeadline, stepTimeout } from '../internal/time.ts';
import { timestamp } from '../internal/ids.ts';
import { obj } from '../internal/objects.ts';
import { targetLabel } from '../cache/trace.ts';
import type { AttemptBudget } from '../run/budget.ts';
import type { StepEvent } from '../run/steps.ts';
import type { ScreenPoint } from '../types.ts';

/** A pointer action as a test names it: its `target`, if any, may be a percentage of the viewport. */
type ScreenPointerAction = WithScreenTarget<PointerAction>;

/** Each action in the union, with `target` typed as a `ScreenPoint`. */
type WithScreenTarget<A> = { readonly [K in keyof A]: K extends 'target' ? ScreenPoint : A[K] };

/** A tuple of `ScreenPoint`s, each resolved to CSS pixels. */
type InPixels<P extends readonly ScreenPoint[]> = { readonly [K in keyof P]: ViewportPoint };

/** Canonical visibility predicate over a semantic node snapshot. */
export function isNodeVisible(node: SemanticNode | null): node is SemanticNode {
  return node !== null && node.states?.hidden !== true;
}

/**
 * The value of a node attribute, `null` when the node carries none by that
 * name. Only own entries count: the map arrives as a plain object, so a
 * lookup by name alone would answer `Object.prototype` members like
 * `constructor` or `toString` for an attribute the element never had.
 *
 * The name is tried as written, then with its ASCII letters in lower case:
 * a platform that reads attribute names in any case reports them in lower
 * case, so `tabIndex` finds `tabindex`, while a name it reports in mixed
 * case answers to that spelling only.
 */
export function attributeOf(node: SemanticNode, name: string): string | null {
  const attributes = node.attributes;
  if (attributes === undefined) return null;
  const key = Object.hasOwn(attributes, name) ? name : name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return Object.hasOwn(attributes, key) ? (attributes[key] ?? null) : null;
}

/**
 * Denies reading a value, text, or attribute when any node is a secure field:
 * the engine withholds them there, so what reads as missing is redacted, not
 * empty or absent.
 */
export function denySecureRead(nodes: readonly SemanticNode[], label: string): void {
  if (nodes.some((node) => node.states?.secure === true)) {
    throw new ConfigurationError('POLICY_DENIED', `reading values from a secure field is denied: ${label}`);
  }
}

/**
 * What a frame the engine reports missing means to a resolve: `wait` treats
 * it like a node that is not there yet, `empty` answers zero matches.
 */
type MissingFrame = 'wait' | 'empty';

/** The budget the whole diagnostic failure walk shares: best effort, never a wait.
 * One deadline bounds every prefix resolve, so a multi-step chain cannot cost
 * more than one short budget even on mobile, where `session.locate()` ignores
 * the operation timeout and a snapshot that starts just before the deadline
 * still runs to completion — the real bound is the budget plus one snapshot.
 */
const STEP_COUNT_BUDGET_MS = 500;

interface LocatorEngineOptions {
  readonly session: TargetSession;
  /** The running phase's signal and deadline, read per operation. */
  readonly budget: Pick<AttemptBudget, 'signal' | 'deadline'>;
  readonly runId: string;
  readonly attemptId: string;
  readonly actionTimeout: number;
  readonly assertionTimeout: number;
  /**
   * How long an app open, restart, or link open may take, once a program has
   * set a default timeout; absent in a run, where the test's timeout bounds
   * them.
   */
  readonly lifecycleTimeout?: number;
  /** A session tool can bound screen navigation separately from app launches. */
  readonly navigationTimeout?: number;
  /** Records what an action did under the running step; omitted where no step records (`e2e mcp`). */
  readonly recordEvent?: (event: StepEvent) => void;
  /** Replaces secret values in text an event quotes from the screen, before it is clipped; identity when omitted. */
  readonly redact?: (text: string) => string;
}

/** A locator engine's options, held where every engine made from it reads them, so a new default timeout reaches them all. */
interface SharedOptions {
  current: LocatorEngineOptions;
}

/**
 * Builds an action once its node has resolved, on every resolve: a `dragTo`
 * resolves its drop target alongside the source, a secret fill clears the
 * node it is about to land on.
 */
type ActionBuilder = (deadline: Deadline, node: SemanticNode) => Promise<LocatorAction>;

/** A resolve that found its one match, and how long it polled for it: 0 when the first round found it. */
interface Resolved {
  /** The one match, as the resolve that minted its ref answered it. */
  readonly node: SemanticNode;
  readonly waitedMs: number;
}

/** Per-attempt locator execution engine. */
export class LocatorEngine {
  private constructor(
    private readonly shared: SharedOptions,
    /** The screen every operation of this engine names; undefined for the active one. */
    readonly screen: string | undefined,
  ) {}

  /** The engine of one attempt, whose operations name no screen. */
  static create(options: LocatorEngineOptions): LocatorEngine {
    return new LocatorEngine({ current: options }, undefined);
  }

  private get options(): LocatorEngineOptions {
    return this.shared.current;
  }

  private set options(next: LocatorEngineOptions) {
    this.shared.current = next;
  }

  /**
   * This engine over the same session, budget, and timeouts, with every
   * operation naming `screen` (`EngineCall.screenId`). Only for a
   * session whose engine addresses screens.
   */
  onScreen(screen: string): LocatorEngine {
    return new LocatorEngine(this.shared, screen);
  }

  /**
   * Replaces the default timeouts of the operations that start from now on,
   * for `launch({ timeout })` of `@e2e-dev/core`. A running operation keeps
   * the deadline it started with. Returns a function restoring the previous defaults.
   */
  setDefaultTimeouts(timeouts: { readonly action: number; readonly assertion: number; readonly lifecycle?: number; readonly navigation?: number }): () => void {
    const previous = this.options;
    this.options = {
      ...previous,
      actionTimeout: timeouts.action,
      assertionTimeout: timeouts.assertion,
      ...(timeouts.lifecycle === undefined ? {} : { lifecycleTimeout: timeouts.lifecycle }),
      ...(timeouts.navigation === undefined ? {} : { navigationTimeout: timeouts.navigation }),
    };
    return () => { this.options = previous; };
  }

  /** The default timeout of an app open, restart, or link open, when a program set one. */
  get lifecycleTimeout(): number | undefined {
    return this.options.lifecycleTimeout;
  }

  /** The default for screen.navigate() when it differs from the app's lifecycle budget. */
  get navigationTimeout(): number | undefined {
    return this.options.navigationTimeout;
  }

  get session(): TargetSession {
    return this.options.session;
  }

  /** The running phase's signal: the attempt's through the body, a hook's own in teardown. */
  get signal(): AbortSignal {
    return this.options.budget.signal;
  }

  get assertionTimeout(): number {
    return this.options.assertionTimeout;
  }

  get actionTimeout(): number {
    return this.options.actionTimeout;
  }

  /** Records an event under the running step; a no-op where no step records. */
  recordEvent(event: StepEvent): void {
    this.options.recordEvent?.(event);
  }

  /** Text an event quotes from the screen, its secrets replaced: run before any clip, so no cut leaves a secret's head behind. */
  redact(text: string): string {
    return this.options.redact?.(text) ?? text;
  }

  /** Builds an operation context on a plain budget, capped by the remaining test timeout: 0 is an expired one. */
  operation(timeoutMs?: number): EngineCall {
    return this.operationWithin(this.capped(timeoutMs));
  }

  /** What an error that found nothing on this engine's screen adds (`pinnedScreenHint`), read on the diagnostic budget; empty when nothing. */
  async missHint(): Promise<string> {
    const hint = await pinnedScreenHint(this.session.windows, this.screen, () => this.operationWithin(Deadline.min(new Deadline(STEP_COUNT_BUDGET_MS), this.options.budget.deadline)));
    // A phase that ended under the listing cut the wait: it ends cancelled, not on the miss.
    if (this.signal.aborted) throw abortError(this.signal, () => cancelledError());
    return hint;
  }

  /** The reads of one wait on `deadline`: the last may run past it, up to the running phase's deadline. */
  reads(deadline: Deadline): ReadWindow {
    return new ReadWindow(deadline, this.options.budget.deadline);
  }

  /**
   * Deadline for one action-family operation on a call's own `timeout`,
   * capped by the running phase's deadline. 0 sets no deadline of its own,
   * so the phase's alone bounds it.
   */
  deadline(timeoutMs?: number): StepDeadline {
    return this.capped(stepTimeout(timeoutMs, 'the step'));
  }

  /** A deadline `timeoutMs` (default the action timeout) from now, capped by the running phase's deadline. */
  private capped(timeoutMs: number | undefined): StepDeadline {
    return new StepDeadline(timeoutMs ?? this.options.actionTimeout, this.options.budget.deadline);
  }

  /** An operation context bounded by a deadline a caller shares across steps, such as the swipes of one scroll. */
  operationWithin(deadline: Deadline): EngineCall {
    return this.readOperation(deadline.remaining());
  }

  /**
   * An operation context on `timeoutMs`, never under 1 ms: the budget a
   * `ReadWindow` hands one read. A session with no deadline leaves an
   * infinite budget, which JSON sends as `null` and `setTimeout` fires at
   * once, so the engine gets the longest timer Node keeps instead.
   */
  readOperation(timeoutMs: number): EngineCall {
    // A phase that ended for a reason of its own (a closed session, a deadline) starts nothing more, and the reason is the error:
    // an engine handed the aborted signal would answer with a bare cancellation.
    if (this.signal.aborted && isE2EError(this.signal.reason)) throw this.signal.reason;
    return {
      signal: this.signal,
      timeoutMs: Math.min(MAX_TIMER_MS, Math.max(1, timeoutMs)),
      origin: 'test',
      ...(this.screen === undefined ? {} : { screenId: this.screen }),
    };
  }

  /**
   * Refuses an action the session would refuse, before the locator is
   * resolved: an undeclared kind, or modifiers on an engine that does not
   * declare `tapModifiers`, is `UNSUPPORTED_CAPABILITY`, a `press` key
   * outside the grammar is `INVALID_ARGUMENT`. Waiting for a node the engine
   * could never act on would report it as missing instead.
   */
  private checkAction(action: LocatorAction): void {
    if (!this.session.actions.has(action.kind)) {
      if (action.kind === 'setInputFilePayloads') {
        throw new ConfigurationError(
          'UNSUPPORTED_CAPABILITY',
          `in-memory files for setInputFiles are not available on this target; update its engine${
            this.session.actions.has('setInputFiles') ? ' or pass a file path' : ''
          }`,
        );
      }
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `the "${action.kind}" action is not available on this target: its engine declares ${
          this.session.actions.size === 0 ? 'no actions' : [...this.session.actions].join(', ')
        }`,
      );
    }
    if ('modifiers' in action && action.modifiers !== undefined && !this.session.tapModifiers) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `modifiers on the "${action.kind}" action are not available on this target: its engine does not declare actions.modifiers`,
      );
    }
    if (action.kind === 'press') requireKey(action.key);
  }

  /** Refuses a pointer action the session would refuse: an undeclared kind is `UNSUPPORTED_CAPABILITY`. */
  private checkPointerAction(action: Pick<PointerAction, 'kind'>): void {
    if (!this.session.pointerActions.has(action.kind)) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `the "${action.kind}" action at a point is not available on this target: its engine declares ${
          this.session.pointerActions.size === 0
            ? 'no pointer actions'
            : [...this.session.pointerActions].join(', ')
        }`,
      );
    }
  }

  /**
   * One immediate engine resolve, retrying retryable errors within the
   * deadline. With `missingFrame: 'empty'` a retryable `FRAME_NOT_FOUND` is
   * zero matches instead: nothing under a frame that is not in the document
   * matches, and a read that promised not to wait must not wait for it. The
   * nodes come with the refs the resolve minted, so nothing reads them back.
   * A `diagnostic` resolve (`SessionCall.diagnostic`) leaves a pending
   * `error` event for the step it fails.
   */
  private async resolveOnce(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame = 'wait',
    diagnostic = false,
    signal: AbortSignal = this.signal,
  ): Promise<readonly SemanticNode[]> {
    let retried: unknown;
    const startedMs = Date.now();
    for (;;) {
      try {
        return await reads.read((timeoutMs) => {
          const operation = { ...this.readOperation(timeoutMs), signal };
          return this.session.locateNodes(expression, diagnostic ? diagnosticCall(operation) : operation);
        });
      } catch (cause) {
        // A retry the deadline cut off saw nothing new: the wait ends on the failure it was retrying.
        if (retried !== undefined && reads.cutOff(cause)) throw translateLocatorError(retried, expression);
        const engineError = asEngineError(cause);
        if (engineError?.retryable === true) {
          if (missingFrame === 'empty' && engineError.code === 'FRAME_NOT_FOUND') return [];
          if (!reads.deadline.expired()) {
            retried = cause;
            const now = Date.now();
            await sleep(Math.min(pollDelay(now - startedMs), reads.deadline.remaining(now)), signal);
            continue;
          }
        }
        throw translateLocatorError(cause, expression);
      }
    }
  }

  /**
   * Resolves exactly one match. Zero matches poll until the deadline;
   * multiple matches fail immediately with LOCATOR_AMBIGUOUS.
   */
  async resolveExactlyOne(expression: LocatorExpression, deadline: Deadline): Promise<NodeRef> {
    return (await this.resolveCounted(expression, this.reads(deadline))).node.ref;
  }

  /** `resolveExactlyOne`, timing how long it polled before the match appeared. */
  private async resolveCounted(expression: LocatorExpression, reads: ReadWindow): Promise<Resolved> {
    const { deadline } = reads;
    const startedMs = Date.now();
    // The wait as it happened: a deadline capped by the test's remaining
    // budget waited less than the action timeout, and the report says so.
    const notFound = async (cause?: unknown) => {
      // The wait as it happened, read before the diagnostic pass runs: the
      // prefix resolves below are not part of the locator's wait. A step's
      // deadline counts it from the step's start; a deadline borrowed from
      // elsewhere, such as an assertion's, has only this resolve's.
      const waitedMs = deadline instanceof StepDeadline ? deadline.elapsed() : Date.now() - startedMs;
      const lines = await this.candidateCounts(expression);
      return new TestError('LOCATOR_NOT_FOUND', withHint(`locator matched no nodes within ${describeExpression(expression)}${lines}`, await this.missHint()), {
        details: locatorDetails(expression, waitedMs),
        ...(cause === undefined ? {} : { cause }),
      });
    };
    let sampled = false;
    for (let rounds = 1; ; rounds += 1) {
      let nodes: readonly SemanticNode[];
      try {
        nodes = await this.resolveOnce(expression, reads);
      } catch (cause) {
        // A resolve the deadline cut off, after one that matched nothing, is the wait running out.
        if (sampled && reads.cutOff(cause)) throw await notFound(cause);
        throw cause;
      }
      sampled = true;
      const node = await this.singleOf(nodes, expression);
      if (node !== null) return { node, waitedMs: rounds > 1 ? Date.now() - startedMs : 0 };
      if (deadline.expired()) throw await notFound();
      await sleep(Math.min(pollDelay(Date.now() - startedMs), deadline.remaining()), this.signal);
    }
  }

  /**
   * The diagnostic on a filtered locator's failure: one immediate resolve per
   * prefix of its chain, innermost first, and how many candidates each left,
   * as the message's per-step lines. One deadline bounds the whole walk, so
   * even on mobile, where `session.locate()` ignores the operation timeout,
   * a chain whose walk cannot finish lists only the prefixes it read and says
   * so, or lists nothing when a read failed outright. The counts are read
   * after the failure, so a page that changed since can disagree with the
   * failing attempt, and the message says so.
   */
  private async candidateCounts(expression: LocatorExpression): Promise<string> {
    const spine = filterSpine(expression);
    if (spine.length === 0) return '';
    const deadline = Deadline.min(new Deadline(STEP_COUNT_BUDGET_MS), this.options.budget.deadline);
    const lines: string[] = [];
    try {
      for (const prefix of spine) {
        if (deadline.expired()) break;
        // Diagnostic: a failure an engine reported stays for the step's next read or the settle, not swallowed with a count.
        const nodes = await this.resolveOnce(prefix, new ReadWindow(deadline), 'empty', true);
        lines.push(`${describeExpression(prefix)}: ${nodes.length}`);
      }
    } catch {
      if (this.signal.aborted) throw abortError(this.signal, () => cancelledError());
      // A diagnostic read failure must not fail the failure: partial counts
      // must not read as a completed walk, so return nothing.
      return '';
    }
    if (lines.length === 0) return '';
    const stopped = lines.length < spine.length ? `, walk stopped after ${lines.length} of ${spine.length} steps` : '';
    return `; candidates left after each filter step${stopped}, counted after the failure:\n${lines.join('\n')}`;
  }

  /** Zero matches -> null; one -> the node; many -> LOCATOR_AMBIGUOUS with the per-step counts. */
  private async singleOf(nodes: readonly SemanticNode[], expression: LocatorExpression): Promise<SemanticNode | null> {
    if (nodes.length <= 1) return nodes[0] ?? null;
    const lines = await this.candidateCounts(expression);
    throw new TestError('LOCATOR_AMBIGUOUS', `locator matched ${nodes.length} nodes, expected exactly one: ${describeExpression(expression)}${lines}`, {
      details: { ...locatorDetails(expression), matches: nodes.length },
    });
  }

  /**
   * Reads one node snapshot. Zero matches poll until the action timeout, as
   * an action's resolve does, so a read of a node the app is still
   * rendering answers once it is there.
   */
  async read(expression: LocatorExpression): Promise<SemanticNode> {
    return (await this.resolveCounted(expression, this.reads(this.deadline(this.options.actionTimeout)))).node;
  }

  /** Reads every current match in order. Retries stale resolutions and treats a missing frame as empty. */
  async readAllNow(
    expression: LocatorExpression,
    reads: ReadWindow = new ReadWindow(this.deadline(this.options.actionTimeout)),
    signal?: AbortSignal,
  ): Promise<readonly SemanticNode[]> {
    return this.resolveOnce(expression, reads, 'empty', false, signal);
  }

  /**
   * Reads one node for polling surfaces; returns null while zero matches.
   * A poll that waits for absence passes `missingFrame: 'empty'`: nothing
   * under a frame that is not in the document is attached, so the sample is
   * zero matches rather than a wait for the frame.
   */
  async tryRead(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame = 'wait',
    signal?: AbortSignal,
  ): Promise<{ node: SemanticNode | null; count: number }> {
    return this.readOne(expression, reads, missingFrame, signal);
  }

  /**
   * Reads the one current match and measures how much of it is inside the
   * viewport, for `toBeInViewport`: one resolve and one measure of the ref
   * it minted, both inside `reads`, never a second observation. Zero matches
   * or a missing frame read as no node. A ref the engine reports stale, and
   * retryable, at the measure is `stale`, so the poll samples again instead
   * of reading the node as gone. An engine that cannot measure is refused
   * before the resolve, so a missing match never hides it.
   */
  async readViewport(
    expression: LocatorExpression,
    reads: ReadWindow,
    signal: AbortSignal = this.signal,
  ): Promise<{ node: SemanticNode | null; count: number; stale: boolean; intersection?: ViewportIntersection }> {
    if (!this.session.measuresViewport) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        'toBeInViewport is not available on this target: its engine does not implement measureViewportIntersection',
      );
    }
    const { node, count } = await this.readOne(expression, reads, 'empty', signal);
    if (node === null) return { node, count, stale: false };
    try {
      const intersection = await reads.read((timeoutMs) =>
        this.session.viewportIntersection(node.ref, { ...this.readOperation(timeoutMs), signal }),
      );
      return { node, count, stale: false, intersection };
    } catch (cause) {
      const engineError = asEngineError(cause);
      if (engineError?.code === 'NODE_STALE' && engineError.retryable) return { node, count, stale: true };
      throw translateLocatorError(cause, expression);
    }
  }

  /**
   * Reads the one current match at once, for `isVisible` and `isHidden`:
   * null for zero matches or a missing frame; two matches are
   * `LOCATOR_AMBIGUOUS`.
   */
  async readNow(expression: LocatorExpression): Promise<SemanticNode | null> {
    const { node } = await this.readOne(expression, new ReadWindow(this.deadline(this.options.actionTimeout)), 'empty');
    return node;
  }

  /** Resolves the one current match, as the resolve answered it. */
  private async readOne(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame,
    signal?: AbortSignal,
  ): Promise<{ node: SemanticNode | null; count: number }> {
    const node = await this.singleOf(await this.resolveOnce(expression, reads, missingFrame, false, signal), expression);
    return { node, count: node === null ? 0 : 1 };
  }

  /**
   * Performs exactly one action against exactly one match. Stale nodes are
   * re-resolved while the deadline remains; a possibly committed action is
   * never repeated. An action that itself names other nodes (dragTo) is built
   * per attempt, so its refs are re-resolved together with the source.
   */
  async perform(
    expression: LocatorExpression,
    action: LocatorAction | ActionBuilder,
    timeoutMs?: number,
  ): Promise<void> {
    await this.performUntil(expression, action, this.deadline(timeoutMs));
  }

  /** Reports whether the target engine declares this locator action. */
  supports(kind: LocatorAction['kind']): boolean {
    return this.session.actions.has(kind);
  }

  /**
   * Fills a secret into exactly one match, and hands the value over only
   * once `authorize` has cleared the node it lands on. The node is read and
   * cleared on every resolve, so a match that went stale and resolved again
   * is checked again before the value is handed over.
   */
  async fillSecret(
    expression: LocatorExpression,
    authorize: (node: SemanticNode) => Promise<string>,
    timeoutMs?: number,
  ): Promise<void> {
    this.checkAction({ kind: 'fill', value: '', sensitive: true });
    await this.performUntil(
      expression,
      async (_deadline, node) => ({ kind: 'fill', value: await authorize(node), sensitive: true }),
      this.deadline(timeoutMs),
    );
  }

  /**
   * Scrolls a container to an edge within one deadline: the node `expression`
   * names, or the screen's container when there is none. A scroll that ran
   * out of budget (an engine timeout, or input that may have landed) did not
   * reach the edge; an engine stops a little before the deadline, so that is
   * said whether or not it has passed, with the engine's reason, which tells
   * a list still moving from a stuck read, and names the step's timeout
   * rather than the time the engine took. Only the scroll's own failure is
   * read that way: a locate or a first observation that ran out stays what
   * it was.
   */
  async scrollTo(expression: LocatorExpression | undefined, edge: ScrollEdge, timeoutMs?: number): Promise<void> {
    const action = { kind: 'scrollTo', edge } as const;
    this.checkAction(action);
    const deadline = this.deadline(timeoutMs);
    const target = expression === undefined ? '' : `: ${describeExpression(expression)}`;
    const notReached = (cause: unknown): TestError | undefined => {
      const engineError = asEngineError(cause);
      if (engineError?.code !== 'OPERATION_TIMEOUT' && engineError?.code !== 'ACTION_MAY_HAVE_COMMITTED') return undefined;
      return new TestError('ACTION_FAILED', `scrollTo('${edge}') did not reach the edge within ${deadline.endsAt - deadline.startedAt}ms (${engineError.message})${target}`, { cause });
    };
    if (expression === undefined) await this.scrollScreenTo(action, deadline, notReached);
    else await this.performUntil(expression, action, deadline, notReached);
  }

  /**
   * The screen's `scrollTo`: on the observation root, observing first when
   * none has named it, recorded as an engine event like a node action.
   */
  private async scrollScreenTo(
    action: Extract<LocatorAction, { kind: 'scrollTo' }>,
    deadline: Deadline,
    notReached: (cause: unknown) => TestError | undefined,
  ): Promise<void> {
    const startedAt = timestamp();
    const startedMs = Date.now();
    const fail = (failure: Error & { readonly code: string }): never => {
      this.recordEvent({
        kind: 'engine',
        name: action.kind,
        startedAt,
        durationMs: Date.now() - startedMs,
        status: this.signal.aborted ? 'cancelled' : 'failed',
        code: failure.code,
        detail: `scrollTo ${action.edge} on the screen`,
      });
      throw failure;
    };
    let root: NodeRef;
    try {
      root = await this.session.rootRef(this.operationWithin(deadline));
    } catch (cause) {
      return fail(translateLocatorError(cause));
    }
    if (deadline.expired()) return fail(this.lateAction(action.kind, 'the screen'));
    try {
      await this.session.perform(root, action, this.operationWithin(deadline));
    } catch (cause) {
      return fail(notReached(cause) ?? translateLocatorError(cause));
    }
    this.recordEvent({
      kind: 'engine',
      name: action.kind,
      startedAt,
      durationMs: Date.now() - startedMs,
      status: 'passed',
      detail: `scrollTo ${action.edge} on the screen`,
    });
  }

  /** Performs one pointer action at a viewport point, with no node behind it. */
  async performAt(point: ScreenPoint, action: ScreenPointerAction, timeoutMs?: number): Promise<void> {
    this.checkPointerAction(action);
    const deadline = this.deadline(timeoutMs);

    if (!('target' in action)) {
      const [at] = await this.inPixels([point], deadline);
      await this.dispatchAt(at, action, deadline);
      return;
    }
    const [from, to] = await this.inPixels([point, action.target], deadline);
    await this.dispatchAt(from, { ...action, target: to }, deadline);
  }

  /** The points in CSS pixels, with one viewport read if any of them is a percentage. */
  private async inPixels<const P extends readonly ScreenPoint[]>(points: P, deadline: Deadline): Promise<InPixels<P>> {
    if (points.every(isPixelPoint)) return points as InPixels<P>;
    const viewport = await this.viewport(deadline);
    return points.map((point) => resolveScreenPoint(point, viewport)) as InPixels<P>;
  }

  /** The viewport size, read from one screen observation. */
  async viewport(deadline: Deadline): Promise<ViewportSize> {
    return (await this.session.observe(this.operationWithin(deadline))).viewport;
  }

  /**
   * Performs one pointer action at an offset from the origin of exactly one
   * match (`SemanticNode.origin`, else its box's top-left corner): the node
   * is scrolled into view when the engine can, then its box is read and the
   * pointer dispatched at the point, with no node behind the gesture. The node has to be visible with a box within
   * the deadline. A hidden match that needs intervention fails immediately
   * with the engine's reason. Other missing boxes time out as LOCATOR_NOT_FOUND.
   */
  async performWithin(
    expression: LocatorExpression,
    offset: ViewportPoint,
    action: PointerAction,
    timeoutMs?: number,
  ): Promise<void> {
    this.checkPointerAction(action);
    const deadline = this.deadline(timeoutMs);
    if (this.session.actions.has('scrollIntoView')) {
      await this.performUntil(expression, { kind: 'scrollIntoView' }, deadline);
    }
    let origin: ViewportPoint | undefined;
    await pollReads({
      deadline,
      signal: this.signal,
      negated: false,
      reads: this.reads(deadline),
      evaluate: async (reads) => {
        // A box read at the deadline could never be tapped: skip the read so the wait ends as LOCATOR_NOT_FOUND.
        if (deadline.expired()) return false;
        const { node } = await this.tryRead(expression, reads);
        if (node?.states?.hidden === true && node.hiddenReason !== undefined) {
          throw translateLocatorError(new EngineError('NOT_ACTIONABLE', node.hiddenReason, { retryable: false }), expression);
        }
        if (!isNodeVisible(node) || node.rect === undefined) return false;
        origin = node.origin ?? node.rect;
        return true;
      },
      onTimeout: (cause) =>
        new TestError('LOCATOR_NOT_FOUND', `locator did not become visible with a box to act within: ${describeExpression(expression)}`, {
          details: locatorDetails(expression, deadline.elapsed()),
          ...(cause === undefined ? {} : { cause }),
        }),
    });
    // pollReads returns only once `evaluate` answered true, which set `origin`.
    const at = origin!;
    await this.dispatchAt({ x: at.x + offset.x, y: at.y + offset.y }, action, deadline);
  }

  /** The failure of an action that was not sent: its phase was cancelled, or its deadline passed first. */
  private lateAction(kind: string, target: string): Error & { readonly code: string } {
    if (!this.signal.aborted) return lateAction(kind, target);
    return isE2EError(this.signal.reason) ? this.signal.reason : cancelledError();
  }

  /** One pointer dispatch within a deadline, its engine error translated to the public taxonomy. */
  private async dispatchAt(point: ViewportPoint, action: PointerAction, deadline: Deadline): Promise<void> {
    const startedAt = timestamp();
    const startedMs = Date.now();
    const record = (status: StepEvent['status'], code?: string): void =>
      this.recordEvent({
        kind: 'engine',
        name: action.kind,
        startedAt,
        durationMs: Date.now() - startedMs,
        status,
        ...(code === undefined ? {} : { code }),
        detail: `${action.kind} at (${Math.round(point.x)}, ${Math.round(point.y)})`,
      });
    if (deadline.expired()) {
      const failure = this.lateAction(action.kind, `(${Math.round(point.x)}, ${Math.round(point.y)})`);
      record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
      throw failure;
    }
    try {
      await this.session.performAt(point, action, this.operationWithin(deadline));
    } catch (cause) {
      const failure = translateLocatorError(cause);
      record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
      throw failure;
    }
    record('passed');
  }

  /** Types `text` into whatever holds focus on this engine's screen, for `screen.keyboard.type`. */
  async typeText(text: string, timeoutMs?: number): Promise<void> {
    this.requireKeyboard('keyboard.type');
    await this.session.keyboard.type(text, { replace: false }, this.operationWithin(this.deadline(timeoutMs)));
  }

  /** Sends one key to whatever holds focus on this engine's screen, for `screen.keyboard.press`. */
  async pressKey(key: string, timeoutMs?: number): Promise<void> {
    this.requireKeyboard('keyboard.press');
    requireKey(key, keyLabel(key));
    await this.session.keyboard.press(key, this.operationWithin(this.deadline(timeoutMs)));
  }

  /** Hides the on-screen keyboard, for `screen.keyboard.dismiss` on an engine that has one. */
  async dismissKeyboard(timeoutMs?: number): Promise<void> {
    await this.session.keyboard.dismiss(this.operationWithin(this.deadline(timeoutMs)));
  }

  private requireKeyboard(api: string): void {
    if (this.session.verbs.has('typeText')) return;
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} is not available on this target: its engine declares no keyboard`);
  }

  /**
   * Focuses exactly one match, then types through the engine's keyboard so
   * the app receives key events: `fill` sets the value without them.
   * Composed from the `focus` action and the `keyboard` capability, so the
   * engine contract does not grow. Each entry of `chunks` is one
   * `keyboard.type` call, `delayMs` apart, and the whole sequence shares one
   * action deadline: a pause is cut at the deadline and a keystroke is never
   * sent past it, so a slow engine cannot stretch the action beyond its
   * budget. The focus retries a stale node like any action; the typing never
   * does, because a keystroke may already have landed.
   */
  async pressSequentially(
    expression: LocatorExpression,
    chunks: readonly string[],
    delayMs: number,
    timeoutMs?: number,
  ): Promise<void> {
    this.checkAction({ kind: 'focus' });
    if (!this.session.verbs.has('typeText')) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        'pressSequentially is not available on this target: its engine declares no keyboard',
      );
    }
    const deadline = this.deadline(timeoutMs);
    await this.performUntil(expression, { kind: 'focus' }, deadline);
    const timedOut = (typed: number): TestError =>
      new TestError(
        'ACTION_FAILED',
        `operation timed out after typing ${typed} of ${chunks.length} characters: ${describeExpression(expression)}`,
      );
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) {
        // A pause the deadline cuts short ends the typing by itself. Reading
        // the clock after the sleep would not: a timer may fire a hair early,
        // and one more character would go out past the budget.
        const remaining = deadline.remaining();
        const cut = remaining < delayMs;
        await sleep(cut ? remaining : delayMs, this.signal);
        if (cut) throw timedOut(index);
      }
      if (deadline.expired()) throw timedOut(index);
      try {
        await this.session.keyboard.type(chunk, { replace: false }, this.operationWithin(deadline));
      } catch (cause) {
        throw translateLocatorError(cause, expression);
      }
    }
  }

  /**
   * `perform` within a deadline a caller shares across steps, such as the
   * swipes of one scroll. `performFailure` reads a failure of the perform
   * itself, never of the locate before it; `undefined` leaves it to the usual
   * translation.
   */
  async performUntil(
    expression: LocatorExpression,
    action: LocatorAction | ActionBuilder,
    deadline: Deadline,
    performFailure?: (cause: unknown) => (Error & { readonly code: string }) | undefined,
  ): Promise<void> {
    if (typeof action !== 'function') this.checkAction(action);
    const startedAt = timestamp();
    const startedMs = Date.now();
    let stale = 0;
    const reads = this.reads(deadline);
    for (;;) {
      const { node, waitedMs } = await this.resolveCounted(expression, reads);
      const { ref } = node;
      const resolved = typeof action === 'function' ? await action(deadline, node) : action;
      const record = (status: StepEvent['status'], code?: string): void =>
        this.recordAction({ node, kind: resolved.kind, startedAt, startedMs, waitedMs, stale, status, code });
      if (deadline.expired()) {
        const failure = this.lateAction(resolved.kind, describeExpression(expression));
        record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
        throw failure;
      }
      try {
        await this.session.perform(ref, resolved, this.operationWithin(deadline));
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (
          engineError?.code === 'NODE_STALE' &&
          engineError.retryable &&
          !deadline.expired()
        ) {
          stale += 1;
          continue;
        }
        const failure = performFailure?.(cause) ?? translateLocatorError(cause, expression);
        record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
        throw failure;
      }
      record('passed');
      return;
    }
  }

  /**
   * Records one performed action as an `engine` event: the node it landed
   * on as the resolve answered it (no engine call), how long the node took
   * to appear, and how many times it went stale under the action.
   */
  private recordAction(action: {
    readonly node: SemanticNode;
    readonly kind: string;
    readonly startedAt: string;
    readonly startedMs: number;
    readonly waitedMs: number;
    readonly stale: number;
    readonly status: StepEvent['status'];
    readonly code: string | undefined;
  }): void {
    if (this.options.recordEvent === undefined) return;
    const notes = [
      ...(action.waitedMs > 0 ? [`appeared after ${action.waitedMs}ms`] : []),
      ...(action.stale > 0 ? [`went stale ${action.stale}x`] : []),
    ];
    const target = describeNode(action.node, (text) => this.redact(text));
    const detail = [action.kind, target, notes.length === 0 ? undefined : `(${notes.join(', ')})`].filter((part) => part !== undefined).join(' ');
    this.recordEvent({
      kind: 'engine',
      name: action.kind,
      startedAt: action.startedAt,
      durationMs: Date.now() - action.startedMs,
      status: action.status,
      ...(action.code === undefined ? {} : { code: action.code }),
      detail,
    });
  }
}

/** A located node as a report line names it, `button "Add"`, each label redacted before it is bounded. */
function describeNode(node: SemanticNode, redact: (text: string) => string): string {
  const field = (value: string | undefined): string | undefined => {
    const text = value === undefined ? '' : redact(value.replace(/\s+/g, ' ').trim());
    return text === '' ? undefined : text;
  };
  return targetLabel(obj({
    role: node.role,
    name: field(node.name),
    text: field(node.text),
    placeholder: field(node.attributes?.['placeholder']),
    testId: field(node.testId),
  }));
}

/**
 * The facts of a locator failure the report keeps beside the message: the
 * locator as written, what it asked for, and how long it actually waited, in ms.
 */
export function locatorDetails(expression: LocatorExpression, waitedMs?: number): ErrorDetails {
  return {
    locator: describeExpression(expression),
    ...expressionHints(expression),
    ...(waitedMs === undefined ? {} : { waitedMs }),
  };
}

/**
 * The failure of an action whose deadline passed before it was sent. A read
 * may finish past its deadline so its result is classed right; an action
 * never starts past it.
 */
function lateAction(kind: string, target: string): TestError {
  return new TestError('ACTION_FAILED', `operation timed out before the ${kind} was sent: ${target}`);
}

/** Translates an engine error into the runner-owned public taxonomy. */
export function translateLocatorError(cause: unknown, expression?: LocatorExpression): E2EError {
  const suffix = expression === undefined ? '' : `: ${describeExpression(expression)}`;
  return translateEngineError(cause, suffix);
}
