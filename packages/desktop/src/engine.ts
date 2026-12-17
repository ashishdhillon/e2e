/**
 * The desktop engine for e2e: a desktop body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine` and adds
 * its members to `context` the way the browser engine adds its own.
 */

import { createRequire } from 'node:module';
import {
  defineEngine,
  EngineError,
  portableAppPath,
  revocableHandle,
  rejectUnknownOptions,
  type Engine,
  type EngineSessionHandle,
  type LocatorActionKind,
  type PointerActionKind,
} from '@e2e-dev/core/engine';
import { validateDesktopApp, type DesktopApp } from './app.ts';
import type { AppOpenOptions } from '@e2e-dev/core';
import { loadNativeDriver, type DesktopDriver } from './driver.ts';
import type { DesktopExtension } from './fixtures.ts';
import { hostPlatform, requireSupportedOS, resolveOptions, unsupportedPlatform, type DesktopOptions, type DesktopPlatform, type ResolvedDesktopOptions } from './options.ts';
import { DesktopSurface } from './surface.ts';

/**
 * What `perform` honors without physical input: the accessibility API (UI
 * Automation on Windows), and keys sent into the app's own event queue (its
 * window's message queue on Windows), which reach its key window while it
 * stays in the background. On Windows a key combo with a modifier (other than
 * Shift with a letter) needs the real keyboard, so the driver refuses it
 * without physical input.
 */
const ACTIONS: readonly LocatorActionKind[] = ['tap', 'secondaryTap', 'fill', 'clear', 'check', 'uncheck', 'focus', 'scrollIntoView', 'selectOption', 'swipe', 'press'];

/** What physical input adds: a double click and the pointer over a control, which need the real pointer, and taps at a point. */
const PHYSICAL_ACTIONS: readonly LocatorActionKind[] = [...ACTIONS, 'doubleTap', 'hover'];
const PHYSICAL_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'secondaryTap', 'hover'];

/** One desktop context. Its operations fail with `INVALID_STATE` after disposal. */
export type DesktopHandle = EngineSessionHandle<DesktopExtension>;

/**
 * The handle `desktop()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface DesktopEngine<Platform extends string = string> extends Engine<undefined, Platform, DesktopExtension, object> {}

/**
 * Drives one app on this machine, one context at a time. The platform
 * is the host OS (`macos` or `windows`). A config can load on any OS,
 * but preparation rejects an unsupported host before the first test.
 */
export function desktop(options: DesktopOptions): DesktopEngine<DesktopPlatform> {
  // Off macOS and Windows the label is never used: the run stops in `provision`.
  const platform = hostPlatform() ?? 'macos';
  return defineDesktop(resolveOptions(options), platform, loadNativeDriver, validateDesktopApp(options?.app, platform), true);
}

/** `desktop()` over options already resolved and a given driver loader; tests pass a scripted one. */
export function defineDesktop(
  resolved: ResolvedDesktopOptions,
  platform: DesktopPlatform,
  loadDriver: () => DesktopDriver,
  app: DesktopApp,
  checkHost = false,
): DesktopEngine<DesktopPlatform> {
  const appIdentity = app.bundleId ?? portableAppPath(app.appPath);
  return defineEngine<undefined, DesktopPlatform, DesktopExtension>({
    name: 'desktop',
    version: ownVersion(),
    platform,
    ...(appIdentity === undefined ? {} : { appIdentity }),
    doctor: async (doctorOptions) =>
      checkHost && hostPlatform() === undefined
        ? [{ id: 'platform', status: 'fail' as const, message: unsupportedPlatform() }]
        : await new DesktopSurface(resolved, platform, loadDriver).doctor({ ...doctorOptions, app }),
    async provision({ demand }) {
      if (checkHost) requireSupportedOS();
      // A missing driver should fail preflight before any app starts.
      loadDriver();
      // Even differently named targets drive the same desktop.
      return { limit: 1, reservedResources: demand > 0 ? ['desktop'] : [] };
    },
    start: async (startOptions) => {
      if (checkHost) requireSupportedOS();
      const surface = new DesktopSurface(resolved, platform, loadDriver);
      try {
        await surface.start({ ...startOptions, app, env: process.env });
      } catch (cause) {
        // A failed start leaves no runtime for core to dispose.
        await surface.dispose(startOptions.signal).catch(() => undefined);
        throw cause;
      }
      // Block new opens before teardown starts waiting for the app to quit.
      let disposed = false;
      return {
        launch: async (openOptions) => {
          rejectUnknownOptions('desktop launch', openOptions.overrides, []);
          if (disposed) throw new EngineError('INVALID_STATE', 'cannot open a context on a disposed desktop runtime', { retryable: false });
          // Before the surface is taken: a cancelled open leaves it free for the next context.
          if (openOptions.signal.aborted) throw new EngineError('CANCELLED', 'opening the desktop handle was cancelled', { retryable: false });
          surface.open(openOptions);
          return openHandle(surface, resolved.physicalInput);
        },
        dispose: ({ signal, timeoutMs }) => {
          disposed = true;
          return surface.dispose(signal, timeoutMs);
        },
      };
    },
  });
}

/**
 * A disposed handle must never reach the app that the next context opens
 * on the same surface.
 */
function openHandle(surface: DesktopSurface, physical: boolean): DesktopHandle {
  const held = revocableHandle(surface, ({ signal, timeoutMs }) => surface.close(signal, timeoutMs), 'desktop context');
  return {
    observe: async (options, call) => held.value.observe(call, options),
    locate: async (expression, call) => held.value.locate(expression, call),
    perform: async (ref, action, call) => held.value.perform(ref, action, call),
    actions: { kinds: physical ? PHYSICAL_ACTIONS : ACTIONS },
    ...(physical ? { performAt: async (point, action, call) => held.value.performAt(point, action, call), pointerActions: { kinds: PHYSICAL_POINTER_ACTIONS } } : {}),
    info: async () => held.value.info(),
    async openApp(given, call) {
      const options = given as AppOpenOptions | undefined;
      rejectUnknownOptions('app.open', options, ['restart']);
      await held.value.openApp(call, options?.restart);
    },
    closeApp: async (call) => held.value.closeApp(call.signal, call.timeoutMs),
    // Keystrokes into whatever has focus: into the app's event queue, or with `physicalInput` through the real keyboard.
    keyboard: {
      type: async ({ text, replace }, call) => held.value.typeText(text, { replace: replace === true }, call),
      press: async ({ key, modifiers }, call) => held.value.pressKey([...(modifiers ?? []), key].join('+'), call),
    },
    artifacts: {
      screenshot: async (options, call) => new Blob([await held.value.screenshot(options, call)], { type: 'image/png' }),
    },
    // No `open`: only the app opens a window.
    screens: {
      list: async (call) => held.value.screens(call),
      focus: async ({ id }, call) => held.value.activateScreen(id, call),
      close: async ({ id }, call) => held.value.closeScreen(id, call),
    },
    extend: () => ({
      metadata: {
        get driverVersion() {
          return held.value.driverVersion;
        },
      },
    }),
    dispose: (options) => held.dispose(options),
  };
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
