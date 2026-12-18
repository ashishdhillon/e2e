/**
 * `createTest(config)` runtime behavior, single-evaluation config reuse,
 * mismatched `--config` rejection (including shallow-cloned configs from
 * `e2e mcp` and symlinked project roots), fresh-graph reload, and
 * `tsc --noEmit` verification of generated multi-engine scaffolds.
 */

import { builtExplore as explore } from '../helpers/built-explore.ts';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTest, defineConfig } from '../../src/index.ts';
import { defineEngine } from '../../src/engine/index.ts';
import { linkPackageModules, linkWorkspacePackages } from '../helpers/link-workspace.ts';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const TSC_BIN = path.join(PACKAGE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const loaderModule = '../../dist/config/load.js';
const { loadConfigModule } = (await import(loaderModule)) as typeof import('../../src/config/load.ts');
const resolveModule = '../../dist/config/resolve-run.js';
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const runnerModule = '../../dist/runner.js';
const { list, run } = (await import(runnerModule)) as typeof import('../../src/runner.ts');
const mcpConfigModule = '../../dist/session/config.js';
const { loadProjectConfig } = (await import(mcpConfigModule)) as typeof import('../../src/session/config.ts');
const collectModule = '../../dist/collect/collect.js';
const { collect } = (await import(collectModule)) as typeof import('../../src/collect/collect.ts');
const secretsModule = '@e2e-dev/core/lib/secrets';
const { setSecretRegistry } = (await import(secretsModule)) as typeof import('@e2e-dev/core/lib/secrets');

let dir: string;

function write(files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-create-test-'));
});

