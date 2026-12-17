/**
 * The requests a server module makes to the app itself, such as a Server
 * Component that fetches one of the app's route handlers. The browser never
 * sees them, so the module graph reads them from the code: the pathnames a
 * server-side `fetch()` requests and the ones a redirect sends it on to,
 * when the code names them.
 */

import type { Argument, Expression, MemberExpression, Node, ParseResult } from 'oxc-parser';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { bindingCounts, stringConstants } from './string-values.ts';
import { visit } from './visit.ts';

/** Stands for a part of a URL known only at runtime in the text `urlPattern` returns; no URL holds it. */
const DYNAMIC = '\0';

/**
 * Starts the text `urlPattern` returns for `new URL(path, base)`: a URL
 * whose origin is known only at runtime but whose path is `path`. A value
 * known only at runtime in front of a path proves no such thing, since it
 * may hold a path of its own, as `http://localhost:3000/api` does.
 */
const RUNTIME_ORIGIN = '\u0001';

/** The scheme and authority a URL starts with, when it has them. */
const URL_ORIGIN = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/iu;

/**
 * A scheme whose authority the URL parser reads after any number of
 * slashes, or none, when it does not resolve against a base: `http:host`
 * and `http:///host` are `http://host`.
 */
const SPECIAL_SCHEME = /^((?:https?|wss?|ftp):)\/*/iu;

/**
 * Text that could name the global object, which holds `fetch`, or spell a
 * name with an escape, such as `\u0066etch`.
 */
const GLOBAL_TEXT = /\bglobal|\\u/u;

/** The properties of the global object that hold the global object itself, such as `globalThis.self`. */
const GLOBAL_SELF = new Set(['globalThis', 'global', 'self', 'window', 'frames', 'parent', 'top']);

/**
 * An export of a framework module that redirects a request: a function
 * that redirects to its first argument (`redirect`), or a response class
 * with a static `redirect()`, as `Response` has (`response`).
 */
export type RequestExport = {
  readonly module: string;
  readonly name: string;
  readonly kind: 'redirect' | 'response';
};

/** Text that could hold a `fetch` or a redirect, the only code the AST is read for. */
const REQUEST_TEXT = /fetch|redirect|location/iu;

/** The exports of `node:http` and `node:https` that request the URL they are given first. */
const URL_REQUESTS = new Set(['request', 'get']);

/**
 * The options of `request()` and `get()` of `node:http` and `node:https`
 * that leave the host, the port, and the path of the URL as they are.
 */
const URL_REQUEST_OPTIONS = new Set(['method', 'headers', 'auth', 'timeout', 'signal', 'ca', 'cert', 'key', 'pfx', 'passphrase', 'rejectUnauthorized', 'servername', 'ciphers', 'minVersion', 'maxVersion', 'setHost', 'maxHeaderSize', 'insecureHTTPParser', 'joinDuplicateHeaders', 'uniqueHeaders']);

/** The longest text `urlPatterns` reads a name as before it counts as known only at runtime, which bounds a chain such as `const b = a + a`. */
const MAX_PATTERN = 2048;

/** The most texts `urlPatterns` reads an expression as, each branch of a conditional multiplying them, before it counts as known only at runtime. */
const MAX_ALTERNATIVES = 64;

/**
 * A binding of an HTTP client: the module it comes from, by name without
 * `node:`, and the export it holds, or undefined for the module itself.
 * Both are undefined for a name the module binds more than once, which
 * may hold any client.
 */
type ClientBinding = {
  readonly module: string | undefined;
  readonly name: string | undefined;
};

/** The texts `urlPatterns` reads the name at `start` as, `DYNAMIC` for one known only at runtime. */
type Resolve = (node: { readonly name: string; readonly start: number }) => readonly string[];

/** The HTTP client `specifier` loads, by name without `node:`, if any. */
function clientModule(specifier: string): string | undefined {
  const name = specifier.replace(/^node:/u, '');
  return name === 'http' || name === 'https' ? name : undefined;
}

