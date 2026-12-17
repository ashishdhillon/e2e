/**
 * A `screen` over an in-memory engine for unit tests of the locator tier: the
 * engine is whatever `locate`, `observe`, `perform`, `performAt`, `viewportIntersection`, and `keyboard` the test
 * hands in, wired through the real `LocatorEngine` and `createScreen` with a
 * `StepRecorder` the test reads back. `createScreenFixture` (screen-fixture.ts)
 * is the preset over a fixed node list.
 */

import {
  defineEngine,
  type EngineCall,
  type EngineKeyboard,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorActionKind,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type ViewportPoint,
  type ViewportIntersection,
} from '@e2e-dev/core/lib/engine/index';
import { KNOWN_LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/contract';
import { prepareObservation } from '@e2e-dev/core/lib/agent/observation';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { createScreen } from '@e2e-dev/core/lib/locator/screen';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { ScreenScope } from '@e2e-dev/core/lib/types';
import { openEngineSession } from './engine-session.ts';
import { startWith } from './fake-engine.ts';

export interface ScreenOverOptions {
  /** Answers every `locate`, with the call it runs under. */
  readonly locate: (expression: LocatorExpression, call: EngineCall) => readonly SemanticNode[] | Promise<readonly SemanticNode[]>;
  /** Answers every `observe`; the root's ref is what a viewport swipe is addressed to. */
  readonly observe: () => EngineSnapshot | Promise<EngineSnapshot>;
  /** Receives every node action with the call it runs under; without it the engine declares no actions. */
  readonly perform?: (ref: NodeRef, action: LocatorAction, call: EngineCall) => void | Promise<void>;
  /** Action kinds the engine declares with `perform`; default every kind. */
  readonly actions?: readonly LocatorActionKind[];
  /** Receives every pointer action at a viewport point; with it the engine declares the `tap` pointer action. */
  readonly performAt?: (point: ViewportPoint, action: PointerAction) => void | Promise<void>;
  /** Answers every `measureViewportIntersection`; without it the engine declares none. */
  readonly viewportIntersection?: (ref: NodeRef) => ViewportIntersection | Promise<ViewportIntersection>;
  /** The keyboard the engine declares, if any. */
  readonly keyboard?: EngineKeyboard;
  /** Returns a screenshot's PNG bytes, or throws `UNSUPPORTED_CAPABILITY` for a full page it cannot take; without it the engine declares no artifacts. */
  readonly screenshot?: (options: EngineScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  /** The attempt's artifact directory, where the session writes each screenshot; `screenshot` needs one. */
  readonly artifactsDir?: string;
  /** Told the relative path of every artifact the screen registers. */
  readonly registered?: (relativePath: string) => void;
  /** Whether the engine declares `actions.modifiers`; default not. */
  readonly modifiers?: boolean;
  /** Action and assertion timeout in milliseconds. */
  readonly timeoutMs: number;
  /** The attempt's deadline in milliseconds, which caps every step's; default 10000. */
  readonly attemptMs?: number;
  /** The attempt's signal; aborting it cancels the running step. Default one that never aborts. */
  readonly signal?: AbortSignal;
}

/** A screen, the locator engine under it, and the recorder of its steps, over the engine `options` describe. */
export async function screenOver(options: ScreenOverOptions): Promise<{ screen: ScreenScope; steps: StepRecorder; engine: LocatorEngine }> {
  const { perform, performAt, screenshot, viewportIntersection } = options;
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'fake',
    start: startWith({
      observe: async () => options.observe(),
      locate: async (expression, call) => options.locate(expression, call),
      ...(perform === undefined
        ? {}
        : {
            actions: { kinds: options.actions ?? KNOWN_LOCATOR_ACTION_KINDS, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) },
            perform: async (ref: NodeRef, action: LocatorAction, call: EngineCall) => {
              await perform(ref, action, call);
            },
          }),
      ...(performAt === undefined
        ? {}
        : {
            pointerActions: { kinds: ['tap'] as const },
            performAt: async (point: ViewportPoint, action: PointerAction) => {
              await performAt(point, action);
            },
          }),
      ...(viewportIntersection === undefined ? {} : { measureViewportIntersection: async (ref: NodeRef) => viewportIntersection(ref) }),
      ...(options.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      ...(screenshot === undefined
        ? {}
        : { artifacts: { screenshot: async (screenshotOptions: EngineScreenshotOptions) => new Blob([new Uint8Array(await screenshot(screenshotOptions))], { type: 'image/png' }) } }),
    }),
  });
  const steps = new StepRecorder('attempt');
  const signal = options.signal ?? new AbortController().signal;
  const locatorEngine = LocatorEngine.create({
    session: await openEngineSession(engine, options.artifactsDir === undefined ? {} : { artifactsDir: options.artifactsDir }),
    budget: new AttemptBudget(signal, new Deadline(options.attemptMs ?? 10_000)),
    runId: 'run',
    attemptId: 'attempt',
    actionTimeout: options.timeoutMs,
    assertionTimeout: options.timeoutMs,
  });
  const screen = createScreen({
    engine: locatorEngine,
    steps,
    secrets: { resolve: async () => 'plaintext' },
    artifacts: { dir: options.artifactsDir ?? '', register: (_kind, relativePath) => {
        options.registered?.(relativePath);
        return relativePath;
      }, link: (url) => url },
    renderTree: (observation) =>
      prepareObservation(observation, { redact: (text) => text, redactCut: (text) => text, maxBytes: 64_000 }).text,
  });
  return { screen, steps, engine: locatorEngine };
}
