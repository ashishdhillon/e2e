/** Resolving the directory `e2e init` starts from when `npx` or `npm exec` shifts `process.cwd()`. */

import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The base directory `e2e init` resolves its `[directory]` argument against.
 *
 * When `npx` or `npm exec` runs inside an empty subdirectory of a package
 * (such as a workspace member's `e2e/` folder), npm changes `process.cwd()`
 * to the nearest parent directory that has a `package.json` and records the
 * caller's shell directory in `INIT_CWD`. Switching back to `INIT_CWD` only
 * when invoked through `npx`/`npm exec` and when `INIT_CWD` is an existing
 * strict subdirectory of `cwd` keeps `npm run` scripts and inherited
 * `INIT_CWD` values pointed at `cwd`.
 */
export function resolveInitBaseDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const npmCommand = env['npm_command'];
  const invokedByExec = npmCommand !== undefined && npmCommand !== ''
    ? npmCommand === 'exec'
    : env['npm_lifecycle_event'] === 'npx';
  if (!invokedByExec) return cwd;
  // `npm exec -c '...'` runs a caller-supplied shell command that may `cd` explicitly; respect its working directory.
  if (env['npm_config_call'] !== undefined && env['npm_config_call'] !== '') return cwd;
  const initCwd = env['INIT_CWD'];
  if (initCwd === undefined || initCwd === '' || !path.isAbsolute(initCwd)) return cwd;
  try {
    if (!statSync(initCwd).isDirectory()) return cwd;
  } catch {
    return cwd;
  }
  const canonicalCwd = canonicalizePath(cwd);
  // `npm_command=exec` and `INIT_CWD` are inherited by child shells; when npm set `npm_package_json`, require it to match `<cwd>/package.json`.
  const npmPackageJson = env['npm_package_json'];
  if (
    npmPackageJson !== undefined &&
    npmPackageJson !== '' &&
    (!path.isAbsolute(npmPackageJson) || canonicalizePath(npmPackageJson) !== canonicalizePath(path.join(canonicalCwd, 'package.json')))
  ) {
    return cwd;
  }
  const canonicalInit = canonicalizePath(initCwd);
  const relative = path.relative(canonicalCwd, canonicalInit);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return cwd;
  }
  return path.resolve(initCwd);
}

/** Real filesystem path when it exists, else normalized lexical path, so symlinks such as `/var` -> `/private/var` match. */
function canonicalizePath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}
