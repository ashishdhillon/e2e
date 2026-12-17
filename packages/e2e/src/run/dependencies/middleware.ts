import type { ArrowFunctionExpression, Expression, Function as FunctionNode, Program } from 'oxc-parser';
import type { ModuleGraph } from './graph.ts';
import { InertModule, parseScript } from './inert.ts';
import { bindingCounts, stringValues } from './string-values.ts';
import { visit } from './visit.ts';

type Handler = ArrowFunctionExpression | FunctionNode;
type Scope = {
  readonly handler: Handler;
  readonly locals: Map<string, Expression>;
  readonly returns: Expression[];
  readonly fields: Map<string, string>;
  readonly parameter: string | undefined;
  readonly escaped: Set<string>;
  readonly declarations: ReadonlySet<number>;
  readonly bindings: ReadonlyMap<string, number> | undefined;
};

/** Read a pure pathname predicate over a static list, without running the imported helper. */
function pathGuard(program: Program, name: string): ((pathname: string) => boolean) | undefined {
  const bindings = new Map<string, Expression>();
  let predicate: ArrowFunctionExpression | undefined;

  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      for (const { id, init } of declaration.declarations) {
        if (id.type === 'Identifier' && init !== null) {
          bindings.set(id.name, init);

          if (id.name === name && statement.type === 'ExportNamedDeclaration' && init.type === 'ArrowFunctionExpression') {
            predicate = init;
          }
        }
      }
    }
  }

  const param = predicate?.params[0];
  const body = predicate?.body;

  if (param?.type !== 'Identifier' || body === undefined || body.type === 'BlockStatement' || predicate?.async === true) {
    return undefined;
  }

  const counts = bindingCounts(program);
  const refs = new Map<string, number>();
  const written = new Set<string>();
  const reads = new Set<number>();

  visit(program, {
    VariableDeclarator({ id }) {
      reads.add(id.start);
    },
    TSTypeQuery({ exprName }) {
      reads.add(exprName.start);
    },
    MemberExpression({ object }) {
      reads.add(object.start);
    },
    CallExpression({ callee, arguments: [arg] }) {
      if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'Object' && ['keys', 'hasOwn'].includes(callee.property.name) && arg !== undefined) {
        reads.add(arg.start);
      }
    },
    UpdateExpression({ argument }) {
      if (argument.type === 'MemberExpression' && argument.object.type === 'Identifier') {
        written.add(argument.object.name);
      }
    },
    Identifier(node) {
      if (!reads.has(node.start)) {
        written.add(node.name);
      }

      refs.set(node.name, (refs.get(node.name) ?? 0) + 1);
    },
    AssignmentExpression({ left }) {
      if (left.type === 'MemberExpression' && left.object.type === 'Identifier') {
        written.add(left.object.name);
      }
    },
    UnaryExpression({ operator, argument }) {
      if (operator === 'delete' && argument.type === 'MemberExpression' && argument.object.type === 'Identifier') {
        written.add(argument.object.name);
      }
    },
  });

  function list(expr: Expression, depth: number): readonly string[] | undefined {
    if (depth > 12) {
      return undefined;
    }

    if (expr.type === 'Identifier') {
      const init = bindings.get(expr.name);
      return init === undefined || refs.get(expr.name) !== 2 || counts?.get(expr.name) !== 1 ? undefined : list(init, depth + 1);
    }

    if (expr.type === 'ArrayExpression') {
      const values: string[] = [];

      for (const part of expr.elements) {
        const items = part?.type === 'SpreadElement' ? list(part.argument, depth + 1) : part?.type === 'Literal' && typeof part.value === 'string' ? [part.value] : undefined;

        if (items === undefined || values.length + items.length > 256) {
          return undefined;
        }

        values.push(...items);
      }

      return values;
    }

    if (expr.type !== 'CallExpression' || expr.callee.type !== 'MemberExpression' || expr.callee.computed) {
      return undefined;
    }

    const { object, property } = expr.callee;
    const [arg] = expr.arguments;

    if (property.name === 'keys' && object.type === 'Identifier' && object.name === 'Object' && counts !== undefined && !counts.has('Object') && arg?.type === 'Identifier' && counts.get(arg.name) === 1 && !written.has(arg.name)) {
      let value = bindings.get(arg.name);

      while (value?.type === 'TSAsExpression' || value?.type === 'TSSatisfiesExpression') {
        value = value.expression;
      }

      if (value?.type === 'ObjectExpression') {
        const keys = value.properties.map((item) => item.type !== 'Property' || item.computed ? undefined : item.key.type === 'Identifier' ? item.key.name : item.key.type === 'Literal' ? String(item.key.value) : undefined);
        return keys.every((key) => key !== undefined) ? keys : undefined;
      }
    }

    if (property.name === 'map' && arg?.type === 'ArrowFunctionExpression' && !arg.async && arg.params[0]?.type === 'Identifier' && arg.body.type !== 'BlockStatement') {
      const key = arg.params[0].name;
      const items = list(object, depth + 1);
      const values: string[] = [];

      if (items !== undefined) {
        for (const item of items) {
          const mapped = stringValues(arg.body, (id) => id === key ? [item] : undefined);

          if (mapped === undefined || values.length + mapped.length > 256) {
            return undefined;
          }

          values.push(...mapped);
        }

        return values;
      }
    }

    return undefined;
  }

  if (body.type !== 'CallExpression' || body.callee.type !== 'MemberExpression' || body.callee.computed || body.callee.property.name !== 'some') {
    return undefined;
  }

  const values = list(body.callee.object, 0);
  const [callback] = body.arguments;

  if (values === undefined || callback?.type !== 'ArrowFunctionExpression' || callback.async || callback.params[0]?.type !== 'Identifier' || callback.body.type === 'BlockStatement') {
    return undefined;
  }

  const test = callback.body;
  const item = callback.params[0].name;
  const pathName = param.name;

  if (item === pathName || callback.params.length !== 1) {
    return undefined;
  }

  function mayMatch(expr: Expression, pathname: string, value: string): boolean {
    if (expr.type === 'LogicalExpression' && expr.operator === '||') {
      return mayMatch(expr.left, pathname, value) || mayMatch(expr.right, pathname, value);
    }

    const lookup = (id: string): string[] | undefined => id === item ? [value] : undefined;

    if (expr.type === 'BinaryExpression' && expr.operator === '===' && expr.left.type === 'Identifier' && expr.left.name === pathName) {
      return stringValues(expr.right, lookup)?.includes(pathname) ?? true;
    }

    if (expr.type === 'CallExpression' && expr.callee.type === 'MemberExpression' && !expr.callee.computed && expr.callee.property.name === 'startsWith' && expr.callee.object.type === 'Identifier' && expr.callee.object.name === pathName && expr.arguments.length === 1) {
      const [prefix] = expr.arguments;
      return prefix === undefined || prefix.type === 'SpreadElement' || (stringValues(prefix, lookup)?.some((text) => pathname.startsWith(text)) ?? true);
    }

    return true;
  }

  return (pathname) => values.some((value) => mayMatch(test, pathname, value));
}

