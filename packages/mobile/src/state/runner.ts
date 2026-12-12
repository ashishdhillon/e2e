/**
 * Host tool subprocess runner and operation timeout/abort plumbing used by the
 * built-in local iOS simulator and Android emulator state backends.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import type { MobilePlatform } from '../options.ts';
import { isValidSqliteDatabase, MAX_STATE_UNCOMPRESSED_BYTES, SQLITE_BACKUP_PREFIX } from './codec.ts';

/** Result of one host subprocess command. */
export interface CommandTextResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Result of one host subprocess command returning raw bytes on stdout. */
export interface CommandBufferResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** Options for host subprocess execution. */
export interface CommandExecOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly cwd?: string;
  readonly maxBytes?: number;
}

/**
 * Host tool execution seam used by the built-in local mobile state backends.
 * Production runs `xcrun`, `plutil`, `sqlite3`, and `adb`; unit tests script
 * this seam directly so every platform path runs on any OS without a real device.
 */
export interface StateCommandRunner {
  readonly hostPlatform: NodeJS.Platform;
  execText(file: string, args: readonly string[], options: CommandExecOptions): Promise<CommandTextResult>;
  execBuffer(file: string, args: readonly string[], options: CommandExecOptions): Promise<CommandBufferResult>;
  execWithStdin(file: string, args: readonly string[], stdin: Buffer, options: CommandExecOptions): Promise<CommandTextResult>;
  backupSqlite(dbPath: string, options: CommandExecOptions): Promise<Buffer | undefined>;
}

/** Context passed to local mobile state capture, restore, and cleanup operations. */
export interface MobileStateContext {
  readonly platform: MobilePlatform;
  readonly deviceId: string;
  readonly deviceKind?: string | undefined;
  readonly appId: string;
  readonly hasAppPath?: boolean | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runner?: StateCommandRunner | undefined;
  /** Schedule cleanup after capture preflight or immediately before the first restore write. */
  readonly onMutate?: () => void;
}

/** Default production command runner backed by `node:child_process`. */
export const defaultStateCommandRunner: StateCommandRunner = {
  hostPlatform: process.platform,
  async execText(file, args, options) {
    const result = await spawnCollect(file, args, undefined, options);
    return { exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr };
  },
  execBuffer(file, args, options) {
    return spawnCollect(file, args, undefined, options);
  },
  async execWithStdin(file, args, stdin, options) {
    const result = await spawnCollect(file, args, stdin, options);
    return { exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr };
  },
  async backupSqlite(dbPath, options) {
    if (!existsSync(dbPath)) return undefined;
    // Stage the online backup inside the database's own parent directory (mode 0o600), never in shared /tmp.
    const parentDir = path.dirname(dbPath);
    const backupName = `${SQLITE_BACKUP_PREFIX}${randomBytes(6).toString('hex')}.db`;
    const backupPath = path.join(parentDir, backupName);
    let created = false;
    try {
      const fd = openSync(backupPath, 'wx', 0o600);
      closeSync(fd);
      created = true;
      const result = await spawnCollect(
        'sqlite3',
        [dbPath, '-cmd', '.timeout 5000', `.backup ${backupName}`],
        undefined,
        { ...options, cwd: parentDir },
      );
      if (result.exitCode !== 0) {
        if (!existsSync(dbPath)) return undefined;
        const detail = result.stderr.trim();
        throw new EngineError(
          'ENGINE_FAILURE',
          `sqlite3 backup failed for "${path.basename(dbPath)}"${detail === '' ? '' : `: ${detail}`}`,
          { retryable: false },
        );
      }
      if (!existsSync(backupPath)) {
        throw new EngineError('ENGINE_FAILURE', `sqlite3 backup produced no output for "${path.basename(dbPath)}"`, {
          retryable: false,
        });
      }
      const maxBytes = options.maxBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
      const backupSize = (await stat(backupPath)).size;
      if (backupSize > maxBytes) {
        throw new EngineError(
          'ENGINE_FAILURE',
          `SQLite database "${path.basename(dbPath)}" exceeds the session state size limit`,
          { retryable: false },
        );
      }
      let data = await readFile(backupPath);
      if (!isValidSqliteDatabase(data)) {
        throw new EngineError('ENGINE_FAILURE', `sqlite3 backup for "${path.basename(dbPath)}" was not a valid SQLite database`, {
          retryable: false,
        });
      }
      // A `.backup` of a WAL-mode database preserves header version 2/2 (WAL)
      // with no `-shm` file; SQLite refuses `SQLITE_OPEN_READONLY` on a WAL DB
      // without `-shm` (`SQLITE_CANTOPEN`). Switching the standalone backup copy
      // to rollback journal mode (`DELETE`) lets restored apps open read-only on
      // first launch while keeping all committed WAL rows intact.
      if (data.length >= 20 && (data[18] === 2 || data[19] === 2)) {
        const modeResult = await spawnCollect('sqlite3', [backupPath, 'PRAGMA journal_mode=DELETE;'], undefined, {
          ...options,
          cwd: parentDir,
        });
        if (modeResult.exitCode !== 0 || modeResult.stdout.toString().trim().toLowerCase() !== 'delete' || (await stat(backupPath)).size > maxBytes) {
          throw new EngineError('ENGINE_FAILURE', `could not switch SQLite backup for "${path.basename(dbPath)}" to DELETE journal mode`, { retryable: false });
        }
        data = await readFile(backupPath);
        if (!isValidSqliteDatabase(data) || data[18] !== 1 || data[19] !== 1) {
          throw new EngineError('ENGINE_FAILURE', `invalid rollback journal backup for "${path.basename(dbPath)}"`, { retryable: false });
        }
      }
      return data;
    } finally {
      if (created) {
        for (const suffix of ['', '-journal', '-wal', '-shm']) {
          rmSync(`${backupPath}${suffix}`, { force: true });
        }
      }
    }
  },
};

/** Spawns a child process, streams optional stdin, bounds stdout bytes, and aborts cleanly on `signal`. */
function spawnCollect(
  file: string,
  args: readonly string[],
  stdin: Buffer | undefined,
  options: CommandExecOptions,
): Promise<CommandBufferResult> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(abortReason(options.signal));
      return;
    }
    const maxBytes = options.maxBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: childEnv(options.env),
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      outcome();
    };

    const onAbort = (): void => {
      child.kill('SIGKILL');
      finish(() => reject(abortReason(options.signal)));
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        child.kill('SIGKILL');
        finish(() =>
          reject(
            new EngineError(
              'ENGINE_FAILURE',
              `command "${file}" output exceeded the ${Math.floor(maxBytes / (1024 * 1024))} MiB session state limit`,
              { retryable: false },
            ),
          ),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (error) => {
      finish(() =>
        reject(
          new EngineError('ENGINE_FAILURE', `failed to launch "${file}": ${error.message}`, {
            retryable: false,
            cause: error,
          }),
        ),
      );
    });

    child.on('close', (code) => {
      finish(() =>
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        }),
      );
    });

    if (stdin !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => {
        // Broken pipe when the child exits early; the close handler reports the exit code.
      });
      child.stdin.end(stdin);
    }
  });
}

function childEnv(env: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

/** Guidance appended when an app is not yet installed before a session restore runs. */
export function installBeforeRestoreHint(hasAppPath: boolean | undefined): string {
  return hasAppPath === true
    ? '; session restore runs before context.installApp() fixtures, so install the app on each worker device beforehand'
    : '';
}
