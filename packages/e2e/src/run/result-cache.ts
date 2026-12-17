/**
 * `resultCache`: a run reuses a test's passing result instead of running it
 * while nothing the test depends on has changed. A test that passed is kept
 * in `<output>/result-cache.json` (`result-cache-1`) with the app paths it
 * visited and a fingerprint of everything those paths and the test depend
 * on, as the framework's dependency analysis reads it, with the project
 * files the test worker and the app command used at runtime
 * (`runtime-reads.ts`). The next run with the cache fingerprints the same
 * paths and files against the files as they are now, and reports a test
 * whose fingerprint is the same as passed from the cache. The trace cache and `--since-last-run` keep records of their own.
 * Advisory like the timings history: a file that is not a record is no
 * record, and every test runs.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import type { CacheStore } from '@e2e-dev/core/lib/cache/store';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { resultId, sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import { isOwnStep, type StepRecord } from '@e2e-dev/core/lib/run/steps';
import type { Collection } from '../collect/collect.ts';
import { consumedSessions, type Selection, type TestTargetPair } from '../collect/select.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { reportedStep, type Report1Document } from '../report/build.ts';
import { runnerInfo } from '../report/run-context.ts';
import { writeTextReport } from '../report/write.ts';
import { changedSince as changedSinceOpen, listedUntouched, untouched, type AnalysisAnswer, type AnalysisMessage, type AnalysisQuestion, type AnalysisWorkerData } from './analysis-worker.ts';
import { analyzeDependencies, checkoutRoot, listRepository, type DependencyAnalysis, type DependencyExplanation, type DependencyRecipe, type ResultCacheFramework } from './dependencies/index.ts';
import type { GuardEntries } from './dependencies/guard.ts';
import { checkpointOf, pathToken, takeSnapshot, verifiedCheckpoint, type Checkpoint } from './dependencies/snapshot.ts';
import { outputLayout } from './output.ts';
import { pairRecording } from './recording-modes.ts';
import type { AttemptRecord, ResultRecord } from './records.ts';
import { owedIds, type RunOwes } from './since-last-run.ts';
import { RUNTIME_READS_SENTINEL, type RuntimeReadKind } from './runtime-reads.ts';
import { pairResult } from './units.ts';

/** The `schemaVersion` of a `result-cache.json`; the shape is `schema/result-cache-v1.schema.json`. */
const SCHEMA_VERSION = 'result-cache-1';

/** Past this a file is not ours to read. */
const MAX_RECORD_BYTES = 64 * 1024 * 1024;

/**
 * Steps whose outcome the visited paths cannot account for: a screenshot
 * assertion compares against a stored file no dependency analysis reads,
 * and a `request.*` call reaches a route from outside the browser.
 */
const UNTRACKED_STEP = /toHaveScreenshot$|^request\./u;

/**
 * Next.js's hot reload endpoint and the updates it sends after an edit: a
 * page of the app requests them, at a time a test does not decide, so the
 * paths a pass visited would differ from run to run. Each is Next.js's own,
 * which resolves to no file and enters no app the page did not enter.
 */
const HOT_RELOAD_PATH = /^\/_next\/(?:webpack-hmr|hmr)$|^\/_next\/static\/.+\.hot-update\.(?:js|json)$/u;

/** Hex characters of an `inputToken`: two files never share one in practice, and a large record stays small. */
const INPUT_TOKEN_LENGTH = 24;

/**
 * What the input lists may add to a record, at most: past it, or past what
 * the results leave of `MAX_RECORD_BYTES`, an entry keeps no list, so the
 * lists never make a record too large for the next run to read.
 */
const MAX_INPUT_BYTES = 16 * 1024 * 1024;

/**
 * What one token, one index, and one entry's set id take in the record as
 * `writeRecord` writes it, at most: the token or an index of up to eight
 * digits with its quotes and comma, and the id with its member name, once
 * in the entry and once more in `sets`.
 */
const TOKEN_BYTES = INPUT_TOKEN_LENGTH + 3;
const INDEX_BYTES = 9;
const SET_ID_BYTES = INPUT_TOKEN_LENGTH + 12;

/** Why a pass is not kept when a file it used at runtime cannot be fingerprinted as the run found it. */
const CHANGED_RUNTIME = 'a file it used at runtime changed during the run, is outside the project, or could not be read';

/** How many files one entry may have used at runtime: past it, the pass is not kept. */
const MAX_RUNTIME_INPUTS = 10_000;

/** Past this a file used at runtime is not hashed, and a pass that used it is not kept or reused. */
const MAX_RUNTIME_FILE_BYTES = 64 * 1024 * 1024;

/**
 * A project-relative path as `runtime-reads.ts` notes it: the project root
 * as `.`, or `/`-separated names, none of them empty, `.`, or `..`, and no
 * Windows drive. Installs, the repository, and build output are no input.
 */
const RUNTIME_PATH = /^(?:\.|(?![a-zA-Z]:)(?!\.\.?(?:\/|$))[^/\\\0]+(?:\/(?!\.\.?(?:\/|$))[^/\\\0]+)*)$/u;
const RUNTIME_NOISE = /(?:^|\/)(?:node_modules|\.git|\.next)(?:\/|$)/u;

/** The uses of a path an entry keeps: a write makes the path an output, never an input. */
const RUNTIME_INPUT_KINDS: ReadonlySet<string> = new Set(['read', 'list', 'tree', 'stat', 'probe', 'module']);

/** How many files a checkpoint may say the analysis read: past it, the record keeps no checkpoint. */
const MAX_CHECKPOINT_FILES = 200_000;

/** How many paths a tree a process listed whole may hold: past it, a pass that listed it is not kept or reused. */
const MAX_TREE_ENTRIES = 100_000;

/** How many changed files one explanation names before it counts the rest. */
const MAX_NAMED_FILES = 5;

/** How many of the analysis's reasons one explanation gives before it counts the rest, and how many characters of each. */
const MAX_REASONS = 3;
const MAX_REASON_CHARACTERS = 240;

/** What each part of the cache key is, as an explanation names a part that changed. */
const KEY_PARTS: Readonly<Record<string, string>> = {
  framework: '--result-cache mode',
  visitedPaths: 'path collection',
  runtimeInputs: 'runtime file collection',
  runner: 'e2e version',
  configDigest: 'resolved config',
  configFile: 'config path',
  configText: 'config file',
  targets: 'targets',
  timeout: 'timeout',
  actionTimeout: 'action timeout',
  assertionTimeout: 'assertion timeout',
  ignoreSnapshots: '--ignore-snapshots',
  cacheMode: 'replay cache mode',
  headed: '--headed',
};

/** One passing result the cache keeps: the test, the app paths it visited, their fingerprint, and the attempts a reuse reports. */
interface CacheEntry {
  readonly testId: string;
  readonly paths: readonly string[];
  readonly fingerprint: string;
  readonly attempts: readonly AttemptRecord[];
  /** The analysis part of `fingerprint`, without the recordings, which tells a changed recording from a changed file; for `--explain` alone. */
  readonly analysis: string | undefined;
  /** One `inputToken` per input file behind `analysis`, which names the files that changed since; for `--explain` alone. */
  readonly inputs: readonly string[] | undefined;
  /** Each `<kind>:<path>` the test worker and the app used at runtime that the fingerprint covers, sorted. */
  readonly runtime: readonly string[];
}

/** One use of a project path an app command noted, at the time it was first noted. */
interface AppRead {
  readonly at: number;
  readonly kind: RuntimeReadKind;
  readonly file: string;
}

/** A `result-cache-1` document and its entries, each as the file holds it, not yet checked. */
interface StoredRecord {
  readonly document: Record<string, unknown>;
  readonly entries: ReadonlyMap<string, unknown>;
}

/** One entry of a `result-cache-1` document as its schema admits it, its attempts not yet checked against report-1's. */
interface CheckedEntry {
  readonly testId: string;
  readonly paths: string[];
  readonly fingerprint: string;
  readonly attempts: unknown[];
  readonly analysis?: string;
  readonly inputs?: string;
  readonly runtime?: number[];
}

/** A `result-cache-1` document as its schema admits it, its attempts not yet checked against report-1's. */
interface CheckedDocument {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly key: string;
  readonly keyParts?: { readonly [name: string]: string };
  readonly checkpoint?: Checkpoint;
  readonly inputs?: { readonly files: string[]; readonly sets: { readonly [id: string]: number[] } };
  readonly runtime?: string[];
  readonly entries: { readonly [resultId: string]: CheckedEntry };
}

/** The key of a run with the cache, and the digest of each part of it, which names the parts that differ from a record's. */
interface CacheKey {
  readonly key: string;
  readonly parts: Readonly<Record<string, string>>;
}

/** The record a run with the cache found: kept under its key, none yet, one it cannot read, or one kept under another key, with the parts that differ when the record names them. */
type RecordState =
  | { readonly status: 'kept' | 'missing' | 'unreadable' }
  | { readonly status: 'other-key'; readonly changed: readonly string[] | undefined };

/**
 * The input tokens one open cache has hashed: each by its path and hash,
 * each explanation's inputs in their order, and the id of each set of
 * tokens. The analysis gives many tests one inputs object, such as when
 * every file of a monorepo is an input, and the rest share most files, so
 * each is hashed once.
 */
interface TokenCache {
  readonly byInput: Map<string, string>;
  readonly byInputs: WeakMap<Readonly<Record<string, string>>, readonly string[]>;
  readonly setIds: WeakMap<readonly string[], string>;
}

/**
 * The dependency analysis as the cache asks it, on this thread or on a
 * worker's (`analysis-worker.ts`), settled once, since that reads every
 * path it read again.
 */
type Analysis = {
  readonly digest: (testFile: string, paths: readonly string[]) => Promise<string | undefined>;
  readonly explain: (testFile: string, paths: readonly string[]) => Promise<DependencyExplanation | undefined>;
  readonly recipe: (testFile: string, paths: readonly string[]) => Promise<DependencyRecipe | undefined>;
  /** What the analysis read, once every lookup is done, since a lookup can read more, with why it may have read a file other than as the run opened it. */
  readonly settle: () => Promise<{ readonly guard: GuardEntries | undefined; readonly unproven: string | undefined }>;
  /** The scripts only the routes reach that no lookup served, top-relative, once every lookup is done. */
  readonly unvisited: () => Promise<readonly string[]>;
  readonly save: () => Promise<void>;
};

