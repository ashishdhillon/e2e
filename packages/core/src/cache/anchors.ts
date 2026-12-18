/**
 * Anchors: the step's recorded delta.
 *
 * A recording run does not end when its last action commits; it ends when the
 * executor looks at the screen and judges the step done. The trace used to
 * keep only the actions and drop that look, so a replay could run every
 * recorded action mechanically — a fill that never committed, a save that
 * produced an unnamed record — and self-finalize with nothing checking the
 * effect. Anchors restore the check as data: the descriptors of nodes the
 * step made appear (`endAnchors`) and of nodes it made vanish
 * (`goneAnchors`), each with the states a step sets on a control it leaves
 * on screen (a switch turned on, a field typed into). They are checked by
 * the relocation vocabulary (`relocate.ts`) with two deliberate differences:
 * every recorded field must be equal, text, value, and states included, and
 * presence is enough, uniqueness is not asked.
 *
 * A replay passes on its own only when the delta happened again: everything
 * that appeared is there, everything that vanished is gone, and at least one
 * of those changes, or the route, actually moved during the replay
 * (`deltaEvidenced`), so a status that already read "Submitted" before a
 * submit that did nothing is no proof. An alert the replay raised that the
 * recording never saw is an outcome the recording did not have, whatever
 * else matched (`deltaMismatch`).
 */

import { INTERACTIVE_ROLES, type RedactedNode } from '../agent/observation.ts';
import { describeTarget } from '../agent/actions.ts';
import { CLOCK_TIME, DAY_MONTH_DATE, ISO_DATE, MONTH_DAY_DATE } from '../internal/dates.ts';
import { bound, collapseText } from '../internal/text.ts';
import { maskRecordIds, sameRoute } from './route.ts';
import { descriptorTiers, fieldsEqual, tierView, type DescriptorField, type DescriptorTier } from './relocate.ts';
import {
  MAX_TRACE_ANCHORS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  TRACE_ANCHOR_STATES,
  type TraceAnchorState,
  type TraceTargetDescriptor,
} from './trace.ts';

/** The two sides of one step's delta, each projected, deduplicated, ordered, and capped. */
export interface StepDelta {
  /** On screen when the step passed, not when it began. */
  readonly appeared: TraceTargetDescriptor[];
  /** On screen when the step began, not when it passed. */
  readonly gone: TraceTargetDescriptor[];
}

/** The recorded delta a replay checks, as a trace carries it. */
export interface RecordedDelta {
  readonly startPath?: string;
  readonly endPath?: string;
  readonly endAnchors?: readonly TraceTargetDescriptor[];
  readonly goneAnchors?: readonly TraceTargetDescriptor[];
}

/**
 * Every field an anchor records. Unlike target relocation, text is never
 * optional here: for a target, text is a fallback identity and a relabeled
 * button is still the button, but for an anchor the text *is* the effect (a
 * status reading "saved" rather than "empty"), so a looser match would pass a
 * step whose save never took. The structural selector is left out — anchors
 * ask whether an effect is visible, never where it sits in the document.
 */
const ANCHOR_FIELDS: readonly DescriptorField[] = ['role', 'name', 'text', 'testId', 'placeholder', 'inputPurpose'];

/**
 * Roles an app announces an outcome in: the ARIA live regions a screen
 * reader reads out on change, and the alert dialog. The app itself says
 * this text reports what just happened, so these are recorded before any
 * other anchor and the cap never crowds them out.
 */
const ANNOUNCEMENT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog', 'status']);

/**
 * The announcements that interrupt: an error, a warning, a confirmation the
 * user must answer. A replay that raises one the recording never saw has
 * another outcome than the recording, so every one that appears is recorded
 * whatever its text, and checked both ways.
 */
const ALERT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog']);

/** After navigation, these identify the screen even when its list rows change. */
const SCREEN_ROLES: ReadonlySet<string> = new Set(['heading', 'navigation', 'button', 'link', 'tab', 'tablist']);

