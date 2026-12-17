/**
 * A Next.js app's production build, as `next build` writes it to `.next`:
 * the routing Next.js resolved from the config however it is written
 * (basePath, locales, page extensions, redirects and rewrites with the
 * basePath and locale in their patterns, the middleware's matchers), the
 * pages in the order Next.js matches them, and the files each page's
 * server output reads at runtime. Prerendered pages count by their served
 * content, ignoring the build id in Next.js metadata. No project code runs.
 *
 * A missing, malformed, development, or unsupported build throws: the
 * caller cannot tell which pages it serves without one.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import type { MiddlewareTarget } from './nextjs-routing.ts';
import { ANY, RSC_SUFFIX, compileSource, destinationParts, matchSource, routeMatches, sourceMayMatch, type CompiledSource, type PathPart } from './route-patterns.ts';

/** A page of the build: an App Router page, route handler or metadata route, or a Pages Router page or API route. */
export type BuildPage = {
  readonly router: 'app' | 'pages';
  /** The URL pattern it serves, such as `/blog/[slug]`, without basePath and locale. */
  readonly page: string;
  /** For the App Router, its entry below the app directory, such as `(shop)/blog/[slug]/page`; for the Pages Router, `page`. */
  readonly entry: string;
  /** Whether Next.js builds it without a source file when the app has none, such as `_not-found` or `/_error`. */
  readonly builtin: boolean;
  /** The project files its server output reads at runtime besides the build and packages, such as a JSON file read with `fs`, absolute. */
  readonly traced: readonly string[];
  /** The emitted entry and its chunks when the build identifies both sides of the route. */
  readonly compiled?: string | undefined;
};

/** What serving one request depends on in the build. */
type BuildRoute = {
  readonly details: ReadonlyMap<string, string>;
  readonly pages: ReadonlySet<BuildPage>;
  /** The public files it may serve, relative to the public directory. */
  readonly publicFiles: ReadonlySet<string>;
  /** Whether it may render the app's not-found page. */
  readonly notFound: boolean;
  /** Whether the middleware runs for it. */
  readonly middleware: boolean;
  /** The paths, with basePath, it leads the server to request: a redirect's destination, or a rewrite to another app on this computer. */
  readonly requests: ReadonlySet<string>;
  /** Why it may lead to any page or path; empty when every destination is known. */
  readonly reasons: readonly string[];
};

/** How the router reads what the build does not hold. */
type RouteOptions = {
  /** Where the middleware may rewrite to, read from its source; undefined when not known. */
  readonly middlewareTargets: readonly MiddlewareTarget[] | undefined;
  /** Whether the app's public directory holds `file`, relative to it. */
  publicFile(file: string): boolean;
};

/** An app's production build. */
type NextBuild = {
  readonly allDetails: ReadonlyMap<string, string>;
  readonly pageExtensions: readonly string[];
  readonly pages: readonly BuildPage[];
  /** Whether the build has middleware (`middleware` or `proxy`). */
  readonly middleware: boolean;
  /** Whether the resolved config sets Turbopack aliases, extensions or loaders, or a tsconfig other than `tsconfig.json`; a `webpack` function is not in it. */
  readonly customBundler: boolean;
  /** The resolved routing as text, for the digest: neither the build id nor output file names. */
  readonly description: string;
  /**
   * What serving `pathname` depends on, with the basePath and locale as a
   * request has them, a data request already turned into its page path.
   * Undefined when the app does not serve it: outside its basePath, with
   * no rule for paths outside it.
   */
  route(pathname: string, options: RouteOptions): BuildRoute | undefined;
};

/** A redirect or rewrite of the routes manifest. */
type Rule = {
  readonly hash: string;
  /** Where it is, for a reason that names it without its values: `rewrites.afterFiles[2]`. */
  readonly name: string;
  readonly regex: RegExp;
  /** Its source compiled, for the parameters its destination takes; undefined when this cannot read it. */
  readonly source: CompiledSource | undefined;
  readonly destination: string;
  /** Whether a `has` or `missing` condition decides it, so it may not apply. */
  readonly conditional: boolean;
  /** Whether a `has` condition captures parameters, which may take the place of the source's in the destination. */
  readonly captures: boolean;
  /** Whether Next.js added it, such as the trailing-slash redirect, which serves no path outside the basePath. */
  readonly internal: boolean;
};

