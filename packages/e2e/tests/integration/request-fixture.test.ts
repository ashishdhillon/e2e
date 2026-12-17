/** The `request` fixture: HTTP calls from a test and its hooks, each one a step on the running budget. */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { E2EConfig } from '../../src/index.ts';
import { createFakeEngine, stubEngine } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { hookLog, LOG_MODULE } from '../helpers/hook-log.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject, type RunProjectOptions } from '../helpers/run-project.ts';

/** A small JSON API on loopback; `closed` lists the hanging calls whose connection the client dropped. */
interface Api {
  readonly url: string;
  readonly closed: string[];
  /** Every path the server was asked for. */
  readonly paths: string[];
  close(): Promise<void>;
}

async function startApi(): Promise<Api> {
  const closed: string[] = [];
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    paths.push(url.pathname);
    if (url.pathname === '/api/orders' && request.method === 'POST') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ received: JSON.parse(body) as unknown, contentType: request.headers['content-type'], query: url.search, auth: request.headers.authorization ?? null }));
      });
      return;
    }
    if (url.pathname === '/api/cookies') {
      response.setHeader('set-cookie', ['a=1', 'b=2']);
      response.end('ok');
      return;
    }
    if (url.pathname === '/api/echo') {
      request.resume();
      response.setHeader('x-method', request.method ?? '');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        method: request.method,
        cookie: request.headers.cookie ?? null,
        connection: request.headers.connection ?? null,
        contentType: request.headers['content-type'] ?? null,
        range: request.headers.range ?? null,
        acceptEncoding: request.headers['accept-encoding'] ?? null,
      }));
      return;
    }
    if (url.pathname === '/api/raw') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        response.setHeader('content-type', 'application/json');
        // The request line's own URL and the header lines as they arrived, which `url` and `headers` have already parsed.
        response.end(JSON.stringify({ url: request.url, rawHeaders: request.rawHeaders, contentType: request.headers['content-type'] ?? null, body: Buffer.concat(chunks).toString('base64') }));
      });
      return;
    }
    if (url.pathname === '/api/redirect-post') {
      request.resume();
      response.writeHead(307, { location: '/api/raw' });
      response.end();
      return;
    }
    if (url.pathname === '/api/redirect') {
      response.writeHead(302, { location: '/api/ok', 'set-cookie': ['sid=1; Path=/', 'csrf=2; Path=/'] });
      response.end('redirecting');
      return;
    }
    if (url.pathname === '/api/slow') {
      setTimeout(() => response.end('slow'), 600);
      return;
    }
    if (url.pathname === '/api/closed') {
      response.end(JSON.stringify(closed));
      return;
    }
    if (url.pathname === '/api/stall-body') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial');
      response.on('close', () => closed.push(url.searchParams.get('who') ?? 'stall'));
      return;
    }
    if (url.pathname === '/api/hang') {
      response.on('close', () => closed.push(url.searchParams.get('who') ?? 'hang'));
      return;
    }
    if (url.pathname === '/api/ok') {
      response.end('ok');
      return;
    }
    if (url.pathname === '/api/proto') {
      response.setHeader('__proto__', 'kept');
      response.end('ok');
      return;
    }
    response.writeHead(404, 'Not Found');
    // The method that arrived, so a test can tell it from the one its label names.
    response.end(request.method);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    closed,
    paths,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

let api: Api;
const projects: FixtureProject[] = [];
beforeAll(async () => { api = await startApi(); });
afterEach(() => { for (const project of projects.splice(0)) project.cleanup(); });
afterAll(async () => { await api.close(); });

/** Runs a fixture project and registers it for removal after the test. */
async function runFixture(
  files: Readonly<Record<string, string>>,
  options: RunProjectOptions,
) {
  const project = createProject(files);
  projects.push(project);
  return { outcome: await runExisting(project, options), project };
}

/** Every step `report.json` holds whose api is a `request` call, in order. */
function reportedRequestSteps(report: unknown): { label: string }[] {
  const found: { label: string }[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    const step = node as { api?: unknown; label?: unknown };
    if (typeof step.api === 'string' && step.api.startsWith('request.') && typeof step.label === 'string') found.push({ label: step.label });
    Object.values(node).forEach(walk);
  };
  walk(report);
  return found;
}

/** One fake-engine target whose app is the API. */
function onApi(extra: Partial<E2EConfig> = {}): Partial<E2EConfig> {
  return { targets: [{ name: 'fake', engine: createFakeEngine().engine, app: { url: api.url } }], ...extra };
}

