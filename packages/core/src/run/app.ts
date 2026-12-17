/**
 * The app of one session: its lifecycle (`open`, `close`, storage,
 * screenshots, recordings) as steps, and the `app` object a context and the
 * test's `app` fixture hold.
 */

import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isFileApp } from '../config/app.ts';
import { addMembers } from './context.ts';
import { asEngineError, classifyError, ConfigurationError, E2EError, errorMessage, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { stepTimeout } from '../internal/time.ts';
import { containsSensitiveUrl, hasResidualSensitiveUrl, navigationLabel, printableUrl, redactUrlsInText } from '../internal/urls.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import type { ActionOptions, App, ScreenScreenshotOptions, RecordedVideo, RecordingOptions } from '../types.ts';
import { captureAppScreenshot, describeAppScreenshot, parseAppScreenshotCall } from './app-screenshot.ts';
import type { ClientEnvironment } from './client.ts';
import { sessionRecordings } from './recordings.ts';
import { adoptSecrets, appSecretRevision, sessionLedger } from './secrecy.ts';
import { rememberStorage, restorableStorage } from './storage-blob.ts';

/** Lifecycle, screen actions and storage for one session. */
export interface AppLifecycle extends App {
  /** Opens the configured URL or pinned app before the first observation. Returns whether anything opened. */
  openInitial(): Promise<boolean>;
  /** Opens `url` as written on the first screen, as the engine's `navigate` resolves it. */
  navigate(url: string, options?: ActionOptions): Promise<void>;
  /** Closes the app when it runs and clears persisted storage; the app stays closed. */
  clear(): Promise<void>;
  back(options?: ActionOptions): Promise<void>;
  screenshot(labelOrOptions?: string | ScreenScreenshotOptions, options?: ScreenScreenshotOptions): Promise<string>;
  startRecording(options?: RecordingOptions): Promise<void>;
  stopRecording(): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
  /** Reads the persisted storage as one opaque blob. */
  readStorage(): Promise<Blob>;
  /** Closes the app when it runs and replaces the persisted storage with a blob `readStorage` read; the app stays closed. */
  writeStorage(storage: unknown): Promise<void>;
}

function unreachableApp(cause: unknown, url: string, hint = 'check that the app is running at this URL'): InfrastructureError | undefined {
  const engineUnreachable = asEngineError(cause);
  const reason =
    isE2EError(cause) && cause.code === 'APP_UNREACHABLE'
      ? cause.message
      : engineUnreachable?.code === 'APP_UNREACHABLE'
        ? engineUnreachable.message
        : undefined;
  if (reason === undefined) return undefined;
  const trimmed = reason.trim();
  // Only echo a bare network error token (never free-form messages or relative paths that could carry query tokens).
  const detail = /^[A-Za-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed : '';
  return new InfrastructureError(
    'APP_UNREACHABLE',
    detail === '' ? `nothing answered at ${url}; ${hint}` : `nothing answered at ${url} (${detail}); ${hint}`,
    // Driver errors and nested causes can echo the original URL.
    { cause: new Error(detail === '' ? 'APP_UNREACHABLE' : detail) },
  );
}

/** The target's navigation base for step labels: `app.url`, else a declared deep-link base such as `app.linkBase`. */
function labelBaseOf(app: ResolvedTarget['app']): string | undefined {
  if (app.base !== undefined) return app.base.href;
  const linkBase = app.declared['linkBase'];
  return typeof linkBase === 'string' && linkBase.trim() !== '' ? linkBase : undefined;
}

/** Strips only the `file://...:line:col` module location on JS stack-frame lines so loader query params do not look like navigation URLs. */
function stackWithoutModuleFrames(stack: string): string {
  return stack
    .split('\n')
    .map((line) => (/^\s+at\s/.test(line) ? line.replace(/file:\/\/[^\s)]+:\d+:\d+/g, '') : line))
    .join('\n');
}

/** True when an error message, stack text, or nested cause quotes a URL carrying credentials, query parameters, or a fragment. */
function causeHasSensitiveUrl(cause: unknown, seen = new WeakSet<object>()): boolean {
  if (cause === null || cause === undefined) return false;
  if (typeof cause === 'object') {
    if (seen.has(cause)) return false;
    seen.add(cause);
  }
  if (containsSensitiveUrl(errorMessage(cause))) return true;
  if (cause instanceof Error) {
    if (cause.stack !== undefined && containsSensitiveUrl(stackWithoutModuleFrames(cause.stack))) return true;
    if ('cause' in cause && cause.cause !== undefined && causeHasSensitiveUrl(cause.cause, seen)) return true;
    if (cause instanceof AggregateError && cause.errors.some((each) => causeHasSensitiveUrl(each, seen))) return true;
  }
  return false;
}

/** Preserve the error category and scrubbed diagnostic without carrying a credential-bearing driver stack or nested cause into the report. */
function failedOpen(target: Pick<ResolvedTarget, 'app'>, url: string, cause: unknown): unknown {
  const { base } = target.app;
  const resolved = URL.parse(url, base?.href);
  if (resolved !== null && ['http:', 'https:'].includes(resolved.protocol)) {
    const unreachable = unreachableApp(cause, printableUrl(resolved.href), target.app.unreachableHint);
    if (unreachable !== undefined) return unreachable;
  }
  const label = navigationLabel(url, labelBaseOf(target.app));
  const trimmed = url.trim();
  const resolvedSensitive =
    resolved !== null && (resolved.username !== '' || resolved.password !== '' || resolved.search !== '' || resolved.hash !== '');
  if (label === trimmed && !resolvedSensitive && !causeHasSensitiveUrl(cause)) return cause;
  // Keep URL-free configuration/setup diagnostics (e.g. APP_URL_REQUIRED, TEST_SETUP_FAILED) when they never echo the raw input.
  if (
    isE2EError(cause) &&
    (cause.code === 'APP_URL_REQUIRED' || cause.code === 'TEST_SETUP_FAILED' || cause.code === 'POLICY_DENIED' || cause.code === 'INVALID_ARGUMENT') &&
    !cause.message.includes(trimmed) &&
    !causeHasSensitiveUrl(cause) &&
    (trimmed.indexOf('?') === -1 || !cause.message.includes(trimmed.slice(trimmed.indexOf('?')))) &&
    (trimmed.indexOf('#') === -1 || !cause.message.includes(trimmed.slice(trimmed.indexOf('#'))))
  ) {
    return cause;
  }
  const { category, code, retryable } = classifyError(cause);
  const fallback = label === '' ? 'navigation failed' : `navigation to ${label} failed`;
  // When the caller's own input or base URL carried sensitive parts, never echo driver text (prevents partial-match leaks on malformed/spaced inputs).
  if (label !== trimmed || resolvedSensitive) return new E2EError(category, code, fallback, { retryable });
  // For clean inputs whose driver error quoted a sensitive redirect URL, keep the scrubbed diagnostic if no residual query/fragment/userinfo remains; otherwise fail closed.
  const scrubbed = redactUrlsInText(errorMessage(cause));
  const safe = scrubbed.trim() === '' || hasResidualSensitiveUrl(scrubbed) ? fallback : scrubbed;
  return new E2EError(category, code, safe, { retryable });
}

interface RecordingFacts {
  readonly file: string;
  readonly stamp: string;
  readonly capturedMs: number;
  readonly http: boolean;
  readonly hasAppSecrets: () => boolean;
}

const recordingsSlot = realmSlot<WeakMap<readonly RecordedVideo[], RecordingFacts>>('e2e.recordingFacts.v1');

/** The runner and the test can load different installations of the same version. */
function recordingFacts(): WeakMap<readonly RecordedVideo[], RecordingFacts> {
  let facts = recordingsSlot.get(globalThis);
  if (facts === undefined) {
    facts = new WeakMap();
    recordingsSlot.set(globalThis, facts);
  }
  return facts;
}

/** A replaced or changed artifact is no longer the recording the user approved. */
function recordingStamp(file: string): string | undefined {
  try {
    const stat = lstatSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/') : undefined;
  } catch {
    // Normal recording does not depend on the optional comparison feature.
    return undefined;
  }
}

/** Returns current facts for an original local recording, never a link, copy or substituted file. */
export function recordedVideoInfo(videos: readonly RecordedVideo[]) {
  const saved = recordingFacts().get(videos);
  if (!saved) return undefined;
  const video = videos[0];
  if (videos.length !== 1 || !video || !('path' in video) || video.path !== saved.file) return undefined;
  if (recordingStamp(saved.file) !== saved.stamp) return undefined;
  return { file: saved.file, capturedMs: saved.capturedMs, http: saved.http, hasAppSecrets: saved.hasAppSecrets() };
}

/** What the app lifecycle of a session is built from. */
export type LifecycleEnvironment = Pick<ClientEnvironment, 'config' | 'steps' | 'target' | 'session' | 'artifacts'>;

/** Builds the app lifecycle of `environment`'s session over the screen `engine` names. */
export function appLifecycle(environment: LifecycleEnvironment, engine: LocatorEngine): AppLifecycle {
  const { config, steps, target } = environment;
  const recordings = sessionRecordings(environment.session, target.name);
  /** The session recorder follows the active screen even when called on a background tab. */
  const recordingOperation = () => {
    const { screenId: _screen, ...operation } = engine.operation();
    return operation;
  };
  /** What bounds an open or a close: the default a program set, else the test's timeout. */
  const lifecycleMs = (): number => engine.lifecycleTimeout ?? config.timeout;

  /** The engine's storage capability, or a refusal naming the requested operation. */
  const storage = (operation: 'get' | 'set') => {
    const { captureState, restoreState } = engine.session;
    if (captureState === undefined || restoreState === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `context.storage.${operation}() cannot run on target "${target.name}": engine ${target.engine.name} has no storage capability`);
    }
    return { capture: captureState, restore: restoreState };
  };

  const { logs, errors } = steps.appLogs.streams({ owner: 'app', steps, session: environment.session });

  return {
    async openInitial() {
      const { base } = target.app;
      if (engine.session.app.hasOpen) {
        try {
          await this.open();
          return true;
        } catch (cause) {
          // An engine with no configured app.url and no pinned app has nothing to open yet (APP_URL_REQUIRED on browsers, UNSUPPORTED_CAPABILITY on unpinned devices).
          if (
            base === undefined &&
            isE2EError(cause) &&
            (cause.code === 'APP_URL_REQUIRED' || (target.app.appIdentity === undefined && cause.code === 'UNSUPPORTED_CAPABILITY'))
          ) {
            return false;
          }
          throw cause;
        }
      }
      if (base !== undefined) {
        if (engine.session.verbs.has('navigate')) {
          await this.navigate(base.href);
          return true;
        }
        throw new ConfigurationError(
          'UNSUPPORTED_CAPABILITY',
          `target "${target.name}" sets app.url, but engine ${target.engine.name} can neither open the app nor navigate to ${base.href}`,
        );
      }
      return false;
    },
    async open(options) {
      if (typeof options === 'string') {
        const hint = engine.session.verbs.has('navigate') ? ': open one with screen.navigate(path)' : '';
        throw new TestError('INVALID_ARGUMENT', `app.open() takes an options object, not a path${hint}`);
      }
      if (options !== undefined && !isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes an options object');
      if (options?.restart !== undefined && typeof options.restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
      const { timeout: requested, ...given } = options ?? {};
      const timeout = stepTimeout(requested, 'app.open') ?? lifecycleMs();
      await steps.run('app', 'app.open', options?.restart === true ? '{ restart: true }' : '', async () => {
        try {
          await engine.session.app.open(engine.operation(timeout), options === undefined ? undefined : given);
        } catch (cause) {
          throw target.app.base === undefined ? cause : failedOpen(target, target.app.base.href, cause);
        }
      });
    },
    async close(options) {
      rejectUnknownOptions('app.close', options, ['timeout']);
      const timeout = stepTimeout(options?.timeout, 'app.close') ?? lifecycleMs();
      await steps.run('app', 'app.close', '', () => engine.session.app.close(engine.operation(timeout)));
    },
    navigate: (url, options) => {
      const api = 'screen.navigate';
      return steps.run('app', api, navigationLabel(url, labelBaseOf(target.app)), async () => {
        if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', `${api} takes the URL to open, as a string`);
        if (options !== undefined && !isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', `${api} takes an options object`);
        if (!engine.session.verbs.has('navigate')) {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `${api}() cannot run on target "${target.name}": engine ${target.engine.name} opens no URL or link, it launches the app and takes no path`,
          );
        }
        const { timeout: requested, ...given } = (options ?? {}) as ActionOptions & Record<string, unknown>;
        const extra = Object.keys(given).length > 0 ? given : undefined;
        try {
          await engine.session.app.navigate(
            url,
            engine.operation(stepTimeout(requested, api) ?? engine.navigationTimeout ?? lifecycleMs()),
            extra,
          );
        } catch (cause) {
          throw failedOpen(target, url, cause);
        }
      });
    },
    // Like restore, reset owns the close so a refused operation leaves the running app alone.
    clear: () => steps.run('app', 'context.storage.clear', '', () => engine.session.app.reset(engine.operation(lifecycleMs()))),
    back: (options) => steps.run('app', 'screen.back', '', async () => {
      const api = 'screen.back';
      rejectUnknownOptions(api, options, ['timeout']);
      if (!engine.session.verbs.has('back')) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() is unavailable on target "${target.name}"`);
      }
      await engine.session.app.back(engine.operation(stepTimeout(options?.timeout, api) ?? engine.actionTimeout));
    }),
    screenshot: async (labelOrOptions, options) => {
      const call = parseAppScreenshotCall(labelOrOptions, options);
      return steps.run('app', 'screen.screenshot', describeAppScreenshot(call), async () => {
        const relative = await captureAppScreenshot(engine, environment.artifacts.dir, call);
        environment.steps.attachArtifact(environment.artifacts.register('screenshot', relative));
        return path.join(environment.artifacts.dir, relative);
      });
    },
    startRecording: (options) => {
      const name = options?.name;
      return steps.run('app', 'screen.startRecording', typeof name === 'string' ? name : '', async () => {
        await recordings.startSpan(name, recordingOperation());
      });
    },
    stopRecording: () =>
      steps.run('app', 'screen.stopRecording', '', async () => {
        // Encoders can repeat the last frame during finalization. Only the time before stop counts.
        const stoppedAt = Date.now();
        const { ids, videos, secretRevision } = await recordings.stopSpan(recordingOperation(), environment.artifacts);
        for (const id of ids) environment.steps.attachArtifact(id);
        // Save the recording before surfacing a pending engine error.
        engine.session.throwPending();
        if (videos.length === 1 && 'path' in videos[0]) {
          const file = videos[0].path;
          const stamp = recordingStamp(file);
          const capturedMs = stoppedAt - Date.parse(videos[0].startedAt);
          const ledger = sessionLedger(environment.session, config.allSecrets);
          // An independent session can learn a secret and close again before this span stops.
          const exposed = secretRevision !== appSecretRevision() || ledger.hasAppSecrets;
          const http = target.app.base !== undefined && !isFileApp(target.app);
          if (stamp !== undefined) recordingFacts().set(videos, {
            file, stamp, capturedMs, http, hasAppSecrets: exposed ? () => true : () => ledger.hasAppSecrets,
          });
        }
        return videos;
      }),
    readStorage: () =>
      steps.run('app', 'context.storage.get', '', async () => {
        const { capture } = storage('get');
        const { data, expiresAt } = await capture(engine.operation(lifecycleMs()));
        rememberStorage(data, sessionLedger(environment.session, config.allSecrets), target, expiresAt);
        return data;
      }),
    writeStorage: (data) =>
      steps.run('app', 'context.storage.set', '', async () => {
        const api = 'context.storage.set';
        if (!(data instanceof Blob)) throw new TestError('INVALID_ARGUMENT', `${api}() takes the Blob storage.get() returned`);
        const secrets = restorableStorage(`${api}()`, data, target);
        const { restore } = storage('set');
        // The engine replaces the live app only after it accepts the storage. A failed web restore keeps its tabs.
        // Adopt secrets first since the restored app can echo a value this context never configured.
        adoptSecrets(sessionLedger(environment.session, config.allSecrets), secrets);
        await restore({ data }, engine.operation(lifecycleMs()));
      }),
    logs,
    errors,
  };
}

/** The lifecycle behind each app fixture, including the handle's opening capabilities. */
const lifecycles = new WeakMap<object, AppLifecycle>();

/** Opens the initial target app or URL when the handle can; returns whether anything opened. */
export async function openInitialApp(app: App): Promise<boolean> {
  return (await lifecycles.get(app)?.openInitial()) ?? false;
}

/** Bind the handle's lifecycle and copy the engine's additional app members. */
export function createApp(lifecycle: AppLifecycle, members: object | undefined): App {
  const app: App = { open: lifecycle.open, close: lifecycle.close, logs: lifecycle.logs, errors: lifecycle.errors };
  if (members !== undefined) addMembers(app, members, 'app');
  lifecycles.set(app, lifecycle);
  return app;
}
