---
"@e2e-dev/electron": patch
---

Add `electron({ touchscreen: true })` to emulate a touchscreen in every window and every frame of an Electron app.

`tap()`, `doubleTap()`, `screen.tapAt()`, and `screen.doubleTapAt()` send touch input, while `click()`, `dblclick()`, `hover()`, `secondaryTap()`, `screen.mouse`, and the other pointer actions stay mouse input. On Electron 45 and newer, `navigator.maxTouchPoints` reads `1`; older releases read `0`.

```ts
export default defineConfig({
  targets: [{ name: 'electron', engine: electron({ touchscreen: true }), app: { appPath: '.' } }],
});
```

See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).
