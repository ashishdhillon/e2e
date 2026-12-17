/**
 * The worker half of the Chromium engine: one browser shared by every
 * handle the worker opens (a local launch, or a CDP attach through
 * `connect` or a provider's lease), each handle in a browser context of its
 * own, unless a handle asks for a dedicated local process. A persistent
 * remote context (a `connect.reconnectEndpoint`, a provider with
 * `scope: 'attempt'`) is provisioned per handle instead. Everything goes over
 * the DevTools protocol, with no automation library between.
 */

import {
  EngineError,
  raceAbort,
  type EngineDisposeOptions,
  type EngineLaunchOptions,
  type EngineRuntime,
  type EngineStartOptions,
} from '@e2e-dev/core/engine';
import type { ResolvedWebApp } from '../definition.ts';
import type { WebExtension } from '../fixtures.ts';
import { missingLibrariesMessage } from '../host-libraries.ts';
import { ConfiguredInitScripts } from '../init-scripts.ts';
import { installedExecutable, missingBrowserLibraries } from '../install.ts';
import { contextSettings, isPersistent, type WebLaunchOptions } from '../options.ts';
import { credentialOrigins } from '../protected-app.ts';
import { WorkerLeases, type BrowserLease } from '../provider.ts';
import { cancelled, isClassified, message } from '../support.ts';
import type { WebSettings } from '../worker.ts';
import { translateCdpError } from './errors.ts';
import { Ffmpeg } from './ffmpeg.ts';
import { connectChromium, launchChromium, type LaunchedChromium } from './launch.ts';
import type { CdpEndpointResolver } from './recovery.ts';
import { ChromiumConnection } from './shared-browser.ts';
import { ChromiumSurface } from './surface.ts';

/** Browser launch budget when the harness's own is not otherwise expressed. */
const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;

/** How a persistent handle provisions its browser and reconnects to it, and the lease it holds when a provider leased one for it. */
export interface ChromiumPersistentBinding {
  readonly provision: CdpEndpointResolver;
  readonly reconnect: CdpEndpointResolver;
  /** The default contexts earlier handles rode, for an endpoint that could hand one back (a `connect` resolver). */
  readonly usedContexts?: Set<string>;
  readonly lease?: BrowserLease;
}

/**
 * One worker scope of the Chromium engine: the shared browser, the
 * provider's leases this worker holds, and the handles it opened. A handle
 * is a `ChromiumSurface`.
 */
export class ChromiumWorker implements EngineRuntime<WebExtension, WebLaunchOptions> {
  readonly app: ResolvedWebApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  /** Where `headers` and `basicAuth` go: the app's origin and each of `credentialOrigins`. */
  readonly credentialScope: ReadonlySet<string>;
  /** The provider's leases on this worker's side, when `browser` names a provider. */
  readonly leases: WorkerLeases | undefined;
  readonly ffmpeg = new Ffmpeg();
  private readonly connection = new ChromiumConnection();
  private readonly initScripts: ConfiguredInitScripts;
  private readonly usedContexts = new Set<string>();
  private readonly handles = new Set<ChromiumSurface>();
  /** Every handle opening or open, in the order each began: of two opening at once only the first records through the provider. */
  private readonly members = new Set<ChromiumSurface>();
  private disposed = false;

  private constructor(readonly settings: WebSettings, options: EngineStartOptions<unknown>, app: ResolvedWebApp) {
    this.app = app;
    this.projectRoot = options.projectRoot;
    this.headed = options.headed;
    this.credentialScope = credentialOrigins(app.origin, settings.credentialOrigins);
    this.initScripts = new ConfiguredInitScripts(settings.initScripts);
    this.leases = settings.provider === undefined ? undefined : new WorkerLeases(settings.provider, options.resource, (line) => options.onEvent({ type: 'notice', message: line }));
  }

  /**
   * Starts a worker: reads the init scripts and provisions the shared
   * browser, within the start's signal. Dedicated processes and persistent
   * contexts start per handle. A failed start closes what it provisioned
   * before the failure is thrown, unless the start was cancelled.
   */
  static async start(settings: WebSettings, options: EngineStartOptions<unknown>, app: ResolvedWebApp): Promise<ChromiumWorker> {
    const worker = new ChromiumWorker(settings, options, app);
    const settled = await Promise.allSettled([
      worker.initScripts.load(options.projectRoot),
      isPersistent(settings) || contextSettings(settings, options.overrides).dedicatedProcess ? undefined : worker.acquireBrowser(options.signal),
    ]);
    const failed = settled.find((outcome) => outcome.status === 'rejected');
    if (failed !== undefined) {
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
  async launch(options: EngineLaunchOptions<WebLaunchOptions>): Promise<ChromiumSurface> {
    if (this.disposed) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const handle = await ChromiumSurface.open(this, options);
    if (this.disposed) {
      await handle.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }).catch(() => undefined);
      throw new EngineError('INVALID_STATE', 'the worker was disposed while a handle opened', { retryable: false });
    }
    this.handles.add(handle);
    return handle;
  }

