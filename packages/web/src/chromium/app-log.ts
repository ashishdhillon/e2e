import type { EngineEvent } from '@e2e-dev/core/engine';
import type { Session } from './cdp/connection.ts';
import { consoleText, exceptionEvent, levelOf, locationOf } from './console-text.ts';
import type { CdpPage } from './page.ts';

interface Screen {
  readonly id: string;
  readonly first: boolean;
}

type Kind = 'pageError' | 'errorOrWarning' | 'infoOrDebug';
type Deliver = (screen: Screen | undefined) => void;
interface Held {
  readonly kind: Kind;
  readonly chars: number;
  readonly deliver: Deliver;
}

/** Keeps console output and uncaught errors with their tab across attachments. */
export class CdpPageLogTracker {
  private readonly screens = new Map<string, Screen>();
  private readonly held = new Map<string, Held[]>();
  private readonly foreign = new Set<string>();
  private readonly earlier = new Set<string>();
  private readonly lastReported = new Map<string, number>();

  /** Runtime replays buffered messages with their original timestamps on a new connection. */
  liveEvents(targetId: string, session: Session): (timestamp: number) => boolean {
    const through = this.lastReported.get(targetId) ?? 0;
    let latest = through;
    session.onDetach(() => {
      this.lastReported.set(targetId, Math.max(latest, this.lastReported.get(targetId) ?? 0));
    });
    return (timestamp) => {
      latest = Math.max(latest, timestamp);
      return timestamp > through;
    };
  }

  /** Buffers a new target until the attempt identifies it. */
  hold(targetId: string): void {
    if (!this.held.has(targetId) && !this.screens.has(targetId) && !this.foreign.has(targetId)) this.held.set(targetId, []);
  }

  /** Associates earlier and later events with this screen. */
  assign(targetId: string, screen: Screen): void {
    this.screens.set(targetId, screen);
    this.release(targetId);
  }

  /** Delivers a held tab's entries in their original order, including on close. */
  release(targetId: string): void {
    const entries = this.held.get(targetId);
    this.held.delete(targetId);
    if (entries === undefined || this.isLeftOut(targetId)) return;
    for (const entry of entries) entry.deliver(this.screens.get(targetId));
  }

  /** Discards a tab another client owns, including output replayed on reconnect. */
  markForeign(targetId: string): void {
    this.foreign.add(targetId);
    this.held.delete(targetId);
  }

  /** Ignores the browser's previous document until the attempt takes the tab. */
  markEarlier(targetId: string): void {
    this.earlier.add(targetId);
    this.held.delete(targetId);
  }

  /** Starts collecting the attempt's output while it acquires its first screen. */
  claimEarlier(targetId: string): void {
    this.earlier.delete(targetId);
    this.hold(targetId);
  }

  /** Whether the target still belongs to another client or a previous document. */
  isLeftOut(targetId: string): boolean {
    return this.foreign.has(targetId) || this.earlier.has(targetId);
  }

  /** Limits each kind separately so console chatter cannot evict an error. */
  withScreen(targetId: string, kind: Kind, chars: number, deliver: Deliver): void {
    if (this.isLeftOut(targetId)) return;
    const entries = this.held.get(targetId);
    if (entries === undefined) return deliver(this.screens.get(targetId));
    entries.push({ kind, chars, deliver });
    const same = entries.filter((entry) => entry.kind === kind);
    let count = same.length;
    let total = same.reduce((sum, entry) => sum + entry.chars, 0);
    for (const oldest of same) {
      if (count === 1 || (count <= 500 && total <= 1_048_576)) break;
      entries.splice(entries.indexOf(oldest), 1);
      count--;
      total -= oldest.chars;
    }
  }
}

interface Navigation {
  readonly ownNavigation: (targetId: string) => boolean;
  readonly testPage: () => string | undefined;
  /** Available once attachment has read the frame tree, including frames already loaded on reconnect. */
  readonly page?: () => CdpPage | undefined;
  /** The initial popup URL, empty while its first document is pending. */
  readonly popupUrl?: string;
}

