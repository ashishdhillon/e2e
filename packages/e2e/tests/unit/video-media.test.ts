/** Check the decoder boundary and both source clocks without requiring system codecs in CI. */
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { comparePixels, preparePair } from '../../src/experimental/video-media.ts';

const { execute, eligible, stat } = vi.hoisted(() => ({ execute: vi.fn(), eligible: vi.fn(), stat: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: execute }));
vi.mock('node:fs/promises', () => ({ lstat: stat }));
vi.mock('@e2e-dev/core/lib/run/app', () => ({ recordedVideoInfo: eligible }));

const reference = { videos: [], startMs: 0 };
const candidate = { videos: [], startMs: 40 };
const helper = path.resolve('e2e-video-pixels');
const rgb = Buffer.alloc(5 * 2 * 200 * 120 * 3);
const left = { file: '/left.webm', capturedMs: 400, http: true, hasAppSecrets: false };
const right = { ...left, file: '/right.webm' };

function probe(times = [0, 40, 80, 120, 160, 200, 240], width = 800, height = 480) {
  return Buffer.from(JSON.stringify({
    streams: [{ width, height }],
    frames: times.map(ms => ({ best_effort_timestamp_time: String(ms / 1000) })),
  }));
}

function outputs(...results: (Buffer | Error | string)[]) {
  execute.mockImplementation((_program, _args, _options, done) => {
    const next = results.shift();
    if (next === undefined) throw new Error('Unexpected subprocess');
    if (next instanceof Error) done(next);
    else done(null, Buffer.from(next));
    return {};
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  eligible.mockImplementation(videos => videos === reference.videos ? left : right);
  stat.mockResolvedValue({ isFile: () => true, size: 1 });
});

it('selects the two requested windows and removes audio and metadata from native review', async () => {
  vi.stubEnv('E2E_FFMPEG_PATH', '/opt/local/ffmpeg');
  outputs(probe(), probe(), 'silent');
  await expect(preparePair(reference, candidate, 200, true)).resolves.toEqual(Buffer.from('silent'));
  const [tool, args, options] = execute.mock.calls[2]!;
  expect(tool).toBe('/opt/local/ffmpeg');
  expect(args).toEqual(expect.arrayContaining(['-an', '-map_metadata', '-1', 'libx264', 'mp4', '/left.webm', '/right.webm']));
  expect(args.join(' ')).toContain('-map_chapters -1');
  // A busy 10-second pair must fit the process output limit, including the encoder buffer.
  expect(args.join(' ')).toContain('-preset superfast -maxrate 24M -bufsize 12M');
  expect(args[args.lastIndexOf('-threads') + 1]).toBe('2');
  expect(args.join(' ')).toMatch(/setpts=PTS-0\/TB.*setpts=PTS-0\.04\/TB.*hstack/);
  expect(eligible).toHaveBeenCalledWith(reference.videos);
  expect(options.env).toEqual({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
  expect(options.shell).toBeUndefined();
});

it.each([
  ['late start', [40, 80, 120, 160, 200]],
  ['truncated end', [0, 40, 80, 120]],
  ['gap', [0, 121, 160, 200]],
  ['gap before the final frame', [0, 40, 165, 210]],
  ['backwards frame', [0, 40, 35, 120, 160, 200]],
  ['duplicate frame', [0, 40, 40, 120, 160, 200]],
] as const)('rejects a %s before resampling', async (_, times) => {
  outputs(probe([...times]), probe());
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow('continuous coverage');
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each([true, false])('checks each window against the unpadded span including its offset (native: %s)', async native => {
  for (const capturedMs of [Number.NaN, -1, 239]) {
    eligible.mockReturnValue({ ...right, capturedMs });
    await expect(preparePair(candidate, candidate, 200, native)).rejects.toThrow('continuous coverage');
    expect(execute).not.toHaveBeenCalled();
  }
  eligible.mockReturnValue({ ...right, capturedMs: 240 });
  outputs(probe(), probe(), rgb);
  await expect(preparePair(candidate, candidate, 200, native)).resolves.toEqual(rgb);
});

it('checks dimensions before combining recordings', async () => {
  outputs(probe(), probe(undefined, 801));
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow('equal recording dimensions');
  outputs(probe(), probe(undefined, 1281));
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow('1280x720');
});

it('rejects a recording replaced while FFmpeg reads it', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(undefined);
  outputs(probe(), probe(), 'changed');
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow('altered recording');
});

it('checks the candidate for newly known secrets after encoding', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(left)
    .mockReturnValueOnce({ ...right, hasAppSecrets: true });
  outputs(probe(), probe(), 'encoded');
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow('altered recording');
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each(['private diagnostic', '{"frames": private diagnostic', ''])('keeps malformed probe output out of the error (%#)', async output => {
  outputs(output, output);
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow(/^compareVideos: ffprobe returned invalid JSON\.$/);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('identifies a missing executable without disclosing its path', async () => {
  const missing = Object.assign(new Error('/private/recording'), { code: 'ENOENT' });
  outputs(missing, missing);
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow(/^compareVideos: ffprobe was not found\.$/);
  outputs(probe(), probe(), missing);
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow(/^compareVideos: ffmpeg was not found\.$/);
  outputs(missing);
  await expect(comparePixels(helper, rgb, 200)).rejects.toThrow(/^compareVideos: e2e-video-pixels was not found\.$/);
});

it('does not expose subprocess diagnostics or accept incomplete RGB output', async () => {
  outputs(probe(), probe(), new Error('private recording'));
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow(/^compareVideos: ffmpeg failed\. Check the executable and recording format\.$/);
  outputs(probe(), probe(), rgb.subarray(1));
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow('incomplete comparison');
});

it('accepts only the agreed pixel output format', async () => {
  outputs(probe(), probe(), rgb, 'same\n', '0 200\n', 'unknown', '40 40', '0 240', '1 199', '0 200 240');
  const bytes = await preparePair(reference, candidate, 200, false);
  await expect(comparePixels(helper, bytes, 200)).resolves.toEqual({ source: 'pixels', outcome: 'same' });
  await expect(comparePixels(helper, bytes, 200)).resolves.toEqual({ source: 'pixels', outcome: 'different', fromMs: 0, toMs: 200 });
  for (let i = 0; i < 5; i++) await expect(comparePixels(helper, bytes, 200)).rejects.toThrow('invalid pixel comparison');
});

it.each([0, 160, 201, 200.5, 10_040])('refuses an invalid duration of %d ms without reading a file', async duration => {
  await expect(preparePair(reference, candidate, duration, true)).rejects.toThrow('durationMs');
  expect(eligible).not.toHaveBeenCalled();
});

it('rejects a file or clock outside the supported recording bounds', async () => {
  await expect(preparePair({ ...reference, startMs: 0.5 }, { ...candidate, startMs: -1 }, 200, true)).rejects.toThrow('startMs');
  eligible.mockReturnValue({ ...left, file: '/video.mp4' });
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow('HTTP(S) app in a process without known app secrets');
  await expect(preparePair(reference, candidate, 200, false)).rejects.toThrow(/^compareVideos requires an original single local WebM\.$/);
  eligible.mockReturnValue(left);
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 + 1 });
  await expect(preparePair(reference, candidate, 200, true)).rejects.toThrow('32 MiB');
  expect(execute).not.toHaveBeenCalled();
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 });
  outputs(probe(), probe(), 'ok');
  await expect(preparePair(reference, candidate, 200, true)).resolves.toEqual(Buffer.from('ok'));
});

it('allows a 120 ms gap and ignores pauses entirely outside the requested window', async () => {
  const offset = { ...reference, startMs: 200 };
  const metadata = probe([0, 200, 320, 360, 400, 560]);
  outputs(metadata, metadata, 'native');
  await expect(preparePair(offset, offset, 200, true)).resolves.toEqual(Buffer.from('native'));
});

it('keeps the frame already on screen when a window starts between frames', async () => {
  outputs(probe([0, 120, 160, 200, 240]), probe(), rgb);
  const between = { ...reference, startMs: 20 };
  await preparePair(between, candidate, 200, false);
  const filter = execute.mock.calls[2]![1].join(' ');
  expect(filter).toContain('setpts=PTS-0.02/TB,fps=25:start_time=0:round=up,trim=end_frame=5');
  expect(eligible).toHaveBeenCalledWith(between.videos);
});

it('requests motion comparison only for that mode', async () => {
  outputs('same', 'same');
  await comparePixels(helper, rgb, 200);
  await comparePixels(helper, rgb, 200, 'motion');
  expect(execute.mock.calls.map(call => call[1])).toEqual([['5', 'frames'], ['5', 'motion']]);
});
