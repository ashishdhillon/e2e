/**
 * The contexts a test made beside its own with `launch()`, as one
 * attempt keeps them: each files its steps and artifacts in the attempt's
 * own record, under the context's name, and what the test made and left
 * open is closed with it.
 */

import { mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, classifyErrors, InfrastructureError, TestError, withHint, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import { keeps, type Keep } from './recording-modes.ts';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { SessionOutputOptions } from '@e2e-dev/core/lib/run/automation-session';
import { artifactFile } from '@e2e-dev/core/lib/run/artifacts';
import { writeAppLogFile, type AttemptArtifacts, type ContextArtifacts } from './artifacts.ts';
import type { TestArtifacts } from './screenshots.ts';
import type { AttemptRecord } from './records.ts';
import type { AppLogStore } from '@e2e-dev/core/lib/run/log-stream';
import type { StepRecorder, StepRecorderOptions } from '@e2e-dev/core/lib/run/steps';

/** Shared by the main recording and client videos. Report paths use POSIX separators. */
const VIDEO_DIR = 'video';
/** Where each context's own artifact directory goes, under the attempt's; a report path, so POSIX. */
const CONTEXT_DIR = 'contexts';

export interface GuestName {
  readonly name: string;
  /** Filesystem-safe spelling of the actor name. */
  readonly key: string;
  readonly screenshots?: TestArtifacts['screenshots'];
}

interface GuestSession {
  settle?(): Promise<void>;
  busy(): boolean;
  abandonRunning(): Error | undefined;
  close(): Promise<void>;
}

/** A video a context recorded, held until the attempt's outcome says whether it is kept: a file in the context's directory, or a hosted link. */
type HeldVideo = { readonly actor: string } & (
  | { readonly file: string; readonly key: string; readonly startedAt: string | undefined }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string }
);

interface Opening {
  readonly onTimeout: (() => void) | undefined;
  work?: Promise<void>;
}

interface Held {
  readonly opened: GuestSession;
  /** Quiescing and settling must collect a session's failures only once. */
  closing?: Promise<void>;
}

export interface AttemptGuestOptions {
  /** The attempt's own video rule, undefined when it records none: a session's video is kept, or dropped, by the same rule. */
  readonly keep: Keep | undefined;
  /** The attempt's own trace rule, undefined when it keeps no trace: a context's app log file is written only when the attempt keeps its trace. */
  readonly trace: Keep | undefined;
  /** Goes before a context's directory and the file names of its video and app log. A serial group's members share one artifact directory and name their contexts alike, so each passes its own. */
  readonly filePrefix: string;
  /** How long to wait for a cancelled launch that has yet to return a session. */
  readonly cleanupTimeout: number;
}

export class AttemptGuestSessions {
  /** The sessions of the contexts the test made, which the attempt closes. */
  private readonly sessions: Held[] = [];
  /** The contexts' recorders, each filing into the attempt's record, with the name its app log file takes. */
  private readonly recorders: { readonly recorder: StepRecorder; readonly name: GuestName }[] = [];
  /** Opening a context starts before the first await so teardown can cancel it. */
  private readonly opening = new Map<AbortController, Opening>();
  private readonly videos: HeldVideo[] = [];
  /** The directories the contexts file into, emptied ones removed once the attempt settles. */
  private readonly dirs: string[] = [];
  private readonly failures: E2EError[] = [];
  /** Forced shutdown can close the contexts before the attempt reaches `settle`. */
  private closing: Promise<void> | undefined;
  /** Whether a context may still file an artifact: until the ones `settle` closes have. */
  private filing = true;

  constructor(private readonly steps: StepRecorder, private readonly artifacts: AttemptArtifacts, private readonly options: AttemptGuestOptions) {}

  /** Collect errors from callbacks before teardown can change the app. */
  async settlePhase(primary: Promise<void>): Promise<E2EError[]> {
    const results = await Promise.allSettled([primary, ...this.sessions.map(({ opened }) => opened.settle?.())]);
    return results.flatMap((result) => result.status === 'rejected' ? [classifyError(result.reason)] : []);
  }

  get recordsVideo(): boolean {
    return this.options.keep !== undefined;
  }

