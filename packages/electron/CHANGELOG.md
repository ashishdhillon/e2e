# @e2e-dev/electron

## 0.2.0

### Minor Changes

- **Breaking:** Pin `screen` and `app` to the first screen (first tab or window) instead of following the active tab or window, and add the `context` and `launch` fixtures for multi-screen and multi-user tests. ([#2689](https://github.com/e2e-inc/e2e/pull/2689))
  
  A test that opens a popup or second window and reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()` still compiles, but now reads the first screen (same for `context.screen` of a context `launch()` opened). Locators on `screen` that find nothing while another screen is active hint toward `context.waitForScreen()` and `context.screens()`.
  
  #### Migration
  
  ```ts
  // Before: screen followed the popup
  test('pays in the popup', async ({ app, screen, browser }) => {
    await app.open('/cart');
    await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
    await screen.getByRole('button', 'Confirm').tap();
  });
  
  // After: each popup or window is its own screen
  test('pays in the popup', async ({ screen, context }) => {
    await screen.navigate('/cart');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('button', 'Confirm').tap();
  });
  ```
  
  - `context.waitForScreen()` does not activate the new screen; call `popup.activate()` before `agent.act()`.
  - Tests that open a window in `beforeEach` or read a separate desktop dialog window must grab it with `context.screens({ title })`.
  - Rename any custom fixture called `context` or `launch`. Both names now belong to built-in fixtures.
  
  #### Multi-screen, keyboard, and multi-user APIs
  
  - **`context` and screens**: `context.screens({ title, url })`, `context.waitForScreen(() => trigger)`, `context.waitForScreen({ title, url })`, and `context.newScreen()` (web). Each screen exposes `title()`, `isClosed()`, `isActive()`, `activate()`, `close()`, plus `url()`, `locator()`, `evaluate()` on web, and `url()`, `locator()`, `evaluate()`, `reload()` on Electron.
  - **`screen.keyboard`**: `type()` and `press()` target focus on that screen (bringing the window forward on desktop); `screen.keyboard.dismiss()` hides the on-screen keyboard on mobile.
  - Use the [`launch` fixture](https://e2e.com/docs/reference/context#launch) to add users on the same target or another configured target. Each client has its own `screen`, `agent`, video and recordings. All steps appear in one report.
  - List saved sessions in the test's `sessions` option to run their setup tests first. Test filter candidates now expose `setupFiles`.
  - **Web**: `context.waitForResponse()`, `waitForRequest()`, and `waitForDownload()` listen across all tabs.
  
  Choose a unique name for each launch, even after closing a client. Names are case-insensitive. The test's own context is `default`. Both `default` and `video` are reserved.
  
  ```ts
  test('approve login', { targets: ['web'] }, async ({ screen, launch }) => {
    const phone = await launch({ name: 'buyer', target: 'ios' });
    await screen.navigate('/login');
    await phone.app.open();
    await phone.screen.getByRole('button', 'Approve').tap();
    await expect(screen.getByText('Welcome')).toBeVisible();
  });
  ```
  
  #### Removed web tab APIs
  
  Use `context.screens()`, `context.waitForScreen()`, `context.newScreen()` and `WebScreen` in place of `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()` and `BrowserTab`.
  
  #### For engine authors
  
  Declare `screens: { list, focus, close, open? }` and read `EngineCall.screenId` (`FIRST_SCREEN` or an id from `list`). Use `extend()` to add members to `context` and each `screen`. The `launch` fixture reuses the runtime on the same target. `@e2e-dev/web`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now require `@e2e-dev/core` and `e2e` 0.27.0+.

- **Breaking:** `getByRole` in Electron now follows W3C accessible names for `listitem`, `status`, and `alert` and no longer treats bare `contenteditable` elements without an explicit role as `textbox`, matching `web()` and Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  #### Migration
  
  ```diff
  - screen.getByRole('listitem', 'Row text')
  - screen.getByRole('textbox') // bare <div contenteditable>
  + screen.getByRole('listitem').filter({ hasText: 'Row text' })
  + screen.locator('[contenteditable]') // or add role="textbox"
  ```

- **Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` to `app.basicAuth`, and ship engine contract 2. ([#2830](https://github.com/e2e-inc/e2e/pull/2830))
  
  Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. The runner and MCP `run_code` no longer inject `browser`, `device`, `electron` or `desktop`. User fixtures defined through `test.extend()` can still use those names.
  
  #### Migration for tests and configs
  
  ```ts
  // Before
  test('exports a report', async ({ app, screen, browser }) => {
    await app.open('/reports');
    await browser.locator('#export').tap();
    await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  
  // After
  test('exports a report', async ({ screen, context }) => {
    await screen.navigate('/reports');
    await screen.locator('#export').tap();
    await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  ```
  
  ```ts
  // Before: @e2e-dev/core launch()
  await launch(web(), { onNotice: (message) => console.log(message) });
  
  // After
  await launch(web(), {
    onEvent: (event) => {
      if (event.type === 'notice') console.log(event.message);
    },
  });
  ```
  
  - **`app.basicAuth`**: move `web({ basicAuth })` to `app: { url, basicAuth: { username, password } }` (type `EngineBasicAuth` replaces `WebBasicAuth`; plain passwords must be 6+ chars and are auto-redacted).
  - **Test-scoped fixtures**: `screen` and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
  - **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close); recordings and saved sessions keyed on app identities miss once and must be re-recorded under `--strict-cache`.
  - **Report steps and errors**: step names move to `context.*` (`context.setLocale`, etc.), an open is `app.open`, and a navigation is `screen.navigate`; `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
  - **Additional capabilities**: the `launch` fixture works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, standalone launches and MCP sessions can share an engine definition, `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args, and `launch()` infers its types from the engine (`EngineContextOf`, `EngineOverridesOf`).
  
  #### Migration for engine authors (engine contract 2)
  
  Clean break from contract 1; see [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):
  
  - Move the old `prepare()` allocation hook to `provision()`. Engines that still declare `prepare()` are rejected before allocation.
  - Call `start()` once per runtime and `runtime.launch({ overrides })` once per isolated context. Close each handle, then the runtime, with `dispose()`. Engines that need shared installation or allocation can implement `provision({ demand })` and return a `limit` or reserved `resources`. This removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
  - Return device IDs in `reservedResources` from `provision()`. The runner rejects IDs already reserved by the same engine. Use `getReservedResources(signal)` from `start()` each time the runtime needs another device. A launch on another target gets its own runtime and passes `overrides` to `provision()` too. Temporary contention for a runtime slot allows a test retry.
  - Return plain objects for context, app and screen extensions. Set `domClasses: true` on the handle if locators read DOM class attributes, to enable `expect(locator).toHaveClass()`.
  - **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`); `extend(step, screen)` replaces `fixtures`/`members`; `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with `EngineApp.base`); binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`; progress/unawaited errors use `onEvent`.

- **Breaking:** Remove `ToolContext.read()`, `StepExecutorContext.read()`, and the optional `EngineSessionHandle.readStyle()` hook. ([#3007](https://github.com/e2e-inc/e2e/pull/3007))
  
  #### Migration
  
  Move exact CSS checks into web tests. Read-only tools and executors can still call `observe()` for redacted text, the node tree, or masked screenshots.
  
  ```diff
  - const { style } = await getToolContext(options).read({ id }, { style: ['color'] });
  - return style.color;
  + const color = await context.evaluate(() => getComputedStyle(document.querySelector('[role="alert"]')!).color);
  + expect(color).toBe('rgb(255, 0, 0)');
  ```
  
  Remove `readStyle` from custom engines and drop imports of `ExecutorReadOptions`, `ExecutorReadResult`, `ComputedStyleProperty`, `ComputedStyleValues`, and `validateComputedStyleProperties`. Upgrade browser and Electron engines alongside `@e2e-dev/core`.

- **Breaking:** Remove the `electron` fixture, `expect(context)` window matchers, and the `Electron`, `ElectronWindow`, `ElectronExpectation`, `WindowMatcher`, and `ElectronLaunchOptions` types. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  #### Migration
  
  Use `app.open({ restart: true })` to restart. Replace `app.clearState()` with `context.storage.clear()`, then `app.open()`. Take screenshots and control recordings through `screen`.
  
  Replace `context.launch()` or `electron.launch()` with `app.open()`. Use `ElectronAppOpenOptions` for launch options. Register dialogs and wait for downloads on `context`.
  
  `app.open({ launchArguments, env, cwd })` overrides apply to one launch. After a close or restart, pass them again or the target's defaults apply.
  
  ```diff
  - test('opens settings', async ({ electron }) => {
  -   await electron.launch({ launchArguments: ['--dev'] });
  -   await electron.waitForWindow(() => electron.locator('#settings').tap());
  -   await expect(electron).toHaveTitle('Settings');
  + test('opens settings', async ({ app, context, screen }) => {
  +   await app.open({ launchArguments: ['--dev'] });
  +   const settings = await context.waitForScreen(() => screen.locator('#settings').tap());
  +   await expect(settings).toHaveTitle('Settings');
    });
  ```
  
  | Removed | Replacement |
  | --- | --- |
  | `app.back()` | `screen.back()` on the window you want |
  | `context.windows()` | `context.screens()` |
  | `context.waitForWindow()` | `context.waitForScreen()` |
  | `context.evaluate()` | `app.evaluate()` in the main process |
  | `context.menu` | `app.menu` |
  | `context.userDataDir` | `app.userDataDir` |
  | `absolutePath` on a download from `context.waitForDownload()` | `path`, which is absolute |
  
  Each screen has its own `keyboard`, `mouse`, `evaluate()`, and `waitForURL()`. Call `activate()` to switch the agent to that window. Electron rejects `screen.navigate()` with `UNSUPPORTED_CAPABILITY`.
  
  `screen.title()` reads the selected window. An empty document title falls back to the OS title. A renderer timeout fails with `ACTION_FAILED`, and a local file outside the app directory fails with `POLICY_DENIED`.
  
  After a renderer crash, `context.screens({ title })` still matches the OS window title. Direct title reads and title assertions fail with `APP_NOT_OPEN` until reload.

- **Breaking:** Remove the `momentum` option from `screen.swipe()`, `locator.swipe()`, and `scrollUntilVisible()`, along with the `Momentum` type. Use `distance` to set what fraction of the container to scroll and `duration` to set each touch drag in milliseconds. Swipes default to `distance: 0.5` and `duration: 400`, and `scrollUntilVisible()` steps default to `distance: 0.65` and `duration: 800`. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  On web and mobile, `screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the screen's center instead of the whole viewport. Mobile swipes run as one or more touch drags. Web swipes send one wheel event and ignore `duration`.
  
  #### Migration
  
  Replace `momentum` with `distance`. On the web, `'fast'` scrolled `1.5` viewports and `'slow'` scrolled `0.75`. Since `distance` caps at `1`, swipe twice on the web to move further than one container. On a device, screen swipes previously ignored `momentum`, and locator swipes scrolled `0.8` of the element for `'fast'` and `0.25` for `'slow'`. Lower `duration` on a device when you want a fling.
  
  ```diff
    // Web
  - await screen.swipe({ direction: 'down', momentum: 'fast' });
  + await screen.swipe({ direction: 'down', distance: 1 });
    // Device
  - await list.swipe({ direction: 'down', momentum: 'fast' });
  + await list.swipe({ direction: 'down', distance: 0.8 });
  - await screen.scrollUntilVisible(row, { momentum: 'none' });
  + await screen.scrollUntilVisible(row, { distance: 0.5 });
  ```
  
  For engine authors, `SwipeAction` now requires `distance` and `durationMs` instead of `momentum`. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe) and [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).

### Patch Changes

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Improve observation speed on large pages with non-ASCII text. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Fail an agent's next observation with a dialog nothing answered, as every other step already failed. ([#2991](https://github.com/e2e-inc/e2e/pull/2991))

- Prevent timed-out steps from sending another input after the deadline. ([#2683](https://github.com/e2e-inc/e2e/pull/2683))

- Share screenshot masking from `@e2e-dev/dom` in `@e2e-dev/electron` and fix visible text carets inside shadow roots that reset inherited styles. ([#2692](https://github.com/e2e-inc/e2e/pull/2692))

- Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names. ([#3272](https://github.com/e2e-inc/e2e/pull/3272))

- Fix `appLog` on `electron()` targets keeping the first 50 and last 49 characters of a long string logged inside an object or array, which could show part of a secret. Such a string is now written as `…`. ([#3086](https://github.com/e2e-inc/e2e/pull/3086))

- Fix a cancelled video recording start cancelling the shared ffmpeg download for every other concurrent caller. The shared download now keeps running, and a cancelled caller fails with `CANCELLED` instead of `ELECTRON_INSTALL_FAILED`. A download that takes longer than 5 minutes now fails with `ELECTRON_INSTALL_FAILED`, so the next recording starts a fresh one. ([#3142](https://github.com/e2e-inc/e2e/pull/3142))

- Improve `fill`, `check`, `selectOption`, and `setInputFiles` on `@e2e-dev/electron` (label targets, `contenteditable`, `ElementInternals` switches, focus-reordered selects, and `webkitdirectory` directory uploads). ([#2514](https://github.com/e2e-inc/e2e/pull/2514))
  
  In-memory uploads now have no disk path (`webUtils.getPathForFile()` returns `""`); pass a file path when the app needs a disk-backed file.

- Fix `getByLabel()` matching elements without a label, such as buttons named by their own text. ([#2960](https://github.com/e2e-inc/e2e/pull/2960))
  
  `getByLabel()` now matches only elements labeled by `aria-label`, `aria-labelledby`, or a `<label>`, as on `web()` for exact string queries.

- Fix `screen.keyboard.down()` and `screen.mouse.down()` losing held state across window switches, and reject additional engine-owned Electron launch flags and invalid env var names. ([#2472](https://github.com/e2e-inc/e2e/pull/2472))

- Speed up locator actions and assertions in `@e2e-dev/electron`. Fix mouse moves and scrolling that could stall for a second at a time in hidden Linux windows. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))
  
  Keep locators working after a `javascript:` link replaces the document. Treat arguments after `--` as app arguments when choosing Chromium switches.

- Add support for `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` to read window console messages, main-process logs, uncaught errors, and renderer crashes. ([#2898](https://github.com/e2e-inc/e2e/pull/2898))
  
  ```ts
  await app.open();
  await screen.getByRole('button', 'Save').tap();
  
  expect(await app.errors.snapshot()).toEqual([]);
  const logs = await screen.logs.snapshot();
  ```
  
  See [Console logs and errors](https://e2e.com/docs/reference/electron#console-logs-and-errors).

- Add macOS native menu bar access (`app.menu`) and native key events (`screen.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`. ([#2732](https://github.com/e2e-inc/e2e/pull/2732))
  
  ```ts
  const items = await app.menu.items();
  await app.menu.click(['File', 'Save']);
  await screen.keyboard.press('Meta+s', { native: true });
  ```
  
  Requires macOS Accessibility permission.

- Fix `fill()` on `<input type="range">` for `electron()` targets to reject empty or non-numeric values with `ACTION_FAILED` instead of silently snapping the slider to its midpoint. ([#3072](https://github.com/e2e-inc/e2e/pull/3072))

- Use the `navigation` timeout budget for Electron `screen.reload()` so MCP navigation timeouts apply consistently with `@e2e-dev/web`. ([#3075](https://github.com/e2e-inc/e2e/pull/3075))

- Fix `context.storage.clear()` on a closed Electron context recreating its deleted user-data directory instead of failing with `INVALID_STATE`. ([#2884](https://github.com/e2e-inc/e2e/pull/2884))

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix Electron launches timing out when the first page opens a dialog before the engine starts listening for it. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))

- Fix `timeout: 0` gestures in `launch()` sessions allowing the next gesture to start before keys or mouse buttons are released. ([#2823](https://github.com/e2e-inc/e2e/pull/2823))

- Fix `screen.mouse.wheel()` resolving before hidden Linux windows (`show: false`) apply the scroll. ([#2827](https://github.com/e2e-inc/e2e/pull/2827))

- Align engine packages with the required `Engine.platform` contract release (each engine already declares `platform`). ([#2589](https://github.com/e2e-inc/e2e/pull/2589))

- Stop reading PNG screenshot headers in engines, letting `@e2e-dev/core` resolve screenshot dimensions and scale from the returned PNG bytes. ([#2955](https://github.com/e2e-inc/e2e/pull/2955))

- Fix `screen.back()`, `screen.forward()`, and `screen.reload()` failing intermittently when called right after a navigation. ([#3317](https://github.com/e2e-inc/e2e/pull/3317))

- Add `{ fullPage, clip }` options to `screen.screenshot()` and `expect(screen).toHaveScreenshot()`. ([#2405](https://github.com/e2e-inc/e2e/pull/2405))
  
  ```ts
  await screen.screenshot('checkout', { fullPage: true });
  await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
  ```
  
  `clip` works on all PNG screenshot engines; `fullPage` works on `@e2e-dev/web` and `@e2e-dev/electron` (throws `UNSUPPORTED_CAPABILITY` elsewhere). For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports viewport offset.

- Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))

- Released with the optional `ok` and `statusText` on `WebResponse`, a type the engine contract exports. These engines return no `WebResponse`. ([#2695](https://github.com/e2e-inc/e2e/pull/2695))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Add `scale: 'css' | 'device'` to `toHaveScreenshot` and `expect.toHaveScreenshot` in `e2e.config.ts` to capture native device pixels without downscaling. ([#3202](https://github.com/e2e-inc/e2e/pull/3202))
  
  ```ts
  await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay-button.png', {
    scale: 'device',
  });
  ```
  
  See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).

- Scroll the matched element into view after `scrollUntilVisible()` finds it, even on the first check. On the web, an element already rendered below the fold scrolls into view without a swipe. On a device, the engine drags a clipped element toward the middle of its scroll container. If the element keeps moving, the search stops trying after at most 10 seconds and still succeeds if the element reads as visible. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).

- Updated dependencies:
  - @e2e-dev/dom@0.0.1

## 0.1.1

### Patch Changes

- [#2505](https://github.com/e2e-inc/e2e/pull/2505) [`8fcd857`](https://github.com/e2e-inc/e2e/commit/8fcd857f537cfcd098ff35d0f56803ee5f4fafdf) Thanks [@kdy1](https://github.com/kdy1)! - `app.back()` returns once the window shows the page before: the document that loaded, or for an entry of the same document (a fragment or `pushState`, at the same URL too), the navigation to it. It used to return as the navigation started, so the next step could read the page it was leaving. With no page to go back to it fails with `NOT_ACTIONABLE`, as the reference now says. When the step's timeout runs out after the window was sent back, for example while the page before is still loading, it fails with `ACTION_MAY_HAVE_COMMITTED`.

- [#2568](https://github.com/e2e-inc/e2e/pull/2568) [`1619883`](https://github.com/e2e-inc/e2e/commit/161988329ee9dca3fb7348cca503464f135f0efc) Thanks [@21prnv](https://github.com/21prnv)! - `dragTo` drops on its target when the target is not next to the source. Before, an HTML drag to a target further away started but never dropped, and the step still passed.

- [#2599](https://github.com/e2e-inc/e2e/pull/2599) [`32d8043`](https://github.com/e2e-inc/e2e/commit/32d8043efcfdc8dfabce9372c00f74218b9a3352) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `electron()` types its platform as `'electron'`, so a test typed from a config with an Electron target can narrow its fixtures on `platform`.

- [#2512](https://github.com/e2e-inc/e2e/pull/2512) [`c182e1f`](https://github.com/e2e-inc/e2e/commit/c182e1fdbe79ba620d8d51383e37835216877ced) Thanks [@kdy1](https://github.com/kdy1)! - Text behind a modal dialog is found by `getByText`, as text behind inert content already was. A scoped query reaches the controls inside a `display: contents` wrapper. Node boxes sit where the page draws them under a page zoom, and a relative link reads against the page's `<base href>`.

- [#2506](https://github.com/e2e-inc/e2e/pull/2506) [`83a6319`](https://github.com/e2e-inc/e2e/commit/83a6319ffc857487641edc9c6735431c25ff535e) Thanks [@kdy1](https://github.com/kdy1)! - `electron.window({ url })` finds a window by its URL without reading the other windows' titles, and `electron.window({ title })` reads them in the order `electron.windows()` lists them, each within the lookup's time, so one busy window no longer holds up the match after it. A lookup that finds no window lists the open windows' titles or URLs. `electron.window()` refuses a matcher with no `title` or `url`, or one that is not a string or a RegExp, as `INVALID_ARGUMENT` (a RegExp from another realm is accepted), and every `electron` call reports a bad argument as the test's own mistake. `electron.evaluate()` and `window.evaluate()` refuse an argument that is not plain JSON as `INVALID_ARGUMENT`, as the web engine's `evaluate` does, instead of passing the app a different value. Arguments that used to pass and now fail: an object property that is `undefined` (`{ id, extra: undefined }`), a `Date`, a class instance, a non-finite number such as `Infinity`, and a function. Pass `undefined` properties left out, and a `Date` as `date.toISOString()`.

## 0.1.0

### Minor Changes

- [#2552](https://github.com/e2e-inc/e2e/pull/2552) [`10ab7c9`](https://github.com/e2e-inc/e2e/commit/10ab7c970f70784b10b4f7276f5e85d3f012e4fb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Release:** First public release of the Electron engine. It is experimental: the `electron()` options, the `electron` fixture, and how the engine behaves can change in any release, so pin an exact version.

### Patch Changes

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/electron`, the Electron engine. `engine: electron()` launches an Electron app (the project's `electron` package running `app.appPath`, or a packaged app through `executablePath`) on an empty user-data directory per attempt, and reads its windows through Chromium's accessibility tree over the DevTools protocol: observation, the `screen` locators and actions, test ids, masked screenshots, the app's windows as tabs, and the `electron` fixture with `evaluate` in the main process, `windows`, `waitForWindow`, `window`, `waitForDownload`, `onDialog`, and `locator`. It records video (the shown window's screencast, encoded with an ffmpeg it downloads on the first recording when the machine has none), and supports `app.back()`, `toBeInViewport`, computed-style reads, and in-memory `setInputFiles`. It uses only the public engine contract and has no runtime dependency: it starts the app and speaks the DevTools protocol itself, the windows over a pipe that opens no port. A window that has loaded no page does not hold up the launch, and a packaged app built with the `EnableNodeCliInspectArguments` fuse off launches too, without `electron.evaluate`. The app is started with only the variables a process needs to start and draw, plus `electron({ env })`, never the run's whole environment. `electron.onDialog('accept' | 'dismiss' | handler)` answers the app's `alert` and `confirm` dialogs, as `browser.onDialog` does on the web; one no handler takes is dismissed and fails the test's next step. A window that shows a local file outside the app's directory is not observed, traced, or captured. `electron` is a required peer: the fixture's types come from it.

- [#2439](https://github.com/e2e-inc/e2e/pull/2439) [`d12ffed`](https://github.com/e2e-inc/e2e/commit/d12ffed96bb63eef96604c53e7400c1aab279467) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(electron)` asserts on the active window and retries, as `expect(browser)` does on the web: `toHaveURL`, `toHaveTitle`, and `toHaveClass(locator, cls)`, each with `.not` and `{ timeout }`. `electron.waitForURL(url)` waits for the window's URL. [Wait and assert on the window](https://e2e.com/docs/electron#wait-and-assert-on-the-window)

- [#2502](https://github.com/e2e-inc/e2e/pull/2502) [`c2e9494`](https://github.com/e2e-inc/e2e/commit/c2e9494d1713f1d0d22bb6a627350b213c1caa32) Thanks [@kdy1](https://github.com/kdy1)! - A failed download of ffmpeg for video fails with `ELECTRON_INSTALL_FAILED`, as a failed Electron download does, instead of `ENGINE_FAILURE`. A machine with no ffmpeg on its `PATH` is checked once per process, not once per recording, and an app's `package.json` that starts with a byte order mark passes the `app.appPath` check.

- [#2508](https://github.com/e2e-inc/e2e/pull/2508) [`04bfd41`](https://github.com/e2e-inc/e2e/commit/04bfd4143bdf5a4a4ec598daf175cc74ba80d5fc) Thanks [@kdy1](https://github.com/kdy1)! - A control the page hides and draws another way (a checkbox under a styled label, a switch behind a custom track, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` when both are in the document's tree (around the host of a shadow tree it is slotted into, too), a disabled `<optgroup>`, its own `aria-disabled`, or an `aria-disabled` ancestor for a role it applies to (a widget, a link, a table row), its slot's included; checked by its own state when it is indeterminate, and by `aria-checked` for a tree item or an option too; an option selected by its own state; and its value, for a roleless editor (a hidden one by its text) and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.

- [#2470](https://github.com/e2e-inc/e2e/pull/2470) [`3f81c69`](https://github.com/e2e-inc/e2e/commit/3f81c69f925b327e18188ed0f0fb4c88fbab9c48) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Runs that need the Electron binary at the same time, in one project or in projects that link to one `electron` package, now wait for one download. Each used to extract it over the other, so a run failed with `ELECTRON_INSTALL_FAILED` or went on with a half-written binary.
  
  A run whose `ELECTRON_OVERRIDE_DIST_PATH` points back to the package's own `dist` also waits for extraction to finish and can recover an interrupted download.

- [#2500](https://github.com/e2e-inc/e2e/pull/2500) [`8b379eb`](https://github.com/e2e-inc/e2e/commit/8b379ebacae60754aea7e0bb67ddb00e0c1b088e) Thanks [@kdy1](https://github.com/kdy1)! - A failed `app.open()` says why it failed instead of `TEST_TIMEOUT`: the launch keeps a moment of the operation's time to ask the app and end it. A launch whose window loaded just as the wait ran out still sets the app up. On macOS the engine starts the app with `-ApplePersistenceIgnoreState YES`, so an app the engine killed in an earlier test no longer stalls its next launch behind a "reopen windows?" alert. A launch failure quotes a stderr line over 500 characters by its length only, a dialog handler from one attempt never answers the next one's dialogs, and an attempt ends cleanly when its user-data directory cannot be removed.

- [#2406](https://github.com/e2e-inc/e2e/pull/2406) [`36683ed`](https://github.com/e2e-inc/e2e/commit/36683edb31e75a9668244d4dc230bd11d72b2a82) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The `electron` fixture covers what a real app's suite needs beside `screen`:
  
  - `electron.launch({ launchArguments, env, cwd })` launches the app with arguments, environment variables, and a working directory of one test (`electron({ cwd })` sets the directory for every test), and `electron.userDataDir` is there before the launch, so a test can put data in it first. [Per-test arguments](https://e2e.com/docs/electron#launch-with-per-test-arguments)
  - `electron.keyboard` and `electron.mouse` send input to the active window, wherever its focus is: `await electron.keyboard.press('Escape')`. [Keyboard and mouse](https://e2e.com/docs/electron#keyboard-and-mouse)
  - `electron.activeWindow()` returns the window `screen` reads, and a window has `evaluate(fn, arg)`, which runs in its page, and `reload()`. [Run code in a window](https://e2e.com/docs/electron#run-code-in-a-window)
  
  Fixes:
  
  - A button drawn as an icon font's glyph and text, such as `<button><i class="fa fa-search"></i> Scan</button>`, is named `Scan`, as on the web. The glyph was part of its name, so `getByRole('button', 'Scan')` found nothing.
  - `getByText` on text in a container such as a toolbar, inside elements the accessibility tree leaves out, taps the text. It tapped the middle of the container, which could miss the element that handles the click.
  - A step that starts while the active window closes, such as a sign-in popup that closes itself, reads the window active after it instead of failing with `APP_NOT_OPEN`.
  - `locator.focus()` succeeds when the element hands focus to a part of itself, as a grid row does to its editor. It failed with `ACTION_FAILED`.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `electron.evaluate` types the `electron` module its function receives with the project's own `electron` package, a required peer, in place of `any`.

- [#2503](https://github.com/e2e-inc/e2e/pull/2503) [`4fb6cef`](https://github.com/e2e-inc/e2e/commit/4fb6cefd2294d838ed67437011f24171fdd0e905) Thanks [@kdy1](https://github.com/kdy1)! - A video recording ends in its close time when ffmpeg stops reading frames, a window never answers the start of its screencast, or the app's main process is too busy to answer the end of it; each used to hold the end of the test for good. A recording whose ffmpeg fails before it writes any video fails with `ENGINE_FAILURE` and leaves no empty file, and a capture of a window that loaded a page outside the app's directory while it was taken is dropped.

- [#2504](https://github.com/e2e-inc/e2e/pull/2504) [`c04c8e1`](https://github.com/e2e-inc/e2e/commit/c04c8e1bb16a2f9a1ce6aeed224e36e8c37de318) Thanks [@kdy1](https://github.com/kdy1)! - `electron.waitForWindow()` and `electron.waitForDownload()` count their trigger's time in their timeout, as `browser.waitForPopup()` and `browser.waitForDownload()` do: a trigger that hangs fails the wait at its timeout, and a window or download that arrives after it is not taken. A wait whose step is cancelled ends as `CANCELLED` at once, runs no trigger when cancelled before it starts, and shows no window it opened. A download wait also ends in its time while the app's main process is too busy to answer. A download the engine saves is numbered around a file of that name the app wrote in the downloads folder itself, rather than replacing it.

- [#2408](https://github.com/e2e-inc/e2e/pull/2408) [`727071e`](https://github.com/e2e-inc/e2e/commit/727071ea3e063208cf60033b6358134c68d80f6f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows, `electron({ executablePath })` must name the app's `.exe`. A shortcut, a script, a folder, a path without `.exe`, or the launcher a Squirrel installer leaves beside the app now fails the config check and `e2e doctor`, with the file to name instead.

- [#2412](https://github.com/e2e-inc/e2e/pull/2412) [`5a2adf1`](https://github.com/e2e-inc/e2e/commit/5a2adf15f23715044959de5f37263f21c157eb0b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows and Linux, screenshots and video of a window the app showed and then hid with `hide()` work. A screenshot used to wait out the whole timeout, and a recording wrote no video. The engine now starts every window with `backgroundThrottling` off.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.
