---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Require `engine` on every config target and remove the target-level `platform` key.

#### Migration

```diff
  targets: [{
    name: 'web',
-   platform: 'web',
    engine: web({ app: { url: 'http://localhost:3000' } }),
  }]
```

- **API-only projects**: use a minimal `defineEngine()` target ([API testing](https://e2e.com/docs/api-testing#without-a-browser)); `e2e init --engine none` is removed.
- **Custom engines**: `Engine.platform` and `EngineHandle.platform` are now required.
- **MCP attach**: run the same `e2e` version for `e2e run` and `e2e mcp`.
