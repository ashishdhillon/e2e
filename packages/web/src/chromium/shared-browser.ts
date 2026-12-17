/** The browser a Chromium worker, or a handle with a dedicated process, provisions once and shares. */

import { EngineError, raceAbort } from '@e2e-dev/core/engine';
import type { LaunchedChromium } from './launch.ts';

/**
 * One browser a worker or a dedicated handle provisions and shares: the one
 * connected now, or the provisioning in flight, which concurrent callers
 * share. A browser that disconnected is provisioned again on the next ask.
 */
export class ChromiumConnection {
  private browser: LaunchedChromium | undefined;
  private pending: Promise<LaunchedChromium> | undefined;
  private readonly lifetime = new AbortController();
  private closing: Promise<void> | undefined;

  /** Only disposal cancels the launch. Each caller can stop waiting independently. */
  acquire(open: (signal: AbortSignal) => Promise<LaunchedChromium>, signal: AbortSignal): Promise<LaunchedChromium> {
    return raceAbort(async () => {
      if (this.lifetime.signal.aborted) throw new EngineError('INVALID_STATE', 'the browser connection was disposed', { retryable: false });
      if (this.browser?.isConnected()) return this.browser;
      this.pending ??= open(this.lifetime.signal).then((browser) => {
        this.browser = browser;
        return browser;
      }).finally(() => { this.pending = undefined; });
      const browser = await this.pending;
      if (this.lifetime.signal.aborted) throw new EngineError('INVALID_STATE', 'the browser connection was disposed', { retryable: false });
      return browser;
    }, signal, 'browser acquisition');
  }

  /** All callers observe the same cleanup, including any failure closing a late launch. */
  dispose(): Promise<void> {
    this.lifetime.abort();
    return this.closing ??= this.close();
  }

  private async close(): Promise<void> {
    await this.pending?.catch(() => undefined);
    await this.browser?.close();
    this.browser = undefined;
  }
}
