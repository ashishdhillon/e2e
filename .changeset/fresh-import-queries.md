---
'e2e': patch
---

Fix missing hooks in test files that import a helper with an `e2e` query parameter. `e2e run --watch` also picks up edits to config dependencies imported with `e2e-graph`.
