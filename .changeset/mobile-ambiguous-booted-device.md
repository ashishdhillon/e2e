---
'@e2e-dev/mobile': minor
---

**Breaking:** Require `device` or `--device` (`E2E_DEVICE`) in CI when more free booted devices match than this run's worker slots (`min(workers, runnable work units)`), failing with `INVALID_CONFIG` and listing each matching device.

Local runs without `device` now log each selected device's ID alongside its name and list any other free booted devices.

#### Migration

Set `device` on the mobile target or pass `--device` (`E2E_DEVICE`) in CI jobs that boot multiple devices:

```diff
  targets: [{
    name: 'ios',
-   engine: mobile({ platform: 'ios' }),
+   engine: mobile({ platform: 'ios', device: process.env.E2E_IOS_DEVICE }),
  }]
```
