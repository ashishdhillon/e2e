/**
 * What `extend()` gives each screen of a Chromium handle: its page calls
 * (`evaluate`, `webMcp`), `waitForURL`, history, keyboard and mouse, and its
 * selector queries, each on the screen's own tab whichever one is shown.
 */

import {
  EngineError,
  isE2EError,
  keyLabel,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  validateJsonValue,
  type EngineCall,
  type EngineStepBudget,
  type EngineStepFactory,
  type JsonValue,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { ActionOptions } from '@e2e-dev/core';
import { compileEvaluation, decodeEvaluation, pageFunctionSource } from '../evaluation.ts';
import type { WebExtension, WebKeyboard, WebMouse, WebScreenMembers, WebTypeOptions } from '../fixtures.ts';
import { waitForUrlStep } from '../page-reads.ts';
import { selectorQueries } from '../page-members.ts';
import { askModelContext, webMcpAnswer, webMcpOf, type PageCall, type ReadyAnswer } from '../webmcp.ts';
import { classifyCdpInputError, isDisconnectedError, isNavigationRaceError, PageScriptError, translateCdpError } from './errors.ts';
import type { CdpPage } from './page.ts';
import type { ChromiumSurface, ChromiumTabTarget } from './surface.ts';

/** How many times a WebMCP listing starts over when the page replaced its document under it. */
const LISTING_RETRIES = 3;

/** Whether a failure says the page replaced the document a call ran in. */
function raced(cause: unknown, page: CdpPage, generation: number): boolean {
  return page.generation !== generation || isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE');
}

/** A tab that closes under test code is the browser's failure, not the test's, as it is under any other engine. */
function evaluationFailure(cause: unknown, label: string): Error {
  if (cause instanceof EngineError || isE2EError(cause)) return translateCdpError(cause, label);
  if (isDisconnectedError(cause)) return new EngineError('ENGINE_FAILURE', `${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
  if (isNavigationRaceError(cause)) return new EngineError('ENGINE_FAILURE', `${label} failed: the page navigated during evaluation`, { retryable: false, cause });
  return translateCdpError(cause, label);
}

/** Evaluates test code on the step's tab. */
function evaluation(surface: ChromiumSurface, step: EngineStepFactory): WebScreenMembers['evaluate'] {
  const evaluate = step({ name: 'screen.evaluate' }, async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
    const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
    validateJsonValue(arg, 'evaluate argument');
    const compiled = compileEvaluation(source, arg !== undefined);
    const report = await surface.guard(call, 'evaluate', (operation) => surface.onTab(operation, async ({ page }) => {
      try {
        return await page.evaluateMainWorld<string>(page.mainFrame, compiled, [arg], true);
      } catch (cause) {
        // The boundary catches what the test's code throws; a throw past it means the page broke what the boundary needs.
        if (cause instanceof PageScriptError) throw new TestError('EVALUATE_FAILED', `evaluate failed: ${cause.message}`, { cause });
        throw cause;
      }
    }), evaluationFailure);
    return decodeEvaluation(report) as JsonValue;
  });
  return evaluate as WebScreenMembers['evaluate'];
}

/** A history step on the step's tab, through `acted` so a traced run keeps the screen it led to. */
function historyStep(surface: ChromiumSurface, step: EngineStepFactory, name: string, run: (page: CdpPage, call: EngineCall) => Promise<unknown>) {
  return step<[options?: ActionOptions], void>({ name, timeout: (options) => timeoutOption(options) ?? 'navigation' }, async (call, options) => {
    rejectUnknownOptions(name, options, ['timeout']);
    await surface.acted(call, surface.guard(call, 'navigation', (operation) => surface.navigating(operation, (page) => run(page, operation))));
  });
}

/** Typing with a delay between keys, which asks for time on top of the action. */
function paced(options: unknown): boolean {
  const delay = typeof options === 'object' && options !== null ? (options as { readonly delay?: unknown }).delay : undefined;
  return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
}

/** Sends one key, refusing a name the keyboard has no key for as the test's mistake, not the engine's. */
async function sendKey(api: string, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (cause) {
    if (cause instanceof Error && (cause.message.startsWith('Unknown key ') || cause.message.startsWith('Unknown modifier '))) {
      throw new TestError('INVALID_ARGUMENT', `${api}: Unknown key; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`);
    }
    throw cause;
  }
}

/** How one input step of a tab is recorded and checked, and what it sends. */
interface TabInput<Args extends unknown[]> {
  readonly label?: (...args: Args) => string;
  readonly timeout?: (...args: Args) => EngineStepBudget | undefined;
  readonly check?: (...args: Args) => void;
  readonly send: (tab: ChromiumTabTarget, signal: AbortSignal, ...args: Args) => Promise<void>;
}

/** Each input is dispatched to the tab named by its step, or the shown tab. */
function tabInput(surface: ChromiumSurface, step: EngineStepFactory) {
  return <Args extends unknown[]>(name: string, { label, timeout, check, send }: TabInput<Args>) =>
    step<Args, void>({ name: `screen.${name}`, ...(label === undefined ? {} : { label }), ...(timeout === undefined ? {} : { timeout }) }, async (call, ...args) => {
      check?.(...args);
      await surface.acted(call, surface.guard(call, name, (operation) => surface.onTab(operation, (tab) => send(tab, operation.signal, ...args)), (cause, failed) => classifyCdpInputError(cause, failed, true)));
    });
}

/** Keys on the step's tab. */
function tabKeyboard(surface: ChromiumSurface, step: EngineStepFactory): WebKeyboard {
  const input = tabInput(surface, step);
  const plainText = (value: unknown, method: string): void => {
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
  };
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  return {
    press: input<[key: string, options?: ActionOptions]>('keyboard.press', {
      label: keyLabel,
      timeout: (_key, options) => timeoutOption(options),
      check: (key, options) => {
        plainText(key, 'press');
        rejectUnknownOptions('screen.keyboard.press', options, ['timeout']);
      },
      send: ({ page }, signal, key) => sendKey('screen.keyboard.press', () => page.keyboard.press(key, { signal })),
    }),
    down: input<[key: string]>('keyboard.down', { label: keyLabel, check: (key) => plainText(key, 'down'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.down', () => page.keyboard.down(key)) }),
    up: input<[key: string]>('keyboard.up', { label: keyLabel, check: (key) => plainText(key, 'up'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.up', () => page.keyboard.up(key)) }),
    type: input<[text: string, options?: WebTypeOptions]>('keyboard.type', {
      label: charsLabel,
      // A delay per character can outlast the action timeout: paced typing gets the test's.
      timeout: (_text, options) => timeoutOption(options) ?? (paced(options) ? 'test' : 'action'),
      check: (text, options) => {
        plainText(text, 'type');
        rejectUnknownOptions('screen.keyboard.type', options, ['delay', 'timeout']);
        const delay = options?.delay ?? 0;
        if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', `screen.keyboard.type({ delay }) takes a number of milliseconds`);
      },
      send: ({ page }, signal, text, options) => page.keyboard.type(text, { delay: options?.delay ?? 0, signal }),
    }),
    insertText: input<[text: string]>('keyboard.insertText', { label: charsLabel, check: (text) => plainText(text, 'insertText'), send: ({ page }, _signal, text) => page.keyboard.insertText(text) }),
  };
}

/** Pointer input on the step's tab. */
function tabMouse(surface: ChromiumSurface, step: EngineStepFactory): WebMouse {
  const input = tabInput(surface, step);
  return {
    move: input<[x: number, y: number]>('mouse.move', { send: ({ page }, signal, x, y) => page.mouse.move(x, y, { signal }) }),
    wheel: input<[deltaX: number, deltaY: number]>('mouse.wheel', { send: ({ page }, _signal, deltaX, deltaY) => page.mouse.wheel(deltaX, deltaY) }),
    down: input<[]>('mouse.down', { send: ({ page }) => page.mouse.down() }),
    up: input<[]>('mouse.up', { send: ({ page }) => page.mouse.up() }),
  };
}

/** Asks the page's main frame for its WebMCP tools, and calls one given `call`. */
async function ask(page: CdpPage, label: string, call: PageCall | null): Promise<ReadyAnswer> {
  return webMcpAnswer(await page.evaluateMainWorld(page.mainFrame, askModelContext, [call]), label);
}

/** The tools of `page`, read again once a document the page loaded on its own has loaded. */
async function listTools(page: CdpPage, operation: EngineCall, label: string): Promise<ReadyAnswer> {
  const deadline = Date.now() + operation.timeoutMs;
  for (let tries = 0; ; tries += 1) {
    const generation = page.generation;
    const beforeLoader = page.frame(page.mainFrame)?.loaderId;
    try {
      return await ask(page, label, null);
    } catch (cause) {
      if (!raced(cause, page, generation) || operation.signal.aborted || tries + 1 >= LISTING_RETRIES) throw cause;
      await page.waitForLoadState('load', Math.max(1, deadline - Date.now()), operation.signal, page.generation === generation ? beforeLoader : undefined).catch(() => undefined);
      if (Date.now() >= deadline) {
        throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms while the page replaced its document`, { retryable: false, cause });
      }
    }
  }
}

