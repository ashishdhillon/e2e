/**
 * Attempt-scoped session state lifecycle for `AgentDeviceSurface`.
 *
 * Coordinates one attached `StorageBackend` (a hosted `DeviceProvider.storage` or,
 * when registered, a built-in local backend), tracks in-flight state hooks so
 * cleanup drains them before checking dirty apps, and bounds multi-app cleanup
 * under a single operation budget.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  EngineError,
  raceAbort,
  type EngineCall,
  type EngineStorageData,
} from '@e2e-dev/core/engine';
import type { MobilePlatform } from '../options.ts';
import {
  clearLeaseStorage,
  getLeaseStorage,
  setLeaseStorage,
  type DeviceLease,
  type StorageDeviceProvider,
} from '../provider.ts';
import { cancelled, unsupported } from '../support.ts';

/**
 * Default budget for post-handle or retry scrubbing when `open` or `dispose`
 * carries no explicit `timeoutMs`.
 */
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;

const SAFE_BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when `value` is a safe reverse-DNS bundle id or Android package name. */
export function isValidAppId(value: string): boolean {
  return SAFE_BUNDLE_ID.test(value) && value.includes('.') && !value.includes('..');
}

/** Identifies one prepared worker slot across worker replacements (including child processes). */
export interface SlotTaintKey {
  readonly runId: string;
  readonly targetName: string;
  readonly session: string;
  readonly leaseId?: string | undefined;
}

interface SlotTaintRecord {
  readonly appIds: readonly string[];
  readonly undrained: boolean;
}

function taintRunDir(runId: string, targetName: string): string {
  const runHash = createHash('sha256').update(JSON.stringify([runId, targetName])).digest('hex');
  return path.join(tmpdir(), 'e2e-mobile-storage-taint', runHash);
}

function taintFilePath(slot: SlotTaintKey): string {
  const slotHash = createHash('sha256').update(JSON.stringify([slot.session, slot.leaseId ?? null])).digest('hex');
  return path.join(taintRunDir(slot.runId, slot.targetName), `${slotHash}.json`);
}

function readSlotTaint(slot: SlotTaintKey): SlotTaintRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(taintFilePath(slot), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const candidate = parsed as Partial<Record<'appIds' | 'undrained', unknown>>;
    const appIds = Array.isArray(candidate.appIds)
      ? candidate.appIds.filter((id): id is string => typeof id === 'string' && isValidAppId(id))
      : [];
    const undrained = candidate.undrained === true;
    if (!undrained && appIds.length === 0) return undefined;
    return { appIds, undrained };
  } catch {
    return undefined;
  }
}

function writeSlotTaint(slot: SlotTaintKey, record: SlotTaintRecord): void {
  const file = taintFilePath(slot);
  if (!record.undrained && record.appIds.length === 0) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Best-effort cleanup of empty taint receipt.
    }
    return;
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ appIds: record.appIds, undrained: record.undrained }), { mode: 0o600 });
  } catch {
    // Keep in-memory dirty tracking if tmpdir is unavailable.
  }
}

/** Removes any slot taint receipts left by one run when `prepare` finishes. */
export function pruneDirtySlotLedger(runId: string, targetName: string): void {
  try {
    rmSync(taintRunDir(runId, targetName), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup when the run ends.
  }
}

/** Per-operation inputs passed to a `StateBackend` hook. */
export interface StateBackendCall {
  readonly appId: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onMutate?: () => void;
}

/** Unified storage read/replace/clear backend driven by `MobileStateLifecycle`. */
export interface StorageBackend {
  get(call: StateBackendCall): Promise<EngineStorageData>;
  set(storage: EngineStorageData, call: StateBackendCall): Promise<void>;
  clear(call: StateBackendCall): Promise<void>;
}

/** Bounds a session state operation by its timeout and caller abort signal, even if a hook ignores `signal`. */
async function withOperationBudget<T>(
  operation: Pick<EngineCall, 'timeoutMs' | 'signal'>,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
  const timeout = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    timeout.abort();
  }, Math.max(1, operation.timeoutMs));
  const combined = AbortSignal.any([operation.signal, timeout.signal]);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        didTimeout
          ? new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms`, { retryable: false })
          : cancelled(`${label} cancelled`),
      );
    };
    combined.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const work = run(combined);
    void work.catch(() => undefined);
    return await Promise.race([work, aborted]);
  } catch (cause) {
    if (didTimeout) {
      throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms`, { retryable: false });
    }
    if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
    throw cause;
  } finally {
    if (onAbort !== undefined) combined.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }
}

