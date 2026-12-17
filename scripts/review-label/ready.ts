/**
 * Handles a `/ready` comment from a pull request's author
 * (`.github/workflows/review-ready.yml`): adds `Ready for Human Review` when
 * the PR passes the gates in `gates.ts`, and otherwise replies with what is
 * missing, in one comment edited in place. Contributors from forks cannot add
 * labels themselves.
 *
 * Reads the comment from the `issue_comment` payload at `GITHUB_EVENT_PATH`
 * and the PR live. Never checks out or runs the PR's code, and writes nothing
 * the PR controls to a comment or the log beyond what `gates.ts` allows.
 * `--dry-run` prints the verdict and changes nothing.
 */

import { readFileSync } from 'node:fs';
import { addLabel, removeLabel, setMarkerComment } from '../github/client.ts';
import { READY_MARKER, blockedComment, readyBlockers, readyRequest, type CommentPayload } from './gates.ts';
import { snapshot } from './snapshot.ts';
import { READY_LABEL, staleReasons } from './stale.ts';

const eventPath = process.env.GITHUB_EVENT_PATH;
if (!eventPath) {
  process.stderr.write('GITHUB_EVENT_PATH is required\n');
  process.exit(2);
}
const dryRun = process.argv.includes('--dry-run');
const number = readyRequest(JSON.parse(readFileSync(eventPath, 'utf8')) as CommentPayload);
if (number === undefined) {
  console.log('not a /ready comment from the author of an open PR; nothing to do');
  process.exit(0);
}

const pr = await snapshot(number);
if (pr.state !== 'OPEN') {
  console.log(`#${number} is no longer open; nothing to do`);
  process.exit(0);
}
const blockers = pr.moved ? ['a push landed while the PR was being checked; comment `/ready` again once its checks are green'] : readyBlockers(pr);
if (blockers.length > 0) {
  console.log(`#${number} is not ready:\n${blockers.map((blocker) => `- ${blocker}`).join('\n')}`);
  if (!dryRun) await setMarkerComment(number, READY_MARKER, blockedComment(blockers));
  process.exit(0);
}
console.log(`#${number} is ready at ${pr.head}${dryRun ? ' (dry run)' : ''}`);
if (dryRun) process.exit(0);
await addLabel(number, READY_LABEL);
await setMarkerComment(number, READY_MARKER, undefined);
// The label vouches for the head the gates read. A push or a move to draft in
// between ran its own label drop before the label existed, so it is taken
// back here.
const after = await snapshot(number);
if (after.head !== pr.head || staleReasons(after).length > 0) {
  console.log(`#${number} changed meanwhile; removing the label`);
  await removeLabel(number, READY_LABEL);
}
