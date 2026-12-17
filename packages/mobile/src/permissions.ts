/** The permission checks an engine's `app.permissions`, `app.open`, and `context.setPermission` share. */

import { ConfigurationError, rejectUnknownKeys, TestError } from '@e2e-dev/core/engine';
import { DEVICE_PERMISSIONS, type PermissionState } from './options.ts';

/** Every state a permission takes, kept equal to `PermissionState` by the compiler. */
const PERMISSION_STATES: readonly string[] = Object.keys({ grant: true, deny: true, reset: true } satisfies Record<PermissionState, true>);

/**
 * Refuses a permissions map before any device command: anything but `'all'`
 * or a plain object, a name agent-device does not set, naming the nearest,
 * or a state other than grant, deny, or reset. `INVALID_CONFIG` for a
 * engine's `app.permissions`, `INVALID_ARGUMENT` for a test's
 * `app.open`. An `undefined` state is skipped, as the preset skips it.
 */
export function assertPermissions(label: string, permissions: unknown, code: 'INVALID_CONFIG' | 'INVALID_ARGUMENT'): void {
  if (permissions === 'all') return;
  // A Map or class instance carries no own keys to check, and the preset would apply none of it.
  const prototype: unknown = typeof permissions === 'object' && permissions !== null ? Object.getPrototypeOf(permissions) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    permissionError(code, `${label} must be 'all' or a plain object of permission names to ${PERMISSION_STATES.join(', ')}`);
  }
  rejectUnknownKeys(label, permissions as object, DEVICE_PERMISSIONS, code);
  for (const [name, state] of Object.entries(permissions as Record<string, unknown>)) {
    if (state !== undefined) assertPermission(label, name, state, code);
  }
}

/**
 * Refuses one permission before any device command: a name that is not a
 * string or not one agent-device sets, naming the nearest, or a state other
 * than grant, deny, or reset, `undefined` included. The one owner of the
 * permission messages, for `assertPermissions` and `context.setPermission`.
 */
export function assertPermission(label: string, name: unknown, state: unknown, code: 'INVALID_CONFIG' | 'INVALID_ARGUMENT'): void {
  if (typeof name !== 'string') {
    permissionError(code, `${label} permission must be one of ${DEVICE_PERMISSIONS.join(', ')}, got type ${typeof name}`);
  }
  if (!(DEVICE_PERMISSIONS as readonly string[]).includes(name)) rejectUnknownKeys(label, { [name]: state }, DEVICE_PERMISSIONS, code);
  if (!PERMISSION_STATES.includes(state as string)) {
    permissionError(code, `${label}.${name} must be one of ${PERMISSION_STATES.join(', ')}, got ${typeof state === 'string' ? `"${state}"` : String(state)}`);
  }
}

/** Throws a permission refusal as the error class its code belongs to. */
function permissionError(code: 'INVALID_CONFIG' | 'INVALID_ARGUMENT', message: string): never {
  throw code === 'INVALID_CONFIG' ? new ConfigurationError(code, message) : new TestError(code, message);
}
