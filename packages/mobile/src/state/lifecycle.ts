/**
 * Attempt-scoped session state lifecycle for `AgentDeviceSurface`.
 *
 * Coordinates one attached `StorageBackend` (a hosted `DeviceProvider.storage` or,
 * when registered, a built-in local backend), tracks in-flight state hooks so
 * cleanup drains them before checking dirty apps, and bounds multi-app cleanup
 * under a single operation budget.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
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
  readonly directory: string;
  readonly session: string;
  readonly leaseId?: string | undefined;
}

const receipt = z.object({ appIds: z.array(z.string().refine(isValidAppId)), undrained: z.boolean() });

/** Pick a private per-run path; only the first storage operation needs to create it. */
export function receiptDirectory(): string {
  return path.resolve(tmpdir(), `e2e-mobile-storage-taint-${randomUUID()}`);
}

function taintFilePath(slot: SlotTaintKey): string {
  const slotHash = createHash('sha256').update(JSON.stringify([slot.session, slot.leaseId ?? null])).digest('hex');
  return path.join(slot.directory, `${slotHash}.json`);
}

/** Only a missing receipt proves that a replacement worker can start clean. */
function readSlotTaint(slot: SlotTaintKey): string[] {
  try {
    const prior = receipt.parse(JSON.parse(readFileSync(taintFilePath(slot), 'utf8')));
    if (!prior.undrained) return prior.appIds;
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return [];
    throw new EngineError('ENGINE_FAILURE', 'mobile storage slot has an unreadable receipt; use a clean device in a new run', { retryable: false, cause });
  }
  throw new EngineError('ENGINE_FAILURE', 'mobile storage slot has an undrained operation; use a clean device in a new run', { retryable: false });
}

