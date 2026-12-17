/**
 * `toHaveScreenshot` through the real runner over the fake engine, so what
 * is tested is the engine-neutral path: pixels from `observe`, of the
 * viewport or the whole page, scaled to CSS pixels, cut to a locator's box
 * or a clip, masked, compared against the PNG stored beside the test file,
 * and rewritten under `updateSnapshots`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decodeSync, encodeSync } from '@swc/anyfiles-image';
import { aroundEach, describe, expect, it } from 'vitest';
import type { EngineObserveOptions, ObservationPixels, SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/index.ts';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { runExisting, runProject, type RunOutcome } from '../helpers/run-project.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';

type Rgb = readonly [number, number, number];

const WIDTH = 400;
const HEIGHT = 300;
const BUTTON = { x: 100, y: 50, width: 40, height: 20 };
const SUFFIX = `-fake-${process.platform}`;

const TREE: SemanticNode = {
  ref: { id: 'root', revision: '' },
  role: 'document',
  children: [
    { ref: { id: 'button', revision: '' }, role: 'button', name: 'Submit', rect: BUTTON, states: { hidden: false } },
    { ref: { id: 'clock', revision: '' }, role: 'text', name: 'Clock', testId: 'clock', rect: { x: 300, y: 10, width: 50, height: 10 }, states: { hidden: false } },
  ],
};

/** A screen of one background color with the button drawn in another, `scale` image pixels per viewport pixel. */
function screenPng(background: Rgb, button: Rgb, scale = 1): ObservationPixels {
  const width = WIDTH * scale;
  const height = HEIGHT * scale;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inButton =
        x >= BUTTON.x * scale && x < (BUTTON.x + BUTTON.width) * scale && y >= BUTTON.y * scale && y < (BUTTON.y + BUTTON.height) * scale;
      const color = inButton ? button : background;
      const at = (y * width + x) * 4;
      rgba[at] = color[0];
      rgba[at + 1] = color[1];
      rgba[at + 2] = color[2];
      rgba[at + 3] = 255;
    }
  }
  return { data: new Uint8Array(encodeSync({ width, height, data: rgba }, { format: 'png' })), mediaType: 'image/png', scale };
}

/** A white page `height` CSS pixels tall and as wide as the viewport, at `scale` image pixels per CSS pixel, scrolled down by `scrollY`. */
function pagePng(height: number, scrollY: number, scale = 1): ObservationPixels {
  const rgba = new Uint8Array(WIDTH * scale * height * scale * 4).fill(255);
  const data = new Uint8Array(encodeSync({ width: WIDTH * scale, height: height * scale, data: rgba }, { format: 'png' }));
  return { data, mediaType: 'image/png', scale, scroll: { x: 0, y: scrollY } };
}

/** The RGB of one pixel of an image the runner stored. */
function rgbAt(image: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4;
  return [...image.data.subarray(at, at + 3)];
}

/** The tree with a secure field on screen. */
const SECURE_TREE: SemanticNode = {
  ...TREE,
  children: [...TREE.children!, { ref: { id: 'password', revision: '' }, role: 'textbox', name: 'Password', states: { secure: true, hidden: false } }],
};

const WHITE: Rgb = [255, 255, 255];
const BLUE: Rgb = [0, 0, 255];
const RED: Rgb = [255, 0, 0];

/** What a screen engine does beside showing its screen. */
interface ScreenEngineOptions {
  readonly tree?: SemanticNode;
  /** Runs before every observation: a wait, or a throw. */
  readonly observe?: () => void | Promise<void>;
  /** Captures the whole page; without it a `fullPage` capture is `UNSUPPORTED_CAPABILITY`. */
  readonly fullPage?: boolean;
}

/** A fake engine whose screen is `current()`, recording every observe option it was asked for. */
function screenEngine(
  current: () => ObservationPixels | undefined,
  { tree = TREE, observe, fullPage = false }: ScreenEngineOptions = {},
): { fake: FakeEngineHandle; asked: EngineObserveOptions[] } {
  const asked: EngineObserveOptions[] = [];
  const fake = createFakeEngine({
    platform: 'web',
    tree,
    ...(fullPage ? { fullPage: true } : {}),
    ...(observe === undefined ? {} : { observe }),
    locate: (expression) => {
      if (expression.kind === 'query' && expression.query.kind === 'role') return [tree.children![0]!];
      if (expression.kind === 'query' && expression.query.kind === 'testId') return [tree.children![1]!];
      return [];
    },
    pixels: (options) => {
      asked.push(options);
      const pixels = current();
      return pixels === undefined ? undefined : { pixels };
    },
  });
  return { fake, asked };
}

function fakeConfig(fake: FakeEngineHandle, extra: Partial<E2EConfig> = {}): E2EConfig {
  return { targets: [{ name: 'fake', engine: fake.engine }], ...extra } as E2EConfig;
}

