/**
 * `resolveExpression`, the reference locator semantics an engine over a
 * semantic tree reproduces. The screen is an iOS Settings page as the mobile
 * engine projects one: an application node, a navigation bar with a button,
 * a cell echoing its static text, a switch, two fields, a hidden button.
 */

import { describe, expect, it } from 'vitest';
import {
  resolveExpression,
  type CustomLocatorExpression,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
  type TextPattern,
} from '@e2e-dev/core/lib/engine/index';
import { shownText } from '@e2e-dev/core/lib/engine/resolve';

function node(id: string, fields: Omit<SemanticNode, 'ref'>): SemanticNode {
  return { ref: { id, revision: '' }, ...fields };
}

const SETTINGS: readonly SemanticNode[] = [
  node('app', {
    role: 'application',
    name: 'Settings',
    text: 'Settings',
    children: [
      node('bar', {
        role: 'navigation',
        name: 'General',
        text: 'General',
        children: [node('back', { role: 'button', name: 'Back', text: 'Back', testId: 'BackButton' })],
      }),
      node('about', {
        role: 'listitem',
        name: 'About',
        text: 'About',
        testId: 'ABOUT',
        children: [node('about-text', { role: 'text', name: 'About', text: 'About' })],
      }),
      node('airplane', { role: 'switch', name: 'Airplane Mode', text: 'Airplane Mode', states: { checked: false } }),
      node('search', { role: 'textbox', name: 'Search', text: 'Search', value: 'wifi' }),
      node('password', {
        role: 'textbox',
        name: 'Password',
        text: 'Password',
        inputPurpose: 'password',
        states: { secure: true },
      }),
      node('hidden', { role: 'button', name: 'Hidden', text: 'Hidden', states: { hidden: true, disabled: true } }),
      node('scroller', { role: 'listitem', name: 'Scroller', text: 'Scroller' }),
    ],
  }),
];

function exact(value: string): TextPattern {
  return { kind: 'string', value, exact: true };
}

function query(kind: SemanticQuery['kind'], value: string, extra: object = {}): LocatorExpression {
  return { kind: 'query', query: { kind, value: exact(value), ...extra } };
}

/** A custom node of the `native` type, as an engine with its own selectors makes one. */
function native(value: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'native', value };
}

function ids(expression: LocatorExpression, nodes: readonly SemanticNode[] = SETTINGS): string[] {
  return resolveExpression(expression, nodes).map((match) => match.ref.id);
}