/** The result cache as one run opened it: its key, the analysis of the files as the run found them, and what it may reuse. */
export interface ResultCache {
  readonly key: string;
  /** The digest of each part of `key`, kept in the record so a later run can name what changed. */
  readonly keyParts: Readonly<Record<string, string>>;
  /** What the run found at the record's path, for `--explain`. */
  readonly record: RecordState;
  /** The entries kept under `key`, each checked; none when the record was kept under another key, or holds an entry that does not check. */
  readonly entries: ReadonlyMap<string, CacheEntry>;
  /** The project's dependency analysis, as the files were when the run opened the cache. */
  readonly analyze: () => Promise<Analysis>;
  /** Whether the analysis runs on a worker while the tests run, as for a run whose every eligible test misses. */
  readonly background: boolean;
  /** Stops the worker of `background`, if it still runs. */
  readonly close: () => Promise<void>;
  /** Saves what the analysis parsed, when the run started one, without starting one. */
  readonly saveAnalysis: () => Promise<void>;
  /**
   * The checkpoint of an earlier run whose digests still hold for the files
   * as they are, which spares this run the analysis: as it was left, or with
   * the digests its recipes give after edits of its pages alone.
   */
  readonly previous: Checkpoint | undefined;
  /** `previous` as the earlier run left it, before the edits of its pages. */
  readonly earlier: Checkpoint | undefined;
  /** The hashes of each page `previous` holds an edit of, project-relative, as `earlier` held each variant and as it is now. */
  readonly edits: ReadonlyMap<string, readonly (readonly [string, string])[]>;
  /** Leaves the analysis until a pass needs it after the tests run, when `previous` holds; it then holds only for files as the run found them. */
  readonly defer: () => void;
  /** Whether the analysis started. */
  readonly started: () => boolean;
  /** The test file and paths of each digest the run asked for, by the hash of both, which the next checkpoint keeps. */
  readonly lookups: Map<string, { readonly testFile: string; readonly paths: readonly string[] }>;
  /** The checkpoint this run leaves: the digests of `lookups` from the analysis when it ran, else from `previous`; ask once every lookup is in. */
  readonly checkpoint: () => Promise<Checkpoint | undefined>;
  /**
   * Why the analysis cannot vouch for the files as the run opened them,
   * worked out with `checkpoint`, after its last lookup: what it read
   * changed since, or it failed. Undefined when it holds or never ran.
   */
  readonly unproven: () => Promise<string | undefined>;
  /** The entries of this run that the analysis vouches for, which `unproven` takes back. */
  readonly analyzed: WeakSet<CacheEntry>;
  /** The input tokens hashed so far, used only to keep and explain entries, never for a hit. */
  readonly tokens: TokenCache;
  /** The result ids of the selected pairs whose pass the cache may reuse and keep. */
  readonly eligible: ReadonlySet<string>;
  /**
   * The store the trace cache replays recordings from, whose entries a pass
   * with an agent step depends on. Undefined when the trace cache is off,
   * so such a run asks a model each time.
   */
  readonly recordings: CacheStore | undefined;
  /** The project root with symlinks resolved, which every file used at runtime must be inside. */
  readonly root: string;
  /** The output and trace cache directories, project-relative: what is used in them is no input. */
  readonly ignored: readonly string[];
  /** The test file of each test collection found, by its id. */
  readonly fileOf: ReadonlyMap<string, string>;
  /** The test files collection found, project-relative. */
  readonly testFiles: ReadonlySet<string>;
  /** When the cache opened, which a file used at runtime and changed since was changed during the run. */
  readonly openedAt: number;
  /**
   * What each `<kind>:<path>` used at runtime held, by the input: when the
   * run opened the cache for the entries it checks, so a file changed
   * during the run keeps its earlier content in the entry a pass leaves.
   */
  readonly runtimeStates: Map<string, Promise<string | undefined>>;
  /** The run's redaction of its static secrets, which no path an entry keeps may hold. */
  readonly redact: (text: string) => string;
}

/**
 * Reads the record and analyzes the project's dependencies, for the
 * selection's pairs. The record holds entries only under the key of the
 * same config file, settings, runner, and engines; under another it holds
 * none. Rejects when the analysis cannot read the project.
 */
export async function openResultCache(config: ResolvedRunConfig, framework: ResultCacheFramework, headed: boolean, collection: Collection, selection: Selection, redact: (text: string) => string): Promise<ResultCache> {
  const openedAt = Date.now();
  const ignored = [config.output, config.cache.dir];
  const recordings = config.cache.mode === 'off' ? undefined : (config.cache.store ?? (await replayStore(config.cache.dir)));
  const files = collection.files.map((file) => file.file);
  const root = realpathOfExisting(config.projectRoot);
  const graphFile = path.join(config.output, 'dependency-graph.json');
  const [key, read, top] = await Promise.all([
    cacheKey(config, framework, headed),
    readDocument(outputLayout(config.output).resultCache),
    checkoutRoot(root),
  ]);
  const listing = listRepository(top);
  const snapshotting = framework === 'nextjs' ? takeSnapshot(top, root, files, [...ignored, path.join(root, '.next')], listing, redact) : Promise.resolve(undefined);
  const checked = typeof read === 'string' ? Promise.resolve({ record: { status: read }, entries: new Map<string, CacheEntry>(), checkpoint: undefined }) : checkedRecord(read.document, key, recordings);

  // Without the graph file the next analysis starts over, as deleting it
  // promises. Edits of files the checkpoint's analysis read leave it only
  // when each is a page whose structure stayed, which loads what reads it.
  const [{ record, entries, checkpoint }, snapshot, filesOnDisk, verified] = await Promise.all([
    checked,
    snapshotting,
    listing,
    framework === 'nextjs' && existsSync(graphFile) ? checked.then(({ checkpoint: saved }) => verifiedCheckpoint(top, snapshotting, saved)) : undefined,
  ]);
  const previous = verified === undefined || verified.edited.size === 0 ? verified?.checkpoint : await (await import('./dependencies/page-inputs.ts')).editedCheckpoint(top, verified.checkpoint, verified.edited);
  const edits = new Map<string, readonly (readonly [string, string])[]>();

  for (const [token, { file }] of previous === undefined ? [] : (verified?.edited ?? [])) {
    const before = verified?.checkpoint.pages[token]?.variants ?? [];
    const after = previous?.pages[token]?.variants ?? [];
    const pairs = before.flatMap((variant, index): (readonly [string, string])[] => {
      const now = after[index];
      return now === undefined ? [] : [[variant.hash, now.hash]];
    });

    if (pairs.length > 0) {
      edits.set(path.relative(root, path.join(top, file)).split(path.sep).join('/'), pairs);
    }
  }

  const lookups: ResultCache['lookups'] = new Map();
  const options = { ignored, configFile: config.configPath, graphFile, listing: filesOnDisk, guard: snapshot !== undefined };
  const eligible = new Set(selection.pairs.filter((pair) => ineligibility(pair) === undefined).map((pair) => resultId(pair.test.id, pair.target.name, pair.agent)));
  let analysis: Promise<Analysis> | undefined;
  let deferred = false;
  let close = async (): Promise<void> => {};

  // An analysis left until after the tests ran reads the files as the run
  // leaves them, which a test or the app may have changed. It holds only
  // when Git finds the checkout as the run opened it, before the analysis
  // and once every lookup is read, and the analysis read the same outside
  // Git's view as the checkpoint, whose guard held when the run opened.
  // That a change made and undone meanwhile cannot pass, `settle` checks.
  const unchanged = async (): Promise<void> => {
    const now = await takeSnapshot(top, root, files, [...ignored, path.join(root, '.next')], listRepository(top), redact);

    if (snapshot === undefined || previous === undefined || now?.key !== snapshot.key || now.head !== snapshot.head || JSON.stringify([...now.dirty]) !== JSON.stringify([...snapshot.dirty])) {
      throw new Error('files changed while the tests ran');
    }
  };

  const excluded = [...ignored, path.join(root, '.next')].map((directory) => path.relative(top, realpathOfExisting(directory)).split(path.sep).join('/')).filter((directory) => directory !== '' && !directory.startsWith('..'));
  const deleted = [...(snapshot?.dirty ?? [])].filter(([, state]) => state === 'none').map(([file]) => file);
  let eager = false;
  let saving: Promise<void> | undefined;

  // An analysis taken after the tests proves it read the files as the run
  // opened them, or keeps nothing. One taken before them, as the run
  // opened, keeps its passes, which an analysis that cannot be checked
  // keeps too, but leaves a checkpoint only when what it read and what Git
  // listed are as they were then, as a file changed and changed back while
  // it read would otherwise bind its digests to the snapshot.
  const analyze = () => {
    const start = (prove: (guard: GuardEntries | undefined) => string | undefined) => analyzeDependencies(config.projectRoot, framework, files, { ...options, redact }).then((analyzed) => local(analyzed, prove));

    if (analysis === undefined && !deferred) {
      eager = true;
    }

    analysis ??= deferred
      ? unchanged().then(() => start((guard) => untouched(top, guard, openedAt)))
      : start((guard) => (guard === undefined ? undefined : (untouched(top, guard, openedAt) ?? listedUntouched(top, filesOnDisk, excluded, new Set(deleted), openedAt))));
    return analysis;
  };

  // With no pass to reuse, the tests start at once, and the analysis runs
  // on a worker meanwhile. It holds only when nothing it read changed since
  // the run opened, which it checks once done. A record without a
  // checkpoint is one whose run could not vouch for its analysis, which
  // then runs before the tests, so a project whose analysis cannot be
  // checked keeps its passes from the next run on.
  const background = snapshot !== undefined && previous === undefined && (record.status !== 'kept' || checkpoint !== undefined) && eligible.size > 0 && ![...eligible].some((id) => entries.has(id));

  if (background) {
    // The config's static values redact what the analysis keeps, as on this thread.
    const secrets = new Map([...config.allSecrets].filter(([, secret]) => typeof secret.value === 'string'));
    const worker = workerAnalysis({ resultCacheAnalysis: true, root: config.projectRoot, framework, testFiles: files, options, secrets: secrets.size === 0 ? undefined : secrets, top, openedAt, excluded, deleted });

    analysis = worker.analysis;
    close = worker.close;
  }

  // Once every lookup is in: the digests the next run reads, then what
  // the analysis read, which a lookup can add to, so it is checked last.
  let settled: Promise<{ readonly checkpoint: Checkpoint | undefined; readonly unproven: string | undefined }> | undefined;

  const settle = () => {
    settled ??= (async () => {
      const digests: Record<string, string> = {};

      if (analysis === undefined) {
        if (snapshot === undefined || previous === undefined || lookups.size === 0) {
          return { checkpoint: undefined, unproven: undefined };
        }

        const recipes: Record<string, Checkpoint['recipes'][string]> = {};
        const pages: Record<string, Checkpoint['pages'][string]> = {};

        // In one order, so a run that changed nothing leaves the checkpoint it found.
        for (const lookup of [...lookups.keys()].toSorted(compareCodePoints)) {
          const digest = previous.digests[lookup];
          const recipe = previous.recipes[lookup];

          if (digest !== undefined) {
            digests[lookup] = digest;
          }

          if (digest !== undefined && recipe !== undefined) {
            recipes[lookup] = recipe;

            for (const token of recipe.pages) {
              const page = previous.pages[token];

              if (page !== undefined) {
                pages[token] = page;
              }
            }
          }
        }

        return { checkpoint: checkpointOf(snapshot, { inputs: previous.inputs, guard: previous.guard, digests, recipes, pages, unvisited: previous.unvisited }), unproven: undefined };
      }

      try {
        const analyzed = await analysis;
        const found = new Map<string, DependencyRecipe>();

        for (const [lookup, { testFile, paths }] of [...lookups].toSorted(([a], [b]) => compareCodePoints(a, b))) {
          const [digest, recipe] = await Promise.all([analyzed.digest(testFile, paths), analyzed.recipe(testFile, paths)]);

          if (digest !== undefined) {
            digests[lookup] = digest;
          }

          if (digest !== undefined && recipe !== undefined) {
            found.set(lookup, recipe);
          }
        }

        const { guard, unproven } = await analyzed.settle();

        if (unproven !== undefined) {
          return { checkpoint: undefined, unproven: eager ? undefined : unproven };
        }

        if (deferred) {
          await unchanged();

          if (guard?.digest !== previous?.guard.digest || JSON.stringify(guard?.paths) !== JSON.stringify(previous?.guard.paths)) {
            throw new Error('files changed while the tests ran');
          }
        }

        if (snapshot === undefined || guard === undefined || guard.files.length > MAX_CHECKPOINT_FILES || lookups.size === 0) {
          return { checkpoint: undefined, unproven: undefined };
        }

        // A page Git does not list, or one that is a link, could change
        // without a change Git sees, so a recipe holds only pages it lists.
        const unserved = await analyzed.unvisited();

        if (background) {
          // The worker can write the graph while this thread builds the
          // checkpoint. saveAnalysis awaits the same write and reports errors.
          saving = analyzed.save();
          saving.catch(() => undefined);
        }

        const listed = new Map(guard.files.map((file) => [file, pathToken(file)]));
        const token = (file: string) => listed.get(file) ?? pathToken(file);
        const { checkpointRecipes } = await import('./dependencies/page-inputs.ts');
        const { recipes, pages } = checkpointRecipes([...found].filter(([, recipe]) => recipe.pages.every(({ file }) => listed.has(file))), token);

        const unvisited = Object.fromEntries(unserved.filter((file) => listed.has(file)).map((file) => [token(file), '']));

        return { checkpoint: checkpointOf(snapshot, { inputs: [...new Set(listed.values())].toSorted(compareCodePoints), guard: { paths: guard.paths, digest: guard.digest }, digests, recipes, pages, unvisited }), unproven: undefined };
      } catch (cause) {
        return { checkpoint: undefined, unproven: errorMessage(cause) };
      }
    })();

    return settled;
  };

  return {
    key: key.key,
    keyParts: key.parts,
    record,
    entries,
    analyze,
    background,
    close: () => close(),
    saveAnalysis: async () => {
      await (saving ?? analysis?.then(
        (analyzed) => analyzed.save(),
        () => undefined,
      ));
    },
    previous,
    earlier: verified?.checkpoint,
    edits,
    defer: () => {
      deferred = previous !== undefined && analysis === undefined;
    },
    started: () => analysis !== undefined,
    lookups,
    checkpoint: async () => (await settle()).checkpoint,
    unproven: async () => (await settle()).unproven,
    analyzed: new WeakSet(),
    tokens: { byInput: new Map(), byInputs: new WeakMap(), setIds: new WeakMap() },
    eligible,
    recordings,
    root,
    ignored: ignored.map((directory) => path.relative(config.projectRoot, directory).split(path.sep).join('/')),
    fileOf: new Map(collection.tests.map((test): [string, string] => [test.id, test.file])),
    testFiles: new Set(collection.files.map((file) => file.file)),
    openedAt,
    runtimeStates: new Map(),
    redact,
  };
}

