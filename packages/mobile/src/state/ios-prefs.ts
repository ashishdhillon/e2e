/**
 * Live `cfprefsd` preference export, validation, import, and stale-domain
 * cleanup for local iOS simulator containers and App Groups.
 */

import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { invalidState } from '../support.ts';
import {
  isEnoent,
  isValidPlistName,
  MAX_STATE_UNCOMPRESSED_BYTES,
} from './codec.ts';
import type { CommandExecOptions, StateCommandRunner } from './runner.ts';

const EMPTY_PLIST = /<dict\s*\/>\s*<\/plist>/;

/**
 * Resolves `<containerDir>/Library/Preferences` only when every existing
 * ancestor (`Library`, `Preferences`) is a real directory strictly inside
 * `containerDir` (never following symlinks outside the sandbox). Missing
 * directories are allowed so live unflushed `cfprefsd` domains still export.
 */
function resolveSafeIosPrefsDir(containerDir: string): { readonly prefsDir: string; readonly exists: boolean } | undefined {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(containerDir);
  } catch {
    return undefined;
  }
  let current = canonicalRoot;
  let exists = true;
  for (const segment of ['Library', 'Preferences']) {
    const next = path.join(current, segment);
    if (exists) {
      let stat;
      try {
        stat = lstatSync(next);
      } catch (cause) {
        if (isEnoent(cause)) {
          exists = false;
          current = next;
          continue;
        }
        return undefined;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    }
    current = next;
  }
  if (exists) {
    let canonicalPrefs: string;
    try {
      canonicalPrefs = realpathSync.native(current);
    } catch {
      return undefined;
    }
    if (!canonicalPrefs.startsWith(`${canonicalRoot}${path.sep}`)) return undefined;
    return { prefsDir: canonicalPrefs, exists: true };
  }
  return { prefsDir: current, exists: false };
}

