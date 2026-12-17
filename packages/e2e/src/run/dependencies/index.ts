/**
 * What a test's result depends on, for reusing the result of a test whose
 * inputs did not change: the test file and what it imports, the files that
 * serve each path it requested and what they import, the files every path
 * of those apps depends on, and the files every test depends on. A
 * framework module finds the apps and turns a URL path into the files that
 * serve it. This module walks imports and hashes file contents, so an edit,
 * a new file, or a deletion changes the digest, committed or not.
 *
 * A project file that no route or test imports is an input of every path
 * of the app it is in, or of every test outside any app, since a page may
 * read it at runtime (a stylesheet's font, a file read with `fs`, a file in
 * `public/`). It counts by itself: nothing that runs imports it, so what it
 * imports runs only when a command names it, which no analysis sees. One
 * named as a config (`*.config.*`, `.*rc`) in an app's directory, or in
 * one above it up to the project's, counts with what it imports for every
 * path of the app, even when a route imports it as well, as a tool such as
 * PostCSS looks for its config from the app's directory up. So do the
 * lockfiles and manifests of the app and the project and above, and the
 * settings of the tsconfig nearest each of those directories. The
 * e2e config, which the runner loads for every test, counts with what it
 * imports. A test that itself imports a module named only at runtime
 * (`import(name)`), or one this cannot find, or whose config does, depends
 * on every file of the repository. When such a module is in what an app
 * serves instead, the test depends on every file of the repository except
 * those only test files import.
 *
 * A server component, or the test itself, may fetch a path of an app
 * where the browser does not see it: the files that serve that path are
 * inputs too. A URL known only at runtime counts when a worker or managed
 * app observes the request.
 *
 * The module graph and the framework load only when a run analyzes, so a
 * run without the result cache does not load the parser they need.
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { GitFailure, gitOutput, repositoryRoot } from '../../internal/git.ts';
import type { GraphCache } from './graph-cache.ts';
import type { Closure, ModuleGraph } from './graph.ts';
import { Guard, type GuardEntries, INSTALL_FILES } from './guard.ts';
import type { RequestExport } from './requests.ts';

/** What serving one URL path of an app depends on. */
export type AppResolution = {
  /** Fingerprints of the routing decisions and generated output for this path. */
  readonly details?: ReadonlyMap<string, string>;
  /** The files that may serve it, absolute; none for a path the framework serves itself, such as a build asset. */
  readonly files: readonly string[];
  /** Whether any route of the app may serve it, such as through a rewrite whose destination is not known. */
  readonly everyRoute: boolean;
  /**
   * Other paths serving it requests, as a server fetch does, such as the
   * destination of a rewrite to a loopback URL or of a server redirect:
   * `'unknown'` when a destination is known only at runtime.
   */
  readonly requests?: readonly string[] | 'unknown';
  /**
   * Why any route of the app may serve it, or why a destination is known
   * only at runtime, such as the rewrite or middleware that sends it there,
   * for `--explain`. Paths in it are project-relative.
   */
  readonly reasons?: readonly string[];
};

/** One app of a framework, as the analysis reads it. Paths are absolute. */
export type FrameworkApp = {
  /** The app's directory: a file below it that no route or test imports is an input of this app's paths alone. */
  readonly root: string;
  /** Every file a route serves from: these and what they import belong to the paths that resolve to them. */
  readonly entries: readonly string[];
  /** Files every path of the app depends on, with what they import, such as config and env files. */
  readonly shared: readonly string[];
  /** How the app routes, as text, for what the digest cannot read from files, such as the routing config read from `next.config`. */
  readonly description: string;
  /** Routing and output fingerprints when the destination can be any route. */
  readonly allDetails?: ReadonlyMap<string, string>;
  /** Emitted code for route entries whose server and client outputs are known. */
  readonly compiled?: ReadonlyMap<string, string>;
  /** A config whose route-specific options are included in details separately. */
  readonly scopedConfig?: { readonly file: string; readonly hash: string } | undefined;
  /** Entries whose code the framework reads for its routing, as of the middleware, absolute: what they import is read as well. */
  readonly routing?: readonly string[];
  /** What serving `pathname` depends on, or undefined when the app does not serve it, such as a path outside its basePath. */
  resolve(pathname: string): AppResolution | undefined;
  /**
   * Whether the app's bundler loads `entry`, an absolute file of the app,
   * as it loads a route, rather than Node, as it loads the config. Without
   * it, or false, the walk counts what either may load.
   */
  bundled?(entry: string): boolean;
};

/** A framework's apps in a project. */
export type Framework = {
  /** The root directory of each app, absolute, whose tsconfig the bundler resolves `paths` aliases by. */
  readonly appRoots: readonly string[];
  /** The directories a stylesheet's `url(/image.png)` may name, one per app. */
  readonly publicDirectories: readonly string[];
  /** The exports of the framework's modules that redirect a request, for the paths a server-side fetch follows a redirect to. */
  readonly requestExports: readonly RequestExport[];
  /** Whether the absolute `file` is no input: a build output, or a repository document outside what an app serves. */
  excluded(file: string): boolean;
  /** The apps, read with the module graph for what their config and middleware import. */
  apps(graph: ModuleGraph): readonly FrameworkApp[];
};

/** Finds a framework's apps from the project's files, project-relative with `/` separators. */
type DiscoverFramework = (projectRoot: string, files: readonly string[]) => Framework;

/** What a fingerprint covers, for `--explain`. Paths are project-relative, with `/` separators. */
export type DependencyExplanation = {
  /** Requests that contributed application inputs, excluding framework assets. */
  readonly paths: readonly string[];
  /**
   * Each input by its path, with the SHA-256 of what of it counts: its
   * content, or the exports the modules that import it use. A tsconfig's
   * resolved settings are keyed `<file>#settings`, an app's routing
   * `<app>#routing`, and the analysis itself `#analysis`.
   */
  readonly inputs: Readonly<Record<string, string>>;
  /** Why each input counts, by the same keys: the test, a path it requested, or a fallback, such as every route of an app. */
  readonly origins: Readonly<Record<string, string>>;
  /** Why the analysis counts more than the paths the test requested, such as every route of an app or every file of the repository. */
  readonly reasons: readonly string[];
};

/**
 * The fingerprint of a test file and the paths it requested, as the files
 * were when the analysis read them, or undefined when the analysis cannot
 * vouch for them; `explain` gives what the same fingerprint covers.
 */
export type DependencyAnalysis = {
  (testFile: string, paths: readonly string[]): string | undefined;
  explain(testFile: string, paths: readonly string[]): DependencyExplanation | undefined;
  /**
   * What the analysis read that Git does not vouch for, with the digest of
   * it as first read and the Git-listed files it read, for a later run's
   * `guardDigest` to check; undefined without `guard`, when it read
   * something outside the checkout, or when what it read changed since.
   */
  guard(): GuardEntries | undefined;
  /**
   * How a later run can work out the same fingerprint after an edit of a
   * page that leaves its structure as it was, without the analysis;
   * undefined when an edit of any page could change the fingerprint
   * otherwise, such as when every route of an app counts.
   */
  recipe(testFile: string, paths: readonly string[]): DependencyRecipe | undefined;
  /**
   * The scripts only the routes reach that no lookup so far served,
   * top-relative with `/` separators, sorted: no recipe's base holds one,
   * so an edit that leaves its structure as it was changes no recipe.
   * None past `MAX_UNVISITED`.
   */
  unvisited(): readonly string[];
  /** Writes what the analysis parsed so far to `graphFile`, so call it once every fingerprint and explanation the run needs is worked out; does nothing without `graphFile`. */
  save(): Promise<void>;
};

