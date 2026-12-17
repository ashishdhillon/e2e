/** What a mobile handle adds to `context`, over a scripted client: apps, links, settings, permissions, and launch arguments. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { ANDROID_APP_PACKAGE, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { navigationLabel } from '@e2e-dev/core/engine';
import { cleanup, harness, navigatorFor, openHandle, operation, recordedExtensions, stepFactory, UNREAD_SCREEN } from '../helpers/harness.ts';
import { deferred, remoteTool } from '../helpers/engine.ts';

// The harness's project root, `/project`, is not on disk: a build under it
// counts as present, so `installApp` reaches the fake client.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('context apps and settings', () => {
  const { steps, labelOf, appFor, contextFor } = recordedExtensions();

  it('puts the locator, keyboard, navigate, and back on screen and the builds on app, not on context', async () => {
    const h = harness();
    await openHandle(h);
    const extension = h.handle.extend!(stepFactory(), UNREAD_SCREEN);
    for (const moved of ['viewport', 'locator', 'keyboard', 'dismissKeyboard', 'isKeyboardShown', 'back', 'openLink', 'openApp', 'closeApp', 'installApp', 'uninstallApp', 'isAppInstalled']) expect(extension.context).not.toHaveProperty(moved);
    expect(Object.keys(extension.app ?? {})).toEqual(['install', 'uninstall', 'isInstalled']);
    const screen = extension.screen!(UNREAD_SCREEN, stepFactory()) as { locator(selector: string): unknown };
    expect(Object.keys(screen)).toEqual(['viewport', 'locator']);
    expect(() => screen.locator('id=ABOUT')).toThrow(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
    // The keyboard keeps core's keys and adds isShown beside them.
    const core = { type: async () => undefined, press: async () => undefined, dismiss: async () => undefined };
    const keyboard = extension.keyboard!(core, stepFactory());
    expect(Object.keys(keyboard)).toEqual(['type', 'press', 'dismiss', 'isShown']);
    expect(keyboard.type).toBe(core.type);
    expect(keyboard).toHaveProperty('dismiss', core.dismiss);
  });

  it('forgets every launch alias when reinstalling by bundle id', async () => {
    const h = harness();
    h.fake.respond('apps.open', () => ({ appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
    const handle = await openHandle(h);
    h.fake.respond('apps.reinstall', () => ({ bundleId: 'com.apple.Preferences' }));
    await appFor(h).install('/project/b/App.app', { app: 'com.apple.Preferences', reinstall: true });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--fresh'] }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'Settings', relaunch: true });
  });

  it('closes only a pinned app the handle launched, once, even across an unfinished launch', async () => {
    const h = harness();
    await h.start();
    await h.open();
    await h.handle.closeApp!(operation());
    const launch = deferred<object>();
    h.fake.respond('apps.open', () => launch.promise);
    const opened = h.handle.openApp!(undefined, operation());
    await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
    const closed = h.handle.closeApp!(operation());
    expect(h.fake.methods()).not.toContain('apps.close');
    launch.resolve({ appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    await Promise.all([opened, closed]);
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(1);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(1);
  });

  it('ends a session opened by a link to another app without terminating either app', async () => {
    const h = harness();
    await h.start();
    await h.open();
    h.fake.respond('apps.open', () => ({ appBundleId: 'com.example.other' }));
    await navigatorFor(h)('https://example.com', { app: 'com.example.other' });
    const before = h.fake.calls.length;
    await h.handle.closeApp!(operation());
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().slice(before)).toEqual(['sessions.close']);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(h.handle.keyboard!.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('closes only the pinned process when another app is in front', async () => {
    const h = harness();
    const handle = await openHandle(h);
    h.fake.respond('apps.open', () => ({ appName: 'Other', appBundleId: 'com.example.other' }));
    await h.handle.openApp!({ app: 'Other' }, operation());
    await h.handle.closeApp!(operation());
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.closeApp!(operation());
    expect(h.fake.calls.filter(({ method }) => method === 'apps.close').map(({ args }) => args)).toEqual([
      { platform: 'ios', app: 'Settings' },
    ]);
  });

  it.each(['close', 'uninstall'])('waits for a pending launch before %s', async (action) => {
    const h = harness();
    await h.start();
    await h.open();
    const launch = deferred<object>();
    h.fake.respond('apps.open', () => launch.promise);
    h.fake.respond('apps.uninstall', () => ({ wasInstalled: true }));
    const controller = new AbortController();
    const opening = h.handle.openApp!(undefined, operation(controller.signal));
    await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
    if (action === 'close') {
      controller.abort({ name: 'EngineError', code: 'OPERATION_TIMEOUT' });
      await expect(opening).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    }
    const ending = action === 'close' ? h.handle.closeApp!(operation()) : appFor(h).uninstall();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.fake.methods()).not.toContain(`apps.${action}`);
    launch.resolve({ appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    if (action === 'uninstall') await opening;
    await ending;
    expect(h.fake.lastArgs(`apps.${action}`)).toMatchObject({ app: 'Settings' });
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(action === 'close' ? 1 : 0);
  });

  it('keeps a timed-out link launch ahead of close until the SDK answers', async () => {
    const h = harness();
    const handle = await openHandle(h);
    const link = deferred<object>();
    h.fake.respond('apps.open', () => link.promise);
    vi.useFakeTimers();
    const opening = handle.navigate!({ url: 'https://example.test/reset' }, operation(undefined, 100));
    const timedOut = expect(opening).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await vi.advanceTimersByTimeAsync(300);
    await timedOut;
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ url: 'https://example.test/reset' });
    const closing = handle.closeApp!(operation());
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fake.methods()).not.toContain('apps.close');
    link.resolve({ appName: 'Settings' });
    await closing;
    expect(h.fake.lastArgs('apps.close')).toMatchObject({ app: 'Settings' });
  });

  it('launches a reinstalled app with new launch arguments', async () => {
    const h = harness();
    const handle = await openHandle(h);
    h.fake.respond('apps.reinstall', () => ({ app: 'Settings', appPath: '/b/App.app', platform: 'ios', identifiers: {} }));
    await appFor(h).install('/project/b/App.app', { reinstall: true });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--onboarding'] }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'Settings', relaunch: true, launchArgs: ['--onboarding'] });
  });

  it('installs a build from a test, replacing by default and removing first on reinstall', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('apps.install', () => ({ app: './b/App.app', appPath: '/b/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.reinstall', (args) => ({ app: (args as { app: string }).app, appPath: '/b/App.app', platform: 'ios', identifiers: {} }));
    const app = appFor(h);
    const before = h.fake.calls.length;
    expect(await app.install('./b/App.app')).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(await app.install('/project/b/App.app', { reinstall: true })).toEqual({ app: 'Settings' });
    expect(await app.install('/project/b/App.app', { app: 'com.other', reinstall: true })).toEqual({ app: 'com.other' });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.install', { platform: 'ios', appPath: '/project/b/App.app' }],
      ['apps.reinstall', { platform: 'ios', app: 'Settings', appPath: '/project/b/App.app' }],
      ['apps.reinstall', { platform: 'ios', app: 'com.other', appPath: '/project/b/App.app' }],
    ]);

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).install('/project/b/App.app', { reinstall: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['devices.boot']);
  });

  it('refuses a build path with nothing at it as INVALID_ARGUMENT before any device command', async () => {
    const h = harness({ appPath: '../elsewhere/Missing.app' });
    await openHandle(h);
    const app = appFor(h);
    const before = h.fake.calls.length;
    for (const missing of ['../missing/App.app', '/missing/App.app']) {
      await expect(app.install(missing)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: `app.install(${JSON.stringify(missing)}): no build at /missing/App.app; the path resolves against the project root`,
      });
      await expect(app.install(missing, { reinstall: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(app.install('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.calls.slice(before)).toEqual([]);
  });

  it('uninstalls and looks up apps by id or listed name, the pinned app by default', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('apps.uninstall', (args) => ({ app: (args as { app: string }).app, wasInstalled: (args as { app: string }).app !== 'dev.gone' }));
    h.fake.respond('apps.list', () => ['Settings (com.apple.Preferences)', 'e2e Benchmark (dev.e2e.benchmark)', 'dev.bare.package']);
    const app = appFor(h);
    const before = h.fake.calls.length;
    expect(await app.isInstalled('dev.e2e.benchmark')).toBe(true);
    expect(await app.isInstalled('e2e Benchmark')).toBe(true);
    expect(await app.isInstalled('dev.bare.package')).toBe(true);
    expect(await app.isInstalled('dev.e2e')).toBe(false);
    expect(await app.isInstalled()).toBe(true);
    expect(await app.uninstall('dev.e2e.benchmark')).toBe(true);
    expect(await app.uninstall('dev.gone')).toBe(false);
    expect(await app.uninstall()).toBe(true);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ...Array.from({ length: 5 }, () => ['apps.list', { platform: 'ios', appsFilter: 'all' }]),
      ['apps.uninstall', { platform: 'ios', app: 'dev.e2e.benchmark' }],
      ['apps.uninstall', { platform: 'ios', app: 'dev.gone' }],
      ['apps.uninstall', { platform: 'ios', app: 'Settings' }],
    ]);
    expect(steps.get('app.uninstall')).toMatchObject({ name: 'app.uninstall' });
    expect(labelOf('app.isInstalled')).toBe('Settings');

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).uninstall()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(appFor(free).isInstalled()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['devices.boot']);
  });

  it('issues one settings or system command per method', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('command.appState', () => ({ platform: 'ios', appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
    h.fake.respond('command.lockScreen', (args) => ({
      action: 'lock-screen',
      state: (args as { action: string }).action === 'lock' ? 'locked' : 'unlocked',
      message: 'done',
    }));
    h.fake.respond('command.clipboard', (args) =>
      (args as { action: string }).action === 'read' ? { action: 'read', text: 'pasted' } : { action: 'write', textLength: 1 },
    );
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await device.setPermission('camera', 'grant');
    await device.setLocation({ latitude: 37.3349, longitude: -122.009 });
    await device.clearLocation();
    await device.setAppearance('dark');
    await device.setOrientation('landscape-left');
    await device.fold('half-open');
    await device.setBiometrics('faceid', 'match');
    await device.setBiometrics('fingerprint', 'nonmatch');
    await device.enrollBiometrics('touchid', true);
    await h.handle.openApp!({ app: 'Reminders', restart: true }, operation());
    await h.handle.closeApp!(operation());
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.openApp!(undefined, operation());
    expect(await device.foregroundApp()).toEqual({ name: 'Settings', bundleId: 'com.apple.Preferences' });
    await device.home();
    await h.handle.back!(operation());
    await device.shake();
    await device.lock();
    await device.unlock();
    expect(await device.isLocked()).toBe(false);
    await device.alert('accept');
    await h.handle.keyboard!.dismiss!(operation());
    expect(await device.clipboard()).toBe('pasted');
    await device.setClipboard('x');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'grant', platform: 'ios', app: 'Settings' }],
      ['settings.update', { platform: 'ios', setting: 'location', state: 'set', latitude: 37.3349, longitude: -122.009 }],
      ['settings.update', { platform: 'ios', setting: 'location', state: 'off' }],
      ['settings.update', { platform: 'ios', setting: 'appearance', state: 'dark' }],
      ['command.orientation', { platform: 'ios', orientation: 'landscape-left' }],
      ['command.fold', { platform: 'ios', pose: 'half-open' }],
      ['settings.update', { platform: 'ios', setting: 'faceid', state: 'match' }],
      ['settings.update', { platform: 'ios', setting: 'fingerprint', state: 'nonmatch' }],
      ['settings.update', { platform: 'ios', setting: 'touchid', state: 'enroll' }],
      ['apps.open', { snapshot: false, app: 'Reminders', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      // The close names the app the session observed, so agent-device terminates it before the session ends.
      ['apps.close', { platform: 'ios', app: 'Settings' }],
      ['apps.open', { snapshot: false, app: 'Settings', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['command.appState', {}],
      ['command.home', { platform: 'ios' }],
      ['command.back', { settle: true, settleQuietMs: 150 }],
      ['command.shake', { platform: 'ios' }],
      ['command.lockScreen', { platform: 'ios', action: 'lock' }],
      ['command.lockScreen', { platform: 'ios', action: 'unlock' }],
      ['command.lockScreen', { platform: 'ios', action: 'status' }],
      ['command.alert', { platform: 'ios', action: 'accept' }],
      ['command.keyboard', { action: 'dismiss' }],
      ['command.clipboard', { platform: 'ios', action: 'read' }],
      ['command.clipboard', { platform: 'ios', action: 'write', text: 'x' }],
    ]);
  });

  it('changes a permission on the pinned app by name and on the worker\'s device, with no open first, whatever the session is on', async () => {
    const h = harness({ device: 'iPhone 16e' });
    const { resources } = await h.prepare();
    await h.start({ resource: resources![0]! });
    await h.open();
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await device.setPermission('microphone', 'reset');
    await h.handle.openApp!({ app: 'com.other', restart: true }, operation());
    await h.handle.closeApp!(operation());
    await device.setPermission('camera', 'grant');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'microphone', state: 'reset', platform: 'ios', device: 'iPhone 16e', app: 'Settings' }],
      ['apps.open', { snapshot: false, app: 'com.other', platform: 'ios', device: 'iPhone 16e', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.close', { platform: 'ios', device: 'iPhone 16e', app: 'Settings' }],
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'grant', platform: 'ios', device: 'iPhone 16e', app: 'Settings' }],
    ]);
  });

  it('names the pinned device on device commands, so the ones after closeApp still reach it when other devices are booted, and leaves app commands to the session', async () => {
    const udid = '2BBF3F07-AF66-4F95-82AB-BF442506FC89';
    const h = harness({ device: udid });
    h.fake.respond('recording.record', () => ({ recording: 'started' }));
    h.fake.respond('command.appState', () => ({ platform: 'ios', appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
    await openHandle(h);
    const device = contextFor(h);
    // closeApp ends agent-device's session, so from here on only the selection says which device is meant.
    await h.handle.closeApp!(operation());
    await device.clearKeychain();
    await device.setAppearance('dark');
    await h.handle.artifacts!.startVideo!(operation());
    await h.handle.reset!(operation());
    await h.handle.openApp!(undefined, operation());
    // These read the app the session has open: with a selection, Android would answer for the launcher after a closeApp.
    await device.foregroundApp();
    await h.handle.observe!({}, operation());
    await h.worker.dispose(cleanup());
    const selection = { platform: 'ios', udid };
    expect(h.fake.calls.map((call) => [call.method, call.args])).toEqual([
      ['devices.boot', selection],
      ['apps.open', { snapshot: false, ...selection, app: 'Settings', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.close', { ...selection, app: 'Settings' }],
      ['settings.update', { ...selection, setting: 'reset-keychain', state: 'clear' }],
      ['settings.update', { ...selection, setting: 'appearance', state: 'dark' }],
      ['recording.record', expect.objectContaining({ ...selection, action: 'start' })],
      // A state clear leaves the app closed.
      ['settings.update', { ...selection, setting: 'clear-app-state', state: 'clear', app: 'Settings' }],
      ['apps.open', { snapshot: false, ...selection, app: 'Settings', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['command.appState', {}],
      ['capture.snapshot', { interactiveOnly: false }],
      ['sessions.close', undefined],
    ]);
  });

  it("leaves the app to agent-device's session when the target pins none", async () => {
    const h = harness({}, false);
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setPermission('camera', 'deny');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'deny', platform: 'ios' }],
    ]);
  });

  it('switches Android location services on before a fix, since clearLocation leaves them off, and reads the foreground package', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.android.settings' });
    await openHandle(h);
    h.fake.respond('command.appState', () => ({ platform: 'android', package: 'com.android.settings', activity: '.Main' }));
    expect(await contextFor(h).foregroundApp()).toEqual({ name: 'com.android.settings', bundleId: 'com.android.settings' });
    const before = h.fake.calls.length;
    const device = contextFor(h);
    await device.setLocation({ latitude: 52.2297, longitude: 21.0122 });
    await device.clearLocation();
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'location', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'location', state: 'set', latitude: 52.2297, longitude: 21.0122 }],
      ['settings.update', { platform: 'android', setting: 'location', state: 'off' }],
    ]);
  });

  it('refuses coordinates out of range or not finite as INVALID_ARGUMENT before any device command', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.android.settings' });
    await openHandle(h);
    const device = contextFor(h);
    const before = h.fake.calls.length;
    const refused: [unknown, string][] = [
      [{ latitude: 152.5, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got 152.5'],
      [{ latitude: -90.5, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got -90.5'],
      [{ latitude: Number.NaN, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got NaN'],
      [{ latitude: 52.23, longitude: 181 }, 'longitude must be a finite number from -180 to 180, got 181'],
      [{ latitude: 52.23, longitude: Number.POSITIVE_INFINITY }, 'longitude must be a finite number from -180 to 180, got Infinity'],
      [{ latitude: '52.23', longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got "52.23"'],
      [{ latitude: {}, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got type object'],
      [{ latitude: 52.23 }, 'longitude must be a finite number from -180 to 180, got undefined'],
      [undefined, 'latitude must be a finite number from -90 to 90, got undefined'],
    ];
    for (const [coordinates, message] of refused) {
      await expect(device.setLocation(coordinates as { latitude: number; longitude: number })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: `context.setLocation: ${message}`,
      });
    }
    expect(h.fake.calls.slice(before)).toEqual([]);
    // The edges themselves are valid.
    await device.setLocation({ latitude: -90, longitude: 180 });
    expect(h.fake.lastArgs('settings.update')).toEqual({ platform: 'android', setting: 'location', state: 'set', latitude: -90, longitude: 180 });
  });

  it.each(['myapp://reset?token=SECRET#HASH', '/reset?token=SECRET#HASH', '/reset#HASH', 'myapp://user:secret@example/test', '/user:secret@example/test'])('redacts the label and driver failure for %s', async (link) => {
    const h = harness({ linkBase: 'myapp://' });
    await openHandle(h);
    expect(navigationLabel(link, 'myapp://')).toBe(link.includes('example') ? 'myapp://example/test' : 'myapp://reset');
    h.fake.respond('apps.open', () => { throw new Error(`ECONNREFUSED ${link}`); });
    const error = await navigatorFor(h)(link).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(String(error)).toContain('ECONNREFUSED');
    expect(String(error)).not.toMatch(/secret|HASH|app\.url|app\.command/i);
    expect(error).not.toHaveProperty('cause');
  });

  it('screen.navigate opens a link into the pinned app or a named one, and the location follows the app it landed in', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Benchmark', appBundleId: 'dev.e2e.benchmark', identifiers: {} }));
    h.fake.respond('capture.snapshot', () => ({ nodes: SETTINGS_NODES }));
    const before = h.fake.calls.length;
    const navigate = navigatorFor(h);
    await navigate('e2e-benchmark://orders/42?token=abc');
    await navigate('https://example.com/verify', { app: 'com.apple.mobilesafari' });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/42?token=abc' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.apple.mobilesafari', url: 'https://example.com/verify' }],
    ]);
    expect((await h.handle.observe!({}, operation())).location).toBe('dev.e2e.benchmark / General');
  });

  it('navigate joins a path on app.linkBase and opens the link in the pinned app, through the surface link open', async () => {
    const h = harness({ linkBase: 'e2e-benchmark://' });
    await openHandle(h);
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Benchmark', appBundleId: 'dev.e2e.benchmark', identifiers: {} }));
    const before = h.fake.calls.length;
    await h.handle.navigate!({ url: '/orders/42' }, operation());
    await h.handle.navigate!({ url: ' e2e-benchmark://orders/7 ' }, operation());
    await h.handle.navigate!({ url: 'https://example.com/verify' }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/42' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/7' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'https://example.com/verify' }],
    ]);
    for (const denied of ['javascript:alert(1)', 'tel:+15555550100', 'otherapp://pay']) {
      await expect(h.handle.navigate!({ url: denied }, operation()), denied).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    expect(h.fake.calls.length).toBe(before + 3);
  });

  it('navigate without app.linkBase opens a web link alone, and a path is APP_URL_REQUIRED', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(h.handle.navigate!({ url: '/orders/42' }, operation())).rejects.toMatchObject({ code: 'APP_URL_REQUIRED', message: expect.stringContaining('app.linkBase') });
    await expect(h.handle.navigate!({ url: 'e2e-benchmark://orders/42' }, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(h.fake.calls.length).toBe(before);
    await h.handle.navigate!({ url: 'https://example.com/verify' }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, platform: 'ios', app: 'Settings', url: 'https://example.com/verify' });
  });

  it('lets Android route a link without an app, and needs one on iOS, where an unbound open leaves no session', async () => {
    const android = harness({ platform: 'android' }, false);
    await openHandle(android);
    android.fake.respond('capture.snapshot', () => ({ nodes: SETTINGS_NODES }));
    android.fake.respond('apps.open', () => ({ session: 's', appName: 'myapp://orders/42', identifiers: {} }));
    await navigatorFor(android)('myapp://orders/42');
    expect(android.fake.lastArgs('apps.open')).toEqual({ snapshot: false, platform: 'android', app: 'myapp://orders/42' });
    expect((await android.handle.observe!({}, operation())).location).toBe('General');
    android.fake.respond('apps.open', () => ({ session: 's', appName: 'https://example.com', appBundleId: 'com.android.chrome', identifiers: {} }));
    await navigatorFor(android)('https://example.com');
    expect((await android.handle.observe!({}, operation())).location).toBe('com.android.chrome / General');

    const ios = harness({}, false);
    await openHandle(ios);
    for (const url of ['https://example.com/verify', 'myapp://orders/42']) {
      await expect(navigatorFor(ios)(url)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(ios.fake.methods()).toEqual(['devices.boot']);
  });

  it('refuses forbidden schemes and malformed links to screen.navigate, and any link to openApp, before any device command; openApp still opens an app by id', async () => {
    const h = harness();
    await openHandle(h);
    const navigate = navigatorFor(h);
    const before = h.fake.calls.length;
    for (const denied of ['file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)', 'view-source:file:///etc/passwd', 'intent://scan#Intent;end', 'content://media/1']) {
      await expect(navigate(denied)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      await expect(h.handle.openApp!({ app: denied }, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    await expect(navigate('https://')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const path of ['orders/42', '']) {
      await expect(navigate(path)).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    }
    for (const link of ['https://example.com/verify', 'myapp://orders/42']) {
      await expect(h.handle.openApp!({ app: link, restart: true }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(h.fake.calls.length).toBe(before);
    await h.handle.openApp!({ app: 'com.apple.mobilesafari' }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, app: 'com.apple.mobilesafari', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
    ]);
  });

  it.each([
    { platform: 'ios' as const, device: '73329AAC-8EB6-4AAD-B33C-8A8E911CD2A6', selection: { platform: 'ios', udid: '73329AAC-8EB6-4AAD-B33C-8A8E911CD2A6' } },
    { platform: 'android' as const, device: 'emulator-5554', selection: { platform: 'android', serial: 'emulator-5554' } },
    { platform: 'ios' as const, device: 'iPhone 17 Pro', selection: { platform: 'ios', device: 'iPhone 17 Pro' } },
    { platform: 'ios' as const, device: undefined, selection: { platform: 'ios' } },
  ])('keeps device commands on the selected $platform device after closeApp ends the previous session', async ({ platform, device, selection }) => {
    const h = harness({ platform, device, bundleId: 'com.example.app' });
    await openHandle(h);
    h.fake.respond('command.appState', () => ({ platform, appName: 'Example', appBundleId: 'com.example.app' }));
    await contextFor(h).home();
    expect(h.fake.lastArgs('command.home')).toEqual(selection);
    // foregroundApp reads the open session, so it carries no selection.
    await contextFor(h).foregroundApp();
    expect(h.fake.lastArgs('command.appState')).toEqual({});
    await h.surface.closeApp(operation().signal);
    await h.handle.dispose(cleanup());
    await h.open({ signal: operation().signal });
    const selected = contextFor(h);
    h.fake.respond('command.clipboard', (args) =>
      (args as { action: string }).action === 'read' ? { action: 'read', text: 'pasted' } : { action: 'write', textLength: 1 },
    );
    const commands = [
      () => selected.setLocation({ latitude: 37.3349, longitude: -122.009 }),
      () => selected.clearLocation(),
      () => selected.setAppearance('dark'),
      () => selected.setOrientation('landscape-left'),
      () => selected.fold('half-open'),
      () => selected.setBiometrics(platform === 'ios' ? 'faceid' : 'fingerprint', 'match'),
      () => selected.alert('accept'),
      () => selected.clipboard(),
      () => selected.setClipboard('x'),
      () => selected.setPermission('camera', 'grant'),
      // A remote reaches the launcher, so a test presses it with no app open.
      () => selected.pressRemote('home'),
      () => remoteTool(h, 'home'),
      () => selected.pressButton('volume-up'),
      // iOS refuses going offline before any command, so the radios are Android's.
      ...(platform === 'ios' ? [
        () => selected.enrollBiometrics('touchid', true),
        () => selected.clearKeychain(),
      ] : [
        () => selected.setNetwork('offline'),
        () => selected.setAirplaneMode(true),
      ]),
    ];
    for (const command of commands) {
      // With no session open, the close itself picks the device from the selection.
      await h.surface.closeApp(operation().signal);
      expect(h.fake.lastArgs('apps.close')).toMatchObject(selection);
      const before = h.fake.calls.length;
      await command();
      expect(h.fake.calls.length).toBeGreaterThan(before);
      for (const call of h.fake.calls.slice(before)) expect(call.args).toMatchObject(selection);
    }
    await h.surface.closeApp(operation().signal);
    await h.handle.reset!(operation());
    expect(h.fake.lastArgs('settings.update')).toEqual({
      ...selection,
      setting: 'clear-app-state',
      state: 'clear',
      app: 'com.example.app',
    });
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, ...selection, app: 'com.example.app', relaunch: true });
  });

  it('presets the configured permissions and passes the launch arguments on every fresh launch of the pinned app, and on no other open', async () => {
    const h = harness({ bundleId: 'com.example.app', launchArguments: ['-e2e', 'YES'], permissions: { camera: 'grant', location: 'deny' } });
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
    await h.start();
    await h.open();
    const before = h.fake.calls.length;
    await h.handle.openApp!({ restart: true }, operation());
    await h.handle.openApp!({ restart: true }, operation());
    await h.handle.reset!(operation());
    await h.handle.openApp!({ app: 'com.example.app' }, operation());
    await h.handle.openApp!({ app: 'com.example.app' }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true }, operation());
    await h.handle.closeApp!(operation());
    await h.handle.openApp!({ restart: true }, operation());
    const open = (extra: Record<string, unknown>): [string, unknown][] => [
      ['apps.open', { snapshot: false, platform: 'ios', ...extra }],
      ['capture.snapshot', { interactiveOnly: true }],
    ];
    const permission = (name: string, state: string): [string, unknown] => [
      'settings.update',
      { setting: 'permission', permission: name, state, platform: 'ios', app: 'com.example.app' },
    ];
    const fresh = open({ app: 'com.example.app', relaunch: true, launchArgs: ['-e2e', 'YES'] });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      // The permissions name the app, so they go in before the first launch with no open to bind the session.
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      // A state clear leaves the app closed: the next fresh launch puts the permissions back.
      ['settings.update', { platform: 'ios', setting: 'clear-app-state', state: 'clear', app: 'com.example.app' }],
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      // A foreground-only open, and another app, take none of the engine's options.
      ...open({ app: 'com.example.app' }),
      ...open({ app: 'com.other', relaunch: true }),
      ['apps.close', { platform: 'ios', app: 'com.example.app' }],
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
    ]);
  });

  it('grants every permission before each fresh launch with \'all\', in one agent-device all on either platform, and for one openApp', async () => {
    for (const platform of ['ios', 'android'] as const) {
      const h = harness({ platform, bundleId: 'com.example.app', permissions: 'all' });
      h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
      await h.start();
      await h.open();
      const before = h.fake.calls.length;
      await h.handle.openApp!({ restart: true }, operation());
      await h.handle.reset!(operation());
      await h.handle.openApp!({ app: 'com.other', restart: true, permissions: 'all' }, operation());
      // agent-device expands `all` itself: the app's declared permissions on Android, each privacy service on iOS.
      const all = (app: string): [string, unknown][] => [['settings.update', { setting: 'permission', permission: 'all', state: 'grant', platform, app }]];
      const fresh: [string, unknown][] = [
        ['apps.open', { snapshot: false, platform, app: 'com.example.app', relaunch: true }],
        ['capture.snapshot', { interactiveOnly: true }],
      ];
      expect(h.fake.calls.slice(before).map((call) => [call.method, call.args]), platform).toEqual([
        ...all('com.example.app'),
        ...fresh,
        ['settings.update', { platform, setting: 'clear-app-state', state: 'clear', app: 'com.example.app' }],
        ...all('com.other'),
        ['apps.open', { snapshot: false, platform, app: 'com.other', relaunch: true }],
        ['capture.snapshot', { interactiveOnly: true }],
      ]);
    }
  });

  it('passes configured Android launch arguments as extras when restarting the pinned app', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { e2e: true } });
    await openHandle(h);
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({
      snapshot: false,
      platform: 'android',
      app: ANDROID_APP_PACKAGE,
      relaunch: true,
      launchArgs: ['--ez', 'e2e', 'true'],
    });
  });

  it('launches any app with its own arguments, a list or an object spelled for the platform, and permissions set on that app by name', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: ['--reset-onboarding'], permissions: { photos: 'reset' } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: { AppleLocale: 'fr_FR', resetOnboarding: true } }, operation());
    // No arguments and an empty map send nothing.
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: [], permissions: { photos: 'reset' } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, permissions: {} }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'photos', state: 'reset', platform: 'ios', app: 'com.other' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true, launchArgs: ['--reset-onboarding'] }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true, launchArgs: ['-AppleLocale', 'fr_FR', '-resetOnboarding', 'YES'] }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['settings.update', { setting: 'permission', permission: 'photos', state: 'reset', platform: 'ios', app: 'com.other' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
    ]);
  });

  it('refuses an iOS launch argument in Android openApp before any device command', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE });
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: { AppleLocale: 'fr_FR' } }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('app.open({ launchArguments }).AppleLocale is an iOS launch argument'),
    });
    expect(h.fake.calls.length).toBe(before);
  });

  it('refuses an openApp permission name it does not know before any device command', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(h.handle.openApp!({ app: 'com.other', restart: true, permissions: { notification: 'grant' } }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('app.open({ permissions }) has unknown key "notification"'),
    });
    expect(h.fake.calls.length).toBe(before);
  });

  it('refuses a setPermission name or state it does not know before any device command, and still sends a valid one', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await expect(device.setPermission('camra' as never, 'grant')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission has unknown key "camra"; did you mean "camera"?',
    });
    await expect(device.setPermission('camera', 'allow' as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission.camera must be one of grant, deny, reset, got "allow"',
    });
    await expect(device.setPermission('camera', undefined as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission.camera must be one of grant, deny, reset, got undefined',
    });
    await expect(device.setPermission(42 as never, 'grant')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringMatching(/^context\.setPermission permission must be one of camera, .*, got type number$/),
    });
    expect(h.fake.calls.length).toBe(before);
    await device.setPermission('camera', 'deny');
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['settings.update']);
  });

  it('switches Wi-Fi and airplane mode on Android; on iOS, where simctl only repaints the status bar, refuses going offline and restores with no device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    const device = contextFor(ios);
    await expect(device.setNetwork('offline')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('status bar') });
    await expect(device.setAirplaneMode(true)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('status bar') });
    // The restore a cleanup hook shared with Android runs: nothing went offline, so there is nothing to send.
    await device.setNetwork('online');
    await device.setAirplaneMode(false);
    expect(ios.fake.calls.length).toBe(before);

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    const radios = contextFor(android);
    await radios.setNetwork('offline');
    await radios.setNetwork('online');
    await radios.setAirplaneMode(true);
    await radios.setAirplaneMode(false);
    expect(android.fake.calls.slice(count).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'wifi', state: 'off' }],
      ['settings.update', { platform: 'android', setting: 'wifi', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'airplane', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'airplane', state: 'off' }],
    ]);
  });

  it('resets the simulator keychain on iOS and refuses on Android before any device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    await contextFor(ios).clearKeychain();
    expect(ios.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'reset-keychain', state: 'clear' }],
    ]);

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    await expect(contextFor(android).clearKeychain()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(android.fake.calls.length).toBe(count);
  });

  it('shakes the selected simulator or emulator, and maps agent-device\'s refusal of a physical device to UNSUPPORTED_CAPABILITY with its hint', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    await expect(contextFor(android).shake()).resolves.toBeUndefined();
    expect(android.fake.lastArgs('command.shake')).toEqual({ platform: 'android', serial: 'emulator-5554' });

    const phone = harness({ platform: 'android', device: 'R58M123ABC', bundleId: 'com.example.app' });
    await openHandle(phone);
    // agent-device 0.21.42's own refusal: the message names no reason, the details do.
    const hint = 'shake overrides the accelerometer through the Android emulator console; a physical device has no console, so shake it by hand.';
    phone.fake.respond('command.shake', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'Runtime operation shake is unavailable', { reason: 'unsupported-device-kind', hint });
    });
    await expect(contextFor(phone).shake()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(hint),
    });
  });

  it('locks and unlocks the selected device through agent-device\'s one lock-screen command', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    android.fake.respond('command.lockScreen', (args) => ({
      action: 'lock-screen',
      state: (args as { action: string }).action === 'lock' ? 'locked' : 'unlocked',
      message: 'done',
    }));
    const before = android.fake.calls.length;
    await expect(contextFor(android).lock()).resolves.toBeUndefined();
    await expect(contextFor(android).unlock()).resolves.toBeUndefined();
    expect(android.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'lock' }],
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'unlock' }],
    ]);
  });

  it('maps agent-device\'s lock-screen refusals to UNSUPPORTED_CAPABILITY with a message that names the cause and the way out', async () => {
    // agent-device 0.21.43's own refusals, as its daemon and the iOS runner raise them.
    const refusals = [
      {
        platform: 'ios' as const,
        method: 'lock' as const,
        error: new AppError('UNSUPPORTED_OPERATION', 'Runtime operation lock-screen is unavailable', {
          reason: 'unsupported-device-kind',
          hint: 'lock-screen is supported on iPhone and iPad simulators only.',
        }),
        cause: 'lock-screen is supported on iPhone and iPad simulators only.',
      },
      {
        platform: 'android' as const,
        method: 'lock' as const,
        error: new AppError('UNSUPPORTED_OPERATION', 'The screen lock of Pixel 9 is set to None, so there is no lock screen to show', {
          reason: 'lock-screen-disabled',
          dispatched: 'no',
          hint: 'Set a screen lock other than None in Settings > Security > Screen lock (Swipe needs no credential), then retry.',
        }),
        cause: 'set to None',
      },
      {
        platform: 'android' as const,
        method: 'unlock' as const,
        error: new AppError('UNSUPPORTED_OPERATION', 'The screen lock of Pixel 9 asks for a credential (pin), which lock-screen unlock does not enter', {
          reason: 'lock-screen-secure',
          credentialType: 'pin',
          dispatched: 'no',
          hint: 'unlock never enters a credential. Unlock the device by hand, or remove its screen lock in Settings > Security, then retry.',
        }),
        cause: 'asks for a credential (pin)',
      },
      {
        platform: 'ios' as const,
        method: 'unlock' as const,
        error: new AppError('UNSUPPORTED_OPERATION', 'The simulator asks for a passcode, which lock-screen unlock does not enter', {
          runnerErrorCode: 'LOCK_SCREEN_SECURE',
          reason: 'lock-screen-secure',
          dispatched: 'unknown',
          hint: 'Enter the passcode by hand, or turn it off in Settings > Face ID & Passcode, then retry.',
        }),
        cause: 'asks for a passcode',
      },
    ];
    for (const refusal of refusals) {
      const h = harness(refusal.platform === 'android' ? { platform: 'android', bundleId: 'com.example.app' } : {});
      await openHandle(h);
      h.fake.respond('command.lockScreen', () => {
        throw refusal.error;
      });
      const failure = contextFor(h)[refusal.method]();
      await expect(failure).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(refusal.cause) });
      await expect(failure).rejects.toMatchObject({ message: expect.stringContaining(`Hint: ${String(refusal.error.details?.hint)}`) });
    }
  });

  it('reports a lock state the device never confirmed as ENGINE_FAILURE, with agent-device\'s message', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(h);
    h.fake.respond('command.lockScreen', () => {
      throw new AppError('COMMAND_FAILED', 'Pixel 9 still reports the keyguard hidden', { reason: 'lock-screen-unverified', dispatched: 'unknown' });
    });
    await expect(contextFor(h).lock()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('still reports the keyguard hidden') });
  });

  it('reads the lock state through lock-screen status on Android and iOS', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    let state: 'locked' | 'unlocked' = 'unlocked';
    android.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state, message: `Screen is ${state}` }));
    const before = android.fake.calls.length;
    await expect(contextFor(android).isLocked()).resolves.toBe(false);
    state = 'locked';
    await expect(contextFor(android).isLocked()).resolves.toBe(true);
    expect(android.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'status' }],
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'status' }],
    ]);

    const ios = harness({ device: 'iPhone 16e' });
    await openHandle(ios);
    ios.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'locked', message: 'Screen is locked' }));
    const iosBefore = ios.fake.calls.length;
    await expect(contextFor(ios).isLocked()).resolves.toBe(true);
    expect(ios.fake.calls.slice(iosBefore).map((call) => [call.method, call.args])).toEqual([
      ['command.lockScreen', { platform: 'ios', device: 'iPhone 16e', action: 'status' }],
    ]);
  });

  it('maps unsupported devices and pre-0.21.47 daemons on isLocked() to UNSUPPORTED_CAPABILITY, and keeps missing sessions as INVALID_STATE', async () => {
    const unsupportedCases = [
      new AppError('UNSUPPORTED_OPERATION', 'Runtime operation lock-screen status is unavailable', {
        reason: 'unsupported-device-kind',
        hint: 'lock-screen is supported on iPhone and iPad simulators only.',
      }),
      // A provider daemon pinned to agent-device 0.21.43-0.21.46 accepts only lock and unlock.
      new AppError('INVALID_ARGS', 'lock-screen requires exactly one action: lock, unlock.'),
      // A provider daemon pinned to agent-device <=0.21.42 has no lock-screen runtime at all.
      new AppError('COMMAND_FAILED', 'lock-screen has no runtime execution on the generic route', {
        reason: 'generic-route-runtime-missing',
      }),
    ];
    for (const error of unsupportedCases) {
      const h = harness();
      await openHandle(h);
      h.fake.respond('command.lockScreen', () => {
        throw error;
      });
      await expect(contextFor(h).isLocked()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringContaining(error.message),
      });
    }

    const sessionCases = [
      new AppError('SESSION_NOT_FOUND', 'No active session "e2e-ios-0". Run open with --session e2e-ios-0 first.'),
      new AppError('INVALID_ARGS', 'lock-screen requires an active session or an explicit device selector.', {
        reason: 'session_or_device_selector_required',
        dispatched: 'no',
      }),
    ];
    for (const error of sessionCases) {
      const h = harness();
      await openHandle(h);
      h.fake.respond('command.lockScreen', () => {
        throw error;
      });
      await expect(contextFor(h).isLocked()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    }
  });

  it('keeps other INVALID_ARGS refusals on isLocked() as ENGINE_FAILURE with their hint, such as a session selector conflict', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('command.lockScreen', () => {
      throw new AppError('INVALID_ARGS', 'Session "e2e-ios-0" is already bound to iPhone 16e, but this request selected device=iPhone 17 Pro.', {
        session: 'e2e-ios-0',
        conflicts: ['device=iPhone 17 Pro'],
        hint: 'To use the selected device, open it with a different --session name.',
      });
    });
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/already bound to iPhone 16e.*Hint: To use the selected device, open it with a different --session name\./),
    });
  });

  it('reports unreadable or unexpected lock-screen status responses as ENGINE_FAILURE', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(h);

    h.fake.respond('command.lockScreen', () => {
      throw new AppError('COMMAND_FAILED', 'Unable to read the keyguard state of Pixel 9', {
        reason: 'lock-screen-state-unreadable',
        dispatched: 'no',
      });
    });
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Unable to read the keyguard state'),
    });

    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen' }));
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported no lock state'),
    });

    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'unknown' }));
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('unexpected lock state "unknown"'),
    });
  });

  it('measures toBeInViewport against the unfolded screen after fold', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    // A real device's screenshot reports no logical size, so the tree's size stands once it changes.
    h.fake.respond('capture.screenshot', () => ({ width: 1236, height: 2745 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 412, height: 915 } }));
    await openHandle(h);
    await h.handle.observe!({}, operation());
    await contextFor(h).fold('open');
    const inner = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Inner pane', rect: { x: 600, y: 100, width: 120, height: 40 } };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, inner], viewport: { width: 841, height: 701 } }));
    const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Inner pane', exact: true } } }, operation());
    expect(await h.handle.measureViewportIntersection!(node!.ref, operation())).toEqual({ intersects: true });
  });

  it('folds an iOS simulator or an Android emulator through the one device command, and maps a hingeless device to UNSUPPORTED_CAPABILITY', async () => {
    const ios = harness();
    await openHandle(ios);
    ios.fake.respond('command.fold', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'fold requires a foldable iOS simulator such as iPhone Duo');
    });
    await expect(contextFor(ios).fold('open')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(labelOf('context.fold', 'half-open')).toBe('half-open');

    // agent-device 0.21.25 poses a foldable Android emulator through the emulator console, so
    // Android sends the same command instead of being refused before it.
    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    await contextFor(android).fold('half-open');
    expect(android.fake.calls.slice(count).map((call) => [call.method, call.args])).toEqual([
      ['command.fold', { platform: 'android', pose: 'half-open' }],
    ]);
  });

  it('fails an open, a clear-state, and a permission change of an app the device does not have as a setup error in e2e words', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const hint = 'Run apps --all for the exact bundle id or package name, or install the app, then retry with that id in --app.';
    const missing = () => {
      throw new AppError('APP_NOT_INSTALLED', 'No app found matching "Settings"', { hint });
    };
    const notInstalled = (verb: string) =>
      expect.objectContaining({
        code: 'TEST_SETUP_FAILED',
        message: expect.stringMatching(new RegExp(`^${verb} Settings failed: Settings is not installed on the device `)),
      });
    h.fake.respond('apps.open', missing);
    const restart = await h.handle.openApp!({ restart: true }, operation()).then(() => undefined, (error: unknown) => error as Error);
    expect(restart).toEqual(notInstalled('open'));
    expect(restart?.message).toContain('app.install(path)');
    expect(restart?.message).toContain("set the engine's app.appPath and call app.install()");
    expect(restart?.message).not.toContain(hint);
    await expect(h.handle.openApp!({ app: 'Settings', restart: true }, operation())).rejects.toEqual(notInstalled('open'));
    await expect(navigatorFor(h)('https://example.com/verify', { app: 'Other' })).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('Other is not installed') });
    h.fake.respond('settings.update', missing);
    await expect(device.setPermission('camera', 'grant')).rejects.toEqual(notInstalled('permission camera grant for'));
    await expect(h.handle.reset!(operation())).rejects.toEqual(notInstalled('clear app state of'));
    // Any other launch failure is still the device's.
    h.fake.respond('apps.open', () => {
      throw new AppError('COMMAND_FAILED', 'Simulator device failed to launch com.example.missing.', {
        hint: 'The app bundle is not installed on this simulator. Run install before open.',
      });
    });
    await expect(h.handle.openApp!({ app: 'com.example.missing' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Run install before open.'),
    });
  });

  it('labels app.uninstall and screen.navigate steps without the link query and setClipboard by length, so a token never enters the report', async () => {
    const h = harness();
    await openHandle(h);
    contextFor(h);
    appFor(h);
    expect(labelOf('app.uninstall', 'https://user:pw@app.example.com/magic?token=s3cret#frag')).toBe('<link>');
    expect(labelOf('app.uninstall', 'com.apple.Preferences')).toBe('com.apple.Preferences');
    expect(navigationLabel('myapp://orders/42?ref=mail')).toBe('myapp://orders/42');
    expect(navigationLabel('https://user:pw@app.example.com/magic?token=s3cret#frag')).toBe('https://app.example.com/magic');
    expect(navigationLabel('/verify?token=s3cret#frag', 'myapp://')).toBe('myapp://verify');
    expect(navigationLabel('/example-credential@orders/42', 'myapp://')).toBe('myapp://orders/42');
    // Clipboard text is often a code or token the test copied, never a configured secret the ledger would redact.
    expect(labelOf('context.setClipboard', '482913')).toBe('6 chars');
  });
});
