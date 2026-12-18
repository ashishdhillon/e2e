/**
 * The GitHub API plumbing the workflow scripts share, over `fetch` with the
 * workflow's `GITHUB_TOKEN` (or `GH_TOKEN`) against `GITHUB_REPOSITORY`.
 */

const API = 'https://api.github.com';

/** The account `GITHUB_TOKEN` comments as; only its marker comments count. */
const BOT_LOGIN = 'github-actions[bot]';

interface Init {
  method?: string;
  body?: unknown;
}

/** The token and `owner/name` from the Actions environment; exits when either is missing. */
function env(): { token: string; repo: string } {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    process.stderr.write('GITHUB_TOKEN and GITHUB_REPOSITORY are required\n');
    process.exit(2);
  }
  return { token, repo };
}

/** One authenticated request; throws on a non-2xx response. */
async function request(path: string, init: Init = {}): Promise<unknown> {
  const { token } = env();
  const response = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${await response.text()}`);
  return response.status === 204 ? undefined : response.json();
}

/** A REST call under `/repos/{owner}/{name}`. */
export function rest(path: string, init: Init = {}): Promise<unknown> {
  return request(`/repos/${env().repo}${path}`, init);
}

/** A GraphQL query with `owner` and `name` bound to the repository. */
export async function graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const [owner, name] = env().repo.split('/');
  const result = (await request('/graphql', { method: 'POST', body: { query, variables: { owner, name, ...variables } } })) as {
    data?: T;
    errors?: { message: string }[];
  };
  if (result.errors?.length) throw new Error(result.errors.map(({ message }) => message).join('; '));
  if (result.data === undefined) throw new Error('GraphQL response without data');
  return result.data;
}

/** Adds a label; GitHub creates it on first use. */
export async function addLabel(number: number, label: string): Promise<void> {
  await rest(`/issues/${number}/labels`, { method: 'POST', body: { labels: [label] } });
}

export interface LabelSpec {
  readonly name: string;
  readonly color: string;
  readonly description: string;
}

/** Creates a repository label, or updates its color and description when it already exists. */
export async function ensureLabel({ name, color, description }: LabelSpec): Promise<void> {
  try {
    await rest('/labels', { method: 'POST', body: { name, color, description } });
  } catch (error) {
    if (!String(error).includes(': 422 ')) throw error;
    await rest(`/labels/${encodeURIComponent(name)}`, { method: 'PATCH', body: { color, description } });
  }
}

/** Removes a label, ignoring one that is not there. */
export async function removeLabel(number: number, label: string): Promise<void> {
  try {
    await rest(`/issues/${number}/labels/${encodeURIComponent(label)}`, { method: 'DELETE' });
  } catch (error) {
    if (!String(error).includes(': 404 ')) throw error;
  }
}

/** Every label currently on an issue or pull request. */
export async function issueLabels(number: number): Promise<string[]> {
  const all: string[] = [];
  for (let page = 1; ; page++) {
    const batch = (await rest(`/issues/${number}/labels?per_page=100&page=${page}`)) as { name: string }[];
    all.push(...batch.map(({ name }) => name));
    if (batch.length < 100) return all;
  }
}

/** Every changed file on a pull request (GitHub lists at most 3,000). */
export async function pullRequestFiles<T = { filename: string; additions: number; deletions: number }>(number: number): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const batch = (await rest(`/pulls/${number}/files?per_page=100&page=${page}`)) as T[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

export interface Comment {
  id: number;
  body: string;
  created_at: string;
  user: { login: string } | null;
}

/**
 * The workflow's first comment carrying `marker` on an issue or PR, if it has
 * one. Pages through the comments and stops at the first page with a match.
 * A marker pasted by someone else never counts.
 */
export async function markerComment(number: number, marker: string): Promise<Comment | undefined> {
  for (let page = 1; ; page++) {
    const batch = (await rest(`/issues/${number}/comments?per_page=100&page=${page}`)) as Comment[];
    const found = batch.find(({ body, user }) => user?.login === BOT_LOGIN && body.includes(marker));
    if (found !== undefined || batch.length < 100) return found;
  }
}

/**
 * Keeps one comment carrying `marker` on a PR: `body` replaces it, and
 * `undefined` deletes it. Only the workflow's own comments count, so a
 * marker pasted by someone else is never touched.
 */
export async function setMarkerComment(number: number, marker: string, body: string | undefined): Promise<void> {
  const existing = await markerComment(number, marker);
  if (body === undefined) {
    if (existing !== undefined) await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
  } else if (existing === undefined) {
    await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  } else if (existing.body !== body) {
    await rest(`/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
  }
}
