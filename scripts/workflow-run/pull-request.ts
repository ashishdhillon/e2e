/**
 * The pull request a `workflow_run` event is about, for the workflows that
 * act on pull requests from forks with a write token: the unprivileged
 * `pull_request` runs of `pr-pushed.yml` and `pr-updated.yml` start them
 * through `workflow_run`, since GitHub blocks `pull_request_target` in
 * public repositories by default.
 *
 * A fork's pull request runs its own copy of those trigger workflows, so
 * the workflow name and conclusion only schedule jobs. The resolver matches
 * the event, head repository, branch, and commit GitHub records against the
 * open PRs in the API. Once the head moves, the older run finds no PR and
 * the newer run settles it.
 *
 *   node scripts/workflow-run/pull-request.ts
 *
 * writes `number`, `author`, `fork`, and `snapshot` to `GITHUB_OUTPUT`, with
 * an empty `number` when no PR matches. Triage passes `snapshot` to its
 * later steps as `TRIAGE_PULL_REQUEST` so they use the same resolved PR.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { rest } from '../github/client.ts';

export interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  created_at: string;
  author_association: string;
  user: { login: string; type: string };
  head: { sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}

export interface WorkflowRun {
  event: string;
  head_sha: string;
  head_branch: string | null;
  head_repository: { full_name: string; owner: { login: string } } | null;
}

/** The candidate whose head is the run's commit in the run's repository. */
export function matchPullRequest(run: WorkflowRun, candidates: readonly PullRequest[]): PullRequest | undefined {
  if (run.event !== 'pull_request' || run.head_repository === null) return undefined;
  const repo = run.head_repository.full_name;
  return candidates.find(({ head }) => head.sha === run.head_sha && head.repo?.full_name === repo);
}

/** The matched PR from the triage step, or the open PR at the head of the triggering run. */
export async function triggeringPullRequest(): Promise<PullRequest | undefined> {
  const snapshot = process.env.TRIAGE_PULL_REQUEST;
  if (snapshot) return JSON.parse(snapshot) as PullRequest;

  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repo || !eventPath) {
    process.stderr.write('GITHUB_TOKEN, GITHUB_REPOSITORY, and GITHUB_EVENT_PATH are required\n');
    process.exit(2);
  }
  const run = (JSON.parse(readFileSync(eventPath, 'utf8')) as { workflow_run: WorkflowRun }).workflow_run;
  if (run.head_repository === null || run.head_branch === null) return undefined;
  const query = new URLSearchParams({ state: 'open', head: `${run.head_repository.owner.login}:${run.head_branch}`, per_page: '100' });
  const pr = matchPullRequest(run, (await rest(`/pulls?${query}`)) as PullRequest[]);
  if (pr === undefined) console.log(`no open pull request from ${run.head_repository.full_name}:${run.head_branch} is at ${run.head_sha}`);
  return pr;
}

if (import.meta.main) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) {
    process.stderr.write('GITHUB_OUTPUT is required\n');
    process.exit(2);
  }
  const pr = await triggeringPullRequest();
  const fork = pr !== undefined && pr.head.repo?.full_name !== pr.base.repo.full_name;
  // The API also returns the PR's title, body, and other fields the next steps
  // can read live when needed. Pass only the fields used to identify the PR.
  const snapshot: PullRequest | undefined = pr && {
    number: pr.number,
    state: pr.state,
    draft: pr.draft,
    created_at: pr.created_at,
    author_association: pr.author_association,
    user: { login: pr.user.login, type: pr.user.type },
    head: { sha: pr.head.sha, repo: pr.head.repo && { full_name: pr.head.repo.full_name } },
    base: { repo: { full_name: pr.base.repo.full_name } },
  };
  appendFileSync(output, `number=${pr?.number ?? ''}\nauthor=${pr?.user.login ?? ''}\nfork=${fork}\nsnapshot=${JSON.stringify(snapshot) ?? ''}\n`);
}
