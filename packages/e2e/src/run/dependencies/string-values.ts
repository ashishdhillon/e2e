/**
 * The strings an expression may evaluate to, read from source without
 * running it: a string literal, a template literal or `+` whose parts each
 * take one of a few values, and either branch of a conditional, whatever
 * its test. A name takes the values its caller gives it. Anything else,
 * such as a call or a parameter, may be any string.
 */

import type { BindingPattern, Expression, Node, ParamPattern, Program } from 'oxc-parser';
import { visit } from './visit.ts';

/** The most strings an expression is read as before it counts as any string: each template part multiplies them. */
const MAX_VALUES = 64;

/**
 * Every string `node` may evaluate to, or undefined when it may be any
 * string. `lookup` gives the values of a name, undefined for any string.
 */
export function stringValues(node: Expression, lookup: (name: string) => readonly string[] | undefined): readonly string[] | undefined {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node.value] : undefined;
    case 'Identifier':
      return lookup(node.name);
    case 'TemplateLiteral': {
      let values: readonly string[] = [node.quasis[0]?.value.cooked ?? ''];

      for (const [index, expression] of node.expressions.entries()) {
        const parts = stringValues(expression, lookup);
        const cooked = node.quasis[index + 1]?.value.cooked;

        if (parts === undefined || cooked === undefined || cooked === null || values.length * parts.length > MAX_VALUES) {
          return undefined;
        }

        const prefixes = values;
        values = prefixes.flatMap((value) => parts.map((part) => `${value}${part}${cooked}`));
      }

      return values;
    }
    case 'BinaryExpression': {
      // `+` joins strings only when both sides are strings: a number or an
      // object on either side converts by other rules.
      const left = node.operator === '+' ? stringValues(node.left, lookup) : undefined;
      const right = left === undefined ? undefined : stringValues(node.right, lookup);

      if (left === undefined || right === undefined || left.length * right.length > MAX_VALUES) {
        return undefined;
      }

      return left.flatMap((value) => right.map((part) => `${value}${part}`));
    }
    case 'ConditionalExpression': {
      const consequent = stringValues(node.consequent, lookup);
      const alternate = consequent === undefined ? undefined : stringValues(node.alternate, lookup);
      const values = alternate === undefined || consequent === undefined ? undefined : [...new Set([...consequent, ...alternate])];
      return values === undefined || values.length > MAX_VALUES ? undefined : values;
    }
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'TSTypeAssertion':
      return stringValues(node.expression, lookup);
    default:
      return undefined;
  }
}

/** The lookup `stringValues` takes for the names `constants` holds, one string each, and any string for every other name. */
export function constantLookup(constants: ReadonlyMap<string, string>): (name: string) => readonly string[] | undefined {
  return (name) => {
    const value = constants.get(name);
    return value === undefined ? undefined : [value];
  };
}

/** The names a binding pattern declares. */
function bindingNames(pattern: BindingPattern): string[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return bindingNames(pattern.left);
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) => bindingNames(property.type === 'RestElement' ? property.argument : property.value));
    case 'ArrayPattern':
      return pattern.elements.flatMap((element) => (element === null ? [] : bindingNames(element.type === 'RestElement' ? element.argument : element)));
  }
}

/**
 * How many times `program` binds each name, anywhere: a variable, a
 * parameter, a function or class name, a catch parameter, an import, an
 * enum or a member of one, and each name of a namespace, as
 * `namespace A.B` binds `B` inside `A`. Property keys, methods, class
 * fields, and labels bind none. Undefined for a module with a `with`
 * statement or a direct `eval()`, either of which may bind any name at
 * runtime.
 */
export function bindingCounts(program: Program): ReadonlyMap<string, number> | undefined {
  const bindings = new Map<string, number>();

  const bind = (names: readonly string[]): void => {
    for (const name of names) {
      bindings.set(name, (bindings.get(name) ?? 0) + 1);
    }
  };

  const bindFunction = ({ id, params }: { readonly id: { readonly name: string } | null; readonly params: readonly ParamPattern[] }): void => {
    bind(id === null ? [] : [id.name]);
    bind(params.flatMap((param) => bindingNames(param.type === 'TSParameterProperty' ? param.parameter : param.type === 'RestElement' ? param.argument : param)));
  };

  const bindClass = ({ id }: { readonly id: { readonly name: string } | null }): void => {
    bind(id === null ? [] : [id.name]);
  };

  let dynamicScope = false;

  visit(program, {
    VariableDeclarator({ id }) {
      bind(bindingNames(id));
    },
    FunctionDeclaration: bindFunction,
    FunctionExpression: bindFunction,
    TSDeclareFunction: bindFunction,
    TSEmptyBodyFunctionExpression: bindFunction,
    ArrowFunctionExpression: bindFunction,
    ClassDeclaration: bindClass,
    ClassExpression: bindClass,
    CatchClause({ param }) {
      bind(param === null ? [] : bindingNames(param));
    },
    ImportSpecifier({ local }) {
      bind([local.name]);
    },
    ImportDefaultSpecifier({ local }) {
      bind([local.name]);
    },
    ImportNamespaceSpecifier({ local }) {
      bind([local.name]);
    },
    TSImportEqualsDeclaration({ id }) {
      bind([id.name]);
    },
    TSEnumDeclaration({ id }) {
      bind([id.name]);
    },
    // An enum's initializers read its members by name.
    TSEnumMember({ id }) {
      bind(id.type === 'Identifier' ? [id.name] : id.type === 'Literal' ? [id.value] : []);
    },
    TSModuleDeclaration({ id }) {
      let name: Node = id;

      while (name.type === 'TSQualifiedName') {
        bind([name.right.name]);
        name = name.left;
      }

      bind(name.type === 'Identifier' ? [name.name] : []);
    },
    WithStatement() {
      dynamicScope = true;
    },
    CallExpression({ callee }) {
      if (callee.type === 'Identifier' && callee.name === 'eval') {
        dynamicScope = true;
      }
    },
  });

  return dynamicScope ? undefined : bindings;
}

/**
 * The string each top-level `const` of `program` holds when it starts as a
 * string or as an earlier such `const`, as `const path = '/api'` does, by
 * name. A name the module binds again anywhere, such as a parameter or a
 * local variable, is left out, since a reference to it may read the other
 * binding: telling which one it reads would take the module's scopes. So
 * is every name in a module `bindingCounts` cannot count.
 */
export function stringConstants(program: Program): ReadonlyMap<string, string> {
  const constants = new Map<string, string>();

  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

    // A `declare const` emits no code, so its name reads a global instead.
    if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const' || declaration.declare === true) {
      continue;
    }

    for (const { id, init } of declaration.declarations) {
      const values = id.type === 'Identifier' && init !== null ? stringValues(init, constantLookup(constants)) : undefined;

      if (id.type === 'Identifier' && values?.length === 1 && values[0] !== undefined) {
        constants.set(id.name, values[0]);
      }
    }
  }

  if (constants.size === 0) {
    return constants;
  }

  const bindings = bindingCounts(program);
  return new Map([...constants].filter(([name]) => bindings?.get(name) === 1));
}
