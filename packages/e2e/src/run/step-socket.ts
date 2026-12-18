/**
 * Defines the socket used by later commands from the same directory
 * (`e2e run --step next`, `rest`, `stop`) and for MCP/CLI attachments. See
 * `cli/step-control.ts` for request handling.
 */

import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir } from '../internal/local-socket.ts';

export { parseLine, readSocketLines } from '../internal/local-socket.ts';

/** What `e2e run --step <action>` asks a stepped run without a terminal to do (`step-control.ts`). */
export const STEP_ACTIONS = ['next', 'rest', 'stop'] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

/** Whether `e2e run --step <value>` drives a stepped run rather than naming a file. */
export function isStepAction(value: string | undefined): value is StepAction {
  return (STEP_ACTIONS as readonly (string | undefined)[]).includes(value);
}

/** Where a stepped run listens, the lock it holds while it claims that, and the file its output goes to (one per starting command). */
export interface StepAddress {
  readonly socket: string;
  readonly lock: string;
  readonly log: string;
}

/**
 * Where the stepped run started from `cwd` listens and logs. The directory
 * holding them is created for this user alone, and refused when someone else
 * owns it or can read it: the socket drives the run and the log holds its output.
 */
export function stepAddress(cwd: string): StepAddress {
  const id = createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16);
  const uid = process.getuid?.();
  const dir = ensurePrivateDir(path.join(os.tmpdir(), uid === undefined ? 'e2e-step' : `e2e-step-${uid}`));
  return {
    socket: process.platform === 'win32' ? String.raw`\\.\pipe\e2e-step-` + id : path.join(dir, `${id}.sock`),
    lock: path.join(dir, `${id}.lock`),
    log: path.join(dir, `${id}-${process.pid}.log`),
  };
}
