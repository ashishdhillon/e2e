import { existsSync } from 'node:fs';
import { decodeSync } from '@swc/anyfiles-image';
import { FIRST_SCREEN, type SemanticNode } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import type { RawSnapshot } from '../../src/nodes.ts';
import { failure, fakeDriver, snapshotAnswer, type Answer, type FakeDriver, type Scenario, type Scripted } from '../helpers/fake-driver.ts';
import { cleanUp, last, launched, operation, signal, startedSurface, gone, ok, LOCKED, workerHome, windows, renamed, screen, testId, inputs } from '../helpers/surface.ts';

afterEach(cleanUp);

/** The status items of an app as the driver answers them: one item, its menu open or closed. */
function statusItems(open: boolean): RawSnapshot {
  const menu = { role: 'menu', children: [{ ref_id: '@s:e2', role: 'menuitem', name: 'Start focus', native_id: { kind: 'ax_identifier', value: 'start' }, bounds: { x: 1405, y: 60, width: 162, height: 24 } }] };
  const item = { ref_id: '@s:e1', role: 'menuitem', name: 'Focus', native_id: { kind: 'ax_identifier', value: 'focus' }, states: [open ? 'expanded' : 'collapsed'], bounds: { x: 1409, y: 3, width: 59, height: 24 }, children: open ? [menu] : [] };
  return { snapshot_id: 's', tree: { role: 'application', children: [{ role: 'menubar', children: [item] }] } };
}

/** A menu bar app: no Dock icon, no window, and the status items above, their menu open once `menu.open` is set. */
function menuBarApp(scenario: Scenario = {}): { fake: FakeDriver; menu: { open: boolean } } {
  const menu = { open: false };
  const fake = fakeDriver({ listWindows: [ok([])], statusItems: [() => ok(statusItems(menu.open))], ...scenario });
  fake.dock = false;
  return { fake, menu };
}

