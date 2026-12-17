/**
 * The engine's one video recorder, shared by the attempt's `video` and the
 * spans a test records with `screen.startRecording()` / `screen.stopRecording()`.
 * Both ride the engine's `startVideo` / `stopVideo`, so only one may hold the
 * recorder at a time: a span refuses to start while the attempt's video
 * records, and the attempt's video never collects a span's segments. A span
 * is moved out of the engine's `video/` directory into `recordings/` as soon
 * as it stops, so the next span or the attempt's video never overwrites it.
 */

import { mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { hostedVideoUrl } from '../internal/urls.ts';
import { diagnosticCall, EngineError, type EngineCall, type SessionVideoSegment, type TargetSession } from '../engine/surface.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import type { RecordedVideo } from '../types.ts';
import { artifactFile } from './artifacts.ts';
import type { ArtifactSink } from './client.ts';
import { appSecretRevision } from './secrecy.ts';

/** A span `screen.startRecording` started: its number in the attempt and its file name stem. */
interface Span {
  readonly index: number;
  readonly stem: string;
  readonly secretRevision: number;
}

/** Who holds the session's recorder, and how many spans it recorded. */
class SessionRecordings {
  private holder: 'attempt' | Span | undefined;
  private spans = 0;

  constructor(
    private readonly session: TargetSession,
    private readonly targetName: string,
  ) {}

  /** True while a span records, so the attempt's end can stop it. */
  get spanRunning(): boolean {
    return this.holder !== undefined && this.holder !== 'attempt';
  }

  /**
   * Starts the attempt's video. The recorder counts as held from the call
   * on, even when the start fails: the engine may still be recording, and
   * the attempt's close stops it either way. The harness's own call, not a
   * step, so a failure the engine reported on open stays for the first step.
   */
  async startAttemptVideo(operation: EngineCall): Promise<void> {
    this.holder = 'attempt';
    await this.session.artifacts.startVideo!(diagnosticCall(operation));
  }

  /** Stops the attempt's video and returns its segments; with `discard`, a recording handed over as data is never written. */
  async stopAttemptVideo(operation: EngineCall, options?: { readonly discard?: boolean }): Promise<readonly SessionVideoSegment[]> {
    if (this.holder === 'attempt') this.holder = undefined;
    return this.session.artifacts.stopVideo!(operation, options);
  }

  /**
   * Starts a span. Refused when the engine records no video, while the
   * attempt's video records, and while another span records. A start that
   * fails is stopped, so the next one begins from nothing.
   */
  async startSpan(name: string | undefined, operation: EngineCall): Promise<void> {
    const { startVideo, stopVideo } = this.session.artifacts;
    if (startVideo === undefined || stopVideo === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `screen.startRecording(): target "${this.targetName}" has an engine that records no video`);
    }
    if (this.holder === 'attempt') {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `screen.startRecording() cannot record while the test's video records, since the engine has one recorder; set video: 'off' on the test: test('...', { video: 'off' }, ...)`,
      );
    }
    if (this.holder !== undefined) {
      throw new TestError('INVALID_ARGUMENT', 'screen.startRecording(): a recording is already running; await screen.stopRecording() before starting another');
    }
    const index = this.spans + 1;
    const span: Span = { index, stem: `${String(index).padStart(3, '0')}-${fileStem(name)}`, secretRevision: appSecretRevision() };
    this.holder = span;
    try {
      await startVideo(operation);
    } catch (cause) {
      this.holder = undefined;
      await stopVideo(operation).catch(() => undefined);
      throw cause;
    }
    this.spans = index;
  }

  /**
   * Stops the running span, moves its files into `recordings/`, and
   * registers each file or link as a video artifact; returns their artifact
   * ids and what the test sees, absolute paths and links in play order.
   */
  async stopSpan(operation: EngineCall, sink: ArtifactSink): Promise<{
    readonly ids: readonly string[];
    readonly videos: readonly [RecordedVideo, ...RecordedVideo[]];
    readonly secretRevision: number;
  }> {
    const span = this.holder;
    if (span === undefined || span === 'attempt') {
      throw new TestError('INVALID_ARGUMENT', 'screen.stopRecording(): no recording is running; call screen.startRecording() first');
    }
    this.holder = undefined;
    const segments = await this.session.artifacts.stopVideo!(operation);
    // Every file is checked before the first one moves, so a refused path leaves none half-moved.
    for (const segment of segments) if ('path' in segment) artifactFile(sink.dir, segment.path);
    const ids: string[] = [];
    const videos: RecordedVideo[] = [];
    for (const [position, segment] of segments.entries()) {
      if ('url' in segment) {
        const url = hostedVideoUrl(segment.url);
        if (url === undefined) {
          throw new EngineError('ENGINE_FAILURE', `the engine returned a video link that is not an http(s) URL: ${JSON.stringify(segment.url)}`, { retryable: false });
        }
        ids.push(sink.link(url, { mediaType: segment.mediaType, startedAt: segment.startedAt, recording: true }));
        videos.push({ url, mediaType: segment.mediaType, startedAt: segment.startedAt });
        continue;
      }
      const part = position === 0 ? '' : `-part${String(position + 1)}`;
      const relative = path.join('recordings', `${span.stem}${part}${path.extname(segment.path)}`);
      const absolute = path.join(sink.dir, relative);
      mkdirSync(path.dirname(absolute), { recursive: true });
      renameSync(path.join(sink.dir, segment.path), absolute);
      ids.push(sink.register('video', relative, { startedAt: segment.startedAt, recording: true }));
      videos.push({ path: absolute, startedAt: segment.startedAt });
    }
    const [first, ...rest] = videos;
    if (first === undefined) {
      throw new TestError('ACTION_FAILED', 'nothing was shown while recording');
    }
    return { ids, videos: [first, ...rest], secretRevision: span.secretRevision };
  }
}

const recordingsBySession = new WeakMap<TargetSession, SessionRecordings>();

/**
 * The recorder state of one session, created on first use and shared by
 * every attempt that borrows the session (a serial group's members).
 */
export function sessionRecordings(session: TargetSession, targetName: string): SessionRecordings {
  let recordings = recordingsBySession.get(session);
  if (recordings === undefined) {
    recordings = new SessionRecordings(session, targetName);
    recordingsBySession.set(session, recordings);
  }
  return recordings;
}

/** A recording name as a file name stem: letters, digits, `-`, and `_`, at most 64 characters. */
function fileStem(name: string | undefined): string {
  if (name !== undefined && typeof name !== 'string') {
    throw new TestError('INVALID_ARGUMENT', 'screen.startRecording(): name must be a string');
  }
  return (name ?? 'recording').replaceAll(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'recording';
}
