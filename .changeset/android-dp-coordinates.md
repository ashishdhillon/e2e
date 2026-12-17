---
'@e2e-dev/mobile': minor
---

**Breaking:** Change Android coordinates in `mobile()` from physical pixels to density-independent pixels (dp) by default.

Element boxes, `screen.viewport()`, screenshot `clip` rectangles, points, `context.unstable_raw`, and `unstable_deviceSession()` now use dp on Android, matching iOS points.

#### Migration

Set `coordinates: 'px'` on `mobile()` to keep physical pixels. Revyl Android and daemons older than agent-device 0.21.47 require it.

```diff
  targets: [{
    name: 'android',
-   engine: mobile({ platform: 'android' }),
+   engine: mobile({ platform: 'android', coordinates: 'px' }),
  }]
```

To adopt dp on Android:

- Divide hard-coded Android points and `clip` rectangles by the display density (for example, 2.625 on a 420 dpi device).
- Regenerate Android `toHaveScreenshot` baselines with `e2e run --update-snapshots`, because the default `scale: 'css'` saves them at the smaller dp size unless you set `scale: 'device'` to keep native resolution.
- Re-record Android agent steps that tap or swipe at a point.

**Custom `DeviceProvider`:** remove `coordinateUnit` and `coordinateDensity` from `lease.client` (`DeviceClientConfig` and startup reject both on iOS and Android) and set `mobile({ platform: 'android', coordinates: 'px' })` instead. Built-in providers set neither key.

See [coordinates](https://e2e.com/docs/reference/mobile#coordinates).
