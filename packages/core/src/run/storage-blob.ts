/**
 * What a storage Blob carries besides its bytes, in this process: the
 * secrets its session knew, whose engine and app read it, and when it
 * expires. Kept by the Blob object itself, so the same Blob passed on
 * restores with all three, and bytes reloaded from disk carry none.
 */

import type { NormalizedBaseUrl } from '../internal/urls.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import type { RestoredState } from './engine-host.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import type { SecretLedger } from '../internal/redact.ts';
import type { SavedSecrets } from './secrecy.ts';
import { targetIdentity } from './sessions.ts';

interface StorageFacts {
  readonly secrets: SavedSecrets;
  readonly identity: string;
  readonly baseUrl: NormalizedBaseUrl | undefined;
  readonly expiresAt: string | undefined;
}

/** On `globalThis`, as the shared secrets are: the context that reads a blob and the one that restores it may come from two copies of this module. */
const storageFactsSlot = realmSlot<WeakMap<Blob, StorageFacts>>('e2e.storageBlobs.v1');

function storageFactsMap(): WeakMap<Blob, StorageFacts> {
  let map = storageFactsSlot.get(globalThis);
  if (map === undefined) {
    map = new WeakMap();
    storageFactsSlot.set(globalThis, map);
  }
  return map;
}

/**
 * Whose storage a Blob is: the engine and its version, the platform, and
 * the app's identity. Another version of an engine may store in another
 * shape. A target's name is left out, so another program's target over the
 * same app restores it.
 */
function storageIdentity(target: ResolvedTarget, baseUrl: NormalizedBaseUrl | undefined): string {
  const { engineName, engineVersion, platform, appIdentity } = targetIdentity(target, baseUrl);
  return JSON.stringify([engineName, engineVersion, platform, appIdentity]);
}

/** Remembers, on the Blob `context.storage.get()` read on `target`, the secrets `ledger` knows and when the storage expires. */
export function rememberStorage(storage: Blob, ledger: SecretLedger, target: ResolvedTarget, expiresAt: string | undefined, baseUrl: NormalizedBaseUrl | undefined): void {
  storageFactsMap().set(storage, { secrets: ledger.entries(), identity: storageIdentity(target, baseUrl), baseUrl, expiresAt });
}

/**
 * The secrets `storage` restores into `target` with, after refusing a Blob
 * read on another engine, engine version, or app (`SESSION_MISMATCH`) or one past its expiry
 * (`SESSION_EXPIRED`). A Blob no context read in this process, such as one
 * loaded from disk, carries no facts: it restores with no secrets, unchecked.
 */
export function restorableStorage(api: string, storage: Blob, target: ResolvedTarget, session?: { readonly baseUrl: NormalizedBaseUrl | undefined }): SavedSecrets {
  const facts = storageFactsMap().get(storage);
  if (facts === undefined) return [];
  // Preflight checks the known metadata. Only an open handle can supply the destination URL.
  if (facts.identity !== storageIdentity(target, session === undefined ? facts.baseUrl : session.baseUrl)) {
    throw new ConfigurationError(
      'SESSION_MISMATCH',
      `${api} storage was read on another engine, engine version, or app than target "${target.name}" runs; restore it into a context of the same engine version and app`,
    );
  }
  if (facts.expiresAt !== undefined && Date.parse(facts.expiresAt) <= Date.now()) {
    throw new ConfigurationError('SESSION_EXPIRED', `${api} storage expired at ${facts.expiresAt}; read it again with context.storage.get()`);
  }
  return facts.secrets;
}

/** Checks the Blob both at opening and immediately before the engine restores it. */
export function restoredStorage(api: string, storage: Blob, target: ResolvedTarget): RestoredState {
  return {
    state: { data: storage },
    secrets: restorableStorage(api, storage, target),
    check: (baseUrl) => void restorableStorage(api, storage, target, { baseUrl }),
  };
}
