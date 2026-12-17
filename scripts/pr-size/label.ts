/**
 * Gives a pull request one `size:*` label from its changed lines
 * (`.github/workflows/pr-triage.yml`, on every open and push).
 *
 * Uses the matched PR from `../workflow-run/pull-request.ts`
 * and reads the changed files and labels live, over `../github/client.ts`.
 * Never checks out or runs the PR's code. `--dry-run` prints the size and
 * changes nothing.
 */

import { addLabel, rest } from '../github/client.ts';
import { triggeringPullRequest } from '../workflow-run/pull-request.ts';
import { SIZE_LABELS, sizeOf, type ChangedFile } from './size.ts';

const dryRun = process.argv.includes('--dry-run');
const pr = await triggeringPullRequest();
if (pr === undefined) process.exit(0);
const { number } = pr;

/** Every file the PR changes; GitHub lists at most 3,000, already past `size:XXL`. */
async function changedFiles(): Promise<ChangedFile[]> {
  const all: ChangedFile[] = [];
  for (let page = 1; ; page++) {
    const batch = (await rest(`/pulls/${number}/files?per_page=100&page=${page}`)) as ChangedFile[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

const size = sizeOf(await changedFiles());
console.log(`#${number}: ${size.counted} counted of ${size.total} changed lines -> ${size.label.name}`);
if (dryRun) process.exit(0);

const current = ((await rest(`/issues/${number}/labels?per_page=100`)) as { name: string }[]).map(({ name }) => name);
for (const name of current) {
  if (name !== size.label.name && SIZE_LABELS.some((label) => label.name === name)) {
    await rest(`/issues/${number}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }
}
if (!current.includes(size.label.name)) {
  const { name, max, color } = size.label;
  const description = `${max === Infinity ? '1,000+' : `Up to ${max}`} changed lines, not counting tests, fixtures, translated docs, or the lockfile`;
  try {
    await rest('/labels', { method: 'POST', body: { name, color, description } });
  } catch (error) {
    if (!String(error).includes(': 422 ')) throw error;
    // The label exists; keep its description in step with what is counted.
    await rest(`/labels/${encodeURIComponent(name)}`, { method: 'PATCH', body: { color, description } });
  }
  await addLabel(number, name);
}