/**
 * Derives one step's delta between its starting observation and its passing
 * one. Announcements come first. After navigation, progress messages rank
 * ahead of controls and headings, followed by leaves and containers.
 * A container's accessible name usually repeats its children's names.
 * On a list-heavy screen those repeats could crowd the one status line
 * that names the effect out of the cap. `routeMoved`
 * says the step ended on another route than it began on, whose counts are
 * that screen's data rather than the step's result (`COUNT_TEXT`).
 *
 * A node counts as gone only when no end node matches its anchor the way
 * `deltaMismatch` checks one, on the recorded fields alone: a radio label
 * "Express" the pick replaced with a status reading "Express" vanished, but
 * an anchor of that text would still match the status, and the recording
 * would fail its own check on every replay.
 *
 * An anchor made of text that never repeats (`VOLATILE_TEXT`, a bare number)
 * is dropped whenever either side of the delta has a stable anchor: a clock
 * is never a step's result. A count is dropped only from a side that has a
 * stable anchor of its own, since `3 records imported` is how an import
 * reports its result. With no stable anchor anywhere the volatile ones stay.
 */
export function describeDelta(
  startNodes: ReadonlyMap<string, RedactedNode>,
  endNodes: ReadonlyMap<string, RedactedNode>,
  routeMoved: boolean,
  previousEndAnchors?: readonly TraceTargetDescriptor[],
): StepDelta {
  const start = projectAnchors(startNodes);
  const end = projectAnchors(endNodes);
  const startKeys = new Set(start.map((anchor) => anchor.key));
  const endKeys = new Set(end.map((anchor) => anchor.key));
  const appeared = deltaSide(end, start, (anchor) => startKeys.has(anchor.key), routeMoved);
  const candidates = anchorCandidates(end);
  const gone = deltaSide(start, end, ({ key, descriptor }) => endKeys.has(key) || anchorIn(descriptor, candidates(descriptor)), routeMoved);
  const pick = (side: DeltaSide, other: DeltaSide) =>
    side.stable.length > 0 ? side.stable : other.stable.length > 0 ? side.withCounts : side.all;
  // A status can acknowledge an import before its count changes.
  const acknowledged = !routeMoved && appeared.stable.some(({ descriptor }) => ANNOUNCEMENT_ROLES.has(descriptor.role ?? ''));
  const fresh = acknowledged ? appeared.withCounts : pick(appeared, gone);
  const kept = previousEndAnchors === undefined ? fresh : recurringAnchors(fresh, previousEndAnchors, routeMoved);
  return { appeared: capped(kept, routeMoved), gone: capped(pick(gone, appeared), false) };
}

/** Leave room for plain result text even when the destination has a full toolbar. */
function capped(nodes: readonly AnchorNode[], destination: boolean): TraceTargetDescriptor[] {
  const selected = nodes.slice(0, MAX_TRACE_ANCHORS).map(({ descriptor }) => descriptor);
  if (!destination || nodes.length <= MAX_TRACE_ANCHORS) return selected;
  // Share the cap between destination controls and plain text. The first
  // line may be introductory copy and the next one the actual result.
  let remaining = 2;
  for (const { leaf, descriptor } of nodes) {
    if (!leaf || !isPlainText(descriptor) || isStructural(descriptor) || isOutcome(descriptor, true)) continue;
    if (!selected.includes(descriptor)) {
      const slot = selected.findLastIndex((anchor) => anchor.role !== 'heading' && isStructural(anchor) && !isOutcome(anchor, true));
      if (slot === -1) break;
      selected[slot] = descriptor;
    }
    if (--remaining === 0) break;
  }
  return selected;
}

/**
 * After a confirmation without repair, keep the effects both runs saw.
 * Intersect before the cap so new list rows cannot displace a known anchor.
 * On the same screen only a recurring announcement can vouch for the
 * result. A heading or the value we just typed can recur when Save fails.
 */
