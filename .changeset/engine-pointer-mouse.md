---
"@e2e-dev/core": patch
"e2e": patch
---

Add optional `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`.

Core now sends `pointer: 'mouse'` to every engine on `click()`, `click({ position })`, `click({ count })`, and `dblclick()`, while `tap()` and `doubleTap()` omit `pointer`. Touchscreen-emulating engines can branch on `action.pointer === 'mouse'` to dispatch a mouse click; other engines can ignore it (fake-engine tests using strict equality on `click()`/`dblclick()` actions will see the new property).

```ts
if (action.kind === 'tap' && action.pointer === 'mouse') {
  // dispatch a mouse click instead of a touch tap
}
```

See [Actions](https://e2e.com/docs/reference/engine#actions).