describe('resolveExpression', () => {
  it('keeps matching parents before their children across roots and respects the accessibility tree', () => {
    const nodes = [
      node('outer', { role: 'group', children: [node('inner', { role: 'group' })] }),
      node('excluded', { role: 'group', children: [node('last', { role: 'group' })] }),
    ];
    const groups = query('role', 'group');
    const offTree = (item: SemanticNode) => item.ref.id === 'excluded';
    const matches = resolveExpression(groups, nodes, { offTree });
    expect(matches.map((match) => match.ref.id)).toEqual(['outer', 'inner', 'last']);
    expect(resolveExpression({ kind: 'index', source: groups, index: 'last' }, nodes, { offTree })).toEqual(matches.slice(-1));
  });

  it('keeps offTree additive with states.hidden and reads roleHidden alone when given, while visible still reads states.hidden', () => {
    const nodes = [
      node('empty', { role: 'button', states: { hidden: true } }),
      node('decorative', { role: 'button' }),
      node('shown', { role: 'button' }),
    ];
    const decorative = (item: SemanticNode) => item.ref.id === 'decorative';
    const byOffTree = resolveExpression(query('role', 'button'), nodes, { offTree: decorative });
    expect(byOffTree.map((match) => match.ref.id)).toEqual(['shown']);
    const buttons = (visible?: true) => resolveExpression(query('role', 'button', visible === undefined ? {} : { visible }), nodes, { roleHidden: decorative });
    expect(buttons().map((match) => match.ref.id)).toEqual(['empty', 'shown']);
    expect(buttons(true).map((match) => match.ref.id)).toEqual(['shown']);
    expect(resolveExpression(query('role', 'button'), nodes).map((match) => match.ref.id)).toEqual(['decorative', 'shown']);
  });

  it('matches a node mixed names with neither checked nor pressed state, and leaves other states alone', () => {
    const nodes = [
      node('on', { role: 'checkbox', states: { checked: true } }),
      node('off', { role: 'checkbox', states: { checked: false } }),
      node('partial', { role: 'checkbox', states: { checked: false, disabled: true } }),
      node('toggle', { role: 'button', states: { pressed: false } }),
      node('half', { role: 'button' }),
    ];
    const mixed = (item: SemanticNode) => item.ref.id === 'partial' || item.ref.id === 'half';
    const matching = (role: string, states: object) => resolveExpression(query('role', role, { states }), nodes, { mixed }).map((match) => match.ref.id);
    expect(matching('checkbox', { checked: true })).toEqual(['on']);
    expect(matching('checkbox', { checked: false })).toEqual(['off']);
    expect(matching('checkbox', { disabled: true })).toEqual(['partial']);
    expect(matching('button', { pressed: false })).toEqual(['toggle']);
    expect(matching('button', {})).toEqual(['toggle', 'half']);
    expect(resolveExpression(query('role', 'checkbox', { states: { checked: false } }), nodes).map((match) => match.ref.id)).toEqual(['off', 'partial']);
  });

  it('answers role queries with name filters and skips hidden nodes', () => {
    expect(ids(query('role', 'button'))).toEqual(['back']);
    expect(ids(query('role', 'button', { name: exact('Back') }))).toEqual(['back']);
    expect(ids(query('role', 'button', { name: { kind: 'regexp', source: '^ba', flags: 'i' } }))).toEqual(['back']);
    expect(ids(query('role', 'switch', { states: { checked: true } }))).toEqual([]);
    expect(ids(query('role', 'switch', { states: { checked: false } }))).toEqual(['airplane']);
    expect(ids(query('role', 'listitem'))).toEqual(['about', 'scroller']);
  });

  it('matches expanded: false on a collapsed node only, not on one that cannot expand', () => {
    const controls = [
      node('menu', { role: 'button', name: 'Menu', states: { expanded: false } }),
      node('open', { role: 'button', name: 'Open', states: { expanded: true } }),
      node('save', { role: 'button', name: 'Save' }),
      node('bold', { role: 'button', name: 'Bold', states: { pressed: false } }),
    ];
    expect(ids(query('role', 'button', { states: { expanded: false } }), controls)).toEqual(['menu']);
    expect(ids(query('role', 'button', { states: { expanded: true } }), controls)).toEqual(['open']);
    expect(ids(query('role', 'button', { states: { pressed: false } }), controls)).toEqual(['menu', 'open', 'save', 'bold']);
  });

  it('requires a heading level exactly, so a tree without levels answers nothing', () => {
    const headings = [node('h1', { role: 'heading', level: 1 }), node('h2', { role: 'heading', level: 2 }), node('h', { role: 'heading' })];
    expect(ids(query('role', 'heading', { level: 2 }), headings)).toEqual(['h2']);
    expect(ids(query('role', 'heading'), headings)).toEqual(['h1', 'h2', 'h']);
    expect(ids(query('role', 'listitem', { level: 1 }))).toEqual([]);
  });

  it('refuses a role query whose value is not a string', () => {
    expect(() => ids({ kind: 'query', query: { kind: 'role', value: { kind: 'regexp', source: 'but', flags: '' } } })).toThrowError(
      expect.objectContaining({ code: 'ENGINE_FAILURE' }),
    );
  });

  it('matches a text query against what a node shows, and against its name only when it shows nothing', () => {
    const pair = [
      node('label', { role: 'text', name: 'Words', text: 'Words' }),
      node('count', { role: 'text', name: 'Words', text: '5' }),
      node('omitted', { role: 'button', name: 'Close' }),
      node('empty', { role: 'button', name: 'Close', text: '' }),
      node('blank', { role: 'button', name: 'Close', text: ' \n\t' }),
    ];
    expect(ids(query('text', 'Words'), pair)).toEqual(['label']);
    expect(ids(query('text', '5'), pair)).toEqual(['count']);
    expect(ids(query('label', 'Words'), pair)).toEqual(['label', 'count']);
    expect(ids(query('text', 'Close'), pair)).toEqual(['omitted', 'empty', 'blank']);
    expect(pair.map(shownText)).toEqual(['Words', '5', 'Close', 'Close', 'Close']);
    // `hasText` reads the name too, so it keeps the value a text query for its label skips.
    expect(ids({ kind: 'filter', source: query('role', 'text'), hasText: exact('Words') }, pair)).toEqual(['label', 'count']);
  });

  it('drops hidden nodes from any query kind when it says visible', () => {
    expect(ids(query('text', 'Hidden'))).toEqual(['hidden']);
    expect(ids(query('text', 'Hidden', { visible: true }))).toEqual([]);
    expect(ids(query('role', 'button', { states: { hidden: true }, visible: true }))).toEqual(['back']);
    expect(ids(query('label', 'Search', { visible: true }))).toEqual(['search']);
    expect(ids({ kind: 'index', source: query('text', 'About', { visible: true }), index: 'last' })).toEqual(['about-text']);
  });

  it('answers label, text, display value, placeholder, and test id queries', () => {
    expect(ids(query('label', 'Search'))).toEqual(['search']);
    expect(ids(query('text', 'About'))).toEqual(['about-text']);
    expect(ids({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'abo', exact: false } } })).toEqual([
      'about-text',
    ]);
    expect(ids(query('displayValue', 'wifi'))).toEqual(['search']);
    expect(ids(query('displayValue', 'hunter2'))).toEqual([]);
    expect(ids(query('testId', 'ABOUT'))).toEqual(['about']);
    expect(ids(query('placeholder', 'anything'))).toEqual([]);
    const field = [node('email', { role: 'textbox', attributes: { placeholder: 'you@example.test' } })];
    expect(ids(query('placeholder', 'you@example.test'), field)).toEqual(['email']);
  });

  it('answers text and label queries with the innermost match when an ancestor echoes the text', () => {
    expect(resolveExpression(query('text', 'About'), SETTINGS).map((match) => match.role)).toEqual(['text']);
    expect(ids(query('label', 'About'))).toEqual(['about-text']);
    // The echoing cell still answers role queries, and filters by its subtree text.
    expect(ids(query('role', 'listitem', { name: exact('About') }))).toEqual(['about']);
    expect(ids({ kind: 'filter', source: query('role', 'listitem'), hasText: exact('About') })).toEqual(['about']);
  });

  it('reads text from the name or the visible text', () => {
    const nodes = [node('named', { role: 'button', name: 'Save' }), node('texted', { text: 'Save' }), node('other', { name: 'Cancel' })];
    expect(ids(query('text', 'Save'), nodes)).toEqual(['named', 'texted']);
    expect(ids(query('label', 'Save'), nodes)).toEqual(['named']);
  });

  it('reads text from the visible text alone when the engine asks, as a browser does', () => {
    const nodes = [node('label', { text: 'Email' }), node('field', { role: 'textbox', name: 'Email' }), node('button', { role: 'button', name: 'Email', text: 'Email' })];
    expect(resolveExpression(query('text', 'Email'), nodes, { textQuery: 'text' }).map((found) => found.ref.id)).toEqual(['label', 'button']);
    expect(resolveExpression(query('label', 'Email'), nodes, { textQuery: 'text' }).map((found) => found.ref.id)).toEqual(['field', 'button']);
  });

  it('matches label queries against provided labels instead of name', () => {
    const nodes = [
      node('button', { role: 'button', name: 'Contacts', text: 'Contacts' }),
      node('tablist', { role: 'tablist', children: [node('tab', { role: 'tab', name: 'Contacts', text: 'C' })] }),
      node('field', { role: 'textbox', name: 'Email address' }),
    ];
    const labelled = new Map<string, readonly string[]>([
      ['tab', ['Contacts']],
      ['tablist', ['Contacts']],
      ['field', ['Email   address', 'Work email']],
    ]);
    const resolveLabel = (value: TextPattern): string[] =>
      resolveExpression({ kind: 'query', query: { kind: 'label', value } }, nodes, { labels: (found) => labelled.get(found.ref.id) }).map((found) => found.ref.id);

    // Keep every labelled match, like a browser label query, so the tab doesn't hide the tablist.
    expect(resolveLabel(exact('Contacts'))).toEqual(['tablist', 'tab']);
    expect(resolveLabel(exact('Email address'))).toEqual(['field']);
    expect(resolveLabel({ kind: 'string', value: 'work', exact: false })).toEqual(['field']);
    expect(resolveLabel({ kind: 'regexp', source: '^Work', flags: '' })).toEqual(['field']);
    expect(resolveLabel(exact('Email'))).toEqual([]);
  });

  it('answers a scoped text query with the scope itself when the text is its own, only when the engine asks', () => {
    const nodes = [node('toast', { testId: 'toast', text: 'Saved' }), node('card', { testId: 'card', text: 'Saved', children: [node('line', { text: 'Saved' })] })];
    const scoped = (testId: string): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Saved', exact: true } }, scope: query('testId', testId) });
    expect(resolveExpression(scoped('toast'), nodes, { textQuery: 'text' }).map((found) => found.ref.id)).toEqual(['toast']);
    expect(resolveExpression(scoped('card'), nodes, { textQuery: 'text' }).map((found) => found.ref.id)).toEqual(['line']);
    expect(resolveExpression(scoped('toast'), nodes)).toEqual([]);
    // Only a text query: a label names what is inside the scope, never the scope by its own name.
    const named = [node('group', { testId: 'group', name: 'Saved', text: 'Saved' })];
    const labelled: LocatorExpression = { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Saved', exact: true } }, scope: query('testId', 'group') };
    expect(resolveExpression(labelled, named, { textQuery: 'text' })).toEqual([]);
  });

  it('scopes, filters, and indexes', () => {
    const inBar: LocatorExpression = {
      kind: 'query',
      query: { kind: 'role', value: exact('button') },
      scope: query('role', 'navigation'),
    };
    expect(ids(inBar)).toEqual(['back']);
    expect(ids({ kind: 'filter', source: query('role', 'listitem'), hasText: exact('About') })).toEqual(['about']);
    expect(ids({ kind: 'filter', source: query('role', 'listitem'), has: query('role', 'text') })).toEqual(['about']);
    expect(ids({ kind: 'index', source: query('role', 'listitem'), index: 'first' })).toEqual(['about']);
    expect(ids({ kind: 'index', source: query('role', 'listitem'), index: 'last' })).toEqual(['scroller']);
    expect(ids({ kind: 'index', source: query('role', 'listitem'), index: 5 })).toEqual([]);
  });

  it('searches strict descendants of a scope, each once, in document order', () => {
    expect(ids({ kind: 'query', query: { kind: 'role', value: exact('application') }, scope: query('role', 'application') })).toEqual([]);
    const nested = [
      node('outer', {
        role: 'group',
        children: [node('inner', { role: 'group', children: [node('leaf', { role: 'button' })] }), node('sibling', { role: 'button' })],
      }),
    ];
    expect(ids({ kind: 'query', query: { kind: 'role', value: exact('button') }, scope: query('role', 'group') }, nested)).toEqual([
      'leaf',
      'sibling',
    ]);
    expect(ids({ kind: 'query', query: { kind: 'role', value: exact('button') }, scope: query('role', 'list') }, nested)).toEqual([]);
  });

  it('resolves has inside each candidate, never against the whole screen', () => {
    const remove = node('remove', { role: 'button', name: 'Remove' });
    const list = [
      node('alpha', { role: 'listitem', text: 'Alpha', children: [remove] }),
      node('beta', { role: 'listitem', text: 'Beta', children: [node('note', { role: 'text', text: 'Read only' })] }),
    ];
    const items = query('role', 'listitem');
    expect(ids({ kind: 'filter', source: items, has: query('role', 'button', { name: exact('Remove') }) }, list)).toEqual(['alpha']);
    expect(ids({ kind: 'filter', source: items, has: query('text', 'Read only') }, list)).toEqual(['beta']);
    expect(ids({ kind: 'filter', source: items, has: query('role', 'link') }, list)).toEqual([]);
    expect(ids({ kind: 'filter', source: items, hasText: exact('Alpha'), has: query('role', 'button') }, list)).toEqual(['alpha']);
    expect(ids({ kind: 'filter', source: items, hasText: exact('Beta'), has: query('role', 'button') }, list)).toEqual([]);
  });

  it('matches hasText against the name, text, or value of the node or a descendant', () => {
    const rows = [
      node('by-value', { role: 'row', children: [node('field', { role: 'textbox', value: 'draft' })] }),
      node('by-name', { role: 'row', name: 'draft' }),
      node('other', { role: 'row', text: 'final' }),
    ];
    expect(ids({ kind: 'filter', source: query('role', 'row'), hasText: exact('draft') }, rows)).toEqual(['by-value', 'by-name']);
    expect(ids({ kind: 'filter', source: query('role', 'row'), hasText: { kind: 'string', value: 'FIN', exact: false } }, rows)).toEqual([
      'other',
    ]);
  });

  it('hands a custom node to the engine hook, and refuses one without it', () => {
    const byTestId = (expression: CustomLocatorExpression, candidates: readonly SemanticNode[]): SemanticNode[] =>
      candidates.filter((candidate) => `id=${candidate.testId ?? ''}` === expression.value);
    expect(resolveExpression(native('id=ABOUT'), SETTINGS, { custom: byTestId }).map((m) => m.ref.id)).toEqual(['about']);
    expect(
      resolveExpression({ kind: 'filter', source: query('role', 'listitem'), has: native('id=BackButton') }, SETTINGS, { custom: byTestId }),
    ).toEqual([]);
    expect(() => ids(native('id=ABOUT'))).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('"native"') }),
    );
  });

  it('lets the hook resolve the source a custom node wraps over the same range', () => {
    const framed: LocatorExpression = { kind: 'custom', type: 'frame', value: 'iframe', source: query('role', 'button') };
    const viaSource = (expression: CustomLocatorExpression, _candidates: readonly SemanticNode[], resolve: (inner: LocatorExpression) => readonly SemanticNode[]) =>
      expression.source === undefined ? [] : resolve(expression.source);
    expect(resolveExpression(framed, SETTINGS, { custom: viaSource }).map((m) => m.ref.id)).toEqual(['back']);
  });

  it('keeps every innermost text match, however deep or far apart the echoes are', () => {
    const echoes = [
      node('screen', {
        role: 'application',
        name: 'Save',
        children: [
          node('form', {
            name: 'Save',
            children: [node('row', { name: 'Save', children: [node('label', { text: 'Save' })] }), node('note', { text: 'Draft' })],
          }),
          node('footer', { children: [node('button', { name: 'Save', children: [node('icon', { text: 'Draft' })] })] }),
        ],
      }),
      node('toast', { text: 'Save' }),
    ];
    expect(ids(query('text', 'Save'), echoes)).toEqual(['label', 'button', 'toast']);
    // Inside a scope the scope's own echo is not a candidate, and its innermost match still wins.
    const saveIn = (scope: LocatorExpression): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: exact('Save') }, scope });
    expect(ids(saveIn(query('text', 'Draft')), echoes)).toEqual([]);
    expect(ids(saveIn(query('role', 'application')), echoes)).toEqual([
      'label',
      'button',
    ]);
  });

  it('resolves a nested has inside the subtree of each enclosing match', () => {
    const table = [
      node('t1', {
        role: 'table',
        children: [
          node('r1', { role: 'row', children: [node('c1', { role: 'cell', text: 'Paid' })] }),
          node('r2', { role: 'row', children: [node('c2', { role: 'cell', text: 'Due' }), node('b2', { role: 'button', name: 'Pay' })] }),
        ],
      }),
      node('t2', { role: 'table', children: [node('r3', { role: 'row', children: [node('c3', { role: 'cell', text: 'Due' })] })] }),
    ];
    const dueRows: LocatorExpression = { kind: 'filter', source: query('role', 'row'), has: query('text', 'Due') };
    const payable: LocatorExpression = { kind: 'filter', source: dueRows, has: query('role', 'button') };
    expect(ids({ kind: 'filter', source: query('role', 'table'), has: payable }, table)).toEqual(['t1']);
    expect(ids({ kind: 'filter', source: query('role', 'table'), has: dueRows, hasNot: payable }, table)).toEqual(['t2']);
    expect(ids({ kind: 'filter', source: query('role', 'table'), has: { kind: 'union', left: query('text', 'Paid'), right: query('role', 'button') } }, table)).toEqual([
      't1',
    ]);
    // A union inside a scope answers in document order, each node once.
    expect(ids({ kind: 'union', left: query('role', 'button'), right: query('role', 'cell') }, table)).toEqual(['c1', 'c2', 'b2', 'c3']);
  });

  it('hands a custom node inside has only the descendants of each candidate', () => {
    const seen: string[][] = [];
    const all = (_expression: CustomLocatorExpression, candidates: readonly SemanticNode[]): readonly SemanticNode[] => {
      seen.push(candidates.map((candidate) => candidate.ref.id));
      return candidates;
    };
    const items = [node('a', { role: 'listitem', children: [node('a1', {})] }), node('b', { role: 'listitem' })];
    const expression: LocatorExpression = { kind: 'filter', source: query('role', 'listitem'), has: native('*') };
    expect(resolveExpression(expression, items, { custom: all }).map((match) => match.ref.id)).toEqual(['a']);
    expect(seen).toEqual([['a1'], []]);
  });

  it('hands a scoped custom node the descendants of every scope match in one call, and refuses before resolving the scope without a hook', () => {
    const seen: string[][] = [];
    const all = (_expression: CustomLocatorExpression, candidates: readonly SemanticNode[]): readonly SemanticNode[] => {
      seen.push(candidates.map((candidate) => candidate.ref.id));
      return candidates;
    };
    const lists = [
      node('l1', { role: 'list', children: [node('a', {}), node('l2', { role: 'list', children: [node('b', {})] })] }),
      node('c', {}),
      node('l3', { role: 'list', children: [node('d', {})] }),
    ];
    const scoped = (scope: LocatorExpression): LocatorExpression => ({ ...native('*'), scope });
    // Nested scopes merge, so `b` is a candidate once; `c` and the scope matches themselves are none.
    expect(resolveExpression(scoped(query('role', 'list')), lists, { custom: all }).map((match) => match.ref.id)).toEqual(['a', 'l2', 'b', 'd']);
    expect(seen).toEqual([['a', 'l2', 'b', 'd']]);
    // A scope that matches nothing still hands the hook its node, so a malformed one fails.
    expect(resolveExpression(scoped(query('role', 'table')), lists, { custom: all })).toEqual([]);
    expect(seen.at(-1)).toEqual([]);
    // A role query with a pattern would throw ENGINE_FAILURE if the scope were resolved first.
    const malformed: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'regexp', source: 'list', flags: '' } } };
    expect(() => ids(scoped(malformed), lists)).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
  });

  it('lets the hook of a scoped custom node resolve its source inside the scope only, in document order', () => {
    const viaSource = (expression: CustomLocatorExpression, _candidates: readonly SemanticNode[], resolve: (inner: LocatorExpression) => readonly SemanticNode[]) =>
      expression.source === undefined ? [] : resolve(expression.source);
    const page = [
      node('outside-before', { role: 'button' }),
      node('form-1', { role: 'form', children: [node('a', { role: 'button' }), node('b', { role: 'button' })] }),
      node('outside-between', { role: 'button' }),
      node('form-2', { role: 'form', children: [node('c', { role: 'button' })] }),
      node('outside-after', { role: 'button' }),
    ];
    const framed = (scope: LocatorExpression, source: LocatorExpression): LocatorExpression => ({ kind: 'custom', type: 'frame', value: 'iframe', source, scope });
    expect(resolveExpression(framed(query('role', 'form'), query('role', 'button')), page, { custom: viaSource }).map((m) => m.ref.id)).toEqual(['a', 'b', 'c']);
    // An index the source carries picks within each scope match on its own, including nested scopes.
    const first: LocatorExpression = { kind: 'index', source: query('role', 'button'), index: 'first' };
    expect(resolveExpression(framed(query('role', 'form'), first), page, { custom: viaSource }).map((m) => m.ref.id)).toEqual(['a', 'c']);
    const nested = [
      node('outer', {
        role: 'form',
        children: [
          node('a', { role: 'button' }),
          node('inner', { role: 'form', children: [node('b', { role: 'button' }), node('c', { role: 'button' })] }),
        ],
      }),
    ];
    expect(resolveExpression(framed(query('role', 'form'), first), nested, { custom: viaSource }).map((m) => m.ref.id)).toEqual(['a', 'b']);
    expect(resolveExpression(framed(query('role', 'table'), query('role', 'button')), page, { custom: viaSource })).toEqual([]);
    // An unsupported nested selector still fails even when the scope matches nothing or only leaves.
    const unsupportedNested: CustomLocatorExpression = { kind: 'custom', type: 'unknown', value: 'x' };
    const onlyFrame = (expression: CustomLocatorExpression, _candidates: readonly SemanticNode[], resolve: (inner: LocatorExpression) => readonly SemanticNode[]) => {
      if (expression.type !== 'frame') throw new Error('UNSUPPORTED');
      return expression.source === undefined ? [] : resolve(expression.source);
    };
    expect(() => resolveExpression(framed(query('role', 'table'), unsupportedNested), page, { custom: onlyFrame })).toThrow('UNSUPPORTED');
    const leafOnly = [node('empty-form', { role: 'form' })];
    expect(() => resolveExpression(framed(query('role', 'form'), unsupportedNested), leafOnly, { custom: onlyFrame })).toThrow('UNSUPPORTED');
  });
});
