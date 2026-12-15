---
"@e2e-dev/web": patch
---

Fix element boxes inside scaled iframes to match where elements are drawn, and drop boxes for iframes that aren't drawn as an upright, unmirrored rectangle instead of acting at the wrong coordinates.

Where an iframe has no box, `boundingBox()` returns `null` and `tap({ position })`, `click({ position })`, and `locator.screenshot()` fail with `LOCATOR_NOT_FOUND`, while plain `tap()` and `click()` still work; see [`frameLocator`](https://e2e.com/docs/reference/web#framelocator) for per-browser rules.
