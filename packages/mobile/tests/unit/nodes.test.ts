import { describe, expect, it } from 'vitest';
import { keyboardBand, projectSnapshot, screenTitle, viewportOf, withEmptyState, type RawNode } from '../../src/nodes.ts';
import { SETTINGS_NODES } from '../helpers/fake-client.ts';

function project(nodes: readonly RawNode[]) {
  let counter = 0;
  return projectSnapshot(nodes, {
    mintId: () => {
      counter += 1;
      return `n${counter}`;
    },
  });
}

describe('snapshot projection', () => {
  it('rebuilds the tree from parentIndex and keeps document order in the index', () => {
    const projected = project(SETTINGS_NODES);
    expect(projected.roots).toHaveLength(1);
    const root = projected.roots[0]!;
    expect(root.name).toBe('Settings');
    expect(root.children?.map((child) => child.name)).toEqual([
      'General',
      'About',
      'Airplane Mode',
      'Search',
      'Password',
      'Hidden',
      'Scroller',
    ]);
    expect(root.children?.[0]?.children?.[0]?.name).toBe('Back');
    expect(projected.index.map((entry) => entry.id)).toEqual(SETTINGS_NODES.map((_node, i) => `n${i + 1}`));
    expect(projected.index[2]?.parent?.kind).toBe('navigation-bar');
    // Strips the @ prefix off refs and leaves a node without a ref unactionable.
    expect(project([{ ref: '@e7', type: 'button' }, { ref: 'e8', type: 'button' }, { type: 'static-text', label: 'x' }]).index.map((entry) => entry.ref)).toEqual(['e7', 'e8', '']);
  });

  it('falls back to depth nesting when parentIndex is absent, and to flat roots without either', () => {
    const byDepth = project([
      { ref: '@e1', depth: 0, type: 'window' },
      { ref: '@e2', depth: 1, type: 'button', label: 'A' },
      { ref: '@e3', depth: 2, type: 'static-text', label: 'inner' },
      { ref: '@e4', depth: 1, type: 'button', label: 'B' },
    ]);
    expect(byDepth.roots).toHaveLength(1);
    expect(byDepth.roots[0]?.children?.map((child) => child.name)).toEqual(['A', 'B']);
    expect(byDepth.roots[0]?.children?.[0]?.children?.[0]?.name).toBe('inner');

    const flat = project([{ ref: '@e1', type: 'button' }, { ref: '@e2', type: 'button' }]);
    expect(flat.roots).toHaveLength(2);
  });

  it('derives states, drops secure values, and exposes identifiers as the test id attribute', () => {
    const { index } = project(SETTINGS_NODES);
    const byName = (name: string) => index.find((entry) => entry.node.name === name)!.node;
    expect(byName('Airplane Mode').states).toEqual({ checked: false });
    expect(byName('About').text).toBe('About');
    expect(byName('Search').value).toBe('wifi');
    const secure = byName('Password');
    expect(secure.value).toBeUndefined();
    expect(secure.states).toEqual({ secure: true });
    expect(secure.inputPurpose).toBe('password');
    expect(byName('Hidden').states).toEqual({ disabled: true, hidden: true });
    expect(byName('About').testId).toBe('ABOUT');
    expect(byName('About').attributes).toMatchObject({ label: 'About', 'resource-id': 'ABOUT' });
    expect(byName('About').attributes).not.toHaveProperty('placeholder');
    expect(byName('About').selector).toBe('id=ABOUT');
    expect(byName('Search').selector).toBeUndefined();
    expect(byName('Back').rect).toEqual({ x: 0, y: 47, width: 390, height: 44 });
    // Identifiers with spaces are quoted in the selector.
    const spaced = projectSnapshot([{ ref: '@e1', type: 'button', identifier: 'save button' }], { mintId: () => 'n1' });
    expect(spaced.roots[0]?.testId).toBe('save button');
    expect(spaced.roots[0]?.selector).toBe('id="save button"');
  });

  it('reads the viewport off the application node, else off the rect extent', () => {
    expect(viewportOf(SETTINGS_NODES)).toEqual({ width: 390, height: 844 });
    expect(viewportOf([{ type: 'button', rect: { x: 10, y: 20, width: 100, height: 50 } }])).toEqual({
      width: 110,
      height: 70,
    });
    expect(viewportOf([{ type: 'button' }])).toBeUndefined();
  });

  it('filters Android system bars and edge status icons while keeping popups, full-screen shades, and non-systemui windows', () => {
    const systemui = 'com.android.systemui';
    // Status bar, bottom navigation bar, and top-level edge status icons go with their children;
    // the app window, wide inset popups, narrow edge popups with controls, and inset top-edge popups stay.
    const projected = project([
      { ref: '@e1', depth: 0, type: 'androidx.compose.ui.platform.ComposeView', bundleId: systemui, rect: { x: 0, y: 0, width: 1080, height: 63 } },
      { ref: '@e2', depth: 1, type: 'android.widget.TextView', bundleId: systemui, label: '10:17', identifier: 'com.android.systemui:id/clock', rect: { x: 11, y: 2, width: 136, height: 58 } },
      { ref: '@e3', depth: 0, type: 'android.widget.TextView', bundleId: systemui, label: '11:25', identifier: 'com.android.systemui:id/clock', rect: { x: 47, y: 47, width: 125, height: 43 } },
      { ref: '@e4', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, label: 'Download complete', rect: { x: 40, y: 20, width: 1000, height: 150 } },
      { ref: '@e5', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, label: 'Heads up', rect: { x: 80, y: 0, width: 920, height: 180 } },
      { ref: '@e6', depth: 1, type: 'android.widget.Button', bundleId: systemui, label: 'Reply', rect: { x: 700, y: 100, width: 200, height: 60 } },
      { ref: '@e7', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, label: 'Screen recording', rect: { x: 80, y: 0, width: 400, height: 140 } },
      { ref: '@e8', depth: 1, type: 'android.widget.Button', bundleId: systemui, label: 'Stop', rect: { x: 300, y: 40, width: 120, height: 60 } },
      { ref: '@e9', depth: 0, type: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { ref: '@e10', depth: 1, type: 'android.widget.TextView', bundleId: 'dev.e2e.benchmark', label: 'Hello', rect: { x: 0, y: 200, width: 1080, height: 60 } },
      { ref: '@e11', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, rect: { x: 0, y: 2274, width: 1080, height: 126 } },
      { ref: '@e12', depth: 1, type: 'android.widget.ImageView', bundleId: systemui, label: 'Back', rect: { x: 100, y: 2290, width: 100, height: 100 } },
    ]);
    expect(projected.roots.map((root) => root.name)).toEqual(['Download complete', 'Heads up', 'Screen recording', undefined]);
    const names = projected.index.map((entry) => entry.node.name);
    expect(names).toEqual(expect.arrayContaining(['Reply', 'Stop', 'Hello']));
    expect(names).not.toContain('10:17');
    expect(names).not.toContain('11:25');
    expect(names).not.toContain('Back');

    // A full-screen systemui shade stays, and platforms without a package keep every window.
    const shade = project([
      { ref: '@e1', depth: 0, type: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { ref: '@e2', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { ref: '@e3', depth: 1, type: 'android.widget.TextView', bundleId: systemui, label: 'No notifications', rect: { x: 0, y: 1000, width: 1080, height: 60 } },
    ]);
    expect(shade.roots).toHaveLength(2);
    expect(shade.index.map((entry) => entry.node.name)).toContain('No notifications');

    const ios = project([
      { ref: '@e1', depth: 0, type: 'Window', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: '@e2', depth: 0, type: 'Window', rect: { x: 0, y: 0, width: 390, height: 47 } },
    ]);
    expect(ios.roots).toHaveLength(2);
  });

  it('measures system bars against a published viewport or the largest window', () => {
    const systemui = 'com.android.systemui';
    // A panel above the bottom of a 2400 px screen, at the bottom of a tree that reaches only 1800 px.
    const nodes: RawNode[] = [
      { ref: '@e1', depth: 0, type: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 1800 } },
      { ref: '@e2', depth: 0, type: 'android.widget.FrameLayout', bundleId: systemui, rect: { x: 0, y: 1700, width: 1080, height: 100 } },
    ];
    const published = projectSnapshot(nodes, { mintId: () => 'n', viewport: { width: 1080, height: 2400 } });
    expect(published.viewport).toEqual({ width: 1080, height: 2400 });
    expect(published.roots).toHaveLength(2);
    const inferred = projectSnapshot(nodes, { mintId: () => 'n' });
    expect(inferred.viewport).toEqual({ width: 1080, height: 1800 });
    expect(inferred.roots).toHaveLength(1);

    // Reads the screen off the largest window, so a bar that is a window itself still goes.
    const windowed = project([
      { ref: '@e1', depth: 0, type: 'Window', bundleId: systemui, rect: { x: 0, y: 0, width: 1080, height: 63 } },
      { ref: '@e2', depth: 1, type: 'android.widget.TextView', bundleId: systemui, label: '10:17', rect: { x: 11, y: 2, width: 136, height: 58 } },
      { ref: '@e3', depth: 0, type: 'Window', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { ref: '@e4', depth: 1, type: 'android.widget.TextView', bundleId: 'dev.e2e.benchmark', label: 'Hello', rect: { x: 0, y: 200, width: 1080, height: 60 } },
    ]);
    expect(windowed.viewport).toEqual({ width: 1080, height: 2400 });
    expect(windowed.roots.map((root) => root.children?.map((child) => child.name))).toEqual([['Hello']]);
  });

  it('normalizes XCTest PascalCase and XCUIElementType-prefixed element types onto the role vocabulary', () => {
    const native: RawNode[] = [
      { ref: 'e1', index: 0, depth: 0, type: 'Application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'NavigationBar', identifier: 'Settings' },
      { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'StaticText', label: 'Settings' },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'CollectionView' },
      { ref: 'e5', index: 4, parentIndex: 3, depth: 2, type: 'Cell' },
      { ref: 'e6', index: 5, parentIndex: 4, depth: 3, type: 'Button', label: 'General', identifier: 'com.apple.settings.general' },
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'SecureTextField', label: 'Passcode', value: '1234' },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'PickerWheel' },
    ];
    const projected = project(native);
    expect(projected.index.map((entry) => [entry.kind, entry.node.role])).toEqual([
      ['application', 'application'],
      ['navigation-bar', 'navigation'],
      ['static-text', 'text'],
      ['collection-view', 'collection-view'],
      ['cell', 'listitem'],
      ['button', 'button'],
      ['secure-text-field', 'textbox'],
      ['picker-wheel', 'picker-wheel'],
    ]);
    expect(projected.index[6]?.node.states).toEqual({ secure: true });
    expect(projected.index[6]?.node.value).toBeUndefined();
    expect(projected.viewport).toEqual({ width: 390, height: 844 });
    expect(screenTitle(projected)).toBe('Settings');

    const webDriver = native.map((node) => ({ ...node, type: `XCUIElementType${node.type}` }));
    expect(project(webDriver).index.map((entry) => [entry.kind, entry.node.role])).toEqual(
      projected.index.map((entry) => [entry.kind, entry.node.role]),
    );
  });

  it('maps tab bar and segmented control buttons (including inside Other wrappers) to tabs, and keeps other buttons as buttons', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'Application', label: 'Rechka' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TabBar', label: 'Tab Bar' },
      { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'Other', label: 'Recordings' },
      { ref: 'e4', index: 3, parentIndex: 2, depth: 3, type: 'Button', label: 'Recordings', selected: true },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'SegmentedControl' },
      { ref: 'e6', index: 5, parentIndex: 4, depth: 2, type: 'Other' },
      { ref: 'e7', index: 6, parentIndex: 5, depth: 3, type: 'Button', label: 'Weekly' },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'Toolbar' },
      { ref: 'e9', index: 8, parentIndex: 7, depth: 2, type: 'Button', label: 'Share' },
      { ref: 'e10', index: 9, parentIndex: 0, depth: 1, type: 'Other' },
      { ref: 'e11', index: 10, parentIndex: 9, depth: 2, type: 'Button', label: 'Save' },
    ]);
    expect(projected.index.map((entry) => entry.node.role)).toEqual([
      'application',
      'tablist',
      'other',
      'tab',
      'tablist',
      'other',
      'tab',
      'toolbar',
      'button',
      'other',
      'button',
    ]);
    expect(projected.index[3]?.node.states).toEqual({ selected: true });
  });

  it('maps Android view classes, *Layout fallbacks, nested tab classes, and unknown classes to roles', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.ConstraintLayout' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'com.google.android.material.tabs.TabLayout' },
      { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'com.google.android.material.tabs.TabLayout$TabView', label: 'Open' },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'androidx.recyclerview.widget.RecyclerView' },
      { ref: 'e5', index: 4, parentIndex: 3, depth: 2, type: 'android.widget.TextView', label: 'Airplane mode', identifier: 'android:id/title' },
      { ref: 'e6', index: 5, parentIndex: 3, depth: 2, type: 'android.widget.EditText', label: 'Search', value: 'wifi' },
      { ref: 'e7', index: 6, parentIndex: 3, depth: 2, type: 'android.widget.ImageButton', label: 'Back' },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'com.example.CustomWidget' },
    ]);
    expect(projected.index.map((entry) => [entry.kind, entry.node.role])).toEqual([
      ['constraint-layout', 'group'],
      ['tab-layout', 'tablist'],
      ['tab-layout$tab-view', 'tab'],
      ['recycler-view', 'list'],
      ['text-view', 'text'],
      ['edit-text', 'textbox'],
      ['image-button', 'button'],
      ['custom-widget', 'custom-widget'],
    ]);
    expect(projected.index[4]?.node.testId).toBe('android:id/title');
  });

  it('names an Android node by its content description, keeps its text, and reads heading, role description, checked, and placeholder', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Plain controls, every state exposed', contentDescription: 'Inventory heading', heading: true, identifier: 'inventory-header' },
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'android.view.View', roleDescription: 'Tab List' },
      { ref: 'e4', index: 3, parentIndex: 2, depth: 2, type: 'android.view.View', label: 'Fields', roleDescription: 'Tab', selected: true },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Ada Lovelace', value: 'Ada Lovelace', contentDescription: 'Name field', placeholder: 'Type your name', editable: true },
      { ref: 'e6', index: 5, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Type your name', value: 'Type your name', contentDescription: 'Name field', placeholder: 'Type your name', hintShowing: true, editable: true },
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'android.widget.Switch', label: 'Wi-Fi switch', checked: false },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'android.widget.RadioButton', label: 'Medium', checked: true },
      { ref: 'e9', index: 8, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Plain', roleDescription: 'Summary' },
      { ref: 'e10', index: 9, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Total', contentDescription: '' },
    ]);
    const [, header, tablist, tab, filled, empty, toggle, radio, plain, total] = projected.index.map((entry) => entry.node);
    expect(header).toMatchObject({ role: 'heading', name: 'Inventory heading', text: 'Plain controls, every state exposed', testId: 'inventory-header' });
    expect(tablist?.role).toBe('tablist');
    expect(tab).toMatchObject({ role: 'tab', name: 'Fields', text: 'Fields', states: { selected: true } });
    expect(filled).toMatchObject({ role: 'textbox', name: 'Name field', text: 'Ada Lovelace', value: 'Ada Lovelace', attributes: { placeholder: 'Type your name' } });
    // An empty field shows its hint as its text; the hint flag says it holds nothing.
    expect(empty).toMatchObject({ role: 'textbox', name: 'Name field', text: 'Type your name', attributes: { placeholder: 'Type your name' } });
    expect(empty?.value).toBeUndefined();
    expect(toggle).toMatchObject({ role: 'switch', name: 'Wi-Fi switch', states: { checked: false } });
    expect(radio).toMatchObject({ role: 'radio', states: { checked: true } });
    // A role description outside the vocabulary leaves the class role; an empty description leaves the label as the name.
    expect(plain).toMatchObject({ role: 'group', name: 'Plain' });
    expect(total).toMatchObject({ role: 'text', name: 'Total', text: 'Total' });
    expect(total?.attributes).not.toHaveProperty('placeholder');
  });

  it('reads an Android node described as a Link as a link, once per name', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout' },
      // React Native's role="link" (expo-router's Link) on a Pressable, and on a Text from React Native 0.84.
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Add note', roleDescription: 'Link' },
      // Before 0.84 a Text link holds a Button for its link span under the same name.
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Go to home screen', roleDescription: 'Link' },
      { ref: 'e4', index: 3, parentIndex: 2, depth: 2, type: 'android.widget.Button', label: 'Go to home screen', roleDescription: 'Link' },
      // A link inside plain text, and a link card holding another link.
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Read the terms' },
      { ref: 'e6', index: 5, parentIndex: 4, depth: 2, type: 'android.widget.Button', label: 'terms', roleDescription: 'Link' },
      // A disabled link card isn't an echo, so the link inside it keeps its own state.
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Order 42', roleDescription: 'Link', enabled: false },
      { ref: 'e8', index: 7, parentIndex: 6, depth: 2, type: 'android.widget.Button', label: 'Track parcel', roleDescription: 'Link' },
      // Unnamed links share no name, so neither echoes the other.
      { ref: 'e9', index: 8, parentIndex: 0, depth: 1, type: 'android.view.View', roleDescription: 'Link' },
      { ref: 'e10', index: 9, parentIndex: 8, depth: 2, type: 'android.widget.Button', roleDescription: 'Link' },
      // Only a direct Button child echoes, so a link card keeps a same-named link Button two levels down, or one directly inside that isn't a Button.
      { ref: 'e11', index: 10, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Docs', roleDescription: 'Link' },
      { ref: 'e12', index: 11, parentIndex: 10, depth: 2, type: 'android.view.ViewGroup' },
      { ref: 'e13', index: 12, parentIndex: 11, depth: 3, type: 'android.widget.Button', label: 'Docs', roleDescription: 'Link' },
      { ref: 'e14', index: 13, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Help', roleDescription: 'Link' },
      { ref: 'e15', index: 14, parentIndex: 13, depth: 2, type: 'android.view.View', label: 'Help', roleDescription: 'Link' },
      // A plain Button under a same-named link isn't a link span, so it echoes nothing.
      { ref: 'e16', index: 15, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Share', roleDescription: 'Link' },
      { ref: 'e17', index: 16, parentIndex: 15, depth: 2, type: 'android.widget.Button', label: 'Share' },
      // An accessibilityLabel names the Text apart from its span, which still echoes the text's own words.
      { ref: 'e18', index: 17, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Home', contentDescription: 'Go to home', roleDescription: 'Link' },
      { ref: 'e19', index: 18, parentIndex: 17, depth: 2, type: 'android.widget.Button', label: 'Home', roleDescription: 'Link' },
      // A disabled Text link: React Native disables the Text, and the span it echoes is the link.
      { ref: 'e20', index: 19, parentIndex: 0, depth: 1, type: 'android.view.View', label: 'Profile', roleDescription: 'Link', enabled: false },
      { ref: 'e21', index: 20, parentIndex: 19, depth: 2, type: 'android.widget.Button', label: 'Profile', roleDescription: 'Link', enabled: true },
      // A span echoes only a Text described as a Link, so a disabled plain Text keeps its state to itself.
      { ref: 'e22', index: 21, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Terms', enabled: false },
      { ref: 'e23', index: 22, parentIndex: 21, depth: 2, type: 'android.widget.Button', label: 'Terms', roleDescription: 'Link', enabled: true },
      // Another link span in the disabled Text link doesn't echo it, so it keeps its own state.
      { ref: 'e24', index: 23, parentIndex: 19, depth: 2, type: 'android.widget.Button', label: 'Edit', roleDescription: 'Link', enabled: true },
    ]);
    const nodes = projected.index.slice(1).map((entry) => `${entry.node.role} ${entry.node.name ?? ''}`.trim());
    expect(nodes).toEqual([
      'link Add note',
      'group Go to home screen',
      'link Go to home screen',
      'text Read the terms',
      'link terms',
      'link Order 42',
      'link Track parcel',
      'link',
      'link',
      'link Docs',
      'group',
      'link Docs',
      'link Help',
      'link Help',
      'link Share',
      'button Share',
      'group Go to home',
      'link Home',
      'group Profile',
      'link Profile',
      'link Edit',
      'text Terms',
      'link Terms',
    ]);
    const disabled = (ref: string) => projected.index.find((entry) => entry.ref === ref)?.node.states?.disabled === true;
    expect(['e7', 'e8', 'e21', 'e24', 'e22', 'e23'].map(disabled)).toEqual([true, false, true, false, true, false]);
  });

  it('reads the role and state React Native spells into an iOS accessibility value, and reports the rest as the value', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'Application', label: 'Benchmark' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'Other', label: 'Newsletter', value: 'checkbox, unchecked', identifier: 'newsletter-checkbox' },
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Other', label: 'Newsletter', value: 'checkbox, checked' },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'Other', label: 'Small', value: 'radio button, checked', selected: true },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'Other', label: 'Medium', value: 'radio button, unchecked' },
      { ref: 'e6', index: 5, parentIndex: 0, depth: 1, type: 'Other', label: 'Terms', value: 'checkbox, mixed' },
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'Other', label: 'Filters', value: 'menu, expanded' },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'Other', label: 'More', value: 'menu, collapsed, busy' },
      { ref: 'e9', index: 8, parentIndex: 0, depth: 1, type: 'Other', label: 'Volume', value: 'spin button, 40%' },
      { ref: 'e10', index: 9, parentIndex: 0, depth: 1, type: 'Other', label: 'Home', value: 'tab', selected: true },
      { ref: 'e11', index: 10, parentIndex: 0, depth: 1, type: 'Other', label: 'Upload', value: 'progress bar, 3 of 5, almost done' },
      { ref: 'e12', index: 11, parentIndex: 0, depth: 1, type: 'Other', label: 'Note', value: 'checkboxes are fun' },
      { ref: 'e13', index: 12, parentIndex: 0, depth: 1, type: 'Switch', label: 'Wi-Fi', value: '1' },
      { ref: 'e14', index: 13, parentIndex: 0, depth: 1, type: 'Other', label: 'Tabs', value: 'tab list' },
    ]);
    const nodes = projected.index.slice(1).map((entry) => entry.node);
    expect(nodes.map((node) => node.role)).toEqual([
      'checkbox',
      'checkbox',
      'radio',
      'radio',
      'checkbox',
      'menu',
      'menu',
      'spinbutton',
      'tab',
      'progressbar',
      'other',
      'switch',
      'tablist',
    ]);
    expect(nodes.map((node) => node.states)).toEqual([
      { checked: false },
      { checked: true },
      { selected: true, checked: true },
      { checked: false },
      undefined,
      { expanded: true },
      { expanded: false },
      undefined,
      { selected: true },
      undefined,
      undefined,
      { checked: true },
      undefined,
    ]);
    // The descriptor and state words are stripped; a value the app set, and a state the contract has no field for, stay.
    expect(nodes.map((node) => node.value)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'mixed',
      undefined,
      'busy',
      '40%',
      undefined,
      '3 of 5, almost done',
      'checkboxes are fun',
      '1',
      undefined,
    ]);
    expect(nodes[0]).toMatchObject({ name: 'Newsletter', testId: 'newsletter-checkbox', selector: 'id=newsletter-checkbox' });
    // The platform kind is kept for selectors: `role=Other` still finds the view.
    expect(projected.index[1]?.kind).toBe('other');
    // Android never writes this shape; a value that happens to start with a word from the list is a value.
    const android = project([{ ref: 'e1', type: 'android.widget.TextView', label: 'Kind', value: 'checkbox, unchecked' }]);
    expect(android.index[0]?.node).toMatchObject({ role: 'text', value: 'checkbox, unchecked' });
    // A native iOS control's value is content, whatever words it starts with: only an `Other` carries the encoding.
    const field = project([{ ref: 'e1', type: 'TextField', label: 'Kind', value: 'checkbox, unchecked' }]);
    expect(field.index[0]?.node).toMatchObject({ role: 'textbox', value: 'checkbox, unchecked' });
    expect(field.index[0]?.node.states?.checked).toBeUndefined();
    // An empty iOS field reports its placeholder as its value, with no flag saying so (examples/with-expo's TextInput, agent-device 0.21.28, iOS 26.5).
    const empty = project([{ ref: 'e1', type: 'TextField', label: 'Name', value: 'Ada Lovelace', placeholder: 'Ada Lovelace', identifier: 'name', editable: true }]);
    expect(empty.index[0]?.node).toMatchObject({ role: 'textbox', name: 'Name', attributes: { placeholder: 'Ada Lovelace' } });
    expect(empty.index[0]?.node.value).toBeUndefined();
    // Typed text that differs from the placeholder is the value.
    const typed = project([{ ref: 'e1', type: 'TextField', label: 'Name', value: 'Ada', placeholder: 'Ada Lovelace', editable: true }]);
    expect(typed.index[0]?.node.value).toBe('Ada');
    // A static text whose value matches some placeholder is not a field showing its hint.
    const text = project([{ ref: 'e1', type: 'StaticText', label: 'Hint', value: 'Ada Lovelace', placeholder: 'Ada Lovelace' }]);
    expect(text.index[0]?.node.value).toBe('Ada Lovelace');
    expect(android.index[0]?.node.states).toBeUndefined();
  });

  it('reads the placeholder an empty Compose Multiplatform field folds into its label', () => {
    // examples/with-kotlin-multiplatform on iOS 27 (agent-device 0.21.33's XCTest tree, Compose Multiplatform 1.12.1):
    // the field has no placeholder attribute; it appends the text it draws to its label.
    const field = (label: string, children: readonly RawNode[], extra: RawNode = {}) => project([
      { ref: 'e1', index: 0, depth: 0, type: 'Application', label: 'with-kotlin-multiplatform' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextView', label, identifier: 'name', editable: true, ...extra },
      ...children.map((child, offset) => ({ ref: `e${3 + offset}`, index: 2 + offset, parentIndex: 1, depth: 2, ...child })),
    ]);
    const hint = { type: 'StaticText', label: 'Ada Lovelace' };
    const empty = field('Name, Ada Lovelace', [hint]);
    expect(empty.index.map((entry) => entry.node.name)).toEqual(['with-kotlin-multiplatform', 'Name']);
    expect(empty.index[1]?.node).toMatchObject({ role: 'textbox', name: 'Name', attributes: { placeholder: 'Ada Lovelace' } });
    expect(empty.index[1]?.node.children).toBeUndefined();
    // getAttribute('label') is the device's own label, as Appium reads it, not the folded name.
    expect(empty.index[1]?.node.attributes?.['label']).toBe('Name, Ada Lovelace');
    // Typed text drops the placeholder from the label and is the value.
    const typed = field('Name', [], { value: 'Grace' });
    expect(typed.index[1]?.node).toMatchObject({ name: 'Name', value: 'Grace' });
    // Anything but one text that ends the label stays as reported.
    for (const [label, children, extra] of [
      ['Name, Ada Lovelace', [hint], { value: 'Ada' }],
      ['Name, Ada Lovelace', [hint], { editable: false, type: 'Other' }],
      ['Name, Ada Lovelace', [hint, { type: 'Button', label: 'Clear' }], {}],
      ['Name, Ada Lovelace', [{ type: 'Image', label: 'Ada Lovelace' }], {}],
      ['Name, Grace Hopper', [hint], {}],
      // A label equal to the text it holds may be the field's own name (a Material label drawn inside).
      ['Ada Lovelace', [hint], {}],
    ] as const) {
      const kept = field(label, children, extra).index[1]?.node;
      expect(kept?.name).toBe(label);
      expect(kept?.attributes).not.toHaveProperty('placeholder');
      expect(kept?.children).toHaveLength(children.length);
    }
  });

  it('keeps the value of an iOS field whose text is also its label, and drops only the Android text view echo', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'Application', label: 'Benchmark' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'tester', value: 'tester', identifier: 'username-input' },
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'TextView', label: 'Notes long enough', value: 'Notes long enough' },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'StaticText', label: 'Row 1', value: 'Row 1' },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Airplane mode', value: 'Airplane mode' },
      { ref: 'e6', index: 5, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'tester', value: 'tester' },
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'PIN', value: 'PIN', editable: true },
      { ref: 'e8', index: 7, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Total', value: '42' },
    ]);
    expect(projected.index.slice(1).map((entry) => [entry.node.role, entry.node.value])).toEqual([
      ['textbox', 'tester'],
      ['textbox', 'Notes long enough'],
      ['text', 'Row 1'],
      ['text', undefined],
      ['textbox', 'tester'],
      ['textbox', 'PIN'],
      ['text', '42'],
    ]);
  });

  it('marks an Android password EditText secure by attribute and leaves a plain EditText its value', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Email', value: 'oskar@example.com', editable: true, password: false },
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', value: 'hunter2', editable: true, password: true, identifier: 'com.example:id/password', rect: { x: 0, y: 270, width: 390, height: 44 } },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'com.example.PinView', label: 'PIN', value: '1234', editable: true, password: true },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Forgot?', editable: false },
    ]);
    const [, email, password, pin, note] = projected.index.map((entry) => entry.node);
    expect(email).toMatchObject({ role: 'textbox', name: 'Email', value: 'oskar@example.com' });
    expect(email!.states).toEqual({ readonly: false });
    expect(email!.inputPurpose).toBeUndefined();
    expect(password).toMatchObject({ role: 'textbox', name: 'Password', inputPurpose: 'password', states: { secure: true }, testId: 'com.example:id/password' });
    expect(password!.value).toBeUndefined();
    // A custom input class the maps do not know is a textbox once the platform says it is editable.
    expect(projected.index[3]!.kind).toBe('pin-view');
    expect(pin).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(pin!.value).toBeUndefined();
    expect(note!.role).toBe('text');
  });

  it('reports a text field read-only only where the platform says whether it takes text', () => {
    const projected = project([
      { ref: 'e1', type: 'android.widget.EditText', label: 'Name', editable: true },
      { ref: 'e2', type: 'android.widget.EditText', label: 'Order id', editable: false },
      { ref: 'e3', type: 'TextField', label: 'City' },
      { ref: 'e4', type: 'android.widget.Spinner', label: 'Country', editable: false },
      { ref: 'e5', type: 'android.widget.TextView', label: 'Hint', editable: false },
      { ref: 'e6', type: 'android.widget.Spinner', label: 'Search city', editable: true },
      // agent-device 0.21.40 fills in `editable: true` for every iOS text field
      // and text view from the element type, so the flag says nothing there.
      { ref: 'e7', type: 'TextView', label: 'Terms', editable: true },
      { ref: 'e8', type: 'android.widget.EditText', label: 'Zip' },
    ]);
    const [name, orderId, city, country, hint, searchCity, terms, zip] = projected.index.map((entry) => entry.node);
    expect(name).toMatchObject({ role: 'textbox', states: { readonly: false } });
    expect(orderId).toMatchObject({ role: 'textbox', states: { readonly: true } });
    // No flag: unknown, so no state, rather than an editable guess.
    expect(city!.role).toBe('textbox');
    expect(city!.states?.readonly).toBeUndefined();
    // A picker takes no typed text, yet is not read-only.
    expect(country!.states?.readonly).toBeUndefined();
    expect(hint!.states?.readonly).toBeUndefined();
    // A combobox the platform says takes text is editable.
    expect(searchCity).toMatchObject({ role: 'combobox', states: { readonly: false } });
    // An iOS flag is a guess from the element type: no state, so a read-only text view does not pass as editable.
    expect(terms!.role).toBe('textbox');
    expect(terms!.states?.readonly).toBeUndefined();
    // An Android field with no flag is unknown too, not read-only.
    expect(zip!.role).toBe('textbox');
    expect(zip!.states?.readonly).toBeUndefined();
  });

  it('reads a field empty by its value and any other node by the text or value below it, on a located node only', () => {
    const projected = project([
      { ref: 'e1', index: 0, depth: 0, type: 'other', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'text-field', label: 'Email' },
      { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'text-field', label: 'Name', value: 'Ada' },
      { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'secure-text-field', label: 'Password' },
      { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'other', identifier: 'cart' },
      { ref: 'e6', index: 5, parentIndex: 4, depth: 2, type: 'static-text', label: '1 item' },
      { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'other', identifier: 'toolbar' },
      { ref: 'e8', index: 7, parentIndex: 6, depth: 2, type: 'image' },
      { ref: 'e9', index: 8, parentIndex: 0, depth: 1, type: 'other', identifier: 'sign-in' },
      { ref: 'e10', index: 9, parentIndex: 8, depth: 2, type: 'text-field', label: 'Username' },
      { ref: 'e11', index: 10, parentIndex: 8, depth: 2, type: 'secure-text-field', label: 'Password', value: 'hunter2' },
    ]);
    const [, email, name, password, cart, , toolbar, , signIn] = projected.index.map((entry) => entry.node);
    // A field's label is not what it holds.
    expect(withEmptyState(email!).states?.empty).toBe(true);
    expect(withEmptyState(name!).states?.empty).toBe(false);
    expect(withEmptyState(password!).states?.empty).toBeUndefined();
    // A container shows what its children show.
    expect(withEmptyState(cart!).states?.empty).toBe(false);
    expect(withEmptyState(toolbar!).states?.empty).toBe(true);
    // A field below counts by its value alone, and a secure one not at all.
    expect(withEmptyState(signIn!).states?.empty).toBe(true);
    // The observation tree carries no empty state.
    expect(projected.index.some((entry) => entry.node.states?.empty !== undefined)).toBe(false);
  });

  it('keeps a role that already takes text when the platform reports it editable, and trusts the flag on a control role', () => {
    const projected = project([
      { ref: 'e1', type: 'searchbox', label: 'Search', editable: true },
      { ref: 'e2', type: 'android.widget.Spinner', label: 'Country', editable: true },
      { ref: 'e3', type: 'android.widget.Button', label: 'Submit', editable: true },
      { ref: 'e4', type: 'android.widget.Button', label: 'Cancel', editable: false },
      { ref: 'e5', type: 'android.widget.Button', label: 'Later' },
    ]);
    expect(projected.index.map((entry) => entry.node.role)).toEqual(['searchbox', 'combobox', 'textbox', 'button', 'button']);
  });

  it('reads iOS navigation bar titles only when shown as child text, and Android toolbar titles from label or child text, never resource id', () => {
    expect(screenTitle(project(SETTINGS_NODES))).toBe('General');
    const pushed = project([
      { ref: '@e1', depth: 0, type: 'NavigationBar', label: 'Benchmark Examples', identifier: 'Today' },
      { ref: '@e2', depth: 1, type: 'Button', label: 'Benchmark Examples' },
      { ref: '@e3', depth: 1, type: 'StaticText', label: 'Today' },
    ]);
    expect(screenTitle(pushed)).toBe('Today');
    expect(screenTitle(project([
      { ref: '@e1', depth: 0, type: 'NavigationBar', identifier: 'MyApp.InboxController' },
      { ref: '@e2', depth: 1, type: 'Button', label: 'Back' },
    ]))).toBeUndefined();
    expect(screenTitle(project([
      { ref: '@e1', depth: 0, type: 'navigation-bar' },
      { ref: '@e2', depth: 1, type: 'static-text', label: 'About' },
    ]))).toBeUndefined();
    expect(screenTitle(project([{ ref: '@e1', type: 'NavigationBar', label: 'Settings', identifier: ' ' }]))).toBeUndefined();
    expect(screenTitle(project([{ ref: '@e1', type: 'button', label: 'Go' }]))).toBeUndefined();

    // Android toolbar: own label, else first child text, never resource id.
    expect(screenTitle(project([
      { ref: 'e1', type: 'android.widget.FrameLayout', label: 'Network & internet', identifier: 'com.android.settings:id/collapsing_toolbar' },
    ]))).toBe('Network & internet');
    expect(screenTitle(project([
      { ref: 'e1', index: 0, depth: 0, type: 'android.view.ViewGroup', identifier: 'com.example:id/toolbar' },
      { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Details' },
    ]))).toBe('Details');
    expect(screenTitle(project([{ ref: 'e1', type: 'android.view.ViewGroup', identifier: 'com.example:id/toolbar' }]))).toBeUndefined();
  });
});

