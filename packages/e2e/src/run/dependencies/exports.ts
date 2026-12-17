/**
 * Which top-level statements of an ES module each of its exports needs, read
 * from the parsed module, so a file reached for some of its exports counts
 * only the statements they need. Loading a module runs every statement that
 * does more than declare a binding whose value needs nothing else, and every
 * import, so those count for any export. A declaration counts when an
 * export, or another statement that counts, names it. Names are read as
 * spelled, without scopes, so a statement may count when a local variable
 * of the same name is all it reads, never the other way round.
 *
 * A module this cannot read this way counts whole: one that calls `eval`,
 * which may read any binding, or `require`, which loads a module whose
 * exports this cannot follow, one with a JSX pragma, whose factory a
 * statement reads without naming it, one with a decorator, which runs when
 * its class is defined and may start before the statement it decorates,
 * and TypeScript's CommonJS forms (`import x = require()`, `export =`).
 */

import type { BindingPattern, Class, Declaration, Expression, ModuleExportName, ParseResult, Program } from 'oxc-parser';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { constantLookup, stringConstants, stringValues } from './string-values.ts';
import { visit } from './visit.ts';

/** The exports of a module that another one needs: every export (`all`), as a namespace import, an `import()`, or an entry does, or those named. */
export type Demand = 'all' | ReadonlySet<string>;

/** A top-level statement of a module. */
type TopLevel = {
  /** The SHA-256 of the parsed statement without source positions, or a shared hash for erased type declarations. */
  readonly hash: string;
  /** Whether loading the module runs more of it than a declaration whose value needs nothing else, so it counts for every export. */
  readonly runs: boolean;
  /** Every name the statement spells: the top-level bindings it may read, and others. None for an import, a re-export, or an export list, whose bindings `exports` holds. */
  readonly names: ReadonlySet<string>;
  /** The specifiers of the `import()` calls with a plain string it holds, which read every export of their module. */
  readonly imports: readonly string[];
};

/** A binding read from another module: the export `name` of `specifier`, or every export, as a namespace does, when undefined. */
type Imported = {
  readonly specifier: string;
  readonly name: string | undefined;
};

/** What an export is: the statement that declares or lists it, with the bindings it names, or a binding of another module. */
type Export = { readonly statement: number; readonly bindings: readonly string[] } | Imported;

/** A module as `needed` reads it. */
export type ModuleExports = {
  readonly statements: readonly TopLevel[];
  /** The statements that declare each top-level binding, more than one for an overload or a merged declaration. */
  readonly declarations: ReadonlyMap<string, readonly number[]>;
  /** The import bindings, by local name. */
  readonly imports: ReadonlyMap<string, Imported>;
  readonly exports: ReadonlyMap<string, Export>;
  /** The specifiers of `export * from`, which may hold any name `exports` does not. */
  readonly stars: readonly string[];
};

const ERASED = sha256Hex('type-only');

/** Keep the parsed syntax, including literal spellings, JSX text and directives. BigInt literals also carry their raw text. */
function syntaxValue(key: string, value: unknown): unknown {
  return key === 'start' || key === 'end' || typeof value === 'bigint' ? undefined : value;
}

/** The name a module export name spells, as `a` and `'a'` do. */
function exportName(node: ModuleExportName): string {
  return node.type === 'Literal' ? node.value : node.name;
}

/** The names a binding pattern declares. */
function patternNames(pattern: BindingPattern): string[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return patternNames(pattern.left);
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) => patternNames(property.type === 'RestElement' ? property.argument : property.value));
    case 'ArrayPattern':
      return pattern.elements.flatMap((element) => (element === null ? [] : patternNames(element.type === 'RestElement' ? element.argument : element)));
  }
}

/** The top-level names `declaration` binds. */
function declaredNames(declaration: Declaration): string[] {
  switch (declaration.type) {
    case 'VariableDeclaration':
      return declaration.declarations.flatMap((declarator) => patternNames(declarator.id));
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
    case 'ClassDeclaration':
      return declaration.id === null ? [] : [declaration.id.name];
    case 'TSTypeAliasDeclaration':
    case 'TSInterfaceDeclaration':
    case 'TSEnumDeclaration':
    case 'TSImportEqualsDeclaration':
      return [declaration.id.name];
    case 'TSModuleDeclaration': {
      // `namespace A.B {}` binds `A`, and `declare module 'name'` and
      // `declare global` bind nothing.
      let id = declaration.id;

      while (id.type === 'TSQualifiedName') {
        const { left } = id;

        if (left.type === 'ThisExpression') {
          return [];
        }

        id = left;
      }

      return id.type === 'Identifier' ? [id.name] : [];
    }
    default:
      return [];
  }
}

