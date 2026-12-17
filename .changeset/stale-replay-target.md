---
'@e2e-dev/core': patch
'e2e': patch
---

Fix cached `agent.act()` retries so a same-named replacement can't take the
place of a control with a different test ID or observed placeholder. A retry
can stop when an unnamed control remounts with a new test ID.
