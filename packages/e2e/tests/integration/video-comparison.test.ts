/** The built subpath must recognize the exact recording that the runner returned. */
import { expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

const suite = `import { test } from 'e2e';
import { compareVideos } from 'e2e/experimental/video';
import { recordingForComparison } from '@e2e-dev/core/lib/run/app';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';

test('check recording', { video: 'off' }, async ({ app, screen }) => {
  await app.open();
  await screen.startRecording();
  const videos = await screen.stopRecording();
  const compare = (items, durationMs = 200, startMs = 0) => {
    const side = { videos: items, startMs };
    return compareVideos({ reference: side, candidate: side, durationMs, pixels: { binary: '/unused' } });
  };
  const denied = /original single local WebM/;
  if (videos.length > 1) {
    assert.ok('url' in videos[0]);
    await assert.rejects(compare(videos), denied);
    await assert.rejects(compare(videos.slice(1)), denied);
    return;
  }
  const original = videos[0].path;
  assert.equal(recordingForComparison(videos), original);
  await assert.rejects(compare(videos, 199), /durationMs/);
  await assert.rejects(compare(videos, 201), /durationMs/);
  await assert.rejects(compare(videos, 10040), /durationMs/);
  await assert.rejects(compare(videos, 200, -1), /startMs/);
  await assert.rejects(compare([...videos]), denied);
  videos[0].path = original + '.other.webm';
  await assert.rejects(compare(videos), denied);
  videos[0].path = original;
  appendFileSync(original, 'changed');
  await assert.rejects(compare(videos), denied);
});`;

it.each([false, true])('rejects altered or split recording results (includes hosted segment: %s)', async linked => {
  const fake = createFakeEngine({ video: true, videoLinks: linked ? ['https://example.invalid/segment.mp4'] : [] });
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.artifacts.filter(a => a.kind === 'video')).toHaveLength(linked ? 2 : 1);
  } finally {
    project.cleanup();
  }
});
