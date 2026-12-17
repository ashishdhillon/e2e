/**
 * How a Next.js app maps a URL path to the pages that serve it, besides its
 * files: its basePath, i18n locales, page extensions, config rewrites, and
 * the middleware's matcher and rewrites. Each is read from the config or
 * middleware source as a declarative value, without running it, and is
 * unknown when the source does not settle it, such as
 * `basePath: process.env.BASE_PATH` or a config a plugin wraps.
 */

import { isBuiltin } from 'node:module';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import type { Argument, Expression, MemberExpression, Program, PropertyKey } from 'oxc-parser';
import type { ModuleGraph } from './graph.ts';
import { InertModule, InertPrefix, OPAQUE, isInertArray, isInertObject, parseScript, stringOptions, type Inert } from './inert.ts';
import { compileSource, urlDestination, type CompiledSource, type Destination, type PathPart } from './route-patterns.ts';
import { middlewareImports, responseFlow } from './middleware.ts';
import { bindingCounts } from './string-values.ts';
import { visit } from './visit.ts';

/** One config rewrite or redirect. */
export type RewriteRule = {
  readonly hash?: string;
  /** The paths it rewrites, without basePath and locale; undefined for any path. */
  readonly source: CompiledSource | undefined;
  /** Its destination, with the source's `:name` parameters, or the start of it; undefined when not known. */
  readonly destination: string | undefined;
  /** Whether the destination is only the start of it, as `/docs/${version}` gives `/docs/`. */
  readonly open: boolean;
  /** Whether a `has` condition captures parameters, which may take the place of the source's in the destination. */
  readonly captures: boolean;
};

/** How the app's config maps paths to pages. */
export type Config = {
  readonly scopedConfig: { readonly file: string; readonly hash: string } | undefined;
  /** `''` without one; undefined when not known. */
  readonly basePath: string | undefined;
  /** None without i18n; undefined when not known. */
  readonly locales: readonly string[] | undefined;
  /** Undefined when not known. */
  readonly pageExtensions: readonly string[] | undefined;
  readonly rewrites: readonly RewriteRule[];
  /** Checked on a request before middleware and rewrites; a server `fetch()` follows them. */
  readonly redirects: readonly RewriteRule[];
  /** Whether the config sets how the bundler resolves or loads modules: a `webpack` function, Turbopack aliases, extensions or loaders, or a tsconfig other than `tsconfig.json`, whose paths alias imports. */
  readonly customBundler: boolean;
};

/** A literal destination or a prefix followed by the incoming Next.js pathname. */
export type MiddlewareTarget = Destination<PathPart> & { readonly appendPath?: boolean; readonly matches?: (pathname: string) => boolean };

/** The app's middleware (`middleware.ts`, or `proxy.ts` since Next.js 16). */
export type Middleware = {
  readonly file: string;
  /** The paths it runs for, tested on the path with and without basePath and locale; undefined for every path. */
  readonly matchers: readonly RegExp[] | undefined;
  /** Where it may rewrite to, the path with basePath and locale as a request has them; undefined when one is not known. */
  readonly targets: readonly MiddlewareTarget[] | undefined;
};

/** The extensions of page files without a `pageExtensions` config. */
export const DEFAULT_PAGE_EXTENSIONS: readonly string[] = ['tsx', 'ts', 'jsx', 'js'];

/** Next.js's own modules, through which middleware makes its response. */
const NEXT_MODULE = /^next(?:\/|$)/u;

/** The rewrite of any path to a page that is not known. */
const UNKNOWN_REWRITE: RewriteRule = { source: undefined, destination: undefined, open: false, captures: false };

/** The text of a string literal or of a template literal without substitutions. */
function literal(node: Argument | Expression | undefined): string | undefined {
  if (node?.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : undefined;
  }

  return node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? undefined) : undefined;
}

/** The name of a property key, written as a name or a string: `name`, `'name'`, `['name']`. */
function keyName(key: PropertyKey): string | undefined {
  return key.type === 'Identifier' ? key.name : key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined;
}

