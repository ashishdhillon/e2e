---
"@e2e-dev/electron": patch
---

Fix `check()`, `uncheck()`, locator `press()`, and `click({ modifiers })` failing with `ACTION_FAILED` when the action closes its own window while the app stays open; any click or tap that closes its window succeeds the same way.

Actions still fail with `ACTION_FAILED` if the app is quitting or if `check()` or `uncheck()` leaves the control unchanged.