/** `analyzed`, run on this thread, as the cache asks it, which `prove` settles. */
function local(analyzed: DependencyAnalysis, prove: (guard: GuardEntries | undefined) => string | undefined): Analysis {
  let settled: { readonly guard: GuardEntries | undefined; readonly unproven: string | undefined } | undefined;

  return {
    digest: async (testFile, paths) => analyzed(testFile, paths),
    explain: async (testFile, paths) => analyzed.explain(testFile, paths),
    recipe: async (testFile, paths) => analyzed.recipe(testFile, paths),
    unvisited: async () => analyzed.unvisited(),
    settle: async () => {
      if (settled === undefined) {
        const guard = analyzed.guard();
        settled = { guard, unproven: prove(guard) };
      }

      return settled;
    },
    save: () => analyzed.save(),
  };
}

/**
 * The analysis `analysis-worker.ts` runs on a worker thread, which rejects
 * when it fails. An exit or error of the worker rejects every question
 * still open, so nothing waits on a worker that is gone; `close` ends it.
 */
function workerAnalysis(data: AnalysisWorkerData): { readonly analysis: Promise<Analysis>; readonly close: () => Promise<void> } {
  const built = new URL('./analysis-worker.js', import.meta.url);
  const worker = new Worker(existsSync(built) ? built : new URL('./analysis-worker.ts', import.meta.url), { workerData: data });
  const pending = new Map<number, { readonly resolve: (answer: AnalysisAnswer) => void; readonly reject: (cause: Error) => void }>();
  const answers = new Map<string, Promise<AnalysisAnswer>>();
  let next = 0;
  let failure: Error | undefined;
  let settle: { readonly resolve: () => void; readonly reject: (cause: Error) => void } | undefined;
  let settled: Promise<{ readonly guard: GuardEntries | undefined; readonly unproven: string | undefined }> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });

  const fail = (cause: Error): void => {
    failure ??= cause;
    settle?.reject(failure);

    for (const { reject } of pending.values()) {
      reject(failure);
    }

    pending.clear();
  };

  worker.on('message', (message: AnalysisMessage) => {
    if (message.type === 'ready') {
      settle?.resolve();
    } else if (message.type === 'failed') {
      fail(new Error(message.message));
    } else {
      const question = pending.get(message.id);
      pending.delete(message.id);

      if (message.type === 'answer') {
        question?.resolve(message.answer);
      } else {
        question?.reject(new Error(message.message));
      }
    }
  });
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`the dependency analysis stopped (exit code ${code})`)));

  const ask = (question: AnalysisQuestion): Promise<AnalysisAnswer> =>
    failure === undefined
      ? new Promise((resolve, reject) => {
          const id = next++;
          pending.set(id, { resolve, reject });
          // A worker thread's `postMessage` takes no target origin, which the rule asks of a window's.
          // oxlint-disable-next-line unicorn/require-post-message-target-origin
          worker.postMessage({ id, question });
        })
      : Promise.reject(failure);

  // Each lookup is asked once, as `primeEntry` may ask it before the run
  // keeps the pass, and an explanation is one object, so the input tokens
  // of each are hashed once.
  const lookup = (method: 'digest' | 'explain' | 'recipe', testFile: string, paths: readonly string[]): Promise<AnalysisAnswer> => {
    const key = JSON.stringify([method, testFile, paths]);
    let answer = answers.get(key);

    if (answer === undefined) {
      answer = ask({ method, testFile, paths });
      answers.set(key, answer);
    }

    return answer;
  };

  const analysis = ready.then(
    (): Analysis => ({
      digest: async (testFile, paths) => {
        const answer = await lookup('digest', testFile, paths);
        return answer.method === 'digest' ? answer.value : undefined;
      },
      explain: async (testFile, paths) => {
        const answer = await lookup('explain', testFile, paths);
        return answer.method === 'explain' ? answer.value : undefined;
      },
      recipe: async (testFile, paths) => {
        const answer = await lookup('recipe', testFile, paths);
        return answer.method === 'recipe' ? answer.value : undefined;
      },
      unvisited: async () => {
        const answer = await ask({ method: 'unvisited' });
        return answer.method === 'unvisited' ? answer.value : [];
      },
      settle: () => {
        settled ??= ask({ method: 'settle' }).then((answer) => (answer.method === 'settle' ? answer.value : { guard: undefined, unproven: 'the dependency analysis did not settle' }));
        return settled;
      },
      save: async () => {
        await ask({ method: 'save' });
      },
    }),
  );

  // A run that stops before it keeps any pass never asks: its rejection is no error of the run.
  analysis.catch(() => undefined);

  return {
    analysis,
    close: async () => {
      await worker.terminate();
    },
  };
}

