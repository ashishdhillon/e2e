---
'@e2e-dev/web': patch
'@e2e-dev/smol': patch
---

Bump `playwright-core` to 1.66.0 (Chromium 160, Firefox 162, WebKit 27.2) and `ws` to 8.23.3. `@e2e-dev/smol` boots the matching `mcr.microsoft.com/playwright:v1.66.0-noble` image.

A cookie set with a `url` now gets the RFC 6265 default path, the URL's directory without its final slash: `https://example.com/api/login` sets path `/api`, not `/api/`. Pass `domain` and `path` to choose another scope.
