---
'@e2e-dev/web': patch
---

Guard Chromium in-page DOM reads against `<form>` named-input shadowing and validate `nth=`/`visible=` selector values.

Element queries, observations, and node operations now read DOM properties through native prototypes when `<form>` inputs shadow them, and malformed `nth=` or `visible=` selector parts report value errors instead of unknown-engine errors.
