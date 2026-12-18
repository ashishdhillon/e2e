import { type EngineCall, type SemanticNode } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alive, failure, snapshotAnswer, type Answer, type FakeDriver, type Scenario, type Scripted } from '../helpers/fake-driver.ts';
import { cleanUp, last, launched, operation, signal, gone, ok, windows, renamed, screen, testId, inputs } from '../helpers/surface.ts';

afterEach(cleanUp);

describe('DesktopSurface: acting', () => {
  it('fills a field with the value as a call argument, never through another process', async () => {
    const { surface, fake, byTestId } = await launched({});
    await surface.perform(byTestId('password'), { kind: 'fill', value: 'hunter2', sensitive: true }, operation());
    const fill = last<{ ref: string; action: string; value: string; timeoutMs: number }>(fake, 'act')!;
    expect(fill).toMatchObject({ ref: '@s1y1hxmo5pexrl:e2', action: 'setValue', value: 'hunter2' });
    // The driver's own wait is what is left of the operation's budget.
    expect(fill.timeoutMs).toBeGreaterThan(9_000);
    expect(fill.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it('maps each control action onto the driver action that performs it', async () => {
    const { surface, fake, byTestId } = await launched({}, { options: { physicalInput: true } });
    const signIn = byTestId('sign-in');
    for (const kind of ['tap', 'doubleTap', 'secondaryTap', 'focus', 'clear', 'hover'] as const) await surface.perform(signIn, { kind }, operation());
    const remember = byTestId('remember');
    await surface.perform(remember, { kind: 'check' }, operation());
    await surface.perform(remember, { kind: 'uncheck' }, operation());
    expect(fake.acted()).toEqual(['click', 'doubleClick', 'rightClick', 'focus', 'clear', 'hover', 'check', 'uncheck']);
  });

  it('refuses unsupported actions on the window root and actions on nodes without a driver ref', async () => {
    const read = screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'statictext', value: 'Hello', bounds: { x: 10, y: 10, width: 50, height: 20 } }] });
    const { surface, fake } = await launched({ snapshot: [read] }, { observe: false });
    await expect(surface.perform({ id: 'root', revision: '' }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    const observed = await surface.observe(operation(), undefined);
    await expect(surface.perform(observed.root.children![0]!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(fake)).toEqual([]);
  });

  it('double-clicks a node with no ref only where a fresh read finds it, following a stable id that moved and refusing what replaced it', async () => {
    const form = (child: Record<string, unknown>) => screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ bounds: { x: 10, y: 10, width: 50, height: 20 }, ...child }] });
    const label = form({ role: 'statictext', value: 'Hello' });
    const replaced = form({ role: 'button', name: 'Delete', ref_id: '@s:e9' });
    const swapped = await launched({ snapshot: [label, label, replaced] }, { observe: false, options: { physicalInput: true } });
    const [hello] = (await swapped.surface.observe(operation(), undefined)).root.children!;
    await expect(swapped.surface.perform(hello!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(inputs(swapped.fake)).toEqual([]);

    const placed = windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 0, y: 0, width: 200, height: 200 } }]);
    const still = await launched({ snapshot: [label], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const [shown] = (await still.surface.observe(operation(), undefined)).root.children!;
    await still.surface.perform(shown!.ref, { kind: 'doubleTap' }, operation());
    expect(inputs(still.fake)).toEqual(['focusWindow', 'pointer']);

    // A node with a stable id that moved is clicked at its fresh box, never the stale box it was read with.
    const at = (x: number) =>
      screen('w-mine', {
        name: 'Form',
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        children: [
          { role: 'statictext', value: 'Hello', native_id: { kind: 'ax_identifier', value: 'hello' }, bounds: { x, y: 10, width: 50, height: 20 } },
          ...(x === 10 ? [] : [{ role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 10, y: 10, width: 50, height: 20 } }]),
        ],
      });
    const moved = await launched({ snapshot: [at(10), at(10), at(100)], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const [stable] = (await moved.surface.observe(operation(), undefined)).root.children!;
    await moved.surface.perform(stable!.ref, { kind: 'doubleTap' }, operation());
    expect(moved.fake.of('pointer').at(-1)?.args).toEqual([125, 20, 'doubleTap']);
  });

  it('refuses a tap on a control the read found off screen, and scrolls one into view first when it can', async () => {
    const at = (hidden: boolean, actions: string[], role = 'button') =>
      screen('w-mine', {
        name: 'Form',
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        children: [{ role, name: 'Top', ref_id: '@s:e1', available_actions: actions, ...(hidden ? { states: ['offscreen'] } : {}), bounds: { x: 10, y: -40, width: 50, height: 20 } }],
      });
    const every = (node: SemanticNode): SemanticNode[] => [node, ...(node.children ?? []).flatMap(every)];
    // No scroll action: accessibility would press it all the same, out of the user's reach.
    const stuck = await launched({ snapshot: [at(true, ['Click'])] }, { observe: false });
    const top = every((await stuck.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    await expect(stuck.surface.perform(top!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(stuck.fake.of('act')).toEqual([]);
    // A scroll action: the driver scrolls it into view and answers once it shows, then it is pressed. A look-alike
    // that the scroll moved is not looked for again by its place, which changed.
    const twins = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        { role: 'button', name: 'Delete', ref_id: '@s:e1', available_actions: ['Click', 'ScrollTo'], bounds: { x: 10, y: 10, width: 50, height: 20 } },
        { role: 'button', name: 'Delete', ref_id: '@s:e2', available_actions: ['Click', 'ScrollTo'], states: ['offscreen'], bounds: { x: 10, y: 400, width: 50, height: 20 } },
      ],
    });
    const scrolls = await launched({ snapshot: [twins] }, { observe: false });
    const second = every((await scrolls.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    await scrolls.surface.perform(second!.ref, { kind: 'tap' }, operation());
    expect(scrolls.fake.of('act').map((call) => call.args[0] as { ref: string; action: string })).toEqual([
      expect.objectContaining({ ref: '@s:e2', action: 'scrollTo' }),
      expect.objectContaining({ ref: '@s:e2', action: 'click' }),
    ]);
    // The scroll changed the app: a click that then fails, even as a stale ref, is never retried as if nothing happened.
    const moved = await launched({ snapshot: [twins], act: [ok({}), failure('STALE_REF', 'not_delivered')] }, { observe: false });
    const stale = every((await moved.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    // The message names the click once.
    await expect(moved.surface.perform(stale!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/^click: (?!click).* \(an earlier command of this step changed the app\)$/) });
    // A secondary tap goes to the driver alone, which checks the context menu live before it scrolls: the observed
    // actions may come from a read that stalled.
    const plain = await launched({ snapshot: [twins] }, { observe: false });
    const hiddenPlain = every((await plain.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    await plain.surface.perform(hiddenPlain!.ref, { kind: 'secondaryTap' }, operation());
    expect(plain.fake.acted()).toEqual(['rightClick']);
    // A check goes to the driver, which reads the box first: one already right gets nothing, and one it must press out
    // of view is scrolled into view or refused there.
    const box = await launched({ snapshot: [at(true, ['Click', 'Check'], 'checkbox')] }, { observe: false });
    const hiddenBox = every((await box.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    await box.surface.perform(hiddenBox!.ref, { kind: 'check' }, operation());
    expect(box.fake.of('act').map((call) => (call.args[0] as { action: string }).action)).toEqual(['check']);
    // A button in a row the list holds out of view is hidden by the scroll area alone: it is scrolled into view too.
    const inRow = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        {
          role: 'group',
          name: 'Row',
          states: ['offscreen'],
          bounds: { x: 0, y: 300, width: 200, height: 30 },
          children: [{ role: 'button', name: 'Remove', ref_id: '@s:e3', available_actions: ['Click', 'ScrollTo'], states: ['offscreen'], bounds: { x: 10, y: 305, width: 50, height: 20 } }],
        },
      ],
    });
    const nested = await launched({ snapshot: [inRow] }, { observe: false });
    const remove = every((await nested.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Remove');
    await nested.surface.perform(remove!.ref, { kind: 'tap' }, operation());
    expect(nested.fake.of('act').map((call) => (call.args[0] as { action: string }).action)).toEqual(['scrollTo', 'click']);
    // Hidden for another reason than a scroll: no scroll shows a minimized window's control or one with no size, so
    // each is refused at once, though both offer ScrollTo.
    const minimized = await launched(
      { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-mine', visible: false, minimized: true }])], snapshot: [at(false, ['Click', 'ScrollTo'])] },
      { observe: false },
    );
    const folded = every((await minimized.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    expect(folded?.states?.hidden).toBe(true);
    await expect(minimized.surface.perform(folded!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(minimized.fake.of('act')).toEqual([]);
    const flat = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'button', name: 'Flat', ref_id: '@s:e1', available_actions: ['Click', 'ScrollTo'], bounds: { x: 10, y: 10, width: 0, height: 20 } }],
    });
    const zero = await launched({ snapshot: [flat] }, { observe: false });
    const none = every((await zero.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Flat');
    await expect(zero.surface.perform(none!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(zero.fake.of('act')).toEqual([]);
  });

  it('refuses to double-click a node with no ref whose center is a control inside it, and hovers it', async () => {
    const row = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'group', name: 'Row', bounds: { x: 10, y: 10, width: 100, height: 50 }, children: [{ role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 50, y: 25, width: 20, height: 20 } }] }],
    });
    const placed = windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 0, y: 0, width: 200, height: 200 } }]);
    const { surface, fake } = await launched({ snapshot: [row], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const every = (node: SemanticNode): SemanticNode[] => [node, ...(node.children ?? []).flatMap(every)];
    const group = every((await surface.observe(operation(), undefined)).root).find((node) => node.role === 'group' && node.name === 'Row');
    await expect(surface.perform(group!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/button is at the center of node/) });
    expect(inputs(fake)).toEqual([]);
    await surface.perform(group!.ref, { kind: 'hover' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([60, 35, 'hover']);
    // A hover presses nothing: the driver is not told to refuse a control under it.
    expect(fake.pointerOptions.at(-1)?.target?.content).toBeUndefined();
    // A button scrolled out of its list is not under the pointer, whatever box it keeps.
    const scrolled = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        { role: 'statictext', value: 'Notes', bounds: { x: 10, y: 10, width: 100, height: 20 } },
        { role: 'button', name: 'Delete', ref_id: '@s:e9', states: ['offscreen'], bounds: { x: 50, y: 5, width: 20, height: 30 } },
      ],
    });
    const away = await launched({ snapshot: [scrolled], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const visible = every((await away.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Notes');
    await away.surface.perform(visible!.ref, { kind: 'doubleTap' }, operation());
    expect(away.fake.of('pointer').at(-1)?.args).toEqual([60, 20, 'doubleTap']);
    // A read stopped at the depth limit may have left out the control at the center.
    const deep = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'group', name: 'Row', bounds: { x: 10, y: 10, width: 100, height: 50 }, children_count: 1 }],
    });
    const cut = await launched({ snapshot: [deep], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const shallow = every((await cut.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Row');
    await expect(cut.surface.perform(shallow!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/read only in part/) });
    expect(inputs(cut.fake)).toEqual([]);
    // Text inside a button is the button's: a double-click there presses it. Text in a selectable row is not.
    const labelled = (role: string, actions: string[]) =>
      screen('w-mine', {
        name: 'Form',
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        children: [{ role, name: 'Holder', ref_id: '@s:e9', available_actions: actions, bounds: { x: 10, y: 10, width: 100, height: 20 }, children: [{ role: 'statictext', value: 'Inner', bounds: { x: 10, y: 10, width: 100, height: 20 } }] }],
      });
    const button = await launched({ snapshot: [labelled('button', ['Click'])], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const inButton = every((await button.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Inner');
    await expect(button.surface.perform(inButton!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    const selectable = await launched({ snapshot: [labelled('row', ['Click'])], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const inRow = every((await selectable.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Inner');
    await selectable.surface.perform(inRow!.ref, { kind: 'doubleTap' }, operation());
    expect(selectable.fake.pointerOptions.at(-1)?.target).toMatchObject({ content: true });
  });

  it('reports a click the driver may have delivered as possibly committed, and one it refused by its code', async () => {
    const { surface, byTestId } = await launched({ act: [failure('ACTION_FAILED', 'delivered_unverified'), failure('ACTION_NOT_SUPPORTED', 'not_delivered'), failure('STALE_REF', 'not_delivered')] });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('sends nothing once the operation budget is spent, and reports a hung action cut off by its budget as possibly committed', async () => {
    const { surface, fake, byTestId } = await launched({ act: [{ ok: true, data: {}, sleepMs: 3_000 }] });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, { ...operation(), timeoutMs: 0 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(inputs(fake)).toEqual([]);
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, { ...operation(), timeoutMs: 600 })).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }),
    });
  });

  it('handles scrollIntoView for visible/minimized windows, static text, and controls with or without ScrollTo', async () => {
    // Root window: visible is a no-op, minimized is refused.
    const shown = await launched({}, { observe: false });
    await shown.surface.perform({ id: 'root', revision: '' }, { kind: 'scrollIntoView' }, operation());
    const minimized = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-mine', minimized: true, visible: false }])] }, { observe: false });
    await expect(minimized.surface.perform({ id: 'root', revision: '' }, { kind: 'scrollIntoView' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });

    // Static text (no ref): visible is a no-op, offscreen is refused.
    const textRead = (states: readonly string[]) => screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'statictext', value: 'Sign in to the testbed', states, bounds: { x: 10, y: 10, width: 150, height: 20 } }] });
    const text = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Sign in to the testbed', exact: true } } } as const;
    const shownText = await launched({ snapshot: [textRead([])] }, { observe: false });
    const [label] = await shownText.surface.locate(text, operation());
    await shownText.surface.perform(label!.ref, { kind: 'scrollIntoView' }, operation());
    expect(inputs(shownText.fake)).toEqual([]);
    const awayText = await launched({ snapshot: [textRead(['offscreen'])] }, { observe: false });
    const [hidden] = await awayText.surface.locate(text, operation());
    await expect(awayText.surface.perform(hidden!.ref, { kind: 'scrollIntoView' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });

    // Controls with a ref: visible without ScrollTo is a no-op; visible with ScrollTo or offscreen calls driver scrollTo.
    const buttonRead = (actions: readonly string[], states: readonly string[] = []) =>
      screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'button', name: 'Sign in', ref_id: '@s:e1', available_actions: actions, states, bounds: { x: 10, y: 10, width: 50, height: 20 } }] });
    const plain = await launched({ snapshot: [buttonRead(['Click'])] }, { observe: false });
    await plain.surface.perform((await plain.surface.observe(operation(), undefined)).root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(plain.fake.acted()).toEqual([]);

    const scrolls = await launched({ snapshot: [buttonRead(['Click', 'ScrollTo'])] }, { observe: false });
    await scrolls.surface.perform((await scrolls.surface.observe(operation(), undefined)).root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(scrolls.fake.acted()).toEqual(['scrollTo']);

    const offscreen = await launched({ snapshot: [buttonRead([], ['offscreen'])] }, { observe: false });
    await offscreen.surface.perform((await offscreen.surface.observe(operation(), undefined)).root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(last(offscreen.fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'scrollTo' });
  });

  it('scrolls the current window on a root swipe by axis and distance in pages, re-reading after restarts or earlier observations', async () => {
    const store = screen('w-mine', {
      name: 'Store',
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        { role: 'scrollarea', name: 'Carousel', ref_id: '@s9:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] },
        { role: 'scrollarea', name: 'List', ref_id: '@s9:e2', available_actions: ['Scroll'], scroll_axes: ['vertical'] },
      ],
    });
    const { surface, fake } = await launched({ snapshot: [store] }, { observe: false });
    await surface.openApp(operation(), true);
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s9:e2', action: 'scroll', direction: 'down', pages: 0.5 });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'up', distance: 1, durationMs: 400 }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s9:e2', direction: 'up', pages: 1 });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'left', distance: 0.25, durationMs: 400 }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s9:e1', direction: 'left', pages: 0.25 });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'right', distance: 0.5, durationMs: 400 }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s9:e1', direction: 'right', pages: 0.5 });

    // Re-reads the current window rather than scrolling the container of an older observation.
    const read = (id: string) => screen('w-mine', { name: 'List', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'scrollarea', name: id, ref_id: `@${id}:e1`, available_actions: ['Scroll'], scroll_axes: ['vertical'] }] });
    const fresh = await launched({ snapshot: [read('s1'), read('s1'), read('s2')] });
    await fresh.surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(last(fresh.fake, 'act')).toMatchObject({ ref: '@s2:e1', action: 'scroll' });
  });

  it('keeps every node of a screen larger than the binding cap', async () => {
    const buttons = Array.from({ length: 5_000 }, (_, index) => ({ role: 'button', name: `b${index}`, ref_id: `@s1:e${index}` }));
    const { surface, fake } = await launched({ snapshot: [screen('w-mine', { name: 'Big', children: buttons })] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await surface.perform(observed.root.children![0]!.ref, { kind: 'tap' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s1:e0', action: 'click' });
  });

  it("waits out settle after an agent's action or key press, and never after a test's own", async () => {
    const { surface, byTestId } = await launched({}, { options: { settle: 250 } });
    let started = Date.now();
    await surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation('agent'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(220);
    started = Date.now();
    await surface.pressKey('Tab', operation('agent'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(220);
    started = Date.now();
    await surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation());
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('DesktopSurface: select', () => {
  it('selects an option by its label through the driver', async () => {
    const { surface, fake, byTestId } = await launched({});
    await surface.perform(byTestId('plan'), { kind: 'selectOption', value: '- None -' }, operation());
    await surface.perform(byTestId('plan'), { kind: 'selectOption', value: { value: 'Team' } }, operation());
    expect(fake.of('act').map((call) => call.args[0])).toEqual([expect.objectContaining({ action: 'select', value: '- None -' }), expect.objectContaining({ action: 'select', value: 'Team' })]);
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: { index: 1 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('translates select failures into missing option, stuck-open menu, or possibly committed', async () => {
    const { surface, fake, byTestId } = await launched({
      act: [
        failure('ELEMENT_NOT_FOUND', 'not_delivered'),
        failure('ELEMENT_NOT_FOUND', 'delivered_unverified', 'the list has no option "Enterprise", and its menu did not close', { menu: 'open' }),
        failure('ACTION_FAILED', 'delivered_unverified'),
        failure('ELEMENT_NOT_FOUND', 'delivered_unverified'),
      ],
    });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no option "Team"/) });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Enterprise' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/menu is still open/) });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.not.stringMatching(/menu is still open/) });
    expect(fake.acted()).toEqual(['select', 'select', 'select', 'select']);
  });

  it('never types a missing option into an editable combo box as free text: a select there is refused, and nothing is sent', async () => {
    const editable = screen('w-mine', { name: 'Form', children: [{ role: 'combobox', name: 'Plan', ref_id: '@s5:e1', available_actions: ['Click', 'SetValue', 'SetFocus'] }] });
    const { surface, fake } = await launched({ snapshot: [editable] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await expect(surface.perform(observed.root.children![0]!.ref, { kind: 'selectOption', value: 'Enterprise' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/editable.*fill\(\)/) });
    expect(inputs(fake)).toEqual([]);
  });
});

describe('DesktopSurface: keys', () => {
  it('presses keys as driver combos, without physical input by default and through the real keyboard with physicalInput', async () => {
    const { surface, fake } = await launched({});
    await surface.pressKey('ControlOrMeta+a', operation());
    expect(last(fake, 'press')).toEqual({ pid: fake.pid, windowId: 'w-mine', combo: 'cmd+a', physical: false, backgroundEdits: true, inputId: expect.any(Number), clipboardHolder: expect.any(Number), timeoutMs: expect.any(Number) });

    const physical = await launched({}, { options: { physicalInput: true } });
    await physical.surface.pressKey('Enter', operation());
    expect(last(physical.fake, 'press')).toMatchObject({ combo: 'return', physical: true });
  });

  it("names itself to the driver's clipboard keeper per attempt, and releases the clipboard before the app quits", async () => {
    const appRanAtRelease: boolean[] = [];
    const release: Scripted = (driver) => {
      appRanAtRelease.push(alive(driver.pid));
      return ok({ restored: true });
    };
    const { surface, fake } = await launched({ releaseClipboard: [release, release] });
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.pressKey('ControlOrMeta+v', operation());
    const firstPresses = fake.of('press').map((call) => call.args[0] as { clipboardHolder?: number; inputId: number });
    const firstHolder = firstPresses[0]?.clipboardHolder;
    expect(firstPresses.map((press) => press.clipboardHolder)).toEqual([expect.any(Number), firstHolder]);
    // The holder is no key's input id, so cancelling a key's input never names it.
    expect(firstPresses.map((press) => press.inputId)).not.toContain(firstHolder);
    await surface.close(signal, 5_000);
    // Released while the app still ran: an app that quits first hands the pasteboard the data it promised, a newer write.
    expect(appRanAtRelease).toEqual([true]);

    // The next attempt gets a fresh clipboard holder so a late release of the first cannot end its hold.
    await surface.openApp(operation(), true);
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    const secondHolder = (fake.of('press').at(-1)!.args[0] as { clipboardHolder?: number }).clipboardHolder;
    expect(secondHolder).toEqual(expect.any(Number));
    expect(secondHolder).not.toBe(firstHolder);
    expect(fake.of('releaseClipboard').map((call) => call.args[0])).toEqual([firstHolder, secondHolder]);
  });

  it('gives the clipboard at most half the cleanup, logs a failure, and still quits the app', async () => {
    const { surface, fake, logs } = await launched({ releaseClipboard: [{ ok: true, data: { restored: true }, sleepMs: 5_000 }] });
    await surface.pressKey('ControlOrMeta+c', operation());
    const started = Date.now();
    await surface.close(signal, 2_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(logs).toContainEqual(expect.stringMatching(/could not be put back.*timed out/));
    expect(await gone(fake.pid)).toBe(true);
  });

  it('keeps the text a background Copy took for the next Paste, never past the handle', async () => {
    const paste = (fake: FakeDriver) => (last<{ paste?: string }>(fake, 'press') ?? {}).paste;
    const { surface, fake } = await launched({ press: [ok({}), ok({ copied: 'hello' }), ok({}), failure('ACTION_FAILED', 'not_delivered', 'no text is selected'), ok({})] });
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBe('hello');
    // Only this engine keeps the text a Copy takes, so only it asks the driver for the edits.
    expect(last(fake, 'press')).toMatchObject({ backgroundEdits: true });
    // A Copy that failed took nothing: the text copied before it stays.
    await expect(surface.pressKey('ControlOrMeta+c', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBe('hello');
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
  });

  it('drops the text of a Copy that answers after its handle closed, so the next handle cannot paste it', async () => {
    const paste = (fake: FakeDriver) => (last<{ paste?: string }>(fake, 'press') ?? {}).paste;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { surface, fake } = await launched({ press: [{ ...ok({ copied: 'late' }), until: held }, ok({})] });
    surface.open({});
    const copy = surface.pressKey('ControlOrMeta+c', operation());
    // Closed once the Copy reached the driver: a press whose handle closed before that sends nothing at all.
    await vi.waitFor(() => expect(fake.of('press')).toHaveLength(1));
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    // The Copy answers only now, after the next handle opened.
    answer();
    await copy;
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
  });

  it('sends no key for a press whose handle closed and reopened while it read the windows', async () => {
    let held: Promise<void> | undefined;
    let answer!: () => void;
    // The one read after `held` is set waits until the test answers it; every other answers at once.
    const heldOnce: Scripted = (fake) => {
      const until = held;
      held = undefined;
      return { ...ok([{ id: 'w-mine', title: 'Spike Form', pid: fake.pid, is_focused: true }]), ...(until === undefined ? {} : { until }) };
    };
    const { surface, fake } = await launched({ listWindows: [heldOnce], press: [ok({ copied: 'late' }), ok({})] }, { observe: false });
    surface.open({});
    held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const copy = surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    answer();
    await expect(copy).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/closed before the key went to the driver; nothing was sent/) });
    expect(fake.of('press')).toEqual([]);
  });

  it("refuses a key the driver could not send to the app's key window, and says nothing was sent", async () => {
    const unconfirmed = failure('ACTION_FAILED', 'not_delivered', 'the window is not the key window', { cause: 'exact_window_focus_unconfirmed' });
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], press: [unconfirmed] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Tab' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/key window.*nothing was sent/) });
    await expect(surface.pressKey('Enter', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(fake.of('press').map((call) => (call.args[0] as { combo: string; windowId: string }).combo)).toEqual(['tab', 'return']);
  });

  it('presses a key into a control with focusedRef and no extra snapshot, raising its window first for physicalInput', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    const username = byTestId('username');
    const snapshotsBefore = fake.of('snapshot').length;
    await surface.perform(username, { kind: 'press', key: 'Enter' }, operation());
    expect(inputs(fake)).toEqual(['focus', 'press return']);
    expect(last(fake, 'press')).toMatchObject({ windowId: 'w-mine', focusedRef: (last(fake, 'act') as { ref: string }).ref });
    expect(fake.of('snapshot')).toHaveLength(snapshotsBefore);

    const physical = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] }, { options: { physicalInput: true } });
    await physical.surface.perform(physical.byTestId('username'), { kind: 'press', key: 'Enter' }, operation());
    expect(inputs(physical.fake).slice(-3)).toEqual(['focusWindow', 'focus', 'press return']);
  });

  it('refuses unsupported or untypable keys before focusing, aborts if focus fails, and classifies post-focus failures by retryability', async () => {
    // Unsupported key and untypable layout shortcut are refused before focus moves.
    const pre = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    pre.fake.untypable.add('cmd+2');
    await expect(pre.surface.perform(pre.byTestId('username'), { kind: 'press', key: 'Insert' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(pre.surface.perform(pre.byTestId('username'), { kind: 'press', key: 'ControlOrMeta+2' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(inputs(pre.fake)).toEqual([]);

    // Focus failure sends no key.
    const focusFailed = await launched({ act: [failure('ACTION_NOT_SUPPORTED', 'not_delivered')] });
    await expect(focusFailed.surface.perform(focusFailed.byTestId('username'), { kind: 'press', key: 'a' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(focusFailed.fake.of('press')).toHaveLength(0);

    // Retryable failure after focus becomes non-retryable ACTION_MAY_HAVE_COMMITTED; non-retryable NOT_ACTIONABLE passes through.
    const postFocus = await launched({
      snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')],
      press: [
        failure('STALE_REF', 'not_delivered'),
        failure('ACTION_FAILED', 'not_delivered', 'the control lost keyboard focus before the key was sent, so nothing was sent'),
      ],
    });
    await expect(postFocus.surface.perform(postFocus.byTestId('username'), { kind: 'press', key: 'Tab' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    await expect(postFocus.surface.perform(postFocus.byTestId('username'), { kind: 'press', key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/lost keyboard focus/) });
  });

  it("checks the control's window is key when rival windows are open, while allowing a focused window on another Space", async () => {
    const rival = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [windows(() => [{ id: 'w-mine', is_focused: false }, { id: 'w-panel', is_focused: true }])] });
    await expect(rival.surface.perform(rival.byTestId('username'), { kind: 'press', key: 'Enter' }, operation())).rejects.toThrow(/key window/);
    expect(rival.fake.of('press')).toHaveLength(0);

    const otherSpace = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, visible: false }])] }, { options: { physicalInput: true } });
    await otherSpace.surface.perform(otherSpace.byTestId('username'), { kind: 'press', key: 'Enter' }, operation());
    expect(last(otherSpace.fake, 'press')).toMatchObject({ combo: 'return', windowId: 'w-mine' });
  });

  it('presses a key into a located field among look-alike cards with interactive snapshots, and keeps the observation ids', async () => {
    const window = { name: 'Notes', bounds: { x: 0, y: 0, width: 300, height: 300 } };
    const note = { role: 'textfield', name: 'Note', ref_id: '@s:e1', native_id: { kind: 'ax_identifier', value: 'note' }, bounds: { x: 10, y: 10, width: 100, height: 20 } };
    const card = (inside: readonly unknown[]) => ({ role: 'group', name: 'Card', children: inside });
    const read = {
      ...screen('w-mine', { ...window, children: [card([note]), card([{ role: 'statictext', value: 'Draft', bounds: { x: 10, y: 60, width: 80, height: 20 } }])] }),
      interactive: screen('w-mine', { ...window, children: [card([note])] }),
    };
    const { surface, fake } = await launched({ snapshot: [read, read, read, read] }, { observe: false, options: { snapshot: 'interactive', physicalInput: true } });
    const before = await surface.observe(operation(), undefined);
    const [located] = await surface.locate(testId('note'), operation());
    const after = await surface.observe(operation(), undefined);
    expect(after.root.children?.[0]?.children?.[0]?.ref.id).toBe(before.root.children?.[0]?.children?.[0]?.ref.id);
    await surface.perform(located!.ref, { kind: 'press', key: 'a' }, operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'a', windowId: 'w-mine' });
  });
});

describe('DesktopSurface: typing', () => {
  it('types keystrokes into the focused field, without cancelling on-time calls, and honors physicalInput', async () => {
    const { surface, fake } = await launched({});
    await surface.typeText('ada', { replace: false }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s1y1hxmo5pexrl:e1', action: 'type', value: 'ada', physical: false });
    expect(fake.of('cancelInput')).toEqual([]);
    const physical = await launched({}, { options: { physicalInput: true } });
    await physical.surface.typeText('ada', { replace: false }, operation());
    expect(last(physical.fake, 'act')).toMatchObject({ action: 'type', physical: true });
  });

  const slowAnswer: Answer = { ok: true, data: {}, sleepMs: 2_000 };

  it.each<{ input: string; scenario: Scenario; launch?: Parameters<typeof launched>[1]; sent: (fake: FakeDriver) => unknown; send: (opened: Awaited<ReturnType<typeof launched>>, call: EngineCall) => Promise<unknown> }>([
    { input: 'the text still to type', scenario: { act: [slowAnswer] }, sent: (fake) => last(fake, 'act'), send: ({ surface }, call) => surface.typeText('ada', { replace: false }, call) },
    { input: 'a key press', scenario: { press: [slowAnswer] }, sent: (fake) => last(fake, 'press'), send: ({ surface }, call) => surface.pressKey('Enter', call) },
    {
      input: 'pointer input at a point',
      scenario: { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 300, y: 200, width: 400, height: 300 } }])], pointer: [slowAnswer] },
      launch: { observe: false, options: { physicalInput: true } },
      sent: (fake) => fake.pointerOptions.at(-1),
      send: ({ surface }, call) => surface.performAt({ x: 20, y: 30 }, { kind: 'doubleTap' }, call),
    },
  ])('cancels $input the call gave up on, so the driver sends no input after the step moved on', async ({ scenario, launch, sent, send }) => {
    const opened = await launched(scenario, launch);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(send(opened, { ...operation(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    const { inputId, timeoutMs } = sent(opened.fake) as { inputId: number; timeoutMs: number };
    expect(timeoutMs).toBeGreaterThan(0);
    expect(opened.fake.of('cancelInput').map((entry) => entry.args)).toEqual([[inputId]]);
  });

  it('replaces the focused field as a keyboard does, select all and delete, and never by an accessibility clear', async () => {
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    await surface.typeText('ada', { replace: true }, operation());
    expect(inputs(fake)).toEqual(['selectAll', 'press backspace', 'type']);
    // The delete goes only while the field itself still holds focus: the driver checks the element the select-all went to.
    expect(last(fake, 'press')).toMatchObject({ combo: 'backspace', focusedRef: (fake.of('act')[0]!.args[0] as { ref: string }).ref });
    // A field whose selection accessibility cannot set gets the select-all key through the real keyboard; in the background, nothing.
    const refused = (): Scenario => ({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], act: [failure('ACTION_NOT_SUPPORTED', 'not_delivered'), { ok: true, data: {} }] });
    const keys = await launched(refused(), { options: { physicalInput: true } });
    await keys.surface.typeText('ada', { replace: true }, operation());
    expect(inputs(keys.fake)).toEqual(['selectAll', 'press cmd+a', 'press backspace', 'type']);
    const background = await launched(refused());
    await expect(background.surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/Select All/) });
    expect(inputs(background.fake)).toEqual(['selectAll']);
    // On Windows the select-all key is Control+A: the driver reads cmd as the Windows key.
    const onWindows = await launched(refused(), { options: { physicalInput: true }, platform: 'windows', env: {} });
    await onWindows.surface.typeText('ada', { replace: true }, operation());
    expect(inputs(onWindows.fake)).toEqual(['selectAll', 'press ctrl+a', 'press backspace', 'type']);
  });

  it('sends nothing when the control with keyboard focus takes no text, so no select-all or delete reaches a list or button', async () => {
    const focusedButton = JSON.parse(
      JSON.stringify(snapshotAnswer('macos/appkit-form'))
        .replace('"states":["focused"]', '"states":[]')
        .replace('"native_id":{"kind":"ax_identifier","value":"sign-in"}', '"native_id":{"kind":"ax_identifier","value":"sign-in"},"states":["focused"]'),
    ) as Answer;
    const { surface, fake } = await launched({ snapshot: [focusedButton] });
    for (const replace of [true, false]) await expect(surface.typeText('ada', { replace }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/takes no text/) });
    expect(inputs(fake)).toEqual([]);
  });

  it('refuses a NUL before any key is sent, so a replace never empties the field for nothing', async () => {
    const { surface, fake } = await launched({});
    await expect(surface.typeText('a\0b', { replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(fake)).toEqual([]);
    // Long text is the driver's to type in chunks.
    await surface.typeText('a'.repeat(20_000), { replace: false }, operation());
    expect(fake.acted()).toEqual(['type']);
  });

  it('reports any delete or type failure or timeout after select-all as non-retryable possibly committed, naming the step once', async () => {
    // Delete fails after selectAll changed selection.
    const deleteFailed = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], press: [failure('ACTION_FAILED', 'not_delivered', 'the control lost keyboard focus before the key was sent, so nothing was sent')] });
    await expect(deleteFailed.surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/^delete the selection: the control lost keyboard focus/) });
    expect(deleteFailed.fake.acted()).toEqual(['selectAll']);

    // Type fails after clear with a driver error (even a normally retryable STALE_REF).
    const typeStale = await launched({ act: [{ ok: true, data: {} }, failure('STALE_REF', 'not_delivered')] });
    await expect(typeStale.surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/^type: (?!type).* \(an earlier command of this step changed the app\)$/) });

    // Type times out after clear: names `type` once rather than double-prefixing.
    const typeTimedOut = await launched({ act: [{ ok: true, data: {} }, { ok: true, data: {}, sleepMs: 3_000 }] });
    await expect(typeTimedOut.surface.typeText('ada', { replace: true }, { ...operation(), timeoutMs: 600 })).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: 'type timed out before the driver answered; its input may have reached the app (an earlier command of this step changed the app)',
    });
  });

  it('reads again, rather than find no focused field or nothing to scroll, when a read runs out of time', async () => {
    const window = { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 } };
    const cut = screen('w-mine', { ...window, subtree_truncated: true, children: [{ role: 'button', name: 'OK', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 40, height: 20 } }] }, { complete: false, truncated: true });
    const whole = screen('w-mine', { ...window, children: [] });
    const { surface } = await launched({ snapshot: [whole, cut] }, { observe: false });
    await expect(surface.typeText('ada', { replace: false }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/which field has keyboard focus/) });
    await expect(surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/what in it scrolls/) });
  });
});

