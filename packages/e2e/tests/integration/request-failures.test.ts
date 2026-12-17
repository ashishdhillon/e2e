/**
 * A failed `request` call says why it failed without its message being read:
 * a network failure, a redirect `redirect: 'error'` refused, the call's own
 * timeout, or the caller's `signal`. An abort keeps the caller's exact
 * `signal.reason` as the error's `cause`, and that reason, which can hold any
 * text, reaches neither the terminal nor a file the run writes. Through the
 * built CLI, caught and uncaught.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freePort } from '../helpers/free-port.ts';
import { hookLog, LOG_MODULE } from '../helpers/hook-log.ts';
import { contentsUnder, createProject, type FixtureProject } from '../helpers/run-project.ts';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

/** A loopback API: `/hang` never answers, `/stall-body` sends its headers and part of a body, `/redirect` answers its `status`, 302 by default. */
async function startApi(): Promise<{ url: string; redirects: string[]; close(): Promise<void> }> {
  const redirects: string[] = [];
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
    if (pathname === '/hang') return;
    if (pathname === '/stall-body') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial');
      return;
    }
    if (pathname.startsWith('/integrity/')) {
      redirects.push(pathname);
      response.writeHead(302, { location: '/integrity/followed' });
      if (pathname === '/integrity/stall') response.flushHeaders();
      else response.end('redirecting');
      return;
    }
    if (pathname === '/redirect') {
      response.writeHead(Number(searchParams.get('status') ?? 302), { location: '/ok' });
      response.end('redirecting');
      return;
    }
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    redirects,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const CONFIG = (appUrl: string): string => `import type { E2EConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'fake', engine: createFakeEngine().engine, app: { url: ${JSON.stringify(appUrl)} } }],
  workers: 1,
  cache: 'off',
} satisfies E2EConfig;
`;

/** Each test makes its own marker and logs it, so the outer test knows what to search for. */
const SUITE = (closedPort: number): string => `import { randomBytes } from 'node:crypto';
import { expect, test } from 'e2e';
import { log } from './log.ts';

function marked(name: string): string {
  const marker = 'synthetic-' + randomBytes(12).toString('hex');
  log('marker ' + name + ' ' + marker);
  return marker;
}

async function failure(call: Promise<unknown>): Promise<{ code?: unknown; kind?: unknown; cause?: unknown; message?: unknown }> {
  try {
    await call;
  } catch (error) {
    return error as { code?: unknown; kind?: unknown; cause?: unknown; message?: unknown };
  }
  throw new Error('the call did not fail');
}

function causeName(cause: unknown): string {
  if (cause === undefined) return 'none';
  return cause instanceof Error || cause instanceof DOMException ? cause.name : typeof cause;
}

function show(name: string, error: { code?: unknown; kind?: unknown; cause?: unknown }, ...reason: unknown[]): void {
  const same = reason.length === 0 ? '' : ' same=' + String(error.cause === reason[0]);
  log(name + ' code=' + String(error.code) + ' kind=' + String(error.kind) + ' cause=' + causeName(error.cause) + same);
}

test('classifies each failure', async ({ request }) => {
  const marker = marked('caught');
  show('network', await failure(request.get('http://127.0.0.1:${closedPort}/x')));
  show('redirect', await failure(request.get('/redirect', { redirect: 'error' })));
  for (const status of [301, 303, 307, 308]) {
    show('redirect-' + status, await failure(request.get('/redirect?status=' + status, { redirect: 'error' })));
  }
  const checked = { redirect: 'error', integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', timeout: 2_000 } as const;
  show('redirect-integrity', await failure(request.get('/integrity/redirect', checked)));
  show('redirect-stall', await failure(request.get('/integrity/stall', checked)));
  show('bad-integrity', await failure(request.get('/ok', checked)));
  async function* upload() { yield 'once'; }
  const uploadError = new Error('unexpected redirect');
  async function* broken() { yield 'part'; throw uploadError; }
  show('redirect-upload', await failure(request.post('/integrity/upload', { ...checked, body: upload(), duplex: 'half' })));
  show('broken-upload', await failure(request.post('/ok', { ...checked, body: broken(), duplex: 'half' })), uploadError);
  for (const status of [300, 304]) {
    log('not-a-redirect-' + status + ' status=' + (await request.get('/redirect?status=' + status, { redirect: 'error' })).status);
  }
  show('bad-signal', await failure(request.get('/ok', { signal: 'stop' as never })));
  show('timeout', await failure(request.get('/hang', { timeout: 200 })));

  const before = new AbortController();
  const beforeReason = new Error('before ' + marker);
  before.abort(beforeReason);
  show('aborted-before', await failure(request.get('/ok', { signal: before.signal })), beforeReason);

  const waiting = new AbortController();
  const waitingReason = new Error('waiting ' + marker, { cause: new Error('nested ' + marker) });
  setTimeout(() => waiting.abort(waitingReason), 100);
  show('aborted-waiting', await failure(request.get('/hang', { signal: waiting.signal })), waitingReason);

  const reading = new AbortController();
  const readingReason = new Error('reading ' + marker);
  const open = await request.get('/stall-body', { signal: reading.signal });
  const clone = open.clone();
  const reads = [failure(open.text()), failure(clone.text())];
  reading.abort(readingReason);
  for (const read of await Promise.all(reads)) {
    expect(read).toMatchObject({ name: 'AbortError' });
    expect(read.cause === readingReason).toBe(true);
  }

  for (const reason of [null, 0, false, { note: marker }]) {
    const error = await failure(request.get('/ok', { signal: AbortSignal.abort(reason) }));
    expect(error.kind).toBe('aborted');
    expect(error.cause === reason).toBe(true);
  }

  const text = new AbortController();
  setTimeout(() => text.abort('text ' + marker), 100);
  show('aborted-text', await failure(request.get('/hang', { signal: text.signal })), 'text ' + marker);

  const plain = new AbortController();
  setTimeout(() => plain.abort(), 100);
  const plainFailure = await failure(request.get('/hang', { signal: plain.signal }));
  show('aborted-plain', plainFailure, plain.signal.reason);

  const timed = AbortSignal.timeout(100);
  const timedFailure = await failure(request.get('/hang', { signal: timed }));
  show('aborted-timeout-signal', timedFailure, timed.reason);

  const own = new AbortController();
  const ownFailure = await failure(request.get('/hang', { timeout: 100, signal: own.signal }));
  show('own-timeout-with-signal', ownFailure);
});

test('a read aborted after headers', async ({ request }) => {
  const controller = new AbortController();
  const response = await request.get('/stall-body', { signal: controller.signal });
  const read = response.clone().text();
  controller.abort(new Error(marked('body')));
  await read;
});

test('an assertion describes a failed request', async ({ request }) => {
  const reason = new Error(marked('assertion'));
  const error = await failure(request.get('/ok', { signal: AbortSignal.abort(reason) }));
  expect(error).toBe('success');
});

test('an abort no one catches', async ({ request }) => {
  const marker = marked('uncaught');
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('uncaught ' + marker, { cause: new Error('nested ' + marker) })), 100);
  await request.get('/hang', { signal: controller.signal });
});

test('an abort before the call no one catches', async ({ request }) => {
  const marker = marked('uncaught-before');
  const controller = new AbortController();
  controller.abort('before ' + marker);
  await request.post('/ok', { signal: controller.signal, body: 'x' });
});

test('an abort whose reason is an earlier failure', async ({ request }) => {
  const earlier = await request.get('http://127.0.0.1:${closedPort}/earlier').then(() => undefined, (error: unknown) => error);
  const controller = new AbortController();
  setTimeout(() => controller.abort(earlier), 100);
  await request.get('/hang', { signal: controller.signal }); // aborted with an earlier failure
});

test('a bare abort no one catches', async ({ request }) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await request.get('/hang', { signal: controller.signal }); // aborted bare
});

test('an abort the test wraps in its own error', async ({ request }) => {
  const marker = marked('wrapped');
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('wrapped ' + marker)), 100);
  try {
    await request.get('/hang', { signal: controller.signal });
  } catch (error) {
    throw new Error('the order did not load', { cause: error });
  }
});
`;

