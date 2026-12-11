/**
 * The host side of a read: the flat node list each document's reader
 * answered, built into the contract's tree, with every child document under
 * its iframe node and every box in the top-level viewport.
 */

import type { NodeRef, SemanticNode, ViewportPoint } from '@e2e-dev/core/engine';
import type { RawNodeData, RawObservedNode } from './read-node.ts';

export type Rect = NonNullable<SemanticNode['rect']>;

/** A frame element's border box in the top-level viewport, and where its content box sits inside it. */
interface FrameBox {
  readonly border: Rect;
  readonly inset: Rect;
}

/**
 * Where the frame a node was located in sits: its element's border box and
 * the content box inside it, with the same for every frame around it. Null
 * for a frame with no box, undefined for a node of the top-level document.
 */
export type LocatedFrame = (FrameBox & { readonly ancestors: readonly FrameBox[] }) | null | undefined;

/** A child document's tree, and where its viewport sits inside the frame element's border box. */
export interface FrameChild {
  readonly tree: SemanticNode;
  readonly inset: Rect;
}

/**
 * Rebuilds the tree from the depth-first node list, which holds at least the
 * root. Descendants always follow their parent, so children are complete
 * before a parent is built. Child documents attach under their iframe nodes.
 */
export function assembleTree(nodes: readonly RawObservedNode[], ids: readonly string[], framePath: readonly string[], frameChildren: ReadonlyMap<number, FrameChild>): SemanticNode {
  const childLists: SemanticNode[][] = nodes.map(() => []);
  const built: SemanticNode[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const raw = nodes[index]!;
    const embedded = frameChildren.get(index);
    // Children were appended last first, so one reverse puts them in document order: prepending each would move every sibling of a wide list again.
    const children = childLists[index]!.toReversed();
    // A hidden iframe renders nothing of its document, which reads its own nodes as visible all the same.
    const tree = embedded !== undefined && raw.states.hidden ? hideTree(embedded.tree) : embedded?.tree;
    if (tree !== undefined && embedded !== undefined && raw.rect !== null) {
      // A child document measured its nodes against its own viewport, which
      // starts at the frame element's content box. Shifted by that box and
      // clipped to it, every box in the tree is in the top-level viewport's CSS
      // pixels, the space the screenshot and a point tap share, and a child that
      // overflows its frame cannot claim a point over the page around it. A
      // frame under a CSS transform is placed before assembly: the web engine
      // scales its tree and inset, or drops their boxes when no scale fits.
      children.unshift(placeInFrame(tree, contentBox({ border: raw.rect, inset: embedded.inset })));
    } else if (embedded !== undefined) {
      // An iframe with no box (display: none) still holds its document, every node of it hidden and nowhere on screen.
      children.unshift(hideTree(unplaced(embedded.tree)));
    }
    const node = toSemanticNode({ id: ids[index]!, revision: '' }, raw, children, framePath);
    built[index] = node;
    if (raw.parent >= 0) childLists[raw.parent]!.push(node);
  }
  return built[0]!;
}

/**
 * One located node, outside any tree, as the observation tree would report
 * it: its box in the top-level viewport's space, and no box when its frame
 * has none or the node lies outside it or outside a frame around it.
 */
export function locatedNode(ref: NodeRef, raw: RawNodeData, frame: LocatedFrame): SemanticNode {
  const node = toSemanticNode(ref, raw);
  if (frame === undefined || node.rect === undefined) return node;
  const { rect, origin, ...rest } = node;
  if (frame === null) return rest;
  const box = contentBox(frame);
  // The tree is clipped once per frame it is placed in; a located node meets all its frames at once.
  const shown = frame.ancestors.reduce<Rect | undefined>((bounds, ancestor) => bounds && clipRect(bounds, contentBox(ancestor)), box);
  return shown === undefined ? rest : { ...rest, ...placeBoxInFrame(rect, origin, box, shown) };
}

/** A frame element's content box, from its border box and where the content box sits inside it. */
function contentBox({ border, inset }: FrameBox): Rect {
  return { x: border.x + inset.x, y: border.y + inset.y, width: inset.width, height: inset.height };
}