/** `node` without the parentheses and type assertions around it, which leave its value as it is. */
function unwrapped(node: Node): Node {
  let inner = node;

  while (inner.type === 'ParenthesizedExpression' || inner.type === 'ChainExpression' || inner.type === 'TSAsExpression' || inner.type === 'TSSatisfiesExpression' || inner.type === 'TSNonNullExpression' || inner.type === 'TSTypeAssertion') {
    inner = inner.expression;
  }

  return inner;
}

/**
 * Whether `node` is the global object: a name among `globals`, such as
 * `globalThis` or a variable that starts as it, or a property of the
 * global object that holds it, such as `globalThis.self`.
 */
function isGlobalObject(node: Node, globals: ReadonlySet<string>, constants: ReadonlyMap<string, string>): boolean {
  const inner = unwrapped(node);
  return (inner.type === 'Identifier' && globals.has(inner.name)) || (isGlobalMember(inner, globals, constants) && GLOBAL_SELF.has(staticName(inner.property, inner.computed, constants) ?? ''));
}

/** Whether `node` reads a property of the global object, as `isGlobalObject` reads it. */
function isGlobalMember(node: Node, globals: ReadonlySet<string>, constants: ReadonlyMap<string, string>): node is MemberExpression {
  return node.type === 'MemberExpression' && isGlobalObject(node.object, globals, constants);
}

/**
 * The property name `node`, a member's property or an object's key, spells:
 * `a.name`, `a['name']`, `` a[`name`] ``, `{ name: value }`,
 * `{ 'name': value }`, or `a[key]` for a `key` among `constants`, the
 * strings `stringConstants` reads. Undefined for a name known only at
 * runtime, such as `a[key]` for any other `key`.
 */
function staticName(node: Node, computed: boolean, constants: ReadonlyMap<string, string>): string | undefined {
  if (node.type === 'Identifier') {
    return computed ? constants.get(node.name) : node.name;
  }

  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : undefined;
  }

  return node.type === 'TemplateLiteral' && node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? undefined) : undefined;
}

/** Whether `node` is the global `fetch`, as `fetch`, or a `fetch` property of the global object. */
function isFetch(node: Node, globals: ReadonlySet<string>, constants: ReadonlyMap<string, string>): boolean {
  return (node.type === 'Identifier' && node.name === 'fetch') || (isGlobalMember(node, globals, constants) && staticName(node.property, node.computed, constants) === 'fetch');
}

/** Each text of the first of `lists` followed by each of the next, and so on: one of a part's texts when there would be too many. */
function joined(lists: readonly (readonly string[])[]): readonly string[] {
  let texts: readonly string[] = [''];

  for (const list of lists) {
    const parts = texts.length * list.length > MAX_ALTERNATIVES ? [DYNAMIC] : list;
    texts = [...new Set(texts.flatMap((text) => parts.map((part) => `${text}${part}`)))];
  }

  return texts;
}

/** Either text of the two lists, or one known only at runtime when there would be too many. */
function either(first: readonly string[], second: readonly string[]): readonly string[] {
  const texts = [...new Set([...first, ...second])];
  return texts.length > MAX_ALTERNATIVES ? [DYNAMIC] : texts;
}

/**
 * The URL `new URL(input, base)` makes, as `urlPatterns` reads it. A base
 * known only at runtime leaves the origin unknown (`RUNTIME_ORIGIN`).
 */
function urlWithBase(input: string, base: string): string {
  if (URL_ORIGIN.test(input)) {
    return input;
  }

  // A URL that does not parse throws, so it requests nothing, as an empty
  // URL does.
  if (!input.includes(DYNAMIC) && !base.includes(DYNAMIC)) {
    return URL.parse(input, base)?.href ?? '';
  }

  // A path from the root keeps only the origin of a base whose scheme and
  // host are known.
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/iu.exec(base)?.[0];

  if (input.startsWith('/') && origin !== undefined && !origin.includes(DYNAMIC)) {
    return `${origin}${input}`;
  }

  return input.startsWith('/') ? `${RUNTIME_ORIGIN}${input}` : DYNAMIC;
}

