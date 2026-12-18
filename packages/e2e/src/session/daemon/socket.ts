/**
 * Session daemon addressing and metadata indexing on top of the shared local
 * socket primitives (`internal/local-socket.ts`).
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { discoverConfig } from '../../config/load.ts';
import { ensurePrivateDir } from '../../internal/local-socket.ts';

/** The scope a session daemon serves: its config file path, or its working directory when configless. */
export interface SessionScope {
  /** Absolute canonical key hashed for the socket name (config file path, or resolved cwd). */
  readonly scope: string;
  /** Discovered config path, if any. */
  readonly configPath: string | undefined;
}

/** Files for one daemon scope, deterministic per scope so concurrent starters serialize on `lock`. */
export interface SessionAddress {
  readonly id: string;
  readonly dir: string;
  readonly lock: string;
  readonly meta: string;
  readonly log: string;
}

const META_SUFFIX = '.meta.json';
const SCOPE_ID = /^[0-9a-f]{16}$/;
const WINDOWS_PIPE_PREFIX = String.raw`\\.\pipe\e2e-session-`;

const DaemonMetaSchema = z.object({
  id: z.string().regex(SCOPE_ID),
  pid: z.number().int().positive(),
  version: z.string().min(1),
  socket: z.string().min(1),
  token: z.string().min(1),
  cwd: z.string().min(1),
  scope: z.string().min(1),
  log: z.string().min(1),
  startedAt: z.string().min(1),
  /** How many sessions the daemon holds open at once. */
  maxSessions: z.number().int().positive(),
  sessions: z.array(z.string()).readonly(),
});

export type DaemonMeta = z.infer<typeof DaemonMetaSchema>;

/** Resolves the daemon scope from `cwd` and optional `--config`: config file path when one exists, else `cwd`. */
export function resolveSessionScope(cwd: string, configPath?: string): SessionScope {
  const discovered = discoverConfig(cwd, configPath);
  if (discovered.configPath !== undefined) {
    const resolved = canonicalPath(discovered.configPath);
    return { scope: resolved, configPath: resolved };
  }
  const resolved = canonicalPath(cwd);
  return { scope: resolved, configPath: undefined };
}

/** `target` with symlinks resolved, so every alias of one config or folder names one daemon scope. */
function canonicalPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Returns the user-private directory holding session sockets, metadata, and logs. */
export function ensureSessionDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['E2E_SESSION_DIR'];
  let dir: string;
  if (override !== undefined && override.trim() !== '') {
    dir = path.resolve(override);
  } else if (process.platform === 'win32') {
    dir = path.join(env['LOCALAPPDATA'] ?? os.tmpdir(), 'e2e', 'sessions');
  } else {
    const uid = process.getuid?.();
    dir = path.join(os.tmpdir(), uid === undefined ? 'e2e-session' : `e2e-session-${uid}`);
  }
  return ensurePrivateDir(dir);
}

/** Computes the lock, metadata, and log paths for `scope`. */
export function sessionAddress(scope: string, env: NodeJS.ProcessEnv = process.env): SessionAddress {
  const dir = ensureSessionDir(env);
  const id = createHash('sha256').update(path.resolve(scope)).digest('hex').slice(0, 16);
  return {
    id,
    dir,
    lock: path.join(dir, `${id}.lock`),
    meta: path.join(dir, `${id}${META_SUFFIX}`),
    log: path.join(dir, `${id}-${process.pid}.log`),
  };
}

/**
 * The socket one daemon listens on, which clients read from its metadata. On
 * POSIX it sits inside the private directory. A Windows named pipe lives in a
 * global namespace any local user can open first, so each daemon picks an
 * unguessable name instead of one derived from the scope.
 */
export function daemonSocketPath(address: SessionAddress): string {
  if (process.platform === 'win32') return `${WINDOWS_PIPE_PREFIX}${address.id}-${randomBytes(16).toString('hex')}`;
  return path.join(address.dir, `${address.id}.sock`);
}

/** Generates a 256-bit hex bearer token for daemon IPC authentication. */
export function generateDaemonToken(): string {
  return randomBytes(32).toString('hex');
}

