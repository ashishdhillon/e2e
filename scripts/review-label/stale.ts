/**
 * When the `Ready for Human Review` label no longer holds for a pull request,
 * as pure functions for `sweep.ts`.
 */

export const READY_LABEL = 'Ready for Human Review';

/**
 * A maintainer has not accepted the issue or set the direction yet, so the PR
 * is not ready for review whatever its checks say. `scripts/pr-policy/rules.ts`
 * keeps its own copy: each workflow checks out only its own directory.
 */
const DECISION_LABEL = 'needs:maintainer-decision';
const COMPLIANCE_LABEL = 'needs:compliance';

// Definite failure conclusions on completed checks/runs. Pending, queued, and
// cancelled checks are ignored so a rebase or force-push does not drop the label.
const FAILED_CHECK_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const FAILED_STATUS_STATES = new Set(['FAILURE', 'ERROR']);

export interface HeadRun {
  readonly workflow: string;
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface HeadStatus {
  readonly name: string;
  readonly state: string;
}

export interface LabeledPullRequest {
  number: number;
  /** GraphQL `MergeableState`; `UNKNOWN` while GitHub is still computing it. */
  mergeable: string;
  isDraft: boolean;
  labels: string[];
  /**
   * The latest approve, change request, or dismissal of each reviewer with
   * write access; plain comments never replace one. Anyone can review a public
   * PR, so a verdict from an account without write access is not counted.
   */
  verdicts: { state: string; author: string | null }[];
  /** Definite CI failures on the latest commit, populated by `sweep.ts`. */
  failedChecks?: readonly string[];
}

/**
 * Names of workflows (by their latest run per workflow on the head) or legacy
 * status contexts that ended in a definite failure. Older superseded or
 * cancelled runs on the same commit are ignored.
 */
export function failingHeadChecks(runs: readonly HeadRun[], statuses: readonly HeadStatus[] = []): string[] {
  const latestByWorkflow = new Map<string, HeadRun>();
  for (const run of runs) {
    const prev = latestByWorkflow.get(run.workflow);
    if (prev === undefined || run.id > prev.id) latestByWorkflow.set(run.workflow, run);
  }
  const failed: string[] = [];
  for (const [workflow, run] of latestByWorkflow) {
    if (run.status === 'COMPLETED' && run.conclusion !== null && FAILED_CHECK_CONCLUSIONS.has(run.conclusion)) {
      failed.push(workflow);
    }
  }
  for (const status of statuses) {
    if (FAILED_STATUS_STATES.has(status.state)) failed.push(status.name);
  }
  return failed.toSorted();
}

/** Why the label is stale, one entry per cause; empty while it still holds. */
export function staleReasons(pr: LabeledPullRequest): string[] {
  const reasons: string[] = [];
  if (pr.mergeable === 'CONFLICTING') reasons.push('merge conflict');
  if (pr.isDraft) reasons.push('draft');
  if (pr.labels.includes(COMPLIANCE_LABEL)) reasons.push(`the \`${COMPLIANCE_LABEL}\` label is still on`);
  if (pr.labels.includes(DECISION_LABEL)) reasons.push(`a maintainer has not decided on this PR yet (\`${DECISION_LABEL}\`); nothing to fix, a maintainer removes the label`);
  const requesters = pr.verdicts.filter(({ state }) => state === 'CHANGES_REQUESTED').map(({ author }) => author ?? 'ghost');
  if (requesters.length > 0) reasons.push(`changes requested by ${requesters.join(', ')}`);
  if (pr.failedChecks !== undefined && pr.failedChecks.length > 0) {
    reasons.push(`failing CI: ${pr.failedChecks.slice(0, 5).join(', ')}`);
  }
  return reasons;
}
