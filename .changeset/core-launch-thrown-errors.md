---
'@e2e-dev/core': patch
---

Fix secret leaks in errors from `launch()` and its contexts, including window reads. Errors now omit raw causes and extra properties, redact screenshot paths, and replace custom codes that contain secrets.
