/**
 * Declarative values read from JavaScript source without running it:
 * literals, and arrays and objects of them, as a config file writes them.
 * Anything else, such as `process.env.X`, a call, or an imported value, is
 * `OPAQUE`. Config and middleware are read this way, since running project
 * code to analyze it is not safe.
 *
 * A value that depends on a test, such as `process.env.X ? a : b` or an
 * `if` that returns early, is read as either: one value when both are the
 * same, the items of both for two arrays, field by field for two objects,
 * and each of a few strings, or past `MAX_STRINGS` the text they all start
 * with. Each consumer reads an array as a list whose every item may apply,
 * such as rewrites.
 */

import path from 'node:path';
import type { ArrayExpressionElement, ArrowFunctionExpression, Directive, ExportDefaultDeclarationKind, Expression, Function as FunctionNode, ObjectPropertyKind, Program, Statement, TemplateLiteral } from 'oxc-parser';
import { oxcParser } from '../../config/typescript.ts';
import { visit } from './visit.ts';

/** A value the source does not settle without running it. */
export const OPAQUE = Symbol('opaque');

/** A string of which only the start is known, as `/docs/${version}` is. */
export class InertPrefix {
  constructor(readonly text: string) {}
}

/** A string that is one of `values`, two or more, as `flag ? '/blue' : '/red'` is. */
class InertStrings {
  constructor(readonly values: readonly string[]) {}
}

/** A value read from source. */
export type Inert = string | number | boolean | null | typeof OPAQUE | InertPrefix | InertStrings | readonly Inert[] | InertObject;

/** An object read from source. */
type InertObject = { readonly [key: string]: Inert };

/** The `const` declarations of the function bodies around an expression, by name. */
type Scope = ReadonlyMap<string, Expression>;

/** What a function body returns: each value a `return` may give, and whether it may end without one. */
type Returns = {
  readonly values: readonly Inert[];
  readonly falls: boolean;
};

/** How many constants evaluation follows, one naming the next, before it gives up, against cycles. */
const MAX_DEPTH = 32;

/** How many strings a value may be one of before only the text they all start with counts. */
const MAX_STRINGS = 16;

/** The scope outside every function. */
const MODULE_SCOPE: Scope = new Map();

/** The text `a` and `b` both start with. */
function commonStart(a: string, b: string): string {
  let length = 0;

  while (length < a.length && a[length] === b[length]) {
    length += 1;
  }

  return a.slice(0, length);
}

/** The strings `value` may be, when it is a string or one of a few. */
export function stringOptions(value: Inert | undefined): readonly string[] | undefined {
  return typeof value === 'string' ? [value] : value instanceof InertStrings ? value.values : undefined;
}

/** A string that is one of `values`, one at least: past `MAX_STRINGS`, the text they all start with. */
function oneOf(values: readonly string[]): Inert {
  const unique = [...new Set(values)];
  const [first = '', ...rest] = unique;

  if (rest.length === 0) {
    return first;
  }

  return unique.length > MAX_STRINGS ? new InertPrefix(rest.reduce(commonStart, first)) : new InertStrings(unique);
}

/** The text every string `value` may be starts with, when it is a string, one of a few, or the start of one. */
function startText(value: Inert): string | undefined {
  const options = stringOptions(value);
  const [first, ...rest] = options ?? [];
  return value instanceof InertPrefix ? value.text : first === undefined ? undefined : rest.reduce(commonStart, first);
}

/** The value of something that is either `a` or `b`. */
function either(a: Inert, b: Inert): Inert {
  if (a === b) {
    return a;
  }

  if (a === OPAQUE || b === OPAQUE) {
    return OPAQUE;
  }

  if (isInertArray(a) && isInertArray(b)) {
    return [...a, ...b];
  }

  const left = stringOptions(a);
  const right = stringOptions(b);

  if (left !== undefined && right !== undefined) {
    return oneOf([...left, ...right]);
  }

  const leftStart = startText(a);
  const rightStart = startText(b);

  if (leftStart !== undefined && rightStart !== undefined) {
    return new InertPrefix(commonStart(leftStart, rightStart));
  }

  if (isInertObject(a) && isInertObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return Object.fromEntries([...keys].map((key) => [key, Object.hasOwn(a, key) && Object.hasOwn(b, key) ? either(a[key] ?? OPAQUE, b[key] ?? OPAQUE) : OPAQUE]));
  }

  return OPAQUE;
}

