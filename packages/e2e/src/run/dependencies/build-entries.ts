/**
 * The source files a workspace package's build compiles into one of its
 * output files, read without running anything, from the commands of its
 * `build` script: `vite build`, by the entries its config writes inline,
 * and `tsc`, by the `outDir` and `rootDir` of its tsconfig. A package
 * whose exports name a build that is missing or ignored is then followed
 * into the sources of the files it exports, rather than into every file.
 *
 * Only the forms below count, since anything else may pick other entries
 * or outputs: a command run from the package's directory with no option
 * but `--mode` or `-p`, and a config whose default export is an object,
 * one `defineConfig()` wraps, or one a function returns, written inline.
 * An entry an unread spread may replace, such as one of entries built
 * from a glob, is `overridable`.
 */

import path from 'node:path';
import type { AssignmentTarget, CallExpression, Directive, Expression, NewExpression, ObjectExpression, Program, Statement } from 'oxc-parser';
import type { TsConfigJsonResolved } from 'get-tsconfig';
import { isStrictlyInside } from '@e2e-dev/core/lib/internal/paths';
import { parseScript } from './inert.ts';
import { bindingCounts, stringValues } from './string-values.ts';
import { visit } from './visit.ts';

/** Where the build of one output file comes from. */
export type BuildSources = {
  /** The source files it compiles from, absolute. */
  readonly sources: readonly string[];
  /** The config files that say so, absolute, which count as inputs. */
  readonly configs: readonly string[];
  /** Whether an entry this cannot read may replace one of `sources`. */
  readonly overridable: boolean;
};

/** What reading a package's build needs from the module graph, which caches each. */
export type BuildHost = {
  readonly isFile: (file: string) => boolean;
  readonly text: (file: string) => string;
  readonly tsconfig: (file: string) => TsConfigJsonResolved;
};

/** An entry of a bundle: its source file, and whether an unread spread after it may replace it. */
type Entry = { readonly file: string; overridable: boolean };

/**
 * What a Vite config builds: each output file pattern, holding `[name]`
 * for the entry it stands for, or naming one file every entry may write,
 * with the entry each name stands for. Without patterns, each entry may
 * write any file.
 */
type Bundle = {
  /** The config file, with each module it reads a value from. */
  readonly configs: readonly string[];
  readonly patterns: readonly string[] | undefined;
  readonly entries: ReadonlyMap<string, Entry>;
  /** Whether an alias may rewrite a relative specifier. */
  readonly relativeAliases: boolean;
};

/** What a `tsc` compile emits: JavaScript in `outDir` for each source in `rootDir`. */
type Compile = {
  readonly config: string;
  readonly outDir: string;
  readonly rootDir: string;
  readonly allowJs: boolean;
};

/** What a package's `build` script builds. */
type Build = {
  readonly bundles: readonly Bundle[];
  readonly compiles: readonly Compile[];
};

/** The source extensions `tsc` compiles into each output extension, with the JavaScript ones `allowJs` adds. */
const COMPILED_FROM: Readonly<Partial<Record<string, { readonly typescript: readonly string[]; readonly javascript: readonly string[] }>>> = {
  '.js': { typescript: ['.ts', '.tsx'], javascript: ['.js', '.jsx'] },
  '.mjs': { typescript: ['.mts'], javascript: ['.mjs'] },
  '.cjs': { typescript: ['.cts'], javascript: ['.cjs'] },
};

/** The config files Vite looks for, in its order. */
const VITE_CONFIGS = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'];

/** The extensions a config's import of a module may leave out. */
const MODULE_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];

/** The extensions Vite's library mode names an output with, by format and package type. */
const LIBRARY_EXTENSIONS = ['.js', '.mjs', '.cjs', '.umd.js', '.umd.cjs', '.iife.js'];

/** A word of a command that sets a variable for it, as `NODE_OPTIONS=x vite build` does. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z\d_]*=/u;

/** `node` without parentheses and TypeScript's type wrappers. */
function unwrap(node: Expression): Expression {
  let current = node;

  while (current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression' || current.type === 'TSSatisfiesExpression' || current.type === 'TSNonNullExpression' || current.type === 'TSTypeAssertion') {
    current = current.expression;
  }

  return current;
}