describe('request fixture', () => {
  it('sends calls against the app URL, records each as a step, and returns a Fetch Response', async () => {
    const file = `import { test, expect } from 'e2e';

test('creates an order', async ({ request }) => {
  const created = await request.post('/api/orders?ref=r1', { json: { sku: 'A1' }, headers: { authorization: 'Bearer t' } });
  expect(created.status).toBe(201);
  expect(created.url).toBe('${api.url}/api/orders?ref=r1');
  expect(await created.json()).toEqual({ received: { sku: 'A1' }, contentType: 'application/json', query: '?ref=r1', auth: 'Bearer t' });
  const cookies = await request.get('/api/cookies');
  expect(cookies.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  expect((await request.get('/api/proto')).headers.get('__proto__')).toBe('kept');
  const copy = cookies.clone();
  expect(await cookies.text()).toBe('ok');
  expect(Buffer.from(await copy.bytes()).toString('utf8')).toBe('ok');
  const missing = await request.fetch('/api/missing', { method: 'delete' });
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe('DELETE');
  for (const [method, call] of [['PUT', request.put], ['PATCH', request.patch], ['DELETE', request.delete]] as const) {
    expect((await (await call('/api/echo')).json()).method).toBe(method);
  }
  expect((await request.head('/api/echo')).headers.get('x-method')).toBe('HEAD');
  const echoed = await (await request.post('/api/echo', { body: '{"raw":1}', headers: { cookie: 'session=abc', connection: 'Close' } })).json();
  expect(echoed).toMatchObject({ method: 'POST', cookie: 'session=abc', connection: 'close', contentType: 'text/plain;charset=UTF-8' });
  const encodingOnly = await (await request.get('/api/echo', { headers: { 'accept-encoding': 'gzip' } })).json();
  expect(encodingOnly).toMatchObject({ acceptEncoding: 'gzip', range: null });
  const rangeOnly = await (await request.get('/api/echo', { headers: { range: 'bytes=0-9' } })).json();
  expect(rangeOnly).toMatchObject({ range: 'bytes=0-9' });
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    assertValidReport(outcome.report);
    const created = resultByTitle(outcome, 'creates an order');
    expect(created.status, JSON.stringify(created.attempts[0]?.error)).toBe('passed');
    expect(created.attempts[0]!.steps.map(({ kind, api: name, label, status }) => ({ kind, api: name, label, status }))).toEqual([
      { kind: 'resource', api: 'request.post', label: 'POST /api/orders', status: 'passed' },
      { kind: 'resource', api: 'request.get', label: 'GET /api/cookies', status: 'passed' },
      { kind: 'resource', api: 'request.get', label: 'GET /api/proto', status: 'passed' },
      { kind: 'resource', api: 'request.fetch', label: 'DELETE /api/missing', status: 'passed' },
      { kind: 'resource', api: 'request.put', label: 'PUT /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.patch', label: 'PATCH /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.delete', label: 'DELETE /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.head', label: 'HEAD /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.post', label: 'POST /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.get', label: 'GET /api/echo', status: 'passed' },
      { kind: 'resource', api: 'request.get', label: 'GET /api/echo', status: 'passed' },
    ]);
  });

  it('follows redirects by default, returns the 3xx response on redirect manual, and fails on redirect error', async () => {
    const file = `import { test, expect } from 'e2e';

test('redirect modes', async ({ request }) => {
  const followed = await request.get('/api/redirect');
  expect(followed.status).toBe(200);
  expect(followed.redirected).toBe(true);
  expect(followed.url).toBe('${api.url}/api/ok');
  expect(followed.headers.getSetCookie()).toEqual([]);
  expect(await followed.text()).toBe('ok');

  const explicitFollow = await request.get('/api/redirect', { redirect: 'follow' });
  expect(explicitFollow.status).toBe(200);
  expect(explicitFollow.url).toBe('${api.url}/api/ok');

  const manual = await request.get('/api/redirect#section', { redirect: 'manual' });
  expect(manual.status).toBe(302);
  expect(manual.redirected).toBe(false);
  expect(manual.url).toBe('${api.url}/api/redirect');
  expect(manual.headers.get('location')).toBe('/api/ok');
  expect(manual.headers.getSetCookie()).toEqual(['sid=1; Path=/', 'csrf=2; Path=/']);
  expect(await manual.text()).toBe('redirecting');

  const okWithError = await request.get('/api/ok', { redirect: 'error' });
  expect(okWithError.status).toBe(200);
});

test('redirect error on redirect', async ({ request }) => {
  await request.get('/api/redirect', { redirect: 'error' });
});
`;
    const { outcome } = await runFixture({ 'tests/redirect.e2e.ts': file }, { config: onApi() });
    const modes = resultByTitle(outcome, 'redirect modes');
    expect(modes.status, JSON.stringify(modes.attempts[0]?.error)).toBe('passed');
    expect(resultByTitle(outcome, 'redirect error on redirect').attempts[0]!.error).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('GET /api/redirect failed: fetch failed:'),
    });
  });

  it('aborts a call at the action timeout, closes unfinished bodies and gives afterEach its own budget', async () => {
    const file = `import { test, expect } from 'e2e';
import { log } from './log.ts';

test('hangs past the action timeout', async ({ request }) => {
  await request.get('/api/hang?who=action');
});

// Keep both responses reachable so garbage collection cannot close the connection for us.
const unfinished: Response[] = [];
test('leaves an unfinished body and its clone at attempt end', async ({ request }) => {
  const response = await request.get('/api/stall-body?who=body', { timeout: 1_500 });
  unfinished.push(response, response.clone());
});

test('the previous attempt closed the connection before worker exit', async ({ request }) => {
  await expect.poll(async () => (await request.get('/api/closed')).json(), { timeout: 2_000 }).toContain('body');
  expect(unfinished).toHaveLength(2);
});

test('hangs past its own timeout', async ({ request }) => {
  await request.get('/api/hang?who=own', { timeout: 300 });
});

test.describe('cleanup', () => {
  test.afterEach(async ({ request }) => {
    log('afterEach:' + (await request.get('/api/ok')).status);
  });
  test('hangs past the test timeout', { timeout: 400 }, async ({ request }) => {
    await request.get('/api/hang?who=deadline');
  });
});
`;
    const log = hookLog('request-fixture');
    const { outcome } = await runFixture({ 'tests/log.ts': LOG_MODULE, 'tests/hang.e2e.ts': file }, { config: onApi({ actionTimeout: 1_500, workers: 1 }) });
    const action = resultByTitle(outcome, 'hangs past the action timeout').attempts[0]!;
    expect(action.error?.code).toBe('ACTION_FAILED');
    expect(action.error?.message).toContain('GET /api/hang exceeded its timeout of 1500ms');
    expect(resultByTitle(outcome, 'hangs past its own timeout').attempts[0]!.error?.message).toContain('GET /api/hang exceeded its timeout of 300ms');
    expect(resultByTitle(outcome, 'leaves an unfinished body and its clone at attempt end').status).toBe('passed');
    expect(resultByTitle(outcome, 'the previous attempt closed the connection before worker exit').status).toBe('passed');
    const deadline = resultByTitle(outcome, 'hangs past the test timeout').attempts[0]!;
    expect(deadline.error?.code).toBe('TEST_TIMEOUT');
    expect(log.lines()).toEqual(['afterEach:200']);
    // The connection is dropped, not left open past the test.
    await vi.waitFor(() => expect(api.closed.toSorted()).toEqual(['action', 'body', 'deadline', 'own']));
  });

  it('takes an absolute URL on a target with no app URL, and names the missing app URL for a path', async () => {
    const file = `import { test, expect } from 'e2e';

test('absolute', async ({ request }) => {
  expect((await request.get('${api.url}/api/ok?x=1')).status).toBe(200);
});

test('a malformed absolute URL', async ({ request }) => {
  await request.get('http://[invalid');
});

test('relative', async ({ request }) => {
  await request.get('/api/ok?token=query-placeholder-6021');
});

test('another scheme', async ({ request }) => {
  await request.get('file:///etc/hosts');
});

test('a blank page', async ({ request }) => {
  await request.get('about:blank');
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: { targets: [{ name: 'api', engine: stubEngine('api') }] } });
    const absolute = resultByTitle(outcome, 'absolute');
    expect(absolute.status, JSON.stringify(absolute.attempts[0]?.error)).toBe('passed');
    expect(absolute.attempts[0]!.steps.map((step) => step.label)).toEqual([`GET ${api.url}/api/ok`]);
    expect(resultByTitle(outcome, 'relative').attempts[0]!.error).toMatchObject({
      code: 'APP_URL_REQUIRED',
      message: expect.stringContaining('request: a path needs an app URL'),
    });
    expect(JSON.stringify(outcome.report)).not.toContain('query-placeholder-6021');
    expect(resultByTitle(outcome, 'another scheme').attempts[0]!.error?.code).toBe('POLICY_DENIED');
    expect(resultByTitle(outcome, 'a malformed absolute URL').attempts[0]!.error).toMatchObject({ code: 'POLICY_DENIED', message: 'request: malformed URL' });
    expect(resultByTitle(outcome, 'a blank page').attempts[0]!.error).toMatchObject({ code: 'POLICY_DENIED', message: 'request: a URL must be a path or an absolute http(s) URL' });
  });

  it('refuses a malformed call before sending it, and names a network failure', async () => {
    const closed = await freePort();
    // Not a configured secret: nothing redacts it, so only the fixture keeps it out.
    const PLACEHOLDER = 'unregistered-placeholder-5150';
    const file = `import { secrets, test } from 'e2e';

test('a GET with a body', async ({ request }) => {
  await request.get('/api/ok', { json: { a: 1 } });
});

test('json and body', async ({ request }) => {
  await request.post('/api/orders', { json: { a: 1 }, body: 'x' });
});

test('a method with a space', async ({ request }) => {
  await request.fetch('/api/ok', { method: 'GET X' });
});

test('a refused connection', async ({ request }) => {
  await request.get('http://127.0.0.1:${closed}/api/ok');
});

test('a refused connection on localhost', async ({ request }) => {
  await request.get('http://localhost:${closed}/api/ok');
});

test('an option request does not take', async ({ request }) => {
  await request.post('/api/refused-options', { data: { sku: 'A1' }, multipart: { id: '17' }, failOnStatusCode: true } as never);
});

test('a content-length header', async ({ request }) => {
  await request.post('/api/refused-options', { headers: { 'content-length': '1' } });
});

test('a host header', async ({ request }) => {
  await request.get('/api/refused-options', { headers: { Host: 'tenant-a.example.test' } });
});

test('a header fetch sets itself', async ({ request }) => {
  await request.get('/api/refused-options', { headers: { 'Sec-Fetch-Mode': 'navigate' } });
});

test('a header fetch refuses', async ({ request }) => {
  await request.post('/api/refused-options', { body: 'a', headers: { 'Transfer-Encoding': 'chunked' } });
});

test('a connection header fetch would replace', async ({ request }) => {
  await request.get('/api/refused-options', { headers: { connection: 'upgrade' } });
});

test('an expect header', async ({ request }) => {
  await request.post('/api/refused-options', { body: 'a', headers: { Expect: '100-continue' } });
});

test('accept-encoding with range', async ({ request }) => {
  await request.get('/api/refused-options', { headers: { Range: 'bytes=0-9', 'Accept-Encoding': 'gzip, identity;q=0' } });
});

test('an invalid redirect mode', async ({ request }) => {
  await request.get('/api/refused-options', { redirect: 'none' as never });
});

test('a body that is not JSON', async ({ request }) => {
  await (await request.get('/api/ok')).json();
});

test('a symbol as a header value', async ({ request }) => {
  await request.get('/api/refused-options', { headers: { 'x-count': Symbol('count') as never } });
});

test('a refusal is a rejected promise and a failed step', async ({ request }) => {
  const settled = await request.get('/api/ok', { body: 'raw' }).then(() => 'sent', (error: { code?: string }) => error.code);
  if (settled !== 'INVALID_ARGUMENT') throw new Error('settled as ' + settled);
});

test('headers that are not an object', async ({ request }) => {
  await request.get('/api/ok', { headers: 42 as never });
});

test('a header value with a line break', async ({ request }) => {
  await request.get('/api/ok', { headers: { authorization: 'Bearer ${PLACEHOLDER}\\nx: y' } });
});

test('credentials in the URL', async ({ request }) => {
  await request.get('http://user:${PLACEHOLDER}@127.0.0.1:${closed}/api/ok?token=${PLACEHOLDER}');
});

test('TRACE', async ({ request }) => {
  await request.fetch('/api/ok', { method: 'trace' });
});

test('a negative timeout', async ({ request }) => {
  await request.get('/api/ok', { timeout: -1 });
});

test('a timeout no timer holds', async ({ request }) => {
  await request.get('/api/ok', { timeout: 2 ** 31 });
});

test('a control character in a header', async ({ request }) => {
  await request.get('/api/ok', { headers: { 'x-trace': 'a\\u0001b' } });
});

test('a secret in json', async ({ request }) => {
  await request.post('/api/secret-sink', { json: { token: secrets.get('TOKEN') } });
});

test('a bigint in json', async ({ request }) => {
  await request.post('/api/orders', { json: { n: 1n } });
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi({ secrets: { TOKEN: 'request-sink-secret' } }) });
    const errorOf = (title: string) => resultByTitle(outcome, title).attempts[0]!.error;
    expect(errorOf('a GET with a body')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: a GET request takes no body' });
    expect(errorOf('json and body')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: pass json or body, not both' });
    expect(errorOf('a method with a space')?.code).toBe('INVALID_ARGUMENT');
    expect(errorOf('a refused connection')).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining(`GET http://127.0.0.1:${closed}/api/ok failed: fetch failed: connect ECONNREFUSED`),
    });
    // localhost resolves to two addresses, so Node's refusal is an AggregateError with an empty message.
    expect(errorOf('a refused connection on localhost')?.message).toMatch(new RegExp(`^GET http://localhost:${closed}/api/ok failed: fetch failed: .*ECONNREFUSED`));
    expect(errorOf('an option request does not take')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'request.post options has no keys "data", "multipart", "failOnStatusCode"; it takes headers, params, json, body, timeout, redirect, signal, duplex, referrer, referrerPolicy, cache, integrity, keepalive, priority',
    });
    // V8's own message would quote the start of the body ("ok"), which can be part of a secret.
    expect(errorOf('a body that is not JSON')?.message).toBe('the response body of GET /api/ok is not valid JSON');
    expect(errorOf('a symbol as a header value')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "x-count" has an invalid name or value' });
    expect(errorOf('a content-length header')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "content-length" is set by fetch itself; leave it out' });
    expect(errorOf('a host header')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "Host" is set by fetch itself; leave it out' });
    expect(errorOf('a header fetch sets itself')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "Sec-Fetch-Mode" is set by fetch itself; leave it out' });
    expect(errorOf('a header fetch refuses')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "Transfer-Encoding" cannot be sent with fetch; leave it out' });
    expect(errorOf('an expect header')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "Expect" cannot be sent with fetch; leave it out' });
    expect(errorOf('accept-encoding with range')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'request: header "Accept-Encoding" cannot be combined with "range"; fetch appends identity to accept-encoding on range requests',
    });
    expect(errorOf('an invalid redirect mode')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'request: redirect must be "follow", "manual", or "error"',
    });
    expect(errorOf('a connection header fetch would replace')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "connection" must be close or keep-alive; fetch manages the connection' });
    expect(api.paths).not.toContain('/api/refused-options');
    const refusal = resultByTitle(outcome, 'a refusal is a rejected promise and a failed step').attempts[0]!;
    expect(refusal.error, JSON.stringify(refusal.error)).toBeUndefined();
    expect(refusal.steps.map(({ api: name, label, status, error }) => ({ api: name, label, status, code: error?.code }))).toEqual([
      { api: 'request.get', label: 'GET /api/ok', status: 'failed', code: 'INVALID_ARGUMENT' },
    ]);
    expect(errorOf('a negative timeout')?.message).toBe('request.get timeout must be a finite number of milliseconds, 0 or more; got -1');
    // A refused URL leaves the label empty, so nothing it holds is shown.
    expect(resultByTitle(outcome, 'credentials in the URL').attempts[0]!.steps.map((step) => step.label)).toEqual(['']);
    expect(errorOf('headers that are not an object')?.code).toBe('INVALID_ARGUMENT');
    expect(errorOf('a header value with a line break')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "authorization" has an invalid name or value' });
    expect(errorOf('credentials in the URL')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: a URL must not contain credentials; send them in headers' });
    expect(errorOf('TRACE')?.code).toBe('INVALID_ARGUMENT');
    expect(errorOf('a bigint in json')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: json must be JSON-safe, found bigint' });
    expect(errorOf('a timeout no timer holds')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request.get timeout must be at most 2147483647 milliseconds, got 2147483648' });
    expect(errorOf('a control character in a header')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "x-trace" has an invalid name or value' });
    expect(errorOf('a secret in json')).toMatchObject({ code: 'POLICY_DENIED', message: 'request: json must not contain a Secret' });
    expect(api.paths).not.toContain('/api/secret-sink');
    expect(JSON.stringify(outcome.report)).not.toContain(PLACEHOLDER);
  });

  it('sends a form, a multipart form, and bytes as fetch does, each as it was when the call was made', async () => {
    const file = `import { runInNewContext } from 'node:vm';
import { test, expect } from 'e2e';

interface Raw { url: string; rawHeaders: string[]; contentType: string | null; body: string }

test('bodies', async ({ request }) => {
  const sent = async (body: NonNullable<Parameters<typeof request.post>[1]>['body'], headers?: Record<string, string>): Promise<Raw> =>
    (await request.post('/api/raw', { body, ...(headers === undefined ? {} : { headers }) })).json();
  const bytesOf = (raw: Raw) => [...Buffer.from(raw.body, 'base64')];
  const textOf = (raw: Raw) => Buffer.from(raw.body, 'base64').toString('utf8');

  expect((await sent('a,b', { 'Content-Type': 'text/csv' })).contentType).toBe('text/csv');
  const form = await sent(new URLSearchParams({ a: '1 2', b: 'ż' }));
  expect(form.contentType).toBe('application/x-www-form-urlencoded;charset=UTF-8');
  expect(textOf(form)).toBe('a=1+2&b=%C5%BC');
  expect((await sent(new URLSearchParams({ a: '1' }), { 'Content-Type': 'application/x-custom' })).contentType).toBe('application/x-custom');

  const multipart = new FormData();
  multipart.append('title', 'Report');
  multipart.append('file', new Blob([new Uint8Array([0, 255, 10, 13])], { type: 'application/x-report' }), 'report.bin');
  const parts = await sent(multipart);
  expect(parts.contentType).toMatch(/^multipart\\/form-data; boundary=/);
  const parsed = await new Response(Buffer.from(parts.body, 'base64'), { headers: { 'content-type': parts.contentType! } }).formData();
  expect([...parsed.keys()]).toEqual(['title', 'file']);
  expect(parsed.get('title')).toBe('Report');
  const upload = parsed.get('file') as File;
  expect([upload.name, upload.type]).toEqual(['report.bin', 'application/x-report']);
  expect([...new Uint8Array(await upload.arrayBuffer())]).toEqual([0, 255, 10, 13]);

  const typed = await sent(new Uint8Array([0, 255, 128]));
  expect(bytesOf(typed)).toEqual([0, 255, 128]);
  expect(typed.contentType).toBeNull();
  expect(textOf(await sent(Buffer.from('from a buffer')))).toBe('from a buffer');
  expect(bytesOf(await sent(new Uint8Array([9, 1, 2, 9]).subarray(1, 3)))).toEqual([1, 2]);
  expect(bytesOf(await sent(new Uint16Array([0x0201]).buffer))).toEqual([1, 2]);
  expect(bytesOf(await sent(new DataView(new Uint8Array([7, 8, 9]).buffer, 1)))).toEqual([8, 9]);
  expect(bytesOf(await sent(new Uint8Array(0)))).toEqual([]);
  // An ArrayBuffer made in another realm, such as a vm context, is bytes too.
  expect(bytesOf(await sent(runInNewContext('new Uint8Array([3, 4]).buffer') as ArrayBuffer))).toEqual([3, 4]);
  // A tag alone does not make bytes.
  const tagged = await sent({ [Symbol.toStringTag]: 'ArrayBuffer', slice: () => new Uint8Array([1]).buffer } as never).then(() => 'sent', (error: Error) => error.message);
  expect(tagged).toBe('request: body must be a string, URLSearchParams, FormData, Blob, ArrayBuffer, typed array, DataView, ReadableStream, or async iterable');
  const blob = await sent(new Blob(['png'], { type: 'image/png' }));
  expect([textOf(blob), blob.contentType]).toEqual(['png', 'image/png']);
  expect((await sent(new Blob(['x']))).contentType).toBeNull();
  expect((await sent(new Uint8Array([1]), { 'content-type': 'application/octet-stream' })).contentType).toBe('application/octet-stream');

  // The fetch starts a turn after the call: what the test changes meanwhile is not what the call named.
  const bytes = new Uint8Array([1, 2, 3]);
  const pendingBytes = sent(bytes);
  bytes.fill(7);
  expect(bytesOf(await pendingBytes)).toEqual([1, 2, 3]);
  const whole = new Uint8Array([4, 5, 6]);
  const pendingBuffer = sent(whole.buffer);
  whole.fill(7);
  expect(bytesOf(await pendingBuffer)).toEqual([4, 5, 6]);
  const growing = new FormData();
  growing.append('first', '1');
  const pendingForm = sent(growing);
  growing.append('late', '2');
  const sentForm = await pendingForm;
  expect([...(await new Response(Buffer.from(sentForm.body, 'base64'), { headers: { 'content-type': sentForm.contentType! } }).formData()).keys()]).toEqual(['first']);
  const query = new URLSearchParams({ first: '1' });
  const pendingQuery = sent(query);
  query.append('late', '2');
  expect(textOf(await pendingQuery)).toBe('first=1');

  // A 307 sends the body again: a multipart form is not a stream fetch could only send once.
  const again = new FormData();
  again.append('kept', 'yes');
  const redirected = await (await request.post('/api/redirect-post', { body: again })).json();
  expect(redirected.url).toBe('/api/raw');
  // The boundary the content type names is the one the parts are cut with, as Node 22 and 24's fetch on its own does not keep after a redirect.
  const keptAgain = await new Response(Buffer.from(redirected.body, 'base64'), { headers: { 'content-type': redirected.contentType! } }).formData();
  expect(keptAgain.get('kept')).toBe('yes');
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    const bodies = resultByTitle(outcome, 'bodies');
    expect(bodies.status, JSON.stringify(bodies.attempts[0]?.error)).toBe('passed');
  });

  it('sends iterable headers in order and converts each value once like Fetch', async () => {
    const file = `import { test, expect } from 'e2e';

test('header inputs', async ({ request }) => {
  const sent = async (headers: NonNullable<Parameters<typeof request.get>[1]>['headers']) => {
    const { rawHeaders } = await (await request.fetch('/api/raw', { headers })).json();
    return rawHeaders.flatMap((name, i) => i % 2 === 0 && name.toLowerCase() === 'x-n' ? [rawHeaders[i + 1]] : []);
  };
  expect(await sent(new Map([['x-n', 'm']]))).toEqual(['m']);
  expect(await sent({ 'x-n': 1 })).toEqual(['1']);
  expect(await sent({ 'x-n': undefined })).toEqual(['undefined']);
  expect(await sent([['x-n', false], ['X-N', null]])).toEqual(['false, null']);
  let reads = 0;
  const headers = {
    *[Symbol.iterator]() {
      let n = 1;
      const value = { toString() { reads++; return String(n); } };
      yield ['X-N', value];
      n++;
      yield ['x-n', value];
    },
  };
  expect(await sent(headers as never)).toEqual(['1, 2']);
  expect(reads).toBe(2);
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    const result = resultByTitle(outcome, 'header inputs');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
  });

  it('adds params after the query the URL has, sends repeated headers as one, and reports ok and statusText', async () => {
    // Not a configured secret: nothing redacts it, so only the label's own rule keeps it out.
    const PLACEHOLDER = 'params-placeholder-7343';
    const file = `import { test, expect } from 'e2e';

test('params', async ({ request }) => {
  const asked = async (url: string, params: NonNullable<Parameters<typeof request.get>[1]>['params']) => {
    const response = await request.get(url, { params });
    return { sent: (await response.json()).url, url: response.url };
  };
  // The query already in the URL goes out as written: URL.searchParams would send "a=+b&flag=&c=1+2".
  expect((await asked('/api/raw?a=%20b&flag&c=1+2', { z: 'x y', n: 3, on: true, 'k&': '=' })).sent).toBe('/api/raw?a=%20b&flag&c=1+2&z=x+y&n=3&on=true&k%26=%3D');
  expect((await asked('/api/raw', new URLSearchParams([['id', '1'], ['id', '2']]))).sent).toBe('/api/raw?id=1&id=2');
  expect((await asked('/api/raw', {})).sent).toBe('/api/raw');
  // A query string is added as text, as Playwright adds one: no "flag=" and no "+" for "%20"; only what a URL cannot hold is encoded.
  expect((await asked('/api/raw?kept=%20', '?flag&q=a%20b&plus=1+1')).sent).toBe('/api/raw?kept=%20&flag&q=a%20b&plus=1+1');
  expect((await asked('/api/raw', 'page=2')).sent).toBe('/api/raw?page=2');
  expect((await asked('/api/raw', '')).sent).toBe('/api/raw');
  expect((await asked('/api/raw', '?')).sent).toBe('/api/raw');
  expect((await asked('/api/raw?p=1', '?\\t\\r\\n')).sent).toBe('/api/raw?p=1');
  expect((await asked('/api/raw', '\\n')).sent).toBe('/api/raw');
  expect((await asked('/api/raw', ' ')).sent).toBe('/api/raw?%20');
  // One leading "?" is dropped, whether or not the URL has a query, so a name that begins with "?" keeps it.
  expect((await asked('/api/raw', '??field=1')).sent).toBe('/api/raw??field=1');
  expect((await asked('/api/raw?p=0', '??field=1')).sent).toBe('/api/raw?p=0&?field=1');
  expect((await asked('/api/raw?', { a: '' })).sent).toBe('/api/raw?a=');
  // A query that already ends in "&" gets no second one.
  expect((await asked('/api/raw?a=1&', { b: 2 })).sent).toBe('/api/raw?a=1&b=2');
  expect((await asked('/api/raw?a=1&', 'b=2')).sent).toBe('/api/raw?a=1&b=2');
  const fragment = await asked('${api.url}/api/raw#top', { token: '${PLACEHOLDER}' });
  expect(fragment.sent).toBe('/api/raw?token=${PLACEHOLDER}');
  expect(fragment.url).toBe('${api.url}/api/raw?token=${PLACEHOLDER}');
  expect((await (await request.post('/api/raw', { params: { dry: true }, json: { a: 1 } })).json()).url).toBe('/api/raw?dry=true');
});

test('headers', async ({ request }) => {
  const valuesOf = async (headers: NonNullable<Parameters<typeof request.get>[1]>['headers'], name: string) => {
    const { rawHeaders } = await (await request.get('/api/raw', { headers })).json();
    return rawHeaders.flatMap((item, index) => (index % 2 === 0 && item.toLowerCase() === name ? [rawHeaders[index + 1]] : []));
  };
  const entries = [['X-Tag', 'a'], ['x-tag', 'b'], ['cookie', 'a=1'], ['Cookie', 'b=2'], ['authorization', 'Bearer t']] as const;
  // Fetch has one line per name: repeats go out joined, a cookie with the separator a cookie header takes.
  expect(await valuesOf({ 'X-Tag': 'a', 'x-tag': 'b' }, 'x-tag')).toEqual(['a, b']);
  expect(await valuesOf({ accept: 'text/a', Accept: 'text/b', ACCEPT: 'text/c' }, 'accept')).toEqual(['text/a, text/b, text/c']);
  expect(await valuesOf({ cookie: 'a=1', Cookie: 'b=2' }, 'cookie')).toEqual(['a=1; b=2']);
  expect(await valuesOf(entries, 'x-tag')).toEqual(['a, b']);
  expect(await valuesOf(entries, 'cookie')).toEqual(['a=1; b=2']);
  expect(await valuesOf(entries, 'authorization')).toEqual(['Bearer t']);
  const built = new Headers({ accept: 'text/a' });
  built.append('Accept', 'text/b');
  expect(await valuesOf(built, 'accept')).toEqual(['text/a, text/b']);
  expect(await valuesOf([], 'x-tag')).toEqual([]);
  expect(await valuesOf([['connection', 'Close']], 'connection')).toEqual(['close']);
});

test('ok and statusText', async ({ request }) => {
  const created = await request.post('/api/orders', { json: { sku: 'A1' } });
  expect([created.status, created.ok, created.statusText]).toEqual([201, true, 'Created']);
  const missing = await request.get('/api/missing');
  expect([missing.status, missing.ok, missing.statusText]).toEqual([404, false, 'Not Found']);
  const redirect = await request.get('/api/redirect', { redirect: 'manual' });
  expect([redirect.status, redirect.ok, redirect.statusText]).toEqual([302, false, 'Found']);
  expect(created).toBeOK();
  expect(missing).not.toBeOK();
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    for (const title of ['params', 'headers', 'ok and statusText']) {
      const result = resultByTitle(outcome, title);
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    }
    // No label shows a query, the one `params` adds included.
    expect(resultByTitle(outcome, 'params').attempts[0]!.steps.map((step) => step.label)).toEqual([
      ...Array.from({ length: 16 }, () => 'GET /api/raw'), 'POST /api/raw',
    ]);
    expect(JSON.stringify(outcome.report)).not.toContain(PLACEHOLDER);
  });

  it("ends a call at the caller's signal, and lets the timeout and the budget still bound it", async () => {
    // Not a configured secret: the reason is the caller's own, and the failure carries it nowhere.
    const REASON = 'caller-reason-5512';
    const file = `import { test, expect } from 'e2e';
import { log } from './log.ts';

test('a signal aborted before the call', async ({ request }) => {
  const controller = new AbortController();
  controller.abort(new Error('${REASON}'));
  await request.get('/api/never-asked', { signal: controller.signal });
});

test('a signal aborted while encoding a file', async ({ request }) => {
  const controller = new AbortController();
  const file = new File(['x'], 'file.txt');
  let release: () => void;
  file.stream = () => new ReadableStream({
    start(stream) {
      release = () => stream.close();
      controller.abort(new Error('${REASON}'));
    },
  });
  const body = new FormData();
  body.append('file', file);
  try {
    await request.post('/api/never-asked', { body, signal: controller.signal, timeout: 1000 });
  } finally {
    release!();
  }
});

test('a signal aborted while the server holds the response', async ({ request }) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await request.get('/api/hang?who=caller', { signal: controller.signal });
});

test('a signal aborted while the body arrives', async ({ request }) => {
  const controller = new AbortController();
  const response = await request.get('/api/stall-body?who=caller-body', { signal: controller.signal });
  const clone = response.clone();
  const reads = [response.text(), clone.text()];
  controller.abort(new Error('${REASON}'));
  for (const read of reads) await expect(read).rejects.toMatchObject({ name: 'AbortError' });
});

test('an uncaught abort on a cloned body', async ({ request }) => {
  const controller = new AbortController();
  const response = await request.get('/api/stall-body?who=caller-clone', { signal: controller.signal });
  const reading = response.clone().text();
  controller.abort(new Error('${REASON}'));
  await reading;
});

test('a signal that never aborts', async ({ request }) => {
  const controller = new AbortController();
  expect(await (await request.get('/api/ok', { signal: controller.signal })).text()).toBe('ok');
  const settled = await request.get('/api/hang?who=caught', { signal: AbortSignal.timeout(150) }).then(() => 'sent', (error: { code?: string }) => error.code);
  expect(settled).toBe('ACTION_FAILED');
  const reasoned = new AbortController();
  reasoned.abort(new Error('${REASON}'));
  const failure = await request.get('/api/never-asked', { signal: reasoned.signal }).then(() => undefined, (error: Error) => error);
  expect([failure?.message, failure?.cause]).toEqual(['GET /api/never-asked was aborted by its signal', undefined]);
});

test('the timeout with a signal that never aborts', async ({ request }) => {
  await request.get('/api/hang?who=own-with-signal', { timeout: 200, signal: new AbortController().signal });
});

test.describe('cleanup', () => {
  test.afterEach(async ({ request }) => {
    // The hook's own budget bounds these, with a signal as without one.
    const controller = new AbortController();
    log('afterEach:' + (await request.get('/api/ok', { signal: controller.signal })).status);
    setTimeout(() => controller.abort(), 100);
    log('afterEach:' + (await request.get('/api/hang?who=cleanup-signal', { signal: controller.signal }).then(() => 'sent', (error: { code?: string }) => error.code)));
  });
  test('the test timeout with a signal that never aborts', { timeout: 400 }, async ({ request }) => {
    await request.get('/api/hang?who=deadline-with-signal', { signal: new AbortController().signal });
  });
});

test.describe('cleanup deadline', () => {
  test.afterEach(async ({ request }) => {
    // Neither the call's timeout nor its signal ends this one: the hook's own budget has to.
    await request.get('/api/hang?who=cleanup-deadline', { timeout: 0, signal: new AbortController().signal });
    log('afterEach:past the hang');
  });
  test('a hook that hangs with a signal that never aborts', async () => {});
});

test('the timeout and a signal that abort together', async ({ request }) => {
  // Whichever fires first names the failure; neither leaves the call hanging or rejects with the signal's own error.
  const outcomes = new Set<string>();
  for (let round = 0; round < 20; round++) {
    const settled = await request.get('/api/hang?who=tie', { timeout: 100, signal: AbortSignal.timeout(100) }).then(() => 'sent', (error: { code?: string; message?: string }) => error.code + ': ' + error.message);
    outcomes.add(settled);
  }
  const named = ['ACTION_FAILED: GET /api/hang exceeded its timeout of 100ms', 'ACTION_FAILED: GET /api/hang was aborted by its signal'];
  for (const outcome of outcomes) expect(named).toContain(outcome);
});

test('a signal that is not one', async ({ request }) => {
  await request.get('/api/never-asked', { signal: { aborted: false } as never });
});
`;
    const log = hookLog('request-signal');
    const { outcome } = await runFixture({ 'tests/log.ts': LOG_MODULE, 'tests/signal.e2e.ts': file }, { config: onApi({ actionTimeout: 5_000, cleanupTimeout: 1_500 }) });
    const errorOf = (title: string) => resultByTitle(outcome, title).attempts[0]!.error;
    expect(errorOf('a signal aborted before the call')).toMatchObject({ code: 'ACTION_FAILED', message: 'GET /api/never-asked was aborted by its signal' });
    expect(errorOf('a signal aborted while encoding a file')).toMatchObject({ code: 'ACTION_FAILED', message: 'POST /api/never-asked was aborted by its signal' });
    expect(errorOf('a signal aborted while the server holds the response')).toMatchObject({ code: 'ACTION_FAILED', message: 'GET /api/hang was aborted by its signal' });
    expect(resultByTitle(outcome, 'a signal aborted while the body arrives').status).toBe('passed');
    expect(errorOf('an uncaught abort on a cloned body')?.message).toContain('aborted');
    const unaborted = resultByTitle(outcome, 'a signal that never aborts');
    expect(unaborted.status, JSON.stringify(unaborted.attempts[0]?.error)).toBe('passed');
    expect(unaborted.attempts[0]!.steps.map(({ label, status, error }) => ({ label, status, code: error?.code }))).toEqual([
      { label: 'GET /api/ok', status: 'passed', code: undefined },
      { label: 'GET /api/hang', status: 'failed', code: 'ACTION_FAILED' },
      { label: 'GET /api/never-asked', status: 'failed', code: 'ACTION_FAILED' },
    ]);
    expect(errorOf('the timeout with a signal that never aborts')?.message).toContain('GET /api/hang exceeded its timeout of 200ms');
    expect(errorOf('the test timeout with a signal that never aborts')?.code).toBe('TEST_TIMEOUT');
    expect(log.lines()).toEqual(['afterEach:200', 'afterEach:ACTION_FAILED']);
    // The hook's deadline is what the user reads, not a failure of the call.
    const hung = resultByTitle(outcome, 'a hook that hangs with a signal that never aborts').attempts[0]!;
    expect(hung.steps.map(({ label, status, error }) => ({ label, status, code: error?.code }))).toEqual([{ label: 'GET /api/hang', status: 'cancelled', code: 'CANCELLED' }]);
    expect(JSON.stringify(hung)).toContain('afterEach hook timed out');
    expect(errorOf('a signal that is not one')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: signal must be an AbortSignal' });
    const tie = resultByTitle(outcome, 'the timeout and a signal that abort together');
    expect(tie.status, JSON.stringify(tie.attempts[0]?.error)).toBe('passed');
    expect(tie.attempts[0]!.steps.filter((step) => step.status === 'failed' && step.error?.code === 'ACTION_FAILED')).toHaveLength(20);
    // A signal aborted before the call sends nothing; one aborted later drops the connection, as the timeout and the budget do.
    expect(api.paths).not.toContain('/api/never-asked');
    await vi.waitFor(() => expect(api.closed.toSorted()).toEqual(expect.arrayContaining(['caller', 'caller-body', 'caller-clone', 'caught', 'cleanup-deadline', 'cleanup-signal', 'deadline-with-signal', 'own-with-signal'])));
    expect(JSON.stringify(outcome.report)).not.toContain(REASON);
  });

  it('refuses a body, params, or headers fetch would not send as the call names them', async () => {
    // Not a configured secret: nothing redacts it, so only the fixture keeps it out.
    const PLACEHOLDER = 'unregistered-placeholder-8088';
    const file = `import { secrets, test } from 'e2e';

test('a header entry that is not a pair', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [['x-trace', 'a', '${PLACEHOLDER}']] as never });
});

test('a header iterator that throws', async ({ request }) => {
  const headers = { *[Symbol.iterator]() { yield ['x-n', 1] as const; throw new Error('${PLACEHOLDER}'); } };
  await request.get('/api/refused-shapes', { headers });
});

test('a hole in the header entries', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [, ['x-trace', 'a']] as never });
});

test('a header value whose conversion throws', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: new Map([['x-count', { toString() { throw new Error('${PLACEHOLDER}'); } }]]) });
});

test('a header fetch sets itself, as an entry', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [['Host', 'tenant-a.example.test']] });
});