/**
 * Whether evaluating `node` does nothing but make a value: a literal, a
 * function, a class `isPureClass` accepts, an object or array of such
 * values, or a binding in `initialized`, which holds a value by the time
 * the statement runs. A call, a property read, or an operator on an object
 * may run any code, and a binding not yet initialized throws.
 */
function isPure(node: Expression, initialized: ReadonlySet<string>): boolean {
  switch (node.type) {
    case 'Literal':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true;
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'Identifier':
      return initialized.has(node.name);
    case 'ClassExpression':
      return isPureClass(node, initialized);
    case 'ObjectExpression':
      return node.properties.every((property) => property.type === 'Property' && (!property.computed || property.key.type === 'Literal') && isPure(property.value, initialized));
    case 'ArrayExpression':
      return node.elements.every((element) => element === null || (element.type !== 'SpreadElement' && isPure(element, initialized)));
    case 'UnaryExpression':
      // `+` throws for a BigInt, and `-`, `+`, and `~` call `valueOf()` on an
      // object, so only a number is pure for those.
      return node.operator === '!' || node.operator === 'void' || node.operator === 'typeof'
        ? isPure(node.argument, initialized)
        : node.operator !== 'delete' && node.argument.type === 'Literal' && typeof node.argument.value === 'number';
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'TSTypeAssertion':
    case 'TSInstantiationExpression':
      return isPure(node.expression, initialized);
    default:
      return false;
  }
}

/**
 * Whether defining the class `node` runs no code: it extends nothing, has
 * no static block or computed key, and each static field's value is pure.
 * Extending a value throws unless it is a constructor, which even an
 * initialized binding may not hold, such as an arrow function. A module
 * with a decorator counts whole.
 */
function isPureClass(node: Class, initialized: ReadonlySet<string>): boolean {
  if (node.superClass !== null) {
    return false;
  }

  return node.body.body.every((element) => {
    if (element.type === 'StaticBlock') {
      return false;
    }

    if (element.type === 'TSIndexSignature') {
      return true;
    }

    if (element.computed && element.key.type !== 'Literal') {
      return false;
    }

    return element.type === 'MethodDefinition' || element.type === 'TSAbstractMethodDefinition' || !element.static || element.value === null || isPure(element.value, initialized);
  });
}

/** Whether loading a module runs more of `declaration` than declaring bindings whose values need nothing else. */
function declarationRuns(declaration: Declaration, initialized: ReadonlySet<string>): boolean {
  switch (declaration.type) {
    case 'VariableDeclaration':
      return (
        declaration.declare !== true &&
        (declaration.kind === 'using' || declaration.kind === 'await using' || declaration.declarations.some((declarator) => declarator.id.type !== 'Identifier' || (declarator.init !== null && !isPure(declarator.init, initialized))))
      );
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
    case 'TSTypeAliasDeclaration':
    case 'TSInterfaceDeclaration':
      return false;
    case 'ClassDeclaration':
      return declaration.declare !== true && !isPureClass(declaration, initialized);
    case 'TSEnumDeclaration':
      return !declaration.declare && declaration.body.members.some((member) => member.initializer !== null && !isPure(member.initializer, initialized));
    case 'TSModuleDeclaration':
      // A namespace runs its body.
      return !declaration.declare;
    default:
      // `import x = Name.y` reads a property.
      return true;
  }
}

/**
 * The module `program`, with its `comments`, as `needed` reads it, or
 * undefined when it counts whole, as the module comment says.
 */
