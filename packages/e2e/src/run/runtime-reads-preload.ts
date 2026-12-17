/**
 * Preloaded through `NODE_OPTIONS` into an app command a run with the
 * result cache starts, and every Node process it starts: appends each path
 * `observeReads` notes to `<dir>/<pid>-<thread>.jsonl`, one
 * `[time, kind, path]` per line, for the runner to read once the run ends.
 * The runner makes the directory, private and outside the project, with
 * `RUNTIME_READS_SENTINEL` in it, which the first failure to note a path
 * removes, so the runner keeps no pass the logs may not account for.
 */

import fs from 'node:fs';
import path from 'node:path';
import { threadId } from 'node:worker_threads';
import { observeReads, RUNTIME_READS_DIR_ENV, RUNTIME_READS_ROOT_ENV, RUNTIME_READS_SENTINEL } from './runtime-reads.ts';

const root = process.env[RUNTIME_READS_ROOT_ENV];
const directory = process.env[RUNTIME_READS_DIR_ENV];

if (root !== undefined && directory !== undefined) {
  const log = path.join(directory, `${process.pid}-${threadId}.jsonl`);

  // Taken before `observeReads` wraps `fs`, so the log is written, and the
  // sentinel removed, with the functions as Node gave them, never wrapped
  // ones that would note them.
  const append = fs.appendFileSync;
  const unlink = fs.unlinkSync;

  observeReads(
    root,
    [],
    (kind, file, at) => append(log, `${JSON.stringify([at, kind, file])}\n`),
    () => unlink(path.join(directory, RUNTIME_READS_SENTINEL)),
  );
}