function recurringAnchors(fresh: readonly AnchorNode[], previous: readonly TraceTargetDescriptor[], routeMoved: boolean): readonly AnchorNode[] {
  const keys = new Set(previous.map(anchorKey));
  if (!routeMoved && !fresh.some(({ key, descriptor }) => keys.has(key) && ANNOUNCEMENT_ROLES.has(descriptor.role ?? ''))) return fresh;
  // A heading alone cannot replace the only message about what happened.
  if (previous.some(isProgress) && !fresh.some(({ descriptor }) => isProgress(descriptor))) return fresh;
  const freshKeys = new Set(fresh.map(({ key }) => key));
  const missingText = previous.filter((anchor) => isPlainText(anchor) && !freshKeys.has(anchorKey(anchor)));
  const directory = routeMoved && fresh.some(({ key, descriptor }) =>
    keys.has(key) && descriptor.role === 'heading' && anchorTexts(descriptor).some((text) => /^(?:customers|contacts|members|people|users)$/i.test(text)),
  );
  return fresh.filter(({ key, descriptor }) => {
    if (keys.has(key) || isOutcome(descriptor, routeMoved)) return true;
    if (!isPlainText(descriptor)) return false;
    if (!routeMoved) return true;
    if (missingText.length === 0) return false;
    return !directory || !missingText.every((old) => changedDirectoryName(old, descriptor));
  });
}

/**
 * A directory can expose a person's name as plain text. Only discard a
 * replacement when both look like names and share no words. Keep a lone
 * word without list semantics: it could be a confirmation like "Saved".
 */
function changedDirectoryName(before: TraceTargetDescriptor, after: TraceTargetDescriptor): boolean {
  const name = /^\p{Lu}[\p{L}'-]+(?: \p{Lu}[\p{L}'-]+)+$/u;
  const old = before.text ?? before.name;
  const next = after.text ?? after.name;
  if (!old || !next || !name.test(old) || !name.test(next)) return false;
  const words = new Set(old.split(' '));
  return !next.split(' ').some((word) => words.has(word));
}

/** A list row can change between visits, even when it contains several words. */
function isPlainText(anchor: TraceTargetDescriptor): boolean {
  const role = anchor.role ?? 'text';
  return role === 'text' || role === 'paragraph' || role === 'statictext';
}

/**
 * On an exact-key miss, search the smallest group sharing a required field.
 * A whole form can share one value but have a different name for each input.
 */
function anchorCandidates(nodes: readonly AnchorNode[]): (anchor: TraceTargetDescriptor) => readonly AnchorNode[] {
  const fields = ['value', 'name', 'text', 'placeholder', 'testId'] as const;
  const groups = new Map<(typeof fields)[number], Map<string, AnchorNode[]>>();
  /** Build each index on demand so a unique value needs no other indexes. */
  const group = (field: (typeof fields)[number], key: string): readonly AnchorNode[] => {
    let buckets = groups.get(field);
    if (buckets === undefined) {
      buckets = new Map<string, AnchorNode[]>();
      for (const node of nodes) {
        const value = node.descriptor[field];
        if (value === undefined) continue;
        const bucket = buckets.get(value);
        if (bucket === undefined) buckets.set(value, [node]);
        else bucket.push(node);
      }
      groups.set(field, buckets);
    }
    return buckets.get(key) ?? [];
  };
  return (anchor) => {
    // Alerts match after masking volatile text, so raw text cannot narrow them.
    if (isAlert(anchor)) return nodes;
    let best = nodes;
    for (const field of fields) {
      const key = anchor[field];
      if (key === undefined) continue;
      // A semantic match can survive a changed test id.
      if (field === 'testId' && descriptorTiers(anchor).some((tier) => tier.kind === 'semantic')) continue;
      const matches = group(field, key);
      if (matches.length <= 1) return matches;
      if (matches.length < best.length) best = matches;
    }
    return best;
  };
}

/** One side of the delta in recording order: all of it, the part that is not volatile, and all but the text that never repeats. */
interface DeltaSide {
  readonly all: readonly AnchorNode[];
  readonly stable: readonly AnchorNode[];
  readonly withCounts: readonly AnchorNode[];
}