/** The one string `node` spells, without reading any name. */
function literal(node: Expression): string | undefined {
  const values = stringValues(node, () => undefined);
  return values?.length === 1 ? values[0] : undefined;
}

/** The key a property is written with, undefined for a computed one this cannot read. */
function keyOf(property: ObjectExpression['properties'][number]): string | undefined {
  if (property.type === 'SpreadElement') {
    return undefined;
  }

  if (property.key.type === 'Identifier' && !property.computed) {
    return property.key.name;
  }

  return property.key.type === 'Literal' ? String(property.key.value) : undefined;
}

/** The name `node` reads or writes through, as `config` for `config.build.lib`. */
function rootName(node: Expression | AssignmentTarget): string | undefined {
  let current: Expression | AssignmentTarget = node;

  while (current.type === 'MemberExpression') {
    current = unwrap(current.object);
  }

  return current.type === 'Identifier' ? current.name : undefined;
}

/** Whether `node` is written only with strings, numbers, and other literals, in objects and arrays, so it reads the same in any module. */
function isLiteralTree(node: Expression): boolean {
  const value = unwrap(node);

  if (value.type === 'ObjectExpression') {
    return value.properties.every((property) => property.type !== 'SpreadElement' && keyOf(property) !== undefined && property.kind === 'init' && !property.method && isLiteralTree(property.value));
  }

  if (value.type === 'ArrayExpression') {
    return value.elements.every((element) => element !== null && element.type !== 'SpreadElement' && isLiteralTree(element));
  }

  return value.type === 'Literal' || (value.type === 'TemplateLiteral' && value.expressions.length === 0);
}

/** Whether `node` is `import.meta.<name>`. */
function isMeta(node: Expression, name: string): boolean {
  return node.type === 'MemberExpression' && !node.computed && node.object.type === 'MetaProperty' && node.property.name === name;
}

/**
 * The values a function body with `statements` may return, through `if`
 * branches and blocks, after only declarations and expressions. Undefined
 * for any other statement, such as a loop, or for a bare `return`.
 */
function returnsOf(statements: readonly (Statement | Directive)[]): Expression[] | undefined {
  const returns: Expression[] = [];

  for (const statement of statements) {
    const nested = statement.type === 'IfStatement' ? [statement.consequent, statement.alternate] : statement.type === 'BlockStatement' ? [statement] : [];

    for (const branch of nested) {
      const found = branch === null ? [] : returnsOf(branch.type === 'BlockStatement' ? branch.body : [branch]);

      if (found === undefined) {
        return undefined;
      }

      returns.push(...found);
    }

    if (statement.type === 'ReturnStatement') {
      if (statement.argument === null) {
        return undefined;
      }

      returns.push(statement.argument);
    } else if (nested.length === 0 && statement.type !== 'VariableDeclaration' && statement.type !== 'ExpressionStatement') {
      return undefined;
    }
  }

  return returns;
}

/**
 * A Vite config module read without running it. A name counts only as an
 * import or a global the module binds once or never, so no other binding,
 * such as a parameter, may hide it, or as a `const` it binds once, whose
 * object or array nothing may change. A `const` a relative module exports
 * counts too when it is written only with literals.
 */
class ConfigModule {
  private readonly imports = new Map<string, { readonly module: string; readonly name: string }>();
  private readonly constants = new Map<string, Expression>();
  private readonly changed = new Set<string>();
  private readonly directory: string;
  /** The modules a value was read from, which count as inputs. */
  readonly inputs = new Set<string>();

