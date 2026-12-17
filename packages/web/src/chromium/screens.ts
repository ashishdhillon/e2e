/**
 * The Chromium engine's `screens` group: the handle's tabs, each addressable
 * on its own. A call that names a tab reads or acts on it in the background;
 * `focus` alone shows it.
 */

import type { EngineCall, EngineScreen, EngineScreens } from '@e2e-dev/core/engine';
import { NO_PAGE_OPEN } from '../tab-target.ts';
import { invalidState } from '../support.ts';
import type { ChromiumSurface, ChromiumTab } from './surface.ts';

/** Reads the url or title of the call's tab, refusing when the handle has none open. */
function readTab(surface: ChromiumSurface, call: EngineCall, field: 'title' | 'url'): Promise<string> {
  return surface.guard(call, field, (operation) => {
    if (!surface.openTabs().some((tab) => surface.isOpen(tab))) throw invalidState(NO_PAGE_OPEN);
    return surface.onTab(operation, async ({ page }) => (field === 'title' ? page.title(operation) : page.url()));
  });
}

/** One open tab as a screen. */
async function describe(surface: ChromiumSurface, tab: ChromiumTab): Promise<EngineScreen> {
  return { id: surface.idOf(tab), title: await tab.page.title(), location: tab.page.url() };
}

/** The `screens` group of `surface`'s handle: a call that names a tab reads or acts on it in the background. */
export function chromiumScreensOf(surface: ChromiumSurface): Required<EngineScreens> {
  return {
    url: (call) => readTab(surface, call, 'url'),
    title: (call) => readTab(surface, call, 'title'),
    list: (call) => surface.guard(call, 'screens', async () => {
      const tabs = surface.openTabs().filter((tab) => surface.isOpen(tab));
      const listed = await Promise.all(tabs.map(async (tab) => {
        try {
          return await describe(surface, tab);
        } catch (cause) {
          // A tab that closed while it was read is not an open screen.
          if (tab.page.isClosed()) return undefined;
          throw cause;
        }
      }));
      if (call.screenId !== undefined && !listed.some(Boolean)) throw invalidState(NO_PAGE_OPEN);
      return {
        screens: listed.filter((screen) => screen !== undefined),
        primaryId: listed[tabs.findIndex((tab) => surface.isFirst(tab))]?.id,
        activeId: listed[tabs.findIndex((tab) => surface.shownTab() === tab)]?.id,
      };
    }),
    focus: ({ id }, call) => surface.guard(call, 'screen', (current) => surface.showTab(surface.target(id).tab, current.signal)),
    close: ({ id }, call) => surface.guard(call, 'screen', () => surface.closeTab(surface.target(id).tab)),
    open: (call) => surface.guard(call, 'screen', async (current) => {
      const tab = await surface.openTab(current.signal);
      return { id: surface.idOf(tab), title: '', location: 'about:blank' };
    }),
  };
}
