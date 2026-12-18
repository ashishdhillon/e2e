---
'@e2e-dev/mobile': patch
'@e2e-dev/core': patch
---

Fix `locator.tap()` and `screen.tapAt()` reporting success when a tap hits the iOS keyboard or its Globe and Dictate buttons. Covered taps now fail with `ACTION_FAILED` and suggest dismissing the keyboard or scrolling.