/** Adapts a hosted `DeviceProvider.storage` and its travelled `DeviceLease` into a `StorageBackend`. */
export function createLeaseStorageBackend(options: {
  readonly provider: StorageDeviceProvider;
  readonly lease: DeviceLease;
  readonly platform: MobilePlatform;
  readonly runId: string;
  readonly targetName: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): StorageBackend {
  const { provider, lease, platform, runId, targetName, env } = options;
  return {
    get: (call) =>
      getLeaseStorage(provider, lease, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
        ...(call.onMutate === undefined ? {} : { onMutate: call.onMutate }),
      }),
    set: (storage, call) =>
      setLeaseStorage(provider, lease, storage, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
        ...(call.onMutate === undefined ? {} : { onMutate: call.onMutate }),
      }),
    clear: (call) =>
      clearLeaseStorage(provider, lease, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
      }),
  };
}

/**
 * Owns session storage read, replace, dirty-app tracking, in-flight draining,
 * and post-handle scrubbing for one worker surface.
 */
export class MobileStateLifecycle {
  private backend: StorageBackend | undefined;
  private slot: SlotTaintKey | undefined;
  private undrained = false;
  private unsupportedReason = 'mobile session state requires a device provider that implements `storage`';
  private readonly dirtyAppIds = new Set<string>();
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    private readonly trackDeviceCommand: <T>(pending: Promise<T>) => Promise<T>,
    private readonly onScreenMutated: () => void,
  ) {}

  /** True when a working storage backend is attached for this surface's booted device. */
  get hasBackend(): boolean {
    return this.backend !== undefined;
  }

  /** A clean surface can register its lease revocation listener without yielding. */
  get needsCleanup(): boolean {
    return this.inflight.size > 0 || this.dirtyAppIds.size > 0;
  }

  /** Binds the active worker's storage backend and loads any uncleared taint left on this slot by a previous worker. */
  attach(
    backend: StorageBackend | undefined,
    options?: { readonly slot?: SlotTaintKey | undefined; readonly unsupportedReason?: string | undefined },
  ): void {
    this.backend = backend;
    this.slot = backend === undefined ? undefined : options?.slot;
    this.undrained = false;
    this.dirtyAppIds.clear();
    this.unsupportedReason =
      options?.unsupportedReason ?? 'mobile session state requires a device provider that implements `storage`';
    if (this.slot !== undefined) {
      const prior = readSlotTaint(this.slot);
      if (prior !== undefined) {
        this.undrained = prior.undrained;
        for (const appId of prior.appIds) this.dirtyAppIds.add(appId);
      }
    }
  }

  /**
   * Reconciles any dirty state left on this slot by a prior worker that failed
   * final cleanup or crashed: refuses reuse if a prior storage hook never
   * drained, and otherwise clears every dirty app before this worker serves a
   * test.
   */
  async reconcileOnStart(signal: AbortSignal): Promise<void> {
    if (this.undrained) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'mobile storage slot has an undrained storage operation from a previous worker and cannot be reused safely',
        { retryable: false },
      );
    }
    if (this.dirtyAppIds.size === 0) return;
    await this.scrubDirty({ timeoutMs: DEFAULT_CLEANUP_TIMEOUT_MS, signal }, async () => undefined);
  }

  /** Drops in-memory state during `dispose` after cleanup has run; any uncleared slot taint stays persisted for replacement workers. */
  detach(): void {
    this.backend = undefined;
    this.slot = undefined;
    this.undrained = false;
    this.dirtyAppIds.clear();
  }

  private syncSlotTaint(): void {
    if (this.slot === undefined) return;
    writeSlotTaint(this.slot, { appIds: [...this.dirtyAppIds], undrained: this.undrained });
  }

  private markDirty(appId: string): void {
    if (this.backend === undefined) return;
    if (!this.dirtyAppIds.has(appId)) {
      this.dirtyAppIds.add(appId);
      this.syncSlotTaint();
    }
  }

  /** Registers one state promise in both the surface's command set and `inflight` until it settles. */
  private trackState<T>(pending: Promise<T>): Promise<T> {
    this.trackDeviceCommand(pending);
    this.inflight.add(pending);
    pending.then(
      () => this.inflight.delete(pending),
      () => this.inflight.delete(pending),
    );
    return pending;
  }

  /** Captures `appId`'s persisted state through the attached backend and marks the app dirty. */
  async capture(appId: string, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<EngineStorageData> {
    const backend = this.requireBackend();
    let mutated = false;
    const onMutate = (): void => {
      mutated = true;
      this.markDirty(appId);
    };
    try {
      return await withOperationBudget(operation, 'capturing mobile session state', (budgetSignal) =>
        this.trackState(
          backend
            .get({
              appId,
              timeoutMs: operation.timeoutMs,
              signal: budgetSignal,
              onMutate,
            })
            .then((result) => {
              this.markDirty(appId);
              return result;
            }),
        ),
      );
    } finally {
      if (mutated) this.onScreenMutated();
    }
  }

  /** Restores `state` for `appId` through the attached backend and marks the app dirty. */
  async restore(appId: string, state: EngineStorageData, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    const backend = this.requireBackend();
    let mutated = false;
    const markMutated = (): void => {
      mutated = true;
      this.markDirty(appId);
    };
    try {
      await withOperationBudget(operation, 'restoring mobile session state', (budgetSignal) =>
        this.trackState(
          backend
            .set(state, {
              appId,
              timeoutMs: operation.timeoutMs,
              signal: budgetSignal,
              onMutate: markMutated,
            })
            .then(() => {
              markMutated();
            }),
        ),
      );
    } finally {
      if (mutated) this.onScreenMutated();
    }
  }

  /** Retries any dirty-app cleanup that failed in an earlier attempt before opening the next handle. */
  async scrubOnRetry(signal: AbortSignal, drainDeviceInflight: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.undrained) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'mobile storage slot has an undrained storage operation and cannot be reused safely',
        { retryable: false },
      );
    }
    if (this.dirtyAppIds.size === 0) return;
    await this.scrubDirty({ timeoutMs: DEFAULT_CLEANUP_TIMEOUT_MS, signal }, drainDeviceInflight);
  }

  /** Drains any timed-out state hooks, then clears every dirty app under one shared cleanup budget. */
  async drainAndScrub(
    context: { readonly signal: AbortSignal; readonly timeoutMs?: number | undefined },
    drainDeviceInflight: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const budgetMs = context.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(1, budgetMs);
    if (this.inflight.size > 0) {
      try {
        await withOperationBudget(
          { timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal },
          'settling in-flight mobile session state',
          async (budgetSignal) => {
            while (this.inflight.size > 0) {
              await raceAbort(Promise.allSettled(this.inflight), budgetSignal, 'settling in-flight mobile session state');
            }
          },
        );
      } catch (cause) {
        this.undrained = true;
        this.syncSlotTaint();
        throw cause;
      }
    }
    if (this.dirtyAppIds.size === 0) return;
    await this.scrubDirty({ timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal }, drainDeviceInflight);
  }

  private async scrubDirty(
    context: Pick<EngineCall, 'signal' | 'timeoutMs'>,
    drainDeviceInflight: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const backend = this.backend;
    if (this.dirtyAppIds.size === 0 || backend === undefined) return;
    const deadline = Date.now() + Math.max(1, context.timeoutMs);
    try {
      await withOperationBudget(context, 'clearing restored mobile session state', async (budgetSignal) => {
        await drainDeviceInflight(budgetSignal);
        for (const dirtyApp of this.dirtyAppIds) {
          if (budgetSignal.aborted) return;
          await this.trackState(
            backend.clear({
              appId: dirtyApp,
              timeoutMs: Math.max(1, deadline - Date.now()),
              signal: budgetSignal,
            }),
          );
          this.dirtyAppIds.delete(dirtyApp);
          this.syncSlotTaint();
        }
      });
    } finally {
      this.onScreenMutated();
    }
  }

  private requireBackend(): StorageBackend {
    if (this.backend === undefined) throw unsupported(this.unsupportedReason);
    return this.backend;
  }
}