/** The trace cache's own file store over `directory`, read-only; loaded only by a run with the result cache. */
async function replayStore(directory: string): Promise<CacheStore> {
  const { FileCacheStore, MAX_CACHE_WIRE_BYTES } = await import('@e2e-dev/core/lib/cache/store');

  return new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
}

/**
 * The digest of everything outside the test's dependencies that decides
 * whether it passes: the config as its digest and its file's text read it,
 * the timeouts and screenshot and trace cache settings the run resolved,
 * a headed browser, the runner's version, how the visited paths were
 * collected (every request the browser made), and each target as the trace
 * cache tells targets apart: its engine, app, environment, and the
 * engine's replay profile, such as the browser an environment variable
 * picked. A profile an engine cannot give rejects, and nothing is reused.
 */
async function cacheKey(config: ResolvedRunConfig, framework: ResultCacheFramework, headed: boolean): Promise<CacheKey> {
  const configFile = config.configPath === undefined ? undefined : path.relative(config.projectRoot, config.configPath).split(path.sep).join('/');
  const configText = config.configPath === undefined ? undefined : sha256Hex(await readFile(config.configPath, 'utf8'));
  const parts = {
    framework,
    visitedPaths: 'requests',
    runtimeInputs: 'fs-modules-requests',
    runner: runnerInfo().version,
    configDigest: config.configDigest,
    configFile,
    configText,
    targets: config.targets.map((target) => replayIdentity(target)),
    timeout: config.timeout,
    actionTimeout: config.actionTimeout,
    assertionTimeout: config.assertionTimeout,
    ignoreSnapshots: config.ignoreSnapshots,
    cacheMode: config.cache.mode,
    headed,
  };

  return {
    key: sha256Hex(JSON.stringify(parts)),
    parts: Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, sha256Hex(JSON.stringify(value) ?? 'undefined')])),
  };
}

/**
 * Why the cache may not reuse or keep a pair's pass, or undefined when it
 * may: a test of its own (no serial group, no session a setup saves, not
 * expected to fail), run once, keeping no trace or video of a passing
 * attempt, which a reused result could not show. Its engine reports the
 * app's requests, which the visited paths are read from. The app is at an
 * `http(s)` URL the run starts with its command, or on this machine: an
 * app served from elsewhere, such as a staging server, runs code the
 * project's files may not match.
 */
function ineligibility(pair: TestTargetPair): string | undefined {
  const { base, command } = pair.target.app;

  if (pair.test.kind !== 'test') return 'setup';
  if (pair.disposition !== 'run') return 'not run';
  if (pair.repeat !== 0) return 'repeat';
  if (pair.test.serialId !== undefined) return 'serial group';
  if (consumedSessions(pair.options).length > 0) return 'uses a saved session';
  if (pair.options.expectedFailure !== undefined) return 'expected to fail';
  if (pairRecording(pair, 'trace').mode === 'on') return 'trace: on';
  if (pairRecording(pair, 'video').mode === 'on') return 'video: on';
  if (pair.target.engine.requests !== true) return 'engine reports no requests';
  if (base === undefined || !/^https?:/u.test(base.href)) return 'app has no http(s) URL';
  if (command === undefined && !isLoopbackHost(new URL(base.href).hostname)) return 'app is not local';

  return undefined;
}

/**
 * The selection's pairs whose kept pass still holds, each with the result
 * that reports it, by `resultId` with its repeat: the fingerprint of the
 * paths it visited is the one the record keeps. A kept result that holds a
 * value `redact` replaces now is not reused. With `explain`, says for each
 * test that runs why its pass is reused or not.
 */
export async function cachedResults(selection: Selection, cache: ResultCache, redact: (text: string) => string, explain?: (line: string) => void): Promise<ReadonlyMap<string, ResultRecord>> {
  const hits = new Map<string, ResultRecord>();
  const say = (pair: TestTargetPair, outcome: string): void => explain?.(`result cache: ${testName(pair)}: ${outcome}`);

  if (explain !== undefined) {
    const summary = recordSummary(cache.record);

    if (summary !== undefined) {
      explain(`result cache: ${summary}`);
    }
  }

  let total = 0;
  let eligible = 0;

  for (const pair of selection.pairs) {
    if (pair.test.kind !== 'test' || pair.disposition !== 'run') {
      continue;
    }

    total++;
    const id = resultId(pair.test.id, pair.target.name, pair.agent);
    const entry = cache.entries.get(id);

    if (!cache.eligible.has(id)) {
      say(pair, `not cacheable: ${ineligibility(pair) ?? 'not eligible'}`);
      continue;
    }

    eligible++;

    if (entry === undefined || entry.testId !== pair.test.id) {
      say(pair, `miss: ${cache.record.status === 'kept' ? 'no reusable pass' : recordMiss(cache.record)}`);
      continue;
    }

    const lookup = sha256Hex(JSON.stringify([pair.test.file, entry.paths]));
    const saved = cache.previous?.digests[lookup];
    const analysis = saved ?? (await (await cache.analyze()).digest(pair.test.file, entry.paths));

    if (analysis !== undefined) {
      cache.lookups.set(lookup, { testFile: pair.test.file, paths: entry.paths });
    }

    const combined = await withRuntime(cache, analysis, entry.runtime, undefined);
    const fingerprint = await fingerprintOf(cache, combined, entry.attempts);

    if (fingerprint !== entry.fingerprint) {
      if (explain !== undefined) {
        say(pair, `miss: ${await fingerprintMiss(cache, pair.test.file, entry, analysis, combined, fingerprint)}`);
      }

      continue;
    }

    const text = JSON.stringify(entry.attempts);

    if (redact(text) !== text || entry.runtime.some((input) => redact(input) !== input)) {
      say(pair, 'miss: saved result matches a redaction rule');
      continue;
    }

    if (explain !== undefined) {
      const explained = saved === undefined ? await (await cache.analyze()).explain(pair.test.file, entry.paths) : undefined;
      const paths = explained?.paths ?? entry.paths;
      const more = paths.length > MAX_REASONS ? ` and ${paths.length - MAX_REASONS} more` : '';
      say(pair, `hit: reused previous pass for ${paths.slice(0, MAX_REASONS).join(', ')}${more}${broadInputs(explained)}`);
    }

    hits.set(resultId(pair.test.id, pair.target.name, pair.agent, pair.repeat), pairResult(pair, { status: 'passed', selected: true, attempts: [...entry.attempts], cached: true }));
  }

  // A test about to run can visit new paths. Without a checkpoint, take
  // the analysis before any worker or managed process has a chance to
  // change files. With one, a pass that needs it after the run proves the
  // files did not change instead, so the tests start without waiting, as
  // they do while an analysis runs in the background. A run with no
  // eligible test to run keeps no pass, so it needs none.
  if (hits.size < eligible && cache.previous === undefined && !cache.background) {
    await cache.analyze();
  } else if (hits.size < eligible) {
    cache.defer();
  }

  explain?.(`result cache: reused ${hits.size} of ${total}, running ${total - hits.size}`);
  return hits;
}

/** A test as an explanation names it: its file, its title path, and its target and agent. */
function testName({ test, target, agent }: Pick<ResultRecord, 'test' | 'target' | 'agent'>): string {
  return `${test.file} > ${test.titlePath.join(' > ')} [${target.name}${agent === '' ? '' : `, ${agent}`}]`;
}

/** What the run found at the record's path, as one line for the whole run, or undefined for a record under the run's key. */
function recordSummary(record: RecordState): string | undefined {
  switch (record.status) {
    case 'kept':
      return undefined;
    case 'missing':
      return 'no record yet, running every test';
    case 'unreadable':
      return 'unreadable record, running every test';
    case 'other-key':
      return `${recordMiss(record)}, running every test`;
  }
}

/** Why a record not under the run's key reuses nothing, as one test's miss says it. */
function recordMiss(record: RecordState): string {
  switch (record.status) {
    case 'kept':
    case 'missing':
      return 'no record yet';
    case 'unreadable':
      return 'unreadable record';
    case 'other-key':
      return record.changed === undefined || record.changed.length === 0 ? 'changed settings' : `changed settings: ${record.changed.join(', ')}`;
  }
}

/**
 * Why a kept pass's fingerprint is not the one the files make now: the
 * analysis cannot vouch for its paths, a file it used at runtime cannot be
 * read, a recording its agent steps replay changed or is gone, or the files
 * it depends on changed, named by the pages edited since the checkpoint
 * that held its digest, else by their tokens against those the entry keeps.
 */
async function fingerprintMiss(cache: ResultCache, testFile: string, entry: CacheEntry, analysis: string | undefined, combined: string | undefined, fingerprint: string | undefined): Promise<string> {
  if (analysis === undefined) {
    return 'could not resolve its paths or test file';
  }

  if (combined === undefined) {
    return 'a file it used at runtime is outside the project or could not be read';
  }

  if (combined === entry.analysis) {
    return fingerprint === undefined ? 'agent recording missing' : 'agent recording changed';
  }

  const edited = await editedPages(cache, testFile, entry, analysis);

  if (edited !== undefined) {
    const more = edited.length > MAX_NAMED_FILES ? ` and ${edited.length - MAX_NAMED_FILES} more` : '';
    return `changed: ${edited.slice(0, MAX_NAMED_FILES).join(', ')}${more}`;
  }

  const explained = await (await cache.analyze()).explain(testFile, entry.paths);

  if (explained === undefined) {
    return 'dependencies changed';
  }

  const runtime = await runtimeTokens(cache, entry.runtime);
  const changed = changedFiles(cache.tokens, entry.inputs, explained, runtime);

  return `${changed}${broadInputs(explained)}`;
}

/**
 * The pages whose edits alone make a kept pass's `analysis` differ, sorted
 * and project-relative, from the recipe of the checkpoint `previous` was
 * worked out from, so a miss names them without the analysis. The entry
 * must hold that checkpoint's digest with its runtime as it is now, so
 * only the recipe's pages can differ. Each page whose hash changed is
 * named by the one edit with the same hashes before and now. Undefined
 * when any of that does not hold, so the analysis names the files.
 */
