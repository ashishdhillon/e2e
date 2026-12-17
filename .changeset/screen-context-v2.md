---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Open the app explicitly with `app.open()` or `screen.navigate()`: a screen read or action before it, or after `app.close()`, fails with `APP_NOT_OPEN`.

The `app` fixture and `context.app` now share one `App` type. Passing a string to `app.open()` throws `INVALID_ARGUMENT`.

Screenshots, downloads and manual recordings from the `launch` fixture now live under `contexts/<name>/` in the attempt directory. Read the path from the report. Closing the context keeps these files available.

Import `Context` and `WindowContext` from `e2e` for test contexts. Use `LaunchFixture` and `TestLaunchOptions` for the test fixture. Standalone `ContextOptions` comes from `@e2e-dev/core`.

#### Migration

| Removed from `App` | Use instead |
| --- | --- |
| `app.open(path)` | `screen.navigate(path)` on web or mobile |
| `app.restart()` | `app.open({ restart: true })` |
| `app.clearState()` | `await context.storage.clear()`, then `await app.open()` |
| `app.back()` | `screen.back()` on web, Electron, or mobile |
| `app.screenshot()` | `screen.screenshot()` |
| `app.startRecording()`, `app.stopRecording()` | `screen.startRecording()`, `screen.stopRecording()` |
| `app.baseUrl` | `app.baseUrl` on `WebApp` only |

Reports use the new method names. Electron and desktop reject `screen.navigate()` with `UNSUPPORTED_CAPABILITY`. Desktop also rejects `screen.back()`.

```diff
- test('saves a draft', async ({ screen }) => {
-   await screen.getByRole('button', 'Save').tap();
+ test('saves a draft', async ({ app, screen }) => {
+   await app.open();
+   await screen.getByRole('button', 'Save').tap();
  });
```

- **Storage**: a test's `context` has `storage` too. `context.storage.set()` and `clear()` close the app and leave it closed: call `app.open()` after them.
- **Keyboard**: `screen.keyboard.type()` and `press()` refuse a `Secret` with `POLICY_DENIED` on every engine.
- **Downloads**: a download from `context.waitForDownload()` has no `absolutePath`; `path` is absolute.

#### `@e2e-dev/core`

After `launch()`, open the app with `context.app.open()` or navigate on its screen.

```diff
  await using context = await launch(web({ app: { url } }));
- await context.app.open('/login');
+ await context.screen.navigate('/login');
```

Use `screen.tapAt(point)` for absolute coordinates. For a tap inside a container, use `locator.tap({ position: point })`. Locators no longer have `tapAt` or `doubleTapAt`. Use the parent screen for viewport operations outside a frame.

`context.screens()` returns a stable object for each physical window. After an app restart the old window stays closed and `context.screen` follows the new one. Compare two listed windows by identity and use `context.screen` for calls that should follow restarts. Build combined locators from the same screen object.

Use `ScreenScreenshotOptions` for `screen.screenshot()` and `ScreenshotAssertionOptions` for `expect(screen).toHaveScreenshot()`.