  constructor(
    private readonly program: Program,
    private readonly bindings: ReadonlyMap<string, number>,
    private readonly configFile: string,
    private readonly host: BuildHost,
  ) {
    this.directory = path.dirname(configFile);

    for (const statement of program.body) {
      if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
        for (const specifier of statement.specifiers) {
          const name = specifier.type === 'ImportSpecifier' ? (specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*';
          this.imports.set(specifier.local.name, { module: statement.source.value, name });
        }
      }
    }

    // A name that is written through, or passed to a call other than
    // `defineConfig()`, may have its object changed, as may each object it
    // holds, such as one it spreads, so a `const` of an object no longer
    // says what it holds when the config is read.
    const declared = new Map<string, Expression>();
    const holds = new Map<string, string[]>();
    const changed: string[] = [];

    const held = (node: Expression): string[] => {
      const value = unwrap(node);
      const name = value.type === 'Identifier' || value.type === 'MemberExpression' ? rootName(value) : undefined;
      const [argument] = value.type === 'CallExpression' && this.isDefineConfig(value) ? value.arguments : [];

      if (value.type === 'ObjectExpression') {
        return value.properties.flatMap((property) => held(property.type === 'SpreadElement' ? property.argument : property.value));
      }

      if (value.type === 'ArrayExpression') {
        return value.elements.flatMap((element) => (element === null ? [] : held(element.type === 'SpreadElement' ? element.argument : element)));
      }

      if (value.type === 'ConditionalExpression') {
        return [...held(value.consequent), ...held(value.alternate)];
      }

      if (value.type === 'LogicalExpression') {
        return [...held(value.left), ...held(value.right)];
      }

      return name !== undefined ? [name] : argument !== undefined && argument.type !== 'SpreadElement' ? held(argument) : [];
    };

    const changeRoot = (node: Expression | AssignmentTarget): void => {
      const name = rootName(node);

      if (name !== undefined) {
        changed.push(name);
      }
    };

    const changeCall = (call: CallExpression | NewExpression): void => {
      if (unwrap(call.callee).type === 'MemberExpression') {
        changeRoot(call.callee);
      }

      if (call.type === 'NewExpression' || !this.isDefineConfig(call)) {
        call.arguments.forEach((argument) => changed.push(...held(argument.type === 'SpreadElement' ? argument.argument : argument)));
      }
    };

    visit(program, {
      VariableDeclarator({ id, init }) {
        if (init !== null && id.type === 'Identifier') {
          holds.set(id.name, held(init));
        } else if (init !== null) {
          changed.push(...held(init));
        }
      },
      VariableDeclaration({ kind, declarations }) {
        for (const { id, init } of declarations) {
          if (kind === 'const' && id.type === 'Identifier' && init !== null) {
            declared.set(id.name, init);
          }
        }
      },
      AssignmentExpression({ left, right }) {
        changeRoot(left);
        changed.push(...held(right));
      },
      UpdateExpression({ argument }) {
        changeRoot(argument);
      },
      UnaryExpression({ operator, argument }) {
        if (operator === 'delete') {
          changeRoot(argument);
        }
      },
      CallExpression: changeCall,
      NewExpression: changeCall,
    });

    for (const name of changed) {
      if (!this.changed.has(name)) {
        this.changed.add(name);
        changed.push(...(holds.get(name) ?? []));
      }
    }

    for (const [name, init] of declared) {
      const value = unwrap(init);
      const [argument] = value.type === 'CallExpression' && this.isDefineConfig(value) ? value.arguments : [];
      const object = argument !== undefined && argument.type !== 'SpreadElement' ? unwrap(argument) : value;

      if (this.bindings.get(name) === 1 && !(this.changed.has(name) && (object.type === 'ObjectExpression' || object.type === 'ArrayExpression'))) {
        this.constants.set(name, init);
      }
    }
  }

  /** Whether `call` is a call of `defineConfig()`, which returns its argument. */
  private isDefineConfig(call: CallExpression): boolean {
    return call.callee.type === 'Identifier' && this.imported(call.callee.name, ['vite', 'vitest/config']) === 'defineConfig';
  }

  /** The export of one of `modules` the module imports as `local`, which it binds nowhere else. */
  private imported(local: string, modules: readonly string[]): string | undefined {
    const found = this.imports.get(local);
    return found !== undefined && modules.includes(found.module) && this.bindings.get(local) === 1 ? found.name : undefined;
  }

  /** Whether `node` is the global `name`, which the module never binds, such as `__dirname`. */
  private isGlobal(node: Expression, name: string): boolean {
    return node.type === 'Identifier' && node.name === name && !this.bindings.has(name);
  }

