/** Files a session produces, including those outside a test run. */

import { createReadStream, mkdirSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { EngineError } from '../engine/contract.ts';
import type { SessionArtifacts } from '../engine/surface.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { writeFileAtomic } from '../internal/atomic-write.ts';
import { joinInside } from '../internal/paths.ts';
import type { SecretLedger } from '../internal/redact.ts';
import type { ArtifactSink } from './client.ts';
import { redactsDownloads } from './secrecy.ts';

/** Standalone automation keeps files and step references without building a test report. */
export function localArtifacts(dir: string, id: string, ledger: () => SecretLedger | undefined) {
  mkdirSync(dir, { recursive: true });
  const downloads = new AbortController();
  const scans: Promise<unknown>[] = [];
  let next = 0;
  const reference = () => `${id}:artifact:${next++}`;
  const sink: ArtifactSink = {
    dir,
    downloadSignal: downloads.signal,
    register(kind, relative, registration) {
      const file = artifactFile(dir, relative);
      if (kind === 'download' && !registration?.missing && registration?.redaction === undefined) {
        const scan = scanDownload(file, ledger());
        if (scan) scans.push(scan);
      }
      return reference();
    },
    link: reference,
  };
  return {
    sink,
    async settle() {
      downloads.abort();
      while (scans.length > 0) await Promise.all(scans.splice(0));
    },
  };
}

/** A session's screenshot capture for `what`; UNSUPPORTED_CAPABILITY when the open handle declares no `artifacts`. */
export function requireScreenshot(artifacts: SessionArtifacts, what: string): NonNullable<SessionArtifacts['screenshot']> {
  const { screenshot } = artifacts;
  if (screenshot === undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${what} needs screenshots, and the handle the engine opened declares no artifacts`);
  return screenshot;
}

/**
 * Where an artifact at `relativePath` under the attempt artifact directory
 * `dir` lives. A path that is absolute or climbs out of `dir` is refused
 * with `ENGINE_FAILURE` before anything reads, moves, or deletes it: the
 * paths here are the ones an engine reported.
 */
export function artifactFile(dir: string, relativePath: string): string {
  const absolute = joinInside(dir, relativePath);
  if (absolute === undefined) {
    throw new EngineError('ENGINE_FAILURE', `artifact path is outside the attempt's artifact directory: ${JSON.stringify(relativePath)}`, { retryable: false });
  }
  return absolute;
}

/** Media types whose bytes are text the secret redactor can rewrite. */
function isTextLike(mediaType: string): boolean {
  return mediaType.startsWith('text/') || mediaType === 'application/json';
}

/**
 * Writes `bytes` into an artifact directory at `relative`, a path under it,
 * and returns the path it took: `relative` itself, or the first free `-2`,
 * `-3`, ... before the extension when that is taken. Each name is created
 * exclusively (`wx`), so a file an earlier artifact record names is never
 * replaced, even by a write racing this one across an await.
 */
export async function writeNumberedArtifact(dir: string, relative: string, bytes: Uint8Array): Promise<string> {
  await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
  const extension = path.extname(relative);
  const stem = relative.slice(0, relative.length - extension.length);
  for (let copy = 1; ; copy += 1) {
    const taken = copy === 1 ? relative : `${stem}-${String(copy)}${extension}`;
    try {
      await writeFile(path.join(dir, taken), bytes, { flag: 'wx' });
      return taken;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}

/** Characters of a label a screenshot's file name keeps, well inside a file system's 255-byte name limit. */
const MAX_LABEL_CHARS = 100;

/**
 * Writes a screenshot an executor or tool attaches into an artifact
 * directory as `<label>.png`, the label cut to file-name characters and to
 * `MAX_LABEL_CHARS`, numbered when the name is taken
 * (`writeNumberedArtifact`). Returns the file's name.
 */
export async function writeScreenshot(dir: string, label: string, bytes: Uint8Array): Promise<string> {
  return writeNumberedArtifact(dir, `${label.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, MAX_LABEL_CHARS)}.png`, bytes);
}

/**
 * A download named `relativePath` with every secret `ledger` knows
 * rewritten, when its name says text and its bytes are UTF-8; else `data`
 * as it is, unread. `redaction` is the label the scan earned, as
 * `redactDownload` would give the written file, so the sink need not scan it
 * again; undefined when nothing was scanned, which leaves the label to the
 * sink.
 */
export async function redactDownloadBlob(relativePath: string, data: Blob, ledger: SecretLedger | undefined): Promise<{ readonly data: Blob; readonly redaction?: 'complete' | 'incomplete' }> {
  if (ledger === undefined || !isTextLike(mediaTypeFor(relativePath)) || !redactsDownloads(ledger)) return { data };
  if (!ledger.hasAppSecrets && data.size > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return { data, redaction: 'incomplete' };
  const bytes = await data.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { data, redaction: 'incomplete' };
  }
  const hasAppSecrets = ledger.hasAppSecrets;
  const redacted = ledger.redactFragments(text);
  return { data: redacted === text ? data : new Blob([redacted], { type: data.type }), redaction: hasAppSecrets ? 'complete' : 'incomplete' };
}

/** Cap the extra scan enabled by provider keys alone. */
const MAX_PROVIDER_KEY_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/** A secret can arrive while an unscanned download is being written. */
export function scanDownload(file: string, ledger: SecretLedger | undefined) {
  if (ledger && isTextLike(mediaTypeFor(file)) && redactsDownloads(ledger)) return redactDownload(file, ledger);
}

/**
 * Scans UTF-8 downloads for secrets, keeping any leading byte order mark.
 * Only a successful app-secret scan can label a download complete.
 */
async function redactDownload(absolute: string, ledger: SecretLedger): Promise<'complete' | 'incomplete'> {
  try {
    let bytes: Buffer;
    if (ledger.hasAppSecrets) {
      bytes = await readFile(absolute);
    } else {
      if ((await stat(absolute)).size > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return 'incomplete';
      // Read one extra byte to detect growth after stat without an unbounded read.
      bytes = await buffer(createReadStream(absolute, { end: MAX_PROVIDER_KEY_DOWNLOAD_BYTES }));
      if (bytes.byteLength > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return 'incomplete';
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const hasAppSecrets = ledger.hasAppSecrets;
    const redacted = ledger.redactFragments(text);
    if (redacted !== text) await writeFileAtomic(absolute, redacted);
    return hasAppSecrets ? 'complete' : 'incomplete';
  } catch {
    return 'incomplete';
  }
}

/**
 * The media type of a registered artifact, from its extension alone. The
 * comparison ignores case: the page names its own downloads, and a text
 * export a page called `DUMP.TXT` is the text download the ledger must scan.
 * A name that is only an extension, such as `.txt`, still counts as text.
 */
export function mediaTypeFor(relativePath: string): string {
  const name = relativePath.toLowerCase();
  for (const [extension, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (name.endsWith(extension)) return mediaType;
  }
  return 'application/octet-stream';
}

/** Every extension the runner recognises, text-like ones included. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.zip': 'application/zip',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.html': 'text/html',
  '.htm': 'text/html',
};