test('a header fetch refuses, in a Headers', async ({ request }) => {
  await request.post('/api/refused-shapes', { body: 'a', headers: new Headers({ 'transfer-encoding': 'chunked' }) });
});

test('an invalid value under a second casing', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: { 'X-Trace': 'a', 'x-trace': '${PLACEHOLDER}\\nx: y' } });
});

test('a connection header repeated in an object', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: { Connection: 'close', connection: 'keep-alive' } });
});

test('a connection header repeated into a list', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [['Connection', 'close'], ['connection', 'keep-alive']] });
});

test('accept-encoding with range, as entries', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [['Range', 'bytes=0-9'], ['Accept-Encoding', 'gzip']] });
});

test('a header value with a line break, as an entry', async ({ request }) => {
  await request.get('/api/refused-shapes', { headers: [['authorization', 'Bearer ${PLACEHOLDER}\\nx: y']] });
});

test('a content type with a multipart form', async ({ request }) => {
  await request.post('/api/refused-shapes', { body: new FormData(), headers: { 'Content-Type': 'multipart/form-data' } });
});

test('a body that is an object', async ({ request }) => {
  await request.post('/api/refused-shapes', { body: { sku: '${PLACEHOLDER}' } as never });
});

test('a stream without duplex', async ({ request }) => {
  await request.post('/api/refused-shapes', { body: new Blob(['x']).stream() });
});

