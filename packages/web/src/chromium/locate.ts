/**
 * Locating: one read of the page's documents, as the reader lists every
 * element, and the expression resolved over it by core's resolver. The
 * engine's own `selector` nodes answer with what each document matched for
 * them; a `frame` node resolves its source inside the one iframe its
 * selector matches, same-process or out-of-process, at any depth.
 */

import {
  EngineError,
  resolveExpression,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
  type TextPattern,
} from '@e2e-dev/core/engine';
import type { AllCandidateFilter } from '@e2e-dev/dom';
import { REGISTRY_KEY } from '@e2e-dev/dom';
import { frameProbe } from '../frame-probe.ts';
import { stale, unsupported } from './errors.ts';
import { querySelectorAllDeep, queryXPath } from './in-page/node-ops.ts';
import type { CdpPage } from './page.ts';
import { readDocument, readThroughNavigation, ROOT_NODE_ID, walkFrames, type CdpRefRegistry, type PageTextPattern, type ReadSettings, type RefHome, type SelectorNarrowStep, type WalkStep } from './read.ts';

/** The most elements one locate reads, across its documents. */
const MAX_LOCATE_NODES = 50_000;

/** A selector name no page selector can be: it stands for one part's matches, already resolved. */
const MARK = '\u0000mark:';

/** A node type no locator can name: it keeps the matches of its `source` that pass one filter's text, as the page read it. */
const TEXT_FILTER = '\u0000text';

/** A `custom` node as this engine reads it: a page selector (within a scope), or a frame and the expression inside it. */
type WebNode = { readonly kind: 'selector'; readonly selector: string; readonly scope?: LocatorExpression } | { readonly kind: 'frame'; readonly selector: string; readonly source: LocatorExpression };

/**
 * What a `custom` node says. A type this engine does not define, a value
 * that is no selector, or a frame with no expression inside it or a scope
 * around it is refused, since core passes the node through unread.
 */
function webNode(expression: CustomLocatorExpression): WebNode {
  const { type, value } = expression;
  if (type !== 'selector' && type !== 'frame') throw unsupported(`the web engine has no locator node of type ${JSON.stringify(type)}`);
  if (typeof value !== 'string' || value === '') throw new TestError('INVALID_LOCATOR', `a ${type} locator node takes a nonempty selector string`);
  if (type === 'selector') {
    if (expression.source !== undefined) throw new TestError('INVALID_LOCATOR', 'a selector locator node wraps no source expression');
    return { kind: 'selector', selector: value, ...(expression.scope === undefined ? {} : { scope: expression.scope }) };
  }
  if (expression.source === undefined) throw new TestError('INVALID_LOCATOR', 'a frame locator node needs the source expression it resolves inside the frame');
  if (expression.scope !== undefined) throw unsupported('a frame locator node runs from the page, never within a scope');
  return { kind: 'frame', selector: value, source: expression.source };
}

/** A `selector` node for `selector`. */
function selectorNode(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector };
}

/** The pattern a text filter or text query matches, as the page reads it. */
function pagePattern(pattern: TextPattern, exact = false, innermost = false): PageTextPattern {
  return pattern.kind === 'regexp'
    ? { kind: 'regexp', source: pattern.source, flags: pattern.flags, innermost }
    : { kind: 'string', value: pattern.value, exact, innermost };
}

/** The expressions directly inside a part: a frame's source or a selector's scope, a query's scope, a filter's source and `has` locators, an index's source, a union's sides. */
function partsOf(expression: LocatorExpression): readonly LocatorExpression[] {
  switch (expression.kind) {
    case 'custom': {
      const node = webNode(expression);
      if (node.kind === 'frame') return [node.source];
      return node.scope === undefined ? [] : [node.scope];
    }
    case 'query':
      return expression.scope === undefined ? [] : [expression.scope];
    case 'filter':
      return [expression.source, ...(expression.has === undefined ? [] : [expression.has]), ...(expression.hasNot === undefined ? [] : [expression.hasNot])];
    case 'index':
      return [expression.source];
    case 'union':
      return [expression.left, expression.right];
  }
}

/** Every part of an expression, itself first, depth-first. Checks every `custom` node it passes. */
function allParts(expression: LocatorExpression): LocatorExpression[] {
  return [expression, ...partsOf(expression).flatMap(allParts)];
}

/** The engine nodes of an expression, depth-first. */
function webNodesOf(expression: LocatorExpression): WebNode[] {
  return allParts(expression).flatMap((part) => (part.kind === 'custom' ? [webNode(part)] : []));
}

/**
 * Every pattern a `filter`'s `hasText`/`hasNotText` or a `text` query names in
 * the expression, by its key: each is read from the page's DOM text content
 * before the expression resolves.
 */
function textPatternsOf(expression: LocatorExpression): Map<string, PageTextPattern> {
  const patterns = new Map<string, PageTextPattern>();
  for (const part of allParts(expression)) {
    if (part.kind === 'filter') {
      for (const pattern of [part.hasText, part.hasNotText]) {
        if (pattern === undefined) continue;
        const read = pagePattern(pattern, false, false);
        patterns.set(JSON.stringify(read), read);
      }
    } else if (part.kind === 'query' && part.query.kind === 'text') {
      const read = pagePattern(part.query.value, part.query.value.kind === 'string' && part.query.value.exact, true);
      patterns.set(JSON.stringify(read), read);
    }
  }
  return patterns;
}

/** Non-exact string and RegExp `label` queries use Playwright's primary-label semantics (highest-priority source, including hidden native labels). */
function labelPatternsOf(expression: LocatorExpression): Map<string, PageTextPattern> {
  const patterns = new Map<string, PageTextPattern>();
  for (const part of allParts(expression)) {
    if (part.kind === 'query' && part.query.kind === 'label' && !(part.query.value.kind === 'string' && part.query.value.exact)) {
      const read = pagePattern(part.query.value, false, false);
      patterns.set(JSON.stringify(read), read);
    }
  }
  return patterns;
}

/** Whether an expression has a `frame` part anywhere. */
function hasFrame(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'frame');
}

/**
 * Every selector the expression names, a `frame` part's own and those of the
 * parts inside it: a locate queries them all in one read of each document.
 * `frameInto` collects the frame parts' selectors alone.
 */
function selectorsOf(expression: LocatorExpression, into: Set<string>, frameInto?: Set<string>): Set<string> {
  for (const node of webNodesOf(expression)) {
    into.add(node.selector);
    if (node.kind === 'frame') frameInto?.add(node.selector);
  }
  return into;
}

/**
 * The frame selectors along an expression, outermost first: an `or()` whose
 * sides go through different frames is refused before anything is read,
 * since no document holds both.
 */
function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter':
    case 'index':
      return framesAlong(expression.source);
    case 'custom': {
      const node = webNode(expression);
      return node.kind === 'selector' ? (node.scope === undefined ? [] : framesAlong(node.scope)) : [node.selector, ...framesAlong(node.source)];
    }
  }
}

/**
 * Page-side: the ids the read stamped on every element `selector` reaches
 * from the elements a read listed under `ids` (a scope's matches), each
 * searched from itself, in the order Playwright answers a scoped locator:
 * scope match by scope match, each element once.
 */