describe('DesktopSurface: points', () => {
  const button = (id: string, x: number) => screen(id, { name: id, bounds: { x, y: 0, width: 200, height: 100 }, children: [{ role: 'button', name: 'OK', ref_id: `@${id}:e1`, bounds: { x: x + 10, y: 10, width: 40, height: 20 } }] }, { snapshot_id: id });

  it('measures points in the newest observation window even when that observation had no image', async () => {
    // Agent: second observation's screenshot fails, yet its window becomes the active point reference.
    const agent = await launched(
      {
        listWindows: [windows(() => [{ id: 'w-a', bounds: { x: 100, y: 0, width: 200, height: 100 } }, { id: 'w-b', is_focused: true, bounds: { x: 500, y: 0, width: 200, height: 100 } }])],
        snapshot: [button('w-a', 100), button('w-a', 100), button('w-a', 100), button('w-b', 500)],
        screenshot: [{ ok: true, writePng: { width: 200, height: 100 }, data: { scale_factor: 1 } }, failure('INTERNAL', 'not_delivered', 'capture failed')],
      },
      { observe: false, options: { physicalInput: true } },
    );
    expect((await agent.surface.observe(operation('agent'), { pixels: true })).pixels).toBeDefined();
    expect((await agent.surface.observe(operation('agent'), { pixels: true })).pixels).toBeUndefined();
    await agent.surface.performAt({ x: 20, y: 30 }, { kind: 'tap' }, operation('agent'));
    expect(agent.fake.of('pointer').at(-1)?.args).toEqual([520, 30, 'tap']);

    // Test: observe without pixels after locate updates the active point reference.
    const both = (focused: string) => windows(() => [{ id: 'w-a', is_focused: focused === 'w-a', bounds: { x: 100, y: 0, width: 200, height: 100 } }, { id: 'w-b', is_focused: focused === 'w-b', bounds: { x: 500, y: 0, width: 200, height: 100 } }]);
    const testRun = await launched({ listWindows: [both('w-a'), both('w-a'), both('w-b')], snapshot: [button('w-a', 100), button('w-a', 100), button('w-b', 500)] }, { observe: false, options: { physicalInput: true } });
    await testRun.surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    await testRun.surface.observe(operation(), undefined);
    await testRun.surface.performAt({ x: 100, y: 50 }, { kind: 'tap' }, operation());
    expect(testRun.fake.of('pointer').at(-1)?.args).toEqual([600, 50, 'tap']);
  });

  it('refuses a tap at a point when a sheet opened, closed, changed, or has no key, and taps when the same sheet stays open', async () => {
    const at = (id: string, sheet?: string) => windows(() => [{ id, is_focused: true, ...(sheet === undefined ? {} : { sheet_focused: true, sheet_id: sheet }), bounds: { x: 100, y: 100, width: 400, height: 300 } }]);

    // Without prior observation: sheet opening during raise or lacking a key is refused; a keyed sheet stays tappable.
    const opened = await launched({ listWindows: [at('w-mine'), at('w-mine'), at('w-mine', 's-1')] }, { observe: false, options: { physicalInput: true } });
    await expect(opened.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/sheet opened/) });
    expect(opened.fake.of('pointer')).toHaveLength(0);

    const open = await launched({ listWindows: [at('w-mine', 's-1')] }, { observe: false, options: { physicalInput: true } });
    await open.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation());
    expect(open.fake.of('pointer').at(-1)?.args).toEqual([110, 150, 'tap']);
    expect(open.fake.focusOptions.at(-1)).toEqual({ inputId: expect.any(Number), timeoutMs: expect.any(Number) });
    expect(open.fake.pointerOptions.at(-1)?.target).toEqual({ pid: open.fake.pid, windowId: 'w-mine', sheet: true, sheetId: 's-1' });

    const unnamed = windows(() => [{ id: 'w-mine', is_focused: true, sheet_focused: true, bounds: { x: 100, y: 100, width: 400, height: 300 } }]);
    const keyless = await launched({ listWindows: [unnamed] }, { observe: false, options: { physicalInput: true } });
    await expect(keyless.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(keyless.fake.of('pointer')).toHaveLength(0);

    // After observation: sheet opening, closing, or swapping refuses the tap; the same sheet succeeds.
    for (const { before, now, message } of [
      { before: undefined, now: 's-1', message: /sheet opened/ },
      { before: 's-1', now: undefined, message: /sheet the point was taken on closed/ },
      { before: 's-1', now: 's-2', message: /another sheet took the place/ },
    ]) {
      const { surface, fake } = await launched({ listWindows: [at('w-8032', before), at('w-8032', before), at('w-8032', now), at('w-8032', now)] }, { observe: false, options: { physicalInput: true } });
      await surface.observe(operation(), undefined);
      await expect(surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(message) });
      expect(fake.of('pointer')).toHaveLength(0);
    }
    const same = await launched({ listWindows: [at('w-8032', 's-1'), at('w-8032', 's-1'), at('w-8032', 's-1'), at('w-8032', 's-1')] }, { observe: false, options: { physicalInput: true } });
    await same.surface.observe(operation(), undefined);
    await same.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation());
    expect(same.fake.pointerOptions.at(-1)?.target).toEqual({ pid: same.fake.pid, windowId: 'w-8032', sheet: true, sheetId: 's-1' });
  });

  it('taps, double-taps, secondary-taps, and hovers a point in the window where it is now, with no observation first', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 300, y: 200, width: 400, height: 300 } }])] }, { observe: false, options: { physicalInput: true } });
    for (const kind of ['tap', 'doubleTap', 'secondaryTap', 'hover'] as const) await surface.performAt({ x: 20, y: 30 }, { kind }, operation());
    expect(fake.of('pointer').map((call) => call.args)).toEqual([[320, 230, 'tap'], [320, 230, 'doubleTap'], [320, 230, 'secondaryTap'], [320, 230, 'hover']]);
    expect(fake.of('focusWindow').every((call) => call.args[1] === 'w-mine')).toBe(true);
  });

  it('taps a point in the window it was taken from, even after another window took focus', async () => {
    const pair = (first: number) => windows(() => [{ id: 'w-mine', is_focused: first === 0, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-other', is_focused: first === 1, bounds: { x: 700, y: 200, width: 400, height: 300 } }]);
    const form = renamed('macos/sign-in-form', 'w-8321', 'w-mine');
    const { width, height } = (form.data as { tree: { bounds: { width: number; height: number } } }).tree.bounds;
    // The open's read, the observation and the read after its capture list w-mine focused; then w-other takes focus, and w-mine comes back once brought forward.
    const { surface, fake } = await launched({ snapshot: [form], screenshot: [{ ok: true, writePng: { width, height }, data: { scale_factor: 1 } }], listWindows: [pair(0), pair(0), pair(0), pair(1), pair(0)] }, { observe: false, options: { physicalInput: true } });
    expect((await surface.observe(operation(), { pixels: true })).pixels).toBeDefined();
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(fake.of('focusWindow').at(-1)?.args).toEqual([fake.pid, 'w-mine']);
    expect(fake.of('pointer').at(-1)?.args).toEqual([110, 120, 'tap']);
  });

  it('measures fractional points in the window a locate read, and switches to the active window after activateWindow', async () => {
    const dialogPair = windows(() => [{ id: 'w-8032', is_focused: false, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-dialog', is_focused: true, bounds: { x: 500, y: 100, width: 300, height: 200 } }]);
    const located = await launched({ snapshot: [snapshotAnswer('macos/appkit-form'), snapshotAnswer('macos/appkit-form'), renamed('macos/appkit-form', 'w-8032', 'w-dialog')], listWindows: [dialogPair] }, { options: { physicalInput: true } });
    await located.surface.locate(testId('sign-in'), operation());
    await located.surface.performAt({ x: 11.5, y: 16.25 }, { kind: 'tap' }, operation());
    expect(located.fake.of('focusWindow').at(-1)?.args[1]).toBe('w-dialog');
    expect(located.fake.of('pointer').at(-1)?.args).toEqual([511.5, 116.25, 'tap']);

    const panelPair = (panel = false) => windows(() => [{ id: 'w-8032', is_focused: !panel, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-panel', is_focused: panel, bounds: { x: 600, y: 100, width: 300, height: 200 } }]);
    const activated = await launched({ listWindows: [panelPair(), panelPair(), panelPair(), panelPair(), panelPair(true)] }, { options: { physicalInput: true } });
    await activated.surface.locate(testId('sign-in'), operation());
    await activated.surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await activated.surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(activated.fake.of('focusWindow').at(-1)?.args[1]).toBe('w-panel');
    expect(activated.fake.of('pointer').at(-1)?.args).toEqual([610, 120, 'tap']);
  });

  it('measures a point from where the window is once it was brought forward', async () => {
    const at = (x: number) => windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x, y: 200, width: 400, height: 300 } }]);
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [at(100), at(100), at(100), at(500)] }, { options: { physicalInput: true } });
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([510, 220, 'tap']);
  });

  it('refuses a point outside the window or when another window steals focus during raise', async () => {
    const outside = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 100, y: 100, width: 100, height: 100 } }])] }, { observe: false, options: { physicalInput: true } });
    await expect(outside.surface.performAt({ x: 115, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(outside.fake.of('pointer')).toHaveLength(0);
    expect(outside.fake.of('focusWindow')).toHaveLength(0);

    const list = (sheet: boolean) => windows(() => [{ id: 'w-mine', is_focused: !sheet, bounds: { x: 100, y: 100, width: 400, height: 300 } }, ...(sheet ? [{ id: 'w-sheet', is_focused: true, bounds: { x: 100, y: 120, width: 400, height: 200 } }] : [])]);
    const stolen = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [list(false), list(false), list(false), list(true)] }, { options: { physicalInput: true } });
    await expect(stolen.surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/another window took focus/) });
    expect(stolen.fake.of('pointer')).toHaveLength(0);
  });
});