/** Follow named imports only when the graph and the exported string are both unambiguous. */
export function middlewareImports(graph: ModuleGraph, file: string, program: Program) {
  const guards = new Map<string, (pathname: string) => boolean>();
  const counts = bindingCounts(program);
  const strings = new Map<string, string>();

  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') {
      continue;
    }

    const files = graph.resolve(statement.source.value, file);

    if (files === 'unknown' || files.length !== 1 || files[0] === undefined || !/\.[cm]?[jt]sx?$/u.test(files[0])) {
      continue;
    }

    const source = parseScript(files[0], graph.text(files[0]));

    if (source === undefined) {
      continue;
    }

    const module = new InertModule(source);

    for (const item of statement.specifiers) {
      if (item.type === 'ImportSpecifier' && item.importKind !== 'type' && counts?.get(item.local.name) === 1) {
        const name = item.imported.type === 'Identifier' ? item.imported.name : item.imported.value;
        const value = module.namedExport(name);
        const guard = pathGuard(source, name);

        if (guard !== undefined) {
          guards.set(item.local.name, guard);
        }

        if (typeof value === 'string') {
          strings.set(item.local.name, value);
        }
      }
    }
  }

  return { strings, guards };
}

/**
 * Check every returned response, following local functions and immutable
 * aliases. A package used for logging or to compute a header cannot by
 * itself supply the returned response. A delegated handler still can.
 */
