---
"@e2e-dev/web": patch
---

Fix element boxes inside scaled iframes to match where elements are drawn, and drop boxes for iframes that aren't drawn as an upright, unmirrored rectangle instead of acting at the wrong coordinates.

Where an iframe has no box, `boundingBox()` returns `null` and `tap({ position })`, `click({ position })`, and `locator.screenshot()` fail with `LOCATOR_NOT_FOUND`. Plain `tap()` and `click()` still work except on an element in a frame turned inside a transformed `preserve-3d` element, where they can fail with `ACTION_FAILED` on Chromium. See [`frameLocator`](https://e2e.com/docs/reference/web#framelocator) for per-browser rules.
