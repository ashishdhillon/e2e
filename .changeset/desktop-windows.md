---
'@e2e-dev/desktop': patch
'@e2e-dev/desktop-win32-x64': patch
---

Add experimental Windows x64 support to `@e2e-dev/desktop` (with `@e2e-dev/desktop-win32-x64`).

```ts
targets: [{ name: 'win', engine: desktop({ app: { appPath: 'build/App.exe' } }) }]
```

`desktop()` now reports its platform as `macos` or `windows` based on the host OS. See [Desktop](https://e2e.com/docs/desktop).
