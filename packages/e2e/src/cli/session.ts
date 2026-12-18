/**
 * Runtime handlers for the `e2e session` CLI subcommands (`open`, `list`,
 * `tools`, `call`, `close`, and hidden `__serve`). Lazy-imported by `cli/session-command.ts`
 * so `e2e run`, `e2e list`, and `--help` never load session or daemon code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { classifyError, codedMessage, ConfigurationError, E2EError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import {
  isUnresponsiveDaemonError,
  killUnresponsiveDaemon,
  listAllSessions,
  listDaemonSessions,
  openOnDaemon,
  requireLiveDaemon,
  resolveLiveDaemon,
  sendDaemonRequest,
  type ListedSession,
  type SkippedDaemon,
} from '../session/daemon/client.ts';
import { refuseEngineWithConfig } from '../session/config.ts';
import { ensureSessionDir, resolveSessionScope } from '../session/daemon/socket.ts';
import { OpenSessionSchema, validateOpenSessionOptions, type OpenSessionOptions } from '../session/open-options.ts';
import { sessionHints } from '../session-tools/surface.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
  type SavedImage,
} from './session-args.ts';

export interface SessionOpenFlags {
  readonly config?: string | undefined;
  readonly target?: string | undefined;
  readonly headed?: boolean | undefined;
  readonly path?: string | undefined;
  readonly test?: string | undefined;
  readonly attach?: string | undefined;
  readonly engine?: string | undefined;
  readonly app?: string | undefined;
  readonly url?: string | undefined;
  readonly bundleId?: string | undefined;
  readonly appPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionListFlags {
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionToolsFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCallFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly file?: readonly string[] | undefined;
  readonly out?: string | undefined;
  readonly inlineImages?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCloseFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionServeFlags {
  readonly scope: string;
  readonly log?: string | undefined;
  readonly config?: string | undefined;
  readonly maxSessions?: number | undefined;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Rejects blank `--session` or tool name locally so empty shell variables fail with INVALID_ARGUMENT (exit 2). */
function requireNonEmpty(label: string, value: string | undefined): void {
  if (value !== undefined && value.trim() === '') {
    throw new ConfigurationError('INVALID_ARGUMENT', `${label} must not be empty`);
  }
}

function readAllStdin(signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    };
    const cleanup = (): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (cause: Error): void => {
      cleanup();
      reject(cause);
    };
    const onAbort = (): void => {
      cleanup();
      process.stdin.pause();
      reject(cancelledError());
    };
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    process.stdin.resume();
  });
}

/** A flag by its key in commander's parsed options and as it is typed. */
type FlagName<F> = readonly [key: keyof F & string, flag: string];

/** Refuses `flag` together with the first of `others` that was passed. */
function refuseCombined<F extends object>(command: string, flags: F, flag: FlagName<F>, others: readonly FlagName<F>[]): void {
  if (flags[flag[0]] === undefined) return;
  const clash = others.find(([key]) => flags[key] !== undefined);
  if (clash !== undefined) {
    throw new ConfigurationError('INVALID_ARGUMENT', `e2e session ${command}: ${flag[1]} cannot be combined with ${clash[1]}`);
  }
}

/** The shorthands for `app` that only the command line has. */
const APP_FLAGS: readonly FlagName<SessionOpenFlags>[] = [
  ['url', '--url'],
  ['bundleId', '--bundle-id'],
  ['appPath', '--app-path'],
];

/**
 * Refuses the flags only `e2e session open` has, before any daemon starts:
 * `--attach` with the daemon's `--max-sessions` or an `app` shorthand, and a
 * shorthand without `--engine`. `validateOpenSessionOptions` checks the rest.
 */
function checkCliOpenFlags(flags: SessionOpenFlags): void {
  refuseCombined('open', flags, ['attach', '--attach'], [...APP_FLAGS, ['maxSessions', '--max-sessions']]);
  const appFlag = APP_FLAGS.find(([key]) => flags[key] !== undefined);
  if (appFlag !== undefined && flags.engine === undefined) {
    throw new ConfigurationError('INVALID_ARGUMENT', `e2e session open: ${appFlag[1]} requires --engine`);
  }
}

