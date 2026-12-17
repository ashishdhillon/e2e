/**
 * The module graph result reuse reads: what each file imports, found by
 * parsing it and resolved the way TypeScript and the bundlers resolve it,
 * with a hash of each file's content. A package under node_modules ends the
 * walk, since the lockfile stands for it, as does one a manifest declares
 * from the registry when it is not installed. A workspace package, linked
 * from elsewhere or found by the workspace's package globs, is followed into
 * its files, with its manifest.
 */

import { type Dirent, globSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveModulePath } from 'exsolve';
import type { ParseResult } from 'oxc-parser';
import { createPathsMatcher, getTsconfig, parseTsconfig, type PathsMatcher } from 'get-tsconfig';
import { parse as parseYaml, parseAllDocuments } from 'yaml';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside } from '@e2e-dev/core/lib/internal/paths';
import { oxcParser } from '../../config/typescript.ts';
import { PackageBuilds } from './build-entries.ts';
import { aliasesRequire, contextCall, importContexts, MAY_REQUIRE } from './contexts.ts';
import { type Demand, type ModuleExports, needed, readExports } from './exports.ts';
import type { GraphCache } from './graph-cache.ts';
import { Guard } from './guard.ts';
import { type RequestExport, serverRequests } from './requests.ts';
import { constantLookup, stringConstants, stringValues } from './string-values.ts';
import { visit } from './visit.ts';

/** The files a set of entries reaches through their imports. */
export type Closure = {
  /** The entries and every file they reach, absolute. */
  readonly files: ReadonlySet<string>;
  /**
   * Whether a project or repository file imports a module this cannot find,
   * a path that names no file included, or one it names only at runtime,
   * such as `import(name)`. A bundler may find a file this does not, through
   * an alias, a loader, or a Sass partial. A file outside both, such as a
   * workspace package's build or a package outside the repository, does not
   * count: the repository's files could not stand in for what it loads.
   */
  readonly unknown: boolean;
  /** First file with an unresolved import, for --explain. */
  readonly unresolved?: string | undefined;
  /**
   * The hash of each file reached for some of its exports alone, absolute,
   * in place of its content hash: of the statements those exports need, as
   * `exports.ts` reads them. A file without one counts whole.
   */
  readonly hashes?: ReadonlyMap<string, string>;
  /**
   * The exports each file of `hashes` is reached for, whose statements its
   * hash covers: an entry's own closure has it, and `merge` leaves it out.
   */
  readonly demands?: ReadonlyMap<string, Demand>;
  /**
   * The files of `files` that count whole without the closure following
   * their imports, such as the rest of a workspace package whose build the
   * closure follows into its entries: nothing shows they load.
   */
  readonly inputs?: ReadonlySet<string>;
};

/**
 * What one file imports, resolved, with the specifiers that lead to no file
 * this follows (`externals`), and the files that count whole without being
 * followed (`inputs`), such as the rest of a workspace package whose build
 * this follows into its entries.
 */
type Edges = {
  readonly files: readonly string[];
  readonly externals: readonly string[];
  readonly inputs: readonly (readonly string[])[];
  /** The files of `files` a bundler context may load, which count with every export. */
  readonly whole: readonly string[];
  readonly unknown: boolean;
};

/**
 * What loads the modules of a closure, which decides how an import the
 * module names only at runtime or a missing path counts. `bundler` is
 * webpack or Turbopack building the project's app, which bundles an
 * `import()` built from a static directory as a context of the files that
 * match it. `node` is Node loading a module unbundled, such as a test
 * file, which resolves a relative path from the filesystem alone. Without
 * one, neither is assumed.
 */
export type Loader = 'bundler' | 'node';

/** What a module needs for the exports read of it: the hash of the statements they need, and each file it imports with the exports read of it. */
type Reads = {
  readonly hash: string;
  readonly files: readonly (readonly [string, Demand])[];
};

/** Where one import leads: the project files to follow (none for a package or a built-in), or a module this cannot find. */
type Resolution = readonly string[] | 'unknown';

/** The fields of a package.json this reads, unchecked until read. */
type PackageManifest = {
  readonly name?: unknown;
  readonly exports?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly browser?: unknown;
  readonly imports?: unknown;
  readonly workspaces?: unknown;
  readonly scripts?: unknown;
  readonly dependencies?: unknown;
  readonly devDependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly optionalDependencies?: unknown;
};

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** A dependency version that names files on disk rather than a registry or git package, which the lockfile cannot stand for. */
const LOCAL_DEPENDENCY = /^(?:(?:workspace|file|link|portal):|\.{0,2}\/|~\/)/u;

