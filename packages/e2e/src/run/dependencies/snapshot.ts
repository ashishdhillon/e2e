/**
 * A source snapshot tells whether the Git-visible files an earlier analysis
 * read changed since, without reading them again: Git's index and status
 * give the state of every file, as the blob id of its content and its mode,
 * and the record keeps only digests of paths and states, so it names no
 * file. Anything Git cannot vouch for, such as a filter that rewrites a
 * file on checkout, a submodule, or a flag that hides a change, leaves the
 * snapshot out, and the run analyzes the files again.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { COMMIT_HASH, GIT_MAX_BUFFER, gitOutput, runGit } from '../../internal/git.ts';
import { analyzerIdentity } from './graph-cache.ts';
import { guardDigest } from './guard.ts';
import type { RepositoryListing } from './index.ts';

/** The checkout as a run with the result cache found it before analysis. */
type Snapshot = {
  /** The Git root, with symlinks resolved. */
  readonly top: string;
  /** Binds a checkpoint to the host, checkout, project, test files, analyzer and Git's file listing. */
  readonly key: string;
  /** The commit `HEAD` names. */
  readonly head: string;
  /** Each path that differs from `HEAD`, top-relative: `<mode> <blob id>` of its content, or `none` once deleted. */
  readonly dirty: ReadonlyMap<string, string>;
  /** Each path in the index, top-relative, with its `<mode> <blob id>` there, which is its content when it is not `dirty`. */
  readonly indexed: ReadonlyMap<string, string>;
};

/** What an analysis read outside Git's view: the paths `guardDigest` reads and their digest as the analysis found them. */
type Guard = {
  readonly paths: readonly string[];
  readonly digest: string;
};

/** One way a recipe reads a page: its full script, stylesheet or data hash when `whole`, else that of its statements, with what it demands of the page. */
type PageVariant = {
  readonly hash: string;
  readonly whole: boolean;
  readonly demands: readonly (readonly number[])[];
};

/** The per-test digests a run computed, with the snapshot they hold for. */
export type Checkpoint = {
  /** The digest of the snapshot's key and every other member, which a later run checks before it trusts any of them. */
  readonly key: string;
  readonly head: string;
  /** The `pathToken` of each path that differed from `head`, with its `stateToken`. */
  readonly dirty: Readonly<Record<string, string>>;
  /** The `pathToken` of each Git-visible file the analysis read, sorted. */
  readonly inputs: readonly string[];
  readonly guard: Guard;
  /** Each digest by the hash of its test file and paths. */
  readonly digests: Readonly<Record<string, string>>;
  /**
   * How `recipeDigest` works out each digest that has a recipe, by the same
   * hash: its base, with the `pathToken` of each of its pages and the index
   * of the variant of each it reads, and of each page of another recipe its
   * base holds, an edit of which leaves it out.
   */
  readonly recipes: Readonly<Record<string, { readonly base: string; readonly pages: readonly string[]; readonly variants: readonly number[]; readonly exceptions: readonly string[] }>>;
  /** The structure of each page of `recipes`, by its `pathToken`, with each way a recipe reads it. */
  readonly pages: Readonly<Record<string, { readonly structure: string; readonly variants: readonly PageVariant[] }>>;
  /**
   * The `pathToken` of each script only the routes reach that no lookup
   * served, which no recipe's base holds, with its structure once an edit
   * worked it out, else empty: an edit that keeps it changes no digest.
   */
  readonly unvisited: Readonly<Record<string, string>>;
};

/** A path the analysis read that changed since a checkpoint, top-relative, with its mode and blob id as Git gives them now. */
export type EditedPath = {
  readonly file: string;
  readonly state: string;
};

const GIT_TIMEOUT_MS = 30_000;

/**
 * Settings that let `git status` take a file whose metadata it cached as
 * unchanged without a look at its change time, or that let another process
 * answer for it. The command line overrides the repository's config.
 */
