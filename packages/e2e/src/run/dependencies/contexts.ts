/**
 * The bundler contexts of a module's `import()` and `require()` calls whose
 * argument is built at runtime from a static start, such as
 * `import(`./locales/${locale}.json`)`. Webpack and Turbopack bundle such a
 * call as every file under the static directory whose path matches the
 * static parts, with any text in place of each part built at runtime, so
 * the call may load only one of those files. Webpack's `require.context()`
 * and `import.meta.webpackContext()` name a directory and a filter: every
 * file under the directory counts, as the filter is code this does not run.
 */

import type { Argument, CallExpression, Expression, Program, VariableDeclarator } from 'oxc-parser';
import { constantLookup, stringConstants, stringValues } from './string-values.ts';
import { visit } from './visit.ts';

/** A context: the directory specifier its files are under, as written, and the pattern their paths, as `./name`, match. */
export type ImportContext = {
  readonly directory: string;
  readonly pattern: RegExp;
};

/** The magic comment that tells webpack or Turbopack to leave an import to the runtime. */
const IGNORE_COMMENT = /\b(?:webpack|turbopack)Ignore\b/u;

/** A character of a static part that names no plain file path: a query, a fragment, or a backslash. */
const NON_PATH = /[?#\\]/u;

/**
 * How a module binds `require`: as the bundler or CommonJS gives it
 * (`global`), or as Node's own, with the start of the name it declares
 * (`declaration`), which no bundler builds.
 */
type RequireBinding = 'global' | { readonly declaration: number };

/** The modules Node's `createRequire()` comes from. */
const NODE_MODULE = new Set(['module', 'node:module']);

/** Text a module that reads `require` or `createRequire` holds: one without it reads neither. */
export const MAY_REQUIRE = /require/iu;

/** Every file under a context's directory, which matches any filter it gives. */
const ANY_FILE = /^\.\/.+$/su;

/** The parts `node` joins: each a string, or undefined for one built at runtime. */
function parts(node: Expression, lookup: (name: string) => readonly string[] | undefined): (string | undefined)[] {
  if (node.type === 'TemplateLiteral') {
    return node.quasis.flatMap((quasi, index) => {
      const expression = node.expressions[index];
      return [quasi.value.cooked ?? undefined, ...(expression === undefined ? [] : parts(expression, lookup))];
    });
  }

  if (node.type === 'BinaryExpression' && node.operator === '+') {
    // A `+` chain that starts with a string joins the rest as strings, and
    // one that starts with no string has no static start to read.
    return [...parts(node.left, lookup), ...parts(node.right, lookup)];
  }

  const values = stringValues(node, lookup);
  return [values?.length === 1 ? values[0] : undefined];
}

/**
 * The context `argument` names: a static start up to its last `/`, then
 * the rest, each runtime part matching any text, nested paths included.
 * Undefined when it names none a bundler builds, such as one whose start
 * holds no directory.
 */
function contextOf(argument: Expression, lookup: (name: string) => readonly string[] | undefined): ImportContext | undefined {
  const [head, ...rest] = parts(argument, lookup);
  const slash = head?.lastIndexOf('/') ?? -1;

  if (head === undefined || slash === -1 || head.startsWith('/') || [head, ...rest].some((part) => part !== undefined && NON_PATH.test(part))) {
    return undefined;
  }

  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
  const tail = [head.slice(slash + 1), ...rest].map((part) => (part === undefined ? '.*' : escape(part))).join('');
  return { directory: head.slice(0, slash), pattern: new RegExp(`^\\./${tail}$`, 'su') };
}

/** The webpack context call `node` makes, `require.context()` or `import.meta.webpackContext()`, by its name, or undefined for any other call. */
export function contextCall({ callee }: CallExpression): 'require.context' | 'import.meta.webpackContext' | undefined {
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') {
    return undefined;
  }

  if (callee.object.type === 'Identifier' && callee.object.name === 'require' && callee.property.name === 'context') {
    return 'require.context';
  }

  if (callee.object.type === 'MetaProperty' && callee.object.meta.name === 'import' && callee.object.property.name === 'meta' && callee.property.name === 'webpackContext') {
    return 'import.meta.webpackContext';
  }

  return undefined;
}

/** Whether `declarator` is `require = createRequire(import.meta.url)`, with `createRequire` one of `names`. */
function isNodeRequire({ id, init }: VariableDeclarator, names: ReadonlySet<string>): boolean {
  const [base] = init?.type === 'CallExpression' ? init.arguments : [];

  return (
    id.type === 'Identifier' &&
    id.name === 'require' &&
    init?.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    names.has(init.callee.name) &&
    init.arguments.length === 1 &&
    base?.type === 'MemberExpression' &&
    !base.computed &&
    base.object.type === 'MetaProperty' &&
    base.object.meta.name === 'import' &&
    base.object.property.name === 'meta' &&
    base.property.type === 'Identifier' &&
    base.property.name === 'url'
  );
}

