---
'e2e': patch
'@e2e-dev/core': patch
---

Add streamed uploads with `duplex: 'half'` to `request`, and support Fetch's `referrer`, `referrerPolicy`, `cache`, `integrity`, `keepalive`, and `priority` options.

```ts
import { createReadStream } from 'node:fs';

await request.put('/api/files/report.csv', { body: createReadStream('report.csv'), duplex: 'half' });
```

If an upload stream throws before the call returns, `error.cause` preserves the original error for your test. Reports omit it.

On Bun 1.4.3, `request` rejects integrity checks, explicit referrer URLs, and non-empty referrer policies because Bun ignores them.

See [request options](https://e2e.com/docs/reference/request#options).
