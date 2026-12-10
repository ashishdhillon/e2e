/** The agent-device engine's manifest and app validation, through the public contract. */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineAppDeclaration } from '@e2e-dev/core/engine';
import { mobile } from '../../src/engine.ts';
import { harness } from '../helpers/harness.ts';
import { bootStateHarness, createIosRunner } from '../helpers/state-fixtures.ts';

describe('manifest', () => {
  it('keeps the engine static and declares every operation on the handle it opens', async () => {
    const h = harness({ platform: 'android' });
    expect(h.engine.name).toBe('mobile');
    expect(h.engine.version).not.toBe('unknown');
    expect(h.engine.replayProfile!({ device: 'local-udid' })).toBeUndefined();
    expect(h.engine.doctor).toBeTypeOf('function');
    expect(h.engine.provision).toBeTypeOf('function');
    await h.start();
    const handle = await h.open();
    expect(Object.keys(handle).toSorted()).toEqual([
      'actions', 'artifacts', 'back', 'closeApp', 'dispose', 'extend', 'info', 'keyboard', 'locate', 'measureViewportIntersection',
      'navigate', 'observe', 'openApp', 'perform', 'performAt', 'pointerActions', 'reset', 'storage',
    ]);
    expect(Object.keys(handle.keyboard!).toSorted()).toEqual(['dismiss', 'press', 'type']);
    expect(Object.keys(handle.artifacts!).toSorted()).toEqual(['screenshot', 'startVideo', 'stopVideo']);
    expect(Object.keys(handle.storage!).toSorted()).toEqual(['get', 'set']);
    // No select verb: the touch surface has no option lists to pick from.
    expect(handle.actions!.kinds).toEqual(['tap', 'doubleTap', 'multiTap', 'longPress', 'fill', 'clear', 'press', 'check', 'uncheck', 'focus', 'hover', 'dragTo', 'swipe', 'scrollTo', 'scrollIntoView']);
    expect(handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });
  });

  it('declares storage on opened handles only when a DeviceProvider implements storage or a local device supports it', async () => {
    const stateless = harness({
      device: {
        name: 'cloud',
        acquire: async () => ({ id: 'lease-1', daemon: { baseUrl: 'http://127.0.0.1:4310' } }),
        release: async () => undefined,
      },
    });
    const prepStateless = await stateless.prepare();
    await stateless.start({ resource: prepStateless.resources![0]! });
    const statelessHandle = await stateless.open();
    expect(statelessHandle.storage).toBeUndefined();

    const stateful = harness({
      device: {
        name: 'cloud-stateful',
        acquire: async () => ({ id: 'lease-2', daemon: { baseUrl: 'http://127.0.0.1:4310' } }),
        release: async () => undefined,
        storage: {
          get: async () => ({ data: new Blob(['{}'], { type: 'application/json' }) }),
          set: async () => undefined,
          clear: async () => undefined,
        },
      },
    });
    const prepStateful = await stateful.prepare();
    await stateful.start({ resource: prepStateful.resources![0]! });
    const statefulHandle = await stateful.open();
    expect(Object.keys(statefulHandle.storage!).toSorted()).toEqual(['get', 'set']);

    const iosSim = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: createIosRunner(new Map()).runner });
    expect(Object.keys(iosSim.handle.storage!).toSorted()).toEqual(['get', 'set']);

    const iosPhysical = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceKind: 'device', runner: createIosRunner(new Map()).runner });
    expect(iosPhysical.handle.storage).toBeUndefined();

    const iosLinux = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: createIosRunner(new Map(), { hostPlatform: 'linux' }).runner });
    expect(iosLinux.handle.storage).toBeUndefined();
  });

  it('rejects an option it does not know, naming the nearest', () => {
    expect(() => harness({ sesion: 'e2e-ios' } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile() has unknown key "sesion"; did you mean "session"?' }),
    );
    // What `e2e mcp` passes when an agent names the package alone, or leaves the platform out.
    for (const options of [undefined, {}, { platform: 'tvos' }, { platform: 'iOS' }, { platform: 'Android' }]) {
      expect(() => mobile(options as never)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining("mobile() needs platform: 'ios' or 'android'") }));
    }
    expect(() => mobile({ platform: 'ios', app: 'x' } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^mobile\(\) has unknown key "app"/) }),
    );
  });

  it('requires a bundle id or a build on the target, returns its identity, and refuses a URL or a local file', () => {
    const validate = (declared: EngineAppDeclaration, fileApp = false) => harness().engine.validate!(declared, fileApp ? { fileApp } : {});
    expect(validate({ bundleId: 'com.example.app' })).toEqual({ appIdentity: 'com.example.app' });
    expect(validate({ appPath: './build/App.app' })).toEqual({ appIdentity: 'build/App.app' });
    // `/`-separated on every OS, so the cache key and saved sessions travel between machines.
    expect(validate({ appPath: `build${path.sep}ios${path.sep}..${path.sep}App.app` })).toEqual({ appIdentity: 'build/App.app' });
    expect(validate({ bundleId: 'com.example.app', appPath: './build/App.app' })).toEqual({ appIdentity: 'com.example.app' });
    expect(() => validate({})).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('mobile() needs app.bundleId or app.appPath') }),
    );
    expect(() => validate({ bundleId: 'myapp://orders' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('screen.navigate') }));
    expect(() => validate({ url: 'file:///tmp/index.html' }, true)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('names a file on this machine') }),
    );
    expect(() => validate({ url: 'http://127.0.0.1:3000', bundleId: 'com.example.app' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/cannot open a website in the device's browser yet.*a simulator shares this machine's loopback/) }),
    );
    expect(() => harness({ platform: 'android' }).engine.validate!({ url: 'http://127.0.0.1:3000' }, {})).toThrowError(
      expect.objectContaining({ message: expect.stringContaining('127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2)') }),
    );
    expect(() => validate({ url: 'http://127.0.0.1:3000' })).toThrowError(expect.objectContaining({ message: expect.not.stringContaining('10.0.2.2') }));
  });

  it('owns every app field core does not read: unknown keys and blank or mistyped values are refused', () => {
    const validate = (declared: EngineAppDeclaration) => harness().engine.validate!(declared, {});
    expect(() => validate({ bundleId: 'com.example.app', bundelId: 'x' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app has unknown key "bundelId"; did you mean "bundleId"?' }),
    );
    for (const field of ['bundleId', 'appPath']) {
      for (const value of ['', '  ', 42]) {
        expect(() => validate({ [field]: value })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: `app.${field} must be a non-empty string` }));
      }
    }
    expect(() => validate({ bundleId: 'com.example.app', permissions: 'none' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validate({ bundleId: 'com.example.app', launchArguments: 'x' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // Core's own fields pass through: it checked them before `validate`.
    expect(validate({ bundleId: 'com.example.app', linkBase: 'shop://', identity: 'shop', environment: 'test' })).toEqual({ appIdentity: 'com.example.app' });
  });

  it('checks app.linkBase: an absolute URL or a bare scheme, no refused scheme, query, fragment, or padding, never echoed', () => {
    const validate = (linkBase: unknown) => harness().engine.validate!({ bundleId: 'com.example.app', linkBase }, {});
    for (const good of ['shopapp://', 'shopapp://shop', 'https://shop.example.com/app']) expect(validate(good), good).toEqual({ appIdentity: 'com.example.app' });
    for (const bad of ['', ' ', 42, 'not a url', 'file:///etc/', 'javascript:x', 'https://shop.example.com/?', 'shopapp://#', ' https://shop.example.com']) {
      expect(() => validate(bad), String(bad)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.linkBase') }));
    }
    expect(() => validate('https://shop.example.com/?token=secret-123')).toThrowError(expect.not.objectContaining({ message: expect.stringContaining('secret-123') }));
  });

  it('rejects a permission name or state it does not know on the target, naming the nearest name', () => {
    const validate = (permissions: unknown) => harness().engine.validate!({ bundleId: 'com.example.app', permissions }, {});
    expect(() => validate({ camerra: 'grant' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.permissions has unknown key "camerra"; did you mean "camera"?' }),
    );
    expect(() => validate({ bluetooth: 'grant' })).toThrowError(
      expect.objectContaining({ message: expect.stringMatching(/^app\.permissions has unknown key "bluetooth"; expected one of camera, microphone/) }),
    );
    expect(() => validate({ camera: 'granted' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.permissions.camera must be one of grant, deny, reset, got "granted"' }),
    );
    expect(() => validate({ camera: 'grant', 'media-library': 'deny', photos: undefined })).not.toThrow();
    expect(() => validate('all')).not.toThrow();
  });
});
