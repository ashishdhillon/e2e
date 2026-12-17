/**
 * A provider that serves downloads, against a real Chrome over CDP: the
 * browser saves the file to the provider's directory on its own disk, not
 * Playwright's on the runner's, and `waitForDownload` gets it back through
 * the provider's `read`. A hosted browser needs exactly this, since the
 * runner's directory does not exist on its machine; here the "remote" disk
 * is a local directory the provider reads.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import type { EngineEvent, EngineProvisionResult } from '@e2e-dev/core/engine';
import { web, type BrowserProvider, type BrowserProviderScope } from '../../src/index.ts';
import type { WebResource } from '../../src/provider.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { testPage, appAt, driverOf, call, openHandle, startWorker, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const cleanup = () => ({ signal: AbortSignal.timeout(10_000) });

describe.each<BrowserProviderScope>(['worker', 'attempt'])('downloads through a provider, %s scope', (scope) => {
  let app: FixtureApp;
  let remoteDisk: string | undefined;
  let chrome: RemoteChrome | undefined;
  let prepared: EngineProvisionResult<WebResource> | undefined;
  let worker: AnyWorker | undefined;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(async () => {
    await worker?.dispose(cleanup());
    await prepared?.dispose?.(cleanup());
    worker = undefined;
    prepared = undefined;
    if (chrome !== undefined) await closeRemoteChrome(chrome);
    if (remoteDisk !== undefined) rmSync(remoteDisk, { recursive: true, force: true });
  });

  /** Prepares `provider` as core does for one worker, starts that worker, and opens a context on `url`. */
  async function open(provider: BrowserProvider, url: string): Promise<{ handle: AnySurface; events: EngineEvent[] }> {
    const engine = web({ browser: provider });
    const appUnderTest = appAt(app.url);
    prepared = await engine.provision!({
      runId: 'run-downloads', targetName: 'web', app: appUnderTest, projectRoot: process.cwd(),
      headed: false, demand: 1, signal: new AbortController().signal, onEvent: () => undefined,
    });
    ({ worker } = await startWorker(engine, { app: appUnderTest, ...(prepared.resources?.[0] === undefined ? {} : { resource: prepared.resources[0] }) }));
    const { handle, events } = await openHandle(worker);
    await handle.navigate({ url }, call({ timeoutMs: 15_000 }));
    return { handle, events };
  }

  it.each([1, 2])('saves %i files on the browser disk through one trigger', async (count) => {
    remoteDisk = mkdtempSync(path.join(tmpdir(), 'e2e-browser-disk-'));
    chrome = await launchRemoteChrome();
    const reads: { lease: string; file: string; suggestedFilename: string | undefined }[] = [];
    const provider: BrowserProvider = {
      name: 'toy-remote',
      scope,
      acquire: async () => ({ id: 'lease-1', cdpEndpoint: chrome!.endpoint }),
      release: async () => undefined,
      downloads: {
        dir: path.join(remoteDisk, 'downloads'),
        async read(lease, file, { suggestedFilename }) {
          reads.push({ lease: lease.id, file, suggestedFilename });
          return readFile(file);
        },
      },
    };
    const { handle, events } = await open(provider, `${app.url}/login`);
    const page = await testPage(handle);
    await page.evaluate((downloadCount) => {
      for (let index = 0; index < downloadCount; index += 1) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([`report body ${index}`]));
        link.download = `report-${index}.txt`;
        link.id = `download-${index}`;
        link.textContent = 'Download';
        document.body.append(link);
      }
    }, count);
    const browser = driverOf(handle, [], { action: 15_000, test: 15_000 });

    let triggers = 0;
    const trigger = async (): Promise<void> => {
      triggers += 1;
      for (let index = 0; index < count; index += 1) await page.evaluate((id) => document.getElementById(id)!.click(), `download-${index}`);
    };
    const files = count === 1
      ? [await browser.waitForDownload(trigger)]
      : await browser.waitForDownloads(trigger, { count });
    expect(triggers).toBe(1);
    expect(files).toHaveLength(count);
    for (const [index, file] of files.entries()) {
      expect(file.suggestedFilename).toBe(`report-${index}.txt`);
      expect(path.isAbsolute(file.path)).toBe(true);
      expect(file.path.startsWith(handle.dir)).toBe(true);
      expect(readFileSync(file.path, 'utf8')).toBe(`report body ${index}`);
    }
    // Each event carries the saved file's bytes; the test keeps the file itself.
    const reported = events.filter((event) => event.type === 'download');
    expect(reported.map((event) => event.suggestedFilename)).toEqual(files.map((file) => file.suggestedFilename));
    for (const [index, event] of reported.entries()) {
      expect(await event.data.text()).toBe(`report body ${index}`);
    }
    expect(reads).toHaveLength(count);
    expect(reads.map(read => read.suggestedFilename).toSorted()).toEqual(Array.from({ length: count }, (_, index) => `report-${index}.txt`).toSorted());
    expect(reads.every(read => read.lease === 'lease-1')).toBe(true);
    expect(reads.every(read => path.dirname(read.file) === path.join(remoteDisk!, 'downloads'))).toBe(true);
    expect(readdirSync(path.join(remoteDisk, 'downloads')).toSorted()).toEqual(reads.map(read => path.basename(read.file)).toSorted());
  });

  it.each(['waitForDownload', 'waitForDownloads'] as const)('%s bounds a completed download whose provider read stalls', async (method) => {
    remoteDisk = mkdtempSync(path.join(tmpdir(), 'e2e-browser-stalled-'));
    chrome = await launchRemoteChrome();
    let readSignal: AbortSignal | undefined;
    const provider: BrowserProvider = {
      name: 'stalled-remote', scope,
      acquire: async () => ({ id: 'stalled-lease', cdpEndpoint: chrome!.endpoint }),
      release: async () => undefined,
      downloads: {
        dir: path.join(remoteDisk, 'downloads'),
        async read(_lease, file, { signal: readCancellation }) {
          expect((await readFile(file)).toString()).toBe('stalled provider body');
          readSignal = readCancellation;
          return new Promise<Uint8Array>((_resolve, reject) => {
            if (readCancellation.aborted) reject(new Error('provider read canceled'));
            else readCancellation.addEventListener('abort', () => reject(new Error('provider read canceled')), { once: true });
          });
        },
      },
    };
    const { handle, events } = await open(provider, app.url);
    const page = await testPage(handle);
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['stalled provider body']));
      link.download = 'report.txt';
      link.id = 'download';
      link.textContent = 'Download';
      document.body.append(link);
    });
    const browser = driverOf(handle, [], { action: 15_000, test: 15_000 });
    const trigger = () => page.evaluate(() => document.getElementById('download')!.click());
    const work = method === 'waitForDownload'
      ? browser.waitForDownload(trigger, { timeout: 500 })
      : browser.waitForDownloads(trigger, { count: 1, timeout: 500 });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        work.then(() => ({ code: 'completed', message: '' }), (error: { code: string; message: string }) => error),
        new Promise<{ code: string; message: string }>((resolve) => { watchdog = setTimeout(() => resolve({ code: 'still pending', message: '' }), 1500); }),
      ]);
      expect(readSignal).toBeDefined();
      expect(result).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('did not finish') });
      expect(readSignal?.aborted).toBe(true);
      expect(events.filter((event) => event.type === 'download')).toEqual([]);
    } finally { clearTimeout(watchdog); }
  });
});
