---
"@e2e-dev/web": patch
---

Add `web({ touchscreen: true })` to emulate a touchscreen in Chromium.

It turns on touch only and doesn't emulate a phone's viewport, user agent, or scale factor. `tap()`, `doubleTap()`, `screen.tapAt()`, and `screen.doubleTapAt()` send touch taps, while `click()`, `dblclick()`, `hover()`, `secondaryTap()`, `screen.mouse`, and the other gestures stay mouse input. Firefox and WebKit fail at config load with `UNSUPPORTED_CAPABILITY`.

```ts
export default defineConfig({
  targets: [{ name: 'web', engine: web({ touchscreen: true }), app: { url: 'http://localhost:3000' } }],
});
```

See [touchscreen](https://e2e.com/docs/reference/web#touchscreen).
