/** Per-run encrypted session store. */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { EngineStorageData } from '@e2e-dev/core/lib/engine/surface';
import { writeFileAtomic } from '@e2e-dev/core/lib/internal/atomic-write';
import { ConfigurationError, E2EError } from '@e2e-dev/core/lib/internal/errors';
import { timestamp } from '@e2e-dev/core/lib/internal/ids';
import type { SavedSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { openSessionPayload, payloadData, sealSessionPayload, type SealedState, type SessionIdentity } from '@e2e-dev/core/lib/run/sessions';

const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;

interface SessionEnvelope {
  schemaVersion: 'session-1';
  runId: string;
  name: string;
  targetId: string;
  engine: { name: string; version: string };
  platform: string;
  appIdentity: string;
  createdAt: string;
  expiresAt: string;
  /** Authenticated, never encrypted: which secrets the payload carries values for. */
  secrecy?: { names: string[] };
  state: SealedState;
}

/** What one saved session holds once decrypted. */
export interface SavedSession {
  readonly state: EngineStorageData;
  readonly secrets: SavedSecrets;
}

/**
 * Collects states saved by one setup attempt and owns the setup session
 * contract: each declared name saved exactly once, nothing undeclared.
 */
export class SessionStaging {
  private readonly staged = new Map<string, SavedSession & { readonly identity: SessionIdentity }>();

  constructor(private readonly declared: readonly string[]) {}

  /** Stages one captured state with the secret values and identity of the session it came from, rejecting duplicate or undeclared names. */
  stage(name: string, state: EngineStorageData, secrets: SavedSecrets, identity: SessionIdentity): void {
    if (this.staged.has(name)) {
      throw new E2EError('test', 'SESSION_CONTRACT', `session "${name}" saved twice`);
    }
    if (!this.declared.includes(name)) {
      throw new E2EError(
        'test',
        'SESSION_CONTRACT',
        `session "${name}" was not declared by this setup test`,
      );
    }
    this.staged.set(name, { state, secrets, identity });
  }

  /** Declared names the attempt finished without saving. */
  missing(): string[] {
    return this.declared.filter((name) => !this.staged.has(name));
  }

  entries(): IterableIterator<[string, SavedSession & { readonly identity: SessionIdentity }]> {
    return this.staged.entries();
  }
}

/** Holds the per-run AES-256-GCM key in memory and owns the session directory. */
export class SessionStore {
  private readonly key: Buffer;
  private readonly directory: string;
  /** Decrypted states by target and name; see `load`. */
  private readonly loaded = new Map<string, Promise<SavedSession>>();

  private constructor(
    private readonly runId: string,
    sessionsRoot: string,
    key: Buffer,
  ) {
    this.key = key;
    this.directory = path.join(sessionsRoot, runId);
  }

  /** Opens the store for a new run, generating its key. */
  static create(runId: string, sessionsRoot: string): SessionStore {
    return new SessionStore(runId, sessionsRoot, randomBytes(32));
  }

  /** Opens the store in a worker, reusing the key the runner generated. */
  static forWorker(runId: string, sessionsRoot: string, key: Buffer): SessionStore {
    if (key.length !== 32) {
      throw new E2EError('infrastructure', 'SESSION_KEY_INVALID', 'session key must be 32 bytes');
    }
    return new SessionStore(runId, sessionsRoot, key);
  }

  /** Base64 key for transfer to worker processes over IPC (never disk/env). */
  exportKeyForWorker(): string {
    return this.key.toString('base64');
  }

  private ensureDirectory(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }

  private filePath(targetId: string, name: string): string {
    const digest = createHash('sha256')
      .update(`${targetId}\u0000${name}`)
      .digest('hex')
      .slice(0, 16);
    return path.join(
      this.directory,
      `${fileNamePart(targetId)}--${fileNamePart(name)}-${digest}.json`,
    );
  }

  /**
   * Encrypts and atomically persists one captured engine state. The secret
   * values the saving session learned ride inside the ciphertext, beside the
   * state they may be stored in, so the session that restores it redacts
   * them too; the envelope names them in the clear, authenticated.
   */
  async save(name: string, identity: SessionIdentity, { state, secrets }: SavedSession): Promise<void> {
    this.ensureDirectory();
    const now = Date.now();
    const createdAt = timestamp(new Date(now));
    let expiryMs = now + MAX_SESSION_AGE_MS;
    if (state.expiresAt !== undefined) {
      const stateExpiry = Date.parse(state.expiresAt);
      if (Number.isNaN(stateExpiry) || stateExpiry <= now) {
        throw new E2EError('test', 'SESSION_EXPIRED', 'state expiry is at or before creation');
      }
      if (stateExpiry < expiryMs) expiryMs = stateExpiry;
    }
    const expiresAt = new Date(expiryMs).toISOString();

    const envelope: SessionEnvelope = sealSessionPayload(
      {
        schemaVersion: 'session-1' as const,
        runId: this.runId,
        name,
        targetId: identity.targetId,
        engine: {
          name: identity.engineName,
          version: identity.engineVersion,
        },
        platform: identity.platform,
        appIdentity: identity.appIdentity,
        createdAt,
        expiresAt,
      },
      new Uint8Array(await state.data.arrayBuffer()),
      secrets,
      this.key,
    );

    const target = this.filePath(identity.targetId, name);
    await writeFileAtomic(target, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
  }

  /**
   * Validates identity and expiry, then decrypts one session state. A
   * session is immutable for the life of the run that produced it, so the
   * decrypted state is memoized per store: a worker running many consumers
   * of one session reads and decrypts its file once. Its expiry is still
   * checked on every load: an immutable state can expire between consumers.
   */
  async load(name: string, identity: SessionIdentity): Promise<SavedSession> {
    const memoKey = [
      identity.targetId,
      identity.engineName,
      identity.engineVersion,
      identity.platform,
      identity.appIdentity,
      name,
    ].join('\u0000');
    const cached = this.loaded.get(memoKey);
    if (cached !== undefined) {
      const saved = await cached;
      assertSessionNotExpired(name, saved.state.expiresAt);
      return saved;
    }
    const loading = this.loadUncached(name, identity);
    this.loaded.set(memoKey, loading);
    try {
      return await loading;
    } catch (cause) {
      this.loaded.delete(memoKey);
      throw cause;
    }
  }

  private async loadUncached(name: string, identity: SessionIdentity): Promise<SavedSession> {
    let rawText: string;
    try {
      rawText = await readFile(this.filePath(identity.targetId, name), 'utf8');
    } catch (cause) {
      throw new ConfigurationError('SESSION_UNAVAILABLE', `session "${name}" was not produced`, {
        cause,
      });
    }
    const envelope = parseEnvelope(rawText, name);
    if (
      envelope.schemaVersion !== 'session-1' ||
      envelope.runId !== this.runId ||
      envelope.targetId !== identity.targetId ||
      envelope.engine.name !== identity.engineName ||
      envelope.engine.version !== identity.engineVersion ||
      envelope.platform !== identity.platform ||
      envelope.appIdentity !== identity.appIdentity
    ) {
      throw new ConfigurationError(
        'SESSION_MISMATCH',
        `session "${name}" does not match the current run/target/engine identity`,
      );
    }
    assertSessionNotExpired(name, envelope.expiresAt);

    const payload = openSessionPayload(envelope, this.key, {
      authFailed: `session "${name}" failed authentication`,
      invalidPayload: `session "${name}" has an unexpected payload`,
    });
    return {
      state: { data: payloadData(payload), expiresAt: envelope.expiresAt },
      secrets: payload.secrets,
    };
  }

  /** Deletes the run's session directory. */
  cleanup(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

/** Refuses an expired saved session, whether freshly decrypted or already cached. */
function assertSessionNotExpired(name: string, expiresAt: string | undefined): void {
  if (expiresAt !== undefined && Date.parse(expiresAt) <= Date.now()) {
    throw new ConfigurationError('SESSION_EXPIRED', `session "${name}" is expired`);
  }
}

const FILE_NAME_PART_MAX = 40;

/**
 * The readable prefix of a session file name for one of its parts: every
 * character outside `[A-Za-z0-9_]`, `-` and `.` included, becomes `%XX`, so
 * the part carries no path separator or `..` segment, then the result is cut
 * to a fixed length. A session name may be 128 characters and a target name
 * any length, and the escape triples a dash, so the cut keeps the whole file
 * name, with the atomic-write suffix, far under the 255-byte component limit.
 * The digest `filePath` appends is what tells two pairs apart, so target
 * `a--b` with session `c` and target `a` with session `b--c` are two files
 * even where their prefixes agree.
 */
function fileNamePart(value: string): string {
  return Array.from(Buffer.from(value, 'utf8'), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  })
    .join('')
    .slice(0, FILE_NAME_PART_MAX);
}

/** Parses an envelope file, classifying a corrupt or truncated one as SESSION_INVALID. */
function parseEnvelope(rawText: string, name: string): SessionEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new ConfigurationError('SESSION_INVALID', `session "${name}" is not valid JSON`, {
      cause,
    });
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { state?: unknown }).state !== 'object' ||
    (parsed as { state: unknown }).state === null ||
    typeof (parsed as { engine?: unknown }).engine !== 'object' ||
    (parsed as { engine: unknown }).engine === null
  ) {
    throw new ConfigurationError('SESSION_INVALID', `session "${name}" has an unexpected shape`);
  }
  return parsed as SessionEnvelope;
}
