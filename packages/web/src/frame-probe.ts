import { TestError, type LocatorExpression } from '@e2e-dev/core/engine';

/** A probe returns all matches if they include the observed target, otherwise none. */
export function frameProbe(expression: LocatorExpression) {
  if (expression.kind !== 'custom' || expression.type !== 'observedTarget') return undefined;
  const { value, source } = expression;
  if (
    !Array.isArray(value) || value.length < 2 || !value.every((part) => typeof part === 'string' && part !== '') ||
    expression.scope !== undefined || source === undefined || !probeQuery(source)
  ) {
    throw new TestError('INVALID_LOCATOR', 'an observed target needs a node id, a frame path and a semantic query');
  }
  const path = value.slice(1);
  // Observation selectors are unique only in the light DOM.
  return { id: value[0]!, path, selectors: path.map((selector) => `css:light=${selector}`), source };
}

/** Every branch must stay in the observed document, including filter predicates. */
function probeQuery(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'query': return expression.scope === undefined || probeQuery(expression.scope);
    case 'index': return probeQuery(expression.source);
    case 'union': return probeQuery(expression.left) && probeQuery(expression.right);
    case 'filter':
      return probeQuery(expression.source) &&
        (expression.has === undefined || probeQuery(expression.has)) &&
        (expression.hasNot === undefined || probeQuery(expression.hasNot));
    default: return false;
  }
}
