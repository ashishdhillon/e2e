/**
 * What the dependency analysis read that Git's view of the checkout does
 * not vouch for: ignored files, directory listings (which show additions
 * and deletions of ignored files and missing candidates), file kinds and
 * links. Each observation is an entry `<kind>:<path>`, with the path
 * relative to the checkout root, and its value as the analysis first saw
 * it. `guardDigest` reads the same entries again, so a run that finds the
 * same digest would read the same answers. An input outside the checkout,
 * such as a package linked from elsewhere, makes the analysis unguarded,
 * except the install and tsconfig names looked up above the checkout,
 * which every check requires to be missing.
 */

import { closeSync, constants, type Dirent, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside } from '@e2e-dev/core/lib/internal/paths';

/** The entries of one analysis with the digest of their values as it read them, and the Git-listed files it read, root-relative with `/` separators. */
export type GuardEntries = {
  readonly paths: readonly string[];
  readonly digest: string;
  readonly files: readonly string[];
};

type Kind = 'f' | 'd' | 'o';

/** Files above the project root that change what the project installs. */
export const INSTALL_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/** The names the analysis looks up above the checkout, each of which must be missing there. */
const ABOVE_ROOT = new Set(['tsconfig.json', 'jsconfig.json', 'node_modules', ...INSTALL_FILES]);

/** More entries than any analysis reads count as none, so a record cannot make a check read without end. */
const MAX_ENTRIES = 200_000;

/** How many entries `guardReads` reads between pauses. */
const ENTRIES_PER_TURN = 64;

const ENTRY = /^([dfkr]):([^\0]*)$/su;

/** Whether `file`, through no `..`, names a path in the checkout. */
function isRelativePath(file: string): boolean {
  return file === '' || (!path.isAbsolute(file) && path.normalize(file) === file && !file.split(path.sep).includes('..'));
}

/** The kind of what `file` names, following links. */
function kindOf(file: string): Kind {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() === true ? 'f' : stat?.isDirectory() === true ? 'd' : 'o';
}

/** The listing of `directory` as an entry's value: each name with its kind, a link's with the kind it leads to. */
function listingValue(directory: string, entries: readonly Dirent[] | undefined): string {
  if (entries === undefined) {
    return 'none';
  }

  const followed = (entry: Dirent): string => {
    try {
      return kindOf(path.join(directory, entry.name));
    } catch {
      return 'o';
    }
  };

  return entries
    .map((entry) => `${entry.isFile() ? 'f' : entry.isDirectory() ? 'd' : entry.isSymbolicLink() ? `l${followed(entry)}` : 'o'}${entry.name}`)
    .toSorted()
    .join('/');
}

function list(directory: string): Dirent[] | undefined {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/**
 * The hash of a regular file's content, never opening anything else, such
 * as a FIFO or device a record names: the open does not block, and the
 * descriptor is checked again in case the path changed in between.
 */
function contentValue(file: string): string {
  if (kindOf(file) !== 'f') {
    return 'none';
  }

  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);

  try {
    return fstatSync(descriptor).isFile() ? sha256Hex(readFileSync(descriptor)) : 'none';
  } finally {
    closeSync(descriptor);
  }
}

function digestOf(paths: readonly string[], values: readonly string[]): string {
  return sha256Hex(JSON.stringify(paths.map((entry, index) => [entry, values[index]])));
}

/**
 * The real path of `relative` in the checkout at the real `root`, or
 * undefined when nothing is there: one lstat per directory, shared through
 * `reals`, resolving only the links found, which costs far less than a
 * realpath call per entry.
 */
function realPathIn(root: string, relative: string, reals: Map<string, string | undefined>): string | undefined {
  let real: string | undefined = root;
  let lexical = root;

  for (const name of relative === '' ? [] : relative.split(path.sep)) {
    lexical = lexical.endsWith(path.sep) ? lexical + name : lexical + path.sep + name;

    if (reals.has(lexical)) {
      real = reals.get(lexical);
      continue;
    }

    const next: string | undefined = real === undefined ? undefined : real === root && root.endsWith(path.sep) ? real + name : real + path.sep + name;
    const stat = next === undefined ? undefined : lstatSync(next, { throwIfNoEntry: false });

    try {
      real = next === undefined || stat === undefined ? undefined : stat.isSymbolicLink() ? realpathSync.native(next) : next;
    } catch {
      // A link that leads nowhere names nothing.
      real = undefined;
    }

    reals.set(lexical, real);
  }

  return real;
}

