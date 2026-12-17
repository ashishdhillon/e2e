/** Exercise the actual filter graph on hosts with the optional video codecs. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { preparePair } from '../../src/experimental/video-media.ts';

vi.mock('@e2e-dev/core/lib/run/app', () => ({
  recordedVideoInfo: ([video]: [{ path: string }]) => ({
    file: video.path, capturedMs: 1000, http: true, hasAppSecrets: false,
  }),
}));

// Select a local installation for the synthetic codec fixture, including on CI hosts without an override.
const suffix = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = process.env.E2E_FFMPEG_PATH || (process.env.PATH ?? '').split(path.delimiter)
  .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, `ffmpeg${suffix}`)).find(existsSync) || '';
const ffprobe = path.join(path.dirname(ffmpeg), `ffprobe${suffix}`);
const encoders = path.isAbsolute(ffmpeg) ? spawnSync(ffmpeg, ['-v', 'error', '-encoders'], { encoding: 'utf8' }).stdout ?? '' : '';
const supported = encoders.includes('libvpx-vp9') && /\blibx264\b/.test(encoders) && spawnSync(ffprobe, ['-version']).status === 0;

it.skipIf(!supported).each([120, 119])('omits out-of-window chapters and encodes a 200x%i pair', async height => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-encode-'));
  try {
    vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg);
    const file = path.join(dir, 'recording.webm');
    const title = 'outside-the-window';
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=200x${height}:rate=25:duration=1,format=yuv420p,lutyuv=y=235:u=128:v=128`,
      '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:v', '-map_chapters', '1',
      '-c:v', 'libvpx-vp9', '-speed', '8', '-threads', '1', file,
    ], { input: `;FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=620\nEND=800\ntitle=${title}\n` });
    const inspect = (input: Buffer | string) => JSON.parse(execFileSync(ffprobe, [
      '-v', 'error', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames:chapter_tags=title',
      '-of', 'json', typeof input === 'string' ? input : 'pipe:0',
    ], { encoding: 'utf8', input: typeof input === 'string' ? undefined : input }));
    expect(inspect(file)).toMatchObject({ streams: [{ width: 200, height }], chapters: [{ tags: { title } }] });
    const side = { videos: [{ path: file, startedAt: new Date(0).toISOString() }], startMs: 0 };
    const clip = await preparePair(side, side, 200, true);
    expect(clip.includes(title)).toBe(false);
    expect(inspect(clip)).toMatchObject({ streams: [{ width: 400, height: 120, nb_read_frames: '5' }], chapters: [] });
    // Check the white source rows on both sides. Correct dimensions alone can hide a lost row.
    const gray = execFileSync(ffmpeg, [
      '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
    ], { input: clip });
    expect(gray).toHaveLength(400 * 120);
    expect(gray.subarray(0, 400 * height).every(pixel => pixel > 220)).toBe(true);
    if (height === 119) expect(gray.subarray(400 * height).every(pixel => pixel < 30)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
