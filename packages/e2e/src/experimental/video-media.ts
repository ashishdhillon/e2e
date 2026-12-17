/** Local preparation shared by native review and the optional Rust comparator. */
import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/app';
import type { RecordedVideo } from '@e2e-dev/core/lib/types';
import { z } from 'zod';

export interface VideoWindow {
  /** The original array from screen.stopRecording(), with one local WebM. */
  readonly videos: readonly RecordedVideo[];
  /** Start of the aligned action on this recording's own clock. */
  readonly startMs: number;
}

const metadata = z.object({
  streams: z.tuple([z.object({ width: z.number().int().positive().max(1280), height: z.number().int().positive().max(720) })]),
  frames: z.array(z.object({ best_effort_timestamp_time: z.string().trim().min(1).transform(Number).pipe(z.number().nonnegative()) })).min(2).max(500),
});

const TOOL_TIMEOUT_MS = 15_000;

/** Spawn without a shell. Tool diagnostics can contain paths and app content. */
function run(tool: string, program: string, args: string[], stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      encoding: 'buffer', timeout: TOOL_TIMEOUT_MS, maxBuffer: 36_000_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
    }, (error, stdout) => {
      if (error?.code === 'ENOENT') reject(new Error(`compareVideos: ${tool} was not found.`));
      else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new Error(`compareVideos: ${tool} exceeded the output limit.`));
      else if (error?.killed) reject(new Error(`compareVideos: ${tool} timed out after ${TOOL_TIMEOUT_MS / 1000} seconds.`));
      else if (error) reject(new Error(`compareVideos: ${tool} failed. Check the executable and recording format.`));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => reject(new Error(`compareVideos: ${tool} refused the input.`)));
    child.stdin?.end(stdin);
  });
}

/** Demux only local WebM files. Never let the input choose a playlist or network protocol. */
function input(file: string): string[] {
  return ['-protocol_whitelist', 'file', '-f', 'matroska,webm', '-threads', '1', '-i', file];
}

/** Only native review sends unmasked frames off the machine. Recheck after encoding. */
function recordingForComparison(videos: readonly RecordedVideo[], route: 'native' | 'pixels') {
  const recording = recordedVideoInfo(videos);
  if (route === 'native') {
    if (!recording?.http) return undefined;
    if (recording.hasAppSecrets !== false) throw new Error('compareVideos cannot upload video from a process with known app secrets.');
  }
  return recording;
}

/** Check both recordings before handing either unmasked file to a tool. */
function sourceWindow({ videos, startMs: start }: VideoWindow, durationMs: number, route: 'native' | 'pixels') {
  if (!Number.isSafeInteger(start) || start < 0) throw new Error('compareVideos needs a nonnegative integer startMs.');
  const recording = recordingForComparison(videos, route);
  if (!recording?.file.endsWith('.webm')) {
    const condition = route === 'native' ? ' from an HTTP(S) app' : '';
    throw new Error(`compareVideos requires an original single local WebM${condition}.`);
  }
  const { file, capturedMs } = recording;
  const end = start + durationMs;
  if (!Number.isFinite(capturedMs) || end > capturedMs) {
    throw new Error('compareVideos needs continuous coverage up to the end of each window. Keep recording until then.');
  }
  return { videos, file, start, end };
}

/** Reject incomplete source clocks before FFmpeg's frame rate conversion can hide a gap. */
async function inspect({ videos, file, start, end }: ReturnType<typeof sourceWindow>, ffprobe: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('compareVideos requires a regular WebM up to 32 MiB.');
  const bytes = await run('ffprobe', ffprobe, [
    '-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=best_effort_timestamp_time:stream=width,height',
    '-of', 'json', ...input(file),
  ]);
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString());
  } catch {
    // JSON.parse can echo part of the tool's output in the syntax error.
    throw new Error('compareVideos: ffprobe returned invalid JSON.');
  }
  const parsed = metadata.safeParse(data);
  if (!parsed.success) throw new Error('compareVideos requires one video stream up to 1280x720 and at most 500 frames.');
  const { streams: [stream], frames } = parsed.data;
  const times = frames.map(frame => Math.round(frame.best_effort_timestamp_time * 1000));
  if (
    times[0]! > start || times.at(-1)! < end - 40 ||
    times.some((time, i) => i > 0 && (time <= times[i - 1]! || (time > start && times[i - 1]! < end && time - times[i - 1]! > 120)))
  ) {
    throw new Error('compareVideos cannot verify continuous coverage of the requested window.');
  }
  return { videos, file, start, ...stream };
}