/** A version the pnpm lockfile gives a package from the registry, as `1.2.3` or `1.2.3(react@19.0.0)`, rather than a path, a link, or a URL. */
const REGISTRY_VERSION = /^\d+\.\d+\.\d+[^:(]*(?:\(.*\))?$/u;

/** A local dependency version that names a package tarball, whose path it captures. */
const TARBALL_DEPENDENCY = /^(?:file:)?((?:\.{0,2}\/)?[^:]+\.(?:tgz|tar\.gz|tar))$/u;

const SCRIPT_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts'];

const RESOLVED_EXTENSIONS = [...SCRIPT_EXTENSIONS, '.json', '.mdx'];

/** The TypeScript files an import written with a JavaScript extension may name. */
const TYPESCRIPT_SWAPS: Readonly<Partial<Record<string, readonly string[]>>> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

const STYLE_EXTENSIONS = ['.css', '.scss', '.sass', '.less'];

/**
 * A package picks its files by condition, and Next.js builds each module for
 * the server, for React Server Components, and for the browser, so a package
 * import counts every file one of these picks. Each is resolved for `import`
 * and for `require` apart: given both, a package's `exports` picks whichever
 * it lists first, and the other file would go unseen.
 */
const CONDITION_SETS = [['node'], ['react-server', 'node'], ['browser']].flatMap((environment) =>
  ['import', 'require'].map((kind) => [...environment, kind, 'default']),
);

/**
 * The conditions `CONDITION_SETS` picks files by, and `types`, which picks
 * none a runtime loads. A bundler may pick by any other, such as
 * `development` or `edge-light`, ahead of these.
 */
const MODELED_CONDITIONS = new Set([...CONDITION_SETS.flat(), 'types']);

/** A string literal with no escapes or interpolation, as an `import()` or `require()` argument. */
const PLAIN_STRING = /^(['"`])([^'"`\\$]+)\1$/u;

/** A stylesheet's `@import`, a Sass `@use` or `@forward`, a Tailwind CSS `@config`, `@plugin` or `@reference`, or a `url()`. */
const STYLE_REFERENCE = /@(?:import|use|forward|config|plugin|reference)\s+(?:url\(\s*)?['"]?([^'")\s;]+)|url\(\s*['"]?([^'")\s]+)/gu;

/**
 * A stylesheet's block comment, which references nothing, or a quoted
 * string, matched first so a `/*` inside one starts no comment.
 */
const STYLE_COMMENT = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\//gu;

/** A stylesheet reference to no file: a URL with a scheme (`data:`, `https:`), a protocol-relative URL, a fragment, or a value built at runtime (`var(--image)`). */
const STYLE_NON_FILE = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)|\(/iu;

/** The file references a stylesheet contributes to the graph, in source order. */
export function styleReferences(source: string): string[] {
  const references = [...source.replace(STYLE_COMMENT, (match, string: string | undefined) => string ?? ' ').matchAll(STYLE_REFERENCE)].map((match) => match[1] ?? match[2] ?? '');
  return references.filter((reference) => reference !== '' && !STYLE_NON_FILE.test(reference));
}

const requireStyleParser = createRequire(import.meta.url);

/** Normalize only formatting between CSS rules and declarations. Selector spacing, custom property values and cascade order all matter. */
export function stylesheetHash(source: string): string | undefined {
  const { parse, CssSyntaxError }: typeof import('postcss') = requireStyleParser('postcss');

  try {
    const root = parse(source);

    if (!root.raws.after?.trim()) {
      root.raws.after = '';
    }

    root.walk((node) => {
      if (node.type === 'comment' && !/[!@#]|postcss|autoprefixer|purgecss|cssnano|tailwind/iu.test(node.text)) {
        node.remove();
        return;
      }

      if (!node.raws.before?.trim()) {
        node.raws.before = '';
      }

      if (node.type === 'rule' || node.type === 'atrule') {
        if (!node.raws.after?.trim()) {
          node.raws.after = '';
        }

        if (!node.raws.between?.trim()) {
          node.raws.between = '';
        }
      } else if (node.type === 'decl' && !node.prop.startsWith('--') && /^\s*:\s*$/u.test(node.raws.between ?? '')) {
        node.raws.between = ':';
      }
    });

    return sha256Hex(root.toString());
  } catch (error) {
    if (error instanceof CssSyntaxError) {
      return undefined;
    }

    throw error;
  }
}

const MDX_IMPORT = /^\s*(?:import|export)\b[^'"\n]*?['"]([^'"\n]+)['"]/gmu;

/**
 * A query or fragment a bundler reads as options for the module, such as
 * `?raw`, which names no other file. A `#` that starts a specifier names
 * one of the package's `imports` instead.
 */
const RESOURCE_QUERY = /(?<=.)[?#].*$/su;

const PATH_SPECIFIER = /^(?:\.{1,2}(?:\/|$)|\/|file:)/u;

const RELATIVE_SPECIFIER = /^\.{1,2}\//u;

/** A relative directory specifier, as a context's directory may be: `.`, `..`, or one under either. */
const RELATIVE_DIRECTORY = /^\.{1,2}(?:\/|$)/u;

/**
 * A test, spec, or story file, by its path within its package: a build
 * leaves one out unless a module it builds imports it.
 */
const TEST_LIKE_FILE = /(?:^|\/)__tests__\/|\.(?:test|spec|stories)\.[^/]+$/u;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

const PACKAGE_NAME = /^(@[^/]+\/[^/]+|[^/]+)/u;

/** `export {}` with nothing but space or comments around and between its braces, as `export {} from './x'` starts. */
const EMPTY_EXPORT = /\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\}/u;

/** The demand of a module that is loaded and none of whose exports are read. */
const NO_EXPORTS: Demand = new Set();

/** The language oxc parses a script with the extension `extension` as. */
function scriptLang(extension: string): 'tsx' | 'ts' | 'jsx' {
  return extension === '.tsx' ? 'tsx' : extension.endsWith('ts') ? 'ts' : 'jsx';
}

/** Whether `file` is inside a node_modules directory, which the lockfile stands for. */
function isInstalled(file: string): boolean {
  return file.split(path.sep).includes('node_modules');
}

/**
 * `content` as text, read by its byte order mark: UTF-16 in either byte
 * order, else UTF-8 without the mark. Undefined for UTF-16 of an odd length,
 * which no text is. The hash is of the bytes, so this changes no digest.
 */
export function decode(content: Buffer): string | undefined {
  const utf16 = content[0] === 0xff && content[1] === 0xfe ? 'le' : content[0] === 0xfe && content[1] === 0xff ? 'be' : undefined;

  if (utf16 === undefined) {
    return content.toString('utf8').replace(/^\uFEFF/u, '');
  }

  if (content.length % 2 !== 0) {
    return undefined;
  }

  const units = Buffer.from(content.subarray(2));
  return (utf16 === 'be' ? units.swap16() : units).toString('utf16le');
}

/**
 * The requests a bundler context matches the file at `key`, as `./name`,
 * by: the key itself, without its extension, under the JavaScript name a
 * TypeScript file answers to, and, for an index file, as its directory.
 */
function contextKeys(key: string): string[] {
  const extension = path.posix.extname(key);
  const stem = key.slice(0, key.length - extension.length);
  const swapped = Object.entries(TYPESCRIPT_SWAPS).flatMap(([javascript, typescript]) => (typescript?.includes(extension) === true ? [`${stem}${javascript}`] : []));
  return [key, stem, ...swapped, ...(path.posix.basename(stem) === 'index' ? [path.posix.dirname(stem), `${path.posix.dirname(stem)}/`] : [])];
}

/** Whether a file is a TypeScript declaration file, which no bundler loads as a module. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;

/**
 * A get-tsconfig cache key and the path it names: an fs call with its
 * arguments, or a package.json an `extends` resolved through.
 */
const TSCONFIG_READ = /^(?:(?:existsSync|statSync|realpathSync):(.+)|readFileSync:(.+):utf8|resolveFromPackageJsonPath:(.+?[/\\]package\.json):.*)$/u;

/** Whether `value`, a package's `exports` or `imports`, picks a file by a condition `MODELED_CONDITIONS` leaves out. */
function hasUnmodeledCondition(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasUnmodeledCondition);
  }

  if (typeof value !== 'object' || value === null) {
    return false;
  }

  return Object.entries(value).some(([key, target]) => (!key.startsWith('.') && !key.startsWith('#') && !MODELED_CONDITIONS.has(key)) || hasUnmodeledCondition(target));
}

/**
 * Whether an entry of a package's `imports` that may resolve `specifier`,
 * by its exact key or a `*` pattern, picks a file by a condition
 * `MODELED_CONDITIONS` leaves out.
 */
function importsUnmodeledCondition(imports: unknown, specifier: string): boolean {
  if (typeof imports !== 'object' || imports === null) {
    return false;
  }

  return Object.entries(imports).some(([key, target]) => {
    const star = key.indexOf('*');
    const matches = star === -1 ? key === specifier : specifier.startsWith(key.slice(0, star)) && specifier.endsWith(key.slice(star + 1));

    return matches && hasUnmodeledCondition(target);
  });
}

/**
 * The entry of a package's `exports` for `subpath` (`.` or `./name`), as
 * Node picks it: the exact key, else the `*` pattern with the longest
 * prefix, with the text its `*` matches. Undefined when none matches.
 */
function exportsEntry(exports: unknown, subpath: string): { readonly value: unknown; readonly star?: string } | undefined {
  const keyed = typeof exports === 'object' && exports !== null && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith('.'));
  const entries: [string, unknown][] = keyed ? Object.entries(exports) : [['.', exports]];
  const exact = entries.find(([key]) => key === subpath && !key.includes('*'));

  if (exact !== undefined) {
    return { value: exact[1] };
  }

  let best: { readonly value: unknown; readonly star: string; readonly prefix: number; readonly length: number } | undefined;

  for (const [key, value] of entries) {
    const [prefix = '', suffix, ...rest] = key.split('*');
    const matches = suffix !== undefined && rest.length === 0 && subpath.length >= key.length && subpath.startsWith(prefix) && subpath.endsWith(suffix);

    if (matches && (best === undefined || prefix.length > best.prefix || (prefix.length === best.prefix && key.length > best.length))) {
      best = { value, star: subpath.slice(prefix.length, subpath.length - suffix.length), prefix: prefix.length, length: key.length };
    }
  }

  return best;
}

/**
 * The path an `exports` entry picks for `conditions`, as Node picks it:
 * the first listed condition it matches, the first array item that picks
 * a path, with `star` in place of each `*`. Null when the entry excludes
 * it, and undefined when nothing matches.
 */
function exportTarget(value: unknown, conditions: readonly string[], star: string | undefined): string | null | undefined {
  if (typeof value === 'string') {
    return value.startsWith('./') ? value.replaceAll('*', star ?? '*') : undefined;
  }

  if (value === null) {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const target = exportTarget(item, conditions, star);

      if (target !== undefined) {
        return target;
      }
    }

    return undefined;
  }

  if (typeof value !== 'object') {
    return undefined;
  }

  for (const [condition, target] of Object.entries(value)) {
    const picked = condition === 'default' || conditions.includes(condition) ? exportTarget(target, conditions, star) : undefined;

    if (picked !== undefined) {
      return picked;
    }
  }

  return undefined;
}

/** The strings of `value` when it is an array, else none. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * What the module graph reads of a script: the specifiers it imports,
 * leaving out type-only imports, whether it loads a module it names only
 * at runtime or does not parse (`unknown`), and the paths its server
 * fetches and redirects request.
 */
export type ScriptImports = {
  readonly specifiers: readonly string[];
  readonly unknown: boolean;
  readonly requests: { readonly fetches: readonly string[]; readonly redirects: readonly string[] };
};

/** What the script `file` imports, as `ModuleGraph` reads it from `source`, with the parsed program. */
export function scriptImports(file: string, source: string, requestExports: readonly RequestExport[], rawTransfer: boolean): ScriptImports & Pick<ParseResult, 'program' | 'comments'> {
  const parsed = oxcParser().parseSync(file, source, { lang: scriptLang(path.extname(file)), rawTransfer });
  const { errors, module } = parsed;
  let unknown = errors.some((error) => error.severity === 'Error');
  const specifiers = [
    ...module.staticImports.filter((statement) => statement.entries.length === 0 || statement.entries.some((entry) => !entry.isType)).map((statement) => statement.moduleRequest.value),
    ...module.staticExports.flatMap((statement) => statement.entries.filter((entry) => !entry.isType).flatMap((entry) => entry.moduleRequest?.value ?? [])),
  ];

  let templated = false;
  let constants: ((name: string) => readonly string[] | undefined) | undefined;
  const lookup = (name: string): readonly string[] | undefined => (constants ??= constantLookup(stringConstants(parsed.program)))(name);

  for (const { moduleRequest } of module.dynamicImports) {
    const literal = PLAIN_STRING.exec(source.slice(moduleRequest.start, moduleRequest.end))?.[2];

    if (literal === undefined) {
      templated = true;
    } else {
      specifiers.push(literal);
    }
  }

  // An `import()` argument that is no plain string may still name its
  // module, such as a string with escapes, or one of a few, as a
  // conditional between strings or a template of string constants does.
  // Any other argument names its module only at runtime, even
  // `./locales/${locale}.json`: a bundler bounds it to a directory, but
  // Node, which may run a server or workspace module unbundled, does not.
  // The AST is read only for a file with such an argument: reading it
  // costs more.
  if (templated) {
    visit(parsed.program, {
      ImportExpression({ source: argument }) {
        const values = stringValues(argument, lookup);

        if (values === undefined) {
          unknown = true;
        } else {
          specifiers.push(...values);
        }
      },
    });
  }

  // The module record leaves out `require()`, TypeScript's
  // `import x = require()`, and webpack's context calls, so the AST is
  // read for them, only in a file whose text could hold one: reading the
  // AST costs more. A `require()` argument names its modules as an
  // `import()` one does, from the global `require` or Node's own that
  // `createRequire(import.meta.url)` declares. A context call, `require`
  // read in another way, such as an alias, or `createRequire` read in
  // another way may load any module: as unknown, the bundler walk reads
  // its context as `contexts.ts` does.
  if (MAY_REQUIRE.test(source) || source.includes('webpackContext')) {
    unknown ||= MAY_REQUIRE.test(source) && aliasesRequire(parsed.program);

    visit(parsed.program, {
      CallExpression(node) {
        const [argument] = node.arguments;

        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          const values = argument === undefined || argument.type === 'SpreadElement' ? undefined : stringValues(argument, lookup);

          if (values === undefined) {
            unknown = true;
          } else {
            specifiers.push(...values);
          }
        } else if (contextCall(node) !== undefined) {
          unknown = true;
        }
      },
      TSImportEqualsDeclaration({ importKind, moduleReference }) {
        if (importKind !== 'type' && moduleReference.type === 'TSExternalModuleReference') {
          specifiers.push(moduleReference.expression.value);
        }
      },
    });
  }

  // `export {} from './x'` loads its module for its side effects, but has
  // no export entries, so the module record leaves it out. The AST is read
  // only for a file whose text could hold one: reading it costs more.
  if (EMPTY_EXPORT.test(source)) {
    for (const statement of parsed.program.body) {
      if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type' && statement.declaration === null && statement.specifiers.length === 0 && statement.source !== null) {
        specifiers.push(statement.source.value);
      }
    }
  }

  return { specifiers, unknown, requests: serverRequests(parsed, source, specifiers, requestExports), program: parsed.program, comments: parsed.comments };
}

/** The module graph of one analysis: each file is read once, and hashed from that read. */
export class ModuleGraph {
  private readonly rawTransfer = oxcParser().rawTransferSupported();
  private readonly styles = new Map<string, string>();
  private readonly hashes = new Map<string, string | undefined>();
  private readonly edges = {
    bundler: new Map<string, Edges>(),
    node: new Map<string, Edges>(),
    default: new Map<string, Edges>(),
  };
  private readonly imports = new Map<string, { readonly specifiers: readonly string[]; readonly unknown: boolean }>();
  private readonly closures = new Map<string, Closure>();
  private readonly directories = new Map<string, ReadonlyMap<string, Dirent> | null>();
  private readonly directoryHashes = new Map<string, string>();
  private readonly targets = new Map<string, string[]>();
  private readonly fileKinds = new Map<string, 'file' | 'directory' | 'other'>();
  private readonly relativePaths = new Map<string, string>();
  private readonly packageBases = new Map<string, string>();
  private readonly packageResolutions = new Map<string, Resolution>();
  private readonly matchers = new Map<string, PathsMatcher | null | 'unreadable'>();
  private readonly tsconfigReads = new Map<string, unknown>();
  private tsconfigReadsSeen = 0;
  private readonly resolutions = new Map<string, unknown>();
  private readonly resolved = new Map<string, Resolution>();
  private readonly manifests = new Map<string, PackageManifest | null>();
  private workspace: ReadonlyMap<string, string> | undefined;
  private packageFiles: ReadonlyMap<string, readonly string[]> | undefined;
  private readonly requests = new Map<string, ScriptImports['requests']>();
  private readonly modules = new Map<string, ModuleExports | undefined>();
  private readonly reads = new Map<string, Map<string, Reads>>();
  private readonly wholePackages = new WeakSet<readonly string[]>();
  private readonly supplements = new WeakMap<readonly string[], readonly string[]>();
  private readonly contexts = new Map<string, readonly string[] | undefined>();
  private lockfile: object | null | undefined;
  private readonly trees = new Map<string, readonly string[] | undefined>();
  private readonly builds = new PackageBuilds({ isFile: (file) => this.isFile(file), text: (file) => this.text(file), tsconfig: (file) => this.parseTsconfig(file) });
  private readonly dataPackages = new Map<string, string | null>();
  private dataFiles: ReadonlyMap<string, readonly string[]> | undefined;
  private workspaceDirectories: ReadonlySet<string> | undefined;
  private readonly settings = new Map<string, string>();
  private readonly decisive = new Set<string>();

  /**
   * `framework` holds the directories the apps serve at the URL root, for a
   * stylesheet's `url(/image.png)` (`publicDirectories`), and the exports
   * of its modules that redirect a request (`requestExports`), for the
   * paths a server-side fetch follows a redirect to. `repositoryFiles` is every file
   * of the repository git does not ignore,
   * absolute. Without it, a workspace package whose files are missing is
   * unknown, and one whose files are built, such as `dist`, is followed
   * into the build alone. `testFiles` is every collected test file,
   * absolute: leading to every file of a package leaves them out, since no
   * app loads a test file it does not import. `cache` holds what earlier
   * runs read of scripts with the same content, so those are not parsed.
   * `guard` records what the graph reads that Git does not vouch for.
   */
  constructor(
    private readonly projectRoot: string,
    private readonly framework: { readonly appRoots: readonly string[]; readonly publicDirectories: readonly string[]; readonly requestExports: readonly RequestExport[] },
    private readonly repositoryFiles?: ReadonlySet<string>,
    private readonly testFiles: ReadonlySet<string> = new Set(),
    private readonly cache?: GraphCache,
    private readonly guard: Guard = new Guard(undefined),
  ) {}

  /** `file` relative to the project root, with `/` separators. */
  relative(file: string): string {
    let relative = this.relativePaths.get(file);

    if (relative === undefined) {
      relative = path.relative(this.projectRoot, file).split(path.sep).join('/');
      this.relativePaths.set(file, relative);
    }

    return relative;
  }

  /** The SHA-256 of `file`'s content when it was first read, or undefined when there was no such file. */
  hash(file: string): string | undefined {
    if (!this.hashes.has(file)) {
      this.read(file);
    }

    return this.hashes.get(file);
  }

  /** `file`'s text, read again, without changing the hash recorded at its first read. */
  text(file: string): string {
    this.decisive.add(file);
    const content = this.guard.read(file);
    return decode(content) ?? content.toString('utf8');
  }

  /**
   * Each tsconfig.json or jsconfig.json resolution read, project-relative,
   * with a digest of its settings after `extends`, which may come from a
   * file outside the project. The one nearest each of `directories`,
   * absolute, is read first if no resolution read it yet.
   */
  tsconfigs(directories: Iterable<string> = []): ReadonlyMap<string, string> {
    for (const directory of directories) {
      this.pathsFor(directory);
    }

    return this.settings;
  }

  /**
   * The files `entry` reaches through its imports, itself included, loaded
   * by `loader`. Several entries are walked together, as `merge` would
   * join their closures, with each file hashed once for what any of them
   * needs of it. Only a single entry's closure is kept.
   */
  closure(entry: string | readonly string[], loader?: Loader): Closure {
    const entries = typeof entry === 'string' ? [entry] : entry;
    const key = typeof entry === 'string' ? `${loader ?? ''}\0${entry}` : undefined;
    const known = key === undefined ? undefined : this.closures.get(key);

    if (known !== undefined) {
      return known;
    }

    const files = new Set(entries);
    const walked = new Set(entries);
    const inputs = new Set<string>();
    const supplements = new Set<readonly string[]>();
    let unresolved: string | undefined;
    const pending = [...entries];
    const packages = new Set<string>();

    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const edges = this.edgesOf(file, loader);
      if (unresolved === undefined && edges.unknown && (isStrictlyInside(this.projectRoot, file) || this.repositoryFiles?.has(file) === true)) {
        unresolved = this.relative(file);
      }

      const dataPackage = this.dataPackageOf(file);
      const data = dataPackage === undefined || packages.has(dataPackage) ? [] : this.dataFilesOf(dataPackage);

      if (dataPackage !== undefined) {
        packages.add(dataPackage);
      }

      for (const next of [...edges.files, ...data]) {
        files.add(next);

        if (!walked.has(next)) {
          walked.add(next);
          pending.push(next);
        }
      }

      for (const group of edges.inputs) {
        if (supplements.has(group)) {
          continue;
        }

        supplements.add(group);

        for (const next of group) {
          files.add(next);
          inputs.add(next);
        }
      }
    }

    // With a module named only at runtime, the digest counts every file of
    // the repository whole, so hashing by export would narrow nothing.
    const unfollowed = new Set([...inputs].filter((file) => !walked.has(file)));
    // Route discovery only needs ownership. Defer the export walk until a
    // test actually depends on the whole group of routes.
    const select = () => this.exportHashes(entries, inputs, loader);
    let selected: { readonly hashes: ReadonlyMap<string, string>; readonly demands: ReadonlyMap<string, Demand> } | undefined;
    const closure: Closure = unresolved !== undefined
      ? { files, unknown: true, unresolved, inputs: unfollowed }
      : {
          files,
          unknown: false,
          inputs: unfollowed,
          get hashes() {
            selected ??= select();
            return selected.hashes;
          },
          get demands() {
            selected ??= select();
            return selected.demands;
          },
        };

    if (key !== undefined) {
      this.closures.set(key, closure);
    }

    return closure;
  }

  /**
   * The closures together. A file counts whole when one of them counts it
   * whole, and otherwise by the hashes each gives it, together. It is an
   * input only when each closure that holds it holds it as one.
   */
  merge(closures: readonly Closure[]): Closure {
    const [only] = closures;

    if (only !== undefined && closures.length === 1) {
      return only;
    }

    const parts = new Map<string, Set<string> | null>();
    const followed = new Set<string>();

    for (const closure of closures) {
      for (const file of closure.files) {
        if (closure.inputs?.has(file) !== true) {
          followed.add(file);
        }

        const hash = closure.hashes?.get(file);
        const known = parts.get(file);

        if (hash === undefined) {
          parts.set(file, null);
        } else if (known !== null) {
          parts.set(file, (known ?? new Set()).add(hash));
        }
      }
    }

    const hashes = new Map<string, string>();

    for (const [file, hashSet] of parts) {
      if (hashSet !== null) {
        const [first = '', ...others] = [...hashSet].toSorted();
        hashes.set(file, others.length === 0 ? first : sha256Hex([first, ...others].join('\n')));
      }
    }

    return { files: new Set(parts.keys()), unknown: closures.some((closure) => closure.unknown), unresolved: closures.find((closure) => closure.unknown)?.unresolved, hashes, inputs: new Set([...parts.keys()].filter((file) => !followed.has(file))) };
  }

  /**
   * The hash of each script `entries` reach for some of its exports alone,
   * of the statements those need. Each entry needs every export, a module
   * each export its importers read, and one only loaded none, so only the
   * statements that run when it loads count. A file this cannot read that
   * way, such as a stylesheet, counts whole, as does every file it leads to.
   * So does each file of a workspace package an import follows into all of
   * its files, or into the entries of its build, for the exports it reads:
   * its build may export them in any way. A file `inputs` holds, which the
   * closure counts without following it, counts whole as well. Each hashed
   * file comes with the exports it is reached for.
   */
  private exportHashes(entries: readonly string[], inputs: ReadonlySet<string>, loader: Loader | undefined): { readonly hashes: ReadonlyMap<string, string>; readonly demands: ReadonlyMap<string, Demand> } {
    const demands = new Map<string, Demand>();
    const hashes = new Map<string, string>();
    const pending: string[] = [];

    const demand = (file: string, names: Demand): void => {
      const known = demands.get(file);

      if (known === 'all' || (known !== undefined && names !== 'all' && [...names].every((name) => known.has(name)))) {
        return;
      }

      demands.set(file, names === 'all' || known === undefined ? names : new Set([...known, ...names]));
      pending.push(file);
    };

    entries.forEach((entry) => demand(entry, 'all'));

    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const names = demands.get(file) ?? 'all';
      const reads = this.readsOf(file, names);

      const edges = this.edgesOf(file, loader);

      for (const next of edges.files) {
        demand(next, reads === undefined ? 'all' : NO_EXPORTS);
      }

      for (const next of edges.whole) {
        demand(next, 'all');
      }

      if (reads === undefined) {
        const style = this.styles.get(file);

        if (style !== undefined && loader === 'bundler' && !inputs.has(file)) {
          hashes.set(file, style);
        }

        continue;
      }

      for (const [next, read] of reads.files) {
        demand(next, read);
      }

      if (names === 'all' || inputs.has(file)) {
        hashes.delete(file);
      } else {
        hashes.set(file, reads.hash);
      }
    }

    return { hashes, demands: new Map([...hashes.keys()].map((file) => [file, demands.get(file) ?? 'all'])) };
  }

  /**
   * The hash of the statements of `file` that `names` needs, with the
   * exports of each file it imports that those read, resolved: undefined
   * for a file `exports.ts` cannot read. Many entries read the same exports
   * of a module, so each is worked out once per analysis.
   */
  private readsOf(file: string, names: Demand): Reads | undefined {
    const module = this.moduleOf(file);

    if (module === undefined) {
      return undefined;
    }

    const selections = this.reads.get(file) ?? new Map<string, Reads>();
    const key = names === 'all' ? 'all' : names.size === 0 ? 'none' : JSON.stringify([...names].toSorted());
    const known = selections.get(key);

    if (known !== undefined) {
      return known;
    }

    const need = needed(module, names);
    const files: [string, Demand][] = [];

    for (const [specifier, read] of need.imports) {
      const resolution = this.resolve(specifier, file);

      if (resolution === 'unknown') {
        continue;
      }

      for (const next of resolution) {
        files.push([next, this.wholePackages.has(resolution) ? 'all' : read]);
      }
    }

    const reads = { hash: need.hash, files };
    selections.set(key, reads);
    this.reads.set(file, selections);
    return reads;
  }

  /**
   * The script `file` as `exports.ts` reads it, or undefined when it cannot.
   * Wait until a closure needs exports and check that the bytes still
   * match the first read, whose hash every digest holds.
   */
  private moduleOf(file: string): ModuleExports | undefined {
    if (this.modules.has(file)) {
      return this.modules.get(file);
    }

    const extension = path.extname(file);
    const hash = SCRIPT_EXTENSIONS.includes(extension) ? this.hash(file) : undefined;
    const cached = hash === undefined ? undefined : this.cache?.exports(file, hash);

    if (cached !== undefined) {
      this.modules.set(file, cached ?? undefined);
      return cached ?? undefined;
    }

    let module: ModuleExports | undefined;

    if (hash !== undefined) {
      // Deferred export analysis can run after an edit or deletion. Keep
      // the original whole-file hash if its bytes are no longer available.
      let content: Buffer;

      try {
        content = readFileSync(file);
      } catch (cause) {
        if (cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR' || cause.code === 'EISDIR')) {
          this.modules.set(file, undefined);
          return undefined;
        }

        throw cause;
      }

      const source = sha256Hex(content) === hash ? decode(content) : undefined;

      if (source !== undefined) {
        const parsed = oxcParser().parseSync(file, source, { lang: scriptLang(extension), rawTransfer: this.rawTransfer });
        module = parsed.errors.some((error) => error.severity === 'Error') ? undefined : readExports(parsed.program, parsed.comments);
        this.cache?.addExports(file, hash, module);
      }
    }

    this.modules.set(file, module);
    return module;
  }

  /** What `file` imports, resolved. */
  private edgesOf(file: string, loader?: Loader): Edges {
    const records = this.edges[loader ?? 'default'];
    const known = records.get(file);

    if (known !== undefined) {
      return known;
    }

    const imports = this.importsOf(file);
    const files: string[] = [];
    const externals: string[] = [];
    const inputs: (readonly string[])[] = [];
    const whole = loader === 'bundler' && imports.unknown ? this.contextFiles(file) : undefined;
    let unknown = imports.unknown && whole === undefined;

    files.push(...(whole ?? []));

    const style = STYLE_EXTENSIONS.includes(path.extname(file));

    for (const specifier of imports.specifiers) {
      const resolution = style ? this.resolveStyle(specifier, file) : this.resolve(specifier, file);

      // Node resolves a relative path from the filesystem alone, so one
      // that names no file names nothing until a file appears there.
      if (resolution === 'unknown' && loader === 'node' && !style && RELATIVE_SPECIFIER.test(specifier) && !RESOURCE_QUERY.test(specifier)) {
        const target = path.resolve(path.dirname(file), specifier);

        if (this.hasNamesake(target)) {
          unknown = true;
        } else {
          files.push(target);
        }
      } else if (resolution === 'unknown') {
        unknown = true;
      } else if (resolution.length === 0) {
        externals.push(specifier);
      } else {
        files.push(...resolution);
        const group = this.supplements.get(resolution);

        if (group !== undefined) {
          inputs.push(group);
        }
      }
    }

    const edges = { files, externals, inputs, whole: whole ?? [], unknown };
    records.set(file, edges);
    return edges;
  }

  /**
   * The specifiers `file` imports: from the parsed module for a script,
   * leaving out type-only imports, and from the text for a stylesheet's
   * `@import` and `url()` of files and an MDX file's import lines. A file
   * that cannot be decoded, a script that does not parse, or one that loads
   * a module it names only at runtime is `unknown`.
   */
  private importsOf(file: string): { readonly specifiers: readonly string[]; readonly unknown: boolean } {
    let imports = this.imports.get(file);

    // Each loader walks the same file, which is read once, so its hash is
    // the one of that first read.
    if (imports === undefined) {
      imports = this.readImports(file);
      this.imports.set(file, imports);
    }

    return imports;
  }

  /** What `importsOf` reads of `file`, from its content. */
  private readImports(file: string): { readonly specifiers: readonly string[]; readonly unknown: boolean } {
    const extension = path.extname(file);
    const read = SCRIPT_EXTENSIONS.includes(extension) || STYLE_EXTENSIONS.includes(extension) || extension === '.mdx' ? this.read(file) : undefined;

    if (read === undefined) {
      return { specifiers: [], unknown: false };
    }

    const cached = SCRIPT_EXTENSIONS.includes(extension) ? this.cache?.imports(file, read.hash) : undefined;

    if (cached !== undefined) {
      return cached;
    }

    const source = decode(read.content);

    if (source === undefined) {
      return { specifiers: [], unknown: true };
    }

    if (STYLE_EXTENSIONS.includes(extension)) {
      if (extension === '.css') {
        const hash = stylesheetHash(source);

        if (hash !== undefined) {
          this.styles.set(file, hash);
        }
      }

      return { specifiers: styleReferences(source), unknown: false };
    }

    if (extension === '.mdx') {
      return { specifiers: [...source.matchAll(MDX_IMPORT)].flatMap((match) => match[1] ?? []), unknown: false };
    }

    const { specifiers, unknown, requests } = scriptImports(file, source, this.framework.requestExports, this.rawTransfer);

    if (requests.fetches.length > 0 || requests.redirects.length > 0) {
      this.requests.set(file, requests);
    } else {
      this.cache?.addImports(file, read.hash, { specifiers, unknown });
    }

    return { specifiers, unknown };
  }

  /** The references whose resolution a later edit of this stylesheet must preserve. */
  styleStructure(file: string): string {
    return sha256Hex(JSON.stringify(this.importsOf(file).specifiers));
  }

  /**
   * What this read of the script `file`, with its module as `exports.ts`
   * reads it, undefined when it cannot: the same a later run reads of the
   * file's content with `scriptImports` and `readExports`.
   */
  scriptOf(file: string): ScriptImports & { readonly module: ModuleExports | undefined } {
    const { specifiers, unknown } = this.importsOf(file);
    return { specifiers, unknown, requests: this.requests.get(file) ?? { fetches: [], redirects: [] }, module: this.moduleOf(file) };
  }

  /**
   * Whether the graph read what `file` holds to decide more than its own
   * hash, as of a package.json, a tsconfig, or a module read for routing.
   */
  decides(file: string): boolean {
    return this.decisive.has(file);
  }

  /**
   * The specifiers `file` imports that lead to no file this follows, such
   * as built-in modules, installed packages, and URLs.
   */
  externalImports(file: string): readonly string[] {
    return this.edgesOf(file).externals;
  }

  /**
   * The pathnames of the app `file` requests from the server, which the
   * browser never sees, as `requests.ts` reads them: `[]` for none, and for
   * a file that is no script, or one installed or outside the project and
   * the repository. Follow redirects for server fetches. Browser redirects
   * are already recorded on the actual navigation.
   */
  serverRequests(file: string, followRedirects = false): readonly string[] {
    if (isInstalled(file) || (this.repositoryFiles?.has(file) !== true && !isStrictlyInside(this.projectRoot, file))) {
      return [];
    }

    this.importsOf(file);
    const requests = this.requests.get(file);
    return requests === undefined ? [] : followRedirects ? [...requests.fetches, ...requests.redirects] : requests.fetches;
  }

  /**
   * The workspace package outside the project that holds `file`, the
   * nearest one: undefined for a file outside the repository, in the
   * project, or in no such package, or in a package that holds the project.
   * Each directory walked is remembered, so later files stop at the first
   * one seen.
   */
  private dataPackageOf(file: string): string | undefined {
    if (this.repositoryFiles?.has(file) !== true) {
      return undefined;
    }

    this.workspaceDirectories ??= new Set(this.workspacePackages().values());
    const walked: string[] = [];
    let found: string | null = null;

    for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
      const known = this.dataPackages.get(directory);

      if (known !== undefined) {
        found = known;
        break;
      }

      walked.push(directory);

      if (this.workspaceDirectories.has(directory)) {
        const inProject = directory === this.projectRoot || isStrictlyInside(directory, this.projectRoot) || isStrictlyInside(this.projectRoot, directory);
        found = inProject ? null : directory;
        break;
      }

      if (directory === this.projectRoot || path.dirname(directory) === directory) {
        break;
      }
    }

    for (const directory of walked) {
      this.dataPackages.set(directory, found);
    }

    return found ?? undefined;
  }

  /**
   * The files this does not parse, such as data a module reads with `fs` or
   * a Prisma schema, of the workspace package `directory`, its collected
   * test files left out: a module of a package may read any of them at
   * runtime. Every package's are grouped in one pass over the repository.
   */
  private dataFilesOf(directory: string): readonly string[] {
    if (this.dataFiles === undefined) {
      const parsed = new Set([...SCRIPT_EXTENSIONS, ...STYLE_EXTENSIONS, '.mdx']);
      const groups = new Map<string, string[]>();

      for (const file of this.repositoryFiles ?? []) {
        const owner = parsed.has(path.extname(file)) || this.testFiles.has(file) ? undefined : this.dataPackageOf(file);

        if (owner !== undefined) {
          const group = groups.get(owner) ?? [];
          group.push(file);
          groups.set(owner, group);
        }
      }

      this.dataFiles = groups;
    }

    return this.dataFiles.get(directory) ?? [];
  }

  /**
   * Where `reference`, in the stylesheet `stylesheet`, leads. As CSS and
   * Sass read it, a reference is relative to the stylesheet first, a Sass
   * partial (`_name.scss`) included, and a URL path is a file of a public
   * directory, the one of whichever app serves the stylesheet. Otherwise a
   * bare reference is an alias or a package, as in a script, and `~` marks
   * a package for webpack's Sass loader. Every file a reference may name
   * counts.
   */
  private resolveStyle(reference: string, stylesheet: string): Resolution {
    const cleaned = reference.replace(/[?#].*$/su, '');

    if (cleaned.startsWith('/')) {
      return this.publicFiles(cleaned);
    }

    const target = path.resolve(path.dirname(stylesheet), cleaned);
    const { dir, base } = path.parse(target);
    const candidates = [target, ...STYLE_EXTENSIONS.map((extension) => `${target}${extension}`), ...['', ...STYLE_EXTENSIONS].map((extension) => path.join(dir, `_${base}${extension}`))];
    const files = candidates.filter((candidate) => this.isFile(candidate));

    if (files.length > 0) {
      return files.filter((found) => !isInstalled(found));
    }

    return PATH_SPECIFIER.test(cleaned) ? 'unknown' : this.resolve(cleaned.replace(/^~/u, ''), stylesheet);
  }

  /**
   * The files of the public directories the URL path `pathname` names, read
   * as a browser reads it: dot segments resolved within the URL root and
   * percent escapes decoded. Unknown when it names none, or does not parse.
   */
  private publicFiles(pathname: string): Resolution {
    const url = URL.parse(pathname, 'http://localhost');
    let decoded: string | undefined;

    try {
      decoded = url === null ? undefined : decodeURIComponent(url.pathname);
    } catch {
      // A malformed percent escape names no file a server would serve.
      decoded = undefined;
    }

    const files = decoded === undefined ? [] : this.framework.publicDirectories.map((directory) => path.join(directory, decoded)).filter((file) => this.framework.publicDirectories.some((directory) => isStrictlyInside(directory, file)) && this.isFile(file));
    return files.length === 0 ? 'unknown' : files;
  }

  /** Where `specifier`, imported in `importer`, leads, worked out once per directory, since nothing else of the importer changes it. */
  resolve(specifier: string, importer: string): Resolution {
    const key = `${path.dirname(importer)}\0${specifier}`;
    let resolution = this.resolved.get(key);

    if (resolution === undefined) {
      resolution = this.resolveFrom(specifier, importer);
      this.resolved.set(key, resolution);
    }

    return resolution;
  }

  /**
   * Where `specifier`, imported in `importer`, leads: a path, a tsconfig
   * `paths` alias, a workspace package, or a package. A package that is not
   * installed ends the walk when a manifest above `importer` declares it
   * from the registry or git, which the lockfile stands for.
   */
  private resolveFrom(request: string, importer: string): Resolution {
    const specifier = request.replace(RESOURCE_QUERY, '');

    if (PATH_SPECIFIER.test(specifier)) {
      const target = specifier.startsWith('file:') ? fileURLToPath(specifier) : path.resolve(path.dirname(importer), specifier);
      const files = this.resolvePath(target);

      if (files.length > 0) {
        return files.filter((found) => !isInstalled(found));
      }

      return request === specifier && RELATIVE_SPECIFIER.test(specifier) && this.isAbsent(target, importer) ? [target] : 'unknown';
    }

    if (isBuiltin(specifier) || URL_SCHEME.test(specifier)) {
      return [];
    }

    // A bundler maps aliases in an app by the tsconfig of the app's root,
    // and TypeScript by the one nearest the importer. Siblings share a
    // matcher, so most importers have just one. A file in no app, such as
    // a workspace package's, keeps its own.
    const roots = this.framework.appRoots.filter((root) => importer.startsWith(`${root}${path.sep}`));
    const matchers = [...new Set([path.dirname(importer), ...roots].map((directory) => this.pathsFor(directory)))];
    const readable = matchers.filter((paths) => paths !== 'unreadable');

    if (readable.length < matchers.length) {
      return 'unknown';
    }

    // TypeScript takes the first `paths` target that resolves, and a bundler
    // may not, so every one that resolves counts. A specifier one config
    // maps and another leaves to packages counts both.
    const aliased = readable.map((paths) => (paths?.(specifier) ?? []).flatMap((candidate) => this.resolvePath(candidate)).filter((found) => !DECLARATION_FILE.test(found)));
    const mapped = aliased.filter((found) => found.length > 0);
    const files = [...new Set(mapped.flat())].filter((found) => !isInstalled(found));

    if (mapped.length > 0 && mapped.length === aliased.length) {
      return files;
    }

    if (specifier.startsWith('#') && importsUnmodeledCondition(this.packageScope(importer)?.imports, specifier)) {
      return 'unknown';
    }

    const name = PACKAGE_NAME.exec(specifier)?.[1] ?? '';
    const workspacePackage = this.workspacePackages().get(name);

    const base = workspacePackage ?? this.packageBase(path.dirname(importer));
    const key = `${base}\0${specifier}`;
    let resolution = this.packageResolutions.get(key);

    if (resolution === undefined) {
      resolution = workspacePackage === undefined ? this.resolvePackage(specifier, name, importer) : this.resolveWorkspace(specifier, name, workspacePackage);
      this.packageResolutions.set(key, resolution);
    }

    return mapped.length === 0 || resolution === 'unknown' ? resolution : [...new Set([...files, ...resolution])];
  }

  /**
   * After tsconfig aliases, two importers share package lookup until a
   * package.json or node_modules changes what they can see. The project
   * boundary also changes whether a lockfile alone can stand for a package.
   */
  private packageBase(directory: string): string {
    const known = this.packageBases.get(directory);

    if (known !== undefined) {
      return known;
    }

    const parent = path.dirname(directory);
    const boundary = directory === this.projectRoot || parent === directory || this.isFile(path.join(directory, 'package.json')) || this.fileKind(path.join(directory, 'node_modules')) === 'directory';
    const base = boundary ? directory : this.packageBase(parent);
    this.packageBases.set(directory, base);
    return base;
  }

  /** Resolves a bare package import after workspace packages and aliases. */
  private resolvePackage(specifier: string, name: string, importer: string): Resolution {
    // Node finds a package only in a node_modules directory above the
    // importer, or as the importer's own package by its name, so without
    // either nothing resolves, and the resolver's walk is skipped: it costs
    // the most for a repository whose packages are not installed.
    const scope = this.packageScope(importer);
    const ownEntry = scope?.name === name ? exportsEntry(scope.exports, `.${specifier.slice(name.length)}`) : undefined;

    if (ownEntry !== undefined && hasUnmodeledCondition(ownEntry.value)) {
      return 'unknown';
    }

    const findable = specifier.startsWith('#') || scope?.name === name || this.hasNodeModulesEntry(name, importer);
    const resolved = new Set(findable ? CONDITION_SETS.flatMap((conditions) => this.resolveModule(specifier, importer, conditions)) : []);

    if (resolved.size > 0) {
      return [...resolved].filter((found) => !isInstalled(found));
    }

    const installed = findable ? this.isInstalledPackage(specifier, importer) : undefined;

    if (installed !== undefined) {
      return installed ? [] : 'unknown';
    }

    const declared = this.declaredDependency(name, importer);
    return declared === 'unknown' && isStrictlyInside(this.projectRoot, importer) && this.isLockedRegistryPackage(name) ? [] : declared;
  }

  /**
   * Whether the pnpm lockfile at or above the project, version 9, holds the
   * package `name` only from the registry, as a dependency another one
   * installs may be: every version it locks is a registry version, and no
   * importer or override takes it from files on disk. The lockfile is an
   * input, so it stands for what the package holds. A project file loads
   * such a package through node_modules, as hoisting places it, and a
   * workspace package outside the project may load another module by the
   * name, through its own build's alias, so this holds for the project's
   * files alone.
   */
  private isLockedRegistryPackage(name: string): boolean {
    if (name === '' || name.startsWith('#')) {
      return false;
    }

    if (this.lockfile === undefined) {
      let found: unknown = null;

      for (let directory = this.projectRoot; ; directory = path.dirname(directory)) {
        const file = path.join(directory, 'pnpm-lock.yaml');

        if (this.isFile(file)) {
          // pnpm 12 can prepend a separate document for the package manager.
          const documents = parseAllDocuments(this.guard.read(file).toString('utf8'));
          const lock = documents.at(-1);

          if (lock !== undefined && documents.every((document) => document.errors.length === 0)) {
            found = lock.toJS();
          }
          break;
        }

        if (path.dirname(directory) === directory) {
          break;
        }
      }

      this.lockfile = typeof found === 'object' && found !== null && 'lockfileVersion' in found && String(found.lockfileVersion).startsWith('9.') ? found : null;
    }

    const { lockfile } = this;
    const packages = lockfile !== null && 'packages' in lockfile && typeof lockfile.packages === 'object' && lockfile.packages !== null ? Object.keys(lockfile.packages) : [];
    const versions = packages.filter((key) => key.startsWith(`${name}@`)).map((key) => key.slice(name.length + 1));
    const importers = lockfile !== null && 'importers' in lockfile && typeof lockfile.importers === 'object' && lockfile.importers !== null ? Object.values(lockfile.importers) : [];
    const overrides = lockfile !== null && 'overrides' in lockfile && typeof lockfile.overrides === 'object' && lockfile.overrides !== null ? Object.entries(lockfile.overrides) : [];

    const localImporter = importers.some((importer: unknown) =>
      DEPENDENCY_FIELDS.some((field) => {
        const dependencies: unknown = typeof importer === 'object' && importer !== null ? Object.getOwnPropertyDescriptor(importer, field)?.value : undefined;
        const entry: unknown = typeof dependencies === 'object' && dependencies !== null ? Object.getOwnPropertyDescriptor(dependencies, name)?.value : undefined;
        const version: unknown = typeof entry === 'object' && entry !== null ? Object.getOwnPropertyDescriptor(entry, 'version')?.value : undefined;
        return entry !== undefined && (typeof version !== 'string' || !REGISTRY_VERSION.test(version));
      }),
    );

    const localOverride = overrides.some(([key, value]) => {
      const target = key.split('>').at(-1) ?? '';
      return (target === name || target.startsWith(`${name}@`)) && (typeof value !== 'string' || LOCAL_DEPENDENCY.test(value));
    });
    return versions.length > 0 && versions.every((version) => REGISTRY_VERSION.test(version)) && !localImporter && !localOverride;
  }

  /**
   * Whether a node_modules directory at or above `importer` holds an entry
   * for the package `name`: its directory, a link, or a file Node's legacy
   * lookup loads, such as `node_modules/name.js`.
   */
  private hasNodeModulesEntry(name: string, importer: string): boolean {
    for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
      const base = path.join(directory, 'node_modules', name);

      if (['', '.js', '.json', '.node', '.mjs', '.cjs'].some((extension) => this.guard.exists(`${base}${extension}`))) {
        return true;
      }

      if (path.dirname(directory) === directory) {
        return false;
      }
    }
  }

  /**
   * Whether a relative import in `importer` of `target`, which names no
   * file, names no module either, so the digest records the path as
   * missing and changes once a file appears there. That holds in a
   * workspace package outside the project whose build this reads, with no
   * alias that may rewrite a relative specifier, when no file or directory
   * shares the path's name under any extension: a bundler may resolve an
   * extension this does not try.
   */
  private isAbsent(target: string, importer: string): boolean {
    const directory = this.dataPackageOf(importer);

    if (directory === undefined || !this.builds.relativeImportsPlain(directory, this.manifestIn(directory)?.scripts)) {
      return false;
    }

    return !this.hasNamesake(target);
  }

  /** Whether a file or directory shares the name of the path `target` under any extension, which a resolver may pick. */
  private hasNamesake(target: string): boolean {
    const base = path.basename(target);
    const stem = `${path.basename(target, path.extname(target))}.`;
    const parent = path.dirname(target);
    const siblings = this.guard.kind(parent) === 'd' ? (this.guard.list(parent) ?? []).map((entry) => entry.name) : [];
    return siblings.some((sibling) => sibling === base || sibling.startsWith(stem) || sibling.startsWith(`${base}.`));
  }

  /**
   * The files the bundler contexts of the project file `file` may load,
   * when each `import()` or `require()` it names only at runtime has one,
   * as `contexts.ts` reads them: undefined for a file outside the project,
   * which the app may load unbundled, one that does not parse, and one
   * with a context this cannot list, such as one whose directory is
   * outside the project, an alias of more than one directory, or a tree
   * holding a link or an installed package, which a bundler may list in a
   * way this does not. It is read again only for a file whose imports are
   * unknown, and counts as unknown when its content changed since the
   * first read, whose hash every digest holds.
   */
  private contextFiles(file: string): readonly string[] | undefined {
    if (this.contexts.has(file)) {
      return this.contexts.get(file);
    }

    const extension = path.extname(file);
    const content = SCRIPT_EXTENSIONS.includes(extension) && isStrictlyInside(this.projectRoot, file) && this.isFile(file) ? this.guard.read(file) : undefined;
    const source = content === undefined || sha256Hex(content) !== this.hash(file) ? undefined : decode(content);
    const parsed = source === undefined ? undefined : oxcParser().parseSync(file, source, { lang: scriptLang(extension), rawTransfer: this.rawTransfer });
    const found = parsed === undefined || source === undefined || parsed.errors.some((error) => error.severity === 'Error') ? undefined : importContexts(parsed.program, source);
    let files: string[] | undefined = found === undefined || found.opaque ? undefined : [];

    for (const context of found?.contexts ?? []) {
      const directory = this.contextDirectory(context.directory, file);
      const listed = directory === undefined ? undefined : this.listTree(directory);
      files = listed === undefined || directory === undefined ? undefined : files?.concat(listed.filter((candidate) => contextKeys(`./${path.relative(directory, candidate).split(path.sep).join('/')}`).some((key) => context.pattern.test(key))));
    }

    this.contexts.set(file, files);
    return files;
  }

  /**
   * The directory the context `specifier`, in `importer`, is under: a
   * relative path, or a tsconfig `paths` alias that maps to one existing
   * directory. Undefined for any other, and for one outside the project.
   */
  private contextDirectory(specifier: string, importer: string): string | undefined {
    const isDirectory = (candidate: string): boolean => this.guard.kind(candidate) === 'd';

    const mapped = (directory: string): string | undefined => {
      const paths = this.pathsFor(directory);
      const found = paths === undefined || paths === null || paths === 'unreadable' ? [] : paths(specifier).filter(isDirectory);
      return found.length === 1 ? found[0] : undefined;
    };

    // The bundler resolves an alias by the tsconfig of the app's root, not
    // the one nearest the importer, which may map it elsewhere. Each app
    // that holds the importer, or every app for a file in none, has to map
    // it to the same directory.
    const holding = this.framework.appRoots.filter((root) => importer.startsWith(`${root}${path.sep}`));
    const roots = holding.length > 0 ? holding : this.framework.appRoots;
    const alias = RELATIVE_DIRECTORY.test(specifier) || PATH_SPECIFIER.test(specifier) || URL_SCHEME.test(specifier) ? undefined : mapped(path.dirname(importer));
    const agreed = alias !== undefined && roots.every((root) => mapped(root) === alias) ? alias : undefined;
    const candidates = RELATIVE_DIRECTORY.test(specifier) ? [path.resolve(path.dirname(importer), specifier)] : agreed === undefined ? [] : [agreed];
    // A directory through a link, itself or an ancestor, may be listed by
    // the bundler at its real path, which may be anywhere.
    const directories = candidates.filter(isDirectory);
    const [directory] = directories;

    return directories.length === 1 && directory !== undefined && this.guard.realpath(directory) === directory && (directory === this.projectRoot || isStrictlyInside(this.projectRoot, directory)) ? directory : undefined;
  }

  /** Every file under `directory`, hidden ones included, or undefined when it holds a link or a node_modules directory. */
  private listTree(directory: string): readonly string[] | undefined {
    if (this.trees.has(directory)) {
      return this.trees.get(directory);
    }

    const files: string[] = [];
    const pending = [directory];
    let listable = true;

    // Each directory is read on its own, since a recursive read follows a
    // link into whatever it points at before this sees it is one.
    for (let current = pending.pop(); current !== undefined && listable; current = pending.pop()) {
      const entries = this.guard.list(current);
      listable = entries !== undefined;

      for (const entry of entries ?? []) {
        const file = path.join(current, entry.name);

        if (entry.isSymbolicLink() || (entry.isDirectory() && entry.name === 'node_modules')) {
          listable = false;
        } else if (entry.isDirectory()) {
          pending.push(file);
        } else if (entry.isFile()) {
          files.push(file);
        }
      }
    }

    const tree = listable ? files : undefined;
    this.trees.set(directory, tree);
    return tree;
  }

  /**
   * Where `specifier`, naming the workspace package `name` in `directory`,
   * leads: its manifest, with the file each condition picks by the
   * package's own `exports` entry for the subpath, or else its `browser`,
   * `module`, and `main`. A file that is missing or is no file of the
   * repository, such as a build in `dist`, leads to the sources the
   * package's build compiles it from, as `build-entries.ts` reads them,
   * and the file itself when it exists. The build's config, which no app
   * loads, counts whole without being followed, and since a build may
   * hold more than its entries say, so does every other file the package
   * has in the repository, and, when an entry built at runtime may
   * replace one read, of each workspace package it depends on. Without a
   * build to read, or
   * when the entry picks by a condition this does not resolve for, it
   * leads to every file the package has in the repository, since a build
   * follows them, except the collected test files it does not pick. An
   * installed copy, such as a registry version of the same name or an
   * injected copy, does not stand in for the package's own files.
   */
  private resolveWorkspace(specifier: string, name: string, directory: string): Resolution {
    const manifestFile = path.join(directory, 'package.json');
    const manifest = this.manifestIn(directory);
    const subpath = `.${specifier.slice(name.length)}`;
    const targets = new Set<string>();
    let complete = true;

    if (manifest?.exports === undefined) {
      const fields = [manifest?.browser, manifest?.module, manifest?.main];
      const named = subpath === '.' ? fields.filter((field) => typeof field === 'string') : [subpath];
      complete = !fields.some((field) => typeof field === 'object' && field !== null);

      for (const target of named.length === 0 ? ['index'] : named) {
        const found = this.resolvePath(path.resolve(directory, target));
        (found.length === 0 ? [path.resolve(directory, target)] : found).forEach((file) => targets.add(file));
      }
    } else {
      const entry = exportsEntry(manifest.exports, subpath);
      complete = entry !== undefined && !hasUnmodeledCondition(entry.value);

      for (const conditions of entry === undefined ? [] : CONDITION_SETS) {
        const target = exportTarget(entry?.value, conditions, entry?.star);

        if (typeof target === 'string') {
          targets.add(path.resolve(directory, target));
        }
      }

      complete &&= targets.size > 0;
    }

    const followed = new Set<string>();
    const configs = new Set<string>();
    let built = false;
    let overridable = false;

    for (const target of targets) {
      if (isInstalled(target)) {
        complete = false;
      } else if (this.isFile(target) && (this.repositoryFiles?.has(target) ?? true)) {
        followed.add(target);
      } else {
        const build = this.isOutsideProject(directory) ? this.builds.sourcesOf(directory, manifest?.scripts, target) : undefined;
        complete &&= build !== undefined && build.sources.every((source) => this.repositoryFiles?.has(source) === true);
        build?.sources.forEach((source) => followed.add(source));
        build?.configs.forEach((config) => configs.add(config));
        built = true;
        overridable ||= build?.overridable === true;

        if (this.isFile(target)) {
          followed.add(target);
        }
      }
    }

    if (complete && !built) {
      return [manifestFile, ...followed];
    }

    if (this.repositoryFiles === undefined) {
      return 'unknown';
    }

    const configFiles = complete ? this.configFiles(configs, this.repositoryFiles) : undefined;
    complete &&= configFiles !== undefined;

    // Following every file of the package, a test, spec, or story file
    // counts whole without being followed: a build follows one only from a
    // module that imports it, which leads to it as well.
    const packageFiles = this.packageFilesOf(directory, this.repositoryFiles);
    const isTestLike = (file: string): boolean => TEST_LIKE_FILE.test(path.relative(directory, file).split(path.sep).join('/'));
    const resolution = complete ? [manifestFile, ...followed] : [...followed, ...packageFiles.filter((file) => !isTestLike(file))];
    this.wholePackages.add(resolution);

    if (complete) {
      const inputs = overridable ? this.dependencyFiles(directory, this.repositoryFiles) : packageFiles;
      this.supplements.set(resolution, [...(configFiles ?? []), ...inputs.filter((file) => !followed.has(file))]);
    } else {
      this.supplements.set(resolution, packageFiles.filter(isTestLike));
    }

    return resolution;
  }

  /**
   * The build configs `configs` with each file they load, recursively,
   * through a path or a tsconfig `paths` alias, and every file of each
   * workspace package they import, with those it depends on, read whole.
   * An installed package is no input, as the lockfile stands for it.
   * Undefined when one may load a module this cannot read, as one named
   * only at runtime or through `paths` this cannot read.
   */
  private configFiles(configs: ReadonlySet<string>, repositoryFiles: ReadonlySet<string>): readonly string[] | undefined {
    const files = new Set(configs);
    const walked = new Set(configs);

    for (const file of walked) {
      const imports = this.importsOf(file);

      if (imports.unknown) {
        return undefined;
      }

      for (const request of imports.specifiers) {
        const specifier = request.replace(RESOURCE_QUERY, '');
        const local = PATH_SPECIFIER.test(specifier);
        const bare = !local && !isBuiltin(specifier) && !URL_SCHEME.test(specifier);
        const paths = bare ? this.pathsFor(path.dirname(file)) : undefined;

        if (paths === 'unreadable') {
          return undefined;
        }

        const candidates = local ? [specifier.startsWith('file:') ? fileURLToPath(specifier) : path.resolve(path.dirname(file), specifier)] : (paths?.(specifier) ?? []);
        const found = candidates.flatMap((candidate) => this.resolvePath(candidate)).filter((next) => !isInstalled(next));
        const workspacePackage = found.length === 0 && bare ? this.workspacePackages().get(PACKAGE_NAME.exec(specifier)?.[1] ?? '') : undefined;

        for (const next of found) {
          files.add(next);
          walked.add(next);
        }

        for (const next of workspacePackage === undefined ? [] : this.dependencyFiles(workspacePackage, repositoryFiles)) {
          files.add(next);
        }
      }
    }

    return [...files];
  }

  /** The manifest of the workspace package in `directory` with every file it has in `repositoryFiles`, its collected test files left out. */
  private packageFilesOf(directory: string, repositoryFiles: ReadonlySet<string>): readonly string[] {
    // Match path.relative's case-insensitive containment on Windows while
    // keeping the original spelling of each file in the digest.
    const key = (root: string): string => process.platform === 'win32' ? root.toLowerCase() : root;

    if (this.packageFiles === undefined) {
      const groups = new Map<string, string[]>();

      for (const root of this.workspacePackages().values()) {
        groups.set(key(root), [path.join(root, 'package.json')]);
      }

      // A package includes nested packages too, in repository order.
      for (const file of repositoryFiles) {
        if (this.testFiles.has(file)) {
          continue;
        }

        for (let current = path.dirname(file); ; current = path.dirname(current)) {
          groups.get(key(current))?.push(file);

          if (path.dirname(current) === current) {
            break;
          }
        }
      }

      this.packageFiles = groups;
    }

    return this.packageFiles.get(key(directory)) ?? [];
  }

  /**
   * The files of the workspace package in `directory` and of each workspace
   * package outside the project it depends on, through their manifests:
   * an entry its build config may name at runtime may import any of them.
   * The project's own files are walked as its entries.
   */
  private dependencyFiles(directory: string, repositoryFiles: ReadonlySet<string>): readonly string[] {
    const directories = new Set([directory]);

    for (const current of directories) {
      const manifest = this.manifestIn(current);

      for (const field of DEPENDENCY_FIELDS) {
        const dependencies = manifest?.[field];

        for (const name of typeof dependencies === 'object' && dependencies !== null ? Object.keys(dependencies) : []) {
          const found = this.workspacePackages().get(name);

          if (found !== undefined && this.isOutsideProject(found)) {
            directories.add(found);
          }
        }
      }
    }

    return [...directories].flatMap((found) => this.packageFilesOf(found, repositoryFiles));
  }

  /** Whether `directory` neither holds the project nor is in it, as a workspace package whose files a build follows is. */
  private isOutsideProject(directory: string): boolean {
    return directory !== this.projectRoot && !isStrictlyInside(directory, this.projectRoot) && !isStrictlyInside(this.projectRoot, directory);
  }

  /**
   * The packages of the workspace the project is in, by name: the
   * directories the patterns of the nearest pnpm-workspace.yaml, or
   * package.json `workspaces`, at or above the project root match. A negated
   * pattern is not applied, so a package it leaves out is followed into all
   * the same, which only adds inputs.
   */
  private workspacePackages(): ReadonlyMap<string, string> {
    if (this.workspace !== undefined) {
      return this.workspace;
    }

    const packages = new Map<string, string>();

    for (let directory = this.projectRoot; ; directory = path.dirname(directory)) {
      const pnpmWorkspace = path.join(directory, 'pnpm-workspace.yaml');
      const declared: unknown = this.isFile(pnpmWorkspace) ? parseYaml(this.guard.read(pnpmWorkspace).toString('utf8'))?.packages ?? [] : this.manifestIn(directory)?.workspaces;
      const patterns = Array.isArray(declared) ? strings(declared) : typeof declared === 'object' && declared !== null && 'packages' in declared ? strings(declared.packages) : undefined;

      if (patterns !== undefined) {
        const includes = patterns.filter((pattern) => !pattern.startsWith('!'));
        const simple = includes.every((pattern) => pattern.split('/').every((part) => part === '*' || (/^[\w.-]+$/u.test(part) && part !== '..')));
        const manifests = simple
          ? includes.flatMap((pattern) => {
              let roots = [directory];

              for (const part of pattern.split('/')) {
                roots = roots.flatMap((root) => {
                  if (part !== '*') {
                    return part === 'node_modules' ? [] : [path.join(root, part)];
                  }

                  // Record the directory that expands each wildcard so adding
                  // a workspace outside Git also invalidates the checkpoint.
                  return (this.guard.list(root) ?? [])
                    .filter((entry) => entry.name !== 'node_modules' && !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
                    .map((entry) => path.join(root, entry.name));
                });
              }

              return roots.map((root) => path.join(root, 'package.json')).filter((file) => this.guard.kind(file) === 'f');
            })
          : globSync(includes.map((pattern) => path.posix.join(pattern, 'package.json')), {
              cwd: directory,
              exclude: (file) => path.basename(file) === 'node_modules',
            }).map((manifest) => path.resolve(directory, manifest));

        for (const manifest of manifests) {
          const packageDirectory = path.dirname(manifest);

          if (!simple && this.repositoryFiles?.has(manifest) !== true) {
            this.guard.unsupported();
          }

          const name = this.manifestIn(packageDirectory)?.name;

          if (typeof name === 'string' && !packages.has(name)) {
            packages.set(name, packageDirectory);
          }
        }

        break;
      }

      if (path.dirname(directory) === directory) {
        break;
      }
    }

    this.workspace = packages;
    return packages;
  }

  /**
   * Where the package `name`, which is not installed, leads by the nearest
   * manifest at or above `importer` that declares it: nowhere for one from
   * the registry or git, which the lockfile stands for, and to the tarball
   * for one declared as a `file:` tarball, whose content is the package's.
   * Unknown for any other local version, such as a directory, and without
   * a declaration. Every such manifest is an input already: a project
   * file, or one of the install files above the project.
   */
  private declaredDependency(name: string, importer: string): Resolution {
    for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
      const manifest = this.manifestIn(directory);

      for (const field of DEPENDENCY_FIELDS) {
        const dependencies = manifest?.[field];
        const version: unknown = typeof dependencies === 'object' && dependencies !== null ? Object.getOwnPropertyDescriptor(dependencies, name)?.value : undefined;

        if (typeof version !== 'string') {
          continue;
        }

        if (!LOCAL_DEPENDENCY.test(version)) {
          return [];
        }

        const tarball = TARBALL_DEPENDENCY.exec(version)?.[1];
        const file = tarball === undefined ? undefined : path.resolve(directory, tarball);
        return file !== undefined && this.isFile(file) ? [file] : 'unknown';
      }

      if (path.dirname(directory) === directory) {
        return 'unknown';
      }
    }
  }

  /** The nearest package.json at or above `file`'s directory, whose `imports` its `#` specifiers resolve by. */
  private packageScope(file: string): PackageManifest | null {
    for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
      const manifest = this.manifestIn(directory);

      if (manifest !== null || path.dirname(directory) === directory) {
        return manifest;
      }
    }
  }

  /** The package.json in `directory`, or null when there is none. */
  private manifestIn(directory: string): PackageManifest | null {
    let manifest = this.manifests.get(directory);

    if (manifest === undefined) {
      const file = path.join(directory, 'package.json');
      this.decisive.add(file);
      const parsed: PackageManifest | null = this.isFile(file) ? JSON.parse(decode(this.guard.read(file)) ?? '') : null;
      manifest = parsed;
      this.manifests.set(directory, manifest);
    }

    return manifest;
  }

  /**
   * Whether the package `specifier` names, which no condition above
   * resolves, is installed under node_modules, such as one that only
   * exports types or stylesheets: false when node_modules links it to a
   * local directory, whose files could change unseen, and undefined when
   * node_modules holds no such package.
   */
  private isInstalledPackage(specifier: string, importer: string): boolean | undefined {
    const name = PACKAGE_NAME.exec(specifier)?.[1];

    if (name === undefined || name.startsWith('#')) {
      return undefined;
    }

    for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, 'node_modules', name);

      if (this.guard.kind(candidate) === 'd') {
        return isInstalled(this.guard.realpath(candidate));
      }

      if (path.dirname(directory) === directory) {
        return undefined;
      }
    }
  }

  /**
   * The `paths` and `baseUrl` of the tsconfig.json, else jsconfig.json,
   * nearest to `directory`, or `unreadable` when its settings cannot be read.
   */
  private pathsFor(directory: string): PathsMatcher | null | 'unreadable' {
    const known = this.matchers.get(directory);

    if (known !== undefined) {
      return known;
    }

    let matcher: PathsMatcher | null | 'unreadable';

    try {
      // Siblings without their own config share the same resolved settings
      // and compiled paths matcher. Check both names before moving up.
      const parent = path.dirname(directory);

      if (directory !== parent && this.fileKind(path.join(directory, 'tsconfig.json')) === 'other' && this.fileKind(path.join(directory, 'jsconfig.json')) === 'other') {
        const inherited = this.pathsFor(parent);
        this.matchers.set(directory, inherited);
        return inherited;
      }

      // A jsconfig.json here is nearer than a tsconfig.json above, which
      // get-tsconfig would find by walking up for that name.
      const name = this.fileKind(path.join(directory, 'tsconfig.json')) === 'other' ? 'jsconfig.json' : 'tsconfig.json';
      const tsconfig = getTsconfig(directory, name, this.tsconfigReads);

      if (tsconfig !== null) {
        this.settings.set(this.relative(tsconfig.path), sha256Hex(JSON.stringify(tsconfig.config)));
      }

      matcher = tsconfig === null ? null : createPathsMatcher(tsconfig);
    } catch {
      // get-tsconfig throws for an `extends` it cannot find, such as a
      // shared config package that is not installed. The settings that
      // config holds may map any bare import, so those resolve to unknown
      // rather than failing the whole analysis.
      matcher = 'unreadable';
    }

    this.guardTsconfigReads(this.tsconfigReads, this.tsconfigReadsSeen);
    this.tsconfigReadsSeen = this.tsconfigReads.size;
    this.matchers.set(directory, matcher);
    return matcher;
  }

  /** `file`'s settings after `extends`, with each file read for them guarded as `pathsFor` reads are. */
  private parseTsconfig(file: string): ReturnType<typeof parseTsconfig> {
    const reads = new Map<string, string>();

    try {
      return parseTsconfig(file, reads);
    } finally {
      this.guardTsconfigReads(reads, 0);
    }
  }

  /**
   * Records the reads get-tsconfig made, from the keys of its cache `reads`
   * after the first `seen`, as the guard reads them again. An unknown key may name
   * any read, so the analysis is unguarded.
   */
  private guardTsconfigReads(reads: ReadonlyMap<string, unknown>, seen: number): void {
    for (const key of [...reads.keys()].slice(seen)) {
      const match = TSCONFIG_READ.exec(key);
      const file = match?.[1] ?? match?.[2] ?? match?.[3];

      if (file === undefined) {
        this.guard.unsupported();
        continue;
      }

      const target = path.resolve(file);
      const kind = this.guard.kind(target);

      if (kind !== 'o' && key.startsWith('realpathSync:')) {
        this.guard.realpath(target);
      } else if (kind === 'f' && !key.startsWith('existsSync:') && !key.startsWith('statSync:')) {
        this.decisive.add(target);
        this.guard.read(target);
      }
    }
  }

  /**
   * The file Node resolves `specifier` to from `from` with `conditions`, if
   * any, in the platform's path form: exsolve returns `/` separators, which
   * the checks for node_modules and the repository's files do not match on
   * Windows.
   */
  private resolveModule(specifier: string, from: string, conditions: string[]): string[] {
    const file = resolveModulePath(specifier, { from, conditions, try: true, cache: this.resolutions });

    if (file === undefined) {
      return [];
    }

    // The lockfile stands for what an installed package holds. A file
    // outside the checkout makes the analysis unguarded.
    this.guard.note(path.normalize(file));
    return [path.normalize(file)];
  }

  /**
   * The files an import of the path `target` may name: the file itself, the
   * TypeScript file behind a JavaScript extension, the file with an implied
   * extension, and a directory's index. TypeScript, Node, webpack, and
   * Turbopack try these in different orders, so every one that exists
   * counts rather than the first.
   */
  private resolvePath(target: string): string[] {
    const known = this.targets.get(target);

    if (known !== undefined) {
      return known;
    }

    const extension = path.extname(target);
    const directory = this.fileKind(target) === 'directory';
    const shape = !directory && extension === '' ? this.directoryHashes.get(path.dirname(target)) : undefined;
    const key = shape === undefined || /\P{ASCII}/u.test(target) ? undefined : sha256Hex(`${shape}\0${path.basename(target)}`);
    const indexes = key === undefined ? undefined : this.cache?.resolution(key, RESOLVED_EXTENSIONS.length);

    if (indexes !== undefined) {
      const resolved = indexes.map((index) => `${target}${RESOLVED_EXTENSIONS[index]}`);
      this.targets.set(target, resolved);
      return resolved;
    }

    const stem = target.slice(0, target.length - extension.length);
    const candidates = [
      target,
      ...(TYPESCRIPT_SWAPS[extension] ?? []).map((swapped) => `${stem}${swapped}`),
      ...RESOLVED_EXTENSIONS.map((implied) => `${target}${implied}`),
      ...(directory ? RESOLVED_EXTENSIONS.map((implied) => path.join(target, `index${implied}`)) : []),
    ];

    const files = candidates.filter((candidate) => this.isFile(candidate));

    if (key !== undefined && !this.isFile(target)) {
      const siblings = this.directories.get(path.dirname(target));
      const exact = candidates.every((candidate) => {
        const name = path.basename(candidate);
        const entry = siblings?.get(name.toLowerCase());
        return entry === undefined || entry.name === name;
      });

      if (exact) {
        this.cache?.addResolution(key, files.map((file) => RESOLVED_EXTENSIONS.indexOf(file.slice(target.length))));
      }
    }

    this.targets.set(target, files);
    return files;
  }

  /**
   * One directory read answers the many probes for implied extensions.
   * Fall back to the filesystem for symlinks, case or Unicode aliases,
   * Windows short names and directories we cannot list.
   */
  private fileKind(file: string): 'file' | 'directory' | 'other' {
    const known = this.fileKinds.get(file);

    if (known !== undefined) {
      return known;
    }

    this.guard.note(file);
    const directory = path.dirname(file);
    let listing = this.directories.get(directory);

    if (listing === undefined) {
      try {
        const entries = readdirSync(directory, { withFileTypes: true });
        this.guard.listingOf(directory, entries);
        listing = entries.some((entry) => /\P{ASCII}/u.test(entry.name)) ? null : new Map(entries.map((entry) => [entry.name.toLowerCase(), entry]));

        if (this.cache !== undefined && process.platform !== 'win32' && listing?.size === entries.length && entries.every((entry) => entry.isFile() || entry.isDirectory())) {
          this.directoryHashes.set(directory, sha256Hex(entries.map((entry) => `${entry.isFile() ? 'f' : 'd'}${entry.name}`).join('\0')));
        }
      } catch {
        this.guard.listingOf(directory, undefined);
        listing = null;
      }

      this.directories.set(directory, listing);
    }

    const name = path.basename(file);
    const entry = listing?.get(name.toLowerCase());

    if (entry === undefined && listing !== null && process.platform !== 'win32' && !/\P{ASCII}/u.test(name) && file !== directory) {
      return 'other';
    }

    const stat = entry?.name === name && !entry.isSymbolicLink() ? entry : undefined;
    const kind = stat === undefined ? ({ f: 'file', d: 'directory', o: 'other' } as const)[this.guard.kind(file)] : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
    this.fileKinds.set(file, kind);
    return kind;
  }

  /** Whether `file` is a regular file. */
  private isFile(file: string): boolean {
    return this.fileKind(file) === 'file';
  }

  /** `file`'s content and its hash, recorded, or undefined when there is no such file. */
  private read(file: string): { readonly content: Buffer; readonly hash: string } | undefined {
    if (!this.isFile(file)) {
      this.hashes.set(file, undefined);
      this.guard.content(file, undefined);
      return undefined;
    }

    const content = readFileSync(file);
    const hash = sha256Hex(content);
    this.hashes.set(file, hash);
    this.guard.content(file, hash);
    return { content, hash };
  }
}
