import { AsyncLocalStorage } from 'node:async_hooks';
import { openAsBlob } from 'node:fs';
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  EngineError, raceAbort, rejectUnknownOptions, TestError, timeoutOption, waitDeadline, withTimeout,
  type EngineCall, type EngineEvent,
} from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import type { DownloadedFile } from '../browser.ts';
import { callTimedOut } from '../operation-budget.ts';
import type { LeaseDownloads } from '../provider.ts';
import { message, sanitizeFilename } from '../support.ts';
import type { Connection } from './cdp/connection.ts';

interface Settings {
  readonly dir: string;
  readonly downloads?: LeaseDownloads | undefined;
  readonly unserved?: string | undefined;
  readonly emit: (event: EngineEvent) => void;
  readonly ownsFrame: (frameId: string) => boolean;
}

const activeDownloadSignal = new AsyncLocalStorage<AbortSignal>();

/** The abort signal of the enclosing `waitForDownload` trigger, if any. */
export function downloadCancelSignal(): AbortSignal | undefined {
  return activeDownloadSignal.getStore();
}

type SavedFile = File & DownloadedFile;
type Download = Protocol.Browser.DownloadWillBeginEvent;

/** What a download wait tells its caller about how it ended. */
export interface DownloadWait {
  /** The wait's own timeout, naming the downloads it saw. */
  timedOut?: () => Error;
  /** What the trigger threw, which is the test's and always wins. */
  triggerFailure?: { readonly cause: unknown };
}

/** Collects downloads for one context. Browser events are shared by every context on the connection. */
export class CdpDownloadManager {
  private readonly claimed = new Set<string>();
  private configured: Promise<string> | undefined;

  constructor(
    private readonly connection: Connection,
    private readonly browserContextId: string | undefined,
    private readonly settings: Settings,
  ) {}

  /** Leaves out the id for the default browser context. */
  private get context(): { browserContextId?: string } {
    return this.browserContextId === undefined ? {} : { browserContextId: this.browserContextId };
  }

  /** Enables progress events before a trigger can start a download. */
  async configure(): Promise<string> {
    return this.configured ??= this.enable().catch((cause: unknown) => {
      this.configured = undefined;
      throw cause;
    });
  }

  /** A provider's directory is on the browser's machine. */
  private async enable(): Promise<string> {
    const downloadPath = this.settings.downloads?.dir ?? await mkdtemp(path.join(this.settings.dir, 'browser-downloads-'));
    await this.connection.root.send('Browser.setDownloadBehavior', {
      ...this.context, behavior: 'allowAndName', downloadPath, eventsEnabled: true,
    });
    return downloadPath;
  }

