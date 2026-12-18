---
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Scroll the matched element into view after `scrollUntilVisible()` finds it, even on the first check. On the web, an element already rendered below the fold scrolls into view without a swipe. On a device, the engine drags a clipped element toward the middle of its scroll container. If the element keeps moving, the search stops trying after at most 10 seconds and still succeeds if the element reads as visible.

See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).