/** The property `member` reads, when the source names it: `x.name`, `x['name']`. */
function propertyName(member: MemberExpression): string | undefined {
  return member.computed ? literal(member.property) : member.property.name;
}

/** One string a rule's destination may be, or the start of one (`open`); undefined text when not known. */
type DestinationOption = {
  readonly text: string | undefined;
  readonly open: boolean;
};

/** The strings `value`, a destination, may be: each of a few, the start of one, or one not known. */
function destinationOptions(value: Inert | undefined): DestinationOption[] {
  const options = stringOptions(value);

  if (options !== undefined) {
    return options.map((text) => ({ text, open: false }));
  }

  return [value instanceof InertPrefix ? { text: value.text, open: true } : { text: undefined, open: false }];
}

/**
 * Where a middleware `rewrite(destination)` may lead, when `module` settles
 * the destination, each of a few, or its start: a URL, or
 * `new URL('/path', request.url)`. None for a URL on another host;
 * undefined when one is not known, such as a computed URL or a path
 * relative to the request's.
 */
function rewriteTargets(argument: Argument | undefined, module: InertModule, fields: ReadonlyMap<number, string>): MiddlewareTarget[] | undefined {
  const url = argument?.type === 'NewExpression' && argument.callee.type === 'Identifier' && argument.callee.name === 'URL' ? argument.arguments[0] : argument;
  const targets: MiddlewareTarget[] = [];

  if (url?.type === 'TemplateLiteral') {
    const index = url.expressions.findIndex((part) => part.type === 'Identifier' && fields.get(part.start) === 'pathname');
    const suffix = url.expressions.slice(index + 1);

    if (index >= 0 && url.quasis.slice(index + 1).every((part) => part.value.cooked === '') && (suffix.length === 0 || (suffix.length === 1 && suffix[0]?.type === 'Identifier' && fields.get(suffix[0].start) === 'search'))) {
      const prefix = module.expression({ ...url, expressions: url.expressions.slice(0, index), quasis: url.quasis.slice(0, index + 1) });

      if (typeof prefix === 'string' && /^\/(?!\/)[\w/-]+$/u.test(prefix)) {
        return [{ origin: 'same', parts: prefix.split('/').filter(Boolean), appendPath: true }];
      }
    }
  }

  for (const { text, open } of destinationOptions(url === undefined || url.type === 'SpreadElement' ? OPAQUE : module.expression(url))) {
    const found = text === undefined ? 'unknown' : urlDestination(text, open);

    if (found === 'unknown') {
      return undefined;
    }

    if (found !== 'external') {
      targets.push(found);
    }
  }

  return targets;
}

/**
 * The destinations of the `*.rewrite(destination)` calls in the middleware
 * module `program`, or undefined when it may rewrite in a way this does
 * not read: a destination whose origin the module does not settle, `rewrite` read
 * other than to call it (`const { rewrite } = NextResponse`,
 * `const go = NextResponse.rewrite`), `NextResponse` used other than to
 * read a named property (`NextResponse[name]`, `const R = NextResponse`),
 * Next.js loaded other than by named imports, or the `x-middleware-rewrite`
 * header, any case, in a string.
 */