/** A route of the routes manifest, with its pages: more than one when App Router entries share a URL, such as an intercepting route. */
type Route = {
  readonly pattern: readonly string[];
  readonly regex: RegExp;
  readonly pages: readonly BuildPage[];
};

type Json = { readonly [key: string]: unknown };

/** The build directory Next.js writes without `distDir`, the only one this reads. */
const DIST_DIR = '.next';

/** How many paths rewrites, or redirects within the app, may lead one request to before it counts as any page. */
const MAX_REWRITTEN = 64;

/** App Router entries Next.js builds without a source file when the app has none. */
const BUILTIN_APP_ENTRIES = new Set(['_not-found/page', '_global-error/page']);

/** Pages Router pages Next.js builds without a source file when the app has none. */
const BUILTIN_PAGES = new Set(['/404', '/500', '/_error', '/_app', '/_document']);

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `part` decoded, or as it is when it is not valid percent-encoding. */
function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The path of `parts`, undefined with `ANY` in them. */
function pathOf(parts: readonly PathPart[]): string | undefined {
  return parts.every((part): part is string => typeof part === 'string') ? `/${parts.join('/')}` : undefined;
}

/** The parts of `pathname`, as a request has them. */
function partsOf(pathname: string): string[] {
  return pathname.split('/').filter((part) => part !== '');
}

/**
 * Reads the production build of the Next.js app in `appRoot`, absolute and
 * with symlinks resolved, in the project at `projectRoot`. `projectFiles`
 * holds the project's files, absolute: a file a page's trace names counts
 * only when it is one, so a trace cannot add a file outside the project,
 * an installed package, or a generated one.
 */
