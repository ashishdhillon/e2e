/**
 * The Next.js apps in a project and which of their files serve a URL path.
 * An app is a directory with an App Router or Pages Router directory
 * (`app/`, `pages/`, or either under `src/`) and a next.config file or a
 * package.json that depends on `next`, or the project root with one when
 * no directory has either. A monorepo can hold several.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import type { Framework, FrameworkApp, AppResolution } from './index.ts';
import type { ModuleGraph } from './graph.ts';
import { readNextBuild, type BuildPage } from './nextjs-build.ts';
import { DEFAULT_PAGE_EXTENSIONS, describeRouting, readConfig, readMiddleware, type Middleware, type RewriteRule } from './nextjs-routing.ts';
import type { RequestExport } from './requests.ts';
import { ANY, RSC_SUFFIX, destinationParts, matchSource, metadataSegment, routeMatches, sourceMayMatch, type Destination, type PathPart } from './route-patterns.ts';

/** The exports of Next.js modules that redirect a request or answer it. */
export const NEXTJS_REQUEST_EXPORTS: readonly RequestExport[] = [
  { module: 'next/navigation', name: 'redirect', kind: 'redirect' },
  { module: 'next/navigation', name: 'permanentRedirect', kind: 'redirect' },
  { module: 'next/server', name: 'NextResponse', kind: 'response' },
];

/** A URL pattern, one item per path segment (`blog`, `[slug]`, `[...rest]`), and the files that serve it. */
type Route = {
  readonly pattern: readonly string[];
  readonly files: readonly string[];
};

/** An App Router file that renders pages: a page, or a layout or another file Next.js renders around one. */
type AppModule = {
  readonly file: string;
  /** Its directory's segments below the app directory, route groups and slots included. */
  readonly segments: readonly string[];
  readonly page: boolean;
};

/** An app found by its directories, before its routing is read. */
type AppLayout = {
  /** Project-relative, `.` for the project root. */
  readonly root: string;
  /** Its next.config files, project-relative. */
  readonly configs: readonly string[];
  readonly appDirectory: string | undefined;
  readonly pagesDirectory: string | undefined;
};

const CONFIG_FILE = /(?:^|\/)next\.config\.[cm]?[jt]s$/u;

/** App Router files a page in their segment or below renders with, by name without extension. */
const SEGMENT_FILES = new Set([
  'layout',
  'template',
  'loading',
  'error',
  'not-found',
  'forbidden',
  'unauthorized',
  'default',
  'global-error',
  'global-not-found',
  'icon',
  'apple-icon',
  'favicon',
  'opengraph-image',
  'twitter-image',
  'manifest',
]);

/** App Router metadata files, which Next.js serves at their own URL as well. */
const METADATA_FILES = new Set(['icon', 'apple-icon', 'favicon', 'opengraph-image', 'twitter-image', 'manifest', 'robots', 'sitemap']);

/** Files beside the router directories that run for every request, named with a page extension. */
const INSTRUMENTATION_FILES = new Set(['instrumentation', 'instrumentation-client']);

/** The middleware file's names, Next.js 16's first, with a page extension. */
const MIDDLEWARE_FILES = ['proxy', 'middleware'];

/** Pages Router error pages, which any page may render in its place. */
const ERROR_PAGES = new Set(['404', '500']);

/** The env files Next.js loads, which git usually ignores. */
const ENV_FILE = /^\.env(?:\..+)?$/u;

/** A repository's documents, such as `README.md`, which nothing serves from the root of the repository or a package. */
const REPOSITORY_DOCUMENT = /^(?:readme|license|licence|changelog|contributing|code_of_conduct|security|authors|notice|history)(?:\.(?:md|markdown|txt|rst|adoc))?$/iu;

/**
 * A Next.js data request for a page (`/_next/data/<build id>/blog/post.json`),
 * with what is in front of it. Any other `/_next/` path, and a dev endpoint
 * (`/__nextjs_original-stack-frame`), is Next.js's own: it resolves to no
 * files, since it serves the pages the test visited.
 */
const DATA_REQUEST = /^(.*?)\/_next\/data\/[^/]+\/(.+)\.json$/u;

/** A route group, such as `(marketing)`, which adds no URL segment. */
function isGroup(segment: string): boolean {
  return segment.startsWith('(') && segment.endsWith(')');
}

/** An intercepting route, such as `(.)photo` or `(..)(..)photo`, which renders in place of another route on a client navigation. */
function isInterceptor(segment: string): boolean {
  return segment.startsWith('(.');
}

/** Whether `prefix` is `segments` or a parent of it. */
function isPrefix(prefix: readonly string[], segments: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segment === segments[index]);
}

/** Whether the module renders with the page in `segments`: a file of its segment or a parent one, or any file of a slot of those. */
function rendersWith(module: AppModule, segments: readonly string[]): boolean {
  const slot = module.segments.findIndex((segment) => segment.startsWith('@'));

  if (slot === -1) {
    return !module.page && isPrefix(module.segments, segments);
  }

  return isPrefix(module.segments.slice(0, slot), segments);
}