/** One projected anchor with the node it came from. */
interface AnchorNode {
  readonly descriptor: TraceTargetDescriptor;
  readonly key: string;
  readonly leaf: boolean;
}

/** Whether this anchor identifies a destination by its controls or layout. */
function isStructural(anchor: TraceTargetDescriptor): boolean {
  return anchor.testId !== undefined || SCREEN_ROLES.has(anchor.role ?? '');
}

/** The side of the delta `nodes` holds and `other` does not (`inOther`), ordered and not yet capped. */
function deltaSide(
  nodes: readonly AnchorNode[],
  other: readonly AnchorNode[],
  inOther: (anchor: AnchorNode) => boolean,
  routeMoved: boolean,
): DeltaSide {
  let otherShapes: Set<string> | undefined;
  const countIsData = (count: TraceTargetDescriptor): boolean => {
    if (routeMoved) return true;
    otherShapes ??= new Set(other.map((anchor) => countShape(anchor.descriptor)));
    return otherShapes.has(countShape(count));
  };
  const seen = new Set<string>();
  const announcements: AnchorNode[] = [];
  const progress: AnchorNode[] = [];
  const headings: AnchorNode[] = [];
  const structural: AnchorNode[] = [];
  const leaves: AnchorNode[] = [];
  const containers: AnchorNode[] = [];
  for (const anchor of nodes) {
    if (seen.has(anchor.key) || inOther(anchor)) continue;
    seen.add(anchor.key);
    const role = anchor.descriptor.role ?? '';
    if (ANNOUNCEMENT_ROLES.has(role)) announcements.push(anchor);
    else if (routeMoved && isProgress(anchor.descriptor)) progress.push(anchor);
    else if (routeMoved && role === 'heading') headings.push(anchor);
    else if (routeMoved && isStructural(anchor.descriptor)) structural.push(anchor);
    else (anchor.leaf ? leaves : containers).push(anchor);
  }
  const all = [...announcements, ...progress, ...headings, ...structural, ...leaves, ...containers];
  const withCounts = all.filter(({ descriptor }) => isAlert(descriptor) || !isTextVolatile(descriptor));
  const stable = withCounts.filter(({ descriptor }) => isAlert(descriptor) || !hasCount(descriptor) || !countIsData(descriptor) || (routeMoved && isProgress(descriptor)));
  // An acknowledgment on the same screen can precede the actual balance update.
  if (routeMoved) {
    const keep = ({ descriptor }: AnchorNode) => !isDisplayOnly(descriptor) || isOutcome(descriptor, true);
    return { all, stable: stable.filter(keep), withCounts: withCounts.filter(keep) };
  }
  return { all, stable, withCounts };
}

/**
 * Text that cannot read the same on the next run: a minted key prefix or id,
 * a countdown or age, a date, an ISO 8601 instant, a clock time, a timing in
 * milliseconds. An anchor made of it hands every replay off, so it is skipped
 * while some stable anchor exists on either side of the delta; with nothing else, the
 * volatile ones stay, because a replay that always hands off is still safer
 * than one that passes on mechanics alone. An alert keeps it, and is
 * compared with these parts read as placeholders (`alertShape`).
 */
const VOLATILE_TEXT: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/,
  /\b\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?)\b/i,
  MONTH_DAY_DATE,
  DAY_MONTH_DATE,
  ISO_DATE,
  CLOCK_TIME,
];

/** Dynamic display data. Keep amounts and record numbers exact in alerts. */
function isDisplayData(value: string): boolean {
  return /\p{Sc}\s*\d|\d\s*(?:\p{Sc}|%)|^#\d+$/u.test(value) || maskRecordIds(value) !== value;
}

const DISPLAY_NUMBER = /(?<=\p{Sc}\s?)\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*(?=\s*(?:\p{Sc}|%))/gu;

/** Keep the wording around a changing amount or record id. */
function displayText(text: string): string {
  return maskRecordIds(text).replace(DISPLAY_NUMBER, ':value');
}

