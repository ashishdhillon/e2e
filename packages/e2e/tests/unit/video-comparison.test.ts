/** Exercise the actual provider adapter with an in-memory transport. No recording leaves the test. */
import { createHash } from 'node:crypto';
import { createOpenAI, openai } from '@ai-sdk/openai';
import { beforeEach, expect, it, vi } from 'vitest';
import { compareVideos } from '../../src/experimental/video.ts';
import { comparePixels, preparePair } from '../../src/experimental/video-media.ts';

vi.mock('../../src/experimental/video-media.ts', () => ({
  preparePair: vi.fn(async () => Buffer.from('silent video')),
  comparePixels: vi.fn(async () => ({ source: 'pixels', outcome: 'same' })),
}));

beforeEach(() => { vi.clearAllMocks(); });

const side = { videos: [], startMs: 0 };
const pair = { reference: side, candidate: side, durationMs: 200 };
const pixels = { binary: '/opt/e2e-video-pixels' };
const model = 'gpt-6.3-astra';
const fileId = 'file-synthetic';
const defect = { outcome: 'defect', fromMs: 40, toMs: 120, evidence: 'The right panel vanishes.' };

function read() {
  return {
    id: 'read', type: 'video_read_call', execution: 'server', status: 'completed', call_id: 'reader', file_id: fileId,
    start_seconds: 0, end_seconds: 0.2, modalities: ['frames'], frames: { fps: 25 },
  };
}

function images() {
  return {
    id: 'result', type: 'video_read_call_output', call_id: 'reader', execution: 'server', status: 'completed',
    output: { frames: Array.from({ length: 5 }, (_, i) => ({ timestamp_seconds: i / 25, image_url: 'data:image/jpeg;base64,/9j/2Q==' })) },
  };
}

/** Keep only the requests that a correct call would send to the configured endpoint. */
function fixture({ id = fileId, filename, output = [{ ...read(), file_id: id }, images()], answer = defect, deleted = true, fail = '', deleteId = id, incomplete }: {
  id?: string;
  filename?: string;
  incomplete?: boolean;
  output?: unknown[];
  answer?: { outcome: string; fromMs: number | null; toMs: number | null; evidence: string };
  deleted?: boolean;
  fail?: string;
  deleteId?: string;
} = {}) {
  const requests: string[] = [];
  const filenames: string[] = [];
  const provider = createOpenAI({
    name: 'offline-openai', apiKey: 'offline-only', baseURL: 'https://video.invalid/v1',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      requests.push(`${init?.method} ${path}`);
      if (path === '/v1/files') {
        const form = init?.body as FormData;
        expect(form.get('expires_after[seconds]')).toBe('3600');
        expect(form.get('purpose')).toBe('user_data');
        filenames.push((form.get('file') as File).name);
        expect((form.get('file') as File).type).toBe('video/mp4');
        if (path === fail) throw new Error('private upload detail');
        return Response.json({ id, filename, object: 'file', bytes: 12, purpose: 'user_data' });
      }
      if (path === fail) return Response.json({ error: { message: 'private error detail' } }, { status: 400 });
      if (path === '/v1/files/' + id) return Response.json({ id: deleteId, object: 'file', deleted });
      const request = JSON.parse(String(init?.body));
      expect(request).toMatchObject({ model, store: false, tools: [{ type: 'video_read', execution: 'server' }] });
      expect(request.text.format).toMatchObject({ type: 'json_schema', schema: { required: ['outcome', 'fromMs', 'toMs', 'evidence'] } });
      expect(request.input[0].content[0]).toEqual({ type: 'input_video_reference', execution: 'server', file_id: id });
      expect(request.input[0].content[1].text).toContain('Watch the panel');
      expect(request.input[0].content[1].text).toContain('Omit crop, size and compression options.');
      return Response.json({
        id: 'resp', status: incomplete ? 'incomplete' : 'completed', object: 'response', model, created_at: 1,
        incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
        usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
        output: [...output, {
          id: 'answer', type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', annotations: [], text: JSON.stringify(answer) }],
        }],
      });
    },
  });
  const native = { provider, model, prompt: 'Watch the panel', allowUnredactedUpload: true } as const;
  return { native, requests, filenames, id };
}

