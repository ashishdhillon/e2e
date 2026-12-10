/**
 * Built-in local mobile session storage coordinator and `.tar.gz` manifest
 * validator.
 *
 * Dispatches local iOS simulator and local Android emulator/device read,
 * replace, and cleanup while validating the `mobile-app-state@1` `.tar.gz`
 * `EngineStorageData` Blob. Hosted `DeviceProvider` implementations plug into
 * `DeviceProvider.storage` directly rather than calling these local host-tool
 * backends.
 */

import type { EngineStorageData } from '@e2e-dev/core/engine';
import { z } from 'zod';
import type { MobilePlatform } from '../options.ts';
import { invalidState, unsupported } from '../support.ts';
import { captureAndroidState, clearAndroidState, restoreAndroidState, type AndroidAppStateData } from './android.ts';
import {
  isValidGroupId,
  isValidPlistName,
  MOBILE_STATE_FORMAT,
  MOBILE_STATE_VERSION,
  unpackMobileStateBlob,
  type SnapshotLimits,
} from './codec.ts';
import { captureIosState, clearIosState, restoreIosState, type IosAppStateData } from './ios.ts';
import { isValidAppId, type StorageBackend } from './lifecycle.ts';
import { defaultStateCommandRunner, type MobileStateContext, type StateCommandRunner } from './runner.ts';

export type { StateCommandRunner } from './runner.ts';

const appIdSchema = z.string().refine(isValidAppId, 'invalid appId');

const manifestSchema = z.strictObject({
  format: z.literal(MOBILE_STATE_FORMAT),
  version: z.literal(MOBILE_STATE_VERSION),
  platform: z.enum(['ios', 'android']),
  appId: appIdSchema,
});

/** Wraps the built-in local iOS/Android backends into the unified `StorageBackend` seam used by `MobileStateLifecycle`. */
export function createLocalStorageBackend(options: {
  readonly platform: MobilePlatform;
  readonly deviceId: string;
  readonly deviceKind?: string | undefined;
  readonly hasAppPath: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runner?: StateCommandRunner | undefined;
}): StorageBackend {
  const baseContext = (appId: string, hooks?: { readonly onMutate?: () => void; readonly onCaptureStart?: () => void }): MobileStateContext => ({
    platform: options.platform,
    deviceId: options.deviceId,
    deviceKind: options.deviceKind,
    appId,
    hasAppPath: options.hasAppPath,
    env: options.env,
    ...(hooks?.onMutate === undefined ? {} : { onMutate: hooks.onMutate }),
    ...(hooks?.onCaptureStart === undefined ? {} : { onCaptureStart: hooks.onCaptureStart }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  return {
    get: (call) =>
      captureMobileState(
        baseContext(call.appId, call.onMutate === undefined ? undefined : { onCaptureStart: call.onMutate }),
        call.signal,
      ),
    set: (storage, call) =>
      restoreMobileState(
        storage,
        baseContext(call.appId, call.onMutate === undefined ? undefined : { onMutate: call.onMutate }),
        call.signal,
      ),
    clear: (call) => clearMobileState(baseContext(call.appId), call.signal),
  };
}

/** Captures the persisted app state of a local iOS simulator or Android device. */
async function captureMobileState(context: MobileStateContext, signal: AbortSignal): Promise<EngineStorageData> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  return context.platform === 'ios'
    ? captureIosState(context, runner, signal)
    : captureAndroidState(context, runner, signal);
}

/** Replaces the persisted app state of a local iOS simulator or Android device from `storage`. */
async function restoreMobileState(storage: EngineStorageData, context: MobileStateContext, signal: AbortSignal): Promise<void> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  const data = await parseMobileAppState(storage, context.platform, context.appId);
  return data.platform === 'ios'
    ? restoreIosState(data, context, runner, signal)
    : restoreAndroidState(data, context, runner, signal);
}

/**
 * Clears persisted app state (and simulator keychain on iOS) after a handle
 * that read or replaced storage, so credentials cannot leak into a subsequent
 * sessionless attempt on the same worker.
 */
async function clearMobileState(context: MobileStateContext, signal: AbortSignal): Promise<void> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  return context.platform === 'ios'
    ? clearIosState(context, runner, signal)
    : clearAndroidState(context, runner, signal);
}