describe('DesktopSurface: reading', () => {
  it('reads again when the window list does not find the app while its process still runs, never an empty screen', async () => {
    const first = windows(() => [{ id: 'w-mine', is_focused: true }]);
    const lost = failure('APP_NOT_FOUND', 'not_delivered');
    const { surface } = await launched({ listWindows: [first, lost] }, { observe: false });
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('reads and drives nothing before the app is opened, or once it quit', async () => {
    const unopened = await startedSurface();
    await expect(unopened.surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/open it with app\.open\(\)/) });
    await expect(unopened.surface.typeText('x', { replace: false }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/open it with app\.open\(\)/) });
    expect(inputs(unopened.fake)).toEqual([]);
    const { surface, fake } = await launched({}, { observe: false });
    await surface.closeApp(signal, 5_000);
    const before = fake.calls.filter((call) => call.method === 'snapshot' || call.method === 'listWindows').length;
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/open it with app\.open\(\)/) });
    await expect(surface.pressKey('Enter', operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(surface.typeText('x', { replace: false }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/open it with app\.open\(\)/) });
    expect(fake.calls.filter((call) => call.method === 'snapshot' || call.method === 'listWindows')).toHaveLength(before);
    expect(inputs(fake)).toEqual([]);
  });

  it('keeps a control id across observations of a window and acts on its newest ref', async () => {
    const mine = renamed('macos/appkit-form', 'w-8032', 'w-mine');
    const newer = JSON.parse(JSON.stringify(mine).replaceAll('s1y1hxmo5pexrl', 'snewer')) as Answer;
    const { surface, fake, byTestId } = await launched({ snapshot: [mine, mine, newer] });
    const signIn = byTestId('sign-in');
    const again = await surface.observe(operation(), undefined);
    expect(again.root.children?.find((node) => node.testId === 'sign-in')?.ref.id).toBe(signIn.id);
    await surface.perform(signIn, { kind: 'tap' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@snewer:e5', action: 'click' });
    await expect(surface.perform({ id: 'n9999', revision: '' }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('gives a control in another window an id of its own, and keeps the ids of one window while another is read', async () => {
    const mine = renamed('macos/appkit-form', 'w-8032', 'w-mine');
    const { surface, byTestId } = await launched({
      listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-other' }])],
      snapshot: [mine, mine, renamed('macos/appkit-form', 'w-8032', 'w-other'), mine],
    });
    const signIn = byTestId('sign-in');
    const other = await surface.observe(operation(), undefined);
    expect(other.root.children?.find((node) => node.testId === 'sign-in')?.ref.id).not.toBe(signIn.id);
    const back = await surface.observe(operation(), undefined);
    expect(back.root.children?.find((node) => node.testId === 'sign-in')?.ref.id).toBe(signIn.id);
  });

  it('retires an id once its control has a look-alike, so a surviving twin never inherits it', async () => {
    const button = (ref: string) => ({ role: 'button', name: 'Delete', ref_id: ref });
    const read = (buttons: readonly unknown[]) => screen('w-1', { name: 'List', children: buttons });
    const { surface } = await launched({ snapshot: [read([button('@s1:e1')]), read([button('@s1:e1')]), read([button('@s2:e1'), button('@s2:e2')]), read([button('@s3:e2')])] }, { observe: false });
    const first = await surface.observe(operation(), undefined);
    const original = first.root.children?.[0]?.ref.id;
    await surface.observe(operation(), undefined);
    const final = await surface.observe(operation(), undefined);
    expect(final.root.children?.[0]?.ref.id).not.toBe(original);
  });

  it("cuts an observation's names at 256 and text at 512, and still locates by the whole text", async () => {
    const long = 'L'.repeat(1_200);
    const labelled = JSON.parse(JSON.stringify(snapshotAnswer('macos/appkit-form')).replace('"name":"Username"', `"name":"${long}"`)) as Answer;
    const { surface } = await launched({ snapshot: [labelled] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    expect(observed.root.children?.find((node) => node.testId === 'username')?.name).toBe(long.slice(0, 256));
    const all = (node: SemanticNode): SemanticNode[] => [node, ...(node.children ?? []).flatMap(all)];
    for (const node of all(observed.root)) {
      expect(node.name?.length ?? 0).toBeLessThanOrEqual(256);
      expect(node.text?.length ?? 0).toBeLessThanOrEqual(512);
    }
    const byName = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true }, name: { kind: 'string', value: long, exact: true } } } as const;
    expect(await surface.locate(byName, operation())).toHaveLength(1);
  });

  it('reads again when the window closed while it was read, so a locator keeps polling', async () => {
    const { surface } = await launched({ snapshot: [snapshotAnswer('macos/appkit-form'), snapshotAnswer('macos/appkit-form'), failure('WINDOW_NOT_FOUND', 'not_delivered')] });
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('reads the controls of a minimized window as hidden, still found by test id', async () => {
    const { surface } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-mine', visible: false, minimized: true }])] }, { observe: false });
    const [username] = await surface.locate(testId('username'), operation());
    expect(username?.states?.hidden).toBe(true);
  });

  it('reads an app with no window as an empty screen', async () => {
    const { surface } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), ok([])] }, { observe: false });
    expect(await surface.locate(testId('username'), operation())).toEqual([]);
  });

  it('opens an app with no Dock icon and no window on its status items, and taps one by its ref', async () => {
    const { fake, menu } = menuBarApp();
    const { surface } = await launched(fake, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    expect(observed.root).toMatchObject({ role: 'application', children: [{ role: 'menubar', children: [{ role: 'menuitem', name: 'Focus', states: { expanded: false } }] }] });
    expect(observed.location).toBe('SpikeForm');
    // With no window, its box is where it is on the screen.
    const [focus] = await surface.locate(testId('focus'), operation());
    expect(focus).toMatchObject({ rect: { x: 1409, y: 3, width: 59, height: 24 } });
    expect(await surface.locate(testId('start'), operation())).toEqual([]);
    await surface.perform(focus!.ref, { kind: 'tap' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'click' });
    menu.open = true;
    const [again] = await surface.locate(testId('focus'), operation());
    expect(again?.ref.id).toBe(focus!.ref.id);
    expect(again?.states?.expanded).toBe(true);
    expect(await surface.locate(testId('start'), operation())).toHaveLength(1);
  });

  it('reads the status items beside the window, as its last child, in no window of their own', async () => {
    const minimized = windows(() => [{ id: 'w-mine', visible: false, minimized: true }]);
    const { surface, fake } = await launched({ statusItems: [ok(statusItems(false))], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }]), windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }]), minimized] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    expect(observed.root.role).toBe('window');
    expect(observed.root.children?.at(-1)).toMatchObject({ role: 'menubar', children: [{ role: 'menuitem', name: 'Focus' }] });
    // The window's minimized state is the window's: the menu bar still shows the item, with the id it had.
    const [focus] = await surface.locate(testId('focus'), operation());
    expect(focus?.states?.hidden).toBeUndefined();
    expect((await surface.locate(testId('username'), operation()))[0]?.states?.hidden).toBe(true);
    expect(focus?.ref.id).toBe(observed.root.children?.at(-1)?.children?.[0]?.ref.id);
    // A key goes through a window, and the item is in none.
    await expect(surface.perform(focus!.ref, { kind: 'press', key: 'Enter' }, operation())).rejects.toThrow(/belongs to a status item, in no window, and a key goes through a window/);
    expect(fake.of('press')).toEqual([]);
  });

  it("taps a status item through the test's screen, which names the first window, with no window open and with one", async () => {
    const first = { ...operation(), screen: FIRST_SCREEN };
    const { fake } = menuBarApp();
    const { surface } = await launched(fake, { observe: false });
    const [focus] = await surface.locate(testId('focus'), first);
    await surface.perform(focus!.ref, { kind: 'tap' }, first);
    expect(last(fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'click' });
    // The snapshot fixture is of window w-8032: the listing names it so, which makes it the first window.
    const windowed = await launched({ statusItems: [ok(statusItems(false))], listWindows: [windows(() => [{ id: 'w-8032', is_focused: true }])] }, { observe: false });
    const [item] = await windowed.surface.locate(testId('focus'), first);
    await windowed.surface.perform(item!.ref, { kind: 'tap' }, first);
    expect(last(windowed.fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'click' });
  });

  it('gives a status item a new id once the app showed none in between', async () => {
    const { surface } = await launched({ statusItems: [ok(statusItems(false)), ok(statusItems(false)), ok(null), ok(statusItems(false))] }, { observe: false });
    const [first] = await surface.locate(testId('focus'), operation());
    expect(await surface.locate(testId('focus'), operation())).toEqual([]);
    const [again] = await surface.locate(testId('focus'), operation());
    expect(again?.ref.id).not.toBe(first?.ref.id);
  });

  it('acts on a status item while a test holds another window active', async () => {
    const { surface, fake } = await launched({ statusItems: [ok(statusItems(false))], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }])] }, { observe: false });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    const [focus] = await surface.locate(testId('focus'), operation());
    await surface.perform(focus!.ref, { kind: 'tap' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'click' });
  });

  it('never takes a read of the status items the app did not answer for an app that shows none', async () => {
    const busy = failure('APP_UNRESPONSIVE', 'not_delivered', 'the app did not answer in time', { retryable: true });
    let stalled = false;
    const { fake } = menuBarApp({ statusItems: [() => (stalled ? busy : ok(statusItems(false)))] });
    const { surface } = await launched(fake, { observe: false });
    stalled = true;
    await expect(surface.locate(testId('focus'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    // Beside a window too: the window alone is not the whole screen.
    let stalls = false;
    const windowed = await launched({ statusItems: [() => (stalls ? busy : ok(null))] }, { observe: false });
    stalls = true;
    await expect(windowed.surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('reads a status items read cut short as a screen read only in part', async () => {
    const { surface } = await launched({ statusItems: [ok({ ...statusItems(false), complete: false })] }, { observe: false });
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/read only in part/) });
  });

  it("reads a status popover's long list whole for a locator, and leaves its rows out of view out for an observation, as a window's", async () => {
    const row = (index: number) => ({ ref_id: `@s:e${index + 2}`, role: 'row', name: `Timer ${index}`, native_id: { kind: 'ax_identifier', value: `timer-${index}` } });
    const popover = (whole: boolean): RawSnapshot => {
      const list = { ref_id: '@s:e2', role: 'table', name: 'Timers', children: whole ? [row(1), row(90)] : [row(1)], ...(whole ? {} : { elided: 120 }) };
      return { snapshot_id: 's', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@s:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [list] }] }] } };
    };
    const { surface, fake } = await launched({ statusItems: [(_fake, args) => ok(popover((args[0] as { offscreenItems?: boolean }).offscreenItems === true))] }, { observe: false });
    await expect(surface.locate(testId('timer-90'), operation())).resolves.toHaveLength(1);
    const observed = await surface.observe(operation(), undefined);
    const find = (node: SemanticNode): SemanticNode | undefined => (node.role === 'table' ? node : (node.children ?? []).map(find).find((found) => found !== undefined));
    const table = find(observed.root);
    expect(table).toMatchObject({ name: 'Timers', childrenOutOfView: 120 });
    expect(table?.children?.map((child) => child.testId)).toEqual(['timer-1']);
    expect(fake.of('statusItems').map((call) => (call.args[0] as { offscreenItems?: boolean }).offscreenItems).slice(-2)).toEqual([true, false]);
  });

  it('reads the status items of an app with no Dock icon under a system dialog, and never those of one with a Dock icon as its screen', async () => {
    const dialog = windows(() => [{ id: 'w-siri', is_focused: true, system: true }]);
    const { fake } = menuBarApp({ listWindows: [ok([]), dialog] });
    const { surface } = await launched(fake, { observe: false });
    expect(await surface.locate(testId('focus'), operation())).toHaveLength(1);
    const docked = await launched({ statusItems: [ok(statusItems(false))], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), dialog] }, { observe: false });
    await expect(docked.surface.locate(testId('focus'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/only a system dialog/) });
  });

  it('refuses a screenshot and a key for an app that shows only status items, saying why', async () => {
    const { fake } = menuBarApp();
    const { surface } = await launched(fake, { observe: false });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toThrow('SpikeForm has no window to capture: a screenshot is of a window, and its status items are in none');
    await expect(surface.pressKey('Escape', operation())).rejects.toThrow('SpikeForm runs but has no window, so no key can reach it; nothing was sent');
  });

  it('fails, never with an empty screen or a closed window, once the screen locks after the open', async () => {
    const both = windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }]);
    const fake = fakeDriver({ listWindows: [both, both, ok([])] });
    const { surface } = await launched(fake, { observe: false });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    fake.locked = true;
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject(LOCKED);
    // The window stays the active one: a locked screen lists none, which is no proof that it closed.
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject(LOCKED);
  });

  it('gives the driver a read budget that ends before the call is cut off, so a read cut short still answers', async () => {
    const { surface, fake } = await launched({}, { observe: false });
    await surface.observe({ ...operation(), timeoutMs: 5_000 }, undefined);
    const { timeoutMs } = last(fake, 'snapshot') as { timeoutMs: number };
    expect(timeoutMs).toBeLessThan(5_000);
    expect(timeoutMs).toBeGreaterThanOrEqual(4_000);
  });

  it('says the screen is locked when it lists the windows as ones accessibility cannot read', async () => {
    const unreadable = windows(() => [{ id: 'w-mine', is_focused: true, accessible: false }]);
    const fake = fakeDriver({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), unreadable] });
    const { surface } = await launched(fake, { observe: false });
    fake.locked = true;
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject(LOCKED);
  });

  it('fails, never with a closed window, when the screen locks between the window list and the read', async () => {
    const fake = fakeDriver({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }])], snapshot: [snapshotAnswer('macos/appkit-form'), failure('WINDOW_NOT_FOUND', 'not_delivered')] });
    const { surface } = await launched(fake, { observe: false });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    fake.locked = true;
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject(LOCKED);
  });

  it('never reads the Siri dialog in place of a window of the app it cannot read', async () => {
    const list = windows(() => [{ id: 'w-doc', visible: true, accessible: false }, { id: 'w-siri', is_focused: true, system: true }]);
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), list] }, { observe: false });
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(fake.of('snapshot').map((call) => (call.args[0] as { windowId: string }).windowId)).not.toContain('w-siri');
    const alone = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-siri', is_focused: true, system: true }])] }, { observe: false });
    await expect(alone.surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/system dialog/) });
  });

  it('reads the main window before the first one listed when the app in the background has none focused', async () => {
    const list = windows(() => [{ id: 'w-dialog', visible: true }, { id: 'w-doc', visible: true, is_main: true }]);
    const { surface, fake } = await launched({ listWindows: [list] }, { observe: false });
    await surface.observe(operation(), undefined);
    expect((last(fake, 'snapshot') as { windowId: string }).windowId).toBe('w-doc');
  });

  it("reads the app's own window, not the Siri dialog macOS put in focus over it, unless the test makes the dialog active", async () => {
    const list = windows(() => [{ id: 'w-siri', is_focused: true, system: true }, { id: 'w-doc', visible: true }]);
    const { surface, fake } = await launched({ listWindows: [list] }, { observe: false });
    await surface.observe(operation(), undefined);
    expect((last(fake, 'snapshot') as { windowId: string }).windowId).toBe('w-doc');
    await surface.activateWindow('w-siri', { signal, timeoutMs: 5_000 });
    await surface.observe(operation(), undefined);
    expect((last(fake, 'snapshot') as { windowId: string }).windowId).toBe('w-siri');
  });

  it('reads the next window when the focused-first one is a panel accessibility cannot read', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-panel', visible: true }, { id: 'w-doc', visible: true }])], snapshot: [snapshotAnswer('macos/appkit-form'), failure('WINDOW_NOT_FOUND', 'not_delivered', 'no accessibility element', { kind: 'window_without_accessibility_element' }), snapshotAnswer('macos/appkit-form')] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    expect(observed.root.children?.length).toBeGreaterThan(0);
    expect(fake.of('snapshot').slice(1).map((call) => (call.args[0] as { windowId: string }).windowId)).toEqual(['w-panel', 'w-doc']);
  });

  it('reads no empty screen from an app whose windows accessibility cannot read, and lets a locator read again', async () => {
    const unreadable = failure('WINDOW_NOT_FOUND', 'not_delivered', 'no accessibility element', { kind: 'window_without_accessibility_element' });
    const { surface } = await launched({ snapshot: [snapshotAnswer('macos/appkit-form'), unreadable] }, { observe: false });
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/could be read/) });
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('reads no empty screen from an app that quit, and lists no screen nor activates or reads a named one', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), ok([])] }, { observe: false });
    process.kill(fake.pid, 'SIGKILL');
    expect(await gone(fake.pid)).toBe(true);
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/quit/) });
    await expect(surface.screens({ ...operation(), screenId: FIRST_SCREEN })).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    await expect(surface.activateScreen(FIRST_SCREEN, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(surface.screens(operation())).resolves.toMatchObject({ screens: [] });
  });

  it('takes a process whose start time changed as the app quit, as when another process took its id, and kills nothing', async () => {
    const { surface, fake } = await launched({}, { observe: false });
    const pid = fake.pid;
    // Another process holds the id: its start time differs from the app's, and it carries no launch token of the engine's.
    fake.startTimes.set(pid, 42);
    fake.carriers.delete(pid);
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/quit/) });
    await expect(surface.screens({ signal, timeoutMs: 5_000 })).resolves.toMatchObject({ screens: [] });
    await surface.close(signal, 5_000);
    expect(await gone(pid, 300)).toBe(false);
  });

  it('refuses a placeholder query, which macOS names a field by already', async () => {
    const { surface } = await launched({ snapshot: [snapshotAnswer('macos/sign-in-form')] }, { observe: false });
    const placeholder = { kind: 'query', query: { kind: 'placeholder', value: { kind: 'string', value: 'Username', exact: true } } } as const;
    await expect(surface.locate(placeholder, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const textbox = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } } } as const;
    await expect(surface.locate({ kind: 'filter', source: textbox, has: placeholder }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    // Under a custom node too, before the node itself is refused for want of a custom resolver.
    const underCustom = { kind: 'custom', type: 'selector', value: 'input', scope: placeholder } as const;
    await expect(surface.locate(underCustom, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('placeholder') });
    const named = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true }, name: { kind: 'string', value: 'Username', exact: true } } } as const;
    await expect(surface.locate(named, operation())).resolves.toHaveLength(1);
  });

  it('counts no matches in a window read in part, and lets the locator read again', async () => {
    const partial = snapshotAnswer('macos/appkit-form') as { ok: true; data: Record<string, unknown> };
    const cut = { ...partial, data: { ...partial.data, complete: false } };
    const { surface } = await launched({ snapshot: [cut, cut, cut, snapshotAnswer('macos/appkit-form')] }, { observe: false });
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/read only in part/) });
    await expect(surface.locate(testId('username'), operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(surface.locate(testId('username'), operation())).resolves.toHaveLength(1);
  });

  it('lists the items of a long list out of view only for a locator, and answers from a read that left some out only what never matches one', async () => {
    const window = { name: 'Processes', bounds: { x: 0, y: 0, width: 300, height: 300 } };
    const row = (name: string, ref: string, y: number) => ({ role: 'row', name, ref_id: ref, bounds: { x: 0, y, width: 300, height: 20 }, ...(y > 300 ? { states: ['offscreen'] } : {}) });
    const sort = { role: 'button', name: '% CPU', ref_id: '@s:e3', bounds: { x: 0, y: 0, width: 60, height: 10 } };
    const read = screen('w-mine', { ...window, children: [{ role: 'table', ref_id: '@s:e1', elided: 1_000, children: [row('Finder', '@s:e2', 10), row('Dock', '@s:e4', 900)] }, sort] });
    const { surface, fake } = await launched({ snapshot: [read] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    expect(observed).not.toHaveProperty('truncated');
    expect(observed.root.children?.[0]).toMatchObject({ role: 'table', childrenOutOfView: 1_000 });
    const role = (value: string, name?: string) =>
      ({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } as const }) } }) as const;
    const text = (value: string) => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }) as const;
    // A role query never matches a node out of view, as on the web, so the items left out change none of its answers: none for a row out of view too.
    await expect(surface.locate(role('button', '% CPU'), operation())).resolves.toHaveLength(1);
    await expect(surface.locate(role('row'), operation())).resolves.toHaveLength(1);
    await expect(surface.locate(role('row', 'Safari'), operation())).resolves.toHaveLength(0);
    await expect(surface.locate({ kind: 'filter', source: role('row'), hasText: { kind: 'string', value: 'Finder', exact: false } }, operation())).resolves.toHaveLength(1);
    await expect(surface.locate({ ...role('row'), scope: role('table') }, operation())).resolves.toHaveLength(1);
    // A text query matches hidden nodes, so an item left out could be one more match, even beside one on screen; so could a filter on what the table holds,
    // and the first match of a text scope could be an item left out, whose rows a role query would then not reach.
    const table = { kind: 'filter', source: role('table'), hasText: { kind: 'string', value: 'Safari', exact: false } } as const;
    const scoped = { ...role('row'), scope: { kind: 'index', source: text('Finder'), index: 'first' } } as const;
    for (const expression of [text('Finder'), text('Dock'), table, scoped]) {
      await expect(surface.locate(expression, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/too long to read whole/) });
    }
    const offscreen = fake.of('snapshot').map((call) => (call.args[0] as { offscreenItems: boolean }).offscreenItems);
    // Opening the app and observing read as the agent sees the window; each of the nine locates lists the items out of view.
    expect(offscreen.slice(0, -9).every((listed) => !listed)).toBe(true);
    expect(offscreen.slice(-9)).toEqual(Array.from({ length: 9 }, () => true));
  });

  it('answers a window read the deadline stopped as the timeout it is, so a wait ends on its last whole read', async () => {
    const partial = snapshotAnswer('macos/appkit-form') as { ok: true; data: Record<string, unknown> };
    const stopped = { ...partial, data: { ...partial.data, complete: false, timed_out: true } };
    const { surface } = await launched({ snapshot: [stopped] }, { observe: false });
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
  });

  it('reads the whole window for a locator even with interactive snapshots, so a label is found', async () => {
    const window = { name: 'Form', bounds: { x: 0, y: 0, width: 100, height: 100 } };
    const label = { role: 'statictext', value: 'Not signed in', bounds: { x: 10, y: 40, width: 80, height: 20 } };
    const button = { role: 'button', name: 'Sign in', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 50, height: 20 } };
    const read = { ...screen('w-mine', { ...window, children: [button, label] }), interactive: screen('w-mine', { ...window, children: [button] }) };
    const { surface, fake } = await launched({ snapshot: [read] }, { observe: false, options: { snapshot: 'interactive' } });
    const observed = await surface.observe(operation(), undefined);
    expect(observed.root.children).toHaveLength(1);
    expect(await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Not signed in', exact: true } } }, operation())).toHaveLength(1);
    const reads = fake.of('snapshot').map((call) => (call.args[0] as { interactive: boolean }).interactive);
    expect(reads.slice(-2)).toEqual([true, false]);
  });

  it("reads a window's title from the driver's list, and lists the app's windows", async () => {
    const { surface } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', title: 'Spike Form', is_focused: true }]), windows(() => [{ id: 'w-mine', title: 'Spike Form', is_focused: true }, { id: 'w-prefs', title: 'Preferences' }, { id: 'w-untitled' }])] }, { observe: false });
    expect(await surface.screens({ signal, timeoutMs: 5_000 })).toMatchObject({ activeId: 'w-mine', screens: [
      { id: 'w-mine', title: 'Spike Form' },
      { id: 'w-prefs', title: 'Preferences' },
      { id: 'w-untitled', title: '' },
    ] });
  });

  it('gives no id to a control under a node a read cut short, which may hide its twin', async () => {
    const window = { name: 'Rows', bounds: { x: 0, y: 0, width: 300, height: 300 } };
    const remove = (ref: string, x: number) => ({ role: 'button', name: 'Delete', ref_id: ref, bounds: { x, y: 10, width: 60, height: 20 } });
    const list = (nodes: readonly unknown[], cut = false) => ({ role: 'list', name: 'Rows', ...(cut ? { subtree_truncated: true } : {}), children: nodes });
    const read = (tree: unknown, complete = true) => screen('w-mine', { ...window, children: [tree] }, { complete });
    const { surface } = await launched({ snapshot: [read(list([remove('@s:e1', 200)])), read(list([remove('@s:e1', 200)])), read(list([remove('@s:e2', 10)], true), false)] }, { observe: false });
    const first = await surface.observe(operation(), undefined);
    const cut = await surface.observe(operation(), undefined);
    expect(cut.root.children?.[0]?.children?.[0]?.ref.id).not.toBe(first.root.children?.[0]?.children?.[0]?.ref.id);
  });

  it('keeps no identity for a control under a look-alike, so reads do not pile them up', async () => {
    const card = (ref: string) => ({ role: 'group', name: 'Card', children: [{ role: 'button', name: 'Open', ref_id: ref, bounds: { x: 10, y: 10, width: 60, height: 20 } }] });
    const read = screen('w-mine', { name: 'Cards', bounds: { x: 0, y: 0, width: 300, height: 300 }, subtree_truncated: true, children: [card('@s:e1'), card('@s:e2')] }, { complete: false, truncated: true });
    const { surface } = await launched({ snapshot: [read] }, { observe: false });
    const ids = (surface as unknown as { ids: Map<string, string> }).ids;
    await surface.observe(operation(), undefined);
    const size = ids.size;
    for (let index = 0; index < 5; index += 1) await surface.observe(operation(), undefined);
    expect(ids.size).toBe(size);
  });

  it('gives no id to a control beside a wrapper the read cut off at the depth limit, which may hide its twin', async () => {
    const remove = (ref: string, x: number) => ({ role: 'button', name: 'Delete', ref_id: ref, bounds: { x, y: 10, width: 60, height: 20 } });
    const read = (nodes: readonly unknown[]) => screen('w-mine', { name: 'Rows', bounds: { x: 0, y: 0, width: 300, height: 300 }, children: [{ role: 'list', name: 'Rows', children: nodes }] });
    const { surface } = await launched({ snapshot: [read([remove('@s:e1', 200)]), read([remove('@s:e1', 200)]), read([remove('@s:e2', 10), { role: 'group', children_count: 2 }])] }, { observe: false });
    const first = await surface.observe(operation(), undefined);
    const cut = await surface.observe(operation(), undefined);
    expect(cut.root.children?.[0]?.children?.[0]?.ref.id).not.toBe(first.root.children?.[0]?.children?.[0]?.ref.id);
  });

  it("passes no id on through a read cut short that gave the twins' parent a fresh id", async () => {
    const item = (name: string, ref: string) => ({ role: 'menuitem', name, ref_id: ref, native_id: { kind: 'ax_identifier', value: 'menuItemSelected:' }, bounds: { x: 10, y: 10, width: 100, height: 20 } });
    const read = (items: readonly unknown[], cut = false) =>
      screen('w-mine', { name: 'Menu', bounds: { x: 0, y: 0, width: 300, height: 300 }, ...(cut ? { subtree_truncated: true } : {}), children: [{ role: 'menu', name: 'Actions', children: items }] }, cut ? { complete: false, truncated: true } : {});
    const { surface } = await launched({ snapshot: [read([item('Archive', '@s:e1')]), read([item('Archive', '@s:e1')]), read([item('Archive', '@s:e1'), item('Delete', '@s:e2')], true), read([item('Delete', '@s:e2')])] }, { observe: false });
    const first = await surface.observe(operation(), undefined);
    await surface.observe(operation(), undefined);
    const final = await surface.observe(operation(), undefined);
    const only = (observed: typeof first) => observed.root.children?.[0]?.children?.[0];
    expect(only(final)?.name).toBe('Delete');
    expect(only(final)?.ref.id).not.toBe(only(first)?.ref.id);
  });

  it('keeps the id of a control a read cut short did not reach, and retires one it saw a twin take', async () => {
    const mail = { role: 'textfield', name: 'To', ref_id: '@s:e1', native_id: { kind: 'ax_identifier', value: 'mail' }, bounds: { x: 10, y: 10, width: 100, height: 20 } };
    const send = { role: 'button', name: 'Send', ref_id: '@s:e2', bounds: { x: 10, y: 40, width: 60, height: 20 } };
    const read = (nodes: readonly unknown[], complete = true) => screen('w-mine', { name: 'Mail', bounds: { x: 0, y: 0, width: 300, height: 300 }, children: nodes }, { complete });
    const { surface } = await launched({ snapshot: [read([mail, send]), read([mail, send]), read([{ ...send, ref_id: '@s:e3' }, send], false), read([mail, send])] }, { observe: false });
    const idOf = (root: SemanticNode, name: string) => root.children?.find((node) => node.name === name)?.ref.id;
    const first = await surface.observe(operation(), undefined);
    await surface.observe(operation(), undefined);
    const final = await surface.observe(operation(), undefined);
    expect(idOf(final.root, 'To')).toBe(idOf(first.root, 'To'));
    expect(idOf(final.root, 'Send')).not.toBe(idOf(first.root, 'Send'));
  });

  it('retires the ids a read that left items of a long list out did not see, inside the list and out', async () => {
    const row = (name: string, ref: string) => ({ role: 'row', name, ref_id: ref, bounds: { x: 0, y: 10, width: 300, height: 20 } });
    const send = { role: 'button', name: 'Send', ref_id: '@s:e9', bounds: { x: 10, y: 250, width: 60, height: 20 } };
    const table = (elided: number, ...rows: readonly unknown[]) => ({ role: 'table', ref_id: '@s:e1', ...(elided > 0 ? { elided } : {}), children: rows });
    const read = (nodes: readonly unknown[]) => screen('w-mine', { name: 'Processes', bounds: { x: 0, y: 0, width: 300, height: 300 }, children: nodes });
    const whole = read([table(0, row('Finder', '@s:e2'), row('Dock', '@s:e3')), send]);
    const { surface } = await launched({ snapshot: [whole, whole, read([table(1, row('Finder', '@s:e2'))]), whole] }, { observe: false });
    const rowId = (root: SemanticNode, name: string) => root.children?.[0]?.children?.find((node) => node.name === name)?.ref.id;
    const idOf = (root: SemanticNode, name: string) => root.children?.find((node) => node.name === name)?.ref.id;
    const first = await surface.observe(operation(), undefined);
    // The rows of a list that left items out may have a twin it did not list, so none takes an id; nor do they keep their earlier ones, which a row that went
    // could otherwise pass on to a new row named the same.
    const middle = await surface.observe(operation(), undefined);
    expect(middle.root.children?.[0]).toMatchObject({ childrenOutOfView: 1 });
    const final = await surface.observe(operation(), undefined);
    expect(rowId(final.root, 'Finder')).not.toBe(rowId(first.root, 'Finder'));
    expect(rowId(final.root, 'Dock')).not.toBe(rowId(first.root, 'Dock'));
    // The button went while the list left items out, a read whole for everything else: it never passes its id on.
    expect(idOf(final.root, 'Send')).not.toBe(idOf(first.root, 'Send'));
  });
});