async function editedPages(cache: ResultCache, testFile: string, entry: CacheEntry, analysis: string): Promise<string[] | undefined> {
  const { earlier, previous, edits } = cache;
  const lookup = sha256Hex(JSON.stringify([testFile, entry.paths]));
  const digest = earlier?.digests[lookup];
  const recipe = earlier?.recipes[lookup];

  if (earlier === undefined || previous === undefined || digest === undefined || recipe === undefined || previous.digests[lookup] !== analysis) {
    return undefined;
  }

  if ((await withRuntime(cache, digest, entry.runtime, undefined)) !== entry.analysis) {
    return undefined;
  }

  const files: string[] = [];

  for (const [index, token] of recipe.pages.entries()) {
    const variant = recipe.variants[index] ?? -1;
    const before = earlier.pages[token]?.variants[variant]?.hash;
    const after = previous.pages[token]?.variants[variant]?.hash;

    if (before === undefined || after === undefined) {
      return undefined;
    }

    if (before === after) {
      continue;
    }

    const matches = [...edits].filter(([, pairs]) => pairs.some(([was, now]) => was === before && now === after));
    const [match] = matches;

    if (match === undefined || matches.length > 1) {
      return undefined;
    }

    files.push(match[0]);
  }

  return files.length === 0 ? undefined : files.toSorted(compareCodePoints);
}

/** Why this result also depends on routes or files outside its direct imports. */
function broadInputs(explained: DependencyExplanation | undefined): string {
  if (explained === undefined || explained.reasons.length === 0) {
    return '';
  }

  const reasons = explained.reasons.slice(0, MAX_REASONS).map((reason) => {
    const characters = [...reason];

    return characters.length > MAX_REASON_CHARACTERS ? `${characters.slice(0, MAX_REASON_CHARACTERS).join('')}…` : reason;
  });
  const more = explained.reasons.length > MAX_REASONS ? `; and ${explained.reasons.length - MAX_REASONS} more` : '';
  return `. Broad inputs: ${reasons.join('. ')}${more}`;
}

/** Tokenize the states already read for the fingerprint, keeping contents out of diagnostics. */
async function runtimeTokens(cache: ResultCache, runtime: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const states = await Promise.all(runtime.map((input) => cache.runtimeStates.get(input)));
  return new Map(runtime.map((input, index) => [input, inputToken(`runtime\0${input}`, states[index] ?? '')]));
}

/**
 * The inputs of `explained` whose token `before` does not hold, by name
 * and why each counts: the files and settings that changed or are new. A
 * file that is gone, or no longer imported, has no name the record keeps,
 * so only how many fewer inputs there are is said.
 */
function changedFiles(tokenCache: TokenCache, before: readonly string[] | undefined, explained: DependencyExplanation, runtime: ReadonlyMap<string, string>): string {
  if (before === undefined) {
    return 'dependencies changed (no earlier file list)';
  }

  const kept = new Set(before);
  const files = Object.keys(explained.inputs);
  const tokens = tokensOf(tokenCache, explained.inputs);
  const changed = files.filter((_, index) => !kept.has(tokens[index] ?? '')).toSorted(compareCodePoints);
  const runtimeFiles = new Map<string, string>();
  const staticChanges = new Set(changed);

  for (const [input, token] of runtime) {
    const separator = input.indexOf(':');
    const file = input.slice(separator + 1);

    if (!kept.has(token) && !staticChanges.has(file)) {
      runtimeFiles.set(file, input.slice(0, separator));
    }
  }

  const fewer = kept.size - files.length - runtime.size;
  const names = [...changed, ...runtimeFiles.keys()];
  const named = names.slice(0, MAX_NAMED_FILES).map((file) => {
    const kind = runtimeFiles.get(file);

    if (kind !== undefined) {
      return `${file} (runtime ${kind})`;
    }

    const origin = explained.origins[file];

    if (origin === 'route dependency') {
      const separator = file.indexOf('#');
      const app = file.slice(0, separator);
      return `${file.slice(separator + 1)}${app === '.' ? '' : ` in ${app}`}`;
    }

    return origin === undefined ? file : `${file} (${origin})`;
  }).join(', ');
  const more = names.length > MAX_NAMED_FILES ? ` and ${names.length - MAX_NAMED_FILES} more` : '';
  const lines = [
    ...(names.length === 0 ? [] : [`changed: ${named}${more}`]),
    ...(fewer > 0 ? [`${fewer} ${fewer === 1 ? 'input' : 'inputs'} removed`] : []),
  ];

  return lines.length === 0 ? 'dependency analysis changed' : lines.join('; ');
}

/**
 * The token of one input file as a record keeps it: a digest of its
 * project-relative path and its content hash together, so the record names
 * no file and holds no hash of a file's content by itself.
 */
function inputToken(file: string, hash: string): string {
  return sha256Hex(`${file}\0${hash}`).slice(0, INPUT_TOKEN_LENGTH);
}

/** The `inputToken` of each of `inputs`, in its order, hashed once per inputs object and once per path and hash. */
function tokensOf({ byInput, byInputs }: TokenCache, inputs: Readonly<Record<string, string>>): readonly string[] {
  let tokens = byInputs.get(inputs);

  if (tokens === undefined) {
    tokens = Object.entries(inputs).map(([file, hash]) => {
      const key = `${file}\0${hash}`;
      let token = byInput.get(key);

      if (token === undefined) {
        token = inputToken(file, hash);
        byInput.set(key, token);
      }

      return token;
    });
    byInputs.set(inputs, tokens);
  }

  return tokens;
}

/** `selection` without the pairs `hits` reuses, which no worker runs. */
export function withoutCached(selection: Selection, hits: ReadonlyMap<string, ResultRecord>): Selection {
  if (hits.size === 0) {
    return selection;
  }

  const keep = (pairs: readonly TestTargetPair[]): TestTargetPair[] => pairs.filter((pair) => !hits.has(resultId(pair.test.id, pair.target.name, pair.agent, pair.repeat)));

  return { pairs: keep(selection.pairs), perTarget: selection.perTarget.map(({ target, pairs }) => ({ target, pairs: keep(pairs) })) };
}

/**
 * Keeps `<output>/result-cache.json` (`recordPath`) in step with a run's
 * results. A run with the cache (`cache`) keeps each eligible test that
 * passed and owes no other run, with the paths it visited, the entries it
 * reused, and every other entry of a test collection still finds
 * (`collected`, by test id); it drops the rest of the tests it ran. A run
 * without it only takes out of an existing record the tests it owes a run,
 * so a test this one saw fail is not reused, and checks nothing else of the
 * record. Like the timings history the record only narrows a later run, so
 * a failed write is said on stderr and fails nothing. With `explain`, says
 * why each eligible test this run ran is not kept.
 */
export async function recordResultCache(
  recordPath: string,
  cache: ResultCache | undefined,
  results: readonly ResultRecord[],
  document: Report1Document,
  collected: ReadonlySet<string>,
  owes: RunOwes,
  appReads: string | undefined,
  explain?: (line: string) => void,
): Promise<void> {
  try {
    const owed = owedIds(document, owes);

    if (cache === undefined) {
      if (owed.size === 0) {
        return;
      }

      const record = await readRecord(recordPath);

      if (record === undefined || ![...owed].some((id) => record.entries.has(id))) {
        return;
      }

      // Compact, as a run with the cache writes it: indented, a record near the size cap would pass it.
      await writeTextReport(recordPath, `${JSON.stringify({ ...record.document, entries: sortedEntries([...record.entries].filter(([id]) => !owed.has(id))) })}\n`);

      return;
    }

    const entries = new Map([...cache.entries].filter(([, entry]) => collected.has(entry.testId)));
    const reads = appReads === undefined ? [] : await readAppReads(appReads);
    const names = new Map<string, string>();

    for (const result of results) {
      if (result.test.kind !== 'test' || !result.selected || result.repeat !== 0 || result.cached === true) {
        continue;
      }

      const id = resultId(result.test.id, result.target.name, result.agent);
      names.set(id, testName(result));

      // A test the run owes another run is dropped below, so its entry is not worth the analysis.
      if (cache.eligible.has(id) && owed.has(id)) {
        explain?.(`result cache: ${testName(result)}: not kept: ${result.status === 'passed' ? 'a hook or the run failed' : 'did not pass'}`);
        entries.delete(id);
        continue;
      }

      // A pass the analysis cannot vouch for, as when files changed during the run, is no pass to keep, nor is the earlier one.
      const entry = cache.eligible.has(id) ? await entryOf(result, cache, reads).catch((cause: unknown) => errorMessage(cause)) : undefined;

      if (typeof entry === 'string') {
        explain?.(`result cache: ${testName(result)}: not kept: ${entry}`);
      }

      if (entry === undefined || typeof entry === 'string') {
        entries.delete(id);
      } else {
        entries.set(id, entry);
      }
    }

    for (const id of owed) {
      entries.delete(id);
    }

    // A test this run did not select keeps its digest in the checkpoint, as
    // the analysis works it out, else as the checkpoint held it, so the next
    // run needs no analysis for it either.
    for (const { testId, paths } of entries.values()) {
      const testFile = cache.fileOf.get(testId);

      if (testFile === undefined) {
        continue;
      }

      const lookup = sha256Hex(JSON.stringify([testFile, paths]));

      if (!cache.lookups.has(lookup) && (cache.started() || cache.previous?.digests[lookup] !== undefined)) {
        cache.lookups.set(lookup, { testFile, paths });
      }
    }

    const unproven = await cache.unproven();

    for (const [id, entry] of entries) {
      if (unproven !== undefined && cache.analyzed.has(entry)) {
        explain?.(`result cache: ${names.get(id) ?? id}: not kept: ${unproven}`);
        entries.delete(id);
      }
    }

    // A run that reused or kept nothing new, without an analysis, leaves the record as it was.
    const checkpoint = await cache.checkpoint();

    if (!cache.started() && entries.size === cache.entries.size && [...entries].every(([id, entry]) => cache.entries.get(id) === entry) && checkpoint?.key === cache.earlier?.key) {
      return;
    }

    // Two files, so the analysis saves what it parsed while the record is written.
    await Promise.all([writeRecord(recordPath, cache, entries), cache.saveAnalysis()]);
  } catch (cause) {
    process.stderr.write(`e2e: the result cache could not be written: ${errorMessage(cause)}\n`);
  }
}