export function readNextBuild(projectRoot: string, appRoot: string, projectFiles: ReadonlySet<string>): NextBuild {
  const distDir = path.join(appRoot, DIST_DIR);
  const realDistDir = realpathOfExisting(distDir);
  const app = path.relative(projectRoot, appRoot).split(path.sep).join('/') || '.';
  const where = `the Next.js app in ${app}`;

  const fail = (problem: string): Error => new Error(`${where} has ${problem}: run \`next build\` for the app before the tests, as result reuse with \`nextjs-build\` reads the production build in ${DIST_DIR}`);
  const malformed = (relative: string, what: string): Error => new Error(`${where} has a malformed ${DIST_DIR}/${relative}: ${what}`);

  // A file a manifest names must be in the build directory: a manifest is
  // not trusted to name a file elsewhere, even through a symlink.
  const buildFile = (relative: string): string => {
    const file = path.resolve(distDir, relative);

    if (!isStrictlyInside(distDir, file) || !isStrictlyInside(realDistDir, realpathOfExisting(file))) {
      throw malformed(relative, 'it names a file outside the build directory');
    }

    return file;
  };

  const readText = (relative: string, optional = false): string | undefined => {
    try {
      return readFileSync(buildFile(relative), 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        if (optional) {
          return undefined;
        }

        throw fail(`no ${DIST_DIR}/${relative}`);
      }

      throw error;
    }
  };

  const readJson = (relative: string, optional = false): Json | undefined => {
    const text = readText(relative, optional);

    if (text === undefined) {
      return undefined;
    }

    let value: unknown;

    try {
      value = JSON.parse(text);
    } catch {
      throw malformed(relative, 'it is not JSON');
    }

    if (!isJson(value)) {
      throw malformed(relative, 'it is not an object');
    }

    return value;
  };

  const required = (relative: string): Json => {
    const value = readJson(relative);

    if (value === undefined) {
      throw fail(`no ${DIST_DIR}/${relative}`);
    }

    return value;
  };

  const strings = (value: unknown, relative: string, what: string): readonly string[] => {
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
      throw malformed(relative, `${what} is not a list of strings`);
    }

    return value;
  };

  const objects = (value: unknown, relative: string, what: string): readonly Json[] => {
    if (!Array.isArray(value) || !value.every(isJson)) {
      throw malformed(relative, `${what} is not a list of objects`);
    }

    return value;
  };

  const string = (value: unknown, relative: string, what: string): string => {
    if (typeof value !== 'string') {
      throw malformed(relative, `${what} is not a string`);
    }

    return value;
  };

  const regex = (source: string, flags: string, relative: string, what: string): RegExp => {
    try {
      return new RegExp(source, flags);
    } catch {
      throw malformed(relative, `${what} is not a regular expression`);
    }
  };

  // `next dev` writes no BUILD_ID or required-server-files.json, and an
  // older one writes `development` as the build id.
  const buildId = readText('BUILD_ID')?.trim();

  if (buildId === undefined || buildId === '' || buildId === 'development') {
    throw fail(`no production build in ${DIST_DIR}, only a development one`);
  }

  const serverFiles = required('required-server-files.json');
  const config = serverFiles['config'];

  if (!isJson(config)) {
    throw malformed('required-server-files.json', 'config is not an object');
  }

  if (typeof serverFiles['appDir'] !== 'string' || realpathOfExisting(serverFiles['appDir']) !== appRoot) {
    throw fail(`a build in ${DIST_DIR} made for another directory`);
  }

  if (config['distDir'] !== DIST_DIR) {
    throw new Error(`${where} builds to a distDir other than ${DIST_DIR}, which result reuse with \`nextjs-build\` does not read`);
  }

  if (config['output'] === 'export') {
    throw new Error(`${where} builds a static export (\`output: 'export'\`), which result reuse with \`nextjs-build\` does not read, as \`next start\` does not serve it`);
  }

  if (config['useFileSystemPublicRoutes'] === false) {
    throw new Error(`${where} turns off \`useFileSystemPublicRoutes\`, so a custom server routes its requests, which result reuse with \`nextjs-build\` does not read`);
  }

  const pageExtensions = strings(config['pageExtensions'], 'required-server-files.json', 'config.pageExtensions');
  const experimental = config['experimental'];
  const turbopack = [config['turbopack'], isJson(experimental) ? experimental['turbo'] : undefined];
  const typescript = config['typescript'];
  const tsconfigPath = isJson(typescript) ? typescript['tsconfigPath'] : undefined;
  const customTurbopack = turbopack.some((options) => isJson(options) && ['resolveAlias', 'resolveExtensions', 'rules'].some((key) => {
    const value = options[key];
    return Array.isArray(value) ? value.length > 0 : isJson(value) ? Object.keys(value).length > 0 : value !== undefined && value !== null;
  }));
  const customBundler = customTurbopack || (tsconfigPath !== undefined && tsconfigPath !== null && tsconfigPath !== 'tsconfig.json');

  // Routing.
  const routes = required('routes-manifest.json');

  if (routes['version'] !== 3) {
    throw new Error(`${where} has a ${DIST_DIR}/routes-manifest.json of a version result reuse with \`nextjs-build\` does not read: build it with Next.js 13.4 or later`);
  }

  const basePath = string(routes['basePath'], 'routes-manifest.json', 'basePath').replace(/\/$/u, '');
  const i18n = routes['i18n'];
  const locales = isJson(i18n) ? strings(i18n['locales'], 'routes-manifest.json', 'i18n.locales') : [];
  const domains = isJson(i18n) && i18n['domains'] !== undefined ? objects(i18n['domains'], 'routes-manifest.json', 'i18n.domains') : [];
  const defaultLocales = isJson(i18n) ? [...new Set([i18n['defaultLocale'], ...domains.map((domain) => domain['defaultLocale'])].map((locale) => string(locale, 'routes-manifest.json', 'i18n.defaultLocale')))] : [];
  // Next.js writes its patterns for regular expressions without the `u`
  // flag, where `\-` is a valid escape, and matches redirects and rewrites
  // in any case unless the config asks otherwise.
  const caseSensitive = routes['caseSensitive'] === true;
  const ruleFlags = caseSensitive ? '' : 'i';

  const readRules = (value: unknown, name: string): Rule[] =>
    objects(value, 'routes-manifest.json', name).map((rule, index) => {
      const what = `${name}[${index}]`;
      const source = string(rule['source'], 'routes-manifest.json', `${what}.source`);

      return {
        name: what,
        hash: sha256Hex(JSON.stringify([name, rule])),
        regex: regex(string(rule['regex'], 'routes-manifest.json', `${what}.regex`), ruleFlags, 'routes-manifest.json', `${what}.regex`),
        source: compileSource(source),
        destination: string(rule['destination'], 'routes-manifest.json', `${what}.destination`),
        conditional: rule['has'] !== undefined || rule['missing'] !== undefined,
        captures: rule['has'] !== undefined,
        internal: rule['internal'] === true,
      };
    });

  const rewrites = routes['rewrites'];
  const redirects = readRules(routes['redirects'], 'redirects');
  const beforeFiles = isJson(rewrites) ? readRules(rewrites['beforeFiles'], 'rewrites.beforeFiles') : [];
  const afterFiles = isJson(rewrites) ? readRules(rewrites['afterFiles'], 'rewrites.afterFiles') : readRules(rewrites, 'rewrites');
  const fallback = isJson(rewrites) ? readRules(rewrites['fallback'], 'rewrites.fallback') : [];

  // Middleware: `middleware.ts` on the edge runtime, or `proxy.ts` and a
  // Node.js runtime middleware in the functions config since Next.js 15.
  const middlewareManifest = required('server/middleware-manifest.json');
  const edgeMiddleware = middlewareManifest['middleware'];
  const edgeFunctions = middlewareManifest['functions'] ?? {};
  const nodeFunctions = readJson('server/functions-config-manifest.json', true)?.['functions'] ?? {};

  if (!isJson(edgeMiddleware) || !isJson(edgeFunctions) || !isJson(nodeFunctions)) {
    throw malformed('server/middleware-manifest.json', 'middleware or functions is not an object');
  }

  const nodeMiddleware = nodeFunctions['/_middleware'];
  const middlewareEntries = [
    ...Object.values(edgeMiddleware).map((entry) => ({ relative: 'server/middleware-manifest.json', matchers: isJson(entry) ? entry['matchers'] : undefined })),
    ...(isJson(nodeMiddleware) ? [{ relative: 'server/functions-config-manifest.json', matchers: nodeMiddleware['matchers'] }] : []),
  ];
  const matchers = middlewareEntries.flatMap(({ relative, matchers: value }) =>
    objects(value, relative, 'the middleware matchers').map((matcher) => regex(string(matcher['regexp'], relative, 'a middleware matcher'), '', relative, 'a middleware matcher')),
  );

  // Pages, in the order Next.js matches them.
  const appPaths = readJson('app-path-routes-manifest.json', true) ?? {};
  const appOutputs = readJson('server/app-paths-manifest.json', true) ?? {};

  const appAssets = readJson('app-build-manifest.json', true)?.['pages'];
  const pageOutputs = readJson('server/pages-manifest.json', true);
  const pageAssets = readJson('build-manifest.json', true)?.['pages'];
  const hashes = new Map<string, string>();

  const pageHtml = (html: string): string => html.replaceAll(`"buildId":"${buildId}"`, '"buildId":null').replaceAll(`/_next/static/${buildId}/`, '/_next/static/');

  const clientFiles = (manifest: unknown, key: string): readonly string[] | undefined => {
    const files = isJson(manifest) ? manifest[key] : undefined;

    return Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === 'string' && file.startsWith('static/')) ? files : undefined;
  };

  const tracePage = (relative: string, edge: boolean, builtin: boolean, client: readonly string[] | undefined, output: unknown): Pick<BuildPage, 'traced' | 'compiled'> => {
    if (edge) {
      return { traced: [] };
    }

    const trace = readJson(relative, true);

    if (trace === undefined) {
      if (builtin) {
        return { traced: [] };
      }

      throw fail(`no ${DIST_DIR}/${relative}, the trace of what a page reads at runtime`);
    }

    const directory = path.dirname(buildFile(relative));
    const files = strings(trace['files'], relative, 'files').map((file) => path.resolve(directory, file));
    const traced = files.filter((file) => projectFiles.has(file) && path.basename(file) !== 'package.json' && !file.split(path.sep).some((part) => part === 'node_modules' || part === DIST_DIR));

    // A server trace alone says nothing about code sent to the browser.
    // Only server-only handlers need no client asset list.
    if (builtin || client === undefined || typeof output !== 'string' || !/^(?:pages|app)\/.+\.(?:js|html)$/u.test(output)) {
      return { traced };
    }

    const server = files.filter((file) => isStrictlyInside(distDir, file) && /\.(?:c?js|mjs|css|wasm)$/u.test(file)).map((file) => path.relative(distDir, file));
    const assets = [`server/${output}`, ...server.toSorted(), ...client];
    const compiled = assets.map((asset) => {
      let hash = hashes.get(asset);

      if (hash === undefined) {
        const bytes = readFileSync(buildFile(asset));
        hash = asset.endsWith('.html') ? sha256Hex(pageHtml(bytes.toString('utf8'))) : sha256Hex(bytes);
        hashes.set(asset, hash);
      }

      return [asset, hash];
    });

    return { traced, compiled: sha256Hex(JSON.stringify(compiled)) };
  };

  const appPages = new Map<string, BuildPage[]>();

  for (const [key, page] of Object.entries(appPaths)) {
    const entry = key.replace(/^\//u, '');
    const output = appOutputs[key];
    const pageUrl = string(page, 'app-path-routes-manifest.json', key);

    if (typeof output !== 'string') {
      throw malformed('server/app-paths-manifest.json', `it has no output for ${key}`);
    }

    const builtin = BUILTIN_APP_ENTRIES.has(entry);
    const client = entry.endsWith('/route') || entry === 'route' ? [] : clientFiles(appAssets, key);
    const built: BuildPage = { router: 'app', page: pageUrl, entry, builtin, ...tracePage(`server/${output}.nft.json`, Object.hasOwn(edgeFunctions, key), builtin, client, output) };

    appPages.set(pageUrl, [...(appPages.get(pageUrl) ?? []), built]);
  }

  const readRoutes = (value: unknown, what: string): Route[] =>
    objects(value, 'routes-manifest.json', what).map((route, index) => {
      const page = string(route['page'], 'routes-manifest.json', `${what}[${index}].page`);
      const pagesFile = `server/pages${page === '/' ? '/index' : page}.js.nft.json`;
      const builtin = BUILTIN_PAGES.has(page);
      const client = page === '/api' || page.startsWith('/api/') ? [] : clientFiles(pageAssets, page);

      return {
        pattern: partsOf(page),
        regex: regex(string(route['regex'], 'routes-manifest.json', `${what}[${index}].regex`), '', 'routes-manifest.json', `${what}[${index}].regex`),
        pages: appPages.get(page) ?? [{ router: 'pages', page, entry: page, builtin, ...tracePage(pagesFile, Object.hasOwn(edgeFunctions, page), builtin, client, pageOutputs?.[page]) }],
      };
    });

  const staticRoutes = readRoutes(routes['staticRoutes'], 'staticRoutes');
  const dynamicRoutes = readRoutes(routes['dynamicRoutes'], 'dynamicRoutes');
  const allRoutes = [...staticRoutes, ...dynamicRoutes];
  const routed = new Set(allRoutes.map((route) => route.pattern.join('/')));

  // Mixed-router builds can emit internal error entries without a
  // public route for them. Keep their traces but require a route for
  // every user page.
  for (const [page, entries] of appPages) {
    if (!routed.has(partsOf(page).join('/')) && entries.some((entry) => !entry.builtin)) {
      throw malformed('routes-manifest.json', `it has no route for the page ${page}`);
    }
  }

  const description = JSON.stringify({ basePath, locales, defaultLocales, caseSensitive, pageExtensions });
  const allDetails = new Map<string, string>();
  const allRules = [...redirects, ...beforeFiles, ...afterFiles, ...fallback];
  allDetails.set('all routing rules', sha256Hex(JSON.stringify([allRules.map((rule) => rule.hash), middlewareEntries])));

  // A single source such as articles/[slug] can produce many distinct
  // responses. Snapshot them before any test runs, including the data
  // used on client navigation. Next generates a fresh build id on each
  // build, so remove it only in the metadata fields that carry it.
  const manifest = required('prerender-manifest.json');
  const generated = manifest['routes'];

  if (manifest['version'] !== 4 || !isJson(generated)) {
    throw malformed('prerender-manifest.json', 'expected version 4 with a routes object');
  }

  const outputs = new Map<string, string>();

  for (const [pathname, entry] of Object.entries(generated)) {
    if (!isJson(entry) || !pathname.startsWith('/') || pathname.includes('\\') || pathname.split('/').some((part) => part === '..' || part === '.')) {
      throw malformed('prerender-manifest.json', 'invalid prerendered route');
    }

    const data = entry['dataRoute'];
    const name = pathname === '/' ? '/index' : pathname;
    const appPage = typeof data === 'string' && data.endsWith('.rsc');
    const pagesPage = typeof data === 'string' && data.endsWith('.json');

    if (!appPage && !pagesPage) {
      continue;
    }

    const base = `server/${appPage ? 'app' : 'pages'}${name}`;
    const html = readText(`${base}.html`);
    // Flight can carry binary data. Latin-1 preserves each byte while
    // allowing the ASCII build metadata to be split out of the stream.
    const payload = readFileSync(buildFile(`${base}.${appPage ? 'rsc' : 'json'}`), 'latin1');
    const content = appPage
      ? [html?.split(`\\"b\\":\\"${buildId}\\"`), payload.split(`"b":"${buildId}"`)]
      : [html === undefined ? undefined : pageHtml(html), payload];
    const hash = sha256Hex(JSON.stringify([entry['initialStatus'], entry['initialHeaders'], entry['initialRevalidateSeconds'], ...content]));
    outputs.set(pathname, hash);
    allDetails.set(`prerendered page ${pathname}`, hash);
  }

  const route = (pathname: string, options: RouteOptions): BuildRoute | undefined => {
    const pages = new Set<BuildPage>();
    const details = new Map<string, string>();
    const matchedRules: string[] = [];
    const includePage = (name: string): void => {
      const hash = outputs.get(name);

      if (hash !== undefined) {
        details.set(`prerendered page ${name}`, hash);
      }
    };
    const publicFiles = new Set<string>();
    const requests = new Set<string>();
    const reasons = new Set<string>();
    let notFound = false;
    let middleware = false;
    let applies = false;

    const inBasePath = (parts: readonly PathPart[]): readonly PathPart[] | undefined => {
      const base = partsOf(basePath);

      if (base.every((part, index) => parts[index] === part)) {
        return parts.slice(base.length);
      }

      return parts[0] === ANY ? parts : undefined;
    };

    const withoutLocale = (parts: readonly PathPart[]): readonly PathPart[] => {
      const [first] = parts;
      return typeof first === 'string' && locales.some((locale) => locale.toLowerCase() === first.toLowerCase()) ? parts.slice(1) : parts;
    };

    // `target` with the trailing slash `rule`'s destination ends in, as
    // with `trailingSlash: true`, where the path without it redirects.
    const slashed = (rule: Rule, target: string): string => (target !== '/' && rule.destination.replace(/[?#].*$/su, '').endsWith('/') ? `${target}/` : target);

    // Where a destination leads: a path of this app to route, a path this
    // computer serves at another origin, or another host, which no app
    // here serves.
    const follow = (rule: Rule, parameters: ReadonlyMap<string, string>): readonly PathPart[] | undefined => {
      matchedRules.push(rule.hash);
      const destination = destinationParts(rule.destination, rule.captures ? new Map() : parameters);

      if (destination === 'unknown') {
        reasons.add(`the ${rule.name} rule of ${DIST_DIR}/routes-manifest.json has a destination this cannot read`);
        return undefined;
      }

      if (destination === 'external') {
        return undefined;
      }

      if (destination.origin === 'same') {
        return destination.parts;
      }

      const loopback = pathOf(destination.parts);

      if (loopback === undefined) {
        reasons.add(`the ${rule.name} rule of ${DIST_DIR}/routes-manifest.json leads to another app on this computer at a path known only at runtime`);
      } else {
        requests.add(slashed(rule, loopback));
      }

      return undefined;
    };

    // The parameters of `rule` on `parts`: undefined when it does not
    // match, empty when it may match a path known only at runtime.
    const match = (rule: Rule, parts: readonly PathPart[], text?: string): ReadonlyMap<string, string> | undefined => {
      const pathText = text ?? pathOf(parts);

      if (pathText === undefined) {
        return rule.source === undefined || sourceMayMatch(rule.source, parts) ? new Map() : undefined;
      }

      if (!rule.regex.test(pathText)) {
        return undefined;
      }

      return (rule.source === undefined ? undefined : matchSource(rule.source, pathText)) ?? new Map();
    };

    // The first route of `list` that serves a path, matching an App
    // Router route on `literal` and a Pages Router one on `stripped`, as
    // Next.js matches App Router routes on the path with an explicit locale
    // in it.
    const first = (list: readonly Route[], literal: readonly string[], stripped: readonly string[]): Route | undefined =>
      list.find((candidate) => (candidate.pages.some((page) => page.router === 'app') ? literal : stripped).some((text) => candidate.regex.test(text)));

    // The pages that serve `parts` in the filesystem phase (static pages
    // and public files) or with dynamic routes too, and whether one does
    // for sure. A path outside the basePath renders the not-found page.
    const serve = (parts: readonly PathPart[], dynamic: boolean): boolean => {
      const inside = inBasePath(parts);

      if (inside === undefined) {
        return false;
      }

      applies = true;
      const local = withoutLocale(inside);
      const literalText = pathOf(inside);
      const strippedText = pathOf(local);
      const candidates = dynamic ? allRoutes : staticRoutes;

      if (literalText === undefined || strippedText === undefined) {
        for (const name of outputs.keys()) {
          if (routeMatches(partsOf(name), local) || routeMatches(partsOf(name), inside)) {
            includePage(name);
          }
        }

        for (const matched of candidates.filter((candidate) => routeMatches(candidate.pattern, local) || routeMatches(candidate.pattern, inside))) {
          for (const page of matched.pages) {
            pages.add(page);
          }
        }

        return false;
      }

      const [head] = local;

      if (head === '_next' || (typeof head === 'string' && head.startsWith('__nextjs'))) {
        return true;
      }

      // A request may have its path percent-encoded, and an RSC request a
      // suffix on it: Next.js tries the decoded path and the page's too.
      const variants = (text: string): string[] => {
        const forms = RSC_SUFFIX.test(text) ? [text, text.replace(RSC_SUFFIX, '').replace(/^\/index$/u, '/')] : [text];
        return [...new Set(forms.flatMap((form) => [form, `/${partsOf(form).map(decode).join('/')}`]))];
      };

      const literal = variants(literalText);
      const stripped = variants(strippedText);
      const found = first(staticRoutes, literal, stripped) ?? (dynamic ? first(dynamicRoutes, literal, stripped) : undefined);

      // A locale Next.js adds itself to a request without one is no part
      // of the path an App Router route matches: with a locale in the
      // path, the App Router route of the path without it may serve too.
      const inferred = literalText === strippedText ? undefined : (first(staticRoutes, stripped, stripped) ?? (dynamic ? first(dynamicRoutes, stripped, stripped) : undefined));

      for (const page of [...(found?.pages ?? []), ...(inferred?.pages ?? [])]) {
        pages.add(page);
      }

      if (found !== undefined || inferred !== undefined) {
        for (const name of [...literal, ...stripped]) {
          includePage(name);
        }
      }

      if (found !== undefined) {
        return true;
      }

      for (const file of new Set([...literal, ...stripped].map((text) => partsOf(text).map(decode).join('/')))) {
        if (file !== '' && options.publicFile(file)) {
          publicFiles.add(file);
          return true;
        }
      }

      return false;
    };

    // The paths `rules` may rewrite `paths` to, in order, each rule
    // seeing what the ones before it made: a path one rewrites for sure
    // is gone, and one a condition decides stays. With `check`, as Next.js
    // does for afterFiles and fallback rewrites, a destination a page or
    // public file serves ends there, and the rules after it do not see it.
    const rewrite = (rules: readonly Rule[], paths: readonly (readonly PathPart[])[], check: boolean): (readonly PathPart[])[] => {
      let current = [...paths];

      for (const rule of rules) {
        const next = new Map<string, readonly PathPart[]>();

        for (const parts of current) {
          const keep = (kept: readonly PathPart[]): void => {
            next.set(kept.map((part) => (part === ANY ? '\u0000' : part)).join('/'), kept);
          };

          const parameters = rule.internal && inBasePath(parts) === undefined ? undefined : match(rule, parts);

          if (parameters === undefined) {
            keep(parts);
            continue;
          }

          applies = true;

          if (rule.conditional || pathOf(parts) === undefined) {
            keep(parts);
          }

          const destination = follow(rule, parameters);

          if (destination !== undefined && !(check && serve(destination, true))) {
            keep(destination);
          }
        }

        current = [...next.values()];

        if (current.length > MAX_REWRITTEN) {
          reasons.add(`rewrites lead one request to more than ${MAX_REWRITTEN} paths`);
          return current.slice(0, MAX_REWRITTEN);
        }
      }

      return current;
    };

    const requested = partsOf(pathname);
    const local = inBasePath(requested);
    const forms = new Set([pathname]);

    // Next.js matches redirects and rewrites on the path with the default
    // locale in it when the request has none.
    if (local !== undefined && locales.length > 0 && withoutLocale(local).length === local.length) {
      for (const locale of defaultLocales) {
        forms.add(`${basePath}/${locale}${local.length === 0 ? '' : pathname.slice(basePath.length)}`);
      }
    }

    // A redirect to a path of this origin is a new request of this app:
    // one known only in part goes through the redirects again here, as the
    // server routes no other app at this origin.
    const incoming = new Set<string>();
    const pending: (readonly PathPart[] | string)[] = [...forms];
    const starts: (readonly PathPart[])[] = [];
    const texts: string[] = [];

    for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
      const parts = typeof next === 'string' ? partsOf(next) : next;
      const text = typeof next === 'string' ? next : pathOf(parts);
      const key = typeof next === 'string' ? next : parts.map((part) => (part === ANY ? '\u0000' : part)).join('/');

      if (incoming.has(key)) {
        continue;
      }

      incoming.add(key);

      if (incoming.size > MAX_REWRITTEN) {
        reasons.add(`redirects lead one request to more than ${MAX_REWRITTEN} paths`);
        break;
      }

      let redirected = false;

      for (const rule of redirects) {
        const parameters = rule.internal && (local === undefined || inBasePath(parts) === undefined) ? undefined : match(rule, parts, text);

        if (parameters === undefined) {
          continue;
        }

        applies = true;
        const destination = follow(rule, parameters);
        const target = destination === undefined ? undefined : pathOf(destination);

        if (destination !== undefined && target === undefined) {
          pending.push(destination);
        } else if (target !== undefined) {
          requests.add(slashed(rule, target));
        }

        if (!rule.conditional && text !== undefined) {
          redirected = true;
          break;
        }
      }

      if (!redirected) {
        starts.push(parts);

        if (text !== undefined) {
          texts.push(text, `/${partsOf(text).map(decode).join('/')}`);
        }
      }
    }

    const mayRun = starts.some((parts) => pathOf(parts) === undefined) || texts.some((form) => matchers.some((matcher) => matcher.test(form)));

    if (matchers.length > 0 && mayRun) {
      middleware = true;
      applies = true;

      if (options.middlewareTargets === undefined) {
        reasons.add('the middleware may rewrite to a path it names only at runtime');
      }

      const incomingPaths = starts.map((parts) => withoutLocale(inBasePath(parts) ?? parts));

      for (const target of options.middlewareTargets ?? []) {
        const matched = incomingPaths.filter((parts) => {
          const incomingPath = pathOf(parts);
          return incomingPath === undefined || pathname.includes('%') || pathname.endsWith('/') || target.matches?.(incomingPath) !== false;
        });

        if (matched.length === 0) {
          continue;
        }

        const loopback = pathOf(target.parts);

        if (target.origin === 'same') {
          starts.push(...(target.appendPath ? matched.map((parts) => [...target.parts, ...parts]) : [target.parts]));
        } else if (loopback === undefined) {
          reasons.add('the middleware may rewrite to another app on this computer at a path known only at runtime');
        } else {
          requests.add(loopback);
        }
      }
    }

    for (const parts of rewrite(beforeFiles, starts, false)) {
      if (serve(parts, false)) {
        continue;
      }

      for (const after of rewrite(afterFiles, [parts], true)) {
        if (serve(after, true)) {
          continue;
        }

        for (const last of rewrite(fallback, [after], true)) {
          const served = serve(last, true);
          notFound ||= !served;
        }
      }
    }

    if (!applies && local === undefined) {
      return undefined;
    }

    if (notFound) {
      includePage('/_not-found');
      includePage('/404');
    }

    if (applies && (pages.size > 0 || notFound || middleware || matchedRules.length > 0 || publicFiles.size > 0)) {
      details.set(`routing for ${pathname}`, sha256Hex(JSON.stringify([matchedRules, middleware ? middlewareEntries : null])));
    }

    return { pages, publicFiles, notFound, middleware, requests, details, reasons: [...reasons] };
  };

  return {
    pageExtensions,
    pages: [...new Set([...allRoutes.flatMap((candidate) => candidate.pages), ...[...appPages.values()].flat()])],
    middleware: middlewareEntries.length > 0,
    customBundler,
    allDetails,
    description,
    route,
  };
}