/**
 * A page of a recipe: a script, stylesheet or JSON input, top-relative with `/` separators, with its structure as
 * `pageStructure` reads it and its hash as every lookup with a recipe holds
 * it: its normalized hash when the routes read it `whole`, else the hash of
 * the statements each of its `demands` needs, as `demandIndices` keeps them.
 */
export type RecipePage = {
  readonly file: string;
  readonly structure: string;
  readonly hash: string;
  readonly whole: boolean;
  readonly demands: readonly (readonly number[])[];
};

/**
 * A fingerprint split into the hash of every input but its pages, and its
 * pages, sorted by file, whose hashes `recipeDigest` joins to it. A page of
 * another lookup this one reaches for other exports than that page's hash
 * covers stays in the base, as one of `exceptions`, top-relative: an edit
 * of it leaves the recipe out.
 */
export type DependencyRecipe = {
  readonly base: string;
  readonly pages: readonly RecipePage[];
  readonly exceptions: readonly string[];
};

/** How `analyzeDependencies` reads a project, besides its root, framework, and test files. */
export type AnalysisOptions = {
  /** The Git listing already obtained when checking a saved checkpoint. */
  readonly listing?: RepositoryListing | undefined;
  /** Directories left out, absolute, such as the run's output. */
  readonly ignored: readonly string[];
  /** The e2e config file, absolute, which the runner loads for every test; undefined without one. */
  readonly configFile?: string | undefined;
  /**
   * Where what earlier analyses parsed of each script is kept, absolute:
   * read, and written back by `save` with what this one parsed, so a
   * script whose content did not change is not parsed again. The digests
   * are the same with or without it.
   */
  readonly graphFile?: string | undefined;
  /** Changes a secret the run knows: a script that holds one is left out of `graphFile`. */
  readonly redact?: ((text: string) => string) | undefined;
  /** Whether to record what `guard` gives, which costs a little for every directory and file read. */
  readonly guard?: boolean | undefined;
};

/** A digest, with whether what it covers holds a module named only at runtime. */
type Digest = {
  readonly digest: string;
  readonly unknown: boolean;
};

/**
 * The digest of what serving a test's paths depends on but its pages, and
 * those pages with the exceptions, as a recipe has them; no pages when
 * every page may count. `contents` are the JSON files of the global and
 * app digests it holds, which those leave out.
 */
type RoutesDigest = Digest & {
  readonly pages: readonly RecipePage[] | undefined;
  readonly exceptions: readonly string[];
  readonly contents: readonly string[];
};

/**
 * The page of a served file as one lookup reads it, from the closures that
 * reach it and its hash in them all, merged: `exception` for a script that
 * is a page for another lookup but that this one cannot read as one, and
 * undefined for a file that is no page.
 */
type PageOf = (file: string, closures: readonly Closure[], hash: string | undefined) => RecipePage | 'exception' | undefined;

/**
 * The files a closure covers, with their digest: of every file but those
 * of `contents`, JSON files and a test file only its own closure holds,
 * which a lookup holds as pages, or as lines of its base without a recipe.
 */
type Hashed = {
  readonly closure: Closure;
  readonly digest: string;
  readonly contents: readonly string[];
};

/** What a set of entries reaches, with the digest of those files and the paths their server fetches request. */
type Reached = Hashed & {
  /** The paths their server fetches request, sorted. */
  readonly requests: readonly string[];
};

/** An app with what every one of its routes reaches, and the inputs every path of it shares. */
type AppInputs = {
  readonly app: FrameworkApp;
  readonly routes: Reached;
  /** What the app's shared files reach, for the paths they fetch on the server, such as from `instrumentation.ts`. */
  readonly sharedImports: Reached;
  /** The app's shared files and the files in it no route or test imports, with what they import; the digest covers the app's routing as well. */
  readonly shared: Hashed;
};

/** The project as one analysis read and hashed it. Nothing in it changes once read. */
type Project = {
  readonly root: string;
  readonly framework: ResultCacheFramework;
  readonly graph: ModuleGraph;
  readonly apps: readonly AppInputs[];
  /** Each test file, project-relative, with what it reaches. */
  readonly tests: ReadonlyMap<string, Reached>;
  /** The inputs of every test: files outside any app and installs; the digest covers `settings` as well. */
  readonly global: Hashed;
  /** The e2e config with what it imports, which the runner loads for every test; no files without one. */
  readonly config: Hashed;
  /** Each tsconfig settings digest the global digest covers, by the tsconfig's project-relative path. */
  readonly settings: ReadonlyMap<string, string>;
  /** Every file of the repository but test files, for a test that an app's runtime module makes uncertain; no files when nothing does. */
  readonly application: Hashed;
  /** Every file of the repository, for a test that its own or the config's runtime module makes uncertain; no files when none does. */
  readonly repository: Hashed;
  /** Where what the module graph parsed is kept; undefined without `graphFile`. */
  readonly cache: GraphCache | undefined;
  readonly guard: Guard;
  /** The Git root, with symlinks resolved, which a recipe's pages are relative to. */
  readonly top: string;
  /**
   * The Git-listed scripts and JSON files only the routes of an app reach,
   * absolute, but a tool's config, a tsconfig, or an install file: no test,
   * config, shared file or file outside every app reaches them. None when
   * a module named only at runtime may load any file, or for a framework
   * that reads more of a route than the module graph does.
   */
  readonly routeOnly: ReadonlySet<string>;
  /**
   * The Git-listed JSON files a digest may hold as pages, absolute: none is
   * named as a tool's config, a tsconfig, or an install file, which a tool
   * reads by its name, and the module graph read nothing of one but its
   * hash. One it reads for more later leaves a recipe that holds it out.
   */
  readonly contents: ReadonlySet<string>;
};

/** The files of one app, or outside every app, that count for every path of it, or for every test. */
type ScopedFiles = {
  /** Those named as a config in its directory or one above it up to the project's, walked with what they import, as a tool loads them. */
  readonly walked: string[];
  /** Those below it that no route, test, or config imports, each counted by itself. */
  readonly counted: string[];
};

/** The closure of a file that serves a path, with that path. */
type ServedClosure = {
  readonly pathname: string;
  readonly closure: Closure;
};

/** What serving a test's paths reaches: the apps in scope, those whose every route it reaches, and the files it serves. */
type Served = {
  readonly details: ReadonlyMap<string, string>;
  readonly scope: ReadonlySet<AppInputs>;
  readonly everyRoute: ReadonlySet<AppInputs>;
  readonly closures: readonly ServedClosure[];
};

/**
 * What `serve` records for `--explain`: why it counts more than the paths
 * the browser requested, and what requested each path fetched on the
 * server, described only when an origin is read.
 */
type Trace = {
  readonly paths: Set<string>;
  readonly reasons: string[];
  readonly fetchedBy: Map<string, () => string>;
};

/** Files that count for one reason, for the origins `--explain` gives. */
type Source = {
  readonly origin: string;
  readonly closure: Closure;
};

/**
 * The inputs every test with the same apps in scope, the same apps whose
 * every route counts, and the same repository fallback shares, for
 * `--explain`: worked out once per analysis rather than once per test.
 */
