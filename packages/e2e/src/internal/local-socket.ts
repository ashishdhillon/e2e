/**
 * Shared local-IPC primitives for background processes (`e2e run --step` and
 * `e2e session`): user-private directory creation/verification, socket probing,
 * exclusive lockfile claiming, and line-delimited JSON reading.
 */

import fs from 'node:fs';
import net, { type Socket } from 'node:net';
import type { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

/** A claim lock older than this was left by a process killed mid-claim. */
const STALE_LOCK_MS = 10_000;

/** True while `lockPath` exists and is younger than `STALE_LOCK_MS` (a peer is actively claiming). */
export function isLockFresh(lockPath: string): boolean {
  const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
  return stat !== undefined && Date.now() - stat.mtimeMs < STALE_LOCK_MS;
}

/**
 * Ensures `dir` exists with mode `0o700` and, on POSIX, verifies it is a
 * real directory owned by the current user with no group/other permissions.
 */
export function ensurePrivateDir(dir: string): string {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'ENOTDIR') throw cause;
    throw new ConfigurationError('POLICY_DENIED', `${dir} must be a directory, and a file is in the way; remove it or choose another path and run again`, { cause });
  }
  const uid = process.getuid?.();
  if (uid !== undefined) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      throw new ConfigurationError(
        'POLICY_DENIED',
        `${dir} must be a directory only you can open (mode 0700); remove it or fix its permissions and run again`,
      );
    }
  }
  return dir;
}

/** Probes whether a process is currently listening on `socket`. */
export function isSocketListening(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = net.connect(socket, () => {
      connection.end();
      resolve(true);
    });
    connection.on('error', () => resolve(false));
  });
}

/** Removes a POSIX socket file; Windows named pipes vanish with their process. */
function removeSocket(socket: string): void {
  if (process.platform !== 'win32') fs.rmSync(socket, { force: true });
}

export interface ClaimSocketMessages {
  readonly busy: string;
  readonly staleLock: (lockPath: string) => string;
}

/** Steps a caller runs while it holds the claim lock. */
export interface ClaimSocketHooks {
  /** Whether a peer already serves this address on another socket, which `listen` cannot detect (a per-process named pipe). */
  readonly occupied?: (() => Promise<boolean>) | undefined;
  /** Runs once listening, before the lock is released, so peers that wait on the lock see what it records. */
  readonly claimed?: (() => void) | undefined;
}

/**
 * Listens on `address.socket` under an exclusive `address.lock` file so two
 * processes starting concurrently over a dead socket cannot race. Removes the
 * socket on process exit if the server is still listening; otherwise
 * `server.close()` unlinks it.
 */
export async function claimSocket(
  server: net.Server,
  address: { readonly socket: string; readonly lock: string },
  messages: ClaimSocketMessages,
  hooks: ClaimSocketHooks = {},
): Promise<void> {
  const busy = (cause: unknown): ConfigurationError =>
    new ConfigurationError('RUNNER_BUSY', messages.busy, { cause });
  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const onError = (cause: Error): void => {
        server.off('listening', onListening);
        reject(cause);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(address.socket);
    });

  let held: number;
  try {
    held = fs.openSync(address.lock, 'wx', 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    // Never removed here: two starters that both found it stale could both take it.
    const made = fs.statSync(address.lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - made < STALE_LOCK_MS) throw busy(cause);
    throw new ConfigurationError('RUNNER_BUSY', messages.staleLock(address.lock), { cause });
  }

  try {
    if ((await hooks.occupied?.()) === true) throw busy(undefined);
    try {
      await listen();
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw cause;
      if (process.platform === 'win32' || (await isSocketListening(address.socket))) throw busy(cause);
      removeSocket(address.socket);
      await listen();
    }
    hooks.claimed?.();
  } finally {
    fs.closeSync(held);
    fs.rmSync(address.lock, { force: true });
  }

  const removeOnExit = (): void => {
    if (server.listening) removeSocket(address.socket);
  };
  process.once('exit', removeOnExit);
  server.once('close', () => process.off('exit', removeOnExit));
}

/** One JSON message `schema` reads, or undefined when the line is not one. */
export function parseLine<T>(line: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.parse(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Delivers complete lines even when split across chunks. Return false from receive to stop reading. */
export function readSocketLines(socket: Socket, receive: (line: string, buffered: string) => boolean): void {
  let buffer = '';
  socket.setEncoding('utf8');

  const read = (chunk: string): void => {
    buffer += chunk;

    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);

      if (receive(line, buffer)) {
        continue;
      }

      socket.off('data', read);
      return;
    }
  };

  socket.on('data', read);
}