  /**
   * The literal value of the `const` the relative module the module imports
   * as `local` exports, which the module never changes. Undefined for any
   * other, and for a specifier that may name more than one file.
   */
  private importedConstant(local: string): Expression | undefined {
    const found = this.imports.get(local);

    if (found === undefined || !found.module.startsWith('.') || this.bindings.get(local) !== 1 || this.changed.has(local)) {
      return undefined;
    }

    const base = path.resolve(this.directory, found.module);
    const files = [base, ...MODULE_EXTENSIONS.map((extension) => `${base}${extension}`)].filter((candidate) => this.host.isFile(candidate));
    const [file] = files;
    const program = files.length === 1 && file !== undefined ? parseScript(file, this.host.text(file)) : undefined;
    const bindings = program === undefined ? undefined : bindingCounts(program);
    const module = program === undefined || bindings === undefined || file === undefined ? undefined : new ConfigModule(program, bindings, file, this.host);
    const exported = program?.body.some((statement) => statement.type === 'ExportNamedDeclaration' && statement.declaration?.type === 'VariableDeclaration' && statement.declaration.declarations.some(({ id }) => id.type === 'Identifier' && id.name === found.name));
    const value = exported === true ? module?.constants.get(found.name) : undefined;

    if (value === undefined || file === undefined || !isLiteralTree(value)) {
      return undefined;
    }

    this.inputs.add(file);
    return value;
  }

  /** `node` without parentheses and type wrappers, through each constant it names. */
  value(node: Expression): Expression {
    let current = unwrap(node);

    for (let depth = 0; depth < 8; depth += 1) {
      const constant = current.type === 'Identifier' ? (this.constants.get(current.name) ?? this.importedConstant(current.name)) : undefined;

      if (constant === undefined) {
        return current;
      }

      current = unwrap(constant);
    }

    return current;
  }

  /**
   * The objects the default export may configure: an object, one
   * `defineConfig()` wraps, or each one a function may return, through
   * `if` branches, after only declarations and expressions.
   */
  defaultConfigs(): ObjectExpression[] | undefined {
    const statement = this.program.body.find((candidate) => candidate.type === 'ExportDefaultDeclaration');
    const declaration = statement?.type === 'ExportDefaultDeclaration' ? statement.declaration : undefined;

    if (declaration === undefined || declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration' || declaration.type === 'TSInterfaceDeclaration' || declaration.type === 'TSDeclareFunction') {
      return undefined;
    }

    const configs: ObjectExpression[] = [];
    let pending: Expression[] = [declaration];

    for (let depth = 0; pending.length > 0; depth += 1) {
      const next: Expression[] = [];

      for (const node of depth < 4 ? pending : []) {
        const value = this.value(node);
        const [argument] = value.type === 'CallExpression' ? value.arguments : [];
        const body = value.type === 'ArrowFunctionExpression' || value.type === 'FunctionExpression' ? value.body : undefined;
        const returns = body === undefined || body === null ? undefined : body.type === 'BlockStatement' ? returnsOf(body.body) : [body];

        if (value.type === 'ObjectExpression') {
          configs.push(value);
        } else if (value.type === 'CallExpression' && value.arguments.length === 1 && argument !== undefined && argument.type !== 'SpreadElement' && this.isDefineConfig(value)) {
          next.push(argument);
        } else if (returns !== undefined) {
          next.push(...returns);
        } else {
          return undefined;
        }
      }

      if (depth >= 4) {
        return undefined;
      }

      pending = next;
    }

    return configs;
  }

  /**
   * The value of the property `key` of `object`: `missing` without one,
   * and undefined when a spread or computed key this cannot read may set
   * it. An inline object spread counts as its properties.
   */
  property(object: ObjectExpression, key: string): Expression | 'missing' | undefined {
    let found: Expression | 'missing' | undefined = 'missing';

    for (const property of object.properties) {
      const name = keyOf(property);

      if (property.type === 'SpreadElement') {
        const spread = this.value(property.argument);
        const value = spread.type === 'ObjectExpression' ? this.property(spread, key) : undefined;
        found = value === 'missing' ? found : value;
      } else if (name === undefined) {
        found = undefined;
      } else if (name === key) {
        found = property.kind === 'init' && !property.method ? property.value : undefined;
      }
    }

    return found;
  }

  /** The value at `keys` under `object`, read as `property` reads each, through inline objects. */
  path(object: ObjectExpression, keys: readonly string[]): Expression | 'missing' | undefined {
    let current: Expression = object;

    for (const key of keys) {
      const container = this.value(current);
      const value = container.type === 'ObjectExpression' ? this.property(container, key) : undefined;

      if (value === undefined || value === 'missing') {
        return value;
      }

      current = value;
    }

    return current;
  }

