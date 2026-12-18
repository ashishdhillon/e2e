/**
 * Which jobs of `.github/workflows/spec.yml` a pull request runs, from the
 * files it changes (`spec.ts` reads them and writes the plan).
 *
 * A changed file in a workspace package changes that package and every
 * package that needs it at run time (`dependencies`, `peerDependencies`,
 * `optionalDependencies`), and reaches the tests of each package that only
 * builds or tests against one of those (`devDependencies`, or a test that
 * reads its source by path). A file outside the packages reaches what a rule
 * below names. A file no rule names runs every job: a plan may run a test it
 * did not need, never skip one it did.
 */

/** A package of the pnpm workspace, as `workspace.ts` reads it. */
export interface WorkspacePackage {
  readonly name: string;
  /** Repository-relative, with forward slashes. */
  readonly dir: string;
  /** Workspace packages its published code loads, so a change to one changes this one for its dependents. */
  readonly runtime: readonly string[];
  /** Workspace packages only its own build and tests use. */
  readonly dev: readonly string[];
}

type Job = 'crates' | 'native' | 'native-windows' | 'install';

export interface Plan {
  /** The legs of the `test` matrix. */
  readonly suites: readonly string[];
  /** The packages the `packages` leg tests, or `all` for `pnpm run test:packages`. */
  readonly packages: readonly string[] | 'all';
  readonly testbed: boolean;
  readonly bun: boolean;
  readonly install: boolean;
  readonly crates: boolean;
  readonly native: boolean;
  readonly nativeWindows: boolean;
  readonly electron: boolean;
  /** Why every job runs, when one rule decided it for the whole plan. */
  readonly full?: string;
  /** The workspace packages whose own tests the change reaches. */
  readonly affected: readonly string[];
}

const RUNNER_SHARDS = 4;

const RUNNER_SUITES = Array.from({ length: RUNNER_SHARDS }, (_, index) => `runner ${index + 1}/${RUNNER_SHARDS}`);

/**
 * e2e's unit tests alone, with no browser. Never planned beside the shards,
 * which run them too, so a plan that runs every job leaves it out.
 */
export const RUNNER_UNIT = 'runner unit';

export const SUITES: readonly string[] = [...RUNNER_SUITES, 'web', 'desktop and mobile', 'packages'];

/** The packages `pnpm run test:packages` leaves to legs of their own (the root package.json). */
export const OWN_LEGS: readonly string[] = ['e2e', '@e2e-dev/web', '@e2e-dev/desktop', '@e2e-dev/mobile'];

/** The packages `scripts/install-smoke.ts` packs and installs. */
export const INSTALL_SMOKE: readonly string[] = [
  '@e2e-dev/core',
  '@e2e-dev/dom',
  'e2e',
  '@e2e-dev/web',
  '@e2e-dev/mobile',
  '@e2e-dev/desktop',
  '@e2e-dev/desktop-darwin-arm64',
  '@e2e-dev/desktop-darwin-x64',
  '@e2e-dev/desktop-win32-x64',
];

/** Packages of the `packages` leg whose tests launch Chromium; the others fake every browser they lease. */
const BROWSER_TESTS: readonly string[] = ['@e2e-dev/acp', '@e2e-dev/decision'];

/** Whether the `packages` leg, testing `packages`, needs a browser installed. */
export function packagesNeedBrowser(packages: Plan['packages']): boolean {
  return packages === 'all' || packages.some((name) => BROWSER_TESTS.includes(name));
}

/** Workspace packages whose tests import another package's files by path, which no manifest declares. */
const SOURCE_READS: Readonly<Record<string, readonly string[]>> = {
  // The integration test cli-init.test.ts links the mobile engine into a scratch project and loads it.
  e2e: ['@e2e-dev/mobile'],
  // The CLI tests link the web engine into a scratch project and run it.
  '@e2e-dev/acp': ['@e2e-dev/web'],
  // The intakes import the engines' page code and the web engine's crosscheck fixtures.
  '@e2e-dev/dom-conformance': ['@e2e-dev/web', '@e2e-dev/electron'],
};

/**
 * Workspace packages only e2e's unit tests read by path, so a change to one
 * runs the `runner unit` leg: package-imports.test.ts reads github's, acp's,
 * limrun's, and argent's sources (and mobile's, which SOURCE_READS already names), and
 * init-gateways.test.ts acp's.
 */
const RUNNER_UNIT_READS: readonly string[] = ['@e2e-dev/github', '@e2e-dev/acp', '@e2e-dev/limrun', '@e2e-dev/argent-cloud'];

