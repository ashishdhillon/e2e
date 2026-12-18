import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ensureLabel, graphql, issueLabels, markerComment, pullRequestFiles, removeLabel, rest, setMarkerComment, type Comment } from './client.ts';

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status?: number; json?: unknown };

/** Answers every fetch with `respond` and collects the calls in order. */
function stubFetch(respond: (call: Call) => Reply): Call[] {
  const calls: Call[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    const reply = respond(call);
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => reply.json,
      text: async () => JSON.stringify(reply.json ?? {}),
    } as Response;
  });
  return calls;
}

const BOT = 'github-actions[bot]';
const MARKER = '<!-- test-marker -->';
const comment = (id: number, login: string, body: string): Comment => ({ id, body, created_at: '2026-10-01T00:00:00Z', user: { login } });
const filler = (from: number): Comment[] => Array.from({ length: 100 }, (_, index) => comment(from + index, 'someone', 'filler'));
const requests = (calls: Call[]): string[][] => calls.map(({ method, url }) => [method, `${url.pathname}${url.search}`]);

describe('GitHub client', () => {
  const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN, GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY };

  beforeEach(() => {
    process.env.GITHUB_TOKEN = 'test-token';
    delete process.env.GH_TOKEN;
    process.env.GITHUB_REPOSITORY = 'e2e-inc/e2e';
  });

  afterEach(() => {
    mock.restoreAll();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('rest sends an authenticated request under the repository and returns the JSON', async () => {
    const calls = stubFetch(() => ({ json: { ok: 1 } }));
    assert.deepEqual(await rest('/issues/9/comments', { method: 'POST', body: { body: 'hi' } }), { ok: 1 });
    const [call] = calls;
    assert.ok(call !== undefined);
    assert.equal(call.url.origin, 'https://api.github.com');
    assert.equal(call.url.pathname, '/repos/e2e-inc/e2e/issues/9/comments');
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { body: 'hi' });
    assert.deepEqual(call.headers, {
      authorization: 'Bearer test-token',
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
    });
  });

  it('rest falls back to GH_TOKEN, sends no content type without a body, and returns nothing on 204', async () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = 'gh-token';
    const calls = stubFetch(() => ({ status: 204 }));
    assert.equal(await rest('/issues/comments/5', { method: 'DELETE' }), undefined);
    assert.equal(calls[0]?.headers.authorization, 'Bearer gh-token');
    assert.equal(calls[0]?.headers['content-type'], undefined);
  });

  it('rest throws with the method, path, and status on a non-2xx response', async () => {
    stubFetch(() => ({ status: 422, json: { message: 'exists' } }));
    await assert.rejects(rest('/labels', { method: 'POST', body: {} }), /^Error: POST \/repos\/e2e-inc\/e2e\/labels: 422 \{"message":"exists"\}$/);
  });

  it('graphql binds owner and name, and unwraps data', async () => {
    const calls = stubFetch(() => ({ json: { data: { viewer: 'x' } } }));
    assert.deepEqual(await graphql('query {}', { number: 7 }), { viewer: 'x' });
    assert.equal(calls[0]?.url.pathname, '/graphql');
    assert.deepEqual(calls[0]?.body, { query: 'query {}', variables: { owner: 'e2e-inc', name: 'e2e', number: 7 } });
  });

  it('graphql joins the messages of a GraphQL error and refuses a response without data', async () => {
    stubFetch(() => ({ json: { errors: [{ message: 'bad' }, { message: 'worse' }] } }));
    await assert.rejects(graphql('query {}'), /bad; worse/);
    stubFetch(() => ({ json: {} }));
    await assert.rejects(graphql('query {}'), /without data/);
  });

  it('removeLabel tolerates a missing label and rethrows any other error', async () => {
    const calls = stubFetch(() => ({ status: 404, json: { message: 'Not Found' } }));
    await removeLabel(9, 'Ready for Human Review');
    assert.deepEqual(requests(calls), [['DELETE', '/repos/e2e-inc/e2e/issues/9/labels/Ready%20for%20Human%20Review']]);
    stubFetch(() => ({ status: 500, json: { message: 'boom' } }));
    await assert.rejects(removeLabel(9, 'x'), /500/);
  });

  it('ensureLabel creates a missing label, patches an existing one, and rethrows other errors', async () => {
    const spec = { name: 'area:web', color: '1d76db', description: 'Web engine' };
    const created = stubFetch(() => ({ status: 201, json: spec }));
    await ensureLabel(spec);
    assert.deepEqual(requests(created), [['POST', '/repos/e2e-inc/e2e/labels']]);

    const updated = stubFetch((call) => (call.method === 'POST' ? { status: 422, json: { message: 'exists' } } : { status: 200, json: spec }));
    await ensureLabel(spec);
    assert.deepEqual(requests(updated), [
      ['POST', '/repos/e2e-inc/e2e/labels'],
      ['PATCH', '/repos/e2e-inc/e2e/labels/area%3Aweb'],
    ]);

    stubFetch(() => ({ status: 500, json: { message: 'boom' } }));
    await assert.rejects(ensureLabel(spec), /500/);
  });

  it('issueLabels and pullRequestFiles paginate until a short page', async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({ name: `l${index}`, filename: `f${index}.ts`, additions: 1, deletions: 0 }));
    const labelsCalls = stubFetch((call) => ({ json: call.url.searchParams.get('page') === '1' ? full : [{ name: 'last' }] }));
    const labels = await issueLabels(9);
    assert.equal(labels.length, 101);
    assert.equal(labels[100], 'last');
    assert.equal(labelsCalls.length, 2);

    const filesCalls = stubFetch((call) => ({ json: call.url.searchParams.get('page') === '1' ? full : [{ filename: 'last.ts', additions: 2, deletions: 1 }] }));
    const files = await pullRequestFiles(9);
    assert.equal(files.length, 101);
    assert.equal(files[100]?.filename, 'last.ts');
    assert.equal(filesCalls.length, 2);
  });

  it('markerComment pages past full pages without a match and ignores markers from others', async () => {
    const calls = stubFetch((call) => ({
      json: call.url.searchParams.get('page') === '1' ? filler(0) : [comment(201, 'someone', MARKER), comment(202, BOT, `text\n${MARKER}`)],
    }));
    assert.equal((await markerComment(9, MARKER))?.id, 202);
    assert.deepEqual(requests(calls), [
      ['GET', '/repos/e2e-inc/e2e/issues/9/comments?per_page=100&page=1'],
      ['GET', '/repos/e2e-inc/e2e/issues/9/comments?per_page=100&page=2'],
    ]);
  });

  it('markerComment stops at the first page with a match and returns the earliest one', async () => {
    const page = filler(0);
    page[10] = comment(10, BOT, MARKER);
    page[20] = comment(20, BOT, MARKER);
    const calls = stubFetch(() => ({ json: page }));
    assert.equal((await markerComment(9, MARKER))?.id, 10);
    assert.equal(calls.length, 1);
  });

  it('markerComment returns nothing after the last short page', async () => {
    const calls = stubFetch(() => ({ json: [comment(1, 'someone', MARKER)] }));
    assert.equal(await markerComment(9, MARKER), undefined);
    assert.equal(calls.length, 1);
  });

  it('setMarkerComment posts, rewrites, keeps, and deletes the one marker comment', async () => {
    const reply = (existing: Comment[]) => (call: Call) => (call.method === 'GET' ? { json: existing } : { json: {} });
    const posted = stubFetch(reply([comment(1, 'someone', MARKER)]));
    await setMarkerComment(9, MARKER, `new ${MARKER}`);
    assert.deepEqual(requests(posted).at(-1), ['POST', '/repos/e2e-inc/e2e/issues/9/comments']);
    assert.deepEqual(posted.at(-1)?.body, { body: `new ${MARKER}` });

    const patched = stubFetch(reply([comment(5, BOT, `old ${MARKER}`)]));
    await setMarkerComment(9, MARKER, `new ${MARKER}`);
    assert.deepEqual(requests(patched).at(-1), ['PATCH', '/repos/e2e-inc/e2e/issues/comments/5']);

    const kept = stubFetch(reply([comment(5, BOT, `same ${MARKER}`)]));
    await setMarkerComment(9, MARKER, `same ${MARKER}`);
    assert.equal(kept.length, 1);

    const deleted = stubFetch(reply([comment(5, BOT, `old ${MARKER}`)]));
    await setMarkerComment(9, MARKER, undefined);
    assert.deepEqual(requests(deleted).at(-1), ['DELETE', '/repos/e2e-inc/e2e/issues/comments/5']);

    const none = stubFetch(reply([]));
    await setMarkerComment(9, MARKER, undefined);
    assert.equal(none.length, 1);
  });
});