afterEach(() => {
  setSecretRegistry(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const STUB_START = 'async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined })';

describe('createTest', () => {
  it('returns a test API tied to the config with chaining helpers', () => {
    const engine = defineEngine({
      name: 'local',
      version: '1.0.0',
      platform: 'test',
      start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
    });
    const config = defineConfig({ targets: [{ name: 'local', engine }] });
    const created = createTest(config);
    expect(typeof created).toBe('function');
    expect(typeof created.describe).toBe('function');
    expect(typeof created.beforeEach).toBe('function');
    expect(typeof created.extend).toBe('function');
    expect(typeof created.extend({ label: async ({}, use) => { await use('ok'); } })).toBe('function');
  });

  it.each([1, 2])(
    'evaluates e2e.config.ts once per process when tests/e2e-fixtures.ts imports it (workers=%i)',
    async (workers) => {
      linkWorkspacePackages(dir, 'e2e', 'core');
      const countFile = path.join(dir, 'eval-log.txt');
      write({
        'package.json': JSON.stringify({ type: 'module' }),
        'e2e.config.ts': `import { appendFileSync } from 'node:fs';
import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

appendFileSync(${JSON.stringify(countFile)}, \`\${process.pid}\\n\`);

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
        'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
        'tests/a.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('runs a', () => {
  expect(1).toBe(1);
});
`,
        'tests/b.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('runs b', () => {
  expect(2).toBe(2);
});
`,
      });

      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', String(workers), '--no-cache'], { cwd: dir });
      expect(stdout).toContain('2 passed');

      // Each process (runner, plus each worker) evaluates e2e.config.ts at most once.
      const pids = readFileSync(countFile, 'utf8').trim().split('\n');
      expect(pids.length).toBeGreaterThanOrEqual(1);
      expect(new Set(pids).size).toBe(pids.length);
    },
  );

  it('evaluates tests/e2e-fixtures.ts and helper modules once per process across list and run, preserving instanceof, worker fixtures, and module state', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const evalLog = path.join(dir, 'fixture-evals.txt');
    const helperEvalLog = path.join(dir, 'helper-evals.txt');
    const workerSetupLog = path.join(dir, 'worker-setups.txt');
    const callLog = path.join(dir, 'calls.txt');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { appendFileSync } from 'node:fs';
import { createTest } from 'e2e';
import config from '../e2e.config.js';

await Promise.resolve();
appendFileSync(${JSON.stringify(evalLog)}, \`\${process.pid}\\n\`);

export class Client {
  readonly kind = 'shared';
}

let counter = 0;
export function nextCounter(): number {
  counter += 1;
  return counter;
}

export const test = createTest(config).extend({
  client: [
    async ({}, use) => {
      appendFileSync(${JSON.stringify(workerSetupLog)}, \`\${process.pid}\\n\`);
      await use(new Client());
    },
    { scope: 'worker' },
  ],
});
`,
      'tests/helper.ts': `import { appendFileSync } from 'node:fs';
import { Client, nextCounter, test } from './e2e-fixtures.js';

appendFileSync(${JSON.stringify(helperEvalLog)}, \`\${process.pid}\\n\`);

export function defineSharedTest(name: string): void {
  test(name, async ({ client }) => {
    if (!(client instanceof Client)) throw new Error('instanceof Client failed');
    await new Promise((resolve) => setTimeout(resolve, 60));
    appendFileSync(${JSON.stringify(callLog)}, \`\${nextCounter()}\\n\`);
  });
}
`,
      'tests/a.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file a');
`,
      'tests/b.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file b');
`,
      'tests/c.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file c');
`,
    });

    const resetLogs = (): void => {
      for (const file of [evalLog, helperEvalLog, workerSetupLog, callLog]) {
        rmSync(file, { force: true });
      }
    };
    const assertOncePerProcess = (file: string): string[] => {
      const pids = readFileSync(file, 'utf8').trim().split('\n');
      expect(pids.length).toBeGreaterThanOrEqual(1);
      expect(new Set(pids).size).toBe(pids.length);
      return pids;
    };

    // 1. e2e list evaluates tests/e2e-fixtures.ts and tests/helper.ts once in the process.
    const listed = await execFileAsync(process.execPath, [CLI, 'list'], { cwd: dir });
    expect(listed.stdout).toContain('file a');
    expect(listed.stdout).toContain('file c');
    expect(assertOncePerProcess(evalLog)).toHaveLength(1);
    expect(assertOncePerProcess(helperEvalLog)).toHaveLength(1);

    // 2. e2e run --workers 1 evaluates both modules once per process, sets up worker fixture once, and keeps module state.
    resetLogs();
    const runOne = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
    expect(runOne.stdout).toContain('3 passed');
    assertOncePerProcess(evalLog);
    assertOncePerProcess(helperEvalLog);
    expect(readFileSync(workerSetupLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(callLog, 'utf8').trim().split('\n')).toEqual(['1', '2', '3']);

    // 3. e2e run --workers 2 proves both workers ran, evaluates both modules once per process, and preserves instanceof.
    resetLogs();
    const runTwo = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '2', '--no-cache'], { cwd: dir });
    expect(runTwo.stdout).toContain('3 passed');
    assertOncePerProcess(evalLog);
    assertOncePerProcess(helperEvalLog);
    expect(assertOncePerProcess(workerSetupLog)).toHaveLength(2);
  });

  it('leaves the caller\'s config imports alone after list() returns', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'e2e.config.mjs': `import { defineEngine } from 'e2e/engine';
export default { targets: [{ engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', start: ${STUB_START} }) }] };
`,
      'tests/example.e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.mjs';
createTest(config)('example', () => {});
`,
      'host.mjs': `import assert from 'node:assert/strict';
import { list } from 'e2e/runner';
const original = await import('./e2e.config.mjs');
const result = await list();
assert.equal(result.pairs.length, 1);
assert.equal(await import('./e2e.config.mjs'), original);
`,
    });
    await execFileAsync(process.execPath, ['host.mjs'], { cwd: dir });
  });

  it('reuses the committed config when a user resolve hook appends a query to the config URL', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'hook.mjs': `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.startsWith('file:') && result.url.includes('/e2e.config.ts')) {
      const separator = result.url.includes('?') ? '&' : '?';
      return { ...result, url: \`\${result.url}\${separator}user-hook=1\` };
    }
    return result;
  },
});
`,
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('works with user resolve hook', () => {
  expect(true).toBe(true);
});
`,
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--import', './hook.mjs', CLI, 'run', '--workers', '1', '--no-cache'],
      { cwd: dir },
    );
    expect(stdout).toContain('1 passed');
  });

  it('reuses the committed config when tests/e2e-fixtures.ts imports it through a package #imports alias', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({
        type: 'module',
        imports: { '#e2e-config': './e2e.config.js' },
      }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '#e2e-config';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('works with #imports alias', () => {
  expect(true).toBe(true);
});
`,
    });

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
    expect(stdout).toContain('1 passed');
  });

  it('rejects collecting a createTest() fixture under a different --config, naming the active config', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
      'e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', platform: 'other-test', start: ${STUB_START} }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('runs under alternate config', () => {
  expect(true).toBe(true);
});
`,
    });

    await expect(
      execFileAsync(process.execPath, [CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache'], { cwd: dir }),
    ).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
      ),
    });
  });

  it('enforces the createTest mismatch guard on mcp loadProjectConfig, symlinked projectRoot, and ..-prefixed directories', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`,
      '..config/e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', platform: 'other-test', start: ${STUB_START} }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { test } from './e2e-fixtures.js';

