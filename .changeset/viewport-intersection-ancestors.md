---
"@e2e-dev/electron": patch
---

Fix `toBeInViewport()` misreporting visibility inside scaled, rotated, or clipping `<body>`/`<html>` ancestors, `display: contents` wrappers, and `position: fixed` elements clipped by an ancestor with a transform, filter, or containment.

Clipping now follows each ancestor as drawn, approximated by the drawn bounding rectangle for 3D transforms and non-right-angle rotations that clip both axes.
