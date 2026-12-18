/** Worker-scoped fixtures and the suite hooks that receive them, which never reach the engine. */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Report1Document } from '../../src/report/build.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { hookLog, LOG_MODULE } from '../helpers/hook-log.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runProject, workerFakeConfigSource } from '../helpers/run-project.ts';

function runFixtureCLI(cwd: string, env: NodeJS.ProcessEnv = {}) {
  const cli = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run'], {
    cwd,
    env: { ...process.env, ...env, CI: '', E2E_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return JSON.parse(readFileSync(path.join(cwd, '.e2e/report.json'), 'utf8')) as Report1Document;
}

describe('worker fixtures', () => {
  it('keeps a forwarded import separate from an explicit user freshness query', () => {
    const imports = [
      ['../support.mjs?variant=base', '?variant=base'],
      ['../forward.mjs?e2e=blue', '?variant=base'],
      ['../support.mjs?variant=base&e2e=blue', '?variant=base&e2e=blue'],
      ['../forward.mjs?e2e=blue', '?variant=base'],
      ['../support.mjs?variant=base&e2e=blue', '?variant=base&e2e=blue'],
    ] as const;
    const tests = Object.fromEntries(imports.map(([specifier, search], index) => [
      `tests/${index}.e2e.ts`,
      `import { expect } from 'e2e';
import { test, url } from ${JSON.stringify(specifier)};
test('gets the fixture for its import', async ({ value }) => {
  const expected = new URLSearchParams(${JSON.stringify(search)});
  const fixture = new URL(value);
  expect(fixture.searchParams.get('variant')).toBe(expected.get('variant'));
  expect(fixture.searchParams.get('e2e')).toBe(expected.get('e2e'));
  expect((await import(url)).test).toBe(test);
});
`,
    ]));
    const project = createProject({
      ...tests,
      'e2e.config.ts': workerFakeConfigSource(1),
      'forward.mjs': "export { test, url } from './support.mjs?variant=base';",
      'support.mjs': `import { test as base } from 'e2e';
import { appendFileSync } from 'node:fs';
export const url = import.meta.url;
export const test = base.extend({
  value: [async ({}, use) => {
    appendFileSync('setups.txt', new URL(import.meta.url).search + '\\n');
    await use(import.meta.url);
  }, { scope: 'worker' }],
});
test.beforeEach(() => { appendFileSync('hooks.txt', import.meta.url + '\\n'); });
`,
    });
    try {
      runFixtureCLI(project.dir);
      const hooks = readFileSync(path.join(project.dir, 'hooks.txt'), 'utf8').trim().split('\n').map((url) => new URL(url).search);
      expect(hooks).toHaveLength(imports.length);
      for (const [index, [, search]] of imports.entries()) {
        const query = new URLSearchParams(hooks[index]);
        const expected = [...new URLSearchParams(search)];
        if (index > 0) expected.push(['e2e', expect.any(String)]);
        expect([...query]).toEqual(expected);
      }
      expect(readFileSync(path.join(project.dir, 'setups.txt'), 'utf8').trim().split('\n')).toEqual([hooks[0], hooks[2]]);
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it('reuses a fixed-port fixture declared in the test file on retry', () => {
    const project = createProject({
      'e2e.config.ts': workerFakeConfigSource(1, 'retries: 1,'),
      'tests/retry.e2e.ts': `import { test as base, expect } from 'e2e';
import { createServer } from 'node:net';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const test = base.extend<{}, { port: number }>({
  port: [async ({}, use) => {
    const portFile = 'fixture-port.txt';
    const port = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8')) : 0;
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
    const boundPort = server.address().port;
    writeFileSync(portFile, String(boundPort));
    appendFileSync('events.txt', 'setup\\n');
    try {
      await use(boundPort);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      appendFileSync('events.txt', 'teardown\\n');
    }
  }, { scope: 'worker' }],
});
test('retries after the first attempt fails', ({ port }) => {
  expect(port).toBeGreaterThan(0);
  if (existsSync('first-attempt.txt')) return;
  writeFileSync('first-attempt.txt', '');
  throw new Error('intentional first-attempt failure');
});
`,
    });
    try {
      const report = runFixtureCLI(project.dir);
      assertValidReport(report);
      expect(report.run.results[0]).toMatchObject({
        status: 'flaky',
        attempts: [{ status: 'failed', error: { message: 'intentional first-attempt failure' } }, { status: 'passed' }],
      });
      expect(readFileSync(path.join(project.dir, 'events.txt'), 'utf8')).toBe('setup\nteardown\n');
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it.each([
    ['before', false],
    ['after', false],
    ['before', true],
    ['after', true],
  ] as const)('tracks instrumented retries with a resolver registered %s and changing fragments set to %s', (order, changes) => {
    const config = workerFakeConfigSource(1, 'retries: 1,');
    const project = createProject({
      'e2e.config.ts': order === 'after' ? `import './instrument.mjs';\n${config}` : config,
      'instrument.mjs': `
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (result.url.startsWith('file:') && new URL(result.url).pathname.endsWith('/retry.e2e.ts')) {
    const fragment = ${changes} && existsSync('retried') ? '#second' : '#first';
    return { ...result, url: result.url + fragment };
  }
  return result;
} });
`,
      'tests/retry.e2e.ts': `
import { test as base, expect } from 'e2e';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
const fragment = new URL(import.meta.url).hash;
const test = base.extend<{}, { value: string }>({
  value: [async ({}, use) => {
    const lock = 'worker' + fragment;
    appendFileSync('events.txt', 'setup ' + fragment + '\\n');
    writeFileSync(lock, '', { flag: 'wx' });
    try {
      await use(fragment);
    } finally {
      rmSync(lock);
      appendFileSync('events.txt', 'teardown ' + fragment + '\\n');
    }
  }, { scope: 'worker' }],
});
test('retries with the resolved fragment', ({ value }) => {
  expect(value).toBe(fragment);
  if (existsSync('retried')) return;
  writeFileSync('retried', '');
  throw new Error('intentional first-attempt failure');
});
`,
    });
    try {
      const env = order === 'before'
        ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=./instrument.mjs`.trim() }
        : {};
      const report = runFixtureCLI(project.dir, env);
      expect(report.run.results[0]).toMatchObject({
        status: 'flaky',
        attempts: [{ status: 'failed', error: { message: 'intentional first-attempt failure' } }, { status: 'passed' }],
      });
      const events = readFileSync(path.join(project.dir, 'events.txt'), 'utf8').trim().split('\n');
      const expected = ['setup #first', 'teardown #first'];
      if (changes) expected.push('setup #second', 'teardown #second');
      expect(events.toSorted()).toEqual(expected.toSorted());
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it.each([
    ['answers for the test file itself', `
    const url = new URL(specifier);
    const resolved = pathToFileURL(realpathSync(fileURLToPath(url)));
    resolved.search = url.search;
    return { url: resolved.href, shortCircuit: true };`],
    ['adds to the query of the test file', `
    const result = next(specifier, context);
    return { ...result, url: result.url + '&instrumented=1' };`],
    ['appends a literal ? query to the test file', `
    const result = next(specifier, context);
    return { ...result, url: result.url + '?instrumented=1' };`],
    ['percent-encodes the loader parameter name', `
    const result = next(specifier, context);
    return { ...result, url: result.url.replace(/([?&])e2e=/, '$1%652e=') };`],
  ])('reuses a worker fixture on retry when a resolver registered after the loader %s', (_case, answer) => {
    const project = createProject({
      'e2e.config.ts': `import './instrument.mjs';\n${workerFakeConfigSource(1, 'retries: 1,')}`,
      'instrument.mjs': `
import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('file:') && new URL(specifier).pathname.endsWith('/retry.e2e.ts')) {${answer}
  }
  return next(specifier, context);
} });
`,
      'tests/retry.e2e.ts': `
import { test as base, expect } from 'e2e';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
const test = base.extend<{}, { value: number }>({
  value: [async ({}, use) => {
    appendFileSync('events.txt', 'setup\\n');
    writeFileSync('worker.lock', '', { flag: 'wx' });
    try {
      await use(1);
    } finally {
      rmSync('worker.lock');
      appendFileSync('events.txt', 'teardown\\n');
    }
  }, { scope: 'worker' }],
});
test('retries with the same worker fixture', ({ value }) => {
  expect(value).toBe(1);
  if (existsSync('retried')) return;
  writeFileSync('retried', '');
  throw new Error('intentional first-attempt failure');
});
`,
    });
    try {
      const report = runFixtureCLI(project.dir);
      expect(report.run.results[0]).toMatchObject({
        status: 'flaky',
        attempts: [{ status: 'failed', error: { message: 'intentional first-attempt failure' } }, { status: 'passed' }],
      });
      expect(readFileSync(path.join(project.dir, 'events.txt'), 'utf8')).toBe('setup\nteardown\n');
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it.each([
    // The parameter lands before the fragment, in the middle of the URL the loader returned.
    ['sets a query parameter', "const url = new URL(result.url);\n  url.searchParams.set('instrumented', '1');\n  return { ...result, url: url.href };", ['?variant=one#one', '?variant=two#one']],
    // The workaround the docs give for a fragment-only import: set the parameter through `URL.searchParams`.
    ['sets a query parameter on an import with only a fragment', "const url = new URL(result.url);\n  url.searchParams.set('instrumented', '1');\n  return { ...result, url: url.href };", ['#variant', '?variant=two']],
    // The text lands after the loader's, and starts the query of an import that has none.
    ['appends to the URL', "return { ...result, url: result.url + (result.url.includes('?') ? '&' : '?') + 'instrumented=1' };", ['', '?variant=two']],
    // A naive `?` append lands right after the loader's parameter, which must keep its `?` separator when stripped.
    ['appends a literal ? query to the URL', "return { ...result, url: result.url + '?instrumented=1' };", ['?variant=one&keep=1', '?variant=two&keep=1']],
  ] as const)('reuses each helper import on retry when a resolver registered after the loader %s', (_case, rewrite, [first, second]) => {
    const project = createProject({
      'e2e.config.ts': `import './instrument.mjs';\n${workerFakeConfigSource(1, 'retries: 1,')}`,
      'instrument.mjs': `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (!result.url.startsWith('file:') || !new URL(result.url).pathname.endsWith('/support.ts')) return result;
  ${rewrite}
} });
`,
      'tests/support.ts': `
import { test as base } from 'e2e';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
const variant = new URL(import.meta.url).searchParams.get('variant') ?? 'none';
export const test = base.extend<{}, { value: string }>({
  value: [async ({}, use) => {
    appendFileSync('events.txt', 'setup ' + variant + '\\n');
    writeFileSync('worker-' + variant, '', { flag: 'wx' });
    try {
      await use(variant);
    } finally {
      rmSync('worker-' + variant);
      appendFileSync('events.txt', 'teardown ' + variant + '\\n');
    }
  }, { scope: 'worker' }],
});
test.beforeEach(() => {});
`,
      'tests/retry.e2e.ts': `
import { expect } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
import { test as one } from './support.ts${first}';
import { test as two } from './support.ts${second}';

for (const [index, test] of [one, two].entries()) {
  test('retries import ' + index, ({ value }) => {
    const marker = 'retried-' + value;
    if (existsSync(marker)) return;
    writeFileSync(marker, '');
    throw new Error('intentional first-attempt failure');
  });
}
`,
    });
    try {
      const report = runFixtureCLI(project.dir);
      expect(report.run.results.map((test) => test.attempts.map((attempt) => attempt.status))).toEqual([
        ['failed', 'passed'],
        ['failed', 'passed'],
      ]);
      const variants = [first, second].map((suffix) => new URL(`file:///support.ts${suffix}`).searchParams.get('variant') ?? 'none');
      const events = readFileSync(path.join(project.dir, 'events.txt'), 'utf8').trim().split('\n');
      expect(events.toSorted()).toEqual(variants.flatMap((variant) => [`setup ${variant}`, `teardown ${variant}`]).toSorted());
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it.each(['before', 'after'])('reuses each user-fragment helper on retry with a resolver registered %s the loader', (order) => {
    const config = workerFakeConfigSource(1, 'retries: 1,');
    const project = createProject({
      'e2e.config.ts': order === 'after' ? `import './instrument.mjs';\n${config}` : config,
      'instrument.mjs': `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (result.url.startsWith('file:') && new URL(result.url).pathname.endsWith('/support.ts')) {
    return { ...result, url: result.url + '#instrumented' };
  }
  return result;
} });
`,
      'tests/support.ts': `
import { test as base } from 'e2e';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
const fragment = new URL(import.meta.url).hash;
export const test = base.extend<{}, { value: string }>({
  value: [async ({}, use) => {
    const lock = 'worker' + fragment;
    appendFileSync('events.txt', 'setup ' + fragment + '\\n');
    writeFileSync(lock, '', { flag: 'wx' });
    try {
      await use(fragment);
    } finally {
      rmSync(lock);
      appendFileSync('events.txt', 'teardown ' + fragment + '\\n');
    }
  }, { scope: 'worker' }],
});
test.beforeEach(() => {});
`,
      'tests/retry.e2e.ts': `
import { expect } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
import { test as one } from './support.ts?variant=app#one';
import { test as inner } from './support.ts?variant=app#one#inner';

for (const [test, expected] of [[one, '#one#instrumented'], [inner, '#one#inner#instrumented']] as const) {
  test('retries ' + expected, ({ value }) => {
    expect(value).toBe(expected);
    const marker = 'retried' + expected;
    if (existsSync(marker)) return;
    writeFileSync(marker, '');
    throw new Error('intentional first-attempt failure');
  });
}
`,
    });
    try {
      const env = order === 'before'
        ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=./instrument.mjs`.trim() }
        : {};
      const report = runFixtureCLI(project.dir, env);
      expect(report.run.results.map((test) => test.attempts.map((attempt) => attempt.status))).toEqual([
        ['failed', 'passed'],
        ['failed', 'passed'],
      ]);
      const events = readFileSync(path.join(project.dir, 'events.txt'), 'utf8').trim().split('\n');
      expect(events.toSorted()).toEqual([
        'setup #one#inner#instrumented',
        'setup #one#instrumented',
        'teardown #one#inner#instrumented',
        'teardown #one#instrumented',
      ]);
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it('separates user import URLs and reuses the fixture when the loader reloads the same URL', () => {
    const imports = [
      '?a=1&b=2#one',
      '?b=2&a=1#one',
      '?a=1&b=2#two',
      '?e2e=user-a&e2e-graph=user-a',
      '?e2e=user-b&e2e-graph=user-a',
      '?e2e=user-a&e2e-graph=user-b',
      '?a=a%20b',
      '?a=a+b',
      '?a=1&b=2#one',
    ];
    const tests = Object.fromEntries(imports.map((suffix, index) => {
      const { search, hash } = new URL(suffix, 'file:///support.ts');
      return [`tests/${index}.e2e.ts`, `
import { expect } from 'e2e';
import { test } from './support.ts${suffix}';
test(${JSON.stringify('uses fixture for ' + suffix)}, ({ fixtureURL }) => {
  const url = new URL(fixtureURL);
  expect(url.search.split('&').slice(0, ${search.split('&').length}).join('&')).toBe(${JSON.stringify(search)});
  expect(url.hash).toBe(${JSON.stringify(hash)});
});
`];
    }));
    const log = hookLog('worker-fixture-urls');
    const project = createProject({
      ...tests,
      'e2e.config.ts': workerFakeConfigSource(1),
      'tests/log.ts': LOG_MODULE,
      'tests/support.ts': `import { test as base } from 'e2e';
import { log } from './log.ts';
export const test = base.extend<{}, { fixtureURL: string }>({
  fixtureURL: [async ({}, use) => {
    log('setup');
    await use(import.meta.url);
    log('teardown');
  }, { scope: 'worker' }],
});
test.beforeEach(() => {});
`,
    });
    try {
      runFixtureCLI(project.dir);
      const instances = new Set(imports).size;
      expect(log.lines()).toEqual([...Array<string>(instances).fill('setup'), ...Array<string>(instances).fill('teardown')]);
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it(
    'sets a worker fixture up once per worker, shares it with the suite hooks, and tears it down after the last test',
    async () => {
      // Declared in a module the test file imports, so the instance outlives the re-import after a failure.
      const support = `import { test as base } from 'e2e';
import { log } from './log.ts';

let starts = 0;
export const test = base
  .extend<{}, { database: { id: number } }>({
    database: [async ({ platform }, use) => {
      starts += 1;
      log('setup:database:' + platform + ':' + starts);
      await use({ id: starts });
      log('teardown:database');
    }, { scope: 'worker' }],
  })
  .extend<{ page: string }>({
    page: async ({ database }, use) => {
      log('setup:page:' + database.id);
      await use('page-' + database.id);
      log('teardown:page');
    },
  });
`;
      const file = `import { test } from './support.ts';
import { log } from './log.ts';

test.describe('suite', () => {
  test.beforeAll(({ database, platform }) => log('beforeAll:' + platform + ':' + database.id));
  test.afterAll(({ database }) => log('afterAll:' + database.id));
  test('first', ({ page, database }) => log('body:first:' + page + ':' + database.id));
  test('fails', () => {
    log('body:fails');
    throw new Error('boom');
  });
  test('after the failure', ({ database }) => log('body:after:' + database.id));
});
`;
      const log = hookLog('worker-fixtures');
      const { outcome, project } = await runProject(
        { 'tests/log.ts': LOG_MODULE, 'tests/support.ts': support, 'tests/worker.e2e.ts': file },
        { config: engineConfig(createFakeEngine().engine) },
      );
      try {
        assertValidReport(outcome.report);
        expect(resultByTitle(outcome, 'first').status).toBe('passed');
        expect(resultByTitle(outcome, 'fails').status).toBe('failed');
        expect(resultByTitle(outcome, 'after the failure').status).toBe('passed');
        expect(outcome.report.run.errors).toEqual([]);
        expect(log.lines()).toEqual([
          'setup:database:fake:1',
          'beforeAll:fake:1',
          'setup:page:1',
          'body:first:page-1:1',
          'teardown:page',
          // `page` is set up for the test that names it, and for no other.
          'body:fails',
          // The failure discards the suite instance; the next test enters a fresh one, on the same database.
          'afterAll:1',
          'beforeAll:fake:1',
          'body:after:1',
          'afterAll:1',
          'teardown:database',
        ]);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'sets a worker fixture up again for a file whose extend() overrides a worker fixture it names, in either file order',
    async () => {
      const support = `import { test as base } from 'e2e';
import { log } from './log.ts';

export const test = base.extend<{}, { account: string; client: { account: string } }>({
  account: [async ({}, use) => { await use('customer'); }, { scope: 'worker' }],
  client: [async ({ account }, use) => {
    log('setup:client:' + account);
    await use({ account });
  }, { scope: 'worker' }],
});
export const adminTest = test.extend<{}, { account: string }>({
  account: [async ({}, use) => { await use('admin'); }, { scope: 'worker' }],
});
`;
      const check = `async ({ account, client }) => {
  if (client.account !== account) throw new Error('account ' + account + ' but client is ' + client.account);
}`;
      const customerFile = `import { test } from './support.ts';\ntest('customer client', ${check});\n`;
      const adminFile = `import { adminTest } from './support.ts';\nadminTest('admin client', ${check});\n`;
      for (const [first, second] of [['customer', 'admin'], ['admin', 'customer']] as const) {
        const files = { customer: customerFile, admin: adminFile };
        const log = hookLog(`worker-override-${first}-first`);
        const { outcome, project } = await runProject(
          { 'tests/log.ts': LOG_MODULE, 'tests/support.ts': support, [`tests/a-${first}.e2e.ts`]: files[first], [`tests/b-${second}.e2e.ts`]: files[second] },
          { config: engineConfig(createFakeEngine().engine, { retries: 0, workers: 1 }) },
        );
        try {
          assertValidReport(outcome.report);
          expect(resultByTitle(outcome, 'customer client').status).toBe('passed');
          expect(resultByTitle(outcome, 'admin client').status).toBe('passed');
          expect(log.lines().toSorted()).toEqual(['setup:client:admin', 'setup:client:customer']);
        } finally {
          project.cleanup();
        }
      }
    },
    120_000,
  );

  it(
    'names the hook or the fixture that left an engine step running, not the test body',
    async () => {
      const file = `import { test as base } from 'e2e';

type Gadget = { hang(options: { timeout: number }): Promise<void> };
const gadgetOf = (context: object): Gadget => (context as { gadget: Gadget }).gadget;
const test = base.extend<{ armed: string }>({
  armed: async ({ context }, use) => {
    void gadgetOf(context).hang({ timeout: 150 });
    await use('armed');
  },
});

test.describe('in beforeEach', () => {
  test.beforeEach(({ context }) => {
    void gadgetOf(context).hang({ timeout: 150 });
  });
  test('hook', () => {});
});

test('test fixture', ({ armed }) => void armed);
`;
      const fake = createFakeEngine({ gadget: true });
      const { outcome, project } = await runProject({ 'tests/device.e2e.ts': file }, { config: engineConfig(fake.engine, { retries: 0, workers: 1 }) });
      const notAwaited = (owner: string): string => `${owner} returned before gadget.hang finished; put \`await\` in front of every step call`;
      try {
        assertValidReport(outcome.report);
        const failure = (title: string): unknown => {
          const error = resultByTitle(outcome, title).attempts[0]?.error;
          return { code: error?.code, message: error?.message };
        };
        expect(failure('hook')).toEqual({ code: 'STEP_NOT_AWAITED', message: notAwaited('the beforeEach hook') });
        expect(failure('test fixture')).toEqual({ code: 'STEP_NOT_AWAITED', message: notAwaited('the fixture "armed" setup') });
        expect(outcome.report.run.errors).toEqual([]);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'still runs afterAll and the worker fixture teardown when the test\'s engine handle cannot open',
    async () => {
      const support = `import { test as base } from 'e2e';
import { log } from './log.ts';

export const test = base.extend<{}, { keeper: string }>({
  keeper: [async ({}, use) => {
    await use('kept');
    log('teardown:keeper');
  }, { scope: 'worker' }],
});
`;
      const file = `import { test } from './support.ts';
import { log } from './log.ts';

test.describe('suite', () => {
  test.beforeAll(({ keeper }) => log('beforeAll:' + keeper));
  test.afterAll(({ keeper }) => log('afterAll:' + keeper));
  test('opens the app', async ({ app }) => {
    log('body');
    await app.open();
  });
});
`;
      const log = hookLog('handle-cannot-open');
      const fake = createFakeEngine({
        onOpen: () => {
          throw new Error('device went away');
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/log.ts': LOG_MODULE, 'tests/support.ts': support, 'tests/a.e2e.ts': file },
        { config: engineConfig(fake.engine, { retries: 0, workers: 1 }) },
      );
      try {
        assertValidReport(outcome.report);
        const result = resultByTitle(outcome, 'opens the app');
        expect(result.status).toBe('failed');
        expect(result.attempts[0]?.error).toMatchObject({ category: 'infrastructure', message: expect.stringContaining('device went away') });
        // The suite hooks and the teardown never reach the engine, so a handle that cannot open stops none of them.
        expect(log.lines()).toEqual(['beforeAll:kept', 'afterAll:kept', 'teardown:keeper']);
        expect(fake.events).toEqual(['start', 'open:0', 'close:0', 'dispose']);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );
});
