import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReportSystemLoad } from '../../src/report/build.ts';
import { applyLoadWarning, ranUnstable, startSystemLoadMonitor } from '../../src/run/system-load.ts';
import type { SystemLoadMonitor, SystemLoadProbe } from '../../src/run/system-load.ts';

interface Reading {
  cpu?: number;
  lagMs?: number;
  memory?: number;
  /** Quota periods that passed and how many of them were throttled. */
  throttle?: readonly [periods: number, throttled: number];
}

/**
 * A scripted one-core machine: each `tick` advances the clock one interval
 * with the given readings. With `realReaders`, memory and throttling come
 * from the module's own readers instead of the script.
 */
function fakeMachine(overrides: Partial<SystemLoadProbe> = {}, realReaders = false) {
  let now = 0;
  let cpu = { idle: 0, total: 0 };
  let lagMs = 0;
  let memory: number | undefined;
  let throttle: { periods: number; throttled: number } | undefined;
  const loop = { enabled: false };
  const probe: Partial<SystemLoadProbe> = {
    platform: () => 'darwin',
    cpus: () => 8,
    cpuCoreTimes: () => [cpu],
    ...(realReaders
      ? {}
      : {
          memoryPercent: () => memory,
          cgroupThrottleCounts: () => (throttle === undefined ? undefined : new Map([['/sys/fs/cgroup', throttle]])),
        }),
    nowMs: () => now,
    createEventLoopMonitor: () => ({
      enable: () => {
        loop.enabled = true;
      },
      disable: () => {
        loop.enabled = false;
      },
      reset: () => {
        lagMs = 0;
      },
      p99Ms: () => lagMs,
    }),
    ...overrides,
  };
  const advance = (ms: number, reading: Reading = {}): void => {
    const busy = reading.cpu ?? 10;
    cpu = { idle: cpu.idle + (ms * (100 - busy)) / 100, total: cpu.total + ms };
    lagMs = reading.lagMs ?? 0;
    if ('memory' in reading) memory = reading.memory;
    if (reading.throttle !== undefined && throttle !== undefined) {
      throttle = { periods: throttle.periods + reading.throttle[0], throttled: throttle.throttled + reading.throttle[1] };
    }
    now += ms;
    vi.advanceTimersByTime(ms);
  };
  return {
    probe,
    loop,
    advance,
    tick: (reading: Reading = {}) => advance(1000, reading),
    start: (workers = 4): SystemLoadMonitor => startSystemLoadMonitor({ workers, probe }),
    /** Gives the machine a CPU quota with these cumulative counts. */
    setQuota: (periods: number, throttled: number) => {
      throttle = { periods, throttled };
    },
  };
}