/** A standalone value adds no evidence when another anchor identifies the screen. */
function isDisplayOnly(anchor: TraceTargetDescriptor): boolean {
  const texts = anchorTexts(anchor);
  return texts.length > 0 && texts.every((text) =>
    /^#\d+$/.test(text) || /^(?:\p{Sc}\s*:value|:value\s*\p{Sc}|:value\s*%(?:\s*\(?off\)?)?|(?:order|receipt|invoice|ticket)(?: #?|#|-):id)$/iu.test(displayText(text)),
  );
}

const PROGRESS_TEXT = /\b(?:completed?|finished|done|ready|succeeded|failed)\b|\d\s*%\s*(?:progress|processed|imported|uploaded|downloaded|synced|migrated)\b/i;
const DISCOUNT_TEXT = /\b(?:off|discount|save|savings)\b/i;

/** A destination can show its controls while an operation is still running. */
function isProgress(anchor: TraceTargetDescriptor): boolean {
  if (anchor.role === 'progressbar') return true;
  const control = INTERACTIVE_ROLES.has(anchor.role ?? '');
  return anchorTexts(anchor).some((text) =>
    (!control || text.includes('%')) && (PROGRESS_TEXT.test(text) || (/\b100\s*%/.test(text) && !DISCOUNT_TEXT.test(text))),
  );
}

/**
 * A count that names what it counts: a pagination range, `12 items`, `3
 * records imported`. Such a count is the step's own result when the step
 * made it appear on the screen it acted on, and must read the same again:
 * `0 records imported` is not the import the recording saw. It is the data
 * instead, which the next run, with what an earlier run left behind, reads
 * differently, when the other side of the delta already showed the same
 * text with other numbers (`41 items` became `42 items`), or when the step
 * moved to another route and the count is part of the screen it opened.
 * CJK counts put the counter word right after the digits (`42件`), with no
 * word boundary or space for the English patterns to match. As in English,
 * the counter has to end the word: after it comes the end, a non-letter, a
 * particle (の, を, が, 의, 이, 는, ...), a copula (`42件です`, `42건입니다`,
 * `42건이에요`), or a "records"/"results" noun. `で` alone is left out, since
 * `3行で書く` is not a count, and `です` has to end the word too (`3行ですべて書く`).
 * A Korean particle only counts when no Hangul follows it (`2024 개도국` is a
 * word). A counter that starts a longer word (`3个月`, `2024 개발자`) or an
 * ordinal (`第3条`) is not a count.
 */
const COUNT_TEXT: readonly RegExp[] = [
  /\b\d+\s*(?:to|-|\u2013)\s*\d+\s+of\s+\d+\b/i,
  /\b\d+\s+(?:results?|items?|rows?|entries|records?|matches|total)\b/i,
  /(?<!第\s*)\b\d+\s*(?:件|個|个|項目?|项目?|条|筆|笔|行|개|건|행)(?=$|[^\p{L}]|[の中をがはも]|で(?:す|した)(?=$|[^\p{L}])|[의이가을를은는도](?![가-힣])|입니다|이(?:에요|었)|예요|였|记录|記錄|記録|结果|結果)/u,
];

/**
 * A bare number is a badge or a tally, `11` unread, and reads differently
 * once the data changes; it is volatile when it is all the anchor has to say.
 * The same digit inside a named control, a status labelled "Counter" that
 * reads `1` after one increment, is the step's effect and stays.
 */
function isBareNumber(anchor: TraceTargetDescriptor): boolean {
  const label = anchor.name ?? anchor.text;
  return label !== undefined && /^\d+$/.test(label) && anchor.testId === undefined && (anchor.name === undefined || anchor.text === undefined || anchor.name === anchor.text);
}

/** Whether any label or value reports a count. */
function hasCount(anchor: TraceTargetDescriptor): boolean {
  return anchorTexts(anchor).some((value) => COUNT_TEXT.some((pattern) => pattern.test(value)));
}

