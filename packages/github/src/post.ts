/**
 * Pull request writes against the GitHub REST API:
 * - Comments: one comment per pull request, kept current by finding the
 *   token's own comment whose first line is its marker and editing it, or
 *   creating one when none exists.
 * - Pull request artifacts: one `embedded_html` artifact per pull request
 *   under a stable name, created or versioned in place with a single `PUT`.
 *
 * Every request carries the reporter's abort signal. Anything GitHub answers
 * outside the protocol is an error naming itself; the runner prints one line.
 */

import { isRecord } from './json.ts';

interface RequestParams {
  readonly fetch: typeof fetch;
  readonly signal: AbortSignal;
  /** `https://api.github.com`, or an Enterprise Server API root. */
  readonly apiUrl: string;
  readonly token: string;
}

export interface PostParams extends RequestParams {
  /** `owner/repo`. */
  readonly repository: string;
  readonly pullRequest: number;
  /** The hidden HTML comment that identifies the reporter's own comment. */
  readonly marker: string;
  readonly body: string;
}

export interface ArtifactParams extends RequestParams {
  /** `https://github.com`, or an Enterprise Server host, for building the artifact page URL. */
  readonly serverUrl: string;
  /** `owner/repo`. */
  readonly repository: string;
  readonly pullRequest: number;
  /** GitHub artifact type: `'embedded_html'` for HTML, `'generic'` for Markdown. */
  readonly type: 'embedded_html' | 'generic';
  /** The artifact's name on the pull request's Artifacts tab. */
  readonly name: string;
  /** Artifact body: raw HTML for `embedded_html`, or Markdown for `generic`. */
  readonly body: string;
  /** Full 40- or 64-character hex commit SHA to associate the artifact version with, when known. */
  readonly commitOid?: string;
}

const PER_PAGE = 100;
/**
 * The list is followed until a short page says it is exhausted. The cap is a
 * guard against a server that never sends one, not a limit any pull request
 * reaches: ten thousand comments.
 */
const MAX_PAGES = 100;
const USER_AGENT = '@e2e-dev/github';
/** What GitHub answers `GET /user` with for an installation token: `GITHUB_TOKEN` or a GitHub App's. */
const INTEGRATION_REFUSAL = 'Resource not accessible by integration';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';

/** Sends one GitHub REST call and hands back the response as it came. */
function send(params: RequestParams, method: Method, route: string, body?: unknown): Promise<Response> {
  return params.fetch(`${params.apiUrl}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${params.token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': USER_AGENT,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: params.signal,
  });
}

/** The start of a response's body, for error messages. */
async function bodyStart(response: Response): Promise<string> {
  return (await response.text().catch(() => '')).slice(0, 200);
}

/** The error for a response the protocol has no meaning for, with the start of its body. */
function unexpected(response: Response, method: Method, route: string, detail: string): Error {
  return new Error(`GitHub responded ${response.status} to ${method} ${route}${detail === '' ? '' : `: ${detail}`}`);
}

/**
 * Whether GitHub throttled the request rather than refused it: a 429, or a
 * 403 for a spent primary limit, a `Retry-After`, or a secondary limit.
 */
function isRateLimited(response: Response, detail: string): boolean {
  if (response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.get('x-ratelimit-remaining') === '0' ||
      response.headers.has('retry-after') ||
      /secondary rate limit/i.test(detail))
  );
}

/**
 * The refusals every write shares: a rejected token, answered without reading
 * the body, and a rate limit. Anything else resolves with the start of the
 * body for the caller's own message.
 */
async function commonRefusal(response: Response, method: Method, route: string): Promise<Error | string> {
  if (response.status === 401) return new Error('GitHub rejected the token (GITHUB_TOKEN or GH_TOKEN)');
  const detail = await bodyStart(response);
  if (isRateLimited(response, detail)) {
    return new Error(`GitHub rate limited ${method} ${route}; wait for the rate-limit reset or Retry-After before rerunning the job`);
  }
  return detail;
}

/** The error the runner prints for a response that is not a success. */
async function failure(params: PostParams, response: Response, method: Method, route: string): Promise<Error> {
  const detail = await commonRefusal(response, method, route);
  if (detail instanceof Error) return detail;
  if (response.status === 403 || response.status === 404) {
    return new Error(
      `the token cannot comment on ${params.repository}#${params.pullRequest}: a pull request from a fork runs with a read-only token, and the job needs \`permissions: pull-requests: write\``,
    );
  }
  return unexpected(response, method, route, detail);
}

/** One GitHub REST call; anything but success is an error the runner can print. */
async function request(params: PostParams, method: Method, route: string, body?: unknown): Promise<unknown> {
  const response = await send(params, method, route, body);
  if (response.ok) return response.json().catch(() => undefined);
  throw await failure(params, response, method, route);
}

/** Whether a comment's author is the account the token posts as. */
type Author = (user: Record<string, unknown>) => boolean;

/**
 * The account the token posts as. A personal token names its user at
 * `GET /user`. An installation token cannot read it, and posts as its app's
 * bot, `github-actions[bot]` or `<app>[bot]`, so any bot author matches.
 */
