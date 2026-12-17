/**
 * Services through the built runner: they start in key order, each after
 * the services it needs and with copies of their values, before the engines
 * and stop in reverse after them, a `server()` env function reads its needs,
 * a failed start stops the ones
 * already started, the start and stop limits abort their signal, a service
 * cancelled while it starts still stops, the yielded value is checked, tests
 * in worker processes and in the runner process call service functions and
 * get copies back, an `env` function reads the services once per run,
 * `e2e list` and the config digest start none, and `e2e mcp` sessions on one
 * config file share one start. An
 * agent tool built from the services by a factory calls them the same ways,
 * a factory that fails stops the services before any app command starts, and
 * a cached replay runs each recorded read-only tool call again and hands the
 * step to the model when one returns anything new, and a `read-write` run
 * that then passes and is confirmed stores its own recording.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { credentials, defineService, secrets, server } from '../../src/index.ts';
import type { AgentToolEntry, E2EConfig, RunEvent, ServerOptions, Service, ServiceNeeds } from '../../src/index.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { installFakeLoopModel, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { freePort } from '../helpers/free-port.ts';
import { contentsUnder, createProject, listProject, resultByTitle, runExisting, runExistingWithConfigFile, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const sessionModule = new URL('../../dist/mcp/session.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/mcp/session.ts');
const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

/** An app that logs its start, with `PORT` and `ALPHA_URL`, and its stop, then serves on `PORT`. */
const SERVER = `const { appendFileSync } = require('node:fs');
appendFileSync('events.log', 'app start ' + process.env.PORT + ' ' + process.env.ALPHA_URL + '\\n');
process.on('SIGTERM', () => {
  appendFileSync('events.log', 'app stop\\n');
  process.exit(0);
});
require('node:http').createServer((_request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');
`;

/**
 * An app server like `SERVER` that, on SIGTERM, logs `app stopping` and
 * waits for a `release` file before it logs `app stop` and exits.
 */
const SLOW_SERVER = `const { appendFileSync, existsSync } = require('node:fs');
appendFileSync('events.log', 'app start\\n');
process.on('SIGTERM', () => {
  appendFileSync('events.log', 'app stopping\\n');
  setInterval(() => {
    if (existsSync('release')) {
      appendFileSync('events.log', 'app stop\\n');
      process.exit(0);
    }
  }, 20);
});
require('node:http').createServer((_request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');
`;

/** A service module for file-backed configs: each service logs its start, its calls, and its stop to `events.log`. */
const SERVICES = `import { appendFileSync } from 'node:fs';
import { defineService } from 'e2e';

const log = (line: string) => appendFileSync(new URL('./events.log', import.meta.url), line + '\\n');

export const logged = (name: string) =>
  defineService({
    async *start() {
      log('start ' + name);
      yield {
        url: 'http://' + name + '.test',
        record: (what: string) => {
          log(name + ' record ' + what);
          return what.length;
        },
        fail: () => {
          throw new TypeError(name + ' is down');
        },
      };
      log('stop ' + name);
    },
  });
`;

/** A config file whose `app` server serves `server.cjs` on `port`. */
const configFile = (port: number): string => `import { appendFileSync } from 'node:fs';
import { defineConfig, server } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';
import { logged } from './services.ts';

const alpha = logged('alpha');
const beta = logged('beta');
const app = server({
  executable: ${JSON.stringify(process.execPath)},
  args: ['server.cjs'],
  port: ${port},
  shutdownTimeout: 2000,
  autoStart: false,
  needs: { alpha },
  env: ({ port, services }) => {
    appendFileSync(new URL('./events.log', import.meta.url), 'env\\n');
    return { PORT: String(port), ALPHA_URL: services.alpha.url };
  },
});

export default defineConfig({
  workers: 2,
  services: {
    alpha,
    beta,
    app,
  },
  targets: [{ name: 'fake', engine: createFakeEngine().engine, needs: { app } }],
});
`;

/** A test file whose test records its worker's pid through `services.alpha`. */
const recordingTest = (title: string): string => `import { test } from 'e2e';
test('${title}', async ({ services }) => {
  const alpha = services['alpha'] as { record(what: string): Promise<number> };
  const length = await alpha.record(String(process.pid));
  if (length !== String(process.pid).length) {
    throw new Error('record returned ' + length);
  }
});
`;

/** The run's errors as code and message. */
const runErrors = (outcome: RunOutcome) => outcome.report.run.errors.map(({ code, message }) => ({ code, message }));

/** The last attempt's error message of the test titled `title`. */
const failureOf = (outcome: RunOutcome, title: string): string | undefined =>
  outcome.results.find((result) => result.test.title === title)?.attempts.at(-1)?.error?.message;

/** A port nothing answers on, for a server a test never lets the runner spawn. */
const UNSERVED_PORT = 1;

/** A `server()` that runs `server.cjs` ready on `port`, with `env` as its env and `extra` on top. */
function appServer(env: NonNullable<ServerOptions['env']>, extra: Partial<ServerOptions> = {}, port = UNSERVED_PORT) {
  return server({ executable: process.execPath, args: ['server.cjs'], port, shutdownTimeout: 2000, env, ...extra });
}

/** A fake target named `name`. */
const appTarget = (name = 'fake') => ({ name, engine: createFakeEngine().engine });

/**
 * A config on the fake engine whose `alpha` and `beta` services and app
 * command log to `events.log` in `dir`, as `configFile` does. The app runs
 * `SERVER` on `port`, so sessions that open on it share one process.
 * `failing` names a service that throws as it starts, or `env` for an env
 * function that throws. `agents` is the config's agents.
 */
function loggingConfig(dir: string, port: number, failing?: string, agents?: E2EConfig['agents']): E2EConfig {
  const log = (line: string): void => appendFileSync(path.join(dir, 'events.log'), `${line}\n`);

  const service = (name: string): Service =>
    defineService({
      async *start() {
        log(`start ${name}`);

        if (name === failing) {
          throw new Error(`${name} is down`);
        }

        yield {
          url: `http://${name}.test`,
          record: (what: string) => {
            log(`${name} record ${what}`);

            return what.length;
          },
        };

        log(`stop ${name}`);
      },
    });

  const alpha = service('alpha');
  const beta = service('beta');
  return {
    services: {
      alpha,
      beta,
      app: server({
        executable: process.execPath,
        args: ['server.cjs'],
        port,
        shutdownTimeout: 2000,
        needs: { alpha },
        env: ({ port: listening, services }) => {
          log('env');

          if (failing === 'env') {
            throw new Error('env is down');
          }

          return { PORT: String(listening), ALPHA_URL: (services.alpha as { url: string }).url };
        },
      }),
    },
    ...(agents === undefined ? {} : { agents }),
    targets: [{ name: 'kiosk', engine: createFakeEngine().engine }],
  };
}

/** A JSON-RPC message from `e2e mcp`: the answer to the request with `id`, or a notification without one. */
type McpMessage = { readonly id?: number; readonly result?: { readonly isError?: boolean; readonly content: readonly { readonly text: string }[] } };

/** The lines of `events.log` in the project. */
const eventLines = (project: Pick<FixtureProject, 'dir'>): string[] => readFileSync(path.join(project.dir, 'events.log'), 'utf8').trim().split('\n');

const PASSING_TEST = `import { test } from 'e2e';
test('passes', async () => {});
`;

/** A test that has its agent record through the `alpha` service. */
const AGENT_TEST = `import { test } from 'e2e';
test('records through the agent', async ({ agent }) => {
  await agent.act('record from the agent');
});
`;

/** A tool factory whose tool reads the `alpha` service's URL and records `what` through it. */
const recordTool: AgentToolEntry = ({ services }) => {
  const alpha = services['alpha'] as { url: string; record(what: string): Promise<number> };

  return defineTool(
    { description: 'Records a line through the alpha service.', inputSchema: z.object({ what: z.string() }), execute: async ({ what }) => `${alpha.url} ${await alpha.record(what)}` },
    { mutates: false },
  );
};

/** A config file whose agent records through the `alpha` service of `./services.ts`, on the fake engine with no app command. */
const AGENT_CONFIG = `import { defineConfig } from 'e2e';
import { defineTool } from 'e2e/agent';
import { z } from 'zod';
import { createFakeEngine } from '../../helpers/fake-engine.ts';
import { installFakeLoopModel } from '../../helpers/fake-loop-model.ts';
import { logged } from './services.ts';

const model = installFakeLoopModel((call) =>
  call.toolResults.length === 0
    ? [{ toolName: 'record', input: { what: 'from the agent' } }]
    : [{ toolName: 'complete_step', input: { status: call.lastToolResult === 'http://alpha.test 14' ? 'passed' : 'failed', summary: call.lastToolResult } }]);

export default defineConfig({
  workers: 1,
  cache: 'off',
  services: { alpha: logged('alpha') },
  targets: [{ name: 'fake', engine: createFakeEngine().engine }],
  agents: {
    default: {
      model,
      tools: {
        record: ({ services }) => defineTool(
          { inputSchema: z.object({ what: z.string() }), execute: async ({ what }) => services.alpha.url + ' ' + await services.alpha.record(what) },
          { mutates: false },
        ),
      },
    },
  },
});
`;

