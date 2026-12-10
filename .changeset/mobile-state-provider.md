---
'@e2e-dev/mobile': patch
---

Add an optional `DeviceProvider.storage` seam (`DeviceProviderStorage`: `get`, `set`, `clear`) and attempt-scoped dirty-state scrubbing lifecycle so mobile device providers can support `test.setup`, `session.save()`, `{ session }`, and `@e2e-dev/core` session state.