/** Calls a tool; a document the tool sends the page to loads before the failure is thrown. */
async function callTool(page: CdpPage, operation: EngineCall, label: string, call: PageCall): Promise<ReadyAnswer> {
  const deadline = Date.now() + operation.timeoutMs;
  const generation = page.generation;
  const beforeLoader = page.frame(page.mainFrame)?.loaderId;
  try {
    return await ask(page, label, call);
  } catch (cause) {
    if (raced(cause, page, generation) && !operation.signal.aborted) {
      await page.waitForLoadState('load', Math.max(1, deadline - Date.now()), operation.signal, page.generation === generation ? beforeLoader : undefined).catch(() => undefined);
    }
    throw cause;
  }
}

/**
 * What `extend()` gives each screen and the keyboard: the screen's page
 * calls, history, mouse, selector queries and `waitForURL`, and keys by the
 * names the keyboard knows.
 */
export function chromiumScreenHooks(surface: ChromiumSurface, resolveUrl: (url: string) => string) {
  return {
    screen: (screen: ScreenScope, step): Omit<WebScreenMembers, 'url' | 'keyboard'> => ({
      evaluate: evaluation(surface, step),
      reload: historyStep(surface, step, 'screen.reload', (page, call) => page.reload({ waitUntil: 'load', timeoutMs: call.timeoutMs, signal: call.signal })),
      forward: historyStep(surface, step, 'screen.forward', (page, call) => page.forward({ waitUntil: 'load', timeoutMs: call.timeoutMs, signal: call.signal })),
      mouse: tabMouse(surface, step),
      webMcp: webMcpOf(step, {
        run: (call, label, work, translate) => surface.guard(call, label, (operation) => surface.onTab(operation, async (tab) => {
          try {
            return await work({
              list: (listLabel) => listTools(tab.page, operation, listLabel),
              call: (callLabel, pageCall) => callTool(tab.page, operation, callLabel, pageCall),
            }, operation);
          } catch (cause) {
            if (tab.closed()) throw new TestError('ACTION_FAILED', `${label}: the tab closed`, { cause });
            throw cause;
          }
        }), translate),
        translate: translateCdpError,
        isNavigationRace: isNavigationRaceError,
      }),
      ...selectorQueries(screen),
      waitForURL: waitForUrlStep((call) => surface.screens.url(call), step, resolveUrl),
    }),
    keyboard: (_core, step) => tabKeyboard(surface, step),
  } satisfies Pick<WebExtension, 'screen' | 'keyboard'>;
}
