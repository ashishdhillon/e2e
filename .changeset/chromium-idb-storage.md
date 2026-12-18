---
'@e2e-dev/web': patch
---

Preserve invalid `Date` values, sparse array holes, shared `ArrayBuffer` references, and typed-array view offsets in Chromium `context.storage` snapshots, bump the serialized storage envelope to `version: 2` (while continuing to read `version: 1` snapshots), and keep those snapshots restorable through Playwright contexts.
