---
'@e2e-dev/web': patch
---

Fix Chromium `context.setCookies()` to keep explicit `secure` values on URL-form cookies and reject `sameSite: 'None'` without an effective `secure: true` flag with `INVALID_ARGUMENT`.