/**
 * Starts the lookups keeping `result`'s pass asks of an analysis on a
 * worker, while other tests still run: those of the paths its attempts
 * visited and requested, which `entryOf` asks again once the app's own
 * requests are in, and gets at once when they add none.
 */
export function primeEntry(cache: ResultCache | undefined, result: ResultRecord): void {
  if (cache?.background !== true || result.status !== 'passed' || result.cached === true || result.repeat !== 0 || !cache.eligible.has(resultId(result.test.id, result.target.name, result.agent))) {
    return;
  }

  const paths = new Set<string>();

  for (const attempt of result.attempts) {
    for (const visited of attempt.visited ?? []) {
      paths.add(visited);
    }

    for (const key of attempt.runtimeReads ?? []) {
      if (key.startsWith('request:')) {
        paths.add(key.slice('request:'.length));
      }
    }
  }

  const sorted = [...paths].filter((pathname) => !HOT_RELOAD_PATH.test(pathname)).toSorted(compareCodePoints);
  const { file } = result.test;

  // What fails here fails again, and is said, when the run keeps the pass.
  cache
    .analyze()
    .then((analysis) => Promise.all([analysis.digest(file, sorted), analysis.explain(file, sorted), analysis.recipe(file, sorted)]))
    .then(([, explanation]) => {
      if (explanation !== undefined) {
        tokensOf(cache.tokens, explanation.inputs);
      }
    })
    .catch(() => undefined);
}

/**
 * The entry a result leaves, or why its pass is not one to reuse: every
 * attempt is one `unreusable` admits and knew every app path it visited and
 * every file the worker used, the analysis vouches for those paths, and
 * every file the worker and the app used is one to fingerprint.
 */
async function entryOf(result: ResultRecord, cache: ResultCache, reads: readonly AppRead[] | undefined): Promise<CacheEntry | string> {
  if (result.status !== 'passed' || result.attempts.length === 0) {
    return 'did not pass';
  }

  if (result.serialGroupId !== undefined) {
    return 'serial group';
  }

  const paths = new Set<string>();

  for (const attempt of result.attempts) {
    const reason = unreusable(attempt, cache.recordings !== undefined);

    if (reason !== undefined) {
      return reason;
    }

    if (attempt.visited === undefined) {
      return 'visited paths unknown';
    }

    for (const visited of attempt.visited) {
      paths.add(visited);
    }
  }

  // A test that reached no app path, such as one that only fetched from the test side, shows nothing the analysis can vouch for.
  if (paths.size === 0) {
    return 'visited no app path';
  }

  const observed = runtimeInputs(result, cache, reads, paths);

  if (typeof observed === 'string') {
    return observed;
  }

  const sorted = [...paths].filter((pathname) => !HOT_RELOAD_PATH.test(pathname)).toSorted(compareCodePoints);
  const lookup = sha256Hex(JSON.stringify([result.test.file, sorted]));
  const checkpointed = await checkpointedInputs(cache, cache.entries.get(resultId(result.test.id, result.target.name, result.agent)), lookup, sorted, observed);

  if (typeof checkpointed === 'string') {
    return checkpointed;
  }

  if (checkpointed !== undefined) {
    cache.lookups.set(lookup, { testFile: result.test.file, paths: sorted });
    const attempts = result.attempts.map(reusable);
    const fingerprint = await fingerprintOf(cache, checkpointed.analysis, attempts);

    return fingerprint === undefined ? 'agent recording missing' : { testId: result.test.id, paths: sorted, fingerprint, attempts, ...checkpointed };
  }

  const analyze = await cache.analyze();
  const analysis = await analyze.digest(result.test.file, sorted);

  if (analysis === undefined) {
    return 'could not resolve its paths or test file';
  }

  cache.lookups.set(lookup, { testFile: result.test.file, paths: sorted });
  const explained = await analyze.explain(result.test.file, sorted);
  const runtime = observed.filter((input) => !input.startsWith('module:') || explained === undefined || !Object.hasOwn(explained.inputs, input.slice('module:'.length)));

  if (runtime.length > MAX_RUNTIME_INPUTS) {
    return 'used too many files at runtime';
  }

  if (runtime.some((input) => cache.redact(input) !== input)) {
    return 'a path it used at runtime matches a redaction rule';
  }

  const combined = await withRuntime(cache, analysis, runtime, cache.openedAt);

  if (combined === undefined) {
    return CHANGED_RUNTIME;
  }

  const attempts = result.attempts.map(reusable);
  const fingerprint = await fingerprintOf(cache, combined, attempts);

  if (fingerprint === undefined) {
    return 'agent recording missing';
  }

  const tokens = explained === undefined ? undefined : tokensOf(cache.tokens, explained.inputs);
  const inputs = tokens === undefined || runtime.length === 0 ? tokens : [...tokens, ...(await runtimeTokens(cache, runtime)).values()];
  const entry = { testId: result.test.id, paths: sorted, fingerprint, attempts, analysis: combined, inputs, runtime };

  cache.analyzed.add(entry);
  return entry;
}

/**
 * What a pass whose test file and `paths` the checkpoint holds the digest
 * of, by `lookup`, keeps while the analysis has not started: the digest
 * with what it used at runtime, the tokens of the `earlier` entry for the
 * same paths with each edited page's hashes as they are now, when that
 * entry matches the earlier digest combined with its runtime inputs,
 * else none. Each path the run used
 * counts at runtime, as the analysis would count it: a module that is an
 * input of the digest with the content it has now is left out, one the
 * earlier entry counted at runtime counts again, and any other, which the
 * digest may or may not cover, leaves this undefined, so the analysis
 * runs. A string says why the pass is not kept.
 */
async function checkpointedInputs(cache: ResultCache, earlier: CacheEntry | undefined, lookup: string, paths: readonly string[], observed: readonly string[]): Promise<Pick<CacheEntry, 'analysis' | 'inputs' | 'runtime'> | string | undefined> {
  const digest = cache.started() ? undefined : cache.previous?.digests[lookup];

  if (digest === undefined) {
    return undefined;
  }

  const same = earlier !== undefined && JSON.stringify(earlier.paths) === JSON.stringify(paths);
  const edited = new Map([...cache.edits].flatMap(([file, pairs]) => pairs.map(([before, after]): [string, string] => [inputToken(file, before), inputToken(file, after)])));
  const previous = cache.earlier?.digests[lookup];
  let tokens: readonly string[] | undefined;
  let known: Set<string> | undefined;

  if (same && earlier.inputs !== undefined && earlier.analysis !== undefined && previous !== undefined && earlier.analysis === (await withRuntime(cache, previous, earlier.runtime, undefined))) {
    const runtime = new Set((await runtimeTokens(cache, earlier.runtime)).values());
    const inputs = runtime.size === 0 ? earlier.inputs : earlier.inputs.filter((token) => !runtime.has(token));

    tokens = edited.size === 0 ? inputs : inputs.map((token) => edited.get(token) ?? token);
  }

  const before = new Set(same ? earlier.runtime : []);
  const runtime: string[] = [];

  for (const input of observed) {
    if (!input.startsWith('module:') || before.has(input)) {
      runtime.push(input);
      continue;
    }

    known ??= new Set(tokens);
    const file = path.join(cache.root, input.slice('module:'.length));

    if (statSync(file, { throwIfNoEntry: false })?.isFile() !== true || !known.has(inputToken(input.slice('module:'.length), sha256Hex(await readFile(file))))) {
      return undefined;
    }
  }

  if (runtime.length > MAX_RUNTIME_INPUTS) {
    return 'used too many files at runtime';
  }

  if (runtime.some((input) => cache.redact(input) !== input)) {
    return 'a path it used at runtime matches a redaction rule';
  }

  const analysis = await withRuntime(cache, digest, runtime, cache.openedAt);

  if (analysis === undefined) {
    return CHANGED_RUNTIME;
  }

  const inputs = tokens === undefined || runtime.length === 0 ? tokens : [...tokens, ...(await runtimeTokens(cache, runtime)).values()];

  return { analysis, inputs, runtime };
}

/**
 * Each `<kind>:<path>` the result's attempts and the app used, sorted, or
 * why they are not known: what each attempt's worker used up to its end,
 * and what the app used up to the end of the last attempt, at its start
 * included, since a process may read a file or load a module once and use
 * it after. Local HTTP requests join the visited paths before analysis,
 * which also accounts for the test files themselves. A path only
 * written is an output, and one in the output or trace cache directory is
 * the runner's. A pass that used a path the run also wrote may have read
 * what it no longer holds, so it is not kept.
 */
