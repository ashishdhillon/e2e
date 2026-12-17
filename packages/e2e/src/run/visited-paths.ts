/**
 * The pages and endpoints of the app one attempt depended on, for the
 * result cache (`resultCache`): a reused pass is only as good as the list
 * of pathnames its dependencies were read from, so anything the attempt did
 * that this list cannot account for makes the list unknown, and the pass
 * is not reused.
 */

import type { AppRequest, RequestRoute, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { isLoopbackHost, type NormalizedBaseUrl } from '@e2e-dev/core/lib/internal/urls';

/** A tab before its first navigation, or a document the page made itself: no request reaches the app. */
const LOCAL_PROTOCOLS: ReadonlySet<string> = new Set(['about:', 'data:', 'blob:']);

/**
 * Collects the pathnames on the app's origin that one attempt's session
 * requested, each hop of a redirect and the URL it came from included,
 * every one a frame showed, a client navigation included, and the app path
 * an asset request names in its `url` query key, as an image optimizer's
 * does. The framework's analysis says which files serve each, none for its
 * own build output. Prefetches show nothing the pages that use them do
 * not, unless a hop that is none came from them. A session whose handle
 * cannot report requests, one that may have missed some, and a page or
 * local server on another origin leave the list unknown.
 */
export class VisitedPaths {
  private readonly paths = new Set<string>();

  /** Each URL a pathname was read from, whole, and the `url` source an asset named: what `finish` checks for secrets. */
  private readonly locations = new Set<string>();

  /** Set once the attempt went somewhere the list cannot name. */
  private unknown = false;

  private readonly requests: RequestRoute | undefined;

  constructor(
    session: TargetSession,
    private readonly base: NormalizedBaseUrl,
  ) {
    this.requests = session.requests;

    if (this.requests === undefined) {
      this.unknown = true;
      return;
    }

    this.requests.route((request) => {
      this.saw(request);
    });
  }

  /**
   * Stops listening and returns the pathnames, sorted, each once. Undefined
   * when the list is unknown, or `redact` replaces a value in a URL a
   * pathname came from, or in a pathname, as written or decoded: the cache
   * record keeps the pathnames. The whole URL is checked, since a secret
   * that runs into its query or hash leaves only its head in the pathname.
   */
  finish(redact: (text: string) => string): string[] | undefined {
    this.requests?.route(undefined);

    if (this.unknown) {
      return undefined;
    }

    const paths = [...this.paths].toSorted();
    const decoded = paths.map((pathname) => {
      // A pathname that is not well formed percent-encoding is checked as written.
      try {
        return decodeURIComponent(pathname);
      } catch {
        return pathname;
      }
    });

    return [...this.locations, ...paths, ...decoded].some((text) => redact(text) !== text) ? undefined : paths;
  }

  private saw(request: AppRequest): void {
    if (request.kind === 'untracked') {
      this.unknown = true;
      return;
    }

    if (request.prefetch) {
      return;
    }

    this.add(request.kind, request.url);

    if (request.redirectedFrom !== undefined) {
      this.add(request.kind, request.redirectedFrom);
    }
  }

  private add(kind: Exclude<AppRequest['kind'], 'untracked'>, location: string): void {
    let url: URL;

    try {
      url = new URL(location);
    } catch {
      this.unknown = true;
      return;
    }

    if (LOCAL_PROTOCOLS.has(url.protocol)) {
      return;
    }

    // A web socket is served by the same server as the pages on its host.
    if (url.protocol === 'ws:' || url.protocol === 'wss:') {
      url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
    }

    // Another site's assets and data come from no project file. A page of
    // it may lead back to the app by a way no request shows, and a server
    // on this machine may run the project's own code.
    if (url.origin !== this.base.origin) {
      if (kind === 'document' || kind === 'navigation' || isLoopbackHost(url.hostname)) {
        this.unknown = true;
      }

      return;
    }

    this.paths.add(url.pathname);
    this.locations.add(location);

    // An image optimizer serves the asset its `url` names, which may be a
    // route of the app. Only that one key is read, and only a path on the
    // app's origin, never another value of the query.
    const source = kind === 'asset' ? url.searchParams.get('url') : null;

    if (source === null || !source.startsWith('/') || source.startsWith('//') || source.startsWith('/\\') || !URL.canParse(source, url)) {
      return;
    }

    const named = new URL(source, url);

    if (named.origin === url.origin) {
      this.paths.add(named.pathname);
      this.locations.add(source);
    }
  }
}
