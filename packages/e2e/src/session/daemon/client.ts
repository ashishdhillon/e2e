/**
 * Local IPC client for `e2e session`: locates or spawns the detached session
 * daemon for a scope, authenticates with the daemon's bearer token, sends one
 * typed request, streams progress notices, and forwards `SIGINT` as a cancel frame.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigurationError, E2EError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { isLockFresh, parseLine, probeSocket, readSocketLines } from '../../internal/local-socket.ts';
import { onBun } from '../../internal/runtime.ts';
import type { SessionInfo } from '../info.ts';
import type { OpenSessionOptions } from '../open-options.ts';
import {
  ensureSessionDir,
  findDaemonBySession,
  isPidAlive,
  listDaemonMetas,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  type DaemonMeta,
  type SessionAddress,
} from './socket.ts';
import {
  ClientHello,
  DaemonReply,
  REPLY_SCHEMAS,
  SESSION_PROTOCOL,
  type DaemonReplyMap,
  type DaemonRequest,
  type DaemonRequestMap,
  type RequestKind,
} from './wire.ts';

const CONNECT_POLL_MS = 50;
const BOOT_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 2_000;
/** How long a daemon may take to answer `hello`; a tool call after it is never bounded by this. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/** Failures from a daemon that went away before it took the request, so asking another daemon cannot run anything twice. */
const unreached = new WeakSet<Error>();
/** Failures from a daemon that accepted a connection but never answered `hello` (e.g. wedged event loop). */
const unresponsive = new WeakSet<Error>();

function unreachedDaemon<T extends Error>(error: T): T {
  unreached.add(error);
  return error;
}

/** True when `cause` was raised because the daemon did not complete the IPC handshake in time. */
export function isUnresponsiveDaemonError(cause: unknown): boolean {
  return cause instanceof Error && unresponsive.has(cause);
}