describe('services', { timeout: 60_000 }, () => {
  const projects: FixtureProject[] = [];

  afterEach(() => {
    for (const project of projects.splice(0)) {
      project.cleanup();
    }
  });

  /** Runs `files` in-process with `config` on top of the fake target. */
  async function runInProcess(files: Readonly<Record<string, string>>, config: Partial<E2EConfig>, runOptions = {}): Promise<RunOutcome> {
    const { outcome, project } = await runProject(files, { config, runOptions });

    projects.push(project);

    return outcome;
  }

  it('starts services in key order before the engines, stops them in reverse after, and serves calls from worker processes', async () => {
    const port = await freePort();
    const project = createProject({
      'services.ts': SERVICES,
      'server.cjs': SERVER,
      'e2e.config.ts': configFile(port),
      'tests/one.e2e.ts': recordingTest('one'),
      'tests/two.e2e.ts': recordingTest('two'),
      'tests/fail.e2e.ts': `import { test } from 'e2e';
test('calls a function that throws', async ({ services }) => {
  await (services['beta'] as { fail(): Promise<void> }).fail();
});
`,
    });

    projects.push(project);

    const outcome = await runExistingWithConfigFile(project, {});

    const events = eventLines(project);

    expect(runErrors(outcome)).toEqual([]);
    expect(events.filter((line) => !line.includes(' record '))).toEqual([
      'start alpha',
      'start beta',
      'env',
      `app start ${port} http://alpha.test`,
      'app stop',
      'stop beta',
      'stop alpha',
    ]);

    const recordedPids = events.filter((line) => line.startsWith('alpha record ')).map((line) => Number(line.slice('alpha record '.length)));

    expect(recordedPids).toHaveLength(2);
    expect(recordedPids).not.toContain(process.pid);
    expect(outcome.results.filter((result) => result.status === 'passed').map((result) => result.test.title).toSorted()).toEqual(['one', 'two']);
    expect(failureOf(outcome, 'calls a function that throws')).toBe('services.beta.fail() failed: beta is down');
    expect(runErrors(outcome)).toEqual([]);
  });

  it('copies data to tests in the runner process and calls functions there', async () => {
    const items = ['first'];

    class InboxError extends Error {
      override readonly name = 'InboxError';
      readonly code = 'E_GONE';
    }

    class Inbox {
      readonly url = 'http://inbox.test';
    }

    const shared = { count: 1 };
    const loop: Record<string, unknown> = { name: 'loop' };

    loop['self'] = loop;

    const outcome = await runInProcess(
      {
        'tests/calls.e2e.ts': `import { expect, test } from 'e2e';
type Store = {
  items: string[];
  when: Date;
  bytes: Uint8Array;
  nested: { readers: { read(): Promise<string> }[] };
  pair: { count: number }[];
  loop: { name: string; self: unknown; reader: { read(): Promise<string> } };
  tags: Set<string>;
  byName: Map<string, { id: number }>;
  size(): Promise<number>;
  add(item: unknown): Promise<number>;
  fail(): Promise<void>;
  reject(): Promise<void>;
  leak(): Promise<unknown>;
  find(): Promise<unknown>;
};
class Note {
  readonly text = 'hi';
}
test('reads data and calls functions', async ({ services }) => {
  const store = services['store'] as Store;
  store.items.push('local');
  expect(await store.size()).toBe(1);
  expect(await store.add('second')).toBe(2);
  expect(store.when instanceof Date).toBe(true);
  expect(store.bytes instanceof Uint8Array).toBe(true);
  expect(await store.nested.readers[0]!.read()).toBe('read');
});
test('keeps shared references, cycles, maps, and sets', async ({ services }) => {
  const store = services['store'] as Store;
  expect(store.pair[0]).toBe(store.pair[1]);
  expect(store.loop.self).toBe(store.loop);
  expect(await store.loop.reader.read()).toBe('loop');
  expect(store.tags).toEqual(new Set(['a']));
  expect(store.byName.get('ada')).toEqual({ id: 1 });
});
test('gets a copy of a thrown error', async ({ services }) => {
  await (services['store'] as Store).fail();
});
test('gets the name and properties of a thrown error', async ({ services }) => {
  const error: unknown = await (services['store'] as Store).reject().catch((cause: unknown) => cause);
  expect(error instanceof Error).toBe(true);
  expect(error).toMatchObject({ name: 'InboxError', code: 'E_GONE', message: 'services.store.reject() failed: the inbox is gone' });
});
test('passes an argument that cannot be copied', async ({ services }) => {
  await (services['store'] as Store).add(() => 'x');
});
test('passes a class instance', async ({ services }) => {
  await (services['store'] as Store).add({ note: new Note() });
});
test('gets a result that cannot be copied', async ({ services }) => {
  await (services['store'] as Store).leak();
});
test('gets a class instance', async ({ services }) => {
  await (services['store'] as Store).find();
});
`,
      },
      {
        services: {
          store: defineService({
            // @ts-expect-error leak and find return values that can't be copied, so the runtime check can refuse them
            async *start() {
              yield {
                items,
                when: new Date(0),
                bytes: Buffer.from('abc'),
                nested: { readers: [{ read: () => 'read' }] },
                pair: [shared, shared],
                loop: Object.assign(loop, { reader: { read: () => 'loop' } }),
                tags: new Set(['a']),
                byName: new Map([['ada', { id: 1 }]]),
                size: () => items.length,
                add: (item: string) => items.push(item),
                fail: () => {
                  throw new RangeError('the store is full');
                },
                reject: () => {
                  throw new InboxError('the inbox is gone');
                },
                leak: () => () => 'a function',
                find: () => new Inbox(),
              };
            },
          }),
        },
      },
    );

    expect(failureOf(outcome, 'reads data and calls functions')).toBeUndefined();
    expect(failureOf(outcome, 'keeps shared references, cycles, maps, and sets')).toBeUndefined();
    expect(items).toEqual(['first', 'second']);
    expect(failureOf(outcome, 'gets a copy of a thrown error')).toBe('services.store.fail() failed: the store is full');
    expect(failureOf(outcome, 'gets the name and properties of a thrown error')).toBeUndefined();
    expect(failureOf(outcome, 'passes an argument that cannot be copied')).toBe("services.store.add() was passed a function at arguments[0], which can't be copied to the service");
    expect(failureOf(outcome, 'passes a class instance')).toBe(
      "services.store.add() was passed an instance of Note at arguments[0].note, which loses its class when it's copied to the service. Put its data in a plain object",
    );
    expect(failureOf(outcome, 'gets a result that cannot be copied')).toBe("services.store.leak() failed: it returned a function, which can't be copied to the caller");
    expect(failureOf(outcome, 'gets a class instance')).toBe(
      "services.store.find() failed: it returned an instance of Inbox, which loses its class when it's copied to the caller. Put its data in a plain object",
    );
  });

  it('gives each worker in the runner process its own copy of the data', async () => {
    const outcome = await runInProcess(
      {
        'tests/a.e2e.ts': `import { expect, test } from 'e2e';
test('adds an item', async ({ services }) => {
  const list = services['list'] as { items: string[] };
  list.items.push('added');
  expect(list.items).toEqual(['first', 'added']);
});
`,
      },
      {
        services: {
          list: defineService({
            async *start() {
              yield { items: ['first'] };
            },
          }),
        },
        targets: [
          { name: 'a', engine: createFakeEngine().engine },
          { name: 'b', engine: createFakeEngine().engine },
        ],
      },
    );

    expect(outcome.results.map((result) => [result.target.name, result.status])).toEqual([
      ['a', 'passed'],
      ['b', 'passed'],
    ]);
  });

  it('gives the services to suite hooks and to fixtures of both scopes', async () => {
    const outcome = await runInProcess(
      {
        'tests/a.e2e.ts': `import { expect, test as base } from 'e2e';
type Mail = { url: string; count(): Promise<number> };
const test = base.extend<{ testUrl: string }, { workerUrl: string }>({
  workerUrl: [
    async ({ services }, use) => {
      await use((services['mail'] as Mail).url);
    },
    { scope: 'worker' },
  ],
  testUrl: async ({ services }, use) => {
    await use((services['mail'] as Mail).url);
  },
});
let counted = 0;
test.beforeAll(async ({ services }) => {
  counted = await (services['mail'] as Mail).count();
});
test('reads services in hooks and fixtures', async ({ workerUrl, testUrl }) => {
  expect([counted, workerUrl, testUrl]).toEqual([3, 'http://mail.test', 'http://mail.test']);
});
`,
      },
      {
        services: {
          mail: defineService({
            async *start() {
              yield { url: 'http://mail.test', count: () => 3 };
            },
          }),
        },
      },
    );

    expect(outcome.results.map((result) => [result.status, result.attempts.at(-1)?.error?.message])).toEqual([['passed', undefined]]);
  });

  it('gives each worker process its own copy of the data, sends every call to the one service in the runner process, and puts the test line in the stack of a failure', async () => {
    const changingTest = (title: string): string => `import { expect, test } from 'e2e';
test('${title}', async ({ services }) => {
  const counter = services['counter'] as { items: string[]; bump(pid: number): Promise<number>; fail(): Promise<void> };
  expect(counter.items).toEqual(['first']);
  counter.items.push('${title}');
  await counter.bump(process.pid);
  const error = await counter.fail().catch((cause: unknown) => cause);
  expect(String((error as Error).stack)).toMatch(/at .*${title}\\.e2e\\.ts\\S*:\\d+:\\d+/);
});
`;

    const project = createProject({
      'e2e.config.ts': `import { appendFileSync } from 'node:fs';
import { defineConfig, defineService } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

let count = 0;
const counter = defineService({
  async *start() {
    yield {
      items: ['first'],
      bump: (pid: number) => {
        count += 1;
        appendFileSync(new URL('./events.log', import.meta.url), 'bump ' + count + ' from ' + pid + ' in ' + process.pid + '\\n');
        return count;
      },
      fail: () => {
        throw new Error('the counter is down');
      },
    };
  },
});

export default defineConfig({
  workers: 2,
  services: { counter },
  targets: [{ name: 'fake', engine: createFakeEngine().engine }],
});
`,
      'tests/one.e2e.ts': changingTest('one'),
      'tests/two.e2e.ts': changingTest('two'),
    });

    projects.push(project);

    const outcome = await runExistingWithConfigFile(project, {});

    expect(outcome.results.map((result) => result.status)).toEqual(['passed', 'passed']);

    const bumps = eventLines(project).map((line) => /^bump (\d+) from (\d+) in (\d+)$/.exec(line)?.slice(1).map(Number));

    expect(bumps.map((bump) => bump?.[0])).toEqual([1, 2]);

    const workerPids = new Set(bumps.map((bump) => bump?.[1]));

    expect(workerPids.size).toBe(2);
    expect(workerPids.has(process.pid)).toBe(false);
    expect(bumps.map((bump) => bump?.[2])).toEqual([process.pid, process.pid]);
  });

  it('calls functions without this, copies arguments and results both ways, and puts the test line in the stack of a failure', async () => {
    const received: string[][] = [];

    const outcome = await runInProcess(
      {
        'tests/stack.e2e.ts': `import { expect, test } from 'e2e';
type Tools = {
  self(): Promise<string>;
  greet(name: string): Promise<string>;
  keep(items: string[]): Promise<string[]>;
  fail(): Promise<void>;
};
test('calls functions', async ({ services }) => {
  const tools = services['tools'] as Tools;
  expect(await tools.self()).toBe('no this');
  expect(await tools.greet('ada')).toBe('hi ada');
  const items = ['a'];
  const kept = await tools.keep(items);
  expect(kept).toEqual(['a', 'kept']);
  expect(items).toEqual(['a']);
  kept.push('local');
});
test('fails', async ({ services }) => {
  const error = await (services['tools'] as Tools).fail().catch((cause: unknown) => cause);
  expect(error instanceof Error).toBe(true);
  const stack = (error as Error).stack ?? '';
  expect(stack.split('\\n')[0]).toBe('Error: services.tools.fail() failed: the tool is down');
  expect(stack).toMatch(/at .*stack\\.e2e\\.ts\\S*:\\d+:\\d+/);
});
`,
      },
      {
        services: {
          tools: defineService({
            async *start() {
              yield {
                self(this: unknown) {
                  return this === undefined ? 'no this' : 'has this';
                },
                greet: (name: string) => `hi ${name}`,
                keep: (items: string[]) => {
                  received.push(items);
                  items.push('kept');
                  return items;
                },
                fail: () => {
                  throw new Error('the tool is down');
                },
              };
            },
          }),
        },
      },
    );

    expect(outcome.results.map((result) => [result.test.title, result.status, failureOf(outcome, result.test.title)])).toEqual([
      ['calls functions', 'passed', undefined],
      ['fails', 'passed', undefined],
    ]);
    expect(received).toEqual([['a', 'kept']]);
  });

  it('keeps the type of nested maps and sets, regular expressions, built-in errors, buffers, typed arrays, bigints, and undefined', async () => {
    const outcome = await runInProcess(
      {
        'tests/types.e2e.ts': `import { expect, test } from 'e2e';
test('reads each type', async ({ services }) => {
  const kept = services['kept'] as {
    groups: Map<string, Set<Map<string, number>>>;
    pattern: RegExp;
    failure: TypeError;
    buffer: Buffer;
    floats: Float64Array;
    big: bigint;
    missing: undefined;
  };
  const [members] = [...(kept.groups.get('admins') ?? [])];
  expect(members instanceof Map && members.get('ada')).toBe(1);
  expect(kept.pattern instanceof RegExp && kept.pattern.source + '/' + kept.pattern.flags).toBe('in(box)?/gi');
  expect(kept.failure instanceof TypeError && kept.failure.message).toBe('bad type');
  expect(Buffer.isBuffer(kept.buffer) && kept.buffer.toString()).toBe('abc');
  expect(kept.floats instanceof Float64Array && kept.floats[0]).toBe(1.5);
  expect(kept.big).toBe(10n ** 20n);
  expect('missing' in kept && kept.missing === undefined).toBe(true);
});
`,
      },
      {
        services: {
          kept: defineService({
            async *start() {
              yield {
                groups: new Map([['admins', new Set([new Map([['ada', 1]])])]]),
                pattern: /in(box)?/gi,
                failure: new TypeError('bad type'),
                buffer: Buffer.from('abc'),
                floats: new Float64Array([1.5]),
                big: 10n ** 20n,
                missing: undefined,
              };
            },
          }),
        },
      },
    );

    expect(runErrors(outcome)).toEqual([]);
    expect(outcome.results.map((result) => [result.status, failureOf(outcome, result.test.title)])).toEqual([['passed', undefined]]);
  });

  it('calls an env function once, after the services before it start', async () => {
    const port = await freePort();
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    const seen: unknown[] = [];
    const notices: string[] = [];

    const outcome = await runExisting(project, {
      runOptions: {
        onEvent: (event: RunEvent) => {
          if (event.type === 'notice') {
            notices.push(event.message);
          }
        },
      },
      config: (() => {
        const alpha = defineService({
          async *start() {
            yield { url: 'http://alpha.test' };
          },
        });
        return {
          services: {
            alpha,
            app: server({
              executable: process.execPath,
              args: ['server.cjs'],
              port,
              shutdownTimeout: 2000,
              needs: { alpha },
              env: ({ port: listening, services }) => {
                seen.push({ listening, services });
                return { PORT: String(listening), ALPHA_URL: services.alpha.url };
              },
            }),
          },
          targets: [appTarget()],
        };
      })(),
    });

    expect(seen).toEqual([{ listening: port, services: { alpha: { url: 'http://alpha.test' } } }]);
    expect(readFileSync(path.join(project.dir, 'events.log'), 'utf8')).toBe(`app start ${port} http://alpha.test\napp stop\n`);
    expect(runErrors(outcome)).toEqual([]);
    // The runner started the app itself, so it got the variables and there's nothing to warn about.
    expect(notices.filter((notice) => notice.includes("didn't get the variables"))).toEqual([]);
  });

  it.each([
    { returned: () => ({ PORT: 4000 }), message: 'service "app" env.PORT must be a string, got' },
    { returned: () => 'PORT=4000', message: 'service "app" env must return an object of variable names to strings, like { PORT: \'3000\' }, got a string' },
    { returned: () => new Map([['PORT', '4000']]), message: 'service "app" env must return an object of variable names to strings, like { PORT: \'3000\' }, got an object' },
    {
      returned: () => {
        throw new Error('no port today');
      },
      message: 'service "app" env threw: no port today',
    },
  ])('fails the run before spawning when an env function returns $message', async ({ returned, message }) => {
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    // @ts-expect-error -- each case returns what the env type refuses, so the runner's own check is what fails the run.
    const outcome = await runExisting(project, { config: { services: { app: appServer(returned) }, targets: [appTarget()] } });

    expect(runErrors(outcome)).toEqual([{ code: 'INVALID_CONFIG', message: expect.stringContaining(message) }]);
    expect(existsSync(path.join(project.dir, 'events.log'))).toBe(false);
  });

  it('keeps the code of an error an env function throws with one', async () => {
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    const outcome = await runExisting(project, {
      config: {
        services: {
          app: appServer(() => {
            throw new InfrastructureError('APP_UNREACHABLE', 'the database is down');
          }),
        },
        targets: [appTarget()],
      },
    });

    expect(runErrors(outcome)).toEqual([{ code: 'APP_UNREACHABLE', message: 'the database is down' }]);
  });

  it('fails the run as a config error when an env function passes a service a value it cannot copy', async () => {
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    const alpha = defineService({
      async *start() {
        yield { take: (value: string) => value };
      },
    });
    const outcome = await runExisting(project, {
      config: {
        services: {
          alpha,
          app: server({
            executable: process.execPath,
            args: ['server.cjs'],
            port: UNSERVED_PORT,
            shutdownTimeout: 2000,
            needs: { alpha },
            env: async ({ services }) => {
              return { PORT: String(UNSERVED_PORT), ALPHA: await services.alpha.take((() => 'not data') as unknown as string) };
            },
          }),
        },
        targets: [appTarget()],
      },
    });

    expect(runErrors(outcome)).toEqual([{ code: 'INVALID_CONFIG', message: expect.stringContaining('service "app" env threw: services.alpha.take()') }]);
    expect(outcome.exitCode).toBe(2);
  });

  it('serves the targets of one run from one server, and gives every run its own port', async () => {
    // Satya's acceptance case: two browsers on one frontend, and two runs of the config at once, each its own process.
    const project = createProject({
      'server.cjs': SERVER,
      'tests/a.e2e.ts': PASSING_TEST,
      'e2e.config.ts': `import { appendFileSync } from 'node:fs';
import { defineConfig, server } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

export default defineConfig({
  services: {
    frontend: server({
      executable: process.execPath,
      args: ['server.cjs'],
      shutdownTimeout: 2000,
      env: ({ port }) => {
        appendFileSync(new URL('./events.log', import.meta.url), 'env ' + port + '\\n');
        return { PORT: String(port), ALPHA_URL: 'shared' };
      },
    }),
  },
  targets: [
    { name: 'chromium', engine: createFakeEngine({ app: { service: 'frontend' } }).engine },
    { name: 'firefox', engine: createFakeEngine({ app: { service: 'frontend' } }).engine },
  ],
});
`,
    });

    projects.push(project);

    const run = async (output: string): Promise<{ code: number | null; passed: number }> => {
      const child = spawn(process.execPath, [CLI, 'run', '--output', output], { cwd: project.dir, env: { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1' }, stdio: 'ignore' });
      const [code] = (await once(child, 'exit')) as [number | null];
      const report = JSON.parse(readFileSync(path.join(project.dir, output, 'report.json'), 'utf8')) as { run: { summary: { passed: number } } };
      return { code, passed: report.run.summary.passed };
    };
    const runs = await Promise.all([run('.e2e-a'), run('.e2e-b')]);

    expect(runs).toEqual([{ code: 0, passed: 2 }, { code: 0, passed: 2 }]);

    const ports = eventLines(project).filter((line) => line.startsWith('env ')).map((line) => Number(line.slice('env '.length)));

    expect(ports).toHaveLength(2);
    expect(new Set(ports).size).toBe(2);
    expect(eventLines(project).filter((line) => line.startsWith('app start')).toSorted()).toEqual(ports.map((port) => `app start ${port} shared`).toSorted());
  }, 60_000);

  it('calls an env function when reuseExisting uses a process that is already running', async () => {
    const port = await freePort();
    const listening = createServer((_request, response) => response.end('ready')).listen(port, '127.0.0.1');

    await once(listening, 'listening');

    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    let calls = 0;
    const notices: string[] = [];
    const setups: string[] = [];

    try {
      const outcome = await runExisting(project, {
        runOptions: {
          onEvent: (event: RunEvent) => {
            if (event.type === 'notice') {
              notices.push(event.message);
            }
            if (event.type === 'setup' && event.step.kind === 'service' && event.state === 'finished') {
              setups.push(`${event.step.label} ${event.outcome ?? 'ready'}`);
            }
          },
        },
        config: {
          services: {
            app: appServer(() => {
              calls += 1;
              return { PORT: String(port) };
            }, { reuseExisting: true }, port),
          },
          targets: [appTarget()],
        },
      });

      expect(outcome.results.map((result) => result.status)).toEqual(['passed']);
      expect(calls).toBe(1);
      expect(existsSync(path.join(project.dir, 'events.log'))).toBe(false);
      expect(notices.filter((notice) => notice.includes("didn't get the variables from its env function"))).toHaveLength(1);
      expect(setups).toEqual(['service "app" reused']);
    } finally {
      listening.close();
    }
  });

  it('drops an undefined value an env function returns, so the app keeps the variable it inherits', async () => {
    const port = await freePort();
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    const outcome = await runExisting(project, {
      config: {
        services: { app: appServer(() => ({ PORT: String(port), ALPHA_URL: undefined }), { inheritEnv: ['ALPHA_URL'] }, port) },
        targets: [appTarget()],
      },
      runOptions: { env: { ...process.env, CI: '', ALPHA_URL: 'inherited' } },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual([`app start ${port} inherited`, 'app stop']);
  });

  it('fails with APP_UNREACHABLE when an env function does not return within startupTimeout, and stops the services', async () => {
    const events: string[] = [];

    const outcome = await runInProcess(
      { 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          alpha: defineService({
            async *start() {
              yield {};
              events.push('stop alpha');
            },
          }),
          app: appServer(() => new Promise(() => undefined), { startupTimeout: 200 }),
        },
        targets: [appTarget()],
      },
    );

    expect(runErrors(outcome)).toEqual([{ code: 'APP_UNREACHABLE', message: 'service "app" env didn\'t return within 200 ms' }]);
    expect(events).toEqual(['stop alpha']);
    expect(outcome.results.some((result) => result.status === 'passed')).toBe(false);
  });

  it('stops waiting for an env function and stops the services when the run is interrupted', async () => {
    const interrupt = new AbortController();
    const events: string[] = [];

    const outcome = await runInProcess(
      { 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          alpha: defineService({
            async *start() {
              yield {};
              events.push('stop alpha');
            },
          }),
          app: appServer(() => {
            interrupt.abort();
            return new Promise(() => undefined);
          }),
        },
        targets: [appTarget()],
      },
      { interruptSignal: interrupt.signal },
    );

    expect(outcome.status).toBe('interrupted');
    expect(runErrors(outcome)).toEqual([]);
    expect(events).toEqual(['stop alpha']);
  });

  it('stops the services that started when a later one fails to start, and starts no server after it', async () => {
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    const events: string[] = [];

    const outcome = await runExisting(project, {
      config: {
        services: {
          first: defineService({
            async *start() {
              events.push('start first');
              yield {};
              events.push('stop first');
            },
          }),
          broken: defineService({
            // oxlint-disable-next-line require-yield -- this service fails or is stopped before it yields, which is what the test checks
            async *start() {
              events.push('start broken');
              throw new Error('port 4010 is taken');
            },
          }),
          never: defineService({
            async *start() {
              events.push('start never');
              yield {};
            },
          }),
          app: appServer({ PORT: String(UNSERVED_PORT) }),
        },
        targets: [appTarget()],
      },
    });

    expect(events).toEqual(['start first', 'start broken', 'stop first']);
    expect(runErrors(outcome)).toEqual([{ code: 'SERVICE_START_FAILED', message: 'service "broken" failed to start: port 4010 is taken' }]);
    expect(outcome.exitCode).toBe(3);
    expect(outcome.results.some((result) => result.status === 'passed')).toBe(false);
    expect(existsSync(path.join(project.dir, 'events.log'))).toBe(false);
  });

  it('reports a cleanup error for a service that fails to stop after a later one fails to start', async () => {
    const outcome = await runInProcess({ 'tests/a.e2e.ts': PASSING_TEST }, {
      services: {
        first: defineService({
          async *start() {
            yield {};
            throw new Error('could not flush the inbox');
          },
        }),
        broken: defineService({
          // oxlint-disable-next-line require-yield -- this service fails before it yields, which is what the test checks
          async *start() {
            throw new Error('port 4010 is taken');
          },
        }),
      },
    });

    expect(outcome.report.run.errors.map(({ code, message, phase }) => ({ code, message, phase }))).toEqual([
      { code: 'SERVICE_STOP_FAILED', message: 'service "first" failed to stop: could not flush the inbox', phase: 'cleanup' },
      { code: 'SERVICE_START_FAILED', message: 'service "broken" failed to start: port 4010 is taken', phase: undefined },
    ]);
  });

  const startCases: { start: Service['start']; error: { code: string; message: string } }[] = [
    {
      start: async function* () {},
      error: {
        code: 'SERVICE_START_FAILED',
        message: 'service "inbox" finished without yielding. Yield a value once between the startup code and the stop code',
      },
    },
    {
      // @ts-expect-error -- a generator that isn't async, which the runner refuses
      start: function* () {
        yield {};
      },
      error: { code: 'SERVICE_START_FAILED', message: 'service "inbox" needs an async generator for start, like async *start() { ... }' },
    },
    {
      // @ts-expect-error -- a plain function, which the runner refuses
      start: () => ({ url: 'http://inbox.test' }),
      error: { code: 'SERVICE_START_FAILED', message: 'service "inbox" needs an async generator for start, like async *start() { ... }' },
    },
    {
      // @ts-expect-error -- an async function that isn't a generator; its rejection must not go unhandled
      start: async () => {
        throw new Error('no inbox today');
      },
      error: { code: 'SERVICE_START_FAILED', message: 'service "inbox" needs an async generator for start, like async *start() { ... }' },
    },
    {
      // @ts-expect-error -- an async iterator whose next() throws instead of returning a promise
      start: () => ({
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          throw new Error('no inbox today');
        },
      }),
      error: { code: 'SERVICE_START_FAILED', message: 'service "inbox" failed to start: no inbox today' },
    },
    {
      start: async function* () {
        yield {};
        throw new Error('could not flush the inbox');
      },
      error: { code: 'SERVICE_STOP_FAILED', message: 'service "inbox" failed to stop: could not flush the inbox' },
    },
  ];

  it.each(startCases)('reports $error.message', async ({ start, error }) => {
    const outcome = await runInProcess({ 'tests/a.e2e.ts': PASSING_TEST }, { services: { inbox: { start } } });

    expect(runErrors(outcome)).toEqual([error]);
  });

  it.each(['the plain object', 'the map'])('refuses a function a map reaches through a shared reference when %s is walked first', async (first) => {
    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          inbox: defineService({
            async *start() {
              const shared: { owner?: unknown } = {};
              const owner = { shared, read: () => 1 };

              shared.owner = owner;

              const map = new Map([[1, shared]]);

              yield first === 'the map' ? { map, owner } : { owner, map };
            },
          }),
        },
      },
    );

    expect(runErrors(outcome).map(({ code }) => code)).toEqual(['INVALID_SERVICE_VALUE']);
  });

  it('refuses an instance of an array subclass', async () => {
    class Inboxes extends Array<string> {}

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          inbox: defineService({
            async *start() {
              yield { inboxes: Inboxes.from(['ada']) };
            },
          }),
        },
      },
    );

    expect(runErrors(outcome)).toEqual([
      {
        code: 'INVALID_SERVICE_VALUE',
        message: 'service "inbox" yielded an instance of Inboxes at inboxes, which loses its class when it\'s copied to tests. Put its data in a plain object',
      },
    ]);
  });

  it('aborts the signal and fails the run when a service does not yield within the start limit', async () => {
    let reason: unknown;

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          slow: defineService({
            startupTimeout: 100,
            // oxlint-disable-next-line require-yield -- this service fails or is stopped before it yields, which is what the test checks
            async *start({ signal }) {
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
              reason = signal.reason;
            },
          }),
        },
      },
    );

    expect(runErrors(outcome)).toEqual([{ code: 'SERVICE_START_FAILED', message: 'service "slow" didn\'t yield within 0.1 seconds' }]);
    await expect.poll(() => reason).toBeInstanceOf(Error);
  });

  it('aborts the signal of a service still starting when the run is interrupted', async () => {
    const interrupt = new AbortController();
    let aborted = false;

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          slow: defineService({
            // oxlint-disable-next-line require-yield -- this service fails or is stopped before it yields, which is what the test checks
            async *start({ signal }) {
              const done = new Promise((resolve) => signal.addEventListener('abort', resolve));
              interrupt.abort();
              await done;
              aborted = true;
            },
          }),
        },
      },
      { interruptSignal: interrupt.signal },
    );

    expect(outcome.status).toBe('interrupted');
    expect(runErrors(outcome)).toEqual([]);
    await expect.poll(() => aborted).toBe(true);
  });

  it.each([
    { cancel: 'the run is interrupted', options: {}, runOptions: (interrupt: AbortController) => ({ interruptSignal: interrupt.signal }), errors: [] },
    {
      cancel: 'it does not yield within the start limit',
      options: { startupTimeout: 100 },
      runOptions: () => ({}),
      errors: [{ code: 'SERVICE_START_FAILED', message: 'service "late" didn\'t yield within 0.1 seconds' }],
    },
  ])('runs the stop code of a service that yields after $cancel, before the run ends', async ({ options, runOptions, errors }) => {
    const interrupt = new AbortController();
    const events: string[] = [];

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          late: defineService({
            ...options,
            async *start({ signal }) {
              const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve));
              interrupt.abort();
              await aborted;
              await new Promise((resolve) => setTimeout(resolve, 100));
              events.push('yield late');
              yield {};
              events.push('stop late');
            },
          }),
        },
      },
      runOptions(interrupt),
    );

    expect(runErrors(outcome)).toEqual(errors);
    expect(events).toEqual(['yield late', 'stop late']);
  });

  it.each([
    { cancel: 'the run is interrupted', options: {}, runOptions: (interrupt: AbortController) => ({ interruptSignal: interrupt.signal }), errors: [] },
    {
      cancel: 'it does not yield within the start limit',
      options: { startupTimeout: 100 },
      runOptions: () => ({}),
      errors: [{ code: 'SERVICE_START_FAILED', message: 'service "stuck" didn\'t yield within 0.1 seconds' }],
    },
  ])('reports no stop failure for a service that never yields after $cancel', async ({ options, runOptions, errors }) => {
    const interrupt = new AbortController();

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          stuck: defineService({
            ...options,
            shutdownTimeout: 200,
            // oxlint-disable-next-line require-yield -- this service never yields, which is what the test checks
            async *start() {
              interrupt.abort();
              await new Promise(() => undefined);
            },
          }),
        },
      },
      runOptions(interrupt),
    );

    expect(runErrors(outcome)).toEqual(errors);
  });

  it('starts no service code when a handler of the starting event cancels the run', async () => {
    const interrupt = new AbortController();
    let entered = false;

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          inbox: defineService({
            async *start() {
              entered = true;
              yield {};
            },
          }),
        },
      },
      {
        interruptSignal: interrupt.signal,
        onEvent: (event: RunEvent) => {
          if (event.type === 'setup' && event.state === 'started' && event.step.kind === 'service') {
            interrupt.abort();
          }
        },
      },
    );

    expect(outcome.status).toBe('interrupted');
    expect(entered).toBe(false);
  });

  it('aborts the signal of every started service on a second Ctrl+C, so stop code can wait on another service', async () => {
    const interrupt = new AbortController();
    const force = new AbortController();
    let resolveFirstAborted = (): void => undefined;
    const firstAborted = new Promise<void>((resolve) => {
      resolveFirstAborted = resolve;
    });
    const events: string[] = [];

    const outcome = await runInProcess(
      { 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          first: defineService({
            async *start({ signal }) {
              signal.addEventListener('abort', () => resolveFirstAborted());
              yield {};
            },
          }),
          second: defineService({
            shutdownTimeout: 1000,
            async *start() {
              yield {};
              force.abort();
              await firstAborted;
              events.push('stop second');
            },
          }),
          app: appServer(() => {
            interrupt.abort();
            return {};
          }),
        },
        targets: [appTarget()],
      },
      { interruptSignal: interrupt.signal, forceSignal: force.signal },
    );

    expect(runErrors(outcome)).toEqual([]);
    expect(events).toEqual(['stop second']);
  });

  it('runs the stop code with the signal live after a first Ctrl+C', async () => {
    const interrupt = new AbortController();
    const aborted: boolean[] = [];

    const outcome = await runInProcess(
      { 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          alpha: defineService({
            async *start({ signal }) {
              yield {};
              aborted.push(signal.aborted);
            },
          }),
          app: appServer(() => {
            interrupt.abort();
            return {};
          }),
        },
        targets: [appTarget()],
      },
      { interruptSignal: interrupt.signal },
    );

    expect(outcome.status).toBe('interrupted');
    expect(aborted).toEqual([false]);
  });

  it('aborts the signal of the stopping service and of the ones after it on a second Ctrl+C', async () => {
    const interrupt = new AbortController();
    const force = new AbortController();
    const events: string[] = [];
    const startedAt = Date.now();

    const outcome = await runInProcess(
      { 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          first: defineService({
            async *start({ signal }) {
              yield {};
              events.push(`stop first, aborted: ${signal.aborted}`);
            },
          }),
          second: defineService({
            async *start({ signal }) {
              yield {};
              const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve));
              force.abort();
              await aborted;
              events.push('stop second');
            },
          }),
          app: appServer(() => {
            interrupt.abort();
            return {};
          }),
        },
        targets: [appTarget()],
      },
      { interruptSignal: interrupt.signal, forceSignal: force.signal },
    );

    expect(outcome.status).toBe('interrupted');
    expect(runErrors(outcome)).toEqual([]);
    expect(events).toEqual(['stop second', 'stop first, aborted: true']);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('stops waiting for a service that has not yielded yet on a second Ctrl+C', async () => {
    const interrupt = new AbortController();
    const force = new AbortController();
    const events: string[] = [];
    const startedAt = Date.now();

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          late: defineService({
            async *start({ signal }) {
              const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve));
              interrupt.abort();
              await aborted;
              setTimeout(() => force.abort(), 100);
              await new Promise((resolve) => setTimeout(resolve, 8_000));
              yield {};
              events.push('stop late');
            },
          }),
        },
      },
      { interruptSignal: interrupt.signal, forceSignal: force.signal },
    );

    expect(outcome.status).toBe('interrupted');
    expect(runErrors(outcome)).toEqual([]);
    expect(events).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('aborts the signal and reports a cleanup error when the stop code does not finish within the stop limit', async () => {
    let aborted = false;

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          stuck: defineService({
            shutdownTimeout: 100,
            async *start({ signal }) {
              yield {};
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
              aborted = true;
            },
          }),
        },
      },
    );

    expect(outcome.report.run.errors).toEqual([
      expect.objectContaining({ code: 'SERVICE_STOP_FAILED', message: 'service "stuck" didn\'t stop within 0.1 seconds', phase: 'cleanup' }),
    ]);
    expect(outcome.results.map((result) => result.status)).toEqual(['passed']);
    await expect.poll(() => aborted).toBe(true);
  });

  it('ends a service that yields a second time and runs its finally block', async () => {
    let finished = false;

    const outcome = await runInProcess({ 'tests/a.e2e.ts': PASSING_TEST }, {
      services: {
        twice: defineService({
          async *start() {
            try {
              yield {};
              yield {};
            } finally {
              finished = true;
            }
          },
        }),
      },
    });

    expect(runErrors(outcome)).toEqual([
      { code: 'SERVICE_STOP_FAILED', message: 'service "twice" yielded a second time. Yield only once, and put stop code after the yield' },
    ]);
    expect(finished).toBe(true);
  });

  it('stops the services before one that fails to stop, whichever way it fails', async () => {
    const events: string[] = [];
    let stuckAborted = false;

    const outcome = await runInProcess(
      { 'tests/a.e2e.ts': PASSING_TEST },
      {
        services: {
          first: defineService({
            async *start() {
              yield {};
              events.push('stop first');
            },
          }),
          throwing: defineService({
            async *start() {
              yield {};
              events.push('stop throwing');
              throw new Error('could not flush the inbox');
            },
          }),
          twice: defineService({
            async *start() {
              yield {};
              events.push('stop twice');
              yield {};
            },
          }),
          stuck: defineService({
            shutdownTimeout: 100,
            async *start({ signal }) {
              yield {};
              events.push('stop stuck');
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
              stuckAborted = true;
            },
          }),
        },
      },
    );

    expect(outcome.report.run.errors.map(({ code, message, phase }) => ({ code, message, phase }))).toEqual([
      { code: 'SERVICE_STOP_FAILED', message: 'service "stuck" didn\'t stop within 0.1 seconds', phase: 'cleanup' },
      { code: 'SERVICE_STOP_FAILED', message: 'service "twice" yielded a second time. Yield only once, and put stop code after the yield', phase: 'cleanup' },
      { code: 'SERVICE_STOP_FAILED', message: 'service "throwing" failed to stop: could not flush the inbox', phase: 'cleanup' },
    ]);
    expect(events).toEqual(['stop stuck', 'stop twice', 'stop throwing', 'stop first']);
    await expect.poll(() => stuckAborted).toBe(true);
  });

  class Inbox {
    readonly url = 'http://inbox.test';
  }

  class InboxError extends Error {}

  it.each([
    { value: 'http://inbox.test', message: 'service "bad" yielded a string. Yield a plain object, like { url }' },
    { value: { inbox: new Inbox() }, message: 'service "bad" yielded an instance of Inbox at inbox, which loses its class when it\'s copied to tests. Put its data in a plain object' },
    {
      value: { inboxes: new Set([new Inbox()]) },
      message: 'service "bad" yielded an instance of Inbox inside a Set at inboxes, which loses its class when it\'s copied to tests. Put its data in a plain object',
    },
    { value: { tokens: new Map([['ada', () => 'token']]) }, message: 'service "bad" yielded a function inside a Map at tokens, but only plain objects and arrays can hold functions for tests' },
    { value: { hooks: new Set([() => 'hook']) }, message: 'service "bad" yielded a function inside a Set at hooks, but only plain objects and arrays can hold functions for tests' },
    {
      value: { last: { failure: new InboxError('the inbox is gone') } },
      message: 'service "bad" yielded an instance of InboxError at last.failure, which loses its class when it\'s copied to tests. Put its data in a plain object',
    },
    { value: { tag: Symbol('tag') }, message: "service \"bad\" yielded a value at tag that can't be copied to tests: Symbol(tag) could not be cloned." },
    { value: { counter: new SharedArrayBuffer(8) }, message: "service \"bad\" yielded an instance of SharedArrayBuffer at counter, which can't be copied to tests. Put its data in a plain object" },
  ])('fails the run when a service yields $message', async ({ value, message }) => {
    let stopped = false;

    const outcome = await runInProcess({ 'tests/a.e2e.ts': PASSING_TEST }, {
      services: {
        bad: {
          async *start() {
            yield value as object;
            stopped = true;
          },
        } satisfies Service,
      },
    });

    expect(runErrors(outcome)).toEqual([{ code: 'INVALID_SERVICE_VALUE', message: expect.stringContaining(message) }]);
    expect(outcome.exitCode).toBe(2);
    expect(stopped).toBe(true);
  });

  it('lists tests without starting a service or calling an env function', async () => {
    let started = false;
    let called = false;

    const { pairs, project } = await listProject({ 'tests/a.e2e.ts': PASSING_TEST }, {
      config: {
        services: {
          loud: defineService({
            async *start() {
              started = true;
              yield {};
            },
          }),
          app: appServer(() => {
            called = true;
            return {};
          }),
        },
        targets: [appTarget()],
      },
    });

    projects.push(project);

    expect(pairs.map((pair) => pair.title)).toEqual(['passes']);
    expect(started).toBe(false);
    expect(called).toBe(false);
  });

  it('digests services by name, autoStart, and how a server spawns, never by env values', () => {
    const service = defineService({
      async *start() {
        yield {};
      },
    });

    const engine = createFakeEngine().engine;
    const digest = (config: E2EConfig): string => resolveConfig(config, { projectRoot: '/repo', env: {} }).configDigest;
    const app = (options: Partial<ServerOptions> = {}): E2EConfig => ({ services: { app: server({ executable: 'node', args: ['server.cjs'], ...options }) }, targets: [{ name: 'fake', engine }] });
    const plain = digest({ targets: [{ name: 'fake', engine }] });

    expect(digest({ services: { service }, targets: [{ name: 'fake', engine }] })).not.toBe(plain);
    expect(digest({ services: { service: { ...service, autoStart: false } }, targets: [{ name: 'fake', engine }] })).not.toBe(digest({ services: { service }, targets: [{ name: 'fake', engine }] }));
    expect(digest(app())).not.toBe(digest(app({ args: ['other.cjs'] })));
    expect(digest(app({ env: { TOKEN: 'one-value' } }))).toBe(digest(app({ env: { TOKEN: 'another-value' } })));
    expect(digest(app({ env: () => ({ TOKEN: 'one' }) }))).toBe(digest(app({ env: () => ({ TOKEN: 'two' }) })));
  });

  it("gives an agent tool built from the services the services' data and functions in a worker process", async () => {
    const project = createProject({ 'services.ts': SERVICES, 'e2e.config.ts': AGENT_CONFIG, 'tests/agent.e2e.ts': AGENT_TEST });

    projects.push(project);

    const outcome = await runExistingWithConfigFile(project, {});

    expect(runErrors(outcome)).toEqual([]);
    expect(outcome.results.map((result) => result.status)).toEqual(['passed']);
    expect(eventLines(project)).toEqual(['start alpha', 'alpha record from the agent', 'stop alpha']);
  });

  it.each([
    {
      factory: 'throws',
      agents: { default: { tools: { record: () => { throw new Error('alpha is not ready'); } } } },
      message: 'agents.default.tools.record threw while it built its tool: alpha is not ready',
    },
    {
      factory: 'returns no defineTool value',
      agents: { default: { tools: { record: () => ({ execute: async () => 'raw' }) as never } } },
      message: 'agents.default.tools.record was not created with defineTool; undeclared semantics are not trusted',
    },
    {
      factory: 'returns a tool with no execute function',
      agents: {
        default: {
          tools: {
            record: () => {
              const tool = { inputSchema: z.object({}), execute: async () => 'recorded' };
              const defined = defineTool(tool, { mutates: false });

              Reflect.deleteProperty(tool, 'execute');

              return defined;
            },
          },
        },
      },
      message: 'agents.default.tools.record has no execute function',
    },
    {
      factory: 'returns a promise that rejects',
      agents: { default: { tools: { record: (() => Promise.reject(new Error('alpha is not ready'))) as never } } },
      message: "agents.default.tools.record returned a promise; a tool factory returns its defineTool value synchronously, and the tool's execute function awaits the service",
    },
    {
      factory: 'of an agent other than default throws',
      agents: { buyer: { tools: { record: () => { throw new Error('alpha is not ready'); } } } },
      message: 'agents.buyer.tools.record threw while it built its tool: alpha is not ready',
    },
  ] satisfies { factory: string; agents: E2EConfig['agents']; message: string }[])('fails the run before the app command starts when a factory $factory, and stops the services', async ({ agents, message }) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const events: string[] = [];
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });

    projects.push(project);

    try {
      const outcome = await runExisting(project, {
        config: {
          services: {
            alpha: defineService({
              async *start() {
                events.push('start alpha');
                yield {};
                events.push('stop alpha');
              },
            }),
          },
          targets: [{ name: 'fake', engine: createFakeEngine().engine }],
          agents,
        },
      });

      await sleep(0);
      expect(runErrors(outcome)).toEqual([{ code: 'INVALID_CONFIG', message }]);
      expect(outcome.exitCode).toBe(2);
      expect(events).toEqual(['start alpha', 'stop alpha']);
      expect(existsSync(path.join(project.dir, 'events.log'))).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('lists tests without calling a tool factory', async () => {
    const factory = vi.fn(recordTool);

    const { pairs, project } = await listProject({ 'tests/a.e2e.ts': PASSING_TEST }, { config: { agents: { default: { tools: { record: factory } } } } });

    projects.push(project);

    expect(pairs.map((pair) => pair.title)).toEqual(['passes']);
    expect(factory).not.toHaveBeenCalled();
  });

  it('builds a tool from its factory once per worker, so every test the worker runs reads the same tool', async () => {
    let builds = 0;
    const model = installFakeLoopModel((call) =>
      call.toolResults.length === 0
        ? [{ toolName: 'read_build', input: {} }]
        : [{ toolName: 'complete_step', input: { status: 'passed', summary: /build \d+/u.exec(call.toolResults.join('\n'))?.[0] ?? 'nothing read' } }],
    );
    const readBuild: AgentToolEntry = () => {
      builds += 1;
      const build = builds;

      return defineTool({ inputSchema: z.object({}), execute: async () => `build ${String(build)}` }, { mutates: false });
    };
    const test = (title: string): string => `test('${title}', async ({ agent }) => {
  await agent.act('read the build');
});
`;
    const outcome = await runInProcess(
      { 'tests/builds.e2e.ts': `import { test } from 'e2e';\n${test('reads the build first')}${test('reads the build again')}` },
      { workers: 1, targets: [{ name: 'fake', engine: createFakeEngine().engine }], agents: { default: { model, tools: { read_build: readBuild } } } },
    );
    const explanation = (title: string) => resultByTitle(outcome, title).attempts.at(-1)?.steps.find((step) => step.api === 'agent.act')?.explanation;

    expect(explanation('reads the build first')).toMatch(/^build \d+$/u);
    expect(explanation('reads the build again')).toBe(explanation('reads the build first'));
  });

  it('calls no tool factory when the run has no test to run', async () => {
    const factory = vi.fn(recordTool);

    const outcome = await runInProcess({ 'tests/a.e2e.ts': PASSING_TEST }, { agents: { default: { tools: { record: factory } } } }, { grep: [/no test has this title/] });

    expect(runErrors(outcome).map((error) => error.code)).not.toContain('INVALID_CONFIG');
    expect(factory).not.toHaveBeenCalled();
  });

  it('replays a step whole, calling again the tool passed to the call in place of a configured factory tool of its name', async () => {
    let serviceReads = 0;
    const factory: AgentToolEntry = ({ services }) =>
      defineTool({ inputSchema: z.object({}), execute: async () => (services['inbox'] as { read(): Promise<string> }).read() }, { mutates: false });
    const inbox = defineService({
      async *start() {
        yield {
          read: async () => {
            serviceReads += 1;

            return 'from the service';
          },
        };
      },
    });
    const model = installFakeLoopModel((call) => {
      const turn = call.toolResults.length;
      if (turn === 0) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Start"/) } }];
      if (turn === 1) return [{ toolName: 'read_inbox', input: {} }];
      if (turn === 2) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Finish"/) } }];

      return [{ toolName: 'complete_step', input: { status: 'passed', summary: call.toolResults.find((result) => result.includes('from the call')) ?? 'nothing read' } }];
    });
    const scene = (): ScriptedNode[] => {
      const status: ScriptedNode = { id: 'status', role: 'status', name: 'Progress', text: 'Waiting' };

      return [
        { id: 'start', role: 'button', name: 'Start', on: () => { status.text = 'Started'; } },
        { id: 'finish', role: 'button', name: 'Finish', on: () => { status.text = 'Done'; } },
        status,
      ];
    };
    const project = createProject({
      'tests/call-tool.e2e.ts': `import { test, expect } from 'e2e';
import { defineTool } from 'e2e/agent';
import { z } from 'zod';

const readInbox = defineTool({ inputSchema: z.object({}), execute: async () => 'from the call' }, { mutates: false });

test('reads the inbox the call passes', async ({ agent, screen }) => {
  await screen.navigate('/');
  await agent.act('read the inbox', { tools: { read_inbox: readInbox } });
  await expect(screen.getByRole('status', 'Progress')).toHaveText('Done');
});
`,
    });

    projects.push(project);

    const config: Partial<E2EConfig> = {
      cache: 'read-write',
      services: { inbox },
      targets: [{ name: 'fake', engine: createFakeEngine({ scene }).engine }],
      agents: { default: { model, tools: { read_inbox: factory } } },
    };
    const actStep = (outcome: RunOutcome) => resultByTitle(outcome, 'reads the inbox the call passes').attempts.at(-1)?.steps.find((step) => step.api === 'agent.act');

    const recorded = await runExisting(project, { config });

    expect(actStep(recorded)?.explanation).toBe('from the call');

    const replayed = await runExisting(project, { config });

    expect(actStep(replayed)?.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 3, totalActions: 3 });
    expect(actStep(replayed)?.metrics?.modelCalls).toBe(0);
    expect(serviceReads).toBe(0);
  });

  it('refuses a tool factory passed to one agent.act call', async () => {
    const project = createProject({
      'tests/call-factory.e2e.ts': `import { test } from 'e2e';
import { defineTool } from 'e2e/agent';
import { z } from 'zod';

test('passes a factory', async ({ agent }) => {
  await agent.act('read the inbox', { tools: { read_inbox: () => defineTool({ inputSchema: z.object({}), execute: async () => 'x' }, { mutates: false }) } as never });
});
`,
    });

    projects.push(project);

    const outcome = await runExisting(project, {
      config: { targets: [{ name: 'fake', engine: createFakeEngine().engine }], agents: { default: { model: installFakeLoopModel(() => []) } } },
    });
    const error = resultByTitle(outcome, 'passes a factory').attempts.at(-1)?.error;

    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('agent.act options.tools.read_inbox is a function') });
  });

  it('replays each step up to the first service tool whose data changed since the recording', async () => {
    let round = 0;
    const reads = { inbox: 0, profile: 0, note: 0 };
    const backend = defineService({
      async *start() {
        yield {
          inbox: async () => {
            reads.inbox += 1;

            return `code ${String(round)}`;
          },
          profile: async () => {
            reads.profile += 1;

            return 'ada@test';
          },
        };
      },
    });
    const backendOf = (services: Readonly<Record<string, unknown>>) => services['backend'] as { inbox(): Promise<string>; profile(): Promise<string> };
    const readInbox: AgentToolEntry = ({ services }) =>
      defineTool({ inputSchema: z.object({}), execute: async () => backendOf(services).inbox() }, { mutates: false });
    const readProfile: AgentToolEntry = ({ services }) =>
      defineTool({ inputSchema: z.object({}), execute: async () => backendOf(services).profile() }, { mutates: false });
    const readNote = defineTool({
      inputSchema: z.object({}),
      execute: async () => {
        reads.note += 1;

        return 'note';
      },
    }, { mutates: false });
    const tools = { inbox: 'read_inbox', profile: 'read_profile', note: 'read_note' } as const;
    const model = installFakeLoopModel((call) => {
      const replayed = call.prompt.includes('Cached replay already performed');
      const turn = replayed ? call.toolResults.length + 1 : call.toolResults.length;
      const source = (Object.keys(tools) as (keyof typeof tools)[]).find((key) => call.prompt.includes(`from the ${key}`)) ?? 'note';
      if (turn === 0) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Start"/) } }];
      if (turn === 1) return [{ toolName: tools[source], input: {} }];
      if (turn === 2) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Finish"/) } }];

      return [{ toolName: 'complete_step', input: { status: 'passed', summary: call.toolResults.find((result) => /^(code|ada|note)/.test(result)) ?? 'nothing read' } }];
    });
    const scene = (): ScriptedNode[] => {
      const status: ScriptedNode = { id: 'status', role: 'status', name: 'Progress', text: 'Waiting' };

      return [
        { id: 'start', role: 'button', name: 'Start', on: () => { status.text = 'Started'; } },
        { id: 'finish', role: 'button', name: 'Finish', on: () => { status.text = 'Done'; } },
        status,
      ];
    };
    const project = createProject({
      'tests/codes.e2e.ts': `import { test, expect } from 'e2e';
for (const source of ['inbox', 'profile', 'note']) {
  test(\`uses what it reads from the \${source}\`, async ({ agent, screen }) => {
    await screen.navigate('/');
    await agent.act(\`use what you read from the \${source}\`);
    await expect(screen.getByRole('status', 'Progress')).toHaveText('Done');
  });
}
`,
    });

    projects.push(project);

    const config: Partial<E2EConfig> = {
      cache: 'read-write',
      services: { backend },
      targets: [{ name: 'fake', engine: createFakeEngine({ scene }).engine }],
      agents: { default: { model, tools: { read_inbox: readInbox, read_profile: readProfile, read_note: readNote } } },
    };
    const actStep = (outcome: RunOutcome, source: string) => resultByTitle(outcome, `uses what it reads from the ${source}`).attempts.at(-1)?.steps.find((step) => step.api === 'agent.act');

    round = 1;
    const recorded = await runExisting(project, { config });

    expect(recorded.results.map((result) => result.status)).toEqual(['passed', 'passed', 'passed']);

    round = 2;
    const replayed = await runExisting(project, { config });

    expect(replayed.results.map((result) => result.status)).toEqual(['passed', 'passed', 'passed']);
    expect(actStep(replayed, 'inbox')?.cache).toMatchObject({ reason: 'gap', replayedActions: 2, totalActions: 3 });
    expect(actStep(replayed, 'inbox')?.explanation).toBe('code 2');
    for (const source of ['profile', 'note']) {
      expect(actStep(replayed, source)?.cache, source).toMatchObject({ mode: 'self-finalized', replayedActions: 3, totalActions: 3 });
      expect(actStep(replayed, source)?.metrics?.modelCalls, source).toBe(0);
      // The recorded verdict quoted what the tool returned, which a later run can differ from.
      expect(actStep(replayed, source)?.explanation, source).toMatch(/recorded verdict: step passed$/);
    }
    // The replay runs every tool again; the model runs the inbox once more after the hand-off.
    expect(reads).toEqual({ inbox: 3, profile: 2, note: 2 });
  });

  it.each([
    ['a tool output', false],
    ['a replayed action summary', true],
  ])('never hands the model %s that holds a secret the cached run resolved later', async (_label, typesNote) => {
    const pin = 'pin-4829107';
    let run = 1;
    const seen: string[] = [];
    const readPin = defineTool({ inputSchema: z.object({}), execute: async () => ({ pin }) }, { mutates: false });
    const model = installFakeLoopModel((call) => {
      if (run === 2) seen.push(call.prompt, ...call.toolResults);
      const screen = [call.prompt, ...call.toolResults].join('\n');
      if (call.prompt.includes('Cached replay already performed')) {
        return call.toolResults.length === 0
          ? [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Continue"/) } }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
      }
      const turns = [
        { toolName: 'read_pin', input: {} },
        ...(typesNote ? [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Note"/), value: pin } }] : []),
        { toolName: 'type_secret', input: { target: nodeIdFor(screen, /textbox "PIN"/), name: 'pin' } },
        { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Go"/) } },
      ];
      return [turns[call.toolResults.length] ?? { toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
    });
    const scene = (): ScriptedNode[] => {
      const status: ScriptedNode = { id: 'status', role: 'status', name: 'Progress', text: 'Waiting' };
      // The second run renames the button, so the replayed tap misses and the step is handed off.
      return [
        { id: 'note', role: 'textbox', name: 'Note', value: '' },
        { id: 'pin', role: 'textbox', name: 'PIN', value: '' },
        { id: 'go', role: 'button', name: run === 1 ? 'Go' : 'Continue', on: () => { status.text = 'Done'; } },
        status,
      ];
    };
    const project = createProject({
      'tests/pin.e2e.ts': `import { test, expect, secrets } from 'e2e';
test('enters the PIN', async ({ agent, screen }) => {
  await screen.navigate('/');
  await agent.act('read the PIN and enter it', { params: { pin: secrets.get('pin') } });
  await expect(screen.getByRole('status', 'Progress')).toHaveText('Done');
});
`,
    });

    projects.push(project);

    const config: Partial<E2EConfig> = {
      cache: 'read-write',
      // Resolved only when the step fills it, after the tool returned it.
      secrets: { pin: async () => pin },
      targets: [{ name: 'fake', engine: createFakeEngine({ scene }).engine }],
      agents: { default: { model, tools: { read_pin: readPin } } },
    };
    const actStep = (outcome: RunOutcome) => resultByTitle(outcome, 'enters the PIN').attempts.at(-1)?.steps.find((step) => step.api === 'agent.act');

    expect(resultByTitle(await runExisting(project, { config }), 'enters the PIN').status).toBe('passed');

    run = 2;
    const replayed = await runExisting(project, { config });

    expect(resultByTitle(replayed, 'enters the PIN').status).toBe('passed');
    expect(actStep(replayed)?.cache).toMatchObject({ mode: 'agent-concluded', replayedActions: typesNote ? 3 : 2 });
    expect(seen.join('\n')).toContain('1. tool read_pin');
    expect(seen.join('\n')).not.toContain(pin);
  });

  it('records a sign-in entry again each run the emailed code changes', async () => {
    let code = '481920';
    const submitted: string[] = [];
    const mail = defineService({
      async *start() {
        yield { latest: async (address: string) => ({ to: address, code, subject: 'Your sign-in code' }) };
      },
    });
    const readCode: AgentToolEntry = ({ services }) =>
      defineTool({
        inputSchema: z.object({ address: z.string() }),
        execute: async ({ address }) => (services['mail'] as { latest(address: string): Promise<unknown> }).latest(address),
      }, { mutates: false });
    const model = installFakeLoopModel((call) => {
      const screen = [call.prompt, ...call.toolResults].join('\n');
      // After the hand-off the replay has tapped "Send code" and run read_code already.
      const turn = call.prompt.includes('Cached replay already performed') ? call.toolResults.length + 2 : call.toolResults.length;
      if (turn === 0) return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Send code"/) } }];
      if (turn === 1) return [{ toolName: 'read_code', input: { address: 'ada@test' } }];
      // The code comes from the tool's result, or from the hand-off notice when the replay ran the tool.
      const read = /"code":\s*"(\d+)"/u.exec(screen)?.[1] ?? 'no code';
      if (turn === 2) return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Code"/), value: read } }];
      if (turn === 3) return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Verify"/) } }];

      return [{ toolName: 'complete_step', input: { status: 'passed', summary: `signed in with ${code}` } }];
    });
    const scene = (): ScriptedNode[] => {
      const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
      const field: ScriptedNode = { id: 'code', role: 'textbox', name: 'Code', value: '' };

      return [
        { id: 'send', role: 'button', name: 'Send code', on: () => { status.text = 'Sent'; } },
        field,
        {
          id: 'verify',
          role: 'button',
          name: 'Verify',
          on: () => {
            submitted.push(String(field.value));
            status.text = field.value === code ? 'Verified' : 'Rejected';
          },
        },
        status,
      ];
    };
    const project = createProject({
      'tests/sign-in.e2e.ts': `import { test, expect } from 'e2e';
test('signs in with the emailed code', async ({ agent, screen }) => {
  await screen.navigate('/');
  await agent.act('sign in as ada@test with the code from the inbox');
  await expect(screen.getByRole('status', 'Status')).toHaveText('Verified');
});
`,
    });

    projects.push(project);

    const config: Partial<E2EConfig> = {
      cache: 'read-write',
      services: { mail },
      targets: [{ name: 'fake', engine: createFakeEngine({ scene }).engine }],
      agents: { default: { model, tools: { read_code: readCode } } },
    };
    const actStep = (outcome: RunOutcome) => resultByTitle(outcome, 'signs in with the emailed code').attempts.at(-1)?.steps.find((step) => step.api === 'agent.act');

    const recorded = await runExisting(project, { config });

    expect(actStep(recorded)?.cache).toMatchObject({ mode: 'missed' });

    const cached = () => contentsUnder(path.join(project.dir, '.e2e', 'cache'));
    let previous = cached();

    for (const next of ['773311', '550142']) {
      code = next;
      const replayed = await runExisting(project, { config });

      expect(resultByTitle(replayed, 'signs in with the emailed code').status).toBe('passed');
      expect(actStep(replayed)?.cache).toMatchObject({ mode: 'agent-concluded', reason: 'gap', replayedActions: 2, totalActions: 4 });

      const stored = cached();

      expect(stored).not.toEqual(previous);
      expect(JSON.stringify(stored)).toContain(next);
      previous = stored;
    }
    expect(submitted).toEqual(['481920', '773311', '550142']);
  });

  describe('e2e mcp', () => {
    /**
     * A project with `SERVER` and `files`, and a session host whose sessions
     * load `loggingConfig` fresh from it, as a config file loads. The nth
     * session's config has `agents(n)`, as a config edited between sessions.
     */
    function mcpProject(port: number, files: Readonly<Record<string, string>> = {}, failing?: string, agents?: (load: number) => E2EConfig['agents']) {
      const project = createProject({ 'server.cjs': SERVER, ...files });

      projects.push(project);

      let loads = 0;
      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => {
          const config = loggingConfig(project.dir, port, failing, agents?.(loads));
          loads += 1;

          return { ...resolveConfig(config, { projectRoot: project.dir, env: {}, configPath }), configPath };
        },
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log: () => undefined,
        maxSessions: 2,
      });

      return { project, host };
    }

    /** The id an opening text names. */
    const sessionId = (opening: string): string => /^Session (\S+) open/.exec(opening)?.[1] ?? '';

    /** Calls the `record` tool of session `id` with `what`. */
    const record = (host: InstanceType<typeof SessionHost>, id: string, what: string) => host.call(id, 'record', { what }, { signal: new AbortController().signal });

    it('lists an agent tool built from the services and calls the services through it', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, () => ({ default: { tools: { record: recordTool } } }));

      try {
        const opening = await host.open({});
        const id = sessionId(opening);

        expect(opening).toContain('- record {what}: Records a line through the alpha service.');
        expect(await host.catalog(id, 'record')).toContain('Records a line through the alpha service.');
        expect((await record(host, id, 'from mcp')).content).toEqual([{ type: 'text', text: 'http://alpha.test 8' }]);
      } finally {
        await host.closeAll('done');
      }

      expect(eventLines(project)).toContain('alpha record from mcp');
    });

    it('stops the services it started when a tool factory throws', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, () => ({ default: { tools: { record: () => { throw new Error('alpha is not ready'); } } } }));

      await expect(host.open({})).rejects.toMatchObject({ code: 'INVALID_CONFIG', cause: expect.objectContaining({ message: 'alpha is not ready' }) });
      // The app is a service too, so it starts before the tools are built from the values.
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', `app start ${port} http://alpha.test`, 'app stop', 'stop beta', 'stop alpha']);
    });

    it("keeps the services and the tools of an open session when a later session's tool factory throws", async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, (load) => ({
        default: { tools: { record: load === 0 ? recordTool : () => { throw new Error('alpha is not ready'); } } },
      }));

      try {
        const id = sessionId(await host.open({}));

        await expect(host.open({})).rejects.toMatchObject({ code: 'INVALID_CONFIG', cause: expect.objectContaining({ message: 'alpha is not ready' }) });
        expect((await record(host, id, 'after')).content).toEqual([{ type: 'text', text: 'http://alpha.test 5' }]);
        expect(eventLines(project)).not.toContain('stop alpha');
      } finally {
        await host.closeAll('done');
      }

      expect(eventLines(project).slice(-2)).toEqual(['stop beta', 'stop alpha']);
    });

    it('starts services with the first session on a config file, shares them with the next, and stops them after the last one closes', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      const first = await host.open({});
      const appStart = `app start ${port} http://alpha.test`;

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart]);
      expect(first).toContain('Services: alpha; beta; app, server');

      const second = await host.open({});

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart]);

      await host.close('done', sessionId(first));

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart]);

      await host.close('done', sessionId(second));

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'app stop', 'stop beta', 'stop alpha']);
    });

    it('hands the services to an env function and to a test that open_session runs', async () => {
      const port = await freePort();

      const { project, host } = mcpProject(port, {
        'tests/reads.e2e.ts': `import { test } from 'e2e';
test('reads a service', async ({ services }) => {
  const alpha = services['alpha'] as { url: string; record(what: string): Promise<number> };
  if (alpha.url !== 'http://alpha.test') {
    throw new Error('alpha.url is ' + alpha.url);
  }
  await alpha.record('from the test');
});
`,
      });

      const opening = await host.open({ test: 'tests/reads.e2e.ts' });

      expect(opening).toMatch(/passed/);

      await host.closeAll('done');

      expect(eventLines(project)).toEqual([
        'start alpha',
        'start beta',
        'env',
        `app start ${port} http://alpha.test`,
        'alpha record from the test',
        'app stop',
        'stop beta',
        'stop alpha',
      ]);
    });

    it('hands the services to run_code, whose function calls run in the server process', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      const id = sessionId(await host.open({}));

      const result = await host.call(
        id,
        'run_code',
        { code: "return { url: services.alpha.url, recorded: await services.alpha.record('from run_code') };" },
        { signal: new AbortController().signal },
      );

      await host.closeAll('done');

      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain(String.raw`{\"url\":\"http://alpha.test\",\"recorded\":13}`);
      expect(eventLines(project)).toContain('alpha record from run_code');
    });

    it('lets a service read credentials and secrets while it starts and while it stops', async () => {
      const project = createProject({ 'server.cjs': SERVER });

      projects.push(project);

      const reads: string[] = [];

      const config: E2EConfig = {
        credentials: { admin: { username: 'ada', password: 'admin-password-1' } },
        secrets: { apiKey: 'api-key-value-1' },
        services: {
          inbox: defineService({
            async *start() {
              reads.push(`start ${credentials.user('admin').username} ${secrets.get('apiKey').name}`);
              yield {};
              reads.push(`stop ${credentials.user('admin').username} ${secrets.get('apiKey').name}`);
            },
          }),
        },
        targets: [{ name: 'fake', engine: createFakeEngine().engine }],
      };

      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => ({ ...resolveConfig(config, { projectRoot: project.dir, env: {}, configPath }), configPath }),
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log: () => undefined,
        maxSessions: 1,
      });

      await host.close('done', sessionId(await host.open({})));

      expect(reads).toEqual(['start ada apiKey', 'stop ada apiKey']);
    });

    it('starts the services again for a session that opens after the last one closed', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      await host.close('done', sessionId(await host.open({})));

      const id = sessionId(await host.open({}));
      const result = await host.call(id, 'run_code', { code: "return await services.alpha.record('again');" }, { signal: new AbortController().signal });

      await host.closeAll('done');

      const appStart = `app start ${port} http://alpha.test`;

      expect(result.isError).not.toBe(true);
      expect(eventLines(project)).toEqual([
        'start alpha',
        'start beta',
        'env',
        appStart,
        'app stop',
        'stop beta',
        'stop alpha',
        'start alpha',
        'start beta',
        'env',
        appStart,
        'alpha record again',
        'app stop',
        'stop beta',
        'stop alpha',
      ]);
    });

    /** `e2e mcp` running in `dir` over stdio, with a client that sends requests and tool calls to it. */
    async function mcpServer(dir: string) {
      const child = spawn(process.execPath, [CLI, 'mcp', '--max-sessions', '2'], { cwd: dir, env: { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      const output = { stderr: '' };

      child.stderr.on('data', (chunk: Buffer) => {
        output.stderr += chunk.toString();
      });

      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      const replies = new Map<number, (message: McpMessage) => void>();

      let buffered = '';

      child.stdout.on('data', (chunk: Buffer) => {
        buffered += chunk.toString();

        const lines = buffered.split('\n');

        buffered = lines.pop() ?? '';

        for (const line of lines) {
          const message = JSON.parse(line) as McpMessage;

          if (message.id !== undefined) {
            replies.get(message.id)?.(message);
          }
        }
      });

      let nextId = 0;

      const request = async (method: string, params: object) => {
        nextId += 1;

        const reply = new Promise<McpMessage>((resolve) => replies.set(nextId, resolve));

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params })}\n`);

        return reply;
      };

      const sendRequest = (method: string, params: object) => {
        nextId += 1;

        const id = nextId;
        const reply = new Promise<McpMessage>((resolve) => replies.set(id, resolve));

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);

        return { id, reply };
      };

      const notify = (method: string, params: object) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      };

      const callTool = async (name: string, args: object): Promise<string> => {
        const reply = await request('tools/call', { name, arguments: args });
        const text = reply.result?.content.map((part) => part.text).join('\n') ?? '';

        expect(reply.result?.isError, `${text}\n${output.stderr}`).not.toBe(true);

        return text;
      };

      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'services', version: '0.0.0' } });

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      return { child, output, exited, request, sendRequest, notify, callTool };
    }

    /** Holds the app's shutdown until the test releases it. */
    function heldAppProject(port: number, ready: boolean): FixtureProject {
      const project = createProject({
        'services.ts': SERVICES,
        'server.cjs': SERVER.replace("  appendFileSync('events.log', 'app stop\\n');\n  process.exit(0);", `
  appendFileSync('events.log', 'app stopping\\n');
  const timer = setInterval(() => {
    if (!require('node:fs').existsSync('release-stop')) return;
    clearInterval(timer);
    appendFileSync('events.log', 'app stop\\n');
    process.exit(0);
  }, 10);`),
        'e2e.config.ts': configFile(port)
          .replace(`port: ${port},`, `port: ${port},${ready ? '' : " readyUrl: 'http://127.0.0.1:1/',"}`)
          .replace('shutdownTimeout: 2000', 'startupTimeout: 60_000, shutdownTimeout: 15_000')
          .replace('needs: { app } }],', "needs: { app } },\n    { name: 'independent', engine: createFakeEngine().engine },\n  ],"),
      });
      projects.push(project);
      return project;
    }

    it.skipIf(process.platform === 'win32')('frees an unrelated session slot while another app is still stopping', async () => {
      const project = heldAppProject(await freePort(), true);
      const { child, exited, callTool } = await mcpServer(project.dir);

      try {
        const slow = sessionId(await callTool('open_session', { target: 'fake' }));
        const other = sessionId(await callTool('open_session', { target: 'independent' }));
        const closing = callTool('close_session', { session: slow });
        try {
          await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
          await expect(Promise.race([
            callTool('close_session', { session: other }),
            sleep(2_000, 'the unrelated close is still waiting', { ref: false }),
          ])).resolves.toContain(`Session ${other} closed`);
          const next = sessionId(await callTool('open_session', { target: 'independent' }));
          expect(next).toBeTruthy();
          expect(eventLines(project)).not.toContain('app stop');
          expect(eventLines(project)).not.toContain('stop alpha');
        } finally {
          writeFileSync(path.join(project.dir, 'release-stop'), '');
          await closing;
        }
      } finally {
        child.stdin.end();
        expect(await exited).toBe(0);
      }
    });

    it.skipIf(process.platform === 'win32')('stops a cancelled app start before releasing its services on server shutdown', async () => {
      const port = await freePort();
      const project = heldAppProject(port, false);
      const { child, exited, request } = await mcpServer(project.dir);

      try {
        void request('tools/call', { name: 'open_session', arguments: { target: 'fake' } });
        await expect.poll(() => fetch(`http://127.0.0.1:${port}`).then((response) => response.ok, () => false), { timeout: 5_000 }).toBe(true);
        child.stdin.end();
        await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
      } finally {
        writeFileSync(path.join(project.dir, 'release-stop'), '');
        child.stdin.end();
        expect(await exited).toBe(0);
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', `app start ${port} http://alpha.test`, 'app stopping', 'app stop', 'stop beta', 'stop alpha']);
    });

    it.skipIf(process.platform === 'win32')('frees the slot when a queued reopen of a stopping target is cancelled', async () => {
      const port = await freePort();
      const project = heldAppProject(port, true);
      const { child, exited, sendRequest, notify, callTool } = await mcpServer(project.dir);

      try {
        const slow = sessionId(await callTool('open_session', { target: 'fake' }));
        const closing = callTool('close_session', { session: slow });
        try {
          await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
          const queued = sendRequest('tools/call', { name: 'open_session', arguments: { target: 'fake' } });
          // The reopen waits for the app to finish stopping before it starts it again.
          await sleep(300);
          notify('notifications/cancelled', { requestId: queued.id, reason: 'give up waiting on slow stop' });
          let other = '';
          await expect.poll(async () => {
            const reply = await sendRequest('tools/call', { name: 'open_session', arguments: { target: 'independent' } }).reply;
            if (reply.result?.isError === true) return false;
            const text = reply.result?.content.map((part) => part.text).join('\n') ?? '';
            other = sessionId(text);
            return other.length > 0;
          }, { timeout: 2_000 }).toBe(true);
          expect(eventLines(project)).not.toContain('app stop');
          expect(eventLines(project)).not.toContain('stop alpha');
          await callTool('close_session', { session: other });
        } finally {
          writeFileSync(path.join(project.dir, 'release-stop'), '');
          await closing;
        }
      } finally {
        child.stdin.end();
        expect(await exited).toBe(0);
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', `app start ${port} http://alpha.test`, 'app stopping', 'app stop', 'stop beta', 'stop alpha']);
    });

    it('stops the app and then the services when the client closes stdin with sessions open, and leaves no process behind', async () => {
      const port = await freePort();

      const project = createProject({
        'services.ts': SERVICES,
        'server.cjs': SERVER,
        'e2e.config.ts': configFile(port),
      });

      projects.push(project);

      const { child, output, exited, callTool } = await mcpServer(project.dir);

      try {
        const first = sessionId(await callTool('open_session', {}));

        await callTool('open_session', {});

        expect(await callTool('call', { session: first, tool: 'run_code', args: { code: "return await services.alpha.record('over stdio');" } })).toContain('10');

        child.stdin.end();

        expect(await Promise.race([exited, sleep(20_000).then(() => 'running')]), output.stderr).toBe(0);
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }

      const appStart = `app start ${port} http://alpha.test`;

      // Both sessions share the one app server, so its env function ran once.
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'alpha record over stdio', 'app stop', 'stop beta', 'stop alpha']);
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
    });

    it('finishes stopping the services that started before it exits, when the client closes stdin while a service is still starting', async () => {
      const project = createProject({
        'services.ts': `import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineService } from 'e2e';

const log = (line: string) => appendFileSync(new URL('./events.log', import.meta.url), line + '\\n');

export const alpha = defineService({
  async *start() {
    log('start alpha');
    yield { url: 'http://alpha.test' };
    // Longer than the CLI waits for leftover work after the command returns.
    await sleep(3000);
    log('stop alpha');
  },
});

export const beta = defineService({
  async *start({ signal }) {
    log('start beta');
    await sleep(60_000, undefined, { signal });
    yield {};
  },
});
`,
        'server.cjs': SERVER,
        'e2e.config.ts': configFile(UNSERVED_PORT).replace("import { logged } from './services.ts';", "import { alpha, beta } from './services.ts';").replace("const alpha = logged('alpha');\nconst beta = logged('beta');\n", ''),
      });

      projects.push(project);

      const { child, output, exited, request } = await mcpServer(project.dir);

      try {
        void request('tools/call', { name: 'open_session', arguments: {} });

        await expect.poll(() => (existsSync(path.join(project.dir, 'events.log')) ? eventLines(project) : []), { timeout: 20_000 }).toEqual(['start alpha', 'start beta']);

        child.stdin.end();

        expect(await Promise.race([exited, sleep(20_000).then(() => 'running')]), output.stderr).toBe(0);
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha']);
    });

    it('fails open_session with SERVICE_START_FAILED when a service fails to start, and leaves nothing running', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, 'beta');

      await expect(host.open({})).rejects.toMatchObject({ code: 'SERVICE_START_FAILED', message: 'service "beta" failed to start: beta is down' });

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha']);
      expect(host.isOpen).toBe(false);
    });
  });
});


