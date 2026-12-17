/**
 * Recording a video of the app's windows with `screen.startRecording()` and
 * `screen.stopRecording()`: what the video shows, and how a recording ends
 * when the encoder, the page, or the main process stops answering.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, inject, it, vi } from 'vitest';
import type { RecordedVideo } from '@e2e-dev/core';
import { expect } from 'e2e';
import { dataUrl, launchApp, SHOWN, SHOWN_MS, tempFolder } from './app.ts';

/** The ffmpeg that decodes a video's frames for a check: the one the engine records with, which the global setup resolved. */
const FFMPEG = inject('ffmpeg');

const page = (title: string, colour: string) => JSON.stringify(dataUrl(`<title>${title}</title><body style="margin:0;background:${colour}">`));

const TWO_WINDOWS = `app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('Two', 'rgb(0,0,255)')});
});`;

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Lets a recording run for `ms`, the length of the video it makes. */
async function record(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** The file of the one video a recording made. */
function fileOf(videos: readonly RecordedVideo[]): string {
  expect(videos).toHaveLength(1);

  const [video] = videos;

  if (video === undefined || !('path' in video)) {
    throw new Error('the recording made no video file');
  }

  return video.path;
}

/**
 * A shell script the engine runs in place of ffmpeg: it writes the output
 * path it was given, the last argument, to `pathFile`, creates that file, as
 * ffmpeg does once it starts encoding, and then runs `body`. The engine
 * writes the video into a folder of its own, so `pathFile` is how a test
 * finds the file a failed recording must remove.
 */
function encoder(body: string): { readonly script: string; readonly pathFile: string } {
  const folder = tempFolder();
  const pathFile = path.join(folder, 'output');
  const script = path.join(folder, 'ffmpeg.sh');
  writeFileSync(script, `#!/bin/sh\nfor output; do :; done\nprintf '%s' "$output" > ${JSON.stringify(pathFile)}\n: > "$output"\n${body}\n`, { mode: 0o755 });

  return { script, pathFile };
}

/** The output path `encoder` wrote to `pathFile`, which a recording that failed has removed. */
function recordedOutput(pathFile: string): string {
  expect(existsSync(pathFile)).toBe(true);
  const output = readFileSync(pathFile, 'utf8');
  expect(output).toMatch(/\.webm$/);

  return output;
}

/** Each frame of a video as one averaged colour. */
function frameColours(file: string): (readonly [number, number, number])[] {
  const { stdout, stderr, status } = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });

  expect(status, `${FFMPEG} could not decode ${file}: ${String(stderr)}`).toBe(0);

  const frames: (readonly [number, number, number])[] = [];

  for (let at = 0; at + 2 < stdout.length; at += 3) {
    const [red = 0, green = 0, blue = 0] = stdout.subarray(at, at + 3);
    frames.push([red, green, blue]);
  }

  return frames;
}

