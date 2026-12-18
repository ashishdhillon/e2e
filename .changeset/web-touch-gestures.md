---
"@e2e-dev/web": patch
---

Send `longPress()`, `dragTo()`, `swipe()`, `check()`, `uncheck()`, and file-chooser taps in `setInputFiles()` as touch input under `web({ touchscreen: true })`, along with `screen.swipe()` and the agent's long presses, drags, and scrolls.

A touch `swipe()` scrolls in drags of at most 0.65 of the element, as on a device, and a touch `dragTo()` starts no HTML drag and drop. See [touchscreen](https://e2e.com/docs/reference/web#touchscreen).