export function responseFlow(program: Program): { local: boolean; fields: ReadonlyMap<number, string> } {
  const functions = new Map<string, Handler>();
  const scopes = new Map<Handler, Scope>();
  const stack: Scope[] = [];
  const responses = new Set<string>();
  const requests = new Set<string>();
  const entries: Handler[] = [];
  const fields = new Map<number, string>();
  const counts = bindingCounts(program);
  const seen = new Set<Handler>();
  const forwarded = new Map<Handler, Handler>();
  const owners = new Map<number, Handler>();
  const invalid = new Set<Handler>();
  let changed = false;

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.source.value === 'next/server') {
      for (const item of statement.specifiers) {
        if (item.type === 'ImportSpecifier' && item.imported.type === 'Identifier' && counts?.get(item.local.name) === 1) {
          if (item.imported.name === 'NextResponse') {
            responses.add(item.local.name);
          } else if (item.imported.name === 'NextRequest') {
            requests.add(item.local.name);
          }
        }
      }
    }

    const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration' ? statement.declaration : statement;

    if (declaration?.type === 'FunctionDeclaration' && declaration.id !== null) {
      functions.set(declaration.id.name, declaration);
    }

    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      for (const { id, init } of declaration.declarations) {
        if (id.type === 'Identifier' && (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression')) {
          functions.set(id.name, init);
        }
      }
    }
  }

  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const value = statement.declaration;
      const entry = value.type === 'Identifier' ? functions.get(value.name) : value.type === 'FunctionDeclaration' || value.type === 'FunctionExpression' || value.type === 'ArrowFunctionExpression' ? value : undefined;

      if (entry === undefined) {
        return { local: false, fields };
      }

      entries.push(entry);
    } else if (statement.type === 'ExportNamedDeclaration') {
      const declaration = statement.declaration;
      const names = declaration?.type === 'FunctionDeclaration' ? [declaration.id?.name] : declaration?.type === 'VariableDeclaration' ? declaration.declarations.map(({ id }) => id.type === 'Identifier' ? id.name : undefined) : [];

      for (const name of names) {
        if (name === 'proxy' || name === 'middleware') {
          const entry = functions.get(name);

          if (entry === undefined) {
            return { local: false, fields };
          }

          entries.push(entry);
        }
      }
    }
  }

  const enter = (node: Handler): void => {
    const body = node.body?.type === 'BlockStatement' ? node.body.body : [];
    const [first] = node.params;
    const scope: Scope = {
      handler: node,
      parameter: first?.type === 'Identifier' ? first.name : undefined,
      escaped: new Set(),
      locals: new Map(),
      fields: new Map(),
      returns: node.body !== null && node.body.type !== 'BlockStatement' ? [node.body] : [],
      declarations: new Set(body.map((statement) => statement.start)),
      bindings: bindingCounts({ ...program, body }),
    };
    scopes.set(node, scope);
    stack.push(scope);
  };

  const exit = (): void => {
    stack.pop();
  };

  visit(program, {
    FunctionDeclaration: enter,
    FunctionExpression: enter,
    ArrowFunctionExpression: enter,
    'FunctionDeclaration:exit': exit,
    'FunctionExpression:exit': exit,
    'ArrowFunctionExpression:exit': exit,
    CallExpression({ callee, arguments: args }) {
      const handler = stack.at(-1)?.handler;
      const scope = stack.at(-1);
      const called = callee.type === 'Identifier' ? functions.get(callee.name) : undefined;

      if (called !== undefined) {
        if (handler !== undefined && args[0]?.type === 'Identifier' && args[0].name === scope?.parameter && !forwarded.has(called)) {
          forwarded.set(called, handler);
        } else {
          invalid.add(called);
        }
      } else {
        for (const arg of args) {
          if (arg.type === 'Identifier') {
            scope?.escaped.add(arg.name);
          }
        }
      }
    },
    AssignmentExpression({ left }) {
      changed ||= left.type === 'Identifier' || left.type === 'MemberExpression';
    },
    UpdateExpression() {
      changed = true;
    },
    ReturnStatement({ argument }) {
      if (argument !== null) {
        stack.at(-1)?.returns.push(argument);
      }
    },
    VariableDeclaration({ kind, declarations, start }) {
      const scope = stack.at(-1);

      if (kind !== 'const' || scope === undefined || !scope.declarations.has(start)) {
        return;
      }

      for (const { id, init } of declarations) {
        if (id.type === 'Identifier' && init !== null) {
          scope.locals.set(id.name, init);
        }

        if (id.type === 'ObjectPattern' && init?.type === 'MemberExpression' && !init.computed && init.property.name === 'nextUrl' && init.object.type === 'Identifier') {
          const request = scope.locals.get(init.object.name);

          if (init.object.name === scope.parameter || (request?.type === 'NewExpression' && request.callee.type === 'Identifier' && requests.has(request.callee.name) && request.arguments[0]?.type === 'Identifier' && request.arguments[0].name === scope.parameter)) {
            for (const property of id.properties) {
              if (property.type === 'Property' && !property.computed && property.key.type === 'Identifier' && property.value.type === 'Identifier') {
                scope.fields.set(property.value.name, property.key.name);
              }
            }
          }
        }
      }
    },
    Identifier(node) {
      const field = stack.at(-1)?.fields.get(node.name);

      const handler = stack.at(-1)?.handler;

      if (handler !== undefined && field !== undefined && stack.at(-1)?.bindings?.get(node.name) === 1) {
        owners.set(node.start, handler);
        fields.set(node.start, field);
      }
    },
  });

  function localHandler(handler: Handler): boolean {
    const scope = scopes.get(handler);

    if (scope === undefined || seen.has(handler)) {
      return false;
    }

    seen.add(handler);
    const result = scope.returns.every((node) => localValue(node, scope, 0));
    seen.delete(handler);
    return result;
  }

  function localValue(node: Expression, scope: Scope, depth: number): boolean {
    if (depth > 32) {
      return false;
    }

    switch (node.type) {
      case 'Literal':
        return node.value === null;
      case 'AwaitExpression':
        return localValue(node.argument, scope, depth + 1);
      case 'ConditionalExpression':
        return localValue(node.consequent, scope, depth + 1) && localValue(node.alternate, scope, depth + 1);
      case 'Identifier': {
        const init = scope.locals.get(node.name);
        return init !== undefined && !scope.escaped.has(node.name) && scope.bindings?.get(node.name) === 1 && localValue(init, scope, depth + 1);
      }
      case 'NewExpression':
        return node.callee.type === 'Identifier' && responses.has(node.callee.name);
      case 'CallExpression': {
        const { callee } = node;

        if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && responses.has(callee.object.name)) {
          return ['next', 'redirect', 'rewrite', 'json'].includes(callee.property.name);
        }

        const fn = callee.type === 'Identifier' && counts?.get(callee.name) === 1 ? functions.get(callee.name) : undefined;
        return fn !== undefined && localHandler(fn);
      }
      default:
        return false;
    }
  }

  for (const [position, owner] of owners) {
    let caller: Handler | undefined = owner;
    const chain = new Set<Handler>();

    while (caller !== undefined && !entries.includes(caller) && !invalid.has(caller) && !chain.has(caller)) {
      chain.add(caller);
      caller = forwarded.get(caller);
    }

    if (changed || caller === undefined || !entries.includes(caller)) {
      fields.delete(position);
    }
  }

  return { local: entries.length > 0 && entries.every(localHandler), fields };
}