/** `text` holds `marker`, plainly or base64-encoded at any alignment. */
function holds(text: string, marker: string): boolean {
  if (text.includes(marker)) return true;
  return [0, 1, 2].some((pad) => {
    const encoded = Buffer.from('x'.repeat(pad) + marker).toString('base64');
    // The first and last groups mix in the padding and what follows; the middle stays the same wherever the marker sits.
    return text.includes(encoded.slice(4, -4));
  });
}

interface ReportedError { code?: string; message?: string; source?: { file: string; line: number } }
interface ReportedStep { api: string; label: string; status: string; error?: ReportedError }

/** The fixture line that holds `snippet`, 1-based. */
const lineOf = (snippet: string): number => SUITE(0).split('\n').findIndex((line) => line.includes(snippet)) + 1;

let api: Awaited<ReturnType<typeof startApi>>;
let project: FixtureProject;
let output = '';
let lines: string[] = [];
let files: [string, string][] = [];

beforeAll(async () => {
  api = await startApi();
  project = createProject({
    'e2e.config.ts': CONFIG(api.url),
    'tests/log.ts': LOG_MODULE,
    'tests/failures.e2e.ts': SUITE(await freePort()),
  });
  const log = hookLog('request-failures');
  const env: NodeJS.ProcessEnv = { ...process.env, CI: '', NO_COLOR: '1', E2E_TELEMETRY_DISABLED: '1' };
  delete env['APP_URL'];
  delete env['NODE_DEBUG'];
  try {
    // The terminal reporter, every file reporter, and the opt-in outputs, so each file a run can write is searched.
    const args = [CLI, 'run', '--reporter', 'list,json,junit,markdown,ctrf', '--debug', '--trace', 'on'];
    const result = await execFileAsync(process.execPath, args, { cwd: project.dir, env, timeout: 90_000 });
    output = result.stdout + result.stderr;
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    output = (failed.stdout ?? '') + (failed.stderr ?? '');
  }
  try {
    lines = log.lines();
  } catch {
    throw new Error(`the run logged nothing:\n${output.slice(-3000)}`);
  }
  files = contentsUnder(project.dir);
}, 120_000);

