/** The `web()` engine for Chromium, driven over the DevTools protocol with no Playwright runtime. */

import type { Engine } from '@e2e-dev/core/engine';
import { defineWebEngine, type ValidatedWebApp } from '../definition.ts';
import type { WebExtension } from '../fixtures.ts';
import type { WebLaunchOptions } from '../options.ts';
import type { WebResource } from '../provider.ts';
import type { WebSettings } from '../worker.ts';
import { ChromiumWorker } from './worker.ts';

/** Creates the Chromium engine for resolved `web()` settings. */
export function chromiumEngine(
  settings: WebSettings,
  app: ValidatedWebApp,
): Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {
  return defineWebEngine(settings, app, (options, resolved) => ChromiumWorker.start(settings, options, resolved));
}
