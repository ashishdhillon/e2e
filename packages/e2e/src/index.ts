/** Public sdk-0.1 entrypoint. */

export { afterAll, afterEach, beforeAll, beforeEach, createTest, describe, test } from './collect/registry.ts';
export { defineConfig, defineService } from './config/define.ts';
export { expect } from './expect/index.ts';
export { credentials, secrets } from '@e2e-dev/core/lib/secrets';
export { unique } from '@e2e-dev/core/lib/params';
export { AgentError, isAgentError } from '@e2e-dev/core/lib/agent/error';
// The markdown page the `markdown` reporter writes, for a reporter that posts
// it elsewhere: @e2e-dev/github renders the pull request comment from it,
// folding a --last-failed rerun into the runs before it first.
export { renderMarkdownReport } from './report/markdown.ts';
export { foldLastRun } from './report/fold.ts';
export type { MarkdownReportOptions } from './report/markdown.ts';

export type * from '@e2e-dev/core/lib/types';
export type * from './types/artifacts.ts';
export type { RecordingMode, CommandConfig, TargetApp, ExpectConfig, Target, ProjectConfig } from './types/project.ts';
export type { LaunchFixture, TestContext as Context, TestLaunchOptions, TestWindowContext as WindowContext } from './types/context.ts';
export type * from './types/test.ts';
export type * from './types/expect.ts';
export type { CopyableServiceValue, Service, ServiceMap, ServiceNeeds, ServiceStartContext, ServiceValue, ServiceValues } from './types/services.ts';
export type {
  ConfigLaunch,
  ContextFixtures,
  FixtureScope,
  SetupSession,
  TestFixtures,
  FixtureDefinitions,
  FixtureFn,
  FixtureOverride,
  FixtureOverrides,
  SuiteFixtures,
  TestFixtureDefinition,
  WorkerFixtureDefinition,
  WorkerFixtures,
} from './types/fixtures.ts';
export type * from './run-types.ts';
export type {
  ExecutorActions,
  ExecutorAnswer,
  ExecutorAttempt,
  ExecutorBudgets,
  ExecutorExtension,
  ExecutorImage,
  ExecutorModelCall,
  ExecutorNode,
  ExecutorObservation,
  ExecutorObserveOptions,
  ExecutorPixels,
  ExecutorQuestion,
  ExecutorStep,
  ExecutorTarget,
  ExecutorVerb,
  PointDragResult,
  PointHit,
  PointTapResult,
  ReplayedPrefix,
  ReplayHandOffReason,
  StepExecutor,
  StepExecutorContext,
  StepVerdict,
  StepVerdictStatus,
} from '@e2e-dev/core/lib/agent/executor';
export type { StepTurn, VisionDegradation } from '@e2e-dev/core/lib/run/steps';
export type { CollectedTestInfo, PausedKey, PausedStep, RunEvent, RunEventOf, RunExitCode, RunStatus } from './run/events.ts';
export type { EngineAppDeclaration, EngineBasicAuth } from '@e2e-dev/core/lib/engine/index';