  /**
   * Fails the steps the body left running on the contexts it made and
   * closes those contexts, which cancels the steps: teardown starts with
   * none of them running, as it does for the test's own. Returns the errors
   * naming them.
   */
  async abandonRunning(): Promise<E2EError[]> {
    const errors: E2EError[] = this.sessions.flatMap(({ opened }) => {
      const error = opened.abandonRunning();
      return error === undefined ? [] : [classifyError(error)];
    });
    // An opening still in flight was not awaited either; `quiesce` cancels it, and its rejection is expected.
    for (let i = 0; i < this.opening.size; i++) {
      errors.push(new TestError('STEP_NOT_AWAITED', withHint('the test body returned before launch() finished', 'put `await` in front of it')));
    }
    await this.quiesce();
    return errors;
  }

  /**
   * Stops what the body left in flight once it is over, however it ended:
   * an opening still under way is cancelled, and a context the test made
   * with a step still running is closed, which cuts the step. A timeout or
   * an interrupt cuts the test's own steps at once, and a session's must not
   * go on driving the app through teardown.
   */
  async quiesce(): Promise<void> {
    this.cancelOpenings();
    await Promise.all(this.sessions.filter(({ opened }) => opened.busy()).map((session) => this.close(session)));
  }

  /** What each client the test launched keeps of the app's console and errors, a disposed one's too: what `failOnAppError` reads beside the test's own. */
  appLogStores(): readonly AppLogStore[] {
    return this.recorders.map(({ recorder }) => recorder.appLogs);
  }

  /** Stop accepting launches and wait for both open and opening contexts to close. */
  closeAll(): Promise<void> {
    return this.closing ??= this.drain();
  }

  /** A cancelled launch must close its own resources before it rejects. */
  private async drain(): Promise<void> {
    this.cancelOpenings();
    await Promise.all([
      ...this.sessions.map((session) => this.close(session)),
      ...Array.from(this.opening, ([controller, opening]) => this.waitOut(controller, opening)),
    ]);
  }

  /**
   * Ends the attempt's part in the contexts the test made: closes them, then
   * keeps or drops the videos they handed over by how the attempt ended,
   * and writes each context's app log file when the attempt keeps its
   * trace. Returns what closing found.
   * Call it once the status is set and before the artifacts settle.
   */
  async settle(status: AttemptRecord['status']): Promise<readonly E2EError[]> {
    await this.closeAll();
    this.filing = false;
    for (const { recorder } of this.recorders) recorder.cutOff();
    const { sink } = this.artifacts;
    const kept = this.options.keep !== undefined && keeps(this.options.keep, status);
    /** The files kept so far of each context, by its key. */
    const parts = new Map<string, number>();
    for (const video of this.videos.splice(0)) {
      if ('url' in video) {
        if (kept) sink.link(video.url, { mediaType: video.mediaType, startedAt: video.startedAt, actor: video.actor });
        continue;
      }
      if (!kept) {
        await rm(video.file, { force: true });
        continue;
      }
      const part = (parts.get(video.key) ?? 0) + 1;
      parts.set(video.key, part);
      // Main video segments start at 001. No client name contains the escape or part marker `~`.
      const stem = /^\d{3,}$/.test(video.key) ? `~${video.key}` : video.key;
      const file = path.posix.join(VIDEO_DIR, `${this.options.filePrefix}${stem}${part === 1 ? '' : `~part${part}`}${path.extname(video.file)}`);
      try {
        // Moved beside the test's own video, where a context's has always been kept.
        await mkdir(path.join(sink.dir, VIDEO_DIR), { recursive: true });
        await rename(video.file, path.join(sink.dir, file));
        sink.register('video', file, { actor: video.actor, ...(video.startedAt === undefined ? {} : { startedAt: video.startedAt }) });
      } catch (cause) {
        this.failures.push(classifyError(cause));
      }
    }
    // Written before the attempt releases the contexts' secrets, which `lines()` redacts with again.
    if (this.options.trace !== undefined && keeps(this.options.trace, status)) {
      for (const { recorder, name } of this.recorders) {
        try {
          await writeAppLogFile(sink, `${this.options.filePrefix}${name.key}`, recorder.appLogs.lines(), { actor: name.name });
        } catch (cause) {
          this.failures.push(classifyError(cause));
        }
      }
    }
    for (const dir of this.dirs.splice(0)) await removeEmpty(dir);
    await rmdir(path.join(sink.dir, CONTEXT_DIR)).catch(() => undefined);
    return this.failures;
  }

  private releases: (() => void)[] | undefined = [];