  /**
   * The absolute path `node` names: a string relative to the package,
   * `__dirname`, `__filename`, their `import.meta` forms, a `resolve()`,
   * `join()` or `dirname()` of `node:path` over those, or a
   * `fileURLToPath()` of `import.meta.url` or of `new URL(string,
   * import.meta.url)`. The build runs from the package's directory, where
   * its config is, so a relative string is from that directory.
   */
  file(node: Expression): string | undefined {
    const value = this.value(node);
    const text = literal(value);

    if (text !== undefined) {
      return path.resolve(this.directory, text);
    }

    if (this.isGlobal(value, '__dirname') || isMeta(value, 'dirname')) {
      return this.directory;
    }

    if (this.isGlobal(value, '__filename') || isMeta(value, 'filename')) {
      return this.configFile;
    }

    if (value.type !== 'CallExpression' || value.optional) {
      return undefined;
    }

    const { callee } = value;
    const pathModules = ['path', 'node:path'];
    const namespace = callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' ? this.imported(callee.object.name, pathModules) : undefined;
    const method = callee.type === 'Identifier' ? this.imported(callee.name, pathModules) : callee.type === 'MemberExpression' && !callee.computed && (namespace === 'default' || namespace === '*') ? callee.property.name : undefined;
    const parts = value.arguments.map((argument) => (argument.type === 'SpreadElement' ? undefined : (literal(this.value(argument)) ?? this.file(argument))));
    const [first] = value.arguments;
    const directory = parts.length === 1 && first !== undefined && first.type !== 'SpreadElement' ? this.file(first) : undefined;

    if (method === 'resolve' || method === 'join') {
      return parts.every((part) => part !== undefined) ? (method === 'join' ? path.resolve(this.directory, path.join(...parts)) : path.resolve(this.directory, ...parts)) : undefined;
    }

    if (method === 'dirname') {
      return directory === undefined ? undefined : path.dirname(directory);
    }

    const url = first === undefined || first.type === 'SpreadElement' ? undefined : this.value(first);
    const [relative, base] = url?.type === 'NewExpression' && this.isGlobal(url.callee, 'URL') ? url.arguments : [];
    const relativeText = relative === undefined || relative.type === 'SpreadElement' ? undefined : literal(this.value(relative));
    const target = url !== undefined && isMeta(url, 'url') ? this.configFile : base !== undefined && base.type !== 'SpreadElement' && isMeta(base, 'url') && relativeText !== undefined ? path.resolve(this.directory, relativeText) : undefined;
    return callee.type === 'Identifier' && this.imported(callee.name, ['url', 'node:url']) === 'fileURLToPath' ? target : undefined;
  }

  /**
   * The entries of an `input` or a library `entry`: each key of an inline
   * object with its file, or a file or an inline array of files, each
   * named by its file name without the extension. Undefined when an entry
   * cannot be read.
   */
  entries(node: Expression): Map<string, Entry> | undefined {
    const value = this.value(node);
    const entries = new Map<string, Entry>();

    if (value.type === 'ObjectExpression') {
      return this.objectEntries(value, entries) ? entries : undefined;
    }

    const files = value.type === 'ArrayExpression' ? value.elements.map((element) => (element === null || element.type === 'SpreadElement' ? undefined : this.file(element))) : [this.file(value)];

    for (const file of files) {
      if (file === undefined) {
        return undefined;
      }

      entries.set(path.basename(file, path.extname(file)), { file, overridable: false });
    }

    return entries;
  }

  /**
   * Adds the entries of `object` to `entries`, marking each that a later
   * spread this cannot read may replace. False when an entry, or a
   * computed key, cannot be read.
   */
  private objectEntries(object: ObjectExpression, entries: Map<string, Entry>): boolean {
    for (const property of object.properties) {
      if (property.type === 'SpreadElement') {
        const spread = this.value(property.argument);

        if (spread.type !== 'ObjectExpression') {
          entries.forEach((entry) => {
            entry.overridable = true;
          });
        } else if (!this.objectEntries(spread, entries)) {
          return false;
        }

        continue;
      }

      const name = keyOf(property);
      const file = property.kind === 'init' && !property.method ? this.file(property.value) : undefined;

      if (name === undefined || file === undefined) {
        return false;
      }

      entries.set(name, { file, overridable: false });
    }

    return true;
  }

