---
'@e2e-dev/web': patch
---

Fix Chromium `context.route()` and `screen.route()` CORS preflight handling and configured header forwarding across route-fulfilled redirects.

Unmatched CORS preflight requests now pass through to the server with their original `Access-Control-Request-Headers` and `Access-Control-Request-Method` headers intact, and configured request headers are kept when a route fulfills with a 3xx redirect.
