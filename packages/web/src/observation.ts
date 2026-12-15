/**
 * Semantic tree capture for one observation: the in-page walk, nested-document
 * stitching, and element-handle bookkeeping the surface keeps per generation.
 */

import type { Frame, Page } from 'playwright-core';
import {
  EngineError,
  sameSite,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import {
  assembleTree,
  decodeJsonTransfer,
  SECURE_FIELD_SELECTOR,
  transferDocumentMetadataFunction,
  type FrameChild,
} from '@e2e-dev/dom';
import { CaptureScope } from './capture-scope.ts';
import { checkReaderPage, readDocument } from './document-reader.ts';
import { ElementList } from './element-list.ts';
import { hasReadableDocument } from './frame-document.ts';
import { frameScale, scaledChild } from './frame-transform.ts';
import type { ListedTarget } from './refs.ts';

/** The tree with no boxes: a document drawn where no box placed through its frame's layout, or a scale of it, says. */
function withoutBoxes(node: SemanticNode): SemanticNode {
  const { rect: _rect, origin: _origin, children, ...rest } = node;
  return { ...rest, ...(children === undefined ? {} : { children: children.map(withoutBoxes) }) };
}

/**
 * The id of every observation's root: the main document's element under one
 * id the engine mints, stable across observations and navigations, so the
 * harness can address the viewport (`perform(root, swipe)`) from an earlier
 * observation. Outside the `n<number>` space stamped ids and located ids share.
 */
export const ROOT_NODE_ID = 'root';

/** Nested iframe capture depth; deeper frames stay boundary nodes. */
const MAX_FRAME_DEPTH = 4;

/** Budget for capturing the main document, still capped by the observation deadline. */
const DOCUMENT_CAPTURE_TIMEOUT_MS = 15_000;

/**
 * Budget for capturing one child document. A stalled frame (ads, trackers)
 * must cost an observation a moment, not the context default timeout.
 */
const FRAME_CAPTURE_TIMEOUT_MS = 3_000;

/** What one capture needs from the surface that owns the generation. */
export interface CaptureDeps {
  readonly testIdAttribute: string;
  /**
   * The app's site; a child frame off it stays a boundary node. Undefined (a
   * file app, or a target with no `app.url`) admits only frames the browser
   * shows blank or `srcdoc`.
   */
  readonly site: string | undefined;
  /** Whether a read with non-ASCII text crosses the protocol as base64 (`prefersBase64Transfer`). */
  readonly base64Transfer: boolean;
  /** Reserves a disjoint range before the reader can stamp any element, including on timeout. */
  reserveIds(count: number): number;
  /** Publishes one observed node under its id in the generation being built. */
  commit(id: string, target: ListedTarget): void;
}

export interface CaptureOptions {
  /** Enclosing frame selectors, outermost first; empty for the main document. */
  readonly framePath: readonly string[];
  /**
   * The document the main document's location names (`documentOf`); unset
   * when reading the main document itself. A frame the page filled with
   * `document.open()` has this URL, and its content is the page's own.
   */
  readonly mainDocument?: string;
  /** Remaining node budget shared across every document of the observation. */
  readonly budget: number;
  /**
   * Absolute time (epoch ms) by which the whole observation must be done.
   * Every document's budget is derived from what remains of it, so the
   * documents of one observation can never sum past the operation's budget.
   */
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** One document's tree with what the capture knows about its completeness. */
export interface CapturedDocument {
  readonly tree: SemanticNode;
  /** Nodes captured across this document and every child document stitched in. */
  readonly nodeCount: number;
  /**
   * True when nodes on screen are missing from `tree`: the node budget cut
   * the walk short in this document or a child, or an on-site child frame's
   * document was not read (no budget or time left, past the depth limit, or
   * its capture failed). Off-site frames are left out by design and never
   * count.
   */
  readonly truncated: boolean;
  /**
   * Where the main document was when it was read (see `observedLocation`); a
   * frame's own `location.href`.
   */
  readonly location: string;
}

/** One observed node awaiting publication once its document captured successfully. */
type StagedRef = readonly [id: string, target: ListedTarget];

/**
 * A child frame's read found a document off the app's site: the frame
 * navigated after its URL was checked. Thrown before any of the document's
 * nodes are staged, so nothing of it is published or stitched in.
 */
class OffSiteDocument extends Error {}

/**
 * Captures one document's semantic tree, then descends into each observed
 * iframe boundary node via its content frame and stitches the child
 * document under it. Frame capture is best-effort: a detached or unloaded
 * frame leaves its boundary node childless rather than failing the
 * observation. The node budget is shared across all documents.
 */
export async function captureDocument(
  deps: CaptureDeps,
  host: Page | Frame,
  options: CaptureOptions,
): Promise<CapturedDocument> {
  const { framePath, signal } = options;
  const cap = framePath.length === 0 ? DOCUMENT_CAPTURE_TIMEOUT_MS : FRAME_CAPTURE_TIMEOUT_MS;
  const deadline = Math.min(options.deadline, Date.now() + cap);
  const scope = new CaptureScope(deadline, signal);
  // A child document's handles are published only once it captured whole; a
  // frame that fails midway leaves no reachable ids behind.
  const staged: StagedRef[] = [];
  const accepted = new Map<ElementList, boolean>();
  const stage = (id: string, target: ListedTarget): void => {
    let owned = accepted.get(target.list);
    if (owned === undefined) {
      owned = scope.own(target.list.handle);
      accepted.set(target.list, owned);
    }
    if (owned) staged.push([id, target]);
  };
  return scope.run(async () => {
    const captured = await captureInto(deps, scope, stage, host, options);
    scope.check();
    for (const [id, target] of staged) {
      deps.commit(id, target);
      scope.release(target.list.handle);
    }
    return captured;
  });
}

/** Reads one document and stages its child documents under the same capture owner. */
async function captureInto(
  deps: CaptureDeps,
  scope: CaptureScope,
  stage: (id: string, target: ListedTarget) => void,
  host: Page | Frame,
  { framePath, mainDocument, budget, signal }: CaptureOptions,
): Promise<CapturedDocument> {
  const captured = await scope.read(() => readDocument(scope, host, {
    testIdAttribute: deps.testIdAttribute,
    secureFieldSelector: SECURE_FIELD_SELECTOR,
    mode: {
      kind: 'tree' as const,
      maxNodes: budget,
      idSeed: deps.reserveIds(budget),
      nameLimit: OBSERVED_NAME_LIMIT,
      textLimit: OBSERVED_TEXT_LIMIT,
    },
  }), (handle) => scope.own(handle));
  // Property handles would keep earlier captures alive after their parent is disposed.
  const metadata = await scope.read(() => captured.evaluate(transferDocumentMetadataFunction, deps.base64Transfer));
  const { nodes, ids, truncated: walkTruncated, href } = decodeJsonTransfer(metadata);
  if (typeof href !== 'string') throw new EngineError('ENGINE_FAILURE', 'observation names no document', { retryable: false });
  // Decided before anything else is read, while the browser still shows the document read.
  const location = framePath.length === 0 ? observedLocation(href, host.url(), deps.site) : href;
  const main = mainDocument ?? documentOf(location);
  // A frame can navigate between the check on its URL and its read: it stays
  // in only if the document read is the app's and the browser still shows it
  // on the site, blank, or `srcdoc`.
  if (framePath.length > 0 && !(admitsFrame(href, deps.site, main) && isOnSiteFrame(host.url(), deps.site))) {
    throw new OffSiteDocument();
  }
  if (!Array.isArray(ids) || ids.length !== nodes.length) {
    throw new EngineError('ENGINE_FAILURE', 'observation ids do not align with its nodes', {
      retryable: false,
    });
  }
  // The main document's element is the observation root, under the minted
  // id rather than the one stamped on it: a new document stamps a new
  // number, the root's id must not change with it.
  if (framePath.length === 0 && ids.length > 0) ids[0] = ROOT_NODE_ID;
  const elementsHandle = await scope.read(() => captured.getProperty('elements'), (handle) => scope.own(handle));
  const list = new ElementList(elementsHandle);
  ids.forEach((id, index) => stage(id as string, { kind: 'listed', list, index }));
  let nodeCount = nodes.length;
  let truncated = walkTruncated === true;
  const frameChildren = new Map<number, FrameChild>();
  for (let index = 0; index < nodes.length; index += 1) {
    const { frameSelector: selector, frameInset: inset } = nodes[index]!;
    if (selector === undefined || inset === undefined) continue;
    // A frame with no document (detached, never loaded) shows nothing, so
    // nothing is missing from the tree.
    // Owned by the scope and released with it: the frame's element is read
    // here, and an action reaches it later through the list like any node.
    const element = await scope.read(() => list.fetch(index), (handle) => scope.own(handle));
    const frame = await scope.read(() => element.contentFrame().catch(() => null));
    if (frame === null) continue;
    // Only frames on the app's site enter observations. Third-party
    // frames (ads, trackers, embeds) are not the agent's to read or act
    // on - and a stalled ad frame must not tax the capture. They stay
    // boundary nodes by design, so leaving them out is not truncation.
    // The read checks the document it found again (`OffSiteDocument`).
    if (!isOnSiteFrame(frame.url(), deps.site)) continue;
    // A frame whose navigation has not committed shows nothing yet.
    if (!(await scope.read(() => hasReadableDocument(frame, element)))) continue;
    // From here the frame's document is content the model should see: any
    // reason it is not read (depth, budget, deadline, a failed or timed-out
    // capture) leaves the tree incomplete, and the snapshot must say so.
    if (framePath.length >= MAX_FRAME_DEPTH) {
      truncated = true;
      continue;
    }
    const remaining = budget - nodeCount;
    if (remaining <= 0 || Date.now() >= scope.deadline) {
      truncated = true;
      continue;
    }
    // A frame a transform scales draws its document's boxes scaled; one it turns or mirrors draws them where no box says: none is given.
    const scale = await scope.read(() => frameScale(element).catch((cause: unknown) => {
      checkReaderPage(frame.page(), cause);
      return undefined;
    }));
    // Not placed, the frame's document is not read and is left out like one whose capture failed.
    if (scale === undefined) {
      truncated = true;
      continue;
    }
    const child = await scope.read(() => captureDocument({ ...deps, commit: stage }, frame, {
      framePath: [...framePath, selector],
      mainDocument: main,
      budget: remaining,
      deadline: scope.deadline,
      signal,
    }).catch((cause: unknown) => {
      checkReaderPage(frame.page(), cause);
      return cause instanceof OffSiteDocument ? 'off-site' as const : undefined;
    }));
    // Off the site by the time it was read: a boundary like any off-site frame.
    if (child === 'off-site') continue;
    if (child === undefined) {
      truncated = true;
      continue;
    }
    frameChildren.set(index, scale === null ? { tree: withoutBoxes(child.tree), inset } : scaledChild({ tree: child.tree, inset }, scale));
    nodeCount += child.nodeCount;
    truncated ||= child.truncated;
  }
  if (nodes.length === 0 || ids.length === 0) {
    // An empty document is what a navigation in flight looks like; a real page
    // always has nodes, so the capture is worth repeating.
    throw new EngineError('NODE_STALE', 'observation produced no nodes', { retryable: true });
  }
  return { tree: assembleTree(nodes, ids, framePath, frameChildren), nodeCount, truncated, location };
}

/**
 * Where the main document was when it was read: the browser's URL `shown`,
 * unless a file app's read walked a local file the browser no longer shows.
 * Then it names that file, so the app's directory bound judges what was read;
 * a page on a site never reads a file. When the browser shows another file,
 * the read cannot say which one it walked.
 */
function observedLocation(href: string, shown: string, site: string | undefined): string {
  if (site !== undefined || !href.startsWith('file:') || documentOf(href) === documentOf(shown)) return shown;
  if (shown.startsWith('file:')) throw new EngineError('NODE_STALE', 'the page moved to another file while it was read', { retryable: true });
  return href;
}

/**
 * True when the document a frame's read walked is the app's own: on its site,
 * or the main document again, as a blank frame the page wrote into is (see
 * `CaptureOptions.mainDocument`). The browser's URL for the frame is held to
 * `isOnSiteFrame` alone, so a frame showing a file is never admitted by it.
 */
function admitsFrame(url: string, site: string | undefined, mainDocument: string): boolean {
  return isOnSiteFrame(url, site) || documentOf(url) === mainDocument;
}

/**
 * The part of a URL that names its document: without the fragment, and for a
 * local file without the query too, since a file app's bound judges the
 * file's path alone and the page can change its query without a navigation.
 */
function documentOf(url: string): string {
  const end = url.search(url.startsWith('file:') ? /[?#]/ : /#/);
  return end === -1 ? url : url.slice(0, end);
}

/**
 * True when a frame document is on the app's site.
 *
 * `about:blank` and `srcdoc` documents inherit their parent's origin, so they
 * are the app's own content (consent managers, editors) and always allowed; the
 * parent frame was already admitted to be captured at all.
 *
 * A `data:` document is *not* admitted, even though its bytes are written by the
 * page that embeds it. It has an opaque origin rather than an inherited one, and
 * navigation admits only http(s) and `about:blank`.
 */
export function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}
