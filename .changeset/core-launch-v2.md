---
'@e2e-dev/core': minor
---

**Breaking:** `launch()` returns an isolated context. Use `await using context = await launch(web({ app }))` for a single client. For explicit cleanup, call `context.dispose()`. Use `app.close()` when you plan to reopen the app. To share an engine, create a lazy owner with `prepare()` and pass it to each launch.

```ts
import { launch, prepare } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

const app = { url: 'https://shop.example.com' };
await using runtime = prepare(web({ app }));
await using alice = await launch(runtime, { name: 'alice' });
await using bob = await launch(runtime, { name: 'bob', overrides: { locale: 'pl-PL' } });
```

The first launch starts the runtime. Each client closes independently. Closing the runtime closes any remaining clients.

#### Migration

```diff
- import { launch } from '@e2e-dev/core';
- await using host = await launch(web({ app: { url } }), { secrets: { PASSWORD } });
- await using session = await host.newSession();
- await session.app.open('/login');
- await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
+ import { launch, secrets } from '@e2e-dev/core';
+ await using context = await launch(web({ app: { url } }), { secrets: { PASSWORD } });
+ await context.screen.navigate('/login');
+ await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

Configure named agents and replay on `launch()`. Each context records verified steps under its name.

```diff
- const agent = createAgent(session, { model, cache });
- await agent.act('Apply the coupon', { cacheKey: 'checkout' });
+ await using checkout = await launch(web({ app: { url } }), { agents: { default: { model } }, cache, name: 'checkout' });
+ await checkout.screen.navigate('/cart');
+ await checkout.agent.act('Apply the coupon');
+ await checkout.screen.getByText('Discount applied').waitFor();
```

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `Context` |
| `NewSessionOptions`, `host.newSession()` | `ContextOptions`, `launch(runtime, options)` |
| `session.saveState()`, `SessionState`, `SessionStateKeyOptions` | `context.storage.get()`, then `launch(engine, { storage })` |
| `newSession({ state })` | `launch(engine, { storage })` |
| `SessionState.export({ key })`, `SessionState.import(data, { key })` | the plaintext `Blob`: encrypt it yourself before you write it anywhere. Bytes read back restore with no secrets to redact. |
| `session.context.name`, `session.context.target` | none: a `launch()` context has neither. `context.platform` names the platform. |
| `host.secret()` | `secrets.get(name)` |
| `createAgent()`, `CreateAgentOptions` | `context.agent`, `AgentConfig` |
| `act({ cacheKey })` | `launch(engine, { name })` |
| `LaunchApp` | `AppConfig` |
| `Expectable` | Removed. Use `expect.poll()` with an engine read. |
| `WebResponse` | Import from `@e2e-dev/core/engine` or `e2e`. |
| `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
| `session.setDefaultTimeout()` | `launch(engine, { timeout })` |
| `launch({ env })`, `launch({ handleSignals })` | `process.env`, and your own `SIGINT` handler that aborts `launch(engine, { signal })` |
| deprecated aliases on a session, such as `session.browser` | the engine's members on `context` |
