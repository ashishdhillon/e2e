/** StepTraceSession: store resilience, staging anchors, replay postconditions, the write-side decision. */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleStagedTraces, type AgentCacheContext, type ClaimedKey } from '@e2e-dev/core/lib/cache/context';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import { recordedProvenance } from '@e2e-dev/core/lib/cache/recorder';
import { StoredRecordings } from '@e2e-dev/core/lib/cache/rekeyed';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import { buildTraceEntry, MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace, type DerivedReason, type TraceEntry } from '@e2e-dev/core/lib/cache/trace';
import { failedStepOutcome, recordedVerdictOf, StepTraceSession, type StepCacheHost, type StepCacheOptions } from '@e2e-dev/core/lib/agent/step-cache';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import type { ExecutorActions } from '@e2e-dev/core/lib/agent/executor';
import type { SettleMode } from '@e2e-dev/core/lib/agent/settle-policy';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { redacted, redactedNodes } from '../helpers/redacted.ts';
import type { JsonValue } from '@e2e-dev/core/lib/types';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';

const savedMarker: SemanticNode = {
  ref: { id: 'm1', revision: 'r1' },
  role: 'status',
  name: 'Marker',
  text: 'saved',
};
const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };

function nodeMap(list: readonly SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

/** The step every session here runs, as an entry records it. */
const exampleStep = {
  testId: 'tests/example.e2e.ts::step',
  targetId: 'web',
  instructionDigest: instructionDigest('open billing'),
  paramsDigest: paramsDigest(undefined),
  callIndex: 0,
  agent: 'default',
} as const;

/** The key context the example step's claims carry. */
const exampleContext = {
  cacheSchema: 'trace-1',
  policyVersion: 'conservative/6',
  project: 'p'.repeat(64),
  platform: 'web',
  engineName: 'web',
  engineVersion: '0.11',
  appIdentity: 'a'.repeat(64),
  agentContextDigest: 'c'.repeat(64),
} as const;

/** A claim of `keyHash` for the example step. */
function claimedKey(keyHash: string): ClaimedKey {
  return { keyHash, context: exampleContext, step: exampleStep };
}

function fakeContext(read: AgentCacheContext['store']['read']): AgentCacheContext {
  return {
    mode: 'read-write',
    store: {
      writable: true,
      read,
      write: async () => undefined,
    },
    replayEligible: true,
    strict: false,
    claimKey: () => claimedKey('a'.repeat(64)),
    staged: [],
  };
}

/**
 * A host whose location reads come from `paths` in order (undefined once
 * exhausted) and whose screens come from `screens` in order, the last one
 * repeating.
 */
function makeHost(
  paths: (string | undefined)[],
  screens: (readonly SemanticNode[])[] = [[]],
): StepCacheHost {
  const nextScreen = async () => {
    const path = paths.shift();
    return {
      kind: 'semantic' as const,
      nodes: nodeMap((screens.length > 1 ? screens.shift() : screens[0]) ?? []),
      viewport: { width: 1280, height: 720 },
      ...(path === undefined ? {} : { path }),
    };
  };
  return {
    observe: nextScreen,
    actions: { navigate: async () => undefined } as unknown as ExecutorActions,
    callTool: async () => ({ status: 'failed', why: 'no project tools' }),
    signal: new AbortController().signal,
    // Short enough that a missing anchor is not waited for across the backoff.
    remainingMs: () => 50,
    traceEligible: true,
    replaying: () => undefined,
  };
}

function makeSession(cache: AgentCacheContext, host: StepCacheHost, overrides: Partial<StepCacheOptions> = {}): StepTraceSession {
  return new StepTraceSession(host, {
    cache,
    instruction: 'open billing',
    params: undefined,
    templates: [],
    executor: { name: 'test' },
    agent: { name: 'default', context: undefined },
    redact: (text) => text,
    redactCut: (text) => text,
    maxActions: 25,
    step: { index: 1, firstCheck: 2, completionOrder: 1 },
    ...overrides,
  });
}

/** A session whose host's grammar records into it, as the real dispatch's does. */
function recordingSession(
  cache: AgentCacheContext,
  paths: (string | undefined)[],
  screens: (readonly SemanticNode[])[] = [[]],
): StepTraceSession {
  let session: StepTraceSession | undefined;
  const host: StepCacheHost = {
    ...makeHost(paths, screens),
    actions: {
      navigate: async (url: string) => session?.record({ name: 'navigate', url }),
    } as unknown as ExecutorActions,
  };
  session = makeSession(cache, host);
  return session;
}

const noEntry = fakeContext(async () => {
  throw new Error('no entry');
});

/** What the executor costs between the hand-off and its verdict: a model call and its looks. */
const EXECUTOR_TURN_MS = 4_000;

/** Margin added to a measured end wait in `step-cache.ts`. */
const END_WAIT_MARGIN_MS = 10_000;

/** Room for staging's own read and timer rounding. */
const SETTLED_READ_MS = 2_000;

/** The recording a staged entry would write; an entry staged to keep fails the test. */
function stagedTrace(context: AgentCacheContext, index = 0): ActionTrace {
  const staged = context.staged[index];
  if (staged?.kind !== 'write') throw new Error(`expected a staged write at ${String(index)}, got ${staged?.kind ?? 'nothing'}`);
  return staged.trace;
}

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('recordedVerdictOf', () => {
  it('keeps only the recorded verdict of a replay summary, even one that mentions a verdict itself', async () => {
    const context = entryContext({ summary: 'saw "recorded verdict: none" in the log' });
    const session = makeSession(context, makeHost(['/pricing', '/customers#top']));
    const verdict = await session.begin();
    expect(recordedVerdictOf(verdict!.summary!)).toBe('saw "recorded verdict: none" in the log');
  });
});

describe('failedStepOutcome', () => {
  it('classifies cancellations and unreachable models as no-verdict, and every other failure as failed', () => {
    for (const code of ['CANCELLED', 'MODEL_PROVIDER_FAILED', 'MODEL_UNAVAILABLE'] as const) {
      expect(failedStepOutcome(new AgentError(code, 'x'))).toBe('no-verdict');
    }
    for (const code of ['ASSERTION_FAILED', 'STEP_TIMEOUT', 'MODEL_OUTPUT_INVALID', 'CONTEXT_OVERFLOW', 'APP_UNREACHABLE', 'MODEL_REFUSED'] as const) {
      expect(failedStepOutcome(new AgentError(code, 'x'))).toBe('failed');
    }
    expect(failedStepOutcome(new Error('MODEL_PROVIDER_FAILED'))).toBe('failed');
  });
});

describe('StepTraceSession', () => {
  it('does not replay or stage after an observation loses semantic evidence', async () => {
    const cache = entryContext({});
    let eligible = true;
    let captures = 0;
    let actions = 0;
    const host = makeHost(['/pricing']);
    const session = makeSession(cache, {
      ...host,
      get traceEligible() { return eligible; },
      observe: async () => { captures += 1; eligible = false; return { kind: 'pixels', path: '/pricing', viewport: { width: 1280, height: 720 } }; },
      actions: { navigate: async () => { actions += 1; } } as unknown as ExecutorActions,
    });
    expect(await session.begin()).toBeUndefined();
    expect(session.cacheInfo?.mode).toBe('missed');
    expect(actions).toBe(0);
    expect(captures).toBe(1);
    session.record({ name: 'navigate', url: '/customers' });
    await session.conclude('passed', 'read screenshot');
    expect(cache.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
  });

  it('never stages a passing step after missing semantics, and hands off mid-replay if an action loses semantics', async () => {
    const missCache = fakeContext(async () => ({ status: 'miss' }));
    let liveEligible = true;
    const liveSession = makeSession(missCache, { ...makeHost(['/start', '/end']), get traceEligible() { return liveEligible; } });
    await liveSession.begin();
    liveSession.record({ name: 'navigate', url: '/end' });
    liveEligible = false;
    await liveSession.conclude('passed', 'finished from pixels');
    expect(missCache.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    const replayCache = entryContext({ actions: [
      { name: 'navigate', url: '/first', summary: 'opened first' },
      { name: 'navigate', url: '/second', summary: 'opened second' },
    ] });
    let replayEligible = true;
    const visited: string[] = [];
    const replaySession = makeSession(replayCache, {
      ...makeHost(['/start']),
      get traceEligible() { return replayEligible; },
      actions: { navigate: async (url: string) => { visited.push(url); replayEligible = false; } } as unknown as ExecutorActions,
    });
    expect(await replaySession.begin()).toBeUndefined();
    expect(visited).toEqual(['/first']);
    expect(replaySession.replayedPrefix?.replayedActions).toEqual(['opened first']);
    await replaySession.conclude('passed', 'finished from pixels');
    expect(replayCache.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
  });

  it('degrades rejecting store reads and malformed hits to invalid-entry misses instead of failing the step', async () => {
    const outage = makeSession(fakeContext(async () => { throw new Error('redis connection refused'); }), makeHost(['/']));
    await expect(outage.begin()).resolves.toBeUndefined();
    expect(outage.cacheInfo).toEqual({ mode: 'missed', reason: 'invalid-entry', replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64) });
    expect(outage.replayedPrefix).toBeUndefined();

    const malformed = { schemaVersion: 'trace-1', payload: { actions: 'not a list' } } as unknown as TraceEntry;
    const badHit = makeSession(fakeContext(async () => ({ status: 'hit', entry: malformed, bytes: 1 })), makeHost(['/']));
    await expect(badHit.begin()).resolves.toBeUndefined();
    expect(badHit.cacheInfo).toEqual({ mode: 'missed', reason: 'invalid-entry', replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64) });
  });

  it('misses retry attempts without reading the store, and misses truncated entries without replaying', async () => {
    let reads = 0;
    const retry = makeSession(
      { ...fakeContext(async () => { reads += 1; return { status: 'miss' }; }), replayEligible: false },
      makeHost(['/']),
    );
    await expect(retry.begin()).resolves.toBeUndefined();
    expect(reads).toBe(0);
    expect(retry.cacheInfo).toEqual({ mode: 'missed', reason: 'retry', replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64) });
    expect(retry.replayedPrefix).toBeUndefined();

    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const truncated = entryContext({ actions: Array.from({ length: 50 }, () => tapUpgrade), startPath: '/pricing', truncated: true });
    let taps = 0;
    const truncatedSession = makeSession(truncated, {
      ...makeHost(['/pricing']),
      actions: { tap: async () => { taps += 1; } } as unknown as ExecutorActions,
    });
    await expect(truncatedSession.begin()).resolves.toBeUndefined();
    expect(taps).toBe(0);
    expect(truncatedSession.replayedPrefix).toBeUndefined();
    expect(truncatedSession.cacheInfo).toEqual({ mode: 'missed', reason: 'truncated', replayedActions: 0, totalActions: 50, entry: 'a'.repeat(64) });
  });

  it('never stages a trace with no start anchor unless it opens with navigate', async () => {
    const unanchored = fakeContext(noEntry.store.read);
    const withheld = makeSession(unanchored, makeHost([]));
    await withheld.begin();
    withheld.record({ name: 'tap', node: redacted({ ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Upgrade' }) });
    await withheld.conclude('passed', 'passed');
    expect(unanchored.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    const anchored = fakeContext(noEntry.store.read);
    const staged = makeSession(anchored, makeHost([], [[], [savedMarker]]));
    await staged.begin();
    staged.record({ name: 'navigate', url: '/billing' });
    await staged.conclude('passed', 'passed');
    expect(anchored.staged).toHaveLength(1);
    expect(stagedTrace(anchored).startPath).toBeUndefined();
  });

  it('takes no unchanged node for the delta when a secret registered after the starting screen masks it', async () => {
    const context = fakeContext(noEntry.store.read);
    const ledger = new SecretLedger();
    const status: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'status', name: 'Code token-2718-value' };
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save marker' };
    const screens = [[status, button], [status, button, savedMarker]];
    const host: StepCacheHost = {
      ...makeHost(['/storage', '/storage']),
      observe: async () => ({
        kind: 'semantic' as const,
        nodes: redactedNodes((screens.length > 1 ? screens.shift() : screens[0]) ?? [], ledger),
        viewport: { width: 1280, height: 720 },
        path: '/storage',
      }),
    };
    const session = makeSession(context, host, { redact: ledger.redact, redactCut: ledger.redactCut });
    await session.begin();
    ledger.register('token', 'token-2718-value');
    session.record({ name: 'tap', node: redacted(button, ledger) });
    await session.conclude('passed', 'saved the marker');
    expect(stagedTrace(context).endAnchors).toEqual([savedAnchor]);
  });

  it('stages appeared deltas, route-moved screens, and removal-only goneAnchors', async () => {
    const heading: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'heading', name: 'Storage' };
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save marker' };
    const samePage = fakeContext(noEntry.store.read);
    const samePageSession = makeSession(
      samePage,
      makeHost(
        ['/storage', '/storage'],
        [[heading, button], [{ ...heading, ref: { id: 'h2', revision: 'r2' } }, { ...button, ref: { id: 'b2', revision: 'r2' } }, savedMarker]],
      ),
    );
    await samePageSession.begin();
    samePageSession.record({ name: 'tap', node: redacted({ ...button, ref: { id: 'b', revision: 'r2' } }) });
    await samePageSession.conclude('passed', 'saved the marker');
    expect(stagedTrace(samePage)).toMatchObject({ endAnchors: [savedAnchor], endPath: '/storage' });

    const moved = fakeContext(noEntry.store.read);
    const movedSession = makeSession(moved, makeHost(['/pricing', '/customers?ref=nav'], [[], [savedMarker]]));
    await movedSession.begin();
    movedSession.record({ name: 'navigate', url: '/customers' });
    await movedSession.conclude('passed', 'opened customers');
    expect(stagedTrace(moved)).toMatchObject({ endAnchors: [savedAnchor], endPath: '/customers?ref=nav' });

    const item: SemanticNode = { ref: { id: 'i', revision: 'r1' }, role: 'listitem', name: 'Item A' };
    const del: SemanticNode = { ref: { id: 'd', revision: 'r1' }, role: 'button', name: 'Delete' };
    const removed = fakeContext(noEntry.store.read);
    const removedSession = makeSession(removed, makeHost(['/items', '/items'], [[item, del], [del]]));
    await removedSession.begin();
    removedSession.record({ name: 'tap', node: redacted(del) });
    await removedSession.conclude('passed', 'deleted');
    expect(stagedTrace(removed)).toMatchObject({ goneAnchors: [{ role: 'listitem', name: 'Item A' }] });
    expect(stagedTrace(removed).endAnchors).toBeUndefined();
  });

  it('keys on the params with each unique() value as a placeholder, stages the recording with the slot, and fills it from the next call', async () => {
    const keyed: JsonValue[] = [];
    const recording: AgentCacheContext = {
      ...fakeContext(noEntry.store.read),
      claimKey: (_kind, _instruction, params) => {
        keyed.push(params ?? null);
        return claimedKey('a'.repeat(64));
      },
    };
    const first = makeSession(recording, makeHost(['/companies', '/companies/E2E-abc']), {
      params: { name: 'E2E-abc', plan: 'pro' },
      templates: [{ pointer: '/name', value: 'E2E-abc' }],
    });
    await first.begin();
    first.record({ name: 'navigate', url: '/companies/new?name=E2E-abc' });
    await first.conclude('passed', 'created E2E-abc on the pro plan');
    expect(keyed).toEqual([{ name: '{{param:/name}}', plan: 'pro' }]);
    const staged = stagedTrace(recording);
    expect(staged.actions[0]).toMatchObject({ url: '/companies/new?name={{param:/name}}' });
    expect(staged.summary).toBe('created E2E-abc on the pro plan');

    const replayed: AgentCacheContext = {
      ...entryContext(staged),
      claimKey: (_kind, _instruction, params) => {
        keyed.push(params ?? null);
        return claimedKey('a'.repeat(64));
      },
    };
    const second = makeSession(replayed, makeHost(['/companies', '/companies/E2E-xyz']), {
      params: { name: 'E2E-xyz', plan: 'pro' },
      templates: [{ pointer: '/name', value: 'E2E-xyz' }],
    });
    const verdict = await second.begin();
    expect(verdict?.summary).toContain('recorded verdict: created E2E-abc on the pro plan');
    expect(keyed[1]).toEqual(keyed[0]);

    // A call that did not mark the param cannot fill the slot: a miss, never a literal placeholder on screen.
    const unmarked = makeSession(entryContext(staged), makeHost(['/companies']), { params: { name: 'E2E-xyz', plan: 'pro' } });
    expect(await unmarked.begin()).toBeUndefined();
    expect(unmarked.cacheInfo).toMatchObject({ mode: 'missed' });
  });

  it('records nothing when a unique() value is spelled by another param, and says so in the step detail', async () => {
    const context = fakeContext(noEntry.store.read);
    const session = makeSession(context, makeHost(['/reminders', '/reminders/7']), {
      params: { title: 'Daily', frequency: 'Daily' },
      templates: [{ pointer: '/title', value: 'Daily' }],
    });
    await session.begin();
    session.record({ name: 'navigate', url: '/reminders/new?title=Daily&frequency=Daily' });
    await session.conclude('passed', 'created the Daily reminder');
    expect(context.staged).toEqual([]);
    expect(session.cacheInfo).toMatchObject({ mode: 'missed', notRecorded: 'param-collision' });

    const clean = fakeContext(noEntry.store.read);
    const other = makeSession(clean, makeHost(['/reminders', '/reminders/8']), {
      params: { title: 'Water plants', frequency: 'Daily' },
      templates: [{ pointer: '/title', value: 'Water plants' }],
    });
    await other.begin();
    other.record({ name: 'navigate', url: '/reminders/new?title=Water+plants&frequency=Daily' });
    await other.conclude('passed', 'created the reminder');
    expect(stagedTrace(clean).actions[0]).toMatchObject({ url: '/reminders/new?title={{param:/title|form}}&frequency=Daily' });
    expect(other.cacheInfo).not.toHaveProperty('notRecorded');
  });

  it('refuses to tap Submit on a different mobile order', async () => {
    const step = 'com.acme.app / Order #100';
    const other = 'com.acme.app / Order #101';
    const target = { role: 'button', name: 'Submit' };
    const tap = vi.fn(async () => undefined);
    const start = makeSession(entryContext({ actions: [{ name: 'tap', summary: 'tap Submit', target }], startPath: step }), {
      ...makeHost([other], [[{ ...target, ref: { id: 's', revision: 'r1' } }]]),
      actions: { tap } as unknown as ExecutorActions,
    });
    expect(await start.begin()).toBeUndefined();
    expect(start.cacheInfo).toMatchObject({ mode: 'missed', reason: 'wrong-context' });
    expect(tap).not.toHaveBeenCalled();
  });

  it('records a title-only move between orders and refuses a replay that stays on the first order', async () => {
    const first = 'com.acme.app / Order #100';
    const second = 'com.acme.app / Order #101';
    const recorded = fakeContext(async () => ({ status: 'miss' }));
    const session = recordingSession(recorded, [first, second]);
    await session.begin();
    session.record({ name: 'back' });
    await session.conclude('passed', 'returned to the first purchase');
    const trace = stagedTrace(recorded);
    for (const destination of [second, first, 'com.acme.app / Order #102']) {
      const replay = makeSession(entryContext(trace), {
        ...makeHost([first, destination]),
        actions: { back: async () => undefined } as unknown as ExecutorActions,
      });
      expect((await replay.begin())?.status, destination).toBe(destination === second ? 'passed' : undefined);
      if (destination !== second) expect(replay.replayedPrefix?.stopReason).toBe('end-mismatch');
    }
  });

  it('requires the order named by the instruction, target or numeric parameter', async () => {
    const startPath = 'com.acme.app / Orders';
    const endPath = 'com.acme.app / Order #00100';
    for (const [instruction, name, params] of [
      ['Open order 00100', 'Open', undefined],
      ['Open the selected order', 'Order #00100', undefined],
      ['Open the specified order', 'Open', { order: 100 }],
    ] as const) {
      const target = { role: 'button', name };
      const cache = entryContext({ startPath, endPath, actions: [{ name: 'tap', summary: 'tap order', target }] });
      const session = makeSession(cache, {
        ...makeHost([startPath, 'com.acme.app / Order #00101'], [[{ ...target, ref: { id: 's', revision: 'r1' } }], []]),
        actions: { tap: async () => undefined } as unknown as ExecutorActions,
      }, { instruction, params });
      expect(await session.begin(), instruction).toBeUndefined();
      expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
    }
  });

  it('self-finalizes on a minted-id route match, and refuses non-matching end routes even when anchors match', async () => {
    const minted = makeSession(entryContext({ endPath: '/projects/95488a620f65', endAnchors: [savedAnchor] }), makeHost(['/pricing', '/projects/0c1d2e3f4a5b'], [[], [savedMarker]]));
    expect((await minted.begin())?.status).toBe('passed');
    expect(minted.cacheInfo).toMatchObject({ mode: 'self-finalized' });

    const order = entryContext({ endPath: 'com.acme.app / Order #100', endAnchors: [savedAnchor] });
    const session = makeSession(order, makeHost(['com.acme.app / Home', 'com.acme.app / Order #101'], [[], [savedMarker]]));
    expect(await session.begin()).toMatchObject({ status: 'passed' });

    for (const [endPath, livePath] of [
      ['/projects/95488a620f65', '/customers'],
      ['/products/summer-sneaker', '/products/winter-boot'],
      ['/task?mode=safe', '/task?mode=unsafe'],
      ['com.acme.app / CheckoutStep100', 'com.acme.app / CheckoutStep101'],
    ] as const) {
      const mismatched = makeSession(entryContext({ endPath, endAnchors: [savedAnchor] }), makeHost(['/pricing', livePath], [[], [savedMarker]]));
      expect(await mismatched.begin(), `${endPath} vs ${livePath}`).toBeUndefined();
      expect(mismatched.replayedPrefix?.stopReason).toBe('end-mismatch');
      expect(mismatched.cacheInfo?.mode).toBe('agent-concluded');
    }
  });

  it('refuses to self-finalize on missing, lingering, or unrecorded-alert anchors and names the failing ones in detail', async () => {
    const announcer = { role: 'alert', name: 'Acme Notes' };
    const declined: SemanticNode = { ref: { id: 'd1', revision: 'r1' }, role: 'alert', name: 'Card declined' };

    const missing = makeSession(entryContext({ endPath: '/customers', endAnchors: [announcer, savedAnchor] }), makeHost(['/pricing', '/customers'], [[], [savedMarker]]));
    expect(await missing.begin()).toBeUndefined();
    expect(missing.replayedPrefix).toMatchObject({ stopReason: 'end-mismatch', replayedActions: ['navigate to "/customers"'] });
    expect(missing.cacheInfo).toEqual({
      mode: 'agent-concluded',
      reason: 'end-mismatch',
      replayedActions: 1,
      totalActions: 1,
      entry: 'a'.repeat(64),
      detail: 'every recorded action ran, but the recorded end state did not show on /customers: missing alert "Acme Notes"',
    });

    const raised = makeSession(entryContext({ endPath: '/customers', endAnchors: [savedAnchor] }), makeHost(['/pricing', '/customers'], [[], [savedMarker, declined]]));
    expect(await raised.begin()).toBeUndefined();
    expect(raised.cacheInfo).toMatchObject({
      reason: 'end-mismatch',
      detail: 'every recorded action ran, but the recorded end state did not show on /customers: unrecorded alert "Card declined"',
    });

    const links = ['Alpha', 'Beta', 'Gamma'].map((name) => ({ role: 'link', name }));
    const kept = makeSession(entryContext({ endPath: '/customers', endAnchors: links, goneAnchors: [savedAnchor] }), makeHost(['/pricing', '/customers'], [[], [savedMarker]]));
    expect(await kept.begin()).toBeUndefined();
    expect(kept.cacheInfo).toMatchObject({
      detail: 'every recorded action ran, but the recorded end state did not show on /customers: missing link "Alpha" and link "Beta" (+1 more), still showing status "Marker" text="saved"',
    });
  });

  it('distinguishes an already-showing outcome from a recording with no delta, and self-finalizes when the delta occurred', async () => {
    const already = makeSession(entryContext({ endPath: '/customers', endAnchors: [savedAnchor] }), makeHost(['/customers', '/customers'], [[savedMarker]]));
    expect(await already.begin()).toBeUndefined();
    expect(already.cacheInfo).toMatchObject({
      reason: 'end-mismatch',
      detail: 'every recorded action ran, but the recorded outcome already showed on /customers before the replay acted there, so nothing proves the replay produced it',
    });

    const noDelta = makeSession(entryContext({ endPath: '/customers' }), makeHost(['/customers', '/customers'], [[savedMarker]]));
    expect(await noDelta.begin()).toBeUndefined();
    expect(noDelta.cacheInfo).toMatchObject({
      reason: 'end-mismatch',
      detail: 'every recorded action ran, but the recorded end state did not show on /customers',
    });

    const draft: SemanticNode = { ref: { id: 'd', revision: 'r1' }, role: 'status', name: 'Marker', text: 'draft' };
    const submit: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'button', name: 'Submit' };
    const host = makeHost(['/form', '/form'], [[submit, draft], [submit, savedMarker]]);
    const produced = makeSession(
      entryContext({
        actions: [{ name: 'tap', summary: 'tap button "Submit"', target: { role: 'button', name: 'Submit' } }],
        startPath: '/form',
        endPath: '/form',
        endAnchors: [savedAnchor],
        goneAnchors: [{ role: 'status', name: 'Marker', text: 'draft' }],
      }),
      { ...host, actions: { tap: async () => undefined } as unknown as ExecutorActions },
    );
    expect((await produced.begin())?.status).toBe('passed');
    expect(produced.cacheInfo?.mode).toBe('self-finalized');
  });

  it('heals stale anchors when the executor settled an end-mismatch without acting, or only called a read-only tool', async () => {
    const noAction = entryContext({ endPath: '/customers', endAnchors: [savedAnchor] });
    const settled = recordingSession(noAction, ['/pricing', '/customers', '/customers']);
    await settled.begin();
    expect(settled.replayedPrefix?.stopReason).toBe('end-mismatch');
    await settled.conclude('passed', 'the customers page is open');
    expect(stagedTrace(noAction).actions.map((action) => action.name)).toEqual(['navigate']);

    for (const [completed, recorded] of [
      [undefined, 'tool'],
      [{ tool: 'read_status', input: {}, output: { saved: true } }, 'callTool'],
    ] as const) {
      const withTool = entryContext({ endPath: '/customers', endAnchors: [savedAnchor] });
      const session = recordingSession(withTool, ['/pricing', '/customers', '/customers']);
      await session.begin();
      session.recordToolCall('read_status', completed);
      await session.conclude('passed', 'the customers page is open');
      expect(stagedTrace(withTool).actions.map((action) => action.name)).toEqual(['navigate', recorded]);
    }
  });

  it('learns the recurring anchors on a no-action hand-off and finishes the next replay without the agent', async () => {
    const heading = { role: 'heading', name: 'Customers' };
    const list = (name: string): SemanticNode[] => [
      { ref: { id: 'title', revision: 'r1' }, ...heading },
      { ref: { id: 'customer', revision: 'r1' }, role: 'text', text: name },
    ];
    const recorded = fakeContext(async () => ({ status: 'miss' }));
    const first = recordingSession(recorded, ['/pricing', '/customers'], [[], list('Alice Smith')]);
    await first.begin();
    first.record({ name: 'navigate', url: '/customers' });
    await first.conclude('passed', 'opened customers');
    expect(stagedTrace(recorded).endAnchors).toEqual([heading, { role: 'text', text: 'Alice Smith' }]);

    const healed = entryContext(stagedTrace(recorded));
    const second = recordingSession(healed, ['/pricing', '/customers', '/customers'], [[], list('Bob Jones')]);
    expect(await second.begin()).toBeUndefined();
    expect(second.replayedPrefix?.stopReason).toBe('end-mismatch');
    await second.conclude('passed', 'customers already open');
    expect(stagedTrace(healed).endAnchors).toEqual([heading]);

    const third = recordingSession(entryContext(stagedTrace(healed)), ['/pricing', '/customers'], [[], list('Carol Lee')]);
    expect(await third.begin()).toMatchObject({ status: 'passed' });
    expect(third.cacheInfo?.mode).toBe('self-finalized');
    const wrong = recordingSession(entryContext(stagedTrace(healed)), ['/pricing', '/customers'], [[], list('Carol Lee').slice(1)]);
    expect(await wrong.begin()).toBeUndefined();
    expect(wrong.replayedPrefix?.stopReason).toBe('end-mismatch');
  });

  it('requires the fresh result unless navigation alone can verify a changing list row', async () => {
    for (const [start, role, old, text] of [
      ['/customers', 'listitem', 'Alice', 'Bob'],
      ['/pricing', 'listitem', 'Alice', 'Bob'],
      ['/pricing', 'text', 'Imported', 'Saved'],
    ] as const) {
      const fresh = { role, text };
      const row = { ref: { id: 'row', revision: 'r1' }, ...fresh };
      const context = entryContext({ endPath: '/customers', endAnchors: [{ role, text: old }] });
      const session = recordingSession(context, [start, '/customers', '/customers'], [[], [row]]);
      await session.begin();
      expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
      await session.conclude('passed', 'customers imported');
      const trace = stagedTrace(context);
      expect(trace.endAnchors).toEqual(start === '/pricing' && role === 'listitem' ? undefined : [fresh]);
      const unchanged = recordingSession(entryContext(trace), ['/customers', '/customers'], [[]]);
      expect(await unchanged.begin()).toBeUndefined();
      expect(unchanged.replayedPrefix?.stopReason).toBe('end-mismatch');
    }
  });

  it('re-records no longer end wait than the entry it healed', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    let endWaitMs = 200;
    const recorded = [endWaitMs];
    for (let run = 0; run < 3; run += 1) {
      const context = entryContext({ endPath: '/customers', endAnchors: [savedAnchor], endWaitMs });
      let session: StepTraceSession | undefined;
      const paths = ['/pricing', '/customers'];
      let currentPath: string | undefined;
      const host: StepCacheHost = {
        observe: async () => {
          const nextPath = paths.shift();
          if (nextPath !== undefined) currentPath = nextPath;
          return {
            kind: 'semantic',
            nodes: nodeMap([]),
            viewport: { width: 1280, height: 720 },
            ...(currentPath === undefined ? {} : { path: currentPath }),
          };
        },
        actions: { navigate: async (url: string) => session?.record({ name: 'navigate', url }) } as unknown as ExecutorActions,
        signal: new AbortController().signal,
        remainingMs: () => 600_000,
        traceEligible: true,
        replaying: () => undefined,
        callTool: async () => ({ status: 'failed', why: 'no project tools' }),
      };
      session = makeSession(context, host);
      await session.begin();
      expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
      await vi.advanceTimersByTimeAsync(EXECUTOR_TURN_MS);
      await session.conclude('passed', 'the customers page is open');
      endWaitMs = stagedTrace(context).endWaitMs ?? 0;
      recorded.push(endWaitMs);
    }
    for (let index = 2; index < recorded.length; index += 1) {
      expect(recorded[index]!).toBeLessThanOrEqual(recorded[index - 1]!);
    }
    for (const recordedWait of recorded.slice(1)) {
      expect(recordedWait).toBeGreaterThanOrEqual(END_WAIT_MARGIN_MS);
      expect(recordedWait).toBeLessThan(END_WAIT_MARGIN_MS + SETTLED_READ_MS);
    }
  });

  it('keeps app settling time after an executor action following an action-failed hand-off', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const context = entryContext({
      actions: [
        { name: 'navigate', url: '/first', summary: 'opened first' },
        { name: 'navigate', url: '/second', summary: 'opened second' },
      ],
      startPath: '/start',
    });
    let session: StepTraceSession | undefined;
    let replayed = 0;
    const paths = ['/start'];
    const screens: (readonly SemanticNode[])[] = [[], [savedMarker]];
    let currentPath: string | undefined;
    const host: StepCacheHost = {
      observe: async () => {
        const nextPath = paths.shift();
        if (nextPath !== undefined) currentPath = nextPath;
        return {
          kind: 'semantic',
          nodes: nodeMap((screens.length > 1 ? screens.shift() : screens[0]) ?? []),
          viewport: { width: 1280, height: 720 },
          ...(currentPath === undefined ? {} : { path: currentPath }),
        };
      },
      actions: {
        navigate: async (url: string) => {
          replayed += 1;
          if (replayed === 1) session?.record({ name: 'navigate', url });
          else throw new Error('simulated second replay action failure');
        },
      } as unknown as ExecutorActions,
      signal: new AbortController().signal,
      remainingMs: () => 600_000,
      traceEligible: true,
      replaying: () => undefined,
      callTool: async () => ({ status: 'failed', why: 'no project tools' }),
    };
    session = makeSession(context, host);
    await session.begin();
    expect(session.replayedPrefix?.stopReason).toBe('action-failed');
    await vi.advanceTimersByTimeAsync(EXECUTOR_TURN_MS);
    session.record({ name: 'tap', node: redacted({ ref: { id: 'save', revision: 'r2' }, role: 'button', name: 'Save' }) });
    await vi.advanceTimersByTimeAsync(500);
    await session.conclude('passed', 'saved after the hand-off');
    const recordedWait = stagedTrace(context).endWaitMs ?? 0;
    expect(recordedWait).toBeGreaterThan(END_WAIT_MARGIN_MS);
    expect(recordedWait).toBeLessThan(END_WAIT_MARGIN_MS + SETTLED_READ_MS);
  });

  it('evicts (and awaits delete) when the executor repairs after an end-mismatch, including a folded scroll', async () => {
    const deleted: string[] = [];
    const context = entryContext({ endPath: '/customers', endAnchors: [savedAnchor] });
    context.store.delete = async (keyHash) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      deleted.push(keyHash);
    };
    const session = recordingSession(context, ['/pricing', '/customers', '/customers']);
    await session.begin();
    expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
    session.record({ name: 'tap', node: redacted({ ref: { id: 's', revision: 'r2' }, role: 'button', name: 'Save' }) });
    await session.conclude('passed', 'saved after all');
    expect(context.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(deleted).toEqual(['a'.repeat(64)]);

    // A scroll folded into the replayed scroll leaves recordedCount flat, but still counts as a repair.
    const scrollDeleted: string[] = [];
    const scrollCtx = entryContext({
      actions: [{ name: 'scroll', summary: 'scroll down', direction: 'down' }],
      startPath: '/customers',
      endPath: '/customers',
      endAnchors: [savedAnchor],
    });
    scrollCtx.store.delete = async (keyHash) => { scrollDeleted.push(keyHash); };
    let scrollSession: StepTraceSession | undefined;
    let repaired = false;
    const scrollHost: StepCacheHost = {
      ...makeHost([]),
      observe: async () => ({ kind: 'semantic', nodes: nodeMap(repaired ? [savedMarker] : []), viewport: { width: 1280, height: 720 }, path: '/customers' }),
      actions: { scroll: async (direction: 'down') => scrollSession?.record({ name: 'scroll', direction }) } as unknown as ExecutorActions,
    };
    scrollSession = makeSession(scrollCtx, scrollHost);
    await scrollSession.begin();
    expect(scrollSession.replayedPrefix?.stopReason).toBe('end-mismatch');
    scrollSession.record({ name: 'scroll', direction: 'down' });
    repaired = true;
    await scrollSession.conclude('passed', 'saved after scrolling further');
    expect(scrollCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(scrollDeleted).toEqual(['a'.repeat(64)]);
  });

  it('evicts a consumed entry on step failure, never on no-verdict, unconsumed miss, or read-only mode', async () => {
    for (const [label, context, outcome, expected] of [
      ['consumed failed', entryContext({ endPath: '/customers', endAnchors: [savedAnchor] }), 'failed', ['a'.repeat(64)]],
      ['consumed no-verdict', entryContext({ endPath: '/customers', endAnchors: [savedAnchor] }), 'no-verdict', []],
      ['miss failed', fakeContext(async () => ({ status: 'miss' })), 'failed', []],
      ['read-only failed', { ...entryContext({ endPath: '/customers', endAnchors: [savedAnchor] }), mode: 'read-only' as const }, 'failed', []],
    ] as const) {
      const deleted: string[] = [];
      context.store.delete = async (keyHash) => { deleted.push(keyHash); };
      const session = makeSession(context, makeHost(['/pricing', '/customers']));
      await session.begin();
      await session.conclude(outcome, undefined);
      expect(deleted, label).toEqual(expected);
      expect(context.staged.filter((entry) => entry.kind !== 'decided'), label).toHaveLength(0);
    }
  });

  it('does not stage an eviction outcome when deleting a consumed entry rejects', async () => {
    const context = entryContext({ endPath: '/customers', endAnchors: [savedAnchor] });
    context.store.delete = async () => { throw new Error('store unavailable'); };
    const session = makeSession(context, makeHost(['/pricing', '/customers']));
    await session.begin();
    expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
    await expect(session.conclude('failed', undefined)).resolves.toBeUndefined();
    expect(context.staged).toEqual([]);
    const writes = await settleStagedTraces(context, { lastVerifiedStepIndex: -1, implicatesUnconfirmed: true });
    expect(writes.size).toBe(0);
  });

  it('stages nothing when a step changes nothing, and evicts an entry that failed to serve such a pass', async () => {
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Copy link' };
    const missCtx = fakeContext(noEntry.store.read);
    const missSession = makeSession(missCtx, makeHost(['/share', '/share'], [[button]]));
    await missSession.begin();
    missSession.record({ name: 'tap', node: redacted(button) });
    await missSession.conclude('passed', 'copied');
    expect(missCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    let deleted = 0;
    const base = entryContext({ actions: [{ name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } }], startPath: '/form', endAnchors: [savedAnchor] });
    const hitCtx: AgentCacheContext = { ...base, store: { ...base.store, delete: async () => { deleted += 1; } } };
    const save: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save' };
    const hitHost = makeHost(['/form', '/form', '/form'], [[save, savedMarker]]);
    const hitSession = makeSession(hitCtx, { ...hitHost, actions: { tap: async () => undefined } as unknown as ExecutorActions });
    expect(await hitSession.begin()).toBeUndefined();
    hitSession.record({ name: 'tap', node: redacted(save) });
    await hitSession.conclude('passed', 'already saved');
    expect(hitCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(deleted).toBe(1);
  });

  it('degrades observation errors at baseline or passing screen to no-stage, and propagates runtime hard stops', async () => {
    const blindCtx = fakeContext(async () => ({ status: 'miss' }));
    const blind = makeSession(blindCtx, { ...makeHost(['/', '/billing']), observe: async () => { throw new Error('no surface'); } });
    await expect(blind.begin()).resolves.toBeUndefined();
    blind.record({ name: 'navigate', url: '/billing' });
    await blind.conclude('passed', 'done');
    expect(blindCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    const lateErrorCtx = fakeContext(async () => ({ status: 'miss' }));
    let looks = 0;
    const lateError = makeSession(lateErrorCtx, {
      ...makeHost(['/', '/billing']),
      observe: async () => {
        looks += 1;
        if (looks > 1) throw new Error('surface went away');
        return { kind: 'semantic', nodes: nodeMap([]), viewport: { width: 1280, height: 720 } };
      },
    });
    await lateError.begin();
    lateError.record({ name: 'navigate', url: '/billing' });
    await expect(lateError.conclude('passed', 'done')).resolves.toBeUndefined();
    expect(lateErrorCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    for (const when of ['baseline', 'passing screen'] as const) {
      let count = 0;
      const host: StepCacheHost = {
        ...makeHost(['/', '/billing']),
        observe: async () => {
          count += 1;
          if (when === 'baseline' || count > 1) throw new AgentError('CANCELLED', 'the attempt was cancelled');
          return { kind: 'semantic', nodes: nodeMap([]), viewport: { width: 1280, height: 720 } };
        },
      };
      const session = makeSession(fakeContext(async () => ({ status: 'miss' })), host);
      if (when === 'baseline') {
        await expect(session.begin()).rejects.toMatchObject({ code: 'CANCELLED' });
      } else {
        await session.begin();
        session.record({ name: 'navigate', url: '/billing' });
        await expect(session.conclude('passed', 'done')).rejects.toMatchObject({ code: 'CANCELLED' });
      }
    }
  });

  it('measures evidence from the page a recorded navigate opened, for both targeted and free follow-up actions', async () => {
    const home: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'heading', name: 'Home' };
    const off: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'switch', name: 'Email alerts' };
    const on: SemanticNode = { ...off, states: { checked: true } };
    const targetedTrace: Partial<ActionTrace> = {
      actions: [
        { name: 'navigate', summary: 'navigate to "/settings"', url: '/settings' },
        { name: 'tap', summary: 'tap switch "Email alerts"', target: { role: 'switch', name: 'Email alerts' } },
      ],
      endPath: '/settings',
      endAnchors: [{ role: 'switch', name: 'Email alerts', states: ['checked'] }],
      goneAnchors: [{ role: 'heading', name: 'Home' }],
    };
    const replayTargeted = (screens: (readonly SemanticNode[])[]) => {
      const host = makeHost(['/home', ...Array.from({ length: 8 }, () => '/settings')], screens);
      return makeSession(entryContext(targetedTrace), {
        ...host,
        actions: { navigate: async () => undefined, tap: async () => undefined } as unknown as ExecutorActions,
      });
    };
    expect((await replayTargeted([[home], [off], [on]]).begin())?.status).toBe('passed');
    const alreadyOn = replayTargeted([[home], [on]]);
    expect(await alreadyOn.begin()).toBeUndefined();
    expect(alreadyOn.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'end-mismatch' });

    const field: SemanticNode = { ref: { id: 'f', revision: 'r1' }, role: 'textbox', name: 'Email' };
    const subscribed: SemanticNode = { ref: { id: 'ok', revision: 'r1' }, role: 'status', text: "You're subscribed" };
    const freeTrace: Partial<ActionTrace> = {
      actions: [
        { name: 'navigate', summary: 'navigate to "/newsletter"', url: '/newsletter' },
        { name: 'typeText', summary: 'type "a@b.c"', value: 'a@b.c', replace: false },
        { name: 'pressKey', summary: 'press "Enter"', key: 'Enter' },
      ],
      endPath: '/newsletter',
      endAnchors: [{ role: 'status', text: "You're subscribed" }],
      goneAnchors: [{ role: 'heading', name: 'Home' }],
    };
    const replayFree = (screens: (readonly SemanticNode[])[]) => {
      const host = makeHost(['/home', ...Array.from({ length: 8 }, () => '/newsletter')], screens);
      return makeSession(entryContext(freeTrace), {
        ...host,
        actions: { navigate: async () => undefined, typeText: async () => undefined, pressKey: async () => undefined } as unknown as ExecutorActions,
      });
    };
    expect((await replayFree([[home], [field], [field, subscribed]]).begin())?.status).toBe('passed');
    const alreadySubscribed = replayFree([[home], [field, subscribed]]);
    expect(await alreadySubscribed.begin()).toBeUndefined();
    expect(alreadySubscribed.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'end-mismatch' });
  });

  it('checks the pre-tap state of the order that supplies the result after a transient title change', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const list = 'com.acme.app / Orders';
    const order = 'com.acme.app / Order #7300';
    const open = { role: 'button', name: 'Open' };
    const approve = { role: 'button', name: 'Approve' };
    for (const alreadySaved of [false, true]) {
      const context = entryContext({
        startPath: list,
        endPath: order,
        actions: [
          { name: 'tap', summary: 'open order', target: open },
          { name: 'tap', summary: 'approve order', target: approve },
        ],
        endAnchors: [savedAnchor],
      });
      const before = [{ ...approve, ref: { id: 'approve', revision: 'r2' } }, ...(alreadySaved ? [savedMarker] : [])];
      const host = makeHost([list, order, 'com.acme.app / Order #7301', order], [
        [{ ...open, ref: { id: 'open', revision: 'r1' } }], before, [], [savedMarker],
      ]);
      const session = makeSession(context, {
        ...host,
        remainingMs: () => 150,
        actions: { tap: async () => undefined } as unknown as ExecutorActions,
      });
      const verdict = await session.begin();
      if (alreadySaved) expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
      else expect(verdict?.status).toBe('passed');
    }
  });

  it('takes no look of the end wait as the end state once the screen moved off the recorded route', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const startedMs = Date.now();
    const context = entryContext({ endPath: '/customers', endAnchors: [savedAnchor], endWaitMs: 30_000 });
    const host = { ...makeHost(['/pricing', '/customers', ...Array.from({ length: 60 }, () => '/elsewhere')], [[], [], [savedMarker]]), remainingMs: () => 60_000 };
    const session = makeSession(context, host);
    expect(await session.begin()).toBeUndefined();
    expect(session.cacheInfo).toMatchObject({ reason: 'end-mismatch' });
    expect(Date.now() - startedMs).toBeGreaterThanOrEqual(30_000);
  });

  it('stages the entry it replayed whole to keep, reuses the start capture for the first relocation, and reports the recorded verdict', async () => {
    const context = entryContext({ endPath: '/customers' });
    let captures = 0;
    const host = makeHost(['/pricing', '/customers#top']);
    const session = makeSession(context, { ...host, observe: async (mode: SettleMode) => { captures += 1; return host.observe(mode); } });
    const verdict = await session.begin();
    expect(verdict?.status).toBe('passed');
    expect(verdict?.summary).toContain('recorded verdict: opened the customers page');
    session.record({ name: 'navigate', url: '/customers' });
    await session.conclude('passed', verdict?.summary);
    expect(context.staged).toEqual([{ kind: 'keep', keyHash: 'a'.repeat(64), step: { index: 1, firstCheck: 2, completionOrder: 1 }, recordedFor: exampleStep }]);
    expect(captures).toBe(2);

    const upgrade: SemanticNode = { ref: { id: 'u', revision: 'r1' }, role: 'button', name: 'Upgrade' };
    const log: SettleMode[] = [];
    const tapHost = makeHost(['/pricing', '/pricing'], [[upgrade], [upgrade, savedMarker]]);
    const tapSession = makeSession(
      entryContext({
        actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }],
        startPath: '/pricing',
        endPath: '/pricing',
        endAnchors: [savedAnchor],
      }),
      {
        ...tapHost,
        observe: async (mode) => { log.push(mode); return tapHost.observe(mode); },
        actions: { tap: async () => undefined } as unknown as ExecutorActions,
      },
    );
    expect((await tapSession.begin())?.status).toBe('passed');
    expect(log).toEqual(['held-still', 'raw']);
  });

  it('leaves the entry file untouched across replays, rewrites after a healed hand-off, and evicts when unconfirmed', async () => {
    const directory = await tempDir('e2e-step-cache-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    const context = (): AgentCacheContext => ({
      mode: 'read-write',
      store,
      replayEligible: true,
      strict: false,
      claimKey: () => claimedKey('a'.repeat(64)),
      staged: [],
    });
    const file = join(directory, `${'a'.repeat(64)}.json`);
    const snapshot = async () => ({ bytes: await readFile(file, 'utf8'), mtimeMs: (await stat(file)).mtimeMs });
    const run = async (paths: string[], screens: (readonly SemanticNode[])[], lastVerifiedStepIndex = 5) => {
      const current = context();
      const session = recordingSession(current, paths, screens);
      const verdict = await session.begin();
      if (session.cacheInfo?.mode === 'missed') session.record({ name: 'navigate', url: '/customers' });
      await session.conclude('passed', verdict?.summary ?? 'opened the customers page');
      await settleStagedTraces(current, { lastVerifiedStepIndex, implicatesUnconfirmed: true });
      return session;
    };

    const recorded = await run(['/pricing', '/customers'], [[], [savedMarker]]);
    expect(recorded.cacheInfo?.mode).toBe('missed');
    const written = await snapshot();
    expect(JSON.parse(written.bytes).payload.endAnchors).toEqual([savedAnchor]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const replayed = await run(['/pricing', '/customers'], [[savedMarker]]);
    expect(replayed.cacheInfo?.mode).toBe('self-finalized');
    expect(await snapshot()).toEqual(written);

    const renamed: SemanticNode = { ...savedMarker, text: 'stored' };
    const healed = await run(['/pricing', '/customers', '/customers'], [[], [], [renamed]]);
    expect(healed.replayedPrefix?.stopReason).toBe('end-mismatch');
    const rewritten = await snapshot();
    expect(rewritten.bytes).not.toBe(written.bytes);
    expect(JSON.parse(rewritten.bytes).payload.endAnchors).toEqual([{ ...savedAnchor, text: 'stored' }]);

    const unconfirmed = await run(['/pricing', '/customers'], [[], [renamed]], 0);
    expect(unconfirmed.cacheInfo?.mode).toBe('self-finalized');
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('takes the step for live progress on a hit, and hands it over only when the model must finish it', async () => {
    const log: string[] = [];
    const paths: (string | undefined)[] = [];
    const host: StepCacheHost = {
      ...makeHost([]),
      observe: async () => {
        log.push('capture');
        const path = paths.shift();
        return { kind: 'semantic', nodes: nodeMap([]), viewport: { width: 1280, height: 720 }, ...(path === undefined ? {} : { path }) };
      },
      replaying: (active) => log.push(active ? 'cache' : 'model'),
    };
    const begin = async (context: AgentCacheContext, ...nextPaths: string[]) => {
      log.length = 0;
      paths.push(...nextPaths);
      const session = makeSession(context, host);
      const verdict = await session.begin();
      return { session, verdict };
    };

    expect((await begin(entryContext({ endPath: '/customers' }), '/pricing', '/customers')).verdict?.status).toBe('passed');
    expect(log).toEqual(['cache', 'capture', 'capture']);

    expect((await begin(entryContext({ truncated: true }), '/pricing')).session.cacheInfo).toMatchObject({ mode: 'missed', reason: 'truncated' });
    expect(log).toEqual(['cache', 'capture', 'model']);

    expect((await begin(entryContext({ endPath: '/customers' }), '/pricing', '/moved-away')).session.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(log).toEqual(['cache', 'capture', 'capture', 'model']);

    await begin(noEntry, '/pricing');
    expect(log).toEqual(['capture']);
  });
});

/** A context whose store always hits with one navigate-opening trace. */
function entryContext(overrides: Partial<ActionTrace>): AgentCacheContext {
  const payload: ActionTrace = {
    actions: [{ name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' }],
    executor: { name: 'recorded-agent' },
    summary: 'opened the customers page',
    ...overrides,
  };
  return {
    mode: 'read-write',
    store: {
      writable: true,
      read: async () => ({ status: 'hit', entry: buildTraceEntry(payload), bytes: 1 }),
      write: async () => undefined,
    },
    replayEligible: true,
    strict: false,
    claimKey: () => claimedKey('a'.repeat(64)),
    staged: [],
  };
}

describe('destination path settling', () => {
  it('polls for a late destination up to the 15s path timeout and respects a tighter step budget', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const hostFor = (arrivesMs: number, remainingMs: number): StepCacheHost => {
      const startMs = Date.now();
      return {
        ...makeHost([]),
        observe: async () => ({
          kind: 'semantic',
          nodes: nodeMap([]),
          viewport: { width: 1280, height: 720 },
          path: Date.now() - startMs < arrivesMs ? '/pricing' : '/customers',
        }),
        remainingMs: () => remainingMs,
      };
    };

    const arrived = await makeSession(entryContext({ endPath: '/customers' }), hostFor(8_000, 60_000)).begin();
    expect(arrived?.status).toBe('passed');
    expect(arrived?.summary).toContain('zero-turn');

    const neverStart = Date.now();
    const timedOut = makeSession(entryContext({ endPath: '/customers' }), hostFor(Number.POSITIVE_INFINITY, 60_000));
    expect(await timedOut.begin()).toBeUndefined();
    expect(timedOut.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(Date.now() - neverStart).toBeGreaterThan(12_000);
    expect(Date.now() - neverStart).toBeLessThanOrEqual(15_000);

    const tightStart = Date.now();
    const tight = makeSession(entryContext({ endPath: '/customers' }), hostFor(Number.POSITIVE_INFINITY, 250));
    expect(await tight.begin()).toBeUndefined();
    expect(tight.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(Date.now() - tightStart).toBeLessThan(1_000);
  });
});

describe('settleStagedTraces and a re-recorded flow', () => {
  it('leaves an entry untouched when only summary, endWaitMs, recordedBy, or gap derived reason changes, and replaces when actions change', async () => {
    const directory = await tempDir('e2e-flush-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    const file = join(directory, `${'c'.repeat(64)}.json`);
    const snapshot = async () => ({ bytes: await readFile(file, 'utf8'), mtimeMs: (await stat(file)).mtimeMs });
    const flush = async (keyHash: string, staged: ActionTrace) => {
      const context: AgentCacheContext = {
        mode: 'read-write',
        store,
        replayEligible: true,
        strict: false,
        claimKey: () => claimedKey(keyHash),
        staged: [{ kind: 'write', keyHash, step: { index: 0, firstCheck: 1, completionOrder: 1 }, trace: staged }],
      };
      await settleStagedTraces(context, { lastVerifiedStepIndex: 1, implicatesUnconfirmed: true });
    };
    const tapTrace = (summary: string, endWaitMs: number, taps: number): ActionTrace => ({
      actions: Array.from({ length: taps }, (_, index) => ({
        name: 'tap' as const,
        summary: `tap ${String(index)}`,
        target: { role: 'button', name: 'Save' },
      })),
      executor: { name: 'scripted' },
      summary,
      endWaitMs,
      startPath: '/records/1',
      endPath: '/records/1',
      endAnchors: [{ role: 'status', name: 'Record state', text: 'saved' }],
    });

    await flush('c'.repeat(64), { ...tapTrace('saved the record', 10_100, 1), recordedBy: { provider: 'test', model: 'A' } });
    const written = await snapshot();
    expect(JSON.parse(written.bytes).payload.summary).toBe('saved the record');

    await new Promise((resolve) => setTimeout(resolve, 20));
    await flush('c'.repeat(64), { ...tapTrace('the record reads saved now', 10_137, 1), recordedBy: { provider: 'test', model: 'B' } });
    expect(await snapshot()).toEqual(written);

    await flush('c'.repeat(64), tapTrace('saved after a retry', 10_090, 2));
    const replaced = await snapshot();
    expect(replaced.bytes).not.toBe(written.bytes);
    expect(JSON.parse(replaced.bytes).payload.actions).toHaveLength(2);

    // Changing only `derived` on a tool gap keeps the existing entry untouched.
    const gapFile = join(directory, `${'d'.repeat(64)}.json`);
    const gapTrace = (derived?: DerivedReason): ActionTrace => ({
      actions: [
        { name: 'tool', summary: 'tool type (run-time value)', ...(derived === undefined ? {} : { derived }) },
        { name: 'tap', summary: 'tap Apply', target: { role: 'button', name: 'Apply' } },
      ],
      executor: { name: 'scripted' },
      summary: 'applied the coupon',
      startPath: '/e/iframe-form',
      endPath: '/e/iframe-form',
      endAnchors: [{ role: 'status', name: 'Coupon', text: 'applied' }],
    });
    await flush('d'.repeat(64), gapTrace());
    const gapWritten = await readFile(gapFile, 'utf8');
    await flush('d'.repeat(64), gapTrace('pixels'));
    await flush('d'.repeat(64), gapTrace('minted-token'));
    expect(await readFile(gapFile, 'utf8')).toBe(gapWritten);
  });

  it('reports not-written when the store refuses an oversized confirmed recording', async () => {
    const directory = await tempDir('e2e-flush-too-large-');
    const trace: ActionTrace = {
      actions: [{ name: 'tap', summary: 'tap Save', target: { role: 'button', name: 'Save' } }],
      executor: { name: 'scripted' },
      summary: 'saved',
      startPath: '/',
      endPath: '/',
      endAnchors: [{ role: 'status', name: 'State', text: 'saved' }],
    };
    const outcome = async (maxBytes: number) => {
      const context: AgentCacheContext = {
        mode: 'read-write',
        store: new FileCacheStore({ directory, maxBytes, writable: true }),
        replayEligible: true,
        strict: false,
        claimKey: () => claimedKey('e'.repeat(64)),
        staged: [{ kind: 'write', keyHash: 'e'.repeat(64), step: { index: 0, firstCheck: 1, completionOrder: 1 }, trace }],
      };
      return (await settleStagedTraces(context, { lastVerifiedStepIndex: 1, implicatesUnconfirmed: true })).get(0);
    };
    expect(await outcome(16)).toBe('not-written');
    expect(await outcome(MAX_CACHE_WIRE_BYTES)).toBe('saved');
  });
});

describe('cache.strict', () => {
  const strict = (context: AgentCacheContext): AgentCacheContext => ({ ...context, mode: 'read-only', strict: { advice: 're-record it', recordAdvice: 'record it' } });

  it('fails diverged, malformed, and wrong-context recordings with REPLAY_STALE and missed cacheInfo', async () => {
    const diverged = makeSession(strict(entryContext({ endPath: '/customers', endAnchors: [savedAnchor] })), makeHost(['/pricing', '/customers']));
    await expect(diverged.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE', category: 'configuration' });
    expect(diverged.cacheInfo).toMatchObject({ mode: 'missed', reason: 'end-mismatch', replayedActions: 1 });

    const malformed = { schemaVersion: 'trace-1', payload: { actions: 'not a list' } } as unknown as TraceEntry;
    const unreadable = makeSession(strict(fakeContext(async () => ({ status: 'hit', entry: malformed, bytes: 1 }))), makeHost(['/']));
    await expect(unreadable.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });

    const elsewhere = makeSession(strict(entryContext({ startPath: '/pricing', actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }] })), makeHost(['/billing']));
    await expect(elsewhere.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    expect(elsewhere.cacheInfo).toMatchObject({ mode: 'missed', reason: 'wrong-context' });
  });

  it('fails truncated and gap recordings with REPLAY_MISSING, rewrite advice, and partial progress', async () => {
    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const truncated = makeSession(
      strict(entryContext({ actions: Array.from({ length: 50 }, () => tapUpgrade), startPath: '/pricing', truncated: true })),
      makeHost(['/pricing']),
    );
    const cut = truncated.begin();
    await expect(cut).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(cut).rejects.toThrow('split the step into smaller goals');
    await expect(cut).rejects.not.toThrow('record it');

    const open = { name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' } as const;
    const gapSession = makeSession(strict(entryContext({ startPath: '/pricing', actions: [open, { name: 'tool', summary: 'call create_invoice' }] })), makeHost(['/pricing', '/customers']));
    const stopped = gapSession.begin();
    await expect(stopped).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(stopped).rejects.toThrow('reaches an action that never replays (gap)');
    await expect(stopped).rejects.not.toThrow('record it');
    expect(gapSession.cacheInfo).toMatchObject({ mode: 'missed', reason: 'gap', replayedActions: 1, totalActions: 2 });
  });

  it('names the store, not the recording, when the store read rejects', async () => {
    const session = makeSession(strict(fakeContext(async () => { throw new Error('redis is down'); })), makeHost(['/']));
    const failure = session.begin();
    await expect(failure).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(failure).rejects.toThrow('the cache store could not be read, and cache.strict hands no step to the agent; restore access to the store, then rerun');
    await expect(failure).rejects.not.toThrow('record it');
  });
});

describe('cache.strict and a step whose key changed under its recording', () => {
  const OWN_KEY = 'a'.repeat(64);
  const OLD_KEY = 'b'.repeat(64);
  const recordedPayload = (recordedFor: ActionTrace['recordedFor'], overrides: Partial<ActionTrace> = {}): ActionTrace => ({
    actions: [{ name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' }],
    executor: { name: 'recorded-agent' },
    ...(recordedFor === undefined ? {} : { recordedFor }),
    summary: 'opened the customers page',
    ...overrides,
  });

  async function rekeyedContext(payload: ActionTrace): Promise<AgentCacheContext> {
    const directory = await tempDir('e2e-rekeyed-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    await store.write(OLD_KEY, payload);
    return {
      mode: 'read-only',
      store,
      replayEligible: true,
      strict: { advice: 're-record it', recordAdvice: 'record it', recordings: new StoredRecordings(store) },
      claimKey: () => claimedKey(OWN_KEY),
      staged: [],
    };
  }

  it('lists the store again on the next miss after a listing fails', async () => {
    const context = await rekeyedContext(recordedPayload(exampleStep));
    const keyHashes = vi
      .spyOn(FileCacheStore.prototype, 'keyHashes')
      .mockRejectedValueOnce(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    try {
      await expect(makeSession(context, makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING', message: expect.stringContaining('the cache store could not be read') });
      await expect(makeSession(context, makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
      expect(keyHashes).toHaveBeenCalledTimes(2);
    } finally {
      keyHashes.mockRestore();
    }
  });

  it('reads as REPLAY_MISSING when the store holds only another step, legacy provenance, a truncated entry, or no provenance', async () => {
    const { testId, targetId, instructionDigest: digest } = exampleStep;
    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const nonMatching: ActionTrace[] = [
      recordedPayload({ testId, targetId, instructionDigest: digest }),
      recordedPayload({ ...exampleStep, instructionDigest: instructionDigest('open the billing page') }),
      recordedPayload({ ...exampleStep, paramsDigest: paramsDigest({ plan: 'pro' }) }),
      recordedPayload({ ...exampleStep, callIndex: 1 }),
      recordedPayload({ ...exampleStep, agent: 'admin' }),
      recordedPayload({ ...exampleStep, testId: 'tests/example.e2e.ts::other' }),
      recordedPayload({ ...exampleStep, targetId: 'web-b' }),
      recordedPayload(exampleStep, { actions: Array.from({ length: 50 }, () => tapUpgrade), truncated: true }),
      recordedPayload(undefined),
    ];
    for (const payload of nonMatching) {
      await expect(makeSession(await rekeyedContext(payload), makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    }
  });

  it('disambiguates long, ellipsis-ending, and exact-limit names across testId, targetId, and agent via identityDigest', async () => {
    const long = 'checkout for a signed in customer with a saved card '.repeat(6);
    const sessionFor = (context: AgentCacheContext, step: ClaimedKey['step']) =>
      makeSession({ ...context, claimKey: () => ({ keyHash: OWN_KEY, context: exampleContext, step }) }, makeHost(['/']));

    // Prefix collision -> REPLAY_MISSING; own long recording -> REPLAY_STALE (across all 3 bounded fields).
    for (const field of ['testId', 'targetId', 'agent'] as const) {
      const stepWith = (value: string) => ({ ...exampleStep, [field]: value });
      const first = stepWith(`${long} first`);
      const stored = recordedProvenance(first, (text) => text);
      expect(stored[field]).toHaveLength(MAX_TRACE_DESCRIPTOR_CHARS);

      const different = sessionFor(await rekeyedContext(recordedPayload(stored)), stepWith(`${long} second`));
      await expect(different.begin(), `${field} prefix collision`).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
      expect(different.cacheInfo).toMatchObject({ mode: 'missed', reason: 'no-entry' });

      await expect(sessionFor(await rekeyedContext(recordedPayload(stored)), first).begin(), `${field} own`).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    }

    // Legacy cut entries without identityDigest never match (either the full step or a step equal to the cut string).
    const full = { ...exampleStep, testId: `${long} first` };
    const { identityDigest: _digest, ...legacy } = recordedProvenance(full, (text) => text);
    await expect(sessionFor(await rekeyedContext(recordedPayload(legacy)), full).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(sessionFor(await rekeyedContext(recordedPayload(legacy)), { ...exampleStep, testId: legacy.testId }).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });

    // Names ending with an ellipsis at N-1 / N keep an identityDigest; exact N-char names stay whole and still match REPLAY_STALE.
    for (const length of [MAX_TRACE_DESCRIPTOR_CHARS - 1, MAX_TRACE_DESCRIPTOR_CHARS]) {
      const step = { ...exampleStep, testId: `${'x'.repeat(length - 1)}…` };
      const stored = recordedProvenance(step, (text) => text);
      expect(stored.identityDigest, String(length)).toMatch(/^[a-f0-9]{64}$/u);
      await expect(sessionFor(await rekeyedContext(recordedPayload(stored)), step).begin(), String(length)).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    }
    const exact = { ...exampleStep, testId: 'x'.repeat(MAX_TRACE_DESCRIPTOR_CHARS) };
    const storedExact = recordedProvenance(exact, (text) => text);
    expect(storedExact).toEqual(exact);
    await expect(sessionFor(await rekeyedContext(recordedPayload(storedExact)), exact).begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
  });

  it('compares the step with registered secrets redacted, and never leaks the secret in the error', async () => {
    const secrets = new SecretLedger();
    secrets.register('password', 'hunter2');
    const step = { ...exampleStep, testId: 'tests/example.e2e.ts::logs in with hunter2' };
    const redactedTestId = secrets.redact(step.testId);
    expect(redactedTestId).toContain('<secret:password>');
    const context = await rekeyedContext(recordedPayload({ ...step, testId: redactedTestId }));
    const session = makeSession({ ...context, claimKey: () => ({ keyHash: OWN_KEY, context: exampleContext, step }) }, makeHost(['/']), { redact: secrets.redact });
    const failure = session.begin();
    await expect(failure).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    await expect(failure).rejects.not.toThrow('hunter2');
  });
});

describe('a replay whose first action may have committed', () => {
  it('hands the step over with no completed action and the uncertain action named', async () => {
    const go: SemanticNode = { ref: { id: 'go', revision: 'r1' }, role: 'button', name: 'Go' };
    const context = entryContext({ startPath: '/start', actions: [{ name: 'tap', summary: 'tap button "Go"', target: { role: 'button', name: 'Go' } }] });
    const session = makeSession(context, {
      ...makeHost(['/start'], [[go]]),
      actions: {
        tap: async () => {
          throw new Error('tap failed', { cause: Object.assign(new Error('lost the response'), { code: 'ACTION_MAY_HAVE_COMMITTED' }) });
        },
      } as unknown as ExecutorActions,
    });
    await session.begin();
    expect(session.replayedPrefix).toEqual({ replayedActions: [], totalActions: 1, stopReason: 'action-uncertain', uncertainAction: 'tap button "Go"' });
    expect(session.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'action-uncertain', replayedActions: 0 });
  });
});

describe('a replay that runs a tool after its last action', () => {
  it('finishes the step with no model call when a navigate or tap reached the end screen before a final tool call', async () => {
    const call = { name: 'callTool', summary: 'tool read_code', tool: 'read_code', input: {}, outputDigest: canonicalDigest({ ok: true }) } as const;
    const done: SemanticNode = { ref: { id: 'done', revision: 'r1' }, role: 'status', name: 'Status', text: 'Done' };
    const go: SemanticNode = { ref: { id: 'go', revision: 'r1' }, role: 'button', name: 'Go' };
    const actions: ActionTrace['actions'][number][] = [
      { name: 'navigate', summary: 'navigate to "/done"', url: '/done' },
      { name: 'tap', summary: 'tap button "Go"', target: { role: 'button', name: 'Go' } },
    ];

    for (const last of actions) {
      let at = '/start';
      const context = entryContext({ startPath: '/start', endPath: '/done', endAnchors: [{ role: 'status', name: 'Status', text: 'Done' }], actions: [last, call] });
      const session = makeSession(context, {
        ...makeHost([]),
        observe: async () => ({ kind: 'semantic', nodes: nodeMap(at === '/done' ? [done] : [go]), viewport: { width: 1280, height: 720 }, path: at }),
        actions: {
          navigate: async () => { at = '/done'; },
          tap: async () => { at = '/done'; },
        } as unknown as ExecutorActions,
        callTool: async () => ({ status: 'ok', output: { ok: true } }),
      });
      const verdict = await session.begin();
      expect(session.cacheInfo).toMatchObject({ mode: 'self-finalized', replayedActions: 2 });
      expect(verdict?.status).toBe('passed');
    }
  });
});
