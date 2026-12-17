---
'@e2e-dev/web': patch
---

Fix `context.clock.pauseAt()` occasionally staying unpaused after a navigation when the browser clock ticked between replay calls, and clear any earlier `setFixedTime()` when pausing.
