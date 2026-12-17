import { describe, expect, it } from 'vitest';
import { launchArgumentList, validateDesktopApp } from '../../src/app.ts';

describe('launchArgumentList', () => {
  it('passes a list through as given and sends nothing for none, on either OS', () => {
    for (const platform of ['macos', 'windows'] as const) {
      expect(launchArgumentList({ launchArguments: ['-e2e', 'YES'] }, platform)).toEqual(['-e2e', 'YES']);
      expect(launchArgumentList({}, platform)).toEqual([]);
    }
    expect(launchArgumentList({ launchArguments: {} }, 'macos')).toEqual([]);
  });

  it('spells an object as user defaults the way NSUserDefaults reads them', () => {
    expect(launchArgumentList({ launchArguments: { AppleLanguages: ['fr', 'en-GB'], AppleLocale: 'fr_FR', e2e: true, dark: false, retries: 3, offset: -1, mode: '(draft)', flag: '-x', quote: 'say "hi"\\' } }, 'macos')).toEqual([
      '-AppleLanguages', '(fr, en-GB)',
      '-AppleLocale', 'fr_FR',
      '-e2e', 'YES',
      '-dark', 'NO',
      '-retries', '3',
      '-offset', '"-1"',
      '-mode', '"(draft)"',
      '-flag', '"-x"',
      '-quote', '"say \\"hi\\"\\\\"',
    ]);
  });

  it('never spells an object as macOS user defaults for a Windows app', () => {
    expect(() => launchArgumentList({ launchArguments: { e2e: true } }, 'windows')).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});

describe('validateDesktopApp', () => {
  it('refuses object launch arguments on Windows at config load, and takes a list there', () => {
    expect(() => validateDesktopApp({ appPath: 'build/App.exe', launchArguments: { e2e: true } }, 'windows')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('a Windows desktop() target takes a list of command-line arguments') }),
    );
    expect(validateDesktopApp({ appPath: 'build/App.exe', launchArguments: ['--profile', 'test'] }, 'windows')).toEqual({ appPath: 'build/App.exe', launchArguments: ['--profile', 'test'] });
    expect(validateDesktopApp({ appPath: 'build/App.app', launchArguments: { e2e: true } }, 'macos')).toEqual({ appPath: 'build/App.app', launchArguments: { e2e: true } });
  });
});