/** True when `plistPath` does not exist yet (cfprefsd-only domain) or is a real regular file (never a symlink). */
function isSafeIosPlistFile(plistPath: string): boolean {
  try {
    const stat = lstatSync(plistPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch (cause) {
    return isEnoent(cause);
  }
}

/** Lists valid, symlink-free `.plist` domain filenames under `<containerDir>/Library/Preferences/`. */
function listContainerPlists(containerDir: string, primaryPlistName: string): Set<string> {
  const names = new Set<string>();
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return names;
  const primaryPath = path.join(resolved.prefsDir, primaryPlistName);
  if (isSafeIosPlistFile(primaryPath)) names.add(primaryPlistName);
  if (!resolved.exists) return names;
  for (const name of readdirSync(resolved.prefsDir)) {
    if (!isValidPlistName(name)) continue;
    if (isSafeIosPlistFile(path.join(resolved.prefsDir, name))) names.add(name);
  }
  return names;
}

/** Validates decoded plist syntax via `plutil -lint -s -` before any container mutation. */
export async function validatePlistMap(
  plists: ReadonlyMap<string, Buffer>,
  label: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  for (const [name, plist] of plists) {
    if (plist.length === 0) {
      throw invalidState(`${label} (${name}) is empty`);
    }
    const lint = await runner.execWithStdin('plutil', ['-lint', '-s', '-'], plist, options);
    if (lint.exitCode !== 0) {
      throw invalidState(`${label} (${name}) is not a valid plist`);
    }
  }
}

/** Exports every sandboxed plist in `<containerDir>/Library/Preferences/` live through `cfprefsd`. */
export async function exportIosContainerPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  limits?: {
    readonly maxUncompressedBytes?: number;
    readonly onUncompressedBytes?: (bytes: number) => void;
  },
): Promise<Map<string, Buffer>> {
  const exported = new Map<string, Buffer>();
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return exported;
  const names = listContainerPlists(containerDir, primaryPlistName);
  let remaining = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  let exportedBytes = 0;
  for (const name of names) {
    const plistPath = path.join(resolved.prefsDir, name);
    if (!isSafeIosPlistFile(plistPath)) continue;
    const result = await runner.execBuffer(
      'xcrun',
      ['simctl', 'spawn', udid, 'defaults', 'export', plistPath, '-'],
      { ...options, maxBytes: Math.max(1024, remaining) },
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim();
      if (/does not exist|not found/i.test(detail)) continue;
      throw new EngineError(
        'ENGINE_FAILURE',
        `could not export iOS preferences "${name}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
        { retryable: false },
      );
    }
    if (result.stdout.length === 0 || EMPTY_PLIST.test(result.stdout.toString('utf8'))) continue;
    if (result.stdout.length > remaining) {
      throw new EngineError('ENGINE_FAILURE', `iOS preferences (${name}) exceeds the session state limit`, {
        retryable: false,
      });
    }
    exported.set(name, result.stdout);
    remaining -= result.stdout.length;
    exportedBytes += result.stdout.length;
  }
  limits?.onUncompressedBytes?.(exportedBytes);
  return exported;
}

/** Imports captured sandboxed plists through `cfprefsd` after unpacking the container. */
export async function importIosContainerPreferences(
  udid: string,
  containerDir: string,
  capturedPlists: ReadonlyMap<string, Buffer>,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  if (capturedPlists.size === 0) return;
  let resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) {
    throw invalidState('iOS container Library/Preferences is not a safe directory');
  }
  if (!resolved.exists) {
    const canonicalRoot = realpathSync.native(containerDir);
    let current = canonicalRoot;
    let restoredLibMode: { readonly dir: string; readonly mode: number } | undefined;
    try {
      for (const segment of ['Library', 'Preferences']) {
        const next = path.join(current, segment);
        let stat;
        try {
          stat = lstatSync(next);
        } catch (cause) {
          if (isEnoent(cause)) {
            mkdirSync(next, { mode: 0o755 });
            current = next;
            continue;
          }
          throw cause;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw invalidState('iOS container Library/Preferences is not a safe directory');
        }
        if (segment === 'Library' && (stat.mode & 0o700) !== 0o700) {
          restoredLibMode = { dir: next, mode: stat.mode & 0o777 };
          chmodSync(next, (stat.mode & 0o777) | 0o700);
        }
        current = next;
      }
    } finally {
      if (restoredLibMode !== undefined) {
        chmodSync(restoredLibMode.dir, restoredLibMode.mode);
      }
    }
    resolved = resolveSafeIosPrefsDir(containerDir);
    if (resolved === undefined || !resolved.exists) {
      throw invalidState('iOS container Library/Preferences is not a safe directory');
    }
  }
  const prefsDir = resolved.prefsDir;
  for (const [name, plist] of capturedPlists) {
    const plistPath = path.join(prefsDir, name);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${name}" is not a regular file`);
    }
    const imported = await runner.execWithStdin('xcrun', ['simctl', 'spawn', udid, 'defaults', 'import', plistPath, '-'], plist, options);
    if (imported.exitCode !== 0) {
      const detail = imported.stderr.trim();
      throw new EngineError(
        'ENGINE_FAILURE',
        `could not restore iOS preferences "${name}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
        { retryable: false },
      );
    }
  }
}

/** Delete stale domains before unpacking so failed deletes remain discoverable on retry. */
export async function clearStaleIosPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  capturedPlists?: ReadonlyMap<string, Buffer>,
): Promise<void> {
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return;
  for (const staleName of listContainerPlists(containerDir, primaryPlistName)) {
    if (capturedPlists?.has(staleName)) continue;
    const plistPath = path.join(resolved.prefsDir, staleName);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${staleName}" is not a regular file`);
    }
    const deleted = await runner.execText('xcrun', ['simctl', 'spawn', udid, 'defaults', 'delete', plistPath], options);
    if (deleted.exitCode !== 0 && !/does not exist|not found/i.test(deleted.stderr)) {
      const detail = deleted.stderr.trim();
      throw new EngineError(
        'ENGINE_FAILURE',
        `could not clear stale iOS preferences "${staleName}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
        { retryable: false },
      );
    }
  }
}
