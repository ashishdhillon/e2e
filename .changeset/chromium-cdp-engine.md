---
'@e2e-dev/web': minor
---

**Breaking:** `web()` now drives Chromium directly over CDP instead of through Playwright:

- `surfaceOf(context)` returns `undefined` for Chromium contexts (still returns `PlaywrightLiveSurface` on Firefox and WebKit).
- Unnarrowed Chromium locator queries collecting more than 50,000 candidate elements fail without retrying as `ENGINE_FAILURE`.

#### Migration

```diff
- web() // used surfaceOf(context) for Playwright Page / BrowserContext
+ web({ browser: 'firefox' }) // or 'webkit' when code needs surfaceOf(context)
```

See [surfaceOf](https://e2e.com/docs/reference/web#surfaceof).
