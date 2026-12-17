/** Opaque secret and credential handles. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { credentialBrand, secretBrand, secretReferenceBrand } from './internal/brands.ts';
import { ConfigurationError } from './internal/errors.ts';
import { realmSlot } from './internal/realm-slot.ts';
import { credentialNamed, envName } from './config/secrets.ts';
import type { Credential, Credentials, Secret, SecretPurpose, Secrets } from './types.ts';

/** One secret as the registry knows it: its name and what it is for. */
export interface RegisteredSecret {
  readonly name: string;
  readonly purpose: SecretPurpose;
}

/**
 * What the handles resolve against, as the resolved config carries it: the
 * run's accounts, the `config.secrets` entries, and every secret the run
 * holds. Named structurally rather than picked from `ResolvedConfig`, so the
 * public `secrets` surface pulls no config module, and none of its imports,
 * into a consumer's types.
 */
export interface SecretStore<Entry extends RegisteredSecret = RegisteredSecret> {
  readonly credentials: ReadonlyMap<string, { readonly name: string; readonly username: string; readonly password: Entry }>;
  readonly secrets: ReadonlyMap<string, Entry>;
  readonly allSecrets: ReadonlyMap<string, Entry>;
}

export type SecretRegistry = SecretStore<RegisteredSecret>;

/** Global slot so test modules in an isolated realm reach the runner's registry. */
const registrySlot = realmSlot<SecretRegistry>('e2e.secrets.v1');

/** Config evaluation hides any active run's registry so `credentials.user()` never reads another host's accounts. */
const configReferences = realmSlot<AsyncLocalStorage<true>>('e2e.secrets.config-references.v1');

/** Async-local and realm-shared: concurrent attempts keep their own registry untouched. */
export function withConfigSecretReferences<T>(load: () => T): T {
  let scope = configReferences.get(globalThis);
  if (scope === undefined) {
    scope = new AsyncLocalStorage<true>();
    configReferences.set(globalThis, scope);
  }
  return scope.run(true, load);
}

/** Installed by the runner once config resolution completes. */
export function setSecretRegistry(registry: SecretRegistry | undefined): void {
  if (registry === undefined) registrySlot.delete(globalThis);
  else registrySlot.set(globalThis, registry);
}

/** The registries standalone workers hold, oldest first; the newest is the one installed. */
const holds: { readonly registry: SecretRegistry }[] = [];

/** Installs the newest outstanding hold's registry, or clears the slot when none remain. */
function installHeld(): void {
  const newest = holds.at(-1);
  if (newest === undefined) registrySlot.delete(globalThis);
  else registrySlot.set(globalThis, newest.registry);
}

/**
 * Installs `registry` for a standalone worker until the returned release runs.
 * Several may hold one at once, as parallel `e2e mcp` sessions do: releasing
 * one installs the newest registry still held, and releasing the last clears
 * the slot, so closing one session never leaves another resolving against none.
 */
export function holdSecretRegistry(registry: SecretRegistry): () => void {
  const hold = { registry };
  holds.push(hold);
  installHeld();
  return () => {
    const index = holds.indexOf(hold);
    if (index === -1) return;
    holds.splice(index, 1);
    // A registry a run installed since stays installed.
    if (registrySlot.get(globalThis) !== registry) return;
    installHeld();
  };
}

/**
 * The code an unresolvable secret fails with: a credential's password is a
 * credential problem, any other secret a secret problem.
 */
export function unavailableCode(secret: Pick<Secret, 'purpose'>): 'AUTH_CREDENTIAL_UNAVAILABLE' | 'SECRET_UNAVAILABLE' {
  return secret.purpose === 'password' ? 'AUTH_CREDENTIAL_UNAVAILABLE' : 'SECRET_UNAVAILABLE';
}

/** The installed registry, unless a config is being evaluated. */
function currentRegistry(): SecretRegistry | undefined {
  if (configReferences.get(globalThis)?.getStore() === true) return undefined;
  return registrySlot.get(globalThis);
}

function requireRegistry(caller: string, code: 'AUTH_CREDENTIAL_UNAVAILABLE' | 'SECRET_UNAVAILABLE'): SecretRegistry {
  const registry = currentRegistry();
  if (registry === undefined) {
    throw new ConfigurationError(code, `${caller} is only available while the e2e runner is active`);
  }
  return registry;
}