const sequence = ['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + fileId];

it('prefers native review and ties the evidence and deletion to the same file', async () => {
  const { native, requests } = fixture();
  await expect(compareVideos({ ...pair, pixels, native })).resolves.toEqual({ source: 'native', framesRead: 5, ...defect });
  expect(requests).toEqual(sequence);
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, true);
  expect(comparePixels).not.toHaveBeenCalled();
});

it('requires explicit consent before preparing or uploading a clip', async () => {
  const { native, requests } = fixture();
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos({ ...pair, pixels, native: { ...native, allowUnredactedUpload: 'true' } })).rejects.toThrow('allowUnredactedUpload');
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each(['gpt-6.2-sol', 'unrecognized-model'])('only compares pixels for %s with an explicit executable', async unsupported => {
  const { native, requests } = fixture();
  const args = { ...pair, native: { ...native, model: unsupported } };
  await expect(compareVideos(args)).rejects.toThrow('No native video support');
  await expect(compareVideos({ ...args, pixels })).resolves.toEqual({ source: 'pixels', outcome: 'same' });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, false);
  expect(requests).toEqual([]);
});

it.each([
  { video: true, videoRead: false },
  { video: false, videoRead: true },
])('requires both SDK capabilities before upload (%j)', async ({ video, videoRead }) => {
  const { native, requests } = fixture();
  const capabilities = { inputs: { video }, tools: { videoRead } };
  vi.doMock('@ai-sdk/openai', () => ({ openai, openaiModelCapabilities: () => ({ endpoints: { responses: { capabilities } } }) }));
  try {
    await expect(compareVideos({ ...pair, native })).rejects.toThrow('No native video support');
    await expect(compareVideos({ ...pair, native, pixels })).resolves.toEqual({ source: 'pixels', outcome: 'same' });
    expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, false);
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

it.each([
  ['no reads', []],
  ['lower frame rate', [{ ...read(), frames: { fps: 10 } }, images()]],
  ['audio only', [{ ...read(), modalities: ['audio'] }, images()]],
  ['a different upload', [{ ...read(), file_id: 'file-other' }, images()]],
  ['only one side', [{ ...read(), frames: { fps: 25, crop: { x: 0, y: 0, width: 100, height: 120 } } }, images()]],
  ['thumbnail frames', [{ ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images()]],
  ['a compression override', [{ ...read(), compression: 0.5 }, images()]],
  ['duplicate timestamps', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: 0 })) } }]],
  ['a frame past the window', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.04 })) } }]],
  ['off-grid times', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.01 })) } }]],
  ['a missing frame', [read(), { ...images(), output: { frames: images().output.frames.slice(1) } }]],
  ['timestamps without images', [read(), { ...images(), output: { frames: images().output.frames.map(({ timestamp_seconds }) => ({ timestamp_seconds })) } }]],
] as const)('rejects %s and deletes the upload without switching to pixels', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(compareVideos({ ...pair, pixels, native })).rejects.toThrow(/^Incomplete native video coverage\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each([
  ['two results', [read(), images(), { ...images(), id: 'duplicate' }]],
  ['two reads of the same upload', [read(), { ...read(), id: 'second' }, images()]],
  ['another upload last', [read(), { ...read(), id: 'second', file_id: 'file-other' }, images()]],
  ['another upload first', [{ ...read(), id: 'other', file_id: 'file-other' }, read(), images()]],
  ['a blank call ID', [{ ...read(), call_id: ' ' }, { ...images(), call_id: ' ' }]],
] as const)('reports ambiguous read evidence (%s) and deletes the upload', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(compareVideos({ ...pair, pixels, native })).rejects.toThrow(/^Missing or ambiguous native read result\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it('hides the SDK error for an unrelated tool result and deletes the upload', async () => {
  const { native, requests } = fixture({ output: [read(), { ...images(), call_id: 'other' }] });
  await expect(compareVideos({ ...pair, pixels, native })).rejects.toThrow(/^Native video comparison failed or returned incomplete evidence\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each(['ok', 'uncertain'])('preserves %s without inventing a fault interval', async outcome => {
  const answer = { outcome, fromMs: null, toMs: null, evidence: 'No visible change.' };
  const { native } = fixture({ answer });
  await expect(compareVideos({ ...pair, native })).resolves.toEqual({ source: 'native', framesRead: 5, ...answer });
});

it('counts the original frames when a separate thumbnail read is also present', async () => {
  const output = [
    { ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images(),
    { ...read(), id: 'full', call_id: 'full', frames: { fps: 25, size: null, crop: null }, compression: null },
    { ...images(), id: 'original', call_id: 'full' },
  ];
  const { native, requests } = fixture({ output });
  await expect(compareVideos({ ...pair, native })).resolves.toMatchObject({ source: 'native', framesRead: 5 });
  expect(requests).toEqual(sequence);
});

it('combines adjacent server reads and counts overlapping frames once', async () => {
  const first = images().output.frames.slice(0, 3);
  const last = images().output.frames.slice(2);
  const output = [
    { ...read(), end_seconds: 0.12 }, { ...images(), output: { frames: first } },
    { ...read(), id: 'second', call_id: 'second', start_seconds: 0.08 },
    { ...images(), id: 'rest', call_id: 'second', output: { frames: last } },
  ];
  const { native } = fixture({ output, answer: { ...defect, fromMs: 0, toMs: 200 } });
  await expect(compareVideos({ ...pair, native })).resolves.toMatchObject({ framesRead: 5, fromMs: 0, toMs: 200 });
});

it.each([
  { toMs: 201 }, { fromMs: -1 }, { fromMs: 120 }, { fromMs: null }, { toMs: null }, { evidence: '  ' },
  { outcome: 'ok', fromMs: null }, { outcome: 'uncertain', toMs: null },
])('rejects invalid review fields %j and deletes the upload', async fields => {
  const { native, requests } = fixture({ answer: { ...defect, ...fields } });
  const reason = 'evidence' in fields ? 'Empty video evidence.' : 'Invalid defect interval.';
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(reason);
  expect(requests).toEqual(sequence);
});

it('does not expose provider errors or silently switch to pixels', async () => {
  const { native, requests } = fixture({ fail: '/v1/responses' });
  await expect(compareVideos({ ...pair, pixels, native })).rejects.toThrow(/^Native video comparison failed or returned incomplete evidence\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it('reports an incomplete review and still attempts cleanup', async () => {
  const { native, requests } = fixture({ incomplete: true, deleted: false });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Incomplete review\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it('identifies a possibly stored upload after a lost response without asking the model', async () => {
  const { native, requests, filenames } = fixture({ fail: '/v1/files' });
  const result = await Promise.allSettled([compareVideos({ ...pair, pixels, native })]);
  expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
  expect(result).toEqual([{ status: 'rejected', reason: new Error(`Video upload failed. Submitted filename ${filenames[0]}.`) }]);
  expect(requests).toEqual(sequence.slice(0, 1));
  expect(comparePixels).not.toHaveBeenCalled();
});

it('identifies each unconfirmed deletion even when the provider renames concurrent uploads alike', async () => {
  const filename = 'private-provider-name.mp4';
  const runs = [
    fixture({ id: 'file-first', filename, deleted: false }),
    fixture({ id: 'file-second', filename, deleteId: 'another-file' }),
    fixture({ fail: '/v1/files/' + fileId }),
  ];
  const results = await Promise.allSettled(runs.map(({ native }) => compareVideos({ ...pair, pixels, native })));
  expect(new Set(runs.flatMap(run => run.filenames)).size).toBe(runs.length);
  for (const [index, { requests, filenames, id }] of runs.entries()) {
    expect(requests).toEqual(['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + id]);
    expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
    const digest = createHash('sha256').update(id).digest('hex');
    expect(results[index]).toEqual({
      status: 'rejected',
      reason: new Error(`Video upload deletion was not confirmed. Submitted filename ${filenames[0]}. File ID SHA-256 ${digest}.`),
    });
  }
  expect(comparePixels).not.toHaveBeenCalled();
});

it('reports both failures if the provider rejects review and does not confirm deletion', async () => {
  const { native, requests } = fixture({ fail: '/v1/responses', deleted: false });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/incomplete evidence\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it('still attempts deletion without exposing an unreadable provider reference', async () => {
  const { native, requests } = fixture();
  const file = { get openai(): string { throw new Error('private file detail'); } };
  const deleteFile = vi.fn().mockRejectedValue(new Error('private deletion detail'));
  const files = {
    specificationVersion: 'v4', provider: 'test', deleteFile,
    uploadFile: async () => ({ providerReference: file, warnings: [] }),
  };
  const provider = { files: () => files, responses: native.provider.responses };
  await expect(compareVideos({ ...pair, native: { ...native, provider } })).rejects.toThrow(
    /^Native video comparison failed or returned incomplete evidence\. Video upload deletion was not confirmed\. Submitted filename comparison-[0-9a-f-]{36}\.mp4\.$/,
  );
  expect(deleteFile).toHaveBeenCalledOnce();
  expect(requests).toEqual([]);
});

it('does not contact the provider without support for cleanup or when it selects another model', async () => {
  const { native, requests } = fixture();
  const files = { specificationVersion: 'v4', provider: 'test', uploadFile: vi.fn(), deleteFile: vi.fn() };
  for (const invalid of [
    null, 'unavailable', {}, { ...files, specificationVersion: 'v3' }, { ...files, provider: null },
    { ...files, uploadFile: null }, { ...files, deleteFile: null },
  ]) {
    const provider = { files: () => invalid, responses: native.provider.responses };
    await expect(compareVideos({ ...pair, native: { ...native, provider } })).rejects.toThrow('deletion');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(files.uploadFile).not.toHaveBeenCalled();
  const wrongModel = { files: native.provider.files, responses: () => native.provider.responses('gpt-6.2-sol') };
  await expect(compareVideos({ ...pair, native: { ...native, provider: wrongModel } })).rejects.toThrow('different video model');
  expect(requests).toEqual([]);
});

it('refuses blank native instructions before any media is prepared', async () => {
  const { native, requests } = fixture();
  for (const fields of [{ prompt: ' ' }, { model: ' ' }]) {
    await expect(compareVideos({ ...pair, pixels, native: { ...native, ...fields } })).rejects.toThrow('model, prompt');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('rejects invalid local options before probing or decoding the recordings', async () => {
  await expect(compareVideos({ ...pair, pixels: { binary: 'relative' } })).rejects.toThrow('absolute path');
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos({ ...pair, pixels: { binary: null } })).rejects.toThrow('absolute path');
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos({ ...pair, pixels: { ...pixels, mode: 'unknown' } })).rejects.toThrow('pixels.mode');
  expect(preparePair).not.toHaveBeenCalled();
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each([pixels, { ...pixels, mode: 'frames' as const }])('keeps full-frame requests local (%j)', async local => {
  await expect(compareVideos({ ...pair, pixels: local })).resolves.toEqual({ source: 'pixels', outcome: 'same' });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, false);
});

it('uses the configured local mode when the optional video adapter is missing', async () => {
  const { native, requests } = fixture();
  vi.doMock('@ai-sdk/openai', () => { throw new Error('private package path'); });
  try {
    const options = { ...pair, native };
    await expect(compareVideos(options)).rejects.toThrow('No native video support');
    await expect(compareVideos({ ...options, pixels: { ...pixels, mode: 'motion' } })).resolves.toMatchObject({ source: 'pixels' });
    expect(comparePixels).toHaveBeenCalledWith(pixels.binary, Buffer.from('silent video'), 200, 'motion');
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

it('uses only explicit local comparison when the optional AI SDK cannot upload', async () => {
  const { native, requests } = fixture();
  vi.doMock('@e2e-dev/core/lib/agent/ai-sdk', () => ({ loadAiSdkIfInstalled: async () => undefined }));
  vi.resetModules();
  try {
    const { compareVideos: compare } = await import('../../src/experimental/video.ts');
    await expect(compare({ ...pair, native })).rejects.toThrow('No native video support');
    await expect(compare({ ...pair, native, pixels })).resolves.toMatchObject({ source: 'pixels' });
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@e2e-dev/core/lib/agent/ai-sdk');
    vi.resetModules();
  }
});