/**
 * Runs one CLI session subcommand with SIGINT/SIGTERM cancellation. A failure
 * prints as `CODE: message` on stderr, or as `{ ok: false, code, category,
 * message }` with `--json`, and names its code in the CLI session's telemetry.
 */
async function runSessionCommand(json: boolean, telemetry: Telemetry, body: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await body(controller.signal);
  } catch (cause) {
    const effective = controller.signal.aborted ? new E2EError('interrupted', 'INTERRUPTED', 'interrupted') : cause;
    const error = classifyError(effective);
    telemetry.failSession(error.code);
    if (json) {
      writeJson({ ok: false, code: error.code, category: error.category, message: redactError(error.message) });
    } else {
      process.stderr.write(`${redactError(codedMessage(effective))}\n`);
    }
    return exitCodeForCategory(error.category);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** `e2e session open`: boots or reuses the scope daemon and opens a live session. */
export function runSessionOpen(version: string, flags: SessionOpenFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    checkCliOpenFlags(flags);
    const cwd = process.cwd();
    const engine = flags.engine === undefined ? undefined : parseEngineOption(flags.engine);
    const app = parseAppOptions(
      { app: flags.app, url: flags.url, bundleId: flags.bundleId, appPath: flags.appPath },
      cwd,
    );
    const resolvedConfig = flags.config === undefined ? undefined : path.resolve(cwd, flags.config);
    const openOptions: OpenSessionOptions = {
      ...(flags.attach === undefined ? {} : { attach: flags.attach, cwd }),
      ...(flags.target === undefined ? {} : { target: flags.target }),
      ...(resolvedConfig === undefined ? {} : { config: resolvedConfig }),
      ...(flags.headed === undefined ? {} : { headed: flags.headed }),
      ...(flags.path === undefined ? {} : { path: flags.path }),
      ...(flags.test === undefined ? {} : { test: flags.test }),
      ...(engine === undefined ? {} : { engine }),
      ...(app === undefined ? {} : { app }),
      ...(telemetry.enabled ? {} : { telemetry: false }),
    };
    validateOpenSessionOptions(openOptions, sessionHints('cli'));
    const checked = OpenSessionSchema.safeParse(openOptions);
    if (!checked.success) {
      const issues = checked.error.issues.map((issue) => `${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`);
      throw new ConfigurationError('INVALID_ARGUMENT', `e2e session open: ${issues.join('; ')}`);
    }

    // Refused here too, so a project with a config file never starts a daemon only to be told so.
    if (engine !== undefined) refuseEngineWithConfig(cwd, undefined, 'cli');
    const scopeInfo = resolveSessionScope(cwd, resolvedConfig);
    // The canonical path, so a symlink to the config the daemon serves opens on it instead of claiming another config.
    const options = scopeInfo.configPath === undefined || resolvedConfig === undefined ? checked.data : { ...checked.data, config: scopeInfo.configPath };
    const reply = await openOnDaemon(
      {
        version,
        cwd,
        scope: scopeInfo.scope,
        configPath: scopeInfo.configPath,
        maxSessions: flags.maxSessions,
        env: process.env,
        signal,
        closeAllCommand: `e2e session close --all${flags.config === undefined ? '' : ` --config ${flags.config}`}`,
        onReused: (meta) => {
          if (!json) process.stderr.write(`Using running session daemon (pid ${meta.pid}, started with its initial environment).\n`);
        },
        onNotice: (level, message) => {
          if (!json) process.stderr.write(`[${level}] ${message}\n`);
        },
        onTelemetryDisabled: () => telemetry.applyConfig({ telemetry: false }),
      },
      options,
    );

    if (json) {
      writeJson({
        ok: true,
        sessionId: reply.sessionId,
        target: reply.target,
        ...(reply.platform === undefined ? {} : { platform: reply.platform }),
        ...(reply.engine === undefined ? {} : { engine: reply.engine }),
        headed: reply.headed,
        ...(reply.outputDir === undefined ? {} : { outputDir: reply.outputDir }),
        text: reply.text,
      });
    } else {
      process.stdout.write(`${reply.text}\n`);
    }
    return 0;
  });
}