/**
 * The texts a `fetch()` argument may be, with `DYNAMIC` for each part known
 * only at runtime: a string, a name as `resolve` reads it, a template
 * literal, a `+` of them, either branch of a conditional or a `??`, `||`,
 * or `&&`, or, when `urls` holds, `new URL(input, base)`. A `URL` is an
 * object that code may change after it is made, as `url.pathname = path`
 * does, so it is read only where it is made and used at once, not
 * through a name.
 */
function urlPatterns(argument: Argument, resolve: Resolve, urls = true): readonly string[] {
  const node = unwrapped(argument);

  if (node.type === 'Literal' && typeof node.value === 'string') {
    return [node.value];
  }

  if (node.type === 'Identifier') {
    return resolve(node);
  }

  if (node.type === 'TemplateLiteral') {
    return joined(node.quasis.flatMap((quasi, index) => {
      const expression = node.expressions[index];
      return [[quasi.value.cooked ?? DYNAMIC], ...(expression === undefined ? [] : [urlPatterns(expression, resolve, urls)])];
    }));
  }

  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return joined([urlPatterns(node.left, resolve, urls), urlPatterns(node.right, resolve, urls)]);
  }

  // A `??`, `||`, or `&&` is one of its sides, as a conditional is one of its branches.
  if (node.type === 'LogicalExpression') {
    return either(urlPatterns(node.left, resolve, urls), urlPatterns(node.right, resolve, urls));
  }

  if (node.type === 'ConditionalExpression') {
    return either(urlPatterns(node.consequent, resolve, urls), urlPatterns(node.alternate, resolve, urls));
  }

  if (urls && node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'URL' && node.arguments[0] !== undefined) {
    const inputs = urlPatterns(node.arguments[0], resolve).map(urlText);
    const bases = node.arguments[1] === undefined ? undefined : urlPatterns(node.arguments[1], resolve).map(urlText);

    if (bases === undefined) {
      return inputs;
    }

    return inputs.length * bases.length > MAX_ALTERNATIVES ? [DYNAMIC] : [...new Set(inputs.flatMap((input) => bases.map((base) => urlWithBase(input, base))))];
  }

  return [DYNAMIC];
}

/**
 * `pattern` as the URL parser reads it: without the tabs and newlines it
 * drops anywhere, the controls and spaces it trims from either end, other
 * than `DYNAMIC` and `RUNTIME_ORIGIN`, or the backslashes it reads as `/`
 * before the query of an `http:` URL.
 */