  /**
   * Saves in start order and reports only when the entire batch is available.
   * `wait` learns how the wait reads as a timeout, for a caller whose own
   * budget runs out around it.
   */
  async collectDownloads(
    trigger: () => Promise<void>,
    count: number,
    api: 'context.waitForDownload' | 'context.waitForDownloads',
    call: EngineCall,
    options?: { timeout?: number; count?: number },
    wait: DownloadWait = {},
  ): Promise<SavedFile[]> {
    rejectUnknownOptions(api, options, api === 'context.waitForDownload' ? ['timeout'] : ['timeout', 'count']);
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new TestError('INVALID_ARGUMENT', 'waitForDownloads: count must be a positive safe integer');
    }
    const timeoutMs = timeoutOption(options);
    const deadline = waitDeadline(timeoutMs ? Math.min(call.timeoutMs, timeoutMs) : call.timeoutMs);
    const waitMs = Math.round(deadline.remaining());
    const scope = new AbortController();
    const signal = AbortSignal.any([call.signal, scope.signal]);
    const { root } = this.connection;
    const started = new Map<string, Download>();
    const popups = new Set<string>();
    const pending = new Set<string>();
    const off: (() => void)[] = [];
    let triggerMs: number | undefined;
    let triggerFailure: { cause: unknown } | undefined;
    let triggerSettled: Promise<void> | undefined;
    const timeout = () => new TestError('ACTION_FAILED', triggerMs === undefined
      ? `${api} exceeded its timeout of ${waitMs}ms`
      : started.size < count
        ? `${count === 1 ? 'no download' : `${started.size} of ${count} downloads`} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`
        : `${count === 1 ? 'the download' : `${count} downloads`} did not finish within ${waitMs}ms`);
    wait.timedOut = timeout;
    const check = () => {
      if (signal.aborted || deadline.expired()) throw timeout();
    };
    const collect = async (): Promise<SavedFile[]> => {
      const source = await this.configure();
      check();
      const completed = new Promise<void>((resolve, reject) => {
        off.push(
          this.connection.onClose(() => reject(new EngineError('ENGINE_FAILURE', 'download failed: connection closed', { retryable: false }))),
          // A popup that immediately downloads can close before it joins the context's pages.
          root.on('Target.attachedToTarget', ({ targetInfo }) => {
            const { type, targetId, openerId, browserContextId } = targetInfo;
            if (type !== 'page' || !openerId || !this.settings.ownsFrame(openerId)) return;
            if (this.browserContextId === undefined || browserContextId === this.browserContextId) popups.add(targetId);
          }),
          root.on('Browser.downloadWillBegin', (download) => {
            if (started.size === count || !(popups.has(download.frameId) || this.settings.ownsFrame(download.frameId))) return;
            if (!/^[a-zA-Z0-9_-]+$/.test(download.guid)) {
              reject(new EngineError('ENGINE_FAILURE', 'download failed: invalid download id', { retryable: false }));
              return;
            }
            if (this.claimed.has(download.guid)) return;
            this.claimed.add(download.guid);
            started.set(download.guid, download);
            pending.add(download.guid);
          }),
          root.on('Browser.downloadProgress', ({ guid, state }) => {
            if (state === 'inProgress' || !pending.delete(guid)) return;
            if (state === 'canceled') {
              const hint = this.settings.unserved;
              reject(new EngineError('ENGINE_FAILURE', `download failed: canceled${hint === undefined ? '' : `; ${hint}`}`, { retryable: false }));
            } else if (started.size === count && !pending.size) resolve();
          }),
        );
      });
      // A canceled download can precede the trigger's own failure, which takes precedence.
      void completed.catch(() => undefined);
      const start = Date.now();
      const runTrigger = Promise.resolve().then(() => activeDownloadSignal.run(scope.signal, trigger));
      triggerSettled = runTrigger.then(() => undefined, () => undefined);
      try {
        await runTrigger;
      } catch (cause) {
        if (!scope.signal.aborted) {
          triggerFailure = { cause };
          wait.triggerFailure = triggerFailure;
        }
        throw cause;
      }
      triggerMs = Date.now() - start;
      await raceAbort(completed, signal, 'download');
      const dir = await mkdtemp(path.join(this.settings.dir, 'download-'));
      const reports = await mkdtemp(path.join(this.settings.dir, 'download-report-'));
      const files: SavedFile[] = [];
      for (const { guid, suggestedFilename } of started.values()) {
        check();
        const name = `${files.length + 1}-${sanitizeFilename(suggestedFilename)}`;
        const saved = path.join(dir, name);
        const remote = this.settings.downloads;
        if (remote === undefined) {
          try {
            await copyFile(path.join(source, guid), saved);
          } catch (cause) {
            const hint = this.settings.unserved;
            throw new EngineError('ENGINE_FAILURE', `download failed: ${message(cause)}${hint === undefined ? '' : `; ${hint}`}`, { retryable: false, cause });
          }
        } else {
          const bytes = await remote.read(path.posix.join(remote.dir, guid), signal, suggestedFilename);
          check();
          await writeFile(saved, bytes);
        }
        // The test can move its copy as soon as the wait returns.
        const report = path.join(reports, name);
        await copyFile(saved, report);
        files.push(Object.assign(new File([await openAsBlob(report)], suggestedFilename), { path: saved, suggestedFilename }));
      }
      check();
      for (const file of files) this.settings.emit({ type: 'download', data: file, suggestedFilename: file.suggestedFilename });
      return files;
    };
    try {
      return await withTimeout(raceAbort(collect, signal, 'download'), deadline.remaining(), timeout);
    } catch (cause) {
      if (triggerFailure !== undefined && Object.is(cause, triggerFailure.cause)) throw cause;
      throw callTimedOut(call) ? timeout() : cause;
    } finally {
      scope.abort();
      for (const remove of off) remove();
      for (const guid of started.keys()) this.claimed.delete(guid);
      for (const guid of pending) void root.send('Browser.cancelDownload', { ...this.context, guid }).catch(() => undefined);
      if (triggerMs === undefined && triggerFailure === undefined && triggerSettled !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          triggerSettled,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 100); }),
        ]);
        clearTimeout(timer);
      }
    }
  }
}