describe('DesktopSurface: windows', () => {
  it('reads only the window a test made active, whichever has focus, and marks it in the list', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', title: 'Mine', is_focused: true }, { id: 'w-panel', title: 'Panel', is_focused: false }])] });
    expect(await surface.screens({ signal, timeoutMs: 5_000 })).toMatchObject({ activeId: 'w-mine', screens: [{ id: 'w-mine', title: 'Mine' }, { id: 'w-panel', title: 'Panel' }] });
    await expect(surface.activateWindow('w-gone', { signal, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/has closed/) });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await surface.observe(operation(), undefined);
    expect(last(fake, 'snapshot')).toMatchObject({ windowId: 'w-panel' });
    expect(await surface.screens({ signal, timeoutMs: 5_000 })).toMatchObject({ activeId: 'w-panel', screens: [{ id: 'w-mine', title: 'Mine' }, { id: 'w-panel', title: 'Panel' }] });
    await surface.activateWindow('w-mine', { signal, timeoutMs: 5_000 });
    await surface.observe(operation(), undefined);
    expect(last(fake, 'snapshot')).toMatchObject({ windowId: 'w-mine' });
  });

  it('acts on no node read in another window than the one a test made active', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }])] });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(inputs(fake)).toEqual([]);
  });

  it('reads again, never another window or an empty screen, when the active window closed between the list and the read', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }])], snapshot: [snapshotAnswer('macos/appkit-form'), snapshotAnswer('macos/appkit-form'), failure('WINDOW_NOT_FOUND', 'not_delivered')] });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await expect(surface.locate(testId('nowhere'), operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/could be read/) });
    expect(last(fake, 'snapshot')).toMatchObject({ windowId: 'w-panel' });
  });

  it('follows the focused window again once the active window closed, as a closed tab hands the screen on', async () => {
    const both = windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel' }]);
    const { surface, fake } = await launched({ listWindows: [both, both, both, windows(() => [{ id: 'w-mine', is_focused: true }])] });
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await surface.locate(testId('nowhere'), operation());
    expect(last(fake, 'snapshot')).toMatchObject({ windowId: 'w-mine' });
    expect(await surface.screens({ signal, timeoutMs: 5_000 })).toMatchObject({ activeId: 'w-mine', screens: [{ id: 'w-mine', title: '' }] });
    await surface.pressKey('Enter', operation());
    expect(last(fake, 'press')).toMatchObject({ windowId: 'w-mine' });
  });
});