/** A price in a checkbox label or a percentage in an import result must not hide the effect. */
function isOutcome(anchor: TraceTargetDescriptor, routeMoved: boolean): boolean {
  const role = anchor.role ?? '';
  return (
    ANNOUNCEMENT_ROLES.has(role) ||
    isProgress(anchor) ||
    anchor.states !== undefined ||
    (INTERACTIVE_ROLES.has(role) && (!routeMoved || anchor.value !== undefined)) ||
    (!routeMoved && (hasCount(anchor) || anchorTexts(anchor).some(isDisplayData)))
  );
}

/** Whether an anchor says only transient text or identifies itself only by a minted test id. */
function isTextVolatile(anchor: TraceTargetDescriptor): boolean {
  return (
    isBareNumber(anchor) ||
    descriptorTiers(anchor).some((tier) => tier.kind === 'shape') ||
    anchorTexts(anchor).some((value) => VOLATILE_TEXT.some((pattern) => pattern.test(value)))
  );
}

/** The texts an anchor can say its text in: its text, name and value. */
function anchorTexts(anchor: TraceTargetDescriptor): string[] {
  return [anchor.text, anchor.name, anchor.value].filter((value): value is string => value !== undefined);
}

/** An anchor with every digit run read as one placeholder: the text a running count keeps while its numbers move. */
function countShape(anchor: TraceTargetDescriptor): string {
  return anchorKey({ ...anchor, ...digitless('name', anchor.name), ...digitless('text', anchor.text), ...digitless('value', anchor.value) });
}

function digitless(field: 'name' | 'text' | 'value', value: string | undefined): Partial<TraceTargetDescriptor> {
  return value === undefined ? {} : { [field]: value.replace(/\d+/g, '#') };
}

function isAlert(anchor: TraceTargetDescriptor): boolean {
  return anchor.role !== undefined && ALERT_ROLES.has(anchor.role);
}

const VOLATILE_SPANS: readonly RegExp[] = VOLATILE_TEXT.map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));

/**
 * An alert with its volatile parts read as one placeholder each: `Session
 * expires at 17:42` and `Session expires at 17:45` are the same alert, which
 * a replay must neither miss nor mistake for one the recording never saw.
 */
function alertShape(anchor: TraceTargetDescriptor): TraceTargetDescriptor {
  return mapLabels(anchor, (text) => VOLATILE_SPANS.reduce((masked, span) => masked.replace(span, '#'), text));
}

/** Mask labels only. Values and control states still have to match exactly. */
function mapLabels(anchor: TraceTargetDescriptor, mask: (text: string) => string): TraceTargetDescriptor {
  return {
    ...anchor,
    ...(anchor.name === undefined ? {} : { name: mask(anchor.name) }),
    ...(anchor.text === undefined ? {} : { text: mask(anchor.text) }),
  };
}

/** What kept a recorded end state from holding on a fresh observation (`deltaMismatch`), anchor by anchor. */
export interface DeltaMismatch {
  /** Appeared anchors no node matches. */
  readonly missing: readonly TraceTargetDescriptor[];
  /** Gone anchors some node still matches. */
  readonly present: readonly TraceTargetDescriptor[];
  /** Alerts on screen that were not there before and the recording never saw appear. */
  readonly unrecordedAlerts: readonly TraceTargetDescriptor[];
}

/**
 * The anchors that keep the recorded end state from holding on a fresh
 * observation, or undefined when it holds. It holds with every appeared
 * anchor present (some tier of it, `descriptorTiers`, so a test id
 * that churned per render is forgiven when the remaining fields still
 * identify the node, equal on every anchor field and state), no gone anchor
 * present, and no alert on screen that was not on `beforeNodes` and is not
 * one the recording saw appear. Two nodes matching one anchor are the effect
 * twice over, not an ambiguity. The report names the anchors that failed,
 * not the first ones recorded, so it says which part of the outcome did not
 * happen again.
 */