function runtimeInputs(result: ResultRecord, cache: ResultCache, reads: readonly AppRead[] | undefined, paths: Set<string>): string[] | string {
  if (reads === undefined) {
    return 'could not read the files the app used';
  }

  const requests = new Set<string>();
  const used = new Set<string>();
  const written = new Set<string>();
  let end = 0;

  for (const attempt of result.attempts) {
    if (attempt.runtimeReads === undefined) {
      return 'files the test worker used unknown';
    }

    end = Math.max(end, Date.parse(attempt.startedAt) + attempt.durationMs);

    for (const key of attempt.runtimeReads) {
      if (key.startsWith('request:')) {
        requests.add(key.slice('request:'.length));
        continue;
      }

      if (key.startsWith('glob:')) {
        return 'the test worker matched a glob at runtime';
      }

      if (key.startsWith('write:')) {
        written.add(key.slice('write:'.length));
      } else {
        used.add(key);
      }
    }
  }

  for (const { at, kind, file } of reads) {
    if (kind === 'request') {
      if (at <= end) {
        requests.add(file);
      }

      continue;
    }

    if (kind === 'glob' && at <= end) {
      return 'the app matched a glob at runtime';
    }

    if (kind === 'write') {
      written.add(file);
    } else if (at <= end) {
      used.add(`${kind}:${file}`);
    }
  }

  for (const pathname of requests) {
    if (!pathname.startsWith('/') || /[?#]/u.test(pathname) || cache.redact(pathname) !== pathname) {
      return 'cannot keep local request path';
    }

    try {
      const decoded = decodeURIComponent(pathname);

      if (cache.redact(decoded) !== decoded) {
        return 'local request path matches a redaction rule';
      }
    } catch {
      return 'malformed local request path';
    }

    paths.add(pathname);
  }

  const inputs: string[] = [];

  for (const key of used) {
    const separator = key.indexOf(':');
    const file = key.slice(separator + 1);

    if (cache.ignored.some((directory) => file === directory || file.startsWith(`${directory}/`))) {
      continue;
    }

    if (written.has(file)) {
      return 'used a file at runtime that the run also wrote';
    }

    if (key.startsWith('module:') && cache.testFiles.has(file)) {
      continue;
    }

    if (!isRuntimeInput(key)) {
      return 'used a path at runtime that is no project path';
    }

    inputs.push(key);
  }

  return inputs.toSorted(compareCodePoints);
}

/**
 * Each use of a project path the app's processes noted in `directory`, or
 * undefined when an app process removed `RUNTIME_READS_SENTINEL` on
 * failing to note a path, a log is not one `runtime-reads-preload.ts`
 * writes, or the logs are too large to read. No log, as from an app the run
 * did not start, is no use.
 */
async function readAppReads(directory: string): Promise<readonly AppRead[] | undefined> {
  const reads: AppRead[] = [];
  let bytes = 0;

  try {
    const names = await readdir(directory);

    if (!names.includes(RUNTIME_READS_SENTINEL)) {
      return undefined;
    }

    for (const name of names.filter((candidate) => candidate !== RUNTIME_READS_SENTINEL)) {
      const text = await readFile(path.join(directory, name), 'utf8');
      bytes += text.length;

      if (bytes > MAX_RECORD_BYTES) {
        return undefined;
      }

      for (const line of text.split('\n').filter((candidate) => candidate !== '')) {
        const parsed: unknown = JSON.parse(line);

        if (!Array.isArray(parsed) || parsed.length !== 3 || typeof parsed[0] !== 'number' || !isRuntimeReadKind(parsed[1]) || typeof parsed[2] !== 'string') {
          return undefined;
        }

        reads.push({ at: parsed[0], kind: parsed[1], file: parsed[2] });
      }
    }
  } catch {
    return undefined;
  }

  return reads;
}

/** Whether `key` is a `<kind>:<path>` an entry may keep: a use of a project path that is no install or build output. */
function isRuntimeInput(key: string): boolean {
  const separator = key.indexOf(':');
  const file = key.slice(separator + 1);

  return RUNTIME_INPUT_KINDS.has(key.slice(0, separator)) && RUNTIME_PATH.test(file) && !RUNTIME_NOISE.test(file);
}

/** Whether `value` is a kind `runtime-reads.ts` notes. */
function isRuntimeReadKind(value: unknown): value is RuntimeReadKind {
  return value === 'request' || value === 'write' || value === 'glob' || (typeof value === 'string' && RUNTIME_INPUT_KINDS.has(value));
}

/**
 * `analysis` with what each of `runtime` holds, or undefined when either is
 * unknown: a file outside the project, one too large, one that cannot be
 * read, or, with `changedSince`, one changed since then, or no longer what
 * the run read when it opened the cache.
 */
async function withRuntime(cache: ResultCache, analysis: string | undefined, runtime: readonly string[], changedSince: number | undefined): Promise<string | undefined> {
  if (analysis === undefined || runtime.length === 0) {
    return analysis;
  }

  const states = await Promise.all(
    runtime.map(async (input) => {
      const earlier = cache.runtimeStates.get(input);

      if (changedSince === undefined && earlier !== undefined) {
        return earlier;
      }

      // A state read when the cache opened, for a kept pass, predates what
      // the run did: a file changed while it ran, then restored, holds the
      // same content again. To keep a pass, each input is read again, and
      // must not have changed since the cache opened, nor differ from then.
      // Kept under a key no input takes, so each is read once to keep.
      const key = changedSince === undefined ? input : `\0${input}`;
      let state = cache.runtimeStates.get(key);

      if (state === undefined) {
        state = runtimeState(cache.root, input, changedSince).catch(() => undefined);
        cache.runtimeStates.set(key, state);
      }

      if (earlier === undefined) {
        cache.runtimeStates.set(input, state);
      }

      return earlier === undefined || (await earlier) === (await state) ? state : undefined;
    }),
  );

  return states.includes(undefined) ? undefined : sha256Hex(JSON.stringify([analysis, runtime, states]));
}

/**
 * What one `<kind>:<path>` under `root` holds now, as its kind uses it,
 * with its real path, so a symlink pointed elsewhere changes it too: a
 * file's content hash when it is read or loaded, a directory's names and
 * their types when it is listed, or of the whole tree below it, a path's
 * type, size, and change time when its metadata is read, else whether it
 * is a file, a directory, something else, or nothing. Undefined for a path
 * whose real path is outside `root`, a file too large to hash, a tree too
 * large to list, or, with `changedSince`, one changed since then.
 */
async function runtimeState(root: string, input: string, changedSince: number | undefined): Promise<string | undefined> {
  const separator = input.indexOf(':');
  const kind = input.slice(0, separator);
  let real: string;

  try {
    real = await realpath(path.join(root, input.slice(separator + 1)));
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;

    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw cause;
    }

    // A path made and removed while the run ran leaves no trace but in the
    // directory that held it.
    if (changedSince !== undefined) {
      for (let directory = path.dirname(path.join(root, input.slice(separator + 1))); ; directory = path.dirname(directory)) {
        const parent = await stat(directory, { bigint: true }).catch(() => undefined);

        if (parent !== undefined) {
          return changedSinceOpen(parent, changedSince) ? undefined : 'none';
        }
      }
    }

    return 'none';
  }

  if (real !== root && !isStrictlyInside(root, real)) {
    return undefined;
  }

  const stats = await stat(real, { bigint: true });
  const type = stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other';
  const at = `${path.relative(root, real).split(path.sep).join('/')}\0${type}`;

  if (kind !== 'probe' && changedSince !== undefined && changedSinceOpen(stats, changedSince)) {
    return undefined;
  }

  // A probe tells only whether and what a path is: a directory that gained
  // entries since answers the same, but a path made since, as by a process
  // that made what the test found missing, or a file changed since, may
  // not. Without a birth time, a directory made since shows in its parent.
  if (kind === 'probe' && changedSince !== undefined) {
    const born = stats.birthtimeNs > 0n ? stats.birthtimeNs >= BigInt(changedSince) * 1_000_000n : undefined;

    if (born === true || (!stats.isDirectory() && changedSinceOpen(stats, changedSince))) {
      return undefined;
    }

    if (born === undefined && stats.isDirectory() && real !== root && changedSinceOpen(await stat(path.dirname(real), { bigint: true }), changedSince)) {
      return undefined;
    }
  }

  if (kind === 'stat') {
    return `${at}\0${stats.size}\0${stats.mtimeNs}`;
  }

  if ((kind === 'list' || kind === 'tree') && stats.isDirectory()) {
    const entries = await readdir(real, { withFileTypes: true, recursive: kind === 'tree' });

    if (entries.length > MAX_TREE_ENTRIES) {
      return undefined;
    }

    const names = entries.map((entry) => `${path.relative(real, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')}\0${entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other'}`);

    return `${at}\0${sha256Hex(names.toSorted(compareCodePoints).join('\n'))}`;
  }

  if ((kind === 'read' || kind === 'module') && stats.isFile()) {
    return stats.size > BigInt(MAX_RUNTIME_FILE_BYTES) ? undefined : `${at}\0${sha256Hex(await readFile(real))}`;
  }

  return at;
}

/**
 * Why an attempt's pass may not be kept and reused, as the run recorded it
 * or as a record keeps it, or undefined when it may: a clean pass, not one
 * expected to fail, with nothing beside it, of the test's own steps alone,
 * none the paths cannot account for (`UNTRACKED_STEP`), and an agent step
 * only when it replays a recording the fingerprint can read (`replays`).
 */
function unreusable(attempt: AttemptRecord, replays: boolean): string | undefined {
  if (attempt.status !== 'passed' || attempt.expectedFailure !== undefined) return 'did not pass';
  if (attempt.cleanup !== 'complete' || attempt.secondaryErrors.length > 0) return 'secondary error or incomplete cleanup';

  for (const step of attempt.steps) {
    if (!isOwnStep(step)) return 'drives another session';
    if (UNTRACKED_STEP.test(step.api)) return `untracked ${step.api} step`;
    if (step.kind === 'agent' && !replays) return 'agent step with replay cache off';
    if (step.kind === 'agent' && step.cache?.entry === undefined) return 'agent step not replayed';
  }

  return undefined;
}

/**
 * The fingerprint of a test's pass: the `analysis` of the test file and the
 * app paths it visited, and the recordings its agent steps replay, as the
 * trace cache's store reads them now, its size cap and checks included.
 * Undefined when the analysis cannot vouch for the paths, or a recording is
 * gone or one the store would not replay.
 */
async function fingerprintOf(cache: ResultCache, analysis: string | undefined, attempts: readonly AttemptRecord[]): Promise<string | undefined> {
  if (analysis === undefined) {
    return undefined;
  }

  const entries = new Set(attempts.flatMap((attempt) => attempt.steps.flatMap((step) => (step.cache?.entry === undefined ? [] : [step.cache.entry]))));

  if (entries.size === 0) {
    return analysis;
  }

  const store = cache.recordings;

  if (store === undefined) {
    return undefined;
  }

  const recordings = await Promise.all(
    [...entries].toSorted(compareCodePoints).map(async (entry) => {
      const read = await store.read(entry);

      return read.status === 'hit' ? `${entry}\0${sha256Hex(JSON.stringify(read.entry))}` : undefined;
    }),
  );

  return recordings.includes(undefined) ? undefined : sha256Hex(JSON.stringify([analysis, recordings]));
}

