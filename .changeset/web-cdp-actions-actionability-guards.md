---
'@e2e-dev/web': patch
---

Fix Chromium shadow-slot hit-testing, `display: contents` layout/scrolling, `.sr-only` checkbox rounding, offscreen `dragTo()`, and `scrollTo()` container settling.

Slotted shadow DOM controls, `display: contents` hosts and text nodes, `.sr-only` checkboxes, offscreen HTML5 drag targets, and snap-scrolling or row-unmounting `scrollTo()` containers now resolve and settle reliably.
