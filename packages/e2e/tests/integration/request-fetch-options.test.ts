/** What the server actually receives through the built request fixture. */

import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { useServers } from '../helpers/recording-server.ts';
import { runRequest } from '../helpers/run-request.ts';

const serve = useServers(afterEach);

it('uppercases only the six methods Fetch normalizes, on the wire and in step labels', async () => {
  // Node's HTTP parser rejects lowercase patch before a request handler sees it.
  const methods: string[] = [];
  const server = createServer((socket) => {
    let head = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      head += chunk;
      if (!head.includes('\r\n\r\n')) return;
      methods.push(head.slice(0, head.indexOf(' ')));
      socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/items`;
    const report = await runRequest(`
  for (const method of ['deLEte', 'get', 'Head', 'options', 'post', 'put', 'patch', 'pAtCh', 'Purge']) {
    const response = await request.fetch('${url}', { method });
    assert.equal(response.status, 200);
  }
  await request.patch('${url}');`);
    expect(methods).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'patch', 'pAtCh', 'Purge', 'PATCH']);
    expect(JSON.stringify(report)).toContain(`pAtCh ${url}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('streams split UTF-8 bytes and async iterable chunks without setting a content type', async () => {
  const server = await serve((_request, response) => { response.end('ok'); });
  await runRequest(`
  const bytes = new TextEncoder().encode('a✓b');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 2));
      controller.enqueue(bytes.slice(2));
      controller.close();
    },
  });
  async function* parts() { yield 'a'; yield bytes.slice(1); }
  await request.put('${server.url}', { body: stream, duplex: 'half' });
  await request.post('${server.url}', { body: parts(), duplex: 'half' });
  const { Readable } = await import('node:stream');
  const nodeStream = Readable.from([bytes.slice(0, 2), bytes.slice(2)]);
  await request.put('${server.url}', { body: nodeStream, duplex: 'half' });
  await assert.rejects(request.put('${server.url}', { body: nodeStream, duplex: 'half' }), { code: 'INVALID_ARGUMENT' });`);
  expect(server.requests.map(({ method, body, headers }) => [method, body, headers['content-type']]))
    .toEqual([['PUT', 'a✓b', undefined], ['POST', 'a✓b', undefined], ['PUT', 'a✓b', undefined]]);
});

it('passes referrer, cache, integrity, keepalive, and priority to Fetch', async () => {
  const server = await serve((_request, response) => { response.end('verified'); });
  const digest = (text: string): string => 'sha256-' + createHash('sha256').update(text).digest('base64');
  await runRequest(`
  const referrer = 'https://example.org/account?item=7';
  const response = await request.get('${server.url}', {
    referrer, cache: 'no-store', keepalive: true, priority: 'high', integrity: '${digest('verified')}',
  });
  assert.equal(await response.text(), 'verified');
  await request.get('${server.url}', { referrer, referrerPolicy: 'unsafe-url', cache: 'no-cache' });
  await assert.rejects(request.get('${server.url}', { integrity: '${digest('different')}' }), { code: 'ACTION_FAILED' });`);
  expect(server.requests).toHaveLength(3);
  expect(server.requests[0]?.headers).toMatchObject({
    referer: 'https://example.org/', 'cache-control': 'no-cache', pragma: 'no-cache',
  });
  expect(server.requests[1]?.headers).toMatchObject({
    referer: 'https://example.org/account?item=7', 'cache-control': 'max-age=0',
  });
});

it('refuses invalid options and unavailable streams before sending anything', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  const body = new ReadableStream();
  for (const options of [
    { body }, { body, duplex: 'half', keepalive: true }, { duplex: 'full' },
    { referrer: 'bad-referrer-value' }, { referrerPolicy: 'bogus' }, { cache: 'only-if-cached' },
    { body: { [Symbol.asyncIterator]: true }, duplex: 'half' },
    { body: { get [Symbol.asyncIterator]() { throw new Error('private-iterator'); } }, duplex: 'half' },
    { priority: 'urgent' }, { mode: 'cors' }, { credentials: 'include' },
  ]) {
    await assert.rejects(request.post('${server.url}', options), { code: 'INVALID_ARGUMENT' });
  }
  const reader = body.getReader();
  await assert.rejects(request.post('${server.url}', { body, duplex: 'half' }), { code: 'INVALID_ARGUMENT' });
  await reader.cancel();
  reader.releaseLock();
  await assert.rejects(request.post('${server.url}', { body, duplex: 'half' }), { code: 'INVALID_ARGUMENT' });`);
  expect(server.requests).toEqual([]);
  expect(JSON.stringify(report)).not.toMatch(/bad-referrer-value|private-iterator/);
});

it('keeps upload errors available to the caller and out of the report', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  const reason = new Error('private-' + 'upload-diagnostic');
  async function* upload() { throw reason; }
  async function* invalid() { yield Number('98765' + '49120'); }
  await assert.rejects(request.post('${server.url}', { body: upload(), duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.cause === reason);
  await assert.rejects(request.post('${server.url}', { body: invalid(), duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.cause instanceof TypeError);`);
  const recorded = JSON.stringify(report);
  expect(recorded).toContain('failed during a streamed upload');
  expect(recorded).not.toMatch(/private-upload-diagnostic|9876549120/);
});

it('catches a file open error even before Fetch starts reading the upload', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  const { createReadStream } = await import('node:fs');
  const body = createReadStream('private-' + 'missing-upload.csv');
  await assert.rejects(request.put('${server.url}', { body, duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.cause?.code === 'ENOENT');`);
  const recorded = JSON.stringify(report);
  expect(recorded).toContain('failed during a streamed upload');
  expect(recorded).not.toContain('private-missing-upload.csv');
});

it('keeps the connection error when a streamed upload cannot reach the server', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const report = await runRequest(`
  const { createReadStream } = await import('node:fs');
  const body = createReadStream(new URL(import.meta.url));
  await assert.rejects(request.put('${url}', { body, duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.cause?.cause?.code === 'ECONNREFUSED');`);
  expect(JSON.stringify(report)).toContain('ECONNREFUSED');
});

it('keeps a late upload failure out of the report after response headers arrive', async () => {
  // Answer before the upload finishes so the failure reaches the response reader.
  const server = createHttpServer((request, response) => {
    request.once('data', () => response.write('partial'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
    const report = await runRequest(`
  const resume = Promise.withResolvers<void>();
  async function* upload() {
    yield 'first';
    await resume.promise;
    throw new Error('private-' + 'late-upload-diagnostic');
  }
  const response = await request.post('${url}', { body: upload(), duplex: 'half' });
  assert.equal(response.status, 200);
  await assert.rejects(test.step('read the partial response', async () => {
    const read = response.text();
    resume.resolve();
    return read;
  }));`);
    const recorded = JSON.stringify(report);
    expect(recorded).toContain('read the partial response');
    expect(recorded).not.toContain('private-late-upload-diagnostic');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
