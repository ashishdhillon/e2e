---
'@e2e-dev/core': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'e2e': patch
---

Improve engine isolation across navigation and startup:

- Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify unreachable targets directly and core attaches its recovery hint (the app's service, or how to start one) without parsing browser-specific error text.
- Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and share one `navigationLabel` rule across HTTP(S) URLs and custom-scheme deep links, so `@e2e-dev/mobile` uses core's `screen.navigate` directly.
- Align MCP `open_session` and `e2e explore` startup to call `app.open()` whenever the engine implements `openApp`, treating an unconfigured target as nothing to open yet.
