---
e2e: patch
---

Add `e2e session` (`open`, `list`, `tools`, `call`, `close`) to open live app sessions, inspect their tool catalogs, and invoke session tools directly from the CLI without running an MCP server. Also adds per-call cancellation for standalone `e2e mcp` and `e2e session` tool calls.
