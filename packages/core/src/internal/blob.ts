import { open, rm } from 'node:fs/promises';

/**
 * Streams `blob` into a new file at `file`, chunk by chunk, so a large one
 * (a video `openAsBlob` hands over) is never held in memory whole. Chunks
 * in place of a Blob are taken one by one, so each is made only when the
 * file takes it. With `exclusive` a file already there is `EEXIST` and left
 * alone. A write that fails part-way, or that `signal` aborts, removes what
 * it wrote.
 */
export async function writeBlob(file: string, blob: Blob | Iterable<Uint8Array>, options: { readonly exclusive?: boolean; readonly signal?: AbortSignal | undefined } = {}): Promise<void> {
  const { signal } = options;
  signal?.throwIfAborted();
  const handle = await open(file, options.exclusive === true ? 'wx' : 'w');
  try {
    for await (const bytes of blob instanceof Blob ? blob.stream() : blob) {
      // A write may take fewer bytes than it was given: the rest goes in the next one.
      for (let offset = 0; offset < bytes.byteLength;) {
        signal?.throwIfAborted();
        const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
        if (bytesWritten <= 0) throw new Error(`writing ${file} stalled: the file took no bytes`);
        offset += bytesWritten;
      }
    }
    signal?.throwIfAborted();
    await handle.close();
  } catch (cause) {
    await handle.close().catch(() => undefined);
    await rm(file, { force: true });
    throw cause;
  }
}

/** The base media type of a `Blob`, lower case and without parameters: `video/webm` for `video/webm;codecs=vp9`. */
export function baseMediaType(blob: Blob): string {
  return (blob.type.split(';')[0] ?? '').trim().toLowerCase();
}