const SCOPED_QUERY = `function (ids, selector) {
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const scopes = [];
  for (const id of ids) {
    const element = registry?.get(id)?.deref();
    if (element !== undefined && element.isConnected) scopes.push(element);
  }
  if (scopes.length === 0) return [];
  return querySelectorAllDeep(scopes, selector, queryXPath).map((element) => element[REF_KEY]).filter((id) => typeof id === 'string');
}`;

/**
 * Page-side: evaluates each selector in `selectors` scoped independently to
 * each candidate element in `ids`, so `:scope`, relative XPath, and CSS
 * combinators inside `filter({ has / hasNot })` stay bounded to each candidate.
 */
const CANDIDATE_SCOPED_QUERY = `function (ids, selectors) {
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const out = Object.create(null);
  for (const id of ids) {
    const element = registry?.get(id)?.deref();
    if (element === undefined || !element.isConnected) continue;
    const per = Object.create(null);
    for (const selector of selectors) {
      per[selector] = querySelectorAllDeep(element, selector, queryXPath)
        .map((matched) => matched[REF_KEY])
        .filter((matchedId) => typeof matchedId === 'string');
    }
    out[id] = per;
  }
  return out;
}`;

/** Whether a selector inside `filter({ has / hasNot })` or `within` depends on each candidate element as its scope. */
function needsCandidateScope(selector: string): boolean {
  if (/:scope(?![a-z0-9_-])/i.test(selector) || selector.includes('>>') || /:nth-match\(/i.test(selector) || /:(?:left-of|right-of|above|below|near)\(/i.test(selector)) return true;
  // Every XPath or text= expression depends on its scope element when scoped (`queryXPath` / `queryText` includes the candidate itself).
  const trimmed = selector.trim();
  if (/^(?:xpath=|text(?::light)?=|["']|\/\/|\.\.|(?:\(+\s*\/))/i.test(trimmed) || /^\.(?:\.|\/|$)/.test(trimmed)) return true;
  let quote = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index]!;
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (quote !== '') {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[') bracketDepth += 1;
    else if (char === ']') bracketDepth -= 1;
    else if (char === '(') parenDepth += 1;
    else if (char === ')') parenDepth -= 1;
    else if (bracketDepth === 0 && (char === '>' || char === '+' || char === '~' || (parenDepth === 0 && /\s/.test(char)))) return true;
    else if (bracketDepth === 0 && parenDepth > 0 && /\s/.test(char) && /:(?:is|where|not|has)\(/i.test(selector)) return true;
  }
  return false;
}

/** Whether an expression has a `selector` part with a scope anywhere: one the page answers from each scope match. */
function hasScopedSelector(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'selector' && node.scope !== undefined);
}

/** Unwraps outer `index` nodes (`first`, `last`, `nth`), which pick among matches in document order without changing candidates. */
function unwrapIndex(expression: LocatorExpression): LocatorExpression {
  let current = expression;
  while (current.kind === 'index') current = current.source;
  return current;
}

/**
 * The candidate filter the page applies before calling `describe()` on
 * elements: collects filters for every leaf query/selector in `expression`
 * (including `getByText`, scoped queries, filters, and unions) so non-matching
 * elements are skipped without style/layout reads. Returns `undefined` only
 * when a scoped or `has`/`hasNot` selector depends on its runtime scope
 * (`:scope`, relative XPath, or chained combinators).
 */
function directFilter(expression: LocatorExpression): AllCandidateFilter | undefined {
  const filters: AllCandidateFilter[] = [];
  const seen = new Set<string>();
  const add = (candidate: AllCandidateFilter): void => {
    const key = JSON.stringify(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    filters.push(candidate);
  };
  const isSelectorOnly = (part: LocatorExpression): boolean => {
    switch (part.kind) {
      case 'custom': {
        const node = webNode(part);
        return node.kind === 'selector' && (node.scope === undefined || isSelectorOnly(node.scope));
      }
      case 'index':
        return isSelectorOnly(part.source);
      case 'filter':
        return isSelectorOnly(part.source);
      case 'union':
        return isSelectorOnly(part.left) && isSelectorOnly(part.right);
      case 'query':
        return false;
    }
  };
  const visit = (part: LocatorExpression, inHas: boolean): boolean => {
    switch (part.kind) {
      case 'index':
        return visit(part.source, inHas);
      case 'union':
        return visit(part.left, inHas) && visit(part.right, inHas);
      case 'filter':
        return (
          visit(part.source, inHas) &&
          (part.has === undefined || visit(part.has, true)) &&
          (part.hasNot === undefined || visit(part.hasNot, true))
        );
      case 'query': {
        if (part.scope !== undefined && !visit(part.scope, false)) return false;
        switch (part.query.kind) {
          case 'role':
            if (part.query.value.kind !== 'string') return false;
            add({ kind: 'role', role: part.query.value.value });
            return true;
          case 'label':
            add({ kind: 'label' });
            return true;
          case 'testId':
            add({
              kind: 'testId',
              pattern:
                part.query.value.kind === 'regexp'
                  ? { kind: 'regexp', source: part.query.value.source, flags: part.query.value.flags }
                  : { kind: 'string', value: part.query.value.value, exact: true },
            });
            return true;
          case 'placeholder':
            add({ kind: 'placeholder' });
            return true;
          case 'displayValue':
            add({ kind: 'displayValue' });
            return true;
          case 'text':
            add({
              kind: 'text',
              pattern:
                part.query.value.kind === 'regexp'
                  ? { kind: 'regexp', source: part.query.value.source, flags: part.query.value.flags }
                  : { kind: 'string', value: part.query.value.value, exact: part.query.value.exact },
            });
            return true;
        }
      }
      case 'custom': {
        const node = webNode(part);
        if (node.kind === 'frame') return false;
        if (node.scope !== undefined) {
          if (needsCandidateScope(node.selector) || !isSelectorOnly(node.scope)) return false;
          if (!visit(node.scope, false)) return false;
        } else if (inHas && needsCandidateScope(node.selector)) {
          return false;
        }
        add({ kind: 'keep' });
        return true;
      }
    }
  };
  if (!visit(expression, false) || filters.length === 0) return undefined;
  return filters.length === 1 ? filters[0] : { kind: 'any', filters };
}

/**
 * Per-depth reads for an expression that is a chain of `frame` parts around
 * one inner expression: each outer depth lists only its frame selector's
 * matches, and the innermost applies `directFilter` when it can.
 */
function frameChainSteps(expression: LocatorExpression): readonly WalkStep[] | undefined {
  const steps: WalkStep[] = [];
  let current = unwrapIndex(expression);
  while (current.kind === 'custom') {
    const node = webNode(current);
    if (node.kind !== 'frame') break;
    steps.push({ selectors: [node.selector], filter: { kind: 'keep' }, enterFrames: true, frameSelectors: [node.selector] });
    current = unwrapIndex(node.source);
  }
  if (steps.length === 0 || hasFrame(current)) return undefined;
  const innerFilter = directFilter(current);
  steps.push({ selectors: [...selectorsOf(current, new Set())], ...(innerFilter === undefined ? {} : { filter: innerFilter }), enterFrames: false });
  return steps;
}

const DISPLAY_VALUE_COMPOSITION_MESSAGE =
  'displayValue queries cannot scope child queries or serve as a has or hasNot filter in this engine';

const ARIA_CHECKED_ROLES: ReadonlySet<string> = new Set(['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']);
const ARIA_PRESSED_ROLES: ReadonlySet<string> = new Set(['button']);
const ARIA_SELECTED_ROLES: ReadonlySet<string> = new Set(['gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem']);
const ARIA_EXPANDED_ROLES: ReadonlySet<string> = new Set([
  'application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
  'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio', 'switch',
]);
const ARIA_LEVEL_ROLES: ReadonlySet<string> = new Set(['heading', 'listitem', 'row', 'treeitem']);

/** Whether an expression's terminal query is `displayValue`, which cannot compose as a scope, `has`/`hasNot`, or `or()` branch in the web engine. */
function isDisplayValueExpression(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'query':
      return expression.query.kind === 'displayValue';
    case 'filter':
    case 'index':
      return isDisplayValueExpression(expression.source);
    case 'custom':
      return expression.type === 'frame' && expression.source !== undefined && isDisplayValueExpression(expression.source);
    case 'union':
      return isDisplayValueExpression(expression.left) || isDisplayValueExpression(expression.right);
  }
}

/** Validates web-engine role-state rules and `displayValue` composition rules before querying the page. */
function validateWebExpression(expression: LocatorExpression): void {
  for (const part of allParts(expression)) {
    if (part.kind === 'query') {
      if (part.scope !== undefined && isDisplayValueExpression(part.scope)) throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      if (part.query.kind === 'role') {
        if (part.query.value.kind !== 'string') {
          throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
        }
        const role = part.query.value.value === 'image' ? 'img' : part.query.value.value;
        const states = part.query.states ?? {};
        const requireRole = (attr: string, supported: ReadonlySet<string>): void => {
          if (!supported.has(role)) {
            const listed = [...supported].toSorted().map((r) => `"${r}"`).join(', ');
            throw new EngineError('ENGINE_FAILURE', `"${attr}" attribute is only supported for roles: ${listed}`, { retryable: false });
          }
        };
        if (states.checked !== undefined) requireRole('checked', ARIA_CHECKED_ROLES);
        if (states.pressed !== undefined) requireRole('pressed', ARIA_PRESSED_ROLES);
        if (states.selected !== undefined) requireRole('selected', ARIA_SELECTED_ROLES);
        if (states.expanded !== undefined) requireRole('expanded', ARIA_EXPANDED_ROLES);
        if (part.query.level !== undefined) requireRole('level', ARIA_LEVEL_ROLES);
      }
    } else if (part.kind === 'custom') {
      const node = webNode(part);
      if (node.kind === 'selector' && node.scope !== undefined && isDisplayValueExpression(node.scope)) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    } else if (part.kind === 'filter') {
      if ((part.has !== undefined && isDisplayValueExpression(part.has)) || (part.hasNot !== undefined && isDisplayValueExpression(part.hasNot))) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    } else if (part.kind === 'union') {
      if (isDisplayValueExpression(part.left) || isDisplayValueExpression(part.right)) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    }
  }
}

/** Matches a raw placeholder attribute per the web contract (`docs/reference/screen.mdx`): raw RegExp, or Unicode `u`/`iu` whitespace-tolerant string match. */
function compilePlaceholderMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(raw);
    };
  }
  const body = pattern.value
    .trim()
    .split(/\s+/u)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('\\s+');
  const re = pattern.exact
    ? new RegExp(body === '' ? '^\\s*$' : `^\\s*${body}\\s*$`, 'u')
    : new RegExp(body, 'iu');
  return (raw) => re.test(raw);
}

/** Normalizes browser accessible-name whitespace and strips zero-width / soft-hyphen characters, matching Playwright. */
function normalizeWebRoleName(raw: string): string {
  return raw.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
}

/** Matches a role query's `name` per the web contract: raw RegExp, or glyph-tolerant Unicode `u`/`iu` string match on the browser's normalized accessible name. */
function compileWebRoleNameMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(normalizeWebRoleName(raw));
    };
  }
  const gap = '[\\s\\p{Co}]';
  const body = pattern.value
    .trim()
    .split(/\s+/u)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join(`${gap}+`);
  const re = pattern.exact
    ? new RegExp(body === '' ? `^${gap}*$` : `^${gap}*${body}${gap}*$`, 'u')
    : new RegExp(body, 'iu');
  return (raw) => re.test(normalizeWebRoleName(raw));
}