test('a detached buffer', async ({ request }) => {
  const buffer = new ArrayBuffer(4);
  structuredClone(buffer, { transfer: [buffer] });
  await request.post('/api/refused-shapes', { body: buffer });
});

test('a GET with a multipart form', async ({ request }) => {
  await request.get('/api/refused-shapes', { body: new FormData() });
});

test('json and a multipart form', async ({ request }) => {
  await request.post('/api/refused-shapes', { json: { a: 1 }, body: new FormData() });
});

test('params that are not an object', async ({ request }) => {
  await request.get('/api/refused-shapes', { params: 7343 as never });
});

test('params as entries', async ({ request }) => {
  await request.get('/api/refused-shapes', { params: [['id', '1']] as never });
});

test('a param that is null', async ({ request }) => {
  await request.get('/api/refused-shapes', { params: { page: null } as never });
});

test('a param that is not finite', async ({ request }) => {
  await request.get('/api/refused-shapes', { params: { page: Number.NaN } });
});

test('a secret in params', async ({ request }) => {
  await request.get('/api/secret-sink', { params: { token: secrets.get('TOKEN') } as never });
});

test('a secret as params', async ({ request }) => {
  await request.get('/api/secret-sink', { params: secrets.get('TOKEN') as never });
});

test('a secret as headers', async ({ request }) => {
  await request.get('/api/secret-sink', { headers: secrets.get('TOKEN') as never });
});

