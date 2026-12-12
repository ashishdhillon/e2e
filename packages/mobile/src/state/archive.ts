/**
 * Tar.gz container archiving, pre-mutation validation, and extraction powered
 * by `node-tar` (`tar`) for local iOS simulators and Android emulators.
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { create, entries, EntryData, extract, Header, UnpackBase, WriteEntry, type PackInput } from 'tar';
import { invalidState } from '../support.ts';
import {
  assertRawTar,
  isEnoent,
  MAX_STATE_UNCOMPRESSED_BYTES,
  SQLITE_HEADER,
} from './codec.ts';

/** Callback that takes a consistent online SQLite backup for a live `.db` file. */
export type SqliteSnapshotter = (filePath: string, remainingBytes: number) => Promise<Buffer | undefined>;

/** Options for packing a local directory into a raw POSIX tar archive buffer. */
export interface PackDirectoryOptions {
  readonly exclude?: ReadonlySet<string>;
  readonly snapshotSqlite?: SqliteSnapshotter;
  readonly maxUncompressedBytes?: number;
  readonly onUncompressedBytes?: (bytes: number) => void;
}

/** Options for validating a raw tar buffer before mutating a container or device. */
export interface ValidateTarOptions {
  readonly protectedPaths?: ReadonlySet<string>;
  readonly requireDirs?: ReadonlySet<string>;
  readonly extractor?: 'node-tar' | 'toybox';
  readonly maxUncompressedBytes?: number;
}

/** Options for extracting a validated tar archive into an existing container directory. */
export interface UnpackDirectoryOptions {
  readonly preserve?: ReadonlySet<string>;
  readonly clearDirs?: readonly string[];
  readonly ensureDirs?: readonly string[];
}

const ANDROID_PROTECTED_PATHS: ReadonlySet<string> = new Set(['lib']);
const ALLOWED_TAR_TYPES: ReadonlySet<string> = new Set(['File', 'Directory', 'SymbolicLink']);
const TOYBOX_USTAR_MAX_BYTES = 100;
const strictTar = new UnpackBase({ cwd: '/container', fs: {}, strict: true });

function normalizeKey(relPath: string, caseInsensitive: boolean): string {
  return caseInsensitive ? relPath.normalize('NFKD').toLowerCase() : relPath;
}

function buildKeySet(paths: ReadonlySet<string> | undefined, caseInsensitive: boolean): Set<string> {
  const keys = new Set<string>();
  if (paths === undefined) return keys;
  for (const item of paths) keys.add(normalizeKey(item, caseInsensitive));
  return keys;
}

function matchesPrefix(relPath: string, keySet: ReadonlySet<string>, caseInsensitive: boolean): boolean {
  if (keySet.size === 0) return false;
  const parts = relPath.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length; i++) {
    prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
    if (keySet.has(normalizeKey(prefix, caseInsensitive))) return true;
  }
  return false;
}

function normalizeEntryPath(rawPath: string): string {
  const stripped = rawPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return stripped === '.' ? '' : stripped;
}

function isSafeRelativePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) return false;
  return !relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/** Run the extractor's filesystem-free checks without leaking paths from tar warnings. */
function canExtract(entry: EntryData): boolean {
  try {
    return strictTar.check(entry);
  } catch {
    return false;
  }
}

/** Resolve a relative link without crossing the container or a protected path. */
function internalSymlinkTarget(
  entryRelPath: string,
  target: string,
  protectedKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): string | undefined {
  if (target.length === 0 || target.includes('\0') || target.includes('\\') || target.startsWith('/')) return undefined;
  const resolved = path.posix.join(path.posix.dirname(entryRelPath), target);
  if (resolved === '.' || resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) return undefined;
  return matchesPrefix(resolved, protectedKeys, caseInsensitive) ? undefined : resolved;
}

function lstatOrUndefined(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch (cause) {
    if (isEnoent(cause)) return undefined;
    throw cause;
  }
}

function isSqliteFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(SQLITE_HEADER.length);
    return readSync(fd, header, 0, header.length, 0) === SQLITE_HEADER.length && header.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeTreeSafe(targetAbs: string): void {
  const stat = lstatOrUndefined(targetAbs);
  if (stat === undefined) return;
  if (stat.isDirectory()) {
    chmodSync(targetAbs, 0o700);
    for (const child of readdirSync(targetAbs)) {
      removeTreeSafe(path.join(targetAbs, child));
    }
    rmSync(targetAbs, { recursive: true, force: true });
    return;
  }
  try {
    unlinkSync(targetAbs);
  } catch (cause) {
    if (!isEnoent(cause)) throw cause;
  }
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>, maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new EngineError('ENGINE_FAILURE', `${label} exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB session state limit`, {
        retryable: false,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Packs a local iOS container directory into a raw POSIX tar buffer, taking online SQLite backups when requested. */
export async function packDirectory(rootDir: string, options: PackDirectoryOptions = {}): Promise<Buffer> {
  const canonicalRoot = realpathSync.native(rootDir);
  const excludeKeys = buildKeySet(options.exclude, true);
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;

  const syntheticEntries: WriteEntry[] = [];
  const skipDiskPaths = new Set<string>();
  const symlinkKeys = new Set<string>();
  const seenHardLinkInodes = new Set<string>();
  let accountedBytes = 0;

  // Walk once to take consistent online SQLite backups (skipping live sidecars)
  // and materialize duplicate hard links as regular File entries so `tar` never emits `Link`.
  const visit = async (dirAbs: string, relPrefix: string): Promise<void> => {
    let dirents;
    try {
      dirents = readdirSync(dirAbs, { withFileTypes: true });
    } catch (cause) {
      if (isEnoent(cause)) return;
      throw cause;
    }
    for (const entry of dirents) {
      const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      if (matchesPrefix(rel, excludeKeys, true)) continue;
      const abs = path.join(dirAbs, entry.name);
      // Re-stat without following symlinks immediately before descent/read so an entry swapped
      // during an earlier awaited SQLite backup cannot pull external host files into the archive.
      const freshStat = lstatOrUndefined(abs);
      if (freshStat === undefined) continue;
      if (freshStat.isSymbolicLink()) {
        symlinkKeys.add(normalizeKey(rel, true));
        continue;
      }
      if (freshStat.isDirectory()) {
        try {
          const canonicalChild = realpathSync.native(abs);
          if (canonicalChild !== canonicalRoot && !canonicalChild.startsWith(`${canonicalRoot}${path.sep}`)) continue;
        } catch {
          continue;
        }
        await visit(abs, rel);
        continue;
      }
      if (!freshStat.isFile()) continue;
      if (options.snapshotSqlite !== undefined && isSqliteFile(abs)) {
        const backup = await options.snapshotSqlite(abs, Math.max(0, maxUncompressed - accountedBytes));
        if (backup !== undefined) {
          accountedBytes += backup.length;
          if (accountedBytes > maxUncompressed) {
            throw new EngineError('ENGINE_FAILURE', 'app data container exceeds the session state limit', { retryable: false });
          }
          const stat = lstatOrUndefined(abs);
          syntheticEntries.push(
            new WriteEntry(
              {
                path: rel,
                type: 'File',
                mode: stat ? stat.mode & 0o777 : 0o644,
                ...(stat?.mtime === undefined ? {} : { mtime: stat.mtime }),
              },
              backup,
            ),
          );
          skipDiskPaths.add(rel);
          skipDiskPaths.add(`${rel}-wal`);
          skipDiskPaths.add(`${rel}-shm`);
          skipDiskPaths.add(`${rel}-journal`);
        }
        continue;
      }
      const linkStat = lstatOrUndefined(abs);
      if (linkStat !== undefined && !linkStat.isSymbolicLink() && linkStat.isFile() && linkStat.nlink > 1) {
        const inodeKey = `${String(linkStat.dev)}:${String(linkStat.ino)}`;
        if (seenHardLinkInodes.has(inodeKey)) {
          let fd: number | undefined;
          let data: Buffer;
          let openStat: Stats;
          try {
            fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
            openStat = fstatSync(fd);
            if (!openStat.isFile()) continue;
            accountedBytes += openStat.size;
            if (accountedBytes > maxUncompressed) {
              throw new EngineError('ENGINE_FAILURE', 'app data container exceeds the session state limit', { retryable: false });
            }
            data = readFileSync(fd);
          } catch (cause) {
            const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
            if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') continue;
            throw cause;
          } finally {
            if (fd !== undefined) closeSync(fd);
          }
          syntheticEntries.push(
            new WriteEntry(
              {
                path: rel,
                type: 'File',
                mode: openStat.mode & 0o777,
                mtime: openStat.mtime,
              },
              data,
            ),
          );
          skipDiskPaths.add(rel);
        } else {
          seenHardLinkInodes.add(inodeKey);
        }
      }
    }
  };
  await visit(rootDir, '');

  const topLevelDiskPaths: string[] = [];
  for (const name of readdirSync(canonicalRoot)) {
    if (matchesPrefix(name, excludeKeys, true)) continue;
    // Prefix with `./` so top-level names starting with `@` are never treated as archive inputs by `tar`.
    topLevelDiskPaths.push(`./${name}`);
  }

  const inputs: PackInput[] = [...topLevelDiskPaths, ...syntheticEntries];
  if (inputs.length === 0) {
    options.onUncompressedBytes?.(0);
    return Buffer.alloc(0);
  }

  const stream = create(
    {
      cwd: canonicalRoot,
      portable: true,
      filter: (entryPath, stat) => {
        const rel = normalizeEntryPath(entryPath);
        if (rel === '') return true;
        if (matchesPrefix(rel, excludeKeys, true)) return false;
        if (skipDiskPaths.has(rel)) return false;
        if ('isSymbolicLink' in stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
          try {
            const target = readlinkSync(path.join(canonicalRoot, rel));
            const link = new EntryData(new Header({ type: 'SymbolicLink', path: entryPath, linkpath: target }));
            if (!canExtract(link)) return false;
            const resolved = internalSymlinkTarget(rel, target, excludeKeys, true);
            return resolved !== undefined && !matchesPrefix(resolved, symlinkKeys, true);
          } catch {
            return false;
          }
        }
        if ('isFile' in stat && typeof stat.isFile === 'function' && stat.isFile()) {
          accountedBytes += stat.size;
          if (accountedBytes > maxUncompressed) {
            throw new EngineError('ENGINE_FAILURE', 'app data container exceeds the session state limit', { retryable: false });
          }
        }
        return true;
      },
    },
    inputs,
  );

  // Tar adds 512-byte headers per entry; `accountedBytes` enforces the file payload cap above.
  const tarBuffer = await readStreamToBuffer(stream, maxUncompressed + 4 * 1024 * 1024, 'app data container');
  options.onUncompressedBytes?.(accountedBytes);
  return tarBuffer;
}

/** Validates a raw tar buffer before any container or device mutation. */
export async function validateTarBuffer(tarBuffer: Buffer, options: ValidateTarOptions = {}): Promise<Buffer> {
  if (tarBuffer.length === 0) return tarBuffer;
  assertRawTar(tarBuffer);
  const extractor = options.extractor ?? 'node-tar';
  const caseInsensitive = extractor === 'node-tar';
  const symlinkKeys = new Set<string>();
  const symlinkTargets: string[] = [];
  const protectedKeys = buildKeySet(options.protectedPaths, caseInsensitive);
  const requireDirKeys = buildKeySet(options.requireDirs, caseInsensitive);
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  let totalBytes = 0;

  try {
    for await (const entry of entries(tarBuffer, { strict: true })) {
      const rel = normalizeEntryPath(entry.path);
      if (!ALLOWED_TAR_TYPES.has(entry.type)) {
        throw invalidState(`session state archive contains unsupported entry type "${entry.type}"`);
      }
      if (extractor === 'node-tar' && !canExtract(entry)) {
        throw invalidState(entry.type === 'SymbolicLink'
          ? 'session state archive contains an unsafe symlink'
          : 'session state archive contains an invalid path');
      }
      if (rel === '' && entry.type === 'Directory') {
        await entry.bytes();
        continue;
      }
      if (!isSafeRelativePath(rel)) {
        throw invalidState('session state archive contains an invalid path');
      }
      if (matchesPrefix(rel, protectedKeys, caseInsensitive)) {
        throw invalidState('session state archive attempts to write a protected container path');
      }
      if (requireDirKeys.has(normalizeKey(rel, caseInsensitive)) && entry.type !== 'Directory') {
        throw invalidState('session state archive must not replace required directory');
      }
      if (extractor === 'toybox' && entry.type === 'Directory' && ((entry.mode ?? 0) & 0o300) !== 0o300) {
        throw invalidState('Android session state directories must be writable and searchable by the app');
      }
      if (entry.type === 'SymbolicLink') {
        const target = entry.linkpath ?? '';
        const resolved = internalSymlinkTarget(rel, target, protectedKeys, caseInsensitive);
        if (resolved === undefined) {
          throw invalidState('session state archive contains an unsafe symlink');
        }
        if (extractor === 'node-tar') {
          symlinkKeys.add(normalizeKey(rel, true));
          symlinkTargets.push(resolved);
        } else if (Buffer.byteLength(rel) > TOYBOX_USTAR_MAX_BYTES || Buffer.byteLength(target) > TOYBOX_USTAR_MAX_BYTES) {
          throw invalidState('session state archive symlink exceeds Android ustar length limit');
        }
      }
      totalBytes += entry.size;
      if (totalBytes > maxUncompressed) {
        throw invalidState('session state archive exceeds the session state limit');
      }
      await entry.bytes();
    }
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw invalidState('session state archive is invalid');
  }
  if (symlinkTargets.some((target) => matchesPrefix(target, symlinkKeys, true))) {
    throw invalidState('session state archive contains a symlink chain');
  }
  return tarBuffer;
}

/** Clears non-preserved entries in `destDir` and extracts a validated tar buffer via `node-tar`. */
export async function unpackDirectory(destDir: string, tarBuffer: Buffer | undefined, options: UnpackDirectoryOptions = {}): Promise<void> {
  const canonicalRoot = realpathSync.native(destDir);
  const preserveKeys = buildKeySet(options.preserve, true);
  const clearKeys = buildKeySet(new Set(options.clearDirs ?? []), true);

  for (const name of readdirSync(canonicalRoot)) {
    const key = normalizeKey(name, true);
    if (preserveKeys.has(key)) continue;
    const childAbs = path.join(canonicalRoot, name);
    if (clearKeys.has(key)) {
      const stat = lstatOrUndefined(childAbs);
      if (stat?.isDirectory()) {
        chmodSync(childAbs, 0o700);
        for (const grand of readdirSync(childAbs)) removeTreeSafe(path.join(childAbs, grand));
        continue;
      }
    }
    removeTreeSafe(childAbs);
  }

  if (tarBuffer !== undefined && tarBuffer.length > 0) {
    try {
      await extract({
        input: tarBuffer,
        cwd: canonicalRoot,
        strict: true,
        unlink: true,
        preservePaths: false,
        chmod: true,
      });
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw invalidState('could not unpack session state archive');
    }
  }

  for (const rel of options.ensureDirs ?? []) {
    mkdirSync(path.join(canonicalRoot, rel), { recursive: true });
  }
}

/** Validates an Android `adb shell tar` capture stream and re-packs safe entries (dropping external symlinks on capture). */
export async function canonicalizeAndroidTar(rawTar: Buffer): Promise<Buffer> {
  if (rawTar.length === 0) return Buffer.alloc(0);
  assertRawTar(rawTar);
  const protectedKeys = buildKeySet(ANDROID_PROTECTED_PATHS, false);
  const cleanEntries: WriteEntry[] = [];
  const regularFiles = new Map<string, Buffer>();
  let totalBytes = 0;

  for await (const entry of entries(rawTar, { strict: true })) {
    const rel = normalizeEntryPath(entry.path);
    const bytes = await entry.bytes();
    if (rel === '' && entry.type === 'Directory') continue;
    const type = entry.type === 'Link' ? 'File' : entry.type;
    if ((type !== 'File' && type !== 'Directory' && type !== 'SymbolicLink') || !isSafeRelativePath(rel) || matchesPrefix(rel, protectedKeys, false)) {
      throw invalidState('Android tar contains an invalid entry');
    }
    let body: Buffer | undefined;
    if (entry.type === 'Link') {
      body = regularFiles.get(normalizeEntryPath(entry.linkpath ?? ''));
      if (!body) throw invalidState('Android tar hard link must point to an earlier regular file');
    } else if (entry.type === 'File') {
      body = Buffer.from(bytes);
      regularFiles.set(rel, body);
    }
    if (entry.type === 'SymbolicLink') {
      const target = entry.linkpath ?? '';
      if (
        internalSymlinkTarget(rel, target, protectedKeys, false) === undefined ||
        Buffer.byteLength(rel, 'utf8') > TOYBOX_USTAR_MAX_BYTES ||
        Buffer.byteLength(target, 'utf8') > TOYBOX_USTAR_MAX_BYTES
      ) {
        continue;
      }
    }
    totalBytes += body?.length ?? 0;
    if (totalBytes > MAX_STATE_UNCOMPRESSED_BYTES) {
      throw invalidState('Android app data exceeds the session state limit');
    }
    cleanEntries.push(
      new WriteEntry(
        {
          path: rel,
          type,
          ...(entry.mode === undefined ? {} : { mode: entry.mode }),
          ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
          ...(entry.type === 'SymbolicLink' && entry.linkpath !== undefined ? { linkpath: entry.linkpath } : {}),
        },
        body,
      ),
    );
  }

  if (cleanEntries.length === 0) return Buffer.alloc(0);
  return readStreamToBuffer(create({ portable: true }, cleanEntries), MAX_STATE_UNCOMPRESSED_BYTES, 'Android app data');
}

/** Validates a raw Android `data.tar` payload before piping to Toybox `tar`. */
export async function validateAndroidTar(tarBuffer: Buffer): Promise<Buffer> {
  if (tarBuffer.length === 0) return Buffer.alloc(0);
  return validateTarBuffer(tarBuffer, {
    protectedPaths: ANDROID_PROTECTED_PATHS,
    extractor: 'toybox',
  });
}
