/**
 * The `e2e mcp` command: claims stdout for the protocol, then serves. Over
 * stdio, stdout is the JSON-RPC stream, so anything else that writes there
 * (a stray console.log, a library banner) would corrupt the handshake. The
 * transport keeps the process's own stdout writer, and everything else that
 * reaches process.stdout or process.stderr goes to stderr, redacted, for the
 * whole process: user code runs here and may print a secret.
 */

import { Writable } from 'node:stream';
import { errorMessage, exitCodeForCategory, classifyError } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { onBun } from './internal/runtime.ts';
import { serveMcp, type ServeOptions } from './mcp/server.ts';
import { redirectProcessOutput, SessionOutput } from './session/output.ts';
import { guardSessionProcess, readProjectTelemetry } from './session/process.ts';
import { mcpSessionEvent } from './telemetry/events.ts';
import type { Telemetry } from './telemetry/telemetry.ts';

export { readProjectTelemetry } from './session/process.ts';

export interface McpCommandOptions {
  config?: string | undefined;
  target?: string | undefined;
  headed?: boolean | undefined;
  maxSessions?: number | undefined;
}

/**
 * Takes over the process's stdout and stderr: the returned protocol stream
 * still reaches the real stdout, and every other write to either stream goes
 * through `output` to stderr. The protocol stream wraps the original writer
 * rather than opening file descriptor 1 again: once Node has set up
 * `process.stdout` on a pipe, the descriptor is non-blocking, and a plain
 * `fs` write to it fails with EAGAIN as soon as the client reads slower than
 * the server writes (a screenshot result), killing the server. The socket
 * writer queues and retries instead.
 */
function claimStdio(): { protocol: Writable; output: SessionOutput } {
  const stdout = process.stdout;
  const stderr = process.stderr;
  const writeStdout = stdout.write.bind(stdout) as (chunk: Buffer, callback: (error?: Error | null) => void) => boolean;
  const writeStderr = stderr.write.bind(stderr) as (chunk: string, callback?: () => void) => boolean;
  const output = new SessionOutput(writeStderr, processSecrets, 'e2e mcp');
  // Kept installed through process exit so late user timers never write raw secrets to stdout or stderr.
  redirectProcessOutput(output, { forwardDrain: true });
  const protocol = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      writeStdout(chunk, callback);
    },
  });
  // A client that went away fails the pipe with EPIPE; the protocol stream
  // carries the error to the server, which closes its sessions and exits.
  // A client that captured stderr takes that pipe with it too, and the
  // diagnostics written while the sessions close must not kill the server
  // before its app processes stop.
  stdout.on('error', (error) => protocol.destroy(error));
  stderr.on('error', () => undefined);
  return { protocol, output };
}

/**
 * Records each MCP session as it ends and sends it at once: a server lives
 * as long as its client, and one its client kills never reaches the flush
 * at exit.
 */
export function sessionTelemetry(telemetry: Telemetry): NonNullable<ServeOptions['onSessionEnd']> {
  return (summary, client) => {
    telemetry.record(mcpSessionEvent(summary, client));
    void telemetry.sendQueued();
  };
}

/** Runs the server until the client disconnects or a signal arrives; returns the exit code. */
export async function mcp(version: string, options: McpCommandOptions, telemetry: Telemetry): Promise<number> {
  const { protocol, output } = claimStdio();
  const stop = new AbortController();
  const guard = guardSessionProcess({
    output,
    prefix: 'e2e mcp',
    maxSessions: options.maxSessions,
    onStop: () => stop.abort(),
  });
  try {
    const code = await serveMcp({
      cwd: process.cwd(),
      configPath: options.config,
      target: options.target,
      headed: options.headed === true,
      maxSessions: onBun ? 1 : options.maxSessions,
      env: process.env,
      version,
      stdin: process.stdin,
      stdout: protocol,
      log: (line) => output.log(`e2e mcp: ${line}`),
      output,
      signal: stop.signal,
      onSessionEnd: sessionTelemetry(telemetry),
    });
    await readProjectTelemetry({ cwd: process.cwd(), config: options.config, loaded: guard.loadedConfigs }, output, telemetry);
    return guard.crashed() ? 1 : code;
  } catch (cause) {
    const error = classifyError(cause);
    output.log(`e2e mcp: ${error.code}: ${processSecrets.redact(errorMessage(cause))}`);
    return exitCodeForCategory(error.category);
  } finally {
    output.end();
    guard.dispose();
  }
}
