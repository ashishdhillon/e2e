---
'@e2e-dev/core': patch
---

Fix `agent.act` making one model call past `maxModelCalls` when the model replies with text instead of a tool call on its last turn. The step now fails with `STEP_NO_CONCLUSION`.