describe('DesktopSurface: closing screens', () => {
  const mine = { id: 'w-mine', title: 'Sign In', is_focused: true };
  const panel = { id: 'w-panel', title: 'Controls' };

  it('closes a window through its handle, and leaves one that already closed alone', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [mine, panel])], closeWindow: [ok({}), failure('WINDOW_NOT_FOUND', 'not_delivered', 'the app has no window')] });
    const controls = (await surface.screens(operation())).screens[1]!;
    await surface.closeScreen(controls.id, operation());
    expect(fake.of('closeWindow').map((call) => call.args)).toEqual([[fake.pid, 'w-panel']]);
    await surface.closeScreen(controls.id, operation());
  });

  it('reports a window that stayed open as a close that may have landed, and refuses one with no close button or that accessibility cannot read', async () => {
    const { surface } = await launched({
      listWindows: [windows(() => [mine, panel])],
      closeWindow: [failure('ACTION_FAILED', 'delivered_unverified', 'the window stayed open'), failure('WINDOW_NOT_FOUND', 'not_delivered', 'no accessibility element', { kind: 'window_without_accessibility_element' }), failure('ACTION_NOT_SUPPORTED', 'not_delivered', 'the window has no close button')],
    });
    await expect(surface.closeWindow('w-panel', operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/stayed open/) });
    await expect(surface.closeWindow('w-panel', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no accessibility element/) });
    await expect(surface.closeWindow('w-panel', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no close button/) });
  });
});

