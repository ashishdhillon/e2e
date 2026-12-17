import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { peerFloors } from './peer-floors.ts';

let root: string;

/** Keep the caller's Git hooks, signing settings and index out of the fixture. */
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, SystemRoot: process.env.SystemRoot },
  });
}

function commit(message: string) {
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', message);
}

function write(file: string, content: string) {
  writeFileSync(join(root, file), content);
}

function workspace(floor: string, version = '0.10.0') {
  return [
    { name: 'runner', version: '0.24.0' },
    { name: 'core', version: '0.24.0' },
    { name: 'engine', version, peerDependencies: { runner: `>=${floor} <1` } },
  ].map((manifest) => {
    const path = join(root, 'packages', manifest.name, 'package.json');
    writeFileSync(path, JSON.stringify(manifest, null, 2));
    return { path, manifest };
  });
}

async function check(floor: string, version?: string) {
  const packages = workspace(floor, version);
  return (await peerFloors(packages, git, root)).problems;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'peer-floors-'));
  for (const dir of ['.changeset', 'packages/core', 'packages/engine', 'packages/runner']) mkdirSync(join(root, dir), { recursive: true });
  write('package.json', '{"name":"fixture","private":true}');
  write('pnpm-workspace.yaml', "packages: ['packages/*']\n");
  write('.changeset/config.json', '{"fixed":[["runner","core"]]}');
  git('init', '-q');
  workspace('0.22.0');
  commit('release');
  for (const tag of ['engine@0.10.0', 'runner@0.22.0', 'runner@0.22.1-nightly-1', 'runner@0.23.0', 'runner@0.24.0']) git('tag', tag);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('sibling peer floors', () => {
  it('requires a breaking minor on the dependent when dropping a published minor', async () => {
    assert.match((await check('0.23.0')).join(), /drops a supported minor/);
    for (const [type, summary] of [['patch', 'Fix'], ['minor', '**Release:** Launch']]) {
      write('.changeset/engine.md', `---\nengine: ${type}\n---\n\n${summary}\n`);
      assert.match((await check('0.23.0')).join(), /engine.*drops a supported minor.*Breaking/);
    }
    write('.changeset/engine.md', '---\nengine: minor\n---\n\n**Breaking:** Update runner.\n');
    assert.deepEqual(await check('0.23.0'), []);
  });

  it('accepts only stable releases or the exact version Changesets plans for a fixed group', async () => {
    write('.changeset/core.md', '---\ncore: minor\nengine: minor\n---\n\n**Breaking:** Update core.\n');
    assert.deepEqual(await check('0.25.0'), []);
    assert.deepEqual(await check('0.22.0'), []);
    for (const floor of ['0.22.1', '0.24.1']) assert.match((await check(floor)).join(), /no local release record.*0\.25\.0/);
  });

  it('accepts a patch that Changesets schedules through a pinned dependency', async () => {
    mkdirSync(join(root, 'packages/shared'));
    write('packages/shared/package.json', '{"name":"shared","version":"0.1.0"}');
    write('.changeset/shared.md', '---\nshared: patch\nengine: minor\n---\n\n**Breaking:** Update runner.\n');
    const packages = workspace('0.24.1');
    write('packages/runner/package.json', '{"name":"runner","version":"0.24.0","dependencies":{"shared":"workspace:*"}}');
    assert.deepEqual((await peerFloors(packages, git, root)).problems, []);
  });

  it('allows a same-minor patch or a correction that drops no published version', async () => {
    git('tag', 'runner@0.22.2');
    assert.deepEqual(await check('0.22.2'), []);
    workspace('0.22.3', '0.10.1');
    commit('release with an unpublished minimum');
    git('tag', 'engine@0.10.1');
    assert.deepEqual(await check('0.23.0', '0.10.1'), []);
  });

  it('still checks version existence in a checkout without tags', async () => {
    git('tag', '-d', ...git('tag').trim().split('\n'));
    write('packages/runner/CHANGELOG.md', '## 0.24.0\n\n## 0.22.0\n');
    const result = await peerFloors(workspace('0.22.0'), git, root);
    assert.deepEqual(result.problems, []);
    assert.match(result.notes.join(), /git fetch --tags/);
    assert.match((await check('0.22.1')).join(), /no local release record/);
  });

  it('checks a subsequent patch against the version commit while its tag is pending', async () => {
    workspace('0.23.0', '0.11.0');
    write('packages/engine/CHANGELOG.md', '## 0.11.0\n\n### Minor Changes\n\n- **Breaking:** Update runner.\n');
    commit('version packages');
    write('.changeset/patch.md', '---\nengine: patch\n---\n\nFix engine.\n');
    assert.deepEqual(await check('0.23.0', '0.11.0'), []);
    assert.match((await check('0.24.0', '0.11.0')).join(), /drops a supported minor/);
  });
});
