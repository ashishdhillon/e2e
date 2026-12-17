/** Child-process `UnitRunner`: spawn, messaging, exit tracking. */

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WARNED_TSCONFIGS_ENV, warnedTsconfigs } from '../../config/tsconfig.ts';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { onBun } from '../../internal/runtime.ts';
import type { HostReservation, ReserveHost } from '@e2e-dev/core/lib/run/reservations';
import type { RunServices, ServiceReply } from '../services.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from '../unit-runner.ts';
import type {
  ChildProcessInbound,
  ChildProcessOutbound,
  MainToWorker,
  WorkerBootstrap,
} from './protocol.ts';

/**
 * Resolves the worker entry for both src (vitest, .ts) and dist (.js)
 * layouts. From source, e2e's own loader is registered before the entry
 * loads (`config/register.ts`): Node.js strips types but does not compile
 * the rest of TypeScript.
 */
function resolveEntry(): { path: string; execArgv: string[] } {
  const js = fileURLToPath(new URL('./entry.js', import.meta.url));
  if (existsSync(js)) return { path: js, execArgv: [] };
  const ts = fileURLToPath(new URL('./entry.ts', import.meta.url));
  if (existsSync(ts)) {
    return { path: ts, execArgv: ['--import', new URL('../../config/register.ts', import.meta.url).href] };
  }
  throw new InfrastructureError('WORKER_ENTRY_MISSING', 'e2e worker entry module not found');
}

/**
 * Browser protocol traffic creates short-lived objects. On large hosts V8
 * can grow each worker's two semi-spaces to 64 MiB apiece. At 1 GiB or
 * less, Node 22 can already default to less than 8 MiB per semi-space.
 */
function workerExecArgv(env: NodeJS.ProcessEnv, loader: string[]): string[] {
  if (onBun || /--max[-_](?:semi[-_]space|heap)[-_]size/.test(env.NODE_OPTIONS ?? '')) return loader;
  // An unlimited Linux cgroup can report a limit larger than physical RAM.
  const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  return memory <= 1024 ** 3 ? loader : ['--max-semi-space-size=8', ...loader];
}

/** Run-wide settings every child-process worker boots with. */
export type ChildProcessSpawnOptions = Omit<WorkerBootstrap, 'targetName' | 'workerSlot' | 'resource' | 'services'> & {
  /** The environment every worker process is spawned with. */
  readonly env: NodeJS.ProcessEnv;
  /** The entry of what the target's engine prepared that the worker in `workerSlot` starts with; see `WorkerBootstrap.resource`. */
  readonly resourceFor: (targetName: string, workerSlot: number) => WorkerBootstrap['resource'];
  readonly reserveHost: ReserveHost;
  /** The started services a target's workers see, and the handler of their calls to a service function. */
  readonly servicesFor: (targetName: string) => Pick<RunServices, 'wire' | 'call'>;
  /** All configured target names in the run, so cross-target `launch({ target })` gets each destination's started services. */
  readonly targetNames?: readonly string[] | undefined;
};

/** Creates the spawn factory the scheduler uses for child-process execution. */
export function childProcessSpawner(options: ChildProcessSpawnOptions): SpawnUnitRunner {
  const { env, resourceFor, servicesFor, targetNames, reserveHost, ...bootstrap } = options;
  return (targetName, workerSlot, events) => {
    const services = servicesFor(targetName);
    const others = (targetNames ?? []).filter((name) => name !== targetName);
    const targetServices = others.length === 0
      ? undefined
      : Object.fromEntries(others.map((name) => [name, servicesFor(name).wire]));
    return new ChildProcessRunner(
      { ...bootstrap, targetName, workerSlot, services: services.wire, ...(targetServices === undefined ? {} : { targetServices }), resource: resourceFor(targetName, workerSlot) },
      { projectRoot: bootstrap.projectRoot, env, callService: (call, args, target) => servicesFor(target ?? targetName).call(call, args), reserveHost },
      events,
    );
  };
}

/** One live worker process bound to a single target. */
class ChildProcessRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private readonly child: ChildProcess;
  private exited = false;

  constructor(
    bootstrap: WorkerBootstrap,
    spawn: Pick<ChildProcessSpawnOptions, 'projectRoot' | 'env' | 'reserveHost'> & {
      readonly callService: (call: number, args: string, target?: string) => Promise<ServiceReply>;
    },
    events: UnitRunnerEvents,
  ) {
    const entry = resolveEntry();
    this.child = fork(entry.path, [], {
      cwd: spawn.projectRoot,
      execArgv: workerExecArgv(spawn.env, entry.execArgv),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      // Collecting read the project's tsconfig.json files first; the worker warns only about ones it reaches on its own.
      env: { ...spawn.env, [WARNED_TSCONFIGS_ENV]: warnedTsconfigs() },
    });
    const hosts = new Map<number, HostReservation>();
    this.child.on('message', (message) => {
      const outbound = message as ChildProcessOutbound;

      if (outbound.type === 'reserve-host') {
        const { id, engine, target } = outbound;
        const host = spawn.reserveHost(engine, target);
        hosts.set(id, host);
        void host.ready.then((held) => {
          if (hosts.has(id)) this.post({ type: 'host-ready', id, held });
        });
        return;
      }
      if (outbound.type === 'commit-host') {
        hosts.get(outbound.id)?.commit(outbound.allocation);
        return;
      }
      if (outbound.type === 'release-host') {
        hosts.get(outbound.id)?.release();
        hosts.delete(outbound.id);
        return;
      }
      if (outbound.type !== 'service-call') {
        events.onMessage(outbound);

        return;
      }

      // Handle service calls directly in the runner process so they don't reach the scheduler.
      void spawn
        .callService(outbound.call, outbound.args, outbound.target)
        .then((reply) => this.post({ type: 'service-reply', requestId: outbound.requestId, reply }));
    });
    this.exit = new Promise<void>((resolve) => {
      // 'close', not 'exit': it fires once the IPC channel has drained, so
      // every message the worker sent (its shutdown-done included) has been
      // delivered before the scheduler treats the worker as gone.
      this.child.once('close', (code, signal) => {
        this.exited = true;
        // A crashed worker may still hold a turn to provision, or a live device.
        for (const host of hosts.values()) host.release();
        hosts.clear();
        events.onExit(`code ${String(code)}, signal ${String(signal)}`, signal);
        resolve();
      });
    });
    // Spawn failures surface through the close event. A send the channel
    // could not take reports here too, on the next tick and once per send.
    this.child.on('error', () => undefined);
    this.post({ type: 'bootstrap', bootstrap });
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    this.post(message);
  }

  private post(message: ChildProcessInbound): void {
    // The channel closes ahead of the process: a send after `disconnect`
    // would not arrive, and would raise an error event instead.
    if (this.exited || !this.child.connected) return;
    try {
      this.child.send(message);
    } catch {
      // channel already closed; the exit event handles cleanup
    }
  }

  kill(): void {
    if (!this.exited) this.child.kill('SIGKILL');
  }
}
