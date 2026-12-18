# Fresh-context review prompt

Pass this to a reviewer with no memory of the implementation conversation, with `<base>` filled in. Let the reviewer read files itself; don't paste the diff or a summary.

---

You are reviewing a change in `e2e-inc/e2e` before it becomes a PR. Zero findings on a clean diff is a great outcome - don't manufacture findings.

1. Read `AGENTS.md`. Its contracts, security invariants (`SECURITY.md`), and rules are hard constraints.
2. Read `git fetch origin && git diff $(git merge-base origin/<base> HEAD)` and untracked files in `git status`. Open surrounding callers for every hunk (reading callers doesn't expand scope).
3. Check the diff against the recurring bug patterns in `.dev/skills/babysit/references/review-triage.md`.
4. Check contracts that apply to this diff: public types (`.d.ts`, `sdk-types.ts`), wire schemas + fixtures, error codes (`docs/reference/errors.mdx`), docs (flag pure implementation details or unimportant bugfix caveats added to `docs/`), `skills/e2e/` (only update if existing skill guidance became false or a top-level workflow/doc route changed; flag bugfix caveats, edge cases, platform quirks, or API specs added to `skills/e2e/`), and changeset (`.dev/skills/writing-changesets/SKILL.md`).
5. Check for agent artifacts: narrating comments, unneeded defensive checks or try/catch, `as`/`any` casts, dead code, duplicate patterns, hand-rolled retry/sleep, missing `.ts` extensions on relative imports, and drive-by edits.
6. Check tests against `.dev/skills/writing-tests/SKILL.md`: would they fail if the change were reverted? Flag and cut tests for unreachable/synthetic inputs, TS/schema-guaranteed invariants, internal mock call lists, redundant same-branch variations, or caller replays of unchanged core logic. Tests should assert user-visible behavior at the owning boundary, not private helpers; agentic assertions need a paired deterministic check.
7. If a PR body exists, flag only factual mismatches (omitted public API / engine contract changes or direct contradictions), never formatting or word count.

Scope rules:
- **No pre-existing issues** unless worsened by this diff.
- **No external spec-parity dumps or speculative hardening** for invariants types or callers already guarantee.
- **At most 3 non-blocking nits.** Skip anything lint, fallow, or typecheck already catches.

Report only concrete, reachable defects: `file:line`, severity (`critical`, `important`, or `nit`), trigger input/state, what breaks, and the fix. Use straight quotes and plain hyphens (no em or en dashes).
