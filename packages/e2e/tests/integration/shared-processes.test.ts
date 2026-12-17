/**
 * `SharedProcesses` under `startServices`, the flow `e2e mcp` sessions start
 * a `server()` through: sessions on fresh loads of one config share its
 * server, whatever page each opens, a server that is stopping is started
 * afresh only once it is gone, one that exits on its own is started afresh
 * for the next session, and a shared start outlives the session that began it.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppProcesses } from '../../src/run/managed-process.ts';
import type { ProcessPool } from '../../src/run/process-pool.ts';
import type { ServerOptions } from '../../src/types/services.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { startupLog, writeStartupScripts } from '../helpers/startup-scripts.ts';

const servicesModule = new URL('../../dist/run/services.js', import.meta.url).href;
const { startServices } = (await import(servicesModule)) as typeof import('../../src/run/services.ts');
const serverModule = new URL('../../dist/config/server.js', import.meta.url).href;
const { server } = (await import(serverModule)) as typeof import('../../src/config/server.ts');
const poolModule = new URL('../../dist/run/process-pool.js', import.meta.url).href;
const { SharedProcesses } = (await import(poolModule)) as typeof import('../../src/run/process-pool.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

/** What a start reports: a server that exited on its own, by the targets that opened it. */
interface StartHooks {
  readonly commandExited?: (targets: readonly string[]) => void;
}

/** How long a test waits for the app process to start: vitest's 1 s default is too short on a loaded machine. */
const PROCESS_POLL = { timeout: 5_000 };

