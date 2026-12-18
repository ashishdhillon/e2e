---
'@e2e-dev/web': patch
---

Speed up `screen.scrollUntilVisible()` on Chromium by skipping redundant pointer moves on continuation viewport swipes when the pointer already rests at the viewport center with no button held.