/** Whether a directory above `root` holds a name the analysis looks up there. */
function aboveRootInputs(root: string): boolean {
  for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
    if ([...ABOVE_ROOT].some((name) => lstatSync(path.join(directory, name), { throwIfNoEntry: false }) !== undefined)) {
      return true;
    }

    if (path.dirname(directory) === directory) {
      return false;
    }
  }
}

/**
 * The digest of `paths`, entries of an earlier analysis of the checkout at
 * `root`, as the files are now; undefined when an entry is malformed or
 * names a path outside the checkout, or a directory above it holds a name
 * the analysis looks up there. Entries come from a record a user may edit,
 * so this reads only regular files and directories whose real path is in
 * the checkout. The reads are synchronous, which costs far less than a
 * promise per read, and pause now and then, so a caller can let processes
 * it started meanwhile, such as Git, keep writing their output.
 */
function* guardReads(root: string, paths: readonly string[]): Generator<undefined, string | undefined> {
  if (paths.length > MAX_ENTRIES) {
    return undefined;
  }

  try {
    if (aboveRootInputs(root)) {
      return undefined;
    }

    const values: string[] = [];
    const reals = new Map<string, string | undefined>();

    for (const [at, entry] of paths.entries()) {
      if (at % ENTRIES_PER_TURN === 0) {
        yield;
      }

      const [, kind, relative] = ENTRY.exec(entry) ?? [];

      if (kind === undefined || relative === undefined || !isRelativePath(relative)) {
        return undefined;
      }

      const file = path.join(root, relative);

      if (kind === 'k') {
        values.push(kindOf(file));
      } else if (kind === 'r') {
        values.push(realpathSync.native(file));
      } else {
        const real = realPathIn(root, relative, reals);

        if (real !== undefined && real !== root && !real.startsWith(root + path.sep) && !isStrictlyInside(root, real)) {
          return undefined;
        }

        values.push(real === undefined ? 'none' : kind === 'f' ? contentValue(file) : listingValue(file, list(file)));
      }
    }

    return digestOf(paths, values);
  } catch {
    return undefined;
  }
}

/** What `guardReads` gives, leaving the event loop a turn at each pause. */
export async function guardDigest(root: string, paths: readonly string[]): Promise<string | undefined> {
  const reads = guardReads(root, paths);

  for (let step = reads.next(); ; step = reads.next()) {
    if (step.done === true) {
      return step.value;
    }

    await setImmediate();
  }
}

/**
 * Records what one analysis reads, through the same reads `guardDigest`
 * repeats. Without a root, as for a framework that reads files it does not
 * record, it reads without recording and yields no entries.
 */
export class Guard {
  private readonly entries = new Map<string, string>();
  private readonly files = new Set<string>();
  private readonly listed = new Set<string>();
  private supported: boolean;
  private verified: GuardEntries | undefined;
  private readonly prefix: string;

  /** `root` is the checkout's real root, and `listing` every file Git lists in it, absolute, without the ignored directories. */
  constructor(
    private readonly root: string | undefined,
    private readonly listing: ReadonlySet<string> = new Set(),
  ) {
    this.supported = root !== undefined;
    this.prefix = `${root}${path.sep}`;
  }

  /** Makes the analysis unguarded, for a read this does not record. */
  unsupported(): void {
    this.supported = false;
  }

