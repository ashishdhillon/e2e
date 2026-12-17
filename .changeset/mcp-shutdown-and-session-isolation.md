---
"e2e": patch
---

Fix `e2e mcp` with `--max-sessions` above 1 so `expect.poll` and `toPass` in one session's `run_code` no longer stop at, or report failures on, a test or `beforeAll`/`afterAll` hook another session is running.

`e2e mcp` shutdown is also more reliable: a second Ctrl-C or SIGTERM while sessions close kills the app processes it started and exits, one session failing to close no longer stops the others from closing, and closing an attached session no longer waits forever on a run that stopped answering: after 60 s, `close_session` fails with `NO_SESSION` and the session is gone.