const STATUS_ARGS = ['--no-optional-locks', '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'core.ignoreStat=false', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];

/** Past this many changed paths, analysis costs less than the snapshot. */
const MAX_CHANGED = 10_000;

/** Past this a changed file is not hashed, and the snapshot is left out. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

/** Past this many bytes of files Git normalizes on commit, reading them costs more than the analysis spares. */
const MAX_NORMALIZED_BYTES = 256 * 1024 * 1024;

/** Hex characters of a path or state token. */
const TOKEN_LENGTH = 24;

const NONE = 'none';

/**
 * The checkout under `top` as it is now, or undefined when Git cannot vouch
 * for it: no commit, a conflict, a submodule, a file Git is told to take as
 * unchanged or not to check out, a conversion on checkout, too many changed
 * files, or a changed file whose content `redact` would change. `ignored`
 * directories, absolute, are left out of the listing and the changes, as
 * the runner writes to them.
 */
export async function takeSnapshot(top: string, root: string, testFiles: readonly string[], ignored: readonly string[], listing: Promise<RepositoryListing>, redact: (text: string) => string): Promise<Snapshot | undefined> {
  try {
    const signal = AbortSignal.timeout(GIT_TIMEOUT_MS);
    const excluded = ignored.map((directory) => path.relative(top, realpathOfExisting(directory)).split(path.sep).join('/')).filter((directory) => directory !== '' && !directory.startsWith('..'));
    const visible = (file: string) => file !== '' && !excluded.some((directory) => file === directory || file.startsWith(`${directory}/`));
    const stage = gitOutput(top, ['ls-files', '--stage', '-v', '-z'], signal);
    // Only a tracked file is checked out, and an untracked one is hashed as
    // it is on disk, so the index alone needs its attributes.
    const tracked = stage.then((index) => index.split('\0').map((record) => record.slice(record.indexOf('\t') + 1)).filter(visible));
    // Untracked files come from the listing, which walks the checkout, so
    // status need not walk it again. Status runs once the index is listed,
    // so a file added to the index meanwhile is either missing from that
    // list, and hashed as untracked, or a change status names.
    const [status, index, config, { output }, answers] = await Promise.all([
      stage.then(() => gitOutput(top, [...STATUS_ARGS, 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=none'], signal)),
      stage,
      runGit(top, ['config', '-z', '--get-regexp', '^core\\.(autocrlf|eol)$'], { signal }),
      listing,
      tracked.then((files) => checkAttributes(top, files, signal)),
    ]);
    const listed = output.split('\0').filter(visible);

    // The commit the same status compared with, so a commit made meanwhile
    // cannot pair one `HEAD` with another's changes. `(initial)` is none.
    const records = status.split('\0').filter((record) => record !== '');
    const head = records.find((record) => record.startsWith('# branch.oid '))?.slice('# branch.oid '.length);

    if (head === undefined || !COMMIT_HASH.test(head)) {
      return undefined;
    }

    const format = head.length === 40 ? 'sha1' : 'sha256';
    const symlinks = new Set<string>();
    const indexed = new Map<string, string>();

    // A tag other than `H` marks a conflict, a file Git takes as unchanged
    // or leaves out of the checkout, and mode 160000 a submodule, whose
    // files no status of this repository lists.
    for (const record of index.split('\0').filter((line) => line !== '')) {
      if (!record.startsWith('H ') || record.startsWith('H 160000 ')) {
        return undefined;
      }

      const [, mode = '', blob = ''] = record.split(' ');
      const file = record.slice(record.indexOf('\t') + 1);

      if (mode === '120000') {
        symlinks.add(file);
      }

      if (visible(file)) {
        indexed.set(file, `${mode} ${blob}`);
      }
    }

    if (config.exitCode !== 0 && config.exitCode !== 1) {
      return undefined;
    }

    const settings = new Map(config.stdout.split('\0').map((pair) => pair.toLowerCase().split('\n')).map(([name = '', value = '']) => [name, value]));
    const autocrlf = settings.get('core.autocrlf');

    if (autocrlf !== undefined && !['false', 'no', 'off', '0', 'input'].includes(autocrlf)) {
      return undefined;
    }

    // A text file is checked out with CRLF where `core.eol` or the platform
    // says so, unless its own `eol` says LF.
    const eol = settings.get('core.eol');
    const crlf = eol === 'crlf' || (process.platform === 'win32' && eol !== 'lf');
    const attributes = new Map<string, Map<string, string>>();

    const triples = answers.split('\0');

    for (let at = 0; at + 2 < triples.length; at += 3) {
      const file = triples[at] ?? '';
      const values = attributes.get(file) ?? new Map<string, string>();
      values.set(triples[at + 1] ?? '', triples[at + 2] ?? '');
      attributes.set(file, values);
    }

    // These make a file's content on disk differ from its blob, which
    // `git status` does not see change when a checkout rewrites it.
    for (const values of attributes.values()) {
      const set = (name: string) => values.has(name) && values.get(name) !== 'unset';

      if (set('filter') || set('ident') || set('working-tree-encoding') || values.get('eol') === 'crlf' || (crlf && normalizes(values, false) && values.get('eol') !== 'lf')) {
        return undefined;
      }
    }

    const dirty = new Map<string, string>();
    const entries = [...records.filter((record) => !record.startsWith('# ')), ...listed.filter((file) => !indexed.has(file)).map((file) => `? ${file}`)];

    if (entries.length > MAX_CHANGED) {
      return undefined;
    }

    for (const record of entries) {
      const fields = record.split(' ');
      const file = record.startsWith('? ') ? record.slice(2) : fields.slice(8).join(' ');

      if (!visible(file)) {
        continue;
      }

      // `u` is a conflict, and `2` a rename, which `--no-renames` rules out.
      if (record.startsWith('1 ')) {
        const [, changes = '', submodule, , , modeWorktree] = fields;

        if (submodule !== 'N...') {
          return undefined;
        }

        // A staged file is hashed as it is on disk too: Git may have
        // normalized its line ends, so the index blob is not its content.
        if (changes[1] === 'D' || modeWorktree === '000000') {
          dirty.set(file, NONE);
          continue;
        }
      } else if (!record.startsWith('? ') || file.endsWith('/')) {
        return undefined;
      }

      const state = await worktreeState(path.join(top, file), format, redact);

      if (state === undefined) {
        return undefined;
      }

      dirty.set(file, state);
    }

    // Git takes a file it normalizes on commit as unchanged with CRLF line
    // ends as well as LF, so the content of one with a carriage return
    // joins the key. One without is its blob, as normalizing leaves it.
    const carriageReturns: string[] = [];
    let bytes = 0;

    for (const file of autocrlf === 'input' ? listed : attributes.keys()) {
      if (dirty.has(file) || symlinks.has(file) || !normalizes(attributes.get(file) ?? new Map(), autocrlf === 'input')) {
        continue;
      }

      const content = readFileSync(path.join(top, file));
      bytes += content.length;

      if (bytes > MAX_NORMALIZED_BYTES) {
        return undefined;
      }

      if (content.includes(13)) {
        carriageReturns.push(`${file}\0${sha256Hex(content)}`);
      }
    }

    const key = sha256Hex(JSON.stringify([hostname(), top, root, testFiles, excluded, process.version, analyzerIdentity(), format, sha256Hex(listed.join('\0')), carriageReturns]));

    return { top, key, head, dirty, indexed };
  } catch {
    return undefined;
  }
}

/**
 * Whether Git turns CRLF into LF in a file with `values` as it commits it:
 * the file is text by its `text` attribute, else the legacy `crlf`, else
 * by `eol` or `core.autocrlf=input` (`input`), unless either says it is not.
 */
function normalizes(values: ReadonlyMap<string, string>, input: boolean): boolean {
  const text = values.get('text') ?? values.get('crlf');

  if (text === 'unset') {
    return false;
  }

  return text !== undefined || values.has('eol') || input;
}

/** Each attribute Git gives any of `files`, as `<path>\0<attribute>\0<value>\0` triples; one it leaves out is unspecified. */
function checkAttributes(top: string, files: readonly string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['check-attr', '-z', '--stdin', '--all'], { cwd: top, signal, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error === null) {
        resolve(stdout);
      } else {
        reject(error);
      }
    });

    child.stdin?.on('error', reject);
    child.stdin?.end(files.map((file) => `${file}\0`).join(''));
  });
}