function moduleRewriteTargets(program: Program, module: InertModule, guards: ReadonlyMap<string, (pathname: string) => boolean>, fields: ReadonlyMap<number, string>): MiddlewareTarget[] | undefined {
  const targets: MiddlewareTarget[] = [];
  const responses = new Set<string>();
  const conditions = new Map<number, (pathname: string) => boolean>();
  // Visitors enter a node before its children: a callee is known as one,
  // and an identifier as a member's object or a type, when it is entered.
  const read = new Set<number>();
  let known = true;

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== 'ImportSpecifier') {
          known &&= !NEXT_MODULE.test(statement.source.value);
        } else if ((specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) === 'NextResponse') {
          responses.add(specifier.local.name);
          read.add(specifier.local.start).add(specifier.imported.start);
        }
      }
    }
  }

  visit(program, {
    IfStatement({ test, consequent }) {
      const first = consequent.type === 'BlockStatement' ? consequent.body[0] : consequent;

      if (first?.type === 'ReturnStatement' && first.argument !== null && test.type === 'CallExpression' && test.callee.type === 'Identifier' && test.arguments[0]?.type === 'Identifier' && fields.get(test.arguments[0].start) === 'pathname') {
        const guard = guards.get(test.callee.name);

        if (guard !== undefined) {
          conditions.set(first.argument.start, guard);
        }
      }
    },
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        known &&= !NEXT_MODULE.test(literal(node.arguments[0]) ?? 'next');
      }

      if (node.callee.type === 'MemberExpression' && propertyName(node.callee) === 'rewrite') {
        const found = rewriteTargets(node.arguments[0], module, fields);
        read.add(node.callee.start);

        if (found === undefined) {
          known = false;
        } else {
          const matches = conditions.get(node.start);
          targets.push(...(matches === undefined ? found : found.map((target) => ({ ...target, matches }))));
        }
      }
    },
    NewExpression({ callee }) {
      if (callee.type === 'Identifier' && responses.has(callee.name)) {
        read.add(callee.start);
      }
    },
    ImportExpression(node) {
      known &&= !NEXT_MODULE.test(literal(node.source) ?? 'next');
    },
    MemberExpression(node) {
      const name = propertyName(node);

      if (name === 'rewrite' && !read.has(node.start)) {
        known = false;
      }

      if (name !== undefined && node.object.type === 'Identifier') {
        read.add(node.object.start);
      }
    },
    ExportSpecifier(node) {
      known &&= node.local.type !== 'Identifier' || node.local.name !== 'NextResponse' || (node.exported.type === 'Identifier' && node.exported.name === 'NextResponse');
      read.add(node.local.start).add(node.exported.start);
    },
    Identifier(node) {
      known &&= !responses.has(node.name) || read.has(node.start);
    },
    TSTypeReference(node) {
      read.add(node.typeName.start);
    },
    TSTypeQuery(node) {
      read.add(node.exprName.start);
    },
    ObjectPattern(node) {
      known &&= node.properties.every((property) => property.type !== 'Property' || (!property.computed && (property.key.type !== 'Identifier' || property.key.name !== 'rewrite')));
    },
    Literal(node) {
      known &&= typeof node.value !== 'string' || !node.value.toLowerCase().includes('x-middleware-rewrite');
    },
    TemplateElement(node) {
      known &&= !(node.value.cooked ?? node.value.raw).toLowerCase().includes('x-middleware-rewrite');
    },
  });

  return known ? targets : undefined;
}

/**
 * Where the middleware may rewrite a request: each `*.rewrite(destination)`
 * call's destination in it and the project files it imports.
 * A handler that returns only local responses may still pass one to a
 * helper that writes a rewrite header. When a package may supply the
 * response itself, its destination is unknown.
 */
function middlewareTargets(graph: ModuleGraph, file: string): MiddlewareTarget[] | undefined {
  const entry = parseScript(file, graph.text(file));

  if (entry === undefined) {
    return undefined;
  }

  const flow = responseFlow(entry);
  const closure = graph.closure(file);

  if (!flow.local && closure.unknown) {
    return undefined;
  }

  const targets: MiddlewareTarget[] = [];

  for (const module of closure.files) {
    if (!/\.[cm]?[jt]sx?$/u.test(module)) {
      continue;
    }

    if (flow.local && module !== file) {
      if (/x-middleware-rewrite/iu.test(graph.text(module))) {
        return undefined;
      }

      continue;
    }

    const program = module === file ? entry : parseScript(module, graph.text(module));

    if (program === undefined || (!flow.local && graph.externalImports(module).some((specifier) => !NEXT_MODULE.test(specifier) && !isBuiltin(specifier)))) {
      return undefined;
    }

    const { strings, guards } = middlewareImports(graph, module, program);
    const values = new InertModule(program, { imports: strings });
    const found = moduleRewriteTargets(program, values, guards, module === file ? flow.fields : new Map());

    if (found === undefined) {
      return undefined;
    }

    targets.push(...found);
  }

  return targets;
}

