---
'@e2e-dev/electron': minor
---

**Breaking:** `getByRole` in Electron now follows W3C accessible names for `listitem`, `status`, and `alert` and no longer treats bare `contenteditable` elements without an explicit role as `textbox`, matching `web()` and Playwright.

#### Migration

```diff
- screen.getByRole('listitem', 'Row text')
- screen.getByRole('textbox') // bare <div contenteditable>
+ screen.getByRole('listitem').filter({ hasText: 'Row text' })
+ screen.locator('[contenteditable]') // or add role="textbox"
```
