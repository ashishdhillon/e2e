import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alive, failure, fakeDriver, runningCopy, slowly, snapshotAnswer, spawnApp, standIn, type Answer, type FakeDriver } from '../helpers/fake-driver.ts';
import { cleanUp, last, launched, onFakeClock, operation, scratchDir, signal, startedSurface, useFakeClock, gone, ok, LOCKED, workerHome, windows, screen } from '../helpers/surface.ts';

afterEach(cleanUp);

describe('DesktopSurface: launching', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes the target's launch arguments after its own, an object spelled as user defaults", async () => {
    const { fake } = await launched({}, { launchArguments: { AppleLanguages: ['fr'], e2e: true } });
    expect(last<{ arguments: string[] }>(fake, 'launch')?.arguments).toEqual(['-ApplePersistenceIgnoreState', 'YES', '-AppleLanguages', '(fr)', '-e2e', 'YES']);
  });

  it('launches the app by id in the background, and reads only the windows of the process it launched', async () => {
    const { fake } = await launched({});
    const launch = last<{ bundleId?: string; path?: string; activate: boolean }>(fake, 'launch');
    expect(launch).toMatchObject({ bundleId: 'dev.e2e.spike.form', activate: false });
    expect(launch).not.toHaveProperty('path');
    expect(fake.of('listWindows').every((call) => call.args[0] === fake.pid)).toBe(true);
    expect(last(fake, 'snapshot')).toMatchObject({ pid: fake.pid, windowId: 'w-mine', maxDepth: 24, interactive: false });
  });

  it("gives the app only a few variables of the run's environment, and its launch token apart from them", async () => {
    const { fake } = await launched({});
    const launch = last<{ environment: Record<string, string>; token: string }>(fake, 'launch')!;
    expect(launch.environment).toEqual({ HOME: '/Users/ada', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C' });
    expect(launch.token).toMatch(/^[\da-f-]{36}$/);
    expect(JSON.stringify(launch)).not.toContain('hunter2');
  });

  it("launches the app in the foreground when the run asks for --headed, or desktop({ physicalInput }) does, and only then", async () => {
    const { fake } = await launched({}, { runHeaded: true, observe: false });
    expect(last(fake, 'launch')).toMatchObject({ activate: true });
    const { fake: physical } = await launched({}, { options: { physicalInput: true }, observe: false });
    expect(last(physical, 'launch')).toMatchObject({ activate: true });
    const { fake: background } = await launched({}, { observe: false });
    expect(last(background, 'launch')).toMatchObject({ activate: false });
  });

  // plutil reads the bundle id: macOS only.
  it.skipIf(process.platform !== 'darwin')('launches an appPath build by its path, and refuses a bundleId that is not its own', async () => {
    const directory = scratchDir();
    const bundle = path.join(directory, 'Built.app');
    mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.e2e.built</string><key>CFBundleExecutable</key><string>Built</string></dict></plist>');
    writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'Built'), '', { mode: 0o755 });
    const { surface, fake } = await startedSurface({}, { projectRoot: directory, app: { appPath: 'Built.app', bundleId: 'dev.e2e.built' } });
    await surface.openApp(operation(), true);
    expect(last<{ path: string }>(fake, 'launch')?.path).toBe(realpathSync(bundle));
    await expect(startedSurface({}, { projectRoot: directory, app: { appPath: 'Built.app', bundleId: 'com.example.other' } })).rejects.toThrow(/is not the CFBundleIdentifier "dev.e2e.built"/);
  });

  it('refuses to launch without the Accessibility permission', async () => {
    const fake = fakeDriver();
    fake.accessibility = false;
    await expect(startedSurface(fake)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/Accessibility/) });
  });

  it('says which app is missing when the bundle id names none, and takes nothing as its own', async () => {
    const theirs = standIn();
    const { surface } = await startedSurface({ launch: [failure('APP_NOT_FOUND', 'not_delivered', 'no installed app has the name or bundle id "dev.e2e.spike.form"')] });
    await expect(surface.openApp(operation(), true)).rejects.toThrow(/no installed app has the name or bundle id "dev.e2e.spike.form"; check the engine/);
    await surface.close(signal, 5_000);
    expect(await gone(theirs, 300)).toBe(false);
  });

  it('launches nothing for an open cancelled before the launch was sent', async () => {
    const { surface, fake } = await startedSurface({});
    const controller = new AbortController();
    controller.abort();
    await expect(surface.openApp({ ...operation(), signal: controller.signal }, true)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.of('launch')).toEqual([]);
  });

  it('reports an open LaunchServices refused as a failure that started nothing', async () => {
    const { surface } = await startedSurface({ launch: [failure('ACTION_FAILED', 'not_delivered', 'open could not start Built.app: its executable is missing', { kind: 'not_started' })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/its executable is missing$/) });
    const started = Date.now();
    await surface.close(signal, 5_000);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('says to attach when LaunchServices refused a second copy of an app that runs already, such as Finder', async () => {
    const running = standIn();
    const { surface } = await startedSurface({
      launch: [failure('ACTION_FAILED', 'not_delivered', 'open could not start Finder.app: Launchd job spawn failed', { kind: 'not_started', running_before: [running] })],
    });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(new RegExp(`^launch dev\\.e2e\\.spike\\.form: open could not start Finder\\.app: Launchd job spawn failed; a copy of it is already running \\(process ${running}\\)`)),
    });
  });

  it('reports a launch whose process could not be told apart as one that may have committed, and quits the copy carrying its token', async () => {
    const { surface, fake } = await startedSurface({ launch: [spawnApp({ answer: failure('TIMEOUT', 'delivered_unverified', 'no new process carries the token', { kind: 'unclaimed' }) })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/looks for it again/) });
    await surface.close(signal, 5_000);
    expect(await gone(fake.pid)).toBe(true);
  });

  it('keeps a launch that ran out of time pending, and the next quit kills the process the driver then reports', async () => {
    // The process carries no token: only the driver's late answer names it.
    const { surface, fake } = await startedSurface({ launch: [spawnApp({ token: false, sleepMs: 1_500 })] });
    await expect(surface.openApp({ ...operation(), timeoutMs: 600 }, true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // The cut-off launch is cancelled, so a driver whose `open` had not run yet starts nothing.
    const { inputId } = last(fake, 'launch') as { inputId: number };
    expect(fake.of('cancelInput').map((entry) => entry.args)).toEqual([[inputId]]);
    const pid = fake.pid;
    expect(alive(pid)).toBe(true);
    await surface.close(signal, 5_000);
    expect(await gone(pid)).toBe(true);
  });

  it('quits the process carrying the token of a launch that failed after it may have started the app', async () => {
    const theirs = standIn();
    const { surface, fake } = await startedSurface({ launch: [spawnApp({ answer: failure('TIMEOUT', 'delivered_unverified') })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await surface.close(signal, 5_000);
    expect(await gone(fake.pid)).toBe(true);
    expect(await gone(theirs, 300)).toBe(false);
  });

  it('quits an app a launch that answered without one starts a moment later, by its token', async () => {
    const { surface, fake } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified', 'no new process carries the token', { kind: 'unclaimed' })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const { token } = last<{ token: string }>(fake, 'launch')!;
    const late = standIn();
    setTimeout(() => fake.carriers.set(late, token), 350);
    await surface.close(signal, 5_000);
    expect(await gone(late)).toBe(true);
  });

  it('ends a launch the driver gave up before open ran without looking for an app it never started', async () => {
    // The answer comes well after the cut-off, which comes well after the launch is sent, even on a loaded machine.
    const { surface } = await startedSurface({ launch: [{ ...failure('TIMEOUT', 'not_delivered', 'the launch was given up before open ran'), sleepMs: 3_000 }] });
    useFakeClock();
    await expect(onFakeClock(() => surface.openApp({ ...operation(), timeoutMs: 1_500 }, true))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const started = Date.now();
    await onFakeClock(() => surface.close(signal, 5_000));
    // The quit waits only for the late answer (about 1.5 s after the cut-off), never for the look for a late app.
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('keeps a launch pending when the quit has no time left to look for its late app, so the next quit still finds it', async () => {
    const { surface, fake } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified', 'no new process carries the token', { kind: 'unclaimed' })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const { token } = last<{ token: string }>(fake, 'launch')!;
    await expect(surface.close(signal, 400)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/ran out of time/) });
    const late = standIn();
    fake.carriers.set(late, token);
    await surface.close(signal, 5_000);
    expect(await gone(late)).toBe(true);
  });

  it('keeps a launch pending when the look for its late app is cancelled, so the next quit still finds it', async () => {
    const { surface, fake } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified', 'no new process carries the token', { kind: 'unclaimed' })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const { token } = last<{ token: string }>(fake, 'launch')!;
    await expect(surface.close(AbortSignal.timeout(150), 5_000)).rejects.toMatchObject({ code: 'CANCELLED' });
    const late = standIn();
    fake.carriers.set(late, token);
    await surface.close(signal, 5_000);
    expect(await gone(late)).toBe(true);
  });

  it('never kills a process that has the app\'s id when its start cannot be read and it carries no token', async () => {
    const fake = fakeDriver({ launch: [spawnApp({ token: false })] });
    const { surface } = await launched(fake, { observe: false });
    const pid = fake.pid;
    fake.startsUnreadable = true;
    try {
      await surface.close(signal, 2_000);
      expect(await gone(pid, 300)).toBe(false);
    } finally {
      fake.startsUnreadable = false;
    }
  });

  it('never kills the process a late launch answer named once its id went to another process', async () => {
    // The launch answers late with a process and its start; by the quit, that id is a process that started at another time.
    const fake = fakeDriver({ launch: [(driver) => ({ ok: true, data: { app: 'SpikeForm', pid: driver.spawn({}), started: 7 }, sleepMs: 3_000 })] });
    const { surface } = await startedSurface(fake);
    useFakeClock();
    await expect(onFakeClock(() => surface.openApp({ ...operation(), timeoutMs: 1_500 }, true))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(onFakeClock(() => surface.close(signal, 5_000))).rejects.toThrow(/no process it started was found/);
    vi.useRealTimers();
    expect(await gone(fake.pid, 300)).toBe(false);
  });

  it('never takes a running copy without its launch token, and says the launch left nothing it could find', async () => {
    const theirs = standIn();
    const { surface } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified')] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // A budget the whole look for a late app fits in: one cut short proves nothing and keeps the launch pending.
    useFakeClock();
    await expect(onFakeClock(() => surface.close(signal, 5_000))).rejects.toThrow(/no process it started was found/);
    vi.useRealTimers();
    expect(await gone(theirs, 300)).toBe(false);
  });

  it('keeps a launch whose process it could not look for, so the next quit looks again', async () => {
    const fake = fakeDriver({ launch: [spawnApp({ answer: failure('TIMEOUT', 'delivered_unverified') })] });
    const { surface } = await startedSurface(fake);
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.lookupFails = true;
    await expect(surface.close(signal, 1_000)).rejects.toThrow(/could not tell whether a launch/);
    fake.lookupFails = false;
    await surface.dispose(signal, 5_000);
    expect(await gone(fake.pid)).toBe(true);
  });

  it('keeps the launch record of a launch whose process was never found, so the next run can quit it', async () => {
    const fake = fakeDriver({ launch: [failure('TIMEOUT', 'delivered_unverified')] });
    const { surface } = await startedSurface(fake);
    const home = workerHome(surface);
    try {
      await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      fake.lookupFails = true;
      await expect(surface.dispose(signal, 1_000)).rejects.toThrow(/could not tell/);
      expect(readdirSync(home).toSorted()).toEqual(['app.json', 'owner']);
      expect(readFileSync(path.join(home, 'owner'), 'utf8')).toBe('abandoned');
      expect(JSON.parse(readFileSync(path.join(home, 'app.json'), 'utf8'))).toMatchObject({ token: expect.any(String) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves nothing to look for after an open whose budget ran out before it launched', async () => {
    const { surface, fake } = await startedSurface({});
    await expect(surface.openApp({ ...operation(), timeoutMs: 0 }, true)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(fake.of('launch')).toHaveLength(0);
    await surface.close(signal, 5_000);
  });

  it('opens again after a failed launch that left no process, rather than fail on the launch it cannot find', async () => {
    const { surface, fake } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified'), spawnApp()] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    useFakeClock();
    await onFakeClock(() => surface.openApp(operation(), true));
    vi.useRealTimers();
    expect(fake.spawned).toHaveLength(1);
  });

  it("starts a reused handle's next host clean, though the last one left a launch it could not settle", async () => {
    const fake = fakeDriver({ launch: [failure('TIMEOUT', 'delivered_unverified')] });
    const { surface } = await startedSurface(fake);
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.lookupFails = true;
    await expect(surface.close(signal, 1_000)).rejects.toThrow(/could not tell/);
    await expect(surface.dispose(signal, 1_000)).rejects.toThrow(/could not tell/);
    // The next host's app is healthy: it launches and lists as it should.
    fake.lookupFails = false;
    fake.rescript({});
    await surface.start({ projectRoot: process.cwd(), app: { bundleId: 'dev.e2e.spike.second' }, env: {}, headed: false, signal, onEvent: () => undefined });
    await surface.openApp(operation(), true);
    expect(last(fake, 'launch')).toMatchObject({ bundleId: 'dev.e2e.spike.second' });
  });

  it('runs two overlapping opens one after the other, and leaves no copy running', async () => {
    const { surface, fake } = await startedSurface({});
    await Promise.all([surface.openApp(operation(), true), surface.openApp(operation(), true)]);
    await surface.close(signal, 5_000);
    expect(fake.spawned).toHaveLength(2);
    for (const pid of fake.spawned) expect(await gone(pid)).toBe(true);
  });

  it('fails the open of an app that quit right after it launched', async () => {
    const started = Date.now();
    await expect(launched({ launch: [spawnApp({ exits: true })], listWindows: [ok([])] }, { observe: false })).rejects.toThrow(/quit right after it launched/);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('says a copy that was already running took the launch, when the launched process quit beside one', async () => {
    const running = standIn();
    const open = launched({ launch: [spawnApp({ exits: true, runningBefore: [running] })], listWindows: [ok([])] }, { observe: false });
    await expect(open).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(new RegExp(`^SpikeForm quit right after it launched, before it showed a window: a copy of it was already running \\(process ${running}\\)`)),
    });
    // The copy the engine did not launch is left running.
    expect(alive(running)).toBe(true);
  });

  it('blames no copy that ran before the launch once that copy is gone', async () => {
    const quit = standIn({ exits: true });
    expect(await gone(quit)).toBe(true);
    await expect(launched({ launch: [spawnApp({ exits: true, runningBefore: [quit] })], listWindows: [ok([])] }, { observe: false })).rejects.toThrow(/before it showed a window$/);
  });

  it('reports a quit without a hand-off hint when the launch answer names no earlier copies', async () => {
    // A checkout whose native addon was built before the driver reported them.
    const stale = (fake: FakeDriver): Answer => ({ ok: true, data: { app: 'SpikeForm', pid: fake.spawn({ exits: true }) } });
    await expect(launched({ launch: [stale], listWindows: [ok([])] }, { observe: false })).rejects.toThrow(/quit right after it launched, before it showed a window$/);
  });

  it('names the copy that was already running when no new process could be claimed', async () => {
    const running = standIn();
    const { surface } = await startedSurface({ launch: [failure('TIMEOUT', 'delivered_unverified', 'Form.app was opened, but no new process carries this launch\'s token', { kind: 'unclaimed', running_before: [running] })] });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringMatching(new RegExp(`looks for it again; a copy of it was already running \\(process ${running}\\).*quit the running copy first, or drive it with desktop\\(\\{ attach: true \\}\\): otherwise the engine drives only a copy it launched$`)),
    });
  });
});

describe('DesktopSurface: attaching to a running copy', () => {
  const attach = { options: { attach: true } } as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attaches to the copy the user runs, drives it, and leaves it running when the session ends', async () => {
    const { surface, fake, logs } = await launched({ runningCopies: [runningCopy()] }, attach);
    const copy = fake.pid;
    expect(fake.of('launch')).toEqual([]);
    // The session's summary says so, rather than that the app launched fresh.
    expect(logs.at(-1)).toBe(`attached to the copy of SpikeForm the user already runs (process ${copy}), with the user's own documents and accounts; closing the session leaves it open`);
    expect(last(fake, 'runningCopies')).toEqual({ bundleId: 'dev.e2e.spike.form' });
    expect(last(fake, 'snapshot')).toMatchObject({ pid: copy });
    // No launch record names it, so a later run's sweep never kills it.
    expect(existsSync(path.join(workerHome(surface), 'app.json'))).toBe(false);
    await surface.close(signal, 2_000);
    await surface.dispose(signal, 2_000);
    expect(alive(copy)).toBe(true);
  });

  it('neither looks for nor attaches to a running copy once the open has no budget left', async () => {
    const { surface, fake } = await startedSurface({ runningCopies: [runningCopy()] }, attach);
    await expect(surface.openApp({ ...operation(), timeoutMs: 0 }, true)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
    expect(fake.of('runningCopies')).toEqual([]);
    expect(fake.of('launch')).toEqual([]);
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('launches its own copy when none runs, and quits it at the end as a test does', async () => {
    const { surface, fake, logs } = await launched({}, attach);
    expect(fake.of('runningCopies')).toHaveLength(1);
    expect(logs.filter((line) => line.startsWith('attached'))).toEqual([]);
    expect(fake.of('launch')).toHaveLength(1);
    const own = fake.pid;
    await surface.close(signal, 2_000);
    expect(await gone(own)).toBe(true);
  });

  it('attaches to the copy in front when several run, and refuses to pick when none is', async () => {
    const { fake } = await launched({ runningCopies: [runningCopy(false, true)] }, attach);
    expect(last(fake, 'snapshot')).toMatchObject({ pid: fake.pid });
    const { surface: unsure, fake: other } = await startedSurface({ runningCopies: [runningCopy(false, false)] }, attach);
    await expect(unsure.openApp(operation(), true)).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^2 copies of dev\.e2e\.spike\.form are running .*none is in front/) });
    expect(other.of('launch')).toEqual([]);
  });

  it("refuses a running copy when the target declares launch arguments, which it cannot be given, and drives nothing", async () => {
    const { surface, fake } = await startedSurface({ runningCopies: [runningCopy()] }, { ...attach, launchArguments: { AppleLanguages: ['fr'] } });
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/cannot give a running copy the target's launchArguments/) });
    expect(fake.of('launch')).toEqual([]);
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(fake.of('snapshot')).toEqual([]);
    expect(alive(fake.pid)).toBe(true);
  });

  it('never quits an attached copy on app.close(), and lets it go when the app opens again', async () => {
    const { surface, fake } = await launched({ runningCopies: [runningCopy()] }, attach);
    const copy = fake.pid;
    await expect(surface.closeApp(signal, 2_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/never quits it/) });
    await surface.openApp(operation(), true);
    expect(fake.of('runningCopies')).toHaveLength(2);
    expect(alive(copy)).toBe(true);
  });

  it('refuses app.close() while still looking for the copy to attach to', async () => {
    const { surface, fake } = await startedSurface({ runningCopies: [slowly(runningCopy(), 200)] }, attach);
    const opening = surface.openApp(operation(), true);
    const closing = surface.closeApp(signal, 2_000);
    await opening;
    await expect(closing).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(alive(fake.pid)).toBe(true);
  });

  it('fails the open at once on a locked screen, as a launch does, rather than hand the session a screen it reads again for hours', async () => {
    // A locked screen lists none of the copy's windows.
    const { surface, fake } = await startedSurface({ runningCopies: [runningCopy()], listWindows: [ok([])] }, attach);
    fake.locked = true;
    const started = Date.now();
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject(LOCKED);
    // The open fails anyway, so the user's app is not sent the reopen event first.
    expect(fake.of('reopen')).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(surface.observe(operation(), undefined)).rejects.toMatchObject(LOCKED);
    expect(alive(fake.pid)).toBe(true);
  });

  it("waits for the attached copy's window to become readable, and fails as a launch does when it never does", async () => {
    const { surface } = await startedSurface({ runningCopies: [runningCopy()], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, accessible: false }])] }, attach);
    useFakeClock();
    await expect(onFakeClock(() => surface.openApp({ ...operation(), timeoutMs: 15_000 }, true))).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm runs, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
  });

  it('opens an attached copy that opens no window on the reopen event with no window, without waiting for one', async () => {
    const { surface, fake, logs } = await startedSurface({ runningCopies: [runningCopy()], reopen: [ok({ sent: true, window: false })], listWindows: [ok([])] }, attach);
    const started = Date.now();
    await surface.openApp(operation(), true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(last(fake, 'reopen')).toBe(fake.pid);
    const [, copyStarted, inputId] = fake.of('reopen').at(-1)?.args ?? [];
    // The copy's start time goes along, so the driver refuses a later process given the same id.
    expect(copyStarted).toBe(fake.processStarted(fake.pid));
    expect(typeof inputId).toBe('number');
    expect(logs.at(-1)).toBe('SpikeForm showed no window and opened none on the reopen event a click on its Dock icon sends; the session opens with no window');
    expect((await surface.observe(operation(), undefined)).root.children ?? []).toEqual([]);
  });

  it('sends an attached copy with no window the reopen event, and opens on the window it shows', async () => {
    const { surface, fake, logs } = await startedSurface({ runningCopies: [runningCopy()], reopen: [ok({ sent: true, window: true })] }, attach);
    await surface.openApp(operation(), true);
    expect(fake.of('reopen')).toHaveLength(1);
    expect(logs.at(-1)).toBe('SpikeForm showed no window, so the session sent it the reopen event a click on its Dock icon sends, and it opened one in the background');
    expect((await surface.observe(operation(), undefined)).root.children ?? []).not.toEqual([]);
  });

  it('opens with no window and says why when the reopen event could not be sent', async () => {
    const refused = failure('ACTION_NOT_SUPPORTED', 'not_delivered', '2 copies of dev.e2e.spike.form run, and the reopen event names the app by its bundle id, so it could reach another copy');
    const { surface, logs } = await startedSurface({ runningCopies: [runningCopy()], reopen: [refused], listWindows: [ok([])] }, attach);
    await surface.openApp(operation(), true);
    expect(logs.at(-1)).toBe(
      'SpikeForm shows no window, and the session could not send it the reopen event that opens one (2 copies of dev.e2e.spike.form run, and the reopen event names the app by its bundle id, so it could reach another copy); it opens with no window',
    );
    expect((await surface.observe(operation(), undefined)).root.children ?? []).toEqual([]);
  });

  it('never says the reopen event was not sent when the driver cannot tell whether it went', async () => {
    const unconfirmed = failure('TIMEOUT', 'delivered_unverified', 'reopening dev.e2e.spike.form did not finish in time');
    const { surface, logs } = await startedSurface({ runningCopies: [runningCopy()], reopen: [unconfirmed], listWindows: [ok([])] }, attach);
    await surface.openApp(operation(), true);
    expect(logs.at(-1)).toBe(
      'SpikeForm shows no window, and the reopen event the session sent may or may not have reached it (reopening dev.e2e.spike.form did not finish in time); it opens on the screen it shows now',
    );
  });

  it('cancels a reopen the open gave up on, so the driver sends no event after the session moved on', async () => {
    const { surface, fake } = await startedSurface({ runningCopies: [runningCopy()], reopen: [{ ...ok({ sent: true, window: true }), sleepMs: 2_000 }] }, attach);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(surface.openApp({ ...operation(), signal: controller.signal }, true)).rejects.toMatchObject({ code: 'CANCELLED' });
    const [, , inputId] = fake.of('reopen').at(-1)?.args ?? [];
    expect(fake.of('cancelInput').map((entry) => entry.args)).toEqual([[inputId]]);
  });

  it('never sends the reopen event to a copy it launched', async () => {
    const { fake } = await launched({}, attach);
    expect(fake.of('reopen')).toEqual([]);
  });

  it('says which app is missing when the bundle id names none', async () => {
    const { surface } = await startedSurface({ runningCopies: [failure('APP_NOT_FOUND', 'not_delivered', 'no installed app has the name or bundle id "dev.e2e.spike.form"')] }, attach);
    await expect(surface.openApp(operation(), true)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/check the engine's app\.bundleId or app\.appPath$/) });
  });
});

describe('DesktopSurface: the launch wait', () => {
  // The wait reads for 10 s: on the fake clock that is milliseconds.
  beforeEach(useFakeClock);
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails the open when the window never becomes readable, saying what the reads listed', async () => {
    await expect(onFakeClock(() => launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, accessible: false }])] }, { openTimeoutMs: 15_000 }))).rejects.toThrow(
      'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    );
  });

  it('waits for a readable window again after a failed open left the process running', async () => {
    // Keep the same process alive so waiting for a real child to exit cannot consume the fake clock's budget.
    const { surface } = await startedSurface({
      runningCopies: [runningCopy()],
      listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, accessible: false }])],
    }, { options: { attach: true } });
    const open = () => onFakeClock(() => surface.openApp({ ...operation(), timeoutMs: 15_000 }));
    await expect(open()).rejects.toThrow(/window cannot be read/);
    await expect(open()).rejects.toThrow(/window cannot be read/);
  });

  it('names the failure the last read of an unreadable window answered with', async () => {
    const scenario = { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }, { id: 'w-panel', accessible: false }])], snapshot: [failure('WINDOW_NOT_FOUND', 'not_delivered', 'window w-mine has no accessibility element.')] };
    await expect(onFakeClock(() => launched(scenario, { openTimeoutMs: 15_000 }))).rejects.toThrow(
      'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 2 windows, 2 unreadable; the last read failed with WINDOW_NOT_FOUND (window w-mine has no accessibility element). The window may be off screen',
    );
  });

  it('names no failure a later read of the launch wait got past, and counts a window whose root never answers', async () => {
    const listed = windows(() => [{ id: 'w-mine', is_focused: true }]);
    const scenario = { listWindows: [failure('APP_NOT_FOUND', 'not_delivered'), listed], snapshot: [screen('w-mine', {}, { root_unread: true })] };
    await expect(onFakeClock(() => launched(scenario, { openTimeoutMs: 15_000 }))).rejects.toThrow(
      'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 0 unreadable, 1 whose root element did not answer. The window may be off screen',
    );
  });

  it('reports a last read that listed nothing by its failure, not by the list of the read before it', async () => {
    const scenario = { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, accessible: false }]), failure('APP_NOT_FOUND', 'not_delivered', 'no app has that process id.')] };
    await expect(onFakeClock(() => launched(scenario, { openTimeoutMs: 15_000 }))).rejects.toThrow(
      'SpikeForm launched, but its window cannot be read through accessibility: the last read failed with APP_NOT_FOUND (no app has that process id). The window may be off screen',
    );
  });

  it('says a foreground launch listed no window, rather than that its window cannot be read', async () => {
    await expect(onFakeClock(() => launched({ listWindows: [ok([])] }, { runHeaded: true, openTimeoutMs: 15_000 }))).rejects.toThrow(/listed no window within 10 s/);
  });

  it('says the screen is locked when macOS reports it so, at once rather than that the app opened no window', async () => {
    const fake = fakeDriver({ listWindows: [ok([])] });
    fake.locked = true;
    const started = Date.now();
    await expect(onFakeClock(() => launched(fake, { openTimeoutMs: 15_000 }))).rejects.toMatchObject(LOCKED);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reads again when the driver says a read of the window may be retried', async () => {
    const busy = failure('APP_UNRESPONSIVE', 'not_delivered', 'the app did not answer in time', { retryable: true });
    const { fake } = await onFakeClock(() => launched({ snapshot: [busy, snapshotAnswer('macos/appkit-form')] }, { observe: false }));
    expect(fake.of('snapshot').length).toBeGreaterThanOrEqual(2);
    expect(fake.spawned).toHaveLength(1);
  });

  it('reads again when the window answered but its root did not, so the open waits for a readable window', async () => {
    const form = snapshotAnswer('macos/appkit-form') as { ok: true; data: Record<string, unknown> & { tree: Record<string, unknown> } };
    // The root's attributes stalled: a bare window with no size, and the read marked incomplete.
    const unread = { ...form, data: { ...form.data, complete: false, root_unread: true, tree: { role: 'window' } } };
    const { fake } = await onFakeClock(() => launched({ snapshot: [unread, form] }, { observe: false }));
    expect(fake.of('snapshot').length).toBeGreaterThanOrEqual(2);
    expect(fake.spawned).toHaveLength(1);
  });

  it('reads again when the window was replaced while the open read it, and launches once', async () => {
    const { fake } = await onFakeClock(() => launched({ snapshot: [failure('STALE_REF', 'not_delivered'), snapshotAnswer('macos/appkit-form')] }, { observe: false }));
    expect(fake.of('snapshot').length).toBeGreaterThanOrEqual(2);
    expect(fake.spawned).toHaveLength(1);
  });

  it('reports a read that fails for another reason as it is', async () => {
    await expect(onFakeClock(() => launched({ snapshot: [failure('PERM_DENIED', 'not_delivered')] }, { openTimeoutMs: 1_500 }))).rejects.toThrow(/Grant Accessibility/);
  });

  it("gives the launch wait's reads the wait's time, not the whole open's", async () => {
    const { fake } = await onFakeClock(() => launched({}, { openTimeoutMs: 60_000, observe: false }));
    expect(last<{ timeoutMs: number }>(fake, 'snapshot')!.timeoutMs).toBeLessThanOrEqual(10_000);
  });
});
