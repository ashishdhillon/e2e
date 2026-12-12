---
'@e2e-dev/mobile': patch
---

Mobile device providers can implement `storage` to let tests reuse a signed-in session and clear app data before the next test.

```ts
const provider: DeviceProvider = {
  ...cloudDevices(options),
  storage: { get, set, clear },
};
```

[Hosted devices](https://e2e.com/docs/mobile#hosted-devices)