/** The compiled sources of the middleware's `config.matcher`; undefined without one, or for one this cannot read, which runs it for every path. */
function middlewareMatchers(graph: ModuleGraph, file: string): RegExp[] | undefined {
  const program = parseScript(file, graph.text(file));
  const config = program === undefined ? OPAQUE : new InertModule(program).namedExport('config');
  const matcher = isInertObject(config) ? config['matcher'] : undefined;
  const entries: readonly Inert[] = stringOptions(matcher) ?? (isInertArray(matcher) ? matcher : []);
  const sources = entries.flatMap((entry): (string | undefined)[] => [...(stringOptions(isInertObject(entry) ? entry['source'] : entry) ?? [undefined])]);
  const compiled = sources.map((source) => (source === undefined ? undefined : compileSource(source)));

  return compiled.length > 0 && compiled.every((entry) => entry !== undefined) ? compiled.map((entry) => entry.regex) : undefined;
}

/** The Turbopack options that change which file an import loads. */
const TURBOPACK_RESOLUTION = new Set(['resolveAlias', 'resolveExtensions', 'rules']);

/**
 * Whether the config module `program` names a `webpack` option, a
 * `tsconfigPath` (`typescript.tsconfigPath`), whose tsconfig's paths alias
 * imports, or Turbopack options (`turbopack`, `experimental.turbo`) that
 * set aliases, extensions or loaders or that it does not write out,
 * anywhere in it: in an object a plugin wraps, or assigned
 * (`config.webpack = ...`). Its value is not read, so a config this cannot
 * evaluate counts too.
 */
function setsBundler(program: Program): boolean {
  let found = false;

  visit(program, {
    Property(node) {
      const key = keyName(node.key);
      const { value } = node;

      found ||= key === 'webpack' || key === 'tsconfigPath';
      found ||=
        (key === 'turbopack' || key === 'turbo') &&
        (value.type !== 'ObjectExpression' || value.properties.some((property) => property.type === 'SpreadElement' || TURBOPACK_RESOLUTION.has(keyName(property.key) ?? '') || (property.computed && keyName(property.key) === undefined)));
    },
    MemberExpression(node) {
      const name = propertyName(node);
      found ||= name === 'webpack' || name === 'turbopack' || name === 'turbo' || name === 'tsconfigPath';
    },
  });

  return found;
}

/** The strings of `value` when it is an array of only strings, else undefined. */
function stringArray(value: Inert | undefined): string[] | undefined {
  return isInertArray(value) && value.every((item) => typeof item === 'string') ? value.map(String) : undefined;
}

/**
 * The rules a `rewrites` or `redirects` value lists: an array, or
 * `beforeFiles`, `afterFiles` and `fallback` arrays; undefined when not
 * known. A rule whose source this cannot read, or one that matches outside
 * the basePath or locale (`basePath: false`, `locale: false`), may serve
 * any path from any page, unless it leads to another host. One whose
 * destination it cannot read serves its source's paths from a destination
 * not known. A source or destination that is one of a few strings, as
 * `flag ? '/blue' : '/red'` is, stands for a rule of each.
 */
function rewriteRules(value: Inert | undefined, scoped: boolean): RewriteRule[] | undefined {
  if (value === undefined) {
    return [];
  }

  const lists: readonly Inert[] = isInertArray(value) ? [value] : isInertObject(value) ? [value['beforeFiles'] ?? [], value['afterFiles'] ?? [], value['fallback'] ?? []] : [OPAQUE];
  const rules: RewriteRule[] = [];

  for (const [phase, list] of lists.entries()) {
    if (!isInertArray(list)) {
      return undefined;
    }

    for (const rule of list) {
      const readable = isInertObject(rule) && rule['basePath'] !== false && rule['locale'] !== false;
      const sources = isInertObject(rule) && readable ? stringOptions(rule['source']) : undefined;
      const captures = isInertObject(rule) && rule['has'] !== undefined;

      // External destinations still affect a matching path when the config is hashed by rule.
      const destinations = destinationOptions(isInertObject(rule) ? rule['destination'] : undefined).filter(({ text, open }) => scoped || text === undefined || urlDestination(text, open) !== 'external');

      if (destinations.length === 0) {
        continue;
      }

      if (sources === undefined) {
        rules.push(UNKNOWN_REWRITE);
        continue;
      }

      for (const source of sources) {
        for (const { text, open } of destinations) {
          rules.push({ source: compileSource(source), destination: text, open, captures, hash: sha256Hex(JSON.stringify([phase, rule])) });
        }
      }
    }
  }

  return rules;
}

