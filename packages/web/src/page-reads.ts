/** Web screen URL and title reads and `screen.waitForURL` polling on the screen's own tab. */

import {
  pollCondition,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  toTextPattern,
  waitDeadline,
  type EngineCall,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { WebScreen } from './fixtures.ts';
import { patternLabel } from './route-pattern.ts';
import type { PlaywrightSurface } from './surface.ts';
import { invalidState, navigationStaleOr } from './support.ts';
import { NO_PAGE_OPEN } from './tab-target.ts';

type Options = { timeout?: number } | undefined;

/** One read of a URL wait: whether the condition holds (`undefined` when not evaluable yet), and what was seen. */
interface BrowserSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/**
 * Polls one browser condition until it holds, and fails with the last read a
 * little before the call's own timeout. Every read is bounded by what is left
 * of the poll, so a page that stops answering ends it at its own timeout.
 */
async function poll(call: EngineCall, name: string, label: string, read: (call: EngineCall) => Promise<BrowserSample>): Promise<void> {
  const deadline = waitDeadline(call.timeoutMs);
  // pollCondition calls onTimeout only after a read completed, so a sample is always there.
  let last: BrowserSample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: false,
    evaluate: async () => {
      last = await read({ ...call, timeoutMs: Math.max(1, deadline.remaining()) });
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError(
        'ASSERTION_FAILED',
        `${name} failed\nexpected: ${label}\nobserved: ${last?.observed ?? 'nothing'}`,
        cause === undefined ? undefined : { cause },
      ),
  });
}

/** A closed app takes precedence over a closed tab until the app reopens. */
export function readTab(surface: PlaywrightSurface, call: EngineCall, field: 'title' | 'url'): Promise<string> {
  return surface.guard(call, field, (operation) => {
    const session = surface.requireSession();
    if (!session.openTabs().some((tab) => session.isOpen(tab))) throw invalidState(NO_PAGE_OPEN);
    return surface.onTab(operation, async ({ page }) => field === 'title' ? page.title() : page.url());
  }, field === 'title' ? navigationStaleOr : undefined);
}

/** Wait for the URL of the named tab to match, read by `readUrl` (`screens.url` of the handle). */
export function waitForUrlStep(readUrl: (call: EngineCall) => Promise<string>, step: EngineStepFactory, resolveUrl: (url: string) => string): WebScreen['waitForURL'] {
  const name = 'screen.waitForURL';
  return step<[url: string | RegExp, options?: Options], void>(
    { name, label: (pattern) => patternLabel(pattern), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions(name, options, ['timeout']);
      // A string is a URL glob (`url-glob.ts`), printed resolved against the base URL when the wait fails.
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      await poll(call, name, `URL ${label}`, async (read) => {
        const current = await readUrl(read);
        return { matches: matches(current), observed: `URL ${current}` };
      });
    },
  );
}