export interface EnsureDaemonOptions {
  /** The CLI's version, sent in the `hello` of every request. */
  readonly version: string;
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly cliEntry?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RequestOptions {
  readonly onNotice?: ((level: 'info' | 'warning' | 'error', message: string) => void) | undefined;
  readonly onTelemetryDisabled?: (() => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

type ErrorFrame = Extract<DaemonReply, { type: 'error' }>;

/**
 * How a daemon answered an authenticated `hello`: `ready` hands over the
 * connection, `refused` is the error frame it sent, `invalid` sent something
 * that is no reply, `gone` refused or dropped the connection before
 * answering, and `unresponsive` accepted it but never answered.
 */
type Hello =
  | { readonly status: 'ready'; readonly socket: net.Socket; readonly telemetryDisabled: boolean }
  | { readonly status: 'refused'; readonly frame: ErrorFrame }
  | { readonly status: 'invalid' }
  | { readonly status: 'gone'; readonly socketAbsent: boolean; readonly error: Error }
  | { readonly status: 'unresponsive' };

/**
 * Connects to `meta`'s socket and exchanges `hello` within
 * `HANDSHAKE_TIMEOUT_MS`. A `ready` socket has read nothing past the hello
 * reply, and its listeners here stay attached but do nothing, so an error
 * before the caller listens never goes unhandled.
 */
function connectAndHello(meta: DaemonMeta, version: string, signal?: AbortSignal): Promise<Hello> {
  if (signal?.aborted === true) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (hello: Hello | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (hello instanceof Error || hello.status !== 'ready') socket.destroy();
      if (hello instanceof Error) reject(hello);
      else resolve(hello);
    };
    const onAbort = (): void => finish(cancelledError());
    const timer = setTimeout(() => finish({ status: 'unresponsive' }), HANDSHAKE_TIMEOUT_MS);
    const socket = net.connect(meta.socket, () => {
      const hello: ClientHello = { type: 'hello', protocol: SESSION_PROTOCOL, version, token: meta.token };
      socket.write(`${JSON.stringify(hello)}\n`);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('error', (cause: NodeJS.ErrnoException) => {
      const socketAbsent = cause.code === 'ENOENT' || cause.code === 'ECONNREFUSED';
      const error = socketAbsent
        ? new ConfigurationError('NO_SESSION', 'no session daemon is running; run e2e session open first', { cause })
        : new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon connection failed: ${cause.message}`, { cause });
      finish({ status: 'gone', socketAbsent, error });
    });
    socket.once('close', () => {
      finish({ status: 'gone', socketAbsent: false, error: new InfrastructureError('SESSION_DAEMON_FAILED', 'session daemon closed the connection before answering') });
    });
    readSocketLines(socket, (line, buffered) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply === undefined || buffered.trim() !== '') finish({ status: 'invalid' });
      else if (reply.type === 'error') finish({ status: 'refused', frame: reply });
      else if (reply.type === 'hello' && reply.protocol === SESSION_PROTOCOL) {
        finish({ status: 'ready', socket, telemetryDisabled: reply.telemetryDisabled === true });
      } else finish({ status: 'invalid' });
      return false;
    });
  });
}

/** The error an error frame stands for; one refused because the daemon is stopping never reached it. */
function refusal(frame: ErrorFrame): E2EError {
  const refused = new E2EError(frame.category, frame.code, frame.message);
  return frame.stopping === true ? unreachedDaemon(refused) : refused;
}

/**
 * Returns the live daemon for `options.scope`, spawning one if none is running.
 * Safe under concurrent `e2e session open` calls: if a racing starter wins the
 * lock, this client waits for the winning daemon to finish listening and reuses it.
 */
async function ensureDaemon(options: EnsureDaemonOptions, address: SessionAddress, deadline: number): Promise<{ readonly meta: DaemonMeta; readonly reused: boolean }> {
  const existing = readDaemonMeta(address.meta);
  if (existing !== undefined) return { meta: existing, reused: true };

  const serveArgs = [
    'session',
    '__serve',
    '--scope',
    options.scope,
    '--log',
    address.log,
    ...(options.configPath === undefined ? [] : ['--config', options.configPath]),
    ...(options.maxSessions === undefined ? [] : ['--max-sessions', String(options.maxSessions)]),
  ];

  // Append mode so the child's stdout/stderr descriptors and its redacted log sink share O_APPEND and never clobber offset 0.
  let logFd: number;
  try {
    logFd = fs.openSync(address.log, 'a', 0o600);
  } catch (cause) {
    throw new InfrastructureError('SESSION_DAEMON_FAILED', `could not open session daemon log ${address.log}: ${errorMessage(cause)}`, { cause });
  }
  const entry = options.cliEntry ?? process.argv[1]!;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [...process.execArgv, entry, ...serveArgs], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }

  let exitCode: number | undefined;
  let spawnError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code ?? 1;
      resolve();
    });
    child.once('error', (cause) => {
      spawnError = cause;
      exitCode = 2;
      resolve();
    });
  });

  for (;;) {
    if (options.signal?.aborted === true) {
      // A daemon that published its metadata may already serve another client; unused, its startup grace retires it.
      if (readDaemonMeta(address.meta) === undefined) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
        // Remove the empty startup log once the unready child exits (or immediately if already gone).
        await Promise.race([exited, sleep(200)]);
        if (readDaemonMeta(address.meta) === undefined) {
          fs.rmSync(address.log, { force: true });
        }
      }
      child.unref();
      throw cancelledError();
    }

    // A daemon writes its metadata only once it listens, under the scope lock.
    const meta = readDaemonMeta(address.meta);
    if (meta !== undefined) {
      child.unref();
      if (meta.pid !== child.pid) {
        // Another concurrent starter won the claim; remove our temporary log once our child exits.
        void exited.then(() => fs.rmSync(address.log, { force: true }));
        return { meta, reused: true };
      }
      return { meta, reused: false };
    }

    if (exitCode !== undefined) {
      // A peer still claiming the scope publishes its metadata before releasing the lock.
      const peerBooting = spawnError === undefined && isLockFresh(address.lock);
      if (!peerBooting) {
        const log = readAndRemoveLog(address.log).trim();
        if (spawnError === undefined && log.includes('RUNNER_BUSY')) {
          const busy = new ConfigurationError('RUNNER_BUSY', log);
          // With no lock left behind, it lost the claim to a peer that has since stopped too; a stale lock stays until someone removes it.
          throw fs.existsSync(address.lock) ? busy : unreachedDaemon(busy);
        }
        const detail = spawnError !== undefined ? spawnError.message : log;
        if (detail === '') {
          const quit = new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon exited with code ${exitCode} before listening`);
          // A clean exit removes its log: it listened and stopped before this client reached it, as when a peer's failed open emptied it.
          throw exitCode === 0 ? unreachedDaemon(quit) : quit;
        }
        throw new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon failed to start:\n${detail}`);
      }
    }

    if (Date.now() >= deadline) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      const log = readAndRemoveLog(address.log);
      throw new InfrastructureError(
        'SESSION_DAEMON_FAILED',
        log.trim() === '' ? 'session daemon did not start in time' : `session daemon did not start in time:\n${log.trim()}`,
      );
    }

    await (exitCode === undefined ? Promise.race([exited, sleep(CONNECT_POLL_MS)]) : sleep(CONNECT_POLL_MS));
  }
}

function readAndRemoveLog(logPath: string): string {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch {
    return '';
  } finally {
    fs.rmSync(logPath, { force: true });
  }
}

/** The live daemon whose metadata lists `session`, pruning it when confirmed absent. */
async function daemonHosting(session: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DaemonMeta | undefined> {
  const match = findDaemonBySession(ensureSessionDir(env), session);
  if (match === undefined) return undefined;
  const probe = await probeSocket(match.meta.socket, undefined, signal);
  if (probe !== 'absent') return match.meta;
  pruneStaleMeta(match.path, match.lock, match.meta, true);
  return undefined;
}

/**
 * Finds the live daemon for a command (`tools`, `call`, `close`, `list`).
 * A `session` names its daemon wherever it was opened, so `--session <id>`
 * works from any folder, even one whose config files are ambiguous; with an
 * explicit `configPath`, that config's daemon is checked first.
 */
export async function resolveLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}): Promise<DaemonMeta | undefined> {
  const { session, configPath, env, signal } = options;
  if (session !== undefined && configPath === undefined) {
    const owner = await daemonHosting(session, env, signal);
    if (owner !== undefined) return owner;
  }

  const address = sessionAddress(resolveSessionScope(options.cwd, configPath).scope, env);
  const meta = readDaemonMeta(address.meta);
  let local: DaemonMeta | undefined;
  if (meta !== undefined) {
    const probe = await probeSocket(meta.socket, undefined, signal);
    if (probe !== 'absent') local = meta;
    else pruneStaleMeta(address.meta, address.lock, meta, true);
  }

  if (session === undefined || configPath === undefined || local?.sessions.includes(session) === true) return local;
  // The daemon that answers with why the session is not there.
  return (await daemonHosting(session, env, signal)) ?? local;
}

/** Requires a running daemon for `options`, throwing `NO_SESSION` when none is open. */
export async function requireLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}): Promise<DaemonMeta> {
  const meta = await resolveLiveDaemon(options);
  if (meta === undefined) {
    throw new ConfigurationError(
      'NO_SESSION',
      options.session === undefined
        ? 'no session is open; run e2e session open first'
        : `session "${options.session}" is not open; no matching session daemon is running`,
    );
  }
  return meta;
}

/** Sends one typed request to `meta`, handling handshake, notices, and cancellation. */
export async function sendDaemonRequest<K extends RequestKind>(
  meta: DaemonMeta,
  version: string,
  body: DaemonRequestMap[K] & { readonly type: K },
  options: RequestOptions = {},
): Promise<DaemonReplyMap[K]> {
  const hello = await connectAndHello(meta, version, options.signal);
  const socket = authenticatedSocket(hello, meta, options.onTelemetryDisabled);
  return exchange<K>(socket, body, options);
}

/**
 * Force-stops a wedged session daemon (e.g. non-yielding `run_code`) for
 * `e2e session close --all` after re-verifying its metadata record.
 */
export async function killUnresponsiveDaemon(meta: DaemonMeta, env: NodeJS.ProcessEnv): Promise<boolean> {
  const address = sessionAddress(meta.scope, env);
  const current = readDaemonMeta(address.meta);
  if (current?.pid !== meta.pid || current.startedAt !== meta.startedAt || current.token !== meta.token) {
    return false;
  }
  try {
    process.kill(meta.pid, 'SIGKILL');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw cause;
  }
  const deadline = Date.now() + 2_000;
  while (isPidAlive(meta.pid) && Date.now() < deadline) {
    await sleep(50);
  }
  pruneStaleMeta(address.meta, address.lock, meta, true);
  if (process.platform !== 'win32') fs.rmSync(meta.socket, { force: true });
  return true;
}

function authenticatedSocket(hello: Hello, meta: DaemonMeta, onTelemetryDisabled?: () => void): net.Socket {
  switch (hello.status) {
    case 'ready':
      if (hello.telemetryDisabled) onTelemetryDisabled?.();
      return hello.socket;
    case 'refused':
      if (hello.frame.telemetryDisabled === true) onTelemetryDisabled?.();
      throw refusal(hello.frame);
    case 'invalid':
      throw new InfrastructureError('SESSION_DAEMON_PROTOCOL', 'expected handshake reply from the session daemon');
    case 'gone':
      // The request was never written, as when the daemon closed its end mid-hello.
      throw unreachedDaemon(hello.error);
    case 'unresponsive': {
      const err = new InfrastructureError(
        'SESSION_DAEMON_FAILED',
        `session daemon (pid ${meta.pid}) did not complete handshake in time; run e2e session close --all or stop pid ${meta.pid}`,
      );
      unresponsive.add(err);
      throw err;
    }
  }
}

/** Writes `body` on an authenticated `socket` and waits for its reply, streaming notices and forwarding a cancel. */
function exchange<K extends RequestKind>(
  socket: net.Socket,
  body: DaemonRequestMap[K] & { readonly type: K },
  options: RequestOptions & { readonly onAbortedOpen?: ((sessionId: string) => Promise<void>) | undefined },
): Promise<DaemonReplyMap[K]> {
  const requestId = uuidv7();
  const request = { ...body, requestId } as DaemonRequest;
  const replySchema = REPLY_SCHEMAS[body.type];

  return new Promise<DaemonReplyMap[K]>((resolve, reject) => {
    let settled = false;
    let cancelTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: { readonly ok: DaemonReplyMap[K] } | { readonly err: Error }): void => {
      if (settled) return;
      settled = true;
      if (cancelTimer !== undefined) clearTimeout(cancelTimer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.end();
      if ('ok' in outcome) resolve(outcome.ok);
      else reject(outcome.err);
    };

    const onAbort = (): void => {
      if (settled) return;
      if (socket.destroyed || socket.writableEnded) {
        finish({ err: cancelledError() });
        return;
      }
      socket.write(`${JSON.stringify({ type: 'cancel', requestId } satisfies DaemonRequest)}\n`);
      cancelTimer = setTimeout(() => {
        socket.destroy();
        finish({ err: cancelledError() });
      }, CANCEL_GRACE_MS);
      cancelTimer.unref();
    };

    socket.on('error', (cause) => {
      finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon connection failed: ${cause.message}`, { cause }) });
    });
    socket.once('close', () => {
      finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', 'session daemon closed the connection before answering') });
    });

