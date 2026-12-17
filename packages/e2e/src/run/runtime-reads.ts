/**
 * The local request paths and project files a process uses at runtime, for the result cache
 * (`resultCache`): a test worker, or an app command the runner starts,
 * notes each file it reads, each directory it lists, each path whose
 * metadata it reads, probes, or writes, and each module Node loads, by its
 * project-relative path. So a file a page reads with `fs` counts for the
 * tests that ran while it was read, even when another page imports it.
 * Installed only in a child process of a run with the cache: the worker
 * installs it once it loads the config, before any test file, and an app
 * command preloads `runtime-reads-preload.ts` through `NODE_OPTIONS`.
 *
 * Only builtins are imported here, since the app preloads this module.
 * Installs and build output are the dependency analysis's, so
 * `node_modules`, `.git`, and `.next` are left out. Nothing is read here:
 * what each path holds is hashed by the runner, which checks every path it
 * is given. A failure to note a path never changes what the call does.
 */

import { subscribe } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { ClientRequest } from 'node:http';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

/** The environment variable that names the project root to an app command's preload. */
export const RUNTIME_READS_ROOT_ENV = 'E2E_RUNTIME_READS_ROOT';

/** The environment variable that names the directory an app command's preload writes its reads into. */
export const RUNTIME_READS_DIR_ENV = 'E2E_RUNTIME_READS_DIR';

/**
 * How a process used a path: read a file, listed a directory or the whole
 * tree below it, read its metadata, probed whether it is there, wrote it,
 * loaded it as a module, or matched a glob in it, which names no path the
 * runner can fingerprint.
 */
export type RuntimeReadKind = 'read' | 'list' | 'tree' | 'stat' | 'probe' | 'write' | 'module' | 'glob' | 'request';

/** Installs, the repository, and Next.js build output: never a runtime input. */
const NOISE_SEGMENT = /(?:^|\/)(?:node_modules|\.git|\.next)(?:\/|$)/u;

/** The `fs` functions that take a path first, by what they do with it; `rename`, `copyFile`, `cp`, `symlink`, and `link` write their second. */
const FUNCTIONS = {
  read: ['readFile', 'createReadStream'],
  list: ['readdir', 'opendir'],
  stat: ['stat', 'lstat'],
  probe: ['access', 'exists'],
  write: ['writeFile', 'appendFile', 'createWriteStream', 'mkdir', 'rm', 'rmdir', 'unlink', 'truncate', 'rename', 'copyFile', 'cp', 'symlink', 'link'],
  glob: ['glob'],
} as const;

/** The file the runner makes in an app command's log directory, which the app removes once it fails to note a path. */
export const RUNTIME_READS_SENTINEL = 'observing';

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC;

/** The first time this process noted each `<kind>:<path>`. */
const noted = new Map<string, number>();

let installed = false;

/** Set once this process failed to install or to note a path, so what it noted is not all it used. */
let failed = false;

/** Each `<kind>:<path>` this process noted since `observeReads`, sorted, or undefined when it was not installed or failed to note one. */
export function observedReads(): string[] | undefined {
  return installed && !failed ? [...noted.keys()].toSorted() : undefined;
}

/**
 * Wraps the path-taking functions of `fs` and `fs/promises`, and hooks
 * module loading, so each use of a path inside `root` and outside the
 * directories `ignored` is noted once, before it runs, with `sink` told of
 * each new one. What a module load reads is the load's, not a read. Once
 * per process. The first failure to install or to note a path, a throwing
 * `sink` included, calls `onFailure` once and is never thrown, since the
 * process must behave as it would without this.
 */
export function observeReads(root: string, ignored: readonly string[], sink?: (kind: RuntimeReadKind, file: string, at: number) => void, onFailure?: () => void): void {
  if (installed) {
    return;
  }

  installed = true;

  const fail = (): void => {
    if (failed) {
      return;
    }

    failed = true;

    try {
      onFailure?.();
    } catch {
      // FIXME: `onFailure` is how the runner learns of a failure; one it
      // cannot report either must still leave the process as it was.
    }
  };

  try {
    install(root, ignored, sink, fail);
  } catch {
    fail();
  }
}

const TSCONFIG_MODULE = new URL(`../config/tsconfig${path.extname(import.meta.filename)}`, import.meta.url).href;

/**
 * The worker's TypeScript resolver uses stat only to test candidate file
 * kinds. Counting timestamps there invalidates unrelated tests that ran
 * later in the same worker. A stat from test code still counts in full.
 * Next's find-up uses stat only to check whether a config file exists and
 * is a file. Treat just that lookup as a probe. Otherwise the config's
 * mtime invalidates every route, even for a change to one rewrite. A stat
 * from app code, including a later one on the same file, still counts.
 */
function configProbe(file: string, worker: boolean): boolean {
  if (typeof util.getCallSites !== 'function' || (!worker && !/(?:^|\/)next\.config\.[^/]+$/u.test(file))) {
    return false;
  }

  const frames = util.getCallSites(10, { sourceMap: false });
  const caller = frames.find(({ scriptName }) => scriptName !== frames[0]?.scriptName && !scriptName.startsWith('node:'));
  if (worker) {
    return caller?.scriptName === TSCONFIG_MODULE;
  }

  return caller !== undefined && caller.scriptName.split(path.sep).join('/').endsWith('/node_modules/next/dist/compiled/find-up/index.js');
}

