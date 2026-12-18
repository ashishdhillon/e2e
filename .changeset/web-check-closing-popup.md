---
"@e2e-dev/web": patch
---

Fix `check()`, `uncheck()`, and `tapAt()` failing when the action closes its own popup tab.

On Chromium and WebKit, `check()` and `uncheck()` now succeed when a native checkbox or radio reaches the wanted state before its popup tab closes, and fail with `ACTION_FAILED` if the click is cancelled or reverted. `tapAt()` now treats a click that closes its popup tab as done across Chromium, Firefox, and WebKit, while actions on Chromium whose tab closed before the first input went out still fail instead of silently succeeding.
