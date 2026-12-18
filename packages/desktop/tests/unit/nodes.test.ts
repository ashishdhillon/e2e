import { readFileSync } from 'node:fs';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { projectSnapshot, withStatusItems, type RawSnapshot } from '../../src/nodes.ts';

function load(name: string): RawSnapshot {
  return JSON.parse(readFileSync(new URL(`../fixtures/snapshots/${name}.json`, import.meta.url), 'utf8')) as RawSnapshot;
}

/** Ids as the surface hands them out: one per identity, kept across snapshots. */
function minter(): (identity: string | undefined) => string {
  const ids = new Map<string, string>();
  let fresh = 0;
  return (identity) => {
    if (identity === undefined) return `fresh${(fresh += 1)}`;
    if (!ids.has(identity)) ids.set(identity, `n${ids.size + 1}`);
    return ids.get(identity)!;
  };
}

function project(name: string) {
  return projectSnapshot(load(name), minter());
}

function all(node: SemanticNode): SemanticNode[] {
  return [node, ...(node.children ?? []).flatMap(all)];
}

function byTestId(root: SemanticNode, testId: string): SemanticNode | undefined {
  return all(root).find((node) => node.testId === testId);
}

describe('projectSnapshot', () => {
  it('maps an AppKit form onto the contract vocabulary', () => {
    const { root, bindings } = project('macos/appkit-form');
    expect(root).toMatchObject({ ref: { id: 'root' }, role: 'window', name: 'Spike Form' });
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username', value: 'bob', states: { focused: true } });
    expect(byTestId(root, 'remember')).toMatchObject({ role: 'checkbox', name: 'Remember me', states: { checked: false } });
    expect(byTestId(root, 'remember')?.value).toBeUndefined();
    expect(byTestId(root, 'plan')).toMatchObject({ role: 'combobox', name: 'Plan', value: 'Pro', states: { expanded: false } });
    expect(byTestId(root, 'sign-in')).toMatchObject({ role: 'button', name: 'Sign in' });
    const signIn = byTestId(root, 'sign-in')!;
    expect(bindings.get(signIn.ref.id)).toMatchObject({ ref: '@s1y1hxmo5pexrl:e5', actions: ['Click', 'SetFocus'] });
  });

  it("reads a heading's level from the app, else from its description", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'heading', name: 'Summary', level: 2 },
            { role: 'heading', name: 'Notes', description: 'heading level 3' },
            { role: 'heading', name: 'Plain' },
          ],
        },
      },
      minter(),
    );
    expect(all(root).filter((node) => node.role === 'heading').map((node) => [node.name, node.level])).toEqual([
      ['Summary', 2],
      ['Notes', 3],
      ['Plain', undefined],
    ]);
    const heading = (level: number) =>
      resolveExpression(
        { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, name: { kind: 'string', value: 'Summary', exact: true }, level } },
        [root],
      );
    expect(heading(2)).toHaveLength(1);
    expect(heading(1)).toEqual([]);
  });

  it('drops anonymous wrappers and keeps the controls', () => {
    const { root } = project('macos/sign-in-form');
    const nodes = all(root);
    expect(nodes.filter((node) => node.role === 'group' && node.name === undefined)).toEqual([]);
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username' });
    expect(byTestId(root, 'password')).toMatchObject({ inputPurpose: 'password', states: { secure: true } });
  });

  it("keeps every Close button the driver reports: it leaves the window's own out by their subrole", () => {
    const { root } = project('macos/sign-in-form');
    expect(all(root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Sign in']);
    const small = { width: 16, height: 16 };
    // An app's own small Close button, even in the title bar beside another, is the app's.
    const panel = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panel',
          bounds: { x: 100, y: 200, width: 400, height: 300 },
          children: [
            { role: 'button', name: 'Close', ref_id: '@s:e1', bounds: { x: 108, y: 208, ...small } },
            { role: 'button', name: 'Minimize', ref_id: '@s:e3', bounds: { x: 131, y: 208, ...small } },
          ],
        },
      },
      minter(),
    );
    expect(all(panel.root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Close', 'Minimize']);
  });

  it('marks no id stable that sits inside a look-alike, whose own id is new every snapshot', () => {
    const row = { role: 'row', children: [{ role: 'textfield', name: 'Name', ref_id: '@s:e1' }] };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [row, row, { role: 'textfield', name: 'Search', ref_id: '@s:e2' }] } }, minter());
    const stable = (name: string) => [...screen.bindings.values()].filter((binding) => binding.name === name).map((binding) => binding.stable);
    expect(stable('Name')).toEqual([false, false]);
    expect(stable('Search')).toEqual([true]);
  });

  it("reads an empty text field's value as the empty string, so getByDisplayValue('') finds it, and a password field's never", () => {
    const { root } = project('macos/sign-in-form');
    const empty = resolveExpression({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: '', exact: true } } }, [root]);
    expect(empty.map((node) => node.testId)).toEqual(['username']);
    expect(byTestId(root, 'password')?.value).toBeUndefined();
  });

  it('gives a control the same identity in every snapshot, its value aside', () => {
    const mint = minter();
    const before = projectSnapshot(load('macos/appkit-form'), mint);
    const after = projectSnapshot(load('macos/sign-in-form'), mint);
    expect(byTestId(after.root, 'username')?.ref.id).toBe(byTestId(before.root, 'username')?.ref.id);
    expect(byTestId(after.root, 'sign-in')?.ref.id).toBe(byTestId(before.root, 'sign-in')?.ref.id);
    const ids = [...after.bindings.keys()];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives look-alike siblings new ids every snapshot, so one never takes over another', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's1',
      tree: {
        role: 'window',
        name: 'List',
        children: [
          { role: 'button', name: 'Delete', ref_id: '@s1:e1' },
          { role: 'button', name: 'Delete', ref_id: '@s1:e2' },
          { role: 'button', name: 'Done', ref_id: '@s1:e3' },
        ],
      },
    };
    const mint = minter();
    const before = projectSnapshot(raw, mint);
    const after = projectSnapshot({ ...raw, tree: { ...raw.tree, children: raw.tree.children!.slice(1) } }, mint);
    const ids = (screen: typeof before, name: string) => (screen.root.children ?? []).filter((node) => node.name === name).map((node) => node.ref.id);
    expect(ids(after, 'Delete').some((id) => ids(before, 'Delete').includes(id))).toBe(false);
    expect(ids(after, 'Done')).toEqual(ids(before, 'Done'));
  });

  it('gives a row read without its content no identity, so it never takes the id of another row that scrolled out', () => {
    const mint = minter();
    const row = (name: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${name}`, states: unread ? ['offscreen', 'unread'] : [], ...(unread ? {} : { name, children: [{ role: 'statictext', value: name }] }) });
    const list = (a: boolean, b: boolean): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: [row('A', a), row('B', b)] }] } });
    const rows = (screen: ReturnType<typeof projectSnapshot>) => screen.root.children?.[0]?.children ?? [];
    const [shownA, unreadB] = rows(projectSnapshot(list(false, true), mint));
    const [unreadA, shownB] = rows(projectSnapshot(list(true, false), mint));
    expect(unreadA?.ref.id).not.toBe(unreadB?.ref.id);
    expect(unreadA?.states?.hidden).toBe(true);
    // Back on screen, a row takes the id its content gave it before.
    expect(rows(projectSnapshot(list(false, false), mint)).map((node) => node.ref.id)).toEqual([shownA?.ref.id, shownB?.ref.id]);
  });

  it('keeps a row read without its content among its look-alikes, so a sibling never takes over their shared id', () => {
    const mint = minter();
    const row = (ref: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${ref}`, native_id: { kind: 'ax_identifier', value: 'item' }, states: unread ? ['offscreen', 'unread'] : [] });
    const list = (...rows: ReturnType<typeof row>[]): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: rows }] } });
    const ids = (screen: ReturnType<typeof projectSnapshot>) => (screen.root.children?.[0]?.children ?? []).map((node) => node.ref.id);
    const [alone] = ids(projectSnapshot(list(row('a', false)), mint));
    const [, shown] = ids(projectSnapshot(list(row('a', true), row('b', false)), mint));
    expect(shown).not.toBe(alone);
  });

  it('reports the read-only state toBeEditable reads: of a text field always, of a combo box only when it takes text', () => {
    const form = project('macos/sign-in-form').root;
    expect(byTestId(form, 'username')?.states).toMatchObject({ readonly: false });
    expect(byTestId(form, 'password')?.states).toMatchObject({ readonly: false });
    // A pop-up menu takes no text, which is not read-only: no state, as on a device.
    expect(byTestId(form, 'plan')?.states).not.toHaveProperty('readonly');
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          children: [
            { role: 'textfield', name: 'Order id', ref_id: '@s:e1', states: ['readonly'], available_actions: ['Click'] },
            { role: 'combobox', name: 'City', ref_id: '@s:e2', available_actions: ['Click', 'SetValue'] },
            { role: 'textfield', name: 'Unknown', ref_id: '@s:e3', available_actions: ['Click'] },
          ],
        },
      },
      minter(),
    );
    expect(root.children?.map((node) => node.states?.readonly)).toEqual([true, false, undefined]);
  });

  it('reads a control collapsed to no width or height as hidden, but not a container with children, listed or cut off', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          bounds: { x: 0, y: 0, width: 200, height: 200 },
          children: [
            { role: 'button', name: 'Collapsed', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 0, height: 20 } },
            { role: 'button', name: 'Shown', ref_id: '@s:e2', bounds: { x: 10, y: 40, width: 80, height: 20 } },
            { role: 'group', name: 'Wrapper', bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [{ role: 'button', name: 'Inside', ref_id: '@s:e3', bounds: { x: 10, y: 70, width: 80, height: 20 } }] },
            { role: 'group', name: 'Deep', bounds: { x: 0, y: 0, width: 0, height: 0 }, children_count: 3 },
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(root).find((node) => node.name === name);
    expect(byName('Collapsed')?.states?.hidden).toBe(true);
    expect(byName('Shown')?.states?.hidden).toBeUndefined();
    expect(byName('Wrapper')?.states?.hidden).toBeUndefined();
    expect(byName('Deep')?.states?.hidden).toBeUndefined();
    expect(byName('Inside')?.states?.hidden).toBeUndefined();
  });

  it('reads everything under a hidden node as hidden, under a wrapper it leaves out too, and swipes none of it', () => {
    const pane = (name: string, ref: string) => ({ role: 'scrollarea', name, ref_id: ref, available_actions: ['Scroll'], scroll_axes: ['vertical'], children: [{ role: 'button', name: `${name} item`, ref_id: `${ref}b` }] });
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panes',
          children: [
            { role: 'group', states: ['hidden'], children: [pane('Drawer', '@s:e1')] },
            { role: 'group', name: 'Panel', states: ['hidden'], children: [{ role: 'button', name: 'Panel item', ref_id: '@s:e3' }] },
            pane('Main', '@s:e2'),
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(screen.root).find((node) => node.name === name);
    for (const name of ['Drawer', 'Drawer item', 'Panel', 'Panel item']) expect(byName(name)?.states?.hidden).toBe(true);
    expect(byName('Main')?.states?.hidden).toBeUndefined();
    expect(byName('Main item')?.states?.hidden).toBeUndefined();
    expect(screen.scrollTargets?.vertical).toBe(byName('Main')?.ref.id);
  });

  it('reads every node of a minimized window as hidden, the window itself too', () => {
    const { root } = projectSnapshot(load('macos/sign-in-form'), minter(), { minimized: true });
    expect(resolveExpression({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'window', exact: true }, visible: true } }, [root])).toEqual([]);
    expect(all(root).every((node) => node.states?.hidden === true)).toBe(true);
  });

  it("reads an app's status items with no window: under the menubar role, each box where it is on the screen", () => {
    const item = { ref_id: '@s:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], bounds: { x: 1409, y: 3, width: 59, height: 24 } };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'application', children: [{ role: 'menubar', children: [item] }] } }, minter());
    expect(screen.windowId).toBeUndefined();
    expect(screen.viewport).toEqual({ width: 0, height: 0 });
    expect(screen.root).toMatchObject({
      role: 'application',
      children: [{ role: 'menubar', children: [{ role: 'menuitem', name: 'Focus', states: { expanded: true }, rect: { x: 1409, y: 3, width: 59, height: 24 } }] }],
    });
    expect([...screen.bindings.values()].every((binding) => binding.windowId === undefined)).toBe(true);
  });

  it("takes the window's title from its accessibility root, not the window list's app name", () => {
    const screen = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'SignInForm' }, tree: { role: 'window', name: 'Sign In', children: [] } }, minter());
    expect(screen.title).toBe('Sign In');
    expect(projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Untitled' }, tree: { role: 'window', children: [] } }, minter()).title).toBe('Untitled');
  });

  it('swipes the first visible, enabled node the driver offers Scroll, past a list or table that cannot scroll', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Feed',
          children: [
            { role: 'table', name: 'Filters', ref_id: '@s:e1', available_actions: ['Select'] },
            { role: 'list', name: 'Sidebar', ref_id: '@s:e2', available_actions: ['Select'] },
            { role: 'scrollarea', name: 'Drawer', ref_id: '@s:e3', states: ['offscreen'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'scrollarea', name: 'Archive', ref_id: '@s:e4', states: ['disabled'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'group', name: 'Posts', ref_id: '@s:e5', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
          ],
        },
      },
      minter(),
    );
    expect(screen.scrollTargets).toEqual({ vertical: screen.root.children?.[4]?.ref.id, horizontal: screen.root.children?.[4]?.ref.id });
  });

  it('swipes each way the first node that scrolls that way, past a carousel for a swipe down', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Store',
          children: [
            { role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] },
            { role: 'scrollarea', name: 'List', ref_id: '@s:e2', available_actions: ['Scroll'], scroll_axes: ['vertical'] },
          ],
        },
      },
      minter(),
    );
    const [carousel, list] = screen.root.children ?? [];
    expect(screen.scrollTargets).toEqual({ vertical: list?.ref.id, horizontal: carousel?.ref.id });
  });

  it("swipes a status item's popover on an axis the window has nothing to scroll on, and the window's node on the other", () => {
    // One minter for both reads, as the surface hands out ids: the window's and the status items' nodes never share one.
    const mint = minter();
    const window = projectSnapshot(
      {
        snapshot_id: 's',
        window: { id: 'w-1', title: 'Store' },
        tree: { role: 'window', name: 'Store', children: [{ role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] }] },
      },
      mint,
    );
    const popover = { role: 'scrollarea', name: 'Timers', ref_id: '@t:e2', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [popover] }] }] } },
      mint,
    );
    const merged = withStatusItems(window, items);
    expect(merged.scrollTargets).toEqual({ vertical: items.scrollTargets?.vertical, horizontal: window.scrollTargets?.horizontal });
    expect(merged.scrollTargets?.vertical).not.toBe(merged.scrollTargets?.horizontal);
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)).toMatchObject({ ref: '@t:e2', name: 'Timers' });
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)?.windowId).toBeUndefined();
    expect(merged.bindings.get(merged.scrollTargets!.horizontal!)).toMatchObject({ ref: '@s:e1', name: 'Carousel', windowId: 'w-1' });
  });

  it("keeps a status popover's list with items left out of view as a screen that left some out, beside a window that left none out", () => {
    const mint = minter();
    const window = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Store' }, tree: { role: 'window', name: 'Store', children: [] } }, mint);
    const list = { role: 'table', name: 'Timers', ref_id: '@t:e2', elided: 80, children: [{ role: 'row', name: 'Timer 1', ref_id: '@t:e3' }] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [list] }] }] } },
      mint,
    );
    expect(window.elided).toBe(false);
    expect(items.elided).toBe(true);
    expect(withStatusItems(window, items).elided).toBe(true);
    expect(withStatusItems(window, { ...items, elided: false }).elided).toBe(false);
  });

  it('counts a node with children it did not list as a cut-short tree', () => {
    const screen = projectSnapshot({ snapshot_id: 's', complete: true, tree: { role: 'window', name: 'W', children: [{ role: 'group', name: 'Deep', children_count: 3 }] } }, minter());
    expect(screen.truncated).toBe(true);
  });

  it("reads a placeholder from its own field, not from a hint, and a node's name and developer id as its label and identifier", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'textfield', name: 'Email', placeholder: 'Email address', hint: 'column 1 of 2', ref_id: '@s:e1' },
            { role: 'button', name: 'Delete', native_id: { kind: 'ax_identifier', value: 'delete' }, ref_id: '@s:e2' },
          ],
        },
      },
      minter(),
    );
    expect(root.children?.[0]?.attributes).toMatchObject({ placeholder: 'Email address', hint: 'column 1 of 2' });
    expect(root.children?.[1]?.attributes).toMatchObject({ label: 'Delete', identifier: 'delete' });
  });

  it('gives a text node, and a name longer than any control has, no label, so no paragraph rides along whole in an observation', () => {
    const paragraph = 'word '.repeat(20_000);
    const { root } = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: paragraph }, { role: 'button', name: paragraph, ref_id: '@s:e1' }, { role: 'statictext', value: 'Signed in' }] } },
      minter(),
    );
    // A short text gets none either: its name is its text, which textContent reads.
    expect(root.children?.map((child) => child.attributes?.label)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps ids for siblings that share a developer id but not a name', () => {
    const mint = minter();
    const ids = (screen: ReturnType<typeof projectSnapshot>) => all(screen.root).filter((node) => node.role === 'menuitem').map((node) => node.ref.id);
    const item = (name: string, index: number) => ({ role: 'menuitem', name, native_id: { kind: 'ax_identifier', value: 'menuItemSelected:' }, ref_id: `@m:e${index}`, available_actions: ['Click'] });
    const menu: RawSnapshot = { snapshot_id: 'm', tree: { role: 'menu', children: [item('Free', 1), item('Pro', 2), item('Team', 3)] } };
    const first = ids(projectSnapshot(menu, mint));
    const second = ids(projectSnapshot(menu, mint));
    expect(new Set(first).size).toBe(3);
    expect(second).toEqual(first);
  });

  it('keeps the id of an unnamed field while it is typed into, and of a status with a developer id while its text changes', () => {
    const mint = minter();
    const field = (value: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'Form', children: [{ role: 'textfield', ref_id: '@s:e1', value }] } });
    const ids = ['', 'a', 'ab'].map((value) => projectSnapshot(field(value), mint).root.children?.[0]?.ref.id);
    expect(new Set(ids).size).toBe(1);
    const status = (text: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: text, native_id: { kind: 'ax_identifier', value: 'status' } }] } });
    expect(projectSnapshot(status('Not signed in'), mint).root.children?.[0]?.ref.id).toBe(projectSnapshot(status('Signed in'), mint).root.children?.[0]?.ref.id);
  });

  it('never lets a developer id and a name spell another control\'s identity', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's',
      tree: {
        role: 'window',
        name: 'W',
        children: [
          { role: 'button', name: 'Edit:', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e1' },
          { role: 'button', name: 'Copy', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e2' },
          { role: 'button', name: 'Archived', native_id: { kind: 'ax_identifier', value: 'shared:Edit' }, ref_id: '@s:e3' },
        ],
      },
    };
    const ids = projectSnapshot(raw, minter()).root.children!.map((node) => node.ref.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('keeps a secure field a wrapper would hide, so its bounds are masked', () => {
    const screen = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'W', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'group', states: ['secure'], bounds: { x: 10, y: 10, width: 50, height: 20 } }] } },
      minter(),
    );
    expect(screen.secureRects).toEqual([{ x: 10, y: 10, width: 50, height: 20 }]);
  });

  it('gives a control its title as its text, and an input none', () => {
    const { root } = project('macos/sign-in-form');
    expect(byTestId(root, 'sign-in')).toMatchObject({ name: 'Sign in', text: 'Sign in' });
    expect(byTestId(root, 'username')?.text).toBeUndefined();
  });

  it("finds a value by its text and by its label, and the label's text only once", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            { role: 'statictext', name: 'Words', value: '5' },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => node.text);
    expect(root.children?.[1]).toMatchObject({ role: 'text', name: 'Words', text: '5' });
    expect(find('text', 'Words')).toEqual(['Words']);
    expect(find('text', '5')).toEqual(['5']);
    expect(find('label', 'Words')).toEqual(['Words', '5']);
  });

  it('reads a row and a cell by the text inside them, where the driver names them by the names inside', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Words Total',
                  children: [
                    { role: 'cell', name: 'Words', children: [{ role: 'statictext', name: 'Words', value: '5' }] },
                    { role: 'cell', name: 'Total', children: [{ role: 'group', children: [{ role: 'statictext', value: ' Total ' }] }] },
                    { role: 'cell', name: 'Delete', children: [{ role: 'button', name: 'Delete' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('text', 'Words')).toEqual(['text Words']);
    expect(find('text', '5')).toEqual(['text 5']);
    expect(find('text', '5 Total')).toEqual(['row 5 Total']);
    expect(find('label', 'Words')).toEqual(['text Words', 'text 5']);
    // A cell with no text inside shows nothing of its own, so its name stands in.
    expect(find('text', 'Delete')).toEqual(['button Delete']);
  });

  it('leaves text that is off screen out of the text of a row that is on screen', () => {
    const offscreen = { states: ['offscreen'] };
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Inventory Archived Old Gone',
                  children: [
                    { role: 'cell', name: 'Inventory', children: [{ role: 'statictext', value: 'Inventory' }] },
                    { role: 'cell', name: 'Archived', ...offscreen, children: [{ role: 'statictext', value: 'Archived', ...offscreen }] },
                    { role: 'group', ...offscreen, children: [{ role: 'statictext', value: 'Old' }] },
                    { role: 'statictext', value: 'Gone', bounds: { x: 0, y: 0, width: 0, height: 12 } },
                  ],
                },
                { role: 'row', name: 'Stock', children: [{ role: 'statictext', value: 'Sold out', ...offscreen }] },
                { role: 'row', name: 'Orders Shipped', ...offscreen, children: [{ role: 'statictext', name: 'Orders', value: '7', ...offscreen }, { role: 'statictext', value: 'Shipped', ...offscreen }] },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string, visible?: true) =>
      resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false }, ...(visible === true ? { visible } : {}) } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Inventory', true)).toEqual(['text Inventory']);
    for (const hidden of ['Archived', 'Old', 'Gone', 'Sold out']) expect(find(hidden, true)).toEqual([]);
    expect(find('Archived')).toEqual(['text Archived']);
    // A row with none of its text on screen shows nothing, so its name stands in.
    expect(find('Stock', true)).toEqual(['row Stock']);
    // A row that is off screen itself keeps its text, which is how a query finds it to scroll to.
    expect(find('7 Shipped')).toEqual(['row 7 Shipped']);
    expect(find('7 Shipped', true)).toEqual([]);
  });

  it('reads the text under a heading that has none of its own into its row and cell', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'cell', children: [{ role: 'heading', level: 2, children: [{ role: 'statictext', value: 'Settings' }] }, { role: 'statictext', value: 'Badge' }] },
                    { role: 'cell', children: [{ role: 'heading', name: 'Billing', level: 2, children: [{ role: 'statictext', value: 'Billing' }] }, { role: 'statictext', value: 'New' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string) => resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Settings Badge')).toEqual(['cell Settings Badge']);
    // A heading with text of its own is read once, not again through the text inside it.
    expect(find('Billing New')).toEqual(['cell Billing New']);
    expect(find('Settings Badge Billing New')).toEqual(['row Settings Badge Billing New']);
  });

  it('withholds masking for a secure field with no bounds, or whose box has no area', () => {
    expect(project('macos/appkit-form').secureRects).toBeUndefined();
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'textfield', states: ['secure'], ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 0, height: 0 } }] } }, minter());
    expect(screen.secureRects).toBeUndefined();
  });

  it('measures every rect from the window on a real capture', () => {
    const screen = project('macos/sign-in-form');
    expect(screen.viewport).toEqual({ width: 420, height: 352 });
    expect(screen.secureRects).toEqual([{ x: 19, y: 110, width: 262, height: 26 }]);
    expect(byTestId(screen.root, 'status')).toMatchObject({ role: 'text', name: 'Not signed in', text: 'Not signed in', rect: { x: 19, y: 230 } });
  });

  it('sets expanded on expandable treeitem rows and omits it on leaf rows', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'treeitem', name: 'Collapsed', available_actions: ['Expand', 'Collapse'], ref_id: '@s:e1' },
            { role: 'treeitem', name: 'Expanded', states: ['expanded'], available_actions: ['Expand', 'Collapse'], ref_id: '@s:e2' },
            { role: 'treeitem', name: 'Leaf', ref_id: '@s:e3' },
          ],
        },
      },
      minter(),
    );
    const items = all(screen.root).filter((node) => node.role === 'treeitem');
    expect(items.map((node) => [node.name, node.states?.expanded])).toEqual([
      ['Collapsed', false],
      ['Expanded', true],
      ['Leaf', undefined],
    ]);
  });
});