function urlText(pattern: string): string {
  // oxlint-disable-next-line no-control-regex -- the URL parser trims these controls
  const text = pattern.replace(/[\t\n\r]/gu, '').replace(/^[\u0002-\u0020]+|[\u0002-\u0020]+$/gu, '');
  const query = text.search(/[?#]/u);

  return query === -1 ? text.replaceAll('\\', '/') : text.slice(0, query).replaceAll('\\', '/') + text.slice(query);
}

/** Whether a server listening on this machine serves requests to `hostname`. */
function isLocalHost(hostname: string): boolean {
  // `0.0.0.0` reaches a server listening on every interface of this machine, as loopback does.
  return isLoopbackHost(hostname) || hostname === '0.0.0.0';
}

/**
 * The pathname of the app's URL whose path and query are `rest`: none for a
 * URL that does not parse, which a fetch rejects, and undefined when the
 * path is known only at runtime.
 */
function pathnameOf(rest: string): readonly string[] | undefined {
  const path = rest.split(/[?#]/u)[0] || '/';

  if (!path.startsWith('/') || path.includes(DYNAMIC)) {
    return undefined;
  }

  const url = URL.parse(`http://localhost${path}`);
  return url === null ? [] : [url.pathname];
}

/**
 * The pathnames of the app a server-side `fetch()` of `pattern` requests:
 * the path of a URL with no origin, a loopback origin, or the origin
 * `new URL(path, base)` gives. None for another host, for a URL that does
 * not parse, or for a relative URL, which a server cannot fetch. Undefined
 * when the URL may be the app's and its path is known only at runtime, as
 * when it starts with a value known only at runtime.
 */
function localPathnames(pattern: string): readonly string[] | undefined {
  const text = urlText(pattern);

  if (text.startsWith(RUNTIME_ORIGIN)) {
    return pathnameOf(text.slice(RUNTIME_ORIGIN.length));
  }

  if (!text.includes(DYNAMIC)) {
    const url = URL.parse(text);

    if (url !== null) {
      return isLocalHost(url.hostname) ? [url.pathname] : [];
    }
  }

  const absolute = text.replace(SPECIAL_SCHEME, '$1//');
  const origin = URL_ORIGIN.exec(absolute);

  if (origin === null) {
    if (absolute.startsWith('/')) {
      return pathnameOf(absolute);
    }

    // A part known only at runtime before the first `/`, `?`, or `#` may
    // complete a scheme, as `http${s}://` does, unless a scheme ends first.
    // A relative URL or another scheme requests nothing from a server.
    const head = absolute.split(/[/?#]/u)[0] ?? '';
    return head.includes(DYNAMIC) && !/^[a-z][a-z\d+.-]*:/iu.test(head) ? undefined : [];
  }

  // Any part of the authority known only at runtime, even what looks like
  // a port, may hold a path or a host of its own, as `3000/v1` or
  // `@example.com` would, so neither the host nor the path is known.
  const host = origin[1] ?? '';

  if (host.includes(DYNAMIC)) {
    return undefined;
  }

  const hostname = URL.parse(`http://${host}`)?.hostname;

  if (hostname === undefined || !isLocalHost(hostname)) {
    return [];
  }

  return pathnameOf(absolute.slice(origin[0].length));
}

/**
 * The pathnames of the app a redirect to `pattern` sends a client on to:
 * the path of a URL with no origin or a loopback origin, as for a fetch.
 * Undefined for a relative URL, which resolves against a request URL known
 * only at runtime, as `http:/path` does against an `http:` page.
 */
function redirectPathnames(pattern: string): readonly string[] | undefined {
  const text = urlText(pattern);
  return URL_ORIGIN.test(text) || text.startsWith('/') || text.startsWith(RUNTIME_ORIGIN) ? localPathnames(text) : undefined;
}

/**
 * The pathnames of the app the parsed module requests from the server:
 * Empty for a client component (`'use client'`), whose fetches
 * run in the browser where the run sees them. A server-side fetch follows
 * a redirect, so the destinations of the module's redirects count too:
 * `Response.redirect()`, the redirects `requestExports` names, and the
 * `Location` header of a response it creates with an object of headers.
 * The runner observes destinations known only at runtime. An unresolved
 * request must not discard the known paths in the same module.
 */
export function serverRequests(parsed: ParseResult, source: string, specifiers: readonly string[], requestExports: readonly RequestExport[]): { fetches: string[]; redirects: string[] } {
  const client = specifiers.some((specifier) => clientModule(specifier) !== undefined);
  const isRequestModule = (specifier: string): boolean => requestExports.some((entry) => entry.module === specifier);

  // Reading the AST costs more than the module record, so it is read only
  // for a module that imports an HTTP client or a module `requestExports`
  // names, or whose text could hold a fetch, a redirect or a require.
  if (
    !client &&
    !specifiers.some(isRequestModule) &&
    !REQUEST_TEXT.test(source) &&
    !GLOBAL_TEXT.test(source) &&
    !source.includes('require')
  ) {
    return { fetches: [], redirects: [] };
  }

  const { program } = parsed;

  if (program.body.some((statement) => statement.type === 'ExpressionStatement' && 'directive' in statement && statement.directive === 'use client')) {
    return { fetches: [], redirects: [] };
  }

  const constants = stringConstants(program);
  const counts = bindingCounts(program);

  // A `const` the module binds once reads as its first value wherever its
  // block holds the reference. Elsewhere the name is another variable.
  const locals = new Map<string, { readonly init: Expression; readonly start: number; readonly end: number }>();
  const patterns = new Map<string, readonly string[]>();
  const resolving = new Set<string>();

  const resolve: Resolve = ({ name, start }) => {
    const constant = constants.get(name);
    const local = locals.get(name);

    if (constant !== undefined) {
      return [constant];
    }

    if (local === undefined || counts?.get(name) !== 1 || start < local.start || start > local.end || resolving.has(name)) {
      return [DYNAMIC];
    }

    let texts = patterns.get(name);

    if (texts === undefined) {
      resolving.add(name);
      texts = [...new Set(urlPatterns(local.init, resolve, false).map((text) => (text.length > MAX_PATTERN ? DYNAMIC : text)))];
      resolving.delete(name);
      patterns.set(name, texts);
    }

    return texts;
  };

  // A variable that starts as the global object, such as
  // `const g = globalThis`, reaches `fetch` as `globalThis` does, so its
  // properties are read as the global object's. A name that only shadows
  // such a variable is read the same way, which may count a request the
  // module never makes but misses none. So with the bindings of an HTTP
  // client.
  const globals = new Set(['globalThis', 'global']);
  const clients = new Map<string, ClientBinding>();

  /** The HTTP client `node` holds: a binding of one, or a `require()` of one. */
  const clientOf = (node: Node): ClientBinding | undefined => {
    const inner = unwrapped(node);

    if (inner.type === 'Identifier') {
      return clients.get(inner.name);
    }

    if (inner.type !== 'CallExpression' || inner.callee.type !== 'Identifier' || inner.callee.name !== 'require' || inner.arguments[0] === undefined) {
      return undefined;
    }

    const [specifier, ...others] = urlPatterns(inner.arguments[0], resolve);
    const module = specifier === undefined || others.length > 0 || specifier.includes(DYNAMIC) ? undefined : clientModule(specifier);
    return module === undefined ? undefined : { module, name: undefined };
  };

  const bindClient = (name: string, binding: ClientBinding): void => {
    clients.set(name, counts?.get(name) === 1 && !clients.has(name) ? binding : { module: undefined, name: undefined });
  };

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
      const module = clientModule(statement.source.value);

      // An import binds its name in the whole module, so the name no longer
      // reads the global object, as `import global from './global.css'` does.
      // A type import binds no value.
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') {
          continue;
        }

        globals.delete(specifier.local.name);

        if (module !== undefined) {
          bindClient(specifier.local.name, { module, name: specifier.type === 'ImportSpecifier' ? staticName(specifier.imported, false, constants) : undefined });
        }
      }
    }
  }

  const scopes: { readonly start: number; readonly end: number }[] = [program];

  const enter = ({ start, end }: { readonly start: number; readonly end: number }): void => {
    scopes.push({ start, end });
  };

  const exit = (): void => {
    scopes.pop();
  };

  visit(program, {
    BlockStatement: enter,
    'BlockStatement:exit': exit,
    StaticBlock: enter,
    'StaticBlock:exit': exit,
    TSModuleBlock: enter,
    'TSModuleBlock:exit': exit,
    ForStatement: enter,
    'ForStatement:exit': exit,
    // A `const` in a `case` scopes to the cases, which leave out the value
    // the switch tests.
    SwitchStatement({ cases, end }) {
      scopes.push({ start: cases[0]?.start ?? end, end });
    },
    'SwitchStatement:exit': exit,
    VariableDeclaration({ kind, declare, declarations }) {
      const scope = scopes.at(-1) ?? program;

      for (const { id, init } of kind === 'const' && !declare ? declarations : []) {
        if (id.type === 'Identifier' && init !== null) {
          locals.set(id.name, { init, start: scope.start, end: scope.end });
        }
      }
    },
    VariableDeclarator({ id, init }) {
      const binding = init === null ? undefined : clientOf(init);

      if (id.type === 'Identifier' && init !== null && isGlobalObject(init, globals, constants)) {
        globals.add(id.name);
      } else if (binding !== undefined && id.type === 'Identifier') {
        bindClient(id.name, binding);
      } else if (binding?.name === undefined && binding !== undefined && id.type === 'ObjectPattern') {
        for (const property of id.properties) {
          const name = property.type === 'Property' ? staticName(property.key, property.computed, constants) : undefined;

          if (property.type === 'Property' && property.value.type === 'Identifier' && name !== undefined) {
            bindClient(property.value.name, { module: binding.module, name });
          }
        }
      }
    },
  });

  const fetches = new Set<string>();
  const destinations = new Set<string>();

  /** Adds the pathnames `read` gives for each text `node` may be. */
  const addEach = (requests: Set<string>, node: Argument, read: (pattern: string) => readonly string[] | undefined): void => {
    for (const pattern of urlPatterns(node, resolve)) {
      for (const pathname of read(pattern) ?? []) {
        requests.add(pathname);
      }
    }
  };

  const redirects = new Set<string>();
  const responses = new Set(['Response']);

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && isRequestModule(statement.source.value)) {
      for (const specifier of statement.specifiers) {
        if (statement.importKind === 'type' || specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') {
          continue;
        }

        const imported = staticName(specifier.imported, false, constants);
        const kind = requestExports.find((entry) => entry.module === statement.source.value && entry.name === imported)?.kind;

        if (kind === 'redirect') {
          redirects.add(specifier.local.name);
        } else if (kind === 'response') {
          responses.add(specifier.local.name);
        }
      }
    }
  }

  const isResponse = (node: Node): boolean => node.type === 'Identifier' && responses.has(node.name);
  const isRedirect = (node: Node): boolean =>
    (node.type === 'Identifier' && redirects.has(node.name)) || (node.type === 'MemberExpression' && isResponse(node.object) && staticName(node.property, node.computed, constants) === 'redirect');

  /** The export of an HTTP client `callee` calls: a binding of one, or a property of the module itself. */
  const clientCallee = (callee: Node): ClientBinding | undefined => {
    if (callee.type === 'Identifier') {
      return clients.get(callee.name);
    }

    const object = callee.type === 'MemberExpression' ? clientOf(callee.object) : undefined;
    return callee.type === 'MemberExpression' && object !== undefined && object.name === undefined ? { module: object.module, name: staticName(callee.property, callee.computed, constants) } : undefined;
  };

  visit(program, {
    CallExpression(node) {
      const { callee, arguments: [url] } = node;
      const target = clientCallee(callee);

      if (target !== undefined && (target.module === 'http' || target.module === 'https') && URL_REQUESTS.has(target.name ?? '')) {
        // After the URL come options, which may change it unless each is
        // one `URL_REQUEST_OPTIONS` names, and a callback.
        const [, ...rest] = node.arguments;
        const options = rest[0]?.type === 'ObjectExpression' ? rest.shift() : undefined;
        const fixed = options?.type !== 'ObjectExpression' || options.properties.every((property) => property.type === 'Property' && URL_REQUEST_OPTIONS.has(staticName(property.key, property.computed, constants) ?? ''));
        const plain = url !== undefined && url.type !== 'SpreadElement' && fixed && rest.length <= 1 && (rest[0] === undefined || rest[0].type === 'ArrowFunctionExpression' || rest[0].type === 'FunctionExpression');

        if (plain) {
          addEach(fetches, url, localPathnames);
        }
      } else if (url !== undefined && isFetch(callee, globals, constants)) {
        addEach(fetches, url, localPathnames);
      } else if (url !== undefined && isRedirect(callee)) {
        addEach(destinations, url, redirectPathnames);
      }
    },
    NewExpression({ callee, arguments: [, init] }) {
      if (!isResponse(callee) || init?.type !== 'ObjectExpression') {
        return;
      }

      const headers = init.properties.find((property) => property.type === 'Property' && staticName(property.key, property.computed, constants) === 'headers');

      if (headers?.type === 'Property' && headers.value.type === 'ObjectExpression') {
        for (const header of headers.value.properties) {
          if (header.type === 'Property' && staticName(header.key, header.computed, constants)?.toLowerCase() === 'location') {
            addEach(destinations, header.value, redirectPathnames);
          }
        }
      }
    },
  });

  return { fetches: [...fetches], redirects: [...destinations] };
}