/** Writes daemon metadata atomically with mode 0o600 so readers never see a half-written JSON file. */
export function writeDaemonMeta(metaPath: string, meta: DaemonMeta): void {
  const tmp = `${metaPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, metaPath);
}

/** True when `logPath` is a direct child `<id>-<pid>.log` file inside `dir`. */
function isOwnedLogPath(dir: string, id: string, logPath: string): boolean {
  const resolvedDir = path.resolve(dir);
  const resolvedLog = path.resolve(logPath);
  if (path.dirname(resolvedLog) !== resolvedDir) return false;
  const base = path.basename(resolvedLog);
  return base.startsWith(`${id}-`) && base.endsWith('.log') && /^[\da-f]{16}-\d+\.log$/.test(base);
}

/** True when `socketPath` matches the expected endpoint for `id` inside `dir` (or Windows pipe pattern). */
function isExpectedSocketPath(dir: string, id: string, socketPath: string): boolean {
  if (process.platform === 'win32') {
    return new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\e2e-session-${id}-[0-9a-f]{32}$`).test(socketPath);
  }
  return path.resolve(socketPath) === path.join(path.resolve(dir), `${id}.sock`);
}

/**
 * Reads and validates one daemon metadata file; returns undefined when absent,
 * unreadable, symlinked, or pointing outside its expected scope directory.
 */
export function readDaemonMeta(metaPath: string): DaemonMeta | undefined {
  try {
    const stat = fs.lstatSync(metaPath);
    if (!stat.isFile()) return undefined;
    const raw = fs.readFileSync(metaPath, 'utf8');
    const parsed = DaemonMetaSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    const meta = parsed.data;
    const dir = path.dirname(metaPath);
    if (path.basename(metaPath) !== `${meta.id}${META_SUFFIX}`) return undefined;
    if (!isExpectedSocketPath(dir, meta.id, meta.socket)) return undefined;
    if (!isOwnedLogPath(dir, meta.id, meta.log)) return undefined;
    return meta;
  } catch {
    return undefined;
  }
}

/** One daemon's metadata file, the scope lock beside it, and what it holds. */
export interface DaemonMetaEntry {
  readonly path: string;
  readonly lock: string;
  readonly meta: DaemonMeta;
}

/** Lists every valid daemon metadata entry in `dir`. */
export function listDaemonMetas(dir: string): readonly DaemonMetaEntry[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const metas: DaemonMetaEntry[] = [];
  for (const name of entries) {
    if (!name.endsWith(META_SUFFIX)) continue;
    const full = path.join(dir, name);
    const meta = readDaemonMeta(full);
    if (meta !== undefined) metas.push({ path: full, lock: path.join(dir, `${name.slice(0, -META_SUFFIX.length)}.lock`), meta });
  }
  return metas;
}

/** Finds the daemon metadata entry currently hosting `sessionId`, if any. */
export function findDaemonBySession(dir: string, sessionId: string): DaemonMetaEntry | undefined {
  return listDaemonMetas(dir).find((entry) => entry.meta.sessions.includes(sessionId));
}

/** Whether a process with `pid` exists; one another user owns still counts. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes older crash logs for `id` inside `dir`, keeping `keepLog` if given. */
export function pruneScopeLogs(dir: string, id: string, keepLog?: string): void {
  const keep = keepLog === undefined ? undefined : path.resolve(keepLog);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    if (full === keep || !isOwnedLogPath(dir, id, full)) continue;
    try {
      if (fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true });
    } catch {
      // Ignore races with another daemon cleaning up its own log.
    }
  }
}

/**
 * Removes the same daemon's metadata and verified log under the scope lock.
 * A missing or refused socket proves the daemon is gone even if its PID was
 * reused. For inconclusive failures a live PID keeps its metadata. Only
 * `claimSocket` reclaims the socket itself, under the same lock.
 */
export function pruneStaleMeta(metaPath: string, lockPath: string, expected: DaemonMeta, socketAbsent = false): void {
  let held: number;
  try {
    held = fs.openSync(lockPath, 'wx', 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw cause;
  }
  try {
    const current = readDaemonMeta(metaPath);
    if (current?.token !== expected.token || current.pid !== expected.pid || current.startedAt !== expected.startedAt) return;
    if (socketAbsent || !isPidAlive(current.pid)) {
      fs.rmSync(metaPath, { force: true });
      if (isOwnedLogPath(path.dirname(metaPath), current.id, current.log)) {
        try {
          if (fs.lstatSync(current.log).isFile()) fs.rmSync(current.log, { force: true });
        } catch {
          // Already absent.
        }
      }
    }
  } finally {
    fs.closeSync(held);
    fs.rmSync(lockPath, { force: true });
  }
}
