import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failingHeadChecks, staleReasons, type LabeledPullRequest } from './stale.ts';

const pr = (overrides: Partial<LabeledPullRequest> = {}): LabeledPullRequest => ({
  number: 1,
  mergeable: 'MERGEABLE',
  isDraft: false,
  labels: [],
  verdicts: [],
  ...overrides,
});

test('keeps the label on a mergeable PR, approved or not reviewed', () => {
  assert.deepEqual(staleReasons(pr()), []);
  assert.deepEqual(staleReasons(pr({ verdicts: [{ state: 'APPROVED', author: 'ada' }] })), []);
});

test('keeps the label while mergeability is still unknown', () => {
  assert.deepEqual(staleReasons(pr({ mergeable: 'UNKNOWN' })), []);
});

test('keeps the label once a change request is dismissed', () => {
  assert.deepEqual(staleReasons(pr({ verdicts: [{ state: 'DISMISSED', author: 'ada' }] })), []);
});

test('drops the label on a conflict, a draft, compliance, a pending decision, failing CI, or a standing change request', () => {
  assert.deepEqual(staleReasons(pr({ mergeable: 'CONFLICTING' })), ['merge conflict']);
  assert.deepEqual(staleReasons(pr({ isDraft: true })), ['draft']);
  assert.deepEqual(staleReasons(pr({ labels: ['needs:compliance'] })), ['the `needs:compliance` label is still on']);
  assert.deepEqual(staleReasons(pr({ labels: ['size:S', 'needs:maintainer-decision'] })), [
    'a maintainer has not decided on this PR yet (`needs:maintainer-decision`); nothing to fix, a maintainer removes the label',
  ]);
  assert.deepEqual(staleReasons(pr({ failedChecks: ['check', 'test'] })), ['failing CI: check, test']);
  assert.deepEqual(
    staleReasons(
      pr({
        verdicts: [
          { state: 'CHANGES_REQUESTED', author: 'ada' },
          { state: 'APPROVED', author: 'grace' },
          { state: 'CHANGES_REQUESTED', author: null },
        ],
      }),
    ),
    ['changes requested by ada, ghost'],
  );
});

test('failingHeadChecks uses the latest run per workflow and flags definite failures', () => {
  // Superseded failed/cancelled run followed by a newer passing or in-progress run is not failing.
  assert.deepEqual(
    failingHeadChecks(
      [
        { workflow: 'spec', id: 100, status: 'COMPLETED', conclusion: 'FAILURE' },
        { workflow: 'spec', id: 101, status: 'COMPLETED', conclusion: 'SUCCESS' },
        { workflow: 'docs', id: 200, status: 'COMPLETED', conclusion: 'CANCELLED' },
        { workflow: 'docs', id: 201, status: 'IN_PROGRESS', conclusion: null },
        { workflow: 'mobile', id: 300, status: 'COMPLETED', conclusion: 'SKIPPED' },
      ],
      [
        { name: 'deploy', state: 'PENDING' },
        { name: 'vercel', state: 'SUCCESS' },
      ],
    ),
    [],
  );

  // Latest run ending in a definite failure or failing status context is flagged.
  assert.deepEqual(
    failingHeadChecks(
      [
        { workflow: 'spec', id: 100, status: 'COMPLETED', conclusion: 'SUCCESS' },
        { workflow: 'spec', id: 101, status: 'COMPLETED', conclusion: 'FAILURE' },
        { workflow: 'docs', id: 200, status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' },
      ],
      [{ name: 'legacy', state: 'ERROR' }],
    ),
    ['docs', 'legacy', 'spec'],
  );
});

test('lists every cause at once', () => {
  assert.deepEqual(staleReasons(pr({ mergeable: 'CONFLICTING', isDraft: true, verdicts: [{ state: 'CHANGES_REQUESTED', author: 'ada' }] })), [
    'merge conflict',
    'draft',
    'changes requested by ada',
  ]);
});
