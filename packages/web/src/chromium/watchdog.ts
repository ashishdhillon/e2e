/**
 * Ends a browser its worker can no longer end. The browser leads a process
 * group of its own and is driven over `--remote-debugging-pipe`; a worker the
 * runner kills with SIGKILL runs no exit hook, and helper processes or the
 * temporary profile directory could stay behind. This process holds a pipe
 * from the worker on its stdin instead. When the pipe closes without a word,
 * the worker is gone: it kills the browser's process group and removes the
 * profile. It imports nothing but Node's own modules, so it starts fast and
 * from the source as well as the build.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Said by the worker once it closed the browser and removed the profile: nothing is left to do. */
const RELEASED = 'released';
/** Said by the worker when the browser exited on its own: its process id may name another process later, so only the profile is left to remove. */
const EXITED = 'exited';

/** This module's entry point: the built `.js`, or the source when run from `src`. */
const ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './watchdog.ts' : './watchdog.js', import.meta.url));

/** What the worker tells the watchdog of one browser. */
export interface Watchdog {
  /** The browser exited on its own; the watchdog no longer kills its process id. */
  exited(): void;
  /** The worker closed the browser and removed its profile; the watchdog exits. */
  release(): void;
}

/** Starts the watchdog of the browser at `pid`, whose profile is `profile`. */
export function startWatchdog(pid: number, profile: string): Watchdog {
  // A group of its own, so a runner that kills the worker's group does not take the watchdog with it.
  const child: ChildProcess = spawn(process.execPath, [ENTRY, String(pid), profile], { stdio: ['pipe', 'ignore', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
  child.on('error', () => undefined);
  child.stdin?.on('error', () => undefined);
  const say = (word: string): void => {
    if (child.stdin?.writable === true) child.stdin.write(`${word}\n`);
  };
  return {
    exited: () => say(EXITED),
    release: () => {
      say(RELEASED);
      child.stdin?.end();
    },
  };
}

/** Result of inspecting when `pid` started: its start timestamp, `'gone'` when no process holds `pid`, or `'unknown'` when lookup failed. */
type ProcessStart = { readonly state: 'running'; readonly started: string } | { readonly state: 'gone' } | { readonly state: 'unknown' };

/**
 * When the process `pid` started, `'gone'` when no such process runs, or
 * `'unknown'` when its start cannot be verified. A different start time means
 * the PID was reused.
 */
function startedAt(pid: number): ProcessStart {
  if (process.platform === 'linux') {
    try {
      // The fields after the command's closing parenthesis; the start time is the stat file's 22nd field.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return started ? { state: 'running', started } : { state: 'unknown' };
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? { state: 'gone' } : { state: 'unknown' };
    }
  }
  const options = { encoding: 'utf8', timeout: 5_000, windowsHide: true } as const;
  const answer = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], options)
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], options);
  if (answer.error !== undefined || answer.status === null) return { state: 'unknown' };
  const started = answer.status === 0 ? answer.stdout.trim() : '';
  if (started !== '') return { state: 'running', started };
  // On POSIX, `ps -p <pid>` exits 1 (or 0 with empty stdout) when no process holds that PID.
  if (process.platform !== 'win32' && (answer.status === 0 || answer.status === 1)) return { state: 'gone' };
  return { state: 'unknown' };
}

/**
 * Kills the browser's process group (on Windows, its process tree). The group
 * is the browser's while any process in it lives: its id names no other
 * process until the whole group is gone. So the group's leader is never
 * killed alone, since its id may by then name another process.
 */
export function killGroup(pid: number): boolean {
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 }).status === 0;
  }
  try {
    return process.kill(-pid, 'SIGKILL');
  } catch {
    return false;
  }
}

/** Waits on stdin, then cleans up after a worker that went away without releasing the browser. */
function watch(pid: number, profile: string): void {
  // Read first, while the browser that was just spawned is surely the process at `pid`.
  const initial = startedAt(pid);
  const browserStarted = initial.state === 'running' ? initial.started : undefined;
  let released = false;
  let exited = false;
  let heard = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    heard += chunk;
    const lines = heard.split('\n');
    heard = lines.pop() ?? '';
    for (const line of lines) {
      if (line === RELEASED) released = true;
      if (line === EXITED) exited = true;
    }
  });
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    if (!released) {
      // The worker may have died before it could report an exit and the PID may have been reused.
      // Never kill without a verified start time; on POSIX a gone leader cannot have been reused while its helpers still hold the process group.
      if (!exited && browserStarted !== undefined) {
        const now = startedAt(pid);
        const sameProcess = now.state === 'running' && now.started === browserStarted;
        const goneLeaderHelpers = process.platform !== 'win32' && now.state === 'gone';
        if (sameProcess || goneLeaderHelpers) killGroup(pid);
      }
      // The browser's helpers can hold files for a moment after the kill.
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    process.exit(0);
  };
  process.stdin.once('end', finish);
  process.stdin.once('error', finish);
  process.stdin.resume();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pid = Number(process.argv[2]);
  const profile = process.argv[3];
  if (!Number.isInteger(pid) || pid <= 0 || profile === undefined || profile === '') process.exit(2);
  watch(pid, profile);
}