/** `e2e session list`: lists open sessions for the current scope or across all live daemons (`--all`). */
export function runSessionList(version: string, flags: SessionListFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    refuseCombined('list', flags, ['all', '--all'], [['config', '--config']]);
    let sessions: readonly ListedSession[];
    let skipped: readonly SkippedDaemon[] = [];

    if (flags.all === true) {
      const result = await listAllSessions(version, process.env, signal, () => telemetry.applyConfig({ telemetry: false }));
      sessions = result.sessions;
      skipped = result.skipped;
    } else {
      const meta = await resolveLiveDaemon({ cwd: process.cwd(), configPath: flags.config, env: process.env, signal });
      sessions = meta === undefined
        ? []
        : await listDaemonSessions(meta, version, signal, () => telemetry.applyConfig({ telemetry: false }));
    }

    if (json) {
      writeJson({ ok: true, sessions, ...(skipped.length > 0 ? { skipped } : {}) });
    } else {
      process.stdout.write(`${formatSessionTable(sessions, { color: process.stdout.isTTY === true, scope: flags.all === true })}\n`);
      for (const daemon of skipped) {
        process.stderr.write(`Warning: skipped the session daemon for ${daemon.scope} (e2e ${daemon.version}): ${daemon.reason}\n`);
      }
    }
    return 0;
  });
}

/** `e2e session tools [tool]`: lists tools available in an open session or prints one tool's schema. */
export function runSessionTools(version: string, tool: string | undefined, flags: SessionToolsFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('--session', flags.session);
    requireNonEmpty('tool name', tool);
    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });
    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'tools',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        ...(tool === undefined ? {} : { tool }),
      },
      { signal, onTelemetryDisabled: () => telemetry.applyConfig({ telemetry: false }) },
    );

    if (json) {
      const { kind: _kind, text: _text, ...structured } = reply.catalog;
      writeJson({ ok: true, ...structured });
    } else {
      process.stdout.write(`${reply.catalog.text}\n`);
    }
    return 0;
  });
}

/** `e2e session call <tool> [args]`: invokes a catalog tool on a live session. */
export function runSessionCall(
  version: string,
  tool: string,
  positionalArgs: string | undefined,
  flags: SessionCallFlags,
  telemetry: Telemetry,
): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('tool name', tool);
    requireNonEmpty('--session', flags.session);
    requireNonEmpty('--out', flags.out);
    if (flags.inlineImages === true && !json) {
      throw new ConfigurationError('INVALID_ARGUMENT', 'e2e session call: --inline-images requires --json');
    }
    const args = await parseCallArgs(positionalArgs, flags.file ?? [], {
      readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
      readStdin: () => readAllStdin(signal),
    });

    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });

    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'call',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        tool,
        args,
      },
      { signal, onTelemetryDisabled: () => telemetry.applyConfig({ telemetry: false }) },
    );

    const fallbackDir = ensureSessionDir(process.env);
    const imageParts = reply.result.content.filter((part) => part.type === 'image');
    const savedImages: SavedImage[] = [];
    let imageIndex = 0;
    let saveError: ReturnType<typeof classifyError> | undefined;

    const textLines: string[] = [];
    const jsonContent: Record<string, unknown>[] = [];

    for (const part of reply.result.content) {
      if (part.type === 'text') {
        textLines.push(part.text);
        jsonContent.push({ type: 'text', text: part.text });
      } else if (json && flags.inlineImages === true && flags.out === undefined) {
        jsonContent.push({ type: 'image', mimeType: part.mimeType, data: part.data });
      } else {
        let saved: SavedImage;
        try {
          saved = saveImagePart(part, {
            out: flags.out,
            index: imageIndex++,
            total: imageParts.length,
            sessionId: reply.sessionId,
            outputDir: reply.outputDir,
            fallbackDir,
            cwd: process.cwd(),
          });
        } catch (cause) {
          saveError ??= classifyError(cause);
          const errorText = redactError(codedMessage(cause));
          textLines.push(errorText);
          if (json && flags.inlineImages === true) {
            jsonContent.push({ type: 'image', mimeType: part.mimeType, data: part.data, error: errorText });
          }
          continue;
        }
        savedImages.push(saved);
        textLines.push(formatSavedImageLine(saved));
        jsonContent.push({
          type: 'image',
          mimeType: saved.mimeType,
          path: saved.path,
          bytes: saved.bytes,
          ...(flags.inlineImages === true ? { data: part.data } : {}),
        });
      }
    }

    const failure = reply.result.isError === true
      ? { code: reply.errorCode ?? 'ERROR', category: reply.errorCategory ?? 'test' }
      : saveError;
    if (failure !== undefined) telemetry.failSession(failure.code);
    // The daemon's copy of the name, redacted with the rest of the reply.
    const shared = {
      sessionId: reply.sessionId,
      tool: reply.tool,
      content: jsonContent,
      ...(savedImages.length > 0 ? { savedImages } : {}),
    };
    if (json && failure !== undefined) {
      writeJson({
        ok: false,
        code: failure.code,
        category: failure.category,
        message: textLines.join('\n') || `${reply.tool} failed`,
        ...shared,
      });
    } else if (json) {
      writeJson({ ok: true, ...shared });
    } else if (textLines.length > 0) {
      const stream = failure !== undefined ? process.stderr : process.stdout;
      stream.write(`${textLines.join('\n')}\n`);
    }

    return failure === undefined ? 0 : exitCodeForCategory(failure.category);
  });
}

