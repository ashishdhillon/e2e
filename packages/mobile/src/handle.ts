/**
 * The handle `runtime.launch()` returns: every operation of the contract on one
 * app on one device, each run against the surface the handle drives until
 * its first dispose revokes it. The worker's own surface outlives the handle
 * and carries the next one, so a stale handle must never reach it again.
 */

import { customLocator, type EngineCall, type EngineSessionHandle, type EngineStorageData, type RevocableHandle } from '@e2e-dev/core/engine';
import { DEVICE_ACTIONS, DEVICE_POINTER_ACTIONS } from './actions.ts';
import { contextMembers, deviceMetadata } from './device.ts';
import type { MobileExtension } from './engine.ts';
import { appLabel, navigationLink, screenLink } from './links.ts';
import type { MobileNavigateOptions } from './fixtures.ts';
import { navigateOptions, openOptions } from './launch-options.ts';
import type { AgentDeviceSurface, InstallAppOptions } from './surface.ts';
import type { InputBudget } from './support.ts';

/** One open handle on a mobile target: an app on one device, as `runtime.launch()` returns it. */
export type MobileHandle = EngineSessionHandle<MobileExtension>;

/** The surface behind each handle this package opened, for the unit tests that inspect it. */
const surfaces = new WeakMap<MobileHandle, RevocableHandle<AgentDeviceSurface>>();

/** The current surface, if the handle is still open. */
export function surfaceOf(handle: MobileHandle): AgentDeviceSurface | undefined {
  return surfaces.get(handle)?.current;
}

/**
 * Runs one operation under its call: its input budget, and the failure a
 * timed-out call ends with (`InputBudget.settle`). `mutates` marks an
 * operation whose commands may change the app without going through the
 * budget's `send`, such as a relaunch.
 */
async function operate<T>(
  held: RevocableHandle<AgentDeviceSurface>,
  label: string,
  call: EngineCall,
  run: (surface: AgentDeviceSurface, budget: InputBudget) => Promise<T>,
  mutates = false,
): Promise<T> {
  // Read inside the promise: a disposed handle's surface throws, and the call rejects with it.
  const surface = held.value;
  const budget = surface.inputBudget(label, call);
  try {
    return await run(surface, budget);
  } catch (cause) {
    throw budget.settle(cause, mutates);
  }
}

/** The handle on `held`'s surface; disposing it revokes the surface and runs the worker's close once. */
export function sessionHandle(held: RevocableHandle<AgentDeviceSurface>): MobileHandle {
  const handle: MobileHandle = {
    observe: (options, call) => operate(held, 'observe', call, (surface, budget) => surface.observe(call, options, budget)),
    locate: (expression, call) => operate(held, 'locate', call, (surface, budget) => surface.locate(expression, call, budget)),
    measureViewportIntersection: (ref, call) => operate(held, 'viewport intersection', call, (surface, budget) => surface.viewportIntersection(ref, call, budget)),
    perform: (ref, action, call) => operate(held, action.kind, call, (surface, budget) => surface.perform(ref, action, call, budget)),
    actions: { kinds: DEVICE_ACTIONS },
    performAt: (point, action, call) => operate(held, action.kind, call, (surface, budget) => surface.performAt(point, action, call, budget)),
    pointerActions: { kinds: DEVICE_POINTER_ACTIONS },
    info: async () => held.value.info(),
    // Agent navigation stays locked to http(s) and app.linkBase's scheme; test screen.navigate accepts custom deep links and { app }.
    navigate: async ({ url, options }, call) => {
      const checked = navigateOptions(options as MobileNavigateOptions | undefined);
      if (call.origin === 'agent') {
        await operate(held, 'open link', call, (surface, budget) => surface.navigate(navigationLink(url, surface.linkBase), checked.app, call.signal, budget));
        return;
      }
      await operate(held, 'screen.navigate', call, (surface, budget) => surface.navigate(screenLink(url, surface.linkBase), checked.app, call.signal, budget));
    },
    back: (call) => operate(held, 'back', call, (surface, budget) => surface.back(call, budget)),
    openApp: (options, call) => operate(held, 'app.open', call, (surface, budget) => surface.openRequestedApp(openOptions(options), call.signal, budget), true),
    reset: (call) => operate(held, 'reset', call, (surface) => surface.reset(call), true),
    closeApp: (call) => operate(held, 'close', call, (surface) => surface.closeApp(call.signal), true),
    keyboard: {
      type: ({ text, replace }, call) => operate(held, 'type', call, (surface, budget) => surface.typeText(text, { replace: replace === true }, call, budget)),
      press: ({ key, modifiers }, call) =>
        operate(held, 'press', call, (surface, budget) => surface.pressFocusedKey(modifiers === undefined || modifiers.length === 0 ? key : `${modifiers.join('+')}+${key}`, call, budget)),
      dismiss: (call) => operate(held, 'keyboard dismiss', call, (surface, budget) => surface.dismissKeyboard(call.signal, budget)),
    },
    artifacts: {
      screenshot: (options, call) => operate(held, 'screenshot', call, (surface, budget) => surface.screenshot(options, call, budget)),
      startVideo: (call) => operate(held, 'start video', call, (surface) => surface.startVideo(call)),
      stopVideo: (call) => operate(held, 'stop video', call, (surface) => surface.stopVideo(call)),
    },
    ...(held.value.supportsStorage
      ? {
          storage: {
            get: (call: EngineCall) => operate(held, 'storage read', call, (surface) => surface.captureState(call)),
            set: (storage: EngineStorageData, call: EngineCall) =>
              operate(held, 'storage write', call, (surface) => surface.restoreState(storage, call), true),
          },
        }
      : {}),
    extend: (step) => {
      const appId = (app?: string): string => appLabel(app ?? held.current?.pinnedApp ?? 'app');
      return {
        context: contextMembers(held, step),
        metadata: deviceMetadata(held),
        app: {
          install: step(
            { name: 'app.install', label: (appPath?: string) => appPath ?? held.current?.appPath ?? 'appPath' },
            (call, appPath?: string, options?: InstallAppOptions) => held.value.installApp(appPath, options ?? {}, call.signal),
          ),
          uninstall: step({ name: 'app.uninstall', label: appId }, (call, app?: string) => held.value.uninstallApp(app, call.signal)),
          isInstalled: step({ name: 'app.isInstalled', label: appId }, (call, app?: string) => held.value.isAppInstalled(app, call.signal)),
        },
        screen: (own, screenStep) => ({
          viewport: screenStep({ name: 'screen.viewport' }, (call) => held.value.viewport(call, held.value.inputBudget('screen.viewport', call))),
          locator: (selector: string) => customLocator(own, { kind: 'custom', type: 'selector', value: selector }),
        }),
        keyboard: (core, screenStep) => {
          if (core.dismiss === undefined) throw new Error('Mobile handles require keyboard.dismiss');
          return {
            ...core,
            dismiss: core.dismiss,
            isShown: screenStep({ name: 'screen.keyboard.isShown' }, (call) => held.value.keyboardShown(call.signal, held.value.inputBudget('screen.keyboard.isShown', call))),
          };
        },
      };
    },
    dispose: (options) => held.dispose(options),
  };
  surfaces.set(handle, held);
  return handle;
}