/** Extracts an in-page narrowing plan for a pure main-frame selector wrapped in text filters and/or positional indexes. */
function selectorNarrowPlan(expression: LocatorExpression): { readonly selector: string; readonly steps: readonly SelectorNarrowStep[] } | undefined {
  const reversed: SelectorNarrowStep[] = [];
  let current: LocatorExpression = expression;
  for (;;) {
    if (current.kind === 'index') {
      reversed.push({ kind: 'index', index: current.index });
      current = current.source;
      continue;
    }
    if (current.kind === 'filter' && current.has === undefined && current.hasNot === undefined) {
      if (current.hasNotText !== undefined) reversed.push({ kind: 'text', pattern: pagePattern(current.hasNotText, false, false), negate: true });
      if (current.hasText !== undefined) reversed.push({ kind: 'text', pattern: pagePattern(current.hasText, false, false), negate: false });
      current = current.source;
      continue;
    }
    if (current.kind === 'custom') {
      const node = webNode(current);
      if (node.kind === 'selector' && node.scope === undefined && reversed.length > 0) {
        return { selector: node.selector, steps: reversed.toReversed() };
      }
    }
    return undefined;
  }
}

/** Matches a raw `testId` attribute per the web contract: exact raw equality for strings, raw test for RegExp. */
function compileTestIdMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(raw);
    };
  }
  return (raw) => raw === pattern.value;
}

/** What a locate found, and the screen it matched against when it read every element (for the trace). */
export interface Located {
  readonly nodes: readonly SemanticNode[];
  readonly screen?: EngineSnapshot;
  /** The resolved homes of each match, populated when `store` is false. */
  readonly homes?: readonly (RefHome | undefined)[];
}

/** What a locate needs beside the page. */
export interface LocateOptions {
  readonly registry: CdpRefRegistry;
  readonly settings: ReadSettings;
  /** Absolute time (epoch ms) by which the locate must be done. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Whether to allocate and store new located refs in `registry` (default: true). */
  readonly store?: boolean;
}

/**
 * Resolves an expression in the page, once. Each match comes back without
 * its children, its box in the page's viewport, its ref kept in the
 * registry so `perform` acts on that very element. A read the page replaced
 * a document under starts over; a read cut short is stale, since its matches
 * may not be all the page holds.
 */
