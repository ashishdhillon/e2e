---
'@e2e-dev/web': patch
---

Fix Chromium screenshot retries across mid-navigation frame resets, make concurrent session disposal wait for teardown without rethrowing prior failures, keep idle video recordings fed during long static stretches, and include the underlying network cause in HTTP(S) CDP connection errors.
