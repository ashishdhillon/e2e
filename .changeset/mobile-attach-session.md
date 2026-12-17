---
'@e2e-dev/mobile': patch
---

Change a local `mobile()` target to run inside an `agent-device` session that is already open when `AGENT_DEVICE_SESSION` or the `session` option names it, and to leave that session open afterwards.

```bash
AGENT_DEVICE_SESSION=<name> e2e run --target ios
```

The target runs on one worker on the session's device, and `app.close()` fails with `UNSUPPORTED_CAPABILITY` there. See [session](https://e2e.com/docs/reference/mobile#session).
