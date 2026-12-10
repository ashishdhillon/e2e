---
'@e2e-dev/mobile': patch
---

Add built-in local session state capture, restore, and post-attempt scrubbing for local iOS simulators (app container, App Groups, live `cfprefsd` preferences, and simulator keychain) and local Android emulators/devices (`/data/data/<package>` via `run-as` or root shell without `pm clear`).
