---
"@e2e-dev/web": patch
---

Fix `check()` and `uncheck()` failing with `ENGINE_FAILURE` when a native checkbox or radio's `change` handler closes its popup tab.

The action now succeeds when the control reaches the wanted state before the tab closes, and fails with `ACTION_FAILED` if the click is cancelled or a `change` handler reverts the control.
