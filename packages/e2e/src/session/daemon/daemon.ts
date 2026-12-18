/**
 * Detached background daemon behind `e2e session`. Hosts one `SessionHost`
 * for a scope (config file or working directory), serves local CLI clients
 * over a Unix domain socket or Windows named pipe, redacts all process output
 * and IPC replies, and exits once the last session and process pools drain.
 */

import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { classifyError, ConfigurationError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { processSecrets, redactError } from '@e2e-dev/core/lib/run/secrecy';
import { claimSocket, isSocketListening, parseLine, readSocketLines } from '../../internal/local-socket.ts';
import { onBun } from '../../internal/runtime.ts';
import { SESSION_BOUNDS } from '../../session-tools/bounds.ts';
import { errorResult, redactJsonValue } from '../../session-tools/tools.ts';
import { liveSessionEvent } from '../../telemetry/events.ts';
import type { Telemetry } from '../../telemetry/telemetry.ts';
import type { SessionHost } from '../host.ts';
import type { CallResultWithMeta } from '../info.ts';
import { redirectProcessOutput, SessionOutput } from '../output.ts';
import { createProjectSessionHost, guardSessionProcess, readProjectTelemetry } from '../process.ts';
import { daemonSocketPath, generateDaemonToken, pruneScopeLogs, readDaemonMeta, sessionAddress, writeDaemonMeta, type DaemonMeta } from './socket.ts';
import { ClientHello, DaemonRequest, SESSION_PROTOCOL, type DaemonReply } from './wire.ts';

const DAEMON_STOPPING = 'the session daemon is shutting down; run e2e session open to start a new one';

/** How long a freshly booted daemon waits for its first `open` before exiting. */
const DEFAULT_STARTUP_GRACE_MS = 30_000;
/** How long shutdown waits for open client sockets to finish flushing. */
const SHUTDOWN_FLUSH_MS = 2_000;
/** How long a client has to send a valid `hello`, so an idle unauthenticated socket cannot keep the daemon alive. */
const HANDSHAKE_TIMEOUT_MS = 5_000;
/** Maximum line size accepted before authentication (8 KiB) and after (64 MiB). */
const PRE_AUTH_MAX_BYTES = 8 * 1024;
const POST_AUTH_MAX_BYTES = 64 * 1024 * 1024;
/** Maximum simultaneous unauthenticated sockets allowed at once. */
const MAX_UNAUTH_CONNECTIONS = 32;
/** Shape of standard runner error codes (preserved through secret redaction). */
const RUNNER_ERROR_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export interface ServeSessionOptions {
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly logPath?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly startupGraceMs?: number | undefined;
  readonly telemetry?: Telemetry | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Keep stdout/stderr redirection and crash guards active through process exit (true for detached CLI daemons). */
  readonly keepProcessGuards?: boolean | undefined;
  /** Test hook: runs once the daemon is listening and metadata has been written. */
  readonly onReady?: ((meta: DaemonMeta) => void) | undefined;
}

/** Redirects stdout and stderr through `SessionOutput` into a `0o600` log file descriptor. */
function claimDaemonOutput(logPath: string): { output: SessionOutput; close: (restoreStreams: boolean) => void } {
  const fd = fs.openSync(logPath, 'a', 0o600);
  const sink = (text: string, callback?: () => void): boolean => {
    try {
      fs.writeSync(fd, text);
    } catch {
      // Ignore write failures if the descriptor was closed during exit.
    }
    if (callback !== undefined) process.nextTick(callback);
    return true;
  };
  const output = new SessionOutput(sink, processSecrets, 'e2e session');
  const restore = redirectProcessOutput(output);
  return {
    output,
    close: (restoreStreams) => {
      output.end();
      if (!restoreStreams) return;
      restore();
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed.
      }
    },
  };
}

function tokensMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Protocol envelope fields that must never be rewritten even if a secret happens to match them (e.g. `"opened"`, `"closed"`). */
const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  'type',
  'kind',
  'level',
  'category',
  'errorCategory',
  'requestId',
  'sessionId',
  'id',
  'mimeType',
  'telemetryDisabled',
]);

/**
 * Skips protocol discriminators/IDs, standard runner error codes, and inline
 * base64 image payloads during reply redaction. A call's `outputDir` is where
 * the client saves images, and `call` drops one that holds a secret, so it
 * passes through as written.
 */