export function deltaMismatch(
  delta: RecordedDelta,
  nodes: ReadonlyMap<string, RedactedNode>,
  beforeNodes: ReadonlyMap<string, RedactedNode>,
): DeltaMismatch | undefined {
  const live = projectAnchors(nodes);
  const appeared = delta.endAnchors ?? [];
  const appearedIn = appearanceMatcher(delta);
  const missing = appeared.filter((anchor) => !appearedIn(anchor, live));
  const present = (delta.goneAnchors ?? []).filter((anchor) => anchorIn(anchor, live));
  const before = projectAnchors(beforeNodes).filter((anchor) => isAlert(anchor.descriptor));
  const unrecordedAlerts = live
    .filter(
      (anchor) =>
        isAlert(anchor.descriptor) &&
        !before.some((earlier) => anchorIn(anchor.descriptor, [earlier])) &&
        !appeared.some((recorded) => appearedIn(recorded, [anchor])),
    )
    .map((anchor) => anchor.descriptor);
  return missing.length === 0 && present.length === 0 && unrecordedAlerts.length === 0 ? undefined : { missing, present, unrecordedAlerts };
}

/**
 * Whether the replay itself produced some of the recorded delta, measured
 * from `baselineNodes`, the first screen the replay saw on the route it
 * ended on: an anchor that appeared was absent there, or a gone one was
 * there. Without that, every check `deltaMismatch` makes could have held before
 * the actions that should have produced it: the screen already read the
 * outcome, and nothing the replay did is proven to have done anything. A
 * recording with no delta at all is never evidence. Undefined `baselineNodes`
 * means the replay saw no screen on that route before its last action, so
 * that action moved the route, which is the evidence.
 *
 * A control one of the trace's own actions targeted (`inputTargets`) that
 * shows on both sides of the delta, a field typed into or a switch flipped,
 * echoes the input: the replay typed, so the value is there, whatever the
 * step was for. Such echoes are evidence only when the delta holds nothing
 * else; otherwise the rest of the delta must have moved, so a subscribe
 * form typed into on a page that already read "You're subscribed" proves
 * nothing.
 */
export function deltaEvidenced(
  delta: RecordedDelta,
  baselineNodes: ReadonlyMap<string, RedactedNode> | undefined,
  inputTargets: readonly TraceTargetDescriptor[],
): boolean {
  if (baselineNodes === undefined) return true;
  const appeared = delta.endAnchors ?? [];
  const gone = delta.goneAnchors ?? [];
  const targets = new Set(inputTargets.map(identityKey));
  const changed = new Set(appeared.map(identityKey).filter((key) => gone.some((anchor) => identityKey(anchor) === key)));
  const echoes = (anchor: TraceTargetDescriptor) => changed.has(identityKey(anchor)) && targets.has(identityKey(anchor));
  const outcome = [...appeared, ...gone].some((anchor) => !echoes(anchor));
  const counted = (anchor: TraceTargetDescriptor) => !outcome || !echoes(anchor);
  const baseline = projectAnchors(baselineNodes);
  const appearedIn = appearanceMatcher(delta);
  return (
    appeared.some((anchor) => counted(anchor) && !appearedIn(anchor, baseline)) ||
    gone.some((anchor) => counted(anchor) && anchorIn(anchor, baseline))
  );
}

/** A control's key without what a step sets on it, its value and states: the same control before and after. */
function identityKey(descriptor: TraceTargetDescriptor): string {
  const { value: _value, states: _states, ...control } = descriptor;
  return anchorKey(control);
}

/**
 * Whether a recorded anchor is on screen, on every tier but a test id shape
 * (`descriptorTiers`): a vanished anchor stays exact, as entries recorded
 * beside siblings of its shape expect.
 */
function anchorIn(anchor: TraceTargetDescriptor, nodes: readonly AnchorNode[]): boolean {
  return anchorOnTiers(anchor, nodes, (tier) => tier.kind !== 'shape');
}

/** The baseline and final screen must agree on what counts as the same result. */
function appearanceMatcher(delta: RecordedDelta) {
  const destination = delta.startPath !== undefined && delta.endPath !== undefined && !sameRoute(delta.startPath, delta.endPath, 'exact');
  return (anchor: TraceTargetDescriptor, nodes: readonly AnchorNode[]) => anchorOnTiers(anchor, nodes, () => true, destination);
}

