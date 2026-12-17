/**
 * `@e2e-dev/web/engine`: the `web()` factory and its types, without `test`,
 * so a program that drives a browser with `@e2e-dev/core` never loads the test
 * runner. The main entry re-exports all of it beside `test`.
 */

export { web, surfaceOf } from './engine.ts';
/** The engine factory again, as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { web as default } from './engine.ts';
export type { PlaywrightLiveSurface, WebEngine, WebServedEngine } from './engine.ts';
export type { WebConnectOptions, WebLaunchOptions, WebAppBaseOptions, WebAppOptions, WebOptions, WebScreencastOptions } from './options.ts';
export type { WebInitScript } from './init-scripts.ts';
export type { WebMedia } from './media.ts';
export type { BrowserClock, ClockTicks, ClockTime } from './clock.ts';
export type {
  BrowserDownloadContext,
  BrowserLease,
  BrowserProvider,
  BrowserProviderDownloads,
  BrowserProviderScope,
  BrowserReleaseContext,
  BrowserRequest,
  WebResource,
} from './provider.ts';
export type { ProviderRecordContext, ProviderRecording, ProviderRecordingResult, ProviderRecordingStopContext } from './provider-recording.ts';
export { releaseEach } from './sweep.ts';
export type { SweepOutcome } from './sweep.ts';
export type { BrowserName, CdpTarget } from './browser-connection.ts';
export type { Dialog, DialogHandler } from './dialogs.ts';
export type {
  BrowserMembers,
  Cookie,
  CookieFields,
  CookieFilter,
  PageResponse,
  RouteContinueOverrides,
  RouteFulfillResponse,
  RouteMatcher,
  WebRequest,
  WebResponse,
  WebMetadata,
  WebRoute,
} from './browser.ts';
export type { WebMcp, WebMcpTool } from './webmcp.ts';

export type { FrameScreen, WebApp, WebContext, WebContextMembers, WebExtension, WebKeyboard, WebMouse, WebScreen, WebScreenMembers, WebTypeOptions } from './fixtures.ts';
export type { NavigationEvent } from './page-members.ts';

