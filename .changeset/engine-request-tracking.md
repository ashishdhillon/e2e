---
'@e2e-dev/core': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Add optional request tracking to the engine contract (`requests` on `Engine`, `trackRequests` on `EngineLaunchOptions`, and the `request` `EngineEvent` including `kind: 'untracked'`). This is an optional engine API that currently only the Chromium `@e2e-dev/web` engine implements.

```ts
const engine = defineEngine({
  name: 'my-engine',
  version: '1.0.0',
  platform: 'web',
  requests: true,
  async start() {
    return {
      async launch(options) {
        if (options.trackRequests) {
          options.onEvent?.({ type: 'request', kind: 'navigation', url: 'http://localhost:3000/pricing' });
        }
        return { async dispose() {} };
      },
      async dispose() {},
    };
  },
});
```

See [Events](https://e2e.com/docs/reference/engine#events).
