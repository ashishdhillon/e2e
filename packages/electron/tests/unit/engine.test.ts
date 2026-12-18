import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineAppDeclaration, EngineSessionHandle, EngineValidateOptions, EngineRuntime, Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, onTestFinished } from 'vitest';
import { electron } from '../../src/engine.ts';
import type { ElectronApp, ElectronExtension } from '../../src/fixtures.ts';
import { checkCwd, checkLaunchArguments, checkLaunchOptions, ownedArgument, resolveOptions } from '../../src/options.ts';
import { testSteps } from './helpers/steps.ts';

describe('electron()', () => {
  const signal = new AbortController().signal;

  /** A runtime over the running Node binary, disposed with the test. */
  async function startRuntime(): Promise<EngineRuntime<ElectronExtension>> {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-runtime-'));
    const runtime = await electron({ executablePath: process.execPath }).start!({ app: { declared: {} }, projectRoot: root, headed: false, signal, onEvent: () => undefined });
    onTestFinished(async () => {
      await runtime.dispose({ signal });
      rmSync(root, { recursive: true, force: true });
    });
    return runtime;
  }

  /** The user-data directory a handle's app runs on, read through what it adds to `context`. */
  function dataDirectory(handle: EngineSessionHandle<ElectronExtension>): string {
    return (handle.extend!(testSteps(1_000), {} as Screen).app as ElectronApp).userDataDir;
  }

  it('checks the executable without reserving resources or limiting concurrency', async () => {
    const engine = electron({ executablePath: process.execPath });
    await expect(engine.provision?.({
      runId: 'run', targetName: 'electron', app: { declared: {} },
      projectRoot: process.cwd(), headed: false, demand: 4, signal, onEvent: () => undefined,
    })).resolves.toEqual({});
  });

  it('rejects unsupported launch options before opening a handle', async () => {
    const runtime = await startRuntime();
    await expect(runtime.launch({ signal, overrides: { locale: 'fr' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('opens a plain handle with the operations of a Chromium window driven over the DevTools protocol', async () => {
    const handle = await (await startRuntime()).launch({ signal });
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
    // No `navigate`: the app loads its own pages, so openApp launches the process. No `resize` or `storage` either.
    expect(Object.keys(handle).toSorted()).toEqual([
      'actions',
      'artifacts',
      'back',
      'closeApp',
      'dispose',
      'domClasses',
      'errors',
      'extend',
      'flush',
      'info',
      'keyboard',
      'locate',
      'logs',
      'measureViewportIntersection',
      'observe',
      'openApp',
      'perform',
      'performAt',
      'pointerActions',
      'reset',
      'screens',
    ]);
    expect(handle.actions?.kinds).toContain('setInputFiles');
    expect(handle.actions?.kinds).toContain('setInputFilePayloads');
    expect(handle.actions?.modifiers).toBe(true);
    expect(handle.pointerActions?.kinds).toContain('swipeTo');
    expect(handle.artifacts?.startVideo).toBeTypeOf('function');
    expect(handle.artifacts?.stopVideo).toBeTypeOf('function');
    // Its windows are screens a call can name; only the app opens one.
    expect(Object.keys(handle.screens!).toSorted()).toEqual(['close', 'focus', 'list', 'title', 'url']);
    expect(Object.keys(handle.keyboard!).toSorted()).toEqual(['press', 'type']);
    // The windows' console and uncaught errors reach `app.logs`, `app.errors`, and each window screen's.
    expect(handle.logs).toBe(true);
    expect(handle.errors).toBe(true);
    expect(await handle.info!({ signal, timeoutMs: 1_000, origin: 'test' })).toEqual({});
  });

  it('needs app.appPath unless a packaged app names its own, and names the app by it', () => {
    expect(() => electron().validate?.({}, {})).toThrow(/needs app\.appPath/);
    expect(electron().validate?.({ appPath: './app/' }, {})).toEqual({ appIdentity: 'app/' });
    expect(electron().validate?.({ appPath: `apps${path.sep}desktop${path.sep}.${path.sep}main.js` }, {})).toEqual({ appIdentity: 'apps/desktop/main.js' });
    // A packaged app's executable path is where this machine installed it, not the app.
    expect(electron({ executablePath: '/Applications/My App.app/Contents/MacOS/My App' }).validate?.({}, {})).toEqual({});
    // The core fields it has a use for pass.
    expect(electron().validate?.({ appPath: '.', identity: 'desktop', environment: 'staging', launchArguments: ['--lang=de'] }, {})).toEqual({ appIdentity: '.' });
  });

  it('refuses app fields an Electron app has no use for, and a file for its URL', () => {
    const refused = (app: EngineAppDeclaration, message: RegExp, options: EngineValidateOptions = {}): void =>
      expect(() => electron().validate?.(app, options)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) }));
    refused({ appPath: '.', url: 'http://localhost:3000' }, /loads its own pages/);
    refused({ appPath: '.', url: 'file:///tmp/index.html' }, /loads its own pages/, { fileApp: true });
    refused({ appPath: '.', basicAuth: { username: 'a', password: 'b' } }, /app\.basicAuth/);
    refused({ appPath: '.', linkBase: 'myapp://' }, /app\.linkBase/);
    refused({ bundleId: 'com.example.app' }, /app\.bundleId/);
    refused({ appPath: '.', permissions: { camera: 'granted' } }, /app\.permissions/);
    refused({ appPath: '.', launchArguments: { lang: 'de' } }, /list of strings/);
    refused({ appPath: '.', launchArguments: '--lang=de' }, /app\.launchArguments must be/);
    refused({ appPath: '.', launchArguments: ['--lang=\u0000'] }, /NUL character/);
    refused({ appPath: '' }, /app\.appPath must be a path/);
    refused({ appPath: 3 }, /app\.appPath must be a path/);
  });

  it('refuses an app key it does not know, naming the nearest one', () => {
    expect(() => electron().validate?.({ appPth: '.' }, {})).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/app has unknown key "appPth".*appPath/) }));
    expect(() => electron().validate?.({ appPath: '.', deviceName: 'iPhone' }, {})).toThrow(/app has unknown key "deviceName"/);
  });

  it('opens handles that each launch an app of their own, on a user-data directory of their own', async () => {
    const runtime = await startRuntime();
    const first = await runtime.launch({ signal });
    const second = await runtime.launch({ signal });
    const [one, two] = [dataDirectory(first), dataDirectory(second)];
    expect(one).not.toBe(two);
    expect(existsSync(one) && existsSync(two)).toBe(true);
    await first.dispose({ signal });
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(true);
    // The runtime closes what it opened and the test did not.
    await runtime.dispose({ signal });
    expect(existsSync(two)).toBe(false);
  });

  it('refuses an open once its dispose began, so no app outlives the runtime', async () => {
    const runtime = await startRuntime();
    const first = await runtime.launch({ signal });
    const directory = dataDirectory(first);
    const disposing = runtime.dispose({ signal });
    await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
    expect(existsSync(directory)).toBe(false);
  });

  it('adds the app members to app, dialogs and downloads to context, its versions to metadata without fixture aliases', async () => {
    const runtime = await startRuntime();
    const handle = await runtime.launch({ signal });
    const extension = handle.extend!(testSteps(1_000), {} as Screen);
    expect(Object.keys(extension.app ?? {}).toSorted()).toEqual(['evaluate', 'menu', 'userDataDir']);
    expect(Object.keys(extension.context ?? {}).toSorted()).toEqual(['onDialog', 'waitForDownload']);
    expect(typeof handle.openApp).toBe('function');
    // Before the app first launched, only an installed binary's version is known.
    expect(Object.keys(extension.metadata ?? {}).toSorted()).toEqual(['chromium', 'version']);
    expect(extension.metadata?.chromium).toBeUndefined();
    await runtime.dispose({ signal });
  });
});

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions(undefined)).toEqual({ env: {}, testIdAttribute: 'data-testid', settleMs: 100, touchscreen: false });
    expect(resolveOptions({ settle: false }).settleMs).toBe(0);
  });

  it('takes touchscreen as true or false, and refuses any other value at config load', () => {
    expect(resolveOptions({ touchscreen: true }).touchscreen).toBe(true);
    expect(resolveOptions({ touchscreen: false }).touchscreen).toBe(false);
    expect(resolveOptions({ touchscreen: undefined }).touchscreen).toBe(false);
    expect(() => resolveOptions({ touchscreen: 'yes' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/electron\(\{ touchscreen \}\) must be true or false/) }));
    expect(() => electron({ touchscreen: 1 } as never)).toThrow(/touchscreen/);
  });

  it('refuses unknown keys and values of the wrong shape at config load', () => {
    expect(() => resolveOptions({ headless: true } as never)).toThrow(/headless/);
    // Removed options: launch switches are the target's app.launchArguments, and app.open() takes the config's timeout.
    expect(() => resolveOptions({ args: ['--disable-gpu'] } as never)).toThrow(/args/);
    expect(() => resolveOptions({ launchTimeout: 1000 } as never)).toThrow(/launchTimeout/);
    expect(() => resolveOptions({ dialogs: 'accept' } as never)).toThrow(/dialogs/);
    expect(() => resolveOptions({ env: { ELECTRON_RUN_AS_NODE: '1' } })).toThrow(/ELECTRON_RUN_AS_NODE/);
    // Windows reads a variable's name in any case.
    expect(() => resolveOptions({ env: { electron_run_as_node: '1' } })).toThrow(/electron_run_as_node/);
    expect(() => resolveOptions({ env: { Node_Options: '--inspect' } })).toThrow(/Node_Options/);
    expect(() => resolveOptions({ env: { A: 1 } } as never)).toThrow(/string value/);
    expect(() => resolveOptions({ testIdAttribute: 'data test' })).toThrow(/testIdAttribute/);
    expect(() => resolveOptions(null as never)).toThrow(/must be an object/);
    expect(() => resolveOptions({ cwd: '' })).toThrow(/electron\(\{ cwd \}\) must be a path/);
    expect(resolveOptions({ cwd: 'app' }).cwd).toBe('app');
  });

  it('refuses empty variable names and variable names holding =', () => {
    expect(() => resolveOptions({ env: { '': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/empty variable name/) }));
    expect(() => resolveOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/variable name containing "="/) }));
    let withSecretKey = '';
    try {
      resolveOptions({ env: { 'secret-pad==': '1' } });
    } catch (error) {
      withSecretKey = (error as Error).message;
    }
    expect(withSecretKey).toMatch(/must not have a variable name containing "="/);
    expect(withSecretKey).not.toContain('secret-pad');
    let withValueAfterEq = '';
    try {
      resolveOptions({ env: { 'A=secret-value': '1' } });
    } catch (error) {
      withValueAfterEq = (error as Error).message;
    }
    expect(withValueAfterEq).toMatch(/must not have a variable name containing "="/);
    expect(withValueAfterEq).not.toContain('secret-value');
  });

  it('refuses a cwd that names no directory, from the project root', () => {
    const root = import.meta.dirname;
    expect(() => checkCwd('electron({ cwd })', root, '.', 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, undefined, 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, 'no-such-directory', 'INVALID_CONFIG')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/no-such-directory, which is not a directory/) }));
    expect(() => checkCwd('electron({ cwd })', root, 'engine.test.ts', 'INVALID_CONFIG')).toThrow(/not a directory/);
  });
});