describe('video', () => {
  it('records the active window, and the next one made active, into one video', async () => {
    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();
    const two = await context.waitForScreen({ title: 'Two' });

    await context.screen.startRecording();
    await record(400);
    await two.activate();
    await record(400);
    const file = fileOf(await context.screen.stopRecording());
    const frames = frameColours(file);

    expect(frames.length).toBeGreaterThan(20);

    const [first] = frames;
    const last = frames.at(-1);

    expect(first?.[0]).toBeGreaterThan(180);
    expect(first?.[2]).toBeLessThan(80);
    expect(last?.[0]).toBeLessThan(80);
    expect(last?.[2]).toBeGreaterThan(180);
  });

  // Without SHOWN, the window is hidden from the start: hide() changes nothing.
  it(SHOWN ? 'records a window the app showed and then hid' : 'records a window the app never showed', async () => {
    const blinking = '<body style="margin:0;background:rgb(255,0,0)"><script>let blue = false; setInterval(() => { blue = !blue; document.body.style.background = blue ? "rgb(0,0,255)" : "rgb(255,0,0)"; }, 100)</script>';
    await using context = await launchApp(`app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 });
  await window.loadURL(${JSON.stringify(dataUrl(blinking))});
  setTimeout(() => window.hide(), ${SHOWN_MS});
});`);
    await context.app.open();

    await expect.poll(() => context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible())), { timeout: 10_000 }).toEqual([false]);

    await context.screen.startRecording();
    await record(1500);
    const frames = frameColours(fileOf(await context.screen.stopRecording()));

    // The page turns blue and back while it is hidden: a recording of a window that stopped drawing would hold one colour.
    expect(frames.some(([red, , blue]) => red > 180 && blue < 80)).toBe(true);
    expect(frames.some(([red, , blue]) => red < 80 && blue > 180)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('fails a recording, and keeps no file, when the encoder fails before writing video', async () => {
    // An encoder that opens its output and then fails.
    const failing = encoder('cat > /dev/null\nexit 23');
    vi.stubEnv('E2E_FFMPEG_PATH', failing.script);

    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();

    await context.screen.startRecording();
    await record(300);

    await expect(context.screen.stopRecording()).rejects.toThrow(/exited with 23/);
    expect(existsSync(recordedOutput(failing.pathFile))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('fails a recording within seconds when the encoder stops reading its frames', async () => {
    // Noise, redrawn every frame: each JPEG is large, so the encoder's input pipe fills in a moment.
    const noise = '<body style="margin:0"><canvas width="600" height="400"></canvas><script>const c = document.querySelector("canvas").getContext("2d"); const image = c.createImageData(600, 400); setInterval(() => { for (let i = 0; i < image.data.length; i += 1) image.data[i] = Math.random() * 256; c.putImageData(image, 0, 0); }, 30)</script>';
    // An encoder that opens its output and never reads a frame: its input pipe fills, and a write waits on it for good.
    const stuck = encoder('exec sleep 60');
    vi.stubEnv('E2E_FFMPEG_PATH', stuck.script);

    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 600, height: 400 }).loadURL(${JSON.stringify(dataUrl(noise))}));`);
    await context.app.open();

    await context.screen.startRecording();
    await record(2000);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/could not be finalized: ffmpeg was killed/);
    expect(Date.now() - started).toBeLessThan(14_000);
    expect(existsSync(recordedOutput(stuck.pathFile))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('fails a recording, and keeps no file, when only a window outside the app was shown', async () => {
    const outside = path.join(tempFolder(), 'outside.html');
    writeFileSync(outside, '<title>Outside</title><body style="margin:0;background:rgb(0,0,255)">');
    // An encoder that opens its output and reads frames until it is killed: the window outside the app sends it none.
    const idle = encoder('exec cat > /dev/null');
    vi.stubEnv('E2E_FFMPEG_PATH', idle.script);

    await using context = await launchApp(`app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadFile(${JSON.stringify(outside)});
});`);
    await context.app.open();

    await expect.poll(async () => (await context.screens()).length).toBe(2);
    const [, outsideScreen] = await context.screens();

    if (outsideScreen === undefined) {
      throw new Error('the window outside the app is not listed');
    }

    await outsideScreen.activate();
    await context.screen.startRecording();
    // The recording must end after the encoder opened its output, or there is no file for it to remove.
    await expect.poll(() => existsSync(idle.pathFile) && existsSync(readFileSync(idle.pathFile, 'utf8'))).toBe(true);

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);
    expect(existsSync(recordedOutput(idle.pathFile))).toBe(false);
  });

  it('ends a recording with no video when the window\'s page never yields', async () => {
    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();

    // The page says it is busy from inside the loop's own script, so the recording starts only once the page has stopped answering.
    void context.screen.evaluate(() => {
      console.log('busy');

      while (true) {
        // A page that never yields.
      }
    }).catch(() => undefined);
    await expect.poll(async () => (await context.app.logs.snapshot()).map((entry) => entry.text)).toContain('busy');

    await context.screen.startRecording();
    await record(300);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops a recording within seconds, and keeps its video, while the main process is busy', async () => {
    const marker = path.join(tempFolder(), 'busy');
    // The main process runs the browser's DevTools handlers: while it is busy, no window answers the end of its screencast.
    await using context = await launchApp(`${TWO_WINDOWS}
app.on('block', (marker) => {
  require('node:fs').writeFileSync(marker, '');
  const end = Date.now() + 15_000;
  while (Date.now() < end);
});`);
    await context.app.open();

    await context.screen.startRecording();
    await record(500);
    void context.app.evaluate(({ app }, file) => {
      app.emit('block', file);
    }, marker).catch(() => undefined);
    await expect.poll(() => existsSync(marker)).toBe(true);
    const started = Date.now();

    expect(fileOf(await context.screen.stopRecording())).toMatch(/\.webm$/);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('records nothing from a window that shows a file outside the app', async () => {
    const outside = path.join(tempFolder(), 'outside.html');
    writeFileSync(outside, '<title>Outside</title><body style="margin:0;background:rgb(0,0,255)">');
    await using context = await launchApp(`app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadFile(${JSON.stringify(outside)});
});`);
    await context.app.open();

    await expect.poll(async () => (await context.screens()).length).toBe(2);
    const [, outsideScreen] = await context.screens();

    if (outsideScreen === undefined) {
      throw new Error('the window outside the app is not listed');
    }

    await outsideScreen.activate();
    await context.screen.startRecording();
    await record(300);

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);

    await context.screen.activate();
    await context.screen.startRecording();
    await record(300);
    await outsideScreen.activate();
    await record(300);
    const frames = frameColours(fileOf(await context.screen.stopRecording()));

    expect(frames.length).toBeGreaterThan(0);

    for (const [red, , blue] of frames) {
      expect(red).toBeGreaterThan(180);
      expect(blue).toBeLessThan(80);
    }
  });
});