export async function locate(page: CdpPage, requested: LocatorExpression, options: LocateOptions): Promise<Located> {
  const { registry, settings, deadline, signal } = options;
  const probe = frameProbe(requested);
  const observedFrames = probe === undefined ? undefined : registry.observedFrames(probe.id, probe.path);
  if (probe !== undefined && observedFrames === undefined) return { nodes: [] };
  const expression = probe === undefined ? requested : probe.selectors.reduceRight<LocatorExpression>(
    (source, value) => ({ kind: 'custom', type: 'frame', value, source }), probe.source,
  );
  validateWebExpression(expression);
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const narrowPlan = framed ? undefined : selectorNarrowPlan(expression);
  const scopedSelector = hasScopedSelector(expression);
  const patterns = narrowPlan === undefined ? textPatternsOf(expression) : new Map<string, PageTextPattern>();
  const patternEntries = [...patterns.entries()];
  const labelPatterns = labelPatternsOf(expression);
  const labelPatternEntries = [...labelPatterns.entries()];
  const steps = framed ? frameChainSteps(expression) : undefined;
  const filter = framed ? undefined : directFilter(expression);
  const filtered = filter !== undefined || steps !== undefined;
  const displayValueQueried = filter?.kind !== 'displayValue' && allParts(expression).some((part) => part.kind === 'query' && part.query.kind === 'displayValue');
  const frameSelectors = framed && steps === undefined ? new Set<string>() : undefined;
  const selectors = steps === undefined ? [...selectorsOf(expression, new Set(), frameSelectors)] : [];
  return readThroughNavigation(page, deadline, signal, async () => {
    const main = page.mainFrame;
    const read = await walkFrames(
      {
        page,
        registry,
        settings,
        mode: 'all',
        enterFrames: framed,
        ...(frameSelectors === undefined ? {} : { frameSelectors: [...frameSelectors] }),
        selectors,
        ...(filter === undefined ? {} : { filter }),
        ...(patternEntries.length === 0 ? {} : { textPatterns: patternEntries.map(([, pattern]) => pattern) }),
        ...(labelPatternEntries.length === 0 ? {} : { labelPatterns: labelPatternEntries.map(([, pattern]) => pattern) }),
        ...(displayValueQueried ? { valued: true } : {}),
        ...(steps === undefined ? {} : { steps }),
        ...(observedFrames === undefined ? {} : { observedFrames }),
        ...(narrowPlan === undefined ? {} : { narrow: narrowPlan.steps }),
        deadline,
        signal,
      },
      main,
      [],
      MAX_LOCATE_NODES,
    );
    if (observedFrames !== undefined) {
      if (read.frameDocuments.size !== observedFrames.length) return { nodes: [] };
      // A child can navigate during the walk without changing the main page's generation.
      for (const { frameId, loaderId, mainWorldId } of observedFrames) {
        const current = page.frame(frameId);
        if (current?.loaderId !== loaderId || current.mainWorldId !== mainWorldId) return { nodes: [] };
      }
    }
    const order = new Map<string, number>();
    const byId = new Map<string, SemanticNode>();
    const index = (node: SemanticNode): void => {
      order.set(node.ref.id, order.size);
      byId.set(node.ref.id, node);
      for (const child of node.children ?? []) index(child);
    };
    index(read.tree);
    // A role query finds an editing host by its tag's role too, which only a rewrite of each query adds.
    const roleQueried = read.ariaReads.size > 0 && allParts(expression).some((part) => part.kind === 'query' && part.query.kind === 'role');
    const valuedIds = read.valued;
    const offTree = (node: SemanticNode): boolean => read.ariaHidden.has(node.ref.id);
    const mixed = (node: SemanticNode): boolean => read.mixed.has(node.ref.id);
    const labels = (node: SemanticNode): readonly string[] | undefined => read.labels.get(node.ref.id);
    const answers = new Map<string, ReadonlySet<string>>(read.selected);
    const selectedOrder = new Map<string, ReadonlyMap<string, number>>(
      [...read.selected.entries()].map(([sel, set]) => [sel, new Map([...set].map((id, at) => [id, at]))]),
    );
    const position = (node: SemanticNode): number => order.get(node.ref.id) ?? Number.MAX_SAFE_INTEGER;
    /**
     * A selector's matches among `candidates`, in document order. A selector
     * the test wrote answers within one document, `scope`, as a page query
     * does: never in a frame's document inside it. A mark carries matches
     * already resolved where they are.
     */
    const answerIn = (scope: string) => (part: CustomLocatorExpression, candidates: readonly SemanticNode[], resolve: (expression: LocatorExpression) => readonly SemanticNode[]): readonly SemanticNode[] => {
      if (part.type === TEXT_FILTER) {
        const passes = textFilters.get(part.value as string);
        return part.source === undefined || passes === undefined ? [] : resolve(part.source).filter((node) => passes(node.ref.id));
      }
      const node = webNode(part);
      // Every frame part was rewritten into a mark before the resolver runs.
      if (node.kind === 'frame') throw unsupported('a frame locator resolves only through the frames it names');
      const ids = answers.get(node.selector);
      if (ids === undefined) return [];
      const marked = node.selector.startsWith(MARK);
      const found = candidates.filter((each) => ids.has(each.ref.id) && (marked || read.documentOf.get(each.ref.id) === scope));
      // A mark or page selector keeps the order its matches were resolved in: scope match by scope match.
      const placed = marked ? markOrder.get(node.selector) : selectedOrder.get(node.selector);
      return placed === undefined
        ? found.toSorted((a, b) => position(a) - position(b))
        : found.toSorted((a, b) => (placed.get(a.ref.id) ?? 0) - (placed.get(b.ref.id) ?? 0));
    };
    const markOrder = new Map<string, ReadonlyMap<string, number>>();
    /** Matches in the order a locator counts them, as Playwright's selectors do: those outside a shadow root first, then each shadow root's, a closed one's last, in order. */
    const locatorOrder = (nodes: readonly SemanticNode[]): SemanticNode[] => {
      if (read.shadowOrder.size === 0) return [...nodes];
      const rank = (node: SemanticNode): number => read.shadowOrder.get(node.ref.id) ?? 0;
      return nodes.map((node, at) => ({ node, at })).toSorted((a, b) => rank(a.node) - rank(b.node) || a.at - b.at).map(({ node }) => node);
    };
    let marks = 0;
    const pruned = new Map<string, readonly SemanticNode[]>();
    /** The nodes of one document only: its tree with every frame's document inside it cut away, as a query of that document sees it. */
    const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
      const known = pruned.get(scope);
      if (known !== undefined) return known;
      const prune = (node: SemanticNode): SemanticNode => {
        const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(prune);
        return children === undefined ? node : { ...node, children };
      };
      const made = roots.map(prune);
      pruned.set(scope, made);
      return made;
    };
    const markDocuments = new Map<string, string>();
    /** Replaces a part by a mark carrying its matches, which are in `document`. */
    const markOf = (matched: readonly SemanticNode[], document: string): CustomLocatorExpression => {
      marks += 1;
      const mark = `${MARK}${marks}`;
      answers.set(mark, new Set(matched.map((node) => node.ref.id)));
      markOrder.set(mark, new Map(matched.map((node, at) => [node.ref.id, at])));
      markDocuments.set(mark, document);
      return selectorNode(mark);
    };
    /**
     * What `selector` reaches from each scope match, asked of the page from
     * those very elements (so `:scope`, a relative XPath, `..`, and `>>` read
     * from each, as Playwright reads a scoped locator), in the page's order.
     * Matches the read did not list are not answered.
     */
    const scopedMatches = async (selector: string, scopes: readonly SemanticNode[], document: string): Promise<SemanticNode[]> => {
      const ids: string[] = [];
      for (const each of scopes) {
        const home = each.ref.id === ROOT_NODE_ID ? registry.lookup(each.ref) : read.homes.get(each.ref.id);
        if (home !== undefined && home.frameId === document) ids.push(home.registryId);
      }
      if (ids.length === 0) return [];
      const rootRegistryId = registry.lookup(read.tree.ref).registryId;
      const answer = await page.callFunction(document, SCOPED_QUERY, [{ value: ids }, { value: selector }]);
      const found = Array.isArray(answer.value) ? (answer.value as unknown[]) : [];
      return found
        .map((id) => (id === rootRegistryId ? ROOT_NODE_ID : id))
        .flatMap((id) => {
          const node = typeof id === 'string' ? byId.get(id) : undefined;
          return node === undefined || read.documentOf.get(node.ref.id) !== document ? [] : [node];
        });
    };
    /** The document a rewritten part's matches are in, when a mark at its base says; undefined for the document it sits in, or a union across two. */
    const documentIn = (part: LocatorExpression): string | undefined => {
      switch (part.kind) {
        case 'custom':
          if (part.type === TEXT_FILTER) return part.source === undefined ? undefined : documentIn(part.source);
          return typeof part.value === 'string' ? markDocuments.get(part.value) : undefined;
        case 'filter':
        case 'index':
          return documentIn(part.source);
        case 'union': {
          const left = documentIn(part.left);
          return left === documentIn(part.right) ? left : undefined;
        }
        default:
          return undefined;
      }
    };
    /** Whether a rewritten part joins matches of two documents: no one document can answer a query or filter built on it. */
    const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
      switch (part.kind) {
        case 'union':
          return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
        case 'filter':
        case 'index':
          return spansDocuments(part.source, scope);
        case 'custom':
          return part.type === TEXT_FILTER && part.source !== undefined && spansDocuments(part.source, scope);
        default:
          return false;
      }
    };
    const oneDocument = (part: LocatorExpression, scope: string): void => {
      if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
    };
    const resolveOptions = (document: string) => ({ textQuery: 'text' as const, roleHidden: offTree, mixed, labels, custom: answerIn(document) });
    /** The ids whose text matches each pattern, by its key, as each document's page read it. */
    const textMatches = new Map<string, Set<string>>(patternEntries.map(([key], at) => [key, read.textMatches[at] ?? new Set<string>()]));
    /** The ids whose primary label matches each non-exact/RegExp label pattern, as each document's page read it. */
    const labelMatches = new Map<string, Set<string>>(labelPatternEntries.map(([key], at) => [key, read.labelMatches[at] ?? new Set<string>()]));
    const textFilters = new Map<string, (id: string) => boolean>();
    /** A part that keeps the matches of `source` whose text passes `hasText` and `hasNotText`. */
    const textFilterOf = (source: LocatorExpression, hasText: TextPattern | undefined, hasNotText: TextPattern | undefined): LocatorExpression => {
      const has = hasText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasText)));
      const hasNot = hasNotText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasNotText)));
      const key = String(textFilters.size);
      textFilters.set(key, (id) => (hasText === undefined || has?.has(id) === true) && hasNot?.has(id) !== true);
      return { kind: 'custom', type: TEXT_FILTER, value: key, source };
    };
    /**
     * A role query's matches in `document` with the editing hosts it finds by
     * their tag's role, name, and level, as Playwright's role selector reads
     * them (`<h1 contenteditable>` is a heading there), in document order.
     * The tree lists such a host as a textbox, and a match keeps that role.
     */
    const roleTreeCache = new Map<string, readonly SemanticNode[]>();
    /** Document roots with `ariaRead` applied for `role` queries: true ARIA roles for editing hosts (including none for bare contenteditable) and strict accname for listitem/status/alert. */
    const roleDocumentRoots = (document: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
      if (!roleQueried) return roots;
      const cached = roleTreeCache.get(document);
      if (cached !== undefined) return cached;
      const adjust = (node: SemanticNode): SemanticNode => {
        const aria = read.ariaReads.get(node.ref.id);
        const children = node.children?.map(adjust);
        if (aria !== undefined) {
          const { role: _oldRole, name: _oldName, level: _oldLevel, ...rest } = node;
          return {
            ...rest,
            ...(aria.role === null ? {} : { role: aria.role }),
            ...(aria.name === null ? {} : { name: aria.name }),
            ...(aria.level === null ? {} : { level: aria.level }),
            ...(children === undefined ? {} : { children }),
          };
        }
        return children === undefined ? node : { ...node, children };
      };
      const built = roots.map(adjust);
      roleTreeCache.set(document, built);
      return built;
    };
    const scopeRoots = new Map<string, readonly SemanticNode[]>([[main, [read.tree]]]);
    /**
     * Rewrites each `frame` part into a mark whose matches are its source's,
     * resolved in the iframe's document, and each scoped selector into a mark
     * whose matches the page found from its scope's.
     */
    const rewrite = async (part: LocatorExpression, scope: string, nested = false): Promise<LocatorExpression> => {
      switch (part.kind) {
        case 'custom': {
          const node = webNode(part);
          if (node.kind === 'selector') {
            if (node.scope === undefined) {
              if (nested || read.shadowOrder.size === 0 || node.selector.startsWith(MARK)) return part;
              const roots = documentRoots(scope, scopeRoots.get(scope) ?? []);
              return markOf(resolveExpression(part, roots, resolveOptions(scope)), scope);
            }
            if (node.scope.kind === 'query' && node.scope.query.kind === 'displayValue') throw unsupported('a selector cannot be scoped under a display-value query: the page has no element query for a field\'s current value');
            // Scoped, a selector answers from its scope's matches, in the document they are in.
            const within = await rewrite(node.scope, scope);
            oneDocument(within, scope);
            const document = documentIn(within) ?? scope;
            const scopes = resolveExpression(within, documentRoots(document, scopeRoots.get(document) ?? []), resolveOptions(document));
            return markOf(await scopedMatches(node.selector, scopes, document), document);
          }
          const iframes = [...(answers.get(node.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope && byId.get(id)?.role !== 'document');
          if (iframes.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(node.selector)}`, { retryable: true });
          if (iframes.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${iframes.length} frames match ${JSON.stringify(node.selector)}`, { retryable: false });
          const iframe = byId.get(iframes[0]!);
          const inner = read.frameDocuments.get(iframes[0]!);
          const documents = (iframe?.children ?? []).filter((child) => inner !== undefined && read.documentOf.get(child.ref.id) === inner);
          if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(node.selector)} has no document to read yet`, { retryable: true });
          scopeRoots.set(inner, documents);
          const source = await rewrite(node.source, inner);
          const within = documentIn(source) ?? inner;
          return markOf(resolveExpression(source, documents, resolveOptions(within)), within);
        }
        case 'query': {
          // A query reads one document, as a selector does: never into a frame inside it. Scoped to a frame's matches, it reads that frame's.
          const within = part.scope === undefined ? undefined : await rewrite(part.scope, scope);
          if (within !== undefined) oneDocument(within, scope);
          const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
          const baseRoots = documentRoots(document, scopeRoots.get(document) ?? []);
          if (part.query.kind === 'text') {
            const key = JSON.stringify(pagePattern(part.query.value, part.query.value.kind === 'string' && part.query.value.exact, true));
            const matchedIds = textMatches.get(key) ?? new Set<string>();
            const keepVisible = part.query.visible === true;
            const collectFrom = (subRoots: readonly SemanticNode[]): SemanticNode[] => {
              const collected: SemanticNode[] = [];
              const visit = (node: SemanticNode): void => {
                if (matchedIds.has(node.ref.id) && (!keepVisible || node.states?.hidden !== true)) collected.push(node);
                for (const child of node.children ?? []) visit(child);
              };
              for (const root of subRoots) visit(root);
              return collected;
            };
            if (within !== undefined) {
              const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
              const seen = new Set<string>();
              const ordered: SemanticNode[] = [];
              for (const each of scopes) {
                for (const node of locatorOrder(collectFrom([each]))) {
                  if (seen.has(node.ref.id)) continue;
                  seen.add(node.ref.id);
                  ordered.push(node);
                }
              }
              return markOf(ordered, document);
            }
            const collected = collectFrom(baseRoots);
            return markOf(nested ? collected : locatorOrder(collected), document);
          }
          if (part.query.kind === 'label' && !(part.query.value.kind === 'string' && part.query.value.exact)) {
            const key = JSON.stringify(pagePattern(part.query.value, false, false));
            const matchedIds = labelMatches.get(key) ?? new Set<string>();
            const keepVisible = part.query.visible === true;
            const collectFrom = (subRoots: readonly SemanticNode[], includeSelf: boolean): SemanticNode[] => {
              const collected: SemanticNode[] = [];
              const visit = (node: SemanticNode, checkSelf: boolean): void => {
                if (checkSelf && matchedIds.has(node.ref.id) && (!keepVisible || node.states?.hidden !== true)) collected.push(node);
                for (const child of node.children ?? []) visit(child, true);
              };
              for (const root of subRoots) visit(root, includeSelf);
              return collected;
            };
            if (within !== undefined) {
              const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
              const seen = new Set<string>();
              const ordered: SemanticNode[] = [];
              for (const each of scopes) {
                for (const node of locatorOrder(collectFrom([each], false))) {
                  if (seen.has(node.ref.id)) continue;
                  seen.add(node.ref.id);
                  ordered.push(node);
                }
              }
              return markOf(ordered, document);
            }
            const collected = collectFrom(baseRoots, true);
            return markOf(nested ? collected : locatorOrder(collected), document);
          }
          if (part.query.kind === 'placeholder' || part.query.kind === 'testId') {
            const matchesRaw = part.query.kind === 'placeholder'
              ? compilePlaceholderMatcher(part.query.value)
              : compileTestIdMatcher(part.query.value);
            const keepVisible = part.query.visible === true;
            const collectFrom = (subRoots: readonly SemanticNode[], includeSelf: boolean): SemanticNode[] => {
              const collected: SemanticNode[] = [];
              const visit = (node: SemanticNode, checkSelf: boolean): void => {
                if (checkSelf && (!keepVisible || node.states?.hidden !== true)) {
                  const raw = part.query.kind === 'placeholder' ? node.attributes?.['placeholder'] : node.testId;
                  if (raw !== undefined && matchesRaw(raw)) collected.push(node);
                }
                for (const child of node.children ?? []) visit(child, true);
              };
              for (const root of subRoots) visit(root, includeSelf);
              return collected;
            };
            if (within !== undefined) {
              const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
              const seen = new Set<string>();
              const ordered: SemanticNode[] = [];
              for (const each of scopes) {
                for (const node of locatorOrder(collectFrom([each], false))) {
                  if (seen.has(node.ref.id)) continue;
                  seen.add(node.ref.id);
                  ordered.push(node);
                }
              }
              return markOf(ordered, document);
            }
            const collected = collectFrom(baseRoots, true);
            return markOf(nested ? collected : locatorOrder(collected), document);
          }
          const roots = part.query.kind === 'role' ? roleDocumentRoots(document, baseRoots) : baseRoots;
          const roleNameMatcher = part.query.kind === 'role' && part.query.name !== undefined
            ? compileWebRoleNameMatcher(part.query.name)
            : undefined;
          const rolePart = roleNameMatcher !== undefined
            ? (() => {
              const { name: _name, ...withoutName } = part.query;
              return { ...part, query: withoutName };
            })()
            : part;
          const filterRoleName = (nodes: readonly SemanticNode[]): SemanticNode[] => {
            if (roleNameMatcher === undefined) return [...nodes];
            return nodes.filter((node) => {
              const aria = read.ariaReads.get(node.ref.id);
              const raw = aria !== undefined ? (aria.rawName !== undefined ? aria.rawName : aria.name) : node.name;
              return roleNameMatcher(raw ?? '');
            });
          };
          const restoreOriginal = (nodes: readonly SemanticNode[]): SemanticNode[] => {
            const matchedRole = filterRoleName(nodes);
            const restored = part.query.kind === 'role' && roleQueried ? matchedRole.map((node) => byId.get(node.ref.id) ?? node) : matchedRole;
            return part.query.kind === 'displayValue' && displayValueQueried ? restored.filter((node) => valuedIds.has(node.ref.id)) : restored;
          };
          if (within !== undefined && read.shadowOrder.size > 0) {
            const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
            const seen = new Set<string>();
            const ordered: SemanticNode[] = [];
            for (const each of scopes) {
              const oneScope = { ...rolePart, scope: markOf([each], document) };
              const found = restoreOriginal(resolveExpression(oneScope, roots, resolveOptions(document)));
              for (const node of locatorOrder(found)) {
                if (seen.has(node.ref.id)) continue;
                seen.add(node.ref.id);
                ordered.push(node);
              }
            }
            return markOf(ordered, document);
          }
          const query = within === undefined ? rolePart : { ...rolePart, scope: within };
          const found = restoreOriginal(resolveExpression(query, roots, resolveOptions(document)));
          return markOf(nested ? found : locatorOrder(found), document);
        }
        case 'filter': {
          const source = await rewrite(part.source, scope, nested);
          if (part.has !== undefined || part.hasNot !== undefined) oneDocument(source, scope);
          // `has` and `hasNot` look inside each match, so in the document the matches are in.
          const inside = documentIn(source) ?? scope;
          const { hasText, hasNotText } = part;
          const kept = hasText === undefined && hasNotText === undefined ? source : textFilterOf(source, hasText, hasNotText);
          if (part.has === undefined && part.hasNot === undefined) return kept;
          for (const branch of [part.has, part.hasNot]) {
            if (branch !== undefined && hasFrame(branch)) {
              throw unsupported("a filter's has or hasNot locator must be in the same frame as the locator it filters");
            }
          }
          const baseRoots = documentRoots(inside, scopeRoots.get(inside) ?? []);
          const candidates = resolveExpression(kept, baseRoots, resolveOptions(inside));
          if (candidates.length === 0) return markOf([], inside);
          const roleById = new Map<string, SemanticNode>();
          if (roleQueried) {
            const indexRole = (node: SemanticNode): void => {
              roleById.set(node.ref.id, node);
              for (const child of node.children ?? []) indexRole(child);
            };
            for (const root of roleDocumentRoots(inside, baseRoots)) indexRole(root);
          }
          const candidateSelectors = new Set<string>();
          const collectDirectSelectors = (expr: LocatorExpression | undefined): void => {
            if (expr === undefined) return;
            switch (expr.kind) {
              case 'custom': {
                const node = webNode(expr);
                if (node.kind === 'selector' && node.scope === undefined && !node.selector.startsWith(MARK) && needsCandidateScope(node.selector)) {
                  candidateSelectors.add(node.selector);
                }
                break;
              }
              case 'index':
                collectDirectSelectors(expr.source);
                break;
              case 'union':
                collectDirectSelectors(expr.left);
                collectDirectSelectors(expr.right);
                break;
              case 'filter':
                collectDirectSelectors(expr.source);
                break;
              case 'query':
                if (expr.scope !== undefined) collectDirectSelectors(expr.scope);
                break;
            }
          };
          collectDirectSelectors(part.has);
          collectDirectSelectors(part.hasNot);
          const rootRegistryId = registry.lookup(read.tree.ref).registryId;
          const idByNode = new Map<string, string>();
          const registryIds: string[] = [];
          if (candidateSelectors.size > 0) {
            for (const candidate of candidates) {
              const home = candidate.ref.id === ROOT_NODE_ID ? registry.lookup(candidate.ref) : read.homes.get(candidate.ref.id);
              if (home !== undefined && home.frameId === inside) {
                idByNode.set(candidate.ref.id, home.registryId);
                registryIds.push(home.registryId);
              }
            }
          }
          const answer = registryIds.length === 0
            ? {}
            : (await page.callFunction(inside, CANDIDATE_SCOPED_QUERY, [{ value: registryIds }, { value: [...candidateSelectors] }])).value;
          const table = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, Record<string, unknown>>;
          const collectIds = (subRoots: readonly SemanticNode[], ids: ReadonlySet<string>, includeSelf: boolean): SemanticNode[] => {
            const out: SemanticNode[] = [];
            const visit = (node: SemanticNode, checkSelf: boolean): void => {
              if (checkSelf && ids.has(node.ref.id) && read.documentOf.get(node.ref.id) === inside) out.push(node);
              for (const child of node.children ?? []) visit(child, true);
            };
            for (const root of subRoots) visit(root, includeSelf);
            return out;
          };
          const evalInSubtree = async (
            expr: LocatorExpression,
            subRoot: SemanticNode,
            override?: ReadonlyMap<string, ReadonlySet<string>>,
          ): Promise<SemanticNode[]> => {
            switch (expr.kind) {
              case 'query': {
                if (expr.scope !== undefined) {
                  const scopes = await evalInSubtree(expr.scope, subRoot, override);
                  const seen = new Set<string>();
                  const ordered: SemanticNode[] = [];
                  const unscoped: LocatorExpression = { kind: 'query', query: expr.query };
                  for (const each of scopes) {
                    for (const node of await evalInSubtree(unscoped, each)) {
                      if (seen.has(node.ref.id)) continue;
                      seen.add(node.ref.id);
                      ordered.push(node);
                    }
                  }
                  return ordered;
                }
                if (expr.query.kind === 'text') {
                  const key = JSON.stringify(pagePattern(expr.query.value, expr.query.value.kind === 'string' && expr.query.value.exact, true));
                  const matchedIds = textMatches.get(key) ?? new Set<string>();
                  const keepVisible = expr.query.visible === true;
                  const out = collectIds([subRoot], matchedIds, true).filter((node) => !keepVisible || node.states?.hidden !== true);
                  return locatorOrder(out);
                }
                if (expr.query.kind === 'label' && !(expr.query.value.kind === 'string' && expr.query.value.exact)) {
                  const key = JSON.stringify(pagePattern(expr.query.value, false, false));
                  const matchedIds = labelMatches.get(key) ?? new Set<string>();
                  const keepVisible = expr.query.visible === true;
                  const out = collectIds([subRoot], matchedIds, false).filter((node) => !keepVisible || node.states?.hidden !== true);
                  return locatorOrder(out);
                }
                if (expr.query.kind === 'placeholder' || expr.query.kind === 'testId') {
                  const matchesRaw = expr.query.kind === 'placeholder'
                    ? compilePlaceholderMatcher(expr.query.value)
                    : compileTestIdMatcher(expr.query.value);
                  const keepVisible = expr.query.visible === true;
                  const out: SemanticNode[] = [];
                  const visit = (node: SemanticNode): void => {
                    if (!keepVisible || node.states?.hidden !== true) {
                      const raw = expr.query.kind === 'placeholder' ? node.attributes?.['placeholder'] : node.testId;
                      if (raw !== undefined && matchesRaw(raw)) out.push(node);
                    }
                    for (const child of node.children ?? []) visit(child);
                  };
                  for (const child of subRoot.children ?? []) visit(child);
                  return locatorOrder(out);
                }
                if (expr.query.kind === 'role') {
                  const roleSub = roleById.get(subRoot.ref.id) ?? subRoot;
                  const roleNameMatcher = expr.query.name !== undefined ? compileWebRoleNameMatcher(expr.query.name) : undefined;
                  const roleExpr = roleNameMatcher !== undefined
                    ? (() => {
                      const { name: _name, ...withoutName } = expr.query;
                      return { ...expr, query: withoutName };
                    })()
                    : expr;
                  const raw = resolveExpression(roleExpr, roleSub.children ?? [], resolveOptions(inside));
                  const matchedRole = roleNameMatcher === undefined
                    ? raw
                    : raw.filter((node) => {
                      const aria = read.ariaReads.get(node.ref.id);
                      const rawName = aria !== undefined ? (aria.rawName !== undefined ? aria.rawName : aria.name) : node.name;
                      return roleNameMatcher(rawName ?? '');
                    });
                  const restored = roleQueried ? matchedRole.map((node) => byId.get(node.ref.id) ?? node) : matchedRole;
                  return locatorOrder(restored);
                }
                const raw = resolveExpression(expr, subRoot.children ?? [], resolveOptions(inside));
                const keptNodes = expr.query.kind === 'displayValue' && displayValueQueried
                  ? raw.filter((node) => valuedIds.has(node.ref.id))
                  : raw;
                return locatorOrder(keptNodes);
              }
              case 'custom': {
                const node = webNode(expr);
                if (node.kind === 'frame') throw unsupported("a filter's has or hasNot locator must be in the same frame as the locator it filters");
                if (node.scope !== undefined) {
                  const scopes = await evalInSubtree(node.scope, subRoot, override);
                  return scopedMatches(node.selector, scopes, inside);
                }
                const precomputed = override?.get(node.selector);
                if (precomputed !== undefined) {
                  const found: SemanticNode[] = [];
                  for (const id of precomputed) {
                    const matchedNode = byId.get(id);
                    if (matchedNode !== undefined) found.push(matchedNode);
                  }
                  return found;
                }
                if (needsCandidateScope(node.selector)) {
                  return scopedMatches(node.selector, [subRoot], inside);
                }
                const ids = answers.get(node.selector);
                if (ids === undefined) return [];
                return locatorOrder(collectIds([subRoot], ids, false));
              }
              case 'index': {
                const items = await evalInSubtree(expr.source, subRoot, override);
                const pos = expr.index === 'first' ? 0 : expr.index === 'last' ? items.length - 1 : expr.index;
                const picked = items[pos];
                return picked === undefined ? [] : [picked];
              }
              case 'filter': {
                let items = await evalInSubtree(expr.source, subRoot, override);
                if (expr.hasText !== undefined) {
                  const hasIds = textMatches.get(JSON.stringify(pagePattern(expr.hasText, false, false)));
                  items = items.filter((item) => hasIds?.has(item.ref.id) === true);
                }
                if (expr.hasNotText !== undefined) {
                  const hasNotIds = textMatches.get(JSON.stringify(pagePattern(expr.hasNotText, false, false)));
                  items = items.filter((item) => hasNotIds?.has(item.ref.id) !== true);
                }
                if (expr.has === undefined && expr.hasNot === undefined) return items;
                const surviving: SemanticNode[] = [];
                for (const item of items) {
                  if (expr.has !== undefined && (await evalInSubtree(expr.has, item)).length === 0) continue;
                  if (expr.hasNot !== undefined && (await evalInSubtree(expr.hasNot, item)).length > 0) continue;
                  surviving.push(item);
                }
                return surviving;
              }
              case 'union': {
                const left = await evalInSubtree(expr.left, subRoot, override);
                const right = await evalInSubtree(expr.right, subRoot, override);
                const merged = new Map<string, SemanticNode>();
                for (const item of [...left, ...right]) merged.set(item.ref.id, item);
                return locatorOrder([...merged.values()].toSorted((a, b) => position(a) - position(b)));
              }
            }
          };
          const keptCandidates: SemanticNode[] = [];
          for (const candidate of candidates) {
            const regId = idByNode.get(candidate.ref.id);
            const per = regId === undefined ? undefined : table[regId];
            const override = new Map<string, Set<string>>();
            for (const selector of candidateSelectors) {
              const raw = per?.[selector];
              const set = new Set<string>();
              if (Array.isArray(raw)) {
                for (const item of raw) {
                  const normalized = inside === main && item === rootRegistryId ? ROOT_NODE_ID : item;
                  if (typeof normalized === 'string') set.add(normalized);
                }
              }
              override.set(selector, set);
            }
            if (part.has !== undefined && (await evalInSubtree(part.has, candidate, override)).length === 0) continue;
            if (part.hasNot !== undefined && (await evalInSubtree(part.hasNot, candidate, override)).length > 0) continue;
            keptCandidates.push(candidate);
          }
          return markOf(keptCandidates, inside);
        }
        case 'index': {
          const source = await rewrite(part.source, scope, nested);
          // Under a `has`, a position picks within each candidate, which the resolver does; elsewhere `source` is already in locator/scope order.
          if (nested || read.shadowOrder.size === 0) return { ...part, source };
          const document = documentIn(source) ?? scope;
          const roots = documentRoots(document, scopeRoots.get(document) ?? []);
          return markOf(resolveExpression({ ...part, source }, roots, resolveOptions(document)), document);
        }
        case 'union': {
          const left = await rewrite(part.left, scope, nested);
          const right = await rewrite(part.right, scope, nested);
          if (nested || read.shadowOrder.size === 0) return { ...part, left, right };
          const document = documentIn(left) ?? documentIn(right) ?? scope;
          const roots = documentRoots(document, scopeRoots.get(document) ?? []);
          return markOf(resolveExpression({ ...part, left, right }, roots, resolveOptions(document)), document);
        }
      }
    };
    let resolved: LocatorExpression;
    const hasFilter = allParts(expression).some((part) => part.kind === 'filter' && (part.has !== undefined || part.hasNot !== undefined));
    const hasWebRawQuery = allParts(expression).some((part) =>
      part.kind === 'query' && (part.query.kind === 'placeholder' || part.query.kind === 'testId' || (part.query.kind === 'role' && part.query.name !== undefined)),
    );
    const rewrote = narrowPlan === undefined && (framed || scopedSelector || roleQueried || displayValueQueried || hasWebRawQuery || read.shadowOrder.size > 0 || patterns.size > 0 || labelPatterns.size > 0 || hasFilter);
    try {
      resolved = narrowPlan !== undefined ? selectorNode(narrowPlan.selector) : rewrote ? await rewrite(expression, main) : expression;
    } catch (cause) {
      // A frame chain reads only each depth's selector, so a broken inner selector would hide behind a frame that is not there yet.
      if (steps !== undefined && cause instanceof EngineError && (cause.code === 'FRAME_NOT_FOUND' || cause.code === 'FRAME_AMBIGUOUS')) await validateSelectors(page, settings, registry, steps);
      throw cause;
    }
    const rawMatched = resolveExpression(resolved, [read.tree], resolveOptions(documentIn(resolved) ?? main));
    const matched = rewrote || narrowPlan !== undefined ? rawMatched : locatorOrder(rawMatched);
    // A node-cap truncation cannot recover by retrying; fail fast with the limit instead of timing out after 30 s.
    if (read.truncatedByLimit) {
      throw new EngineError('ENGINE_FAILURE', `the locator collected more than ${MAX_LOCATE_NODES} candidate elements; narrow the query to at most ${MAX_LOCATE_NODES} candidates`, { retryable: false });
    }
    // A read cut short by a frame changing under the read can recover on retry.
    if (read.truncated) {
      throw stale(`the page was read only in part (a frame changed under the read), so its matches may not be all of them`);
    }
    // The reader's ids are stable per element until we mint fresh located refs below.
    if (probe !== undefined && !matched.some((node) => node.ref.id === probe.id)) return { nodes: [] };
    if (options.store === false) {
      return { nodes: [], homes: matched.map((node) => (node.ref.id === ROOT_NODE_ID ? registry.lookup(node.ref) : read.homes.get(node.ref.id))) };
    }
    // Each match gets an id of its own, apart from the ids the reader stamped: an observation that reads the same
    // element later lists it under its stamp, and a ref one locate returned never names a node another read lists.
    const unique = matched.length === 1 ? { expression: requested, settings } : undefined;
    const nodes = matched.map((node) => {
      const { children: _children, ...rest } = node;
      if (node.ref.id === ROOT_NODE_ID) return rest;
      const home = read.homes.get(node.ref.id);
      if (home === undefined) return rest;
      const id = `n${registry.reserveIds(1)}`;
      registry.storeLocated(id, unique === undefined ? home : { ...home, unique });
      return { ...rest, ref: { ...node.ref, id } };
    });
    if (filtered) return { nodes };
    const screen: EngineSnapshot = { location: read.location, root: read.tree, viewport: read.main.viewport };
    return { nodes, screen };
  });
}

/** Checks the inner selectors of a frame chain against the main document, so a broken one fails as `INVALID_LOCATOR` rather than as a missing frame. */
async function validateSelectors(page: CdpPage, settings: ReadSettings, registry: CdpRefRegistry, steps: readonly WalkStep[]): Promise<void> {
  const unvalidated = [...new Set(steps.slice(1).flatMap((step) => step.selectors))];
  if (unvalidated.length === 0) return;
  const check = await readDocument(page, page.mainFrame, { ...settings }, {
    mode: { kind: 'all', maxNodes: 1, idSeed: registry.reserveIds(1), filter: { kind: 'role', role: '' } },
    selectors: unvalidated,
  });
  const invalid = Object.entries(check.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a selector the page can read: ${invalid[1]}`);
}
