/** Unit tests for local Android emulator/device session state capture, restore, and cleanup. */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { packMobileStateBlob } from '../../src/state/codec.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createAndroidRunner,
  endAttempt,
  makeTar,
  makeTempDir,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

describe('Android state capture and restore', () => {
  it('captures via adb shell -T with safe ./ prefixes, drops external symlinks, and restores via run-as without pm clear', async () => {
    const sampleTar = await makeTar([
      { name: './shared_prefs', type: 'directory', mode: 0o755 },
      { name: './shared_prefs/auth.xml', mode: 0o4644, content: '<map><string name="token">abc</string></map>' },
      { name: './files/ext-link', type: 'symlink', linkname: '/system/etc/hosts' },
    ]);
    const mock = createAndroidRunner({ captureStdout: sampleTar });
    const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: mock.runner });

    await h.handle.openApp!(undefined, stateCall());
    const state = await h.handle.storage!.get(stateCall());
    await expect(h.handle.observe!({}, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.openApp!({ launchArguments: { restored: true } }, stateCall());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ relaunch: true });
    expect(state.data.type).toBe('application/gzip');
    const stopIdx = mock.calls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const captureIdx = mock.calls.findIndex((c) => c.includes('tar -cf -'));
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(captureIdx).toBeGreaterThan(stopIdx);
    const captureCall = mock.calls[captureIdx]!;
    expect(captureCall).toContain('shell -T');
    expect(captureCall).toContain('./$e');
    expect(captureCall).toContain('--exclude="*-shm"');

    const callsBeforeRestore = mock.calls.length;
    await h.handle.storage!.set(state, stateCall());
    const restoreCalls = mock.calls.slice(callsBeforeRestore);
    expect(mock.getRestoredTar()?.includes(Buffer.from('ext-link'))).toBe(false);
    expect(mock.getRestoredTar()?.includes(Buffer.from('shared_prefs/auth.xml'))).toBe(true);
    const restoreStopIdx = restoreCalls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const restoreClearIdx = restoreCalls.findIndex((c) => c.includes('rm -rf'));
    const restoreExtractIdx = restoreCalls.findIndex((c) => c.includes('shell -T run-as com.example.app tar -xof -'));
    expect(restoreStopIdx).toBeGreaterThanOrEqual(0);
    expect(restoreClearIdx).toBeGreaterThan(restoreStopIdx);
    expect(restoreExtractIdx).toBeGreaterThan(restoreClearIdx);
    expect(mock.calls.some((c) => c.includes('pm clear'))).toBe(false);

    const clearsBeforeEnd = mock.calls.filter((c) => c.includes('rm -rf')).length;
    await endAttempt(h);
    expect(mock.calls.filter((c) => c.includes('rm -rf')).length).toBe(clearsBeforeEnd + 1);
  });

  it('clears partial app data at close when extraction fails after the initial wipe', async () => {
    const { runner, calls } = createAndroidRunner();
    const appId = 'com.example.app';
    const target = await bootStateHarness({
      platform: 'android', bundleId: appId,
      runner: { ...runner, execWithStdin: async () => ({ exitCode: 1, stdout: '', stderr: 'extraction failed' }) },
    });
    const data = await makeTar([{ name: 'files/token', content: 'credentials' }]);
    const state = await packMobileStateBlob({ platform: 'android', appId }, [{ path: 'data.tar', data }]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not restore Android app data');
    expect(calls.filter((call) => call.includes('rm -rf'))).toHaveLength(1);
    await endAttempt(target);
    expect(calls.filter((call) => call.includes('rm -rf'))).toHaveLength(2);
  });

  it('supports direct root and su 0 with cd || exit 1 guards, chown, and restorecon', async () => {
    const sampleTar = await makeTar([{ name: 'files/session.json', content: '{"ok":true}' }]);
    for (const access of ['root', 'su-root'] as const) {
      const mock = createAndroidRunner({ access, captureStdout: sampleTar });
      const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: mock.runner });

      const state = await h.handle.storage!.get(stateCall());
      await h.handle.storage!.set(state, stateCall());

      const extractCall = mock.calls.find((c) => c.includes('tar -xof -'));
      expect(extractCall).toContain(access === 'root' ? "sh -c '" : "su 0 sh -c '");
      expect(extractCall).toContain('cd "$DIR" || exit 1;');
      expect(mock.calls.some((c) => c.includes('chown -hR 10214:10214 -- "./$e" || exit $?') && c.includes('restorecon -RD .'))).toBe(true);
    }
  });

  it.each(['10', ''])('refuses to access user 0 when the active Android user is %j', async (currentUser) => {
    const mock = createAndroidRunner({ currentUser });
    const target = { platform: 'android' as const, bundleId: 'com.example.app', runner: mock.runner };
    const { handle } = await bootStateHarness(target);
    const state = await packMobileStateBlob({ platform: target.platform, appId: target.bundleId }, []);
    await expect(handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(handle.storage!.set(state, stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(mock.calls.some((command) => /run-as|force-stop|rm -rf/.test(command))).toBe(false);
  });

  it('handles empty data, resolves ANDROID_SDK_ROOT, and distinguishes offline, missing, unrooted, and corrupted tar errors', async () => {
    const fakeSdk = makeTempDir('e2e-android-sdk-');
    const adbPath = path.join(fakeSdk, 'platform-tools', 'adb');
    mkdirSync(path.dirname(adbPath), { recursive: true });
    writeFileSync(adbPath, '');

    vi.stubEnv('ANDROID_SDK_ROOT', fakeSdk);
    const emptyMock = createAndroidRunner({ captureStdout: Buffer.alloc(0) });
    const hEmpty = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: emptyMock.runner });
    const emptyState = await hEmpty.handle.storage!.get(stateCall());
    await hEmpty.handle.storage!.set(emptyState, stateCall());
    vi.unstubAllEnvs();
    expect(emptyMock.executables.every((file) => file === adbPath)).toBe(true);
    expect(emptyMock.getRestoredTar()).toBeUndefined();

    const hOffline = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: createAndroidRunner({ offline: true }).runner });
    await expect(hOffline.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const hMissing = await bootStateHarness({ platform: 'android', bundleId: 'com.example.missing', runner: createAndroidRunner({ installed: false }).runner });
    await expect(hMissing.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const hNoAccess = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: createAndroidRunner({ access: 'none' }).runner });
    await expect(hNoAccess.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const secret = 'SUPER_SECRET_SESSION_TOKEN_999';
    const corrupt = createAndroidRunner({ captureStdout: Buffer.from(`not-a-tar ${secret}`) });
    const hCorrupt = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: corrupt.runner });
    await expect(hCorrupt.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.not.stringContaining(secret) });

    const badRestore: EngineStorageData = await packMobileStateBlob(
      { platform: 'android', appId: 'com.example.app' },
      [{ path: 'data.tar', data: Buffer.from(secret) }],
    );
    await expect(hCorrupt.handle.storage!.set(badRestore, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'session state archive is invalid',
    });
    await endAttempt(hCorrupt);
    expect(corrupt.calls.filter((call) => call.includes('rm -rf'))).toHaveLength(1);
  });
});
