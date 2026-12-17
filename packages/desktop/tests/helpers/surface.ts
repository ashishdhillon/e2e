/**
 * A `DesktopSurface` on the scripted driver, shared by the surface's test
 * files: each file calls `afterEach(cleanUp)`, which disposes the surfaces
 * a test made, kills the processes standing in for apps, and removes the
 * scratch directories it was given.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DesktopApp } from '../../src/app.ts';
import type { EngineCall } from '@e2e-dev/core/engine';
import { expect, vi } from 'vitest';
import type { ResolvedLaunchArguments } from '../../src/launch-arguments.ts';
import { resolveOptions, type DesktopPlatform } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { alive, fakeDriver, killSpawned, snapshotAnswer, type Answer, type FakeDriver, type Scenario } from './fake-driver.ts';

export const signal = new AbortController().signal;
const surfaces: DesktopSurface[] = [];

/** The scratch directories tests were given, removed after each test. */
const scratchDirs: string[] = [];

/** Disposes every surface a test made, which removes its private state directory, and what the test left. */
export async function cleanUp(): Promise<void> {
  for (const surface of surfaces.splice(0)) await surface.dispose(signal, 2_000).catch(() => undefined);
  killSpawned();
  for (const directory of scratchDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
}

/** A new temporary directory, removed after the test. */
export function scratchDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'scratch-'));
  scratchDirs.push(directory);
  return directory;
}

/** An operation on a 10 s budget. */
export function operation(origin: 'test' | 'agent' = 'test'): EngineCall {
  return { signal, timeoutMs: 10_000, origin };
}

export interface Launch {
  /** The run's own `--headed`, as `start` receives it. */
  readonly runHeaded?: boolean;
  readonly openTimeoutMs?: number;
  readonly observe?: boolean;
  readonly options?: Parameters<typeof resolveOptions>[0];
  readonly launchArguments?: ResolvedLaunchArguments;
  /** The target's `app` as declared. */
  readonly app?: DesktopApp;
  readonly projectRoot?: string;
  /** The OS the surface drives; macOS unless a test says otherwise. */
  readonly platform?: DesktopPlatform;
  /** The run's environment; a Mac's, with a secret in it, unless a test says otherwise. */
  readonly env?: Readonly<Record<string, string>>;
}

/** A surface on the scripted driver, started but with nothing launched. */
export async function startedSurface(scenario: Scenario | FakeDriver = {}, { options = {}, runHeaded = false, launchArguments, app, projectRoot = process.cwd(), platform = 'macos', env }: Launch = {}) {
  const fake = 'calls' in scenario ? scenario : fakeDriver(scenario);
  const surface = new DesktopSurface(resolveOptions({ settle: false, ...options }), platform, () => fake);
  surfaces.push(surface);
  const logs: string[] = [];
  await surface.start({
    projectRoot,
    app: app ?? { bundleId: 'dev.e2e.spike.form', ...(launchArguments === undefined ? {} : { launchArguments }) },
    // A secret in the run's environment, which the app the engine launches may not see.
    env: env ?? { HOME: '/Users/ada', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C', E2E_PROBE_SECRET: 'hunter2' },
    headed: runHeaded,
    signal,
    onEvent: (event) => logs.push(event.message),
  });
  return { surface, fake, logs };
}

/** A surface on the scripted driver, with the form launched (a real child process as the app) and observed once. */
export async function launched(scenario: Scenario | FakeDriver = {}, launch: Launch = {}) {
  const { openTimeoutMs = 10_000, observe = true } = launch;
  const { surface, fake, logs } = await startedSurface(scenario, launch);
  await surface.openApp({ ...operation(), timeoutMs: openTimeoutMs }, true);
  const nodes = observe ? await surface.observe(operation(), undefined).then((observed) => [observed.root, ...(observed.root.children ?? [])]) : [];
  const byTestId = (value: string) => {
    const node = nodes.find((candidate) => candidate.testId === value);
    if (node === undefined) throw new Error(`no node ${value}`);
    return node.ref;
  };
  return { surface, fake, byTestId, logs };
}

/** Puts the test on a fake clock; `afterEach(() => vi.useRealTimers())` puts it back. `setImmediate` stays real, as `onFakeClock` yields on it. */
export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
}

/**
 * Runs `run` on the fake clock `useFakeClock` installed, so a launch wait of
 * seconds takes milliseconds. The clock jumps to the next timer only after a
 * turn of the real event loop, and the launch holds no timer while it
 * writes its state files, so no budget runs down during real I/O.
 */
export async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  const result = run();
  const settled = result.then(
    () => true,
    () => true,
  );
  const turn = () => new Promise<false>((resolve) => setImmediate(() => resolve(false)));
  while (!(await Promise.race([settled, turn()]))) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  return result;
}

/** The arguments of the newest call of a method. */
export function last<T = Record<string, unknown>>(fake: FakeDriver, method: string): T | undefined {
  return fake.of(method).at(-1)?.args[0] as T | undefined;
}

/** Whether a process is gone within `ms`. */
export async function gone(pid: number, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (!alive(pid)) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export const ok = (data: unknown): Answer => ({ ok: true, data });

/** A read on a locked screen: no race to read through again, as only the user can unlock it. */
export const LOCKED = { code: 'ENGINE_FAILURE', retryable: false, message: expect.stringMatching(/^the screen is locked, so no window of SpikeForm can be read/) };

/** The worker's state directory the surface's app process keeps; fails when it has none, so a test names the cause. */
export function workerHome(surface: DesktopSurface): string {
  const home = (surface as unknown as { appProcess: { home: string | undefined } }).appProcess.home;
  if (home === undefined) throw new Error('the surface has no worker directory: it was not started');
  return home;
}

/** A window list answer of the newest launched process. */
export function windows(list: (pid: number) => readonly Record<string, unknown>[], sleepMs?: number) {
  return (fake: FakeDriver): Answer => ({ ok: true, data: list(fake.pid).map((window) => ({ pid: fake.pid, ...window })), ...(sleepMs === undefined ? {} : { sleepMs }) });
}

/** A snapshot fixture's answer with its refs and window renamed, as a later snapshot of the same window reports it. */
export function renamed(name: string, from: string, to: string): Answer {
  return JSON.parse(JSON.stringify(snapshotAnswer(name)).replaceAll(from, to)) as Answer;
}

/** A snapshot answer of one window with the nodes given. */
export function screen(windowId: string, tree: Record<string, unknown>, extra: Record<string, unknown> = {}): Answer {
  return ok({ snapshot_id: 's', window: { id: windowId }, tree: { role: 'window', ...tree }, ...extra });
}

export const testId = (value: string) => ({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }) as const;

/** The input calls the surface made: actions, keys, and pointer input. */
export function inputs(fake: FakeDriver): string[] {
  return fake.calls.flatMap((call) => {
    if (call.method === 'act') return [(call.args[0] as { action: string }).action];
    if (call.method === 'press') return [`press ${(call.args[0] as { combo: string }).combo}`];
    if (call.method === 'pointer' || call.method === 'focusWindow') return [call.method];
    return [];
  });
}
