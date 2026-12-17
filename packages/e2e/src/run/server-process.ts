/** Starts and stops the process behind a `server()` service. */

import net from 'node:net';
import { ConfigurationError, errorMessage, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { sleep } from '@e2e-dev/core/lib/internal/time';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { commandString, returnedEnv, type SpawnedCommand } from '../config/command.ts';
import { readinessUrl, serverUrl, type ServerSpec } from '../config/server.ts';
import type { ServerEnvContext, ServerValue } from '../types/services.ts';
import { DEFAULT_STARTUP_TIMEOUT_MS, ManagedProcess } from './managed-process.ts';

/** What the runner tells a server about the run it starts in. */
export interface ServerRuntime {
  readonly projectRoot: string;
  /** CI mode, where `reuseExisting` is ignored. */
  readonly ci: boolean;
  /** The environment `inheritEnv` copies from. */
  readonly env: NodeJS.ProcessEnv;
  readonly notice?: ((message: string) => void) | undefined;
  /** A server attached to a process already answering, under `reuseExisting`. */
  readonly reused?: ((service: string) => void) | undefined;
  /** A server exited on its own after it was ready. */
  readonly onUnexpectedExit?: ((service: string, cause: InfrastructureError) => void) | undefined;
}

/** Sentinel for an `env` function the runner stopped waiting on. */
const STOPPED = Symbol('stopped');

/**
 * Runs one server: picks its port, builds its args and env, spawns it, and
 * yields `{ url, port }` once its readiness URL answers. Resuming the
 * generator stops the process group, at once once `force` aborts. `services`
 * holds the values of the services in `needs`.
 */
export async function* startServer(
  name: string,
  spec: ServerSpec,
  runtime: ServerRuntime,
  services: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  force: AbortSignal,
): AsyncGenerator<ServerValue, void, undefined> {
  const label = `service "${name}"`;
  const port = spec.port ?? (await freePort(spec.host));
  const url = serverUrl(spec.host, port);
  const args = typeof spec.args === 'function' ? builtArgs(spec.args({ port }), label) : spec.args;
  const startupTimeout = spec.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const envFunction = typeof spec.env === 'function' ? spec.env : undefined;
  const env = envFunction === undefined ? (spec.env as Readonly<Record<string, string>> | undefined) : await returned(() => envFunction({ port, services: services as ServerEnvContext['services'] }), label, startupTimeout, signal);
  if (env === STOPPED) return;
  const readyUrl =
    spec.readyUrl === undefined
      ? readyPathUrl(spec.readyPath, url, label)
      : readinessUrl(typeof spec.readyUrl === 'function' ? spec.readyUrl({ port, url }) : spec.readyUrl, `${label} readyUrl`);
  const command: SpawnedCommand = {
    executable: spec.executable,
    args,
    cwd: spec.cwd,
    env,
    inheritEnv: spec.inheritEnv,
    startupTimeout: spec.startupTimeout,
    shutdownTimeout: spec.shutdownTimeout,
    log: spec.log,
    reuseExisting: spec.reuseExisting,
  };
  const server = new ManagedProcess(label, command, runtime.projectRoot, { readyUrl }, {
    ci: runtime.ci,
    env: runtime.env,
    ...(runtime.notice === undefined ? {} : { notice: runtime.notice }),
    ready: (_label, _url, _durationMs, reused) => {
      if (reused) runtime.reused?.(name);
      // A process the runner didn't start keeps the environment it was
      // started with, so the variables the env function returned never reach it.
      if (reused && envFunction !== undefined) {
        runtime.notice?.(`${label}: the process at ${printableUrl(readyUrl)} didn't get the variables from its env function. Restart it with them, or give fixed ports to the services it uses`);
      }
    },
    unexpectedExit: (cause) => runtime.onUnexpectedExit?.(name, cause),
  });
  try {
    await server.start(signal, force);
    if (signal.aborted) return;
    yield { url, port };
  } finally {
    await server.stop(force);
  }
}

/** Resolves `readyPath` against `url`, ensuring it stays on the server's own origin. */
function readyPathUrl(readyPath: string, url: string, label: string): string {
  const resolved = new URL(readyPath, url);
  if (resolved.origin !== new URL(url).origin) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} readyPath must stay on the server's origin (${new URL(url).origin})`);
  }
  return resolved.href;
}

/** A free TCP port on `host`, picked by the system. */
async function freePort(host: string): Promise<number> {
  const bindHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (cause) => reject(new InfrastructureError('SERVICE_START_FAILED', `no free port on ${host}: ${errorMessage(cause)}`, { cause })));
    probe.listen(0, bindHost, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new InfrastructureError('SERVICE_START_FAILED', `no free port on ${host}`))));
    });
  });
}

/** The array an `args` function returned, checked like a static one. */
function builtArgs(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new ConfigurationError('INVALID_CONFIG', `${label} args must return an array of strings`);
  return value.map((arg: unknown, index) => commandString(arg, `${label} args[${index}]`));
}

/**
 * The variables an `env` function returned, checked, within `timeoutMs`.
 * A config or infrastructure error keeps its code; anything else is
 * `INVALID_CONFIG`, since the function is setup code. Resolves to `STOPPED`
 * when `signal` aborts first.
 */
async function returned(
  call: () => unknown,
  label: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>> | typeof STOPPED> {
  const waiting = new AbortController();
  const result = Promise.resolve()
    .then(call)
    .then(
      (value) => ({ value }),
      (cause: unknown) => ({ cause }),
    );
  try {
    const outcome = await Promise.race([
      result,
      sleep(timeoutMs, AbortSignal.any([signal, waiting.signal]))
        .catch(() => undefined)
        .then((): typeof STOPPED => STOPPED),
    ]);
    if (signal.aborted) return STOPPED;
    if (outcome === STOPPED) throw new InfrastructureError('APP_UNREACHABLE', `${label} env didn't return within ${timeoutMs} ms`);
    if ('cause' in outcome) {
      const { cause } = outcome;
      throw isE2EError(cause) && cause.category !== 'test' ? cause : new ConfigurationError('INVALID_CONFIG', `${label} env threw: ${errorMessage(cause)}`, { cause });
    }
    return returnedEnv(outcome.value, label);
  } finally {
    waiting.abort();
  }
}
