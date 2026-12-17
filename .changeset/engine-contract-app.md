---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Remove the target app from the engine contract: engine factories check their own `app`, and handles declare `baseUrl`.

#### Migration

```diff
  export function kiosk(options: { app: { url: string } }) {
+   const base = normalizeBaseUrl(options.app.url);
    return defineEngine({
      name: 'kiosk',
      version: '1.0.0',
      platform: 'kiosk',
+     appIdentity: base.origin + base.basePath,
-     validate(app) { if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', 'kiosk needs app.url'); },
-     async start({ app }) {
+     async start() {
        return {
-         launch: async ({ basicAuth }) => openHandle(app.base.href, basicAuth),
+         launch: async () => openHandle(base.href), // the handle sets baseUrl
          dispose: async () => {},
        };
      },
    });
  }
```

- `validate`, `EngineApp`, `EngineAppDeclaration`, `EngineBasicAuth`, `EngineValidateOptions`, and `EngineValidateResult` are removed. `provision`, `start`, `doctor`, and `launch` no longer receive `app` or `basicAuth`.
- Add `validateOverrides(overrides)` to check per-client `overrides` before a launch starts anything.
- A handle may declare `baseUrl`, which keys the replay cache and saved sessions without a target `identity`, and `allowPixels: false` to keep its screenshots from the agent.
- A snapshot may set `withheld` to keep a screen from the agent, the trace, and failure evidence.

See [App](https://e2e.com/docs/reference/engine#app).