/** Validates a `.tar.gz` `EngineStorageData` Blob and extracts platform-typed raw binary payloads. */
export async function parseMobileAppState(
  storage: EngineStorageData,
  expectedPlatform: MobilePlatform,
  expectedAppId: string,
  limits?: SnapshotLimits,
): Promise<IosAppStateData | AndroidAppStateData> {
  const { manifest: rawManifest, files } = await unpackMobileStateBlob(storage, limits);
  if (typeof rawManifest !== 'object' || rawManifest === null || Array.isArray(rawManifest)) {
    throw invalidState('invalid mobile session state payload');
  }
  const { format, version } = rawManifest as Partial<Record<'format' | 'version', unknown>>;
  if (format !== MOBILE_STATE_FORMAT || version !== MOBILE_STATE_VERSION) {
    throw invalidState(`unsupported mobile session state format (expected ${MOBILE_STATE_FORMAT}@${MOBILE_STATE_VERSION})`);
  }
  const parsed = manifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    throw invalidState('invalid mobile session state payload');
  }
  const manifest = parsed.data;
  if (manifest.platform !== expectedPlatform) {
    throw invalidState(`saved session is for platform "${manifest.platform}", not "${expectedPlatform}"`);
  }
  if (manifest.appId !== expectedAppId) {
    throw invalidState(`saved session is for a different app than "${expectedAppId}"`);
  }

  if (manifest.platform === 'android') {
    let dataTar: Buffer = Buffer.alloc(0);
    for (const [entryPath, bytes] of files) {
      if (entryPath !== 'data.tar') {
        throw invalidState('invalid mobile session state payload');
      }
      dataTar = bytes;
    }
    return { platform: 'android', appId: manifest.appId, dataTar };
  }

  const containerTar = files.get('container.tar');
  if (containerTar === undefined) {
    throw invalidState('invalid mobile session state payload');
  }
  const preferences = new Map<string, Buffer>();
  const appGroups = new Map<string, Buffer>();
  const appGroupPreferences = new Map<string, Map<string, Buffer>>();
  let keychainDb: Buffer | undefined;

  for (const [entryPath, bytes] of files) {
    if (entryPath === 'container.tar') continue;
    if (entryPath === 'keychain.db') {
      keychainDb = bytes;
      continue;
    }
    const parts = entryPath.split('/');
    if (parts.length === 2 && parts[0] === 'preferences' && isValidPlistName(parts[1]!)) {
      preferences.set(parts[1]!, bytes);
      continue;
    }
    if (parts.length === 3 && parts[0] === 'app-groups' && isValidGroupId(parts[1]!) && parts[2] === 'container.tar') {
      appGroups.set(parts[1]!, bytes);
      continue;
    }
    if (
      parts.length === 4 &&
      parts[0] === 'app-groups' &&
      isValidGroupId(parts[1]!) &&
      parts[2] === 'preferences' &&
      isValidPlistName(parts[3]!)
    ) {
      const groupId = parts[1]!;
      let groupPrefs = appGroupPreferences.get(groupId);
      if (groupPrefs === undefined) {
        groupPrefs = new Map<string, Buffer>();
        appGroupPreferences.set(groupId, groupPrefs);
      }
      groupPrefs.set(parts[3]!, bytes);
      continue;
    }
    throw invalidState('invalid mobile session state payload');
  }

  return {
    platform: 'ios',
    appId: manifest.appId,
    containerTar,
    preferences,
    appGroups,
    appGroupPreferences,
    ...(keychainDb === undefined ? {} : { keychainDb }),
  };
}

function assertSafeAppId(appId: string): void {
  if (!isValidAppId(appId)) {
    throw unsupported(
      `mobile session state requires a bundle id or Android package name (for example, "com.example.app"), got ${JSON.stringify(appId)}`,
    );
  }
}
