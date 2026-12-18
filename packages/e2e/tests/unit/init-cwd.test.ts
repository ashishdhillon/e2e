import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveInitBaseDir } from '../../src/cli/init/cwd.ts';

/** Whether this host allows creating symlinks; Windows requires elevated privileges. */
const symlinks = ((): boolean => {
  const probe = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-cwd-symlink-'));
  try {
    mkdirSync(path.join(probe, 'target'));
    symlinkSync(path.join(probe, 'target'), path.join(probe, 'link'), 'junction');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

let root: string;
let pkgDir: string;
let subDir: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-cwd-'));
  pkgDir = path.join(root, 'packages', 'rn-tester');
  subDir = path.join(pkgDir, 'e2e');
  mkdirSync(subDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveInitBaseDir', () => {
  it('returns INIT_CWD for a strict subdirectory under npm_command=exec', () => {
    expect(resolveInitBaseDir(pkgDir, { npm_command: 'exec', INIT_CWD: subDir })).toBe(subDir);
    const nested = path.join(subDir, 'nested');
    mkdirSync(nested);
    expect(resolveInitBaseDir(pkgDir, { npm_command: 'exec', INIT_CWD: nested })).toBe(nested);
  });

  it('returns INIT_CWD when npm_lifecycle_event is npx without npm_command', () => {
    expect(resolveInitBaseDir(pkgDir, { npm_lifecycle_event: 'npx', INIT_CWD: subDir })).toBe(subDir);
  });

  it('normalizes trailing slashes on INIT_CWD', () => {
    expect(resolveInitBaseDir(pkgDir, { npm_command: 'exec', INIT_CWD: `${subDir}${path.sep}` })).toBe(subDir);
  });

  it.each([
    ['npm run', { npm_command: 'run-script', npm_lifecycle_event: 'init' }],
    ['npm run npx script', { npm_command: 'run-script', npm_lifecycle_event: 'npx' }],
    ['pnpm test', { npm_lifecycle_event: 'test' }],
    ['no npm env', {}],
  ])('stays in cwd when not invoked through npx or npm exec (%s)', (_label, env) => {
    expect(resolveInitBaseDir(pkgDir, { ...env, INIT_CWD: subDir })).toBe(pkgDir);
  });

  it('stays in cwd under npm exec -c so explicit shell cd commands are respected', () => {
    expect(
      resolveInitBaseDir(pkgDir, {
        npm_command: 'exec',
        npm_config_call: 'cd .. && e2e init',
        INIT_CWD: subDir,
      }),
    ).toBe(pkgDir);
  });

  it('stays in cwd when inherited npm_package_json points to a different directory than cwd', () => {
    const pkgJson = path.join(pkgDir, 'package.json');
    const rootJson = path.join(root, 'package.json');
    writeFileSync(pkgJson, '{}');
    writeFileSync(rootJson, '{}');

    // Direct npm exec shifted from subDir into pkgDir: npm_package_json matches <cwd>/package.json.
    expect(
      resolveInitBaseDir(pkgDir, {
        npm_command: 'exec',
        npm_package_json: pkgJson,
        INIT_CWD: subDir,
      }),
    ).toBe(subDir);

    // Descendant shell moved up to root (or invoked pnpm exec from root) while inheriting npx env from pkgDir.
    expect(
      resolveInitBaseDir(root, {
        npm_command: 'exec',
        npm_package_json: pkgJson,
        INIT_CWD: subDir,
      }),
    ).toBe(root);
  });

  it('stays in cwd when INIT_CWD is missing, empty, relative, missing on disk, or a file', () => {
    const file = path.join(pkgDir, 'notes.txt');
    writeFileSync(file, 'hello');
    for (const initCwd of [undefined, '', 'e2e', './e2e', path.join(pkgDir, 'missing'), file]) {
      const env: NodeJS.ProcessEnv = initCwd === undefined
        ? { npm_command: 'exec' }
        : { npm_command: 'exec', INIT_CWD: initCwd };
      expect(resolveInitBaseDir(pkgDir, env)).toBe(pkgDir);
    }
  });

  it('stays in cwd when INIT_CWD equals cwd, is an ancestor, or is a sibling directory', () => {
    const sibling = path.join(root, 'packages', 'rn-tester2');
    const outside = path.join(root, 'other');
    mkdirSync(sibling, { recursive: true });
    mkdirSync(outside, { recursive: true });
    for (const initCwd of [pkgDir, path.dirname(pkgDir), root, sibling, outside]) {
      expect(resolveInitBaseDir(pkgDir, { npm_command: 'exec', INIT_CWD: initCwd })).toBe(pkgDir);
    }
  });

  it.skipIf(!symlinks)('matches symlinked parent paths and rejects symlinks escaping cwd', () => {
    const linkedRoot = path.join(root, 'alias');
    symlinkSync(pkgDir, linkedRoot, 'junction');
    const linkedSub = path.join(linkedRoot, 'e2e');
    const canonicalPkg = realpathSync.native(pkgDir);

    // cwd via real path and INIT_CWD via symlink (as /private/var vs /var on macOS), and vice versa.
    expect(resolveInitBaseDir(canonicalPkg, { npm_command: 'exec', INIT_CWD: linkedSub })).toBe(linkedSub);
    expect(resolveInitBaseDir(linkedRoot, { npm_command: 'exec', INIT_CWD: realpathSync.native(subDir) })).toBe(
      realpathSync.native(subDir),
    );

    // A symlink inside cwd pointing outside cwd is not a strict subdirectory.
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    const escaping = path.join(pkgDir, 'escape');
    symlinkSync(outside, escaping, 'junction');
    expect(resolveInitBaseDir(pkgDir, { npm_command: 'exec', INIT_CWD: escaping })).toBe(pkgDir);
  });
});