/** `observeReads` once it is sure to install once, with `fail` for each failure to note a path. */
function install(root: string, ignored: readonly string[], sink: ((kind: RuntimeReadKind, file: string, at: number) => void) | undefined, fail: () => void): void {
  const roots = [...new Set([path.resolve(root), fs.realpathSync(root)])];
  let loading = 0;

  const record = (kind: RuntimeReadKind, value: string): void => {
    const key = `${kind}:${value}`;

    if (!noted.has(key)) {
      const at = Date.now();
      noted.set(key, at);
      sink?.(kind, value, at);
    }
  };

  // Node fetch uses Undici. Other clients use http or https. Observe
  // each outgoing hop without replacing the client's request function.
  const outgoing = (message: unknown): void => {
    try {
      if (typeof message !== 'object' || message === null || !('request' in message)) {
        return;
      }

      const request = message.request;

      if (typeof request !== 'object' || request === null || !('path' in request) || typeof request.path !== 'string') {
        return;
      }

      const origin = request instanceof ClientRequest ? `${request.protocol}//${request.host}` : 'origin' in request ? request.origin : undefined;

      if (typeof origin !== 'string') {
        return;
      }

      const url = URL.parse(request.path.startsWith('/') ? origin + request.path : request.path);

      if (url !== null && /^(?:localhost|.*\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])\.?$/iu.test(url.hostname)) {
        record('request', url.pathname);
      }
    } catch {
      fail();
    }
  };

  subscribe('undici:request:create', outgoing);
  subscribe('http.client.request.start', outgoing);

  const note = (kind: RuntimeReadKind, target: unknown): void => {
    if (loading > 0 && kind !== 'module') {
      return;
    }

    try {
      const absolute = typeof target === 'string' ? path.resolve(target) : target instanceof URL && target.protocol === 'file:' ? fileURLToPath(target) : Buffer.isBuffer(target) ? path.resolve(target.toString()) : undefined;

      if (absolute === undefined) {
        return;
      }

      for (const candidate of roots) {
        const relative = path.relative(candidate, absolute).split(path.sep).join('/');

        if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
          continue;
        }

        const file = relative === '' ? '.' : relative;

        if (!NOISE_SEGMENT.test(file) && !ignored.some((directory) => absolute === directory || absolute.startsWith(`${directory}${path.sep}`))) {
          record(kind === 'stat' && configProbe(file, sink === undefined) ? 'probe' : kind, file);
        }

        return;
      }
    } catch {
      fail();
    }
  };

  const wrap = (owner: object, name: string, kinds: (args: unknown[]) => readonly (readonly [RuntimeReadKind, unknown])[]): void => {
    const original: unknown = Reflect.get(owner, name);

    if (typeof original !== 'function') {
      return;
    }

    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      for (const [kind, target] of kinds(args)) {
        note(kind, target);
      }

      return Reflect.apply(original, this, args);
    };

    // `fs.exists` keeps its promisified form under a symbol.
    for (const symbol of Object.getOwnPropertySymbols(original)) {
      Object.defineProperty(wrapped, symbol, { value: Reflect.get(original, symbol) });
    }

    Reflect.set(owner, name, wrapped);
  };

  // `r+` and `O_RDWR` both read and write; a flag this cannot read counts as both.
  const open = (args: unknown[]): readonly (readonly [RuntimeReadKind, unknown])[] => {
    const flags = args[1];
    const both = typeof flags === 'string' ? flags.includes('+') : typeof flags === 'number' ? (flags & fs.constants.O_RDWR) !== 0 : flags !== undefined && flags !== null;
    const writes = typeof flags === 'string' ? /[wa]/u.test(flags) : typeof flags === 'number' && (flags & WRITE_FLAGS) !== 0;

    if (both) {
      return [['read', args[0]], ['write', args[0]]];
    }

    return [[writes ? 'write' : 'read', args[0]]];
  };

  const kindsOf = (kind: keyof typeof FUNCTIONS, name: string) => (args: unknown[]): readonly (readonly [RuntimeReadKind, unknown])[] => {
    switch (name) {
      case 'rename':
        return [['write', args[0]], ['write', args[1]]];
      case 'copyFile':
      case 'cp':
        return [['read', args[0]], ['write', args[1]]];
      case 'symlink':
      case 'link':
        return [['write', args[1]]];
      case 'glob':
        return [['glob', root]];
      default:
        return [[kind === 'list' && typeof args[1] === 'object' && args[1] !== null && Reflect.get(args[1], 'recursive') === true ? 'tree' : kind, args[0]]];
    }
  };

  for (const owner of [fs, fs.promises]) {
    for (const kind of ['read', 'list', 'stat', 'probe', 'write', 'glob'] as const) {
      for (const name of FUNCTIONS[kind]) {
        const kinds = kindsOf(kind, name);

        wrap(owner, name, kinds);

        if (owner === fs) {
          wrap(owner, `${name}Sync`, kinds);
        }
      }
    }

    wrap(owner, 'open', open);

    if (owner === fs) {
      wrap(owner, 'openSync', open);
    }
  }

  module.syncBuiltinESMExports();

  // FIXME: Bun may not have `registerHooks`, and the worker imports this
  // module on every run, so it is read off the module object rather than
  // imported by name, which would fail to link there. Without it, modules
  // are left to the dependency analysis alone.
  if (typeof module.registerHooks !== 'function') {
    return;
  }

  module.registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:')) {
        note('module', new URL(url));
      }

      loading += 1;

      try {
        return nextLoad(url, context);
      } finally {
        loading -= 1;
      }
    },
  });
}