function attemptOf(outcome: RunOutcome, title: string) {
  const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === title);
  if (result === undefined) throw new Error(`no reported result titled ${title}`);
  return result.attempts.at(-1)!;
}

/** The PNG at `file` as RGBA, which is how the runner writes every screenshot it stores. */
function readPng(file: string): { width: number; height: number; data: Uint8Array } {
  const { width, height, data, info } = decodeSync(readFileSync(file), { formats: ['png'] });
  if (info.format !== 'png' || info.colorType !== 'rgba' || info.bitDepth !== 8) throw new Error(`${file} is not an 8-bit RGBA PNG`);
  return { width, height, data };
}

const SCREEN_TEST = `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png', { timeout: 1000 });
});
`;

describe('toHaveScreenshot', () => {
  aroundEach(withAcceleratedClock);

  it(
    'writes a missing screenshot and fails, passes against it next run, fails with the stored, actual, and diff images once the screen changes, and rewrites it under updateSnapshots',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake, asked } = screenEngine(() => screen);
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`);
        const first = attemptOf(outcome, 'home');
        expect(first.error?.code).toBe('ASSERTION_FAILED');
        expect(first.error?.message).toContain(`no stored screenshot at tests/home.e2e.ts-snapshots/home${SUFFIX}.png`);
        expect(existsSync(stored)).toBe(true);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((option) => option.comparable === true)).toBe(true);

        const second = await runExisting(project, options);
        expect(attemptOf(second, 'home').error).toBeUndefined();

        screen = screenPng(WHITE, RED);
        const third = await runExisting(project, options);
        assertValidReport(third.report);
        const attempt = attemptOf(third, 'home');
        expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', details: { expected: `tests/home.e2e.ts-snapshots/home${SUFFIX}.png` } });
        expect(attempt.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        const step = attempt.steps.find((candidate) => candidate.api === 'expect.toHaveScreenshot')!;
        const attached = attempt.artifacts.filter((artifact) => step.artifacts.includes(artifact.id));
        expect(attached.map((artifact) => path.posix.basename(artifact.path!))).toEqual(['home-diff.png', 'home-actual.png', 'home-expected.png']);
        // The message names each image where the user finds it, relative to the project.
        for (const [label, artifact] of [['diff', attached[0]], ['actual', attached[1]], ['expected', attached[2]]] as const) {
          expect(attempt.error?.message).toContain(`\n${label}: .e2e/results/${artifact!.path}`);
          expect(existsSync(path.join(project.dir, '.e2e', 'results', artifact!.path!))).toBe(true);
        }

        const updated = await runExisting(project, { ...options, runOptions: { updateSnapshots: true } });
        expect(attemptOf(updated, 'home').error).toBeUndefined();
        const rewritten = readPng(stored);
        const at = (BUTTON.y * WIDTH + BUTTON.x) * 4;
        expect([...rewritten.data.subarray(at, at + 3)]).toEqual([...RED]);
        expect(attemptOf(await runExisting(project, options), 'home').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps screenshots at one image pixel per viewport pixel, cuts a locator to its box, paints masks, and names an unnamed call after the test',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const test = `import { test, expect } from 'e2e';

test('crops and masks', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('full', { mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen.getByRole('button')).toHaveScreenshot();
  await expect(screen.getByRole('button')).toHaveScreenshot();
});
`;
      const { project } = await runProject({ 'tests/crop.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const directory = path.join(project.dir, 'tests', 'crop.e2e.ts-snapshots');
        const full = readPng(path.join(directory, `full${SUFFIX}.png`));
        expect([full.width, full.height]).toEqual([WIDTH, HEIGHT]);
        const clock = (15 * WIDTH + 310) * 4;
        expect([...full.data.subarray(clock, clock + 3)]).toEqual([0, 255, 0]);
        // The first run stops at the first missing screenshot; two more write the button's two.
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        for (const name of [`crops-and-masks-1${SUFFIX}.png`, `crops-and-masks-2${SUFFIX}.png`]) {
          const button = readPng(path.join(directory, name));
          expect([button.width, button.height]).toEqual([BUTTON.width, BUTTON.height]);
          expect([...button.data.subarray(0, 3)]).toEqual([...BLUE]);
        }
        const last = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(last, 'crops and masks').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'tolerates the differences its options allow, and .not passes on a screen that differs',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('tolerant', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: 800, timeout: 0 });
  await expect(screen).toHaveScreenshot('home', { maxDiffPixelRatio: 0.01, timeout: 1000 });
  await expect(screen).not.toHaveScreenshot('home', { timeout: 1000 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/tolerant.e2e.ts': test }, options);
      try {
        screen = screenPng(WHITE, RED);
        const outcome = await runExisting(project, options);
        expect(attemptOf(outcome, 'tolerant').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'starts every call from the config tolerance, and a call that sets a pixel budget uses its own',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('from the config', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 250 });
});

test('stricter pixels', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: 0, timeout: 250 });
});

test('stricter ratio', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixelRatio: 0, timeout: 250 });
});

test('looser pixels', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: ${BUTTON.width * BUTTON.height}, timeout: 250 });
});
`;
      const pixels = BUTTON.width * BUTTON.height;
      type Tolerance = NonNullable<NonNullable<E2EConfig['expect']>['toHaveScreenshot']>;
      const under = (toHaveScreenshot: Tolerance) => ({ appUrl: FAKE_APP_URL, config: fakeConfig(fake, { expect: { toHaveScreenshot } }) });
      /** Which of the four tests pass under a config tolerance. */
      const passes = async (toHaveScreenshot: Tolerance): Promise<boolean[]> => {
        const outcome = await runExisting(project, under(toHaveScreenshot));
        return ['from the config', 'stricter pixels', 'stricter ratio', 'looser pixels'].map((title) => attemptOf(outcome, title).error === undefined);
      };
      const { project } = await runProject({ 'tests/tolerant.e2e.ts': test }, { ...under({}), runOptions: { updateSnapshots: true } });
      try {
        screen = screenPng(WHITE, RED);
        expect(await passes({})).toEqual([false, false, false, true]);
        // A call that sets either budget uses neither of the config's.
        expect(await passes({ maxDiffPixels: pixels })).toEqual([true, false, false, true]);
        expect(await passes({ maxDiffPixelRatio: pixels / (WIDTH * HEIGHT) })).toEqual([true, false, false, true]);
        expect(await passes({ maxDiffPixelRatio: 0 })).toEqual([false, false, false, true]);
        expect(await passes({ maxDiffPixels: pixels, maxDiffPixelRatio: (pixels - 1) / (WIDTH * HEIGHT) })).toEqual([false, false, false, true]);
        // No call sets a threshold, so every one takes the config's, under which no pixel differs.
        expect(await passes({ threshold: 1 })).toEqual([true, true, true, true]);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'fails on a screen that never holds still, with the last two screenshots and their diff attached',
    async () => {
      let frame = 0;
      const { fake } = screenEngine(() => screenPng(WHITE, (frame += 1) % 2 === 0 ? BLUE : RED));
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const attempt = attemptOf(outcome, 'home');
        expect(attempt.error?.code).toBe('ASSERTION_FAILED');
        expect(attempt.error?.message).toContain('never held still');
        const names = attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''));
        expect(names).toEqual(expect.arrayContaining(['home-previous.png', 'home-actual.png', 'home-diff.png']));
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps no screenshot when a secure field on screen went unmasked, and keeps one after a secret fill',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE), { tree: SECURE_TREE });
      const unmasked = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(unmasked.outcome, 'home').error).toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
        expect(existsSync(path.join(unmasked.project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
      } finally {
        unmasked.project.cleanup();
      }

      const { fake: plain } = screenEngine(() => screenPng(WHITE, BLUE));
      const filled = `import { test, expect, secrets } from 'e2e';

test('after a fill', async ({ screen }) => {
  await screen.navigate('/');
  await screen.getByRole('button').fill(secrets.get('token'));
  await expect(screen).toHaveScreenshot('home');
});
`;
      const afterFill = await runProject(
        { 'tests/fill.e2e.ts': filled },
        { appUrl: FAKE_APP_URL, config: fakeConfig(plain, { secrets: { token: 'a-very-secret-token' } }) },
      );
      try {
        expect(attemptOf(afterFill.outcome, 'after a fill').error?.message).toContain(`no stored screenshot at tests/fill.e2e.ts-snapshots/home${SUFFIX}.png`);
        expect(existsSync(path.join(afterFill.project.dir, 'tests', 'fill.e2e.ts-snapshots', `home${SUFFIX}.png`))).toBe(true);
      } finally {
        afterFill.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'fails at once with POLICY_DENIED when the engine withholds a screenshot it could not mask',
    async () => {
      let captures = 0;
      const withheld = createFakeEngine({
        tree: SECURE_TREE,
        pixels: () => {
          captures += 1;
          return { maskedRegionCount: 0 };
        },
      });
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(withheld) });
      try {
        expect(attemptOf(outcome, 'home').error).toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
        expect(captures).toBe(1);
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps waiting for a screenshot the engine did not take on a screen with a secure field',
    async () => {
      let captures = 0;
      const fake = createFakeEngine({
        tree: SECURE_TREE,
        pixels: () => {
          captures += 1;
          return undefined;
        },
      });
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'home').error).toMatchObject({
          code: 'ASSERTION_FAILED',
          message: expect.stringContaining('the engine returned no screenshot'),
        });
        expect(captures).toBeGreaterThan(1);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'reports the mismatch it saw when a later capture comes back without pixels, as a read the deadline cut short does',
    async () => {
      let captures = 0;
      let changed = false;
      const { fake } = screenEngine(() => {
        if (!changed) return screenPng(WHITE, BLUE);
        captures += 1;
        return captures === 1 ? screenPng(WHITE, RED) : undefined;
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        changed = true;
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        expect(attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''))).toContain('home-diff.png');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'writes a missing screenshot and passes under updateSnapshots',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': SCREEN_TEST },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { updateSnapshots: true } },
      );
      try {
        expect(attemptOf(outcome, 'home').error).toBeUndefined();
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`))).toBe(true);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'never passes a retry against the screenshot its first attempt wrote, and in CI writes none into the project, attaching it under the path it belongs at',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const local = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { retries: 1 }) });
      try {
        const result = local.outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === 'home')!;
        expect(result.status).toBe('failed');
        expect(result.attempts.map((attempt) => attempt.error?.message)).toEqual([
          expect.stringContaining('wrote this run\'s there'),
          expect.stringContaining('written earlier in this run'),
        ]);
      } finally {
        local.project.cleanup();
      }

      const ci = await runProject(
        { 'tests/home.e2e.ts': SCREEN_TEST },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { retries: 1 }), runOptions: { env: { ...process.env, CI: '1' } } },
      );
      try {
        const result = ci.outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === 'home')!;
        expect(result.status).toBe('failed');
        expect(result.attempts).toHaveLength(2);
        expect(existsSync(path.join(ci.project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
        const attempt = result.attempts.at(-1)!;
        expect(attempt.error?.message).toContain('CI writes none');
        expect(attempt.error?.message).toContain(`\nactual: .e2e/results/${attempt.artifacts.find((artifact) => artifact.path?.includes('/snapshots/'))!.path}`);
        const kept = attempt.artifacts.find((artifact) => artifact.path?.endsWith(`snapshots/tests/home.e2e.ts-snapshots/home${SUFFIX}.png`));
        expect(kept).toBeDefined();
        expect(readPng(path.join(ci.project.dir, '.e2e', 'results', kept!.path!)).width).toBe(WIDTH);
      } finally {
        ci.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps stored screenshots where snapshotPathTemplate puts them, with no empty segment for a test file at the root of its directory',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const options = {
        appUrl: FAKE_APP_URL,
        config: fakeConfig(fake, { tests: ['tests/**/*.e2e.ts', '*.e2e.ts'], snapshotPathTemplate: '__screenshots__/{testFileDir}/{testFileName}/{arg}-{target}{ext}' }),
      };
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST, 'root.e2e.ts': SCREEN_TEST }, options);
      try {
        const errors = outcome.report.run.results.map((result) => result.attempts.at(-1)!.error?.message ?? '');
        expect(errors.some((message) => message.includes('no stored screenshot at __screenshots__/tests/home.e2e.ts/home-fake.png'))).toBe(true);
        expect(errors.some((message) => message.includes('no stored screenshot at __screenshots__/root.e2e.ts/home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, '__screenshots__', 'tests', 'home.e2e.ts', 'home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, '__screenshots__', 'root.e2e.ts', 'home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);

        const second = await runExisting(project, options);
        expect(second.report.run.results.map((result) => result.attempts.at(-1)!.error)).toEqual([undefined, undefined]);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'cuts the screen to a clip, the masks painted where they fall inside it',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const test = `import { test, expect } from 'e2e';

test('clipped', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('top', { clip: { x: 90, y: 0, width: 300, height: 100 }, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});
`;
      const { project } = await runProject({ 'tests/clip.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const top = readPng(path.join(project.dir, 'tests', 'clip.e2e.ts-snapshots', `top${SUFFIX}.png`));
        expect([top.width, top.height]).toEqual([300, 100]);
        expect(rgbAt(top, BUTTON.x - 90, BUTTON.y)).toEqual([...BLUE]);
        expect(rgbAt(top, 310 - 90, 15)).toEqual([0, 255, 0]);
        expect(rgbAt(top, 0, 0)).toEqual([...WHITE]);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'compares the whole page on an engine that captures it, with masks moved by how far the page is scrolled',
    async () => {
      const { fake, asked } = screenEngine(() => pagePng(HEIGHT * 3, 600), { fullPage: true });
      const test = `import { test, expect } from 'e2e';

test('page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', { fullPage: true, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen).toHaveScreenshot('footer', { fullPage: true, clip: { x: 0, y: ${HEIGHT * 3 - 100}, width: 200, height: 500 } });
});
`;
      const { project } = await runProject({ 'tests/page.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((options) => options.fullPage === true && options.pixels === true)).toBe(true);
        const directory = path.join(project.dir, 'tests', 'page.e2e.ts-snapshots');
        const page = readPng(path.join(directory, `page${SUFFIX}.png`));
        expect([page.width, page.height]).toEqual([WIDTH, HEIGHT * 3]);
        expect(rgbAt(page, 310, 600 + 15)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 310, 15)).toEqual([...WHITE]);
        // The first run stops at the first missing screenshot; the next writes the clip, kept to the part on the page.
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        const footer = readPng(path.join(directory, `footer${SUFFIX}.png`));
        expect([footer.width, footer.height]).toEqual([200, 100]);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'refuses fullPage on an engine that captures the viewport only and a clip on a locator before it reads the screen, and a clip outside the viewport at once',
    async () => {
      const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('no full page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', { fullPage: true });
});

test('locator clip', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { clip: { x: 0, y: 0, width: 10, height: 10 } });
});

test('clip below the viewport', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('below', { clip: { x: 0, y: ${HEIGHT + 10}, width: 10, height: 10 }, timeout: 20000 });
});
`;
      const { outcome, project } = await runProject({ 'tests/refused.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'no full page').error).toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: 'the fake engine captures the viewport only',
        });
        expect(attemptOf(outcome, 'locator clip').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('on a locator compares the match\'s box and takes no clip'),
        });
        // The viewport does not grow while the call waits, so a clip outside it fails at once, not at the timeout.
        const below = attemptOf(outcome, 'clip below the viewport');
        expect(below.error).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`is outside the ${WIDTH}x${HEIGHT} viewport`) });
        expect(below.durationMs).toBeLessThan(10_000);
        expect(asked).toHaveLength(1);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'paints a mask at the right place inside a locator\'s box',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('masked button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { mask: [screen.getByRole('button')], maskColor: '#00ff00' });
});
`;
      const { project } = await runProject({ 'tests/mask.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const button = readPng(path.join(project.dir, 'tests', 'mask.e2e.ts-snapshots', `button${SUFFIX}.png`));
        expect([button.width, button.height]).toEqual([BUTTON.width, BUTTON.height]);
        expect([...button.data.subarray(0, 3)]).toEqual([0, 255, 0]);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'fails on a screen of another size, on a .not that still matches, and with one screenshot before the timeout; honors threshold',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      let delayMs = 0;
      const { fake } = screenEngine(() => screen, { observe: () => new Promise((resolve) => setTimeout(resolve, delayMs)) });
      const test = `import { test, expect } from 'e2e';