/** `e2e session close`: closes one session (or all with `--all`), shutting down the daemon when empty. */
export function runSessionClose(version: string, flags: SessionCloseFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('--session', flags.session);
    refuseCombined('close', flags, ['all', '--all'], [['session', '--session']]);
    const meta = await resolveLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });

    if (meta === undefined) {
      if (flags.session !== undefined) {
        throw new ConfigurationError('NO_SESSION', `session "${flags.session}" is not open; no matching session daemon is running`);
      }
      const text = 'No session is open.';
      if (json) writeJson({ ok: true, closed: false, text });
      else process.stdout.write(`${text}\n`);
      return 0;
    }

    let reply: { readonly closed: boolean; readonly text: string };
    try {
      reply = await sendDaemonRequest(
        meta,
        version,
        {
          type: 'close',
          ...(flags.session === undefined ? {} : { session: flags.session }),
          ...(flags.all === true ? { all: true } : {}),
        },
        { signal, onTelemetryDisabled: () => telemetry.applyConfig({ telemetry: false }) },
      );
    } catch (cause) {
      if (flags.all === true && isUnresponsiveDaemonError(cause) && (await killUnresponsiveDaemon(meta, process.env))) {
        reply = { closed: true, text: `Stopped unresponsive session daemon (pid ${meta.pid}); stop any app process it started if its port is still in use.` };
      } else {
        throw cause;
      }
    }

    if (json) writeJson({ ok: true, closed: reply.closed, text: reply.text });
    else process.stdout.write(`${reply.text}\n`);
    return 0;
  });
}

/** Hidden `e2e session __serve` entry point run by the detached background daemon. */
export async function runSessionServe(version: string, flags: SessionServeFlags, telemetry: Telemetry): Promise<number> {
  // The detached daemon is not a user CLI invocation; session events report its usage instead.
  telemetry.discardSession();
  const { serveSessionDaemon } = await import('../session/daemon/daemon.ts');
  let exitCode: number;
  try {
    exitCode = await serveSessionDaemon({
      cwd: process.cwd(),
      scope: flags.scope,
      configPath: flags.config,
      maxSessions: flags.maxSessions,
      env: process.env,
      version,
      logPath: flags.log,
      telemetry,
      keepProcessGuards: true,
    });
  } catch (cause) {
    process.stderr.write(`e2e session: ${redactError(errorMessage(cause))}\n`);
    exitCode = exitCodeForCategory(classifyError(cause).category);
  }
  await telemetry.flush();
  // Exit directly so late user timers cannot keep the daemon alive or write unguarded output after shutdown.
  process.exit(exitCode);
}