/** `part` decoded, or as it is when it is not valid percent-encoding. */
function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The URL segments of App Router `segments`, without route groups and slots, decoded as Next.js serves `%5Fname` at `_name`. */
function urlSegments(segments: readonly string[]): string[] {
  return segments.filter((segment) => !isGroup(segment) && !segment.startsWith('@')).map(decode);
}

/** The decoded segments of `pathname`. */
function pathParts(pathname: string): string[] {
  return pathname.split('/').filter((part) => part !== '').map(decode);
}

/** The page path a Next.js data request asks for, or `pathname` itself. */
function pagePath(pathname: string): string {
  const data = DATA_REQUEST.exec(pathname);
  return data === null ? pathname : `${data[1] ?? ''}/${(data[2] ?? '').replace(/(?:^|\/)index$/u, '')}`;
}

/** `pathname` without `basePath`, in every way it may be: when not known, without each number of leading segments. None when the app does not serve it. */
function withoutBasePath(pathname: string, basePath: string | undefined): string[] {
  if (basePath === undefined) {
    const parts = pathname.split('/').filter((part) => part !== '');
    return parts.map((_, index) => `/${parts.slice(index).join('/')}`).concat('/');
  }

  if (basePath === '') {
    return [pathname];
  }

  return pathname === basePath || pathname.startsWith(`${basePath}/`) ? [pathname.slice(basePath.length) || '/'] : [];
}

/** `parts` without the segments of `basePath`, in every way they may be, as `withoutBasePath`; as they are when outside it. */
function partsWithoutBasePath(parts: readonly PathPart[], basePath: string | undefined): (readonly PathPart[])[] {
  if (basePath === undefined) {
    return parts.map((_, index) => parts.slice(index)).concat([[]]);
  }

  const base = pathParts(basePath);
  return parts[0] !== ANY && base.every((part, index) => parts[index] === part) ? [parts.slice(base.length)] : [parts];
}

/** Whether the package.json `file` depends on Next.js; not when it does not parse, as it then names no app. */
function dependsOnNext(file: string): boolean {
  let manifest: unknown;

  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }

  return typeof manifest === 'object' && manifest !== null && ['dependencies', 'devDependencies'].some((field) => {
    const dependencies: unknown = Object.entries(manifest).find(([key]) => key === field)?.[1];
    return typeof dependencies === 'object' && dependencies !== null && Object.hasOwn(dependencies, 'next');
  });
}

/** How many paths one request may be rewritten or redirected to before it counts as any path of any app. */
const MAX_REWRITTEN = 64;

/** Where one request may be rewritten to. */
type Rewritten = {
  /** The page paths of this app, the request's included. */
  readonly targets: readonly (readonly PathPart[])[];
  /** Paths on this computer at another origin, which may be another app's. */
  readonly requests: readonly string[];
  /** Whether a destination is not known or the paths ran past `MAX_REWRITTEN`, which may be any path of any app. */
  readonly unknown: boolean;
};

/** The path of `parts`, undefined with `ANY` in them. */
function pathOf(parts: readonly PathPart[]): string | undefined {
  return parts.every((part): part is string => typeof part === 'string') ? `/${parts.join('/')}` : undefined;
}

/** The parameters `rule` takes from `parts`, or undefined when it does not match them; none for `ANY` among them. */
function ruleParameters(rule: RewriteRule, parts: readonly PathPart[]): ReadonlyMap<string, string> | undefined {
  const pathname = pathOf(parts);

  if (rule.source === undefined) {
    return new Map();
  }

  if (pathname === undefined) {
    return sourceMayMatch(rule.source, parts) ? new Map() : undefined;
  }

  return matchSource(rule.source, pathname);
}

/** Where `rule` leads with `parameters`: none when a `has` condition may capture its own in their place. */
function ruleDestination(rule: RewriteRule, parameters: ReadonlyMap<string, string>): Destination<PathPart> | 'external' | 'unknown' {
  return rule.destination === undefined ? 'unknown' : destinationParts(rule.destination, rule.captures ? new Map() : parameters, rule.open);
}

/**
 * Every path `requests` may be rewritten to by `rules`, following each
 * rewrite's destination through the rules again, as `beforeFiles`
 * rewrites chain and a middleware rewrite meets the config's. A path with
 * `ANY` in it may match any rule.
 */
