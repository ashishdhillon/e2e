/**
 * The change wait an agent action arms before the next settled look. During
 * cached replay, a key that only moves the caret in the text field that
 * already holds focus arms none: its effect shows on the first capture, and a
 * key with nowhere to go (`Shift+End` at the end of the text) would otherwise
 * cost the whole window, while replay's relocation and end-state polling still
 * wait for any delayed control. A replayed tab switch can also show its
 * effect in the active tab alone. Other actions wait for a shape change so a
 * delayed render (such as a debounced selection toolbar) is read before the
 * next look returns.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type LocatorAction, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { ExecutorObservation, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { AgentCacheContext, ClaimedKey } from '@e2e-dev/core/lib/cache/context';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import { buildTraceEntry, type ActionTrace, type RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** How long after an action the fake app renders its effect: well inside the change wait, well past a held-still look. */
const RENDER_DELAY_MS = 400;
/** Page URL reported by the fake app and recorded on the trace. */
const EDITOR_URL = 'https://fixture.test/editor';

interface Field {
  readonly role?: string;
  readonly focused?: boolean;
  readonly expanded?: boolean;
  readonly readonly?: boolean;
}

interface FakeApp {
  readonly engine: ReturnType<typeof defineEngine>;
  /** Milliseconds between the first action returning and the second action starting. */
  readonly betweenMs: () => number;
  /** Whether the delayed "Saved" status had already been observed when the second action started. */
  readonly sawSavedBeforeFollowUp: () => boolean;
}

/**
 * An app with one text field and a Save button. `reacts` decides whether the
 * first action renders a "Saved" status `RENDER_DELAY_MS` after it returns; a
 * tap on Save renders a "Done" status so a cached replay can verify its end
 * anchor.
 */
function app(field: Field, reacts: (action: LocatorAction) => boolean): FakeApp {
  let renderedAt: number | undefined;
  let savedObserved = false;
  let done = false;
  let firstEndedAt: number | undefined;
  let followUpDelayMs = 0;
  let savedBeforeFollowUp = false;
  const editor: SemanticNode = {
    ref: { id: 'editor', revision: '' },
    role: field.role ?? 'textbox',
    text: 'release approved',
    states: {
      ...(field.focused === true ? { focused: true } : {}),
      ...(field.expanded === undefined ? {} : { expanded: field.expanded }),
      ...(field.readonly === true ? { readonly: true } : {}),
    },
  };
  const save: SemanticNode = { ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' };
  const status: SemanticNode = { ref: { id: 'status', revision: '' }, role: 'status', text: 'Saved' };
  const finished: SemanticNode = { ref: { id: 'done', revision: '' }, role: 'status', text: 'Done' };
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        const nodes: SemanticNode[] = [editor, save];
        if (renderedAt !== undefined && Date.now() >= renderedAt) {
          savedObserved = true;
          nodes.push(status);
        }
        if (done) nodes.push(finished);
        return snapshot(nodes, { location: EDITOR_URL });
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref, action) => {
        if (firstEndedAt !== undefined && ref.id === 'save' && action.kind === 'tap') {
          followUpDelayMs = Date.now() - firstEndedAt;
          savedBeforeFollowUp = savedObserved;
          done = true;
          return;
        }
        if (reacts(action)) renderedAt = Date.now() + RENDER_DELAY_MS;
        firstEndedAt = Date.now();
      },
    }),
  });
  return {
    engine,
    betweenMs: () => followUpDelayMs,
    sawSavedBeforeFollowUp: () => savedBeforeFollowUp,
  };
}

/** A read-only cache context that always serves `trace` as a hit for one step. */
function cachedTrace(trace: ActionTrace): AgentCacheContext {
  const keyHash = 'a'.repeat(64);
  const entry = buildTraceEntry(trace);
  const claim: ClaimedKey = {
    keyHash,
    context: {
      cacheSchema: 'trace-1',
      policyVersion: 'conservative/6',
      project: 'p'.repeat(64),
      platform: 'custom',
      engineName: 'fake',
      appIdentity: 'i'.repeat(64),
      agentContextDigest: 'c'.repeat(64),
    },
    step: {
      testId: 'test',
      targetId: 'fake',
      instructionDigest: instructionDigest('edit the document'),
      paramsDigest: paramsDigest(undefined),
      callIndex: 0,
      agent: 'default',
    },
  };
  return {
    mode: 'read-only',
    store: {
      writable: false,
      read: async () => ({ status: 'hit', entry, bytes: 1 }),
      write: async () => undefined,
    },
    replayEligible: true,
    strict: { advice: 're-record', recordAdvice: 'record' },
    claimKey: () => claim,
    staged: [],
  };
}

