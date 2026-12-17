---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Move the app under test from the target's `app` into the engine factory, and start the app as a `server()` service instead of a target `command`.

#### Migration

```diff
- import type { E2EConfig } from 'e2e';
+ import { defineConfig, server } from 'e2e';

- export default {
+ export default defineConfig({
+   services: {
+     app: server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)] }),
+   },
    targets: [{
-     engine: web({ viewport }),
-     app: {
-       url: 'http://127.0.0.1:0',
-       command: { executable: 'pnpm', args: ['dev', '--port', '{port}'] },
-       identity: 'shop',
-     },
+     engine: web({ viewport, app: { service: 'app' } }),
+     identity: 'shop',
    }],
- } satisfies E2EConfig;
+ });
```

- **Engine factories**: `web({ app: { url | service, basicAuth, permissions } })`, `mobile({ platform, app: { bundleId, appPath, launchArguments, permissions, linkBase } })`, `desktop({ app: { bundleId, appPath, launchArguments } })`, and `electron({ app: { appPath, launchArguments } })`. A target with an `app` key fails with `INVALID_CONFIG` and names the factory to move it to.
- **`server()`**: a service that spawns a process, polls it until it answers 200-499, and yields `{ url, port }`. Without `port`, each run picks a free one, so two runs of one config never collide, while the targets of one run share one process. `args` and `env` can be functions of `{ port }`, and `needs` passes typed dependency service values to `env`. `reuseExisting` needs a fixed `port`. The process group stops after the engines, and a forced Ctrl-C kills it at once.
- **Target `command` and `readyUrl`**: removed. Both fail with `INVALID_CONFIG` that points at `server()`.
- **`app: { service }`**: starts the named service (even with `autoStart: false`) and its transitive `needs` for any selected target whose engine opens it, and exposes it on `services`. `defineConfig` checks the service name and that it yields `{ url: string }`.
- **`environment`**: defaults to `test` and is no longer inferred from the app's host. Set `environment: 'staging'` or `'production'` on a target that runs against a deployed app.
- **`app.basicAuth.password`**: takes a plain string of at least 6 characters, not `secrets.get()`. `web()` redacts it, and the base64 `Authorization` token, without a `secrets` entry. Engines can declare their own `redactions`.
- **Replay cache and sessions**: entries key on the target's `identity`, else the engine's app identity (`service:<name>` for a served app, the bundle id for a device app), else the origin and base path of the engine's URL. A served app keeps its entries when its port changes.
- **Reports**: target records carry `appIdentity` and no longer `baseOrigin`, and `e2e merge-reports` refuses shards that ran one target against different apps.
- **`agent.assert` evidence**: a screenshot is kept only when the executor observed the screen before its verdict.
- **`@e2e-dev/core`**: `launch()` and `prepare()` take `identity` and `environment` in place of `app`: `launch(web({ app: { url } }))`.
- **`e2e mcp`**: `open_session` has no `app` argument. Pass the app in the engine's options: `{engine: {package: "@e2e-dev/web", options: {app: {url}}}}`. Sessions on one config file share each service they need, and the summary lists them.

See [`server()`](https://e2e.com/docs/reference/config#server) and [The app under test](https://e2e.com/docs/reference/config#the-app-under-test).
