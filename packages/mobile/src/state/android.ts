/**
 * Local Android emulator/device session state capture, restore, and cleanup
 * over `adb shell -T` (`run-as` for debuggable builds, `root`/`su 0` fallback
 * with `chown -hR` + `restorecon -RD .`, without `pm clear` so Android Keystore
 * keys and runtime permissions stay intact).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { EngineError, type EngineStorageData } from '@e2e-dev/core/engine';
import { invalidState, unsupported } from '../support.ts';
import { MAX_STATE_UNCOMPRESSED_BYTES, packMobileStateBlob } from './codec.ts';
import { installBeforeRestoreHint, type CommandExecOptions, type MobileStateContext, type StateCommandRunner } from './runner.ts';
import { canonicalizeAndroidTar, validateAndroidTar } from './archive.ts';

/** Decoded Android app state extracted from the `.tar.gz` `EngineStorageData` Blob. */
export interface AndroidAppStateData {
  readonly platform: 'android';
  readonly appId: string;
  readonly dataTar: Buffer;
}

type AndroidAccessMode = 'run-as' | 'root' | 'su-root';

const ADB_TRANSPORT_FAILURE =
  /device.*not found|device offline|unauthorized|no devices|protocol fault|closed|cannot connect|more than one/i;

/**
 * POSIX sh snippet that archives persisted entries in the current app data
 * directory, prefixing every argument with `./` so filenames starting with `-`
 * can never inject tar options, skipping caches, native `lib`, and racy SQLite
 * `-shm` files, and preserving stderr + exit codes.
 */
const ANDROID_CAPTURE_BODY =
  'set --; for e in * .[!.]* ..?*; do [ -e "$e" ] || [ -L "$e" ] || continue; case "$e" in cache|code_cache|lib) continue;; esac; set -- "$@" "./$e"; done; if [ $# -gt 0 ]; then tar -cf - --exclude="*-shm" -- "$@"; fi';

/**
 * POSIX sh snippet that wipes persisted and cached entries in the current app
 * data directory while keeping `lib`. Restores owner `rwx` on real subtrees
 * (never following symlinks) before `rm -rf` so read-only (`0555`) directories
 * created by the app clean up cleanly under `run-as`.
 */
const ANDROID_CLEAR_BODY =
  'for e in * .[!.]* ..?*; do [ -e "$e" ] || [ -L "$e" ] || continue; case "$e" in lib) continue;; esac; [ -L "./$e" ] || find "./$e" -type d -exec chmod u+rwx {} \\; 2>/dev/null || true; rm -rf -- "./$e" || exit $?; done';

/**
 * Resolves the `adb` binary in agent-device's order (`ANDROID_SDK_ROOT`,
 * `ANDROID_HOME`, standard OS SDK location, then `PATH`), avoiding adb server
 * restarts from mismatched SDK versions.
 */