  /** Downloads from any context can contain another context's secrets until the attempt's artifacts settle. */
  readonly holdSecrets = (release: () => void): void => {
    if (this.releases) this.releases.push(release);
    else release();
  };

  [Symbol.dispose](): void {
    const releases = this.releases;
    this.releases = undefined;
    for (const release of releases ?? []) release();
  }

  private cancelOpenings(): void {
    for (const opening of this.opening.keys()) opening.abort();
  }

  /** Register a context before it opens so teardown can cancel it and wait for cleanup. */
  session(made: GuestName, onTimeout?: () => void) {
    const opening = new AbortController();
    const pending: Opening = { onTimeout };
    if (this.closing) opening.abort();
    else this.opening.set(opening, pending);
    const report = {
      steps: (own: Pick<StepRecorderOptions, 'redact' | 'redactCut' | 'signal'>) => {
        const recorder = this.steps.forContext(made.name, own);
        this.recorders.push({ recorder, name: made });
        return recorder;
      },
      output: ({ steps, ledger }: SessionOutputOptions) => ({
        sink: this.artifactsOf(made, { currentStepId: () => steps.currentStepId, ledger }),
      }),
    };
    return {
      signal: opening.signal,
      report,
      pending: () => this.opening.has(opening),
      take: (opened: GuestSession) => {
        if (this.closing || opening.signal.aborted) return false;
        this.opening.delete(opening);
        this.sessions.push({ opened });
        return true;
      },
      failed: (error: unknown) => {
        this.opening.delete(opening);
        if (opening.signal.aborted) markAbandonedRejection(error);
      },
      wait: (work: Promise<unknown>) => {
        // Only the caller should see the rejection.
        pending.work = work.then(() => undefined, () => undefined);
        void pending.work.then(() => this.opening.delete(opening));
      },
    };
  }

  /** Waits for an opening the attempt cancelled within the cleanup budget; one still closing past it is the attempt's cleanup failure. */
  private async waitOut(controller: AbortController, { work, onTimeout }: Opening): Promise<void> {
    if (!work) return;
    try {
      await withTimeout(work, this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'launch() was cancelled when the test ended, and did not finish closing what it had opened'));
    } catch (cause) {
      // This timeout is final even if the handle later fails while other artifacts are uploading.
      this.opening.delete(controller);
      onTimeout?.();
      this.failures.push(classifyError(cause));
    }
  }

  /**
   * The attempt's artifacts as one context files into them: under its name,
   * in a directory of its own, each registered once. Its video is held
   * instead, since the attempt's outcome decides whether it is kept; a
   * recording `screen.startRecording` made is kept whatever the test's
   * `video` says, as the test asked for that one by name.
   */
  private artifactsOf({ name: actor, key, screenshots }: GuestName, own: Pick<ContextArtifacts, 'currentStepId' | 'ledger'>): TestArtifacts {
    const filed = this.artifacts.forContext({ actor, segments: [CONTEXT_DIR, `${this.options.filePrefix}${key}`], ...own });
    this.dirs.push(filed.dir);
    /** A context the attempt settled without may still be closing: what it produces from then on is in no record. */
    const refuseLate = (): void => {
      if (!this.filing) throw new InfrastructureError('CANCELLED', `the test that made context "${actor}" has ended`);
    };
    return {
      ...filed,
      ...(screenshots && { screenshots: { ...screenshots, context: key } }),
      register: (kind, relativePath, registration) => {
        refuseLate();
        if (kind !== 'video' || registration?.recording === true) return filed.register(kind, relativePath, registration);
        this.videos.push({ actor, key, file: artifactFile(filed.dir, relativePath), startedAt: registration?.startedAt });
        return '';
      },
      link: (url, link) => {
        refuseLate();
        if (link.recording === true) return filed.link(url, link);
        this.videos.push({ actor, url, mediaType: link.mediaType, startedAt: link.startedAt });
        return '';
      },
    };
  }

  /** The handle, runtime and provision each have their own cleanup timeout in core. */
  private close(held: Held): Promise<void> {
    held.closing ??= held.opened.close().catch((cause: unknown) => {
      this.failures.push(...classifyErrors(cause));
    });
    return held.closing;
  }
}

/** Removes `dir` when no file is left under it: a context that kept nothing leaves no folder among the results. */
async function removeEmpty(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await removeEmpty(path.join(dir, entry.name));
  }
  await rmdir(dir).catch(() => undefined);
}
