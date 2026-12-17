---
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
---

Fix `screen.back()`, `screen.forward()`, and `screen.reload()` failing intermittently when called right after a navigation.
