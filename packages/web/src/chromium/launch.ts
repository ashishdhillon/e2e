import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { EngineError, raceAbort, withTimeout } from '@e2e-dev/core/engine';
import type { BrowserLaunchOptions, CdpTarget } from '../browser-connection.ts';
import { installedExecutable } from '../install.ts';
import { Connection, pipeTransport } from './cdp/connection.ts';
import { connectionFailure, openCdpSocket, type ConnectOptions } from './cdp/socket.ts';
import { killGroup, startWatchdog, type Watchdog } from './watchdog.ts';

export interface LaunchedChromium {
  readonly connection: Connection;
  readonly version: string;
  isConnected(): boolean;
  onDisconnect(handler: () => void): () => void;
  close(): Promise<void>;
}

interface LaunchOptions extends ConnectOptions {
  readonly headed: boolean;
  readonly chromiumSandbox: boolean;
  readonly launch?: BrowserLaunchOptions | undefined;
}

const CHROMIUM_ARGS = [
  '--disable-field-trial-config',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-back-forward-cache',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--allow-pre-commit-input',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--force-color-profile=srgb',
  '--metrics-recording-only',
  '--no-first-run',
  '--password-store=basic',
  '--use-mock-keychain',
  '--no-service-autorun',
  '--disable-search-engine-choice-screen',
  '--disable-infobars',
  `--disable-features=${[
    'AvoidUnnecessaryBeforeUnloadCheckSync',
    'DestroyProfileOnBrowserClose',
    'DialMediaRouteProvider',
    'GlobalMediaControls',
    'HttpsUpgrades',
    'LensOverlay',
    'MediaRouter',
    'PaintHolding',
    'ThirdPartyStoragePartitioning',
    'BlockOriginHeaderModificationOnRedirect',
    'AvoidCorsURLLoaderRestartOnRedirect',
    'Translate',
    'AutoDeElevate',
    'OptimizationHints',
    'NetworkTimeServiceQuerying',
    'AimEnabled',
  ].join(',')}`,
  '--enable-features=CDPScreenshotNewSurface',
  '--enable-unsafe-swiftshader',
];