  /** Counts a handle from the moment it starts opening. */
  begin(handle: ChromiumSurface): void {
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
  forget(handle: ChromiumSurface): void {
    this.members.delete(handle);
    this.handles.delete(handle);
  }

  /** Whether a handle of this worker that began before `handle`, opening or open, is still there beside it. */
  shares(handle: ChromiumSurface): boolean {
    const [first] = this.members;
    return first !== undefined && first !== handle;
  }

  /**
   * Releases every handle still open, the shared browser, and a lease the
   * worker acquired for itself: each attempted whatever the earlier ones
   * did, and the first failure reported once all ran.
   */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.ffmpeg.dispose();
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
    if (failure !== undefined) throw translateCdpError(failure.cause, 'dispose');
  }

  /**
   * Provisions the browser through `connection` (the worker's shared one,
   * or a handle's dedicated one): a local launch, or a CDP attach through the
   * `connect` resolver or the worker's lease, bounded by `signal`. A
   * cancelled caller never provisions a remote browser it will not use.
   */
  async acquireBrowser(signal: AbortSignal, connection: ChromiumConnection = this.connection): Promise<LaunchedChromium> {
    const { settings } = this;
    const source = this.endpointSource();
    const verb = source === undefined ? 'launch' : 'connect';
    if (signal.aborted) throw cancelled(`browser ${verb} cancelled`);
    try {
      return await connection.acquire((shared) => source === undefined ? this.launchLocal(shared) : this.connectRemote(source, shared), signal);
    } catch (cause) {
      // A provider's configuration error from a replacement lease keeps its code, as at provision.
      if (verb === 'connect' && isClassified(cause)) throw cause;
      if (cause instanceof EngineError && (verb !== 'launch' || cause.code !== 'ENGINE_FAILURE' || cause.message.includes('web({ chromiumSandbox: false })'))) {
        throw cause;
      }
      let missing: string[] = [];
      if (verb === 'launch') {
        // A headless launch falls back to the full build when the shell is absent.
        const fullBuild = this.headed || !await installedExecutable(settings.browserName, process.env, false);
        missing = await missingBrowserLibraries(settings.browserName, process.env, fullBuild, { signal }).catch(() => []);
      }
      if (!missing.length && cause instanceof EngineError) throw cause;
      const reason = missing.length > 0 ? `${missingLibrariesMessage(settings.browserName, missing)}\nlaunch error: ${message(cause)}` : message(cause);
      throw new EngineError('ENGINE_FAILURE', `browser ${verb} failed: ${reason}`, { retryable: false, cause });
    }
  }

  /** Launches a private Chromium on this machine. */
  private launchLocal(signal: AbortSignal): Promise<LaunchedChromium> {
    const { settings } = this;
    return launchChromium({ headed: this.headed, chromiumSandbox: settings.chromiumSandbox, launch: settings.launch, timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS, signal });
  }

  /** Attaches to the browser `source` resolves, never using an endpoint resolved after cancellation. */
  private async connectRemote(source: { readonly name: string; readonly resolve: CdpEndpointResolver }, signal: AbortSignal): Promise<LaunchedChromium> {
    const resolved = await source.resolve(signal);
    const target = typeof resolved === 'string' ? { endpoint: resolved } : resolved;
    if (signal.aborted) throw cancelled('browser connect cancelled');
    if (typeof target?.endpoint !== 'string' || target.endpoint.trim() === '') {
      throw new EngineError('ENGINE_FAILURE', `${source.name} resolved to an empty CDP endpoint`, { retryable: false });
    }
    return connectChromium(target, { timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS, signal });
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
   * `connect` resolvers, or a browser leased for the handle alone, fresh by
   * the provider's contract. Undefined for isolated contexts on the shared
   * browser.
   */
  async persistentBinding(attemptId: string, signal: AbortSignal, log?: (line: string) => void): Promise<ChromiumPersistentBinding | undefined> {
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
