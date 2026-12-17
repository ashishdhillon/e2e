---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
---

**Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` into `web({ app })`, and ship engine contract 2.

Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. The runner and MCP `run_code` no longer inject `browser`, `device`, `electron` or `desktop`. User fixtures defined through `test.extend()` can still use those names.

#### Migration for tests and configs

```ts
// Before
test('exports a report', async ({ app, screen, browser }) => {
  await app.open('/reports');
  await browser.locator('#export').tap();
  await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});

// After
test('exports a report', async ({ screen, context }) => {
  await screen.navigate('/reports');
  await screen.locator('#export').tap();
  await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});
```

```ts
// Before: @e2e-dev/core launch()
await launch(web(), { app: { url: 'http://localhost:3000' }, onNotice: (message) => console.log(message) });

// After
await launch(web({ app: { url: 'http://localhost:3000' } }), {
  onEvent: (event) => {
    if (event.type === 'notice') console.log(event.message);
  },
});
```

- **`app.basicAuth`**: move `web({ basicAuth })` to `web({ app: { url, basicAuth: { username, password } } })` (`WebBasicAuth` is removed; declare the password in `secrets` to redact it).
- **Test-scoped fixtures**: `screen` and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
- **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close); recordings and saved sessions keyed on app identities miss once and must be re-recorded under `--strict-cache`.
- **Report steps and errors**: step names move to `context.*` (`context.setLocale`, etc.), an open is `app.open`, and a navigation is `screen.navigate`; `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
- **Additional capabilities**: the `launch` fixture works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, standalone launches and MCP sessions can share an engine definition, `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args, and `launch()` infers its types from the engine (`EngineContextOf`, `EngineOverridesOf`).

#### Migration for engine authors (engine contract 2)

Clean break from contract 1; see [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):

- Move the old `prepare()` allocation hook to `provision()`. Engines that still declare `prepare()` are rejected before allocation.
- Call `start()` once per runtime and `runtime.launch({ overrides })` once per isolated context. Close each handle, then the runtime, with `dispose()`. Engines that need shared installation or allocation can implement `provision({ demand })` and return a `limit` or reserved `resources`. This removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
- Return device IDs in `reservedResources` from `provision()`. The runner rejects IDs already reserved by the same engine. Use `getReservedResources(signal)` from `start()` each time the runtime needs another device. A launch on another target gets its own runtime and passes `overrides` to `provision()` too. Temporary contention for a runtime slot allows a test retry.
- Return plain objects for context, app and screen extensions. Set `domClasses: true` on the handle if locators read DOM class attributes, to enable `expect(locator).toHaveClass()`.
- **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`); `extend(step, screen)` replaces `fixtures`/`members`; `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with the app's URL); binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`; progress/unawaited errors use `onEvent`.
