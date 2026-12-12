/** Unit tests for local iOS simulator session state capture, restore, and cleanup. */

import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { packMobileStateBlob, SQLITE_HEADER } from '../../src/state/codec.ts';
import { parseMobileAppState } from '../../src/state/index.ts';
import { captureIosState, restoreIosState, type IosAppStateData } from '../../src/state/ios.ts';
import { defaultStateCommandRunner } from '../../src/state/runner.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  listTarPaths,
  makeFakeSqlite,
  makeSimulatorLayout,
  makeTar,
  makeTempDir,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('iOS simulator state capture and restore', () => {
  it('captures container, SQLite WAL backup, live preferences, App Groups, and keychain, restores across simulators, and scrubs both attempts', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-UUID-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-UUID-B', groupId);

    writeFileSync(path.join(simA.dataDir, 'Documents', 'session.json'), '{"user":"alice"}');
    writeFileSync(path.join(simA.dataDir, 'Library', 'Preferences', 'stale-disk-only.plist'), 'skip');
    const dbPath = path.join(simA.dataDir, 'Library', 'Application Support', 'app.sqlite');
    writeFileSync(dbPath, makeFakeSqlite('base-page'));
    writeFileSync(`${dbPath}-wal`, '+wal-commit');
    writeFileSync(`${dbPath}-shm`, 'stale-shm');
    writeFileSync(`${dbPath}-journal`, 'stale-rollback-journal');
    symlinkSync('session.json', path.join(simA.dataDir, 'Documents', 'current.json'));
    symlinkSync('/etc/hosts', path.join(simA.dataDir, 'Documents', 'outside-link'));
    writeFileSync(path.join(simA.dataDir, 'Library', 'Caches', 'big.bin'), 'cache');
    writeFileSync(path.join(simA.groupDir!, 'shared-token.txt'), 'group-alice');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc-alice'));
    writeFileSync(`${simA.keychainPath}-wal`, '+kc-wal');

    writeFileSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'), 'bob');
    writeFileSync(path.join(simB.dataDir, 'tmp', 'old.tmp'), 'old-tmp');
    writeFileSync(path.join(simB.groupDir!, 'stale-group.txt'), 'group-bob');
    writeFileSync(simB.keychainPath, makeFakeSqlite('kc-bob'));
    writeFileSync(`${simB.keychainPath}-wal`, 'bob-wal');

    const plistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>loggedIn</key><true/></dict></plist>';
    const groupPlistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>org</key><string>acme</string></dict></plist>';
    const defaultsA = new Map([['com.example.app.plist', plistA], [`${groupId}.plist`, groupPlistA]]);
    const suite = 'UITest Session 東京.plist';
    defaultsA.set(suite, plistA);
    writeFileSync(path.join(simA.dataDir, 'Library', 'Preferences', suite), plistA);
    const defaultsB = new Map([['stale-suite.plist', '<plist><dict/></plist>']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'stale-suite.plist'), 'stale');

    const { runner, calls, sqliteBackups } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]), defaults: defaultsA }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );

    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const captured = await hA.handle.storage!.get(stateCall());
    expect(captured.data.type).toBe('application/gzip');
    const parsed = (await parseMobileAppState(captured, 'ios', 'com.example.app')) as IosAppStateData;
    expect(calls.some((c) => c.includes(`defaults export ${path.join(realpathSync(simA.dataDir), 'Library', 'Preferences', 'com.example.app.plist')} -`))).toBe(true);
    expect(sqliteBackups).toEqual(expect.arrayContaining([dbPath, simA.keychainPath]));
    expect((await listTarPaths(parsed.containerTar)).some((p) => p.startsWith('Library/Preferences'))).toBe(false);

    // Ending setup scrubs Worker 0.
    await endAttempt(hA);
    expect(existsSync(path.join(simA.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(simA.keychainPath)).toBe(false);
    expect(defaultsA.size).toBe(0);

    // Restore onto Simulator B.
    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.handle.storage!.set(captured, stateCall());

    expect(calls).toContain('xcrun simctl terminate UDID-B com.example.app');
    expect(calls.some((c) => c.includes('cfprefsd'))).toBe(false);
    expect(calls.some((c) => c.includes('launchctl kickstart -k user/foreground/com.apple.securityd'))).toBe(true);

    expect(readFileSync(path.join(simB.dataDir, 'Documents', 'session.json'), 'utf8')).toBe('{"user":"alice"}');
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'outside-link'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'tmp', 'old.tmp'))).toBe(false);
    expect(lstatSync(path.join(simB.dataDir, 'Documents', 'current.json')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(simB.dataDir, 'Documents', 'current.json'))).toBe('session.json');
    expect(readFileSync(path.join(simB.dataDir, 'Library', 'Application Support', 'app.sqlite')).toString('utf8', 200, 211)).toBe('+wal-commit');
    expect(existsSync(path.join(simB.dataDir, 'Library', 'Application Support', 'app.sqlite-journal'))).toBe(false);
    expect(readFileSync(path.join(simB.dataDir, '.com.apple.mobile_container_manager.metadata.plist'), 'utf8')).toBe('meta-APP-UUID-B');
    expect(readFileSync(path.join(simB.groupDir!, 'shared-token.txt'), 'utf8')).toBe('group-alice');
    expect(defaultsB.get('com.example.app.plist')).toBe(plistA);
    expect(defaultsB.get(suite)).toBe(plistA);
    expect(defaultsB.get(`${groupId}.plist`)).toBe(groupPlistA);
    expect(defaultsB.has('stale-suite.plist')).toBe(false);
    expect(readFileSync(simB.keychainPath).toString('utf8', 200, 207)).toBe('+kc-wal');
    expect(existsSync(`${simB.keychainPath}-wal`)).toBe(false);

    // Ending restored attempt scrubs Simulator B.
    await endAttempt(hB);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'shared-token.txt'))).toBe(false);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  it('rejects symlinked Preferences, malformed plists, truncated keychains, and oversized paths before mutating', async () => {
    const outside = makeTempDir('e2e-outside-prefs-');
    writeFileSync(path.join(outside, 'secret.plist'), '<plist><dict/></plist>');

    const sim = makeSimulatorLayout('UDID-PREFS', 'APP-P');
    symlinkSync(path.join(outside, 'secret.plist'), path.join(sim.dataDir, 'Library', 'Preferences', 'secret.plist'));
    const { runner, calls } = createIosRunner(new Map([['UDID-PREFS', { dataDir: sim.dataDir }]]));
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-PREFS', runner });
    await hCap.handle.storage!.get(stateCall());
    expect(calls.some((c) => c.includes('secret.plist'))).toBe(false);

    rmSync(path.join(sim.dataDir, 'Library'), { recursive: true, force: true });
    symlinkSync(outside, path.join(sim.dataDir, 'Library'));
    const callsBefore = calls.length;
    await hCap.handle.storage!.get(stateCall());
    expect(calls.slice(callsBefore).some((c) => c.includes('defaults export'))).toBe(false);

    // Pre-mutation restore rejections must leave keep.txt intact and never call simctl terminate.
    const simR = makeSimulatorLayout('UDID-R', 'APP-R');
    writeFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'precious');
    const r = createIosRunner(new Map([['UDID-R', { dataDir: simR.dataDir, keychainPath: simR.keychainPath }]]));
    const hR = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-R', runner: r.runner });

    const validPlist = Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>a</key><true/></dict></plist>');
    const manifest = { platform: 'ios' as const, appId: 'com.example.app' };
    const container = { path: 'container.tar', data: await makeTar([{ name: 'Documents', type: 'directory' }]) };
    const badStates: [EngineStorageData, RegExp][] = [
      [await packMobileStateBlob(manifest, [
        {
          path: 'container.tar',
          data: await makeTar([
            { name: 'Documents', type: 'directory' },
            { name: 'Library', type: 'symlink', linkname: 'Documents' },
          ]),
        },
      ]), /must not replace required directory/],
      [await packMobileStateBlob(manifest, [container, { path: `preferences/${'p'.repeat(260)}.plist`, data: validPlist }]), /invalid iOS preference file name/],
      [await packMobileStateBlob(manifest, [container, { path: 'preferences/com.example.app.plist', data: Buffer.from('<plist><broken') }]), /not a valid plist/],
      [await packMobileStateBlob(manifest, [container, { path: 'keychain.db', data: Buffer.concat([SQLITE_HEADER, Buffer.from('short')]) }]), /not a valid SQLite database/],
    ];
    for (const name of ['Documents', 'Library/Caches', 'tmp']) {
      const data = await makeTar([{ name, content: 'not a directory' }]);
      badStates.push([await packMobileStateBlob(manifest, [{ path: 'container.tar', data }]), /must not replace required directory/]);
    }
    for (const [bad, reason] of badStates) {
      await expect(hR.handle.storage!.set(bad, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(reason) });
    }
    await endAttempt(hR);
    expect(r.calls.some((c) => c.includes('terminate') || c.includes('defaults'))).toBe(false);
    expect(readFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('precious');
  });

  it('does not schedule a wipe when termination fails before the first restore write', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    const keep = path.join(sim.dataDir, 'Documents', 'keep.txt');
    writeFileSync(keep, 'untouched');
    const { runner, calls } = createIosRunner(new Map([['UDID-1', sim]]), { failTerminate: true });
    const appId = 'com.example.app';
    const target = await bootStateHarness({ platform: 'ios', bundleId: appId, runner });
    const state = await packMobileStateBlob({ platform: 'ios', appId }, [{ path: 'container.tar', data: Buffer.alloc(0) }]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not terminate');
    await endAttempt(target);
    expect(calls.filter((command) => command.includes('terminate'))).toHaveLength(1);
    expect(readFileSync(keep, 'utf8')).toBe('untouched');
  });

  it('evicts a replaced domain before import fails and clears partially restored files at close', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    const suite = 'secondary.plist';
    const defaults = new Map([[suite, 'old credentials']]);
    writeFileSync(path.join(sim.dataDir, 'Library', 'Preferences', suite), 'old credentials');
    const { runner } = createIosRunner(new Map([['UDID-1', { ...sim, defaults }]]));
    const appId = 'com.example.app';
    const target = await bootStateHarness({
      platform: 'ios', bundleId: appId,
      runner: {
        ...runner,
        execWithStdin: async (file, args, stdin, options) => args.includes('import')
          ? { exitCode: 1, stdout: '', stderr: 'import failed' }
          : runner.execWithStdin(file, args, stdin, options),
      },
    });
    const state = await packMobileStateBlob({ platform: 'ios', appId }, [
      { path: 'container.tar', data: await makeTar([{ name: 'Documents/token', content: 'new credentials' }]) },
      { path: `preferences/${suite}`, data: Buffer.from('<plist><dict><key>signedIn</key><true/></dict></plist>') },
    ]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not restore iOS preferences');
    expect(defaults.has(suite)).toBe(false);
    const token = path.join(sim.dataDir, 'Documents', 'token');
    expect(readFileSync(token, 'utf8')).toBe('new credentials');
    await endAttempt(target);
    expect(existsSync(token)).toBe(false);
  });

  it('clears destination App Groups, resets keychain, and deletes stale preferences when restoring an empty snapshot', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A');
    const simB = makeSimulatorLayout('UDID-B', 'APP-B', groupId);
    writeFileSync(path.join(simB.groupDir!, 'stale.txt'), 'secret');
    writeFileSync(simB.keychainPath, makeFakeSqlite('stale-kc'));
    const defaultsB = new Map([['com.example.app.plist', 'stale']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'com.example.app.plist'), 'stale');

    const { runner, calls } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const emptySnapshot = await hA.handle.storage!.get(stateCall());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.handle.storage!.set(emptySnapshot, stateCall());

    expect(existsSync(path.join(simB.groupDir!, 'stale.txt'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'Library', 'Preferences'))).toBe(false);
    expect(defaultsB.size).toBe(0);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  it('fails closed on missing App Group, keychain backup failure, securityd kickstart failure, physical devices, non-macOS, and missing apps', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-B');
    writeFileSync(path.join(simA.groupDir!, 'shared.txt'), 'tok');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc'));

    const failBackup = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir }]]), { backupReturnsUndefined: true });
    const hFail = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: failBackup.runner });
    await expect(hFail.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const good = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }],
        ['UDID-B', { dataDir: simB.dataDir }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: good.runner });
    const captured = await hA.handle.storage!.get(stateCall());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner: good.runner });
    await expect(hB.handle.storage!.set(captured, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining(groupId) });

    // Kickstart falls back to system/com.apple.securityd; failing both throws ENGINE_FAILURE.
    const fb = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true });
    const hFb = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: fb.runner });
    await hFb.handle.storage!.set(captured, stateCall());
    expect(fb.calls.some((c) => c.includes('launchctl kickstart -k system/com.apple.securityd'))).toBe(true);

    const bothFail = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true, kickstartSysFails: true });
    const hBoth = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: bothFail.runner });
    await expect(hBoth.handle.storage!.set(captured, stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const empty = createIosRunner(new Map());
    const hPhysical = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceKind: 'device', runner: empty.runner });
    expect(hPhysical.handle.storage).toBeUndefined();
    await expect(
      captureIosState({ platform: 'ios', deviceId: 'UDID-1', deviceKind: 'device', appId: 'com.example.app', env: {} }, empty.runner, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const linux = createIosRunner(new Map(), { hostPlatform: 'linux' });
    const hLinux = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: linux.runner });
    expect(hLinux.handle.storage).toBeUndefined();
    await expect(
      captureIosState({ platform: 'ios', deviceId: 'UDID-1', deviceKind: 'simulator', appId: 'com.example.app', env: {} }, linux.runner, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hMissing = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.missing', runner: empty.runner });
    await expect(hMissing.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('enforces cumulative compressed and uncompressed limits across iOS capture and restore payloads', async () => {
    const groupId = 'group.com.example.shared';
    const sim = makeSimulatorLayout('UDID-LIM', 'APP-LIM', groupId);
    writeFileSync(path.join(sim.dataDir, 'Documents', 'a.bin'), Buffer.alloc(600, 0x41));
    writeFileSync(path.join(sim.groupDir!, 'b.bin'), Buffer.alloc(600, 0x42));
    const plist = `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key><string>${'v'.repeat(400)}</string></dict></plist>`;
    const defaults = new Map([['com.example.app.plist', plist]]);
    const { runner, calls } = createIosRunner(
      new Map([['UDID-LIM', { dataDir: sim.dataDir, groups: new Map([[groupId, sim.groupDir!]]), defaults }]]),
    );
    const context = {
      platform: 'ios' as const,
      deviceId: 'UDID-LIM',
      appId: 'com.example.app',
      env: {},
    };
    const signal = new AbortController().signal;

    // Capture succeeds when limits exceed the combined payloads.
    const captured = await captureIosState(context, runner, signal);
    const data = (await parseMobileAppState(captured, 'ios', 'com.example.app')) as IosAppStateData;

    // Capture rejects when container + App Group + preferences together exceed the cumulative uncompressed cap.
    await expect(
      captureIosState(context, runner, signal, { maxUncompressedBytes: 1300 }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    // Capture rejects when the compressed `.tar.gz` snapshot exceeds the compressed cap.
    const compressedLimit = captured.data.size - 1;
    await expect(
      captureIosState(context, runner, signal, { maxCompressedBytes: compressedLimit }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    // Unpack and restore reject before mutating when combined payloads exceed either cumulative limit.
    const callsBefore = calls.length;
    await expect(
      parseMobileAppState(captured, 'ios', 'com.example.app', { maxCompressedBytes: compressedLimit }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      parseMobileAppState(captured, 'ios', 'com.example.app', { maxUncompressedBytes: data.containerTar.length + 64 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      restoreIosState(data, context, runner, signal, { maxUncompressedBytes: data.containerTar.length + 64 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(calls.slice(callsBefore).some((c) => c.includes('terminate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('removes the backup and fails if SQLite cannot switch to DELETE mode', async () => {
    const directory = makeTempDir('e2e-sqlite-mode-');
    const source = path.join(directory, 'live.db');
    writeFileSync(source, makeFakeSqlite('wal'));
    const marker = path.join(directory, 'staging-path');
    writeFileSync(path.join(directory, 'sqlite3'), '#!/bin/sh\n[ "$3" = -cmd ] || exit 1\npwd > "$MARKER"\n/bin/cp "$5" "${6#.backup }"\n', { mode: 0o700 });
    const options = { env: { PATH: directory, MARKER: marker }, signal: new AbortController().signal };
    await expect(defaultStateCommandRunner.backupSqlite(source, options)).rejects.toThrow(/DELETE journal mode/);
    const stagingPath = readFileSync(marker, 'utf8').trim();
    expect(stagingPath).not.toBe(realpathSync(directory));
    expect(existsSync(stagingPath)).toBe(false);
    expect(readdirSync(directory).toSorted()).toEqual(['live.db', 'sqlite3', 'staging-path']);
  });

  it('produces a standalone backup of a WAL-mode SQLite database that opens read-only on first launch without -shm', async () => {
    const execOptions = { env: process.env, signal: new AbortController().signal };
    const probe = await defaultStateCommandRunner.execText('sqlite3', ['--version'], execOptions).catch(() => undefined);
    if (probe === undefined || probe.exitCode !== 0) return;

    const srcDir = makeTempDir('e2e-sqlite-wal-src-');
    const dstDir = makeTempDir('e2e-sqlite-wal-dst-');
    const config = makeTempDir('e2e-sqlite-config-');
    const init = '.headers on\n.mode column\n.timer on\n';
    mkdirSync(path.join(config, 'sqlite3'));
    writeFileSync(path.join(config, '.sqliterc'), init);
    writeFileSync(path.join(config, 'sqlite3', 'sqliterc'), init);
    const srcDb = path.join(srcDir, 'live.db');
    const writer = new DatabaseSync(srcDb);
    let backup: Buffer | undefined;
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(v TEXT); INSERT INTO items VALUES ('wal-only');");
      expect(readFileSync(srcDb).includes('wal-only')).toBe(false);
      expect(readFileSync(`${srcDb}-wal`).includes('wal-only')).toBe(true);
      chmodSync(srcDir, 0o555);
      backup = await defaultStateCommandRunner.backupSqlite(srcDb, {
        ...execOptions, env: { ...process.env, HOME: config, XDG_CONFIG_HOME: config },
      });
    } finally {
      chmodSync(srcDir, 0o700);
      writer.close();
    }
    expect(backup).toBeDefined();
    expect(backup![18]).toBe(1);
    expect(backup![19]).toBe(1);

    const restoredDb = path.join(dstDir, 'live.db');
    writeFileSync(restoredDb, backup!);
    const readOnly = await defaultStateCommandRunner.execText(
      'sqlite3',
      ['-init', devNull, `file:${restoredDb}?mode=ro`, 'SELECT v FROM items;'],
      execOptions,
    );
    expect(readOnly.exitCode).toBe(0);
    expect(readOnly.stdout.trim()).toBe('wal-only');
  });
});
