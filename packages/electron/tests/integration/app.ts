/**
 * A real Electron app for each test, started through the public API as a
 * program on `@e2e-dev/core` starts one. Each app gets a folder of its own,
 * removed after the test.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { launch, type EngineOverridesOf, type LaunchOptions } from '@e2e-dev/core';
import { electron, type ElectronAppOptions, type ElectronEngine } from '@e2e-dev/electron/engine';
import { electronBinary } from './electron-binary.ts';

/** What an app's folder holds beside its main script and its `package.json`. */
type AppFolder = {
  /** Files by their path in the folder, with `/` between parts. */
  readonly files?: Readonly<Record<string, string>>;
  /** A shell script the engine starts in place of the Electron binary, as it starts a packaged app's own binary. */
  readonly executable?: string;
};

/** Whether a window whose pixels a test reads is shown: Windows captures nothing of a hidden one, and Linux draws on a virtual display. Hidden on macOS, where a shown one would take the developer's screen. */
export const SHOWN = process.platform !== 'darwin';

/**
 * How long a test keeps a window on screen before the app hides it.
 *
 * FIXME: A window hidden before its first presented frame can hang a capture
 * on Windows and Linux. Waiting for two requestAnimationFrame calls still hung
 * the capture on Windows. Waiting for a non-empty capturePage() kept the
 * window from hiding on Linux. So the tests wait a fixed time.
 */
export const SHOWN_MS = 1000;

/**
 * The options of an action the test expects to be refused. A refusal waits
 * out its timeout, retrying, and fails with the last reason it saw. On a busy
 * machine a shorter one can run out before the window is read at all.
 *
 * FIXME: The readiness poll and the action's own timer end at the same
 * deadline. On a slow machine the timer can win, and the refusal fails with
 * a bare "timed out" and no reason. A longer timeout moves both deadlines,
 * so it does not help (ENG-1906).
 */
export const REFUSAL_WAIT = { timeout: 3_000 };

/** One part of a message the AI SDK hands a model: text, or a tool's result. */
type PromptPart = { readonly type: string; readonly text?: string; readonly toolCallId?: string; readonly output?: unknown };

/** What the AI SDK hands a model: the messages of the request, each part of a message as `Part`. */
type ModelCall<Part extends { readonly type: string }> = {
  readonly prompt: readonly { readonly role: string; readonly content: string | readonly Part[] }[];
};

const directories: string[] = [];

afterEach(() => {
  // On Windows the files of an app that just quit stay locked for a moment, so the removal retries.
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * Writes an app whose main process runs `main`, with `app` and
 * `BrowserWindow` in scope, and launches it. The app is not open yet:
 * `context.app.open()` starts it. `options` go to `launch()` as they are,
 * and `folder` adds files to the app's folder.
 */
export async function launchApp(
  main: string,
  options: Omit<LaunchOptions<EngineOverridesOf<ElectronEngine>>, 'cwd'> & { readonly app?: ElectronAppOptions } = {},
  folder: AppFolder = {},
) {
  const directory = tempFolder();

  writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow } = require('electron');\n${main}\n`);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'electron-test', main: 'main.js' }));

  for (const [name, content] of Object.entries(folder.files ?? {})) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), content);
  }

  if (folder.executable !== undefined) {
    writeFileSync(path.join(directory, 'executable'), folder.executable, { mode: 0o755 });
  }

  const executablePath = folder.executable === undefined ? electronBinary() : path.join(directory, 'executable');
  const { app = { appPath: '.' }, ...launchOptions } = options;

  return await launch(electron({ executablePath, app }), { timeout: 20_000, ...launchOptions, cwd: directory });
}

/** A new empty folder of the test's own, removed after the test as an app's folder is. */
export function tempFolder(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-'));
  directories.push(directory);

  return directory;
}

/** The main process of an app with one window that shows `html`, hidden unless `shown`. */
export function oneWindow(html: string, { shown = false }: { readonly shown?: boolean } = {}): string {
  return `app.whenReady().then(() => new BrowserWindow({ show: ${shown} }).loadURL(${JSON.stringify(dataUrl(html))}));`;
}

/**
 * The binary of a packaged app built with the EnableNodeCliInspectArguments
 * fuse off, as a shell script for `launchApp`'s `executable`: it drops the
 * inspector switch the engine puts first. With `ownFolder`, it starts the
 * app in its own folder, with no app path on the command line.
 */
export function noInspectorBinary({ ownFolder = false }: { readonly ownFolder?: boolean } = {}): string {
  return `#!/bin/sh\nshift\nexec "${electronBinary()}" ${ownFolder ? '"$(dirname "$0")" ' : ''}"$@"\n`;
}

/** A model answer that calls the tool `toolName` with `input`. */
export function toolCall(toolCallId: string, toolName: string, input: unknown) {
  return {
    content: [{ type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 }, totalTokens: 2 },
    warnings: [],
  };
}

/** An AI SDK model for `agents`, which answers each request as `answer` scripts it. */
export function scriptedModel<Part extends { readonly type: string } = PromptPart>(answer: (call: ModelCall<Part>) => ReturnType<typeof toolCall>) {
  return {
    specificationVersion: 'v4',
    provider: 'scripted',
    modelId: 'scripted',
    async doGenerate(call: ModelCall<Part>) {
      return answer(call);
    },
  };
}

/** A URL that shows `html`, for `loadURL` in an app's main process. */
export function dataUrl(html: string): string {
  return `data:text/html,${encodeURIComponent(html)}`;
}