type CommonInputs = {
  readonly sources: readonly Source[];
  readonly closure: Closure;
  /** Each input by its key, with its hash, sorted by key. */
  readonly entries: readonly (readonly [string, string])[];
  /** Why each key that is no file counts. */
  readonly origins: ReadonlyMap<string, string>;
  /** `entries` as a record, for a test that adds no input of its own. */
  readonly record: Readonly<Record<string, string>>;
};

const FRAMEWORKS = {
  nextjs: async () => (await import('./nextjs.ts')).discoverNextjs,
  'nextjs-build': async () => (await import('./nextjs.ts')).discoverNextjsBuild,
} satisfies Record<string, () => Promise<DiscoverFramework>>;

/** The frameworks result reuse can analyze. */
export type ResultCacheFramework = keyof typeof FRAMEWORKS;

/** The names of the frameworks result reuse can analyze. */
export const RESULT_CACHE_FRAMEWORKS: readonly string[] = Object.keys(FRAMEWORKS);

/** Whether `value` names a framework result reuse can analyze. */
export function isResultCacheFramework(value: unknown): value is ResultCacheFramework {
  return typeof value === 'string' && Object.hasOwn(FRAMEWORKS, value);
}

/**
 * A file named as a tool's config, such as `postcss.config.mjs` or
 * `.babelrc`, which a tool finds by its name in the directory it runs in.
 */
const CONFIG_FILE = /^(?:.+\.config\.[^.]+|\.[^.]+rc(?:\.[^.]+)?)$/u;

/** A script a route may reach, which `pageInput` can read. */
const ROUTE_SCRIPT = /\.[cm]?[jt]sx?$/u;

/** A stylesheet a public directory may serve, whose `url()` and `@import` references the module graph walks. */
const PUBLIC_STYLE = /\.(?:css|scss|sass|less)$/u;

/** A tsconfig or jsconfig, which a tool reads by its name for more than the routes that import it. */
const TSCONFIG_FILE = /^[jt]sconfig(?:\..+)?\.json$/u;

/** Changes when what a digest covers changes, so no digest of an older analysis matches a new one. */
const DIGEST_VERSION = 'dependencies-17';

/**
 * How many distinct paths one test's server fetches, rewrites, and
 * redirects may reach. A rewrite that feeds
 * its own params back makes a longer path each time, so past this every
 * route of every app is an input instead.
 */
const MAX_SERVER_REQUESTS = 500;

/** Past this many unvisited scripts a checkpoint keeps none, so it stays small. */
const MAX_UNVISITED = 20_000;

/** How many files one `--explain` reason names before it gives the count of the rest. */
const MAX_EXPLAINED_FILES = 5;

/** The `--explain` input that stands for the analysis itself, which changes with `DIGEST_VERSION` and the framework. */
const ANALYSIS_INPUT = '#analysis';

const GIT_TIMEOUT_MS = 30_000;

export type RepositoryListing = { readonly top: string; readonly output: string };

/** The root from which both the Git listing and change queries must be made. */
export async function checkoutRoot(projectRoot: string): Promise<string> {
  try {
    return realpathOfExisting(await repositoryRoot(projectRoot, AbortSignal.timeout(GIT_TIMEOUT_MS)));
  } catch (error) {
    if (error instanceof GitFailure) {
      throw new Error(`the project's files could not be listed with git, which needs the project in a git repository: ${error.message}`, { cause: error });
    }

    throw error;
  }
}

/** Git's view of the checkout, including untracked files and paths deleted since the last commit. */
export async function listRepository(top: string): Promise<RepositoryListing> {
  const output = await gitOutput(top, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], AbortSignal.timeout(GIT_TIMEOUT_MS));
  return { top, output };
}

/**
 * Every file of the repository git does not ignore, absolute, except those
 * in `ignoredDirs` and TypeScript build info files, and the ones in the
 * project, project-relative with `/` separators. Throws outside a git
 * repository.
 */
function listFiles(projectRoot: string, ignoredDirs: readonly string[], { top, output }: RepositoryListing): { readonly repository: ReadonlySet<string>; readonly project: readonly string[] } {
  const repository = new Set(
    output
      .split('\0')
      .filter((file) => file !== '' && !file.endsWith('.tsbuildinfo'))
      .map((file) => path.join(top, file))
      .filter((file) => !ignoredDirs.some((directory) => isStrictlyInside(directory, file))),
  );
  const project = [...repository]
    .filter((file) => isStrictlyInside(projectRoot, file) && statSync(file, { throwIfNoEntry: false })?.isFile() === true)
    .map((file) => path.relative(projectRoot, file).split(path.sep).join('/'));

  return { repository, project };
}

/** The files `entry` reaches, walked as the bundler loads it when `app` says it does, else as any loader may. */
function closureOf(graph: ModuleGraph, entry: string, app?: FrameworkApp): Closure {
  const closure = app?.bundled?.(entry) === true ? graph.closure(entry, 'bundler') : graph.closure(entry);
  const compiled = app?.compiled?.get(entry);

  if (compiled === undefined || closure.unknown) {
    return closure;
  }

  return { ...closure, hashes: new Map(closure.hashes).set(entry, compiled) };
}

/**
 * The files every route of `app` reaches, walked as one set of entries per
 * loader rather than one walk per entry, which would cover the same
 * modules again for each route.
 */
function routeGroups(graph: ModuleGraph, app: FrameworkApp): Closure[] {
  const bundled = app.entries.filter((entry) => app.bundled?.(entry) === true);
  const other = app.entries.filter((entry) => app.bundled?.(entry) !== true);
  return [...(bundled.length === 0 ? [] : [graph.closure(bundled, 'bundler')]), ...(other.length === 0 ? [] : [graph.closure(other)])];
}

/** The directories from `directory` up to `top`, both included, as a tool that looks for its config walks them. */
function directoriesUp(directory: string, top: string): string[] {
  const directories = [directory];

  for (let current = directory; current !== top && path.dirname(current) !== current; current = path.dirname(current)) {
    directories.push(path.dirname(current));
  }

  return directories;
}

/**
 * The files `entries`, of `app` when given, reach through their imports.
 * An entry another one already reached
 * whole adds nothing, so it is not walked. One reached for some of its
 * exports is walked, since as an entry all of it counts.
 */
function reach(graph: ModuleGraph, entries: Iterable<string>, app?: FrameworkApp): Closure {
  const closures: Closure[] = [];
  const whole = new Set<string>();

  for (const entry of entries) {
    if (whole.has(entry)) {
      continue;
    }

    const closure = app?.scopedConfig?.file === entry
      ? { files: new Set([entry]), unknown: false, hashes: new Map([[entry, app.scopedConfig.hash]]) }
      : closureOf(graph, entry, app);
    closures.push(closure);

    for (const file of closure.files) {
      if (closure.hashes?.has(file) !== true) {
        whole.add(file);
      }
    }
  }

  return graph.merge(closures);
}

/**
 * Whether `closure` holds `file` whole, or for the same exports as another
 * closure whose hash of it is `hash`, so `file` counts there already.
 */
function holds(closure: Closure, file: string, hash: string | undefined): boolean {
  const selected = closure.hashes?.get(file);
  return closure.files.has(file) && (selected === undefined || selected === hash);
}

/** The lockfiles and manifests in `directory`. */
function installFilesIn(guard: Guard, directory: string): string[] {
  return INSTALL_FILES.map((name) => path.join(directory, name)).filter((file) => guard.kind(file) === 'f');
}

