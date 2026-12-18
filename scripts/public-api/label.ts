/**
 * Syncs the `public-api` label on a pull request from the JSON artifact
 * `detect.ts` uploaded during `spec.yml` (`.github/workflows/pr-public-api.yml`).
 *
 * Reads only the boolean `touched` field from the artifact and updates the PR
 * live over `../github/client.ts`. Never runs PR code and never echoes
 * artifact strings into comments.
 */

import { readFileSync } from 'node:fs';
import { addLabel, ensureLabel, issueLabels, removeLabel, type LabelSpec } from '../github/client.ts';
import { triggeringPullRequest } from '../workflow-run/pull-request.ts';

const PUBLIC_API_LABEL: LabelSpec = {
  name: 'public-api',
  color: 'c5267a',
  description: 'Changes emitted public TypeScript declarations, package exports/bin, or wire schemas',
};

const artifactPath = process.argv[2];
if (artifactPath === undefined || artifactPath === '') {
  process.stderr.write('usage: node scripts/public-api/label.ts <public-api.json> [--dry-run]\n');
  process.exit(2);
}
const dryRun = process.argv.includes('--dry-run');

const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as unknown;
if (typeof raw !== 'object' || raw === null || typeof (raw as { touched?: unknown }).touched !== 'boolean') {
  process.stderr.write('invalid public-api artifact: expected { touched: boolean }\n');
  process.exit(2);
}
const touched = (raw as { touched: boolean }).touched;

const pr = await triggeringPullRequest();
if (pr === undefined) process.exit(0);
const { number } = pr;

console.log(`#${number}: public-api -> ${touched ? 'add' : 'remove'}`);
if (dryRun) process.exit(0);

const current = await issueLabels(number);
if (touched) {
  if (!current.includes(PUBLIC_API_LABEL.name)) {
    await ensureLabel(PUBLIC_API_LABEL);
    await addLabel(number, PUBLIC_API_LABEL.name);
  }
} else if (current.includes(PUBLIC_API_LABEL.name)) {
  await removeLabel(number, PUBLIC_API_LABEL.name);
}
