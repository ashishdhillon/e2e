/**
 * One session over an in-memory engine with its handle open, for unit tests
 * of the session and what is built over it: the engine's worker is started
 * for the session alone, as a worker's first attempt would start it.
 */

import { tmpdir } from 'node:os';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import { createHandleSession, type SessionEvent } from '@e2e-dev/core/lib/engine/session';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';

export interface OpenEngineSessionOptions {
  /** The target the session reports for; default `fake`. */
  readonly targetName?: string;
  /** Where the session writes screenshots and videos; default the system temp directory. */
  readonly artifactsDir?: string;
  /** Whether the session keeps a trace, so the engine may report snapshots. */
  readonly traced?: boolean;
  /** A program's own ear on the handle. */
  readonly onEvent?: (event: SessionEvent) => void;
  /** Redacts what the session names files with and tells `onEvent`; default none. */
  readonly redact?: (text: string) => string;
  /** Aborts the start and the open; default never. */
  readonly signal?: AbortSignal;
}

/** Starts `engine`'s worker and opens one session's handle on it. */
export async function openEngineSession(engine: Engine, options: OpenEngineSessionOptions = {}): Promise<TargetSession> {
  const signal = options.signal ?? new AbortController().signal;
  const worker = engine.start === undefined
    ? { launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }
    : await engine.start({ projectRoot: process.cwd(), headed: false, signal, onEvent: () => undefined });
  const { session, open } = createHandleSession({
    engine,
    targetName: options.targetName ?? 'fake',
    artifactsDir: options.artifactsDir ?? tmpdir(),
    ...(options.traced === undefined ? {} : { traced: options.traced }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    ...(options.redact === undefined ? {} : { redact: options.redact }),
  });
  try {
    await open(worker, { signal });
    return session;
  } catch (cause) {
    await session.close({ origin: 'test', signal: AbortSignal.timeout(1_000), timeoutMs: 1_000 });
    throw cause;
  }
}
