---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` failing with `LOCATOR_NOT_FOUND` when a repeated control inside a list row shifts or remounts before an action lands.