/** Sentry adds routing rules only when tunneling is enabled. Keep other plugin calls opaque. */
function routingConfig(program: Program): Inert {
  const counts = bindingCounts(program);
  const wrappers = new Set<string>();

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.source.value === '@sentry/nextjs' && statement.importKind !== 'type') {
      for (const item of statement.specifiers) {
        if (item.type === 'ImportSpecifier' && item.importKind !== 'type' && keyName(item.imported) === 'withSentryConfig' && counts?.get(item.local.name) === 1) {
          wrappers.add(item.local.name);
        }
      }
    }
  }

  const substitutions = new Map<Expression, Expression>();
  const equivalentUses = new Set<number>();

  if (wrappers.size > 0) {
    const module = new InertModule(program);

    visit(program, {
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || !wrappers.has(node.callee.name) || node.arguments.length > 2) {
          return;
        }

        const [config, options] = node.arguments;
        const settings = options === undefined ? {} : options.type === 'SpreadElement' ? OPAQUE : module.expression(options);

        if (config !== undefined && config.type !== 'SpreadElement' && isInertObject(settings) && !Object.hasOwn(settings, 'tunnelRoute')) {
          substitutions.set(node, config);
        }
      },
      'ConditionalExpression:exit'(node) {
        const { consequent, alternate } = node;

        for (const [call, other] of [[consequent, alternate], [alternate, consequent]] as const) {
          const arg = substitutions.get(call);

          if (arg?.type === 'Identifier' && other.type === 'Identifier' && arg.name === other.name && counts?.get(arg.name) === 1) {
            substitutions.set(node, other);
            equivalentUses.add(arg.start);
          }
        }
      },
    });
  }

  return new InertModule(program, { substitutions, equivalentUses }).defaultExport() ?? OPAQUE;
}

/** Only literal values can be split out of a config without hiding other uses of a rule. */
function literalData(node: Expression): boolean {
  if (node.type === 'ArrayExpression') {
    return node.elements.every((item) => item !== null && item.type !== 'SpreadElement' && literalData(item));
  }

  if (node.type === 'ObjectExpression') {
    return node.properties.every((item) => item.type === 'Property' && !item.computed && item.kind === 'init' && keyName(item.key) !== '__proto__' && literalData(item.value));
  }

  return node.type === 'Literal' && (node.value === null || ['boolean', 'string', 'number'].includes(typeof node.value));
}

/**
 * Split a plain config's literal rule lists from the options shared by
 * every request. A wrapper, another statement, or a computed option can
 * make another setting depend on a rule, so keep those configs whole.
 */
function sharedConfig(program: Program, config: Inert): string | undefined {
  const [statement] = program.body;

  if (program.body.length !== 1 || !isInertObject(config)) {
    return undefined;
  }

  const assignment = statement?.type === 'ExpressionStatement' ? statement.expression : undefined;
  const object = statement?.type === 'ExportDefaultDeclaration' ? statement.declaration : assignment?.type === 'AssignmentExpression' && assignment.operator === '=' ? assignment.right : undefined;

  if (object?.type !== 'ObjectExpression') {
    return undefined;
  }

  const names = new Set<string>();
  const shared: string[] = [];

  for (const item of object.properties) {
    if (item.type !== 'Property' || item.computed || item.kind !== 'init') {
      return undefined;
    }

    const key = keyName(item.key);

    if (key === undefined || names.has(key) || key === '__proto__') {
      return undefined;
    }

    names.add(key);
    const value = item.value;

    if (key !== 'rewrites' && key !== 'redirects') {
      if (!literalData(value)) {
        return undefined;
      }

      shared.push(key);
      continue;
    }

    if ((value.type !== 'FunctionExpression' && value.type !== 'ArrowFunctionExpression') || value.params.length > 0 || value.body === null) {
      return undefined;
    }

    const body = value.body;
    const [first] = body.type === 'BlockStatement' ? body.body : [];
    const result = body.type !== 'BlockStatement' ? body : body.body.length === 1 && first?.type === 'ReturnStatement' ? first.argument : undefined;

    if (result == null || !literalData(result)) {
      return undefined;
    }

    const rules = config[key];

    if (isInertArray(rules)) {
      continue;
    }

    if (key !== 'rewrites' || !isInertObject(rules) || Object.keys(rules).some((phase) => !['beforeFiles', 'afterFiles', 'fallback'].includes(phase) || !isInertArray(rules[phase]))) {
      return undefined;
    }
  }

  return sha256Hex(JSON.stringify(shared.map((name) => [name, config[name]])));
}

