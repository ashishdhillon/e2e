---
'e2e': minor
---

**Breaking:** `request` now joins values when `headers` object keys differ only in case. Previously, `request` sent only the last value.

#### Migration

To keep sending only the last value, remove the earlier keys.

```diff
- await request.get('/orders', { headers: { 'X-Tag': 'a', 'x-tag': 'b' } });
+ await request.get('/orders', { headers: { 'x-tag': 'b' } });
```
