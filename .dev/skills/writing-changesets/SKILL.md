---
name: writing-changesets
description: Write clear, user-facing `.changeset/*.md` entries for `CHANGELOG.md` and GitHub release notes. Use whenever adding, editing, or reviewing a changeset.
metadata:
  internal: true
---

# Writing changesets

Changesets go straight into `CHANGELOG.md` and GitHub release notes. Write for a developer upgrading packages and skimming 30 bullets, not someone reading the diff.

## When and how to bump

- Add `.changeset/<short-slug>.md` for any user-visible change to a published package under `packages/`. Skip for `apps/`, docs-only edits, CI, tests, or internal refactors.
- Split into separate files when two packages changed for different audiences. Never put `**Breaking:**` on a package that didn't break.
- **`0.x` bump rules** (enforced by `pnpm check`):
  - Feature, fix, improvement, or dependency bump: `patch`.
  - Breaking change: `minor`, opening with `**Breaking:**`.
  - Maintainer-called milestone release: `minor` or `major`, opening with `**Release:**`.
  - Fixed groups (`e2e` + `@e2e-dev/core`, `@e2e-dev/desktop` + platform packages): list only the packages whose changelog should show the entry.

## Sibling peer dependencies

- When adding a runtime import from `e2e/engine` or `@e2e-dev/core/engine`, check that the peer's minimum release exports it. Raise the minimum if needed.
- Use a published version or the next version from `pnpm changeset status`. Run `pnpm check:peer-ranges` with release tags available.
- If the new range drops a supported `0.x` minor, give the dependent a `minor` changeset starting with `**Breaking:**`. For example, if mobile drops support for `e2e` 0.21.x, bump mobile and show how to upgrade the runner under `#### Migration`.

## What to write

- **Only user-visible surfaces.** Name the exact public function, option, CLI flag, or **public** error code in backticks up front. Never leak internal helper names, internal engine error codes (e.g. write the `ACTION_FAILED` error users catch, not internal `NOT_ACTIONABLE`), or how the fix works under the hood.
- **One crisp lead sentence** starting with an imperative verb (`Add`, `Fix`, `Change`, `Remove`, `Deprecate`, `Update`, `Bump`), right after `**Breaking:** ` when breaking.
- **Keep it short and natural** (plain English, straight quotes, no em/en dashes, run [unslop](../../../.claude/skills/unslop/SKILL.md); headings inside a changeset start at `####`):
  - Bug fix: 1-2 sentences.
  - New feature: 1 sentence + short copy-pastable example + docs link (`https://e2e.com/docs/...`).
  - Breaking change: 1 sentence + `#### Migration` `diff` block.
  - Dependency bump: 1 line.

## Examples

Bug fix:

```markdown
---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `filter({ has })` and `or()` mixing screens when combining `screen.locator()` with another locator.

Actions stay on the locator's own screen, and combining locators from different screens now fails with `INVALID_LOCATOR`.
```

New feature:

````markdown
---
'e2e': patch
'@e2e-dev/core': patch
---

Add `snapshotPathTemplate` in `e2e.config.ts` to customize where `toHaveScreenshot` saves baselines.

```ts
export default defineConfig({
  snapshotPathTemplate: '__screenshots__/{testFilePath}/{arg}-{target}{ext}',
});
```

See [snapshotPathTemplate](https://e2e.com/docs/reference/config#snapshotpathtemplate).
````

Breaking change:

````markdown
---
'@e2e-dev/web': minor
---

**Breaking:** Fail `context.back()`, `context.forward()`, and `app.back()` with `ACTION_FAILED` when the tab has no history entry in that direction instead of succeeding without navigating.

#### Migration

Remove calls that relied on the silent no-op, or navigate explicitly:

```diff
  const popup = await context.waitForPopup(() => screen.getByText('Open').click());
- await context.back();
+ await context.goto('/');
```
````

In review, flag only missing changesets, wrong `0.x` bumps, internal details/error codes leaked to users, missing examples for new/breaking APIs, or `**Breaking:**` attached to an unaffected package.
