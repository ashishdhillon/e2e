/** Shared fixtures and scripted runners for mobile session state unit tests. */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { create, entries as tarEntries, WriteEntry } from 'tar';
import type { EngineCall } from '@e2e-dev/core/engine';
import type { MobilePlatform } from '../../src/options.ts';
import { SQLITE_HEADER } from '../../src/state/codec.ts';
import type { StateCommandRunner } from '../../src/state/index.ts';
import { pruneDirtySlotLedger } from '../../src/state/lifecycle.ts';
import { harness, type Harness } from './harness.ts';

const tempDirs: string[] = [];
const tempRuns: Array<readonly [string, string]> = [];

export function makeTempDir(prefix = 'e2e-mobile-state-test-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  while (tempRuns.length > 0) {
    const [runId, targetName] = tempRuns.pop()!;
    pruneDirtySlotLedger(runId, targetName);
  }
}

/** Builds a structurally valid 512-byte SQLite 3 database page containing `tag`. */
export function makeFakeSqlite(tag: string): Buffer {
  const page = Buffer.alloc(512);
  SQLITE_HEADER.copy(page, 0);
  page.writeUInt16BE(512, 16);
  page[18] = 2;
  page[19] = 2;
  page.write(tag, 100, 'utf8');
  return page;
}

export function stateCall(timeoutMs = 10_000, signal = new AbortController().signal): EngineCall {
  return { timeoutMs, signal, origin: 'test' };
}

export async function startAttempt(h: Harness): Promise<void> {
  await h.open();
}

export async function endAttempt(h: Harness): Promise<void> {
  await h.handle.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
}

/** Boots a harnessed local mobile engine and opens its first handle. */
export async function bootStateHarness(options: {
  platform: MobilePlatform;
  bundleId?: string | undefined;
  appPath?: string | undefined;
  pinned?: boolean;
  deviceId?: string;
  deviceKind?: 'simulator' | 'emulator' | 'device';
  runId?: string;
  slot?: number;
  runner: StateCommandRunner;
}): Promise<Harness> {
  const h = harness(
    {
      platform: options.platform,
      ...(options.bundleId === undefined ? {} : { bundleId: options.bundleId }),
      ...(options.appPath === undefined ? {} : { appPath: options.appPath }),
    },
    options.pinned ?? true,
    options.runner,
  );
  const id = options.deviceId ?? (options.platform === 'ios' ? 'UDID-1' : 'emulator-5554');
  const kind = options.deviceKind ?? (options.platform === 'ios' ? 'simulator' : 'emulator');
  const runId = options.runId ?? randomUUID();
  tempRuns.push([runId, options.platform]);
  h.fake.respond('devices.boot', () => ({ platform: options.platform, target: 'mobile', device: 'Test Device', id, kind, booted: true }));
  await h.start({
    worker: {
      binding: {},
      session: h.runtime.pool.sessionFor(runId, options.slot ?? 0, options.platform),
      runId,
      targetName: options.platform,
    },
  });
  await h.open();
  return h;
}

export interface TestTarEntry {
  readonly name: string;
  readonly type?: 'file' | 'directory' | 'symlink' | 'link';
  readonly mode?: number;
  readonly content?: Buffer | string;
  readonly linkname?: string;
}

/** Lists entry paths inside a tar or tar.gz buffer using `node-tar`. */
export async function listTarPaths(input: Buffer): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of tarEntries(input, { strict: true })) {
    paths.push(entry.path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''));
    await entry.bytes();
  }
  return paths;
}

