import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA_LABELS, areasOf, isAreaLabel } from './area.ts';

const names = (paths: string[]): string[] => areasOf(paths).map(({ name }) => name);

test('maps engine, desktop crate, reporting, integration, docs, and ci paths to areas', () => {
  assert.deepEqual(names(['packages/web/src/chromium/page.ts']), ['area:web']);
  assert.deepEqual(names(['packages/mobile/src/surface.ts']), ['area:mobile']);
  assert.deepEqual(names(['crates/e2e-desktop-napi/src/apps.rs']), ['area:desktop']);
  assert.deepEqual(names(['packages/electron/src/page.ts']), ['area:electron']);
  assert.deepEqual(names(['packages/dom/src/url-glob.ts']), ['area:dom']);
  assert.deepEqual(names(['packages/github/src/reporter.ts', 'packages/html-reporter/src/reporter.ts']), ['area:reporting']);
  assert.deepEqual(names(['packages/kernel/src/client.ts', 'packages/future-provider/src/index.ts']), ['area:integrations']);
  assert.deepEqual(names(['docs/reference/web.mdx', 'skills/e2e/SKILL.md', 'packages/mobile/README.md']), ['area:docs']);
  assert.deepEqual(names(['.github/workflows/spec.yml', 'scripts/pr-size/size.ts', '.dev/skills/pr-review/SKILL.md']), ['area:ci']);
});

test('splits core and e2e into sub-areas without leaking test files into fallback areas', () => {
  assert.deepEqual(names(['packages/core/src/agent/tool-loop.ts', 'packages/core/tests/unit/agent.test.ts']), ['area:agent']);
  assert.deepEqual(names(['packages/core/src/cache/anchors.ts', 'packages/core/tests/unit/cache.test.ts']), ['area:cache']);
  assert.deepEqual(names(['packages/core/src/locator/engine.ts']), ['area:core']);
  assert.deepEqual(names(['packages/core/tests/unit/locator.test.ts']), ['area:core']);

  assert.deepEqual(names(['packages/e2e/src/cli/index.ts', 'packages/e2e/tests/unit/cli.test.ts']), ['area:cli']);
  assert.deepEqual(names(['packages/e2e/src/mcp/session.ts', 'packages/e2e/tests/unit/mcp.test.ts']), ['area:mcp']);
  assert.deepEqual(names(['packages/e2e/src/session-tools/run-code.ts', 'packages/e2e/server.json']), ['area:mcp']);
  assert.deepEqual(names(['packages/e2e/src/report/markdown.ts', 'packages/e2e/tests/unit/report.test.ts']), ['area:reporting']);
  assert.deepEqual(names(['packages/e2e/src/expect/values.ts']), ['area:runner']);
  assert.deepEqual(names(['packages/e2e/schema/report.schema.json']), ['area:runner']);
  assert.deepEqual(names(['packages/e2e/tests/unit/expect.test.ts']), ['area:runner']);
});

test('ignores changesets, lockfiles, changelogs, and workspace-wide manifest bumps', () => {
  assert.deepEqual(names(['.changeset/fix.md', 'pnpm-lock.yaml', 'Cargo.lock', 'packages/web/CHANGELOG.md']), []);
  assert.deepEqual(
    names([
      'packages/web/package.json',
      'packages/mobile/package.json',
      'packages/core/package.json',
      'packages/e2e/package.json',
      'packages/smol/package.json',
      'packages/web/src/chromium/network.ts',
    ]),
    ['area:web'],
  );
  // Small targeted manifest edits still label the touched package.
  assert.deepEqual(names(['packages/web/package.json', 'packages/mobile/package.json']), ['area:web', 'area:mobile']);
});

test('recognizes managed area labels and keeps descriptions within GitHub limits', () => {
  for (const label of AREA_LABELS) {
    assert.equal(isAreaLabel(label.name), true);
    assert.ok(label.description.length > 0 && label.description.length <= 100, `${label.name}: ${label.description.length} chars`);
  }
  assert.equal(isAreaLabel('web'), false);
  assert.equal(isAreaLabel('size:L'), false);
});
