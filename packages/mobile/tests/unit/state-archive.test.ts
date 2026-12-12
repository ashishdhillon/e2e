/** Unit tests for node-tar container packing/unpacking and Android tar validation. */

import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalizeAndroidTar,
  packDirectory,
  unpackDirectory,
  validateAndroidTar,
  validateTarBuffer,
} from '../../src/state/archive.ts';
import { packMobileStateBlob, unpackMobileStateBlob } from '../../src/state/codec.ts';
import { cleanupTempDirs, listTarPaths, makeTar, makeTempDir, type TestTarEntry } from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('archive validation and extraction', () => {
  it('counts headers and padding against the same outer tar budget on save and restore', async () => {
    const manifest = { platform: 'ios' as const, appId: 'com.example.app' };
    const files = Array.from({ length: 1100 }, (_, index) => ({ path: `entry-${index}`, data: Buffer.from('x') }));
    const limits = { maxUncompressedBytes: files.length };
    const small = await packMobileStateBlob(manifest, files.slice(0, 3), limits);
    expect((await unpackMobileStateBlob(small, limits)).files.size).toBe(3);
    await expect(packMobileStateBlob(manifest, files, limits)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('archive exceeds') });
    const large = await packMobileStateBlob(manifest, files);
    await expect(unpackMobileStateBlob(large, limits)).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('exceeds') });
  });

  it('refuses a second compression layer before tar can inflate it', async () => {
    const state = await packMobileStateBlob({ platform: 'android', appId: 'com.example.app' }, []);
    const compressed = Buffer.from(await state.data.arrayBuffer());
    const nested = { data: new Blob([gzipSync(compressed)]) };
    const expected = { code: 'INVALID_STATE', message: expect.stringContaining('uncompressed tar') };
    await expect(unpackMobileStateBlob(nested)).rejects.toMatchObject(expected);
    await expect(validateTarBuffer(compressed)).rejects.toMatchObject(expected);
    await expect(canonicalizeAndroidTar(compressed)).rejects.toMatchObject(expected);
  });

  it('rejects traversal, protected paths, disallowed entry types, and external symlinks', async () => {
    const protectedPaths = new Set(['.com.apple.mobile_container_manager.metadata.plist', 'SystemData']);

    const badCases: readonly [readonly TestTarEntry[], RegExp][] = [
      [[{ name: '../escape.txt', content: 'x' }], /invalid path/i],
      [[{ name: '/etc/passwd', content: 'x' }], /invalid path/i],
      [[{ name: '.com.apple.mobile_container_manager.metadata.plist', content: 'x' }], /protected/i],
      [[{ name: 'systemdata/evil', content: 'x' }], /protected/i],
      [[{ name: 'Documents/link', type: 'symlink', linkname: '../../outside' }], /symlink/i],
      [[{ name: 'Documents/link', type: 'symlink', linkname: '/etc/passwd' }], /symlink/i],
      [[{ name: 'Documents/link', type: 'symlink', linkname: '../systemdata/..' }], /symlink/i],
      [[{ name: 'Documents/hard', type: 'link', linkname: 'Documents/a' }], /unsupported entry type/i],
      [[{ name: 'Library', type: 'symlink', linkname: 'Documents' }], /required directory/i],
    ];

    for (const [entries, pattern] of badCases) {
      await expect(
        validateTarBuffer(await makeTar(entries), { protectedPaths, requireDirs: new Set(['Library']) }),
      ).rejects.toThrow(pattern);
    }
  });

  it('drops links strict extraction cannot restore and rejects them in imported archives regardless of order', async () => {
    const source = makeTempDir('e2e-link-source-');
    mkdirSync(path.join(source, 'sub'));
    writeFileSync(path.join(source, 'file'), 'ok');
    symlinkSync('../file', path.join(source, 'sub', 'direct'));
    symlinkSync('sub/direct', path.join(source, 'chain'));
    symlinkSync('sub/../file', path.join(source, 'backtrack'));
    symlinkSync('C:notes', path.join(source, 'drive'));
    const destination = makeTempDir('e2e-link-dest-');
    await unpackDirectory(destination, await validateTarBuffer(await packDirectory(source)));
    expect(readFileSync(path.join(destination, 'sub', 'direct'), 'utf8')).toBe('ok');
    expect(lstatSync(path.join(destination, 'chain'), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(path.join(destination, 'backtrack'), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(path.join(destination, 'drive'), { throwIfNoEntry: false })).toBeUndefined();

    const links = [
      { name: 'chain', type: 'symlink', linkname: 'sub/direct' },
      { name: 'sub/direct', type: 'symlink', linkname: '../file' },
    ] as const;
    await expect(validateTarBuffer(await makeTar(links))).rejects.toThrow(/symlink chain/);
    await expect(validateTarBuffer(await makeTar(links.toReversed()))).rejects.toThrow(/symlink chain/);
    for (const linkname of ['sub/../file', 'C:notes', 'c:/notes']) {
      const unsafe = await makeTar([{ name: 'link', type: 'symlink', linkname }]);
      await expect(validateTarBuffer(unsafe)).rejects.toMatchObject({
        code: 'INVALID_STATE', message: 'session state archive contains an unsafe symlink',
      });
    }
    await expect(validateTarBuffer(await makeTar([{ name: 'C:notes', content: 'data' }]))).rejects.toThrow(/invalid path/);
  });

  it('does not follow symlinks in clearDirs and safely unpacks/clears read-only directories', async () => {
    const outsideDir = makeTempDir('e2e-outside-');
    writeFileSync(path.join(outsideDir, 'precious.txt'), 'do-not-delete');

    const rootDir = makeTempDir('e2e-unpack-root-');
    symlinkSync(outsideDir, path.join(rootDir, 'tmp'));

    const tarBuf = await validateTarBuffer(
      await makeTar([
        { name: 'readonly-dir', type: 'directory', mode: 0o555 },
        { name: 'readonly-dir/child.txt', mode: 0o644, content: 'hello' },
      ]),
    );
    await unpackDirectory(rootDir, tarBuf, { clearDirs: ['tmp'], ensureDirs: ['tmp'] });

    expect(readFileSync(path.join(outsideDir, 'precious.txt'), 'utf8')).toBe('do-not-delete');
    expect(lstatSync(path.join(rootDir, 'tmp')).isDirectory()).toBe(true);
    expect(lstatSync(path.join(rootDir, 'tmp')).isSymbolicLink()).toBe(false);

    const roDir = path.join(rootDir, 'readonly-dir');
    expect(readFileSync(path.join(roDir, 'child.txt'), 'utf8')).toBe('hello');
    chmodSync(roDir, 0o555);

    await unpackDirectory(rootDir, undefined, { clearDirs: ['tmp'], ensureDirs: ['tmp'] });
    expect(existsSync(roDir)).toBe(false);
  });

  it('makes read-only Android directories extractable and expands only known hard links on capture', async () => {
    const raw = await makeTar([
      { name: './files', type: 'directory', mode: 0o555 },
      { name: './files/original', content: 'session' },
      { name: './files/alias', type: 'link', linkname: './files/original' },
    ]);
    await expect(validateAndroidTar(raw)).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'Android session state directories must be writable and searchable by the app',
    });
    const destination = makeTempDir('e2e-android-extract-');
    await unpackDirectory(destination, await validateAndroidTar(await canonicalizeAndroidTar(raw)));
    const files = path.join(destination, 'files');
    expect(lstatSync(files).mode & 0o700).toBe(0o700);
    expect(readFileSync(path.join(files, 'original'), 'utf8')).toBe('session');
    expect(readFileSync(path.join(files, 'alias'), 'utf8')).toBe('session');
    const unsafe = await makeTar([{ name: 'alias', type: 'link', linkname: '../outside' }]);
    await expect(canonicalizeAndroidTar(unsafe)).rejects.toThrow(/earlier regular file/);
  });

  it('validates and canonicalizes Android tar streams, enforcing protected paths and Toybox ustar symlink bounds', async () => {
    const badAndroidCases: readonly [readonly TestTarEntry[], RegExp][] = [
      [[{ name: '../escape', content: 'x' }], /invalid path/i],
      [[{ name: '/data/evil', content: 'x' }], /invalid path/i],
      [[{ name: 'lib/arm64/evil.so', content: 'x' }], /protected/i],
      [[{ name: 'files/hard', type: 'link', linkname: 'files/a' }], /unsupported entry type/i],
      [[{ name: 'files/link', type: 'symlink', linkname: '../../etc/hosts' }], /symlink/i],
      [[{ name: 'files/link', type: 'symlink', linkname: '../lib' }], /symlink/i],
    ];
    for (const [entries, pattern] of badAndroidCases) {
      await expect(validateAndroidTar(await makeTar(entries))).rejects.toThrow(pattern);
    }

    const longFile = `files/${'nested_dir_segment_'.repeat(5)}end/target.json`;
    const goodTar = await makeTar([
      { name: './files', type: 'directory', mode: 0o755 },
      { name: './files/a.txt', mode: 0o644, content: 'ok' },
      { name: 'files/rel-link', type: 'symlink', linkname: 'a.txt' },
      { name: longFile, content: 'long-ok' },
    ]);
    const canonical = await canonicalizeAndroidTar(goodTar);
    const validated = await validateAndroidTar(canonical);
    expect(await listTarPaths(validated)).toContain(longFile);

    // >100-byte symlinks are rejected on restore (Toybox ignores PAX linkpath) and dropped on capture.
    const longLinkTar = await makeTar([
      { name: 'files/long-link', type: 'symlink', linkname: `${'a_very_long_segment_name_'.repeat(4)}data.json` },
    ]);
    await expect(validateAndroidTar(longLinkTar)).rejects.toThrow(/symlink/i);
    expect(await canonicalizeAndroidTar(longLinkTar)).toEqual(Buffer.alloc(0));
  });

  it('enforces byte limits when packing and unpacking', async () => {
    const dir = makeTempDir('e2e-limit-');
    writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(2048, 0x41));
    await expect(packDirectory(dir, { maxUncompressedBytes: 1024 })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const packed = await packDirectory(dir);
    await expect(validateTarBuffer(packed, { maxUncompressedBytes: 512 })).rejects.toThrow(/session state limit/i);

    const dest = makeTempDir('e2e-limit-dest-');
    await unpackDirectory(dest, await validateTarBuffer(packed));
    expect(readFileSync(path.join(dest, 'big.bin')).length).toBe(2048);
  });

  it('packs empty/all-excluded containers, @-prefixed names, and hard-linked files cleanly', async () => {
    // Empty / all-excluded directory (e.g. a newly created iOS App Group with only metadata plist).
    const emptyGroup = makeTempDir('e2e-empty-group-');
    writeFileSync(path.join(emptyGroup, '.com.apple.mobile_container_manager.metadata.plist'), 'meta');
    const emptyRaw = await packDirectory(emptyGroup, {
      exclude: new Set(['.com.apple.mobile_container_manager.metadata.plist']),
    });
    const emptyTar = await validateTarBuffer(emptyRaw, { maxUncompressedBytes: 0 });
    expect(emptyTar.length).toBe(0);

    // Top-level `@notes` filename must be archived as a regular file, not opened as a tar archive.
    // Hard-linked files must be materialized as regular `File` entries so `validateTarBuffer` accepts them.
    const src = makeTempDir('e2e-edge-pack-');
    writeFileSync(path.join(src, '@notes'), 'at-file');
    writeFileSync(path.join(src, 'original.txt'), 'shared-body');
    linkSync(path.join(src, 'original.txt'), path.join(src, 'hardlink.txt'));

    const packed = await packDirectory(src);
    const parsed = await validateTarBuffer(packed);
    const dest = makeTempDir('e2e-edge-unpack-');
    await unpackDirectory(dest, parsed);
    expect(readFileSync(path.join(dest, '@notes'), 'utf8')).toBe('at-file');
    expect(readFileSync(path.join(dest, 'original.txt'), 'utf8')).toBe('shared-body');
    expect(readFileSync(path.join(dest, 'hardlink.txt'), 'utf8')).toBe('shared-body');
  });
});