/** The lockfiles and manifests in `projectRoot` and the directories above it, such as a monorepo's root. */
function installFiles(guard: Guard, projectRoot: string): string[] {
  const found: string[] = [];

  for (let directory = projectRoot; ; directory = path.dirname(directory)) {
    found.push(...installFilesIn(guard, directory));

    if (path.dirname(directory) === directory) {
      return found;
    }
  }
}

/** One line per file, with its path and the hash `hashes` gives it for the exports that count, else its content hash. */
function inputLines(graph: ModuleGraph, files: Iterable<string>, hashes?: ReadonlyMap<string, string>): string[] {
  return [...files].map((file) => `file\0${graph.relative(file)}\0${hashes?.get(file) ?? graph.hash(file) ?? 'none'}`);
}

/** The SHA-256 of `lines`, in any order and with duplicates. */
function digest(lines: readonly string[]): string {
  return sha256Hex([...new Set(lines)].toSorted(compareCodePoints).join('\n'));
}

/** The files of `closure` it follows into their imports, leaving out those it only counts. */
function followedFiles(closure: Closure): string[] {
  return [...closure.files].filter((file) => closure.inputs?.has(file) !== true);
}

/**
 * The digest of `closure`'s files, with the paths their server fetches
 * request. A file the closure counts without following, such as the rest
 * of a workspace package whose build it follows into its entries, makes
 * no request: nothing shows it loads.
 */
function reached(graph: ModuleGraph, closure: Closure, page: (file: string) => boolean = () => false): Reached {
  const requests = followedFiles(closure).flatMap((file) => graph.serverRequests(file));
  const held = [...closure.files].filter(page);

  return {
    closure,
    digest: digest(inputLines(graph, [...closure.files].filter((file) => !page(file)), closure.hashes)),
    contents: held,
    requests: [...new Set(requests)].toSorted(compareCodePoints),
  };
}

/**
 * Reads, walks, and hashes the project: every route and test file with
 * what it imports, and every other file of the project with the app it is
 * in, so every digest a test asks for later is of the files as they are now.
 */
