---
'@e2e-dev/web': patch
---

Fix hosted browsers leaking when a `BrowserProvider` lease arrives after its request was cancelled or has an `id` but no usable `cdpEndpoint`: `release()` now gets a signal of its own with a 30 second budget, and the error names a lease it could not release.

A worker slot whose `acquire()` never answers no longer keeps the other slots' browsers leased after a failed or cancelled run: they are released at once, and `request.signal` now also aborts for the slots still waiting when another slot fails.

`acquire()` failing with a `ConfigurationError` such as `INVALID_CONFIG` now keeps that code instead of `ENGINE_FAILURE`.