test('size', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('small', { timeout: 500 });
});

test('negated', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home', { timeout: 500 });
});

test('threshold', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 500 });
  await expect(screen).toHaveScreenshot('home', { threshold: 0, timeout: 500 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      // The first run writes every screenshot; the small one is then replaced by one of another size.
      const { project } = await runProject({ 'tests/edges.e2e.ts': test }, options);
      try {
        const directory = path.join(project.dir, 'tests', 'edges.e2e.ts-snapshots');
        writeFileSync(path.join(directory, `small${SUFFIX}.png`), encodeSync({ width: 10, height: 10, data: new Uint8Array(10 * 10 * 4).fill(255) }, { format: 'png' }));

        screen = screenPng(WHITE, [0, 0, 250]);
        const outcome = await runExisting(project, options);
        expect(attemptOf(outcome, 'size').error?.message).toContain(`a ${WIDTH}x${HEIGHT} screenshot where tests/edges.e2e.ts-snapshots/small${SUFFIX}.png is 10x10`);
        expect(attemptOf(outcome, 'negated').error?.message).toContain('the screen still matches');
        const threshold = attemptOf(outcome, 'threshold');
        expect(threshold.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        expect(threshold.steps.filter((step) => step.api === 'expect.toHaveScreenshot').map((step) => step.status)).toEqual(['passed', 'failed']);

        // One capture outlasts the whole 1 s budget.
        delayMs = 1_100;
        const late = await runProject({ 'tests/late.e2e.ts': SCREEN_TEST }, options);
        try {
          expect(attemptOf(late.outcome, 'home').error?.message).toContain('took 1 screenshot before the timeout');
        } finally {
          late.project.cleanup();
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'reports the mismatch it saw when the deadline cuts off a later capture, and a capture that hung as a timeout',
    async () => {
      let armed = false;
      let observations = 0;
      let hangsAt = 3;
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen, {
        observe: async () => {
          if (!armed) return;
          observations += 1;
          if (observations !== hangsAt) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          throw engineFailure('OPERATION_TIMEOUT', 'the screenshot outlived its budget');
        },
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        armed = true;
        screen = screenPng(WHITE, RED);
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining(`${BUTTON.width * BUTTON.height} pixels`) });
        expect(attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''))).toContain('home-diff.png');

        // The second capture starts with most of the budget left and never answers: that is a hang, not the deadline.
        observations = 0;
        hangsAt = 2;
        const hung = attemptOf(await runExisting(project, options), 'home');
        expect(hung.error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('timed out') });
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'passes every call without reading the screen under ignoreSnapshots, from the config or the run, and still checks its arguments',
    async () => {
      const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('ignored', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png');
  await expect(screen.getByRole('button')).not.toHaveScreenshot('home.png');
});

test('still checked', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png', { treshold: 0.1 } as never);
});
`;
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': test },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { ignoreSnapshots: true }) },
      );
      try {
        const ignored = attemptOf(outcome, 'ignored');
        expect(ignored.error).toBeUndefined();
        expect(ignored.steps.filter((step) => step.api.endsWith('toHaveScreenshot')).map((step) => [step.label, step.status])).toEqual([
          ['screen vs home.png (ignored)', 'passed'],
          [expect.stringContaining('vs home.png (ignored)'), 'passed'],
        ]);
        expect(attemptOf(outcome, 'still checked').error?.code).toBe('INVALID_ARGUMENT');
        expect(asked).toEqual([]);
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);

        const compared = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(compared, 'ignored').error?.message).toContain('no stored screenshot');
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots');
        const files = readdirSync(stored);
        const reads = asked.length;
        const byFlag = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { ignoreSnapshots: true, updateSnapshots: true } });
        expect(attemptOf(byFlag, 'ignored').error).toBeUndefined();
        expect(asked.length).toBe(reads);
        expect(readdirSync(stored)).toEqual(files);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'passes a .not on the first capture that differs',
    async () => {
      let armed = false;
      let observations = 0;
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen, {
        observe: async () => {
          if (armed) observations += 1;
        },
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        writeFileSync(
          path.join(project.dir, 'tests', 'home.e2e.ts'),
          `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home.png', { timeout: 1000 });
});
`,
        );
        armed = true;
        screen = screenPng(WHITE, RED);
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error).toBeUndefined();
        expect(observations).toBe(1);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'passes no repeat against a screenshot another worker wrote in the same run, and names an unnamed one after a long title within a file name\'s bytes',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const title = 'スクリーンショット'.repeat(10);
      const test = `import { test, expect } from 'e2e';

