---
"@e2e-dev/core": patch
"e2e": patch
---

Add `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`.

`click()` and `dblclick()` now send `pointer: 'mouse'` to every engine (including `click({ count })` and `click({ position })`), while `tap()` and `doubleTap()` leave it off. An engine that emulates a touchscreen can branch on `action.pointer === 'mouse'` to send a mouse click; any other engine can ignore it. Fake-engine tests that assert exact action objects for `click()` or `dblclick()` will see the new field.

```ts
if (action.kind === 'tap' && action.pointer === 'mouse') {
  // dispatch a mouse click instead of a touch tap
}
```

See [Actions](https://e2e.com/docs/reference/engine#actions).