async function readProject(root: string, framework: ResultCacheFramework, testFiles: readonly string[], { ignored, configFile, graphFile, redact, listing, guard: guarded }: AnalysisOptions): Promise<Project> {
  // Package resolution answers with symlinks resolved, so a root reached
  // through a symlink (macOS `/tmp`, a linked checkout) is resolved too.
  // Otherwise a project file found through a package would look outside it.
  const projectRoot = realpathOfExisting(root);
  const [checkout, discover, { ModuleGraph: Graph }, stored] = await Promise.all([
    listing ?? checkoutRoot(projectRoot).then(listRepository),
    FRAMEWORKS[framework](),
    import('./graph.ts'),
    graphFile === undefined ? undefined : import('./graph-cache.ts').then(async ({ GraphCache }) => ({ GraphCache, file: graphFile, document: await GraphCache.read(graphFile) })),
  ]);
  const { repository, project } = listFiles(projectRoot, ignored.map(realpathOfExisting), checkout);
  const found = discover(projectRoot, project);
  const testEntries = new Set(testFiles.map((testFile) => path.join(projectRoot, testFile)));
  const cache = stored === undefined ? undefined : new stored.GraphCache(stored.file, found.requestExports, redact, stored.document);
  // The production build's framework reads build output the guard does not record.
  const guard = new Guard(guarded === true && framework === 'nextjs' ? checkout.top : undefined, repository);
  const graph = new Graph(projectRoot, found, repository, testEntries, cache, guard);
  const frameworkApps = found.apps(graph);

  // Next.js loads each app's env files by listing its directory.
  for (const appRoot of found.appRoots) {
    guard.list(appRoot);
  }

  guard.include(project.map((relative) => path.join(projectRoot, relative)));

  const apps = frameworkApps.map((app) => ({
    app,
    groups: routeGroups(graph, app),
    sharedImports: reached(graph, graph.merge(app.shared.map((file) => closureOf(graph, file, app)))),
  }));
  const testClosures = new Map(testFiles.map((testFile) => [testFile, graph.closure(path.join(projectRoot, testFile), 'node')]));
  const configPath = configFile === undefined ? undefined : realpathOfExisting(configFile);
  const config = configPath === undefined ? { files: new Set<string>(), unknown: false } : graph.closure(configPath);
  const sharedFiles = new Set(apps.flatMap(({ sharedImports }) => [...sharedImports.closure.files]));
  const owned = new Set([...config.files, ...sharedFiles, ...[...testClosures.values()].flatMap((closure) => [...closure.files])]);

  for (const { groups } of apps) {
    for (const group of groups) {
      for (const file of group.files) {
        owned.add(file);
        graph.hash(file);
      }
    }
  }

  // A file named as a config in an app's directory, or in one above it up
  // to the project's, is walked as a tool's for every path of the app, even
  // when a route imports it as well: a tool such as PostCSS looks for its
  // config from the app's directory up, and loads it for every path all the
  // same. One the app's shared files reach is walked with them already. One
  // in the project's directory counts for every test as well. Any other
  // file belongs to the deepest app it is in, or to every test, and counts
  // by itself when nothing imports it.
  const entries = new Set(apps.flatMap(({ app }) => app.entries));
  const candidates = project.map((relative) => path.join(projectRoot, relative)).filter((file) => !found.excluded(file) && !testEntries.has(file) && !entries.has(file) && file !== configPath);
  const configs = new Map<string, string[]>();

  for (const file of candidates.filter((candidate) => CONFIG_FILE.test(path.basename(candidate)))) {
    configs.set(path.dirname(file), [...(configs.get(path.dirname(file)) ?? []), file]);
  }

  const walked = new Map<FrameworkApp | undefined, string[]>([
    [undefined, (configs.get(projectRoot) ?? []).filter((file) => !apps.some(({ app }) => app.scopedConfig?.file === file))],
    ...apps.map(({ app, sharedImports }): [FrameworkApp, string[]] => [
      app,
      directoriesUp(app.root, projectRoot)
        .flatMap((directory) => configs.get(directory) ?? [])
        .filter((file) => !sharedImports.closure.files.has(file) && !apps.some(({ app: other }) => other !== app && other.scopedConfig?.file === file)),
    ]),
  ]);
  const anyWalked = new Set([...walked.values()].flat());
  const byDepth = apps.toSorted((a, b) => b.app.root.length - a.app.root.length);
  const scoped = new Map<FrameworkApp | undefined, ScopedFiles>([...walked].map(([app, walkedFiles]) => [app, { walked: walkedFiles, counted: [] }]));

  for (const file of candidates) {
    if (!owned.has(file) && !anyWalked.has(file)) {
      scoped.get(byDepth.find((candidate) => isStrictlyInside(candidate.app.root, file))?.app)?.counted.push(file);
    }
  }

  // The files counted by themselves count whole, with nothing they import.
  // The install files count whole as well, even when a route imports one:
  // they change what every module of the app may load.
  const scopeInputs = (app: FrameworkApp | undefined, shared: readonly string[]): Closure => {
    const files = scoped.get(app);
    const installs = app === undefined ? installFiles(guard, projectRoot) : installFilesIn(guard, app.root);
    return graph.merge([reach(graph, [...shared, ...(files?.walked ?? [])], app), { files: new Set([...(files?.counted ?? []), ...installs]), unknown: false }]);
  };

  const sharedClosures = new Map(apps.map((entry) => [entry, scopeInputs(entry.app, entry.app.shared)]));
  const global = scopeInputs(undefined, []);
  // The tsconfig nearest each app, and the project, counts from the start:
  // otherwise the first bare import resolved in a directory would add it.
  const settings = new Map(graph.tsconfigs([projectRoot, ...apps.map(({ app }) => app.root)]));
  const testUnknown = config.unknown || [...testClosures.values()].some((closure) => closure.unknown);

  // A script or stylesheet in an app's public directory serves its own
  // path, which `serve` walks only when a test requests it: walked now, a
  // module it names only at runtime counts for the fallback below, and
  // what it reads is read before any test runs.
  const publicClosures = apps.flatMap(({ app }) =>
    project
      .map((relative) => path.join(projectRoot, relative))
      .filter((file) => (ROUTE_SCRIPT.test(file) || PUBLIC_STYLE.test(file)) && found.publicDirectories.some((directory) => isStrictlyInside(directory, file)) && isStrictlyInside(app.root, file))
      .map((file) => closureOf(graph, file, app)),
  );

  // With a module named only at runtime anywhere, a test may depend on any
  // file of the repository: hash them all now, once, for the digests below.
  // An app serves no test file, so the app's uncertainty leaves the test
  // files out: editing one test does not change the digest of every other.
  // A module a test file imports stays in, as an app may load it as well.
  // Any export of any file may be the one loaded, so each counts whole.
  const unknown = testUnknown || global.unknown || apps.some(({ groups }) => groups.some((group) => group.unknown)) || [...sharedClosures.values()].some((closure) => closure.unknown) || publicClosures.some((closure) => closure.unknown);
  const application = new Set(unknown ? [...repository].filter((file) => !found.excluded(file) && !testEntries.has(file)) : []);
  const applicationLines = inputLines(graph, application);
  const repositoryFiles = new Set(testUnknown ? [...application, ...testEntries] : []);
  guard.include(application);
  guard.include(repositoryFiles);

  // A file any digest but a served file's line holds, or whose code the
  // framework reads for its routing, is no page: an edit of it changes
  // more than the line. A lookup that holds every file, as a module named
  // only at runtime makes it, has no recipe, so that is left to the lookup.
  const elsewhere = new Set<string>();
  const testReaches = new Map<string, number>();

  for (const closure of [config, global, ...sharedClosures.values(), ...apps.flatMap(({ app }) => (app.routing ?? []).flatMap((file) => [closureOf(graph, file, app), graph.closure(file)]))]) {
    for (const file of closure.files) {
      elsewhere.add(file);
    }
  }

  for (const closure of testClosures.values()) {
    for (const file of closure.files) {
      elsewhere.add(file);
      testReaches.set(file, (testReaches.get(file) ?? 0) + 1);
    }
  }

  // A test file no other closure holds, nor any route, counts for its own
  // lookups alone, which hold it as a page.
  const isolated = new Set(
    framework === 'nextjs'
      ? [...testEntries].filter((entry) => repository.has(entry) && testReaches.get(entry) === 1 && ![config, global, ...sharedClosures.values()].some((closure) => closure.files.has(entry)) && !apps.some(({ groups }) => groups.some((group) => group.files.has(entry))) && !graph.decides(entry))
      : [],
  );

  const routeOnly = new Set<string>();

  for (const group of apps.flatMap(({ groups }) => groups)) {
    for (const file of group.files) {
      if (!elsewhere.has(file) && repository.has(file) && isStrictlyInside(projectRoot, file) && !found.excluded(file) && group.inputs?.has(file) !== true && (ROUTE_SCRIPT.test(file) || file.endsWith('.css')) && !CONFIG_FILE.test(path.basename(file))) {
        routeOnly.add(file);
      }
    }
  }

  // A JSON file counts by its content hash alone wherever a digest holds
  // it, so the global, app, config and test digests leave it out for each
  // lookup to hold as a page. One the module graph read for more, such as
  // a tsconfig another extends, does not: every closure is walked by now,
  // so every tsconfig and manifest that resolution reads is read.
  const contents = new Set(
    framework === 'nextjs'
      ? [...repository].filter((file) => file.endsWith('.json') && !found.excluded(file) && !TSCONFIG_FILE.test(path.basename(file)) && !INSTALL_FILES.includes(path.basename(file)) && !CONFIG_FILE.test(path.basename(file)) && !graph.decides(file))
      : [],
  );
  const held = (closure: Closure) => [...closure.files].filter((file) => contents.has(file));

  // A lookup reads these after the tests may have run, so each is read now,
  // as the digests that leave them out are: its hash, and a test's module.
  for (const closure of [config, global, ...sharedClosures.values(), ...testClosures.values(), ...publicClosures, ...apps.flatMap(({ groups }) => groups)]) {
    held(closure).forEach((file) => graph.hash(file));
  }

  for (const entry of isolated) {
    graph.hash(entry);
    graph.scriptOf(entry);
  }
  const lines = (closure: Closure) => inputLines(graph, [...closure.files].filter((file) => !contents.has(file)), closure.hashes);

  const appInputs = [...sharedClosures].map(([{ app, groups, sharedImports }, closure]): AppInputs => {
    let routes: Reached | undefined;

    return {
      app,
      sharedImports,
      shared: { closure, digest: digest([app.description, ...lines(closure)]), contents: held(closure) },
      get routes() {
        routes ??= reached(graph, graph.merge(groups));
        return routes;
      },
    };
  });

  return {
    root: projectRoot,
    framework,
    graph,
    apps: appInputs,
    tests: new Map([...testClosures].map(([testFile, closure]) => [testFile, reached(graph, closure, (file) => contents.has(file) || isolated.has(file))])),
    config: { closure: config, digest: digest(lines(config)), contents: held(config) },
    global: { closure: global, digest: digest([DIGEST_VERSION, framework, ...lines(global), ...[...settings].map(([file, hash]) => `tsconfig\0${file}\0${hash}`)]), contents: held(global) },
    settings,
    application: { closure: { files: application, unknown: false }, digest: digest(applicationLines), contents: [] },
    repository: { closure: { files: repositoryFiles, unknown: false }, digest: testUnknown ? digest([...applicationLines, ...inputLines(graph, testEntries)]) : '', contents: [] },
    cache,
    guard,
    top: checkout.top,
    routeOnly,
    contents,
  };
}

/** The app's directory, project-relative, for `--explain`. */
function appName(graph: ModuleGraph, app: FrameworkApp): string {
  return graph.relative(app.root) || '.';
}

/**
 * What serving `paths`, the paths the browser requested, depends on, with
 * the paths `test` and each served file fetch on the server. A fetch
 * that no app serves at its path, such as one that
 * leaves out the basePath of a proxy in front of it, may reach every route
 * of every app. Undefined when no app serves one of `paths`, or when only
 * the framework serves them. With `trace`, it records why it counts more
 * than `paths` and what requested each path fetched on the server.
 */
