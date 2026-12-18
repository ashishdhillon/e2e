---
'@e2e-dev/web': patch
---

Speed up pointer actions on Chromium when elements or their ancestors run paint-only CSS animations such as `color`, `background-color`, or `box-shadow`, while keeping full stability checks for geometric, `opacity`, `filter`, and SVG hit-region animations.