function resolveAdbBinary(env: Readonly<Record<string, string | undefined>>, hostPlatform: NodeJS.Platform): string {
  const name = hostPlatform === 'win32' ? 'adb.exe' : 'adb';
  const candidates: string[] = [];
  for (const key of ['ANDROID_SDK_ROOT', 'ANDROID_HOME'] as const) {
    const sdk = env[key];
    if (sdk !== undefined && sdk.trim() !== '') {
      candidates.push(path.join(sdk, 'platform-tools', name));
    }
  }
  const home = env.HOME && env.HOME.trim() !== '' ? env.HOME : homedir();
  if (hostPlatform === 'darwin') {
    candidates.push(path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', name));
  } else if (hostPlatform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData !== undefined && localAppData.trim() !== '') {
      candidates.push(path.join(localAppData, 'Android', 'Sdk', 'platform-tools', name));
    }
  } else {
    candidates.push(path.join(home, 'Android', 'Sdk', 'platform-tools', name));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

async function assertAndroidInstalled(
  adb: string,
  serial: string,
  appId: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  hasAppPath: boolean | undefined,
): Promise<void> {
  const result = await runner.execText(adb, ['-s', serial, 'shell', 'pm', 'path', appId], options);
  if (result.exitCode === 0 && result.stdout.includes('package:')) return;
  const detail = result.stderr.trim();
  if (
    ADB_TRANSPORT_FAILURE.test(detail) ||
    (result.exitCode !== 0 && detail !== '' && !/unknown package|not found/i.test(detail))
  ) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not reach Android device ${serial} while checking "${appId}"${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }
  throw invalidState(`app "${appId}" is not installed on Android device ${serial}${installBeforeRestoreHint(hasAppPath)}`);
}

async function probeAndroidAccess(
  adb: string,
  serial: string,
  appId: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<AndroidAccessMode> {
  const user = await runner.execText(adb, ['-s', serial, 'shell', 'am', 'get-current-user'], options);
  if (user.exitCode !== 0 || user.stdout.trim() !== '0') {
    throw unsupported('Android session storage requires user 0 to be active');
  }
  const runAs = await runner.execText(adb, ['-s', serial, 'shell', 'run-as', appId, 'pwd'], options);
  if (runAs.exitCode === 0 && !/not debuggable|is unknown|permission denied/i.test(`${runAs.stdout}\n${runAs.stderr}`)) {
    return 'run-as';
  }
  const directRoot = await runner.execText(adb, ['-s', serial, 'shell', 'id', '-u'], options);
  if (directRoot.exitCode === 0 && directRoot.stdout.trim() === '0') {
    return 'root';
  }
  const suRoot = await runner.execText(adb, ['-s', serial, 'shell', 'su', '0', 'id', '-u'], options);
  if (suRoot.exitCode === 0 && suRoot.stdout.trim() === '0') {
    return 'su-root';
  }
  throw unsupported(
    `cannot access app data for "${appId}" on Android device ${serial}: the app is not debuggable and the device does not grant root shell access; use a debuggable build or a rooted/Google APIs emulator`,
  );
}

function androidRootDirPrefix(appId: string): string {
  return `DIR=/data/user/0/${appId}; [ -d "$DIR" ] || DIR=/data/data/${appId}; cd "$DIR"`;
}

function wrapAndroidCommand(mode: AndroidAccessMode, appId: string, body: string): string {
  if (mode === 'run-as') {
    return `run-as ${appId} sh -c '${body}'`;
  }
  // Guard with `|| exit 1;` so a failed `cd` never runs multi-statement bodies in `/` as root.
  const full = `${androidRootDirPrefix(appId)} || exit 1; ${body}`;
  return mode === 'root' ? `sh -c '${full}'` : `su 0 sh -c '${full}'`;
}

/** Captures the persisted app data of a local Android emulator or device. */
export async function captureAndroidState(
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
): Promise<EngineStorageData> {
  const adb = resolveAdbBinary(context.env, runner.hostPlatform);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  await assertAndroidInstalled(adb, context.deviceId, context.appId, runner, execOpts, false);
  const mode = await probeAndroidAccess(adb, context.deviceId, context.appId, runner, execOpts);
  context.onMutate?.();
  // Stop the app before tarring so SQLite databases and their -wal files form one crash-consistent snapshot.
  await forceStopAndroidApp(adb, context.deviceId, context.appId, 'before session capture', runner, execOpts);
  context.onAppStopped?.(context.appId);

  const cmd = wrapAndroidCommand(mode, context.appId, ANDROID_CAPTURE_BODY);
  // Use `shell -T` (adb shell v2): binary-clean stdout, separate stderr, and real remote exit codes.
  const result = await runner.execBuffer(adb, ['-s', context.deviceId, 'shell', '-T', cmd], {
    ...execOpts,
    maxBytes: MAX_STATE_UNCOMPRESSED_BYTES,
  });
  if (result.exitCode !== 0) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not capture Android app data for "${context.appId}" on device ${context.deviceId}${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim()}`}`,
      { retryable: false },
    );
  }
  let canonicalTar: Buffer = Buffer.alloc(0);
  if (result.stdout.length > 0) {
    try {
      // Canonicalize captured tar and omit unsafe external symlinks (matching iOS `packDirectory`).
      canonicalTar = await canonicalizeAndroidTar(result.stdout);
    } catch (cause) {
      const reason = cause instanceof Error ? `: ${cause.message}` : '';
      throw new EngineError(
        'ENGINE_FAILURE',
        `captured Android app data for "${context.appId}" on device ${context.deviceId} was not a valid tar archive${reason}`,
        { retryable: false },
      );
    }
  }
  const files = canonicalTar.length === 0 ? [] : [{ path: 'data.tar', data: canonicalTar }];
  return packMobileStateBlob({ platform: 'android', appId: context.appId }, files);
}

/** Validates and replaces a local Android emulator/device's persisted app data from `data`. */
export async function restoreAndroidState(
  data: AndroidAppStateData,
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
): Promise<void> {
  // Validate every tar entry before stopping the app or touching device data.
  const tarBuffer = await validateAndroidTar(data.dataTar);
  const adb = resolveAdbBinary(context.env, runner.hostPlatform);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  await assertAndroidInstalled(adb, context.deviceId, context.appId, runner, execOpts, context.hasAppPath);
  const mode = await probeAndroidAccess(adb, context.deviceId, context.appId, runner, execOpts);

  await forceStopAndroidApp(adb, context.deviceId, context.appId, 'before session restore', runner, execOpts);
  context.onAppStopped?.(context.appId);

  let owner: string | undefined;
  if (mode !== 'run-as') {
    const statCmd = wrapAndroidCommand(mode, context.appId, 'stat -c "%u:%g" .');
    const statResult = await runner.execText(adb, ['-s', context.deviceId, 'shell', statCmd], execOpts);
    const parsedOwner = statResult.stdout.trim();
    if (statResult.exitCode !== 0 || !/^\d+:\d+$/.test(parsedOwner)) {
      const detail = statResult.stderr.trim();
      throw new EngineError(
        'ENGINE_FAILURE',
        `could not determine app data owner for "${context.appId}" on device ${context.deviceId}${detail === '' ? '' : `: ${detail}`}`,
        { retryable: false },
      );
    }
    owner = parsedOwner;
  }

  context.onMutate?.();

  const clearCmd = wrapAndroidCommand(mode, context.appId, ANDROID_CLEAR_BODY);
  const cleared = await runner.execText(adb, ['-s', context.deviceId, 'shell', clearCmd], execOpts);
  if (cleared.exitCode !== 0) {
    const detail = cleared.stderr.trim();
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not clear existing Android app data for "${context.appId}" on device ${context.deviceId}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }

  if (tarBuffer.length === 0) return;

  const extractCmd =
    mode === 'run-as'
      ? `run-as ${context.appId} tar -xof -`
      : wrapAndroidCommand(mode, context.appId, 'tar -xof -');
  const extracted = await runner.execWithStdin(adb, ['-s', context.deviceId, 'shell', '-T', extractCmd], tarBuffer, execOpts);
  if (extracted.exitCode !== 0) {
    const detail = extracted.stderr.trim();
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not restore Android app data for "${context.appId}" on device ${context.deviceId}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }

  if (owner !== undefined) {
    // `-D` enables relabeling `/data/data` descendants in Android libselinux.
    const fixPermsCmd = wrapAndroidCommand(
      mode,
      context.appId,
      `for e in * .[!.]* ..?*; do [ -e "$e" ] || [ -L "$e" ] || continue; case "$e" in lib) continue;; esac; chown -hR ${owner} -- "./$e" || exit $?; done; restorecon -RD .`,
    );
    const fixed = await runner.execText(adb, ['-s', context.deviceId, 'shell', fixPermsCmd], execOpts);
    if (fixed.exitCode !== 0) {
      const detail = fixed.stderr.trim();
      throw new EngineError(
        'ENGINE_FAILURE',
        `could not restore file ownership for "${context.appId}" on device ${context.deviceId}${detail === '' ? '' : `: ${detail}`}`,
        { retryable: false },
      );
    }
  }
}

/** Clears persisted app data on a local Android emulator/device after a dirty attempt. */
export async function clearAndroidState(
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
): Promise<void> {
  const adb = resolveAdbBinary(context.env, runner.hostPlatform);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  try {
    await assertAndroidInstalled(adb, context.deviceId, context.appId, runner, execOpts, false);
  } catch (cause) {
    if (cause instanceof EngineError && cause.code === 'INVALID_STATE') {
      // The test uninstalled the app, which already removed its data directory.
      return;
    }
    throw cause;
  }
  const mode = await probeAndroidAccess(adb, context.deviceId, context.appId, runner, execOpts);
  await forceStopAndroidApp(adb, context.deviceId, context.appId, 'during session cleanup', runner, execOpts);
  const clearCmd = wrapAndroidCommand(mode, context.appId, ANDROID_CLEAR_BODY);
  const cleared = await runner.execText(adb, ['-s', context.deviceId, 'shell', clearCmd], execOpts);
  if (cleared.exitCode !== 0) {
    const detail = cleared.stderr.trim();
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not clear restored Android app data for "${context.appId}" on device ${context.deviceId}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }
}

async function forceStopAndroidApp(
  adb: string,
  deviceId: string,
  appId: string,
  phase: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  const stop = await runner.execText(adb, ['-s', deviceId, 'shell', 'am', 'force-stop', '--user', '0', appId], options);
  if (stop.exitCode !== 0) {
    const detail = stop.stderr.trim();
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not stop Android app "${appId}" on device ${deviceId} ${phase}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }
}
