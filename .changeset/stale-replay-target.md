---
'@e2e-dev/core': patch
'e2e': patch
---

Fix cached `agent.act()` retries so a replacement can't take the place of a
control replay matched by test ID or whose observed placeholder changed.