function skipProtocolField(key: string, parent: Record<string, unknown>): boolean {
  if (PROTOCOL_KEYS.has(key)) return true;
  if (key === 'data' && parent['type'] === 'image') return true;
  if (key === 'outputDir' && parent['type'] === 'called') return true;
  if ((key === 'code' || key === 'errorCode') && typeof parent[key] === 'string' && RUNNER_ERROR_CODE.test(parent[key])) {
    return true;
  }
  return false;
}

/** Redacts every user string in `reply` while preserving protocol discriminators and image bytes. */
function writeReply(socket: net.Socket, reply: DaemonReply): Promise<void> {
  if (socket.destroyed || socket.writableEnded) return Promise.resolve();
  const redacted = redactJsonValue(reply, redactError, skipProtocolField);
  return new Promise((resolve) => {
    socket.write(`${JSON.stringify(redacted)}\n`, () => resolve());
  });
}

/** The error frame for `cause`, answering `requestId` when the failure belongs to one request. */
function errorReply(cause: unknown, requestId?: string, telemetryDisabled?: boolean): Extract<DaemonReply, { type: 'error' }> {
  const { category, code, message } = classifyError(cause);
  return {
    type: 'error',
    ...(requestId === undefined ? {} : { requestId }),
    category,
    code,
    message,
    ...(telemetryDisabled === true ? { telemetryDisabled: true as const } : {}),
  };
}

/** The refusal of a daemon that is shutting down, which the client may take to another daemon. */
function stoppingReply(requestId?: string, telemetryDisabled?: boolean): Extract<DaemonReply, { type: 'error' }> {
  return { ...errorReply(new ConfigurationError('SESSION_OPEN', DAEMON_STOPPING), requestId, telemetryDisabled), stopping: true };
}

/** Extracts `requestId` and `type` from a raw JSON line when schema parsing fails. */
function rawRequestFields(line: string): { readonly requestId?: string | undefined; readonly type?: string | undefined } {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      requestId: typeof record['requestId'] === 'string' && record['requestId'].length > 0 ? record['requestId'] : undefined,
      type: typeof record['type'] === 'string' ? record['type'] : undefined,
    };
  } catch {
    return {};
  }
}

interface DaemonState {
  readonly host: SessionHost;
  readonly options: ServeSessionOptions;
  readonly output: SessionOutput;
  readonly updateMeta: () => void;
}

/** Executes one authenticated, non-cancel request and returns its typed reply frame. */
async function dispatchDaemonRequest(
  state: DaemonState,
  request: Exclude<DaemonRequest, { type: 'cancel' }>,
  signal: AbortSignal,
): Promise<DaemonReply> {
  switch (request.type) {
    case 'open': {
      const opened = await state.host.open(request.options, signal);
      state.updateMeta();
      return {
        type: 'opened',
        requestId: request.requestId,
        sessionId: opened.id,
        target: opened.target,
        ...(opened.platform === undefined ? {} : { platform: opened.platform }),
        ...(opened.engine === undefined ? {} : { engine: opened.engine }),
        headed: opened.headed,
        ...(opened.outputDir === undefined ? {} : { outputDir: opened.outputDir }),
        ...(state.options.telemetry?.disabledBy === 'config' ? { telemetryDisabled: true as const } : {}),
        text: opened.text,
      };
    }
    case 'list':
      return {
        type: 'sessions',
        requestId: request.requestId,
        scope: state.options.scope,
        sessions: state.host.list(),
      };
    case 'tools':
      return { type: 'catalog', requestId: request.requestId, catalog: await state.host.catalog(request.session, request.tool) };
    case 'call': {
      // Resolved first: what fails after it reached a live session, so it reports as a failed tool call does, with the session and the tool's output.
      const { id: sessionId, kind } = state.host.sessionIdentity(request.session);
      let called: CallResultWithMeta;
      try {
        called = await state.host.call(sessionId, request.tool, request.args, { signal });
      } catch (cause) {
        const { code, category } = classifyError(cause);
        called = { sessionId, result: errorResult(cause), errorCode: code, errorCategory: category };
      }
      // A directory whose path holds a secret is left out, so the client saves images to its private fallback instead of printing the path.
      const outputDir = called.outputDir !== undefined && redactError(called.outputDir) === called.outputDir ? called.outputDir : undefined;
      return {
        type: 'called',
        requestId: request.requestId,
        sessionId: called.sessionId,
        // Only the held test knows its secrets, and it may have ended without replying.
        tool: called.tool ?? (kind === 'attached' ? '<redacted>' : request.tool),
        ...(outputDir === undefined ? {} : { outputDir }),
        ...(called.errorCode === undefined ? {} : { errorCode: called.errorCode }),
        ...(called.errorCategory === undefined ? {} : { errorCategory: called.errorCategory }),
        result: {
          content: called.result.content,
          ...(called.result.isError === undefined ? {} : { isError: called.result.isError }),
        },
      };
    }
    case 'close': {
      const { closed, text } = request.all === true
        ? await state.host.closeOpenSessions('closed by the user')
        : await state.host.close('closed by the user', request.session);
      state.updateMeta();
      return { type: 'closed', requestId: request.requestId, closed, text };
    }
  }
}