    readSocketLines(socket, (line) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply === undefined || reply.type === 'hello') {
        finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', 'received an invalid reply from the session daemon') });
        return false;
      }
      if (reply.type === 'error' && (reply.requestId === requestId || reply.requestId === undefined)) {
        if (reply.telemetryDisabled === true) options.onTelemetryDisabled?.();
        finish({ err: refusal(reply) });
        return false;
      }
      if (reply.requestId !== requestId) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', 'received an invalid reply from the session daemon') });
        return false;
      }
      if (reply.type === 'notice') {
        options.onNotice?.(reply.level, reply.message);
        return true;
      }

      if (options.signal?.aborted === true) {
        if (reply.type === 'opened' && options.onAbortedOpen !== undefined) {
          if (cancelTimer !== undefined) clearTimeout(cancelTimer);
          void options.onAbortedOpen(reply.sessionId).finally(() => finish({ err: cancelledError() }));
          return false;
        }
        finish({ err: cancelledError() });
        return false;
      }
      const matched = replySchema.safeParse(reply);
      if (!matched.success) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', `unexpected "${reply.type}" reply for "${body.type}" request`) });
        return false;
      }
      if (matched.data.type === 'opened' && matched.data.telemetryDisabled === true) {
        options.onTelemetryDisabled?.();
      }
      finish({ ok: matched.data as DaemonReplyMap[K] });
      return false;
    });

    options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.write(`${JSON.stringify(request)}\n`);
    if (options.signal?.aborted === true) onAbort();
  });
}