/** The recorder's cached encoder need not include a probe. Never search PATH for either tool. */
async function comparisonTools() {
  const ffmpeg = process.env.E2E_FFMPEG_PATH ?? '';
  const absolute = path.isAbsolute(ffmpeg) && (process.platform !== 'win32' || path.parse(ffmpeg).root.length > 1);
  // dirname('/tools/bin/') would select a probe in the parent directory.
  const encoder = absolute ? await stat(ffmpeg).catch(() => undefined) : undefined;
  if (!encoder?.isFile()) {
    throw new Error('compareVideos: set E2E_FFMPEG_PATH to the absolute path of an ffmpeg executable with ffprobe in the same directory.');
  }
  const ffprobe = path.format({ dir: path.dirname(ffmpeg), base: process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe' });
  return { ffmpeg, ffprobe };
}

/** Build a silent reference-left MP4 or stacked RGB pairs at the same 25 fps. */
export async function preparePair(reference: VideoWindow, candidate: VideoWindow, durationMs: number, native: boolean): Promise<Buffer> {
  if (!Number.isInteger(durationMs) || durationMs < 200 || durationMs > 10_000 || durationMs % 40 !== 0) {
    throw new Error('compareVideos needs a durationMs of 200 to 10000 in 40 ms steps.');
  }
  const route = native ? 'native' : 'pixels';
  const before = sourceWindow(reference, durationMs, route);
  const after = sourceWindow(candidate, durationMs, route);
  const { ffmpeg, ffprobe } = await comparisonTools();
  const [left, right] = await Promise.all([inspect(before, ffprobe), inspect(after, ffprobe)]);
  if (left.width !== right.width || left.height !== right.height) throw new Error('compareVideos requires equal recording dimensions.');
  const count = durationMs / 40;
  // Keep the frame visible at the start. Rounding up prevents a later frame from appearing early.
  const filter = [left, right].map((side, i) =>
    `[${i}:v]setpts=PTS-${side.start / 1000}/TB,fps=25:start_time=0:round=up,trim=end_frame=${count},setsar=1${native ? '' : ',scale=200:120:flags=area'}[v${i}]`,
  );
  // In 4:2:0, pad rounds an odd source height down and paints over the last row.
  const padding = native && left.height % 2 === 1 ? ',format=yuv444p,pad=iw:ih+1' : '';
  filter.push(`[v0][v1]${native ? 'hstack' : 'vstack'}=shortest=1${padding}[pair]`);
  // At 10 seconds, 24 Mbit/s plus a 12 Mbit buffer leaves room for the MP4 container under 36 MB.
  const format = native
    ? [
        '-c:v', 'libx264', '-crf', '18', '-bf', '0', '-preset', 'superfast', '-maxrate', '24M', '-bufsize', '12M',
        '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4',
      ]
    : ['-pix_fmt', 'rgb24', '-f', 'rawvideo'];
  const bytes = await run('ffmpeg', ffmpeg, [
    '-v', 'error', '-nostdin', '-xerror', '-copyts', ...input(left.file), ...input(right.file), '-filter_complex_threads', '1',
    '-filter_complex', filter.join(';'), '-map', '[pair]', '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-threads', native ? '2' : '1',
    '-frames:v', String(count), ...format, 'pipe:1',
  ]);
  if ([left, right].some(side => recordingForComparison(side.videos, route)?.file !== side.file)) {
    throw new Error('compareVideos cannot use an altered recording.');
  }
  if (!bytes.length || (!native && bytes.length !== count * 2 * 200 * 120 * 3)) {
    throw new Error('compareVideos received an incomplete comparison.');
  }
  return bytes;
}

/** The external comparator sees RGB bytes only. A failed or malformed result never means "same". */
export async function comparePixels(binary: string, frames: Buffer, durationMs: number, mode: 'frames' | 'motion' = 'frames') {
  const result = (await run('e2e-video-pixels', binary, [String(durationMs / 40), mode], frames)).toString().trim();
  if (result === 'same') return { source: 'pixels', outcome: 'same' } as const;
  const [fromMs, toMs] = result.split(' ').map(Number);
  if (!/^\d+ \d+$/.test(result) || fromMs === undefined || toMs === undefined || fromMs % 40 !== 0 ||
      toMs % 40 !== 0 || toMs - fromMs < 200 || toMs > durationMs) {
    throw new Error('compareVideos received an invalid pixel comparison.');
  }
  return { source: 'pixels', outcome: 'different', fromMs, toMs } as const;
}
