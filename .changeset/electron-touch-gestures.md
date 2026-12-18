---
"@e2e-dev/electron": patch
---

Send touch input for `longPress()`, `dragTo()`, `swipe()`, `check()`, `uncheck()`, `screen.swipe()`, and file-chooser taps in `setInputFiles()` with `electron({ touchscreen: true })`.

Touch input on an element waits until the element stops moving. A touch `swipe()` lifts the finger while it still moves, so content can coast past `distance`, and a `distance` above `0.65` splits into equal drags that each take `duration`.

See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).
