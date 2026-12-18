---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names.