/** Replace the last complete receipt atomically, never exposing a partial update. */
function writeSlotTaint(slot: SlotTaintKey, dirty: ReadonlySet<string>, undrained: boolean): void {
  const file = taintFilePath(slot);
  const temporary = file + '.' + randomUUID();
  try {
    if (!undrained && dirty.size === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify({ appIds: [...dirty], undrained }), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } catch (cause) {
    try { rmSync(temporary, { force: true }); } catch {}
    throw new EngineError('ENGINE_FAILURE', 'could not persist the mobile storage cleanup receipt in the OS temporary directory', { retryable: false, cause });
  }
}

/** Removes any slot taint receipts left by one run when the provisioned devices are released. */
export function pruneDirtySlotLedger(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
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
  run: (signal: AbortSignal, remainingMs: () => number) => Promise<T>,
): Promise<T> {
  if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
  const deadline = Date.now() + operation.timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(operation.timeoutMs)));
  const signal = AbortSignal.any([operation.signal, timeout]);
  try {
    return await raceAbort(() => run(signal, remainingMs), signal, label);
  } catch (cause) {
    if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
    if (timeout.aborted) throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms`, { retryable: false });
    throw cause;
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
  const { provider, lease, ...context } = options;
  return {
    get: (call) => getLeaseStorage(provider, lease, { ...context, ...call }),
    set: (storage, call) => setLeaseStorage(provider, lease, storage, { ...context, ...call }),
    clear: (call) => clearLeaseStorage(provider, lease, { ...context, ...call }),
  };
}

/**
 * Owns session storage read, replace, dirty-app tracking, in-flight draining,
 * and post-handle scrubbing for one worker surface.
 */
export class MobileStateLifecycle {
  private backend: StorageBackend | undefined;
  private slot: SlotTaintKey | undefined;
  private pending = 0;
  private readonly dirtyAppIds = new Set<string>();

  constructor(
    private readonly trackDeviceCommand: <T>(pending: Promise<T>) => Promise<T>,
    private readonly settleDeviceCommands: (signal: AbortSignal) => Promise<void>,
    private readonly runAppOperation: <T>(signal: AbortSignal, label: string, run: (appId: string) => Promise<T>) => Promise<T>,
    private readonly onScreenMutated: (closedApp?: string) => void,
  ) {}

  /** True when a working storage backend is attached for this surface's booted device. */
  get hasBackend(): boolean {
    return this.backend !== undefined;
  }

  /** A clean surface can register its lease revocation listener without yielding. */
  get needsCleanup(): boolean {
    return this.pending > 0 || this.dirtyAppIds.size > 0;
  }

  /** Check the previous worker's receipt even if this worker has no storage hooks. */
  attach(backend: StorageBackend | undefined, { slot }: { readonly slot: SlotTaintKey }): void {
    const appIds = readSlotTaint(slot);
    if (appIds.length > 0 && backend === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'mobile storage slot needs cleanup but storage is unavailable; use a clean device in a new run', { retryable: false });
    }
    this.backend = backend;
    this.slot = slot;
    for (const appId of appIds) this.dirtyAppIds.add(appId);
  }

  /** Late settlements after disposal must not overwrite a replacement worker's receipt. */
  detach(): void {
    this.backend = undefined;
    this.slot = undefined;
    this.dirtyAppIds.clear();
  }

  /** Publish before dispatch. The real hook, not the caller's deadline, owns the marker. */
  private trackState<T>(run: () => Promise<T>): Promise<T> {
    const slot = this.slot;
    if (slot === undefined) throw unsupported('mobile session storage is unavailable on this device');
    writeSlotTaint(slot, this.dirtyAppIds, true);
    this.pending++;
    return this.trackDeviceCommand(run().finally(() => {
      this.pending--;
      if (this.slot === slot) writeSlotTaint(slot, this.dirtyAppIds, this.pending > 0);
    }));
  }

  /** A provider can fail after sign-in or a partial write without reporting a mutation. */
  private operate<T>(
    operation: EngineCall,
    action: 'capturing' | 'restoring',
    run: (backend: StorageBackend, call: StateBackendCall) => Promise<T>,
  ): Promise<T> {
    const backend = this.backend;
    if (backend === undefined) throw unsupported('mobile session storage is unavailable on this device');
    const label = `${action} mobile session state`;
    return withOperationBudget(operation, label, (signal, remainingMs) => this.runAppOperation(signal, label, (appId) => this.trackState(async () => {
      if (this.slot?.leaseId !== undefined) this.dirtyAppIds.add(appId);
      let mutated = false;
      const onMutate = (): void => {
        if (mutated) return;
        mutated = true;
        this.dirtyAppIds.add(appId);
        this.onScreenMutated();
      };
      try {
        const result = await run(backend, { appId, timeoutMs: remainingMs(), signal, onMutate });
        this.dirtyAppIds.add(appId);
        return result;
      } finally {
        if (mutated) this.onScreenMutated(action === 'restoring' ? appId : undefined);
      }
    })));
  }

  /** Reads the app's persisted storage. */
  capture(operation: EngineCall): Promise<EngineStorageData> {
    return this.operate(operation, 'capturing', (backend, call) => backend.get(call));
  }

  /** Replaces the app's persisted storage. */
  restore(state: EngineStorageData, operation: EngineCall): Promise<void> {
    return this.operate(operation, 'restoring', async (backend, call) => {
      await backend.set(state, call);
      call.onMutate?.();
    });
  }

  /** The surface tracks the actual hook promises, even after the caller times out. */
  async drainAndScrub({ signal, timeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS }: { readonly signal: AbortSignal; readonly timeoutMs?: number | undefined }): Promise<void> {
    const backend = this.backend;
    if (!this.needsCleanup || backend === undefined) return;
    try {
      await withOperationBudget({ signal, timeoutMs }, 'clearing restored mobile session state', async (budgetSignal, remainingMs) => {
        await this.settleDeviceCommands(budgetSignal);
        for (const appId of this.dirtyAppIds) {
          if (budgetSignal.aborted) return;
          await this.trackState(async () => {
            await backend.clear({ appId, timeoutMs: remainingMs(), signal: budgetSignal });
            this.dirtyAppIds.delete(appId);
          });
        }
      });
    } finally {
      this.onScreenMutated();
    }
  }
}
