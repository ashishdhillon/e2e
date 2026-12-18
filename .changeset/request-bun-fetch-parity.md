---
'e2e': patch
---

Fix `request` on Bun to send `text/plain;charset=UTF-8` for string bodies unless you set a content type. `response.url` omits the fragment, including after redirects.
