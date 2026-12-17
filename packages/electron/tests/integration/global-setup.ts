/**
 * The integration suite's global setup: it fetches the Electron binary once,
 * before test files that run side by side would each start a download of
 * their own, and resolves the ffmpeg that records video the same way. The
 * tests decode their videos' frames with that ffmpeg, whose path it hands
 * them as `inject('ffmpeg')`.
 */

import type { TestProject } from 'vitest/node';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';
import ensureElectron from './electron-binary.ts';

declare module 'vitest' {
  // An interface, as the declaration merges into vitest's own.
  export interface ProvidedContext {
    /** The ffmpeg the engine records video with: `E2E_FFMPEG_PATH`, else the one it finds or downloads. */
    ffmpeg: string;
  }
}

export default async function setup(project: TestProject): Promise<void> {
  await ensureElectron();

  project.provide('ffmpeg', await ensureFfmpeg(process.env, new AbortController().signal));
}
