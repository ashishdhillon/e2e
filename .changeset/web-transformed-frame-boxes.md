---
"@e2e-dev/web": patch
---

Fix `tap({ position })` and `click({ position })` hitting the wrong point inside a rotated, scaled, or mirrored iframe.

In a scaled iframe they now hit the element where it shows. In a rotated or mirrored one they fail with `LOCATOR_NOT_FOUND` instead, as does `locator.screenshot()`, and `boundingBox()` returns `null`, while plain `tap()` and `click()` still work.