test('${title}', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot({ timeout: 1000 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/repeat.e2e.ts': test },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { workers: 2 }), runOptions: { repeatEach: 2 } },
      );
      try {
        const results = outcome.report.run.results.filter((result) => result.titlePath.at(-1) === title);
        expect(results).toHaveLength(2);
        expect(results.map((result) => result.status)).toEqual(['failed', 'failed']);
        const [file] = readdirSync(path.join(project.dir, 'tests', 'repeat.e2e.ts-snapshots'));
        expect(file).toMatch(/^[スクリーンショット]+-[0-9a-f]{8}-1-fake-/u);
        expect(Buffer.byteLength(file!)).toBeLessThanOrEqual(150);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it.each([
    ['a name with a path separator', `'../home'`, 'name must be a file name'],
    ['an unknown option', `'home', { animations: 'disabled' }`, '"animations"'],
    ['a fullPage that is not a boolean', `'home', { fullPage: 'yes' }`, 'fullPage must be a boolean'],
    ['an empty clip', `'home', { clip: { x: 0, y: 0, width: 0, height: 10 } }`, 'clip must be { x, y, width, height }'],
    ['a threshold above 1', `'home', { threshold: 2 }`, 'threshold must be a number from 0 to 1'],
    ['a negative timeout', `'home', { timeout: -1 }`, 'timeout must be a finite number of milliseconds, 0 or more'],
    ['a mask that is not a locator', `'home', { mask: ['#clock'] }`, 'mask must be an array of locators'],
    ['a mask color that is not #rrggbb', `'home', { maskColor: 'red' }`, 'maskColor must be a color written #rrggbb'],
    ['a scale that is not css or device', `'home', { scale: 'native' }`, 'scale must be "css" or "device"'],
    ['a name too long for a file name', `'${'あ'.repeat(60)}'`, 'at most 150 bytes'],
  ])('refuses %s before it reads the screen', async (_label, args, message) => {
    const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
    const test = `import { test, expect } from 'e2e';

test('invalid', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot(${args});
});
`;
    const { outcome, project } = await runProject({ 'tests/invalid.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
    try {
      const error = attemptOf(outcome, 'invalid').error;
      expect(error?.code).toBe('INVALID_ARGUMENT');
      expect(error?.message).toContain(message);
      expect(asked).toEqual([]);
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it(
    'refuses a .not with nothing stored to differ from',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('negated', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home');
});
`;
      const { outcome, project } = await runProject({ 'tests/negated.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const error = attemptOf(outcome, 'negated').error;
        expect(error?.code).toBe('ASSERTION_FAILED');
        expect(error?.message).toContain('no stored screenshot');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'opens a locator and a screen screenshot failure with the caller\'s message, when none is stored, in CI too, and on a mismatch',
    async () => {
      let shown = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => shown);
      const test = `import { test, expect } from 'e2e';

test('button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button', { name: 'Submit' }), 'the button kept its style').toHaveScreenshot('button', { timeout: 1000 });
});

test('page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen, 'the page kept its look').toHaveScreenshot('page', { timeout: 1000 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome: ci, project } = await runProject(
        { 'tests/labelled.e2e.ts': test },
        { ...options, runOptions: { env: { ...process.env, CI: '1' } } },
      );
      try {
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          const error = attemptOf(ci, title).error;
          expect(error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\nno stored screenshot at `), title).toBe(true);
          expect(error?.message, title).toContain('CI writes none');
        }
        const outcome = await runExisting(project, options);
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          expect(attemptOf(outcome, title).error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\nno stored screenshot at `), title).toBe(true);
        }
        shown = screenPng(WHITE, RED);
        const changed = await runExisting(project, options);
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          const error = attemptOf(changed, title).error;
          expect(error?.code, title).toBe('ASSERTION_FAILED');
          expect(error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\n`), title).toBe(true);
          expect(error?.message, title).toContain('pixels');
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'opens a negated locator and screen screenshot failure with the caller\'s message',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('labelled', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button', { name: 'Submit' }), 'the button restyled').not.toHaveScreenshot('button');
});

test('labelled screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen, 'the page changed').not.toHaveScreenshot('page');
});
`;
      const { outcome, project } = await runProject({ 'tests/labelled.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const error = attemptOf(outcome, 'labelled').error;
        expect(error?.code).toBe('ASSERTION_FAILED');
        expect(error?.message.startsWith('the button restyled: expect.not.toHaveScreenshot failed\nno stored screenshot')).toBe(true);
        const screenError = attemptOf(outcome, 'labelled screen').error;
        expect(screenError?.code).toBe('ASSERTION_FAILED');
        expect(screenError?.message.startsWith('the page changed: expect.not.toHaveScreenshot failed\nno stored screenshot')).toBe(true);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'preserves unmodified PNG bytes verbatim on baseline write and matches byte-identical captures',
    async () => {
      const raw = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => raw);
      const suite = `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 1000 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': suite },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { updateSnapshots: true } },
      );
      try {
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`);
        expect(attemptOf(outcome, 'home').status).toBe('passed');
        // Unmodified 1:1 PNG bytes are written directly without re-encoding.
        expect(Buffer.compare(readFileSync(stored), raw.data)).toBe(0);
        // Byte-identical capture matches via the byte-equality fast path.
        const second = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(second, 'home').status).toBe('passed');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'captures native device pixels with scale: "device" for screen, locator, clip, fullPage, and masks, and honors config.expect.toHaveScreenshot.scale',
    async () => {
      const raw3x = screenPng(WHITE, BLUE, 3);
      const { fake: fake3x } = screenEngine(() => raw3x);
      const screenAndLocatorTest = `import { test, expect } from 'e2e';

test('device screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('screen-3x', { scale: 'device' });
});

test('device masked screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('screen-masked-3x', { scale: 'device', mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});

test('device button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button-3x', { scale: 'device' });
});

test('device masked button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button-masked-3x', { scale: 'device', mask: [screen.getByRole('button')], maskColor: '#00ff00' });
});
`;
      const { project: p3x } = await runProject(
        { 'tests/device.e2e.ts': screenAndLocatorTest },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake3x), runOptions: { updateSnapshots: true } },
      );
      try {
        const directory = path.join(p3x.dir, 'tests', 'device.e2e.ts-snapshots');
        const storedScreen = path.join(directory, `screen-3x${SUFFIX}.png`);
        // Unmodified native PNG bytes are written verbatim when there is no crop or mask.
        expect(Buffer.compare(readFileSync(storedScreen), raw3x.data)).toBe(0);
        const full = readPng(storedScreen);
        expect([full.width, full.height]).toEqual([WIDTH * 3, HEIGHT * 3]);

        const maskedScreen = readPng(path.join(directory, `screen-masked-3x${SUFFIX}.png`));
        expect([maskedScreen.width, maskedScreen.height]).toEqual([WIDTH * 3, HEIGHT * 3]);
        // Clock rect is { x: 300, y: 10, width: 50, height: 10 } in logical coords -> { x: 900, y: 30, width: 150, height: 30 } at 3x.
        expect(rgbAt(maskedScreen, 900, 30)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedScreen, 1049, 59)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedScreen, 899, 30)).toEqual([...WHITE]);

        const button = readPng(path.join(directory, `button-3x${SUFFIX}.png`));
        expect([button.width, button.height]).toEqual([BUTTON.width * 3, BUTTON.height * 3]);
        expect(rgbAt(button, 0, 0)).toEqual([...BLUE]);
        expect(rgbAt(button, BUTTON.width * 3 - 1, BUTTON.height * 3 - 1)).toEqual([...BLUE]);

        const maskedButton = readPng(path.join(directory, `button-masked-3x${SUFFIX}.png`));
        expect([maskedButton.width, maskedButton.height]).toEqual([BUTTON.width * 3, BUTTON.height * 3]);
        expect(rgbAt(maskedButton, 0, 0)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedButton, BUTTON.width * 3 - 1, BUTTON.height * 3 - 1)).toEqual([0, 255, 0]);
      } finally {
        p3x.cleanup();
      }

      // Clip, masks, outside-viewport error reporting in logical units, and config default + per-call override on a 2x screen.
      const { fake: fake2x } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const clipAndConfigTest = `import { test, expect } from 'e2e';

test('config device default', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('from-config');
});

test('per-call css override', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('override-css', { scale: 'css' });
});

test('device clip with mask', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('clipped-2x', { clip: { x: 90, y: 0, width: 300, height: 100 }, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});

test('device clip outside viewport', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('outside', { clip: { x: 0, y: ${HEIGHT + 10}, width: 10, height: 10 }, timeout: 5000 });
});
`;
      const { outcome: clipOutcome, project: p2x } = await runProject(
        { 'tests/config-scale.e2e.ts': clipAndConfigTest },
        {
          appUrl: FAKE_APP_URL,
          config: fakeConfig(fake2x, { expect: { toHaveScreenshot: { scale: 'device' } } }),
          runOptions: { updateSnapshots: true },
        },
      );
      try {
        const directory = path.join(p2x.dir, 'tests', 'config-scale.e2e.ts-snapshots');
        const fromConfig = readPng(path.join(directory, `from-config${SUFFIX}.png`));
        expect([fromConfig.width, fromConfig.height]).toEqual([WIDTH * 2, HEIGHT * 2]);

        const overrideCss = readPng(path.join(directory, `override-css${SUFFIX}.png`));
        expect([overrideCss.width, overrideCss.height]).toEqual([WIDTH, HEIGHT]);

        const clipped = readPng(path.join(directory, `clipped-2x${SUFFIX}.png`));
        expect([clipped.width, clipped.height]).toEqual([600, 200]);
        expect(rgbAt(clipped, (BUTTON.x - 90) * 2, BUTTON.y * 2)).toEqual([...BLUE]);
        expect(rgbAt(clipped, (310 - 90) * 2, 15 * 2)).toEqual([0, 255, 0]);
        expect(rgbAt(clipped, 0, 0)).toEqual([...WHITE]);

        // Outside-viewport error reports logical viewport size matching the clip coordinate units.
        const outside = attemptOf(clipOutcome, 'device clip outside viewport');
        expect(outside.error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining(`is outside the ${WIDTH}x${HEIGHT} viewport`),
        });
      } finally {
        p2x.cleanup();
      }

      // fullPage with scroll, mask, and clip at 2x device scale.
      const { fake: fakePage2x } = screenEngine(() => pagePng(HEIGHT * 3, 600, 2), { fullPage: true });
      const pageTest = `import { test, expect } from 'e2e';

test('device fullPage', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page-2x', { fullPage: true, scale: 'device', mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen).toHaveScreenshot('footer-2x', { fullPage: true, scale: 'device', clip: { x: 0, y: ${HEIGHT * 3 - 100}, width: 200, height: 500 } });
});
`;
      const { project: pPage } = await runProject(
        { 'tests/page-device.e2e.ts': pageTest },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fakePage2x), runOptions: { updateSnapshots: true } },
      );
      try {
        const directory = path.join(pPage.dir, 'tests', 'page-device.e2e.ts-snapshots');
        const page = readPng(path.join(directory, `page-2x${SUFFIX}.png`));
        expect([page.width, page.height]).toEqual([WIDTH * 2, HEIGHT * 3 * 2]);
        expect(rgbAt(page, 310 * 2, (600 + 15) * 2)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 310 * 2, 15 * 2)).toEqual([...WHITE]);
        const footer = readPng(path.join(directory, `footer-2x${SUFFIX}.png`));
        expect([footer.width, footer.height]).toEqual([400, 200]);
      } finally {
        pPage.cleanup();
      }
    },
    60_000,
  );

  it(
    'rejects identical truncated PNG bytes and unreadable stored paths as INVALID_ARGUMENT',
    async () => {
      const truncated = screenPng(WHITE, BLUE).data.subarray(0, 33);
      const { fake } = screenEngine(() => ({ data: truncated, mediaType: 'image/png', scale: 1 }));
      const suite = `import { test, expect } from 'e2e';

test('corrupt', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('corrupt', { timeout: 1000 });
});
`;
      const { project } = await runProject({ 'tests/corrupt.e2e.ts': suite }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        // Identical truncated bytes on disk and from the engine must fail as INVALID_ARGUMENT, not short-circuit.
        const storedFile = path.join(project.dir, 'tests', 'corrupt.e2e.ts-snapshots', `corrupt${SUFFIX}.png`);
        mkdirSync(path.dirname(storedFile), { recursive: true });
        writeFileSync(storedFile, truncated);
        const corruptRun = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(corruptRun, 'corrupt').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('could not read the stored screenshot'),
        });
        // A directory at the stored path must also map to INVALID_ARGUMENT rather than a raw EISDIR error.
        rmSync(storedFile, { force: true });
        mkdirSync(storedFile, { recursive: true });
        const dirRun = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(dirRun, 'corrupt').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('could not read the stored screenshot'),
        });
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );
});
