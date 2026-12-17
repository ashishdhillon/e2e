/**
 * What an engine returns, held to the contract at the seam: a wrong shape
 * fails where the engine produced it, not as a missing member later.
 */

import path from 'node:path';
import { isPlainObject } from '../internal/options.ts';
import { EngineError, KNOWN_LOCATOR_ACTION_KINDS, POINTER_ACTION_KINDS } from './contract.ts';
import type { Engine, EngineExtension, EngineSessionHandle, EngineStepFactory, EngineStorageData } from './index.ts';
import type { ViewportIntersection } from './surface.ts';

const ENGINE_FUNCTIONS = ['redactions', 'validateOverrides', 'doctor', 'replayProfile', 'provision', 'start'] as const;

/** Why an object is not an `Engine`, or undefined when it is one. */
export function engineProblem(value: object): string | undefined {
  const candidate = value as Record<string, unknown>;
  const name = candidate['name'];
  if (typeof name !== 'string' || name.trim() === '') return 'engine: name must be a non-empty string';
  const prefix = `engine "${name}"`;
  if (typeof candidate['prepare'] === 'function') {
    return `${prefix}: prepare() is no longer supported on engines. Move resource allocation to provision() and runtime startup to start()`;
  }
  for (const key of ['version', 'platform'] as const) {
    const field = candidate[key];
    if (typeof field !== 'string' || field.trim() === '') return `${prefix}: ${key} must be a non-empty string`;
  }
  for (const key of ['appIdentity', 'service'] as const) {
    const field = candidate[key];
    if (field !== undefined && (typeof field !== 'string' || field.trim() === '')) return `${prefix}: ${key} must be a non-empty string`;
  }
  for (const key of ENGINE_FUNCTIONS) {
    if (candidate[key] !== undefined && typeof candidate[key] !== 'function') return `${prefix}: ${key} must be a function`;
  }
  return undefined;
}

/** Runs `engine.validateOverrides` synchronously; rejects thenable returns so async validators never escape. */
export function validateEngineOverrides(engine: Pick<Engine, 'name' | 'validateOverrides'>, overrides: object): void {
  const result: unknown = engine.validateOverrides?.(overrides);
  if (typeof result === 'object' && result !== null && 'then' in result && typeof (result as { then?: unknown }).then === 'function') {
    Promise.resolve(result).catch(() => undefined);
    throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} validateOverrides() must be synchronous`, { retryable: false });
  }
}

/**
 * Portable POSIX form of a relative `appPath` for `Engine.appIdentity`.
 * Absolute paths carry host-specific directories, so they return `undefined`.
 */
export function portableAppPath(appPath: string | undefined): string | undefined {
  if (appPath === undefined) return undefined;
  const posix = appPath.replaceAll('\\', '/');
  if (path.posix.isAbsolute(posix) || /^[a-zA-Z]:\//.test(posix)) return undefined;
  return path.posix.normalize(posix);
}

/** Structural check for an `Engine` at untyped config, `launch`, and MCP boundaries. */
export function isEngine(value: unknown): value is Engine {
  return typeof value === 'object' && value !== null && engineProblem(value) === undefined;
}

/**
 * What `storage.get` returned, held to `EngineStorageData` at the seam: bytes,
 * and an ISO-8601 `expiresAt` when there is one. The message never quotes
 * the value, which is a credential.
 */
export function checkStorage(value: EngineStorageData, engineName: string): EngineStorageData {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: storage.get() ${what}`, { retryable: false });
  };
  if (typeof value !== 'object' || value === null) return invalid('must return { data, expiresAt? }');
  const { data, expiresAt } = value as Partial<Record<keyof EngineStorageData, unknown>>;
  if (!(data instanceof Blob)) invalid(`returned data of type ${typeof data}, not a Blob`);
  if (expiresAt !== undefined && (typeof expiresAt !== 'string' || !ISO_TIME.test(expiresAt) || Number.isNaN(Date.parse(expiresAt)))) {
    invalid('returned an expiresAt that is not an ISO-8601 time');
  }
  return value;
}

