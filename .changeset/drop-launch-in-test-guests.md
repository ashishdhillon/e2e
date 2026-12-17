---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Make `launch()` from `@e2e-dev/core` independent of the `e2e` test runner, even inside a test.

The runner no longer closes contexts opened by that import or includes their steps, screenshots, or videos in the test report. Close them with `await using` or `await context.dispose()`.

#### Migration

For automatic cleanup and reporting, use the test's `launch` fixture. Names can now start with `launch-`.

```diff
- import { launch } from '@e2e-dev/core';
- import { web } from '@e2e-dev/web/engine';
- test('chat', async ({ app }) => {
-   await using second = await launch(web({ app: { url: app.baseUrl } }));
+ test('chat', async ({ launch }) => {
+   await using second = await launch({ name: 'second' });
  });
```