/**
 * Whether some tier of a recorded anchor that `tried` admits equals some
 * projected node on every anchor field, and on its value and states exactly:
 * an empty field is not the field filled in, nor an unchecked switch the
 * switch turned on. An alert is compared by its shape (`alertShape`).
 */
function anchorOnTiers(
  anchor: TraceTargetDescriptor,
  nodes: readonly AnchorNode[],
  tried: (tier: DescriptorTier) => boolean,
  destination = false,
): boolean {
  const states = statesKey(anchor.states);
  const maskDisplay = destination && anchorTexts(anchor).some(isDisplayData) && !isOutcome(anchor, true);
  const shape = (descriptor: TraceTargetDescriptor) => {
    if (isAlert(anchor)) return alertShape(descriptor);
    return maskDisplay ? mapLabels(descriptor, displayText) : descriptor;
  };
  return descriptorTiers(anchor).some(
    (tier) =>
      tried(tier) &&
      nodes.some((node) => {
        const view = tierView(tier, node.descriptor);
        return (
          view !== undefined &&
          node.descriptor.value === anchor.value &&
          statesKey(node.descriptor.states) === states &&
          fieldsEqual(shape(tier.descriptor), shape(view), ANCHOR_FIELDS)
        );
      }),
  );
}

/**
 * Anchor projections per observation: a replay checks the same end screen
 * once per poll and the start screen for every check, while the projection
 * of a node is a pure function of the node.
 */
const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly AnchorNode[]>();

/** Every node of an observation that can serve as an anchor, in document order. */
function projectAnchors(nodes: ReadonlyMap<string, RedactedNode>): readonly AnchorNode[] {
  const cached = projections.get(nodes);
  if (cached !== undefined) return cached;
  const anchors: AnchorNode[] = [];
  for (const node of nodes.values()) {
    const descriptor = anchorDescriptor(node);
    if (descriptor === undefined) continue;
    const key = anchorKey(descriptor);
    anchors.push({ descriptor, key, leaf: node.children === undefined || node.children.length === 0 });
  }
  projections.set(nodes, anchors);
  return anchors;
}

/** One node's anchor projection, or undefined when it could identify nothing. */
function anchorDescriptor(node: RedactedNode): TraceTargetDescriptor | undefined {
  const described = describeTarget(node);
  if (described === undefined || descriptorTiers(described).length === 0) return undefined;
  const { selector: _selector, ...anchor } = described;
  const states: TraceAnchorState[] = TRACE_ANCHOR_STATES.filter((state) => node.states?.[state] === true);
  const value = node.value === undefined || node.states?.secure === true ? '' : collapseText(node.value);
  return {
    ...anchor,
    ...(value === '' ? {} : { value: bound(value, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(states.length === 0 ? {} : { states }),
  };
}

function statesKey(states: readonly TraceAnchorState[] | undefined): string {
  return states === undefined ? '' : states.join(',');
}

/**
 * Set key for one descriptor: its loosest identifying tier over the anchor
 * fields, in fixed order, and its states. Keying on the semantic tier
 * whenever it identifies the node means an app that mints test ids per
 * render cannot make every unchanged control look new after a re-render and
 * crowd the real effect out of the capped list; a node only a test id
 * identifies keeps it, as its shape when minted. The states make a control
 * that changed state a node of the delta on both sides: the switch as it
 * was, gone, and as it is, appeared; the value does the same for a field
 * typed into.
 */
function anchorKey(descriptor: TraceTargetDescriptor): string {
  const tiers = descriptorTiers(isAlert(descriptor) ? alertShape(descriptor) : descriptor);
  const loosest = tiers[tiers.length - 1]?.descriptor ?? descriptor;
  return JSON.stringify([...ANCHOR_FIELDS.map((field) => loosest[field]), descriptor.value, statesKey(descriptor.states)]);
}
