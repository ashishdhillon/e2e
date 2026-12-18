---
'e2e': patch
---

Fix `e2e init` writing into a parent workspace package when run through `npx` or `npm exec` inside an empty subdirectory.

Files now scaffold in the subdirectory you ran the command from, leaving the parent `package.json` untouched.