describe('nodes under the soft keyboard', () => {
  const KEYBOARD = { x: 0, y: 566, width: 402, height: 308 };
  /**
   * The shape XCTest reports for a form with the keyboard up: the keyboard's
   * window first, then the app. The Brand field and the Continue row sit under
   * the keyboard; the Product name field, the form, and the suggestion bar
   * agent-device marks keyboard-owned do not.
   */
  const FORM: readonly RawNode[] = [
    { ref: '@e0', index: 0, depth: 0, type: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
    { ref: '@e1', index: 1, parentIndex: 0, depth: 1, type: 'Window', rect: { x: 0, y: 0, width: 402, height: 874 } },
    { ref: '@e2', index: 2, parentIndex: 1, depth: 2, type: 'Other', rect: { x: 0, y: 566, width: 402, height: 308 } },
    { ref: '@e3', index: 3, parentIndex: 2, depth: 3, type: 'Keyboard', rect: { x: 0, y: 583, width: 402, height: 233 } },
    { ref: '@e4', index: 4, parentIndex: 3, depth: 4, type: 'Key', label: 'q', rect: { x: 4, y: 590, width: 39, height: 54 } },
    { ref: '@e5', index: 5, parentIndex: 3, depth: 4, type: 'Button', label: 'return', rect: { x: 300, y: 752, width: 99, height: 54 } },
    { ref: '@e6', index: 6, parentIndex: 2, depth: 3, type: 'Button', label: 'Dictate', keyboardOwned: true, rect: { x: 325, y: 805, width: 68, height: 68 } },
    // The keyboard's window holds its dock; agent-device does not always mark the dock keyboard-owned.
    { ref: '@e14', index: 14, parentIndex: 2, depth: 3, type: 'Button', label: 'Next keyboard', rect: { x: 8, y: 805, width: 68, height: 68 } },
    { ref: '@e7', index: 7, parentIndex: 0, depth: 1, type: 'Other', label: 'Form', rect: { x: 0, y: 116, width: 402, height: 758 } },
    { ref: '@e8', index: 8, parentIndex: 7, depth: 2, type: 'TextField', label: 'Product name', rect: { x: 24, y: 200, width: 354, height: 44 } },
    { ref: '@e9', index: 9, parentIndex: 7, depth: 2, type: 'TextField', label: 'Brand', identifier: 'brand', rect: { x: 24, y: 600, width: 354, height: 44 } },
    { ref: '@e10', index: 10, parentIndex: 7, depth: 2, type: 'Other', label: 'Continue', rect: { x: 24, y: 806, width: 354, height: 44 } },
    { ref: '@e11', index: 11, parentIndex: 10, depth: 3, type: 'StaticText', label: 'Continue', rect: { x: 160, y: 818, width: 80, height: 20 } },
    // A row whose top shows above the keyboard while its centre is under it: the label child shows, so the row does.
    { ref: '@e12', index: 12, parentIndex: 7, depth: 2, type: 'Cell', label: 'Notes', rect: { x: 0, y: 520, width: 402, height: 120 } },
    { ref: '@e13', index: 13, parentIndex: 12, depth: 3, type: 'StaticText', label: 'Notes', rect: { x: 24, y: 528, width: 80, height: 20 } },
  ];
  const hiddenNames = (keyboard: { x: number; y: number; width: number; height: number } | undefined) => {
    let counter = 0;
    return projectSnapshot(FORM, { mintId: () => `n${(counter += 1)}`, keyboard })
      .index.filter((entry) => entry.node.states?.hidden === true)
      .map((entry) => entry.node.name);
  };

  it('hides only app nodes covered by the keyboard with no visible child, and hides nothing outside or without a band', () => {
    // Keyboard nodes, dock, straddling row with visible child, and nodes above the keyboard stay visible.
    expect(hiddenNames(KEYBOARD)).toEqual(['Brand', 'Continue', 'Continue']);
    expect(hiddenNames(undefined)).toEqual([]);
    expect(hiddenNames({ x: 0, y: 566, width: 150, height: 308 })).toEqual([]);
  });

  it('handles windowless keyboard sibling layouts: keeps the dock and focused field, and hides app content after the keyboard', () => {
    // App first, then keyboard and dock as siblings; focused field lags under the keyboard yet stays visible.
    let counter = 0;
    const appFirst = projectSnapshot(
      [
        { ref: '@e0', index: 0, depth: 0, type: 'Application', label: 'Settings', rect: { x: 0, y: 0, width: 402, height: 874 } },
        { ref: '@e1', index: 1, parentIndex: 0, depth: 1, type: 'Button', label: 'Passwords', rect: { x: 16, y: 718, width: 370, height: 52 } },
        { ref: '@e2', index: 2, parentIndex: 0, depth: 1, type: 'SearchField', label: 'Search', focused: true, rect: { x: 26, y: 789, width: 344, height: 28 } },
        { ref: '@e3', index: 3, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 590, width: 402, height: 226 } },
        { ref: '@e4', index: 4, parentIndex: 0, depth: 1, type: 'Button', label: 'Next keyboard', rect: { x: 8, y: 805, width: 68, height: 68 } },
      ],
      { mintId: () => `n${(counter += 1)}`, keyboard: { x: 0, y: 590, width: 402, height: 284 } },
    );
    expect(appFirst.index.filter((entry) => entry.node.states?.hidden === true).map((entry) => entry.node.name)).toEqual(['Passwords']);

    // Keyboard first, then app: a later sibling starting above the band is app content, not dock.
    const keyboardFirst = projectSnapshot(
      [
        { ref: '@e0', index: 0, depth: 0, type: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
        { ref: '@e1', index: 1, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 500, width: 402, height: 300 } },
        { ref: '@e2', index: 2, parentIndex: 0, depth: 1, type: 'Button', label: 'Next keyboard', rect: { x: 8, y: 805, width: 68, height: 68 } },
        { ref: '@e3', index: 3, parentIndex: 0, depth: 1, type: 'Other', label: 'Form', rect: { x: 0, y: 116, width: 402, height: 758 } },
        { ref: '@e4', index: 4, parentIndex: 3, depth: 2, type: 'Button', label: 'Continue', rect: { x: 24, y: 650, width: 354, height: 40 } },
      ],
      { mintId: () => `n${(counter += 1)}`, keyboard: { x: 0, y: 500, width: 402, height: 374 } },
    );
    expect(keyboardFirst.index.filter((entry) => entry.node.states?.hidden === true).map((entry) => entry.node.name)).toEqual(['Continue']);
  });

  it('reads the band off keys a capture lists with no keyboard element around them', () => {
    const keys: RawNode[] = [
      { ref: '@e0', index: 0, depth: 0, type: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
      { ref: '@e1', index: 1, parentIndex: 0, depth: 1, type: 'Key', label: 'q', rect: { x: 4, y: 590, width: 39, height: 54 } },
      { ref: '@e2', index: 2, parentIndex: 0, depth: 1, type: 'Key', label: 'p', rect: { x: 360, y: 590, width: 39, height: 54 } },
    ];
    expect(keyboardBand(keys, undefined, undefined)).toEqual({ x: 4, y: 590, width: 395, height: 284 });
  });

  it('extends measured and derived key rows across the dock but leaves floating and undocked keyboards alone', () => {
    const viewport = { width: 1024, height: 1366 };
    const keys = { x: 0, y: 992, width: 1024, height: 316 };
    const floating = { ...keys, x: 500, width: 320 };
    const undocked = { ...keys, y: 600 };
    for (const kind of ['visible', 'derived'] as const) {
      const band = (frame: typeof keys) => keyboardBand([], { kind, derivation: 'docked-tree', frame }, viewport);
      expect(band(keys)).toEqual({ ...keys, height: 374 });
      expect(band(floating)).toEqual(floating);
      expect(band(undocked)).toEqual(undocked);
    }
  });

  it('includes the suggestion strip above a derived frame without filling a gap above an undocked keyboard', () => {
    const strip = { identifier: 'SystemInputAssistantView', rect: { x: 0, y: 460, width: 390, height: 44 } };
    const frame = { x: 0, y: 504, width: 390, height: 340 };
    const fact = { kind: 'derived', derivation: 'docked-tree', frame } as const;
    const viewport = { width: 390, height: 844 };
    expect(keyboardBand([strip], fact, viewport)).toEqual({ ...frame, y: 460, height: 384 });
    const floating = { x: 80, y: 560, width: 220, height: 150 };
    expect(keyboardBand([strip], { kind: 'visible', frame: floating }, viewport)).toEqual(floating);
  });

  it('bounds a rejected tree by the keyboard elements still drawn on screen', () => {
    const viewport = { width: 402, height: 874 };
    const fact = { kind: 'tree-rejected', derivation: 'docked-tree' } as const;
    const frame = { x: 72, y: 340, width: 250, height: 244 };
    const nodes = [{ type: 'Keyboard', rect: frame }, { type: 'Key', rect: { ...frame, y: 900 } }];
    expect(keyboardBand(nodes, fact, viewport)).toEqual(frame);
    expect(keyboardBand(nodes.slice(1), fact, viewport)).toBeUndefined();
    expect(keyboardBand(nodes, { ...fact, visible: false }, viewport)).toBeUndefined();
    for (const role of ['_UIRemoteKeyboardPlaceholderView', 'UIKeyboardDockItemButton']) {
      expect(keyboardBand([{ type: 'Other', role, rect: frame }], fact, viewport)).toEqual(frame);
    }
  });
});