describe('SharedProcesses', { timeout: 30_000 }, () => {
  let dir: string;
  let port: number;
  let url: string;
  let command: { readonly executable: string; readonly args: readonly string[]; readonly port: number };
  /** Actual processes, with each stop shared by the pool and teardown. */
  let started: AppProcesses[];
  /** Calls waiting on the pool, which may reject before their processes stop. */
  let starting: Promise<unknown>[];
  /** Actual starts, including the cleanup they await when aborted. */
  let launching: Promise<unknown>[];
  /** Aborts the starts a failed test left waiting. */
  let teardown: AbortController;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-shared-apps-'));
    started = [];
    starting = [];
    launching = [];
    teardown = new AbortController();
    writeStartupScripts(dir);
    port = await freePort();
    url = `http://127.0.0.1:${port}`;
    command = { executable: process.execPath, args: ['server.cjs', String(port)], port };
  });

  /** Stops both acquired processes and starts abandoned by their callers. */
  const stopProcesses = async () => {
    teardown.abort();
    await Promise.allSettled(starting);
    await Promise.allSettled(launching);
    for (const processes of started) await processes.stop(() => undefined);
  };

  afterEach(async () => {
    await stopProcesses();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * One config load, as a live session loads it: the `app` server, and one
   * target per page that needs it, named t0, t1, and so on.
   */
  const load = (options: ServerOptions, ...pages: string[]) => {
    const app = server(options);
    return resolveConfig(
      {
        services: { app },
        targets: (pages.length === 0 ? [url] : pages).map((page, index) => ({
          name: `t${index}`,
          engine: createFakeEngine({ platform: 'kiosk', app: { url: page } }).engine,
          needs: { app },
        })),
      },
      { projectRoot: dir, env: {} },
    );
  };

  /** Tracks the pool's actual starts and shares each stop with teardown. */
  const trackStarts = (pool: InstanceType<typeof SharedProcesses>): ProcessPool => ({
    acquire: (key, launch, signal) => pool.acquire(key, (scope, exited) => {
      const pending = launch(scope, exited).then((processes) => {
        let stopping: Promise<void> | undefined;
        const tracked: AppProcesses = { stop: (onFailure) => stopping ??= processes.stop(onFailure) };
        started.push(tracked);
        return tracked;
      });
      launching.push(pending);
      return pending;
    }, signal),
  });

  const start = (
    pool: InstanceType<typeof SharedProcesses>,
    config: ReturnType<typeof load>,
    name = 't0',
    signal: AbortSignal = new AbortController().signal,
    hooks: StartHooks = {},
  ) => {
    const services = config.services.filter((service) => config.targets.find((target) => target.name === name)?.needs.includes(service.name));
    const opening = trackStarts(pool).acquire(`${config.projectRoot}\0app`, (scope, exited) =>
      startServices(services, scope, new AbortController().signal, { starting: () => undefined, ready: () => undefined, stopFailed: () => undefined }, {
        runtime: {
          projectRoot: config.projectRoot,
          ci: false,
          env: process.env,
          onUnexpectedExit: () => {
            exited();
            hooks.commandExited?.([name]);
          },
        },
      }), AbortSignal.any([signal, teardown.signal]));
    starting.push(opening.catch(() => undefined));
    return opening;
  };

  const serving = async (): Promise<boolean> => fetch(url).then((response) => response.ok, () => false);

  /** A server whose SIGTERM handler can hold shutdown or record its project. */
  const shutdownCommand = (onStop: string) => {
    writeFileSync(path.join(dir, 'shutdown.cjs'), `
const fs = require('node:fs');
process.on('SIGTERM', () => { ${onStop} });
require('./server.cjs');
`);
    return { ...command, args: ['shutdown.cjs', String(port)] };
  };

  it('shares the server sessions on fresh loads both need, whatever page each opens', async () => {
    /** A fresh load of one config: t0 opens the app's root, t1 a page of it, on one command. */
    const config = () => load(command, url, `${url}/m`);
    const pool = new SharedProcesses();
    const first = await start(pool, config());
    const second = await start(pool, config(), 't1');
    const third = await start(pool, config());
    expect(startupLog(dir)).toBe('app\n');
    await first.stop(() => undefined);
    expect(await serving()).toBe(true);
    await third.stop(() => undefined);
    expect(await serving()).toBe(true);
    await second.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('waits for a process that is stopping before it starts it again', async () => {
    const config = load(command);
    const pool = new SharedProcesses();
    const first = await start(pool, config);
    const stopping = first.stop(() => undefined);
    const second = await start(pool, config);
    await stopping;
    expect(startupLog(dir)).toBe('app\napp\n');
    expect(await serving()).toBe(true);
    await second.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('starts a process afresh once it exits while sessions still hold it', async () => {
    writeFileSync(path.join(dir, 'crashing.cjs'), `
const fs = require('node:fs');
setInterval(() => { if (fs.existsSync('crash')) process.exit(1); }, 10);
require('./server.cjs');
`);
    const config = load({ ...command, args: ['crashing.cjs', String(port)] });
    const pool = new SharedProcesses();
    let reportExit!: (targets: readonly string[]) => void;
    const exited = new Promise<readonly string[]>((resolve) => { reportExit = resolve; });
    const first = await start(pool, config, 't0', undefined, { commandExited: (targets) => reportExit(targets) });
    const second = await start(pool, config);
    writeFileSync(path.join(dir, 'crash'), '');
    expect(await exited).toEqual(['t0']);
    rmSync(path.join(dir, 'crash'));
    // Both sessions still hold the dead process; the next one gets a live one.
    const third = await start(pool, config);
    expect(startupLog(dir)).toBe('app\napp\n');
    expect(await serving()).toBe(true);
    await first.stop(() => undefined);
    await second.stop(() => undefined);
    expect(await serving()).toBe(true);
    await third.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('stops the rest of a shared server process group on exit 0 before starting afresh', async () => {
    writeFileSync(path.join(dir, 'launcher.cjs'), `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['server.cjs', process.argv[2]], { stdio: 'ignore' });
child.unref();
setInterval(() => { if (fs.existsSync('exit-leader')) process.exit(0); }, 10);
`);
    const config = load({ ...command, args: ['launcher.cjs', String(port)] });
    const pool = new SharedProcesses();
    let reportExit!: (targets: readonly string[]) => void;
    const exited = new Promise<readonly string[]>((resolve) => { reportExit = resolve; });
    const first = await start(pool, config, 't0', undefined, { commandExited: (targets) => reportExit(targets) });
    expect(await serving()).toBe(true);
    writeFileSync(path.join(dir, 'exit-leader'), '');
    expect(await exited).toEqual(['t0']);
    // Wait for the pool to drain the exited leader's process group so the forked child stops.
    await pool.drained();
    expect(await serving()).toBe(false);
    rmSync(path.join(dir, 'exit-leader'));
    // Without stopping the orphaned child, a fresh start on the same port fails with APP_ALREADY_RUNNING.
    const second = await start(pool, config);
    expect(startupLog(dir)).toBe('app\napp\n');
    expect(await serving()).toBe(true);
    await first.stop(() => undefined);
    expect(await serving()).toBe(true);
    await second.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('keeps waiting on an earlier drain when a newer drain settles first on the same key', async () => {
    const pool = new SharedProcesses();
    let triggerExit!: () => void;
    let firstStopStarted!: () => void;
    const startedFirstStop = new Promise<void>((resolve) => {
      firstStopStarted = resolve;
    });
    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    let stopCalls = 0;
    const first = await pool.acquire(
      'app:join-drain',
      async (_scope, exited) => {
        triggerExit = exited;
        return {
          async stop() {
            stopCalls += 1;
            if (stopCalls === 1) {
              firstStopStarted();
              await firstStopGate;
            }
          },
        };
      },
      new AbortController().signal,
    );

    // Exited starts the slow drain (stop #1); releasing the hold starts a second, instant drain (stop #2) on the same key.
    triggerExit();
    await startedFirstStop;
    await first.stop(() => undefined);

    let secondStarts = 0;
    const second = pool.acquire(
      'app:join-drain',
      async () => {
        secondStarts += 1;
        return { stop: async () => undefined };
      },
      new AbortController().signal,
    );
    let drainedDone = false;
    const drained = pool.drained().then(() => { drainedDone = true; });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secondStarts).toBe(0);
    expect(drainedDone).toBe(false);

    releaseFirstStop();
    const held = await second;
    await drained;
    expect(secondStarts).toBe(1);
    expect(drainedDone).toBe(true);
    await held.stop(() => undefined);
  });

  it('keeps starting a shared process when the attempt that began it is aborted while another waits', async () => {
    const config = load(command);
    const pool = new SharedProcesses();
    const aborted = new AbortController();
    const first = start(pool, config, 't0', aborted.signal);
    const second = start(pool, config);
    aborted.abort();
    // The attempt that gave up stops waiting at once; the start goes on for the other.
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    await second;
    expect(await serving()).toBe(true);
    await (await second).stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('aborts a hung start once every attempt waiting on it gave up, stopping the process it started', async () => {
    // The server answers, but the readiness probe never does: the start hangs with the process up.
    const config = load({ ...command, readyUrl: 'http://127.0.0.1:1/', startupTimeout: 600_000 });
    const pool = new SharedProcesses();
    const cancel = new AbortController();
    const opening = start(pool, config, 't0', cancel.signal);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
    cancel.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    // Nobody holds the abandoned start, so the pool stops what it spawned.
    await Promise.allSettled(launching);
    expect(await serving()).toBe(false);
    // The next attempt starts it afresh rather than waiting on the abandoned start.
    const retry = new AbortController();
    const again = start(pool, config, 't0', retry.signal);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
    retry.abort();
    await expect(again).rejects.toMatchObject({ code: 'CANCELLED' });
    await Promise.allSettled(launching);
    expect(await serving()).toBe(false);
    expect(startupLog(dir)).toBe('app\napp\n');
  });

  it.skipIf(process.platform === 'win32')('waits for a stop already running in the pool when teardown begins', async () => {
    const stoppingFile = path.join(dir, 'stopping');
    const releaseFile = path.join(dir, 'release-stop');
    const config = load(shutdownCommand(`
      fs.writeFileSync('stopping', 'started');
      setInterval(() => { if (fs.existsSync('release-stop')) process.exit(0); }, 10);
    `));
    const first = await start(new SharedProcesses(), config);
    const stopping = first.stop(() => undefined);
    let cleaning: Promise<void> | undefined;
    try {
      await expect.poll(() => existsSync(stoppingFile), PROCESS_POLL).toBe(true);
      let cleaned = false;
      cleaning = stopProcesses().then(() => { cleaned = true; });
      // An HTTP round trip also lets a prematurely completed teardown finish its microtasks.
      expect(await serving()).toBe(true);
      expect(cleaned).toBe(false);
    } finally {
      writeFileSync(releaseFile, 'released');
      await stopping;
      await cleaning;
    }
    expect(await serving()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the project until shutdown completes in the actual afterEach hook', async ({ onTestFinished }) => {
    const evidence = mkdtempSync(path.join(os.tmpdir(), 'e2e-shared-apps-shutdown-'));
    const receipt = path.join(evidence, 'shutdown.json');
    onTestFinished(async () => {
      try {
        expect(await serving()).toBe(false);
        expect(existsSync(dir)).toBe(false);
        expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ projectExists: true });
      } finally {
        await stopProcesses();
        rmSync(dir, { recursive: true, force: true });
        rmSync(evidence, { recursive: true, force: true });
      }
    });
    const config = load({
      ...shutdownCommand(`setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ projectExists: fs.existsSync(${JSON.stringify(dir)}) }));
        process.exit(0);
      }, 100);`),
      readyUrl: 'http://127.0.0.1:1/',
    });
    void start(new SharedProcesses(), config);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
  });

  it('cancels a queued acquire immediately while an earlier stop is draining, without calling start', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    const first = await pool.acquire('app:queued', async () => ({ stop: () => firstStopGate }), new AbortController().signal);
    const stoppingFirst = first.stop(() => undefined);

    let secondStartCalls = 0;
    const cancel = new AbortController();
    const second = pool.acquire(
      'app:queued',
      async () => {
        secondStartCalls += 1;
        return { stop: async () => undefined };
      },
      cancel.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancel.abort();

    const outcome = await Promise.race([
      second.then(() => 'resolved', (cause: { code?: string }) => `rejected:${cause.code ?? 'unknown'}`),
      new Promise<string>((resolve) => setTimeout(() => resolve('still-blocked'), 250)),
    ]);

    releaseFirstStop();
    await stoppingFirst;
    await second.catch(() => undefined);
    await pool.drained();

    expect(outcome).toBe('rejected:CANCELLED');
    expect(secondStartCalls).toBe(0);
  });

  it('waits for stop and never double-stops when abort fires in the microtask right as start resolves', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    const cancel = new AbortController();
    let stopCalls = 0;
    let stopFinished = false;
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const held: AppProcesses = {
      async stop() {
        stopCalls += 1;
        if (stopCalls === 1) {
          await stopGate;
          stopFinished = true;
        }
      },
    };

    const pending = pool.acquire(
      'app:race',
      () => {
        queueMicrotask(() => cancel.abort());
        return held as unknown as Promise<AppProcesses>;
      },
      cancel.signal,
    );
    const releaseTimer = setTimeout(() => releaseStop(), 150);

    try {
      const proc = await pending;
      if (cancel.signal.aborted) {
        await proc.stop(() => undefined);
      }
    } catch {
      // Cancelled path waited for the abandoned stop.
    } finally {
      clearTimeout(releaseTimer);
      releaseStop();
    }

    expect(stopFinished).toBe(true);
    expect(stopCalls).toBe(1);
    await pool.drained();
  });

  it('stops a process whose start settled one microtask before the abort won the wait', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    const cancel = new AbortController();
    let stopCalls = 0;
    let resolveStart!: (held: AppProcesses) => void;
    const startGate = new Promise<AppProcesses>((resolve) => {
      resolveStart = resolve;
    });
    const pending = pool.acquire('app:late-race', () => startGate, cancel.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Registered after the pool's own wait on the start, so the abort lands right after the start settled.
    void startGate.then(() => cancel.abort());
    resolveStart({
      async stop() {
        stopCalls += 1;
      },
    });

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopCalls).toBe(1);

    let freshStarts = 0;
    const fresh = await pool.acquire(
      'app:late-race',
      async () => {
        freshStarts += 1;
        return { stop: async () => undefined };
      },
      new AbortController().signal,
    );
    await fresh.stop(() => undefined);
    expect(freshStarts).toBe(1);
    expect(stopCalls).toBe(1);
  });

  it('clears settled abandoned starts from draining so ephemeral keys are not retained', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    for (let index = 0; index < 3; index += 1) {
      const cancel = new AbortController();
      const pending = pool.acquire(
        `app:ephemeral-${index}`,
        async (scope) => {
          await new Promise<void>((resolve) => scope.addEventListener('abort', () => resolve(), { once: true }));
          return { stop: async () => undefined };
        },
        cancel.signal,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      cancel.abort();
      await pending.catch(() => undefined);
    }
    await pool.drained();
    const draining = Reflect.get(pool, 'draining') as Map<string, Promise<unknown>>;
    expect(draining.size).toBe(0);
  });
});
