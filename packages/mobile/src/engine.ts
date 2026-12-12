/**
 * The agent-device engine for e2e: a mobile body built with the
 * public `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine`; every operation
 * is a member of the handle a worker opens (`handle.ts`), which adds
 * its device members to `context` (`extend`) the way the browser engine adds its own.
 */

import { createRequire } from 'node:module';
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';
import { ConfigurationError, defineEngine, raceAbort, type Engine, type EngineExtensionOf } from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import { mobileApp, validateApp } from './app.ts';
import type { MobileResource } from './bindings.ts';
import type { MobileContext } from './fixtures.ts';
import { mobileDoctor } from './doctor.ts';
import { prepareLeased } from './leased.ts';
import type { ClientFactory, MobileOptions, MobilePlatform } from './options.ts';
import { ambientDaemonIsLocal, DevicePool } from './pool.ts';
import { pruneDirtySlotLedger, receiptDirectory } from './state/lifecycle.ts';
import { surfaceSettings } from './surface.ts';
import { startWorker, type MobileRuntime } from './worker.ts';

/** What a mobile handle's `extend` returns, as the `mobile()` engine's type carries it. */
export type MobileExtension = EngineExtensionOf<MobileContext>;

/** Select one local device by name, simulator UDID or Android serial for this launch. */
export interface MobileLaunchOptions {
  readonly device: string;
}

/**
 * The handle `mobile()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface MobileEngine<Platform extends string = string> extends Engine<MobileResource, Platform, MobileExtension, MobileLaunchOptions> {}

/** The runtime behind each engine this package created, for `@e2e-dev/mobile/tools`. */
const runtimes = new WeakMap<Engine, MobileRuntime>();

/** Assembles the engine for one runtime. Exported for tests that script the client. */
export function buildEngine<Platform extends MobilePlatform>(runtime: MobileRuntime<Platform>): MobileEngine<Platform> {
  const { platform } = runtime.options;
  const engine = defineEngine<MobileResource, Platform, MobileExtension, MobileLaunchOptions>({
    name: 'mobile',
    version: ownVersion(),
    // The only override selects a local device. Its identifier is machine-specific.
    replayProfile: () => undefined,
    platform,
    validate: (app, options) => {
      runtime.pool.launchDevice(options.overrides);
      return validateApp(app, options.fileApp === true, platform);
    },
    // Under the `session` option or a session of its own: the checks bind no worker's device.
    doctor: async (options) => {
      if (runtime.pool.drivesLocalDevices) await runtime.ensureDaemon(options.signal);
      return mobileDoctor(runtime.options, runtime.createClient, runtime.options.session ?? 'e2e-doctor', {
        app: mobileApp(options.app.declared),
        projectRoot: options.projectRoot,
        signal: options.signal,
        log: (message) => options.onEvent({ type: 'notice', message }),
      });
    },
    provision: async (options) => {
      const info = {
        runId: options.runId,
        targetName: options.targetName,
        app: mobileApp(options.app.declared),
        projectRoot: options.projectRoot,
        slots: options.demand,
        device: runtime.pool.launchDevice(options.overrides),
        reservedDevices: runtime.pool.reservations(options.reservedResources),
        env: process.env,
        signal: options.signal,
        log: (message: string) => options.onEvent({ type: 'notice', message }),
      };
      const { provider } = runtime.pool;
      // A provider's lease brings its own daemon.
      if (provider === undefined && options.demand > 0) await runtime.ensureDaemon(options.signal);
      const provisioned = provider === undefined ? await runtime.pool.prepareLocal(info) : await prepareLeased(runtime, provider, info);
      if (!provisioned.resources?.length) return provisioned;
      const receiptDir = receiptDirectory();
      return {
        ...provisioned,
        resources: provisioned.resources.map((resource) => ({ ...resource, receiptDir })),
        dispose: async (call) => {
          try {
            await provisioned.dispose?.(call);
          } finally {
            pruneDirtySlotLedger(receiptDir);
          }
        },
      };
    },
    start: (options) => startWorker(runtime, options),
  });
  runtimes.set(engine, runtime);
  return engine;
}

/** Creates one agent-device engine: one device per worker; a test launches the pinned app with `app.open()`. */
export function mobile<Platform extends MobilePlatform>(options: MobileOptions<Platform>): MobileEngine<Platform> {
  // The type requires it; `e2e mcp`'s `open_session {engine}` calls this with the JSON an agent wrote.
  const platform: unknown = (options as Partial<MobileOptions> | undefined)?.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile() needs platform: 'ios' or 'android', got ${JSON.stringify(platform) ?? 'no platform'}`);
  }
  const factory: ClientFactory = (session, connection) => {
    // A provider's local daemon must not inherit the user's remote-daemon connection.
    const local = connection?.client?.stateDir !== undefined && connection.daemon === undefined;
    return createAgentDeviceClient(
      obj({
        ...connection?.client,
        session,
        daemonBaseUrl: local ? '' : connection?.daemon?.baseUrl,
        daemonAuthToken: local ? '' : connection?.daemon?.authToken,
        daemonTransport: local ? 'auto' as const : undefined,
        // Only Android asks for dp: iOS points need no conversion, and the
        // client refuses dp before sending to a daemon older than 0.21.47.
        // `coordinates: 'px'` leaves the unit unset, so agent-device keeps
        // physical pixels.
        coordinateUnit: platform === 'android' && options.coordinates !== 'px' ? 'dp' as const : undefined,
      }),
    );
  };
  return buildEngine(mobileRuntime(options, factory, ensureLocalDaemon));
}

/** Starts the daemon for the clients' state directory unless one is running; a remote daemon from `AGENT_DEVICE_DAEMON_BASE_URL` is its host's to start. */
async function ensureLocalDaemon(): Promise<void> {
  if (ambientDaemonIsLocal()) await ensureDaemon();
}

/** The runtime one engine's workers share; `INVALID_CONFIG` for options `mobile()` does not take. */
export function mobileRuntime<Platform extends MobilePlatform>(options: MobileOptions<Platform>, createClient: ClientFactory, startDaemon: () => Promise<void> = async () => {}): MobileRuntime<Platform> {
  const settings = surfaceSettings(options);
  return {
    options,
    createClient,
    pool: new DevicePool(options, createClient),
    settings,
    open: new Set(),
    ensureDaemon: (signal) => raceAbort(startDaemon, signal, 'starting the agent-device daemon'),
  };
}

/** The runtime behind a handle this package created; undefined for any other engine. */
export function runtimeOf(engine: Engine): MobileRuntime | undefined {
  return runtimes.get(engine);
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
