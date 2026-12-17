---
'e2e': patch
---

Add `failOnAppError` to fail a test with `APP_ERROR` when the app throws an error nothing caught, in the config, on a target, or in test and `describe` options.

```ts
export default defineConfig({
  failOnAppError: true,
  targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }],
});
```

See [`failOnAppError`](https://e2e.com/docs/reference/config#failonapperror).