  /**
   * The file names a library `fileName` gives each entry: a string with
   * each library extension, or what an arrow function returns from its
   * entry name parameter, holding `[name]` at most once. Undefined when
   * it may name any file.
   */
  libraryNames(node: Expression): readonly string[] | undefined {
    const value = this.value(node);
    const text = literal(value);

    if (text !== undefined) {
      return LIBRARY_EXTENSIONS.map((extension) => `${text}${extension}`);
    }

    if (value.type !== 'ArrowFunctionExpression' || value.body.type === 'BlockStatement') {
      return undefined;
    }

    const [, entry] = value.params;
    const entryName = entry?.type === 'Identifier' && this.bindings.get(entry.name) === 1 ? entry.name : undefined;
    const names = stringValues(value.body, (name) => (name === entryName ? ['[name]'] : undefined));
    return names?.every((name) => name.split('[name]').length <= 2 && !/\[(?!name\])/u.test(name)) === true ? names : undefined;
  }

  /** The `resolve.alias` object of `config`, or undefined for one this cannot read. */
  private aliases(config: ObjectExpression): ObjectExpression['properties'] | undefined {
    const alias = this.path(config, ['resolve', 'alias']);
    const object = alias === undefined || alias === 'missing' ? undefined : this.value(alias);
    return alias === 'missing' ? [] : object?.type === 'ObjectExpression' ? object.properties : undefined;
  }

  /** Whether an alias of `resolve.alias` may rewrite a relative specifier: one keyed by `.` or `/`, or one this cannot read. */
  relativeAliases(config: ObjectExpression): boolean {
    const aliases = this.aliases(config);

    return (
      aliases === undefined ||
      aliases.some((property) => {
        const name = keyOf(property);
        return name === undefined || name.startsWith('.') || name.startsWith('/');
      })
    );
  }

  /**
   * Whether each alias of `resolve.alias` leads to a path in the package,
   * whose files count as inputs. One to a package name, or another path,
   * may lead to a file of another package.
   */
  aliasesInside(config: ObjectExpression): boolean {
    return (
      this.aliases(config)?.every((property) => {
        const value = property.type === 'SpreadElement' || property.kind !== 'init' || property.method ? undefined : property.value;
        const text = value === undefined ? undefined : literal(this.value(value));
        const target = value === undefined || (text !== undefined && !text.startsWith('.') && !path.isAbsolute(text)) ? undefined : this.file(value);
        return target !== undefined && (target === this.directory || isStrictlyInside(this.directory, target));
      }) === true
    );
  }
}

/** The output names of each Rollup output `output` lists, `''` for one without, or undefined when one cannot be read. */
function outputNames(config: ConfigModule, output: Expression | 'missing'): string[] | undefined {
  if (output === 'missing') {
    return [''];
  }

  const value = config.value(output);
  const items = value.type === 'ObjectExpression' ? [value] : value.type === 'ArrayExpression' ? value.elements : [null];
  const names: string[] = [];

  for (const item of items) {
    const object = item === null || item.type === 'SpreadElement' ? undefined : config.value(item);
    const named = object?.type !== 'ObjectExpression' || config.property(object, 'dir') !== 'missing' ? undefined : config.property(object, 'entryFileNames');
    const name = named === 'missing' ? '' : named === undefined ? undefined : literal(config.value(named));

    // A name may hold no placeholder but `[name]`, such as `[hash]`.
    if (name === undefined || (name !== '' && (name.split('[name]').length !== 2 || /\[(?!name\])/u.test(name)))) {
      return undefined;
    }

    names.push(name);
  }

  return names;
}

/**
 * The entries of the Vite config `object`, `build.rollupOptions.input`
 * (or `rolldownOptions`), or else the library `entry`, with the output
 * files they are written to in `build.outDir`: each output's
 * `entryFileNames`, or for an output without one, the library's
 * `fileName`. Vite's default output names depend on the format and the
 * package, so a bundle whose output names cannot be read may write its
 * entries to any file. A config that sets `root`, an environment, or an
 * SSR entry names nothing, as one without entries does.
 */