/** An ISO-8601 date and time with a zone, as `Date.prototype.toISOString` and most engines write it. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const EXTENSION_KEYS: readonly string[] = ['context', 'metadata', 'app', 'screen', 'keyboard', 'agentTools'] satisfies readonly (keyof EngineExtension)[];

/** An `extend` result held to its shape, so a wrong one fails where the engine built it, not as a missing member later. */
export function checkExtension(value: unknown, engineName: string): EngineExtension {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: extend() ${what}`, { retryable: false });
  };
  if (typeof value !== 'object' || value === null) return invalid('must return an object of { context, metadata, app, screen, keyboard, agentTools }');
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (!EXTENSION_KEYS.includes(key)) invalid(`${key} is no hook; extend() returns ${EXTENSION_KEYS.join(', ')}`);
    }
  }
  const { context, metadata, app, screen, keyboard, agentTools } = value as Partial<Record<keyof EngineExtension, unknown>>;
  if (context !== undefined && !isPlainObject(context)) invalid('context must be a plain object of members');
  if (metadata !== undefined && !isPlainObject(metadata)) invalid('metadata must be a plain object of facts');
  if (app !== undefined && !isPlainObject(app)) invalid('app must be a plain object of members');
  if (screen !== undefined && typeof screen !== 'function') invalid('screen must be a function that returns the members of one screen');
  if (keyboard !== undefined && typeof keyboard !== 'function') invalid("keyboard must be a function that returns one screen's keyboard");
  if (agentTools !== undefined && !isPlainObject(agentTools)) invalid('agentTools must be an object of defineTool values by name');
  return value as EngineExtension;
}

/**
 * Wraps the steps of each screen and keyboard. Every other member is read
 * off `extension` on each access, so a class-based extension keeps its
 * getters, their `this` (private fields included), and their late facts.
 */
export function withScreenSteps(extension: EngineExtension, wrap: (step: EngineStepFactory) => EngineStepFactory): EngineExtension {
  const { screen, keyboard } = extension;
  if (screen === undefined && keyboard === undefined) return extension;
  // A member the engine left out reads as undefined, as every reader of an extension takes it.
  const forwarded: { readonly [Key in keyof EngineExtension]-?: EngineExtension[Key] | undefined } = {
    get context() {
      return extension.context;
    },
    get metadata() {
      return extension.metadata;
    },
    get agentTools() {
      return extension.agentTools;
    },
    get app() {
      return extension.app;
    },
    screen: screen === undefined ? undefined : (shown, step) => screen.call(extension, shown, wrap(step)),
    keyboard: keyboard === undefined ? undefined : (core, step) => keyboard.call(extension, core, wrap(step)),
  };
  return forwarded as EngineExtension;
}

/**
 * An engine's `measureViewportIntersection` answer, held to the contract: a
 * matcher must never pass on a ratio outside 0 to 1, a missing verdict, or a
 * ratio that contradicts the verdict (`{ intersects: false, ratio: 1 }`).
 */
export function checkIntersection(value: ViewportIntersection, engineName: string): ViewportIntersection {
  const { intersects, ratio } = (value ?? {}) as Partial<Record<keyof ViewportIntersection, unknown>>;
  const validRatio =
    ratio === undefined || (typeof ratio === 'number' && ratio >= 0 && ratio <= 1 && ratio > 0 === intersects);
  if (typeof intersects !== 'boolean' || !validRatio) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `engine ${engineName} returned an invalid viewport intersection: intersects must be a boolean, and ratio a number from 0 to 1 that is above 0 exactly when intersects is true`,
      { retryable: false },
    );
  }
  return ratio === undefined ? { intersects } : { intersects, ratio };
}

/** The members of a handle that group a capability's methods or kinds: each an object when declared. */
const CAPABILITY_GROUPS = ['actions', 'pointerActions', 'keyboard', 'screens', 'storage', 'artifacts'] as const satisfies readonly (keyof EngineSessionHandle)[];

/**
 * What is wrong with the members an opened handle declares, or undefined:
 * a member that comes with another (`perform` with `actions`, `performAt`
 * with `pointerActions`, video's start with its stop, viewport geometry with
 * `locate`), a group missing a required method, and an action kind the
 * contract does not know. Read once at open, so a half-declared capability fails
 * there and not at its first use.
 */
export function handleShapeProblem(handle: EngineSessionHandle): string | undefined {
  if ('restart' in handle && typeof handle.restart === 'function') return 'declares the removed restart hook. Implement openApp(options, call) and handle options?.restart instead';
  const fn = (value: unknown): boolean => typeof value === 'function';
  for (const name of CAPABILITY_GROUPS) {
    const group: unknown = handle[name];
    if (group !== undefined && (typeof group !== 'object' || group === null)) return `declares ${name} as ${group === null ? 'null' : typeof group}, not an object`;
  }
  for (const name of ['logs', 'errors', 'domClasses'] as const) {
    const flag: unknown = handle[name];
    if (flag !== undefined && typeof flag !== 'boolean') return `declares ${name} as ${flag === null ? 'null' : typeof flag}, not a boolean`;
  }
  const kinds = (declared: { readonly kinds?: unknown } | undefined): boolean => Array.isArray(declared?.kinds) && declared.kinds.length > 0;
  const pairs: readonly (readonly [boolean, boolean, string])[] = [
    [handle.perform !== undefined, handle.actions !== undefined, 'declare perform and actions together'],
    [handle.performAt !== undefined, handle.pointerActions !== undefined, 'declare performAt and pointerActions together'],
    [handle.artifacts?.startVideo !== undefined, handle.artifacts?.stopVideo !== undefined, 'declare artifacts.startVideo and stopVideo together'],
  ];
  for (const [one, other, rule] of pairs) if (one !== other) return `must ${rule}`;
  if (handle.perform !== undefined && (!fn(handle.perform) || !kinds(handle.actions))) return 'must give perform with a non-empty actions.kinds';
  if (handle.performAt !== undefined && (!fn(handle.performAt) || !kinds(handle.pointerActions))) return 'must give performAt with a non-empty pointerActions.kinds';
  const unknownAction = unknownKind(handle.actions?.kinds, KNOWN_LOCATOR_ACTION_KINDS);
  if (unknownAction !== undefined) return `declares actions.kinds with an unknown kind ${describeKind(unknownAction.kind)}`;
  const unknownPointer = unknownKind(handle.pointerActions?.kinds, POINTER_ACTION_KINDS);
  if (unknownPointer !== undefined) return `declares pointerActions.kinds with an unknown kind ${describeKind(unknownPointer.kind)}`;
  const groups: readonly (readonly [string, object | undefined, readonly string[]])[] = [
    ['keyboard', handle.keyboard, ['type', 'press']],
    ['screens', handle.screens, ['list', 'focus', 'close']],
    ['storage', handle.storage, ['get', 'set']],
    ['artifacts', handle.artifacts, ['screenshot']],
  ];
  for (const [name, group, required] of groups) {
    const missing = group === undefined ? undefined : required.find((method) => !fn((group as Record<string, unknown>)[method]));
    if (missing !== undefined) return `declares ${name} without ${name}.${missing}()`;
  }
  for (const key of ['open', 'url', 'title'] as const) {
    if (handle.screens?.[key] !== undefined && !fn(handle.screens[key])) return `declares screens.${key} as a non-function`;
  }
  if (handle.screens !== undefined && !fn(handle.observe)) return 'declares screens without observe';
  if (handle.artifacts?.startVideo !== undefined && (!fn(handle.artifacts.startVideo) || !fn(handle.artifacts.stopVideo))) return 'must give artifacts.startVideo and stopVideo as functions';
  if (handle.measureViewportIntersection !== undefined) {
    if (!fn(handle.measureViewportIntersection)) return 'declares measureViewportIntersection as a non-function';
    if (!fn(handle.locate)) return 'declares measureViewportIntersection without locate';
  }
  return undefined;
}

/** The first entry of `declared` that is not one of `known`, boxed so an `undefined` entry or sparse hole is still reported. */
function unknownKind(declared: readonly unknown[] | undefined, known: readonly string[]): { readonly kind: unknown } | undefined {
  if (declared === undefined) return undefined;
  for (let index = 0; index < declared.length; index += 1) {
    const kind = declared[index];
    if (typeof kind !== 'string' || !known.includes(kind)) return { kind };
  }
  return undefined;
}

/** Formats an invalid action kind for open-time handle diagnostics. */
function describeKind(kind: unknown): string {
  return typeof kind === 'string' ? `"${kind}"` : `of type ${typeof kind}`;
}