afterAll(async () => {
  await api?.close();
  project?.cleanup();
});

it('tells each failure apart without reading its message, and hands a caller abort its exact reason', () => {
  expect(api.redirects).toEqual(['/integrity/redirect', '/integrity/stall', '/integrity/upload']);
  expect(lines.filter((line) => !line.startsWith('marker '))).toEqual([
    'network code=ACTION_FAILED kind=network cause=TypeError',
    'redirect code=ACTION_FAILED kind=redirect cause=none',
    'redirect-301 code=ACTION_FAILED kind=redirect cause=none',
    'redirect-303 code=ACTION_FAILED kind=redirect cause=none',
    'redirect-307 code=ACTION_FAILED kind=redirect cause=none',
    'redirect-308 code=ACTION_FAILED kind=redirect cause=none',
    'redirect-integrity code=ACTION_FAILED kind=redirect cause=none',
    'redirect-stall code=ACTION_FAILED kind=redirect cause=none',
    'bad-integrity code=ACTION_FAILED kind=network cause=TypeError',
    'redirect-upload code=ACTION_FAILED kind=redirect cause=none',
    'broken-upload code=ACTION_FAILED kind=network cause=Error same=true',
    'not-a-redirect-300 status=300',
    'not-a-redirect-304 status=304',
    'bad-signal code=INVALID_ARGUMENT kind=undefined cause=none',
    'timeout code=ACTION_FAILED kind=timeout cause=none',
    'aborted-before code=ACTION_FAILED kind=aborted cause=Error same=true',
    'aborted-waiting code=ACTION_FAILED kind=aborted cause=Error same=true',
    'aborted-text code=ACTION_FAILED kind=aborted cause=string same=true',
    'aborted-plain code=ACTION_FAILED kind=aborted cause=AbortError same=true',
    'aborted-timeout-signal code=ACTION_FAILED kind=aborted cause=TimeoutError same=true',
    'own-timeout-with-signal code=ACTION_FAILED kind=timeout cause=none',
  ]);
});

it('reports an uncaught abort by the call alone', () => {
  const report = JSON.parse(readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8')) as {
    run: { results: { titlePath: string[]; attempts: { error?: ReportedError; steps: ReportedStep[] }[] }[] };
  };
  const attemptOf = (title: string) => report.run.results.find((result) => result.titlePath.at(-1) === title)?.attempts[0];
  const errorOf = (title: string): ReportedError | undefined => attemptOf(title)?.error;
  expect(errorOf('classifies each failure')).toBeUndefined();
  expect(errorOf('a read aborted after headers')?.message).toContain('aborted');
  expect(errorOf('an assertion describes a failed request')?.message).toContain('was aborted by its signal');
  expect(errorOf('an abort no one catches')).toMatchObject({ code: 'ACTION_FAILED', message: 'GET /hang was aborted by its signal' });
  expect(errorOf('an abort before the call no one catches')).toMatchObject({ code: 'ACTION_FAILED', message: 'POST /ok was aborted by its signal' });
  expect(errorOf('an abort the test wraps in its own error')).toMatchObject({ message: 'the order did not load: GET /hang was aborted by its signal' });
  // A reason that is itself a failure, even one an earlier step reported, is the caller's: the call fails on its own line.
  for (const [title, snippet] of [['an abort whose reason is an earlier failure', 'aborted with an earlier failure'], ['a bare abort no one catches', 'aborted bare']] as const) {
    const attempt = attemptOf(title);
    const expected = { code: 'ACTION_FAILED', message: 'GET /hang was aborted by its signal', source: { file: 'tests/failures.e2e.ts', line: lineOf(snippet) } };
    expect(attempt?.error, title).toMatchObject(expected);
    expect(attempt?.steps.at(-1), title).toMatchObject({ api: 'request.get', label: 'GET /hang', status: 'failed', error: expected });
  }
});

it('writes no abort reason to the terminal or to any file the run writes', () => {
  const markers = lines.filter((line) => line.startsWith('marker ')).map((line) => line.split(' ')[2]!);
  expect(markers).toHaveLength(6);
  expect(output).toContain('was aborted by its signal');
  expect(markers.filter((marker) => holds(output, marker))).toEqual([]);
  const written = files.map(([file]) => path.relative(project.dir, file));
  expect(written).toEqual(expect.arrayContaining([path.join('.e2e', 'report.json'), path.join('.e2e', 'summary.md')]));
  expect(written.filter((file) => file.endsWith('trace.md')).length).toBeGreaterThanOrEqual(4);
  const leaks = files.filter(([, text]) => markers.some((marker) => holds(text, marker))).map(([file]) => path.relative(project.dir, file));
  expect(leaks).toEqual([]);
});