/** Replays the actions followed by a tap on Save and verifies the Done anchor. */
async function replayAndSave(engine: FakeApp['engine'], actions: readonly RecordedAction[]): Promise<void> {
  const trace: ActionTrace = {
    startPath: EDITOR_URL,
    actions: [
      ...actions,
      { name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } },
    ],
    endAnchors: [{ role: 'status', text: 'Done' }],
    summary: 'done',
    executor: { name: 'test' },
  };
  const { fixtures } = await attemptFixtures(engine, {
    cache: cachedTrace(trace),
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep() {
              throw new Error('expected cached replay to finish without invoking the live executor');
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
}

/** Replays `first` followed by a tap on Save through the trace cache. */
async function replayAfter(
  fake: FakeApp,
  first: RecordedAction,
): Promise<{ readonly betweenMs: number; readonly sawSaved: boolean }> {
  await replayAndSave(fake.engine, [first]);
  return { betweenMs: fake.betweenMs(), sawSaved: fake.sawSavedBeforeFollowUp() };
}

/** The same Save button exists on every tab. Only the active tab tells them apart. */
async function tabReplay(
  initial: number | undefined,
  observed: readonly (number | undefined)[],
  options: { popup?: boolean; live?: boolean; counts?: readonly number[]; loading?: boolean } = {},
): Promise<number> {
  let switched = false;
  let done = false;
  let captures = 0;
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      screens: {
        list: async () => ({ screens: ['one', 'two', 'three'].map((id) => ({ id, title: id })) }),
        focus: async () => { switched = true; },
        close: async () => undefined,
      },
      observe: async () => {
        if (switched && !done) captures += 1;
        const active = switched ? observed[Math.min(captures, observed.length) - 1] : initial;
        const count = options.counts?.[captures - 1] ?? 3;
        const nodes: SemanticNode[] = [{ ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' }];
        if (options.popup === true) nodes.push({ ref: { id: 'open', revision: '' }, role: 'button', name: 'Open' });
        if (options.loading === true && switched && captures <= 2) {
          return snapshot([{ ref: { id: 'doc', revision: '' }, role: 'document' }], { location: EDITOR_URL, screens: { count, active: 1 } });
        }
        // A delayed render ends the wait in the controls even if focus never arrives.
        if (captures >= 6) nodes.push({ ref: { id: 'saved', revision: '' }, role: 'status', text: 'Saved' });
        if (done) nodes.push({ ref: { id: 'done', revision: '' }, role: 'status', text: 'Done' });
        return snapshot(nodes, { location: EDITOR_URL, ...(active === undefined ? {} : { screens: { count, active } }) });
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => { if (ref.id === 'save') done = true; },
    }),
  });
  if (options.live === true) {
    await liveLookAfter({ engine }, (actions) => actions.switchTab(2));
  } else {
    const actions: RecordedAction[] = [];
    if (options.popup === true) {
      actions.push({ name: 'tap', summary: 'tap Open', target: { role: 'button', name: 'Open' } });
      actions.push({ name: 'switchTab', tab: 2, summary: 'switch to tab 3' });
    }
    actions.push({ name: 'switchTab', tab: 1, summary: 'switch to tab 2' });
    await replayAndSave(engine, actions);
  }
  return captures;
}

/** Runs one live step that observes, acts once, and observes again; returns the second look. */
async function liveLookAfter(
  fake: Pick<FakeApp, 'engine'>,
  act: (actions: StepExecutorContext['actions']) => Promise<void>,
): Promise<ExecutorObservation> {
  let after: ExecutorObservation | undefined;
  const { fixtures } = await attemptFixtures(fake.engine, {
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep(context) {
              await context.observe();
              await act(context.actions);
              after = await context.observe();
              return { status: 'passed', summary: 'done' };
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
  if (after === undefined) throw new Error('the step never looked after its action');
  return after;
}

/** Recorded descriptor for the fake editor field. */
function editorTarget(field: Field) {
  return { role: field.role ?? 'textbox', text: 'release approved' };
}

describe('the change wait after an agent action', () => {
  it('ends the replay wait after two matching captures on the requested tab despite an unchanged tree', async () => {
    expect(await tabReplay(0, [1])).toBe(2);
  });

  it('preserves a pending render from a tap across a popup switch and return', async () => {
    expect(await tabReplay(undefined, [1], { popup: true })).toBeGreaterThanOrEqual(6);
  });

  it('preserves the wait for an earlier action even across a switch to a different known tab', async () => {
    expect(await tabReplay(0, [1], { popup: true })).toBeGreaterThanOrEqual(6);
  });

  it('keeps waiting when the starting tab was unknown', async () => {
    expect(await tabReplay(undefined, [1])).toBeGreaterThanOrEqual(6);
  });

  it('keeps waiting after a live tab switch', async () => {
    expect(await tabReplay(0, [1], { live: true })).toBeGreaterThanOrEqual(6);
  });

  it('requires the original tab count to hold for both captures', async () => {
    expect(await tabReplay(0, [1], { counts: [2, 2, 3, 3] })).toBe(4);
  });

  it('does not count a transitional document as the new tab settling', async () => {
    expect(await tabReplay(0, [1], { loading: true })).toBe(4);
  });

  it('waits for the requested tab to hold after a delayed switch and a transient match', async () => {
    expect(await tabReplay(0, [0, 1, 2, 1, 1])).toBe(5);
  });

  it.each([
    ['a no-op switch to the active tab', 1, 1],
    ['a switch to a different tab than requested', 0, 2],
    ['a missing tab report', 0, undefined],
  ] as const)('keeps waiting for a delayed render after %s', async (_case, initial, active) => {
    expect(await tabReplay(initial, [active])).toBeGreaterThanOrEqual(6);
  });

  it.each(['Shift+End', 'ArrowLeft', 'Control+Shift+ArrowLeft', 'Home', 'Control+a', 'Meta+a'])(
    'arms none during replay after %s on the focused text field, which changed nothing',
    async (key) => {
      const { betweenMs } = await replayAfter(
        app({ focused: true }, () => false),
        { name: 'press', summary: `press "${key}"`, target: editorTarget({ focused: true }), key },
      );
      expect(betweenMs).toBeLessThan(1_000);
    },
  );

  it('arms none during replay after a caret key on a focused search field, which changed nothing', async () => {
    const field: Field = { role: 'searchbox', focused: true };
    const { betweenMs } = await replayAfter(
      app(field, () => false),
      { name: 'press', summary: 'press "End"', target: editorTarget(field), key: 'End' },
    );
    expect(betweenMs).toBeLessThan(1_000);
  });

  it('still waits during replay for a delayed render after a tap on a button', async () => {
    const { sawSaved } = await replayAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      { name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } },
    );
    expect(sawSaved).toBe(true);
  });

  it.each([
    ['a submit key on the focused field', { focused: true }, 'Enter'],
    ['a key that moves through suggestions', { focused: true }, 'ArrowDown'],
    ['a key with Alt held, a browser\'s back', { focused: true }, 'Alt+ArrowLeft'],
    ['select all with Shift held', { focused: true }, 'Control+Shift+a'],
    ['a caret key on a field without focus', {}, 'ArrowLeft'],
    ['a caret key on a combobox', { role: 'combobox', focused: true }, 'ArrowLeft'],
    ['a caret key on a field that reports an expand state', { focused: true, expanded: false }, 'ArrowLeft'],
    ['a caret key on a read-only field', { focused: true, readonly: true }, 'ArrowLeft'],
  ] satisfies readonly (readonly [string, Field, string])[])('still waits during replay for a delayed render after %s', async (_name, field, key) => {
    const { sawSaved } = await replayAfter(
      app(field, (action) => action.kind === 'press'),
      { name: 'press', summary: `press "${key}"`, target: editorTarget(field), key },
    );
    expect(sawSaved).toBe(true);
  });

  it('still waits during replay for a delayed render after a tap on the focused field, where a device may open its edit menu', async () => {
    const { sawSaved } = await replayAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      { name: 'tap', summary: 'tap editor', target: editorTarget({ focused: true }) },
    );
    expect(sawSaved).toBe(true);
  });

  it.each(['ArrowRight', 'Shift+ArrowRight', 'Shift+End'])(
    'still waits in a live agent step for a delayed render after %s on a focused text field',
    async (key) => {
      const after = await liveLookAfter(
        app({ focused: true }, (action) => action.kind === 'press'),
        (actions) => actions.press({ id: 'editor' }, key),
      );
      expect(after.text).toContain('Saved');
    },
  );

  it('still waits in a live agent step for a delayed render after a tap on a button', async () => {
    const after = await liveLookAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      (actions) => actions.tap({ id: 'save' }),
    );
    expect(after.text).toContain('Saved');
  });
});