function serve({ graph, apps }: Project, paths: readonly string[], test: Reached, trace?: Trace): Served | undefined {
  const scope = new Set<AppInputs>();
  const everyRoute = new Set<AppInputs>();
  const closures: ServedClosure[] = [];
  const details = new Map<string, string>();
  const include = (app: AppInputs, values: ReadonlyMap<string, string> | undefined): void => {
    for (const [name, hash] of values ?? []) {
      details.set(`${appName(graph, app.app)}#${name}`, hash);
    }
  };
  const browser = new Set(paths);
  const requested = new Set<string>();
  const followed = new Set<string>();
  const followedOnServer = new Set<string>();

  // `label` with the files of `files` that fetch `pathname` on the server,
  // for the trace.
  const describe = (label: string, files: Iterable<string>, pathname: string): string => {
    const found = [...files]
      .filter((file) => graph.serverRequests(file, true).includes(pathname))
      .map((file) => graph.relative(file))
      .toSorted(compareCodePoints);

    if (found.length === 0) {
      return label;
    }

    const shown = found.slice(0, MAX_EXPLAINED_FILES).join(', ');
    return `${label} (${found.length > MAX_EXPLAINED_FILES ? `${shown}, and ${found.length - MAX_EXPLAINED_FILES} more` : shown})`;
  };

  const serveEverything = (): void => {
    for (const app of apps) {
      scope.add(app);
      everyRoute.add(app);
    }
  };

  // Each file and path is followed once per request source, and each app's
  // shared files and routes added once, so requests that fetch each other
  // in a cycle end, and requests past MAX_SERVER_REQUESTS end the rest.
  // With every route of every app in, no other path is followed: any app
  // it reaches is in already. `label` and `files` say what requests them.
  const request = (requests: readonly string[] | undefined, label: string, files: Iterable<string> = []): void => {
    if (everyRoute.size === apps.length) {
      return;
    }

    if (requests === undefined) {
      trace?.reasons.push(`${label} has an unresolved destination: every route of every app is an input`);
      serveEverything();
      return;
    }

    for (const pathname of requests) {
      if (trace !== undefined && !requested.has(pathname)) {
        trace.fetchedBy.set(pathname, () => describe(label, files, pathname));
      }

      requested.add(pathname);
    }

    if (requested.size > MAX_SERVER_REQUESTS) {
      trace?.reasons.push(`server fetches, rewrites, and redirects request more than ${MAX_SERVER_REQUESTS} paths: every route of every app is an input`);
      serveEverything();
    }
  };

  const enter = (app: AppInputs): void => {
    if (scope.has(app)) {
      return;
    }

    scope.add(app);
    request(app.sharedImports.requests, `the files every path of app ${appName(graph, app.app)} shares`, followedFiles(app.sharedImports.closure));
  };

  const serveRoutes = (app: AppInputs): void => {
    if (everyRoute.has(app)) {
      return;
    }

    everyRoute.add(app);
    enter(app);
    request(app.routes.requests, `a route of app ${appName(graph, app.app)}`, followedFiles(app.routes.closure));
  };

  request(test.requests, 'the test', followedFiles(test.closure));

  // The same URL can be visited in the browser and fetched on the server.
  // Only the latter needs inferred redirects. The set includes paths added
  // during iteration so chains terminate when a URL repeats.
  for (const pending of [browser, requested]) {
    const server = pending === requested;
    const visited = server ? followedOnServer : followed;

    for (const pathname of pending) {
      const resolutions = apps.flatMap((app) => {
        const resolution = app.app.resolve(pathname);
        return resolution === undefined ? [] : [{ app, resolution }];
      });

      if (resolutions.length === 0 && browser.has(pathname)) {
        return undefined;
      }

      if (resolutions.length === 0) {
        if (everyRoute.size < apps.length) {
          trace?.reasons.push(`${pathname}, which ${trace?.fetchedBy.get(pathname)?.() ?? 'a server fetch'} requests on the server, is served by no app: every route of every app is an input`);
          serveEverything();
        }

        continue;
      }

      for (const { app, resolution } of resolutions) {
        include(app, resolution.details);

        if (resolution.files.length > 0 || (resolution.details?.size ?? 0) > 0 || resolution.requests === 'unknown' || (resolution.requests?.length ?? 0) > 0) {
          trace?.paths.add(pathname);
          enter(app);
        }

        if (resolution.everyRoute && !everyRoute.has(app)) {
          trace?.reasons.push(...(resolution.reasons ?? [`${pathname} can reach every route of app ${appName(graph, app.app)}`]));
          serveRoutes(app);
        }

        if (resolution.requests !== undefined) {
          request(resolution.requests === 'unknown' ? undefined : resolution.requests, `the routing of app ${appName(graph, app.app)} for ${pathname}`);
        }

        // A file every route of an app reaches whole is in that app's routes
        // already, and so are the paths it fetches.
        for (const file of resolution.files.filter((candidate) => ![...everyRoute].some(({ routes }) => holds(routes.closure, candidate, undefined)))) {
          const closure = closureOf(graph, file, app.app);
          const label = `a file serving ${pathname}`;
          closures.push({ pathname, closure });

          for (const reachedFile of followedFiles(closure)) {
            if (!visited.has(reachedFile)) {
              visited.add(reachedFile);
              request(graph.serverRequests(reachedFile, server), label, [reachedFile]);
            }
          }
        }
      }
    }
  }

  for (const app of everyRoute) {
    include(app, app.app.allDetails);
  }

  return scope.size === 0 ? undefined : { scope, everyRoute, closures, details };
}

/**
 * The digest of what serving `paths` depends on for `test`, or undefined
 * when the analysis cannot vouch for it, as `serve` decides. The served
 * files `pageOf` gives a recipe page of, from the closures that reach each
 * and its hash in them, count apart, as its pages.
 */
function routesDigest(project: Project, paths: readonly string[], test: Reached, pageOf: PageOf): RoutesDigest | undefined {
  const served = serve(project, paths, test);

  if (served === undefined) {
    return undefined;
  }

  const { graph, global } = project;
  const scope = [...served.scope];
  const everyRoute = [...served.everyRoute];
  const inputs = graph.merge(served.closures.map(({ closure }) => closure));

  // A served file counts apart unless a closure of every route holds it
  // whole or for the same exports: a route that uses fewer of its exports
  // leaves the others out of the routes' digest.
  const servedFiles = [...inputs.files].filter((file) => !everyRoute.some(({ routes }) => holds(routes.closure, file, inputs.hashes?.get(file))));
  const unknown = inputs.unknown || global.closure.unknown || scope.some(({ shared }) => shared.closure.unknown) || everyRoute.some(({ routes }) => routes.closure.unknown);

  // Every route of an app holds every page of it, and every file of the
  // repository does too, so with either no page counts apart. Nor does one
  // reached for other exports than its page covers, such as by a module
  // that only loads it: its hash for those stays in the digest, as an
  // exception.
  const pages = everyRoute.length > 0 || unknown ? undefined : new Map<string, RecipePage>();
  const exceptions: string[] = [];

  const closures = served.closures.map(({ closure }) => closure);

  for (const file of pages === undefined ? [] : servedFiles) {
    const page = pageOf(file, closures, inputs.hashes?.get(file));

    if (page === 'exception') {
      exceptions.push(path.relative(project.top, file).split(path.sep).join('/'));
    } else if (page !== undefined) {
      pages?.set(file, page);
    }
  }

  return {
    unknown,
    contents: [...new Set([...global.contents, ...scope.flatMap(({ shared }) => shared.contents)])],
    pages: pages === undefined ? undefined : [...pages.values()].toSorted((a, b) => compareCodePoints(a.file, b.file)),
    exceptions: exceptions.toSorted(compareCodePoints),
    digest: digest([
      `global\0${global.digest}`,
      ...scope.map(({ app, shared }) => `app\0${graph.relative(app.root)}\0${shared.digest}`),
      ...everyRoute.map(({ app, routes }) => `routes\0${graph.relative(app.root)}\0${routes.digest}`),
      ...[...served.details].map(([name, hash]) => `detail\0${name}\0${hash}`),
      ...inputLines(graph, servedFiles.filter((file) => pages?.has(file) !== true), inputs.hashes),
    ]),
  };
}

