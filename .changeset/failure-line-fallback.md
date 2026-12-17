---
'e2e': patch
'@e2e-dev/core': patch
---

Fix failed tests sometimes reporting the line of the `test()` declaration instead of the failing assertion.

`error.source` in `report.json` and the `Failed` summary now name the failing call when the error's stack does not reach the test file, such as an assertion that times out inside `test.step` or `toPass`.
