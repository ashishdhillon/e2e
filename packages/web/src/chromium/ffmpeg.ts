/**
 * The ffmpeg that encodes a recording: `E2E_FFMPEG_PATH`, else the pinned
 * build in the e2e cache, else a system one with VP9, else Playwright's
 * installed ffmpeg build, else that pinned build downloaded on the first recording.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { EngineError, InfrastructureError, raceAbort } from '@e2e-dev/core/engine';

/** The pinned `eugeneware/ffmpeg-static` release, and the SHA-256 of each platform's `.gz` asset. */
const BUILD = 'b6.1.1';
const SHA256: Readonly<Record<string, string>> = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'linux-x64': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'linux-arm64': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
};

type Env = Readonly<Record<string, string | undefined>>;

/** The cache directory e2e's engines keep downloaded binaries in. */
function cacheDirectory(env: Env): string {
  const configured = env['E2E_BROWSERS_PATH'];
  if (configured !== undefined && configured !== '') return path.resolve(configured);
  if (process.platform === 'win32') return path.join(env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'), 'e2e', 'browsers');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'e2e', 'browsers');
  return path.join(env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'), 'e2e', 'browsers');
}

/** Location of the pinned build for this platform. */
function cachedFfmpeg(env: Env): string {
  return path.join(cacheDirectory(env), `ffmpeg-${BUILD}`, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}

/** Locates Playwright's already-installed VP9 ffmpeg binary without eagerly importing `playwright-core`. */
async function playwrightFfmpeg(env: Env, signal: AbortSignal): Promise<string | undefined> {
  const binary = process.platform === 'darwin' ? 'ffmpeg-mac' : process.platform === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux';
  const revOf = (name: string): number => Number(name.slice('ffmpeg-'.length));
  const findIn = async (root: string): Promise<string | undefined> => {
    if (!existsSync(root)) return undefined;
    let dirs: string[];
    try {
      dirs = readdirSync(root)
        .filter((name) => name.startsWith('ffmpeg-'))
        .toSorted((a, b) => (Number.isFinite(revOf(b)) && Number.isFinite(revOf(a)) ? revOf(b) - revOf(a) : b.localeCompare(a)));
    } catch {
      return undefined;
    }
    for (const name of dirs) {
      signal.throwIfAborted();
      const candidate = path.join(root, name, binary);
      if (existsSync(candidate) && await encodesVp9(signal, candidate)) return candidate;
    }
    return undefined;
  };
  const roots: string[] = [];
  const configured = env['PLAYWRIGHT_BROWSERS_PATH'];
  if (configured !== undefined && configured !== '' && configured !== '0') roots.push(path.resolve(configured));
  if (process.platform === 'darwin') roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
  else if (process.platform === 'win32') roots.push(path.join(env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright'));
  else roots.push(path.join(env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'), 'ms-playwright'));
  for (const root of new Set(roots)) {
    const found = await findIn(root);
    if (found !== undefined) return found;
  }
  try {
    const { chromium } = await import('playwright-core');
    let dir = path.dirname(chromium.executablePath());
    for (let depth = 0; depth < 6; depth += 1) {
      if (path.basename(dir).startsWith('chromium')) return await findIn(path.dirname(dir));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Playwright executable path unavailable; fall back to download.
  }
  return undefined;
}

interface Probe {
  readonly controller: AbortController;
  readonly result: Promise<boolean>;
  waiters: number;
}

let probe: Probe | undefined;

/** Checks whether `binary` encodes VP9 without blocking browser events while ffmpeg starts. */
function encodesVp9(signal: AbortSignal, binary = 'ffmpeg'): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(binary, ['-hide_banner', '-encoders'], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const encoder = 'libvpx-vp9';
    let tail = '';
    let found = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (found) return;
      const text = tail + chunk;
      found = text.includes(encoder);
      tail = text.slice(1 - encoder.length);
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0 && found));
  });
}

/** Cache a completed probe, but cancel an abandoned probe so the next caller can retry. */
async function systemFfmpeg(signal: AbortSignal): Promise<boolean> {
  if (!probe) {
    const controller = new AbortController();
    probe = { controller, result: encodesVp9(controller.signal), waiters: 0 };
  }
  const active = probe;
  active.waiters++;
  try {
    return await raceAbort(active.result, signal, 'checking ffmpeg');
  } finally {
    if (--active.waiters === 0 && signal.aborted) {
      probe = undefined;
      active.controller.abort();
    }
  }
}

interface Download {
  readonly controller: AbortController;
  readonly owners: Set<Ffmpeg>;
  readonly result: Promise<string>;
}

const downloads = new Map<string, Download>();

/** Shares a cache fill across workers until its last owner disposes. */
export class Ffmpeg {
  private readonly lifetime = new AbortController();

  /** A canceled recording stops waiting without interrupting other recordings. */
  async ensure(env: Env, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.lifetime.signal.aborted) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const configured = env['E2E_FFMPEG_PATH'];
    if (configured !== undefined && configured !== '') return configured;
    const cached = cachedFfmpeg(env);
    if (existsSync(cached)) return cached;
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    const available = await systemFfmpeg(active);
    active.throwIfAborted();
    if (available) return 'ffmpeg';
    const bundled = await playwrightFfmpeg(env, active);
    active.throwIfAborted();
    if (bundled !== undefined) return bundled;
    // Windows on Arm runs the x64 build.
    const platform = process.platform === 'win32' ? 'win32-x64' : `${process.platform}-${process.arch}`;
    const sha256 = SHA256[platform];
    if (sha256 === undefined) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `recording video needs an ffmpeg with libvpx-vp9, and none is pinned for ${platform}: set E2E_FFMPEG_PATH`, { retryable: false });
    }
    let pending = downloads.get(cached);
    if (!pending) {
      const controller = new AbortController();
      const result = download(platform, sha256, cached, controller.signal).finally(() => {
        if (downloads.get(cached)?.controller === controller) downloads.delete(cached);
      });
      pending = { controller, result, owners: new Set() };
      downloads.set(cached, pending);
    }
    pending.owners.add(this);
    return raceAbort(pending.result, active, 'downloading ffmpeg');
  }

  /** Cancels only downloads no other worker still owns. */
  dispose(): void {
    this.lifetime.abort();
    for (const [cached, pending] of downloads) {
      if (pending.owners.delete(this) && !pending.owners.size) {
        downloads.delete(cached);
        pending.controller.abort();
      }
    }
  }
}

/** Verifies the archive before installing it atomically. */
async function download(platform: string, sha256: string, target: string, signal: AbortSignal): Promise<string> {
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${BUILD}/ffmpeg-${platform}.gz`;
  const failed = (why: string, cause?: unknown): InfrastructureError =>
    new InfrastructureError('BROWSER_INSTALL_FAILED', `downloading ffmpeg for video recording from ${url} failed: ${why}; set E2E_FFMPEG_PATH to an ffmpeg with libvpx-vp9`, { cause });
  let archive: Buffer;
  try {
    const response = await fetch(url, { signal, redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== sha256) throw failed(`its SHA-256 is ${actual}, not the pinned ${sha256}`);
  mkdirSync(path.dirname(target), { recursive: true });
  // Written beside the target and renamed over it, so another worker never runs half a file.
  const staged = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, gunzipSync(archive));
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (cause) {
    rmSync(staged, { force: true });
    // Another process may have put it there first.
    if (!existsSync(target)) throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  return target;
}