function followRewrites(rules: readonly RewriteRule[], requests: readonly (readonly PathPart[])[], matches: Set<RewriteRule>): Rewritten {
  const seen = new Map<string, readonly PathPart[]>();
  const loopback = new Set<string>();
  const pending = [...requests];
  const result = (unknown: boolean): Rewritten => ({ targets: [...seen.values()], requests: [...loopback], unknown });

  for (let target = pending.shift(); target !== undefined; target = pending.shift()) {
    const key = target.map((part) => (part === ANY ? '\u0000' : part)).join('/');

    if (seen.has(key)) {
      continue;
    }

    seen.set(key, target);

    if (seen.size > MAX_REWRITTEN) {
      return result(true);
    }

    for (const rule of rules) {
      const parameters = ruleParameters(rule, target);

      if (parameters === undefined) {
        continue;
      }

      matches.add(rule);
      const destination = ruleDestination(rule, parameters);

      if (destination === 'unknown') {
        return result(true);
      }

      if (destination === 'external') {
        continue;
      }

      if (destination.origin === 'same') {
        pending.push(destination.parts);
        continue;
      }

      const pathname = pathOf(destination.parts);

      if (pathname === undefined) {
        return result(true);
      }

      loopback.add(pathname);
    }
  }

  return result(false);
}

/**
 * Whether the middleware runs for a request of `requested`, whose page path
 * without basePath is `parts`: for one with `ANY` in it, it may. Next.js
 * matches a source on a request for the page's data or RSC payload too
 * (`/blog.json`, `/blog.rsc`), as it does on the page path.
 */
function middlewareRuns(middleware: Middleware, requested: string, parts: readonly PathPart[]): boolean {
  const pathname = pathOf(parts);

  if (middleware.matchers === undefined || pathname === undefined) {
    return true;
  }

  const forms = [requested, pathname, pathname.replace(/\.json$/u, '')];
  return middleware.matchers.some((matcher) => forms.some((form) => matcher.test(form)));
}

/**
 * The app read with its routing: its routes, the files every request to it
 * depends on, and how a path resolves to the files that serve it.
 */
