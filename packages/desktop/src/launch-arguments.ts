/**
 * A desktop engine's `app.launchArguments`: the shape check at config load,
 * and the object form spelled as macOS user defaults.
 */

import type { LaunchArgumentValue } from '@e2e-dev/core';
import { ConfigurationError } from '@e2e-dev/core/engine';

/** Launch arguments after the shape check: a list of strings, or the object form with its `undefined` entries gone. */
export type ResolvedLaunchArguments = readonly string[] | Readonly<Record<string, LaunchArgumentValue>>;

/** What an old-style plist string may hold unquoted. `NSUserDefaults` reads a bare value that starts with `-` as the next argument's name. */
const PLIST_UNQUOTED = /^[A-Za-z0-9_$/:.][A-Za-z0-9_$/:.-]*$/;

/** What an argument name may not hold: a control character, or whitespace other than a plain space. */
const CONTROL_OR_NON_SPACE_WHITESPACE = /[^\S ]|\p{Cc}/u;

const LAUNCH_ARGUMENTS_SHAPE = 'an array of strings or an object of argument name to string, number, boolean, or array of strings';

/**
 * Launch arguments as declared: a list of strings, or a plain object of
 * argument name (non-empty, no leading dash, no control characters, no
 * whitespace but spaces inside it) to string, finite number below 2^53 in
 * magnitude, boolean, or list of strings, none holding a NUL character. A
 * name may hold spaces, as a user-defaults key such as
 * `NSSplitView Subview Frames Main` does: every engine sends it as one
 * process argument. A space at either end, or any other whitespace, is a
 * typo the app would never read. An `undefined` value, read from the
 * environment, is the entry left out. A malformed one fails with `INVALID_CONFIG`.
 */
export function checkLaunchArguments(label: string, declared: unknown): ResolvedLaunchArguments | undefined {
  if (declared === undefined) return undefined;
  if (Array.isArray(declared)) {
    const index = declared.findIndex((argument) => typeof argument !== 'string');
    if (index !== -1) {
      fail(`${label} must be ${LAUNCH_ARGUMENTS_SHAPE}; item ${index} is ${describe(declared[index])}`);
    }
    const nul = declared.findIndex((argument: string) => argument.includes('\u0000'));
    if (nul !== -1) fail(`${label} item ${nul} holds a NUL character`);
    return declared as readonly string[];
  }

  if (!isPlainObject(declared)) {
    fail(`${label} must be ${LAUNCH_ARGUMENTS_SHAPE}, got ${describe(declared)}`);
  }
  const entries: [string, LaunchArgumentValue][] = [];
  for (const [name, value] of Object.entries(declared)) {
    if (value === undefined) continue;
    if (name === '') fail(`${label} has an empty argument name`);
    if (CONTROL_OR_NON_SPACE_WHITESPACE.test(name)) {
      fail(`${label} argument name ${JSON.stringify(name)} must have no control characters and no whitespace other than a space`);
    }
    if (name !== name.trim()) {
      fail(`${label} argument name ${JSON.stringify(name)} must not start or end with a space`);
    }
    if (name.startsWith('-')) {
      fail(`${label} argument name ${JSON.stringify(name)} starts with a dash; remove the dash, the engine adds it`);
    }
    if (Array.isArray(value)) {
      const index = value.findIndex((item) => typeof item !== 'string');
      if (index !== -1) fail(`${label}.${name} must be a string, number, boolean, or array of strings; item ${index} is ${describe(value[index])}`);
    } else if (!isLaunchArgumentScalar(value)) {
      fail(`${label}.${name} must be a string, number, boolean, or array of strings, got ${describe(value)}`);
    }
    if (holdsNul(value)) fail(`${label}.${name} holds a NUL character`);
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * Launch arguments as Apple process arguments. A list stays as it is. An
 * object becomes `-name value` for each entry, as `NSUserDefaults` reads it:
 * `YES` or `NO` for a boolean, an old-style plist array for a list, and a
 * quoted plist string for a value the parser would otherwise misread, such
 * as `(draft)` or `-1`.
 */
export function appleUserDefaults(launchArguments: ResolvedLaunchArguments): readonly string[] {
  if (Array.isArray(launchArguments)) return launchArguments;
  return Object.entries(launchArguments).flatMap(([name, value]) => [`-${name}`, appleUserDefault(value)]);
}

function appleUserDefault(value: LaunchArgumentValue): string {
  if (typeof value === 'boolean') return value ? 'YES' : 'NO';
  if (typeof value === 'number' || typeof value === 'string') return plistString(String(value));
  return `(${value.map(plistString).join(', ')})`;
}

/** An old-style plist string: bare when its characters allow and it does not open a `//` comment, else quoted with `\\` and `"` escaped. */
function plistString(item: string): string {
  return PLIST_UNQUOTED.test(item) && !item.startsWith('//') ? item : `"${item.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function isLaunchArgumentScalar(value: unknown): value is string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function holdsNul(value: LaunchArgumentValue): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  return Array.isArray(value) && value.some((item) => item.includes('\u0000'));
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') {
    const name: unknown = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return isPlainObject(value) ? 'an object' : typeof name === 'string' && name !== '' ? `a ${name}` : 'an object';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return 'a number beyond 2^53 - 1';
  }
  return `a ${typeof value}`;
}

/** True for a plain object (null-prototype or Object.prototype), false for arrays and class instances. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fail(message: string): never {
  throw new ConfigurationError('INVALID_CONFIG', message);
}