/** Packs entries into a POSIX tar buffer using `node-tar`. */
export async function makeTar(entries: readonly TestTarEntry[]): Promise<Buffer> {
  if (entries.length === 0) return Buffer.alloc(0);
  const typeMap = {
    file: 'File',
    directory: 'Directory',
    symlink: 'SymbolicLink',
    link: 'Link',
  } as const;
  const writeEntries = entries.map((e) => {
    const kind = e.type ?? 'file';
    const body =
      kind === 'file' ? (typeof e.content === 'string' ? Buffer.from(e.content) : (e.content ?? Buffer.alloc(0))) : undefined;
    return new WriteEntry(
      {
        path: e.name,
        type: typeMap[kind],
        mode: e.mode ?? (kind === 'directory' ? 0o755 : kind === 'symlink' ? 0o777 : 0o644),
        mtime: new Date(0),
        ...(e.linkname === undefined ? {} : { linkpath: e.linkname }),
      },
      body,
    );
  });
  const chunks: Uint8Array[] = [];
  for await (const chunk of create({ preservePaths: true }, writeEntries)) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Builds a realistic CoreSimulator directory tree for one simulator + app + optional App Group. */
export function makeSimulatorLayout(udid: string, appUuid: string, groupId?: string) {
  const root = makeTempDir(`e2e-sim-${udid}-`);
  const simDataRoot = path.join(root, 'Devices', udid, 'data');
  const dataDir = path.join(simDataRoot, 'Containers', 'Data', 'Application', appUuid);
  for (const rel of ['Documents', 'Library/Preferences', 'Library/Application Support', 'Library/Caches', 'SystemData', 'tmp']) {
    mkdirSync(path.join(dataDir, rel), { recursive: true });
  }
  writeFileSync(path.join(dataDir, '.com.apple.mobile_container_manager.metadata.plist'), `meta-${appUuid}`);
  writeFileSync(path.join(dataDir, 'SystemData', 'system.bin'), 'keep-me');

  let groupDir: string | undefined;
  if (groupId !== undefined) {
    groupDir = path.join(simDataRoot, 'Containers', 'Shared', 'AppGroup', `GRP-${appUuid}`);
    mkdirSync(path.join(groupDir, 'Library', 'Caches'), { recursive: true });
    mkdirSync(path.join(groupDir, 'tmp'), { recursive: true });
    writeFileSync(path.join(groupDir, '.com.apple.mobile_container_manager.metadata.plist'), `group-meta-${appUuid}`);
  }

  const keychainPath = path.join(simDataRoot, 'Library', 'Keychains', 'keychain-2-debug.db');
  mkdirSync(path.dirname(keychainPath), { recursive: true });
  return { simDataRoot, dataDir, groupDir, keychainPath };
}

export interface FakeSimConfig {
  dataDir: string;
  keychainPath?: string;
  groups?: ReadonlyMap<string, string>;
  defaults?: Map<string, string>;
}

/** Scripted iOS StateCommandRunner backed by real temp directories on disk. */
export function createIosRunner(
  sims: ReadonlyMap<string, FakeSimConfig>,
  options: {
    hostPlatform?: NodeJS.Platform;
    kickstartFgFails?: boolean;
    kickstartSysFails?: boolean;
    backupReturnsUndefined?: boolean;
    failTerminate?: boolean;
    failPreferenceDeleteOnce?: string;
    failKeychainResetCount?: { remaining: number };
  } = {},
) {
  const calls: string[] = [];
  const sqliteBackups: string[] = [];
  let failDelete = options.failPreferenceDeleteOnce;
  const runner: StateCommandRunner = {
    hostPlatform: options.hostPlatform ?? 'darwin',
    async execText(file, args) {
      calls.push([file, ...args].join(' '));
      if (file === 'xcrun' && args[0] === 'simctl' && args[1] === 'get_app_container') {
        const sim = sims.get(args[2]!);
        if (sim === undefined) return { exitCode: 1, stdout: '', stderr: 'No such file or directory' };
        if (args[4] === 'data') return { exitCode: 0, stdout: `${sim.dataDir}\n`, stderr: '' };
        const lines = [...(sim.groups?.entries() ?? [])].map(([id, dir]) => `${id}\t${dir}`);
        return { exitCode: 0, stdout: lines.length === 0 ? '' : `${lines.join('\n')}\n`, stderr: '' };
      }
      if (file === 'xcrun' && args[1] === 'terminate') return { exitCode: options.failTerminate ? 1 : 0, stdout: '', stderr: '' };
      if (file === 'xcrun' && args[1] === 'keychain' && args[3] === 'reset') {
        if (options.failKeychainResetCount && options.failKeychainResetCount.remaining > 0) {
          options.failKeychainResetCount.remaining -= 1;
          return { exitCode: 1, stdout: '', stderr: 'temporary keychain reset failure' };
        }
        const sim = sims.get(args[2]!);
        if (sim?.keychainPath) {
          for (const suffix of ['', '-wal', '-shm']) rmSync(`${sim.keychainPath}${suffix}`, { force: true });
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (file === 'xcrun' && args[3] === 'launchctl') {
        const target = args[6] ?? '';
        if (target.startsWith('user/foreground/') && options.kickstartFgFails) return { exitCode: 113, stdout: '', stderr: 'Could not find service' };
        if (target.startsWith('system/') && options.kickstartSysFails) return { exitCode: 113, stdout: '', stderr: 'Could not find service' };
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (file === 'xcrun' && args[3] === 'defaults' && args[4] === 'delete') {
        if (failDelete === path.basename(args[5]!)) {
          failDelete = undefined;
          return { exitCode: 1, stdout: '', stderr: 'temporary failure' };
        }
        const sim = sims.get(args[2]!);
        sim?.defaults?.delete(path.basename(args[5]!));
        rmSync(args[5]!, { force: true });
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected: ${file} ${args.join(' ')}` };
    },
    async execBuffer(file, args) {
      calls.push([file, ...args].join(' '));
      if (file === 'xcrun' && args[3] === 'defaults' && args[4] === 'export') {
        const sim = sims.get(args[2]!);
        const xml = sim?.defaults?.get(path.basename(args[5]!)) ?? '<?xml version="1.0"?><plist version="1.0"><dict/></plist>';
        return { exitCode: 0, stdout: Buffer.from(xml, 'utf8'), stderr: '' };
      }
      return { exitCode: 1, stdout: Buffer.alloc(0), stderr: 'unexpected' };
    },
    async execWithStdin(file, args, stdin) {
      calls.push([file, ...args].join(' '));
      if (file === 'plutil' && args[0] === '-lint') {
        const text = stdin.toString('utf8');
        const valid = stdin.subarray(0, 8).toString('ascii') === 'bplist00' || (text.includes('<plist') && text.includes('</plist>'));
        return { exitCode: valid ? 0 : 1, stdout: '', stderr: valid ? '' : 'invalid plist' };
      }
      if (file === 'xcrun' && args[3] === 'defaults' && args[4] === 'import') {
        const sim = sims.get(args[2]!);
        const xml = stdin.toString('utf8');
        sim?.defaults?.set(path.basename(args[5]!), xml);
        mkdirSync(path.dirname(args[5]!), { recursive: true });
        writeFileSync(args[5]!, xml);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    },
    async backupSqlite(dbPath) {
      sqliteBackups.push(dbPath);
      if (options.backupReturnsUndefined) return undefined;
      const base = Buffer.from(readFileSync(dbPath));
      if (existsSync(`${dbPath}-wal`)) base.write(readFileSync(`${dbPath}-wal`, 'utf8'), 200, 'utf8');
      return base;
    },
  };
  return { runner, calls, sqliteBackups };
}

/** Scripted Android StateCommandRunner for adb shell -T tests. */
export function createAndroidRunner(options: {
  currentUser?: string;
  installed?: boolean;
  offline?: boolean;
  access?: 'run-as' | 'root' | 'su-root' | 'none';
  captureStdout?: Buffer;
} = {}) {
  const calls: string[] = [];
  const executables: string[] = [];
  let restoredTar: Buffer | undefined;
  const access = options.access ?? 'run-as';

  const runner: StateCommandRunner = {
    hostPlatform: 'linux',
    async execText(file, args) {
      executables.push(file);
      calls.push([file, ...args].join(' '));
      if (options.offline) return { exitCode: 1, stdout: '', stderr: 'adb: device offline' };
      if (args.includes('get-current-user')) return { exitCode: 0, stdout: options.currentUser ?? '0', stderr: '' };
      if (args.includes('pm') && args.includes('path')) {
        return options.installed === false
          ? { exitCode: 1, stdout: '', stderr: '' }
          : { exitCode: 0, stdout: 'package:/data/app/base.apk\n', stderr: '' };
      }
      if (args.includes('run-as') && args.includes('pwd')) {
        return access === 'run-as'
          ? { exitCode: 0, stdout: '/data/user/0/com.example.app\n', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'run-as: package not debuggable' };
      }
      if (args.includes('id') && !args.includes('su')) return { exitCode: 0, stdout: access === 'root' ? '0\n' : '2000\n', stderr: '' };
      if (args.includes('su') && args.includes('id')) {
        return access === 'su-root' ? { exitCode: 0, stdout: '0\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'su: not found' };
      }
      if (args.some((a) => a.includes('stat -c'))) return { exitCode: 0, stdout: '10214:10214\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execBuffer(file, args) {
      executables.push(file);
      calls.push([file, ...args].join(' '));
      return { exitCode: 0, stdout: options.captureStdout ?? Buffer.alloc(0), stderr: '' };
    },
    async execWithStdin(file, args, stdin) {
      executables.push(file);
      calls.push([file, ...args].join(' '));
      restoredTar = Buffer.from(stdin);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async backupSqlite() {
      return undefined;
    },
  };
  return { runner, calls, executables, getRestoredTar: () => restoredTar };
}