interface Rule {
  readonly paths: readonly string[];
  /** Runs every job. */
  readonly full?: true;
  /**
   * Packages whose tests read these files. Their dependents are not reached:
   * even a file the package ships (e2e bundles the docs, skills, and README)
   * changes nothing a dependent's tests run.
   */
  readonly tests?: readonly string[];
  /** Only e2e's unit tests read these files, so the `runner unit` leg runs instead of e2e's whole suite. */
  readonly runnerUnit?: true;
  readonly jobs?: readonly Job[];
  /** Also changes the workspace package that holds the file. */
  readonly owner?: true;
}

/** The first rule whose paths match a file decides it. */
const RULES: readonly Rule[] = [
  // What every job runs on: the workflow, its actions, the driver pin the
  // install step reads, the stamp every package build writes, and this plan.
  {
    paths: ['.github/workflows/spec.yml', '.github/actions/**', '.github/scripts/agent-device.cjs', 'scripts/stamp-dist.ts', 'scripts/compact-in-page.ts', 'scripts/ci-plan/**'],
    full: true,
  },
  { paths: ['crates/**', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'rustfmt.toml'], jobs: ['crates', 'native', 'native-windows'] },
  { paths: ['scripts/native/**'], jobs: ['native', 'native-windows'] },
  { paths: ['scripts/install-smoke.ts', 'scripts/public-packages.ts'], jobs: ['install'] },
  // The `check` job runs every script and its tests.
  { paths: ['scripts/**'] },
  // e2e builds the e2e skill and the README into its package, and the
  // integration tests read them through the built CLI (cli-guide, cli-init,
  // mcp-server).
  { paths: ['skills/e2e/**', 'README.md'], tests: ['e2e'] },
  // core's provider-key-variables.test.ts reads the provider snippet.
  { paths: ['docs/snippets/**'], tests: ['@e2e-dev/core'], runnerUnit: true },
  // mobile's provider-example.test.ts loads the device cloud example.
  { paths: ['docs/examples/**'], tests: ['@e2e-dev/mobile'], runnerUnit: true },
  // e2e builds the English docs into its package, but only its unit tests
  // read them, every page and skill (init-ci, skill.test.ts) and the example
  // apps (init-examples.test.ts).
  { paths: ['docs/**', 'skills/**', 'examples/**'], runnerUnit: true },
  // The unit test runtime.test.ts reads every package's engines field.
  { paths: ['packages/*/package.json'], owner: true, runnerUnit: true },
  { paths: ['packages/**', 'apps/**'], owner: true },
  // Read by `check` alone, by people, or by other workflows.
  {
    paths: [
      '.dev/**',
      '.agents/**',
      '.claude/**',
      '.claude-plugin/**',
      '.cursor-plugin/**',
      'plugins/**',
      '.changeset/**',
      '.github/ISSUE_TEMPLATE/**',
      '.github/assets/**',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/CODEOWNERS',
      '.github/team.txt',
      '.github/filters.yml',
      '.github/actionlint.yaml',
      '.github/dependabot.yml',
      '.github/scripts/**',
      '.github/workflows/**',
      'AGENTS.md',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'CODE_OF_CONDUCT.md',
      'SECURITY.md',
      'LICENSE*',
      'NOTICE',
      '.oxlintrc.json',
      '.fallowrc.json',
      '.coderabbit.yaml',
      'cubic.yaml',
      'glama.json',
      'context7.json',
      'skills-lock.json',
      'skills.sh.json',
    ],
  },
];