/** Whether `value` is an object read from source, not an array. */
export function isInertObject(value: Inert | undefined): value is InertObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof InertPrefix) && !(value instanceof InertStrings);
}

/** Whether `value` is an array read from source. */
export function isInertArray(value: Inert | undefined): value is readonly Inert[] {
  return Array.isArray(value);
}

/** The program of the script `file` holding `source`, or undefined when it does not parse. */
export function parseScript(file: string, source: string): Program | undefined {
  const extension = path.extname(file);
  const lang = extension === '.tsx' ? 'tsx' : extension.endsWith('ts') ? 'ts' : 'jsx';
  const parsed = oxcParser().parseSync(file, source, { lang });
  return parsed.errors.some((error) => error.severity === 'Error') ? undefined : parsed.program;
}

/**
 * The values of one module's source. A top-level `const` is read only where
 * the module names it once besides its declaration. An assignment through
 * a static property makes that field opaque. An unmatched use such as
 * `plugin(config)` or a shadowing parameter makes the whole value opaque.
 */
export class InertModule {
  private readonly constants = new Map<string, Expression | null>();
  private readonly writes = new Map<string, Set<string>>();
  private readonly mentions = new Map<string, Set<number>>();

  constructor(
    private readonly program: Program,
    private readonly bindings: {
      readonly substitutions?: ReadonlyMap<Expression, Expression>;
      readonly equivalentUses?: ReadonlySet<number>;
      readonly imports?: ReadonlyMap<string, string>;
    } = {},
  ) {
    for (const statement of program.body) {
      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

      if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
        for (const declarator of declaration.declarations) {
          if (declarator.id.type === 'Identifier') {
            this.constants.set(declarator.id.name, declarator.init);
          }
        }
      }
    }

    // A property name (`x.config`, `{ config: 1 }`) names no binding. The
    // visitor enters a member or property before its name, so the name is
    // known as one when it is entered. A shorthand property (`{ config }`)
    // names one, at one place the visitor enters as both key and value.
    const names = new Set(bindings.equivalentUses);

