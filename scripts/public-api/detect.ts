/**
 * Deterministically checks whether a pull request changes any public API
 * surface compared to `--base <rev>`:
 *
 * 1. Wire JSON Schemas (`packages/e2e/schema/*.schema.json`).
 * 2. Published `packages/*\/package.json` `exports` or `bin` entries.
 * 3. Reachable public TypeScript declarations (`dist/**\/*.d.ts` traced from
 *    every publishable package's non-wildcard `exports`).
 *
 * Usage:
 *   node scripts/public-api/detect.ts --base HEAD^1 [--out path/to/result.json] [--build]
 *
 * Expects `HEAD`'s packages to be built already (as `spec.yml`'s `check` job
 * leaves them after `pnpm typecheck`), or pass `--build` to build `HEAD` first.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { diffPublicSurfaces, extractPublicSurface } from './dts.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const WIRE_SCHEMA = /^packages\/e2e\/schema\/[^/]+\.schema\.json$/u;
const PACKAGE_MANIFEST = /^packages\/([^/]+)\/package\.json$/u;
const TS_BUILD_INPUT = /^(?:tsconfig\.base\.json|packages\/[^/]+\/(?:tsconfig[^/]*\.json|package\.json|src\/.*))$/u;
const TEST_FILE = /\.(?:test|spec|e2e)\.[^/]+$/u;

export interface PublicApiResult {
  readonly touched: boolean;
  readonly surfaces: readonly string[];
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function readJsonAtRef(ref: string, relPath: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(git(ROOT, 'show', `${ref}:${relPath}`)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function readJsonOnDisk(relPath: string): Record<string, unknown> | undefined {
  const full = join(ROOT, relPath);
  if (!existsSync(full)) return undefined;
  return JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>;
}

/** Public `exports` / `bin` contract signature of a manifest, or undefined when private/absent. */
export function manifestContract(manifest: Record<string, unknown> | undefined): string | undefined {
  if (manifest === undefined || manifest.private === true) return undefined;
  return JSON.stringify({ exports: manifest.exports ?? null, bin: manifest.bin ?? null });
}

/** Whether any changed file can affect emitted `.d.ts` files of a published package. */
export function needsDeclarationDiff(changedFiles: readonly string[]): boolean {
  return changedFiles.some((file) => TS_BUILD_INPUT.test(file) && !TEST_FILE.test(file));
}

function detectBaseDts(base: string, lockfileChanged: boolean): Map<string, string> {
  const worktree = mkdtempSync(join(tmpdir(), 'e2e-public-api-'));
  try {
    git(ROOT, 'worktree', 'add', '--detach', worktree, base);
    const installArgs = ['install', '--frozen-lockfile', '--ignore-scripts', lockfileChanged ? '--prefer-offline' : '--offline'];
    execFileSync('pnpm', installArgs, { cwd: worktree, stdio: 'inherit' });
    execFileSync('pnpm', ['exec', 'turbo', 'run', 'build', '--filter=./packages/*'], { cwd: worktree, stdio: 'inherit' });
    return extractPublicSurface(worktree);
  } finally {
    try {
      git(ROOT, 'worktree', 'remove', '--force', worktree);
    } catch {
      // Worktree may not have been registered if `worktree add` failed.
    }
    rmSync(worktree, { recursive: true, force: true });
  }
}

/** Runs the full deterministic public API check against `base`. */
function detect(base: string, buildHead: boolean): PublicApiResult {
  const changedFiles = git(ROOT, 'diff', '--name-only', '--no-renames', '-z', base, 'HEAD')
    .split('\0')
    .filter((file) => file !== '');

  const surfaces = new Set<string>();

  if (changedFiles.some((file) => WIRE_SCHEMA.test(file))) {
    surfaces.add('wire schema');
  }

  for (const file of changedFiles) {
    const match = PACKAGE_MANIFEST.exec(file);
    if (match === null) continue;
    const baseContract = manifestContract(readJsonAtRef(base, file));
    const headContract = manifestContract(readJsonOnDisk(file));
    if (baseContract !== headContract) {
      surfaces.add(`${match[1]!} (package.json)`);
    }
  }

  if (needsDeclarationDiff(changedFiles)) {
    if (buildHead) {
      execFileSync('pnpm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
    }
    const headSurface = extractPublicSurface(ROOT);
    const baseSurface = detectBaseDts(base, changedFiles.includes('pnpm-lock.yaml'));
    for (const pkg of diffPublicSurfaces(baseSurface, headSurface)) {
      surfaces.add(pkg);
    }
  }

  const list = [...surfaces].toSorted();
  return { touched: list.length > 0, surfaces: list };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      out: { type: 'string' },
      build: { type: 'boolean', default: false },
    },
  });
  if (values.base === undefined || values.base === '') {
    process.stderr.write('pass --base <git-ref>\n');
    process.exit(2);
  }
  const result = detect(values.base, values.build);
  if (values.out !== undefined) {
    writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  }
  const line = result.touched ? `Public API changed: ${result.surfaces.join(', ')}` : 'Public API unchanged';
  console.log(line);
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined) {
    appendFileSync(summaryFile, `\n### Public API\n\n${line}\n`);
  }
}
