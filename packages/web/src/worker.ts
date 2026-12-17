/**
 * The run and worker halves of the web engine: `prepareWeb` installs the
 * browser or leases a provider's browsers once per run, `doctorWeb` checks
 * this machine, and a `WebWorker` shares a browser across handles unless
 * they request a dedicated local process. A persistent remote context (a
 * `connect.reconnectEndpoint`, a provider with `scope: 'attempt'`) is
 * provisioned per handle instead.
 */

import type { Browser } from 'playwright-core';
import {
  EngineError,
  raceAbort,
  type EngineDisposeOptions,
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineLaunchOptions,
  type EngineProvisionOptions,
  type EngineProvisionResult,
  type EngineStartOptions,
  type EngineRuntime,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import { BrowserConnection, connectCdp, defaultChromiumSandbox, type BrowserLaunchOptions, type BrowserName } from './browser-connection.ts';
import type { CdpEndpointResolver } from './cdp-recovery.ts';
import { missingLibrariesMessage } from './host-libraries.ts';
import { ConfiguredInitScripts } from './init-scripts.ts';
import { browserCheck, ensureBrowsersInstalled, missingBrowserLibraries } from './install.ts';
import type { WebMedia } from './media.ts';
import type { BrowserApp } from '@e2e-dev/dom';
import { contextSettings, isPersistent, type WebAppBaseOptions, type WebConnectOptions, type WebLaunchOptions, type WebOptions, type WebScreencastOptions } from './options.ts';
import { credentialOrigins, lowercaseNames } from './protected-app.ts';
import { prepareLeases, WorkerLeases, type BrowserLease, type BrowserProvider, type WebResource } from './provider.ts';
import { PlaywrightSurface } from './surface.ts';
import { cancelled, DEFAULT_VIEWPORT, isClassified, message, translatePwError } from './support.ts';
import type { WebExtension } from './fixtures.ts';
import { webmcpLaunch } from './webmcp.ts';

/** Browser launch budget when the harness's own is not otherwise expressed. */
const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;

/** The test-id attribute when the options name none. */
const DEFAULT_TEST_ID_ATTRIBUTE = 'data-testid';

/** `web()`'s options as every worker and handle reads them, resolved once at config load. */
export interface WebSettings {
  readonly browserName: BrowserName;
  readonly dedicatedProcess: boolean;
  readonly provider: BrowserProvider | undefined;
  readonly connect: WebConnectOptions | undefined;
  readonly chromiumSandbox: boolean;
  /** What the options add to the launch of the browser the engine launches. */
  readonly launch: BrowserLaunchOptions;
  readonly viewport: ViewportSize | null;
  readonly deviceScaleFactor: number | undefined;
  readonly screencast: WebScreencastOptions;
  /** Injected request headers, names lowercased so they replace the browser's own of the same name. */
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly credentialOrigins: readonly string[] | undefined;
  readonly testIdAttribute: string;
  readonly userAgent: string | undefined;
  readonly locale: string | undefined;
  readonly timezoneId: string | undefined;
  /** The configured media features, which every handle starts from. */
  readonly media: WebMedia;
  readonly initScripts: NonNullable<WebOptions['initScripts']>;
}

/** Resolves checked options into settings. */
export function webSettings(options: Omit<WebOptions, 'app'>, provider: BrowserProvider | undefined): WebSettings {
  const browserName = typeof options.browser === 'string' ? options.browser : 'chromium';
  const { dedicatedProcess = false, viewport = DEFAULT_VIEWPORT } = options;
  return {
    browserName,
    dedicatedProcess,
    provider,
    connect: options.connect,
    chromiumSandbox: options.chromiumSandbox ?? defaultChromiumSandbox(),
    launch: options.webMcp === true ? webmcpLaunch(browserName) : {},
    viewport,
    deviceScaleFactor: options.deviceScaleFactor,
    screencast: options.screencast ?? {},
    headers: options.headers === undefined ? undefined : lowercaseNames(options.headers),
    credentialOrigins: options.credentialOrigins,
    testIdAttribute: options.testIdAttribute ?? DEFAULT_TEST_ID_ATTRIBUTE,
    userAgent: options.userAgent,
    locale: options.locale,
    timezoneId: options.timezoneId,
    media: obj({ colorScheme: options.colorScheme, reducedMotion: options.reducedMotion }),
    initScripts: options.initScripts ?? [],
  };
}

/**
 * Installs the browser on first run, once per run before any worker, or
 * leases the run's browsers from a provider. A CDP attach uses the remote's
 * browser, so only a local launch needs the browser here. The download
 * narrates through `onEvent` notices and is bounded by the run's interrupt alone,
 * never by a launch budget. Init scripts are read first so a missing file
 * fails the run before any worker starts.
 */
export async function prepareWeb(settings: WebSettings, options: EngineProvisionOptions): Promise<EngineProvisionResult<WebResource>> {
  // Reject invalid overrides before acquiring a paid lease or installing a browser.
  contextSettings(settings, options.overrides);
  await new ConfiguredInitScripts(settings.initScripts).load(options.projectRoot);
  if (settings.provider !== undefined) return prepareLeases(settings.provider, options);
  if (settings.connect === undefined) {
    await ensureBrowsersInstalled([settings.browserName], { env: process.env, signal: options.signal, log: (line) => options.onEvent({ type: 'notice', message: line }), headed: options.headed });
  }
  return {};
}

/**
 * The checks of `e2e doctor`: the init scripts `provision` reads, and the
 * browser, which only a local launch needs on this machine.
 */
export async function doctorWeb(settings: WebSettings, options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
  const scripts = await new ConfiguredInitScripts(settings.initScripts).doctor(options.projectRoot);
  if (settings.provider !== undefined) return [...scripts, { id: 'browser', status: 'skip', message: `browsers come from the "${settings.provider.name}" provider` }];
  if (settings.connect !== undefined) return [...scripts, { id: 'browser', status: 'skip', message: 'the browser is attached over CDP' }];
  return [...scripts, ...(await browserCheck(settings.browserName, process.env, options.headed))];
}

/** How a persistent handle provisions its browser and reconnects to it, and the lease it holds when a provider leased one for it. */
export interface PersistentBinding {
  readonly provision: CdpEndpointResolver;
  readonly reconnect: CdpEndpointResolver;
  /**
   * The default contexts earlier handles rode, for an endpoint that could
   * hand one back (a `connect` resolver). Absent for a provider's lease,
   * fresh by contract.
   */
  readonly usedContexts?: Set<string>;
  readonly lease?: BrowserLease;
}

/**
 * One worker scope: the shared browser, the provider's leases this worker
 * holds, and the handles it opened. A handle is a `PlaywrightSurface`.
 */
export class WebWorker implements EngineRuntime<WebExtension, WebLaunchOptions> {
  readonly projectRoot: string;
  readonly headed: boolean;
  /** Where `headers` and `basicAuth` go: the app's origin and each of `credentialOrigins`. */
  readonly credentialScope: ReadonlySet<string>;
  /** The provider's leases on this worker's side, when `browser` names a provider. */
  readonly leases: WorkerLeases | undefined;
  private readonly connection = new BrowserConnection();
  private readonly initScripts: ConfiguredInitScripts;
  private readonly usedContexts = new Set<string>();
  private readonly handles = new Set<PlaywrightSurface>();
  /** Every handle opening or open, in the order each began: `shares` reads it, so of two opening at once only the first records through the provider. */
  private readonly members = new Set<PlaywrightSurface>();
  private disposed = false;

  private constructor(readonly settings: WebSettings, options: EngineStartOptions<unknown>, readonly app: BrowserApp & WebAppBaseOptions) {
    this.projectRoot = options.projectRoot;
    this.headed = options.headed;
    this.credentialScope = credentialOrigins(app.origin, settings.credentialOrigins);
    this.initScripts = new ConfiguredInitScripts(settings.initScripts);
    this.leases = settings.provider === undefined ? undefined : new WorkerLeases(settings.provider, options.resource, (line) => options.onEvent({ type: 'notice', message: line }));
  }

  /**
   * Starts a worker: reads the init scripts and provisions the shared
   * browser (a local launch, or a CDP attach), within the start's signal.
   * Dedicated processes and persistent contexts start per handle. A failed init-script
   * read throws only after the launch settles, and the worker closes what
   * it launched before the failure is thrown, unless the start was cancelled.
   */
  static async start(settings: WebSettings, options: EngineStartOptions<unknown>, app: BrowserApp & WebAppBaseOptions): Promise<WebWorker> {
    const worker = new WebWorker(settings, options, app);
    const settled = await Promise.allSettled([
      worker.initScripts.load(options.projectRoot),
      isPersistent(settings) || contextSettings(settings, options.overrides).dedicatedProcess ? undefined : worker.acquireBrowser(options.signal),
    ]);
    const failed = settled.find((outcome) => outcome.status === 'rejected');
    if (failed !== undefined) {
      // A cancelled start returns at once: a connect still pending never settles for the close to wait on.
      await raceAbort(worker.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }), options.signal, 'closing the browser').catch(() => undefined);
      throw failed.reason;
    }
    return worker;
  }

  /** The configured init scripts, read at start, which every handle's documents run first. */
  configuredInitScripts(): string[] {
    return this.initScripts.forAttempt();
  }

  /** Opens one isolated handle with its own browser context. */
  async launch(options: EngineLaunchOptions<WebLaunchOptions>): Promise<PlaywrightSurface> {
    if (this.disposed) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const handle = await PlaywrightSurface.open(this, options);
    // A dispose that ran while this opened did not see the handle: close it here, with its context and browser.
    if (this.disposed) {
      await handle.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }).catch(() => undefined);
      throw new EngineError('INVALID_STATE', 'the worker was disposed while a handle opened', { retryable: false });
    }
    this.handles.add(handle);
    return handle;
  }

  /** Counts a handle from the moment it starts opening. */
  begin(handle: PlaywrightSurface): void {
    // `reconnectEndpoint(signal)` cannot say which of two persistent browsers dropped: one live handle at a time.
    if (this.settings.connect?.reconnectEndpoint !== undefined && this.members.size > 0) {
      throw new EngineError(
        'UNSUPPORTED_CAPABILITY',
        'web({ connect: { reconnectEndpoint } }) drives one persistent browser per worker, and a handle is already open on it: close it before opening another context',
        { retryable: false },
      );
    }
    this.members.add(handle);
  }

  /** Forgets a handle that disposed itself. */
  forget(handle: PlaywrightSurface): void {
    this.members.delete(handle);
    this.handles.delete(handle);
  }

  /** Whether a handle of this worker that began before `handle`, opening or open, is still there beside it. */
  shares(handle: PlaywrightSurface): boolean {
    const [first] = this.members;
    return first !== undefined && first !== handle;
  }

  /**
   * Releases every handle still open, the shared browser process, and a
   * lease the worker acquired for itself: independent tasks, each attempted
   * whatever the earlier ones did, and the first failure reported once all
   * ran. A billed browser outlives a failed recording flush otherwise.
   */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    const tasks = [
      ...[...this.handles].map((handle) => () => handle.dispose({ signal: options.signal })),
      () => raceAbort(this.connection.dispose(), options.signal, 'closing the browser'),
      async () => this.leases?.dispose(options),
    ];
    let failure: { cause: unknown } | undefined;
    for (const task of tasks) {
      try {
        await task();
      } catch (cause) {
        failure ??= { cause };
      }
    }
    this.handles.clear();
    if (failure !== undefined) throw translatePwError(failure.cause, 'dispose');
  }

  /**
   * Provisions the browser through the supplied connection (a launch,
   * or a CDP attach via the connector), bounded by `signal`. Checked before
   * the endpoint is resolved: a cancelled caller must never provision a
   * remote session it will not use.
   */
  async acquireBrowser(signal: AbortSignal, connection = this.connection): Promise<Browser> {
    const { settings } = this;
    const verb = settings.connect === undefined && this.leases === undefined ? 'launch' : 'connect';
    if (signal.aborted) throw cancelled(`browser ${verb} cancelled`);
    try {
      return await raceAbort(
        connection.acquire({
          name: settings.browserName,
          headed: this.headed,
          timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
          chromiumSandbox: settings.chromiumSandbox,
          launch: settings.launch,
          connect: this.connector(signal),
        }),
        signal,
        `browser ${verb}`,
      );
    } catch (cause) {
      // A provider's configuration error from a replacement lease keeps its code, as at provision.
      if (isClassified(cause)) throw cause;
      // The probe is the one await after the launch settled, so it stops with the signal too.
      const missing = verb === 'launch' ? await missingBrowserLibraries(settings.browserName, process.env, this.headed, { signal }) : [];
      // The launch's own reason follows the advice: it can name a second fault the libraries do not explain.
      const reason = missing.length > 0 ? `${missingLibrariesMessage(settings.browserName, missing)}\nlaunch error: ${message(cause)}` : message(cause);
      throw new EngineError('ENGINE_FAILURE', `browser ${verb} failed: ${reason}`, { retryable: false, cause });
    }
  }

  /**
   * The connector when attaching over CDP; undefined for a local launch. It
   * honours `signal` at every await: the resolver receives it, the endpoint
   * is not used once aborted, and a browser that connects after cancellation
   * is detached at once rather than cached.
   */
  private connector(signal: AbortSignal): (() => Promise<Browser>) | undefined {
    const source = this.endpointSource();
    if (source === undefined) return undefined;
    return async () => {
      const resolved = await source.resolve(signal);
      const target = typeof resolved === 'string' ? { endpoint: resolved } : resolved;
      if (signal.aborted) throw cancelled('browser connect cancelled');
      if (typeof target?.endpoint !== 'string' || target.endpoint.trim() === '') {
        throw new EngineError('ENGINE_FAILURE', `${source.name} resolved to an empty CDP endpoint`, { retryable: false });
      }
      const browser = await connectCdp(target, BROWSER_LAUNCH_TIMEOUT_MS);
      if (signal.aborted) {
        await browser.close().catch(() => undefined);
        throw cancelled('browser connect cancelled');
      }
      return browser;
    };
  }

  /** Where the shared browser's CDP endpoint comes from: the `connect` resolver, or the lease the worker holds; undefined for a local launch. */
  private endpointSource(): { readonly name: string; readonly resolve: CdpEndpointResolver } | undefined {
    const { connect } = this.settings;
    if (connect !== undefined) return { name: 'connect.cdpEndpoint', resolve: connect.cdpEndpoint };
    const leases = this.leases;
    if (leases === undefined) return undefined;
    return { name: 'the browser provider', resolve: (signal) => leases.endpoint(signal) };
  }

  /**
   * The persistent remote context a handle rides, when it does: the
   * `connect` resolvers, or a browser leased for the handle alone, which
   * reconnects through the lease's own endpoint and is fresh by the
   * provider's contract, so no earlier handle's context is checked against
   * it. Undefined for isolated contexts on the shared browser.
   */
  async persistentBinding(attemptId: string, signal: AbortSignal, log?: (line: string) => void): Promise<PersistentBinding | undefined> {
    const { connect } = this.settings;
    if (connect?.reconnectEndpoint !== undefined) {
      return { provision: connect.cdpEndpoint, reconnect: connect.reconnectEndpoint, usedContexts: this.usedContexts };
    }
    const leases = this.leases;
    if (leases?.scope !== 'attempt') return undefined;
    const lease = await leases.leaseFor(attemptId, signal, log);
    return {
      provision: (provisionSignal) => leases.cdpTarget(lease, provisionSignal, lease.cdpEndpoint, log),
      reconnect: (reconnectSignal) => leases.cdpTarget(lease, reconnectSignal, lease.reconnectEndpoint ?? lease.cdpEndpoint, log),
      lease,
    };
  }
}
