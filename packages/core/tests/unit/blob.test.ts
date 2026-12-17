/** `writeBlob`: a Blob or chunks streamed into a file, and what it leaves behind when the write stops part-way. */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeBlob } from '../../src/internal/blob.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-blob-'));
  dirs.push(dir);
  return dir;
}

describe('writeBlob', () => {
  it('writes every chunk of a blob', async () => {
    const file = path.join(scratch(), 'video.webm');
    const parts = Array.from({ length: 64 }, (_, index) => new Uint8Array(64 * 1024).fill(index));
    await writeBlob(file, new Blob(parts));
    expect(readFileSync(file)).toEqual(Buffer.concat(parts));
  });

  it('removes what it wrote when the signal aborts, and opens nothing on one aborted already', async () => {
    const dir = scratch();
    const controller = new AbortController();
    let cancelled = false;
    function* chunks(): Generator<Uint8Array> {
      try {
        for (let sent = 1; ; sent += 1) {
          // The second chunk is made once the first is written: abort between them.
          if (sent === 2) controller.abort(new Error('stopped'));
          yield new Uint8Array(1024).fill(sent);
        }
      } finally {
        cancelled = true;
      }
    }
    const file = path.join(dir, 'aborted.webm');
    await expect(writeBlob(file, chunks(), { signal: controller.signal })).rejects.toThrow('stopped');
    expect(existsSync(file)).toBe(false);
    expect(cancelled).toBe(true);

    const never = path.join(dir, 'never.webm');
    await expect(writeBlob(never, new Blob(['x']), { signal: controller.signal })).rejects.toThrow('stopped');
    expect(existsSync(never)).toBe(false);
  });

  it('leaves a file already there alone when exclusive', async () => {
    const file = path.join(scratch(), 'taken.bin');
    writeFileSync(file, 'kept');
    await expect(writeBlob(file, new Blob(['new']), { exclusive: true })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(file, 'utf8')).toBe('kept');
  });
});
