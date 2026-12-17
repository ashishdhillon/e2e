---
'e2e': patch
'@e2e-dev/web': patch
---

Add opt-in `--result-cache nextjs` (source mode), `--result-cache nextjs-build` (resolved `.next` production manifests and prerendered pages), and `--explain` on `e2e run`, plus `resultCache` and `explain` on `run()` from `e2e/runner` (with request tracking in `@e2e-dev/web`), to reuse passing test results for Next.js apps when the test, what it visited and requested, and their dependencies haven't changed. Both modes combine static analysis (persisted in `<output>/dependency-graph.json`, with named-export, workspace entry-point, dynamic-import pattern, and per-path routing rules) with observed local HTTP requests, in-project file reads and modules from test workers and managed Node.js `app.command` processes. In source mode (`--result-cache nextjs`), the runner can reuse the saved dependency graph across processes on unchanged runs and eligible page, shared JS/TS, and JSON data edits that keep the same imports, exports, routes, and server requests; broad or other changes and unsupported Git setups can still require full analysis (while `nextjs-build` always runs full analysis and per-test reuse remains possible). On full runs, `nextjs` may run analysis alongside tests and keeps passing results only when inputs can be verified. Eligible scripts and stylesheets can skip formatting-only reruns. Production builds can also reuse passes when a route entry compiles to the same output. Replay recordings and runtime inputs are still checked every run.

```bash
npx e2e run --result-cache nextjs
npx e2e run --result-cache nextjs-build --explain
```

See [`--result-cache`](https://e2e.com/docs/reference/cli#result-cache).
