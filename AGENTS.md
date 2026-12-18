# AGENTS.md

`e2e` - an agentic end-to-end testing framework. pnpm monorepo, ESM only, TypeScript 7. See `CONTRIBUTING.md` for repo workflow and `SECURITY.md` for the full security model.

## Build and checks

Build first: downstream packages, integration tests, and `apps/` consume `dist/`.

```bash
pnpm build                                    # build packages/* (pnpm build:clean for --force)
pnpm check                                    # full gate: lint, dead code, typecheck, error codes, peer ranges, changesets, examples, plugins, docs
pnpm --filter <pkg> run test:unit             # targeted unit tests (packages/core changes also run packages/e2e)
pnpm --filter e2e exec vitest run <file>      # single test file against built dist
```

- Run `pnpm test`, `pnpm test:testbed`, `pnpm test:web-benchmark`, `pnpm test:dom`, `pnpm bench:ab`, `pnpm record:terminal`, and `pnpm microbench` as needed (see `package.json` and script/test headers for flags and golden update env vars).
- Inspect `e2e run --ai-trace` (`.e2e/ai-trace.json`) with `npx unbox-ai` (`.claude/skills/unbox-ai/SKILL.md`), never raw JSON.

## Non-obvious rules

- **Engine isolation**: `packages/core` and `packages/e2e/src/` never import engine packages (only `packages/e2e/src/cli/init/engines.ts` names them as scaffold text). Engines import `@e2e-dev/core/engine` (and `@e2e-dev/dom` for browser engines), never `@e2e-dev/core/lib/*`.
- **No implicit defaults**: targets require an explicit `engine`; built-in agents require an explicit `model`.
- **Contracts**: public API is emitted `dist/*.d.ts` + `packages/e2e/tests/types/sdk-types.ts`; wire schemas in `packages/e2e/schema/` update with valid/invalid fixtures; security invariants (`SECURITY.md`, fail closed) are enforced by `packages/e2e/tests/integration/agent-policy.test.ts`; user-facing behavior changes update English `docs/` (user-relevant edge cases in `docs/reference/`, leave `docs/<lang>/` to lag unless moving/deleting/renaming anchors; skip docs for pure implementation details or unimportant bugfix caveats); update `skills/e2e/` only when an existing rule, workflow, example, or doc route in the skill changes (never add bugfix caveats, edge cases, or API specs to `skills/`). Always target `main` (never `docs-live`); `e2e.com` deploys from `docs-live`, which syncs on npm releases and auto-cherry-picks release-independent docs fixes from `main`, so do not add `Available from <pkg> <version>` markers for unreleased APIs.
- **Code and tests**: relative imports use `.ts`; `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` are on; `fallow` flags dead exports (do not export helpers solely for tests); JSDoc on new functions, inline comments only for *why*. Every new or edited test must clear the pre-write gate in `.dev/skills/writing-tests/SKILL.md` (reachable regression, not already guaranteed by TS/lint/schemas, nearest owner, no synthetic or same-branch bloat). Agentic assertions must be model-portable (`toContain`) and paired with a deterministic locator check.
- **Benchmarks**: `apps/web-benchmark` and `apps/mobile-benchmark` commit `.e2e/cache/` for CI (`--strict-cache`); re-record and commit changes in the same PR. Keep scenario diffs minimal and never fix planted bugs.
- **Packaging and CI**: never reference retired names (`@e2edev/*`, `@e2e-dev/integrations`). User-visible `packages/*` changes need a `.changeset/` (`patch` on `0.x`; `minor` only for `**Breaking:**` or `**Release:**`; never hand-edit versions or `CHANGELOG.md`). Add new build/benchmark inputs to `.github/filters.yml`, pin actions by SHA, and never use workflow-level `paths:` filters.

## Workflow and skills

Work is done when verified against built packages, reviewed in a fresh context, green, threads handled, and labeled `Ready for Human Review` (never merge or approve; from a fork, comment `/ready`).

- `.dev/skills/ship-pr/SKILL.md` - checks, real-CLI verification, fresh-context self-review, open PR, then babysit.
- `.dev/skills/writing-pr/SKILL.md` - PR title (Conventional Commits, Linear id for team) and body (<=120 visible words, edit in place after pushes).
- `.dev/skills/writing-changesets/SKILL.md` - changeset bump rules and format.
- `.dev/skills/babysit/SKILL.md` - conflicts, CI, review triage, `Ready for Human Review`.
- `.dev/skills/authoring-docs/SKILL.md` - where facts go (guides, reference, `skills/`), shortening pass, reference shape, `docs-live` flow.
- `.dev/skills/writing-tests/SKILL.md` - pre-write test value gate, low-value catalog, retention bar, and test pruning workflow.
- `.dev/skills/pr-review/SKILL.md` / `pr-walkthrough` - automated and human PR reviews.

When a reviewer corrects the same mistake twice, encode it in types/structure, lint/tests, or a skill (in that order).
