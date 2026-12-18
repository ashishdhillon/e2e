/**
 * Maps a pull request's changed paths to `area:*` labels (`label.ts`).
 * Keeps PR rows scannable by ignoring lockfiles, changesets, changelogs, and
 * workspace-wide manifest bumps, and avoiding adding `area:runner` or
 * `area:core` solely from test files when a more specific sub-area matched.
 */

import type { LabelSpec } from '../github/client.ts';

export const AREA_LABELS: readonly LabelSpec[] = [
  { name: 'area:web', color: '1d76db', description: 'Web engine (@e2e-dev/web)' },
  { name: 'area:mobile', color: '0e8a16', description: 'Mobile engine (@e2e-dev/mobile)' },
  { name: 'area:desktop', color: '006b75', description: 'Desktop engine (@e2e-dev/desktop and native driver)' },
  { name: 'area:electron', color: '47848f', description: 'Electron engine (@e2e-dev/electron)' },
  { name: 'area:dom', color: '0052cc', description: 'DOM semantics (@e2e-dev/dom)' },
  { name: 'area:core', color: '5319e7', description: 'Core engine contract and runtime (@e2e-dev/core)' },
  { name: 'area:agent', color: '1d76db', description: 'Agent loop, model protocol, and planning' },
  { name: 'area:cache', color: 'f9d0e7', description: 'Action cache recording, replay, and relocation' },
  { name: 'area:cli', color: '5319e7', description: 'e2e CLI commands and flags' },
  { name: 'area:mcp', color: 'c5def5', description: 'MCP server and session tools' },
  { name: 'area:reporting', color: '006b75', description: 'Reporters, traces, HTML report, and GitHub comments' },
  { name: 'area:runner', color: 'c2e0e2', description: 'Test runner, SDK, config, and expect (e2e)' },
  { name: 'area:integrations', color: 'fbca04', description: 'Cloud providers and third-party integrations' },
  { name: 'area:docs', color: '0075ca', description: 'Docs site, READMEs, examples, and agent skills' },
  { name: 'area:ci', color: 'bfd4d2', description: 'GitHub workflows, scripts, and contributor tooling' },
];

const AREA_BY_NAME = new Map(AREA_LABELS.map((label) => [label.name, label]));

const IGNORED_PATH = /^(?:\.changeset\/|pnpm-lock\.yaml$|Cargo\.lock$|packages\/[^/]+(?:\/npm\/[^/]+)?\/CHANGELOG\.md$)/u;
const PACKAGE_MANIFEST = /^packages\/[^/]+(?:\/npm\/[^/]+)?\/package\.json$/u;
const PACKAGE_README = /^packages\/[^/]+\/README\.md$/u;

const DIRECT_PACKAGES: Readonly<Record<string, string>> = {
  web: 'area:web',
  mobile: 'area:mobile',
  desktop: 'area:desktop',
  electron: 'area:electron',
  dom: 'area:dom',
  github: 'area:reporting',
  'html-reporter': 'area:reporting',
};

const APP_AREAS: Readonly<Record<string, string>> = {
  'web-benchmark': 'area:web',
  'mobile-benchmark': 'area:mobile',
  'desktop-testbed': 'area:desktop',
  'electron-testbed': 'area:electron',
  'dom-conformance': 'area:dom',
  'argent-testbed': 'area:integrations',
  testbed: 'area:runner',
};

/** Whether `name` is one of the managed `area:*` labels. */
export function isAreaLabel(name: string): boolean {
  return AREA_BY_NAME.has(name);
}

/** Classifies a single file path within `packages/core/`. */
function coreSubArea(rest: string): string | 'fallback' {
  if (rest.startsWith('src/agent/')) return 'area:agent';
  if (rest.startsWith('src/cache/')) return 'area:cache';
  if (rest.startsWith('src/')) return 'area:core';
  return 'fallback';
}

/** Classifies a single file path within `packages/e2e/`. */
function e2eSubArea(rest: string): string | 'fallback' {
  if (rest.startsWith('src/cli/')) return 'area:cli';
  if (rest.startsWith('src/mcp/') || rest === 'src/mcp-command.ts' || rest.startsWith('src/session-tools/') || rest === 'server.json') {
    return 'area:mcp';
  }
  if (rest.startsWith('src/agent/')) return 'area:agent';
  if (rest.startsWith('src/report/') || rest === 'src/reporters.ts') return 'area:reporting';
  if (rest.startsWith('src/') || rest.startsWith('schema/')) return 'area:runner';
  return 'fallback';
}

/** Computes the sorted `area:*` labels for a pull request's changed paths. */
export function areasOf(paths: readonly string[]): LabelSpec[] {
  const manifestBumps = paths.filter((path) => PACKAGE_MANIFEST.test(path)).length;
  const skipManifests = manifestBumps > 3;

  const matched = new Set<string>();
  let coreFallback = false;
  let coreSpecific = false;
  let e2eFallback = false;
  let e2eSpecific = false;

  for (const path of paths) {
    if (IGNORED_PATH.test(path)) continue;
    if (skipManifests && PACKAGE_MANIFEST.test(path)) continue;

    if (path === 'README.md' || PACKAGE_README.test(path) || path.startsWith('docs/') || path.startsWith('skills/') || path.startsWith('plugins/') || path.startsWith('examples/')) {
      matched.add('area:docs');
      continue;
    }

    if (path.startsWith('.github/') || path.startsWith('scripts/') || path.startsWith('.dev/')) {
      matched.add('area:ci');
      continue;
    }

    if (path.startsWith('crates/e2e-desktop-napi/')) {
      matched.add('area:desktop');
      continue;
    }

    if (path.startsWith('apps/')) {
      const app = path.slice('apps/'.length).split('/')[0];
      const area = app === undefined ? undefined : APP_AREAS[app];
      if (area !== undefined) matched.add(area);
      continue;
    }

    if (path.startsWith('packages/')) {
      const withoutPrefix = path.slice('packages/'.length);
      const slash = withoutPrefix.indexOf('/');
      if (slash === -1) continue;
      const pkg = withoutPrefix.slice(0, slash);
      const rest = withoutPrefix.slice(slash + 1);

      if (pkg === 'core') {
        const sub = coreSubArea(rest);
        if (sub === 'fallback') {
          coreFallback = true;
        } else {
          matched.add(sub);
          coreSpecific = true;
        }
        continue;
      }

      if (pkg === 'e2e') {
        const sub = e2eSubArea(rest);
        if (sub === 'fallback') {
          e2eFallback = true;
        } else {
          matched.add(sub);
          e2eSpecific = true;
        }
        continue;
      }

      matched.add(DIRECT_PACKAGES[pkg] ?? 'area:integrations');
    }
  }

  if (coreFallback && !coreSpecific) matched.add('area:core');
  if (e2eFallback && !e2eSpecific) matched.add('area:runner');

  return AREA_LABELS.filter(({ name }) => matched.has(name));
}