/**
 * The routing of the app's config, from `files`, its next.config files, and
 * whether it sets how the bundler loads modules. With more than one, which
 * Next.js loads is not assumed, and none is known.
 */
export function readConfig(graph: ModuleGraph, files: readonly string[]): Config {
  const [file] = files;
  const programs = files.map((candidate) => parseScript(candidate, graph.text(candidate)));
  const program = files.length > 1 ? undefined : programs[0];
  const config = file === undefined ? {} : program === undefined ? OPAQUE : routingConfig(program);
  const field = (key: string): Inert | undefined => (isInertObject(config) ? config[key] : OPAQUE);

  const hash = program === undefined ? undefined : sharedConfig(program, config);
  const rewrites = rewriteRules(field('rewrites'), hash !== undefined) ?? [UNKNOWN_REWRITE];
  const redirects = rewriteRules(field('redirects'), hash !== undefined) ?? [UNKNOWN_REWRITE];
  const scopedConfig = file !== undefined && hash !== undefined && [...rewrites, ...redirects].every((rule) => rule.source !== undefined && rule.destination !== undefined && !rule.open) ? { file, hash } : undefined;
  const basePath = field('basePath');
  const i18n = field('i18n');
  const extensions = field('pageExtensions');

  return {
    basePath: basePath === undefined ? '' : typeof basePath === 'string' ? basePath.replace(/\/$/u, '') : undefined,
    locales: i18n === undefined || i18n === null ? [] : stringArray(isInertObject(i18n) ? i18n['locales'] : undefined),
    pageExtensions: extensions === undefined ? DEFAULT_PAGE_EXTENSIONS : stringArray(extensions),
    scopedConfig,
    rewrites,
    redirects,
    customBundler: programs.some((parsed) => parsed === undefined || setsBundler(parsed)),
  };
}

/** The app's middleware in `file`: the paths it runs for and may rewrite to. */
export function readMiddleware(graph: ModuleGraph, file: string): Middleware {
  return { file, matchers: middlewareMatchers(graph, file), targets: middlewareTargets(graph, file) };
}

/** The routing `config` and `middleware` read, as text for the digest: the middleware's matcher decides which paths depend on it at all. */
export function describeRouting(config: Config, middleware: Middleware | undefined): string {
  return JSON.stringify({
    basePath: config.basePath ?? null,
    locales: config.locales ?? null,
    pageExtensions: config.pageExtensions ?? null,
    rewrites: config.scopedConfig === undefined ? config.rewrites.map((rule) => [rule.source?.regex.source ?? null, rule.destination ?? null, rule.open]) : undefined,
    redirects: config.scopedConfig === undefined ? config.redirects.map((rule) => [rule.source?.regex.source ?? null, rule.destination ?? null, rule.open]) : undefined,
    middleware:
      middleware === undefined
        ? null
        : {
            matchers: middleware.matchers?.map((matcher) => matcher.source) ?? null,
            targets: middleware.targets?.map((target) => [target.origin, target.parts.map((part) => (typeof part === 'string' ? part : null))]) ?? null,
          },
  });
}
