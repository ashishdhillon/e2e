---
'e2e': minor
---

**Breaking:** Preserve method case in `request.fetch`, except for `DELETE`, `GET`, `HEAD`, `OPTIONS`, `POST`, and `PUT`, which Fetch uppercases.

#### Migration

If the runtime would change the method, `request.fetch` rejects the call before sending. Use `request.patch` or uppercase `PATCH` when a server or runtime requires that form.

```diff
- await request.fetch('/api/orders/7', { method: 'patch', json: { sku: 'A2' } });
+ await request.patch('/api/orders/7', { json: { sku: 'A2' } });
```

See [request.fetch](https://e2e.com/docs/reference/request#fetch).
