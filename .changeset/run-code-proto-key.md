---
'e2e': patch
---

`test_lines` writes a key named `__proto__` as `['__proto__']`, so a drafted line that passes such a key, for example as a `request` param, still sends it.