/**
 * How `program` binds `require`: as Node's own when a top-level
 * `const require = createRequire(import.meta.url)` declares it, with
 * `createRequire` imported by name, under any local name, from
 * `node:module`, and else as the bundler or CommonJS gives it. Undefined
 * when it reads `createRequire` in any other way, such as with another
 * base, bound to another name, or through the module's default or
 * namespace, which may load any module.
 */
function requireBinding(program: Program): RequireBinding | undefined {
  const names = new Set<string>();
  const declared = new Set<number>();

  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !NODE_MODULE.has(statement.source.value)) {
      continue;
    }

    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier') {
        return undefined;
      }

      const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;

      if (imported === 'createRequire') {
        names.add(specifier.local.name);
        declared.add(specifier.imported.start).add(specifier.local.start);
      }
    }
  }

  if (names.size === 0) {
    return 'global';
  }

  const declarator = program.body.flatMap((statement) => (statement.type === 'VariableDeclaration' && statement.kind === 'const' ? statement.declarations : [])).find((candidate) => isNodeRequire(candidate, names));

  if (declarator?.init?.type === 'CallExpression') {
    declared.add(declarator.init.callee.start);
  }

  let other = false;

  visit(program, {
    Identifier({ name, start }) {
      other ||= names.has(name) && !declared.has(start);
    },
  });

  return other ? undefined : declarator === undefined ? 'global' : { declaration: declarator.id.start };
}

/**
 * Whether `program` reads `require` other than to call it, to call
 * `require.context()` or `require.resolve()`, to test its type, or to
 * declare Node's own, such as an alias (`const load = require`), which may
 * load any module, or reads `createRequire()` in a way `requireBinding`
 * does not follow. A local binding or a property of that name counts too,
 * which only adds inputs.
 */
export function aliasesRequire(program: Program): boolean {
  const binding = requireBinding(program);

  if (binding === undefined) {
    return true;
  }

  const read = new Set<number>(binding === 'global' ? [] : [binding.declaration]);
  let references = 0;

  visit(program, {
    Identifier({ name }) {
      if (name === 'require') {
        references += 1;
      }
    },
    UnaryExpression({ operator, argument }) {
      if (operator === 'typeof' && argument.type === 'Identifier' && argument.name === 'require') {
        read.add(argument.start);
      }
    },
    CallExpression({ callee }) {
      if (callee.type === 'Identifier' && callee.name === 'require') {
        read.add(callee.start);
      } else if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'require' && callee.property.type === 'Identifier' && ['context', 'resolve'].includes(callee.property.name)) {
        read.add(callee.object.start);
      }
    },
  });

  return references > read.size;
}

/**
 * The contexts of the `import()` and `require()` calls in `program`, read
 * from `source`, whose arguments name no module statically, and of its
 * `require.context()` and `import.meta.webpackContext()` calls, with
 * whether one of those names none a bundler builds (`opaque`): its
 * argument has no static directory, a magic comment leaves it to the
 * runtime, or `require` is read in a way that may load any module.
 */
export function importContexts(program: Program, source: string): { readonly contexts: readonly ImportContext[]; readonly opaque: boolean } {
  const lookup = constantLookup(stringConstants(program));
  const contexts: ImportContext[] = [];
  let opaque = MAY_REQUIRE.test(source) && aliasesRequire(program);

  // Node's own `require` is never bundled: a call it names only at runtime
  // has no context a bundler lists.
  const bundled = !MAY_REQUIRE.test(source) || requireBinding(program) === 'global';

  const add = (argument: Argument | undefined, call: { readonly start: number; readonly end: number }, read: (argument: Expression) => ImportContext | undefined): void => {
    if (argument === undefined || argument.type === 'SpreadElement') {
      opaque = true;
      return;
    }

    // A magic comment may sit anywhere in the call, such as between the
    // parts of a template or after the argument.
    const context = IGNORE_COMMENT.test(source.slice(call.start, call.end)) ? undefined : read(argument);

    if (context === undefined) {
      opaque = true;
    } else {
      contexts.push(context);
    }
  };

  // A context call's directory is one static string, relative or an alias.
  const directoryOf = (argument: Expression): ImportContext | undefined => {
    const [directory, ...others] = stringValues(argument, lookup) ?? [];
    return directory === undefined || others.length > 0 || directory.startsWith('/') || NON_PATH.test(directory) ? undefined : { directory, pattern: ANY_FILE };
  };

  const pattern = (argument: Expression): ImportContext | undefined => contextOf(argument, lookup);

  // An argument that is one of a few strings names its modules statically.
  const named = (argument: Argument | undefined): boolean => argument !== undefined && argument.type !== 'SpreadElement' && stringValues(argument, lookup) !== undefined;

  visit(program, {
    ImportExpression(node) {
      if (!named(node.source)) {
        add(node.source, node, pattern);
      }
    },
    CallExpression(node) {
      const [argument] = node.arguments;

      const call = contextCall(node);

      if (node.callee.type === 'Identifier' && node.callee.name === 'require' && !named(argument)) {
        add(argument, node, bundled ? pattern : () => undefined);
      } else if (call !== undefined) {
        add(argument, node, bundled || call === 'import.meta.webpackContext' ? directoryOf : () => undefined);
      }
    },
  });

  return { contexts, opaque };
}
