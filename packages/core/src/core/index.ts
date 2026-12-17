/**
 * `@e2e-dev/core`: drive a browser or a device from plain code. No test
 * runner, config file, report, or `expect`. `context.agent` loads the AI SDK
 * on its first call, so a program that never calls it never loads it. The
 * test runner, `e2e`, is built on it.
 */

export { launch, prepare, type LaunchOptions, type PrepareOptions, type PreparedEngine } from './launch.ts';
export { secrets } from '../secrets.ts';
export type { AgentConfig, AgentsConfig } from '../types/agent-config.ts';
export type { AppConfig, Secrets, SecretsConfig } from '../types.ts';
export { ConfigurationError, isE2EError, type ErrorCategory, type ErrorDetails } from '../internal/errors.ts';
export type { Engine } from '../engine/index.ts';
export type { Context, ContextStorage, ContextOptions, WindowContext } from '../types/context.ts';
export type { ContextBase, EngineContextOf, EnginePlatformOf, EngineOverridesOf, SupportsMultipleContexts, WindowScreens } from '../types/context.ts';
export type { SessionEvent } from '../engine/session.ts';
export type {
  ActionOptions,
  ActOptions,
  Agent,
  App,
  AppError,
  AppOpenOptions,
  ScreenScreenshotOptions,
  CacheConfig,
  CacheMode,
  AppPermissionState,
  ClickOptions,
  FilePayload,
  JsonPrimitive,
  JsonValue,
  KeyModifier,
  LaunchArgumentValue,
  LaunchArguments,
  Keyboard,
  Locator,
  LogEntry,
  LogLevel,
  LogLocation,
  LogStream,
  LongPressOptions,
  Point,
  PressSequentiallyOptions,
  RecordedVideo,
  RecordedVideoFile,
  RecordedVideoLink,
  RecordingOptions,
  Role,
  RoleAlias,
  RoleOptions,
  ScrollDirection,
  ScrollEdge,
  ScrollUntilVisibleOptions,
  Screen,
  ScreenQueries,
  ScreenCoordinate,
  ScreenMatcher,
  ScreenPoint,
  ScreenshotClip,
  Secret,
  SelectOption,
  SwipeOptions,
  SwipePathOptions,
  TapOptions,
  TextMatch,
  TextMatchOptions,
  WindowScreen,
} from '../types.ts';