/** The tree with no boxes: the document of a frame that has none. */
function unplaced(node: SemanticNode): SemanticNode {
  const { rect: _rect, origin: _origin, ...rest } = node;
  return { ...rest, ...(node.children === undefined ? {} : { children: node.children.map(unplaced) }) };
}

/** The tree with every node hidden: the document of a frame that is itself hidden. */
function hideTree(node: SemanticNode): SemanticNode {
  return { ...node, states: { ...node.states, hidden: true }, ...(node.children === undefined ? {} : { children: node.children.map(hideTree) }) };
}

/** The tree with every box translated into the frame's space and clipped to its box; a box left empty by the clip is dropped. */
function placeInFrame(node: SemanticNode, frame: Rect): SemanticNode {
  const { rect, origin, ...rest } = node;
  return {
    ...rest,
    ...(rect === undefined ? {} : placeBoxInFrame(rect, origin, frame)),
    ...(node.children === undefined ? {} : { children: node.children.map((child) => placeInFrame(child, frame)) }),
  };
}

/**
 * A node box a child document measured against its own viewport, in the
 * top-level viewport's space: `rect` shifted by the frame's box and clipped
 * to `bounds`, the part of that box showing, empty when nothing of it is
 * inside. `origin` is shifted but never clipped, and a clip that moves the
 * box's corner keeps the unclipped corner as `origin`, so an offset into the
 * node lands where it would at the top level.
 */
export function placeBoxInFrame(rect: Rect, origin: ViewportPoint | undefined, frame: Rect, bounds: Rect = frame): Pick<SemanticNode, 'rect' | 'origin'> {
  const placed = clipRect(offsetRect(rect, frame), bounds);
  if (placed === undefined) return {};
  const corner = origin ?? rect;
  const shifted = { x: corner.x + frame.x, y: corner.y + frame.y };
  return shifted.x === placed.x && shifted.y === placed.y ? { rect: placed } : { rect: placed, origin: shifted };
}

function offsetRect(rect: Rect, by: Rect): Rect {
  return { x: rect.x + by.x, y: rect.y + by.y, width: rect.width, height: rect.height };
}

function clipRect(rect: Rect, bounds: Rect): Rect | undefined {
  const x = Math.max(rect.x, bounds.x);
  const y = Math.max(rect.y, bounds.y);
  const width = Math.min(rect.x + rect.width, bounds.x + bounds.width) - x;
  const height = Math.min(rect.y + rect.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

function toSemanticNode(ref: NodeRef, raw: RawNodeData, children: readonly SemanticNode[] = [], framePath: readonly string[] = []): SemanticNode {
  const states: Record<string, boolean> = {};
  if (raw.states.checked !== null) states['checked'] = raw.states.checked;
  if (raw.states.disabled) states['disabled'] = true;
  if (raw.states.selected !== null) states['selected'] = raw.states.selected;
  if (raw.states.expanded !== null) states['expanded'] = raw.states.expanded;
  if (raw.states.pressed !== null) states['pressed'] = raw.states.pressed;
  if (raw.states.focused) states['focused'] = true;
  if (raw.states.hidden) states['hidden'] = true;
  if (raw.states.secure) states['secure'] = true;
  if (raw.states.readonly !== null) states['readonly'] = raw.states.readonly;
  if (raw.states.empty !== null) states['empty'] = raw.states.empty;
  return {
    ref,
    ...(raw.role !== null ? { role: raw.role } : {}),
    ...(raw.name !== null ? { name: raw.name } : {}),
    ...(raw.text !== null ? { text: raw.text } : {}),
    ...(raw.value !== null ? { value: raw.value } : {}),
    ...(raw.selection !== null ? { selection: raw.selection } : {}),
    ...(raw.testId !== null ? { testId: raw.testId } : {}),
    inputPurpose: raw.inputPurpose,
    states,
    ...(raw.level !== null ? { level: raw.level } : {}),
    attributes: raw.attributes,
    ...(raw.rect !== null ? { rect: raw.rect } : {}),
    ...(raw.origin !== null ? { origin: raw.origin } : {}),
    ...(framePath.length > 0 ? { framePath } : {}),
    ...(children.length > 0 ? { children } : {}),
  };
}
