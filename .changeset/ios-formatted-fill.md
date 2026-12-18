---
'@e2e-dev/mobile': patch
---

Fix `fill()` and `clear()` on prefilled fields when the iOS simulator has no hardware keyboard service. The iOS runner also waits between digits in `fill()` so live phone and currency formatters have time to apply each edit.