async function tokenAuthor(params: PostParams): Promise<Author> {
  const response = await send(params, 'GET', '/user');
  if (response.ok) {
    const user: unknown = await response.json().catch(() => undefined);
    if (!isRecord(user) || typeof user['login'] !== 'string') throw new Error('GitHub answered GET /user without a login');
    const login = user['login'].toLowerCase();
    return (author) => typeof author['login'] === 'string' && author['login'].toLowerCase() === login;
  }
  if (response.status === 403) {
    const refusal: unknown = await response.clone().json().catch(() => undefined);
    if (isRecord(refusal) && refusal['message'] === INTEGRATION_REFUSAL) return (author) => author['type'] === 'Bot';
  }
  if (response.status === 401) throw await failure(params, response, 'GET', '/user');
  throw unexpected(response, 'GET', '/user', await bodyStart(response));
}

/**
 * Whether a comment body is the reporter's own for this marker: its first
 * line is the marker, exactly. The reporter has always written it there, so
 * a marker quoted further down, as in a reply, is not a match, and neither
 * is a first line that only starts or ends with it.
 */
function carriesMarker(body: string, marker: string): boolean {
  const end = body.indexOf('\n');
  const firstLine = end === -1 ? body : body.slice(0, end);
  return firstLine.replace(/\r$/, '') === marker;
}

/** The id of the comment the author wrote carrying the marker, or undefined when no page has one. */
async function findComment(params: PostParams, issue: string, author: Author): Promise<number | undefined> {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const comments = await request(params, 'GET', `${issue}/comments?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(comments)) throw new Error('GitHub answered the comment list with a body that is not a list');
    const found = comments.find(
      (comment: unknown) =>
        isRecord(comment) &&
        isRecord(comment['user']) &&
        author(comment['user']) &&
        typeof comment['body'] === 'string' &&
        carriesMarker(comment['body'], params.marker),
    );
    if (isRecord(found) && typeof found['id'] === 'number') return found['id'];
    if (comments.length < PER_PAGE) return undefined;
  }
  return undefined;
}

/** Creates or updates the reporter's comment and resolves with its URL. */
export async function upsertComment(params: PostParams): Promise<string> {
  const issue = `/repos/${params.repository}/issues/${params.pullRequest}`;
  const existing = await findComment(params, issue, await tokenAuthor(params));
  const created =
    existing === undefined
      ? await request(params, 'POST', `${issue}/comments`, { body: params.body })
      : await request(params, 'PATCH', `/repos/${params.repository}/issues/comments/${existing}`, { body: params.body });
  if (!isRecord(created) || typeof created['html_url'] !== 'string') {
    throw new Error('GitHub answered the comment without its html_url');
  }
  return created['html_url'];
}

/** Full Git commit OID (SHA-1 or SHA-256) accepted by GitHub's `commit_oid` field. */
const FULL_COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Formats an optional response snippet for an error message. */
function withDetail(message: string, detail: string): string {
  return detail === '' ? message : `${message} (${detail})`;
}

/** The error for a failed pull request artifact write. */
async function artifactFailure(params: ArtifactParams, response: Response, route: string): Promise<Error> {
  const detail = await commonRefusal(response, 'PUT', route);
  if (detail instanceof Error) return detail;
  const messages: Record<number, string> = {
    403: `the token cannot publish pull request artifacts on ${params.repository}#${params.pullRequest}: a pull request from a fork runs with a read-only token, and the job needs \`permissions: pull-requests: write\``,
    404: `could not publish pull request artifact on ${params.repository}#${params.pullRequest}: pull request artifacts may not be available on this host, or the token lacks \`permissions: pull-requests: write\``,
    409: `conflict publishing pull request artifact "${params.name}" on ${params.repository}#${params.pullRequest} (for example, an artifact with this name already exists with a different type)`,
    413: `pull request artifact "${params.name}" is too large for ${params.repository}#${params.pullRequest}; try htmlReport({ media: 'none' }) or omit embedded videos`,
  };
  const message = messages[response.status];
  if (message !== undefined) return new Error(withDetail(message, detail));
  return unexpected(response, 'PUT', route, detail);
}

/** Creates or updates a pull request artifact by name and resolves with its page URL. */
export async function upsertArtifact(params: ArtifactParams): Promise<string> {
  const route = `/repos/${params.repository}/pulls/${params.pullRequest}/artifacts/${encodeURIComponent(params.name)}`;
  const commitOid = params.commitOid !== undefined && FULL_COMMIT_OID.test(params.commitOid) ? params.commitOid.toLowerCase() : undefined;
  const payload = {
    type: params.type,
    body: params.body,
    ...(commitOid === undefined ? {} : { commit_oid: commitOid }),
  };
  const response = await send(params, 'PUT', route, payload);
  if (!response.ok) throw await artifactFailure(params, response, route);
  const created: unknown = await response.json().catch(() => undefined);
  if (isRecord(created) && typeof created['number'] === 'number' && Number.isInteger(created['number']) && created['number'] > 0) {
    return `${params.serverUrl}/${params.repository}/pull/${params.pullRequest}/artifacts/${created['number']}`;
  }
  throw new Error('GitHub answered the pull request artifact without its number');
}
