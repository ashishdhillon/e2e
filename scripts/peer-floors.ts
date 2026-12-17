import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { getReleasePlan } from '@changesets/get-release-plan';
import { BREAKING } from './changeset-bumps.ts';
import { changelogVersions } from './docs-versions.ts';
import { REPO_ROOT, siblingPeers, wideRangeFloor, type PackageManifest } from './public-packages.ts';

type Git = (...args: string[]) => string | undefined;

const versions = new Intl.Collator('en', { numeric: true });

/** A correction from an unpublished patch to the next minor may exclude no real release. */
function dropsMinor(range: string | undefined, floor: string, published: Set<string>): boolean {
  const before = wideRangeFloor(range ?? '');
  if (!before?.startsWith('0.')) return false;
  return [...published].some((version) =>
    version.startsWith('0.') && versions.compare(version, before) >= 0 && versions.compare(version, floor) < 0 &&
    !floor.startsWith(`0.${version.split('.')[1]}.`),
  );
}

/** Check sibling minimums against local release history and the plan Changesets will apply. */
export async function peerFloors(packages: { path: string; manifest: PackageManifest }[], git: Git, root = REPO_ROOT) {
  const plan = await getReleasePlan(root);
  const next = new Map(plan.releases.filter(({ type }) => type !== 'none').map(({ name, newVersion }) => [name, newVersion]));
  const breaking = new Set(plan.changesets.filter(({ summary }) => summary.startsWith(BREAKING))
    .flatMap(({ releases }) => releases.filter(({ type }) => type === 'minor').map(({ name }) => name)));
  const shallow = git('rev-parse', '--is-shallow-repository')?.trim() === 'true';
  const tags = shallow ? '' : git('tag', '--merged', 'HEAD', '--list', '*@*');
  if (tags === undefined) throw new Error('check-peer-ranges: git could not list release tags');
  const published = new Map(packages.map(({ manifest }) => [manifest.name, new Set<string>()]));
  for (const tag of tags.split('\n')) {
    const [, name, version] = /^(.+)@(\d+\.\d+\.\d+)$/.exec(tag) ?? [];
    if (name && version) published.get(name)?.add(version);
  }
  const notes: string[] = [];
  const hasTags = [...published.values()].some((releases) => releases.size > 0);
  if (!hasTags) notes.push(`No release history. Checking minimums against changelogs only (git fetch ${shallow ? '--unshallow ' : ''}--tags for previous ranges).`);

  const baseline = new Map<string, string>();
  for (const { path, manifest: { name, version } } of packages) {
    const releases = published.get(name)!;
    const latest = [...releases].toSorted(versions.compare).at(-1);
    if (latest) baseline.set(name, `${name}@${latest}`);
    if (!version || (latest && versions.compare(version, latest) <= 0)) continue;
    const changelog = join(dirname(path), 'CHANGELOG.md');
    if (!existsSync(changelog)) continue;
    const listed = changelogVersions(readFileSync(changelog, 'utf8'));
    if (!hasTags) {
      published.set(name, listed);
    } else if (listed.has(version)) {
      // Changesets consumed the entries, but publication has not created the tag yet.
      // Compare subsequent edits to that version commit, even if it was itself breaking.
      releases.add(version);
      const file = relative(root, path).split(sep).join('/');
      const ref = git('log', '-1', '--format=%H', `-S"version": "${version}"`, 'HEAD', '--', file);
      if (ref === undefined) throw new Error(`Cannot read version history for ${file}`);
      baseline.set(name, ref.trim() || 'HEAD');
    }
  }
  // The first stable releases under these names predate package tags.
  published.get('e2e')?.add('0.15.0');
  published.get('@e2e-dev/web')?.add('0.11.0');
  published.get('@e2e-dev/mobile')?.add('0.8.0');

  const pending = new Set<string>();
  const problems: string[] = [];
  const siblings = new Set(published.keys());
  for (const { path, manifest } of packages) {
    const { name } = manifest;
    const peers = siblingPeers(manifest.peerDependencies, siblings);
    if (!peers.length) continue;
    const ref = baseline.get(name);
    let previous: PackageManifest | undefined;
    if (ref && !breaking.has(name) && manifest.version?.startsWith('0.')) {
      const file = relative(root, path).split(sep).join('/');
      const source = git('show', `${ref}:${file}`);
      if (!source) throw new Error(`Cannot read ${file} at ${ref}`);
      previous = JSON.parse(source) as PackageManifest;
    }
    for (const [peer, range] of peers) {
      const floor = wideRangeFloor(range);
      if (!floor) continue;
      const releases = published.get(peer)!;
      if (next.get(peer) === floor) {
        pending.add(`${peer}@${floor}`);
      } else if (!releases.has(floor)) {
        problems.push(`${name}: ${peer}@${floor} has no local release record and is not the next release (${next.get(peer) ?? 'none pending'}).`);
      }
      const oldRange = previous?.peerDependencies?.[peer];
      if (dropsMinor(oldRange, floor, releases)) {
        problems.push(`${name}: raising ${peer} from ${oldRange} to ${range} drops a supported minor. Add a minor changeset for ${name} starting with ${BREAKING}`);
      }
    }
  }
  // Changesets warns about these peers because it compares them with the current workspace.
  if (pending.size) notes.push(`Pending releases satisfy the peer minimums above the current versions: ${[...pending].join(', ')}.`);
  return { problems, notes };
}