/**
 * An attempt as a reused result reports it, in the shape report-1 admits
 * an attempt in: a clean pass without its files, which the next run clears,
 * its trace, or the paths it visited.
 */
function reusable(attempt: AttemptRecord): AttemptRecord {
  const { id, index, status, startedAt, durationMs, steps, appLog, secondaryErrors, cleanup, environment } = attempt;

  return {
    id,
    index,
    status,
    startedAt,
    durationMs,
    steps: steps.map(reusableStep),
    ...(appLog === undefined ? {} : { appLog }),
    artifacts: [],
    secondaryErrors,
    cleanup,
    ...(environment === undefined ? {} : { environment }),
  };
}

/** A step as the report writes it, without its files. */
function reusableStep(step: StepRecord): StepRecord {
  return { ...reportedStep(step), artifacts: [] };
}

/** The JSON document at `recordPath`, unchecked: `'missing'` when there is no file, `'unreadable'` when it is too large or no JSON. */
async function readDocument(recordPath: string): Promise<{ readonly document: unknown } | 'missing' | 'unreadable'> {
  try {
    if ((await stat(recordPath)).size > MAX_RECORD_BYTES) {
      return 'unreadable';
    }

    const document: unknown = JSON.parse(await readFile(recordPath, 'utf8'));

    return { document };
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/**
 * The record at `recordPath` as a run without the cache rewrites it: the
 * document and its entries, unchecked, which a run with the cache checks
 * before it reuses any. Undefined when the file is no `result-cache-1`
 * document.
 */
async function readRecord(recordPath: string): Promise<StoredRecord | undefined> {
  const read = await readDocument(recordPath);

  if (typeof read === 'string' || !isPlainObject(read.document) || read.document.schemaVersion !== SCHEMA_VERSION) {
    return undefined;
  }

  const { document } = read;

  return typeof document.key === 'string' && isPlainObject(document.entries) ? { document, entries: new Map(Object.entries(document.entries)) } : undefined;
}

/**
 * What a run with the cache finds in `document`: the entries kept under
 * `key`, or none when it is another key's record, with the parts of the key
 * that differ when the record names them, or it does not match
 * `schema/result-cache-v1.schema.json`, or it holds an attempt that is no
 * report-1 attempt or that `unreusable` does not admit, or a runtime input
 * that is no project path. A record under another key loads no validator.
 * An entry's input tokens are its set's in the document, or none when the
 * set is not there whole; they only explain.
 */
async function checkedRecord(document: unknown, key: CacheKey, recordings: CacheStore | undefined): Promise<{ readonly record: RecordState; readonly entries: ReadonlyMap<string, CacheEntry>; checkpoint?: Checkpoint | undefined }> {
  const none = new Map<string, CacheEntry>();

  if (!isPlainObject(document) || document.schemaVersion !== SCHEMA_VERSION) {
    return { record: { status: 'unreadable' }, entries: none };
  }

  if (typeof document.key !== 'string' || !isPlainObject(document.entries)) {
    return { record: { status: 'unreadable' }, entries: none };
  }

  if (document.key !== key.key) {
    const before = document.keyParts;
    const changed = isPlainObject(before) ? Object.entries(key.parts).filter(([name, digest]) => before[name] !== digest).map(([name]) => KEY_PARTS[name] ?? name) : undefined;

    return { record: { status: 'other-key', changed }, entries: none };
  }

  const validate = await recordValidators();

  if (!validate.document(document)) {
    return { record: { status: 'unreadable' }, entries: none };
  }

  const tokens = document.inputs?.files ?? [];
  const runtimeTable = document.runtime ?? [];

  if (!runtimeTable.every(isRuntimeInput)) {
    return { record: { status: 'unreadable' }, entries: none };
  }

  const sets = new Map<string, readonly string[] | undefined>();
  const entries = new Map<string, CacheEntry>();

  for (const [id, { testId, paths, fingerprint, attempts, analysis, inputs, runtime = [] }] of Object.entries(document.entries)) {
    const checked: AttemptRecord[] = [];

    const used = runtime.map((index) => runtimeTable[index]);

    if (used.includes(undefined)) {
      return { record: { status: 'unreadable' }, entries: none };
    }

    for (const attempt of attempts) {
      if (!validate.attempt(attempt) || unreusable(attempt, recordings !== undefined) !== undefined) {
        return { record: { status: 'unreadable' }, entries: none };
      }

      checked.push(attempt);
    }

    if (inputs !== undefined && !sets.has(inputs)) {
      const indexes = Object.hasOwn(document.inputs?.sets ?? {}, inputs) ? document.inputs?.sets[inputs] : undefined;
      const resolved = indexes?.map((index) => tokens[index]);

      sets.set(inputs, resolved?.every((token) => token !== undefined) === true ? resolved.filter((token) => token !== undefined) : undefined);
    }

    entries.set(id, { testId, paths, fingerprint, attempts: checked, analysis, inputs: inputs === undefined ? undefined : sets.get(inputs), runtime: used.filter((input) => input !== undefined) });
  }

  return { record: { status: 'kept' }, entries, checkpoint: document.checkpoint };
}

/**
 * The installed schemas' checks of a `result-cache-1` document and of one
 * report-1 attempt. Loaded only when a run with the cache reads a record
 * under its key, so a run without it never loads a validator.
 */
async function recordValidators(): Promise<{ readonly document: ValidateFunction<CheckedDocument>; readonly attempt: ValidateFunction<AttemptRecord> }> {
  const compiled = new URL('./result-cache-validators.cjs', import.meta.url);

  // The build compiles these checks to standalone code next to this module (`scripts/build-validators.ts`),
  // since compiling the schemas here costs over 100ms on every CLI start. Sources have no such file.
  if (existsSync(compiled)) {
    return await import(compiled.href);
  }

  const [{ Ajv2020 }, { default: addFormats }] = await Promise.all([import('ajv/dist/2020.js'), import('ajv-formats')]);
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  const schema = (name: string): object => {
    const parsed: unknown = JSON.parse(readFileSync(new URL(`../../schema/${name}.schema.json`, import.meta.url), 'utf8'));

    if (!isPlainObject(parsed)) {
      throw new Error(`the installed ${name} schema is invalid`);
    }

    return parsed;
  };

  ajv.addSchema(schema('report-v1'));

  return {
    document: ajv.compile<CheckedDocument>(schema('result-cache-v1')),
    // An attempt `reusable` wrote is a record in the report's shape: its extra members are optional ones report-1 admits.
    attempt: ajv.compile<AttemptRecord>({ $ref: 'https://e2e.dev/schema/report-v1.schema.json#/$defs/attempt' }),
  };
}

/**
 * Writes `entries` under the cache's key as a `result-cache-1` document,
 * with the key's parts, each runtime input once, and the entries' input
 * tokens, each token once and each set of them once, while they fit
 * `MAX_INPUT_BYTES` and what the rest of the record leaves of
 * `MAX_RECORD_BYTES`.
 */
async function writeRecord(recordPath: string, cache: ResultCache, entries: ReadonlyMap<string, CacheEntry>): Promise<void> {
  const runtimeTable = [...new Set([...entries.values()].flatMap((entry) => entry.runtime))].toSorted(compareCodePoints);
  const runtimeIndexes = new Map(runtimeTable.map((input, index) => [input, index]));
  const checkpoint = await cache.checkpoint();
  const header = { schemaVersion: SCHEMA_VERSION, checkpoint, key: cache.key, keyParts: cache.keyParts, ...(runtimeTable.length === 0 ? {} : { runtime: runtimeTable }) };
  const stored = [...entries].map(([id, { inputs, analysis, runtime, ...entry }]) => ({
    id,
    inputs,
    member: { ...entry, ...(analysis === undefined ? {} : { analysis }), ...(runtime.length === 0 ? {} : { runtime: runtime.map((input) => runtimeIndexes.get(input)) }) },
  }));
  const base = Buffer.byteLength(`${JSON.stringify({ ...header, entries: sortedEntries(stored.map(({ id, member }) => [id, member])) })}\n`);
  // The `inputs` member's own name and brackets take the rest of a kilobyte at most.
  const budget = Math.min(MAX_INPUT_BYTES, MAX_RECORD_BYTES - base - 1024);
  const files: string[] = [];
  const indexes = new Map<string, number>();
  const sets: Record<string, number[]> = {};
  let bytes = 0;

  const withInputs = stored.map(({ id, inputs, member }): [string, object] => {
    let setId = inputs === undefined ? undefined : cache.tokens.setIds.get(inputs);

    if (inputs !== undefined && setId === undefined) {
      setId = sha256Hex(inputs.join('\n')).slice(0, INPUT_TOKEN_LENGTH);
      cache.tokens.setIds.set(inputs, setId);
    }

    if (inputs === undefined || setId === undefined) {
      return [id, member];
    }

    const added = Object.hasOwn(sets, setId) ? 0 : inputs.filter((token) => !indexes.has(token)).length * TOKEN_BYTES + inputs.length * INDEX_BYTES + SET_ID_BYTES;

    if (bytes + added + SET_ID_BYTES > budget) {
      return [id, member];
    }

    bytes += added + SET_ID_BYTES;

    if (!Object.hasOwn(sets, setId)) {
      sets[setId] = inputs.map((token) => {
        const existing = indexes.get(token);

        if (existing !== undefined) {
          return existing;
        }

        const index = files.push(token) - 1;
        indexes.set(token, index);

        return index;
      });
    }

    return [id, { ...member, inputs: setId }];
  });

  await writeTextReport(recordPath, `${JSON.stringify({ ...header, inputs: { files, sets }, entries: sortedEntries(withInputs) })}\n`);
}

/** `entries` as a document's `entries` member, sorted by result id. */
function sortedEntries(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries.toSorted(([a], [b]) => compareCodePoints(a, b)));
}