test('runs under mcp config', () => {});
`,
    });

    // Simulate a symlinked project root (like /var -> /private/var on macOS) and a ..-prefixed folder inside it.
    const linkParent = mkdtempSync(path.join(os.tmpdir(), 'e2e-create-test-link-'));
    const linkDir = path.join(linkParent, 'project');
    try {
      symlinkSync(dir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const otherConfigPath = path.join(linkDir, '..config', 'e2e.other.config.ts');
      const loaded = await loadProjectConfig(otherConfigPath, {}, 'mcp-mismatch-1');
      // Use the project root (not ..config) so displayPath formats `..config/e2e.other.config.ts` as relative.
      const withProjectRoot = { ...loaded, projectRoot: linkDir };
      setSecretRegistry(withProjectRoot);
      await expect(collect(withProjectRoot, [], 'mcp-mismatch-1')).rejects.toThrow(
        /a fixture created with createTest\(config\) does not match \.\.config\/e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
      );
    } finally {
      rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it('collects tests across fresh-graph config reloads with updated config values', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({ name: ${JSON.stringify(name)}, version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('first'),
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const targetName = config.targets[0]!.name;
export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { targetName, test } from './e2e-fixtures.js';

test(\`collects \${targetName}\`, () => {});
`,
    });

    const configPath = path.join(dir, 'e2e.config.ts');
    const raw1 = await loadConfigModule(configPath, { graph: 'watch-test-1' });
    const resolved1 = resolveConfig(raw1, { projectRoot: dir, configPath, env: {} });
    setSecretRegistry(resolved1);
    const collected1 = await collect(resolved1, [], 'watch-test-1');
    expect(collected1.tests.map((entry) => entry.title)).toEqual(['collects first']);

    write({ 'e2e.config.ts': makeConfig('second') });
    const raw2 = await loadConfigModule(configPath, { graph: 'watch-test-2' });
    const resolved2 = resolveConfig(raw2, { projectRoot: dir, configPath, env: {} });
    setSecretRegistry(resolved2);
    const collected2 = await collect(resolved2, [], 'watch-test-2');
    expect(resolved2.targets[0]!.name).toBe('second');
    expect(collected2.tests.map((entry) => entry.title)).toEqual(['collects second']);
  });

  it('recovers across fresh graphs (watch / mcp), keeps tests/e2e-fixtures.ts and helpers at one eval across repeated list() and run(), and allows inline configs without configPath', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({ name: ${JSON.stringify(name)}, version: '1.0.0', platform: 'test', start: ${STUB_START} }),
  }],
});
`;
    const evalLog = path.join(dir, 'recovery-evals.txt');
    const helperEvalLog = path.join(dir, 'recovery-helper-evals.txt');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('primary'),
      'e2e.other.config.ts': makeConfig('other'),
      'tests/e2e-fixtures.ts': `import { appendFileSync } from 'node:fs';
