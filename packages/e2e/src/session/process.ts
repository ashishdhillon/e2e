/**
 * Shared process-level lifecycle for session hosts (`e2e mcp` and the
 * `e2e session` daemon): signal and stray-rejection guards, config-load
 * tracking, exit-time project telemetry lookup, and project `SessionHost`
 * wiring.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets, registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { discoverConfig, onConfigLoaded } from '../config/load.ts';
import { onBun } from '../internal/runtime.ts';
import { killManagedProcessGroups } from '../run/managed-process.ts';
import { warnOfNodeDebug } from '../run/node-debug.ts';
import { claimStrayRejection } from '../run/standalone-test.ts';
import { claimRunCodeStray } from '../session-tools/code-strays.ts';
import type { SessionGateway } from '../session-tools/surface.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import { loadEngineConfig, loadProjectConfig, locateProjectConfig } from './config.ts';
import { userEnginesDir } from './default-engine.ts';
import { SessionHost, type SessionHostOptions } from './host.ts';
import type { SessionOutput } from './output.ts';
import { connectHeldTest } from './step-attachment.ts';

/** How long exit waits on the project config for its `telemetry` key. */
const EXIT_CONFIG_READ_MS = 2_000;

export interface SessionProcessGuard {
  readonly crashed: () => boolean;
  readonly loadedConfigs: ReadonlySet<string>;
  readonly dispose: () => void;
}

/**
 * Installs signal, uncaughtException, unhandledRejection, and config-load
 * hooks for a long-lived session host process, routing stray errors from
 * `run_code` and standalone test runs to their owners and logging everything
 * else redacted before calling `onStop`. A second signal during teardown
 * kills managed app process groups and exits 130 immediately.
 */
export function guardSessionProcess(options: {
  readonly output: Pick<SessionOutput, 'log' | 'report'>;
  readonly prefix: string;
  readonly maxSessions?: number | undefined;
  readonly onStop: (reason: string) => void;
}): SessionProcessGuard {
  const { output, prefix, onStop } = options;
  warnOfNodeDebug();

  let signalled = false;
  let didCrash = false;
  const warn = (message: string): void => output.log(`${prefix}: [warning] ${processSecrets.redact(message)}`);
  const onSignal = (): void => {
    if (!signalled) {
      signalled = true;
      onStop('signal received');
      return;
    }
    killManagedProcessGroups();
    process.exit(130);
  };
  // Node would print an uncaught error straight to stderr past redaction and
  // exit with apps still running. Log it redacted, held like user output while
  // a config loads, and shut down cleanly.
  const onUncaught = (cause: unknown): void => {
    if (claimRunCodeStray(cause, warn)) return;
    didCrash = true;
    const text = cause instanceof Error ? (cause.stack ?? errorMessage(cause)) : errorMessage(cause);
    output.report(`${prefix}: [error] uncaught: ${text}`);
    onStop('uncaught error');
  };
  const onRejection = (cause: unknown): void => {
    if (isAbandonedRejection(cause)) return;
    if (claimRunCodeStray(cause, warn)) return;
    if (claimStrayRejection(cause, warn)) return;
    onUncaught(cause);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onUncaught);

  const loadedConfigs = new Set<string>();
  const stopRecordingConfigs = onConfigLoaded((_config, configPath) => void loadedConfigs.add(configPath));

  // Bun keeps one instance of each project module (`config/bun-loader.ts`): two live sessions would share their helpers.
  if (onBun && (options.maxSessions ?? 1) > 1) {
    output.log(`${prefix}: --max-sessions ${options.maxSessions} ignored: on Bun, one session is open at a time`);
  }

  return {
    crashed: () => didCrash,
    loadedConfigs,
    dispose: () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onUncaught);
      stopRecordingConfigs();
    },
  };
}

/**
 * Reads the host's project config's `telemetry` before the process exits when
 * no session loaded that config yet. Read at exit, not at startup, so a slow
 * or broken config never holds up the handshake. Held and redacted like a
 * session's load. Returns true only when the policy check finishes in time
 * and allows the session event.
 */
export async function readProjectTelemetry(
  project: { readonly cwd: string; readonly config: string | undefined; readonly loaded: ReadonlySet<string> },
  output: Pick<SessionOutput, 'withholdDuring'>,
  telemetry: Telemetry,
): Promise<boolean> {
  if (!telemetry.enabled) return false;
  const read = output.withholdDuring(async () => {
    const { configPath } = discoverConfig(project.cwd, project.config);
    if (configPath === undefined || project.loaded.has(configPath)) return;
    const config = await loadProjectConfig(configPath, process.env, 'session-exit');
    registerStaticSecrets(config.allSecrets);
    telemetry.applyConfig(config);
  });
  return Promise.race([read.then(() => telemetry.enabled, () => false), delay(EXIT_CONFIG_READ_MS, false, { ref: false })]);
}

export interface ProjectSessionHostOptions {
  readonly cwd: string;
  readonly version: string;
  readonly gateway: SessionGateway;
  readonly configPath?: string | undefined;
  readonly defaultTarget?: string | undefined;
  readonly headed: boolean;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly output?: Pick<SessionOutput, 'withholdDuring'> | undefined;
  readonly log: SessionHostOptions['log'];
  readonly onSessionEnd?: SessionHostOptions['onSessionEnd'];
  readonly onSessionsChanged?: SessionHostOptions['onSessionsChanged'];
  readonly onEmpty?: SessionHostOptions['onEmpty'];
}

/** Creates a `SessionHost` wired to a project directory, config loader, engine loader, and held-test attachment socket. */
export function createProjectSessionHost(options: ProjectSessionHostOptions): SessionHost {
  const { cwd, version, gateway, env, output, log } = options;
  return new SessionHost({
    gateway,
    connectAttachment: (id, sessionId, signal, attachCwd) =>
      connectHeldTest(attachCwd ?? cwd, version, gateway, id, sessionId, signal, (text) => log('info', text)),
    locateConfig: (configPath) => locateProjectConfig({ cwd, configPath: configPath ?? options.configPath, gateway }),
    loadConfig: (configPath, graph) => loadProjectConfig(configPath, env, graph),
    loadEngineConfig: (session) =>
      loadEngineConfig({ cwd, configPath: options.configPath, env, enginesDir: userEnginesDir(), gateway }, session),
    withholdOutput: output === undefined ? undefined : (load) => output.withholdDuring(load),
    env,
    headed: options.headed,
    maxSessions: onBun ? 1 : options.maxSessions,
    defaultTarget: options.defaultTarget,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    log,
    onSessionEnd: options.onSessionEnd,
    onSessionsChanged: options.onSessionsChanged,
    onEmpty: options.onEmpty,
  });
}
