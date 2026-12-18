---
'@e2e-dev/web': patch
---

Enforce Chromium CSS `interactivity: inert`, ancestor iframe actionability, and async focus-redirect guards on `fill()` and `selectOption()`.

Direct form mutations now reject controls inside hidden, zero-size, or inert ancestor iframes (including iframes hidden asynchronously during focus), honor CSS `interactivity: inert` across flat-tree ancestors, and drain chained focus-handler microtasks before inserting or clearing text.
