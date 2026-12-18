/**
 * Syncs `area:*` labels on a pull request from its changed file paths
 * (`.github/workflows/pr-triage.yml`, on every open and push).
 *
 * Uses the matched PR from `../workflow-run/pull-request.ts` and reads changed
 * files and labels live over `../github/client.ts`. Never checks out or runs
 * the PR's code. `--dry-run` prints the computed areas and changes nothing.
 */

import { addLabel, ensureLabel, issueLabels, pullRequestFiles, removeLabel } from '../github/client.ts';
import { triggeringPullRequest } from '../workflow-run/pull-request.ts';
import { areasOf, isAreaLabel } from './area.ts';

const dryRun = process.argv.includes('--dry-run');
const pr = await triggeringPullRequest();
if (pr === undefined) process.exit(0);
const { number } = pr;

const files = await pullRequestFiles<{ filename: string }>(number);
const desired = areasOf(files.map(({ filename }) => filename));
const desiredNames = new Set(desired.map(({ name }) => name));
console.log(`#${number}: ${desired.map(({ name }) => name).join(', ') || 'no area labels'}`);
if (dryRun) process.exit(0);

const current = await issueLabels(number);
for (const name of current) {
  if (isAreaLabel(name) && !desiredNames.has(name)) {
    await removeLabel(number, name);
  }
}
for (const spec of desired) {
  if (!current.includes(spec.name)) {
    await ensureLabel(spec);
    await addLabel(number, spec.name);
  }
}