/**
 * The inputs `sources` cover, with the inputs that are no file: the
 * analysis itself, the tsconfig settings the global digest covers, and the
 * routing of the apps in `scope`.
 */
function commonInputs(project: Project, scope: readonly AppInputs[], sources: readonly Source[]): CommonInputs {
  const { graph } = project;
  const closure = graph.merge(sources.map((source) => source.closure));
  const entries: [string, string][] = [[ANALYSIS_INPUT, sha256Hex(`${DIGEST_VERSION}\0${project.framework}`)]];
  const origins = new Map([[ANALYSIS_INPUT, 'every test']]);

  for (const [file, settings] of project.settings) {
    entries.push([`${file}#settings`, settings]);
    origins.set(`${file}#settings`, 'every test');
  }

  for (const { app } of scope) {
    entries.push([`${appName(graph, app)}#routing`, sha256Hex(app.description)]);
    origins.set(`${appName(graph, app)}#routing`, `every path of app ${appName(graph, app)}`);
  }

  for (const file of closure.files) {
    const hash = closure.hashes?.get(file) ?? graph.hash(file);

    if (hash !== undefined) {
      entries.push([graph.relative(file), hash]);
    }
  }

  const sorted = entries.toSorted(([a], [b]) => compareCodePoints(a, b));

  return { sources, closure, entries: sorted, origins, record: Object.fromEntries(sorted) };
}

/**
 * What the fingerprint of `test` covers, as `serve` with `trace` served its
 * paths: each input with its hash and why it counts, and why the analysis
 * counts more than the paths the browser requested. The inputs every test
 * with the same apps and fallback shares come from `commons`, worked out
 * once, so a test adds only the files of its own and of the paths it served.
 */
function explanation(project: Project, test: Reached, served: Served, trace: Trace, commons: Map<string, CommonInputs>): DependencyExplanation {
  const { graph, global } = project;
  const scope = [...served.scope];
  const everyRoute = [...served.everyRoute];
  const reasons = [...trace.reasons];
  const uncertain = [
    ...served.closures.map(({ closure }) => closure),
    ...everyRoute.map(({ routes }) => routes.closure),
    ...scope.map(({ shared }) => shared.closure),
    global.closure,
  ].filter((closure) => closure.unknown);
  let fallback: Source | undefined;

  if (test.closure.unknown || project.config.closure.unknown) {
    const source = test.closure.unknown ? test.closure.unresolved ?? 'the test' : project.config.closure.unresolved ?? 'the e2e config';
    reasons.push(`unresolved import in ${source} includes the entire repository`);
    fallback = { origin: 'every file of the repository', closure: project.repository.closure };
  } else if (uncertain.length > 0) {
    for (const { unresolved } of uncertain) {
      reasons.push(`unresolved import in ${unresolved ?? 'the app'} includes the repository except test files`);
    }

    fallback = { origin: 'every file of the repository but test files', closure: project.application.closure };
  }

  const indexes = (apps: readonly AppInputs[]): number[] => apps.map((app) => project.apps.indexOf(app)).toSorted((a, b) => a - b);
  const key = JSON.stringify([fallback?.origin ?? '', indexes(scope), indexes(everyRoute)]);
  let common = commons.get(key);

  if (common === undefined) {
    common = commonInputs(project, scope, [
      ...everyRoute.map(({ app, routes }) => ({ origin: `every route of app ${appName(graph, app)}`, closure: routes.closure })),
      ...scope.map(({ app, shared }) => ({ origin: `every path of app ${appName(graph, app)}`, closure: shared.closure })),
      { origin: 'every test', closure: global.closure },
      { origin: 'the e2e config or a module it imports', closure: project.config.closure },
      ...(fallback === undefined ? [] : [fallback]),
    ]);
    commons.set(key, common);
  }

  // A file the common inputs hold whole, or for the same exports, keeps
  // their hash. One they hold for other exports counts as the module graph
  // merges the two, and one they do not hold counts as the test's own.
  const own = graph.merge([test.closure, ...served.closures.map(({ closure }) => closure)]);
  const added = new Map(served.details);

  for (const file of own.files) {
    const selected = own.hashes?.get(file);

    if (holds(common.closure, file, selected)) {
      continue;
    }

    const theirs = common.closure.files.has(file) ? common.closure.hashes?.get(file) : undefined;
    const selection = (hash: string): Closure => ({ files: new Set([file]), unknown: false, hashes: new Map([[file, hash]]) });
    const hash = (selected !== undefined && theirs !== undefined ? graph.merge([selection(theirs), selection(selected)]).hashes?.get(file) : selected) ?? graph.hash(file);

    if (hash !== undefined) {
      added.set(graph.relative(file), hash);
    }
  }

  const inputs = added.size === 0 ? common.record : { ...common.record, ...Object.fromEntries(added) };
  const shared = common;
  let origins: Readonly<Record<string, string>> | undefined;

  return {
    inputs,
    paths: [...trace.paths],
    reasons: [...new Set(reasons)],

    // The origin of a path fetched on the server names the files that
    // fetch it, which takes a walk of what requested it: only on reading.
    get origins() {
      if (origins === undefined) {
        const found = new Map(shared.origins);
        for (const name of served.details.keys()) {
          found.set(name, 'route dependency');
        }

        const sources = [
          { origin: 'the test or a module it imports', closure: test.closure },
          ...served.closures.map(({ pathname, closure }) => {
            const fetchedBy = trace.fetchedBy.get(pathname);
            return { origin: fetchedBy === undefined ? `serves ${pathname}` : `serves ${pathname}, which ${fetchedBy()} requests on the server`, closure };
          }),
          ...shared.sources,
        ];

        for (const { origin, closure } of sources) {
          for (const file of closure.files) {
            const relative = graph.relative(file);

            if (Object.hasOwn(inputs, relative) && !found.has(relative)) {
              found.set(relative, origin);
            }
          }
        }

        origins = Object.fromEntries(found);
      }

      return origins;
    },
  };
}

/**
 * Reads the project at `root`, as `options` says, for result reuse, and
 * returns the digest of what a test's result depends on:
 * `testFile` (project-relative, one of `testFiles`) with what it imports,
 * the files that serve each of `paths` (URL pathnames the test requested)
 * in each app that serves it, with what they import, those apps' shared
 * inputs, and the inputs of every test. A path the framework serves itself
 * adds nothing. The digest is undefined for a path no app serves, a test
 * that requests and fetches no path but the framework's own, and a test
 * file that is gone. Its `explain` gives, for the same arguments, each
 * input with its hash and why it counts, worked out only when asked.
 * Every file is read and hashed here, so the digest is of the files as they
 * were when this was called, however long after it is asked for. Throws
 * for a project this cannot analyze: outside a git repository, or one
 * without an app.
 *
 * Every test file of the config should be in `testFiles`: a test file left
 * out counts as a file no route or test imports.
 */
