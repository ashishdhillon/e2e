/** Attempt artifact records, file measurements and store uploads belong to the runner. */

import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { writeBlob } from '@e2e-dev/core/lib/internal/blob';
import type { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { withAbort } from '@e2e-dev/core/lib/internal/time';
import { artifactFile, mediaTypeFor, scanDownload } from '@e2e-dev/core/lib/run/artifacts';
import type { ArtifactRegistration, ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { AppLogLine } from '@e2e-dev/core/lib/run/log-stream';
import type { ArtifactStore, ArtifactStoreCallOptions, StoredArtifact } from '../types/artifacts.ts';
import type { ArtifactRecord } from './records.ts';

/**
 * How much of each kind the runner masked. A
 * screenshot masks secure fields at the source; a log passes through the
 * secret redactor. A recording masks nothing: a secure field renders its own
 * dots, but anything else the screen showed is in the frames. A download
 * is whatever the app served. It is `incomplete` unless the sink scanned
 * it for app secrets (see `scanDownload`), so a store exporting only
 * vouched-for artifacts holds it back.
 */
const REDACTION_BY_KIND: Readonly<Record<ArtifactRecord['kind'], ArtifactRecord['redaction']>> = {
  screenshot: 'complete',
  video: 'incomplete',
  download: 'incomplete',
  log: 'complete',
};

export interface AttemptArtifacts {
  /** Absolute attempt artifact directory, created eagerly. */
  readonly dir: string;
  /** Report-order artifact records; the sink appends to this array. */
  readonly records: ArtifactRecord[];
  readonly sink: ArtifactSink;
  /**
   * Resolves once every registered file has been measured and hashed.
   * Registration itself is synchronous and cheap; the size and digest of a
   * file (a video can be tens of megabytes) are filled in off the event
   * loop, so awaiting this before the record is read is what makes them
   * complete.
   */
  settle(): Promise<void>;
  /**
   * The same record, as another context of the attempt files into it: one a
   * test made with `launch()`. Its files go under `segments` of this
   * directory, a place of its own, and each is registered, measured, and
   * stored once, here, under `actor` and the context's own running step.
   */
  forContext(context: ContextArtifacts): ArtifactSink;
}

/** What tells one context's artifacts from the attempt's own. */
export interface ContextArtifacts {
  readonly actor: string;
  /** Directory segments under the attempt's artifact directory. */
  readonly segments: readonly string[];
  readonly currentStepId: () => string | undefined;
  /** The ledger of the context's session; see `createAttemptArtifacts`. */
  readonly ledger: () => SecretLedger | undefined;
}

/**
 * Creates the artifact directory for one attempt and a sink that registers
 * produced files under report-relative paths, measuring and hashing them
 * asynchronously. The store receives each completed artifact immediately
 * and its reference goes on the record as `ref`. Hosted links use `putLink` when available.
 */
export function createAttemptArtifacts(options: {
  artifactsRoot: string;
  /** Report path segments, e.g. [resultSegment(result), attempt-N]. */
  segments: readonly string[];
  attemptId: string;
  /** When provided, artifacts are attributed to the currently running step. */
  currentStepId?: () => string | undefined;
  /** Host store every artifact is handed to once complete; undefined keeps files local only. */
  store?: ArtifactStore;
  /**
   * The ledger of the session the attempt runs on, read when a download is
   * registered; undefined (no session open yet) leaves every download as
   * served. If the ledger knows any values, eligible text downloads are
   * scanned before being hashed or stored.
   */
  ledger?: () => SecretLedger | undefined;
  /**
   * Report identity handed to the store with each artifact. `attemptId` is
   * the attempt the REPORT files the artifact under; a serial member's
   * artifacts land on the group attempt's record, so its store identity is the
   * group's id while its own ids (`<attemptId>:artifact:N`) still mint from
   * the member. Defaults to `attemptId`.
   */
  identity?: { readonly runId: string; readonly testId: string; readonly attemptId?: string };
  /** How long each store call may take; only tests shorten it. */
  storeTimeoutMs?: number;
}): AttemptArtifacts {
  const storeTimeoutMs = options.storeTimeoutMs ?? STORE_CALL_TIMEOUT_MS;
  const records: ArtifactRecord[] = [];
  const pending: Promise<void>[] = [];
  const downloads = new AbortController();

  const settle = async (): Promise<void> => {
    // A session that exceeded its cleanup budget can still have a Blob read in flight.
    downloads.abort();
    // Registrations may land while earlier ones are still hashing.
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };

  /** The record as one context files into it: the attempt's own without `context`. */
  const filing = (context?: ContextArtifacts): ArtifactSink => {
    const segments = [...options.segments, ...(context?.segments ?? [])];
    const dir = path.join(options.artifactsRoot, ...segments);
    mkdirSync(dir, { recursive: true });
    const currentStepId = context === undefined ? options.currentStepId : context.currentStepId;
    return {
      dir,
      downloadSignal: downloads.signal,
      register: (kind, relativePath, registration?: ArtifactRegistration) => {
        const absolute = artifactFile(dir, relativePath);
        // Normalized, with `/`: the report and the store take no other spelling.
        const canonical = path.relative(dir, absolute).split(path.sep).join('/');
        const id = `${options.attemptId}:artifact:${records.length}`;
        const actor = registration?.actor ?? context?.actor;
        const stepId = registration?.stepId ?? (registration?.actor === undefined ? currentStepId?.() : undefined);
        const startedAt = registration?.startedAt;
        const record: ArtifactRecord = {
          id,
          kind,
          mediaType: mediaTypeFor(relativePath),
          ...(startedAt === undefined ? {} : { startedAt }),
          ...(actor === undefined ? {} : { actor }),
          redaction: 'incomplete',
          producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
        };
        records.push(record);
        if (registration?.missing === true) return id;
        const reportPath = path.posix.join(...segments, canonical);
        const ledger = kind === 'download' ? (context === undefined ? options.ledger : context.ledger)?.() : undefined;
        pending.push(
          (async () => {
            const scan = registration?.redaction === undefined && ledger ? scanDownload(absolute, ledger) : undefined;
            const redaction = scan ? await scan : registration?.redaction ?? REDACTION_BY_KIND[kind];
            // The file is streamed for its size and digest, and a store reads
            // it from its path, so no artifact is held in memory whole. A file
            // that never appeared stays without path, size, or digest, and
            // keeps its incomplete redaction.
            const measured = await measure(absolute);
            if (measured === undefined) return;
            record.path = reportPath;
            record.size = measured.size;
            record.sha256 = measured.sha256;
            record.redaction = redaction;
            const { store } = options;
            if (store === undefined) return;
            let bytes: Uint8Array | undefined;
            const artifact: StoredArtifact = {
              kind,
              mediaType: record.mediaType,
              file: absolute,
              get bytes() {
                return (bytes ??= readFileSync(absolute));
              },
              size: record.size,
              sha256: record.sha256,
              path: reportPath,
              redaction: record.redaction,
              runId: options.identity?.runId ?? '',
              testId: options.identity?.testId ?? '',
              attemptId: options.identity?.attemptId ?? options.attemptId,
              ...(stepId === undefined ? {} : { stepId }),
              ...(startedAt === undefined ? {} : { startedAt }),
            };
            const ref = await storeRef(storeTimeoutMs, (call) => store.put(artifact, call));
            if (ref !== undefined) record.ref = ref;
          })(),
        );
        return id;
      },
      link: (url, link) => {
        const id = `${options.attemptId}:artifact:${records.length}`;
        const actor = link.actor ?? context?.actor;
        const stepId = link.stepId ?? (link.actor === undefined ? currentStepId?.() : undefined);
        const record: ArtifactRecord = {
          id,
          kind: 'video',
          mediaType: link.mediaType,
          url,
          startedAt: link.startedAt,
          ...(actor === undefined ? {} : { actor }),
          redaction: REDACTION_BY_KIND.video,
          producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
        };
        records.push(record);
        const { store } = options;
        const putLink = store?.putLink;
        if (putLink !== undefined) {
          pending.push(
            (async () => {
              // Best-effort like `put`: the record keeps its URL either way.
              const ref = await storeRef(storeTimeoutMs, (call) => putLink.call(store, {
                kind: 'video',
                url,
                mediaType: link.mediaType,
                redaction: 'incomplete',
                runId: options.identity?.runId ?? '',
                testId: options.identity?.testId ?? '',
                attemptId: options.identity?.attemptId ?? options.attemptId,
                startedAt: link.startedAt,
                ...(stepId === undefined ? {} : { stepId }),
              }, call));
              if (ref !== undefined) record.ref = ref;
            })(),
          );
        }
        return id;
      },
    };
  };

  const sink = filing();
  return { dir: sink.dir, records, sink, settle, forContext: filing };
}

/**
 * Writes `lines`, redacted already, as `logs/<name>.jsonl` under the
 * sink's directory, one JSON object per line, and registers it with
 * `registration`. The name is claimed exclusively, so a file already there,
 * one a test wrote say, is never replaced: the first free
 * `<name>~copy2.jsonl`, `<name>~copy3.jsonl`, ... is taken instead.
 * `~copy<n>` never matches a context's file name, which has `~` only first
 * or last. No lines write no file.
 */
export async function writeAppLogFile(sink: ArtifactSink, name: string, lines: readonly AppLogLine[], registration?: ArtifactRegistration): Promise<void> {
  if (lines.length === 0) {
    return;
  }

  await mkdir(path.join(sink.dir, 'logs'), { recursive: true });
  for (let copy = 1; ; copy += 1) {
    const relative = path.posix.join('logs', `${name}${copy === 1 ? '' : `~copy${copy}`}.jsonl`);
    try {
      await writeBlob(path.join(sink.dir, relative), jsonLines(lines), { exclusive: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }

      throw cause;
    }

    sink.register('log', relative, registration);
    return;
  }
}

/**
 * Each of `lines` as one line of JSON, made only as the file takes it: a
 * context keeps up to 1,500 entries of up to three 65,536-character fields,
 * and escaping can make a field six times longer, too much to hold whole
 * beside the entries.
 */
function* jsonLines(lines: readonly AppLogLine[]): Generator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const line of lines) {
    yield encoder.encode(`${JSON.stringify(line)}\n`);
  }
}

/** How long the attempt waits for one store call before it records no `ref` and moves on. */
const STORE_CALL_TIMEOUT_MS = 5 * 60_000;

/**
 * The reference one store call returns, or undefined when it failed, ran
 * past `timeoutMs`, or returned no reference. The store's failure is its
 * own: the record keeps its local path, and evidence that did not upload
 * never fails the run. A call past its time is abandoned with its signal
 * aborted.
 */
async function storeRef(timeoutMs: number, call: (options: ArtifactStoreCallOptions) => Promise<{ readonly ref: string }>): Promise<string | undefined> {
  // A held timer, unlike `AbortSignal.timeout`: a store that hangs with nothing else open must not let the process exit before the deadline.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const { ref } = await withAbort(() => call({ signal: deadline.signal }), deadline.signal, () => new Error('artifact store call timed out'));
    return typeof ref === 'string' && ref !== '' ? ref : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Size and SHA-256 of one file, streamed; undefined when it cannot be read. */
async function measure(absolute: string): Promise<{ size: number; sha256: string } | undefined> {
  try {
    const { size } = await stat(absolute);
    const hash = createHash('sha256');
    await pipeline(createReadStream(absolute), hash);
    return { size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  }
}