export interface OpenOnDaemonOptions extends EnsureDaemonOptions {
  /** The command that stops the running daemon, named when `maxSessions` conflicts with its limit. */
  readonly closeAllCommand: string;
  /** Told when the open goes to a daemon that was already running. */
  readonly onReused?: ((meta: DaemonMeta) => void) | undefined;
  readonly onNotice?: RequestOptions['onNotice'];
  readonly onTelemetryDisabled?: RequestOptions['onTelemetryDisabled'];
}

/**
 * Boots or reuses the scope's daemon and opens a session on it. A daemon that
 * stopped before it took the open, as one whose only session failed to open
 * does, never ran it, so the next pass starts or finds another.
 */
export async function openOnDaemon(daemon: OpenOnDaemonOptions, options: OpenSessionOptions): Promise<DaemonReplyMap['open']> {
  // On Bun every daemon holds one session, whatever --max-sessions asks.
  const requestedMax = daemon.maxSessions === undefined ? undefined : onBun ? 1 : daemon.maxSessions;
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  const address = sessionAddress(daemon.scope, daemon.env);
  for (;;) {
    if (daemon.signal?.aborted === true) throw cancelledError();
    try {
      const { meta, reused } = await ensureDaemon(daemon, address, deadline);
      const hello = await connectAndHello(meta, daemon.version, daemon.signal);
      if (hello.status === 'gone') pruneStaleMeta(address.meta, address.lock, meta, hello.socketAbsent);
      if (hello.status === 'refused' && hello.frame.code === 'POLICY_DENIED') {
        // A replacement may have claimed the socket between discovery and hello.
        const current = readDaemonMeta(address.meta);
        if (current?.pid !== meta.pid || current.startedAt !== meta.startedAt || current.token !== meta.token) {
          throw unreachedDaemon(refusal(hello.frame));
        }
      }
      const socket = authenticatedSocket(hello, meta, daemon.onTelemetryDisabled);
      if (reused && requestedMax !== undefined && requestedMax !== meta.maxSessions) {
        socket.destroy();
        throw new ConfigurationError(
          'INVALID_ARGUMENT',
          `--max-sessions ${daemon.maxSessions} conflicts with the running session daemon (limit ${meta.maxSessions}); run ${daemon.closeAllCommand} first`,
        );
      }
      if (reused) daemon.onReused?.(meta);
      return await exchange(socket, { type: 'open', options }, {
        ...daemon,
        onAbortedOpen: (sessionId) =>
          sendDaemonRequest(meta, daemon.version, { type: 'close', session: sessionId }, { signal: AbortSignal.timeout(CANCEL_GRACE_MS) })
            .then(() => undefined, () => undefined),
      });
    } catch (cause) {
      const retry = cause instanceof Error && unreached.has(cause) && Date.now() < deadline;
      if (!retry) throw cause;
      await sleep(CONNECT_POLL_MS);
    }
  }
}

