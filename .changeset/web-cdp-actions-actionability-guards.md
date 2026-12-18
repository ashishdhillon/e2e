---
'@e2e-dev/web': patch
---

Fix Chromium actionability, `fill()`, `dragTo()`, `scrollTo()`, selector validation, and form-shadowed DOM interactions.

Shadow DOM slotted controls, `display: contents` elements, `.sr-only` checkboxes, `interactivity: inert` controls, hidden or modal-blocked iframes, offscreen drag targets, snap-scroll containers, async focus redirects, and named `<form>` inputs shadowing DOM properties now behave reliably.