export async function analyzeDependencies(root: string, framework: ResultCacheFramework, testFiles: readonly string[], options: AnalysisOptions): Promise<DependencyAnalysis> {
  const project = await readProject(root, framework, testFiles, options);

  // Many tests request the same paths, and each test is asked for once per
  // run: a set of paths is served once per analysis.
  const routeDigests = new Map<string, RoutesDigest | undefined>();

  // A script only the routes reach is a page when the module graph reads
  // its structure, and a JSON file of `contents` always is. One the
  // closures read whole counts by all of its statements, and any other by the
  // statements each of its demands needs, which give the hash the closures
  // merged give it. Each lookup reads a page in its own variant, so its
  // digest does not depend on any other lookup. A script it cannot read as
  // one, such as for an export no statement declares, is an exception.
  const { JSON_STRUCTURE, demandIndices, demandsRead, pageStructure, recipeDigest } = await import('./page-inputs.ts');
  const structures = new Map<string, ReturnType<typeof pageStructure>>();
  const reads = new Map<string, ReturnType<typeof demandsRead>>();
  const relative = (file: string) => path.relative(project.top, file).split(path.sep).join('/');

  const jsonPage = (file: string): RecipePage | undefined => {
    const hash = project.graph.hash(file);
    return hash === undefined ? undefined : { file: relative(file), structure: JSON_STRUCTURE, hash, whole: true, demands: [] };
  };

  const structureOf = (file: string) => {
    if (!structures.has(file)) {
      structures.set(file, pageStructure(project.graph.scriptOf(file)));
    }

    return structures.get(file);
  };

  const wholePage = (file: string): RecipePage | undefined => {
    const structure = structureOf(file);
    return structure === undefined ? undefined : { file: relative(file), structure: structure.structure, hash: structure.hash, whole: true, demands: [] };
  };

  const visited = new Set<string>();

  const pageOf: PageOf = (file, closures, hash) => {
    visited.add(file);

    if (project.contents.has(file)) {
      return jsonPage(file);
    }

    if (!project.routeOnly.has(file)) {
      return undefined;
    }

    if (file.endsWith('.css')) {
      return hash === undefined ? 'exception' : { file: relative(file), structure: project.graph.styleStructure(file), hash, whole: true, demands: [] };
    }

    const structure = structureOf(file);
    const module = structure === undefined ? undefined : project.graph.scriptOf(file).module;

    if (structure === undefined || module === undefined) {
      return undefined;
    }

    // A closure that reads the file whole counts its content, but one that
    // reads some of its exports passes on what those read of its imports,
    // so a whole variant keeps those demands too, for an edit to check.
    const demands = closures.flatMap((closure) => (closure.files.has(file) ? [closure.demands?.get(file)] : []));
    const partial = demands.filter((demand) => demand !== undefined);

    if (hash === undefined && partial.length === 0) {
      return wholePage(file) ?? 'exception';
    }

    const indices = hash === undefined || partial.length === demands.length ? demandIndices(structure.exports, partial) : undefined;
    const key = `${file}\0${JSON.stringify(indices)}`;

    if (indices !== undefined && !reads.has(key)) {
      reads.set(key, demandsRead(module, structure, indices));
    }

    const read = reads.get(key);
    if (hash === undefined) {
      return indices === undefined || read === undefined ? 'exception' : { file: relative(file), structure: read.structure, hash: structure.hash, whole: true, demands: indices };
    }

    return indices === undefined || read?.hash !== hash ? 'exception' : { file: relative(file), structure: read.structure, hash, whole: false, demands: indices };
  };

  // Tests that share apps and a fallback share most of their inputs, such
  // as every file of the repository: those are listed once per analysis.
  const commons = new Map<string, CommonInputs>();

  // A test file the analysis did not read, or one gone since, has no fingerprint.
  const testOf = (testFile: string): Reached | undefined => {
    const test = project.tests.get(testFile);
    return test === undefined || project.graph.hash(path.join(project.root, testFile)) === undefined ? undefined : test;
  };

  // The fingerprint of a lookup with its recipe, when it has one: then
  // the fingerprint is the one `recipeDigest` gives from the recipe.
  const lookup = (testFile: string, paths: readonly string[]): { readonly digest: string; readonly recipe: DependencyRecipe | undefined } | undefined => {
    const test = testOf(testFile);

    if (test === undefined) {
      return undefined;
    }

    const browser = [...new Set(paths)].toSorted(compareCodePoints);
    const key = JSON.stringify([browser, test.requests]);

    if (!routeDigests.has(key)) {
      routeDigests.set(key, routesDigest(project, browser, test, pageOf));
    }

    const routes = routeDigests.get(key);

    if (routes === undefined) {
      return undefined;
    }

    const fallback = test.closure.unknown || project.config.closure.unknown ? [`repository\0${project.repository.digest}`] : routes.unknown ? [`application\0${project.application.digest}`] : [];

    // The JSON files the global, app, config and test digests leave out,
    // and a test file only its own closure holds, join the pages, or the
    // base as lines when the lookup has no recipe.
    const contents = [...new Set([...routes.contents, ...test.contents, ...project.config.contents])];
    const pages = routes.pages === undefined || fallback.length > 0 ? undefined : new Map(routes.pages.map((page) => [page.file, page]));
    const lines = pages === undefined ? inputLines(project.graph, contents) : [];

    for (const file of pages === undefined ? [] : contents) {
      const page = project.contents.has(file) ? jsonPage(file) : wholePage(file);

      if (page === undefined) {
        lines.push(...inputLines(project.graph, [file]));
      } else if (!pages?.has(page.file)) {
        pages?.set(page.file, page);
      }
    }

    const sorted = pages === undefined ? undefined : [...pages.values()].toSorted((a, b) => compareCodePoints(a.file, b.file));

    // The base names each page, so a page that moves to another route with
    // the same content, which the route's params can tell apart, changes it.
    const base = digest([`routes\0${routes.digest}`, `test\0${test.digest}`, `config\0${project.config.digest}`, ...fallback, ...lines, ...(sorted ?? []).map(({ file }) => `page\0${file}`)]);

    if (sorted === undefined) {
      return { digest: base, recipe: undefined };
    }

    // A page whose content the module graph read since for more than its
    // hash, such as a JSON file a tsconfig extends, leaves the recipe out,
    // and the digest as it is.
    const decided = sorted.some(({ file }) => project.graph.decides(path.join(project.top, file)));
    return { digest: recipeDigest(base, sorted.map(({ hash }) => hash)), recipe: decided ? undefined : { base, pages: sorted, exceptions: routes.exceptions } };
  };

  const fingerprint = (testFile: string, paths: readonly string[]): string | undefined => lookup(testFile, paths)?.digest;

  const explain = (testFile: string, paths: readonly string[]): DependencyExplanation | undefined => {
    const test = testOf(testFile);

    if (test === undefined) {
      return undefined;
    }

    const trace: Trace = { paths: new Set(), reasons: [], fetchedBy: new Map() };
    const served = serve(project, [...new Set(paths)].toSorted(compareCodePoints), test, trace);

    return served === undefined ? undefined : explanation(project, test, served, trace, commons);
  };

  return Object.assign(fingerprint, {
    explain,
    recipe: (testFile: string, paths: readonly string[]) => lookup(testFile, paths)?.recipe,
    unvisited: () => {
      const unvisited = [...project.routeOnly].filter((file) => !visited.has(file) && ROUTE_SCRIPT.test(file));
      return unvisited.length > MAX_UNVISITED ? [] : unvisited.map(relative).toSorted(compareCodePoints);
    },
    guard: () => project.guard.result(options.redact),
    save: async () => {
      await project.cache?.save();
    },
  });
}
