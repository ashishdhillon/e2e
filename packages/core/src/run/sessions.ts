/** Target identity and authenticated storage payloads. */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ResolvedTarget } from '../config/resolve.ts';
import { ConfigurationError } from '../internal/errors.ts';
import type { NormalizedBaseUrl } from '../internal/urls.ts';
import { canonicalDigest, canonicalJson } from '../internal/ids.ts';
import { snapshotJsonOptions } from '../internal/json-value.ts';
import { isRecord, obj } from '../internal/objects.ts';
import { redactOpeningError } from './redact-opening.ts';
import type { SavedSecrets } from './secrecy.ts';

export interface SessionIdentity {
  readonly targetId: string;
  readonly engineName: string;
  readonly engineVersion: string;
  readonly platform: string;
  readonly appIdentity: string;
}

/** Prefer an explicit identity, then the engine's stable app identifier, then the live handle URL. */
export function targetIdentity(target: ResolvedTarget, baseUrl?: NormalizedBaseUrl): SessionIdentity {
  const identity = target.identity ?? target.engine.appIdentity ?? (baseUrl === undefined ? undefined : baseUrl.origin + baseUrl.basePath);
  return {
    targetId: target.name,
    engineName: target.engine.name,
    engineVersion: target.engine.version,
    platform: target.platform,
    appIdentity: canonicalDigest(obj({ identity, environment: target.environment })),
  };
}

/**
 * Profiles partition recordings only. A login can still move between
 * different viewports on the same app.
 */
export function replayIdentity(target: ResolvedTarget, options?: object, baseUrl?: NormalizedBaseUrl): SessionIdentity {
  const identity = targetIdentity(target, baseUrl);
  try {
    const resolved = target.engine.replayProfile ? target.engine.replayProfile(options) : options;
    if (resolved === undefined) return identity;
    if (!isRecord(resolved)) throw new ConfigurationError('INVALID_CONFIG', 'replayProfile() must return a plain object or undefined');
    const profile = snapshotJsonOptions(resolved, 'replayProfile()');
    if (!Object.keys(profile).length) return identity;
    return { ...identity, appIdentity: canonicalDigest({ app: identity.appIdentity, profile }) };
  } catch (cause) {
    throw redactOpeningError(cause);
  }
}

/**
 * A sealed document's `state`: the AES-256-GCM ciphertext of the engine's
 * storage bytes, with its IV and tag. The envelope's engine identity says
 * whose bytes they are; nothing else does.
 */
export interface SealedState {
  algorithm: 'A256GCM';
  iv: string;
  tag: string;
  ciphertext: string;
}

/** The encrypted payload: the engine's storage bytes, as base64, beside the secret values the envelope names. */
interface SessionPayload {
  data: string;
  secrets: [string, string][];
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Seals a state into a `session-1` document: encrypts
 * the storage bytes and the secret values under `key` (AES-256-GCM, a fresh
 * random IV) and authenticates the rest of the document, `envelope` plus the
 * secret names and the clear part of `state`, as its canonical JSON. The
 * returned document keeps `envelope`'s keys first, in order, so its JSON
 * text is the shape each schema pins.
 */
export function sealSessionPayload<Envelope extends Record<string, unknown>>(
  envelope: Envelope,
  data: Uint8Array,
  secrets: SavedSecrets,
  key: Buffer,
): Envelope & { secrecy: { names: string[] }; state: SealedState } {
  const iv = randomBytes(IV_BYTES);
  const unsealed = {
    ...envelope,
    secrecy: { names: [...new Set(secrets.map(([secretName]) => secretName))] },
    state: {
      algorithm: 'A256GCM' as const,
      iv: iv.toString('base64'),
    },
  };
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(canonicalJson(unsealed), 'utf8'));
  const payload: SessionPayload = { data: Buffer.from(data).toString('base64'), secrets: secrets.map(([secretName, value]) => [secretName, value]) };
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
  return {
    ...unsealed,
    state: {
      ...unsealed.state,
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    },
  };
}

/**
 * Opens a document `sealSessionPayload` wrote: authenticates every field but
 * the tag and ciphertext under `key`, then decrypts and checks the payload.
 * An IV, tag, or ciphertext that is not a string, any tag but 16 bytes, a wrong key, or an edited byte is
 * `SESSION_INVALID` with `messages.authFailed`; a payload of another shape
 * is `SESSION_INVALID` with `messages.invalidPayload`. Neither error carries
 * the plaintext.
 */
export function openSessionPayload(
  envelope: { readonly state: SealedState },
  key: Buffer,
  messages: { readonly authFailed: string; readonly invalidPayload: string },
): SessionPayload {
  const { tag, ciphertext, ...aadState } = envelope.state;
  let plaintext: string;
  try {
    // Inside the try: `canonicalJson` throws on a value JSON cannot carry, such as an unknown field of 1e400.
    const aad = Buffer.from(canonicalJson({ ...envelope, state: aadState }), 'utf8');
    // Strings only: `Buffer.from` also takes the tag as an array of bytes.
    if (![envelope.state.iv, tag, ciphertext].every((field: unknown) => typeof field === 'string')) throw new TypeError('the IV, tag, and ciphertext must be strings');
    // A fixed tag length: GCM would otherwise accept a truncated tag, which is easier to forge.
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.state.iv, 'base64'), { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch (cause) {
    throw new ConfigurationError('SESSION_INVALID', messages.authFailed, { cause });
  }
  return parseSessionPayload(plaintext, messages.invalidPayload);
}

/** The storage a payload carries, as the engine's `storage.set` takes it. */
export function payloadData(payload: SessionPayload): Blob {
  return new Blob([Buffer.from(payload.data, 'base64')]);
}

/** Parses an authenticated payload; one `sealSessionPayload` did not write is SESSION_INVALID. */
function parseSessionPayload(text: string, invalidMessage: string): SessionPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // No cause: a JSON syntax error quotes the text it failed on, here the decrypted payload.
    throw new ConfigurationError('SESSION_INVALID', invalidMessage);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('data' in parsed) ||
    typeof parsed.data !== 'string' ||
    !('secrets' in parsed) ||
    !Array.isArray(parsed.secrets) ||
    !parsed.secrets.every(
      (entry) => Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === 'string'),
    )
  ) {
    throw new ConfigurationError('SESSION_INVALID', invalidMessage);
  }
  return parsed as SessionPayload;
}
