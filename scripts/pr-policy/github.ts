/**
 * The few GitHub API calls the PR policy makes, over the shared client in
 * `../github/client.ts`.
 */

import { addLabel, graphql, markerComment, removeLabel, rest, type Comment } from '../github/client.ts';
import { COMPLIANCE_LABEL, COMPLIANCE_MARKER, TAKEOVER_MARKER, complianceComment, type PullRequest } from './rules.ts';

/** Comments, then closes the PR. */
export async function closeWithComment(number: number, body: string): Promise<void> {
  await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  await rest(`/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } });
}

/** The policy check's own comment on a PR, if it has one. */
export function policyComment(number: number): Promise<Comment | undefined> {
  return markerComment(number, COMPLIANCE_MARKER);
}

/** The takeover announcement on a PR, if it has one. */
export function takeoverAnnouncement(number: number): Promise<Comment | undefined> {
  return markerComment(number, TAKEOVER_MARKER);
}

/** Who last added `label` to the PR, from its timeline. */
export async function labeledBy(number: number, label: string): Promise<string | undefined> {
  const { repository } = await graphql<{
    repository: { pullRequest: { timelineItems: { nodes: { actor: { login: string } | null; label: { name: string } }[] } } };
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          timelineItems(itemTypes: [LABELED_EVENT], last: 100) {
            nodes { ... on LabeledEvent { actor { login } label { name } } }
          }
        }
      }
    }`,
    { number },
  );
  return repository.pullRequest.timelineItems.nodes.findLast((event) => event.label.name === label)?.actor?.login;
}

/** Posts the takeover announcement, or rewrites the one there, and assigns the PR to the maintainer who took it. */
export async function announceTakeover(number: number, maintainer: string, body: string, existing: Comment | undefined): Promise<void> {
  if (existing === undefined) await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  else await rest(`/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
  await rest(`/issues/${number}/assignees`, { method: 'POST', body: { assignees: [maintainer] } });
}

/**
 * Drops the takeover announcement, so a PR handed back does not keep saying
 * it is taken. The assignee stays: by then nothing says who was assigned for
 * the takeover and who for another reason.
 */
export async function withdrawTakeover(existing: Comment): Promise<void> {
  await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
}

/** The PR as it is now, not as an event payload or a listing saw it. */
export async function livePullRequest(number: number): Promise<PullRequest & { labels: string[] }> {
  const { repository } = await graphql<{
    repository: {
      pullRequest: {
        title: string;
        body: string;
        closingIssuesReferences: { totalCount: number };
        labels: { nodes: { name: string }[] };
      };
    };
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          title body
          closingIssuesReferences(first: 1) { totalCount }
          labels(first: 50) { nodes { name } }
        }
      }
    }`,
    { number },
  );
  const pr = repository.pullRequest;
  return {
    title: pr.title,
    body: pr.body,
    closingIssues: pr.closingIssuesReferences.totalCount,
    labels: pr.labels.nodes.map(({ name }) => name),
  };
}

/**
 * Labels a PR that fails the policy and lists `found` in the check's comment.
 * A PR that was not labeled gets a new comment, which restarts the grace period.
 */
export async function flag(number: number, found: readonly string[], labeled: boolean, existing: Comment | undefined): Promise<void> {
  const body = complianceComment(found);
  if (labeled && existing !== undefined) {
    if (existing.body !== body) await rest(`/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
  } else {
    if (existing !== undefined) await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
    await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  }
  if (!labeled) await addLabel(number, COMPLIANCE_LABEL);
}

/** Drops the label and the check's comment. */
export async function clear(number: number, existing: Comment | undefined): Promise<void> {
  if (existing !== undefined) await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
  await removeLabel(number, COMPLIANCE_LABEL);
}
