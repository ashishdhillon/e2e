---
name: writing-tests
description: Gate whether a unit or integration test in e2e-inc/e2e earns its place, avoid low-value edge-case slop, and audit or prune unnecessary tests. Use whenever adding, modifying, reviewing, or auditing tests under packages/*/tests/.
metadata:
  internal: true
---

# Writing tests worth keeping

Every test is code the repo has to maintain, run in CI, and update on refactors. Write tests that catch realistic regressions at the owning boundary, and skip or delete tests that guard nothing.

## 1. Pre-write gate

Answer all four questions before writing a new test, adding a case, or keeping an existing one during an audit. If any answer fails, skip it, fold it into an existing test, or delete it.

1. **Reachable regression:** What realistic bug that a real user, engine, device, or caller can hit makes this test fail?
   - Name the failure mode and triggering state. "Increases coverage", "good practice", "defensive check", and synthetic inputs no real caller/engine/OS can emit are not answers.
2. **Not already guaranteed:** Why isn't this already caught by TypeScript (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), `oxlint`, `fallow`, wire schemas, or an existing integration/contract test?
3. **Nearest owner, not a new test:** Why can't this be an assertion or row in the nearest existing test?
   - Extend an existing test file and existing scenario when setup matches. Create a standalone `it()` only when the setup differs, the behavior belongs to a different contract, or no relevant test exists.
   - Never spawn a new file for a 1-2 test utility check when a neighboring test file owns the module.
4. **Real boundary and proof it fails:** Does it test through the public or owning interface without test-only exports/hooks, derive expected values independently (literals, not recomputed production logic), and fail if the guarded behavior breaks?

## 2. Do NOT test (low-value catalog)

Skip these when writing tests, and delete or collapse them when reviewing or auditing:

- **Impossible or synthetic inputs:** States no real browser, CDP/Playwright/agent-device payload, OS file, or validated config can produce. Do not test runtime type checks (`null`, non-function, wrong primitive) for arguments TypeScript callers cannot pass unless the boundary explicitly accepts `unknown`, user config, CLI args, wire JSON, or untrusted page JS.
- **Static guarantees and pass-throughs:** TypeScript types, `satisfies`, constant maps, re-exports, thin option forwarding, field-assigning constructors, or default-value mirrors that never branch.
- **Library and language behavior:** Vitest, Zod built-in primitives, Node stdlib, `?.` / `||` / `Array.filter`, or JS `RegExp` syntax errors.
- **Internal call order and mock plumbing:** Asserting exact mock call lists, helper call counts, or private state that breaks under a behavior-preserving refactor while sleeping through real bugs.
- **Existence-only probes and tautologies:** `toBeDefined()`, `not.toThrow()` with no outcome check, asserting a mock returned what the test configured, or recomputing `expected` with the production formula.
- **Same-branch proliferation:** Separate `it()` blocks testing slightly tweaked inputs through the exact same guard or branch (for example, 6 tests exercising one "withhold unmasked screenshot" fallback or 5 tests checking "option X stays out of config digest"). Collapse distinct cases into one cohesive test or a tight `it.each` where every row hits a different branch.
- **Caller replays of shared logic:** Re-testing a core helper's edge cases through every engine or CLI wrapper that delegates to it. Test the helper's matrix once at its owner, and keep one wiring check at the caller if wiring can break.
- **Non-contract wording and trivial formatters:** Exact error message prose (unless the message/hint is a documented user contract), or micro-tests for trivial best-effort formatting/telemetry helpers unless guarding a real bug.

## 3. Retention bar (never delete these)

Never prune or weaken tests that uniquely protect:

- **Security invariants (`SECURITY.md`, fail closed):** Secret redaction (must assert the expected redacted output exists before asserting the secret is absent), secure-field screenshot masking/withholding, untrusted page JS isolation (`JSON.stringify` / prototype / cross-frame), path-traversal or symlink escapes, credential handling, and `packages/e2e/tests/integration/agent-policy.test.ts`.
- **Public and wire contracts:** Emitted `dist/*.d.ts` and `packages/e2e/tests/types/sdk-types.ts`, `e2e/engine` contract, wire schemas (`packages/e2e/schema/`), documented error codes, CLI flags/exit codes, and config precedence.
- **Recurring bug classes in this repo** (see `.dev/skills/babysit/references/review-triage.md`):
  - Deadlines and time budgets
  - Error code classification (e.g. store outage vs stale replay, timeout vs not-found)
  - Replay cache keys and eviction
  - Visibility drift (hidden nodes, frames, options)
  - Process, worker, and browser-lease lifecycle and cleanup (no orphans, deadlocks, or double-releases)
  - Cross-platform path/tool boundaries and rerun/repeat/serial-group accounting
- **Unique reachable branches:** Keep at least one clear test per distinct reachable branch. When pruning, collapse duplicates rather than removing the only guard for a real failure mode.

## 4. Before / after examples

**Runtime type check on a TypeScript-only internal seam -> Delete:**

```ts
// BAD: TypeScript already requires a function; no external JSON enters here.
it('rejects a sweep that is not a function', () => {
  expect(() => createProvider({ sweep: 'nope' as unknown as Sweep })).toThrow();
});
// AFTER: Delete the test. Keep runtime validation tests only at untrusted or config/CLI boundaries.
```

**Six separate tests hitting one guard -> Collapse into one cohesive test:**

```ts
// BAD: 5 separate `it()` blocks each checking one config flag stays out of the cache digest.
it('keeps telemetry out of the config digest', ...);
it('keeps ignoreSnapshots out of the config digest', ...);
it('keeps failOnAppError out of the config digest', ...);

// AFTER: One test asserting that non-semantic config options do not change the digest,
// paired with one assertion that a semantic option does change it.
```

**Internal call-list assertion -> Test the observable outcome:**

```ts
// BAD: Breaks if internal batching or helper calls change.
expect(pool.calls).toEqual(['enable', 'read', 'reset', 'read', 'disable']);

// AFTER: Assert the returned summary/state or observable side effect (e.g. leaked handle/timer cleaned up).
```

**Exotic multi-fault fantasy scenario -> Delete unless a real caller can hit it:**

```ts
// BAD: A listener subscribes another listener while replaying while a buffer wraps while aborting from another vm realm.
// AFTER: Keep one test for live delivery + replay, one for unsubscribe/abort stopping delivery,
// and one for a throwing listener not breaking sibling listeners. Drop synthetic 4-fault piles.
```

## 5. Auditing and pruning existing tests

When asked to audit or prune tests in a package or file:

1. **Read the implementation and the test file together.** Never judge a test from its title alone - inspect the branch it exercises in `src/`.
2. **Check overlap with nearby tests and integration tests.** If a lower-level test duplicates an integration/contract test (or vice versa) without adding a faster distinct failure mode, keep the stronger single guard.
3. **Classify every test in the file:**
   - **Delete:** Matches Section 2 (low-value catalog) and fails Section 1 (pre-write gate).
   - **Collapse:** Multiple `it()` blocks hitting the same branch or sharing identical setup -> merge into one cohesive test or compact `it.each` without losing any distinct reachable branch.
   - **Keep:** Satisfies Section 3 (retention bar) or uniquely guards a realistic, reachable regression.
4. **Clean up test helpers and imports** made unused by deletions so `oxlint` and `fallow` stay clean. Never modify production code during a test-only pruning pass.
5. **Verify:** Run the package's unit tests (`pnpm --filter <pkg> exec vitest run <file>`) and confirm every remaining test passes. Report counts (`tests before -> after`, `lines before -> after`) and a short summary of what was removed or collapsed and why.