describe('services with autoStart: false and the targets that need them', { timeout: 60_000 }, () => {
  const projects: FixtureProject[] = [];

  afterEach(() => {
    for (const project of projects.splice(0)) {
      project.cleanup();
    }
  });

  /**
   * A service that logs its start, each `record` call, and its stop to
   * `events.log` in `dir`, and yields its URL and `record`. With `failing`,
   * it throws as it starts.
   */
  const loggedService = (dir: string, name: string, autoStart?: boolean, failing = false): Service<object, boolean> =>
    defineService({
      ...(autoStart === undefined ? {} : { autoStart }),
      async *start() {
        appendFileSync(path.join(dir, 'events.log'), `start ${name}\n`);

        if (failing) {
          throw new Error(`${name} is down`);
        }

        yield {
          url: `http://${name}.test`,
          record: (what: string) => {
            appendFileSync(path.join(dir, 'events.log'), `${name} record ${what}\n`);
          },
        };

        appendFileSync(path.join(dir, 'events.log'), `stop ${name}\n`);
      },
    });

  /** `alpha` starts on its own, `beta` and `gamma` only for a target that needs them. */
  const loggedServices = (dir: string) => ({
    alpha: loggedService(dir, 'alpha'),
    beta: loggedService(dir, 'beta', false),
    gamma: loggedService(dir, 'gamma', false),
  });

  /** A test file with one test on each of `targets` that logs the services the test sees. */
  const seeingTests = (targets: readonly string[]): string => `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

for (const name of ${JSON.stringify(targets)}) {
  test('sees the services on ' + name, { targets: [name] }, async ({ services }) => {
    appendFileSync(new URL('../events.log', import.meta.url), name + ' sees ' + Object.keys(services).join(',') + '\\n');
  });
}
`;

  it('starts a service with autoStart: false only for a target that needs it, and hides it from the other targets', async () => {
    const project = createProject({ 'tests/a.e2e.ts': seeingTests(['web', 'ios']) });

    projects.push(project);

    const logged = loggedServices(project.dir);

    const outcome = await runExisting(project, {
      config: {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    // Each test runs on its own target and is skipped on the other.
    expect(outcome.results.map((result) => result.status).toSorted()).toEqual(['passed', 'passed', 'skipped', 'skipped']);

    const lines = eventLines(project);

    expect(lines.slice(0, 2)).toEqual(['start alpha', 'start beta']);
    expect(lines.slice(2, 4).toSorted()).toEqual(['ios sees alpha', 'web sees alpha,beta']);
    expect(lines.slice(4)).toEqual(['stop beta', 'stop alpha']);
  });

  it('reads a hidden service named like an Object member as undefined', async () => {
    const project = createProject({
      'tests/a.e2e.ts': `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

test('reads the hidden services', async ({ services }) => {
  const own = services.hasOwnProperty('alpha') && Object.prototype.hasOwnProperty.call(services, 'alpha');
  appendFileSync(new URL('../events.log', import.meta.url), 'toString ' + typeof services.toString + ', constructor ' + typeof services.constructor + ', own alpha ' + own + ', keys ' + Object.keys(services).join(',') + '\\n');
});
`,
    });

    projects.push(project);

    const outcome = await runExisting(project, {
      config: {
        services: { alpha: loggedService(project.dir, 'alpha'), toString: loggedService(project.dir, 'toString', false), constructor: loggedService(project.dir, 'constructor', false) },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start alpha', 'toString undefined, constructor undefined, own alpha true, keys alpha', 'stop alpha']);
  });

  it('hides a service from a worker process of a target that does not need it, and calls the functions of the one it sees', async () => {
    const project = createProject({
      'services.ts': `import { appendFileSync } from 'node:fs';
import { defineService } from 'e2e';

const log = (line: string) => appendFileSync(new URL('./events.log', import.meta.url), line + '\\n');

export const logged = (name: string, autoStart: boolean) =>
  defineService({
    autoStart,
    async *start() {
      log('start ' + name);
      yield { url: 'http://' + name + '.test', record: (what: string) => log(name + ' record ' + what) };
      log('stop ' + name);
    },
  });
`,
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';
import { logged } from './services.ts';

const alpha = logged('alpha', false);
const beta = logged('beta', false);

export default defineConfig({
  workers: 2,
  services: { alpha, beta, toString: logged('toString', false) },
  targets: [
    { name: 'web', engine: createFakeEngine().engine, needs: { beta } },
    { name: 'ios', engine: createFakeEngine().engine, needs: { alpha } },
  ],
});
`,
      'tests/a.e2e.ts': `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (line: string) => appendFileSync(new URL('../events.log', import.meta.url), line + '\\n');

// web sees beta alone, so its first function is the second one the runner started.
test('records through beta on web', { targets: ['web'] }, async ({ services }) => {
  log('web sees ' + Object.keys(services).join(',') + ', toString ' + typeof services.toString + ', own beta ' + services.hasOwnProperty('beta'));
  const beta = services['beta'] as { record(what: string): Promise<void> };
  await beta.record('from web');
});

test('records through alpha on ios', { targets: ['ios'] }, async ({ services }) => {
  log('ios sees ' + Object.keys(services).join(','));
  const alpha = services['alpha'] as { record(what: string): Promise<void> };
  await alpha.record('from ios');
});
`,
    });

    projects.push(project);

    const outcome = await runExistingWithConfigFile(project, {});

    expect(runErrors(outcome)).toEqual([]);
    // Each test runs on its own target and is skipped on the other.
    expect(outcome.results.map((result) => result.status).toSorted()).toEqual(['passed', 'passed', 'skipped', 'skipped']);

    const lines = eventLines(project);

    expect(lines.slice(0, 2)).toEqual(['start alpha', 'start beta']);
    expect(lines.slice(2, 6).toSorted()).toEqual(['alpha record from ios', 'beta record from web', 'ios sees alpha', 'web sees beta, toString undefined, own beta true']);
    expect(lines.slice(6)).toEqual(['stop beta', 'stop alpha']);
  });

  it('keeps the functions of an object two services yield for a target that sees only the second', async () => {
    const project = createProject({
      'tests/a.e2e.ts': `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

test('pings through beta', { targets: ['web'] }, async ({ services }) => {
  const beta = services['beta'] as { client: { ping(): Promise<string> } };
  appendFileSync(new URL('../events.log', import.meta.url), 'web got ' + (await beta.client.ping()) + '\\n');
});

// A test on ios starts alpha too, so both services yield the object.
test('runs on ios', { targets: ['ios'] }, async () => {});
`,
    });

    projects.push(project);

    const client = { ping: () => 'pong' };
    const sharing = (autoStart: boolean) =>
      defineService({
        autoStart,
        async *start() {
          yield { client };
        },
      });

    const alpha = sharing(false);
    const beta = sharing(false);

    const outcome = await runExisting(project, {
      config: {
        services: { alpha, beta },
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { alpha } },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(failureOf(outcome, 'pings through beta')).toBeUndefined();
    expect(eventLines(project)).toEqual(['web got pong']);
  });

  it('starts no service with autoStart: false for a target that --target leaves out', async () => {
    const project = createProject({ 'tests/a.e2e.ts': seeingTests(['web', 'ios']) });

    projects.push(project);

    const logged = loggedServices(project.dir);

    const outcome = await runExisting(project, {
      config: {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { gamma: logged.gamma } },
        ],
      },
      runOptions: { targetIds: ['ios'] },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start alpha', 'start gamma', 'ios sees alpha,gamma', 'stop gamma', 'stop alpha']);
  });

  it('starts no service with autoStart: false for a target with no test to run', async () => {
    const project = createProject({ 'tests/a.e2e.ts': seeingTests(['ios']) });

    projects.push(project);

    const logged = loggedServices(project.dir);

    const outcome = await runExisting(project, {
      config: {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start alpha', 'ios sees alpha', 'stop alpha']);
  });

  it('starts each service once, in key order, when several targets need it, and stops them in reverse', async () => {
    const project = createProject({ 'tests/a.e2e.ts': seeingTests(['web', 'ios']) });

    projects.push(project);

    const logged = loggedServices(project.dir);

    const outcome = await runExisting(project, {
      config: {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { gamma: logged.gamma, beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { beta: logged.beta, alpha: logged.alpha } },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);

    const lines = eventLines(project);

    expect(lines.slice(0, 3)).toEqual(['start alpha', 'start beta', 'start gamma']);
    expect(lines.slice(3, 5).toSorted()).toEqual(['ios sees alpha,beta', 'web sees alpha,beta,gamma']);
    expect(lines.slice(5)).toEqual(['stop gamma', 'stop beta', 'stop alpha']);
  });

  it('starts a server() once across targets and gives its env function only the services it needs', async () => {
    const port = await freePort();
    const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': seeingTests(['web', 'ios']) });

    projects.push(project);

    const seen: string[][] = [];
    const logged = loggedServices(project.dir);
    const app = server({
      executable: process.execPath,
      args: ['server.cjs'],
      port,
      shutdownTimeout: 2000,
      autoStart: false,
      needs: { beta: logged.beta },
      env: ({ port: listening, services }) => {
        seen.push(Object.keys(services));

        return { PORT: String(listening), ALPHA_URL: 'shared' };
      },
    });

    const outcome = await runExisting(project, {
      config: {
        services: { ...logged, app },
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { app } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { app } },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(seen).toEqual([['beta']]);
    expect(eventLines(project).filter((line) => line.startsWith('app'))).toEqual([`app start ${port} shared`, 'app stop']);
  });

  it("checks an agent's tool factories with the services of each target that runs tests", async () => {
    const project = createProject({ 'tests/a.e2e.ts': seeingTests(['web', 'ios', 'android']) });

    projects.push(project);

    const seen: string[][] = [];
    const tool = defineTool({ inputSchema: z.object({}), execute: async () => 'done' }, { mutates: false });

    const logged = loggedServices(project.dir);

    const outcome = await runExisting(project, {
      config: {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine },
          { name: 'android', engine: createFakeEngine().engine },
        ],
        agents: {
          default: {
            tools: {
              lookup: ({ services }) => {
                seen.push(Object.keys(services));

                return tool;
              },
            },
          },
        },
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    // ios and android see the same services, so the factory is checked once for both.
    expect(seen).toEqual([['alpha', 'beta'], ['alpha']]);
  });

  describe('e2e mcp', () => {
    /** A config whose `web` target needs `beta` and whose `ios` target needs `gamma`. */
    const neededConfig = (dir: string): E2EConfig => {
      const logged = loggedServices(dir);

      return {
        services: logged,
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { beta: logged.beta } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { gamma: logged.gamma } },
        ],
      };
    };

    /**
     * A session host on `SERVER` whose sessions load `configFor` fresh, as a
     * config file loads: `load` counts the loads before, so a later session
     * can get an edited config.
     */
    function mcpProject(configFor: (dir: string, load: number) => E2EConfig = neededConfig, log: (level: string, message: string) => void = () => undefined) {
      const project = createProject({ 'events.log': '', 'server.cjs': SERVER });

      projects.push(project);

      let loads = 0;
      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => {
          const config = configFor(project.dir, loads);

          loads += 1;

          return { ...resolveConfig(config, { projectRoot: project.dir, env: {} }), configPath };
        },
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log,
        maxSessions: 3,
      });

      return { project, host };
    }

    /** The id an opening text names. */
    const sessionId = (opening: string): string => /^Session (\S+) open/.exec(opening)?.[1] ?? '';

    /** The names of the services session `id` sees, from `run_code`. */
    const visible = async (host: InstanceType<typeof SessionHost>, id: string): Promise<string> => {
      const result = await host.call(id, 'run_code', { code: "return Object.keys(services).join(',');" }, { signal: new AbortController().signal });

      return JSON.stringify(result.content);
    };

    it('starts the services a session needs, shares each with the sessions that need it, and stops each after the last one closes', async () => {
      const { project, host } = mcpProject();

      try {
        const ios = sessionId(await host.open({ target: 'ios' }));

        expect(eventLines(project)).toEqual(['start alpha', 'start gamma']);
        expect(await visible(host, ios)).toContain('alpha,gamma');

        const web = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start alpha', 'start gamma', 'start beta']);
        expect(await visible(host, web)).toContain('alpha,beta');

        const secondWeb = sessionId(await host.open({ target: 'web' }));

        await host.close('done', web);

        expect(eventLines(project)).toEqual(['start alpha', 'start gamma', 'start beta']);

        await host.close('done', secondWeb);

        expect(eventLines(project)).toEqual(['start alpha', 'start gamma', 'start beta', 'stop beta']);

        await host.close('done', ios);

        expect(eventLines(project)).toEqual(['start alpha', 'start gamma', 'start beta', 'stop beta', 'stop gamma', 'stop alpha']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('names only the services the session sees in its opening text', async () => {
      const { host } = mcpProject();

      try {
        expect(await host.open({ target: 'web' })).toContain('Services: alpha; beta.');
      } finally {
        await host.closeAll('done');
      }
    });

    it('calls a function of the second of the services a session joins one at a time', async () => {
      const { project, host } = mcpProject();

      try {
        const web = sessionId(await host.open({ target: 'web' }));
        const result = await host.call(web, 'run_code', { code: "await services.beta.record('from web'); return 'done';" }, { signal: new AbortController().signal });

        expect(result.isError).not.toBe(true);
      } finally {
        await host.closeAll('done');
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'beta record from web', 'stop beta', 'stop alpha']);
    });

    it('stops the services a failed open started, and keeps the ones another session holds', async () => {
      const { project, host } = mcpProject((dir) => {
        const beta = loggedService(dir, 'beta', false, true);

        return {
          services: { alpha: loggedService(dir, 'alpha'), beta },
          targets: [
            { name: 'web', engine: createFakeEngine().engine, needs: { beta } },
            { name: 'ios', engine: createFakeEngine().engine },
          ],
        };
      });

      await expect(host.open({ target: 'web' })).rejects.toMatchObject({ code: 'SERVICE_START_FAILED', message: 'service "beta" failed to start: beta is down' });
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha']);

      const ios = sessionId(await host.open({ target: 'ios' }));

      await expect(host.open({ target: 'web' })).rejects.toMatchObject({ code: 'SERVICE_START_FAILED' });
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha', 'start alpha', 'start beta']);

      await host.close('done', ios);

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha', 'start alpha', 'start beta', 'stop alpha']);
    });

    it('stops a service whose start an open gave up on before the services the open already holds', async () => {
      const { project, host } = mcpProject((dir) => {
        const beta = defineService({
          autoStart: false,
          async *start({ signal }) {
            appendFileSync(path.join(dir, 'events.log'), 'start beta\n');
            await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
            // A slow stop, so alpha stopping before beta is done would show.
            await sleep(100);
            appendFileSync(path.join(dir, 'events.log'), 'stop beta\n');
            // The open gave up before this, so nothing reads the value.
            yield {};
          },
        });

        return {
          services: { alpha: loggedService(dir, 'alpha'), beta },
          targets: [{ name: 'web', engine: createFakeEngine().engine, needs: { beta } }],
        };
      });

      const request = new AbortController();
      const opening = host.open({ target: 'web' }, request.signal);

      await vi.waitFor(() => expect(eventLines(project)).toContain('start beta'));
      request.abort();

      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop beta', 'stop alpha']);
    });

    it.each([
      ['a static env', (port: number) => ({ PORT: String(port), ALPHA_URL: 'none' })],
      ['an env function that reads no service', (port: number) => () => ({ PORT: String(port), ALPHA_URL: 'none' })],
    ])('shares a server() across targets that need different optional services and stops the optional service when its session closes (%s)', async (_label, env) => {
      const port = await freePort();
      const { project, host } = mcpProject((dir) => {
        const payments = loggedService(dir, 'payments', false);
        const app = server({
          executable: process.execPath,
          args: ['server.cjs'],
          port,
          shutdownTimeout: 2000,
          autoStart: false,
          env: env(port),
        });

        return {
          services: { payments, app },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { payments, app } },
            { name: 'blog', engine: createFakeEngine().engine, needs: { app } },
          ],
        };
      });

      const appStart = `app start ${port} none`;
      const shop = sessionId(await host.open({ target: 'shop' }));
      const blog = sessionId(await host.open({ target: 'blog' }));

      expect(eventLines(project)).toEqual(['start payments', appStart]);

      await host.close('done', shop);

      expect(eventLines(project)).toEqual(['start payments', appStart, 'stop payments']);

      await host.close('done', blog);

      expect(eventLines(project)).toEqual(['start payments', appStart, 'stop payments', 'app stop']);
    });

    it('keeps a service an edited config drops while a server() that needs it runs for another session, and stops one it never needed', async () => {
      const port = await freePort();
      const { project, host } = mcpProject((dir, load) => {
        const alpha = loggedService(dir, 'alpha');
        const beta = loggedService(dir, 'beta');
        const payments = loggedService(dir, 'payments');
        const app = load === 0
          ? server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            needs: { beta },
            env: ({ port: listening, services }) => ({ PORT: String(listening), ALPHA_URL: String((services.beta as { url: string }).url) }),
          })
          : server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            env: () => ({ PORT: String(port), ALPHA_URL: 'http://beta.test' }),
          });

        return {
          services: load === 0 ? { alpha, beta, payments, app } : { alpha, app },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      const appStart = `app start ${port} http://beta.test`;
      const first = sessionId(await host.open({ target: 'web' }));
      const second = sessionId(await host.open({ target: 'web' }));

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'start payments', appStart]);

      await host.close('done', first);

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'start payments', appStart, 'stop payments']);

      await host.close('done', second);

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'start payments', appStart, 'stop payments', 'app stop', 'stop beta', 'stop alpha']);
    });

    it('keeps a service another session needs after a server() that needed it exits on its own and its session closes', async () => {
      const port = await freePort();
      const warnings: string[] = [];
      const { project, host } = mcpProject((dir) => {
        const beta = loggedService(dir, 'beta', false);
        const app = server({
          executable: process.execPath,
          args: ['exiting.cjs'],
          port,
          shutdownTimeout: 2000,
          autoStart: false,
          needs: { beta },
          env: () => ({ PORT: String(port) }),
        });

        return {
          services: { beta, app },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { beta, app } },
            { name: 'blog', engine: createFakeEngine().engine, needs: { beta } },
          ],
        };
      }, (level, message) => {
        if (level === 'warning') {
          warnings.push(message);
        }
      });

      writeFileSync(path.join(project.dir, 'exiting.cjs'), `const { appendFileSync } = require('node:fs');
appendFileSync('events.log', 'app start\\n');
require('node:http').createServer((request, response) => {
  response.end('ready');
  if (request.url === '/exit') {
    appendFileSync('events.log', 'app exit\\n');
    process.exit(1);
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
`);

      try {
        const shop = sessionId(await host.open({ target: 'shop' }));
        const blog = sessionId(await host.open({ target: 'blog' }));

        await fetch(`http://127.0.0.1:${port}/exit`).catch(() => undefined);
        // The session logs the exit after the pool hears of it.
        await vi.waitFor(() => expect(warnings.some((warning) => warning.startsWith('service: '))).toBe(true));
        await host.close('done', shop);

        expect(eventLines(project)).toEqual(['start beta', 'app start', 'app exit']);

        await host.close('done', blog);

        expect(eventLines(project)).toEqual(['start beta', 'app start', 'app exit', 'stop beta']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('waits for a service a server() held to stop when the server exits on its own and its last session closes', async () => {
      const port = await freePort();
      const warnings: string[] = [];
      const { project, host } = mcpProject((dir, load) => {
        const alpha = loggedService(dir, 'alpha');
        const beta = defineService({
          async *start() {
            appendFileSync(path.join(dir, 'events.log'), 'start beta\n');
            yield {};
            // A slow stop, so a close that returns before it ends would show.
            await sleep(300);
            appendFileSync(path.join(dir, 'events.log'), 'stop beta\n');
          },
        });
        const app = load === 0
          ? server({
            executable: process.execPath,
            args: ['exiting.cjs'],
            port,
            shutdownTimeout: 2000,
            needs: { beta },
            env: ({ services }) => ({ PORT: String(port), BETA: 'beta' in services ? 'on' : 'off' }),
          })
          : server({
            executable: process.execPath,
            args: ['exiting.cjs'],
            port,
            shutdownTimeout: 2000,
            env: () => ({ PORT: String(port), BETA: 'on' }),
          });

        return {
          services: load === 0 ? { alpha, beta, app } : { alpha, app },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      }, (level, message) => {
        if (level === 'warning') {
          warnings.push(message);
        }
      });

      writeFileSync(path.join(project.dir, 'exiting.cjs'), `const { appendFileSync } = require('node:fs');
appendFileSync('events.log', 'app start\\n');
require('node:http').createServer((request, response) => {
  response.end('ready');
  if (request.url === '/exit') {
    appendFileSync('events.log', 'app exit\\n');
    process.exit(1);
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
`);

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        // The edited config drops beta, so only the server holds it once the first session closes.
        const second = sessionId(await host.open({ target: 'web' }));

        await host.close('done', first);
        await fetch(`http://127.0.0.1:${port}/exit`).catch(() => undefined);
        await vi.waitFor(() => expect(warnings.some((warning) => warning.startsWith('service: '))).toBe(true));
        await host.close('done', second);

        expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'app start', 'app exit', 'stop beta', 'stop alpha']);
      } finally {
        await host.closeAll('done');
      }
    });
  });
});

