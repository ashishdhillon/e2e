/**
 * `@e2e-dev/mobile/engine`: the `mobile()` factory and its types, without
 * `test`, so a program that drives a device with `@e2e-dev/core` never loads the
 * test runner. The main entry re-exports all of it beside `test`.
 */

export { mobile } from './engine.ts';
export type { MobileEngine, MobileExtension, MobileLaunchOptions } from './engine.ts';
/** The engine factory again, as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { mobile as default } from './engine.ts';
export type { DevicePermission, LaunchPermissions, MobileOptions, MobilePlatform, PermissionState } from './options.ts';
export type { DeviceClientConfig, DeviceConnection, DeviceDaemon } from './bindings.ts';
export type { DeviceLease, DeviceProvider, DeviceProviderStorage, DeviceReleaseContext, DeviceRequest, DeviceStorageContext } from './provider.ts';
export type { ProviderRecordContext, ProviderRecording, ProviderRecordingResult, ProviderRecordingStopContext } from './provider-recording.ts';
export type { FoldPose, InstallAppOptions, InstalledApp } from './surface.ts';
export type { ViewportSize } from '@e2e-dev/core/engine';
export type { BiometricSensor, DeviceOrientation, DeviceSession, DeviceSessionClient, ForegroundApp, MobileContextMembers, MobileMetadata } from './device.ts';
export type { DeviceSelection } from './bindings.ts';
export type { RemoteKey } from './remote.ts';
export type { HardwareButton } from './buttons.ts';
export type { MobileApp, MobileAppOpenOptions, MobileContext, MobileKeyboard, MobileNavigateOptions, MobileScreen, MobileScreenMembers } from './fixtures.ts';
export type { MobileHandle } from './handle.ts';
export type { MobileResource, SlotBinding } from './bindings.ts';
