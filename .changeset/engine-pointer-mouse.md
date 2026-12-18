---
"@e2e-dev/core": patch
"e2e": patch
---

Add optional `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`.

Core sends `{ kind: 'tap', pointer: 'mouse' }` for `click()` and `click({ position })` and sets `pointer: 'mouse'` on `dblclick()` and `click({ count })` too, while `tap()` omits `pointer`. Touchscreen-emulating engines can branch on `action.pointer === 'mouse'` to dispatch a mouse click; existing engines can ignore it.

```ts
if (action.kind === 'tap' && action.pointer === 'mouse') {
  // dispatch a mouse click instead of a touch tap
}
```

See [Actions](https://e2e.com/docs/reference/engine#actions).
