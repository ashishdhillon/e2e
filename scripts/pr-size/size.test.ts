import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SIZE_LABELS, isExcluded, sizeDescription, sizeOf, type ChangedFile } from './size.ts';

const file = (filename: string, additions: number, deletions = 0): ChangedFile => ({ filename, additions, deletions });

test('leaves tests, fixtures, snapshots, testbeds, benchmarks, changesets, lockfiles, and translated docs out of the count', () => {
  for (const path of [
    'packages/e2e/tests/unit/config.test.ts',
    'packages/web/src/locator.test.ts',
    'apps/testbed/tests-agent/login.e2e.ts',
    'apps/testbed/src/app.tsx',
    'apps/desktop-testbed/src/main.ts',
    'apps/web-benchmark/src/page.tsx',
    'apps/mobile-benchmark/src/App.tsx',
    'apps/dom-conformance/src/run.ts',
    'apps/testbed/tests/visual.e2e.ts-snapshots/home.png',
    'packages/e2e/schema/fixtures/report.json',
    '.changeset/fix-thing.md',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'docs/ja/community-packages.mdx',
    'docs/zh/reference/config.mdx',
  ]) {
    assert.equal(isExcluded(path), true, path);
  }
  for (const path of ['packages/e2e/src/run/fixture.ts', 'packages/e2e/src/run/execute.ts', 'docs/guide.mdx', 'docs/ci/github.mdx', 'packages/web/pnpm-lock.yaml.md']) {
    assert.equal(isExcluded(path), false, path);
  }
});

test('sizes a mixed PR by its non-test lines', () => {
  const size = sizeOf([file('packages/e2e/src/a.ts', 50, 10), file('packages/e2e/tests/unit/a.test.ts', 400), file('pnpm-lock.yaml', 900, 200)]);
  assert.deepEqual({ total: size.total, counted: size.counted, label: size.label?.name }, { total: 1560, counted: 60, label: 'size:S' });
});

test('sizes a docs PR by its English lines', () => {
  const page = 'community-packages.mdx';
  const size = sizeOf([file(`docs/${page}`, 40, 20), file(`docs/ja/${page}`, 40, 20), file(`docs/zh/${page}`, 40, 20)]);
  assert.deepEqual({ total: size.total, counted: size.counted, label: size.label?.name }, { total: 180, counted: 60, label: 'size:S' });
});

test('applies no size label to a test-only or translation-only PR', () => {
  assert.equal(sizeOf([file('packages/e2e/tests/unit/a.test.ts', 400, 30)]).label, undefined);
  assert.equal(sizeOf([file('docs/id/migrate/espresso.mdx', 540)]).label, undefined);
  assert.equal(sizeOf([]).label, undefined);
});

test('puts each boundary in the right label', () => {
  const labels = [1, 49, 50, 149, 150, 399, 400, 999, 1000, 1999, 2000].map((lines) => sizeOf([file('src/a.ts', lines)]).label?.name);
  assert.deepEqual(labels, ['size:XS', 'size:XS', 'size:S', 'size:S', 'size:M', 'size:M', 'size:L', 'size:L', 'size:XL', 'size:XL', 'size:XXL']);
});

test('keeps every size label description within GitHub limits', () => {
  for (const label of SIZE_LABELS) {
    const description = sizeDescription(label);
    assert.ok(description.length > 0 && description.length <= 100, `${label.name}: ${description.length} chars`);
  }
});
