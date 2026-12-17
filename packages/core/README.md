# @e2e-dev/core

Drive a browser, an iOS or Android app, or a Mac app from code.
`@e2e-dev/core` is the engines, `screen`, and agent of
[e2e](https://github.com/e2e-inc/e2e) without the test runner: no config
file, no report, no `expect`. The test runner, `e2e`, is built on it.

## When to use it

| You want to | Use |
| --- | --- |
| Write tests and run them locally and in CI, with reports | [`e2e`](https://www.npmjs.com/package/e2e): `npx e2e init` |
| Give a coding agent a live session on your app | The MCP server: `npx e2e mcp` |
| Drive an app from your own program: a script, a scraper, a bot, test data setup | `@e2e-dev/core` |
| Include a second user's actions in an `e2e` test report | The [`launch` fixture](https://e2e.com/docs/reference/context#launch) |

## Install

Install it beside an engine: `@e2e-dev/web` for browsers, `@e2e-dev/mobile`
for iOS simulators and Android emulators.

```bash
npm install @e2e-dev/core @e2e-dev/web
```

It needs Node.js 22.22.3 or later on 22.x, or 24.8 or later. The agent also
needs the AI SDK: `npm install ai`.

## Drive a browser

```ts
// prices.ts
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

await using context = await launch(web({ app: { url: 'https://shop.example.com' } }));
await context.screen.navigate('/products/A-1001');
console.log(await context.screen.getByTestId('sale-price').textContent());
```

```bash
node prices.ts
```

`launch()` returns a context with `screen`, `agent`, `storage` and the
engine's methods, such as `context.cookies()` on a browser. Use
`await using` on Node.js 24 or Bun. On Node.js 22, call `dispose()` in a
`finally` block.

TypeScript infers the engine from `launch(web())`. For a helper that uses
browser methods, import `Context` from `@e2e-dev/core` and `WebEngine` from
`@e2e-dev/web/engine`, then use `Context<WebEngine>`. Use plain `Context` for
a helper that works with every engine.

Import engines from their `/engine` entry, as above. That entry needs no
`e2e`.

## Share a browser

`prepare()` returns immediately. The first `launch()` starts the browser.
Each launch gets its own cookies and local storage.

```ts
import { launch, prepare } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

await using browser = prepare(web({ app: { url: 'https://shop.example.com' } }));
await using alice = await launch(browser, { name: 'alice' });
await using bob = await launch(browser, { name: 'bob', overrides: { locale: 'de-DE' } });
```

Pass shared settings to `prepare()`. Each `launch()` accepts `name`, `storage`,
`signal` and `overrides`. Closing a context leaves the browser available.
Closing the prepared engine closes all remaining contexts.

## Drive an app on a device

```ts
import { launch } from '@e2e-dev/core';
import { mobile } from '@e2e-dev/mobile/engine';

await using context = await launch(
  mobile({ platform: 'ios', app: { bundleId: 'com.example.shop', linkBase: 'https://shop.example.com' } }),
);
await context.screen.navigate('/products/A-1001');
```

`screen.navigate` opens the app at a path under `linkBase` or a deep link;
`context.app.open()` opens it on its first screen.

## Secrets and saved state

```ts
import { launch, secrets } from '@e2e-dev/core';

const shop = web({ app: { url: 'https://shop.example.com' } });
await using context = await launch(shop, {
  secrets: { SHOP_PASSWORD: process.env.SHOP_PASSWORD ?? '' },
});
await context.screen.navigate('/login');
await context.screen.getByLabel('Password').fill(secrets.get('SHOP_PASSWORD'));
await context.screen.getByRole('button', 'Sign in').tap();
await context.screen.getByRole('button', 'Sign out').waitFor();
const storage = await context.storage.get();
await using next = await launch(shop, { storage });
```

## Let the agent act

```ts
import { gateway } from 'ai';

await using context = await launch(web({ app: { url: 'https://shop.example.com' } }), {
  name: 'add-to-cart',
  agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
  cache: { dir: '.shop-bot/cache' },
});
await context.screen.navigate('/products/A-1001');
await context.agent.act('Add the item to the cart');
await context.screen.getByText('View cart').waitFor();
```

Set `agents` and `cache` on `launch`. Select a named agent with
`{ agent: 'shopper' }` on a call. Give each flow a stable context name to
keep its recordings separate. Closing the context saves verified steps.

## API

| Entry | Exports |
| --- | --- |
| `@e2e-dev/core` | `launch`, `prepare`, `secrets`, `isE2EError`, and the types of a context, `screen`, and locators |
| `@e2e-dev/core/agent` | `defineTool`, `defineExecutor`, `builtInAgent`, and agent, executor and cache types |
| `@e2e-dev/core/engine` | `defineEngine` and the contract an engine implements |

Everything under `@e2e-dev/core/lib/*` is internal to `e2e` and the engines,
and may change in any release.

A direct `launch(engine, options)` takes all of these options. For a shared
engine, pass `name`, `storage`, `signal` and `overrides` to each launch and the
rest to `prepare(engine, options)`.

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | unnamed | Separates replay recordings by flow |
| `overrides` | engine defaults | Per-client settings. Web accepts `viewport`, `locale`, `timezoneId` and local `dedicatedProcess`. Local mobile targets accept `device` |
| `identity` | the handle's base URL | Stable identity that keys replay recordings and storage, for an engine with no URL or an origin that changes per deploy |
| `environment` | `'test'` | `test`, `staging`, or `production`; keeps recordings and storage of one environment apart from another's |
| `secrets` | - | Values by name, read with `secrets.get(name)` and redacted from errors and the agent |
| `storage` | - | A `Blob` from `context.storage.get()`, restored into the new context. The same `Blob` object carries its secrets, engine and app, and expiry in-process; bytes reloaded from disk carry none |
| `agents` | - | The agents `context.agent` runs: `{ default: { model } }` |
| `cache` | `'off'` | The replay cache of `agent.act` |
| `headed` | `false` | Show the browser window |
| `timeout` | 30000 ms per action, 120000 ms per navigation or restart | One timeout for every operation |
| `signal` | - | Cancels opening and operations on this context. Close it even after aborting. |
| `artifactsDir` | a temp directory | Where screenshots, downloads, and recordings go |
| `cwd` | `process.cwd()` | What paths resolve from |
| `onEvent` | - | What happened outside operations: `notice` progress, such as a browser download, the app's `console`, `pageError`, `network`, `system`, and `navigation` events, and background `error`s |

A direct launch releases the engine when its context closes. A prepared
engine keeps its temporary directory until you close the engine itself.
Pass `artifactsDir` to keep your files.

Check errors with `isE2EError(error)` to read their `code`.

## Docs

- [Guide](https://e2e.com/docs/core): contexts, saved state, secrets,
  errors, and the agent with its replay cache.
- [Reference](https://e2e.com/docs/reference/core): every option and error.
- [screen](https://e2e.com/docs/reference/screen) and
  [context](https://e2e.com/docs/reference/context): what a context holds.
- [Write an engine](https://e2e.com/docs/writing-an-engine): build on
  `@e2e-dev/core/engine`.