describe('DesktopSurface: pixels', () => {
  type Form = { ok: true; data: { complete?: boolean; tree: { bounds: { width: number; height: number }; children_count?: number } } };
  const form = () => renamed('macos/sign-in-form', 'w-8321', 'w-mine') as Form;
  const plain = () => JSON.parse(JSON.stringify(form()).replaceAll('"secure"', '"required"')) as Form;
  const capture = (answer: Form): Answer => ({ ok: true, writePng: { width: answer.data.tree.bounds.width, height: answer.data.tree.bounds.height }, data: { scale_factor: 1 } });

  it('captures a window read whole, though the read of the status items beside it was cut short', async () => {
    const shot = plain();
    const { surface } = await launched({ snapshot: [shot], screenshot: [capture(shot)], statusItems: [ok({ ...statusItems(false), complete: false })] });
    surface.open({});
    await expect(surface.screenshot({}, operation())).resolves.toBeInstanceOf(Uint8Array);
  });

  it('captures the window as PNG bytes with every secure field painted over', async () => {
    const shot = form();
    const { surface, fake } = await launched({ snapshot: [shot], screenshot: [capture(shot)] });
    surface.open({});
    const bytes = await surface.screenshot({}, operation());
    expect(decodeSync(Buffer.from(bytes))).toMatchObject({ width: 420, height: 352 });
    // The unmasked capture goes to the worker's private directory, and is removed.
    const file = last<{ path: string; windowId: string }>(fake, 'screenshot')!;
    expect(file.windowId).toBe('w-mine');
    expect(file.path.startsWith(workerHome(surface))).toBe(true);
    expect(existsSync(file.path)).toBe(false);
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toMatchObject({ mediaType: 'image/png', scale: 1 });
    expect(observed.maskedRegionCount).toBe(1);
  });

  it('withholds a screenshot when the snapshot did not read the whole window', async () => {
    const partial = form();
    const { surface } = await launched({ snapshot: [{ ...partial, data: { ...partial.data, complete: false } }] });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/did not read the whole window/) });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    // Withheld pixels still report the regions masked, none, so the harness reads unproven masking, not a missing screenshot.
    expect(observed.maskedRegionCount).toBe(0);
  });

  it('captures a window whose long list left out items out of view, which draw nothing, and reads none of them for the mask', async () => {
    const shot = form();
    const elided = { ...shot, data: { ...shot.data, tree: { ...shot.data.tree, elided: 1_000 } } };
    const { surface, fake } = await launched({ snapshot: [elided], screenshot: [capture(shot)] }, { observe: false, options: { snapshot: 'interactive' } });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeDefined();
    expect(observed.maskedRegionCount).toBe(1);
    expect(fake.of('snapshot').every((call) => (call.args[0] as { offscreenItems: boolean }).offscreenItems === false)).toBe(true);
  });

  it('tries a window with no secure field again when its read ran out of time, and refuses one deeper than maxDepth', async () => {
    const window = plain();
    const outOfTime = { ...window, data: { ...window.data, complete: false } };
    const timed = await launched({ screenshot: [capture(window)], snapshot: [window, outOfTime, window] }, { observe: false });
    const first = await timed.surface.observe(operation(), { pixels: true });
    expect(first.pixels).toBeUndefined();
    expect(first).not.toHaveProperty('maskedRegionCount');
    const second = await timed.surface.observe(operation(), { pixels: true });
    expect(second.pixels).toBeDefined();
    expect(second.maskedRegionCount).toBe(0);
    const deep = { ...window, data: { ...window.data, tree: { ...window.data.tree, children_count: 999 } } };
    const { surface } = await launched({ screenshot: [capture(window)], snapshot: [window, deep] }, { observe: false });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/deeper than desktop\(\{ maxDepth \}\) reads \(24 levels\)/) });
    expect((await surface.observe(operation(), { pixels: true })).maskedRegionCount).toBe(0);
  });

  it('reports a capture that failed as no screenshot, not as masking it could not prove', async () => {
    const denied = failure('PERM_DENIED', 'not_delivered', 'screencapture could not capture the window; it needs Screen Recording permission');
    const { surface } = await launched({ snapshot: [form()], screenshot: [denied] });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toThrow(/Screen Recording permission/);
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    expect(observed).not.toHaveProperty('maskedRegionCount');
  });

  it('fails an observation cancelled while its pixels are captured, rather than return it without them', async () => {
    const { surface, fake } = await launched({ snapshot: [form()], screenshot: [{ ok: true, data: { scale_factor: 1 }, sleepMs: 5_000 }] });
    const controller = new AbortController();
    const observed = surface.observe({ ...operation(), signal: controller.signal }, { pixels: true }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    while (fake.of('screenshot').length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    expect(await observed).toMatchObject({ code: 'CANCELLED' });
  });

  it('keeps no screenshot, and returns no pixels, for a step cancelled while its capture is masked', async () => {
    const shot = form();
    for (const take of ['screenshot', 'observe'] as const) {
      const controller = new AbortController();
      // The read after the capture answers, then the step is cancelled: the masking and encoding that follow find it so.
      const cancelAfterRead: Scripted = (fake) => {
        if (fake.of('screenshot').length > 0) controller.abort();
        return shot;
      };
      const { surface, fake } = await launched({ snapshot: [shot, cancelAfterRead], screenshot: [capture(shot)] }, { observe: false });
      surface.open({});
      const taken = take === 'screenshot' ? surface.screenshot({}, { ...operation(), signal: controller.signal }) : surface.observe({ ...operation(), signal: controller.signal }, { pixels: true });
      await expect(taken).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(fake.of('screenshot')).toHaveLength(1);
    }
  });

  it('refuses a screenshot as a policy when a password field has no bounds to mask', async () => {
    // The AppKit form's password field was captured with no bounds.
    const { surface } = await launched({});
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    expect(observed.maskedRegionCount).toBe(0);
  });

  it('withholds a screenshot when a secure field moved while it was captured, and keeps one that did not', async () => {
    const shot = form();
    const moved = JSON.parse(JSON.stringify(shot).replace('"y":675', '"y":700')) as Answer;
    const steady = await launched({ screenshot: [capture(shot)], snapshot: [shot] });
    steady.surface.open({});
    await expect(steady.surface.screenshot({}, operation())).resolves.toBeInstanceOf(Uint8Array);
    const { surface } = await launched({ screenshot: [capture(shot)], snapshot: [shot, shot, shot, moved] });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/window changed while it was captured/) });
  });

  it('withholds a capture as a policy when the read after it fails and a secure field is on screen', async () => {
    const shot = form();
    const { surface } = await launched({ screenshot: [capture(shot)], snapshot: [shot, shot, failure('WINDOW_NOT_FOUND', 'not_delivered')] }, { observe: false });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    expect(observed.maskedRegionCount).toBe(0);
  });

  it('withholds a capture of the wrong size as a policy when a secure field is on screen', async () => {
    const shot = form();
    const { width, height } = shot.data.tree.bounds;
    const { surface } = await launched({ screenshot: [{ ok: true, writePng: { width: width + 10, height }, data: { scale_factor: 1 } }], snapshot: [shot] });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/does not match the window/) });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    expect(observed.maskedRegionCount).toBe(0);
  });

  it('reports a window with no secure field that changed size during the capture as no screenshot, so the next capture may work', async () => {
    const window = plain();
    const grown = JSON.parse(JSON.stringify(window).replace('"height":352', '"height":360')) as Answer;
    const shot = await launched({ screenshot: [capture(window)], snapshot: [window, window, window, grown] });
    shot.surface.open({});
    await expect(shot.surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/changed size while it was captured/) });
    const { surface } = await launched({ screenshot: [capture(window)], snapshot: [window, window, window, grown] });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.pixels).toBeUndefined();
    expect(observed).not.toHaveProperty('maskedRegionCount');
  });

  it('takes no screenshot with interactive snapshots when the window changed size between the read and the whole read', async () => {
    const tree = (width: number) => ({ name: 'Form', bounds: { x: 0, y: 0, width, height: 100 }, children: [{ role: 'button', name: 'Save', ref_id: '@s:e1', bounds: { x: width - 50, y: 10, width: 40, height: 20 } }] });
    const { surface } = await launched({ snapshot: [screen('w-mine', tree(100)), screen('w-mine', tree(100)), screen('w-mine', tree(200))], screenshot: [{ ok: true, writePng: { width: 200, height: 100 }, data: { scale_factor: 1 } }] }, { observe: false, options: { snapshot: 'interactive' } });
    const observed = await surface.observe(operation(), { pixels: true });
    expect(observed.viewport.width).toBe(100);
    expect(observed.pixels).toBeUndefined();
    expect(observed).not.toHaveProperty('maskedRegionCount');
  });

  it('reads the whole window for a screenshot even with interactive snapshots', async () => {
    const { surface, fake } = await launched({ snapshot: [form()] }, { options: { snapshot: 'interactive' } });
    surface.open({});
    await surface.screenshot({}, operation()).catch(() => undefined);
    const reads = fake.of('snapshot').map((call) => (call.args[0] as { interactive: boolean }).interactive);
    expect(reads.at(-1)).toBe(false);
    expect(reads).toContain(true);
  });

  it("keeps the ids of an interactive screen across the whole reads a screenshot's mask takes", async () => {
    const field = { role: 'textfield', name: 'Name', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 50, height: 20 } };
    const window = { name: 'Form', bounds: { x: 0, y: 0, width: 100, height: 100 } };
    const interactive = screen('w-mine', { ...window, children: [field] });
    const whole = screen('w-mine', { ...window, children: [{ role: 'group', name: 'Details', children: [field] }] });
    const { surface } = await launched({ snapshot: [interactive, interactive, interactive, whole, whole, interactive], screenshot: [{ ok: true, writePng: { width: 100, height: 100 }, data: { scale_factor: 1 } }] }, { observe: false, options: { snapshot: 'interactive' } });
    surface.open({});
    const before = await surface.observe(operation(), undefined);
    await surface.screenshot({}, operation());
    const after = await surface.observe(operation(), undefined);
    expect(after.root.children?.[0]?.ref.id).toBe(before.root.children?.[0]?.ref.id);
  });

  it('cuts a screenshot to its clip, widened to whole pixels, and refuses a clip with none of it on the window', async () => {
    const shot = form();
    const { surface } = await launched({ snapshot: [shot], screenshot: [capture(shot)] });
    surface.open({});
    expect(decodeSync(Buffer.from(await surface.screenshot({ clip: { x: 10, y: 20, width: 100.5, height: 50 } }, operation())))).toMatchObject({ width: 101, height: 50 });
    await expect(surface.screenshot({ clip: { x: 1_000, y: 1_000, width: 10, height: 10 } }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/outside the 420x352 window/) });
  });

  it('refuses a screenshot of an app that runs on with no window, naming no quit', async () => {
    const { surface } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), ok([])] }, { observe: false });
    surface.open({});
    await expect(surface.screenshot({}, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/runs but has no window to capture/) });
  });
});