/** Listed session entry with its owning daemon's scope: the config file, or the working directory without one. */
export interface ListedSession extends SessionInfo {
  readonly scope: string;
}

/** A live daemon that could not be queried during `list --all` (e.g. protocol mismatch). */
export interface SkippedDaemon {
  readonly version: string;
  readonly scope: string;
  readonly reason: string;
}

/** Queries one live daemon for its open sessions. */
export async function listDaemonSessions(
  meta: DaemonMeta,
  version: string,
  signal?: AbortSignal,
  onTelemetryDisabled?: () => void,
): Promise<readonly ListedSession[]> {
  const reply = await sendDaemonRequest(meta, version, { type: 'list' }, { signal, onTelemetryDisabled });
  return reply.sessions.map((session) => ({ ...session, scope: reply.scope }));
}

/** Queries every live daemon in the session directory (pruning dead ones) and returns all live sessions plus any skipped daemons. */
export async function listAllSessions(
  version: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onTelemetryDisabled?: () => void,
): Promise<{ readonly sessions: readonly ListedSession[]; readonly skipped: readonly SkippedDaemon[] }> {
  const dir = ensureSessionDir(env);
  const entries = listDaemonMetas(dir);
  const sessions: ListedSession[] = [];
  const skipped: SkippedDaemon[] = [];
  for (const entry of entries) {
    if (signal?.aborted === true) throw cancelledError();
    const probe = await probeSocket(entry.meta.socket, undefined, signal);
    if (probe === 'absent') {
      pruneStaleMeta(entry.path, entry.lock, entry.meta, true);
      continue;
    }
    try {
      sessions.push(...(await listDaemonSessions(entry.meta, version, signal, onTelemetryDisabled)));
    } catch (cause) {
      if (signal?.aborted) throw cancelledError();
      skipped.push({
        version: entry.meta.version,
        scope: entry.meta.scope,
        reason: errorMessage(cause),
      });
    }
  }
  return { sessions, skipped };
}
