---
'@e2e-dev/acp': patch
---

Add an optional `effort` setting on ACP executors (`acp()`, `claudeCode()`, `codex()`, `devin()`, and `antigravity()`) to select the session's `thought_level` reasoning effort after `model`.

```ts
import { codex } from '@e2e-dev/acp';

export default {
  agents: {
    default: {
      executor: codex({ model: 'gpt-6.3-astra', effort: 'high' }),
    },
  },
};
```

Sessions fail to start with `INVALID_CONFIG` and list the offered values when the agent does not support the requested effort. See [Use your coding agent](https://e2e.com/docs/subscriptions#use-your-coding-agent).