test('a secret in a header', async ({ request }) => {
  await request.get('/api/secret-sink', { headers: { authorization: secrets.get('TOKEN') } as never });
});

test('a secret in a header entry', async ({ request }) => {
  await request.get('/api/secret-sink', { headers: new Map([['authorization', secrets.get('TOKEN')]]) as never });
});

test('a secret as the body', async ({ request }) => {
  await request.post('/api/secret-sink', { body: secrets.get('TOKEN') as never });
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi({ secrets: { TOKEN: 'request-sink-secret' } }) });
    const errorOf = (title: string) => resultByTitle(outcome, title).attempts[0]!.error;
    const shape = 'request: headers must be a plain object, a Headers, or an iterable of [name, value] entries';
    expect(errorOf('a header entry that is not a pair')).toMatchObject({ code: 'INVALID_ARGUMENT', message: shape });
    expect(errorOf('a header iterator that throws')).toMatchObject({ code: 'INVALID_ARGUMENT', message: shape });
    expect(errorOf('a hole in the header entries')).toMatchObject({ code: 'INVALID_ARGUMENT', message: shape });
    expect(errorOf('a header value whose conversion throws')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "x-count" has an invalid name or value' });
    expect(errorOf('a header fetch sets itself, as an entry')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "Host" is set by fetch itself; leave it out' });
    expect(errorOf('a header fetch refuses, in a Headers')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "transfer-encoding" cannot be sent with fetch; leave it out' });
    expect(errorOf('an invalid value under a second casing')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "x-trace" has an invalid name or value' });
    for (const title of ['a connection header repeated in an object', 'a connection header repeated into a list']) {
      expect(errorOf(title)).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "connection" must be close or keep-alive; fetch manages the connection' });
    }
    expect(errorOf('accept-encoding with range, as entries')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'request: header "Accept-Encoding" cannot be combined with "range"; fetch appends identity to accept-encoding on range requests',
    });
    expect(errorOf('a header value with a line break, as an entry')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "authorization" has an invalid name or value' });
    expect(errorOf('a content type with a multipart form')).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'request: header "content-type" cannot be set with a FormData body; fetch writes it with the multipart boundary',
    });
    const body = 'request: body must be a string, URLSearchParams, FormData, Blob, ArrayBuffer, typed array, DataView, ReadableStream, or async iterable';
    expect(errorOf('a body that is an object')).toMatchObject({ code: 'INVALID_ARGUMENT', message: body });
    expect(errorOf('a stream without duplex')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: a streamed body requires duplex: "half"' });
    expect(errorOf('a detached buffer')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: body bytes cannot be read; their buffer was detached' });
    expect(errorOf('a GET with a multipart form')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: a GET request takes no body' });
    expect(errorOf('json and a multipart form')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: pass json or body, not both' });
    const params = 'request: params must be an object of names to string, number, or boolean values, a URLSearchParams, or a query string';
    expect(errorOf('params that are not an object')).toMatchObject({ code: 'INVALID_ARGUMENT', message: params });
    expect(errorOf('params as entries')).toMatchObject({ code: 'INVALID_ARGUMENT', message: params });
    const param = 'request: param "page" must be a string, a finite number, or a boolean';
    expect(errorOf('a param that is null')).toMatchObject({ code: 'INVALID_ARGUMENT', message: param });
    expect(errorOf('a param that is not finite')).toMatchObject({ code: 'INVALID_ARGUMENT', message: param });
    expect(errorOf('a secret in params')).toMatchObject({ code: 'POLICY_DENIED', message: 'request: params must not contain a Secret' });
    // A handle is a plain object with a name and a purpose: unrefused, those went out as params and as headers.
    expect(errorOf('a secret as params')).toMatchObject({ code: 'POLICY_DENIED', message: 'request: params must not be a Secret' });
    expect(errorOf('a secret as headers')).toMatchObject({ code: 'POLICY_DENIED', message: 'request: headers must not be a Secret' });
    expect(errorOf('a secret in a header')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "authorization" must not be a Secret' });
    expect(errorOf('a secret in a header entry')).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'request: header "authorization" must not be a Secret' });
    expect(errorOf('a secret as the body')).toMatchObject({ code: 'POLICY_DENIED', message: 'request: body must not be a Secret' });
    expect(api.paths).not.toContain('/api/refused-shapes');
    expect(api.paths).not.toContain('/api/secret-sink');
    expect(JSON.stringify(outcome.report)).not.toContain(PLACEHOLDER);
    expect(JSON.stringify(outcome.report)).not.toContain('request-sink-secret');
  });

  it('is a test fixture, which a beforeAll hook cannot name', async () => {
    const file = `import { test } from 'e2e';

test.beforeAll(async ({ request }) => {
  await request.get('/api/ok');
});

test('runs', async () => {});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    expect(outcome.report.run.errors).toEqual([expect.objectContaining({ code: 'COLLECTION_ERROR', message: expect.stringContaining('beforeAll hook names "request", a test fixture on target "fake"') })]);
  });

  it('keeps a configured secret out of the step label and the failure', async () => {
    const secret = 'tok-secret-4711';
    const file = `import { test, expect } from 'e2e';

test('leaks nothing', async ({ request }) => {
  expect((await request.get('/api/missing/${secret}')).status).toBe(200);
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi({ secrets: { TOKEN: secret } }) });
    const attempt = resultByTitle(outcome, 'leaks nothing').attempts[0]!;
    expect(attempt.error?.code).toBe('ASSERTION_FAILED');
    expect(attempt.steps.map((step) => step.label)).toEqual(['GET /api/missing/<secret:TOKEN>']);
    expect(JSON.stringify(outcome.report)).not.toContain(secret);
  });

  it('waits past the action timeout with timeout 0', async () => {
    const file = `import { test, expect } from 'e2e';

test('no own timeout', async ({ request }) => {
  expect(await (await request.get('/api/slow', { timeout: 0 })).text()).toBe('slow');
});

test('the action timeout', async ({ request }) => {
  await request.get('/api/slow');
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi({ actionTimeout: 300 }) });
    const unbounded = resultByTitle(outcome, 'no own timeout');
    expect(unbounded.status, JSON.stringify(unbounded.attempts[0]?.error)).toBe('passed');
    expect(resultByTitle(outcome, 'the action timeout').attempts[0]!.error?.message).toContain('GET /api/slow exceeded its timeout of 300ms');
  });

  it('runs a worker-scoped project fixture named request in place of the built-in', async () => {
    const support = `import { test as base } from 'e2e';
export const test = base.extend<{}, { request: { hello(): string } }>({
  request: [async ({}, use) => { await use({ hello: () => 'mine' }); }, { scope: 'worker' }],
});
`;
    const file = `import { test } from './support.ts';
test('uses it', async ({ request }) => { if (request.hello() !== 'mine') throw new Error('got the built-in'); });
`;
    const { outcome } = await runFixture({ 'tests/support.ts': support, 'tests/api.e2e.ts': file }, { config: onApi() });
    expect(outcome.report.run.errors).toEqual([]);
    expect(resultByTitle(outcome, 'uses it').status).toBe('passed');
  });

  it('cuts a step label to what the report admits, and sends the whole URL', async () => {
    const file = `import { test, expect } from 'e2e';

test('a long path', async ({ request }) => {
  const response = await request.get('/files/' + 'x'.repeat(9000));
  expect(response.status).toBe(404);
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi() });
    // The recorder keeps the whole label; report.json cuts it to what its schema admits.
    expect(resultByTitle(outcome, 'a long path').attempts[0]!.steps[0]!.label).toHaveLength('GET /files/'.length + 9000);
    const [reported] = reportedRequestSteps(outcome.report);
    expect(reported!.label).toHaveLength(8192);
    expect(reported!.label.endsWith('…')).toBe(true);
    assertValidReport(outcome.report);
    expect(api.paths).toContain('/files/' + 'x'.repeat(9000));
  });

  it('redacts a secret before it cuts a long label, so no part of it is shown', async () => {
    const secret = 'zq-straddle-secret-7731';
    // "GET /files/" is 11 characters, so the secret starts at 8181 and runs past the cut at 8191.
    const file = `import { test } from 'e2e';

test('a secret across the cut', async ({ request }) => {
  await request.get('/files/' + 'x'.repeat(8170) + '${secret}');
});
`;
    const { outcome } = await runFixture({ 'tests/api.e2e.ts': file }, { config: onApi({ secrets: { TOKEN: secret } }) });
    const [step] = resultByTitle(outcome, 'a secret across the cut').attempts[0]!.steps;
    expect(step!.label.endsWith('<secret:TOKEN>')).toBe(true);
    const [reported] = reportedRequestSteps(outcome.report);
    expect(reported!.label).toHaveLength(8192);
    expect(reported!.label).not.toContain(secret.slice(0, 10));
    expect(JSON.stringify(outcome.report)).not.toContain(secret.slice(0, 10));
  });
});