  /**
   * Whether `file` is in the checkout, so a read of it is recorded. Above
   * the checkout only the names every check requires to be missing may be
   * read; any other path outside it makes the analysis unguarded.
   */
  private inside(file: string): boolean {
    const { root } = this;

    if (root === undefined || !this.supported) {
      return false;
    }

    // The graph's paths are normalized, so a prefix without `..` is inside.
    if (file === root || (file.startsWith(this.prefix) && !file.includes(`${path.sep}..`)) || isStrictlyInside(root, file)) {
      return true;
    }

    for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
      if (file === directory || (isStrictlyInside(directory, file) && ABOVE_ROOT.has(path.relative(directory, file).split(path.sep)[0] ?? ''))) {
        return false;
      }

      if (path.dirname(directory) === directory) {
        this.supported = false;
        return false;
      }
    }
  }

  /**
   * Whether Git vouches for `file`: Git lists it, and it is no link, whose
   * target Git does not follow. The caller covers such a file's content.
   */
  private covered(file: string): boolean {
    if (!this.listing.has(file) || lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      return false;
    }

    this.verified = undefined;
    this.files.add(this.relative(file).split(path.sep).join('/'));
    return true;
  }

  private relative(file: string): string {
    return path.relative(this.root ?? '', file);
  }

  private record(kind: 'd' | 'f' | 'k' | 'r', file: string, value: () => string): void {
    this.verified = undefined;
    const key = `${kind}:${this.relative(file)}`;

    if (!this.entries.has(key)) {
      this.entries.set(key, value());
    }
  }

  /** Notes `file`, looked up by a read of its directory's listing: allowed above the checkout only for the names checked there. */
  note(file: string): void {
    this.inside(file);
  }

  /** Records the listing of `directory`, read as `entries`, undefined when it could not be read. */
  listingOf(directory: string, entries: readonly Dirent[] | undefined): void {
    if (this.inside(directory)) {
      this.record('d', directory, () => listingValue(directory, entries));
    }
  }

  /** The listing of `directory`, recorded; undefined when it cannot be read. */
  list(directory: string): Dirent[] | undefined {
    const entries = list(directory);
    this.listingOf(directory, entries);
    return entries;
  }

  /** Records the content of `file` as read, undefined for no regular file. */
  content(file: string, hash: string | undefined): void {
    if (this.inside(file) && !this.covered(file)) {
      this.record('f', file, () => hash ?? 'none');
    }
  }

  /** `file`'s content, recorded. */
  read(file: string): Buffer {
    const content = readFileSync(file);

    if (this.inside(file) && !this.covered(file)) {
      this.record('f', file, () => sha256Hex(content));
    }

    return content;
  }

  /** The kind of what `file` names, following links, recorded. */
  kind(file: string): Kind {
    const kind = kindOf(file);

    if (this.inside(file) && !this.covered(file)) {
      this.record('k', file, () => kind);
    }

    return kind;
  }

  /** `file`'s real path, recorded. */
  realpath(file: string): string {
    const real = realpathSync.native(file);

    if (this.inside(file)) {
      this.record('r', file, () => real);
    }

    return real;
  }

  /**
   * Whether anything is at `file`, not following a link. The listing of its
   * nearest existing directory is recorded, which shows one added later,
   * and the real path of a link found, which shows one pointed elsewhere.
   */
  exists(file: string): boolean {
    this.verified = undefined;
    const stat = lstatSync(file, { throwIfNoEntry: false });

    if (this.root === undefined) {
      return stat !== undefined;
    }

    if (stat?.isSymbolicLink() === true && this.inside(file)) {
      try {
        this.realpath(file);
      } catch (cause) {
        // A link that leads nowhere still counts as an entry, as Node's
        // lookup finds it, but no real path records where it points.
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) {
          throw cause;
        }

        this.unsupported();
      }
    }

    let directory = path.dirname(file);

    while (lstatSync(directory, { throwIfNoEntry: false }) === undefined && path.dirname(directory) !== directory) {
      directory = path.dirname(directory);
    }

    if (!this.listed.has(directory)) {
      this.listed.add(directory);
      this.list(directory);
    }

    this.note(file);
    return stat !== undefined;
  }

  /** Adds Git-listed files the analysis may read as a whole, such as every file of the project, absolute. */
  include(files: Iterable<string>): void {
    this.verified = undefined;

    for (const file of files) {
      if (this.listing.has(file)) {
        this.files.add(this.relative(file).split(path.sep).join('/'));
      }
    }
  }

  /**
   * The entries with the digest of what the analysis read, and the Git-listed
   * files it read; undefined when unguarded, when an entry would hold a string
   * `redact` changes, or when what it read changed since.
   */
  result(redact: ((text: string) => string) | undefined): GuardEntries | undefined {
    const { root } = this;

    if (root === undefined || !this.supported || this.entries.size > MAX_ENTRIES || aboveRootInputs(root)) {
      return undefined;
    }

    // The worker verifies the analysis before serving lookups. A lookup
    // answered entirely from memory still describes that same snapshot.
    if (this.verified !== undefined) {
      return this.verified;
    }

    const paths = [...this.entries.keys()].toSorted();

    if (redact !== undefined && paths.some((entry) => redact(entry) !== entry)) {
      return undefined;
    }

    const digest = digestOf(paths, paths.map((entry) => this.entries.get(entry) ?? ''));

    const reads = guardReads(root, paths);
    let step = reads.next();

    while (step.done !== true) {
      step = reads.next();
    }

    if (step.value !== digest) {
      return undefined;
    }

    this.verified = { paths, digest, files: [...this.files].toSorted() };
    return this.verified;
  }
}