/** Install before enabling Runtime, Network and Page. Frames use the owning page's target id. */
export function installCdpAppLog(
  session: Session,
  targetId: string,
  emit: (event: EngineEvent) => void,
  tracker: CdpPageLogTracker,
  navigation: Navigation,
): () => void {
  const requests = new Map<string, { method: string; url: string }>();
  const frames = new Map<string, string>();
  const live = tracker.liveEvents(targetId, session);
  const report = (event: EngineEvent): void => {
    if (tracker.isLeftOut(targetId)) return;
    try {
      emit(event);
    } catch {
      // A log sink must never fail a page event.
    }
  };
  const reportFrom = (event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): void => {
    const kind = event.type === 'pageError' ? 'pageError' : event.level === 'error' || event.level === 'warning' ? 'errorOrWarning' : 'infoOrDebug';
    const chars = event.type === 'pageError'
      ? (event.text?.length ?? 0) + (event.error === undefined ? 0 : event.error.name.length + event.error.message.length + event.error.stack.length)
      : event.text.length + (event.location?.url.length ?? 0);
    tracker.withScreen(targetId, kind, chars, (screen) => report(
      screen === undefined ? event : { ...event, screenId: screen.id, ...(screen.first ? { firstScreen: true } : {}) },
    ));
  };
  const went = (line: string): void => report({ type: 'navigation', line });
  const noPlace = (url: string) => url === 'about:blank' || url === 'about:srcdoc';
  const opened = (url: string) => went(`the app opened a new tab${noPlace(url) ? '' : ` at ${url}`}`);
  let popup = navigation.popupUrl;
  if (popup) opened(popup);
  const navigated = (frameId: string, url: string): void => {
    if (url === '') return;
    const page = navigation.page?.();
    const main = frameId === (page?.mainFrame ?? targetId);
    if (main && popup !== undefined) {
      const initial = popup;
      popup = undefined;
      if (initial === '') return opened(url);
      if (initial === url) return;
    }
    if (noPlace(url) || url.startsWith('data:')) return;
    if (!main) {
      const name = page?.frame(frameId)?.name ?? frames.get(frameId);
      went(`frame${name ? ` "${name}"` : ''} loaded ${url}`);
    } else if (!navigation.ownNavigation(targetId)) {
      went(`${navigation.testPage() === targetId ? '' : 'a background tab '}navigated to ${url}`);
    }
  };
  const off = [
    session.on('Runtime.consoleAPICalled', ({ args, type, stackTrace, timestamp }) => {
      if (!live(timestamp)) return;
      const text = consoleText(args);
      if (!text.trim()) return;
      const location = locationOf(stackTrace);
      reportFrom({ type: 'console', text, level: levelOf(type), ...(location === undefined ? {} : { location }) });
    }),
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.args !== undefined) {
        for (const arg of entry.args) {
          if (arg.objectId !== undefined) void session.send('Runtime.releaseObject', { objectId: arg.objectId }).catch(() => undefined);
        }
      }
      if (entry.source === 'worker' || (entry.source === 'network' && entry.text.startsWith('Failed to load resource:')) || !live(entry.timestamp)) return;
      const { text, url, lineNumber } = entry;
      if (!text.trim()) return;
      reportFrom({
        type: 'console',
        text,
        level: entry.level === 'verbose' ? 'debug' : entry.level,
        ...(url ? { location: { url, ...(lineNumber !== undefined && lineNumber >= 0 ? { line: lineNumber + 1 } : {}) } } : {}),
      });
    }),
    session.on('Runtime.exceptionThrown', ({ exceptionDetails, timestamp }) => {
      if (!live(timestamp)) return;
      const { stackTrace, ...details } = exceptionDetails;
      // Without an exception object, anonymous evaluate frames describe the wrapper, not the thrown value.
      const anonymous = !details.exception && stackTrace?.callFrames.every((frame) => !frame.url);
      reportFrom(exceptionEvent(anonymous ? details : exceptionDetails));
    }),
    session.on('Network.requestWillBeSent', ({ requestId, request }) => {
      requests.set(requestId, { method: request.method, url: request.url });
    }),
    session.on('Network.responseReceived', ({ requestId, response: { status, statusText, url } }) => {
      const request = requests.get(requestId);
      if (request === undefined || status < 400 || (status === 404 && URL.parse(url)?.pathname === '/favicon.ico')) return;
      report({ type: 'network', method: request.method, url, status, ...(statusText === '' ? {} : { statusText }) });
    }),
    session.on('Network.loadingFailed', ({ requestId, errorText }) => {
      const request = requests.get(requestId);
      requests.delete(requestId);
      if (request === undefined || errorText === 'net::ERR_ABORTED' || errorText.includes('cancelled')) return;
      report({ type: 'network', ...request, error: errorText || 'failed' });
    }),
    session.on('Network.loadingFinished', ({ requestId }) => requests.delete(requestId)),
    session.on('Page.frameNavigated', ({ frame }) => {
      frames.set(frame.id, frame.name ?? '');
      navigated(frame.id, frame.url + (frame.urlFragment ?? ''));
    }),
    session.on('Page.navigatedWithinDocument', ({ frameId, url }) => navigated(frameId, url)),
    session.on('Page.frameDetached', ({ frameId }) => frames.delete(frameId)),
  ];
  return () => { for (const remove of off) remove(); };
}
