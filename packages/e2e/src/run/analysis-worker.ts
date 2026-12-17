/**
 * The dependency analysis of a run with the result cache, on a worker
 * thread: the analysis reads and parses files synchronously for seconds,
 * which on the run's own thread would stall the scheduler and every app
 * and engine that starts meanwhile. Started only for a run whose every
 * eligible test misses, so it runs while the tests do. It answers each
 * lookup the run asks for when it keeps the passes, then proves it read
 * the files as the run opened the cache (`untouched`).
 */

import { lstatSync, statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { staticOutputLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { ResolvedConfig } from '@e2e-dev/core/lib/config/resolve';
import { analyzeDependencies, type AnalysisOptions, type RepositoryListing, type DependencyAnalysis, type DependencyExplanation, type DependencyRecipe, type ResultCacheFramework } from './dependencies/index.ts';
import type { GuardEntries } from './dependencies/guard.ts';

/**
 * How long before the cache opened a path the analysis read may have last
 * changed, on a file system that keeps whole seconds, for its content then
 * to be taken as its content now: such a system may round a change time
 * down by up to two seconds.
 */
const COARSE_SLACK_MS = 2000;

/** What the run hands the worker: the analysis's arguments, and the config's static secrets, only when it has any. */
export type AnalysisWorkerData = {
  readonly resultCacheAnalysis: true;
  readonly root: string;
  readonly framework: ResultCacheFramework;
  readonly testFiles: readonly string[];
  readonly options: Omit<AnalysisOptions, 'redact'>;
  readonly secrets: ResolvedConfig['allSecrets'] | undefined;
  readonly top: string;
  readonly openedAt: number;
  /** The directories the run writes to, top-relative, whose files are no input. */
  readonly excluded: readonly string[];
  /** The files Git lists that were already deleted when the run opened, top-relative. */
  readonly deleted: readonly string[];
};

/** What the analysis read, with why it may have read a file other than as the run opened it. */
type Settled = { readonly guard: GuardEntries | undefined; readonly unproven: string | undefined };

/** A question the run asks of the analysis. */
export type AnalysisQuestion =
  | { readonly method: 'digest' | 'explain' | 'recipe'; readonly testFile: string; readonly paths: readonly string[] }
  | { readonly method: 'settle' | 'save' | 'unvisited' };

/** The analysis's answer to a question, by its method. */
export type AnalysisAnswer =
  | { readonly method: 'digest'; readonly value: string | undefined }
  | { readonly method: 'explain'; readonly value: DependencyExplanation | undefined }
  | { readonly method: 'recipe'; readonly value: DependencyRecipe | undefined }
  | { readonly method: 'settle'; readonly value: Settled }
  | { readonly method: 'unvisited'; readonly value: readonly string[] }
  | { readonly method: 'save'; readonly value: undefined };

/** What the worker posts: once the analysis is done, then each answer by its question's id. */
export type AnalysisMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'answer'; readonly id: number; readonly answer: AnalysisAnswer }
  | { readonly type: 'error'; readonly id: number; readonly message: string };

/**
 * Why the analysis may have read a path other than as it was at `since`, or
 * undefined when every path `guard` names has not changed since then: a
 * file Git lists that is gone or changed, or a file, kind, or link outside
 * Git's view that changed. A change time cannot be set back, so a path
 * changed and restored meanwhile still shows. A path outside Git's view
 * that is gone, and a listed directory, which a dev server's output and the
 * run's own make change, hold when `guard` held when it was read, as it
 * compares each with what the analysis read, and a name the analysis saw
 * that is gone since, or one it did not see that is there since, differs.
 */
export function untouched(top: string, guard: GuardEntries | undefined, since: number): string | undefined {
  if (guard === undefined) {
    return 'the analysis read something it cannot check again';
  }

  for (const file of guard.files) {
    const stats = statSync(path.join(top, file), { bigint: true, throwIfNoEntry: false });

    if (stats === undefined || changedSince(stats, since)) {
      return `${file} changed while the analysis read it`;
    }
  }

  for (const entry of guard.paths) {
    const file = entry.slice(2);

    if (entry.startsWith('d:')) {
      continue;
    }

    const link = lstatSync(path.join(top, file), { bigint: true, throwIfNoEntry: false });
    const stats = link?.isSymbolicLink() === true ? statSync(path.join(top, file), { bigint: true, throwIfNoEntry: false }) : link;

    if ((link !== undefined && changedSince(link, since)) || (stats !== undefined && changedSince(stats, since))) {
      return `${file} changed while the analysis read it`;
    }
  }

  return undefined;
}

/**
 * Why a file the opening listing names may not be as it was at `since`
 * when the analysis read it, or undefined when none is gone or changed
 * since, apart from those in `excluded` and those already `deleted` then:
 * the analysis leaves out a listed file it finds missing, so what a file
 * deleted before it got to it held, `guard` does not name.
 */
export function listedUntouched(top: string, listing: RepositoryListing, excluded: readonly string[], deleted: ReadonlySet<string>, since: number): string | undefined {
  for (const file of listing.output.split('\0')) {
    if (file === '' || excluded.some((directory) => file === directory || file.startsWith(`${directory}/`))) {
      continue;
    }

    const stats = lstatSync(path.join(top, file), { bigint: true, throwIfNoEntry: false });

    if (stats === undefined ? !deleted.has(file) : changedSince(stats, since)) {
      return `${file} changed while the analysis read it`;
    }
  }

  return undefined;
}

/** Whether `stats` changed at or after `since`, or up to `COARSE_SLACK_MS` before it on a file system that keeps whole seconds. */
export function changedSince(stats: BigIntStats, since: number): boolean {
  const changed = stats.ctimeNs > stats.mtimeNs ? stats.ctimeNs : stats.mtimeNs;
  const slack = changed % 1_000_000_000n === 0n ? COARSE_SLACK_MS : 0;

  return changed >= BigInt(since - slack) * 1_000_000n;
}

/** What `analysis` answers to `question`, with `settle` for what it read and whether it holds. */
async function answerOf(analysis: DependencyAnalysis, question: AnalysisQuestion, settle: () => Settled): Promise<AnalysisAnswer> {
  switch (question.method) {
    case 'digest':
      return { method: 'digest', value: analysis(question.testFile, question.paths) };
    case 'explain': {
      // Only what keeping a pass reads: the origins of an explanation work
      // out every route again on each read, which only a miss's
      // explanation names, and a run with no pass to reuse explains none.
      const explanation = analysis.explain(question.testFile, question.paths);
      return { method: 'explain', value: explanation === undefined ? undefined : { paths: explanation.paths, inputs: explanation.inputs, origins: {}, reasons: explanation.reasons } };
    }
    case 'recipe':
      return { method: 'recipe', value: analysis.recipe(question.testFile, question.paths) };
    case 'settle':
      return { method: 'settle', value: settle() };
    case 'unvisited':
      return { method: 'unvisited', value: analysis.unvisited() };
    case 'save':
      await analysis.save();
      return { method: 'save', value: undefined };
  }
}

/** Whether `value` is what `openResultCache` hands this module as a worker. */
function isAnalysisWorkerData(value: unknown): value is AnalysisWorkerData {
  return typeof value === 'object' && value !== null && 'resultCacheAnalysis' in value && value.resultCacheAnalysis === true;
}

const port = parentPort;

if (port !== null && isAnalysisWorkerData(workerData)) {
  const data = workerData;
  const post = (message: AnalysisMessage): void => port.postMessage(message);

  try {
    const redact = data.secrets === undefined ? undefined : staticOutputLedger(data.secrets).redactFragments;
    const analysis = await analyzeDependencies(data.root, data.framework, data.testFiles, { ...data.options, ...(redact === undefined ? {} : { redact }) });
    post({ type: 'ready' });

    port.on('message', async ({ id, question }: { readonly id: number; readonly question: AnalysisQuestion }) => {
      try {
        post({ type: 'answer', id, answer: await answerOf(analysis, question, settle) });
      } catch (cause) {
        post({ type: 'error', id, message: errorMessage(cause) });
      }
    });

    // Checked once the analysis is done, while the tests still run, with
    // every file Git listed when the run opened. A path that held then was
    // read before then, and holds as the analysis read it, so once every
    // lookup is in, only what the lookups read since is checked: the
    // analysis reads each path once.
    const first = analysis.guard();
    const unproven = untouched(data.top, first, data.openedAt) ?? (data.options.listing === undefined ? 'the analysis read no listing to check' : listedUntouched(data.top, data.options.listing, data.excluded, new Set(data.deleted), data.openedAt));
    const files = new Set(first?.files);
    const paths = new Set(first?.paths);

    function settle(): Settled {
      const guard = analysis.guard();

      if (guard === undefined || unproven !== undefined) {
        return { guard, unproven: unproven ?? untouched(data.top, guard, data.openedAt) };
      }

      return { guard, unproven: untouched(data.top, { ...guard, files: guard.files.filter((file) => !files.has(file)), paths: guard.paths.filter((entry) => !paths.has(entry)) }, data.openedAt) };
    }
  } catch (cause) {
    post({ type: 'failed', message: errorMessage(cause) });
  }
}