describe('checkLaunchOptions', () => {
  const root = import.meta.dirname;

  it('gives a test\'s launch its arguments, variables, and directory, with nothing by default', () => {
    expect(checkLaunchOptions(undefined, root)).toEqual({ restart: false });
    expect(checkLaunchOptions({ launchArguments: ['--flag'], env: { A: '1' }, cwd: '.' }, root)).toEqual({ restart: false, extra: { args: ['--flag'], env: { A: '1' }, cwd: '.' } });
  });

  it('refuses what the config refuses, as the test\'s own mistake', () => {
    const refused = (options: unknown, message: RegExp): void =>
      expect(() => checkLaunchOptions(options, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(message) }));
    refused({ headless: true }, /headless/);
    refused({ args: ['--flag'] }, /args/);
    refused({ launchArguments: '--flag' }, /launchArguments \}\) must be a list of strings/);
    refused({ launchArguments: ['--user-data-dir=/tmp/x'] }, /app\.open\(\{ launchArguments \}\) must not set --user-data-dir/);
    refused({ launchArguments: ['--inspect=9229'] }, /--inspect/);
    refused({ env: { A: 1 } }, /string value/);
    refused({ env: { node_options: '--inspect' } }, /node_options: the engine starts the app with its own Node\.js switches/);
    refused({ cwd: '' }, /cwd \}\) must be a path/);
    refused({ cwd: 'no-such-directory' }, /not a directory/);
  });

  it('refuses owned switches with one dash, surrounding whitespace, any letter case, or other inspector flags', () => {
    for (const flag of [
      '-user-data-dir=/tmp/x',
      '-user-data-dir',
      ' --user-data-dir=/tmp/x ',
      '\t--user-data-dir=/tmp/x\r\n',
      '\u00a0--user-data-dir=/tmp/x',
      '--USER-DATA-DIR=/tmp/x',
      '-inspect=9229',
      '--INSPECT-BRK',
      '--inspect-brk-node',
      '--inspect-brk-node=0',
      '--inspect-port=9229',
      '--debug-port=9229',
      '--inspect-publish-uid=http',
      '-remote-debugging-port=9222',
      '--REMOTE-DEBUGGING-PIPE',
    ]) {
      expect(() => electron().validate?.({ appPath: '.', launchArguments: [flag] }, {}), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchArguments([flag]), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchOptions({ launchArguments: [flag] }, root), flag).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => checkLaunchOptions({ launchArguments: ['--user-data-directory=/tmp/x', '--inspector-theme=dark'] }, root)).not.toThrow();
    // Chromium reads `/` as a switch prefix on Windows only; elsewhere `/...` is a path.
    for (const flag of ['/user-data-dir=C:\\elsewhere', '/remote-debugging-port=9222', '/INSPECT']) {
      expect(ownedArgument(flag, 'win32'), flag).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), flag).toBeUndefined();
    }
    // Chromium trims U+0085 (NEXT LINE) from an argument on Windows, which `trim()` keeps; elsewhere such an argument is no switch.
    for (const flag of ['\u0085--user-data-dir=C:\\elsewhere', ' \u0085 /INSPECT \u0085\t', '--inspect\u0085']) {
      expect(ownedArgument(flag, 'win32'), JSON.stringify(flag)).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), JSON.stringify(flag)).toBeUndefined();
    }
    expect(() => checkLaunchOptions({ env: { '': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/empty variable name/) }));
    expect(() => checkLaunchOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/variable name containing "="/) }));
  });
});