/** `*` matches within one directory and `**` across them, dotfiles included. */
function globPattern(glob: string): RegExp {
  const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${glob.split('**').map((part) => part.split('*').map(escape).join('[^/]*')).join('.*')}$`, 'u');
}

const PATTERNS = new Map(RULES.flatMap((rule) => rule.paths.map((glob) => [glob, globPattern(glob)] as const)));

/** The rule that decides `file`, if any. */
export function ruleFor(file: string): Rule | undefined {
  return RULES.find((rule) => rule.paths.some((glob) => PATTERNS.get(glob)!.test(file)));
}

const ALL_JOBS = { testbed: true, bun: true, install: true, crates: true, native: true, nativeWindows: true, electron: true } as const;

function fullPlan(why: string, workspace: readonly WorkspacePackage[]): Plan {
  return { suites: SUITES, packages: 'all', ...ALL_JOBS, full: why, affected: workspace.map((pkg) => pkg.name).toSorted() };
}

/** The workspace package holding `file`: the one with the longest directory that contains it. */
function ownerOf(file: string, workspace: readonly WorkspacePackage[]): WorkspacePackage | undefined {
  let owner: WorkspacePackage | undefined;
  for (const pkg of workspace) {
    if (file.startsWith(`${pkg.dir}/`) && (owner === undefined || pkg.dir.length > owner.dir.length)) owner = pkg;
  }
  return owner;
}

/** `changed` and every package that loads one of them at run time, however indirectly. */
function runtimeClosure(changed: ReadonlySet<string>, workspace: readonly WorkspacePackage[]): Set<string> {
  const closure = new Set(changed);
  for (let grew = true; grew; ) {
    grew = false;
    for (const pkg of workspace) {
      if (!closure.has(pkg.name) && pkg.runtime.some((name) => closure.has(name))) {
        closure.add(pkg.name);
        grew = true;
      }
    }
  }
  return closure;
}

/** `name` and the workspace packages it loads at run time, not through `skip`. */
function runtimeInputs(name: string, workspace: readonly WorkspacePackage[], skip: string): Set<string> {
  const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
  const inputs = new Set<string>();
  const visit = (current: string): void => {
    if (current === skip || inputs.has(current)) return;
    inputs.add(current);
    for (const next of byName.get(current)?.runtime ?? []) visit(next);
  };
  visit(name);
  return inputs;
}

/** The plan for a pull request changing `files`, repository-relative paths with forward slashes. */
export function planPullRequest(files: readonly string[], workspace: readonly WorkspacePackage[]): Plan {
  const names = new Set(workspace.map((pkg) => pkg.name));
  for (const name of [...OWN_LEGS, ...INSTALL_SMOKE, ...Object.keys(SOURCE_READS), ...Object.values(SOURCE_READS).flat(), ...RUNNER_UNIT_READS, ...BROWSER_TESTS, ...RULES.flatMap((rule) => rule.tests ?? [])]) {
    if (!names.has(name)) throw new Error(`scripts/ci-plan/plan.ts names ${name}, which is no workspace package`);
  }

  const changed = new Set<string>();
  const testsOnly = new Set<string>();
  const jobs = new Set<Job>();
  let runnerUnit = false;
  for (const file of files) {
    const rule = ruleFor(file);
    if (rule === undefined) return fullPlan(`${file} is in no area the plan knows`, workspace);
    if (rule.full) return fullPlan(`${file} changes what every job runs on`, workspace);
    if (rule.owner) {
      const owner = ownerOf(file, workspace);
      if (owner === undefined) return fullPlan(`${file} is in no workspace package`, workspace);
      changed.add(owner.name);
    }
    for (const name of rule.tests ?? []) testsOnly.add(name);
    if (rule.runnerUnit) runnerUnit = true;
    for (const job of rule.jobs ?? []) jobs.add(job);
  }

  const reached = runtimeClosure(changed, workspace);
  const affected = new Set([...reached, ...testsOnly]);
  for (const pkg of workspace) {
    if ([...pkg.dev, ...(SOURCE_READS[pkg.name] ?? [])].some((name) => reached.has(name))) affected.add(pkg.name);
  }

  const runner = affected.has('e2e');
  if (RUNNER_UNIT_READS.some((name) => reached.has(name))) runnerUnit = true;
  if (runnerUnit) affected.add('e2e');

  const legPackages = workspace.filter((pkg) => /^packages\/[^/]+$/u.test(pkg.dir) && !OWN_LEGS.includes(pkg.name)).map((pkg) => pkg.name);
  const tested = legPackages.filter((name) => affected.has(name)).toSorted();
  const packages = tested.length === legPackages.length ? 'all' : tested;

  const suites = SUITES.filter((suite) => {
    if (suite.startsWith('runner ')) return runner;
    if (suite === 'web') return affected.has('@e2e-dev/web') || affected.has('@e2e-dev/dom-conformance');
    if (suite === 'desktop and mobile') return affected.has('@e2e-dev/desktop') || affected.has('@e2e-dev/mobile');
    return tested.length > 0;
  });
  if (runnerUnit && !runner) suites.unshift(RUNNER_UNIT);

  // The native jobs build core alone and load the addon through desktop's
  // driver, which reaches core and the platform packages but never the runner.
  const nativeInputs = runtimeInputs('@e2e-dev/desktop', workspace, 'e2e');
  const native = jobs.has('native') || [...changed].some((name) => nativeInputs.has(name));

  return {
    suites,
    packages,
    testbed: affected.has('@e2e-dev/testbed'),
    bun: reached.has('e2e'),
    install: jobs.has('install') || INSTALL_SMOKE.some((name) => reached.has(name)),
    crates: jobs.has('crates'),
    native,
    // The Windows job also drives the desktop testbed through the built CLI.
    nativeWindows: native || jobs.has('native-windows') || affected.has('@e2e-dev/desktop-testbed'),
    electron: affected.has('@e2e-dev/electron') || affected.has('@e2e-dev/electron-testbed'),
    affected: [...affected].toSorted(),
  };
}

/** Every job, for a push to main, a compatibility run, or a pull request whose files are unknown; `why` says which. */
export function planEverything(why: string, workspace: readonly WorkspacePackage[]): Plan {
  return fullPlan(why, workspace);
}