describe('services that need other services', { timeout: 60_000 }, () => {
  const projects: FixtureProject[] = [];

  afterEach(() => {
    for (const project of projects.splice(0)) {
      project.cleanup();
    }
  });

  /** A test file with one test on each of `targets` that logs the services the test sees. */
  const seeingTests = (targets: readonly string[]): string => `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

for (const name of ${JSON.stringify(targets)}) {
  test('sees the services on ' + name, { targets: [name] }, async ({ services }) => {
    appendFileSync(new URL('../events.log', import.meta.url), name + ' sees ' + Object.keys(services).join(',') + '\\n');
  });
}
`;

  /** A project with an empty `events.log` and a test on each of `targets` that logs the services it sees. */
  function seeingProject(targets: readonly string[] = ['web']): FixtureProject {
    const project = createProject({ 'events.log': '', 'tests/a.e2e.ts': seeingTests(targets) });

    projects.push(project);

    return project;
  }

  /** Appends `line` to `events.log` in `dir`. */
  const log = (dir: string, line: string) => appendFileSync(path.join(dir, 'events.log'), `${line}\n`);

  /** A service that logs its start and stop to `events.log` in `dir` and yields `value`. */
  const yielding = (dir: string, name: string, value: object, autoStart?: boolean) =>
    defineService({
      ...(autoStart === undefined ? {} : { autoStart }),
      async *start() {
        log(dir, `start ${name}`);

        yield value;

        log(dir, `stop ${name}`);
      },
    });

  /**
   * Three services with `autoStart: false` in `dir`, each needing the one
   * before it: `backend` yields a URL, `users` and functions, `seed` adds a
   * user to the `users` it received and creates one with `backend`, and
   * `report` reads `seed`. Each logs its start, what it received, and its
   * stop, and `seed` calls `backend` in its stop code.
   */
  function chain(dir: string) {
    const users = ['ada'];

    const backend = defineService({
      autoStart: false,
      async *start() {
        log(dir, 'start backend');

        yield {
          url: 'http://backend.test',
          users,
          createUser: (name: string) => ({ name, id: name.length }),
          record: (what: string) => log(dir, `backend record ${what}`),
        };

        log(dir, 'stop backend');
      },
    });

    const seed = defineService({
      needs: { backend },
      autoStart: false,
      async *start({ services }) {
        const pending = services.backend.createUser('ada');

        services.backend.users.push('grace');

        log(dir, `start seed with ${Object.keys(services).join(',')} at ${services.backend.url} for ${services.backend.users.join(',')}, async ${pending instanceof Promise}`);

        yield { user: await pending };

        await services.backend.record('from seed cleanup');
        log(dir, 'stop seed');
      },
    });

    const report = defineService({
      needs: { seed },
      autoStart: false,
      async *start({ services }) {
        log(dir, `start report with ${JSON.stringify(services)}`);

        yield { users: 1 };

        log(dir, 'stop report');
      },
    });

    return { users, backend, seed, report };
  }

  it('starts each service after the services it needs, gives it copies of their values, and stops them in reverse', async () => {
    const project = seeingProject(['web', 'ios']);
    const { users, backend, seed, report } = chain(project.dir);

    const outcome = await runExisting(project, {
      config: {
        // Listed after the services that need them, to show they still start first.
        services: { report, seed, backend, mailbox: yielding(project.dir, 'mailbox', {}) },
        targets: [
          { name: 'web', engine: createFakeEngine().engine, needs: { report } },
          { name: 'ios', engine: createFakeEngine().engine, needs: { backend } },
        ],
      },
    });

    expect(runErrors(outcome)).toEqual([]);

    const lines = eventLines(project);

    expect(lines.slice(0, 4)).toEqual([
      'start backend',
      'start seed with backend at http://backend.test for ada,grace, async true',
      'start report with {"seed":{"user":{"name":"ada","id":3}}}',
      'start mailbox',
    ]);
    // A target sees the services it lists and the ones that start on their own, not the ones they need.
    expect(lines.slice(4, 6).toSorted()).toEqual(['ios sees backend,mailbox', 'web sees report,mailbox']);
    expect(lines.slice(6)).toEqual(['stop mailbox', 'stop report', 'backend record from seed cleanup', 'stop seed', 'stop backend']);
    expect(users).toEqual(['ada']);
  });

  it('starts a service with autoStart: false that a started service needs, and none that only an unstarted service needs', async () => {
    const project = seeingProject();

    const backend = defineService({
      autoStart: false,
      async *start() {
        log(project.dir, 'start backend');

        yield { url: 'http://backend.test' };

        log(project.dir, 'stop backend');
      },
    });

    const payments = yielding(project.dir, 'payments', { url: 'http://payments.test' }, false);

    const seed = defineService({
      needs: { backend },
      async *start({ services }) {
        log(project.dir, `start seed with ${services.backend.url}`);

        yield { url: services.backend.url };

        log(project.dir, 'stop seed');
      },
    });

    const checkout = defineService({
      needs: { payments },
      autoStart: false,
      async *start() {
        log(project.dir, 'start checkout');

        yield {};
      },
    });

    const outcome = await runExisting(project, {
      config: {
        services: { backend, seed, payments, checkout },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start backend', 'start seed with http://backend.test', 'web sees seed', 'stop seed', 'stop backend']);
  });

  it('reads a service left out of needs as undefined in start, even when it is named like an Object member', async () => {
    const project = seeingProject();

    const backend = defineService({
      async *start() {
        log(project.dir, 'start backend');

        yield { url: 'http://backend.test' };

        log(project.dir, 'stop backend');
      },
    });

    const constructor = yielding(project.dir, 'constructor', { url: 'http://constructor.test' }, false);

    const seed = defineService({
      needs: { backend },
      async *start({ services }) {
        log(project.dir, `start seed with constructor ${typeof services.constructor}, backend ${services.backend.url}`);

        yield {};
      },
    });

    const outcome = await runExisting(project, {
      config: {
        services: { backend, constructor, seed },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      },
    });

    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start backend', 'start seed with constructor undefined, backend http://backend.test', 'web sees backend,seed', 'stop backend']);
  });

  it('stops the services a failed service needs after it fails to start', async () => {
    const project = seeingProject();
    const backend = yielding(project.dir, 'backend', {});

    const seed = defineService({
      needs: { backend },
      // oxlint-disable-next-line require-yield -- this service fails before it yields, which is what the test checks
      async *start() {
        log(project.dir, 'start seed');

        throw new Error('no seed data');
      },
    });

    const outcome = await runExisting(project, {
      config: {
        services: { seed, backend },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      },
    });

    expect(runErrors(outcome)).toEqual([{ code: 'SERVICE_START_FAILED', message: 'service "seed" failed to start: no seed data' }]);
    expect(eventLines(project)).toEqual(['start backend', 'start seed', 'stop backend']);
  });

  it('stops the services of a chain in reverse when the run is interrupted while the last one starts', async () => {
    const project = seeingProject();
    const interrupt = new AbortController();
    const backend = yielding(project.dir, 'backend', {}, false);

    const seed = defineService({
      needs: { backend },
      autoStart: false,
      async *start() {
        log(project.dir, 'start seed');

        yield {};

        log(project.dir, 'stop seed');
      },
    });

    const report = defineService({
      needs: { seed },
      // oxlint-disable-next-line require-yield -- the run is interrupted before this service yields, which is what the test checks
      async *start({ signal }) {
        log(project.dir, 'start report');

        const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));

        interrupt.abort();
        await aborted;
        log(project.dir, 'report aborted');
      },
    });

    const outcome = await runExisting(project, {
      config: {
        services: { report, seed, backend },
        targets: [{ name: 'web', engine: createFakeEngine().engine, needs: { report } }],
      },
      runOptions: { interruptSignal: interrupt.signal },
    });

    expect(outcome.status).toBe('interrupted');
    expect(runErrors(outcome)).toEqual([]);
    expect(eventLines(project)).toEqual(['start backend', 'start seed', 'start report', 'report aborted', 'stop seed', 'stop backend']);
  });

  it('fails the run with INVALID_CONFIG before any service starts when services need each other in a cycle', async () => {
    const project = seeingProject();
    const backend = yielding(project.dir, 'backend', {});
    const seed = defineService({ needs: { backend }, async *start() { yield {}; } });

    Object.assign(backend, { needs: { seed } });

    const outcome = await runExisting(project, {
      config: {
        services: { mailbox: yielding(project.dir, 'mailbox', {}), backend, seed },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      },
    });

    expect(runErrors(outcome)).toEqual([{ code: 'INVALID_CONFIG', message: 'services need each other in a cycle: backend -> seed -> backend. Remove one of these needs' }]);
    expect(outcome.exitCode).toBe(2);
    expect(readFileSync(path.join(project.dir, 'events.log'), 'utf8')).toBe('');
  });

  describe('e2e mcp', () => {
    /**
     * A session host on a fresh project whose sessions load `configFor`
     * fresh, as a config file loads: `load` counts the loads before, so a
     * later session can get an edited config. The host calls `onSessionEnd`
     * as each session ends.
     */
    function mcpHost(configFor: (dir: string, load: number) => E2EConfig, onSessionEnd?: () => void) {
      const project = createProject({ 'events.log': '', 'server.cjs': SERVER, 'slow.cjs': SLOW_SERVER });
      let loads = 0;

      projects.push(project);

      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => {
          const config = configFor(project.dir, loads);

          loads += 1;

          return { ...resolveConfig(config, { projectRoot: project.dir, env: {}, configPath }), configPath };
        },
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log: () => undefined,
        maxSessions: 3,
        onSessionEnd,
      });

      return { project, host };
    }

    /** The id an opening text names. */
    const sessionId = (opening: string): string => /^Session (\S+) open/.exec(opening)?.[1] ?? '';

    /** What `code` returns in session `id`. */
    const runCode = async (host: InstanceType<typeof SessionHost>, id: string, code: string): Promise<string> =>
      JSON.stringify((await host.call(id, 'run_code', { code }, { signal: new AbortController().signal })).content);

    /**
     * A service that logs its start and stop to `events.log` in `dir`, needs
     * `needs`, and starts on its own when `autoStart` is set. With `fails`,
     * it waits for `fails` to resolve and then fails to start.
     */
    const logged = (dir: string, name: string, options: { readonly needs?: ServiceNeeds; readonly autoStart?: boolean; readonly fails?: Promise<unknown> } = {}) =>
      defineService({
        needs: options.needs ?? {},
        autoStart: options.autoStart ?? false,
        async *start() {
          log(dir, `start ${name}`);

          if (options.fails) {
            await options.fails;

            throw new Error(`${name} is down`);
          }

          yield {};

          log(dir, `stop ${name}`);
        },
      });

    /** The names of the services session `id` sees, from `run_code`. */
    const visible = (host: InstanceType<typeof SessionHost>, id: string): Promise<string> => runCode(host, id, "return 'sees ' + Object.keys(services).join(',');");

    /** The chain of services, with a `shop` target that needs `backend` and a `phone` target that needs `seed`. */
    const chainConfig = (dir: string): E2EConfig => {
      const { backend, seed, report } = chain(dir);

      return {
        services: { backend, seed, report },
        targets: [
          { name: 'shop', engine: createFakeEngine().engine, needs: { backend } },
          { name: 'phone', engine: createFakeEngine().engine, needs: { seed } },
        ],
      };
    };

    it('starts the services a session needs before the services that need them, and hides the ones the target does not list', async () => {
      const { project, host } = mcpHost(chainConfig);

      try {
        const phone = sessionId(await host.open({ target: 'phone' }));

        expect(eventLines(project)).toEqual(['start backend', 'start seed with backend at http://backend.test for ada,grace, async true']);
        expect(await runCode(host, phone, "return Object.keys(services).join(',') + ' ' + services.seed.user.name;")).toContain('seed ada');

        await host.close('done', phone);

        expect(eventLines(project).slice(2)).toEqual(['backend record from seed cleanup', 'stop seed', 'stop backend']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('keeps a service running until the last service that needs it has stopped, after the session that started it closes', async () => {
      const { project, host } = mcpHost(chainConfig);

      try {
        const shop = sessionId(await host.open({ target: 'shop' }));
        const phone = sessionId(await host.open({ target: 'phone' }));

        await host.close('done', shop);

        expect(eventLines(project)).toEqual(['start backend', 'start seed with backend at http://backend.test for ada,grace, async true']);

        await host.close('done', phone);

        expect(eventLines(project).slice(2)).toEqual(['backend record from seed cleanup', 'stop seed', 'stop backend']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('starts the services a session sees and the ones they need in the order a run starts them, and shows it only the ones it sees', async () => {
      const { project, host } = mcpHost((dir) => {
        const a = logged(dir, 'a');

        return {
          services: { a, b: logged(dir, 'b', { autoStart: true }), c: logged(dir, 'c', { needs: { a }, autoStart: true }) },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const web = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start a', 'start b', 'start c']);
        expect(await visible(host, web)).toContain('sees b,c\\"');

        await host.close('done', web);

        expect(eventLines(project).slice(3)).toEqual(['stop c', 'stop b', 'stop a']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('starts the services an edited config adds to the needs of a service another session started', async () => {
      const { project, host } = mcpHost((dir, load) => {
        const a = logged(dir, 'a');

        return {
          services: { a, c: logged(dir, 'c', { needs: load === 0 ? {} : { a }, autoStart: true }) },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start c', 'start a']);

        await host.close('done', first);

        expect(eventLines(project)).toEqual(['start c', 'start a']);

        await host.close('done', second);

        expect(eventLines(project).slice(2)).toEqual(['stop a', 'stop c']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('stops the services that sessions share in reverse of the order they started, whichever session started each', async () => {
      const { project, host } = mcpHost((dir, load) => ({
        services: load === 0 ? { b: logged(dir, 'b', { autoStart: true }) } : { a: logged(dir, 'a', { autoStart: true }), b: logged(dir, 'b', { autoStart: true }) },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      }));

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start b', 'start a']);

        await host.close('done', first);
        await host.close('done', second);

        expect(eventLines(project).slice(2)).toEqual(['stop a', 'stop b']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('stops the services a failed open holds in reverse of the order they started, whichever session started each', async () => {
      let fail: () => void = () => undefined;
      const failing = new Promise<void>((resolve) => {
        fail = resolve;
      });
      const { project, host } = mcpHost((dir, load) => ({
        services: load === 0
          ? { b: logged(dir, 'b', { autoStart: true }) }
          : { a: logged(dir, 'a', { autoStart: true }), b: logged(dir, 'b', { autoStart: true }), x: logged(dir, 'x', { autoStart: true, fails: failing }) },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      }));

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const opening = host.open({ target: 'web' });

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start b', 'start a', 'start x']));
        await host.close('done', first);
        fail();

        await expect(opening).rejects.toMatchObject({ code: 'SERVICE_START_FAILED', message: 'service "x" failed to start: x is down' });
        expect(eventLines(project).slice(3)).toEqual(['stop a', 'stop b']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('opens two sessions whose configs need the same services in opposite orders while one of them starts', async () => {
      let proceed: () => void = () => undefined;
      const delayed = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const { project, host } = mcpHost((dir, load) => {
        if (load === 0) {
          const delay = defineService({
            autoStart: false,
            async *start() {
              log(dir, 'start delay');
              await delayed;

              yield {};

              log(dir, 'stop delay');
            },
          });
          const b = logged(dir, 'b');

          return { services: { delay, b, a: logged(dir, 'a', { needs: { delay, b }, autoStart: true }) }, targets: [{ name: 'web', engine: createFakeEngine().engine }] };
        }

        const a = logged(dir, 'a');

        return { services: { a, b: logged(dir, 'b', { needs: { a }, autoStart: true }) }, targets: [{ name: 'web', engine: createFakeEngine().engine }] };
      });

      try {
        const opening = host.open({ target: 'web' });

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start delay']));

        const reopening = host.open({ target: 'web' });

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start delay', 'start a', 'start b']));

        const second = sessionId(await reopening);

        proceed();

        const first = sessionId(await opening);

        await host.close('done', first);

        expect(eventLines(project).slice(3)).toEqual(['stop delay']);

        await host.close('done', second);

        expect(eventLines(project).slice(4)).toEqual(['stop b', 'stop a']);
      } finally {
        proceed();
        await host.closeAll('done');
      }
    }, 10_000);

    it('stops a service a failed dependent needs unless another session holds it', async () => {
      const failing = Promise.resolve();
      const { project, host } = mcpHost((dir) => {
        const a = logged(dir, 'a');
        const c = logged(dir, 'c', { needs: { a }, fails: failing });

        return {
          services: { a, c },
          targets: [
            { name: 'web', engine: createFakeEngine().engine, needs: { c } },
            { name: 'shop', engine: createFakeEngine().engine, needs: { a } },
          ],
        };
      });

      try {
        await expect(host.open({ target: 'web' })).rejects.toMatchObject({ code: 'SERVICE_START_FAILED', message: 'service "c" failed to start: c is down' });
        expect(eventLines(project)).toEqual(['start a', 'start c', 'stop a']);

        const shop = sessionId(await host.open({ target: 'shop' }));

        await expect(host.open({ target: 'web' })).rejects.toMatchObject({ code: 'SERVICE_START_FAILED' });
        expect(eventLines(project).slice(3)).toEqual(['start a', 'start c']);

        await host.close('done', shop);

        expect(eventLines(project).slice(5)).toEqual(['stop a']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('starts a service two needed services need once, and stops it after both have stopped', async () => {
      const { project, host } = mcpHost((dir) => {
        const a = logged(dir, 'a');
        const b = logged(dir, 'b', { needs: { a } });
        const c = logged(dir, 'c', { needs: { a } });
        const d = logged(dir, 'd', { needs: { b, c } });

        return {
          services: { a, b, c, d },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { b } },
            { name: 'web', engine: createFakeEngine().engine, needs: { d } },
          ],
        };
      });

      try {
        const shop = sessionId(await host.open({ target: 'shop' }));
        const web = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start a', 'start b', 'start c', 'start d']);
        expect(await visible(host, web)).toContain('sees d\\"');

        await host.close('done', shop);

        expect(eventLines(project)).toHaveLength(4);

        await host.close('done', web);

        expect(eventLines(project).slice(4)).toEqual(['stop d', 'stop c', 'stop b', 'stop a']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('keeps a service a running service needs after an edited config drops that need and the session that started both closes', async () => {
      const { project, host } = mcpHost((dir, load) => {
        const a = logged(dir, 'a');

        return {
          services: { a, c: logged(dir, 'c', { needs: load === 0 ? { a } : {}, autoStart: true }) },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        expect(eventLines(project)).toEqual(['start a', 'start c']);

        await host.close('done', first);

        expect(eventLines(project)).toEqual(['start a', 'start c']);

        await host.close('done', second);

        expect(eventLines(project).slice(2)).toEqual(['stop c', 'stop a']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('stops a service a stopping service frees after that service, when a session closes', async () => {
      const { project, host } = mcpHost((dir, load) => {
        const a = logged(dir, 'a');

        return {
          services: { a, b: logged(dir, 'b', { autoStart: true }), c: logged(dir, 'c', { needs: load === 0 ? { a } : {}, autoStart: true }) },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        await host.close('done', first);

        expect(eventLines(project)).toEqual(['start a', 'start b', 'start c']);

        await host.close('done', second);

        // c frees a as it stops, and a stops then, before b, the next service the session holds.
        expect(eventLines(project).slice(3)).toEqual(['stop c', 'stop a', 'stop b']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('stops the services of every session when the server shuts down', async () => {
      const { project, host } = mcpHost((dir, load) => ({
        services: load === 0 ? { a: logged(dir, 'a', { autoStart: true }) } : { b: logged(dir, 'b', { autoStart: true }) },
        targets: [{ name: 'web', engine: createFakeEngine().engine }],
      }));

      await host.open({ target: 'web' });
      await host.open({ target: 'web' });
      await host.closeAll('done');

      expect(eventLines(project).slice(2).toSorted()).toEqual(['stop a', 'stop b']);
    });

    it('stops the services a server() needs after the server, when the last session using it closes', async () => {
      const port = await freePort();
      const { project, host } = mcpHost((dir, load) => {
        const x = logged(dir, 'x', { autoStart: true });
        const y = logged(dir, 'y', { autoStart: true });
        const app = load === 0
          ? server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            needs: { x },
            env: ({ services }) => ({ PORT: String(port), ALPHA_URL: services.x === undefined ? 'none' : 'x' }),
          })
          : server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            env: () => ({ PORT: String(port), ALPHA_URL: 'x' }),
          });

        return {
          services: load === 0 ? { x, app } : { y, app },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        await host.close('done', first);

        expect(eventLines(project)).toEqual(['start x', `app start ${port} x`, 'start y']);

        await host.close('done', second);

        expect(eventLines(project).slice(3)).toEqual(['stop y', 'app stop', 'stop x']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('keeps a server() and the services it needs, with the ones they need, until the server stops, after an edited config drops them', async () => {
      const port = await freePort();
      const { project, host } = mcpHost((dir, load) => {
        const backend = logged(dir, 'backend');
        const seed = logged(dir, 'seed', { needs: { backend } });
        const app = load === 0
          ? server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            needs: { seed },
            env: ({ services }) => ({ PORT: String(port), ALPHA_URL: services.seed === undefined ? 'none' : 'seeded' }),
          })
          : server({
            executable: process.execPath,
            args: ['server.cjs'],
            port,
            shutdownTimeout: 2000,
            env: () => ({ PORT: String(port), ALPHA_URL: 'seeded' }),
          });

        return {
          services: load === 0 ? { backend, seed, app } : { app },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const second = sessionId(await host.open({ target: 'web' }));

        await host.close('done', first);

        expect(eventLines(project)).toEqual(['start backend', 'start seed', `app start ${port} seeded`]);

        await host.close('done', second);

        expect(eventLines(project).slice(3)).toEqual(['app stop', 'stop seed', 'stop backend']);
      } finally {
        await host.closeAll('done');
      }
    });

    it('stops a service that started first last, even when it was ready after a service another session started', async () => {
      let proceed: () => void = () => undefined;
      const delayed = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const { project, host } = mcpHost((dir, load) => {
        const a = defineService({
          async *start() {
            log(dir, 'start a');
            await delayed;

            yield {};

            log(dir, 'stop a');
          },
        });

        return {
          services: load === 0 ? { a } : { b: logged(dir, 'b', { autoStart: true }), a },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const opening = host.open({ target: 'web' });

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start a']));

        const reopening = host.open({ target: 'web' });

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start a', 'start b']));
        proceed();

        const first = sessionId(await opening);
        const second = sessionId(await reopening);

        await host.close('done', first);
        await host.close('done', second);

        expect(eventLines(project).slice(2)).toEqual(['stop b', 'stop a']);
      } finally {
        proceed();
        await host.closeAll('done');
      }
    });

    it('stops the services of a session in reverse start order when another session starts a service they need at the same time', async () => {
      const { project, host } = mcpHost((dir) => {
        const x = logged(dir, 'x');
        const b = logged(dir, 'b');
        const a = logged(dir, 'a', { needs: { x } });

        return {
          services: { x, b, a },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { a } },
            { name: 'web', engine: createFakeEngine().engine, needs: { x, b, a } },
          ],
        };
      });

      try {
        const [shop, web] = (await Promise.all([host.open({ target: 'shop' }), host.open({ target: 'web' })])).map(sessionId);
        const starts = eventLines(project);

        await host.close('done', shop);
        await host.close('done', web);

        expect(eventLines(project).slice(3)).toEqual(starts.toReversed().map((line) => line.replace('start', 'stop')));
      } finally {
        await host.closeAll('done');
      }
    });

    /** A service with `autoStart` that fails to stop with `<name> failed to stop`. */
    const failingStop = (name: string, autoStart = false) =>
      defineService({
        autoStart,
        async *start() {
          yield {};

          throw new Error(`${name} failed to stop`);
        },
      });

    it('reports each service that fails to stop to the close that stopped it, when sessions close at once', async () => {
      const { host } = mcpHost(() => {
        const a = failingStop('a');
        const b = failingStop('b');

        return {
          services: { a, b },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { a } },
            { name: 'web', engine: createFakeEngine().engine, needs: { b } },
          ],
        };
      });

      try {
        const shop = sessionId(await host.open({ target: 'shop' }));
        const web = sessionId(await host.open({ target: 'web' }));
        const [shopClosed, webClosed] = await Promise.all([host.close('done', shop), host.close('done', web)]);

        expect(shopClosed).toContain('a failed to stop');
        expect(shopClosed).not.toContain('b failed to stop');
        expect(webClosed).toContain('b failed to stop');
        expect(webClosed).not.toContain('a failed to stop');
      } finally {
        await host.closeAll('done');
      }
    });

    it('reports a service that fails to stop in the summary of a server shutdown', async () => {
      const { host } = mcpHost(() => ({ services: { a: failingStop('a', true) }, targets: [{ name: 'web', engine: createFakeEngine().engine }] }));

      await host.open({ target: 'web' });

      expect(await host.closeAll('done')).toContain('a failed to stop');
    });

    it('stops the services of every session when a session fails to close as the server shuts down, and reports that failure', async () => {
      let ends = 0;
      let finishClose: () => void = () => undefined;
      const engineClosing = new Promise<void>((resolve) => {
        finishClose = resolve;
      });
      const { project, host } = mcpHost(
        (dir, load) => ({
          services: load === 0 ? { a: logged(dir, 'a', { autoStart: true }) } : { b: logged(dir, 'b', { autoStart: true }) },
          // The second session's engine closes only once finishClose runs, before the session releases b.
          targets: [{ name: 'web', engine: createFakeEngine(load === 0 ? {} : { onClose: () => engineClosing }).engine }],
        }),
        () => {
          ends += 1;

          if (ends === 1) {
            throw new Error('session end failed');
          }
        },
      );

      try {
        await host.open({ target: 'web' });
        await host.open({ target: 'web' });

        let settled = false;
        const closing = host.closeAll('done').finally(() => {
          settled = true;
        });

        await vi.waitFor(() => expect(ends).toBe(1));
        await new Promise((resolve) => setImmediate(resolve));

        // The first session's close has failed, and the shutdown waits for the second session to stop b.
        expect(eventLines(project).slice(2)).toEqual(['stop a']);
        expect(settled).toBe(false);

        finishClose();

        expect(await closing).toContain('did not close cleanly (done): session end failed');

        expect(eventLines(project).slice(2)).toEqual(['stop a', 'stop b']);
      } finally {
        finishClose();
        await host.closeAll('done');
      }
    });

    it('stops the services of two cancelled opens when the server shuts down while one of them stops', async () => {
      let start: () => void = () => undefined;
      const starting = new Promise<void>((resolve) => {
        start = resolve;
      });
      let finishStop: () => void = () => undefined;
      const stopping = new Promise<void>((resolve) => {
        finishStop = resolve;
      });
      const { project, host } = mcpHost((dir) => {
        const gated = (name: string, stopped?: Promise<void>) =>
          defineService({
            autoStart: false,
            async *start() {
              log(dir, `start ${name}`);
              await starting;

              yield {};

              log(dir, `stopping ${name}`);
              await stopped;
              log(dir, `stop ${name}`);
            },
          });
        const a = gated('a');
        const b = gated('b', stopping);

        return {
          services: { a, b },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { a } },
            { name: 'web', engine: createFakeEngine().engine, needs: { b } },
          ],
        };
      });
      const shopOpen = new AbortController();
      const webOpen = new AbortController();

      try {
        const shop = host.open({ target: 'shop' }, shopOpen.signal);

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start a']));

        const web = host.open({ target: 'web' }, webOpen.signal);

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start a', 'start b']));
        shopOpen.abort();
        webOpen.abort();

        const cancelled = Promise.all([expect(shop).rejects.toMatchObject({ code: 'CANCELLED' }), expect(web).rejects.toMatchObject({ code: 'CANCELLED' })]);

        start();
        await vi.waitFor(() => expect(eventLines(project)).toContain('stopping b'));

        let settled = false;
        const closing = host.closeAll('done').finally(() => {
          settled = true;
        });

        await vi.waitFor(() => expect(eventLines(project)).toContain('stop a'));
        await new Promise((resolve) => setImmediate(resolve));

        expect(settled).toBe(false);

        finishStop();
        await cancelled;
        await closing;
        expect(eventLines(project).slice(2).toSorted()).toEqual(['stop a', 'stop b', 'stopping a', 'stopping b']);
      } finally {
        start();
        finishStop();
        await host.closeAll('done');
      }
    });

    it('starts a service again for an open that comes while it stops, and not for an open cancelled while it waits', async () => {
      let finishStop: () => void = () => undefined;
      const stopping = new Promise<void>((resolve) => {
        finishStop = resolve;
      });
      // Each open loads the config, so a load says the open that follows it has begun.
      const loaded: (() => void)[] = [];
      const loads = [0, 1, 2].map((load) => new Promise<void>((resolve) => {
        loaded[load] = resolve;
      }));
      const { project, host } = mcpHost((dir, load) => {
        loaded[load]?.();

        return {
          services: {
            a: defineService({
              async *start() {
                log(dir, 'start a');

                yield {};

                log(dir, 'stopping a');
                await stopping;
                log(dir, 'stop a');
              },
            }),
          },
          targets: [{ name: 'web', engine: createFakeEngine().engine }],
        };
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const closing = host.close('done', first);

        await vi.waitFor(() => expect(eventLines(project)).toEqual(['start a', 'stopping a']));

        const cancelled = new AbortController();
        const abandoned = host.open({ target: 'web' }, cancelled.signal);

        await loads[1];
        await new Promise((resolve) => setImmediate(resolve));
        cancelled.abort();

        await expect(abandoned).rejects.toMatchObject({ code: 'CANCELLED' });

        const reopening = host.open({ target: 'web' });

        await loads[2];
        await new Promise((resolve) => setImmediate(resolve));

        expect(eventLines(project)).toEqual(['start a', 'stopping a']);

        finishStop();
        await closing;
        await reopening;

        expect(eventLines(project)).toEqual(['start a', 'stopping a', 'stop a', 'start a']);
      } finally {
        finishStop();
        await host.closeAll('done');
      }
    });

    it('stops and starts again the services of one session while a server() of another session stops slowly', async () => {
      const port = await freePort();
      const { project, host } = mcpHost((dir) => {
        const y = logged(dir, 'y');
        const app = server({ executable: process.execPath, args: ['slow.cjs'], port, env: { PORT: String(port) }, shutdownTimeout: 10_000, autoStart: false });

        return {
          services: { y, app },
          targets: [
            { name: 'shop', engine: createFakeEngine().engine, needs: { app } },
            { name: 'web', engine: createFakeEngine().engine, needs: { y } },
          ],
        };
      });

      try {
        const shop = sessionId(await host.open({ target: 'shop' }));
        const web = sessionId(await host.open({ target: 'web' }));
        const shopClosing = host.close('done', shop);

        await vi.waitFor(() => expect(eventLines(project)).toContain('app stopping'));
        await host.close('done', web);

        expect(eventLines(project)).toContain('stop y');

        await host.open({ target: 'web' });

        expect(eventLines(project).filter((line) => line === 'start y')).toHaveLength(2);
        expect(eventLines(project)).not.toContain('app stop');

        writeFileSync(path.join(project.dir, 'release'), '');
        await shopClosing;
      } finally {
        writeFileSync(path.join(project.dir, 'release'), '');
        await host.closeAll('done');
      }
    });

    it('evicts dependent services transitively when a backend server() exits unexpectedly so the next session starts a fresh pair', async () => {
      const warnings: string[] = [];
      const project = createProject({
        'events.log': '',
        'backend.cjs': `const { appendFileSync } = require('node:fs');
const server = require('node:http').createServer((request, response) => {
  response.end('ok');
  if (request.url === '/crash') {
    appendFileSync('events.log', 'backend crash ' + process.env.PORT + '\\n');
    process.exit(1);
  }
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  appendFileSync('events.log', 'backend start ' + process.env.PORT + '\\n');
});`,
        'frontend.cjs': `const { appendFileSync } = require('node:fs');
const server = require('node:http').createServer((_request, response) => response.end('ok'));
server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  appendFileSync('events.log', 'frontend start ' + process.env.BACKEND_URL + '\\n');
});`,
      });
      projects.push(project);
      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => {
          const backend = server({
            executable: process.execPath,
            args: ['backend.cjs'],
            env: ({ port }) => ({ PORT: String(port) }),
            shutdownTimeout: 2000,
            autoStart: false,
          });
          const frontend = server({
            executable: process.execPath,
            args: ['frontend.cjs'],
            needs: { backend },
            env: ({ port, services }) => ({ PORT: String(port), BACKEND_URL: services.backend.url }),
            shutdownTimeout: 2000,
            autoStart: false,
          });
          return {
            ...resolveConfig(
              { services: { backend, frontend }, targets: [{ name: 'web', engine: createFakeEngine().engine, needs: { backend, frontend } }] },
              { projectRoot: project.dir, env: {}, configPath },
            ),
            configPath,
          };
        },
        loadEngineConfig: async () => { throw new Error('no engine sessions here'); },
        env: {},
        headed: false,
        log: (level, message) => { if (level === 'warning') warnings.push(message); },
        maxSessions: 3,
      });

      try {
        const first = sessionId(await host.open({ target: 'web' }));
        const firstBackendUrl = JSON.parse(await runCode(host, first, 'return services.backend.url'))[0]?.text ?? '';
        const match = /http:\/\/127\.0\.0\.1:\d+/.exec(firstBackendUrl);
        expect(match).not.toBeNull();
        await fetch(`${match![0]}/crash`).catch(() => undefined);
        await vi.waitFor(() => expect(warnings.some((warning) => warning.startsWith('service: '))).toBe(true));

        // Opening a second session while the first is still open must NOT reuse the stale frontend pointing at the dead backend.
        const second = sessionId(await host.open({ target: 'web' }));
        const lines = eventLines(project);
        const frontendStarts = lines.filter((line) => line.startsWith('frontend start '));
        expect(frontendStarts).toHaveLength(2);
        expect(frontendStarts[1]).not.toBe(frontendStarts[0]);
        await host.close('done', first);
        await host.close('done', second);
      } finally {
        await host.closeAll('done');
      }
    });

    it('scrubs query parameters from readyUrl in APP_ALREADY_RUNNING and reuseExisting notices', async () => {
      const port = await freePort();
      const project = createProject({ 'server.cjs': SERVER, 'tests/a.e2e.ts': PASSING_TEST });
      projects.push(project);
      const running = await new Promise<import('node:http').Server>((resolve) => {
        const s = createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1', () => resolve(s));
      });
      try {
        const alreadyRunning = await runExisting(project, {
          config: {
            services: { app: server({ executable: process.execPath, args: ['server.cjs'], port, readyUrl: `http://127.0.0.1:${port}/health?token=secret-query-token` }) },
            targets: [appTarget()],
          },
        });
        expect(runErrors(alreadyRunning)).toEqual([{ code: 'APP_ALREADY_RUNNING', message: expect.not.stringContaining('secret-query-token') }]);

        const notices: string[] = [];
        const reused = await runExisting(project, {
          config: {
            services: {
              app: server({
                executable: process.execPath,
                args: ['server.cjs'],
                port,
                reuseExisting: true,
                readyUrl: `http://127.0.0.1:${port}/health?token=secret-query-token`,
                env: () => ({ PORT: String(port) }),
              }),
            },
            targets: [appTarget()],
          },
          runOptions: { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } },
        });
        expect(runErrors(reused)).toEqual([]);
        expect(notices.some((notice) => notice.includes(`http://127.0.0.1:${port}/health`))).toBe(true);
        expect(notices.join('\n')).not.toContain('secret-query-token');
      } finally {
        await new Promise<void>((resolve) => running.close(() => resolve()));
      }
    });
  });
});
