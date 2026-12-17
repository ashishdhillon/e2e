/** Compile-time assertions for the device engine's options and the hosted device provider seam. */
import { mobile } from '../../src/index.ts';
import type { DeviceLease, DeviceProvider, DeviceRequest, DeviceSession, MobileOptions, MobileAppOpenOptions } from '../../src/index.ts';

({ app: { bundleId: 'Settings' }, platform: 'ios', device: 'iPhone 16' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', device: ['Pixel_8', 'Pixel_9'] }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: 200, transition: 500, snapshot: 'interactive' }) satisfies MobileOptions;
// `false` skips the settle wait, and a value read from the environment needs no conditional spread.
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: false, device: process.env['E2E_DEVICE'] }) satisfies MobileOptions;

const farm = {
  name: 'farm',
  acquire: async (request: DeviceRequest) => ({
    id: `${request.runId}-${request.slot}`,
    daemon: { baseUrl: 'http://10.0.0.7:4700', authToken: request.env['FARM_TOKEN'] },
    device: request.platform === 'ios' ? 'iPhone 16' : 'Pixel_8',
  }),
  release: async () => undefined,
} satisfies DeviceProvider;
({ app: { bundleId: 'Settings' }, platform: 'ios', device: farm }) satisfies MobileOptions;
({ id: 'lease-1', daemon: { baseUrl: 'http://10.0.0.7:4700' } }) satisfies DeviceLease;
// @ts-expect-error the lease cannot set the coordinate density.
({ id: 'lease-1', client: { coordinateDensity: 2.625 } }) satisfies DeviceLease;
// @ts-expect-error the lease cannot set the coordinate unit.
({ id: 'lease-1', client: { coordinateUnit: 'dp' } }) satisfies DeviceLease;

// @ts-expect-error the platform is ios or android.
({ app: { bundleId: 'Settings' }, platform: 'web' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'px' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: process.env['E2E_COORDINATES'] === 'px' ? 'px' : undefined }) satisfies MobileOptions<'android'>;
// @ts-expect-error coordinates is Android only: iOS always uses points.
({ app: { bundleId: 'Settings' }, platform: 'ios', coordinates: 'px' }) satisfies MobileOptions<'ios'>;
// @ts-expect-error mobile() takes coordinates on Android only.
mobile({ app: { bundleId: 'Settings' }, platform: 'ios', coordinates: 'px' });
// @ts-expect-error the unit is dp or px.
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'pt' }) satisfies MobileOptions;
mobile({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'dp' });

// A wrapper generic over the platform and an interface that extends the options both compile.
function mobileFor<P extends 'ios' | 'android'>(platform: P) {
  return mobile({ app: { bundleId: 'Settings' }, platform });
}
mobileFor('ios');
interface FarmOptions extends MobileOptions {
  readonly farm: string;
}
({ app: { bundleId: 'Settings' }, platform: 'android', farm: 'eu' }) satisfies FarmOptions;
// @ts-expect-error the snapshot mode is full or interactive.
({ app: { bundleId: 'Settings' }, platform: 'ios', snapshot: 'all' }) satisfies MobileOptions;
// @ts-expect-error settle is milliseconds or false; true names no window.
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: true }) satisfies MobileOptions;
// @ts-expect-error the transition budget is a number of milliseconds.
({ app: { bundleId: 'Settings' }, platform: 'ios', transition: '500ms' }) satisfies MobileOptions;
// @ts-expect-error a device is a name, a pool of names, or a provider; a lease is none of those.
({ app: { bundleId: 'Settings' }, platform: 'ios', device: { id: 'lease-1', daemon: { baseUrl: 'http://10.0.0.7:4700' } } }) satisfies MobileOptions;
// @ts-expect-error a provider releases what it leased.
({ name: 'farm', acquire: async () => ({ id: 'lease-1', daemon: { baseUrl: 'http://10.0.0.7:4700' } }) }) satisfies DeviceProvider;
// @ts-expect-error a lease carries the id the provider gets back on release.
({ daemon: { baseUrl: 'http://10.0.0.7:4700' } }) satisfies DeviceLease;
// @ts-expect-error a lease names its daemon by URL.
({ id: 'lease-1', daemon: { baseUrl: 4700 } }) satisfies DeviceLease;

({ restart: true, launchArguments: ['-reset', 'YES'] }) satisfies MobileAppOpenOptions;
({ restart: true, launchArguments: { AppleLanguages: ['fr'], AppleLocale: 'fr_FR', reset: true, retries: 3, token: process.env['TOKEN'] } }) satisfies MobileAppOpenOptions;
// @ts-expect-error an object value is flat: no nested object
({ launchArguments: { locale: { language: 'fr' } } }) satisfies MobileAppOpenOptions;
// @ts-expect-error a list value holds strings only
({ launchArguments: { languages: [1] } }) satisfies MobileAppOpenOptions;

const raw = {} as DeviceSession;
raw.client.settings.update({ ...raw.selection, setting: 'mobile-data', state: 'on' });
// @ts-expect-error a setting state must be supported by the client.
raw.client.settings.update({ setting: 'mobile-data', state: 'invalid' });
// @ts-expect-error the client has no such operation.
raw.client.missingOperation();