/**
 * The mode and blob id Git would give `file` as it is on disk, a symlink
 * by its target's name, or undefined for something else, a file too large,
 * or one whose content `redact` changes, which no record may hold a hash of.
 */
async function worktreeState(file: string, format: 'sha1' | 'sha256', redact: (text: string) => string): Promise<string | undefined> {
  const stats = await lstat(file);

  if ((!stats.isFile() && !stats.isSymbolicLink()) || stats.size > MAX_FILE_BYTES) {
    return undefined;
  }

  const content = stats.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file);
  const text = content.toString('utf8');

  if (redact(text) !== text) {
    return undefined;
  }

  const mode = stats.isSymbolicLink() ? '120000' : (stats.mode & 0o100) === 0 ? '100644' : '100755';
  const id = createHash(format).update(`blob ${content.length}\0`).update(content).digest('hex');

  return `${mode} ${id}`;
}

/**
 * The content of `file`, top-relative, when it is a regular file under
 * `top` through no link whose mode and blob id are `state`: undefined for
 * anything else, or a file whose content changed since Git gave `state`.
 */
export function contentOf(top: string, { file, state }: EditedPath): Buffer | undefined {
  const absolute = path.join(top, file);
  const stats = lstatSync(absolute, { throwIfNoEntry: false });

  if (stats?.isFile() !== true || stats.size > MAX_FILE_BYTES || realpathSync(absolute) !== absolute) {
    return undefined;
  }

  const content = readFileSync(absolute);
  const [, id = ''] = state.split(' ');
  const mode = (stats.mode & 0o100) === 0 ? '100644' : '100755';
  const blob = createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${content.length}\0`).update(content).digest('hex');

  return `${mode} ${blob}` === state ? content : undefined;
}

/** The token a record keeps for a top-relative path. */
export function pathToken(file: string): string {
  return sha256Hex(`path\0${file}`).slice(0, TOKEN_LENGTH);
}

/** The token a record keeps for the state of a path, or `none` for a deleted one, which counts as a change of structure. */
function stateToken(file: string, state: string): string {
  return state === NONE ? NONE : sha256Hex(`state\0${file}\0${state}`).slice(0, TOKEN_LENGTH);
}

/** The key that binds `checkpoint`'s members to the snapshot key `key`. */
function bindingKey(key: string, { head, dirty, inputs, guard, digests, recipes, pages, unvisited }: Omit<Checkpoint, 'key'>): string {
  return sha256Hex(JSON.stringify([key, head, dirty, inputs, guard, digests, recipes, pages, unvisited]));
}

/**
 * The checkpoint a run leaves for `snapshot`: `inputs`, the tokens of the
 * Git-visible files the analysis read, `guard`, what it read outside Git's
 * view, `digests`, what it computed, and the recipes and pages of those.
 */
export function checkpointOf(snapshot: Snapshot, { inputs, guard, digests, recipes, pages, unvisited }: Omit<Checkpoint, 'key' | 'head' | 'dirty'>): Checkpoint {
  const dirty = Object.fromEntries([...snapshot.dirty].map(([file, state]) => [pathToken(file), stateToken(file, state)]).toSorted(([a = ''], [b = '']) => compareCodePoints(a, b)));
  const members = { head: snapshot.head, dirty, inputs, guard, digests, recipes, pages, unvisited };

  return { key: bindingKey(snapshot.key, members), ...members };
}

/**
 * `checkpoint` with each file it read that changed since, by its
 * `pathToken`, when the rest of it still holds for `snapshot`, else
 * undefined: it was left for the same key, no path was added, removed or
 * deleted since, each changed file it read is one Git names, and what it
 * read outside Git's view is the same. Its digests hold when no file it
 * read changed. Its guard paths, under `top`, are read while Git answers
 * for `snapshot`, which takes far longer, so most of that time is free.
 */
export async function verifiedCheckpoint(top: string, snapshot: Promise<Snapshot | undefined>, checkpoint: Checkpoint | undefined): Promise<{ readonly checkpoint: Checkpoint; readonly edited: ReadonlyMap<string, EditedPath> } | undefined> {
  if (checkpoint === undefined) {
    return undefined;
  }

  const [guard, now] = await Promise.all([guardDigest(top, checkpoint.guard.paths), snapshot]);

  if (now === undefined || checkpoint.key !== bindingKey(now.key, checkpoint) || guard !== checkpoint.guard.digest) {
    return undefined;
  }

  try {
    const changed = await changedPaths(now, checkpoint);
    const inputs = new Set(checkpoint.inputs);
    const edited = new Map<string, EditedPath>();

    for (const [token, edit] of changed ?? []) {
      if (!inputs.has(token)) {
        continue;
      }

      if (edit === undefined) {
        return undefined;
      }

      edited.set(token, edit);
    }

    return changed === undefined ? undefined : { checkpoint, edited };
  } catch {
    return undefined;
  }
}

/**
 * The `pathToken` of each path whose content or mode differs from what
 * `checkpoint` found, with the path and its state now, or undefined when a
 * path was deleted, or too many changed. A path the earlier run found
 * changed and this one does not was restored to `HEAD`'s content, which
 * counts as a change too: to its content in the index while Git tracks it,
 * else of a path the record does not name.
 */
async function changedPaths(snapshot: Snapshot, checkpoint: Checkpoint): Promise<Map<string, EditedPath | undefined> | undefined> {
  const commits = new Map<string, readonly [string, string]>();

  if (checkpoint.head !== snapshot.head) {
    const diff = await gitOutput(snapshot.top, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', checkpoint.head, snapshot.head, '--'], AbortSignal.timeout(GIT_TIMEOUT_MS));
    const fields = diff.split('\0');

    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [modeBefore = '', modeAfter = '', blobBefore = '', blobAfter = ''] = (fields[at] ?? '').slice(1).split(' ');
      commits.set(fields[at + 1] ?? '', [headState(modeBefore, blobBefore), headState(modeAfter, blobAfter)]);
    }
  }

  if (commits.size > MAX_CHANGED) {
    return undefined;
  }

  const before = new Map(Object.entries(checkpoint.dirty));
  const changed = new Map<string, EditedPath | undefined>();

  for (const file of new Set([...commits.keys(), ...snapshot.dirty.keys()])) {
    const token = pathToken(file);
    const committed = commits.get(file);
    const then = before.get(token) ?? (committed === undefined ? undefined : stateToken(file, committed[0]));
    const now = snapshot.dirty.get(file) ?? committed?.[1];

    before.delete(token);

    if (then === NONE && now === NONE) {
      continue;
    }

    if (then === NONE || now === NONE) {
      return undefined;
    }

    if (now === undefined || then !== stateToken(file, now)) {
      changed.set(token, now === undefined ? undefined : { file, state: now });
    }
  }

  const restored = before.size === 0 ? new Map<string, EditedPath>() : new Map([...snapshot.indexed].map(([file, state]) => [pathToken(file), { file, state }]));

  for (const [token, state] of before) {
    if (state === NONE) {
      return undefined;
    }

    changed.set(token, restored.get(token));
  }

  return changed;
}

/** A path's state in a commit as `git diff --raw` gives it. */
function headState(mode: string, blob: string): string {
  return /^0+$/u.test(blob) ? NONE : `${mode} ${blob}`;
}