function viteBundle(config: ConfigModule, object: ObjectExpression, file: string, directory: string): Bundle | undefined {
  if (['root', 'environments', 'builder'].some((key) => config.property(object, key) !== 'missing')) {
    return undefined;
  }

  const outDir = config.path(object, ['build', 'outDir']);
  const out = outDir === 'missing' ? path.join(directory, 'dist') : outDir === undefined ? undefined : config.file(outDir);
  const rollup = config.path(object, ['build', 'rollupOptions']);
  const rolldown = config.path(object, ['build', 'rolldownOptions']);
  const options = rollup === 'missing' ? rolldown : rolldown === 'missing' ? rollup : undefined;
  const optionsObject = options === undefined || options === 'missing' ? undefined : config.value(options);
  const read = (key: string): Expression | 'missing' | undefined => (options === 'missing' ? 'missing' : optionsObject?.type === 'ObjectExpression' ? config.property(optionsObject, key) : undefined);
  const input = read('input');
  const output = read('output');
  const library = config.path(object, ['build', 'lib']);
  const libraryObject = library === 'missing' || library === undefined ? undefined : config.value(library);
  const entry = libraryObject?.type === 'ObjectExpression' ? config.property(libraryObject, 'entry') : undefined;
  const fileName = libraryObject?.type === 'ObjectExpression' ? config.property(libraryObject, 'fileName') : undefined;
  const ssr = config.path(object, ['build', 'ssr']);
  const ssrValue = ssr === 'missing' || ssr === undefined ? ssr : config.value(ssr);
  const entries = input === undefined ? undefined : input !== 'missing' ? config.entries(input) : entry === undefined || entry === 'missing' ? undefined : config.entries(entry);

  if (entries === undefined || library === undefined || !(ssrValue === 'missing' || (ssrValue?.type === 'Literal' && typeof ssrValue.value === 'boolean'))) {
    return undefined;
  }

  // Vite names an object entry's output by its key without a `fileName`,
  // and other entries by the package's name.
  const names = output === undefined ? undefined : outputNames(config, output);
  const isObjectEntry = entry !== undefined && entry !== 'missing' && config.value(entry).type === 'ObjectExpression';
  const libraryFiles = library === 'missing' || fileName === undefined ? undefined : fileName !== 'missing' ? config.libraryNames(fileName) : isObjectEntry ? LIBRARY_EXTENSIONS.map((extension) => `[name]${extension}`) : undefined;
  const files = names?.includes('') === true ? (libraryFiles === undefined ? undefined : [...names.filter((name) => name !== ''), ...libraryFiles]) : names;

  if (!config.aliasesInside(object)) {
    entries.forEach((found) => {
      found.overridable = true;
    });
  }

  return { configs: [file, ...config.inputs], patterns: out === undefined ? undefined : files?.map((name) => path.join(out, name)), entries, relativeAliases: config.relativeAliases(object) };
}


/** The compile of `tsc` with `args` in `directory`: null for one that emits no JavaScript, and undefined for one this cannot read. */
function readCompile(directory: string, args: readonly string[], host: BuildHost): Compile | null | undefined {
  const project = args.length === 2 && (args[0] === '-p' || args[0] === '--project') ? args[1] : undefined;
  const target = path.resolve(directory, project ?? 'tsconfig.json');
  const config = host.isFile(target) ? target : path.join(target, 'tsconfig.json');

  if ((args.length > 0 && project === undefined) || !host.isFile(config)) {
    return undefined;
  }

  let options: TsConfigJsonResolved['compilerOptions'];

  try {
    options = host.tsconfig(config).compilerOptions;
  } catch {
    // get-tsconfig throws for an `extends` it cannot find, such as a
    // shared config package that is not installed, which may set where
    // the compile writes, so the package's build is unknown.
    return undefined;
  }

  if (options?.noEmit === true || options?.emitDeclarationOnly === true) {
    return null;
  }

  return options?.outDir === undefined || options.rootDir === undefined ? undefined : { config, outDir: path.resolve(path.dirname(config), options.outDir), rootDir: path.resolve(path.dirname(config), options.rootDir), allowJs: options.allowJs === true };
}