/** Chromium reads only the last occurrence of a switch, including feature lists. */
function chromiumArgs(profile: string, options: LaunchOptions, fullBuild: boolean): string[] {
  const enabled = new Set<string>();
  const disabled = new Set<string>();
  const args: string[] = [];
  for (const arg of [...CHROMIUM_ARGS, ...(options.launch?.args ?? [])]) {
    if (arg === '--remote-debugging-port' || arg.startsWith('--remote-debugging-port=')) continue;
    const match = /^--(enable|disable)-features=(.*)$/.exec(arg);
    if (!match) {
      args.push(arg);
      continue;
    }
    const features = match[1] === 'enable' ? enabled : disabled;
    for (const feature of match[2]!.split(',')) if (feature) features.add(feature);
  }
  if (!options.chromiumSandbox) args.push('--no-sandbox');
  if (!options.headed) {
    args.push(fullBuild ? '--headless=new' : '--headless', '--hide-scrollbars', '--mute-audio', '--disable-frame-rate-limit',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4');
  }
  args.push(`--enable-features=${[...enabled].join(',')}`, `--disable-features=${[...disabled].join(',')}`);
  return [...args, '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'];
}

/** One deadline includes the version round trip, even when a provider accepts a socket and never answers. */
function connectSignal({ timeoutMs, signal }: ConnectOptions): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/** A connected browser and the cleanup appropriate to its owner. */
function browserHandle(connection: Connection, product: string, close: () => Promise<void>): LaunchedChromium {
  return {
    connection,
    version: product.slice(product.indexOf('/') + 1),
    isConnected: () => !connection.isClosed(),
    onDisconnect: (handler) => connection.onClose(handler),
    close,
  };
}

/** Attaches to a browser the caller owns. Closing this handle only drops the socket. */
export async function connectChromium(target: CdpTarget, options: ConnectOptions): Promise<LaunchedChromium> {
  const signal = connectSignal(options);
  const socket = await openCdpSocket(target, { timeoutMs: options.timeoutMs, signal });
  const { connection } = socket;
  try {
    const { product } = await raceAbort(() => connection.root.send('Browser.getVersion'), signal, 'Chromium connection');
    return browserHandle(connection, product, async () => socket.close());
  } catch (cause) {
    socket.close();
    throw connectionFailure(target, cause);
  }
}

/** Drains stderr even after startup, so a noisy renderer cannot fill the pipe. */
function launchFailure(child: ChildProcess, sandbox: boolean): Promise<never> {
  return new Promise((_, reject) => {
    let tail = '';
    const lines = createInterface({ input: child.stderr! });
    lines.on('line', (line) => {
      tail = `${tail}${line}\n`.slice(-8000);
      if (sandbox && /Chromium sandboxing failed!|No usable sandbox|Running as root without --no-sandbox|Failed to move to new namespace|namespace.*Operation not permitted/i.test(line)) {
        reject(new EngineError(
          'ENGINE_FAILURE',
          'Chromium failed to launch because its sandbox cannot start on this host. Pass web({ chromiumSandbox: false }) to launch without the sandbox.',
          { retryable: false },
        ));
      }
    });
    child.once('error', (cause) => reject(new EngineError('ENGINE_FAILURE', `Chromium could not start: ${cause.message}`, { retryable: false, cause })));
    child.once('close', (code, signal) => reject(new EngineError('ENGINE_FAILURE', `Chromium exited before it answered (${signal ?? String(code)})\n${tail.trim()}`, { retryable: false })));
  });
}

/** Launches a private browser and retains ownership of its process group and temporary profile. */
export async function launchChromium(options: LaunchOptions): Promise<LaunchedChromium> {
  const signal = connectSignal(options);
  const installed = (headed: boolean) => raceAbort(() => installedExecutable('chromium', process.env, headed), signal, 'Chromium launch');
  const preferred = await installed(options.headed);
  const executable = preferred || (!options.headed && await installed(true));
  if (!executable) throw new EngineError('ENGINE_FAILURE', 'Chromium is not installed. Run "npx @e2e-dev/web install chromium".', { retryable: false });
  signal.throwIfAborted();
  const profile = await mkdtemp(path.join(os.tmpdir(), 'e2e-chromium-'));
  let child: ChildProcess | undefined;
  let watchdog: Watchdog | undefined;
  let exited: Promise<void> | undefined;
  let connection: Connection | undefined;
  let closing: Promise<void> | undefined;
  const cleanup = async (): Promise<void> => {
    if (connection !== undefined && !connection.isClosed()) {
      await withTimeout(connection.root.send('Browser.close').then(() => exited), 3000, () => new Error('Chromium did not exit')).catch(() => undefined);
    }
    connection?.close();
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const killed = killGroup(child.pid);
      if (!killed && process.platform === 'win32') child.kill('SIGKILL');
    }
    if (exited) await withTimeout(exited, 5_000, () => new Error('Chromium did not exit after SIGKILL')).catch(() => undefined);
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } finally {
      watchdog?.release();
    }
  };
  const close = (): Promise<void> => closing ??= Promise.resolve().then(cleanup);
  try {
    signal.throwIfAborted();
    child = spawn(executable, chromiumArgs(profile, options, !preferred), {
      detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const pid = child.pid;
    if (pid !== undefined) {
      watchdog = startWatchdog(pid, profile);
      exited = new Promise((resolve) => {
        child!.once('exit', () => {
          // A crash can leave renderer processes holding profile files.
          if (process.platform !== 'win32') killGroup(pid);
          watchdog?.exited();
          resolve();
        });
      });
    }
    const failure = launchFailure(child, options.chromiumSandbox);
    // Chromium reads commands on fd 3 and writes replies and events on fd 4.
    connection = new Connection(pipeTransport(child.stdio[4] as Readable, child.stdio[3] as Writable));
    const version = connection.root.send('Browser.getVersion').catch((cause: unknown) => {
      // EOF can precede the last stderr lines, including the sandbox diagnostic.
      if (connection?.isClosed()) return failure;
      throw cause;
    });
    const { product } = await raceAbort(Promise.race([version, failure]), signal, 'Chromium launch');
    connection.onClose(() => void close().catch(() => undefined));
    return browserHandle(connection, product, close);
  } catch (cause) {
    connection?.close();
    await close();
    throw cause;
  }
}