function readApp(projectRoot: string, files: readonly string[], layout: AppLayout, graph: ModuleGraph): FrameworkApp {
  const { root, configs, appDirectory, pagesDirectory } = layout;
  const absolute = (relative: string): string => path.join(projectRoot, relative);
  const appRoot = absolute(root);
  const envFiles = readdirSync(appRoot)
    .filter((name) => ENV_FILE.test(name) && statSync(path.join(appRoot, name), { throwIfNoEntry: false })?.isFile() === true)
    .map((name) => path.join(appRoot, name));
  const config = readConfig(graph, configs.map(absolute));
  const extensions = (config.pageExtensions ?? DEFAULT_PAGE_EXTENSIONS).toSorted((a, b) => b.length - a.length);
  const moduleName = (file: string): string | undefined => {
    const base = path.posix.basename(file);
    const extension = extensions.find((candidate) => base.endsWith(`.${candidate}`));
    return extension === undefined ? undefined : base.slice(0, -extension.length - 1);
  };

  // Next.js looks for these beside the router directories: in `src/` when
  // they are there.
  const routerRoot = path.posix.dirname(appDirectory ?? pagesDirectory ?? path.posix.join(root, 'app'));
  const beside = files.filter((file) => path.posix.dirname(file) === routerRoot);
  const middlewareFile = MIDDLEWARE_FILES.map((name) => beside.find((file) => moduleName(file) === name)).find((file) => file !== undefined);
  const middleware = middlewareFile === undefined ? undefined : readMiddleware(graph, absolute(middlewareFile));

  const shared = [...configs, ...beside.filter((file) => INSTRUMENTATION_FILES.has(moduleName(file) ?? ''))];
  const routes: Route[] = [];
  const entries: string[] = middlewareFile === undefined ? [] : [middlewareFile];
  const notFound: string[] = [];

  if (appDirectory !== undefined) {
    const modules: AppModule[] = [];

    for (const file of files) {
      if (!file.startsWith(`${appDirectory}/`)) {
        continue;
      }

      const segments = path.posix.dirname(path.posix.relative(appDirectory, file)).split('/').filter((segment) => segment !== '.');
      const name = moduleName(file);
      const metadata = path.posix.parse(file).name;

      if (segments.some((segment) => segment.startsWith('_'))) {
        continue;
      }

      if (segments.some(isInterceptor)) {
        shared.push(file);
        continue;
      }

      if (name === 'route') {
        routes.push({ pattern: urlSegments(segments), files: [absolute(file)] });
        entries.push(file);
      } else if (name === 'page') {
        modules.push({ file, segments, page: true });
      } else if (SEGMENT_FILES.has(name ?? metadata)) {
        modules.push({ file, segments, page: false });
      }

      if (METADATA_FILES.has(metadata)) {
        routes.push({ pattern: [...urlSegments(segments), metadataSegment(metadata)], files: [absolute(file)] });
        entries.push(file);
      }
    }

    for (const page of modules.filter((module) => module.page)) {
      routes.push({
        pattern: urlSegments(page.segments),
        files: modules.filter((module) => module === page || rendersWith(module, page.segments)).map((module) => absolute(module.file)),
      });
    }

    entries.push(...modules.map((module) => module.file));
    notFound.push(...modules.filter((module) => !module.page && module.segments.length === 0).map((module) => absolute(module.file)));
  }

  if (pagesDirectory !== undefined) {
    const common: string[] = [];
    const pages: { readonly file: string; readonly pattern: readonly string[] }[] = [];

    for (const file of files) {
      const name = file.startsWith(`${pagesDirectory}/`) ? moduleName(file) : undefined;

      if (name === undefined) {
        continue;
      }

      const relative = path.posix.join(path.posix.dirname(path.posix.relative(pagesDirectory, file)), name).replace(/^\.\//u, '');
      const pattern = relative.split('/');

      if (relative === 'api' || relative.startsWith('api/')) {
        routes.push({ pattern: pattern.at(-1) === 'index' ? pattern.slice(0, -1) : pattern, files: [absolute(file)] });
        entries.push(file);
      } else if (!relative.includes('/') && (relative.startsWith('_') || ERROR_PAGES.has(relative))) {
        common.push(file);
      } else {
        pages.push({ file, pattern: pattern.at(-1) === 'index' ? pattern.slice(0, -1) : pattern });
      }
    }

    for (const page of pages) {
      routes.push({ pattern: page.pattern, files: [page.file, ...common].map(absolute) });
    }

    entries.push(...pages.map((page) => page.file), ...common);
    notFound.push(...common.map(absolute));
  }

  const publicDirectory = `${path.posix.join(root, 'public')}/`;
  const publicFiles = new Set(files.filter((file) => file.startsWith(publicDirectory)).map((file) => file.slice(publicDirectory.length)));
  const { basePath, locales, rewrites, redirects } = config;
  const rulesHash = (matches?: ReadonlySet<RewriteRule>): string =>
    sha256Hex(JSON.stringify([redirects, rewrites].map((rules) => rules.filter((rule) => matches === undefined || matches.has(rule)).map((rule) => rule.hash))));

  // The page paths `parts`, without basePath, may be, with the locale in
  // front left out: Next.js matches a locale in any case.
  const localized = (parts: readonly PathPart[]): (readonly PathPart[])[] => {
    const [first] = parts;

    if (locales === undefined || first === ANY) {
      return [parts, parts.slice(1)];
    }

    return first !== undefined && locales.some((locale) => locale.toLowerCase() === first.toLowerCase()) ? [parts.slice(1), parts] : [parts];
  };

  // The page paths a middleware rewrite to `target` serves: Next.js takes
  // the basePath and locale off it as off a request.
  const targetPaths = (target: readonly PathPart[]): (readonly PathPart[])[] => partsWithoutBasePath(target, basePath).flatMap(localized);

  const configName = configs.length === 0 ? `the config of the app in ${root}` : configs.join(' and ');

  const resolve = (requested: string): AppResolution | undefined => {
    // An App Router RSC request asks for its page path with a suffix, and
    // one for the root page for `/index.rsc`.
    const page = pagePath(requested);
    const transport = page.replace(RSC_SUFFIX, '');
    const candidates = withoutBasePath(transport, basePath).map((candidate) => (candidate === '/index' && transport !== page ? '/' : candidate));

    if (candidates.length === 0) {
      return undefined;
    }

    const served = new Set<string>();
    const matches = new Set<RewriteRule>();
    const followed = new Set<string>();
    const reasons = new Set<string>();
    const pending: (readonly PathPart[])[] = [];
    const incoming = new Set<string>();
    let everyRoute = config.pageExtensions === undefined;
    let unknown = false;
    let mayMiss = false;
    let ranMiddleware = false;

    if (everyRoute) {
      reasons.add(`${configName} sets page extensions this cannot read`);
    }

    const unknownDestination = (reason: string): void => {
      unknown = true;
      reasons.add(reason);
    };

    for (const candidate of candidates) {
      const parts = pathParts(candidate);
      const [first] = parts;

      if (first !== '_next' && first?.startsWith('__nextjs_') !== true) {
        pending.push(...localized(parts));
      }
    }

    // A redirect to this origin is a new request of this app: Next.js puts
    // the basePath and locale in front of its destination, so it is the
    // page path, whatever the basePath is.
    for (let local = pending.shift(); local !== undefined; local = pending.shift()) {
      const key = local.map((part) => (part === ANY ? '\u0000' : part)).join('/');

      if (incoming.has(key)) {
        continue;
      }

      incoming.add(key);

      if (incoming.size > MAX_REWRITTEN) {
        unknownDestination(`the redirects of ${configName} lead ${requested} to more than ${MAX_REWRITTEN} paths`);
        break;
      }

      const requests: (readonly PathPart[])[] = [local];

      for (const rule of redirects) {
        const parameters = ruleParameters(rule, local);
        if (parameters === undefined) {
          continue;
        }

        matches.add(rule);
        const destination = ruleDestination(rule, parameters);

        if (destination === 'external') {
          continue;
        }

        if (destination === 'unknown') {
          unknownDestination(`a redirect of ${configName} for ${requested} has a destination this cannot read, which may be another app's`);
          continue;
        }

        if (destination.origin === 'same') {
          pending.push(...localized(destination.parts));
          continue;
        }

        const pathname = pathOf(destination.parts);

        if (pathname === undefined) {
          unknownDestination(`a redirect of ${configName} leads ${requested} to another app on this computer at a path known only at runtime`);
        } else {
          followed.add(pathname);
        }
      }

      if (middleware !== undefined && middlewareRuns(middleware, requested, local)) {
        ranMiddleware = true;

        for (const target of middleware.targets ?? []) {
          const incomingPath = pathOf(local);

          if (incomingPath !== undefined && !requested.includes('%') && !requested.endsWith('/') && target.matches?.(incomingPath) === false) {
            continue;
          }

          const pathname = pathOf(target.parts);

          if (target.origin === 'same') {
            requests.push(...targetPaths(target.appendPath ? [...target.parts, ...local] : target.parts));
          } else if (pathname === undefined) {
            unknownDestination(`${middlewareFile ?? 'the middleware'} may rewrite ${requested} to another app on this computer at a path known only at runtime`);
          } else {
            followed.add(pathname);
          }
        }

        if (middleware.targets === undefined) {
          unknownDestination(`${middlewareFile ?? 'the middleware'} may rewrite ${requested} to a path this cannot read, which may be another app's`);
        }
      }

      const rewritten = followRewrites(rewrites, requests, matches);

      if (rewritten.unknown) {
        unknownDestination(`the rewrites of ${configName} may lead ${requested} to a path this cannot read, which may be another app's`);
      }

      for (const request of rewritten.requests) {
        followed.add(request);
      }

      // A rule may not apply, so each path it may lead to may be the one
      // served: one no route serves, or one only in part known, may render
      // the not-found page.
      for (const target of rewritten.targets) {
        let matched = false;

        for (const route of routes) {
          if (routeMatches(route.pattern, target)) {
            matched = true;

            for (const file of route.files) {
              served.add(file);
            }
          }
        }

        if (!target.includes(ANY) && publicFiles.has(target.join('/'))) {
          matched = true;
          served.add(absolute(`${publicDirectory}${target.join('/')}`));
        }

        mayMiss ||= !matched || target.includes(ANY);
      }
    }

    if (mayMiss && !everyRoute) {
      for (const file of notFound) {
        served.add(file);
      }
    }

    if (ranMiddleware && middleware !== undefined) {
      served.add(middleware.file);
    }

    everyRoute ||= unknown;
    const details = new Map<string, string>();

    if (config.scopedConfig !== undefined && incoming.size > 0) {
      details.set(`routing for ${requested}`, rulesHash(matches));
    }

    const resolved = { files: [...served], everyRoute, details, reasons: [...reasons] };

    if (unknown) {
      return { ...resolved, requests: 'unknown' };
    }

    return followed.size === 0 ? resolved : { ...resolved, requests: [...followed] };
  };

  // Next.js bundles what renders a route, the middleware and
  // instrumentation, and Node loads the config. A config that sets how the
  // bundler resolves modules leaves which files it loads to either.
  const bundled = new Set([...entries, ...shared.filter((file) => !configs.includes(file))].map(absolute));

  return {
    root: appRoot,
    entries: entries.map(absolute),
    shared: [...shared.map(absolute), ...envFiles],
    scopedConfig: config.scopedConfig,
    allDetails: new Map([['all routing rules', rulesHash()]]),
    description: describeRouting(config, middleware),
    routing: middleware === undefined ? [] : [middleware.file],
    resolve,
    bundled: (entry) => !config.customBundler && bundled.has(entry),
  };
}

/**
 * The app read with its production build: the build's pages, each with the
 * source files that render it, and its routing. Throws when the build and
 * the sources disagree on the pages or the middleware, as after a page is
 * added, moved, or deleted without a new build.
 */
function readBuildApp(projectRoot: string, files: readonly string[], projectFiles: ReadonlySet<string>, layout: AppLayout, graph: ModuleGraph): FrameworkApp {
  const { root, configs, appDirectory, pagesDirectory } = layout;
  const absolute = (relative: string): string => path.join(projectRoot, relative);
  const appRoot = absolute(root);
  const build = readNextBuild(projectRoot, appRoot, projectFiles);
  const stale = (problem: string): Error => new Error(`the production build of the Next.js app in ${root} is out of date: ${problem}. Run \`next build\` for the app before the tests`);
  const envFiles = readdirSync(appRoot)
    .filter((name) => ENV_FILE.test(name) && statSync(path.join(appRoot, name), { throwIfNoEntry: false })?.isFile() === true)
    .map((name) => path.join(appRoot, name));
  const extensions = build.pageExtensions.toSorted((a, b) => b.length - a.length);
  // Next.js skips type declarations as pages when `ts` is a page extension.
  const moduleName = (file: string): string | undefined => {
    const base = path.posix.basename(file);
    const extension = extensions.find((candidate) => base.endsWith(`.${candidate}`));
    return extension === undefined || (base.endsWith('.d.ts') && extensions.includes('ts')) ? undefined : base.slice(0, -extension.length - 1);
  };

  const routerRoot = path.posix.dirname(appDirectory ?? pagesDirectory ?? path.posix.join(root, 'app'));
  const beside = files.filter((file) => path.posix.dirname(file) === routerRoot);
  const middlewareFile = MIDDLEWARE_FILES.map((name) => beside.find((file) => moduleName(file) === name)).find((file) => file !== undefined);

  if (build.middleware !== (middlewareFile !== undefined)) {
    throw stale(middlewareFile === undefined ? 'the build has middleware, and the app has no middleware or proxy file' : `the build has no middleware, and the app has ${middlewareFile}`);
  }

  const middleware = middlewareFile === undefined ? undefined : readMiddleware(graph, absolute(middlewareFile));

  // App Router pages and route handlers by their build entry, such as
  // `(shop)/blog/[slug]/page`, and the files that render around a page.
  const appEntries = new Map<string, string>();
  const modules: AppModule[] = [];

  for (const file of appDirectory === undefined ? [] : files.filter((candidate) => candidate.startsWith(`${appDirectory}/`))) {
    const segments = path.posix.dirname(path.posix.relative(appDirectory ?? '', file)).split('/').filter((segment) => segment !== '.');
    const name = moduleName(file);

    if (segments.some((segment) => segment.startsWith('_'))) {
      continue;
    }

    if (name === 'page' || name === 'route') {
      appEntries.set([...segments, name].join('/'), file);
    }

    if (name === 'page' || SEGMENT_FILES.has(name ?? path.posix.parse(file).name)) {
      modules.push({ file, segments, page: name === 'page' });
    }
  }

  // A metadata route's entry names its URL segment, such as
  // `blog/opengraph-image-1a2b3c/route` or `robots.txt/route`: its file is
  // the one of that name in its directory, generated or static.
  const metadataFile = (entry: string): string | undefined => {
    const segments = entry.split('/').slice(0, -1).filter((segment) => segment !== '[__metadata_id__]');
    const name = path.posix.parse(segments.pop() ?? '').name;
    const directory = path.posix.join(appDirectory ?? '', ...segments);
    const inDirectory = files.filter((file) => path.posix.dirname(file) === directory);
    return inDirectory.find((file) => path.posix.parse(file).name === name) ?? inDirectory.find((file) => path.posix.parse(file).name === name.replace(/-\w+$/u, ''));
  };

  // Pages Router pages by their URL pattern, and the files any page may
  // render in its place or around it.
  const pageFiles = new Map<string, string>();
  const common: string[] = [];

  for (const file of pagesDirectory === undefined ? [] : files.filter((candidate) => candidate.startsWith(`${pagesDirectory}/`))) {
    const name = moduleName(file);

    if (name === undefined) {
      continue;
    }

    const relative = path.posix.join(path.posix.dirname(path.posix.relative(pagesDirectory ?? '', file)), name).replace(/^\.\//u, '');

    if (!relative.includes('/') && (relative.startsWith('_') || ERROR_PAGES.has(relative))) {
      common.push(file);
    }

    pageFiles.set(`/${relative}`.replace(/\/index$/u, '') || '/', file);
  }

  // The not-found page renders with the root files and what its build
  // output reads at runtime.
  const appNotFound = modules.filter((module) => !module.page && module.segments.length === 0).map((module) => module.file);
  const notFoundTraces = build.pages.filter((page) => (page.router === 'app' ? page.entry === '_not-found/page' : page.page === '/404')).flatMap((page) => page.traced);
  const notFound = [...[...appNotFound, ...common].map(absolute), ...notFoundTraces];
  const built = new Set<string>();

  const sourcesOf = (page: BuildPage): readonly string[] => {
    built.add(page.router === 'app' ? page.entry : page.page);

    if (page.router === 'pages') {
      const file = pageFiles.get(page.page);

      if (file === undefined && page.builtin) {
        return common;
      }

      if (file === undefined) {
        throw stale(`the build has the page ${page.page}, and ${pagesDirectory ?? 'the app'} has no file for it`);
      }

      return page.page === '/api' || page.page.startsWith('/api/') ? [file] : [file, ...common];
    }

    const file = appEntries.get(page.entry);
    const segments = page.entry.split('/').slice(0, -1);
    const handler = path.posix.basename(page.entry) === 'route';

    if (file !== undefined && handler) {
      return [file];
    }

    if (file !== undefined) {
      return modules.filter((module) => module.file === file || rendersWith(module, segments)).map((module) => module.file);
    }

    if (page.builtin) {
      return appNotFound;
    }

    const metadata = handler ? metadataFile(page.entry) : undefined;

    if (metadata === undefined) {
      throw stale(`the build has the entry ${page.entry}, and ${appDirectory ?? 'the app'} has no file for it`);
    }

    return [metadata];
  };

  const sources = new Map(build.pages.map((page) => [page, sourcesOf(page).map(absolute)]));
  const pages = new Map(build.pages.map((page) => [page, [...(sources.get(page) ?? []), ...page.traced]]));

  // A page a parallel route slot holds is in the build within its parent's
  // page, not by its own entry, unless it intercepts a route.
  for (const [entry, file] of appEntries) {
    if (!built.has(entry) && !entry.split('/').some((segment) => segment.startsWith('@'))) {
      throw stale(`${file} is not in the build`);
    }
  }

  for (const [page, file] of pageFiles) {
    if (!built.has(page) && !common.includes(file)) {
      throw stale(`${file} is not in the build`);
    }
  }

  const publicDirectory = `${path.posix.join(root, 'public')}/`;
  const publicFiles = new Set(files.filter((file) => file.startsWith(publicDirectory)).map((file) => file.slice(publicDirectory.length)));

  const resolve = (requested: string): AppResolution | undefined => {
    const route = build.route(pagePath(requested), { middlewareTargets: middleware?.targets, publicFile: (file) => publicFiles.has(file) });

    if (route === undefined) {
      return undefined;
    }

    const served = new Set([...route.pages].flatMap((page) => pages.get(page) ?? []));

    for (const file of route.publicFiles) {
      served.add(absolute(`${publicDirectory}${file}`));
    }

    for (const file of route.notFound ? notFound : []) {
      served.add(file);
    }

    if (route.middleware && middleware !== undefined) {
      served.add(middleware.file);
    }

    if (route.reasons.length > 0) {
      return { files: [...served], everyRoute: true, requests: 'unknown', reasons: route.reasons };
    }

    const resolved = { files: [...served], everyRoute: false, details: route.details };
    return route.requests.size === 0 ? resolved : { ...resolved, requests: [...route.requests] };
  };

  // The sources of the build's pages, the middleware and instrumentation
  // are bundled; a file only a trace names is read at runtime, and Node
  // loads the config. The config's `webpack` function is not in the build,
  // so its source is read for one.
  const instrumentation = beside.filter((file) => INSTRUMENTATION_FILES.has(moduleName(file) ?? '')).map(absolute);
  const config = readConfig(graph, configs.map(absolute));
  const customBundler = build.customBundler || config.customBundler;
  const bundled = new Set([...[...sources.values()].flat(), ...[...appNotFound, ...common, ...modules.map((module) => module.file)].map(absolute), ...instrumentation, ...(middleware === undefined ? [] : [middleware.file])]);

  const compiled = new Map<string, string>();
  const runtime = new Set(build.pages.flatMap((page) => page.traced));

  for (const page of build.pages) {
    const file = page.router === 'app' ? appEntries.get(page.entry) : pageFiles.get(page.page);

    if (!customBundler && page.compiled !== undefined && file !== undefined && !runtime.has(absolute(file))) {
      compiled.set(absolute(file), page.compiled);
    }
  }

  return {
    root: appRoot,
    compiled,
    entries: [...new Set([...[...pages.values()].flat(), ...notFound, ...modules.map((module) => absolute(module.file)), ...(middleware === undefined ? [] : [middleware.file])])],
    shared: [...configs.map(absolute), ...instrumentation, ...envFiles],
    scopedConfig: config.scopedConfig,
    allDetails: build.allDetails,
    description: JSON.stringify([build.description, middleware?.targets?.map((target) => [target.origin, target.parts.map((part) => (typeof part === 'string' ? part : null))]) ?? null]),
    resolve,
    bundled: (entry) => !customBundler && bundled.has(entry),
  };
}

/**
 * The Next.js apps in the project at `projectRoot`, from `files`, its
 * project-relative files; throws when it holds none.
 *
 * A path resolves to every page whose pattern fits it, not only the one
 * Next.js picks first, so a page added beside the matched one changes the
 * digest. It also resolves to each page a config rewrite or the middleware
 * may serve it from, and to the middleware where its matcher runs it. A
 * path no page serves resolves to the app's not-found page. A page renders
 * with the files of its segment and parent segments, route groups
 * included, and with every file of a parallel route slot of those. Config,
 * instrumentation, env files and intercepting routes are shared by every
 * path of the app: a client navigation may render an intercepting route.
 * Route handlers, API routes and metadata files are matched by their path.
 */
export function discoverNextjs(projectRoot: string, files: readonly string[]): Framework {
  return discover(projectRoot, files, (layout, graph) => readApp(projectRoot, files, layout, graph));
}

/**
 * The Next.js apps in the project at `projectRoot`, from `files`, its
 * project-relative files, each routed as its production build in `.next`
 * says; throws when the project holds none, or for an app without a
 * production build this can read.
 *
 * A path resolves to the page Next.js matches first, after the redirects,
 * the middleware, and the rewrites of each phase, with the basePath,
 * locales and page extensions the build resolved from the config. A page's
 * files are those `discoverNextjs` finds for it, with the project files its
 * server output reads at runtime by the build's trace.
 */
export function discoverNextjsBuild(projectRoot: string, files: readonly string[]): Framework {
  const projectFiles = new Set(files.map((file) => path.join(projectRoot, file)));
  return discover(projectRoot, files, (layout, graph) => readBuildApp(projectRoot, files, projectFiles, layout, graph), true);
}

/**
 * The Next.js apps in the project, each read by `read`; throws when it
 * holds none. A directory that only holds another
 * app is no app itself: one without a next.config file or a build of its
 * own, each of whose app and pages directories is another app's root, such
 * as a package whose package.json depends on next, with its app in `app/`.
 * In source mode the inner app must have its own config and the outer
 * app no independent route. In build mode only a build id counts, since
 * running `next` there writes `.next/cache`.
 */
function discover(projectRoot: string, files: readonly string[], read: (layout: AppLayout, graph: ModuleGraph) => FrameworkApp, built = false): Framework {
  const roots = new Set(files.filter((file) => CONFIG_FILE.test(file) || (path.posix.basename(file) === 'package.json' && dependsOnNext(path.join(projectRoot, file)))).map((file) => path.posix.dirname(file)));
  const found = (roots.size === 0 ? ['.'] : [...roots]).flatMap((root): AppLayout[] => {
    const inRoot = (relative: string): string => path.posix.join(root, relative);
    const directory = (candidates: readonly string[]): string | undefined => candidates.find((candidate) => files.some((file) => file.startsWith(`${candidate}/`)));
    const appDirectory = directory([inRoot('app'), inRoot('src/app')]);
    const pagesDirectory = directory([inRoot('pages'), inRoot('src/pages')]);
    const configs = files.filter((file) => CONFIG_FILE.test(file) && path.posix.dirname(file) === root);

    return appDirectory === undefined && pagesDirectory === undefined ? [] : [{ root, configs, appDirectory, pagesDirectory }];
  });
  const isContainer = (layout: AppLayout): boolean =>
    layout.configs.length === 0 &&
    (!built || statSync(path.join(projectRoot, layout.root, '.next', 'BUILD_ID'), { throwIfNoEntry: false }) === undefined) &&
    [layout.appDirectory, layout.pagesDirectory].every((directory) => {
      if (directory === undefined) {
        return true;
      }

      const inner = found.find((other) => other.root === directory);

      if (built || inner === undefined) {
        return inner !== undefined;
      }

      if (inner.configs.length === 0 || directory === layout.pagesDirectory || inner.appDirectory === undefined) {
        return false;
      }

      return !files.some((file) => {
        if (!file.startsWith(`${directory}/`) || file.startsWith(`${inner.appDirectory}/`) || (inner.pagesDirectory !== undefined && file.startsWith(`${inner.pagesDirectory}/`))) {
          return false;
        }

        const { name, ext } = path.posix.parse(file);
        return METADATA_FILES.has(name) || (DEFAULT_PAGE_EXTENSIONS.includes(ext.slice(1)) && (name === 'page' || name === 'route' || SEGMENT_FILES.has(name)));
      });
    });
  const layouts = found.filter((layout) => !isContainer(layout));

  if (layouts.length === 0) {
    throw new Error('the project holds no Next.js app: no app or pages directory beside a next.config file or a package.json that depends on next, or in the project root');
  }

  const packages = new Set([...layouts.map((layout) => layout.root), ...files.filter((file) => path.posix.basename(file) === 'package.json').map((file) => path.posix.dirname(file))].map((directory) => path.join(projectRoot, directory)));
  const generated = new Set(layouts.map((layout) => path.join(projectRoot, layout.root, 'next-env.d.ts')));

  // A document in the project root or above it, or in an app's or a package's root.
  const isDocument = (file: string): boolean => {
    const directory = path.dirname(file);
    return REPOSITORY_DOCUMENT.test(path.basename(file)) && (packages.has(directory) || projectRoot === directory || projectRoot.startsWith(`${directory}${path.sep}`));
  };

  return {
    appRoots: layouts.map((layout) => path.join(projectRoot, layout.root)),
    publicDirectories: layouts.map((layout) => path.join(projectRoot, layout.root, 'public')),
    requestExports: NEXTJS_REQUEST_EXPORTS,
    excluded: (file) => file.split(path.sep).includes('.next') || generated.has(file) || isDocument(file),
    apps: (graph) => layouts.map((layout) => read(layout, graph)),
  };
}