import { createTest } from 'e2e';
import config from '../e2e.config.js';

appendFileSync(${JSON.stringify(evalLog)}, \`\${process.pid}\\n\`);

export const test = createTest(config).extend({
  label: async ({}, use) => {
    await use('cached');
  },
});
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/helper.ts': `import { appendFileSync } from 'node:fs';
import { test } from './e2e-fixtures.js';

appendFileSync(${JSON.stringify(helperEvalLog)}, \`\${process.pid}\\n\`);

export function register(title: string): void {
  test(title, async ({ label }) => {
    void label;
  });
}
`,
      'tests/a.e2e.ts': `import { register } from './helper.js';
register('collects a from fixture');
`,
      'tests/b.e2e.ts': `import { register } from './helper.js';
register('collects b from fixture');
`,
    });

    const primaryPath = path.join(dir, 'e2e.config.ts');
    const otherPath = path.join(dir, 'e2e.other.config.ts');

    // Fresh-graph collection (watch mode / e2e mcp) rejects a mismatch and recovers on the next graph.
    const rawOther = await loadConfigModule(otherPath, { graph: 'recover-1' });
    const resolvedOther = resolveConfig(rawOther, { projectRoot: dir, configPath: otherPath, env: {} });
    setSecretRegistry(resolvedOther);
    await expect(collect(resolvedOther, [], 'recover-1')).rejects.toThrow(
      /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
    );
    const rawPrimaryGraph = await loadConfigModule(primaryPath, { graph: 'recover-2' });
    const resolvedPrimaryGraph = resolveConfig(rawPrimaryGraph, { projectRoot: dir, configPath: primaryPath, env: {} });
    setSecretRegistry(resolvedPrimaryGraph);
    const recovered = await collect(resolvedPrimaryGraph, [], 'recover-2');
    expect(recovered.tests.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);

    // Default graph: repeated list() followed by run() with the same config evaluate tests/e2e-fixtures.ts and tests/helper.ts once in this process.
    rmSync(evalLog, { force: true });
    rmSync(helperEvalLog, { force: true });
    const listed1 = await list({ cwd: dir, config: primaryPath });
    expect(listed1.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
    const listed2 = await list({ cwd: dir, config: primaryPath });
    expect(listed2.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
    const ran = await run({ cwd: dir, config: primaryPath });
    expect(ran.exitCode).toBe(0);
    const pid = String(process.pid);
    expect(readFileSync(evalLog, 'utf8').trim().split('\n').filter((entry) => entry === pid)).toHaveLength(1);
    expect(readFileSync(helperEvalLog, 'utf8').trim().split('\n').filter((entry) => entry === pid)).toHaveLength(1);

    // A subsequent mismatch still throws COLLECTION_ERROR.
    await expect(list({ cwd: dir, config: otherPath })).rejects.toThrow(
      /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
    );

    // An inline config object without a configPath skips the file-based mismatch check.
    const rawPrimary = await loadConfigModule(primaryPath);
    const listedInline = await list({ cwd: dir, config: { ...rawPrimary, workers: 1 } });
    expect(listedInline.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
  });

  it('keeps INVALID_CONFIG when a JS config calls defineConfig() with no argument', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.mjs': `import { defineConfig } from 'e2e';
export default defineConfig();
`,
    });

    await expect(loadConfigModule(path.join(dir, 'e2e.config.mjs'))).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('has no default export'),
    });
  });

  it('passes configPath through explore --session so setup tests using createTest() pass on the active config and reject a mismatch', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  agents: {
    default: {
      executor: {
        name: 'stub',
        async runStep() {
          return { status: 'completed', steps: [] };
        },
        async answer() {
          return { text: '{}' };
        },
        extend() {
          return this;
        },
      },
    },
  },
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({
      name: ${JSON.stringify(name)},
      version: '1.0.0',
      platform: 'test',
      start: ${STUB_START},
    }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('primary'),
      'e2e.other.config.ts': makeConfig('other'),
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/auth.setup.e2e.ts': `import { test } from './e2e-fixtures.js';

test.setup('sign in', { sessions: ['auth'] }, async ({ session }) => {
  await session.save('auth');
});
`,
    });

    const ok = await explore({
      cwd: dir,
      configPath: path.join(dir, 'e2e.config.ts'),
      goal: 'Explore the app',
      session: 'auth',
      maxSteps: 1,
      quiet: true,
    });
    expect(ok.report.run.errors).toEqual([]);
    expect(ok.report.run.results.map((result) => result.testId)).toContain('setup::tests/auth.setup.e2e.ts::sign%20in');

    const mismatched = await explore({
      cwd: dir,
      configPath: path.join(dir, 'e2e.other.config.ts'),
      goal: 'Explore the app',
      session: 'auth',
      maxSteps: 1,
      quiet: true,
    });
    expect(mismatched.exitCode).toBe(2);
    expect(mismatched.report.run.errors.map((err) => err.message).join('\n')).toMatch(
      /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
    );
  });

  it('preserves sibling context types for consumers of emitted fixture declarations', async () => {
    await execFileAsync(
      process.execPath,
      [CLI, 'init', '--yes', '--engine', 'web', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'],
      { cwd: dir },
    );
    linkWorkspacePackages(dir, 'e2e', 'core', 'web');
    linkPackageModules(dir, '@types');
    write({
      'tests/extended.ts': `import { test as base } from 'e2e';
import type config from '../e2e.config.js';

export const test = base.extend<{}, {}, typeof config>();
`,
    });
    const compiler = [TSC_BIN, '--strict', '--skipLibCheck', '--types', 'node', '--module', 'NodeNext', '--target', 'ES2023'];
    await execFileAsync(process.execPath, [
      ...compiler, '--declaration', '--emitDeclarationOnly', '--outDir', 'dist', 'tests/e2e-fixtures.ts', 'tests/extended.ts',
    ], { cwd: dir });

    // A recursive type can become `any` only when TypeScript writes the .d.ts.
    for (const fixture of ['e2e-fixtures', 'extended']) {
      write({
        'consumer.ts': `import { test } from './dist/tests/${fixture}.js';

test('guest', async ({ launch }) => {
  const guest = await launch({ name: 'guest' });
  await guest.cookies();
  // @ts-expect-error a web context has no mobile device controls
  await guest.setLocale('fr');
});
`,
      });
      await execFileAsync(process.execPath, [...compiler, '--noEmit', 'consumer.ts'], { cwd: dir });
    }
  });

  it.each([
    { name: 'bundler', module: 'ESNext', moduleResolution: 'bundler' },
    { name: 'nodenext', module: 'NodeNext', moduleResolution: 'NodeNext' },
  ])('type-checks a scaffolded multi-engine project under moduleResolution=$name', async ({ module, moduleResolution }) => {
    await execFileAsync(
      process.execPath,
      [CLI, 'init', '--yes', '--engine', 'web,mobile', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'],
      { cwd: dir },
    );
    linkWorkspacePackages(dir, 'e2e', 'core', 'web', 'mobile');
    linkPackageModules(dir, '@types');
    write({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module,
          moduleResolution,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['e2e.config.ts', 'tests/**/*.ts'],
      }),
      'tests/cross-engine.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('narrows fixtures across engines', async ({ app, context, platform, screen }) => {
  await app.open();
  if (platform === 'web') {
    await expect(screen.locator('body')).toBeVisible();
    await context.cookies();
  } else {
    await expect(screen.locator('role=navigation-bar')).toBeVisible();
  }
});
`,
    });

    await execFileAsync(process.execPath, [TSC_BIN, '--noEmit', '--project', path.join(dir, 'tsconfig.json')], { cwd: dir });
  });
});