/** A filesystem of `files`; any other path throws like a missing file. */
function filesystem(files: Record<string, string>): SystemLoadProbe['readText'] {
  return (file) => {
    const text = files[file];
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    return text;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('startSystemLoadMonitor', () => {
  it('reports peaks and the saturated share across samples', () => {
    const machine = fakeMachine();
    const monitor = machine.start();
    machine.tick({ cpu: 40, lagMs: 12.4 });
    machine.tick({ cpu: 95, lagMs: 30 });
    machine.tick({ cpu: 20, lagMs: 3 });
    machine.tick({ cpu: 50, lagMs: 260 });

    expect(monitor.stop()).toEqual({
      workers: 4,
      cpus: 8,
      samples: 4,
      saturatedPercent: 50,
      peakCpuPercent: 95,
      peakEventLoopDelayMs: 260,
    });
  });

  it('takes a closing sample only once enough active time elapsed', () => {
    const tooShort = fakeMachine();
    const tooShortMonitor = tooShort.start();
    tooShort.advance(200);
    expect(tooShortMonitor.stop()).toBeUndefined();

    const short = fakeMachine();
    const shortMonitor = short.start();
    short.advance(300, { cpu: 70 });
    expect(shortMonitor.stop()).toMatchObject({ samples: 1, peakCpuPercent: 70 });

    const tail = fakeMachine();
    const tailMonitor = tail.start();
    tail.tick({ cpu: 30 });
    tail.advance(400, { cpu: 80 });
    expect(tailMonitor.stop()).toMatchObject({ samples: 1, peakCpuPercent: 30 });

    const longTail = fakeMachine();
    const longTailMonitor = longTail.start();
    longTail.tick({ cpu: 30 });
    longTail.advance(600, { cpu: 80 });
    expect(longTailMonitor.stop()).toMatchObject({ samples: 2, peakCpuPercent: 80 });
  });

  it('stops once: disables the event-loop monitor, samples nothing after stop, and returns the same load', () => {
    const machine = fakeMachine();
    const monitor = machine.start(1);
    expect(machine.loop.enabled).toBe(true);
    for (const lagMs of [300, 300, 10]) machine.tick({ lagMs });
    const load = monitor.stop();
    expect(machine.loop.enabled).toBe(false);
    machine.tick({ cpu: 100 });
    machine.tick({ cpu: 100 });
    expect(load).toMatchObject({ samples: 3, saturatedPercent: 67, peakCpuPercent: 10 });
    expect(load).not.toHaveProperty('warning');
    expect(monitor.stop()).toEqual(load);
  });

  it('pauses sampling while held, takes no closing sample while held, and measures from a fresh baseline on release', () => {
    const machine = fakeMachine();
    const monitor = machine.start();
    machine.tick({ cpu: 20 });
    monitor.setHeld(true);
    machine.tick({ cpu: 100, lagMs: 900 });
    machine.tick({ cpu: 100, lagMs: 900 });
    monitor.setHeld(false);
    machine.tick({ cpu: 30 });
    expect(monitor.stop()).toEqual({
      workers: 4,
      cpus: 8,
      samples: 2,
      saturatedPercent: 0,
      peakCpuPercent: 30,
      peakEventLoopDelayMs: 0,
    });

    const stoppedHeld = fakeMachine();
    const stoppedHeldMonitor = stoppedHeld.start();
    stoppedHeld.tick({ cpu: 20 });
    stoppedHeldMonitor.setHeld(true);
    stoppedHeld.advance(5000, { cpu: 100 });
    expect(stoppedHeldMonitor.stop()).toMatchObject({ samples: 1, peakCpuPercent: 20 });
  });

  it('settles a long active stretch before a hold, skips a short one, and restarts the interval on release', () => {
    const machine = fakeMachine();
    const monitor = machine.start();
    machine.tick({ cpu: 20 });
    machine.advance(700, { cpu: 95 });
    monitor.setHeld(true);
    machine.advance(5000, { cpu: 100, lagMs: 900 });
    monitor.setHeld(false);
    // If the old interval still fired 300 ms into release, the 400 ms spike would register as a saturated sample.
    machine.advance(400, { cpu: 90 });
    machine.advance(600, { cpu: 10 });
    expect(monitor.stop()).toMatchObject({ samples: 3, peakCpuPercent: 95, saturatedPercent: 33, peakEventLoopDelayMs: 0 });

    const shortStretch = fakeMachine();
    const shortMonitor = shortStretch.start();
    shortStretch.tick({ cpu: 20 });
    shortStretch.advance(200, { cpu: 99 });
    shortMonitor.setHeld(true);
    expect(shortMonitor.stop()).toMatchObject({ samples: 1, peakCpuPercent: 20 });
  });

  it('reads no CPU when no CPU time passed, and clamps readings into range', () => {
    const machine = fakeMachine({ cpuCoreTimes: () => [{ idle: 0, total: 0 }] });
    const monitor = machine.start();
    machine.tick({ lagMs: -5, memory: 140 });
    machine.tick({ lagMs: Number.NaN, memory: -3 });
    expect(monitor.stop()).toMatchObject({
      peakCpuPercent: 0,
      peakEventLoopDelayMs: 0,
      peakMemoryPercent: 100,
    });
  });

  it('reads throttling as the share of quota periods throttled', () => {
    const machine = fakeMachine();
    machine.setQuota(100, 4);
    const monitor = machine.start();
    machine.tick({ throttle: [10, 1] });
    machine.tick({ throttle: [10, 3] });
    machine.tick({ throttle: [0, 0] });
    expect(monitor.stop()).toMatchObject({ samples: 3, peakCgroupThrottledPercent: 30, saturatedPercent: 33 });
  });

  it('omits load when no unit ever became active, and excludes boot and shutdown idle time', () => {
    const idleMachine = fakeMachine();
    const unstarted = startSystemLoadMonitor({ probe: idleMachine.probe });
    idleMachine.tick({ cpu: 100 });
    idleMachine.tick({ cpu: 100 });
    expect(unstarted.stop()).toBeUndefined();

    const activeMachine = fakeMachine();
    const monitor = startSystemLoadMonitor({ probe: activeMachine.probe });
    activeMachine.tick({ cpu: 100 });
    monitor.observeWorkers(1);
    activeMachine.tick({ cpu: 12 });
    monitor.observeWorkers(0);
    activeMachine.tick({ cpu: 100 });
    expect(monitor.stop()).toMatchObject({ workers: 1, samples: 1, peakCpuPercent: 12 });
  });

  it('carries short active stretches across unit boundaries without charging idle gaps', () => {
    const machine = fakeMachine();
    const monitor = startSystemLoadMonitor({ probe: machine.probe });
    for (let i = 0; i < 10; i += 1) {
      monitor.observeWorkers(1);
      machine.advance(200, { cpu: 100 });
      monitor.observeWorkers(0);
      machine.advance(500, { cpu: 0 });
    }
    const load = monitor.stop();
    expect(load).toMatchObject({ workers: 1, peakCpuPercent: 100, saturatedPercent: 100 });
    expect(load!.samples).toBeGreaterThanOrEqual(3);
  });
});

describe('a probe that throws', () => {
  const boom = (): never => {
    throw new Error('EACCES');
  };

  it('returns undefined without throwing when probes fail at start, on every sample, or on stop', () => {
    for (const probe of [{ createEventLoopMonitor: boom }, { cpuCoreTimes: boom }, { cpus: boom }] satisfies Partial<SystemLoadProbe>[]) {
      const machine = fakeMachine(probe);
      const monitor = machine.start();
      machine.tick();
      monitor.setHeld(true);
      monitor.setHeld(false);
      machine.tick();
      expect(monitor.stop()).toBeUndefined();
    }

    let broken = false;
    const machine = fakeMachine({
      cgroupThrottleCounts: () => {
        if (broken) throw new Error('EIO');
        return undefined;
      },
      createEventLoopMonitor: () => ({ enable: () => undefined, disable: boom, reset: () => undefined, p99Ms: () => 0 }),
    });
    const monitor = machine.start();
    broken = true;
    machine.tick();
    monitor.setHeld(true);
    monitor.setHeld(false);
    machine.tick();
    expect(monitor.stop()).toBeUndefined();
  });

  it('skips a sample whose reading fails and keeps the rest', () => {
    let calls = 0;
    const machine = fakeMachine({
      memoryPercent: () => {
        calls += 1;
        if (calls === 2) throw new Error('EIO');
        return 40;
      },
    });
    const monitor = machine.start();
    machine.tick({ cpu: 20 });
    machine.tick({ cpu: 99 });
    machine.tick({ cpu: 30 });
    // The failed sample's stretch folds into the next: (99 + 30) / 2.
    expect(monitor.stop()).toMatchObject({ samples: 2, peakCpuPercent: 65, peakMemoryPercent: 40 });
  });

  it('does not charge held time when the snapshot on resume fails', () => {
    let failNext = false;
    const machine = fakeMachine();
    const baseCpu = machine.probe.cpuCoreTimes!;
    machine.probe.cpuCoreTimes = () => {
      if (failNext) {
        failNext = false;
        throw new Error('transient read error');
      }
      return baseCpu();
    };
    const monitor = machine.start(1);
    monitor.observeWorkers(3);
    machine.tick({ cpu: 5 });
    monitor.setHeld(true);
    machine.advance(60_000, { cpu: 100 });
    failNext = true;
    monitor.setHeld(false);
    machine.tick({ cpu: 5 });
    machine.tick({ cpu: 5 });
    expect(monitor.stop()).toMatchObject({ workers: 3, samples: 2, peakCpuPercent: 5 });
  });
});

describe('applyLoadWarning', () => {
  /** Runs one monitor over the readings, stops it, and judges the load. */
  function judge(readings: readonly Reading[], unstable: boolean, workers = 4): ReportSystemLoad | undefined {
    const machine = fakeMachine();
    machine.setQuota(0, 0);
    const monitor = machine.start(workers);
    for (const reading of readings) machine.tick(reading);
    const load = monitor.stop();
    return load === undefined ? undefined : applyLoadWarning(load, unstable);
  }

  it('warns an unstable run on saturation, sharp stalls, memory peaks, or throttling, and adapts advice to worker count', () => {
    const quarterSaturated = [{ cpu: 95 }, { cpu: 20 }, { cpu: 20 }, { cpu: 20 }];
    expect(judge(quarterSaturated, true)?.warning).toBe(
      'runner ran near capacity (CPU 95%; saturated 25% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    );
    expect(judge([{ cpu: 95 }], true)?.warning).toBeUndefined();

    expect(judge([{ lagMs: 520 }], true)?.warning).toBe(
      'runner ran near capacity (event-loop lag 520ms), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    );
    expect(judge([{ lagMs: 499 }], true)?.warning).toBeUndefined();

    expect(judge([{ memory: 92 }], true, 1)?.warning).toBe(
      'runner ran near capacity (memory 92%), which can cause timeouts and flakes; try sharding or a larger runner',
    );
    expect(judge([{ memory: 91 }], true)?.warning).toBeUndefined();

    const throttled: Reading[] = [{ throttle: [10, 3] }, { throttle: [10, 0] }, { throttle: [10, 0] }, { throttle: [10, 0] }, { throttle: [10, 0] }];
    expect(judge(throttled, true)?.warning).toBe(
      'runner ran near capacity (cgroup CPU throttled 30%; saturated 20% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    );
    expect(judge(throttled.slice(0, 1), true)?.warning).toBeUndefined();
    expect(judge([{ throttle: [100, 29] }, {}, {}, {}, {}], true)?.warning).toBeUndefined();
  });

  it('warns a green run only on sustained pressure or extreme memory', () => {
    const sustained = [{ cpu: 96, memory: 91 }, { cpu: 92, lagMs: 300, memory: 50 }, { cpu: 40 }];
    expect(judge(sustained, false)?.warning).toBe(
      'runner ran near capacity (CPU 96%, memory 91%, event-loop lag 300ms; saturated 67% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    );
    expect(judge(sustained.slice(0, 2), false)?.warning).toBeUndefined();
    expect(judge([{ cpu: 96 }, { cpu: 40 }, { cpu: 40 }], false)?.warning).toBeUndefined();
    expect(judge([{ memory: 95 }, { memory: 50 }, { memory: 50 }], false)?.warning).toBe(
      'runner ran near capacity (memory 95%; saturated 33% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    );
    expect(judge([{ cpu: 85, lagMs: 200, memory: 80 }, { cpu: 85 }, { cpu: 85 }], true)?.warning).toBeUndefined();
  });
});

describe('ranUnstable', () => {
  const attempt = (status: 'passed' | 'failed' | 'timed-out' | 'interrupted', index = 0) => ({ index, status });

  it('flags failures, timeouts, flakes, retries, and RUN_TIMEOUT as unstable, but not passes, skips, or user interrupts', () => {
    expect(ranUnstable([{ status: 'failed', attempts: [attempt('failed')] }])).toBe(true);
    expect(ranUnstable([{ status: 'timed-out', attempts: [attempt('timed-out')] }])).toBe(true);
    expect(ranUnstable([{ status: 'flaky', attempts: [attempt('failed'), attempt('passed', 1)] }])).toBe(true);
    expect(ranUnstable([{ status: 'passed', attempts: [attempt('passed'), attempt('passed', 1)] }])).toBe(true);
    expect(ranUnstable([{ status: 'passed', attempts: [attempt('timed-out')] }])).toBe(true);
    expect(ranUnstable([{ status: 'interrupted', attempts: [attempt('interrupted')] }], [{ code: 'RUN_TIMEOUT' }])).toBe(true);

    expect(ranUnstable([{ status: 'passed', attempts: [attempt('passed')] }, { status: 'skipped', attempts: [] }])).toBe(false);
    expect(ranUnstable([{ status: 'interrupted', attempts: [attempt('interrupted')] }], [{ code: 'INTERRUPTED' }])).toBe(false);
  });
});

describe('default probe on Linux', () => {
  /** A monitor over `files` that ticks once before `stop`, mutating `files` in `between` first. */
  function sampleWith(files: Record<string, string>, between: (files: Record<string, string>) => void = () => undefined, extra: Partial<SystemLoadProbe> = {}) {
    const machine = fakeMachine({ platform: () => 'linux', readText: filesystem(files), ...extra }, true);
    const monitor = machine.start();
    between(files);
    machine.tick();
    return monitor.stop();
  }

  it('reads cgroup v2 memory (excluding inactive file cache) and quota throttling from /proc/self/cgroup', () => {
    const dir = '/sys/fs/cgroup/system.slice/runner.service';
    const load = sampleWith(
      {
        '/proc/self/cgroup': '0::/system.slice/runner.service\n',
        [`${dir}/memory.max`]: '1000\n',
        [`${dir}/memory.current`]: '950\n',
        [`${dir}/memory.stat`]: 'anon 300\nfile 650\ninactive_file 150\nactive_file 500\n',
        [`${dir}/cpu.max`]: '200000 100000\n',
        [`${dir}/cpu.stat`]: 'usage_usec 100\nnr_periods 10\nnr_throttled 0\nthrottled_usec 0\n',
        '/proc/meminfo': 'MemTotal: 1000 kB\nMemAvailable: 900 kB\n',
      },
      (files) => {
        files[`${dir}/cpu.stat`] = 'usage_usec 100\nnr_periods 20\nnr_throttled 4\nthrottled_usec 400000\n';
      },
    );
    expect(load).toMatchObject({ peakMemoryPercent: 80, peakCgroupThrottledPercent: 40 });
  });

  it('tracks CPU throttling across quota-bearing cgroup v2 ancestors and ignores unlimited quotas', () => {
    const unlimited = sampleWith(
      {
        '/proc/self/cgroup': '0::/job\n',
        '/sys/fs/cgroup/job/cpu.max': 'max 100000\n',
        '/sys/fs/cgroup/job/cpu.stat': 'nr_periods 0\nnr_throttled 0\n',
        '/sys/fs/cgroup/cpu.stat': 'nr_periods 0\nnr_throttled 0\n',
      },
      (files) => {
        files['/sys/fs/cgroup/job/cpu.stat'] = 'nr_periods 10\nnr_throttled 9\n';
      },
    );
    expect(unlimited).not.toHaveProperty('peakCgroupThrottledPercent');

    const parentBound = sampleWith(
      {
        '/proc/self/cgroup': '0::/parent/job\n',
        '/sys/fs/cgroup/parent/job/cpu.max': 'max 100000\n',
        '/sys/fs/cgroup/parent/job/cpu.stat': 'nr_periods 0\nnr_throttled 0\n',
        '/sys/fs/cgroup/parent/cpu.max': '50000 100000\n',
        '/sys/fs/cgroup/parent/cpu.stat': 'nr_periods 100\nnr_throttled 10\n',
      },
      (files) => {
        files['/sys/fs/cgroup/parent/cpu.stat'] = 'nr_periods 110\nnr_throttled 16\n';
      },
    );
    expect(parentBound).toMatchObject({ peakCgroupThrottledPercent: 60 });

    const bothQuotas = sampleWith(
      {
        '/proc/self/cgroup': '0::/parent/job\n',
        '/sys/fs/cgroup/parent/job/cpu.max': '200000 100000\n',
        '/sys/fs/cgroup/parent/job/cpu.stat': 'nr_periods 10\nnr_throttled 0\n',
        '/sys/fs/cgroup/parent/cpu.max': '100000 100000\n',
        '/sys/fs/cgroup/parent/cpu.stat': 'nr_periods 10\nnr_throttled 0\n',
      },
      (files) => {
        files['/sys/fs/cgroup/parent/job/cpu.stat'] = 'nr_periods 20\nnr_throttled 0\n';
        files['/sys/fs/cgroup/parent/cpu.stat'] = 'nr_periods 20\nnr_throttled 9\n';
      },
    );
    expect(bothQuotas).toMatchObject({ peakCgroupThrottledPercent: 90 });
  });

  it('takes the fullest memory pressure across cgroup v2 ancestors, mount root fallback, and /proc/meminfo', () => {
    const gib = 1024 * 1024 * 1024;
    expect(
      sampleWith({
        '/proc/self/cgroup': '0::/job\n',
        '/sys/fs/cgroup/job/memory.max': `${32 * gib}\n`,
        '/sys/fs/cgroup/job/memory.current': `${2 * gib}\n`,
        '/proc/meminfo': 'MemTotal:        8000000 kB\nMemAvailable:     160000 kB\n',
      }),
    ).toMatchObject({ peakMemoryPercent: 98 });

    expect(
      sampleWith({
        '/proc/self/cgroup': '0::/parent/job\n',
        '/sys/fs/cgroup/parent/job/memory.max': 'max\n',
        '/sys/fs/cgroup/parent/job/memory.current': '500\n',
        '/sys/fs/cgroup/parent/memory.max': '1000\n',
        '/sys/fs/cgroup/parent/memory.current': '980\n',
        '/sys/fs/cgroup/memory.max': '100000\n',
        '/sys/fs/cgroup/memory.current': '10000\n',
        '/proc/meminfo': 'MemTotal: 1000 kB\nMemAvailable: 900 kB\n',
      }),
    ).toMatchObject({ peakMemoryPercent: 98 });

    const fallback = sampleWith({
      '/proc/self/cgroup': '0::/\n',
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.current': '123\n',
      '/proc/meminfo': 'MemTotal:       16000000 kB\nMemFree:  1000000 kB\nMemAvailable:    4000000 kB\n',
    });
    expect(fallback).toMatchObject({ peakMemoryPercent: 75 });
    expect(fallback).not.toHaveProperty('peakCgroupThrottledPercent');

    expect(
      sampleWith({
        '/sys/fs/cgroup/memory.max': '1000\n',
        '/sys/fs/cgroup/memory.current': '250\n',
      }),
    ).toMatchObject({ peakMemoryPercent: 25 });
  });

  it('reads cgroup v1 memory (excluding inactive file cache) and quota throttling, ignoring -1 quotas', () => {
    const mb = 1024 * 1024;
    const load = sampleWith(
      {
        '/proc/self/cgroup': '12:memory:/docker/abc\n11:cpu,cpuacct:/docker/abc\n1:name=systemd:/docker/abc\n',
        '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${100 * mb}\n`,
        '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${95 * mb}\n`,
        '/sys/fs/cgroup/memory/memory.stat': `cache ${80 * mb}\ninactive_file ${1 * mb}\ntotal_inactive_file ${70 * mb}\n`,
        '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us': '50000\n',
        '/sys/fs/cgroup/cpu,cpuacct/cpu.stat': 'nr_periods 10\nnr_throttled 2\nthrottled_time 0\n',
      },
      (files) => {
        files['/sys/fs/cgroup/cpu,cpuacct/cpu.stat'] = 'nr_periods 20\nnr_throttled 7\nthrottled_time 500000000\n';
      },
      { memoryBytes: () => ({ free: 0, total: 1000 * mb }) },
    );
    expect(load).toMatchObject({ peakMemoryPercent: 25, peakCgroupThrottledPercent: 50 });

    const unlimited = sampleWith({
      '/proc/self/cgroup': '11:cpu,cpuacct:/\n',
      '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us': '-1\n',
      '/sys/fs/cgroup/cpu,cpuacct/cpu.stat': 'nr_periods 10\nnr_throttled 2\n',
    });
    expect(unlimited).not.toHaveProperty('peakCgroupThrottledPercent');
  });

  it('takes the fullest binding cgroup v1 ancestor limit and ignores unlimited or above-host limits', () => {
    const ancestor = sampleWith(
      {
        '/proc/self/cgroup': '12:memory:/parent/job\n',
        '/sys/fs/cgroup/memory/parent/job/memory.limit_in_bytes': '9223372036854771712\n',
        '/sys/fs/cgroup/memory/parent/job/memory.usage_in_bytes': '900\n',
        '/sys/fs/cgroup/memory/parent/memory.limit_in_bytes': '1000\n',
        '/sys/fs/cgroup/memory/parent/memory.usage_in_bytes': '900\n',
        '/sys/fs/cgroup/memory/parent/memory.stat': 'total_inactive_file 100\n',
      },
      () => undefined,
      { memoryBytes: () => ({ free: 0, total: 10_000 }) },
    );
    expect(ancestor).toMatchObject({ peakMemoryPercent: 80 });

    const files = {
      '/proc/self/cgroup': '4:memory:/\n',
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': '1048576\n',
      '/proc/meminfo': 'MemTotal: 2000 kB\nMemAvailable: 1000 kB\n',
    };
    expect(sampleWith({ ...files, '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n' })).toMatchObject({ peakMemoryPercent: 50 });
    expect(
      sampleWith({ ...files, '/sys/fs/cgroup/memory/memory.limit_in_bytes': '2097152\n' }, () => undefined, { memoryBytes: () => ({ free: 0, total: 1048576 }) }),
    ).toMatchObject({ peakMemoryPercent: 50 });
  });

  describe('CPU affinity', () => {
    /** Four cores, of which `busy` ran flat out for one interval, pinned by `allowed`. */
    function cpuWith(allowed: string | undefined, busy: readonly number[]): number | undefined {
      let elapsed = 0;
      const files: Record<string, string> = allowed === undefined ? {} : { '/proc/self/status': `Name:\tnode\nCpus_allowed_list:\t${allowed}\n` };
      const machine = fakeMachine(
        {
          platform: () => 'linux',
          readText: filesystem(files),
          cpuCoreTimes: () => [0, 1, 2, 3].map((core) => ({ idle: busy.includes(core) ? 0 : elapsed, total: elapsed })),
        },
        true,
      );
      const monitor = machine.start();
      elapsed = 1000;
      machine.tick();
      return monitor.stop()?.peakCpuPercent;
    }

    it('reads only allowed cores from Cpus_allowed_list, falling back to all cores when unavailable', () => {
      expect(cpuWith('0-1', [2, 3])).toBe(0);
      expect(cpuWith('0-1', [0, 1])).toBe(100);
      expect(cpuWith('0-1,4-5', [0, 1])).toBe(100);
      expect(cpuWith('3', [3])).toBe(100);
      expect(cpuWith(undefined, [2, 3])).toBe(50);
      expect(cpuWith('8-9', [2, 3])).toBe(50);
    });

    it('matches Cpus_allowed_list against kernel CPU ids from /proc/stat when online CPUs are sparse', () => {
      const files: Record<string, string> = {
        '/proc/self/status': 'Name:\tnode\nCpus_allowed_list:\t2\n',
        '/proc/stat': [
          'cpu  0 0 0 0 0 0 0 0',
          'cpu0 0 0 0 100 0 0 0 0',
          'cpu2 0 0 0 100 0 0 0 0',
          'cpu3 0 0 0 100 0 0 0 0',
        ].join('\n'),
      };
      const machine = fakeMachine({ platform: () => 'linux', readText: filesystem(files) }, true);
      // Remove the scripted cpuCoreTimes override so the real Linux /proc/stat reader runs.
      delete machine.probe.cpuCoreTimes;
      const monitor = machine.start();
      // cpu2 is 100% busy while cpu0 and cpu3 are idle; a dense array index would read cpu3 instead.
      files['/proc/stat'] = [
        'cpu  100 0 0 200 0 0 0 0',
        'cpu0 0 0 0 200 0 0 0 0',
        'cpu2 100 0 0 100 0 0 0 0',
        'cpu3 0 0 0 200 0 0 0 0',
      ].join('\n');
      machine.tick();
      expect(monitor.stop()?.peakCpuPercent).toBe(100);
    });
  });
});

describe('default probe off Linux', () => {
  /** Samples once on the given platform with the real memory readers. */
  function sampleOn(platform: NodeJS.Platform, extra: Partial<SystemLoadProbe> = {}): ReportSystemLoad | undefined {
    const readText = vi.fn((file: string): string => {
      throw new Error(`unexpected read ${file}`);
    });
    const machine = fakeMachine({ platform: () => platform, readText, ...extra }, true);
    const monitor = machine.start();
    machine.tick();
    expect(readText).not.toHaveBeenCalled();
    return monitor.stop();
  }

  it('reports memory from os totals on Windows and omits it on macOS without touching /proc', () => {
    const mac = sampleOn('darwin');
    expect(mac).not.toHaveProperty('peakMemoryPercent');
    expect(mac).not.toHaveProperty('peakCgroupThrottledPercent');

    const win = sampleOn('win32', { memoryBytes: () => ({ free: 3 * 2 ** 30, total: 16 * 2 ** 30 }) });
    expect(win?.peakMemoryPercent).toBe(81);
    expect(win).not.toHaveProperty('peakCgroupThrottledPercent');
  });

  it('samples the real machine with no probe at all', () => {
    const monitor = startSystemLoadMonitor({ workers: 2, intervalMs: 10 });
    vi.advanceTimersByTime(30);
    const load = monitor.stop();
    expect(load?.samples).toBeGreaterThanOrEqual(1);
    expect(load?.cpus).toBeGreaterThanOrEqual(1);
    expect(load?.peakCpuPercent).toBeGreaterThanOrEqual(0);
    expect(load?.peakCpuPercent).toBeLessThanOrEqual(100);
  });
});