/** What the `build` script `script` of the package in `directory` builds with Vite and `tsc`, or undefined when a command of it cannot be read. */
function readBuild(directory: string, script: string, host: BuildHost): Build | undefined {
  const bundles: Bundle[] = [];
  const compiles: Compile[] = [];

  for (const command of script.split(/&&|;/u)) {
    const [tool, ...args] = command
      .trim()
      .split(/\s+/u)
      .filter((word) => !ENV_ASSIGNMENT.test(word) && word !== 'cross-env');

    if (tool === 'cd' || tool === 'pushd' || command.includes('|')) {
      return undefined;
    }

    if (tool === 'vite') {
      const file = VITE_CONFIGS.map((name) => path.join(directory, name)).find((candidate) => host.isFile(candidate));
      const plain = args[0] === 'build' && (args.length === 1 || (args.length === 3 && (args[1] === '--mode' || args[1] === '-m')));
      const program = file === undefined || !plain ? undefined : parseScript(file, host.text(file));
      const bindings = program === undefined ? undefined : bindingCounts(program);
      const module = file === undefined || program === undefined || bindings === undefined ? undefined : new ConfigModule(program, bindings, file, host);
      const found = file === undefined || module === undefined ? undefined : module.defaultConfigs()?.map((object) => viteBundle(module, object, file, directory));

      if (found === undefined || found.length === 0 || found.includes(undefined)) {
        return undefined;
      }

      bundles.push(...found.filter((bundle) => bundle !== undefined));
    }

    if (tool === 'tsc') {
      const compile = readCompile(directory, args, host);

      if (compile === undefined) {
        return undefined;
      }

      if (compile !== null) {
        compiles.push(compile);
      }
    }
  }

  return { bundles, compiles };
}

/** The builds of the workspace packages, each read once per analysis. */
export class PackageBuilds {
  private readonly builds = new Map<string, Build | undefined>();

  constructor(private readonly host: BuildHost) {}

  /** What the `build` script of `scripts`, for the package in `directory`, builds, or undefined without one this reads. */
  private buildOf(directory: string, scripts: unknown): Build | undefined {
    if (!this.builds.has(directory)) {
      const script: unknown = typeof scripts === 'object' && scripts !== null ? Object.getOwnPropertyDescriptor(scripts, 'build')?.value : undefined;
      this.builds.set(directory, typeof script === 'string' ? readBuild(directory, script, this.host) : undefined);
    }

    return this.builds.get(directory);
  }

  /**
   * The sources the `build` script of the package in `directory`, whose
   * manifest declares `scripts`, compiles into `output`: undefined when
   * the build cannot be read or names no source of `output`, which may
   * then come from anywhere in the package.
   */
  sourcesOf(directory: string, scripts: unknown, output: string): BuildSources | undefined {
    const build = this.buildOf(directory, scripts);
    const sources = new Set<string>();
    const configs = new Set<string>();
    let overridable = false;

    for (const bundle of build?.bundles ?? []) {
      const entries = (bundle.patterns ?? ['[name]']).flatMap((pattern) => {
        const [prefix = '', suffix = ''] = pattern.split('[name]');
        const name = output.slice(prefix.length, output.length - suffix.length).split(path.sep).join('/');

        if (bundle.patterns === undefined || pattern === output) {
          return [...bundle.entries.values()];
        }

        const entry = pattern.includes('[name]') && output.length > prefix.length + suffix.length && output.startsWith(prefix) && output.endsWith(suffix) ? bundle.entries.get(name) : undefined;
        return entry === undefined ? [] : [entry];
      });

      for (const entry of entries) {
        sources.add(entry.file);
        bundle.configs.forEach((config) => configs.add(config));
        overridable ||= entry.overridable;
      }
    }

    for (const compile of build?.compiles ?? []) {
      const extension = path.extname(output);
      const from = output.startsWith(`${compile.outDir}${path.sep}`) ? COMPILED_FROM[extension] : undefined;
      const stem = path.join(compile.rootDir, path.relative(compile.outDir, output).slice(0, -extension.length));

      for (const source of from === undefined ? [] : [...from.typescript, ...(compile.allowJs ? from.javascript : [])].map((candidate) => `${stem}${candidate}`)) {
        if (this.host.isFile(source)) {
          sources.add(source);
          configs.add(compile.config);
        }
      }
    }

    return sources.size === 0 ? undefined : { sources: [...sources], configs: [...configs], overridable };
  }

  /**
   * Whether a relative import in the package in `directory` that names no
   * file names no module either: its `build` script builds with Vite, and
   * no alias may rewrite a relative specifier.
   */
  relativeImportsPlain(directory: string, scripts: unknown): boolean {
    const bundles = this.buildOf(directory, scripts)?.bundles ?? [];
    return bundles.length > 0 && bundles.every((bundle) => !bundle.relativeAliases);
  }
}
