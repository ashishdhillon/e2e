/** The built subpath must recognize the exact recording that the runner returned. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { createProject, resultByTitle, runExisting, runProject, runProjectWithConfigFile } from '../helpers/run-project.ts';

const recording = `import { test } from 'e2e';
import { compareVideos } from 'e2e/experimental/video';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/app';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';

test('check recording', { video: 'off' }, async ({ app, screen }) => {
  await app.open();
  await screen.startRecording();
  const videos = await screen.stopRecording();`;

const suite = `${recording}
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
  assert.equal(recordedVideoInfo(videos)?.file, original);
  const copy = await import(import.meta.resolve('@e2e-dev/core/lib/run/app') + '?second');
  assert.notEqual(copy.recordedVideoInfo, recordedVideoInfo);
  assert.equal(copy.recordedVideoInfo(videos)?.file, original);
  assert.equal(copy.recordedVideoInfo(videos)?.http, true);
  assert.equal(copy.recordedVideoInfo([...videos]), undefined);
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

const denyReview = `
  const { createOpenAI } = await import('@ai-sdk/openai');
  let calls = 0;
  const provider = createOpenAI({ apiKey: 'offline-only', fetch: async () => { calls++; throw new Error('unexpected upload'); } });
  const native = { model: 'gpt-6.3-astra', prompt: 'Check movement.', provider, allowUnredactedUpload: true };
  await assert.rejects(compareVideos({ reference: side, candidate: side, durationMs: 200, native }), reason);
  assert.equal(calls, 0);`;

// Give each case its own runner process so a prior case cannot make the refusal pass.
it.each(['static', 'before', 'overlap', 'during', 'after', 'late'])('denies uploads after a launch with an app secret closes (%s)', async when => {
  const test = `import { test, secrets } from 'e2e';
import { launch } from '@e2e-dev/core';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/app';
import { compareVideos } from 'e2e/experimental/video';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';
import assert from 'node:assert/strict';

test('closed launch', { video: 'off' }, async ({ app, screen }) => {
  await app.open();
  const when = '${when}';
  await screen.startRecording();
  const clean = await screen.stopRecording();
  const secrecy = await import('@e2e-dev/core/lib/run/secrecy');
  secrecy.registerProviderKey('video', 'synthetic-model-provider-key');
  assert.equal(recordedVideoInfo(clean)?.hasAppSecrets, false);

  const peer = createFakeEngine({ scene: () => [{ id: 'code', role: 'textbox', name: 'Code', value: '' }] });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const code = when === 'static' ? 'fixture-only-code' : async () => {
    started.resolve();
    if (when === 'late') await release.promise;
    return 'fixture-only-code';
  };
  await using other = await launch(peer.engine, { app: FAKE_APP, secrets: { CODE: code } });
  await other.app.open();
  if (when === 'during') await screen.startRecording();
  const fill = () => other.screen.getByLabel('Code').fill(secrets.get('CODE'));
  if (when === 'late') {
    // The fill can fail because the app closed, but its provider still resolved.
    const pending = fill().catch(() => undefined);
    await started.promise;
    await other.dispose();
    release.resolve();
    await pending;
    // Disposal can finish the fill before its provider's continuation runs.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(secrecy.processSecrets.redact('fixture-only-code'), '<secret:CODE>');
  } else {
    if (when !== 'static') await fill();
    if (when === 'overlap') await screen.startRecording();
    await other.dispose();
    if (when === 'before' || when === 'static') await screen.startRecording();
  }
  const videos = when === 'after' || when === 'late' ? clean : await screen.stopRecording();
  const side = { videos, startMs: 0 };
  const reason = /known app secrets/;
  ${denyReview}
  assert.equal(recordedVideoInfo(videos)?.hasAppSecrets, true);
  const copy = await import(import.meta.resolve('@e2e-dev/core/lib/run/secrecy') + '?second');
  assert.notEqual(copy.processHasSeenAppSecret, secrecy.processHasSeenAppSecret);
  assert.equal(copy.processHasSeenAppSecret(), true);
  const pixels = { binary: (await import('node:path')).resolve('unused') };
  await assert.rejects(compareVideos({ reference: side, candidate: side, durationMs: 10000, pixels }), /continuous coverage/);
  assert.equal(calls, 0);
});`;
  const configSource = `import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';
export default { workers: 1, targets: [{ name: 'fake', engine: createFakeEngine({ video: true }).engine, app: FAKE_APP }] };`;
  const { project, outcome } = await runProjectWithConfigFile({ 'tests/video.e2e.ts': test }, { configSource });
  try {
    const attempt = resultByTitle(outcome, 'closed launch').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it('rejects windows past the stop request before decoding or uploading', async () => {
  const fake = createFakeEngine({ video: true });
  const test = `${recording}
  const side = { videos, startMs: 10_000 };
  // Editing the public timestamp must not extend the original span.
  videos[0].startedAt = new Date(0).toISOString();
  const reason = /continuous coverage/;
  const pixels = { binary: (await import('node:path')).resolve('unused') };
  await assert.rejects(compareVideos({ reference: side, candidate: side, durationMs: 200, pixels }), reason);
  ${denyReview}
});`;
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': test }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

// Configured secrets persist across sessions. A secret in the policy suite would mask a missing file-app guard.
it('denies native video review for a file app without any secrets', async () => {
  const fake = createFakeEngine({ video: true });
  const project = createProject({
    'index.html': '<h1>Private material</h1>',
    'tests/video.e2e.ts': `${recording}
  assert.equal(videos.length, 1);
  assert.ok(videos[0].path.endsWith('.webm'));
  assert.equal(recordedVideoInfo(videos)?.file, videos[0].path);
  assert.equal(recordedVideoInfo(videos)?.http, false);
  const side = { videos, startMs: 0 };
  const reason = /original single local WebM/;
  ${denyReview}
});`,
  });
  try {
    const app = { url: pathToFileURL(path.join(project.dir, 'index.html')).href };
    const outcome = await runExisting(project, { config: { targets: [{ name: 'fake', engine: fake.engine, app }] } });
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it('keeps pixels local and denies upload if a secret becomes known after recording', async () => {
  const fake = createFakeEngine({
    video: true,
    scene: () => [{ id: 'code', role: 'textbox', name: 'Code', value: '' }],
  });
  const test = `${recording}
  const { secrets } = await import('e2e');
  assert.equal(recordedVideoInfo(videos)?.hasAppSecrets, false);
  await screen.getByLabel('Code').fill(secrets.get('CODE'));
  assert.equal(recordedVideoInfo(videos)?.file, videos[0].path);
  assert.equal(recordedVideoInfo(videos)?.hasAppSecrets, true);
  const side = { videos, startMs: 0 };
  const reason = /process with known app secrets/;
  ${denyReview}
});`;
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': test }, {
    config: engineConfig(fake.engine, { secrets: { CODE: () => 'only-in-this-fixture' } }),
  });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});