export function readExports(program: Program, comments: ParseResult['comments']): ModuleExports | undefined {
  if (program.hashbang !== null || comments.some(({ value }) => /webpack|turbopack|[@#]|__PURE__|vite-ignore|istanbul|sourceURL|sourceMappingURL|^!/iu.test(value))) {
    return undefined;
  }

  const { body } = program;
  const starts = body.map((statement) => statement.start);
  const names = body.map(() => new Set<string>());
  const dynamicImports = body.map((): string[] => []);
  let readable = true;
  let constants: ReadonlyMap<string, string> | undefined;

  /** The index of the top-level statement at `position`. */
  const at = (position: number): number => {
    let low = 0;
    let high = starts.length - 1;

    while (low < high) {
      const middle = Math.ceil((low + high) / 2);

      if ((starts[middle] ?? 0) <= position) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }

    return low;
  };

  // A name read in a type, such as `x: Name` or `typeof name` in a type,
  // reads no value once TypeScript is compiled away, so it counts no
  // statement or export. The module still loads each module it imports.
  let typeDepth = 0;
  const enterType = (): void => {
    typeDepth += 1;
  };
  const exitType = (): void => {
    typeDepth -= 1;
  };

  visit(program, {
    Identifier(node) {
      if (node.name === 'eval' || node.name === 'require') {
        readable = false;
      }

      if (typeDepth === 0) {
        names[at(node.start)]?.add(node.name);
      }
    },
    TSTypeReference: enterType,
    'TSTypeReference:exit': exitType,
    TSTypeQuery: enterType,
    'TSTypeQuery:exit': exitType,
    TSImportType: enterType,
    'TSImportType:exit': exitType,
    TSInterfaceHeritage: enterType,
    'TSInterfaceHeritage:exit': exitType,
    TSClassImplements: enterType,
    'TSClassImplements:exit': exitType,
    JSXIdentifier(node) {
      names[at(node.start)]?.add(node.name);
    },
    Decorator() {
      readable = false;
    },
    ImportExpression({ source: argument, start }) {
      constants ??= stringConstants(program);

      // A specifier known only at runtime makes the module graph's closure
      // unknown already, and names no file to follow here. One of a few
      // strings reads every export of each module it may name.
      dynamicImports[at(start)]?.push(...(stringValues(argument, constantLookup(constants)) ?? []));
    },
  });

  if (!readable) {
    return undefined;
  }

  // A function declaration holds its value before any statement runs.
  const initialized = new Set(
    body.flatMap((statement) => {
      const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration' ? statement.declaration : statement;
      return declaration?.type === 'FunctionDeclaration' && declaration.id !== null ? [declaration.id.name] : [];
    }),
  );

  // A name only a type, a `declare` declaration, an overload, a namespace,
  // or a type import binds may hold no value once TypeScript is compiled
  // away, so an `export { name }` of it may export nothing, and leave the
  // value of an `export * from` by that name in place.
  const typeNames = new Set(
    body.flatMap((statement) => {
      if (statement.type === 'ImportDeclaration') {
        return statement.specifiers.filter((specifier) => statement.importKind === 'type' || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')).map((specifier) => specifier.local.name);
      }

      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

      if (declaration?.type === 'TSTypeAliasDeclaration' || declaration?.type === 'TSInterfaceDeclaration' || declaration?.type === 'TSDeclareFunction' || declaration?.type === 'TSModuleDeclaration') {
        return declaredNames(declaration);
      }

      return (declaration?.type === 'VariableDeclaration' || declaration?.type === 'ClassDeclaration' || declaration?.type === 'TSEnumDeclaration') && declaration.declare === true ? declaredNames(declaration) : [];
    }),
  );

  const declarations = new Map<string, number[]>();
  const imports = new Map<string, Imported>();
  const exports = new Map<string, Export>();
  const stars: string[] = [];
  const statements: TopLevel[] = [];

  for (const [index, statement] of body.entries()) {
    let runs = true;
    let declared: string[] = [];
    let readsBindings = true;

    switch (statement.type) {
      case 'ImportDeclaration': {
        readsBindings = false;

        for (const specifier of statement.importKind === 'type' ? [] : statement.specifiers) {
          if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') {
            continue;
          }

          // A source or deferred import binds no plain namespace or export,
          // so it reads every export.
          const name = statement.phase !== null || specifier.type === 'ImportNamespaceSpecifier' ? undefined : specifier.type === 'ImportDefaultSpecifier' ? 'default' : exportName(specifier.imported);
          imports.set(specifier.local.name, { specifier: statement.source.value, name });
        }

        break;
      }
      case 'ExportAllDeclaration': {
        readsBindings = false;

        if (statement.exportKind !== 'type') {
          if (statement.exported === null) {
            stars.push(statement.source.value);
          } else {
            exports.set(exportName(statement.exported), { specifier: statement.source.value, name: undefined });
          }
        }

        break;
      }
      case 'ExportNamedDeclaration': {
        const { declaration, source: from } = statement;

        if (declaration?.type === 'TSImportEqualsDeclaration') {
          return undefined;
        }

        if (from !== null) {
          readsBindings = false;

          for (const specifier of statement.exportKind === 'type' ? [] : statement.specifiers) {
            if (specifier.exportKind !== 'type') {
              exports.set(exportName(specifier.exported), { specifier: from.value, name: exportName(specifier.local) });
            }
          }
        } else if (declaration === null) {
          // Each listed export reads its own binding, which `exports` holds.
          runs = false;
          readsBindings = false;

          for (const specifier of statement.exportKind === 'type' ? [] : statement.specifiers) {
            if (specifier.exportKind === 'type') {
              continue;
            }

            if (typeNames.has(exportName(specifier.local))) {
              return undefined;
            }

            exports.set(exportName(specifier.exported), { statement: index, bindings: [exportName(specifier.local)] });
          }
        } else {
          declared = declaredNames(declaration);
          runs = declarationRuns(declaration, initialized);

          // A type, an overload, or a `declare` declaration exports no
          // value, so it leaves the value an `export * from` or an
          // `export { name } from` exports by its name in place.
          if (declaration.type === 'TSTypeAliasDeclaration' || declaration.type === 'TSInterfaceDeclaration' || declaration.type === 'TSDeclareFunction' || declaration.declare === true) {
            break;
          }

          // A namespace that holds only types is compiled away too, which
          // telling apart from one that holds values is not worth it.
          if (declaration.type === 'TSModuleDeclaration') {
            return undefined;
          }

          for (const name of declared) {
            exports.set(name, { statement: index, bindings: [name] });
          }
        }

        break;
      }
      case 'ExportDefaultDeclaration': {
        const { declaration } = statement;

        if (declaration.type === 'FunctionDeclaration' || declaration.type === 'TSDeclareFunction' || declaration.type === 'ClassDeclaration' || declaration.type === 'TSInterfaceDeclaration') {
          declared = declaredNames(declaration);
          runs = declarationRuns(declaration, initialized);
        } else {
          runs = !isPure(declaration, initialized);
        }

        exports.set('default', { statement: index, bindings: declared });
        break;
      }
      case 'TSImportEqualsDeclaration':
      case 'TSExportAssignment':
      case 'TSNamespaceExportDeclaration':
        return undefined;
      case 'VariableDeclaration':
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
      case 'ClassDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TSInterfaceDeclaration':
      case 'TSEnumDeclaration':
      case 'TSModuleDeclaration':
        declared = declaredNames(statement);
        runs = declarationRuns(statement, initialized);
        break;
      default:
        break;
    }

    for (const name of declared) {
      declarations.set(name, [...(declarations.get(name) ?? []), index]);
      initialized.add(name);
    }

    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    const erased = declaration?.type === 'TSInterfaceDeclaration' || declaration?.type === 'TSTypeAliasDeclaration' || (statement.type === 'ImportDeclaration' && statement.importKind === 'type') || (statement.type === 'ExportNamedDeclaration' && statement.exportKind === 'type');

    statements.push({
      hash: erased ? ERASED : sha256Hex(JSON.stringify(statement, syntaxValue)),
      runs,
      names: readsBindings ? (names[index] ?? new Set()) : new Set(),
      imports: dynamicImports[index] ?? [],
    });
  }

  return { statements, declarations, imports, exports, stars };
}

/**
 * What a module needs for `demand`: the hash of the statements it counts,
 * in source order, and the exports of each module it imports that those
 * read, by specifier. A name no export of the module holds may come from
 * any `export * from`, except `default`, which those never hold. A name
 * nothing holds counts nothing until a module declares it, which changes
 * that module's statements.
 */
export function needed(module: ModuleExports, demand: Demand): { readonly hash: string; readonly imports: ReadonlyMap<string, Demand> } {
  const counted = new Set<number>();
  const imports = new Map<string, 'all' | Set<string>>();
  const bound = new Set<string>();
  const pending: number[] = [];

  const read = ({ specifier, name }: Imported): void => {
    const known = imports.get(specifier);

    if (known !== 'all') {
      imports.set(specifier, name === undefined ? 'all' : (known ?? new Set()).add(name));
    }
  };

  const count = (index: number): void => {
    if (!counted.has(index)) {
      counted.add(index);
      pending.push(index);
    }
  };

  const bind = (name: string): void => {
    if (bound.has(name)) {
      return;
    }

    bound.add(name);
    const imported = module.imports.get(name);

    if (imported !== undefined) {
      read(imported);
    }

    for (const index of module.declarations.get(name) ?? []) {
      count(index);
    }
  };

  for (const [index, statement] of module.statements.entries()) {
    if (demand === 'all' || statement.runs) {
      count(index);
    }
  }

  for (const name of demand === 'all' ? module.exports.keys() : demand) {
    const found = module.exports.get(name);

    if (found === undefined) {
      for (const specifier of name === 'default' ? [] : module.stars) {
        read({ specifier, name });
      }
    } else if ('statement' in found) {
      count(found.statement);
      found.bindings.forEach(bind);
    } else {
      read(found);
    }
  }

  if (demand === 'all') {
    for (const specifier of module.stars) {
      read({ specifier, name: undefined });
    }
  }

  for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
    const statement = module.statements[index];
    statement?.names.forEach(bind);

    for (const specifier of statement?.imports ?? []) {
      read({ specifier, name: undefined });
    }
  }

  const hashes = [...counted].toSorted((a, b) => a - b).map((index) => module.statements[index]?.hash).filter((hash) => hash !== ERASED);
  return { hash: sha256Hex(hashes.join('\n')), imports };
}