/** Runs the CLI session daemon until all sessions close or a signal arrives; returns the exit code. */
export async function serveSessionDaemon(options: ServeSessionOptions): Promise<number> {
  const address = sessionAddress(options.scope, options.env);
  const logPath = options.logPath ?? address.log;
  const claimedOutput = claimDaemonOutput(logPath);
  const { output } = claimedOutput;

  const token = generateDaemonToken();
  const socketPath = daemonSocketPath(address);
  const startedAt = new Date().toISOString();
  let socketClaimed = false;
  let stopping = false;
  let everOpened = false;
  let inFlightRequests = 0;
  let unauthConnections = 0;

  const connections = new Set<net.Socket>();
  const allActiveCalls = new Set<AbortController>();
  const openWaiters = new Set<{ readonly socket: net.Socket; readonly requestId: string }>();

  let resolveStop!: (reason: string) => void;
  const stopped = new Promise<string>((resolve) => {
    resolveStop = resolve;
  });

  const requestStop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    for (const controller of allActiveCalls) controller.abort();
    resolveStop(reason);
  };

  const guard = guardSessionProcess({
    output,
    prefix: 'e2e session',
    maxSessions: options.maxSessions,
    onStop: requestStop,
  });

  const log = (level: 'info' | 'warning' | 'error', message: string): void => {
    const clean = processSecrets.redact(message);
    output.log(`e2e session: [${level}] ${clean}`);
    for (const waiter of openWaiters) {
      void writeReply(waiter.socket, { type: 'notice', requestId: waiter.requestId, level, message: clean });
    }
  };

  let projectTelemetry: Promise<boolean> | undefined;
  const readTelemetryOnce = (telemetry: Telemetry): Promise<boolean> =>
    (projectTelemetry ??= readProjectTelemetry({ cwd: options.cwd, config: options.configPath, loaded: guard.loadedConfigs }, output, telemetry));

  // Resolved here so the metadata names the limit the host enforces, and `open` can refuse a conflicting --max-sessions.
  const maxSessions = onBun ? 1 : (options.maxSessions ?? SESSION_BOUNDS.default);

  const buildMeta = (): DaemonMeta => ({
    id: address.id,
    pid: process.pid,
    version: options.version,
    socket: socketPath,
    token,
    cwd: options.cwd,
    scope: options.scope,
    log: logPath,
    startedAt,
    maxSessions,
    sessions: host.list().map((s) => s.id),
  });

  const updateMeta = (): void => {
    if (stopping || !socketClaimed) return;
    try {
      writeDaemonMeta(address.meta, buildMeta());
    } catch (cause) {
      output.log(`e2e session: [warning] failed to update metadata: ${errorMessage(cause)}`);
    }
  };

  /** Removes this daemon's metadata only if it still owns the scope record. */
  const releaseOwnedMeta = (): void => {
    if (!socketClaimed) return;
    socketClaimed = false;
    const current = readDaemonMeta(address.meta);
    if (current?.token === token && current.pid === process.pid && current.startedAt === startedAt) {
      fs.rmSync(address.meta, { force: true });
    }
  };

  const checkAutoExit = (): void => {
    if (stopping || !everOpened) return;
    if (!host.hasAny && inFlightRequests === 0 && connections.size === 0) {
      requestStop('all sessions closed');
    }
  };

  // CLI daemons never inherit the first open's --target or --headed as process defaults;
  // each `e2e session open` passes its own target and headedness explicitly.
  const host = createProjectSessionHost({
    cwd: options.cwd,
    version: options.version,
    gateway: 'cli',
    configPath: options.configPath,
    headed: false,
    maxSessions,
    env: options.env,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    output,
    log,
    onSessionsChanged: updateMeta,
    onEmpty: checkAutoExit,
    onSessionEnd: (summary) => {
      const { telemetry } = options;
      if (telemetry === undefined) return;
      // Until a session has loaded the config (attach-only, or an open rejected before its load finished), the project's `telemetry` key is read first; a read that fails or times out sends nothing.
      const ready = guard.loadedConfigs.size === 0 ? readTelemetryOnce(telemetry) : Promise.resolve(telemetry.enabled);
      void ready.then((enabled) => {
        if (!enabled || !telemetry.enabled) return;
        telemetry.record(liveSessionEvent(summary));
        return telemetry.sendQueued();
      });
    },
  });

  const state: DaemonState = { host, options, output, updateMeta };

  const startupTimer = setTimeout(() => {
    if (!everOpened && !host.hasAny && inFlightRequests === 0) {
      requestStop('startup grace elapsed with no session');
    }
  }, options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS);
  startupTimer.unref();

  const onAbortSignal = (): void => requestStop('signal received');
  options.signal?.addEventListener('abort', onAbortSignal, { once: true });

  const telemetryDisabled = (): boolean => options.telemetry?.disabledBy === 'config';

  const versionMismatchError = (clientVersion: string, requestId?: string): Extract<DaemonReply, { type: 'error' }> =>
    errorReply(
      new ConfigurationError(
        'SESSION_DAEMON_MISMATCH',
        `running session daemon is e2e ${options.version}, while this CLI is ${clientVersion}; run e2e session close --all${options.configPath === undefined ? '' : ` --config ${options.configPath}`} before opening or driving sessions`,
      ),
      requestId,
      telemetryDisabled(),
    );

  const server = net.createServer((client) => {
    if (unauthConnections >= MAX_UNAUTH_CONNECTIONS) {
      client.destroy();
      return;
    }
    unauthConnections += 1;
    let authenticated = false;
    const markAuthenticated = (): void => {
      if (authenticated) return;
      authenticated = true;
      unauthConnections = Math.max(0, unauthConnections - 1);
    };

    connections.add(client);
    const activeCalls = new Map<string, AbortController>();
    let clientVersion: string | undefined;
    const handshake = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);
    handshake.unref();

    client.on('error', () => undefined);
    client.once('close', () => {
      clearTimeout(handshake);
      markAuthenticated();
      connections.delete(client);
      for (const controller of activeCalls.values()) {
        allActiveCalls.delete(controller);
        controller.abort();
      }
      activeCalls.clear();
      checkAutoExit();
    });

    const handleRequest = async (request: DaemonRequest): Promise<void> => {
      if (request.type === 'cancel') {
        activeCalls.get(request.requestId)?.abort();
        return;
      }

      if (stopping) {
        await writeReply(client, stoppingReply(request.requestId, telemetryDisabled()));
        return;
      }

      // Allow `list` and `close` across CLI upgrades on the same protocol so users are never locked out of running daemons.
      if (clientVersion !== undefined && clientVersion !== options.version && request.type !== 'list' && request.type !== 'close') {
        await writeReply(client, versionMismatchError(clientVersion, request.requestId));
        return;
      }

      const cancel = new AbortController();
      activeCalls.set(request.requestId, cancel);
      allActiveCalls.add(cancel);
      inFlightRequests += 1;

      const waiter = request.type === 'open' ? { socket: client, requestId: request.requestId } : undefined;
      if (waiter !== undefined) {
        everOpened = true;
        clearTimeout(startupTimer);
        openWaiters.add(waiter);
      }
      // `close --all` before any open still lets the daemon exit once its clients leave, instead of waiting out the startup grace.
      if (request.type === 'close' && request.all === true) everOpened = true;

      try {
        const reply = await output.duringCall(() => dispatchDaemonRequest(state, request, cancel.signal));
        if (request.type === 'open' && reply.type === 'opened') {
          if (cancel.signal.aborted || client.destroyed || client.writableEnded || client.readableEnded) {
            await state.host.close('cancelled by the user', reply.sessionId).catch(() => undefined);
            state.updateMeta();
            await writeReply(client, errorReply(cancelledError(), request.requestId, telemetryDisabled()));
            return;
          }
          if (!state.host.isLive(reply.sessionId)) {
            await writeReply(client, errorReply(cancelledError(), request.requestId, telemetryDisabled()));
            return;
          }
        }
        await writeReply(client, reply);
      } catch (cause) {
        await writeReply(client, errorReply(cause, request.requestId, telemetryDisabled()));
      } finally {
        activeCalls.delete(request.requestId);
        allActiveCalls.delete(cancel);
        if (waiter !== undefined) openWaiters.delete(waiter);
        inFlightRequests -= 1;
        checkAutoExit();
      }
    };

    readSocketLines(
      client,
      (line) => {
        if (line === '') return true;
        if (clientVersion === undefined) {
          const hello = parseLine(line, ClientHello);
          if (hello === undefined) {
            client.destroy();
            return false;
          }
          if (!tokensMatch(token, hello.token)) {
            void writeReply(client, errorReply(new ConfigurationError('POLICY_DENIED', 'session daemon rejected an invalid client token')))
              .then(() => client.destroy());
            return false;
          }
          clearTimeout(handshake);
          markAuthenticated();
          if (hello.protocol !== SESSION_PROTOCOL) {
            const mismatch = new ConfigurationError(
              'SESSION_DAEMON_MISMATCH',
              `running session daemon speaks protocol ${SESSION_PROTOCOL}, while this CLI speaks ${hello.protocol}; stop pid ${process.pid} and retry`,
            );
            void writeReply(client, errorReply(mismatch)).then(() => client.destroy());
            return false;
          }
          // Refused at the handshake, before any request, so `e2e session open` knows to wait for a replacement.
          if (stopping) {
            void writeReply(client, stoppingReply(undefined, telemetryDisabled())).then(() => client.destroy());
            return false;
          }
          clientVersion = hello.version;
          void writeReply(client, {
            type: 'hello',
            protocol: SESSION_PROTOCOL,
            version: options.version,
            ...(telemetryDisabled() ? { telemetryDisabled: true as const } : {}),
          });
          return true;
        }

        const request = parseLine(line, DaemonRequest);
        if (request === undefined) {
          const raw = rawRequestFields(line);
          if (clientVersion !== options.version && raw.type !== 'list' && raw.type !== 'close') {
            void writeReply(client, versionMismatchError(clientVersion, raw.requestId));
          } else {
            void writeReply(client, errorReply(new ConfigurationError('INVALID_ARGUMENT', 'malformed session request'), raw.requestId, telemetryDisabled()));
          }
          return true;
        }
        void handleRequest(request);
        return true;
      },
      { maxBytes: () => (clientVersion === undefined ? PRE_AUTH_MAX_BYTES : POST_AUTH_MAX_BYTES) },
    );
  });

  try {
    await claimSocket(
      server,
      { socket: socketPath, lock: address.lock },
      {
        busy: `a session daemon is already running for ${options.scope}; use e2e session list or e2e session close --all`,
        staleLock: (lock) => `${lock} was left by a session daemon killed while starting; remove it and run again`,
      },
      {
        // A Windows daemon's pipe name is its own, so a running peer shows only in the metadata.
        occupied: async () => {
          const current = readDaemonMeta(address.meta);
          return current !== undefined && current.pid !== process.pid && (await isSocketListening(current.socket));
        },
        // Written under the lock, so a client pruning stale metadata never removes this daemon's.
        claimed: () => {
          socketClaimed = true;
          writeDaemonMeta(address.meta, buildMeta());
        },
      },
    );
    pruneScopeLogs(address.dir, address.id, logPath);
    output.log(`e2e session: [info] daemon ${options.version} listening for ${options.scope}`);
    options.onReady?.(buildMeta());

    const reason = await stopped;
    clearTimeout(startupTimer);
    output.log(`e2e session: [info] shutting down (${reason})`);

    const summary = await host.closeAll(reason).catch((cause: unknown) => {
      output.log(`e2e session: [error] teardown failed: ${processSecrets.redact(errorMessage(cause))}`);
      return undefined;
    });
    if (summary !== undefined) output.log(`e2e session: [info] ${summary}`);

    // End metadata ownership BEFORE closing the listening socket so a newly spawned
    // daemon that claims the socket right after `server.close()` never loses its files.
    releaseOwnedMeta();

    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        for (const socket of connections) socket.destroy();
        resolve();
      }, SHUTDOWN_FLUSH_MS);
      deadline.unref();
      for (const socket of connections) socket.end();
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
    });

    // Shared with an attached session's event, which this then waits for.
    if (options.telemetry !== undefined) await readTelemetryOnce(options.telemetry);

    if (!guard.crashed()) fs.rmSync(logPath, { force: true });
    return guard.crashed() ? 1 : 0;
  } catch (cause) {
    clearTimeout(startupTimer);
    const error = classifyError(cause);
    output.log(`e2e session: ${error.code}: ${processSecrets.redact(errorMessage(cause))}`);
    // Clean up ONLY resources this daemon actually claimed; a daemon refused with
    // RUNNER_BUSY must never delete the winning daemon's socket or metadata.
    if (socketClaimed) {
      releaseOwnedMeta();
      server.close();
    }
    return exitCodeForCategory(error.category);
  } finally {
    clearTimeout(startupTimer);
    options.signal?.removeEventListener('abort', onAbortSignal);
    const restore = options.keepProcessGuards !== true;
    if (restore) guard.dispose();
    claimedOutput.close(restore);
  }
}