    visit(program, {
      AssignmentExpression: ({ left }) => {
        if (left.type !== 'MemberExpression') {
          return;
        }

        let member = left;

        while (member.object.type === 'MemberExpression') {
          member = member.object;
        }

        if (!member.computed && member.object.type === 'Identifier' && member.property.name !== '__proto__') {
          const { name, start } = member.object;
          const fields = this.writes.get(name) ?? new Set<string>();
          fields.add(member.property.name);
          this.writes.set(name, fields);
          names.add(start);
        }
      },
      MemberExpression: (node) => {
        if (!node.computed) {
          names.add(node.property.start);
        }
      },
      Property: (node) => {
        if (!node.computed && !node.shorthand) {
          names.add(node.key.start);
        }
      },
      Identifier: (node) => {
        if (!names.has(node.start)) {
          const places = this.mentions.get(node.name) ?? new Set<number>();
          places.add(node.start);
          this.mentions.set(node.name, places);
        }
      },
    });
  }

  /**
   * The module's default export (`export default`, `module.exports =`, or
   * `export { x as default }`), undefined without one. A function is read
   * as what it returns, as Next.js calls a config function.
   */
  defaultExport(): Inert | undefined {
    for (const statement of this.program.body) {
      if (statement.type === 'ExportDefaultDeclaration') {
        return this.exported(statement.declaration);
      }

      if (statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression') {
        const { left, right } = statement.expression;

        if (left.type === 'MemberExpression' && !left.computed && left.object.type === 'Identifier' && left.object.name === 'module' && left.property.name === 'exports') {
          // Another mention of `module` or `exports` may add to what it exports.
          return this.mentioned('module') === 1 && this.mentioned('exports') === 0 ? this.value(right, 0, MODULE_SCOPE) : OPAQUE;
        }
      }

      if (statement.type === 'ExportNamedDeclaration') {
        const specifier = statement.specifiers.find((candidate) => candidate.exported.type === 'Identifier' && candidate.exported.name === 'default');

        if (specifier !== undefined) {
          return statement.source === null && specifier.local.type === 'Identifier' ? this.constant(specifier.local.name, 0, MODULE_SCOPE) : OPAQUE;
        }
      }
    }

    return undefined;
  }

  /** The value of the export `name` declared as `export const`, such as middleware's `config`; undefined without one. */
  namedExport(name: string): Inert | undefined {
    for (const statement of this.program.body) {
      if (statement.type === 'ExportNamedDeclaration' && statement.declaration?.type === 'VariableDeclaration' && statement.declaration.declarations.some((declarator) => declarator.id.type === 'Identifier' && declarator.id.name === name)) {
        return this.mentioned(name) > 1 ? OPAQUE : this.constant(name, 0, MODULE_SCOPE);
      }
    }

    return undefined;
  }

  /** The value of `node`, an expression of the module, where only the module's constants are known. */
  expression(node: Expression): Inert {
    return this.value(node, 0, MODULE_SCOPE);
  }

  /** How many places of the module name `name`. */
  private mentioned(name: string): number {
    return this.mentions.get(name)?.size ?? 0;
  }

  /**
   * The value of the constant `name` where the module names it, a local
   * one of `scope` first: unknown when the module names it anywhere else
   * too, so a local of the same name elsewhere makes both unknown.
   */
  private constant(name: string, depth: number, scope: Scope): Inert {
    const local = scope.get(name);
    const init = local ?? this.constants.get(name);

    if (init === undefined || init === null || depth > MAX_DEPTH || this.mentioned(name) > 2) {
      return OPAQUE;
    }

    const value = this.value(init, depth + 1, local === undefined ? MODULE_SCOPE : scope);
    const fields = this.writes.get(name);

    if (fields === undefined) {
      return value;
    }

    return isInertObject(value) ? { ...value, ...Object.fromEntries([...fields].map((key) => [key, OPAQUE])) } : OPAQUE;
  }

  /** The value an `export default` declaration exports. */
  private exported(node: ExportDefaultDeclarationKind): Inert {
    if (node.type === 'FunctionDeclaration') {
      return this.returned(node, 0, MODULE_SCOPE);
    }

    return node.type === 'ClassDeclaration' || node.type === 'TSInterfaceDeclaration' ? OPAQUE : this.value(node, 0, MODULE_SCOPE);
  }

  /**
   * The value a function returns, whatever it is called with: its
   * parameters are no constants, so what reads them is unknown. Its body
   * may declare constants and return early from an `if`.
   */
  private returned(node: FunctionNode | ArrowFunctionExpression, depth: number, scope: Scope): Inert {
    const { body } = node;

    if (node.generator || body === null) {
      return OPAQUE;
    }

    if (body.type !== 'BlockStatement') {
      return this.value(body, depth, scope);
    }

    const returns = this.returns(body.body, depth, scope);
    const [first, ...rest] = returns === undefined || returns.falls ? [] : returns.values;

    return first === undefined ? OPAQUE : rest.reduce(either, first);
  }

  /** What `statements` return, or undefined when they do anything else than declare constants, test, and return. */
  private returns(statements: readonly (Directive | Statement)[], depth: number, scope: Scope): Returns | undefined {
    const locals = new Map(scope);
    const values: Inert[] = [];

    for (const statement of statements) {
      if (statement.type === 'EmptyStatement') {
        continue;
      }

      if (statement.type === 'VariableDeclaration') {
        if (statement.kind !== 'const') {
          return undefined;
        }

        for (const { id, init } of statement.declarations) {
          if (id.type !== 'Identifier' || init === null) {
            return undefined;
          }

          locals.set(id.name, init);
        }

        continue;
      }

      if (statement.type === 'ReturnStatement') {
        return { values: [...values, statement.argument === null ? OPAQUE : this.value(statement.argument, depth, locals)], falls: false };
      }

      const branches = statement.type === 'IfStatement' ? [statement.consequent, statement.alternate] : statement.type === 'BlockStatement' ? [statement] : undefined;

      if (branches === undefined) {
        return undefined;
      }

      let falls = false;

      for (const branch of branches) {
        const returns = branch === null ? { values: [], falls: true } : this.returns(branch.type === 'BlockStatement' ? branch.body : [branch], depth, locals);

        if (returns === undefined) {
          return undefined;
        }

        values.push(...returns.values);
        falls ||= returns.falls;
      }

      if (!falls) {
        return { values, falls: false };
      }
    }

    return { values, falls: true };
  }

  /** The value of `node`. */
  private value(node: Expression, depth: number, scope: Scope): Inert {
    node = this.bindings.substitutions?.get(node) ?? node;

    switch (node.type) {
      case 'Literal':
        return typeof node.value === 'string' || typeof node.value === 'number' || typeof node.value === 'boolean' || node.value === null ? node.value : OPAQUE;
      case 'TemplateLiteral':
        return this.template(node, depth, scope);
      case 'BinaryExpression':
        return node.operator === '+' ? this.joined(this.value(node.left, depth, scope), this.value(node.right, depth, scope)) : OPAQUE;
      case 'ConditionalExpression':
        return either(this.value(node.consequent, depth, scope), this.value(node.alternate, depth, scope));
      case 'Identifier':
        return this.bindings.imports?.get(node.name) ?? this.constant(node.name, depth, scope);
      case 'ArrayExpression':
        return this.array(node.elements, depth, scope);
      case 'ObjectExpression':
        return this.object(node.properties, depth, scope);
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        return this.returned(node, depth, scope);
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
        return this.value(node.expression, depth, scope);
      default:
        return OPAQUE;
    }
  }

  /** The string a template literal builds, or the start of it before the first part this cannot read. */
  private template(node: TemplateLiteral, depth: number, scope: Scope): Inert {
    let text: Inert = node.quasis[0]?.value.cooked ?? OPAQUE;

    for (const [index, expression] of node.expressions.entries()) {
      text = this.joined(this.joined(text, this.value(expression, depth, scope)), node.quasis[index + 1]?.value.cooked ?? OPAQUE);
    }

    return text;
  }

  /** The value of `left + right` when `left` is a string, one of a few, or the start of one: `+` turns `right` into a string. */
  private joined(left: Inert, right: Inert): Inert {
    if (left instanceof InertPrefix) {
      return left;
    }

    const starts = stringOptions(left);

    if (starts === undefined) {
      return OPAQUE;
    }

    const ends = typeof right === 'number' || typeof right === 'boolean' || right === null ? [String(right)] : stringOptions(right);

    if (ends !== undefined && starts.length * ends.length <= MAX_STRINGS) {
      return oneOf(starts.flatMap((start) => ends.map((end) => `${start}${end}`)));
    }

    const joinedStarts = starts.map((start) => `${start}${startText(right) ?? ''}`);
    return new InertPrefix(joinedStarts.reduce(commonStart));
  }

  /** The array `elements` build, or `OPAQUE` with a hole or a spread of what is not an array. */
  private array(elements: readonly ArrayExpressionElement[], depth: number, scope: Scope): Inert {
    const items: Inert[] = [];

    for (const element of elements) {
      if (element === null) {
        return OPAQUE;
      }

      if (element.type !== 'SpreadElement') {
        items.push(this.value(element, depth, scope));
        continue;
      }

      const spread = this.value(element.argument, depth, scope);

      if (!isInertArray(spread)) {
        return OPAQUE;
      }

      items.push(...spread);
    }

    return items;
  }

  /** The object `properties` build, or `OPAQUE` with a spread of what is not an object, a computed key, or an accessor. A method stands for what it returns. */
  private object(properties: readonly ObjectPropertyKind[], depth: number, scope: Scope): Inert {
    const result: Record<string, Inert> = {};

    for (const property of properties) {
      if (property.type === 'SpreadElement') {
        const spread = this.value(property.argument, depth, scope);

        if (!isInertObject(spread)) {
          return OPAQUE;
        }

        Object.assign(result, spread);
        continue;
      }

      if (property.computed || property.kind !== 'init') {
        return OPAQUE;
      }

      const key = property.key.type === 'Identifier' ? property.key.name : property.key.type === 'Literal' ? String(property.key.value) : undefined;

      if (key === undefined) {
        return OPAQUE;
      }

      result[key] = this.value(property.value, depth, scope);
    }

    return result;
  }
}