/** The opaque handle of a secret the registry holds, for credentials and hosts that hand configured secrets to a step (`e2e mcp`, `launch`). */
export function secretHandle({ name, purpose }: RegisteredSecret): Secret {
  return Object.freeze({ name, purpose, [secretBrand]: true as const });
}

/**
 * The opaque reference `secrets.get()` always returns: pure and independent of
 * any installed registry, so evaluating a config or helper module at any point
 * (before a run, during test collection, or under `--config <other>`) never
 * reads or fails against another config's registry. Core checks the name when
 * `locator.fill` or `agent.*` params use the handle. Turned into a string
 * (a template literal, `String()`, `+`, `JSON.stringify`) it throws: the handle
 * carries a name, never the value, and coercing it would pass the reference off
 * as a string where only a value fits.
 */
function secretReference(name: string): Secret {
  const notAValue = (): never => {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `secrets.get(${JSON.stringify(name)}) is a reference to a secret, not its value: pass it to locator.fill or agent.act params; where a string is needed, such as a command's env or an agent's context, read the value yourself (process.env)`,
    );
  };
  const handle = {
    name,
    purpose: 'generic-secret' as const,
    [secretBrand]: true as const,
    [secretReferenceBrand]: true as const,
  };
  Object.defineProperties(handle, {
    toString: { value: notAValue },
    toJSON: { value: notAValue },
    [Symbol.toPrimitive]: { value: notAValue },
  });
  return Object.freeze(handle);
}

/** Whether a value is a `Secret` handle, from this module instance or another realm's. */
export function isSecret(value: unknown): value is Secret {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[secretBrand] === true
  );
}

/** Whether `secret` came from `secrets.get()`, so it resolves only from `config.secrets`, never from `config.credentials`. */
export function isSecretReference(secret: Secret): boolean {
  return Reflect.get(secret, secretReferenceBrand) === true;
}

/** Error message for a `secrets.get(name)` absent from `config.secrets` and `launch({ secrets })`, naming the credential when one matches. */
export function missingSecretMessage(name: string, configuredCredentials: SecretStore['credentials']): string {
  const credential = credentialNamed(name, configuredCredentials);
  const hint = credential === undefined
    ? ''
    : `; credential "${credential.name}"'s password is credentials.user(${JSON.stringify(credential.name)}).password`;
  return `secret "${name}" is not configured; add it to config.secrets (launch({ secrets }) in a program) or set ${envName('E2E_SECRET', name)}${hint}`;
}

/**
 * Looks up `secret` in `store`, keeping `secrets.get()` references in the
 * `config.secrets` namespace so they never resolve a credential's password.
 */
export function lookupSecret<Entry extends RegisteredSecret>(
  secret: Secret,
  store: Pick<SecretStore<Entry>, 'allSecrets'> & Partial<Pick<SecretStore<Entry>, 'secrets'>>,
): Entry | undefined {
  if (isSecretReference(secret)) {
    return store.secrets?.get(secret.name);
  }
  return store.allSecrets.get(secret.name);
}

/** Resolves `secret` in `store`, throwing `SECRET_UNAVAILABLE` or `AUTH_CREDENTIAL_UNAVAILABLE` when absent. */
export function requireSecret<Entry extends RegisteredSecret>(
  secret: Secret,
  store: SecretStore<Entry>,
): Entry {
  const registered = lookupSecret(secret, store);
  if (registered !== undefined) return registered;
  if (isSecretReference(secret)) {
    throw new ConfigurationError('SECRET_UNAVAILABLE', missingSecretMessage(secret.name, store.credentials));
  }
  throw new ConfigurationError(unavailableCode(secret), `secret "${secret.name}" is not configured`);
}

/** The account `name` in `registry`, its password as a handle. */
export function credentialIn(registry: SecretRegistry, name: string): Credential {
  const resolved = registry.credentials.get(name);
  if (resolved === undefined) {
    throw new ConfigurationError(
      'AUTH_CREDENTIAL_UNAVAILABLE',
      `credential "${name}" is not configured; add it to config.credentials or E2E_USER_* variables`,
    );
  }
  return Object.freeze({
    name,
    username: resolved.username,
    password: secretHandle(resolved.password),
    [credentialBrand]: true as const,
  });
}

export const credentials: Credentials = Object.freeze({
  user(name: string): Credential {
    return credentialIn(requireRegistry('credentials.user()', 'AUTH_CREDENTIAL_UNAVAILABLE'), name);
  },
});

export const secrets: Secrets = Object.freeze({
  get(name: string): Secret {
    return secretReference(name);
  },
});
