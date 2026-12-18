/**
 * How big a pull request is, for the `size:*` labels (`label.ts`). Counts
 * added plus deleted lines, excluding tests, fixtures, snapshots, testbeds,
 * benchmarks, changesets, lockfiles, and translated docs. A PR with zero
 * counted lines gets no size label.
 */

import { matchesGlob } from 'node:path';
import { DOCS_LANGUAGES } from '../docs-languages.ts';

export interface SizeLabel {
  name: string;
  /** Largest effective line count that still gets this label. */
  max: number;
  color: string;
}

export const SIZE_LABELS: readonly SizeLabel[] = [
  { name: 'size:XS', max: 49, color: '0e8a16' },
  { name: 'size:S', max: 149, color: '5ebd3e' },
  { name: 'size:M', max: 399, color: 'fbca04' },
  { name: 'size:L', max: 999, color: 'fe7d37' },
  { name: 'size:XL', max: 1999, color: 'd93f0b' },
  { name: 'size:XXL', max: Infinity, color: 'b60205' },
];

const EXCLUDED: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*.e2e.*',
  '**/tests/**',
  '**/tests-*/**',
  '**/__tests__/**',
  '**/__snapshots__/**',
  '**/*-snapshots/**',
  '**/fixtures/**',
  'apps/testbed/**',
  'apps/*-testbed/**',
  'apps/*-benchmark/**',
  'apps/dom-conformance/**',
  '.changeset/**',
  'pnpm-lock.yaml',
  'Cargo.lock',
  ...DOCS_LANGUAGES.map((language) => `docs/${language}/**`),
];

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
}

export interface Size {
  total: number;
  counted: number;
  label: SizeLabel | undefined;
}

/** GitHub label description for `label` (within GitHub's 100-character limit). */
export function sizeDescription(label: SizeLabel): string {
  const bound = label.max === Infinity ? '2,000+' : `Up to ${label.max.toLocaleString('en-US')}`;
  return `${bound} changed lines, excluding tests, fixtures, testbeds, translated docs, and lockfiles`;
}

/** Whether a path is left out of the count. */
export function isExcluded(path: string): boolean {
  return EXCLUDED.some((glob) => matchesGlob(path, glob));
}

/** Sizes a PR by its counted lines; returns no label when every changed file is excluded. */
export function sizeOf(files: readonly ChangedFile[]): Size {
  const lines = ({ additions, deletions }: ChangedFile) => additions + deletions;
  const total = files.reduce((sum, file) => sum + lines(file), 0);
  const counted = files.filter(({ filename }) => !isExcluded(filename)).reduce((sum, file) => sum + lines(file), 0);
  if (counted === 0) return { total, counted, label: undefined };
  const label = SIZE_LABELS.find(({ max }) => counted <= max);
  if (label === undefined) throw new Error(`no size label for ${counted} lines`);
  return { total, counted, label };
}
