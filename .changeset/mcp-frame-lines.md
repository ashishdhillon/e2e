---
'e2e': patch
'@e2e-dev/web': patch
---

Fix `e2e mcp` recording no test line for actions inside verified iframes by using `screen.frameLocator()`. Inside frames, configured usernames, secret fills, and file uploads leave only a comment because the destination can change on replay.
